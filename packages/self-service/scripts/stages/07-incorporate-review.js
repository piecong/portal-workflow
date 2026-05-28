#!/usr/bin/env node
// Stage 7: /incorporate-review — 把 atomgit PR 上维护者的人工评审意见拉回来,
// 喂给 developer agent 做窄改,再 push 回同一 feature 分支(PR 不重建)。
//
// 触发:维护者在 mirror 协调 issue 评论 `/incorporate-review`(且 portal PR 上已有评审)
// 不进 /accept happy path — 它是一个独立的 follow-up 命令,跑完不切 stage label
// (stage 仍是 pr-created),只更新 last_incorporated_review_at cursor。
//
// 前置 state(必须):
//   - portal_pr_number — stage 6 写入
//   - portal_branch    — stage 6 写入
//
// 输入:atomgit PR 行内 + 一般评论
// 输出:
//   - work/<issue>/review-feedback-<round>.md — 这一轮拉到的格式化反馈(发到协调 issue)
//   - work/<issue>/implementation-summary-review-<round>.md — developer 修正说明
//   - state.json.last_incorporated_review_at — cursor
//   - state.json.review_incorporation_rounds  — 总轮次
//   - feature/issue-N 分支被 force-push(commit 后)
//
// 与 stage 04 test-driven 修复(04-test.js)/ stage 03 内部 reviewer loop(03-implement-feature.js)
// 的边界:
//   - 04 是机器(vitest)发现的失败,反馈是 test report,fully automated retry
//   - 03 reviewer 是 LLM,反馈是 code review markdown
//   - 07 是人(维护者)发现的问题,反馈是 atomgit PR 行内 / 一般评论
// 三类反馈都走 developer.md 的 `previous_review_feedback` 字段,但反馈头部 prefix 不同,
// developer 据此识别来源(详见 developer.md "previous_review_feedback 来源" 段)。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fetchPullRequestReviewFeedback } from 'atomgit-pr-reviews';
import { runOpencode } from '../lib/opencode-run.js';
import { addIssueComment } from '../lib/github-api.js';
import {
  parseEnv,
  agentPromptFile,
  buildPortalAgentContext,
  logStage,
} from '../lib/stage-common.js';
import { ensureWorkDir, writeState, readFile, readState } from '../lib/work-context.js';
import {
  recoverFeatureBranch,
  commitAll,
  pushToRemote,
  diffAgainstDefault,
} from '../lib/portal-clone.js';
import {
  getPullRequest,
  addPullRequestComment as atomgitAddPRComment,
} from '../lib/atomgit-api.js';
import { runBuildSmoke, formatBuildSmokeComment } from '../lib/build-smoke.js';

const env = parseEnv();
const workDir = await ensureWorkDir(env.issueNumber);

const state = (await readState(env.issueNumber)) || {};
if (!state.portal_pr_number) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      '⚠️ 还没有 AtomGit PR 可以纳入维护者评审 — `state.json.portal_pr_number` 为空。\n' +
      '先评论 `/accept` 走完 6 阶段建出 PR,再让维护者 review,然后 `/incorporate-review`。',
  });
  throw new Error('no portal_pr_number in state');
}

// 解 PR head ref:state.portal_branch 是 stage 6 写入的,但 /incorporate-review 也可能
// 在 retry-pr 后跑(stage 6 重建过分支)— 以 atomgit 上 PR.head.ref 为准更稳。
const pr = await getPullRequest({
  owner: env.portalOwner,
  repo: env.portalRepo,
  number: state.portal_pr_number,
});
if (!pr || !pr.head || !pr.head.ref) {
  throw new Error(`getPullRequest 没拿到 head.ref(PR #${state.portal_pr_number})`);
}
const branch = pr.head.ref;
if (state.portal_branch && state.portal_branch !== branch) {
  logStage(
    'incorporate-review',
    `(state.portal_branch=${state.portal_branch} 与 PR.head.ref=${branch} 不一致,以 PR 为准)`
  );
}

const rounds = (state.review_incorporation_rounds || 0) + 1;
const cursor = state.last_incorporated_review_at || null;

logStage(
  'incorporate-review',
  `round=${rounds} PR=#${state.portal_pr_number} branch=${branch} cursor=${cursor || '(none — 首次拉)'}`
);

