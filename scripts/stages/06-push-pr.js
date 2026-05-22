#!/usr/bin/env node
// Stage 6: commit + push portal feature branch + 提 PR
//
// 输入: portal_dir (有未 commit 的改动)
// 输出: PR URL (评论里给运营贴一个 "手动跑预览" 的提示链接)
// 副作用:
//   - portal 仓本地 commit
//   - 推到 AtomGit feature/issue-N
//   - createPullRequest / updatePullRequest
//   - state.json.stage = 'pr-created' + portal_pr_url
//
// NOTE: 预览部署当前是**手动触发**(ADR-0009 过渡期)。本 stage 不再自动 dispatch
//       preview-deploy,改为在评论里提示运营自己跑 workflow_dispatch。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { commitAll, pushToRemote, diffAgainstDefault, recoverFeatureBranch } from '../lib/portal-clone.js';
import {
  createPullRequest,
  updatePullRequest,
  listPullRequests,
  PullRequestAlreadyExistsError,
} from '../lib/atomgit-api.js';
import {
  addIssueComment,
  setStageLabel,
  getIssue,
} from '../lib/github-api.js';
import { parseEnv, logStage } from '../lib/stage-common.js';
import { readFile, writeState } from '../lib/work-context.js';

const env = parseEnv();
let portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

const branch = `feature/issue-${env.issueNumber}`;

// /retry-pr 自愈:clone-portal 步骤在 push-pr 路径被 if 跳过,且上一轮 runner 的 cache
// 偶尔会消失(实测 run #12 cwd 不存在 → spawn git ENOENT)。这里探测 .git 缺失就走
// recoverFeatureBranch:fresh clone + fetch 远端 feature 分支(上一轮 stage 6 即便失败
// 也通常已经 push 过脏 commit,远端分支存在)。后续 commitAll 的 reset --mixed 路径会
// 把内容退回 working tree,cleanWorkflowArtifacts 把 opencode 副产物清掉,重新提单一 commit。
const gitDirExists = await fs.access(path.join(portalDir, '.git')).then(() => true).catch(() => false);
logStage('push-pr', `PORTAL_DIR=${portalDir} .git=${gitDirExists ? '存在' : '缺失'}`);
if (!gitDirExists) {
  logStage('push-pr', `cache ${portalDir} 不可用(.git 缺失)→ 自愈:clone + 从远端拉 ${branch}`);
  portalDir = await recoverFeatureBranch({
    owner: env.portalOwner,
    repo: env.portalRepo,
    defaultBranch: env.portalDefaultBranch,
    featureBranch: branch,
  });
}

const stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });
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
const issue = await getIssue({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
});
const commitMsg =
  `feat: implement issue #${env.issueNumber} - ${issue.title}\n\n` +
  `来自 portal-workflow #${env.issueNumber},自动化产出。\n` +
  `详细 review / decisions: ${issue.html_url}`;

const committed = await commitAll({ dir: portalDir, message: commitMsg, defaultBranch: env.portalDefaultBranch });
if (!committed) {
  logStage('push-pr', '无新改动可 commit,跳过 push');
}
await pushToRemote({ dir: portalDir, owner: env.portalOwner, repo: env.portalRepo, branch, force: true });

// 准备 PR body — 从 requirements / design / test-results 摘要
const requirements = (await readFile(env.issueNumber, 'requirements.md')) || '';
const design = (await readFile(env.issueNumber, 'architecture-design.md')) || '';
const testResults = (await readFile(env.issueNumber, 'test-results.md')) || '';
const stateBuild = JSON.parse(await fs.readFile(path.join('/tmp/portal-workflow', String(env.issueNumber), 'state.json'), 'utf8'));

const prTitle = `feat: ${issue.title} (portal-workflow#${env.issueNumber})`;
const prBody = [
  `## 关联`,
  `- 协调 issue: ${issue.html_url}`,
  ``,
  `## 需求摘要`,
  excerpt(requirements, 60),
  ``,
  `## 设计概览`,
  excerpt(design, 80),
  ``,
  `## 自动化校验`,
  `- Build smoke: ${stateBuild.build_ok ? '✅ 通过' : `⚠️ 失败 (${stateBuild.build_phase} 阶段)`}`,
  `- 测试结果: ${/✅\s*全部通过/.test(testResults) ? '✅ 全部通过' : (/⚠️|❌/.test(testResults) ? '⚠️ 见 test-results.md' : 'N/A')}`,
  ``,
  `## 预览`,
  `预览部署当前为**手动触发**(过渡期,见 ADR-0009)。`,
  `reviewer 请到协调 issue (${issue.html_url}) 拿 workflow_dispatch 链接 + 参数。`,
  ``,
  `---`,
  `_本 PR 由 portal-workflow 自动化流程生成。reviewer 请先审 commit,然后访问预览验收。_`,
].join('\n');

logStage('push-pr', `create/update PR ${env.portalOwner}/${env.portalRepo} ${branch} -> ${env.portalDefaultBranch}`);

let pr;
try {
  pr = await createPullRequest({
    owner: env.portalOwner,
    repo: env.portalRepo,
    title: prTitle,
    body: prBody,
    head: branch,
    base: env.portalDefaultBranch,
  });
} catch (e) {
  if (e instanceof PullRequestAlreadyExistsError) {
    logStage('push-pr', `PR exists #${e.existingNumber}, update`);
    pr = await updatePullRequest({
      owner: env.portalOwner,
      repo: env.portalRepo,
      number: e.existingNumber,
      title: prTitle,
      body: prBody,
    });
    if (!pr) pr = { number: e.existingNumber };
  } else {
    const list = await listPullRequests({
      owner: env.portalOwner,
      repo: env.portalRepo,
      head: branch,
      state: 'open',
    });
    if (list.length > 0) {
      logStage('push-pr', `createPR 失败但 list 找到 #${list[0].number},fallback update`);
      pr = await updatePullRequest({
        owner: env.portalOwner,
        repo: env.portalRepo,
        number: list[0].number,
        title: prTitle,
        body: prBody,
      });
      if (!pr) pr = list[0];
    } else {
      throw e;
    }
  }
}

const prNumber = pr.number;
const prUrl = pr.html_url || pr.url || `https://atomgit.com/${env.portalOwner}/${env.portalRepo}/pulls/${prNumber}`;
logStage('push-pr', `✅ PR #${prNumber}: ${prUrl}`);

await writeState(env.issueNumber, {
  stage: 'pr-created',
  portal_branch: branch,
  portal_pr_number: prNumber,
  portal_pr_url: prUrl,
});

// 拼一条"手动跑预览"的快捷链接(workflow_dispatch URL)
const previewDispatchUrl =
  `${process.env.GITHUB_SERVER_URL || 'https://github.com'}` +
  `/${env.owner}/${env.repo}/actions/workflows/preview-deploy.yml`;
const previewHint =
  `## 🚀 PR 已提交\n\n` +
  `- AtomGit PR: ${prUrl}\n` +
  `- 分支: \`${branch}\`\n\n` +
  `### 🛠 预览部署(手动触发)\n` +
  `预览当前为**手动跑**(ADR-0009 过渡期)。点这里跑 workflow_dispatch:\n\n` +
  `→ ${previewDispatchUrl}\n\n` +
  `参数: \`action=deploy\`, \`pr=${prNumber}\`, \`issue=${env.issueNumber}\``;

await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: previewHint,
});

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:pr-created',
});

function excerpt(md, lines) {
  if (!md) return '_(空)_';
  return md.split('\n').slice(0, lines).join('\n');
}
