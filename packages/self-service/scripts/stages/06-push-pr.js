#!/usr/bin/env node
// Stage 6: commit + push + 提 PR + 派发 preview-deploy。
// preview-deploy payload 必须含 portal_owner/portal_repo,否则去错 atomgit 仓查 head。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { commitAll, pushToRemote, diffAgainstDefault, recoverFeatureBranch } from '../lib/portal-clone.js';
import {
  createPullRequest,
  updatePullRequest,
  listPullRequests,
  PullRequestAlreadyExistsError,
  atomgitPrWebUrl,
  addIssueComment as atomgitAddComment,
} from '../lib/atomgit-api.js';
import {
  addIssueComment,
  setStageLabel,
  getIssue,
  dispatchEvent,
} from '../lib/github-api.js';
import { parseEnv, logStage, readAgentRoleDesc } from '../lib/stage-common.js';
import { readFile, writeState, readState } from '../lib/work-context.js';
import { buildPrBody } from '../lib/portal-pr-body.js';

const env = parseEnv();
let portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

// 用 portal 仓的 atomgit issue 号而非协调号 — atomgit reviewer 看分支名要能对应自己仓的 issue。
const branch = `feature/issue-${env.portalIssueNumber}`;

// /retry-pr 路径 clone-portal step 被跳过,cache 可能 .git 缺失或 HEAD 不在 feature 分支
// (HEAD=master + working tree=master 会让 diff 必空,误报"无改动")。两种情况都走 recover。
const gitDirExists = await fs.access(path.join(portalDir, '.git')).then(() => true).catch(() => false);
let onFeatureBranch = false;
if (gitDirExists) {
  try {
    const headRef = execSync('git rev-parse --abbrev-ref HEAD', { cwd: portalDir }).toString().trim();
    onFeatureBranch = headRef === branch;
    logStage('push-pr', `PORTAL_DIR=${portalDir} .git=存在 HEAD=${headRef}`);
  } catch (e) {
    logStage('push-pr', `PORTAL_DIR=${portalDir} .git=存在 但 rev-parse 失败: ${e.message}`);
  }
} else {
  logStage('push-pr', `PORTAL_DIR=${portalDir} .git=缺失`);
}
if (!gitDirExists || !onFeatureBranch) {
  const reason = !gitDirExists ? '.git 缺失' : `HEAD 不在 ${branch}`;
  logStage('push-pr', `cache 不可用(${reason})→ 自愈:clone + 从远端拉 ${branch}`);
  portalDir = await recoverFeatureBranch({
    owner: env.portalOwner,
    repo: env.portalRepo,
    defaultBranch: env.portalDefaultBranch,
    featureBranch: branch,
  });
}

let stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });

// diff 空可能是真没改 或 cache 被前轮 refreshCache 毒化(HEAD ref 在 feature 但指向 master sha)。
// 无法用 cache 状态分辨 — 兜底再 recover 一次,远端拉回 feature 最新内容,空才认定真没改。
if (!stat.trim()) {
  logStage('push-pr', 'diff 为空 → 兜底从 remote recover feature 分支,再次判定');
  try {
    portalDir = await recoverFeatureBranch({
      owner: env.portalOwner,
      repo: env.portalRepo,
      defaultBranch: env.portalDefaultBranch,
      featureBranch: branch,
    });
    stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });
  } catch (e) {
    logStage('push-pr', `recover 失败(${e.message}) — 远端无 ${branch} 分支,确实没 diff`);
  }
}

if (!stat.trim()) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: '⚠️ 检测到 portal 仓没有任何 diff,跳过 push 和 PR(developer 可能判断无需改代码)',
  });
  await writeState(env.issueNumber, { stage: 'pushed-empty', portal_branch: branch });
  process.exit(0);
}

logStage('push-pr', `commit + push ${branch}`);

// ADR-0032:fork ensure 已在 workflow clone-portal 后独立 step 完成,此处仅验证 fork owner 存在。
const forkOwner = process.env.ATOMGIT_FORK_OWNER;
const forkRepo = process.env.ATOMGIT_FORK_REPO;
if (!forkOwner) throw new Error('ATOMGIT_FORK_OWNER not set — ADR-0032 fork model');
if (!forkRepo) throw new Error('ATOMGIT_FORK_REPO not set — ADR-0032 fork model');

const issue = await getIssue({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
});

const state = (await readState(env.issueNumber)) || {};
const commitType = inferCommitType({ stat, issue, changeType: state.change_type });
// 剥掉 `[mirror][<repo>]` 前缀 — 协调侧内部标记,atomgit 那边的 reviewer 看不懂也无意义。
const cleanTitle = issue.title.replace(/^\s*\[([^\]-]+-mirror|mirror)\]\[[^\]]+\]\s*/i, '').replace(/^\s*\[mirror\](?:\[[^\]]+\])?\s*/i, '').trim();
const commitMsg = `${commitType}: ${cleanTitle}`;