// 过滤掉 bot 自身留下的评论 — atomgit 上偶发会出现 push 评论 / preview-deploy 自动回复;
// 这些是流水线生成的,不是维护者评审意见,不应作为 previous_review_feedback 喂回去。
const ignoreLogins = [
  process.env.GIT_AUTHOR_NAME,
  process.env.ATOMGIT_BOT_LOGIN,
  'w-robot',
  'portal-workflow-bot',
].filter(Boolean);

const fetched = await fetchPullRequestReviewFeedback({
  owner: env.portalOwner,
  repo: env.portalRepo,
  pull_number: state.portal_pr_number,
  since: cursor,
  ignoreLogins,
});

logStage(
  'incorporate-review',
  `fetched: total=${fetched.counts.total} (inline=${fetched.counts.inline} general=${fetched.counts.general}) filtered_before=${fetched.counts.filtered_before}`
);

// 反馈落盘 — 给协调 issue 评论留底,也方便手工排查
const feedbackFile = path.join(workDir, `review-feedback-${rounds}.md`);
await fs.writeFile(
  feedbackFile,
  fetched.markdown ||
    `(本轮无新评审 — cursor=${cursor || '(首次)'} 之后 atomgit PR #${state.portal_pr_number} 没有新增非 bot 评论)`
);

if (fetched.counts.total === 0) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      `### 📭 维护者评审纳入 (第 ${rounds} 轮)\n\n` +
      `AtomGit PR ${state.portal_pr_url} 上没有新的非 bot 评论(cursor=\`${cursor || '(首次)'}\`),跳过修正。\n\n` +
      `> 若你刚刚留了评审,请确认评论已经发布;或 GitHub 协调 issue 与 atomgit PR 是否对应(state.portal_pr_number=#${state.portal_pr_number})。`,
  });
  await writeState(env.issueNumber, {
    stage: state.stage || 'pr-created',
    review_incorporation_rounds: rounds,
    last_incorporate_attempt_at: new Date().toISOString(),
  });
  process.exit(0);
}

// 有新评审 → 把 portal working copy 拉回 feature 分支(/incorporate-review 命令路径
// 走的是 stage 07 step,workflow 不会跑 clone-portal step,本地 cache 可能 stale 或缺失)
logStage('incorporate-review', `恢复 feature 分支 ${branch} 到本地 working copy`);
const portalDir = await recoverFeatureBranch({
  owner: env.portalOwner,
  repo: env.portalRepo,
  defaultBranch: env.portalDefaultBranch,
  featureBranch: branch,
});

// 先把维护者评审反馈 echo 到协调 issue,让提交者知道 developer 正在处理什么
await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body:
    `### 📥 维护者评审纳入 (第 ${rounds} 轮)\n\n` +
    `从 AtomGit PR ${state.portal_pr_url} 拉到 **${fetched.counts.total}** 条新评审 ` +
    `(行内 ${fetched.counts.inline} / 一般 ${fetched.counts.general}),正在让 \`developer\` 据此修正源代码…\n\n` +
    fetched.markdown_slim,
});

// 喂给 developer 做窄改 — 复用 stage 03 reproduceImplementation 的契约
const requirements = (await readFile(env.issueNumber, 'requirements.md')) || '';
const design = (await readFile(env.issueNumber, 'architecture-design.md')) || '';
const developerCtx = buildPortalAgentContext(env, 'developer');
const implFile = path.join(workDir, `implementation-summary-review-${rounds}.md`);

await runOpencode({
  promptFile: agentPromptFile('developer'),
  context: {
    requirements,
    design,
    portal_dir: portalDir,
    portal_repo: developerCtx,
    branch_exists: true,
    previous_review_feedback:
      '👥 上一轮 atomgit PR 上**维护者**留下的人工评审意见 — 请逐条针对反馈精准修源代码,' +
      '不要重新发挥,不要绕过任何一条。修完后所有改动会被 force-push 回同一 PR 分支。\n\n' +
      fetched.markdown,
  },
  instruction:
    `根据 atomgit PR 上维护者评审反馈,在 portal 仓 (${portalDir}) 里**精准修源代码**,把修复说明写入 ${implFile}。` +
    `所有改动用 Edit / Write,不要 git commit / push。`,
  workDir: portalDir,
  logDir: workDir,
  outputFile: implFile,
});

