#!/usr/bin/env node
// Stage 1: 需求分析。
// 输入优先级:atomgit 上最新 portal-draft 评论(4 段结构化,首选)→ 降级 GH mirror issue body。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runOpencode } from '../lib/opencode-run.js';
import { getIssue, setStageLabel } from '../lib/github-api.js';
import { listIssueComments as atomgitListIssueComments } from '../lib/atomgit-api.js';
import { parseMirrorMarker } from 'portal-registry';
import {
  parseEnv,
  agentPromptFile,
  commentAgentOutput,
  buildPortalAgentContext,
  logStage,
} from '../lib/stage-common.js';
import { extractChangeType } from '../lib/agent-output-parser.js';
import { ensureWorkDir, writeState } from '../lib/work-context.js';

const DRAFT_MARKER_RE = /<!--\s*portal-draft\s+v(\d+)\s*-->/i;

// 找版本号最高的 portal-draft 评论。
function findLatestDraftComment(comments) {
  let best = null;
  for (const c of comments || []) {
    const body = c && c.body;
    if (!body) continue;
    const m = body.match(DRAFT_MARKER_RE);
    if (!m) continue;
    const v = Number(m[1]);
    if (!Number.isFinite(v)) continue;
    if (!best || v > best.version) {
      best = { version: v, body };
    }
  }
  return best;
}

const env = parseEnv();
const workDir = await ensureWorkDir(env.issueNumber);
const outputFile = path.join(workDir, 'requirements.md');
logStage('requirement', `issue=${env.issueNumber}, workDir=${workDir}`);

const issue = await getIssue({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
});

// 优先 /draft 草案(4 段结构化,质量高于原始 body)。mirror marker 没有就直接用 body。
let issueBody = issue.body || '(no body)';
const atomgitRef = parseMirrorMarker(issue.body);
if (atomgitRef) {
  try {
    const comments = await atomgitListIssueComments({
      owner: atomgitRef.owner,
      repo: atomgitRef.repo,
      issue_number: atomgitRef.number,
    });
    const draft = findLatestDraftComment(comments);
    if (draft) {
      issueBody = draft.body;
      logStage('requirement', `✓ using atomgit draft v${draft.version} as input (atomgit ${atomgitRef.owner}/${atomgitRef.repo}#${atomgitRef.number})`);
    } else {
      logStage('requirement', `· atomgit ${atomgitRef.owner}/${atomgitRef.repo}#${atomgitRef.number} 无 portal-draft 评论,使用 GH issue body`);
    }
  } catch (e) {
    logStage('requirement', `⚠ 拉 atomgit 评论失败,降级使用 GH issue body: ${e.message}`);
  }
} else {
  logStage('requirement', `· GH issue body 无 mirror-of marker,直接用 GH issue body`);
}

await runOpencode({
  promptFile: agentPromptFile('requirement-analyst'),
  context: {
    issue: {
      title: issue.title,
      body: issueBody,
      number: issue.number,
      user: issue.user?.login,
    },
    portal_repo: buildPortalAgentContext(env, 'analyst'),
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

// stage 6 push-pr 优先用 Change Type 做 conventional commit 前缀(diff 启发式分不清 fix/feat)。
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