const committed = await commitAll({ dir: portalDir, message: commitMsg, defaultBranch: env.portalDefaultBranch });
if (!committed) {
  logStage('push-pr', '无新改动可 commit,跳过 push');
}
await pushToRemote({
  dir: portalDir,
  owner: env.portalOwner,
  repo: env.portalRepo,
  branch,
  force: true,
});

const requirements = (await readFile(env.issueNumber, 'requirements.md')) || '';
const design = (await readFile(env.issueNumber, 'architecture-design.md')) || '';
const testResults = (await readFile(env.issueNumber, 'test-results.md')) || '';

// 关联 issue 两条腿:atomgit createPR 的 `issue` 字段触发"关联 Issue" UI 区块 +
// body 顶部 `resolve <完整 URL>` 兜底渲染。portalIssueNumber 必须存在(非 mirror 路径不支持)。
const prTitle = `${commitType}: ${cleanTitle}`;
const portalIssueNumber =
  process.env.PORTAL_ISSUE_NUMBER && /^\d+$/.test(process.env.PORTAL_ISSUE_NUMBER)
    ? Number(env.portalIssueNumber)
    : null;
if (portalIssueNumber === null) {
  throw new Error(
    'PORTAL_ISSUE_NUMBER 缺失 — 上游 PR body 的"相关 Issue"段是必备的,' +
    '请确认 resolve-portal.js 已从 mirror marker 解出 atomgit 上游 issue 号。'
  );
}
// atomgit CI 只识别 gitcode 域名做 PR↔Issue 自动关联,atomgit.com 不解析。
const portalIssueUrl = `https://gitcode.com/${env.portalOwner}/${env.portalRepo}/issues/${portalIssueNumber}`;
const ai_prompt = await readAgentRoleDesc(['developer']);
const prBody = buildPrBody({
  portalIssueUrl,
  requirements,
  design,
  testResults,
  build_ok: state.build_ok,
  ai_prompt,
});

logStage('push-pr', `create/update PR ${env.portalOwner}/${env.portalRepo} ${forkOwner}:${branch} -> ${env.portalDefaultBranch}`);

// ADR-0032:AtomGit 跨仓 PR 需要两个必填参数:
//   head=username:branch(如 piecong:feature/issue-2) — 跨仓 PR head 格式,裸分支名 AtomGit 只在上游找返回 404
//   fork_path=owner/repo(如 piecong/vue-test-workflow) — 指定 fork 仓库,跨仓必填
const prHead = `${forkOwner}:${branch}`;
const forkPath = `${forkOwner}/${forkRepo}`;
let pr;
const existingList = await listPullRequests({
  owner: env.portalOwner,
  repo: env.portalRepo,
  head: prHead,
  state: 'open',
  accepterToken: true,
  forkPath,
});
if (existingList.length > 0) {
  const existingNumber = existingList[0].number;
  logStage('push-pr', `PR #${existingNumber} 已存在(${prHead}),更新而非新建`);
  pr = await updatePullRequest({
    owner: env.portalOwner,
    repo: env.portalRepo,
    number: existingNumber,
    title: prTitle,
    body: prBody,
    issue: portalIssueNumber,
    accepterToken: true,
  });
  pr = { ...(pr || existingList[0]), number: existingNumber };
} else {
  try {
pr = await createPullRequest({
  owner: env.portalOwner,
  repo: env.portalRepo,
  title: prTitle,
  body: prBody,
  head: prHead,
  base: env.portalDefaultBranch,
  issue: portalIssueNumber,
  accepterToken: true,
  forkPath,
});
  } catch (e) {
    if (e instanceof PullRequestAlreadyExistsError) {
      logStage('push-pr', `PR exists #${e.existingNumber}(list 漏 / 竞态),改 update`);
      pr = await updatePullRequest({
        owner: env.portalOwner,
        repo: env.portalRepo,
        number: e.existingNumber,
        title: prTitle,
        body: prBody,
        issue: portalIssueNumber,
        accepterToken: true,
      });
      pr = { ...(pr || {}), number: e.existingNumber };
    } else {
      throw e;
    }
  }
}

const prNumber = pr.number;
// pr.html_url 偶尔是 legacy /merge_requests/<N> 不可点 — 统一拼 /pull/<N>。
const prUrl = atomgitPrWebUrl({ owner: env.portalOwner, repo: env.portalRepo, number: prNumber });
logStage('push-pr', `✅ PR #${prNumber}: ${prUrl}`);

await writeState(env.issueNumber, {
  stage: 'pr-created',
  portal_branch: branch,
  portal_pr_number: prNumber,
  portal_pr_url: prUrl,
  accepted_by: forkOwner,
});

