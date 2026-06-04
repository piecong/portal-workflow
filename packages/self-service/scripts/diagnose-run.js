#!/usr/bin/env node
// Part A:失败 / 维护者评审后自动追加一条「根因诊断」评论(只诊断不改)。
// 由 self-service.yml / geo-fix.yml 的失败路径调用(continue-on-error),也用于 stage 07 后。
//
// 设计要点:
//   - best-effort:任何异常都吞掉、exit 0,绝不阻塞主失败路径。
//   - 单次 opencode、短超时(默认 8min),失败就静默跳过。
//   - 只产出诊断 + 建议(/retry vs /retrospect vs 人工),不碰任何文件。
//   - RETROSPECT_AUTO_DISABLE 非空时整体跳过(workflow 也有 gate,这里再兜一层)。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { runOpencode } from './lib/opencode-run.js';
import { addIssueComment } from './lib/github-api.js';
import { parseRetrospect } from './lib/agent-output-parser.js';
import { collectRunEvidence } from './lib/run-evidence.js';
import {
  parseEnv,
  agentPromptFile,
  buildPortalAgentContext,
  logStage,
} from './lib/stage-common.js';
import { ensureWorkDir } from './lib/work-context.js';

const DIAGNOSE_TIMEOUT = Number(process.env.RETROSPECT_DIAGNOSE_TIMEOUT_MS || 8 * 60 * 1000);

async function main() {
  if (process.env.RETROSPECT_AUTO_DISABLE) {
    logStage('diagnose', 'RETROSPECT_AUTO_DISABLE 已设,跳过自动诊断');
    return;
  }

  const env = parseEnv();
  const failedStageLabel = process.env.FAILED_STAGE_LABEL || '';
  const portalDir = process.env.PORTAL_DIR || '';

  const { evidenceMarkdown, failedStage } = await collectRunEvidence({
    issueNumber: env.issueNumber,
    failedStageLabel,
    portalDir,
    workDirOverride: process.env.RETROSPECT_WORK_DIR || '',
  });

  if (!evidenceMarkdown || !evidenceMarkdown.trim()) {
    logStage('diagnose', '无可用证据(work 目录为空?),跳过自动诊断');
    return;
  }

  const workDir = await ensureWorkDir(env.issueNumber);
  const outputFile = path.join(workDir, 'retrospect-diagnosis.md');

  logStage('diagnose', `跑 retrospect-analyst(diagnose 模式)failed_stage=${failedStage || '-'}`);
  await runOpencode({
    promptFile: agentPromptFile('retrospect-analyst'),
    context: {
      mode: 'diagnose',
      evidence: evidenceMarkdown,
      portal_repo: buildPortalAgentContext(env, 'reviewer'),
      failed_stage: failedStage || '(未知)',
    },
    instruction:
      '按 retrospect-analyst 协议回溯本次失败,以 diagnose 模式把诊断写入 outputFile。' +
      '不要改任何文件。',
    workDir,
    logDir: workDir,
    outputFile,
    timeoutMs: DIAGNOSE_TIMEOUT,
    label: 'retrospect-diagnose',
  });

  const diagnosis = await fs.readFile(outputFile, 'utf8');
  const { category, confidence } = parseRetrospect(diagnosis);

  // 根据分类给一句尾部行动指引,降低维护者决策成本。
  let hint;
  if (category === 'one-off') {
    hint = '判定疑似一次性抖动 — 通常直接 `/retry` 即可,无需固化。';
  } else if (category === 'workflow-prompt' || category === 'project-doc') {
    const where = category === 'project-doc' ? 'portal 仓的 AGENTS.md/rules' : '流水线 agent 提示词/skill';
    hint =
      `根因疑似可固化到 **${where}**。在本 issue 评论 \`/retrospect\`,` +
      `流水线会自动回溯并提一个**只改文档**的 PR(人工合并)。`;
  } else if (category === 'needs-human') {
    hint = '判定超出自动化范围,建议人工介入(可能需重拆需求/设计)。';
  } else {
    hint = '可在本 issue 评论 `/retrospect` 让流水线进一步回溯并尝试提文档修复 PR。';
  }

  const confLine = confidence != null ? `(置信度 ${confidence})` : '';
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      `### 🔎 失败回溯诊断(自动)${confLine}\n\n` +
      `${diagnosis}\n\n` +
      `---\n> ${hint}\n` +
      `> (本诊断只读不改;关闭自动诊断:仓库 Variables 加 \`RETROSPECT_AUTO_DISABLE=1\`)`,
  });

  logStage('diagnose', `✅ 已评论自动诊断 category=${category || '?'} confidence=${confidence ?? '?'}`);
}

main().catch((e) => {
  // best-effort:绝不让诊断失败影响主失败路径。
  console.error(`[diagnose-run] 自动诊断失败(忽略,不阻塞): ${e.message}`);
  process.exit(0);
});
