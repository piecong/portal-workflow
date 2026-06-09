#!/usr/bin/env node
// Stage 6 follow-up: /incorporate-review — atomgit PR 维护者评审 → geo-developer 窄改 → force-push。
// 跟 self-service stage 07 思路相同,但 state schema / opencode 接口 / 切分支语义有差异。
// 不切 stage label(仍是 push-pr),只更新 review cursor + rounds。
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

  // PR.head.ref 比 state.branch_name 权威 — /retry-pr 可能重建过分支。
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

  // bot 评论由 atomgit-pr-reviews 按 /bot/i 自动过滤。
  const fetched = await fetchPullRequestReviewFeedback({
    owner: env.portalOwner,
    repo: env.portalRepo,
    pull_number: prNumber,
    since: cursor,
  });
  log(
    `[incorporate-review] fetched: total=${fetched.counts.total} ` +
      `(inline=${fetched.counts.inline} general=${fetched.counts.general}) ` +
      `filtered_before=${fetched.counts.filtered_before}`
  );

  const feedbackFile = await writeWorkFile(
    env,
    `review-feedback-${rounds}.md`,
    fetched.markdown ||
      `(本轮无新评审 — cursor=${cursor || '(首次)'} 之后 atomgit PR #${prNumber} 没有新增非 bot 评论)`
  );

  if (fetched.counts.total === 0) {
    await commentGh(
      env,
      `### 📭 PR Review意见纳入 (第 ${rounds} 轮)\n\n` +
        `AtomGit PR ${prUrl} 上没有新的非 bot 评论(cursor=\`${cursor || '(首次)'}\`),跳过修正。\n\n` +
        `> 若你刚刚留了评审,请确认评论已经发布;或 GitHub 协调 issue 与 atomgit PR 是否对应(state.push_result.pr_number=#${prNumber})。`
    );
    await writeState(env, {
      review_incorporation_rounds: rounds,
      last_incorporate_attempt_at: new Date().toISOString(),
    });
    return;
  }

  // clonePortal reset 到 base,这里再手动 fetch + checkout 切到 PR 分支(geo 无 recoverFeatureBranch 等价物)。
  log(`[incorporate-review] 恢复 feature 分支 ${branch} 到本地 working copy`);
  const workDir = clonePortal(run);
  const forkToken = process.env.ATOMGIT_ACCEPTER_TOKEN;
  const forkOwner = process.env.ATOMGIT_FORK_OWNER;
  const forkRepo = process.env.ATOMGIT_FORK_REPO;
  if (!forkToken || !forkOwner || !forkRepo) throw new Error('incorporate-review: ATOMGIT_ACCEPTER_TOKEN / ATOMGIT_FORK_OWNER / ATOMGIT_FORK_REPO required');
  const forkUrl = `https://oauth2:${forkToken}@atomgit.com/${forkOwner}/${forkRepo}.git`;
  const publicForkUrl = `https://atomgit.com/${forkOwner}/${forkRepo}.git`;
  try {
    sh(`git remote set-url fork ${forkUrl}`, { cwd: workDir });
    sh(`git fetch --depth=1 fork ${branch}`, { cwd: workDir });
    sh(`git checkout -B ${branch} fork/${branch}`, { cwd: workDir });
    sh(`git remote set-url fork ${publicForkUrl}`, { cwd: workDir });
  } catch (e) {
    sh(`git remote set-url fork ${publicForkUrl}`, { cwd: workDir });
    throw new Error(`无法切到 PR 分支 ${branch}: ${e.message.split('\n')[0]}`);
  }

  await commentGh(
    env,
    `### 📥 PR Review意见纳入 (第 ${rounds} 轮)\n\n` +
      `从 AtomGit PR ${prUrl} 拉到 **${fetched.counts.total}** 条新评审 ` +
      `(行内 ${fetched.counts.inline} / 一般 ${fetched.counts.general}),正在让 \`geo-developer\` 据此修正源代码…\n\n` +
      fetched.markdown
  );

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

  let implMd = '';
  if (fs.existsSync(outputMd)) implMd = fs.readFileSync(outputMd, 'utf-8').slice(0, 4000);
  await commentGh(env, `### 💻 PR Review意见修复 (第 ${rounds} 轮)\n\n${implMd || '(geo-developer 未产出 output)'}`);

  const status = sh('git status --porcelain', { cwd: workDir }).trim();
  let pushed = false;
  if (!status) {
    await commentGh(
      env,
      `ℹ️ 第 ${rounds} 轮PR Review意见纳入:geo-developer 判定无需改动(diff 为空),不重新 push PR。\n` +
        `如果你认为应该改,请追加更具体的评审意见后再次评论 \`/incorporate-review\`。`
    );
  } else {
    log(
      `[incorporate-review] git add + commit + force-push (${status.split('\n').length} 文件变更)`
    );
    sh(`git add -A ':!pnpm-workspace.yaml'`, { cwd: workDir });
    const staged = sh('git diff --cached --name-only', { cwd: workDir }).trim();
    if (!staged) {
      await commentGh(
        env,
        `ℹ️ 第 ${rounds} 轮PR Review意见纳入:geo-developer 产生 diff 但全被 staged 排除规则过滤,跳过 push。`
      );
    } else {
      const commitMsg = `fix(review): incorporate maintainer feedback (round ${rounds}) — issue ${run.geo_issue_number} (${run.community})`;
      sh(`git commit -m "${commitMsg.replace(/"/g, '\\"')}"`, { cwd: workDir });
      const forkToken2 = process.env.ATOMGIT_ACCEPTER_TOKEN;
      const forkOwner2 = process.env.ATOMGIT_FORK_OWNER;
      const forkRepo2 = process.env.ATOMGIT_FORK_REPO;
      const pushUrl = `https://oauth2:${forkToken2}@atomgit.com/${forkOwner2}/${forkRepo2}.git`;
      const pushPublic = `https://atomgit.com/${forkOwner2}/${forkRepo2}.git`;
      sh(`git remote set-url fork ${pushUrl}`, { cwd: workDir });
      try {
        execSync(`git push -f fork HEAD:${branch}`, {
          cwd: workDir,
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        sh(`git remote set-url fork ${pushPublic}`, { cwd: workDir });
      } catch (pushErr) {
        sh(`git remote set-url fork ${pushPublic}`, { cwd: workDir });
        throw pushErr;
      }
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

  // cursor 用本轮最后一条评论时间,确保下一轮不重复拉。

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
