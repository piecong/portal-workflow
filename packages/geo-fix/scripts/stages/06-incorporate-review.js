#!/usr/bin/env node
// Stage 6 (非主链路): /incorporate-review —
// 从 atomgit PR 拉维护者人工评审 → geo-developer 窄改 → force-push 同分支(PR 不重建)。
//
// 不进 /accept-geo 1-5 happy path — 维护者在 GH 协调 issue 评论 `/incorporate-review`
// 触发,跑完不切 stage label(stage 仍是 push-pr),只更新 review cursor + rounds。
//
// 跟 self-service stage 07 共享:
//   - 评审拉取 / 过滤 / 格式化全部走 packages/shared/atomgit-pr-reviews(workspace dep)
//   - bot login 过滤列表对齐(w-robot / portal-workflow-bot + GIT_AUTHOR_NAME)
//   - cursor 用 ISO8601 严格 > 比较
//
// 跟 self-service stage 07 的差异:
//   - state schema:用 `state.push_result.pr_number`,不是 self-service 的 portal_pr_number
//   - opencode 接口:geo 用 JSON context 文件 + taskLine,不是 self-service 的 context 对象 inline
//   - 工作目录:clonePortal 总是先 reset 到 base,需要手动 `git fetch + checkout -B branch origin/branch`
//     切到 PR 分支(self-service 的 recoverFeatureBranch 自带切分支语义)
//
// 前置 state(必须):
//   - parse_result          stage 1 写的 tasks.json 路径(buildSlimContext 复用)
//   - push_result.pr_number stage 5 写入
//
// 输出 state:
//   - last_incorporated_review_at  本轮最后一条评论 created_at(下一轮 cursor)
//   - review_incorporation_rounds  累计轮次
//   - last_incorporate_attempt_at  本次尝试时间(无新评审时也写)
//   - review_feedback_file         本轮拉到的反馈 markdown 文件
//   - review_impl_file             geo-developer 本轮修复说明
//   - review_pushed                本轮是否真的 force-push 了
//   注意:stage 字段保持原值不动(/incorporate-review 不切 stage label)
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fetchPullRequestReviewFeedback } from 'atomgit-pr-reviews';
import { parseEnv } from '../lib/geo-stage-common.js';
import { ensureWorkDir, readState, writeState, writeWorkFile } from '../lib/geo-state.js';
import {
  clonePortal,
  runOpencode,
  buildSlimContext,
  parsePayload,
  log,
} from '../lib/geo-runner.js';
import { getPullRequest } from '../lib/atomgit-api.js';
// GH 协调 issue 评论复用 self-service 的 github-api(comment-geo-stage.js 同款跨包 import)
import { addIssueComment as ghAddComment } from '../../../self-service/scripts/lib/github-api.js';

