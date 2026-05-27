#!/usr/bin/env node
// Stage 5: build smoke (best-effort)
//
// 在 portal 仓 working copy 跑 pnpm install + pnpm build,捕获产物 dist 路径。
// 失败不阻塞流程,只评论一个 warning,因为:
//   - portal 仓 build 跟环境依赖关系强(node 版本 / 网络),自动化没法保证一定能跑通
//   - PR 预览部署是更权威的检查
// 成功 / 失败都会更新 state.json,继续 stage 6 push-pr。
//
// 实际 build 编排在 lib/build-smoke.js,这里只负责 stage 上下文(state / 评论 / label)。
// stage 07 /incorporate-review 也复用同一个 lib(见 07-incorporate-review.js)。
import path from 'node:path';
import { addIssueComment, setStageLabel } from '../lib/github-api.js';
import { parseEnv, logStage } from '../lib/stage-common.js';
import { ensureWorkDir, writeState } from '../lib/work-context.js';
import { runBuildSmoke, formatBuildSmokeComment } from '../lib/build-smoke.js';

const env = parseEnv();
const portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

const workDir = await ensureWorkDir(env.issueNumber);
const logFile = path.join(workDir, 'build.log');

const { buildOk, phase, tail } = await runBuildSmoke({
  portalDir,
  logFile,
  logger: (msg) => logStage('build', msg),
});

await writeState(env.issueNumber, {
  stage: 'built',
  build_ok: buildOk,
  build_phase: phase,
  build_log_file: logFile,
});

await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: formatBuildSmokeComment({ buildOk, phase, tail }),
});

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:built',
  oldStage: 'stage:tested',
});

logStage('build', `✅ smoke done (ok=${buildOk}, phase=${phase})`);
