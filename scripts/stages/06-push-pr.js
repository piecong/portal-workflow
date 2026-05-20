#!/usr/bin/env node
// Stage 6: commit + push portal feature branch + 提 PR + dispatch 预览部署
//
// 输入: portal_dir (有未 commit 的改动)
// 输出: PR URL + 触发 preview-deploy
// 副作用:
//   - portal 仓本地 commit
//   - 推到 AtomGit feature/issue-N
//   - createPullRequest / updatePullRequest
//   - GitHub repository_dispatch type=preview-deploy
//   - state.json.stage = 'pr-created' + portal_pr_url
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { commitAll, pushToRemote, diffAgainstDefault } from '../lib/portal-clone.js';
import {
  createPullRequest,
  updatePullRequest,
  listPullRequests,
  PullRequestAlreadyExistsError,
} from '../lib/atomgit-api.js';
import {
  addIssueComment,
  setStageLabel,
  dispatchEvent,
  getIssue,
} from '../lib/github-api.js';
import { parseEnv, logStage } from '../lib/stage-common.js';
import { readFile, writeState } from '../lib/work-context.js';

const env = parseEnv();
const portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

const branch = `feature/issue-${env.issueNumber}`;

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

const committed = await commitAll({ dir: portalDir, message: commitMsg });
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
  `部署中,稍后会在本 PR 下评论预览 URL(域名级隔离)。`,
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

await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: `## 🚀 PR 已提交\n\n- AtomGit PR: ${prUrl}\n- 分支: \`${branch}\`\n- 已触发预览部署,稍后会评论预览 URL。`,
});

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:pr-created',
});

// 触发 preview-deploy.yml
logStage('push-pr', 'dispatch preview-deploy');
try {
  await dispatchEvent({
    owner: env.owner,
    repo: env.repo,
    event_type: 'preview-deploy',
    client_payload: {
      issue_number: env.issueNumber,
      portal_owner: env.portalOwner,
      portal_repo: env.portalRepo,
      pr_number: prNumber,
      branch,
    },
  });
} catch (e) {
  // 不阻塞 — 预览部署失败可以手动 workflow_dispatch
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: `⚠️ 预览部署 dispatch 失败:${e.message}。可手动到 Actions 页面跑 preview-deploy workflow_dispatch。`,
  });
}

function excerpt(md, lines) {
  if (!md) return '_(空)_';
  return md.split('\n').slice(0, lines).join('\n');
}
