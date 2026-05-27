#!/usr/bin/env node
// Stage 1: 需求分析
//
// 输入(按优先级):
//   1. atomgit 原 issue 上最新的 `<!-- portal-draft v? -->` 评论(由 /draft 命令产出)
//      → 结构化 4 段模板(背景 / 期望行为 / 验收标准 / 范围),首选
//   2. 降级:GH mirror issue body(走原路径,日志打 warn 提示推荐先 /draft)
// 输出: $HOME/portal-workflow-data/work/<issue>/requirements.md(work-context.workDir(N))
// 副作用:
//   - 评论 issue
//   - state.json.stage = 'requirement'
//   - 标 issue label stage:requirement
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

// 从 atomgit issue 评论列表里找最新 draft 评论(版本号最高)。
// 返回 { version, body } 或 null。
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

// 优先读 atomgit 上的 `/draft` 草案评论 —— 这是 /draft 命令引入后的首选输入
// (4 段结构化模板,质量高于原始 issue body)。
// 反查 atomgit ref:GH mirror issue body 顶部嵌了 `<!-- mirror-of: owner/repo#N -->` marker
// (由 mirror-accepted-issues.js 写入),用 parseMirrorMarker 解析。
let issueBody = issue.body || '(no body)';
let inputSource = 'raw-issue';
let draftVersion = null;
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
      inputSource = `draft-v${draft.version}`;
      draftVersion = draft.version;
      logStage('requirement', `✓ using atomgit draft v${draft.version} as input (atomgit ${atomgitRef.owner}/${atomgitRef.repo}#${atomgitRef.number})`);
    } else {
      logStage('requirement', `⚠ atomgit ${atomgitRef.owner}/${atomgitRef.repo}#${atomgitRef.number} 没有 portal-draft 评论,降级使用 GH issue body(推荐维护者先评论 /draft 校准需求)`);
    }
  } catch (e) {
    logStage('requirement', `⚠ 拉 atomgit 评论失败,降级使用 GH issue body: ${e.message}`);
  }
} else {
  logStage('requirement', `⚠ GH issue body 没有 mirror-of marker,无法反查 atomgit issue,直接用 GH issue body`);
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
    input_source: inputSource,
    draft_version: draftVersion,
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
  input_source: inputSource,
  draft_version: draftVersion,
});

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:requirement',
});

logStage('requirement', '✅ done');
