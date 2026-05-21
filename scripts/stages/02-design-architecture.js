#!/usr/bin/env node
// Stage 2: 架构设计 + 评审循环
//
// 输入: /tmp/portal-workflow/<issue>/requirements.md
// 输出: /tmp/portal-workflow/<issue>/architecture-design.md + review-design-N.md
// 评审循环最多 3 轮, PASSED 才进下一步, FAILED 抛错
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { runOpencode } from '../lib/opencode-run.js';
import { getRepo } from '../lib/atomgit-api.js';
import { setStageLabel, addIssueComment } from '../lib/github-api.js';
import {
  parseEnv,
  agentPromptFile,
  commentAgentOutput,
  harvestDecisions,
  logStage,
} from '../lib/stage-common.js';
import { ensureWorkDir, writeState, readFile } from '../lib/work-context.js';
import { reviewLoop } from '../lib/review-verdict.js';

const env = parseEnv();
const workDir = await ensureWorkDir(env.issueNumber);
const designFile = path.join(workDir, 'architecture-design.md');
logStage('design', `issue=${env.issueNumber}`);

const requirements = await readFile(env.issueNumber, 'requirements.md');
if (!requirements) {
  throw new Error('requirements.md 不存在,请先跑 stage 01-analyze-requirement.js');
}

const portalInfo = await getRepo({ owner: env.portalOwner, repo: env.portalRepo });
const portalContext = {
  owner: env.portalOwner,
  repo: env.portalRepo,
  host: env.portalHost,
  url: env.portalUrl,
  default_branch: portalInfo.default_branch,
  note: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。所有 PR / issue / push 都走 AtomGit。',
};

async function produceDesign() {
  await runOpencode({
    promptFile: agentPromptFile('architect'),
    context: {
      requirements,
      portal_repo_info: portalContext,
      design_exists: false,
    },
    instruction: '基于需求文档,产出实施设计。',
    workDir,
    outputFile: designFile,
  });
  const productMd = await fs.readFile(designFile, 'utf8');
  return { productPath: designFile, productMd };
}

async function reproduceDesign(reviewMd) {
  const previous = await fs.readFile(designFile, 'utf8');
  await runOpencode({
    promptFile: agentPromptFile('architect'),
    context: {
      requirements,
      portal_repo_info: portalContext,
      design_exists: true,
      previous_design: previous,
      review_feedback: reviewMd,
    },
    instruction: '根据 reviewer 反馈修改设计,完整输出新版设计。',
    workDir,
    outputFile: designFile,
  });
  const productMd = await fs.readFile(designFile, 'utf8');
  return { productPath: designFile, productMd };
}

async function reviewDesign(designMd, iteration) {
  const reviewFile = path.join(workDir, `review-design-${iteration}.md`);
  await runOpencode({
    promptFile: agentPromptFile('design-reviewer'),
    context: {
      requirements,
      design: designMd,
      iteration,
    },
    instruction: '严格按 verdict marker 格式输出评审结果。',
    workDir,
    outputFile: reviewFile,
  });
  const reviewMd = await fs.readFile(reviewFile, 'utf8');
  return { reviewPath: reviewFile, reviewMd };
}

async function onIteration(i, { productMd, reviewMd, verdict }) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      `### 🏗 架构设计 (第 ${i} 轮)\n\n` +
      productMd +
      `\n\n---\n\n${reviewMd}\n\n*verdict=${verdict}*`,
  });
}

// 子阶段(produce / review / reproduce)开始时各发一条短评论 — 一次 opencode 调用动辄 5–15 分钟,
// 没有"进行中"提示运营会以为卡死
async function onPhaseStart(phase, i) {
  const labelMap = {
    produce: `🔧 第 ${i} 轮设计 — \`architect\` 起草中…`,
    review: `🔍 第 ${i} 轮设计评审 — \`design-reviewer\` 审查中…`,
    reproduce: `🔧 第 ${i} 轮设计 — \`architect\` 根据反馈修正中…`,
  };
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: labelMap[phase] || `🔄 ${phase} (iter=${i})`,
  });
}

const result = await reviewLoop({
  produce: produceDesign,
  reproduce: reproduceDesign,
  review: reviewDesign,
  maxIter: 3,
  onIteration,
  onPhaseStart,
});

logStage('design', `verdict=${result.finalVerdict} after ${result.iterations} iter(s)`);

const adrs = await harvestDecisions({
  outputFile: designFile,
  title: `Issue #${env.issueNumber} - 架构设计阶段决策`,
  issueRef: `${env.owner}/${env.repo}#${env.issueNumber}`,
});
if (adrs.length) logStage('design', `captured ${adrs.length} ADR(s)`);

await writeState(env.issueNumber, {
  stage: result.passed ? 'design' : 'design-failed',
  design_iterations: result.iterations,
  design_verdict: result.finalVerdict,
  design_file: designFile,
});

if (!result.passed) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: `❌ 设计评审未通过(${result.finalVerdict},共 ${result.iterations} 轮)。修正 reviewer 提出的问题后,评论 \`/retry-design\` 重跑。`,
  });
  throw new Error(`design review ${result.finalVerdict}`);
}

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:design',
});

logStage('design', '✅ done');