// preview-deploy 派发失败不抛 — PR 已建是主里程碑,预览失败让 reviewer 自己 retry。
const portalLabel = env.portal.display_name || env.portalRepo;
const runUrlBase =
  `${process.env.GITHUB_SERVER_URL || 'https://github.com'}` +
  `/${env.owner}/${env.repo}/actions/workflows/preview-deploy.yml`;
let previewDispatched = false;
try {
  await dispatchEvent({
    owner: env.owner,
    repo: env.repo,
    event_type: 'preview-deploy',
    client_payload: {
      pr_number: prNumber,
      issue_number: env.issueNumber,
      portal_owner: env.portalOwner,
      portal_repo: env.portalRepo,
      source: 'stage-6-push-pr',
    },
  });
  previewDispatched = true;
  logStage('push-pr', `✓ dispatch(preview-deploy) pr=${prNumber} issue=${env.issueNumber} portal=${env.portalOwner}/${env.portalRepo}`);
} catch (e) {
  logStage('push-pr', `(dispatch preview-deploy 失败,主链路不受影响,reviewer 可手动跑: ${e.message})`);
}

const previewSection = previewDispatched
  ? `### 🚀 预览部署(已自动派发)\n` +
    `preview-deploy workflow 已 dispatch,稍后会在本 issue 追加预览 URL。\n\n` +
    `如长时间无回响,可到 ${runUrlBase} 手动 retry。`
  : `### 🛠 预览部署(自动派发失败,需手动)\n` +
    `请到 ${runUrlBase} 跑 workflow_dispatch:\n` +
    `- action: \`deploy\`\n- pr: \`${prNumber}\`\n- issue: \`${env.issueNumber}\`\n` +
    `- portal_owner: \`${env.portalOwner}\`\n- portal_repo: \`${env.portalRepo}\``;

const prComment =
  `## 🚀 PR 已提交\n\n` +
  `- ${portalLabel} PR: ${prUrl}\n` +
  `- 分支: \`${branch}\`\n\n` +
  previewSection;

await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: prComment,
});

// 回评 atomgit 原 issue:只贴 PR URL + 分支,不贴预览地址(预览由 preview-deploy 直接评 PR)。
const rawPortalIssue = process.env.PORTAL_ISSUE_NUMBER;
if (rawPortalIssue && /^\d+$/.test(rawPortalIssue)) {
  try {
    await atomgitAddComment({
      owner: env.portalOwner,
      repo: env.portalRepo,
      issue_number: Number(rawPortalIssue),
      body: `🚀 已自动提交 PR:${prUrl}\n\n` + `- 分支:\`${branch}\`\n- 合并后会在此 issue 追评。`,
    });
    logStage('push-pr', `✓ 回评 atomgit 原 issue ${env.portalOwner}/${env.portalRepo}#${rawPortalIssue}`);
  } catch (e) {
    logStage('push-pr', `(回评 atomgit 原 issue 失败,不影响主流程: ${e.message})`);
  }
}

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:pr-created',
  oldStage: 'stage:built',
});

// commit type 优先级:state.change_type(stage 1 抽取)> issue label > diff 启发式 > feat。
function inferCommitType({ stat, issue, changeType }) {
  const VALID = new Set(['feat', 'fix', 'docs', 'refactor', 'test', 'chore', 'style', 'perf']);
  if (changeType && VALID.has(changeType)) return changeType;

  const labels = (issue.labels || [])
    .map((l) => (typeof l === 'string' ? l : l && l.name) || '')
    .map((s) => s.toLowerCase());

  const hit = (re) => labels.some((l) => re.test(l));
  if (hit(/^(bug|fix)\b/)) return 'fix';
  if (hit(/^(doc|documentation)\b/)) return 'docs';
  if (hit(/^test\b/)) return 'test';
  if (hit(/^refactor\b/)) return 'refactor';
  if (hit(/^chore\b/)) return 'chore';
  if (hit(/^style\b/)) return 'style';
  if (hit(/^perf\b/)) return 'perf';
  if (hit(/^(feat|feature|enhancement)\b/)) return 'feat';

  // stat 形如:`docs/foo.md | 12 +-----\n src/bar.js | 3 +-`
  const files = (stat || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('|'))
    .map((l) => l.split('|')[0].trim())
    .filter(Boolean);

  if (files.length > 0) {
    const isDoc = (f) => f.endsWith('.md') || f.startsWith('docs/') || /^README/i.test(f);
    const isTest = (f) =>
      /(^|\/)(__tests__|tests?|spec)\//.test(f) || /\.(test|spec)\.[jt]sx?$/.test(f);
    if (files.every(isDoc)) return 'docs';
    if (files.every((f) => isDoc(f) || isTest(f)) && files.some(isTest)) return 'test';
  }

  return 'feat';
}
