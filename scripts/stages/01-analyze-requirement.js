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
  extractChangeType,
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

// 抽 `**Change Type**:` marker(由 requirement-analyst 强制要求填写)→ 持久化到
// state.json,stage 6 push-pr 优先用它做 conventional commit / PR title 前缀,
// 不再从 git diff 反推 feat/fix(diff 启发式无法区分缺陷修复 vs 新功能)。
const requirementsMd = await fs.readFile(outputFile, 'utf8');
const changeType = extractChangeType(requirementsMd);
if (!changeType) {
  logStage('requirement', '⚠ 未抽到合法 Change Type,stage 6 将回落到 label/diff 启发式');
}

await writeState(env.issueNumber, {
  stage: 'requirement',
  requirements_file: outputFile,
  change_type: changeType,
});

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:requirement',
});

logStage('requirement', '✅ done');
