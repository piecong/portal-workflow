#!/usr/bin/env node
// Stage 4: tester — 补 vitest 用例 + 跑测试
//
// 输入: portal_dir (含 implementation diff), design
// 输出: test-results.md (跑测试的结果)
// 副作用:
//   - portal 仓 tests/ 下可能新增 / 修改用例
//   - state.json.stage = 'tested'
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { runOpencode } from '../lib/opencode-run.js';
import { setStageLabel, addIssueComment } from '../lib/github-api.js';
import {
  parseEnv,
  agentPromptFile,
  commentAgentOutput,
  logStage,
} from '../lib/stage-common.js';
import { ensureWorkDir, writeState, readFile } from '../lib/work-context.js';
import { diffAgainstDefault } from '../lib/portal-clone.js';

const env = parseEnv();
const portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

const workDir = await ensureWorkDir(env.issueNumber);
const outputFile = path.join(workDir, 'test-results.md');

const design = await readFile(env.issueNumber, 'architecture-design.md');
if (!design) throw new Error('design 文档不存在');

const stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });

await runOpencode({
  promptFile: agentPromptFile('tester'),
  context: {
    design,
    changed_files_stat: stat,
    portal_dir: portalDir,
    portal_repo: {
      alias: env.portal.alias,
      display_name: env.portal.display_name,
      website_url: env.portal.website_url,
      owner: env.portalOwner,
      repo: env.portalRepo,
      host: env.portalHost,
      url: env.portalUrl,
      default_branch: env.portalDefaultBranch,
      note: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。',
    },
    existing_tests_dir: 'tests',
  },
  instruction: `在 portal 仓 (${portalDir}) 里补 vitest 用例并跑 \`pnpm test:unit\`(或 portal 仓实际定义的 vitest 脚本)。把测试报告写入 ${outputFile}。`,
  workDir: portalDir,
  logDir: workDir,     // prompt dump / log 写到 issue 工作目录,避免被 git add -A 抓进 portal commit
  outputFile,
});

await commentAgentOutput({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  outputFile,
  heading: '### 🧪 测试阶段',
});

// 注:Decision 段只展示在 issue 评论,不自动入 ADR(见 ADR-0013)

// 看 tester 报告里有没有"阻断"关键字 — 简单启发式,真实失败仍允许继续到 PR(让 reviewer 看)
const reportText = await fs.readFile(outputFile, 'utf8');
const blocked = /❌\s*存在阻断|阻断失败/i.test(reportText);

await writeState(env.issueNumber, {
  stage: blocked ? 'tested-failed' : 'tested',
  test_results_file: outputFile,
  test_blocked: blocked,
});

if (blocked) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: '⚠️ 测试报告里检测到阻断失败,但仍会继续后续步骤。可在 PR review 时关注此问题。',
  });
}

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:tested',
});

logStage('test', '✅ done');
