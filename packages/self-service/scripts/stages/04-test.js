#!/usr/bin/env node
// Stage 4: tester — 补 vitest 用例 + 跑测试 + (失败时)自动 test-driven 修复循环
//
// 输入: portal_dir (含 implementation diff), design
// 输出: test-results.md (跑测试的结果);若发生 test-driven 修复,additionally
//       test-results-fix-N.md (developer 第 N 次修复后的测试报告)
// 循环:
//   1. tester 跑测试 → 报告
//   2. 报告 ❌ 阻断 → 自动调 developer (增量 + 测试失败报告作为反馈) → 改代码
//   3. 重跑 tester → 报告
//   4. 撞顶 MAX_TEST_RETRY 仍失败 → 抛错评论提示 /retry-develop 或 /retry-test
//
// 不重跑 code-reviewer:测试驱动修复是精准窄改,代码风格/跨文件副作用 stage 03 已过。
// 改坏其他用例 vitest 自己会发现 — 这就是这个循环的把关。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { runOpencode } from '../lib/opencode-run.js';
import { setStageLabel, addIssueComment } from '../lib/github-api.js';
import {
  parseEnv,
  agentPromptFile,
  buildPortalAgentContext,
  logStage,
} from '../lib/stage-common.js';
import { ensureWorkDir, writeState, readFile } from '../lib/work-context.js';
import { diffAgainstDefault } from '../lib/portal-clone.js';

const MAX_TEST_RETRY = 2;  // 阻断后最多 2 次"改代码 + 重测"循环

const env = parseEnv();
const portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

const workDir = await ensureWorkDir(env.issueNumber);

const requirements = await readFile(env.issueNumber, 'requirements.md');
const design = await readFile(env.issueNumber, 'architecture-design.md');
if (!design) throw new Error('design 文档不存在');

const testerCtx = buildPortalAgentContext(env, 'tester');
const developerCtx = buildPortalAgentContext(env, 'developer');

function isBlocked(reportText) {
  return /❌\s*存在阻断|阻断失败/i.test(reportText);
}

async function runTester(iteration) {
  const suffix = iteration === 0 ? '' : `-fix-${iteration}`;
  const outputFile = path.join(workDir, `test-results${suffix}.md`);
  const stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });
  await runOpencode({
    promptFile: agentPromptFile('tester'),
    context: {
      design,
      changed_files_stat: stat,
      portal_dir: portalDir,
      portal_repo: testerCtx,
      existing_tests_dir: 'tests',
    },
    instruction: `在 portal 仓 (${portalDir}) 里补 vitest 用例并跑 \`pnpm test:unit\`(或 portal 仓实际定义的 vitest 脚本)。把测试报告写入 ${outputFile}。`,
    workDir: portalDir,
    logDir: workDir,
    outputFile,
  });
  const reportText = await fs.readFile(outputFile, 'utf8');
  return { outputFile, reportText, blocked: isBlocked(reportText) };
}

async function runDeveloperFix(iteration, testReport) {
  // 增量模式 — 让 developer 根据 vitest 失败报告精准修复
  // 跟 stage 03 的 reproduceImplementation 区别:feedback 来源是 tester 不是 code-reviewer
  const implFile = path.join(workDir, `implementation-summary-fix-${iteration}.md`);
  await runOpencode({
    promptFile: agentPromptFile('developer'),
    context: {
      requirements,
      design,
      portal_dir: portalDir,
      portal_repo: developerCtx,
      branch_exists: true,
      previous_review_feedback:
        '⚠️ 上一轮 vitest 失败,以下是测试报告。请针对**失败用例**精准修复源代码(不要改测试用例本身蒙混)。\n\n' +
        testReport,
    },
    instruction: `根据 vitest 失败报告修正 portal 代码,让用例通过。改完把修复说明写入 ${implFile}。`,
    workDir: portalDir,
    logDir: workDir,
    outputFile: implFile,
  });
  return implFile;
}

logStage('test', `issue=${env.issueNumber}`);

let iter = 0;
let last = await runTester(iter);

await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: `### 🧪 测试阶段 (首次)\n\n${last.reportText}`,
});

while (last.blocked && iter < MAX_TEST_RETRY) {
  iter += 1;
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: `🔧 测试存在阻断 — 自动触发 test-driven 修复 (第 ${iter}/${MAX_TEST_RETRY} 次),把失败用例反馈给 \`developer\`…`,
  });
  await runDeveloperFix(iter, last.reportText);

  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: `🧪 第 ${iter} 次修复后重跑测试…`,
  });
  last = await runTester(iter);
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: `### 🧪 测试阶段 (修复后第 ${iter} 次)\n\n${last.reportText}`,
  });
}

await writeState(env.issueNumber, {
  stage: last.blocked ? 'tested-failed' : 'tested',
  test_results_file: last.outputFile,
  test_blocked: last.blocked,
  test_fix_iterations: iter,
});

if (last.blocked) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      `❌ 测试在 ${MAX_TEST_RETRY} 次自动 test-driven 修复后仍存在阻断失败,流水线已中止。\n\n` +
      '- 默认动作:评论 `/retry-develop` → 强制 developer 全量重做(对应 issue 的设计文档作为依据)\n' +
      '- 逃生口:若确认是环境 / 配置问题(非代码缺陷),评论 `/retry-test` 只重跑测试',
  });
  throw new Error(`test blocked after ${MAX_TEST_RETRY} fix attempts`);
}

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:tested',
  oldStage: 'stage:implement',
});

logStage('test', `✅ done (fix_iter=${iter})`);
