#!/usr/bin/env node
// Stage 1: 需求分析
//
// 输入: 本仓 GitHub issue (title + body)
// 输出: /tmp/portal-workflow/<issue>/requirements.md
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
  harvestDecisions,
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
      owner: env.portalOwner,
      repo: env.portalRepo,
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

const adrs = await harvestDecisions({
  outputFile,
  title: `Issue #${env.issueNumber} - 需求分析阶段决策`,
  issueRef: `${env.owner}/${env.repo}#${env.issueNumber}`,
});
if (adrs.length) {
  logStage('requirement', `captured ${adrs.length} ADR(s): ${adrs.map((a) => a.id).join(', ')}`);
}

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