// 把 developer 修复说明也评论出来
const implMd = await fs.readFile(implFile, 'utf8');
const implCommentBody = `### 💻 维护者评审修复 (第 ${rounds} 轮)\n\n${implMd}`;
await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: implCommentBody,
});

// 同步把"怎么改的"也回评到 atomgit PR — 留评审的维护者多半在 atomgit 那边,
// 让他们直接在原 PR 上看到 dev agent 的回应,不用切回 GH 协调 issue。
// 用 PR 级评论端点(POST /pulls/N/comments),**不要**用 issue endpoint:atomgit 的
// issue 和 PR 编号不共享(参见 atomgit-api.js addPullRequestComment 注释)— 误用会污染
// 同号 issue(gzbang/vue-test#2 案)。回评失败不阻塞主流程 — GH 这边已经有完整记录,
// push 也会继续。
//
// scope:仅本次评论调用临时把 ATOMGIT_TOKEN swap 到 ROBOT_TOKEN,让评论署名跟 commit
// author(w-robot)对齐(ADR-0029)。完事立即还原 — 后面 pushToRemote 仍需要管理员
// ATOMGIT_TOKEN(单 token push 模型,详见 lib/portal-clone.js)。
const _origAtomgitToken = process.env.ATOMGIT_TOKEN;
if (process.env.ATOMGIT_ROBOT_TOKEN) {
  process.env.ATOMGIT_TOKEN = process.env.ATOMGIT_ROBOT_TOKEN;
  logStage('incorporate-review', 'using ATOMGIT_ROBOT_TOKEN (w-robot) for the upcoming PR comment only');
}
try {
  await atomgitAddPRComment({
    owner: env.portalOwner,
    repo: env.portalRepo,
    pull_number: state.portal_pr_number,
    body: implCommentBody,
  });
  logStage('incorporate-review', `✓ 回评 atomgit PR #${state.portal_pr_number}`);
} catch (e) {
  logStage('incorporate-review', `(回评 atomgit PR 失败,不影响主流程: ${e.message})`);
} finally {
  process.env.ATOMGIT_TOKEN = _origAtomgitToken;
}

// 检查实际产生了 diff 没有 — 没有就别 commit/push(developer 可能判定不需要改)
const stat = await diffAgainstDefault({
  dir: portalDir,
  defaultBranch: env.portalDefaultBranch,
});

