#!/usr/bin/env node
// Stage 5: build smoke (best-effort)
//
// 在 portal 仓 working copy 跑 pnpm install + pnpm build,捕获产物 dist 路径。
// 失败不阻塞流程,只评论一个 warning,因为:
//   - portal 仓 build 跟环境依赖关系强(node 版本 / 网络),自动化没法保证一定能跑通
//   - PR 预览部署是更权威的检查
// 成功 / 失败都会更新 state.json,继续 stage 6 push-pr。
import path from 'node:path';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { addIssueComment, setStageLabel } from '../lib/github-api.js';
import { parseEnv, logStage } from '../lib/stage-common.js';
import { ensureWorkDir, writeState } from '../lib/work-context.js';

const env = parseEnv();
const portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

const workDir = await ensureWorkDir(env.issueNumber);
const logFile = path.join(workDir, 'build.log');

function run(cmd, args, { cwd, timeoutMs = 15 * 60 * 1000, stdoutFile }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const fd = stdoutFile ? fsSync.openSync(stdoutFile, 'a') : null;
    let tail = '';
    function onChunk(b) {
      const s = b.toString();
      tail = (tail + s).slice(-2000);
      if (fd) fsSync.writeSync(fd, b);
    }
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    const t = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(t);
      if (fd) fsSync.closeSync(fd);
      resolve({ code: code ?? -1, tail });
    });
    child.on('error', () => {
      clearTimeout(t);
      if (fd) fsSync.closeSync(fd);
      resolve({ code: -1, tail });
    });
  });
}

await fs.appendFile(logFile, `\n==== build smoke @ ${new Date().toISOString()} ====\n`);

logStage('build', 'pnpm install --prefer-offline');
const r1 = await run('pnpm', ['install', '--prefer-offline'], {
  cwd: portalDir,
  stdoutFile: logFile,
  timeoutMs: 10 * 60 * 1000,
});
let phase = 'install';
let buildOk = r1.code === 0;
let buildTailMd = r1.tail;

if (buildOk) {
  logStage('build', 'pnpm build');
  const r2 = await run('pnpm', ['build'], {
    cwd: portalDir,
    stdoutFile: logFile,
    timeoutMs: 12 * 60 * 1000,
  });
  phase = 'build';
  buildOk = r2.code === 0;
  buildTailMd = r2.tail;
}

await writeState(env.issueNumber, {
  stage: 'built',
  build_ok: buildOk,
  build_phase: phase,
  build_log_file: logFile,
});

const head = buildOk ? '✅ Build smoke 通过' : `⚠️ Build smoke 失败(${phase} 阶段)— 不阻塞,PR 预览会再次校验`;
const body = `### 🏗 Build Smoke (best-effort)\n\n${head}\n\n<details><summary>stdout tail</summary>\n\n\`\`\`\n${buildTailMd.slice(-1500)}\n\`\`\`\n\n</details>`;
await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body,
});

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:built',
  oldStage: 'stage:tested',
});

logStage('build', `✅ smoke done (ok=${buildOk}, phase=${phase})`);
