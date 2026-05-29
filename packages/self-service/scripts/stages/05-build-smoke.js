#!/usr/bin/env node
// Stage 5: build smoke(best-effort,不阻塞主链路)。实际 build 编排在 lib/build-smoke.js。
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