let pushed = false;
if (!stat.trim()) {
  const noChangeBody =
    `ℹ️ 第 ${rounds} 轮维护者评审纳入:developer 判定无需改动(diff 为空),不重新 push PR。\n` +
    `如果你认为应该改,请追加更具体的评审意见后再次评论 \`/incorporate-review\`。`;
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: noChangeBody,
  });
  // 同步回评 atomgit PR — 维护者主要在 atomgit 那边盯 PR,这里不发就只剩"💻 修改点摘要"
  // 一条,看不出本轮是不是真的做了 push,容易被理解成"机器人卡了"。走 PR 级评论端点
  // (atomgitAddPRComment,理由同上),署名走 ROBOT_TOKEN(ADR-0029,scoped swap)。
  const _origAtomgitToken2 = process.env.ATOMGIT_TOKEN;
  if (process.env.ATOMGIT_ROBOT_TOKEN) {
    process.env.ATOMGIT_TOKEN = process.env.ATOMGIT_ROBOT_TOKEN;
  }
  try {
    await atomgitAddPRComment({
      owner: env.portalOwner,
      repo: env.portalRepo,
      pull_number: state.portal_pr_number,
      body: noChangeBody,
    });
    logStage('incorporate-review', `✓ 回评 atomgit PR #${state.portal_pr_number}(无改动提示)`);
  } catch (e) {
    logStage('incorporate-review', `(回评 atomgit PR 无改动提示失败,不影响主流程: ${e.message})`);
  } finally {
    process.env.ATOMGIT_TOKEN = _origAtomgitToken2;
  }
} else {
  // Build smoke(best-effort,跟 stage 5 同一 lib,append 到同一份 build.log)。
  // 跳过条件:state.build_ok === false —— 上一轮跑过 build 已经失败了,这一轮再跑
  // 大概率还是同一错(install/build 一次要 10-15 分钟),空耗;评论里告知维护者
  // 之前已失败,可去 PR 预览(更权威)验证修复效果。
  // 跑成功 → 把 state.build_ok 更新成 true(这一轮把上一轮的 build 失败修好了);
  // 跑失败 → state.build_ok=false,下一轮会自动跳过。
  // 不阻塞 push —— stage 5 也是 best-effort,这里保持一致。
  const buildLogFile = path.join(workDir, 'build.log');
  if (state.build_ok === false) {
    logStage('incorporate-review', 'state.build_ok=false → 跳过 build smoke(上轮已失败,本轮直接 push)');
    await addIssueComment({
      owner: env.owner,
      repo: env.repo,
      issue_number: env.issueNumber,
      body:
        `### ⏭ Build Smoke 跳过 (第 ${rounds} 轮)\n\n` +
        `上一次 build smoke 已失败(\`state.build_ok=false\`),本轮跳过以节省时间(install+build ~10-15 分钟)。\n` +
        `修复效果以 PR 预览部署为准;如确认 build 已修好,可关闭 issue 后重新 \`/accept\` 让 stage 5 重新校验。`,
    });
  } else {
    logStage('incorporate-review', 'run build smoke');
    const { buildOk, phase, tail } = await runBuildSmoke({
      portalDir,
      logFile: buildLogFile,
      logger: (msg) => logStage('build', msg),
    });
    await writeState(env.issueNumber, {
      build_ok: buildOk,
      build_phase: phase,
      build_log_file: buildLogFile,
    });
    await addIssueComment({
      owner: env.owner,
      repo: env.repo,
      issue_number: env.issueNumber,
      body: formatBuildSmokeComment({
        buildOk,
        phase,
        tail,
        header: `🏗 Build Smoke (评审后,第 ${rounds} 轮)`,
      }),
    });
  }

  // commit 标题沿用 stage 6 起的 PR 标题(pr.title 是上面已拿到的 atomgit PR 当前标题)。
  // 原因:commitAll 走 `reset --mixed` + 重新 commit,force-push 后会**完全覆盖**远端
  // commit message — 如果这里另起一个 `fix(review): ...` 前缀,维护者看到的 commit
  // 标题会随每轮评审反复变化,既丢失 stage 6 推断好的 conventional type,也让 PR
  // 时间线噪声大。沿用 pr.title 是最稳的选择:PR 标题与 commit 标题对齐,反复评审
  // 也只改正文不改标题。
  const commitMsg = pr.title;

  const committed = await commitAll({
    dir: portalDir,
    message: commitMsg,
    defaultBranch: env.portalDefaultBranch,
  });
  if (!committed) {
    logStage('incorporate-review', 'commitAll 报告无改动(commit 跳过)');
  } else {
    await pushToRemote({
      dir: portalDir,
      owner: env.portalOwner,
      repo: env.portalRepo,
      branch,
      force: true,
    });
    pushed = true;
    logStage('incorporate-review', `✅ pushed to ${branch}`);
  }

  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: pushed
      ? `### ✅ PR 已更新 (第 ${rounds} 轮维护者评审)\n\n` +
        `- ${state.portal_pr_url}\n` +
        `- 分支: \`${branch}\`(force-push)\n` +
        `- 维护者请重新 review;若仍有问题,再留评审后评论 \`/incorporate-review\`。`
      : `⚠️ 第 ${rounds} 轮维护者评审纳入:developer 产生了 diff 但 commit 失败,详见 workflow 日志。`,
  });
}

// 写回 cursor — 严格用 fetched.latest_created_at(本轮最后一条评论的时间),
// 这样下一轮 /incorporate-review 不会重复拉同一条;若 latest 为 null(本分支不会进这里,
// 因为前面已 short-circuit)兜底沿用旧 cursor
await writeState(env.issueNumber, {
  stage: state.stage || 'pr-created',
  last_incorporated_review_at: fetched.latest_created_at || cursor,
  review_incorporation_rounds: rounds,
  last_incorporate_attempt_at: new Date().toISOString(),
  review_feedback_file: feedbackFile,
  review_impl_file: implFile,
  review_pushed: pushed,
});

logStage('incorporate-review', `✅ done (round=${rounds} pushed=${pushed})`);
