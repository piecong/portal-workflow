#!/usr/bin/env node
// Stage 7: /incorporate-review follow-up 命令 — 拉 atomgit PR 上的人工评审,喂给 developer
// 做窄改,force-push 回同一分支(PR 不重建,stage label 仍是 pr-created)。
// 维护者评审反馈和 stage 03/04 的反馈走同一字段(previous_review_feedback),用 prefix 区分来源。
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
  readAgentRoleDesc,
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

// 用 atomgit PR.head.ref 而非 state.portal_branch — /retry-pr 后 stage 6 可能重建过分支。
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

// bot 评论(openeuler-ci-bot / w-robot 自己的回评等)由 atomgit-pr-reviews 按 /bot/i 自动过滤。
const fetched = await fetchPullRequestReviewFeedback({
  owner: env.portalOwner,
  repo: env.portalRepo,
  pull_number: state.portal_pr_number,
  since: cursor,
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
      `### 📭 PR Review意见纳入 (第 ${rounds} 轮)\n\n` +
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

// /incorporate-review 路径 workflow 不跑 clone-portal step,自己 recover。
logStage('incorporate-review', `恢复 feature 分支 ${branch} 到本地 working copy`);
const portalDir = await recoverFeatureBranch({
  owner: env.portalOwner,
  repo: env.portalRepo,
  defaultBranch: env.portalDefaultBranch,
  featureBranch: branch,
});

// 必须在 developer 跑之前 rebase,否则 commitAll 的 reset --mixed 会 silent revert 上游变更。
// 冲突由 rebaseOntoDefault 自动处理 + 拼出 upstream_conflict_feedback 喂给 developer 重写。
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

await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body:
    `### 📥 PR Review意见纳入 (第 ${rounds} 轮)\n\n` +
    `从 AtomGit PR ${state.portal_pr_url} 拉到 **${fetched.counts.total}** 条新评审 ` +
    `(行内 ${fetched.counts.inline} / 一般 ${fetched.counts.general}),正在让 \`developer\` 据此修正源代码…\n\n` +
    fetched.markdown_slim,
});

const requirements = (await readFile(env.issueNumber, 'requirements.md')) || '';
const design = (await readFile(env.issueNumber, 'architecture-design.md')) || '';
// 不喂 developer,留给后面 updatePullRequest 刷新 PR body 用。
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
    upstream_conflict_feedback: upstreamConflictFeedback,
  },
  instruction:
    `根据 atomgit PR 上维护者评审反馈,在 portal 仓 (${portalDir}) 里**精准修源代码**,把修复说明写入 ${implFile}。` +
    `所有改动用 Edit / Write,不要 git commit / push。`,
  workDir: portalDir,
  logDir: workDir,
  outputFile: implFile,
});

const implMd = await fs.readFile(implFile, 'utf8');
const implCommentBody = `### 💻 PR Review意见修复 (第 ${rounds} 轮)\n\n${implMd}`;
await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: implCommentBody,
});

// 回评走 PR 级 endpoint 让 atomgit 那边的维护者直接看到响应。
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
}

const stat = await diffAgainstDefault({
  dir: portalDir,
  defaultBranch: env.portalDefaultBranch,
});

let pushed = false;
if (!stat.trim()) {
  const noChangeBody =
    `ℹ️ 第 ${rounds} 轮PR Review意见纳入:developer 判定无需改动(diff 为空),不重新 push PR。\n` +
    `如果你认为应该改,请追加更具体的评审意见后再次评论 \`/incorporate-review\`。`;
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: noChangeBody,
  });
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
  }
} else {
  // build smoke 跟 stage 5 共用 lib(append 同一份 build.log)。
  // state.build_ok=false 时跳过,避免每轮重复跑同一个失败的 install/build(~10-15min)。
  const buildLogFile = path.join(workDir, 'build.log');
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

  // 沿用 PR 标题做 commit message — force-push 完全覆盖远端 commit,
  // 反复评审只改正文不改标题,避免 conventional type 在每轮抖动。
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

    // push 后刷新 PR body — 让 build_ok 变化 + 新 rebase sha 反映出来,不卡在 stage 6 快照。
    const rawPortalIssue = process.env.PORTAL_ISSUE_NUMBER;
    if (rawPortalIssue && /^\d+$/.test(rawPortalIssue)) {
      // gitcode 域名才能让 atomgit CI 做 PR↔Issue 自动关联,跟 stage 06 同源。
      const portalIssueUrl =
        `https://gitcode.com/${env.portalOwner}/${env.portalRepo}/issues/${Number(env.portalIssueNumber)}`;
      const refreshedBody = buildPrBody({
        portalIssueUrl,
        requirements,
        design,
        testResults,
        build_ok: currentBuildOk,
        upstream_sha: upstreamSha,
        upstream_default_branch: env.portalDefaultBranch,
        ai_prompt: await readAgentRoleDesc(['developer']),
      });
      try {
        await updatePullRequest({
          owner: env.portalOwner,
          repo: env.portalRepo,
          number: state.portal_pr_number,
          body: refreshedBody,
          accepterToken: true,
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
      : `⚠️ 第 ${rounds} 轮PR Review意见纳入:developer 产生了 diff 但 commit 失败,详见 workflow 日志。`,
  });
}

// cursor 走本轮最后一条评论的时间,确保下一轮不重复拉。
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
