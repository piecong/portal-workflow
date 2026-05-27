// portal 仓 build smoke 共享实现(stage 5 /accept happy path + stage 07 /incorporate-review 复用)。
//
// 跑 `pnpm install --prefer-offline` → 若过,再跑 `pnpm build`,产物写入 logFile(append 模式,
// 不同 stage / 不同轮次的 build 都堆到同一份日志里方便排查)。
//
// 失败 best-effort —— 调用方决定是否阻塞(stage 5 / 07 当前都不阻塞,只评论 warning)。
//
// 返回 { buildOk, phase, tail }:
//   - buildOk: install 和 build 都 exit 0 才 true
//   - phase: 失败阶段('install' / 'build');成功时是 'build'
//   - tail: 最后 ~2000 字符的 stdout/stderr 合并,贴评论用
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';

function run(cmd, args, { cwd, timeoutMs, stdoutFile }) {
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

/**
 * 在 portalDir 跑 pnpm install + pnpm build,append 到 logFile。
 *
 * @param {Object} params
 * @param {string} params.portalDir            portal 仓本地 working copy 路径
 * @param {string} params.logFile              build.log 完整路径(append 模式)
 * @param {function} [params.logger]           每个 phase 开始时调一次,签名 (msg: string) => void
 * @param {number}   [params.installTimeoutMs] 默认 10 分钟
 * @param {number}   [params.buildTimeoutMs]   默认 12 分钟
 * @returns {Promise<{ buildOk: boolean, phase: 'install'|'build', tail: string }>}
 */
export async function runBuildSmoke({
  portalDir,
  logFile,
  logger = () => {},
  installTimeoutMs = 10 * 60 * 1000,
  buildTimeoutMs = 12 * 60 * 1000,
}) {
  if (!portalDir) throw new Error('runBuildSmoke: portalDir required');
  if (!logFile) throw new Error('runBuildSmoke: logFile required');

  await fs.appendFile(logFile, `\n==== build smoke @ ${new Date().toISOString()} ====\n`);

  logger('pnpm install --prefer-offline');
  const r1 = await run('pnpm', ['install', '--prefer-offline'], {
    cwd: portalDir,
    stdoutFile: logFile,
    timeoutMs: installTimeoutMs,
  });
  if (r1.code !== 0) {
    return { buildOk: false, phase: 'install', tail: r1.tail };
  }

  logger('pnpm build');
  const r2 = await run('pnpm', ['build'], {
    cwd: portalDir,
    stdoutFile: logFile,
    timeoutMs: buildTimeoutMs,
  });
  return { buildOk: r2.code === 0, phase: 'build', tail: r2.tail };
}

// 拼一段贴 issue / PR 评论的 markdown(stage 5 / 07 共用,保证 UI 一致)。
// header 可定制(stage 5 用 "🏗 Build Smoke",stage 07 用 "🏗 Build Smoke(评审后)")。
export function formatBuildSmokeComment({ buildOk, phase, tail, header = '🏗 Build Smoke (best-effort)' }) {
  const head = buildOk
    ? '✅ Build smoke 通过'
    : `⚠️ Build smoke 失败(${phase} 阶段)— 不阻塞,PR 预览会再次校验`;
  return `### ${header}\n\n${head}\n\n<details><summary>stdout tail</summary>\n\n\`\`\`\n${(tail || '').slice(-1500)}\n\`\`\`\n\n</details>`;
}
