#!/usr/bin/env node
// Stage 3: 代码开发 + 评审循环
//
// 前置: portal 仓已 clone 到本地,working dir 在 feature/issue-N 分支 (clone-portal action 完成)
// 输入: requirements.md + architecture-design.md
// 输出: implementation-summary.md + code-review-N.md
//        portal 仓 working copy 里有 diff
// 评审循环最多 3 轮
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { runOpencode } from '../lib/opencode-run.js';
import { setStageLabel, addIssueComment } from '../lib/github-api.js';
import {
  parseEnv,
  agentPromptFile,
  harvestDecisions,
  logStage,
} from '../lib/stage-common.js';
import { ensureWorkDir, writeState, readFile, readState } from '../lib/work-context.js';
import { reviewLoop } from '../lib/review-verdict.js';
import { diffAgainstDefault, fullDiff } from '../lib/portal-clone.js';

const env = parseEnv();
const portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required (clone-portal action 应该已注入)');

const workDir = await ensureWorkDir(env.issueNumber);
const implFile = path.join(workDir, 'implementation-summary.md');

const requirements = await readFile(env.issueNumber, 'requirements.md');
const design = await readFile(env.issueNumber, 'architecture-design.md');
if (!requirements || !design) {
  throw new Error('需求 / 设计文档不全,先跑 stage 01 / 02');
}

const state = (await readState(env.issueNumber)) || {};
const branchExists = !!state.implement_started;

async function produceImplementation() {
  await runOpencode({
    promptFile: agentPromptFile('developer'),
    context: {
      requirements,
      design,
      portal_dir: portalDir,
      portal_repo: {
        owner: env.portalOwner,
        repo: env.portalRepo,
        host: env.portalHost,
        url: env.portalUrl,
        default_branch: env.portalDefaultBranch,
        note: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。git remote 已配好,直接 Edit/Write 即可。',
      },
      branch_exists: branchExists,
    },
    instruction: `请在 portal 仓 working copy (${portalDir}) 里**直接修改代码**,然后把改动说明写入 ${implFile}。所有代码改动用 Edit / Write 工具完成,不要 git commit / push。`,
    workDir: portalDir,  // opencode CWD 设为 portal dir,这样 agent 才能改 portal 代码
    outputFile: implFile,
  });
  await writeState(env.issueNumber, { implement_started: true });
  const productMd = await fs.readFile(implFile, 'utf8');
  return { productPath: implFile, productMd };
}

async function reproduceImplementation(reviewMd) {
  await runOpencode({
    promptFile: agentPromptFile('developer'),
    context: {
      requirements,
      design,
      portal_dir: portalDir,
      portal_repo: {
        owner: env.portalOwner,
        repo: env.portalRepo,
        host: env.portalHost,
        url: env.portalUrl,
        default_branch: env.portalDefaultBranch,
        note: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。git remote 已配好,直接 Edit/Write 即可。',
      },
      branch_exists: true,
      previous_review_feedback: reviewMd,
    },
    instruction: `根据 reviewer 反馈修改 portal 代码,然后**重写**说明到 ${implFile}。`,
    workDir: portalDir,
    outputFile: implFile,
  });
  const productMd = await fs.readFile(implFile, 'utf8');
  return { productPath: implFile, productMd };
}

async function reviewCode(implMd, iteration) {
  const reviewFile = path.join(workDir, `code-review-${iteration}.md`);
  const stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });
  const diff = (await fullDiff({ dir: portalDir, defaultBranch: env.portalDefaultBranch })).slice(0, 60000);
  await runOpencode({
    promptFile: agentPromptFile('code-reviewer'),
    context: {
      design,
      developer_summary: implMd,
      portal_repo: {
        owner: env.portalOwner,
        repo: env.portalRepo,
        host: env.portalHost,
        url: env.portalUrl,
        default_branch: env.portalDefaultBranch,
        note: 'portal 仓托管在 AtomGit。引用文件用 atomgit URL,不是 github URL。',
      },
      git_stat: stat,
      git_diff: diff,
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
      `### 💻 代码开发 (第 ${i} 轮)\n\n` +
      productMd +
      `\n\n---\n\n${reviewMd}\n\n*verdict=${verdict}*`,
  });
}

// 子阶段(produce / review / reproduce)开始时各发一条短评论 — 大仓 grep + LLM 思考
// 单次 5–15 分钟,没有"进行中"提示运营会以为卡死
async function onPhaseStart(phase, i) {
  const labelMap = {
    produce: `🔧 第 ${i} 轮代码开发 — \`developer\` 改 portal 代码中…`,
    review: `🔍 第 ${i} 轮代码评审 — \`code-reviewer\` 审 git diff 中…`,
    reproduce: `🔧 第 ${i} 轮代码开发 — \`developer\` 根据反馈修正中…`,
  };
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: labelMap[phase] || `🔄 ${phase} (iter=${i})`,
  });
}

const result = await reviewLoop({
  produce: produceImplementation,
  reproduce: reproduceImplementation,
  review: reviewCode,
  maxIter: 3,
  onIteration,
  onPhaseStart,
});

logStage('implement', `verdict=${result.finalVerdict} after ${result.iterations} iter(s)`);

const adrs = await harvestDecisions({
  outputFile: implFile,
  title: `Issue #${env.issueNumber} - 代码实现阶段决策`,
  issueRef: `${env.owner}/${env.repo}#${env.issueNumber}`,
});
if (adrs.length) logStage('implement', `captured ${adrs.length} ADR(s)`);

await writeState(env.issueNumber, {
  stage: result.passed ? 'implement' : 'implement-failed',
  code_iterations: result.iterations,
  code_verdict: result.finalVerdict,
  impl_summary_file: implFile,
});

if (!result.passed) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: `❌ 代码评审未通过(${result.finalVerdict},共 ${result.iterations} 轮)。修正后评论 \`/retry-develop\` 重跑。`,
  });
  throw new Error(`code review ${result.finalVerdict}`);
}

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:implement',
});

logStage('implement', '✅ done');
