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
  rebaseOntoDefault,
} from '../lib/portal-clone.js';
import {
  getPullRequest,
  updatePullRequest,
  addPullRequestComment as atomgitAddPRComment,
} from '../lib/atomgit-api.js';
import { runBuildSmoke, formatBuildSmokeComment } from '../lib/build-smoke.js';
import { buildPrBody } from '../lib/portal-pr-body.js';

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

// rebase 到 origin/<default> 最新 — 必须在 developer agent 跑之前。
// 否则后续 commitAll 的 reset --mixed origin/<default> 会 silently swallow 上游变更
// (HEAD 强制移到 master-new,但 working tree 仍是 master-old + 我们 patch → add+commit 出
// 的 patch = -(master 新变更) + 我们 patch,把别人的工作擦掉)。
// 三种情况:
//   - up-to-date / 自动合并成功:working tree 已正确,正常进 developer
//   - 冲突:已 reset 到 master-new,非冲突文件恢复我们的版本,冲突文件保持 master 新版,
//     冲突详情拼成 upstream_conflict_feedback 字段,塞给 developer 让它重写冲突文件
//     (详见 lib/portal-clone.js rebaseOntoDefault 头部注释)
logStage('incorporate-review', `rebase ${branch} onto origin/${env.portalDefaultBranch}`);
const rebaseResult = await rebaseOntoDefault({
  dir: portalDir,
  owner: env.portalOwner,
  repo: env.portalRepo,
  defaultBranch: env.portalDefaultBranch,
});
const upstreamSha = rebaseResult.upstream_sha;
logStage(
  'incorporate-review',
  `rebase 结果 reason=${rebaseResult.reason} upstream=${upstreamSha?.slice(0, 8)} ` +
    `conflicts=${rebaseResult.conflictFiles?.length || 0}`
);

let upstreamConflictFeedback = '';
if (rebaseResult.reason === 'conflict' && rebaseResult.conflictFiles.length > 0) {
  // 拼 feedback 给 developer:解释自动处理了什么 + 列每个冲突文件的 master 新版 vs 我们旧版
  const conflictHeader =
    `🔀 **上游 master 在你上轮提交之后又有合入(\`${upstreamSha.slice(0, 8)}\`),git rebase 检测到下面这些文件冲突**\n\n` +
    `自动处理:\n` +
    `- 工作树已 reset 到 \`origin/${env.portalDefaultBranch}\` 最新\n` +
    `- 你上一轮改过的**非冲突文件**已自动恢复(保持你之前的实现)\n` +
    `- 下列**冲突文件**目前是 **master 新版**(你之前的版本已被覆盖,见下方对照)\n\n` +
    `你必须:\n` +
    `1. 重新评估冲突文件的实现 — **不要**简单覆盖回你之前的版本(会撤销 master 的合入)\n` +
    `2. 仍然要满足 \`previous_review_feedback\` 里维护者的评审反馈\n` +
    `3. 改完正常交付,后续 force-push 会基于 \`${upstreamSha.slice(0, 8)}\` 重新生成单 commit\n\n`;
  const conflictBlocks = rebaseResult.conflictFiles
    .map(
      (c) =>
        `### 冲突文件:\`${c.path}\`\n\n` +
        `**master 新版**(已落到你 working tree):\n` +
        '```\n' +
        c.theirs_excerpt +
        '\n```\n\n' +
        `**你上一轮的版本**(已被覆盖,仅供参考):\n` +
        '```\n' +
        c.ours_excerpt +
        '\n```\n'
    )
    .join('\n---\n\n');
  upstreamConflictFeedback = conflictHeader + conflictBlocks;

  // 同时回评协调 issue,让提交者/维护者第一时间知道发生了 upstream 冲突自动处理
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      `### 🔀 上游 master 冲突自动处理 (第 ${rounds} 轮)\n\n` +
      `本轮 \`/incorporate-review\` 把 PR rebase 到 \`origin/${env.portalDefaultBranch}\` ` +
      `(\`${upstreamSha.slice(0, 8)}\`)时检测到 **${rebaseResult.conflictFiles.length}** 个文件冲突:\n\n` +
      rebaseResult.conflictFiles.map((c) => `- \`${c.path}\``).join('\n') +
      `\n\n非冲突文件已自动保留你之前的实现;冲突文件已替换为 master 新版,` +
      `developer 会基于评审反馈 + 新 master 重新调整。`,
  });
}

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
// testResults 在本 stage 不喂给 developer(评审反馈才是这一轮的输入),但 push 完后
// updatePullRequest 重算 PR body 时需要它来渲染"自动化校验/单元测试"段
const testResults = (await readFile(env.issueNumber, 'test-results.md')) || '';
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
    // 仅 rebase 检测到冲突时非空 — developer.md 描述了如何处理(重写冲突文件,不要回退)
    upstream_conflict_feedback: upstreamConflictFeedback,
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
  // 跟踪本轮"最终生效"的 build_ok 值,push 后 updatePullRequest 用它刷新 PR body 的自动化校验段。
  // 跳过 smoke → 保留 state 中旧值(state.build_ok=false);跑了 smoke → 用 runBuildSmoke 返回值。
  let currentBuildOk = state.build_ok;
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
    currentBuildOk = buildOk;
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

    // 代码已变更 + force-push 后,PR body 里的"自动化校验"段需要刷新:
    //   - build_ok 可能从上一轮的 false → 这一轮 true(修好了);
    //   - 本轮 rebase 到了新的 upstream sha,reviewer 看 PR 时一眼能知道基线;
    // 否则 PR body 永远卡在 stage 6 那一刻的快照(reviewer 看到"build 失败"以为还没修)。
    // 失败不阻塞 — push 已成功是主结果,body 没刷新让维护者从 commit 列表也能看出本轮。
    const rawPortalIssue = process.env.PORTAL_ISSUE_NUMBER;
    if (rawPortalIssue && /^\d+$/.test(rawPortalIssue)) {
      const portalIssueUrl =
        `https://atomgit.com/${env.portalOwner}/${env.portalRepo}/issues/${Number(env.portalIssueNumber)}`;
      const refreshedBody = buildPrBody({
        portalIssueUrl,
        requirements,
        design,
        testResults,
        build_ok: currentBuildOk,
        upstream_sha: upstreamSha,
        upstream_default_branch: env.portalDefaultBranch,
      });
      try {
        await updatePullRequest({
          owner: env.portalOwner,
          repo: env.portalRepo,
          number: state.portal_pr_number,
          body: refreshedBody,
        });
        logStage('incorporate-review', `✓ refreshed PR #${state.portal_pr_number} body (build_ok=${currentBuildOk} upstream=${upstreamSha?.slice(0, 8)})`);
      } catch (e) {
        logStage('incorporate-review', `(refresh PR body 失败,不影响主流程: ${e.message})`);
      }
    } else {
      logStage('incorporate-review', '(PORTAL_ISSUE_NUMBER 缺失,跳过 PR body 刷新)');
    }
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