function sh(cmd, opts = {}) {
  return execSync(cmd, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', ...opts });
}

async function commentGh(env, body) {
  if (!env.ghMirrorIssue || !env.ghOwner || !env.ghRepo) {
    log(`[incorporate-review] GH_MIRROR_ISSUE 未配置 → 跳过 GH 评论`);
    return;
  }
  try {
    await ghAddComment({
      owner: env.ghOwner,
      repo: env.ghRepo,
      issue_number: env.ghMirrorIssue,
      body,
    });
  } catch (e) {
    console.error(`[incorporate-review] ⚠ GH addIssueComment 失败(不阻断): ${e.message}`);
  }
}

async function main() {
  const env = parseEnv();
  const wd = await ensureWorkDir(env);
  const state = await readState(env);

  const prNumber = state.push_result?.pr_number;
  if (!prNumber) {
    await commentGh(
      env,
      '⚠️ 还没有 AtomGit PR 可以纳入维护者评审 — `state.push_result.pr_number` 为空。\n' +
        '先评论 `/accept-geo` 走完 5 阶段建出 PR,再让维护者 review,然后 `/incorporate-review`。'
    );
    throw new Error('no push_result.pr_number in state');
  }

  if (!state.parse_result) {
    throw new Error('state.parse_result 缺失,先跑 stage 1 (parse) 或用 /accept-geo 重头');
  }
  const tasks = JSON.parse(fs.readFileSync(state.parse_result, 'utf-8'));
  const run = parsePayload(tasks);
  if (run.skip) {
    throw new Error(`parse_result.skip=true(${run.skip_reason}),无法 /incorporate-review`);
  }

  // 解 PR head ref:atomgit 上 PR.head.ref 才是权威 — state.branch_name 可能是 stage 5
  // 刚 push 完的初始值,中间被 maintainer 改过或被 /retry-pr 重建过;以 PR 为准更稳。
  const pr = await getPullRequest({
    owner: env.portalOwner,
    repo: env.portalRepo,
    number: prNumber,
  });
  if (!pr || !pr.head || !pr.head.ref) {
    throw new Error(`getPullRequest 没拿到 head.ref(PR #${prNumber})`);
  }
  const branch = pr.head.ref;
  const prUrl =
    state.push_result?.pr_url ||
    `https://atomgit.com/${env.portalOwner}/${env.portalRepo}/pulls/${prNumber}`;
  if (run.branch_name && run.branch_name !== branch) {
    log(
      `[incorporate-review] (run.branch_name=${run.branch_name} 与 PR.head.ref=${branch} 不一致,以 PR 为准)`
    );
  }

  const rounds = (state.review_incorporation_rounds || 0) + 1;
  const cursor = state.last_incorporated_review_at || null;

  log(
    `[incorporate-review] round=${rounds} PR=#${prNumber} branch=${branch} cursor=${cursor || '(none — 首次拉)'}`
  );

  // bot login 过滤 — 跟 self-service stage 07 对齐:atomgit 上偶发会出现 push 评论 /
  // preview-deploy 自动回复;这些是流水线生成的,不应作为 maintainer 评审喂回 developer。
  const ignoreLogins = [
    process.env.GIT_AUTHOR_NAME,
    process.env.ATOMGIT_BOT_LOGIN,
    'w-robot',
    'portal-workflow-bot',
  ].filter(Boolean);

  const fetched = await fetchPullRequestReviewFeedback({
    owner: env.portalOwner,
    repo: env.portalRepo,
    pull_number: prNumber,
    since: cursor,
    ignoreLogins,
  });
  log(
    `[incorporate-review] fetched: total=${fetched.counts.total} ` +
      `(inline=${fetched.counts.inline} general=${fetched.counts.general}) ` +
      `filtered_before=${fetched.counts.filtered_before}`
  );

  // 反馈落盘 — 给协调 issue 评论留底,也方便手工排查
  const feedbackFile = await writeWorkFile(
    env,
    `review-feedback-${rounds}.md`,
    fetched.markdown ||
      `(本轮无新评审 — cursor=${cursor || '(首次)'} 之后 atomgit PR #${prNumber} 没有新增非 bot 评论)`
  );

  if (fetched.counts.total === 0) {
    await commentGh(
      env,
      `### 📭 维护者评审纳入 (第 ${rounds} 轮)\n\n` +
        `AtomGit PR ${prUrl} 上没有新的非 bot 评论(cursor=\`${cursor || '(首次)'}\`),跳过修正。\n\n` +
        `> 若你刚刚留了评审,请确认评论已经发布;或 GitHub 协调 issue 与 atomgit PR 是否对应(state.push_result.pr_number=#${prNumber})。`
    );
    await writeState(env, {
      review_incorporation_rounds: rounds,
      last_incorporate_attempt_at: new Date().toISOString(),
    });
    return;
  }

  // clone 上游 portal → 强制切到 PR 分支
  // clonePortal 会先 reset 到 base 并 clean 全部 leftover,所以这里必须再手动 fetch + checkout
  // 到 feature 分支(self-service 的 recoverFeatureBranch 自带切分支,geo 这边没有等价封装)。
  log(`[incorporate-review] 恢复 feature 分支 ${branch} 到本地 working copy`);
  const workDir = clonePortal(run);
  try {
    sh(`git fetch --depth=1 origin ${branch}`, { cwd: workDir });
    sh(`git checkout -B ${branch} origin/${branch}`, { cwd: workDir });
  } catch (e) {
    throw new Error(`无法切到 PR 分支 ${branch}: ${e.message.split('\n')[0]}`);
  }

  // 先把维护者评审反馈 echo 到协调 issue,让提交者知道 developer 正在处理什么
  await commentGh(
    env,
    `### 📥 维护者评审纳入 (第 ${rounds} 轮)\n\n` +
      `从 AtomGit PR ${prUrl} 拉到 **${fetched.counts.total}** 条新评审 ` +
      `(行内 ${fetched.counts.inline} / 一般 ${fetched.counts.general}),正在让 \`geo-developer\` 据此修正源代码…\n\n` +
      fetched.markdown
  );

  // 喂给 geo-developer 做窄改 — 复用 buildSlimContext,加 maintainer_review_feedback 字段
  // (geo-developer.md "Sniff 模式" 旁会新增一段 "review 模式" 描述本字段;详见同步任务)
  const agentFile = process.env.AGENT_FILE;
  if (!agentFile || !fs.existsSync(agentFile)) {
    throw new Error(`AGENT_FILE not found: ${agentFile || '(unset)'}`);
  }

  const outputMd = path.join(
    wd,
    `output-review-${rounds}-${run.community}-${run.geo_issue_number}.md`
  );
  const ctx = buildSlimContext(run, workDir, outputMd);
  ctx.maintainer_review_feedback = fetched.markdown;
  ctx.incorporate_round = rounds;
  const contextFile = await writeWorkFile(
    env,
    `fix-context-review-${rounds}-${run.community}-${run.geo_issue_number}.json`,
    JSON.stringify(ctx, null, 2)
  );

  log('[incorporate-review] runOpencode (geo-developer 窄改)');
  const ocRes = await runOpencode(run, workDir, agentFile, contextFile, outputMd, {
    label: `review-${rounds}`,
    taskLine:
      `上下文里有 \`maintainer_review_feedback\` 字段(👥 atomgit PR 上维护者人工评审反馈) — ` +
      `请**逐条针对反馈精准修源代码**,不要重新发挥,不要绕过任何一条;原 fixes 已合入,` +
      `现在只做窄改。在 ${workDir} 内 Edit/Write 直接改源码,把修复说明写入 ${outputMd}。` +
      `不要 git commit / push。`,
  });
  if (!ocRes.ok) {
    throw new Error(`opencode (geo-developer review-${rounds}) 失败: ${ocRes.error || '未知'}`);
  }

  // 把 developer 修复说明也评论出来
  let implMd = '';
  if (fs.existsSync(outputMd)) implMd = fs.readFileSync(outputMd, 'utf-8').slice(0, 4000);
  await commentGh(env, `### 💻 维护者评审修复 (第 ${rounds} 轮)\n\n${implMd || '(geo-developer 未产出 output)'}`);

  // 检查实际产生了 diff 没 — 没有就别 commit/push(developer 可能判定不需要改)
  const status = sh('git status --porcelain', { cwd: workDir }).trim();
  let pushed = false;
  if (!status) {
    await commentGh(
      env,
      `ℹ️ 第 ${rounds} 轮维护者评审纳入:geo-developer 判定无需改动(diff 为空),不重新 push PR。\n` +
        `如果你认为应该改,请追加更具体的评审意见后再次评论 \`/incorporate-review\`。`
    );
  } else {
    log(
      `[incorporate-review] git add + commit + force-push (${status.split('\n').length} 文件变更)`
    );
    // 对齐 geo-runner.pushAndPr 的排除规则:pnpm-workspace.yaml 不入暂存
    sh(`git add -A ':!pnpm-workspace.yaml'`, { cwd: workDir });
    const staged = sh('git diff --cached --name-only', { cwd: workDir }).trim();
    if (!staged) {
      await commentGh(
        env,
        `ℹ️ 第 ${rounds} 轮维护者评审纳入:geo-developer 产生 diff 但全被 staged 排除规则过滤,跳过 push。`
      );
    } else {
      // commit 信息显式标识"评审修复",对齐 self-service stage 07 风格,方便 PR 时间线读
      const commitMsg = `fix(review): incorporate maintainer feedback (round ${rounds}) — issue ${run.geo_issue_number} (${run.community})`;
      sh(`git commit -m "${commitMsg.replace(/"/g, '\\"')}"`, { cwd: workDir });
      // stderr inherit 让 push 进度/错误直接打到 workflow log;stdout pipe 走丢避免污染
      execSync(`git push -f origin HEAD:${branch}`, {
        cwd: workDir,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      pushed = true;
      log(`[incorporate-review] ✅ pushed to ${branch}`);

      await commentGh(
        env,
        `### ✅ PR 已更新 (第 ${rounds} 轮维护者评审)\n\n` +
          `- ${prUrl}\n` +
          `- 分支: \`${branch}\`(force-push)\n` +
          `- 维护者请重新 review;若仍有问题,再留评审后评论 \`/incorporate-review\`。`
      );
    }
  }

  // 写回 cursor — 严格用 fetched.latest_created_at(本轮最后一条评论的时间),
  // 这样下一轮 /incorporate-review 不会重复拉同一条;fetched.total > 0 时 latest 必非 null。
  await writeState(env, {
    last_incorporated_review_at: fetched.latest_created_at || cursor,
    review_incorporation_rounds: rounds,
    last_incorporate_attempt_at: new Date().toISOString(),
    review_feedback_file: feedbackFile,
    review_impl_file: outputMd,
    review_pushed: pushed,
  });

  log(`[incorporate-review] ✅ done (round=${rounds} pushed=${pushed})`);
}

main().catch((err) => {
  console.error(`[incorporate-review] ❌ ${err.message}`);
  process.exit(1);
});
