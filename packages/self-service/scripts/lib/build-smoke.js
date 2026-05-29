// portal 仓 build smoke,stage 5 / 07 共用。pnpm install → build,日志 append 到同一份 logFile
// 方便跨 stage / 跨轮排查。失败 best-effort,调用方自决是否阻塞。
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

// 返回三态 buildOk:true=通过 / false=失败 / null=SKIP_BUILD_SMOKE 短路未跑。
export async function runBuildSmoke({
  portalDir,
  logFile,
  logger = () => {},
  installTimeoutMs = 10 * 60 * 1000,
  buildTimeoutMs = 12 * 60 * 1000,
}) {
  if (!portalDir) throw new Error('runBuildSmoke: portalDir required');
  if (!logFile) throw new Error('runBuildSmoke: logFile required');

  // SKIP_BUILD_SMOKE 短路:install + build 合计 10-25 分钟,portal 自身依赖问题常拖垮主链路。
  if (process.env.SKIP_BUILD_SMOKE && process.env.SKIP_BUILD_SMOKE !== '0' && process.env.SKIP_BUILD_SMOKE.toLowerCase() !== 'false') {
    logger('SKIP_BUILD_SMOKE 已设置 → 跳过 install + build,以 PR 预览部署为准');
    try {
      await fs.appendFile(
        logFile,
        `\n==== build smoke SKIPPED @ ${new Date().toISOString()} (env SKIP_BUILD_SMOKE set) ====\n`
      );
    } catch {
      // logFile 不可写不阻断 — skip 本身已是退出语义
    }
    return { buildOk: null, phase: 'skipped', tail: '' };
  }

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

// stage 5 / 07 共用,保证评论 UI 一致。三态:true / false / null=skipped。
export function formatBuildSmokeComment({ buildOk, phase, tail, header = '🏗 Build Smoke (best-effort)' }) {
  if (phase === 'skipped' || buildOk === null || buildOk === undefined) {
    return (
      `### ${header}\n\n` +
      `⏭ Build smoke 已禁用(\`SKIP_BUILD_SMOKE\` 环境变量已设置)— 本地不再跑 install + build,` +
      `以 PR 预览部署的真实构建为准。\n\n` +
      `> 若要恢复本地 smoke,移除本仓 GHA Actions variable \`SKIP_BUILD_SMOKE\` 即可。`
    );
  }
  const head = buildOk
    ? '✅ Build smoke 通过'
    : `⚠️ Build smoke 失败(${phase} 阶段)— 不阻塞,PR 预览会再次校验`;
  return `### ${header}\n\n${head}\n\n<details><summary>stdout tail</summary>\n\n\`\`\`\n${(tail || '').slice(-1500)}\n\`\`\`\n\n</details>`;
}
