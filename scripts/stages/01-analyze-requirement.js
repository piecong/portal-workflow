#!/usr/bin/env node
// Stage 1: 需求分析
//
// 输入: 本仓 GitHub issue (title + body)
// 输出: $HOME/portal-workflow-data/work/<issue>/requirements.md(work-context.workDir(N))
// 副作用:
//   - 评论 issue
//   - state.json.stage = 'requirement'
//   - 标 issue label stage:requirement
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runOpencode } from '../lib/opencode-run.js';
import { getIssue, setStageLabel } from '../lib/github-api.js';
import {
  parseEnv,
  agentPromptFile,
  commentAgentOutput,
  logStage,
} from '../lib/stage-common.js';
import { ensureWorkDir, writeState } from '../lib/work-context.js';

const env = parseEnv();
const workDir = await ensureWorkDir(env.issueNumber);
const outputFile = path.join(workDir, 'requirements.md');
logStage('requirement', `issue=${env.issueNumber}, workDir=${workDir}`);

const issue = await getIssue({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
});

await runOpencode({
  promptFile: agentPromptFile('requirement-analyst'),
  context: {
    issue: {
      title: issue.title,
      body: issue.body || '(no body)',
      number: issue.number,
      user: issue.user?.login,
    },
    portal_repo: {
      alias: env.portal.alias,
      display_name: env.portal.display_name,
      website_url: env.portal.website_url,
      owner: env.portalOwner,
      repo: env.portalRepo,
      default_branch: env.portalDefaultBranch,
      host: env.portalHost,
      url: env.portalUrl,
      note: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub,请勿用 gh / GitHub URL 引用',
    },
  },
  instruction: '基于 issue 内容,产出需求分析文档。',
  workDir,
  outputFile,
});

await commentAgentOutput({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  outputFile,
});

// 注:agent 输出末尾的 **Decision** 段仅展示在 issue 评论里(供提交者 / reviewer 阅读),
// 不自动追加到 docs/decisions.md。ADR 只记跨需求长期生效的决策,见 ADR-0013。

await writeState(env.issueNumber, {
  stage: 'requirement',
  requirements_file: outputFile,
});

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:requirement',
});

logStage('requirement', '✅ done');
