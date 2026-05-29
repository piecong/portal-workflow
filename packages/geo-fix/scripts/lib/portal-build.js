// Portal build runner — install + build portal,产出 dist 给 post-fix-verify 在构建产物上验 SEO。
// pm / build script / output dir 都靠探测(lockfile / package.json scripts / 候选目录扫 mtime)。
import fs from 'fs';
import path from 'path';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] portal-build ${msg}`);
}

function detectPm(workDir) {
  if (fs.existsSync(path.join(workDir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(workDir, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(workDir, 'package-lock.json'))) return 'npm';
  if (fs.existsSync(path.join(workDir, 'package.json'))) return 'npm';
  return null;
}

const BUILD_SCRIPT_CANDIDATES = ['build:geo', 'build', 'docs:build', 'generate:geo', 'generate', 'build:prod'];
const OUTPUT_DIR_CANDIDATES = [
  'dist',
  'app/.vitepress/dist',
  '.vitepress/dist',
  '.output/public',
  '.nuxt/dist',
  '.next/out',
  'out',
  'build',
  'public',
];

function detectBuildScript(pkg) {
  if (!pkg.scripts) return null;
  for (const name of BUILD_SCRIPT_CANDIDATES) {
    if (pkg.scripts[name]) return name;
  }
  return null;
}

// 候选里找存在且 build 之后修改过的目录。
function detectOutputDir(workDir, beforeBuildMs) {
  let best = null;
  let bestMtime = 0;
  for (const cand of OUTPUT_DIR_CANDIDATES) {
    const p = path.join(workDir, cand);
    if (!fs.existsSync(p)) continue;
    try {
      const st = fs.statSync(p);
      if (!st.isDirectory()) continue;
      const mtime = st.mtimeMs;
      // build 后修改的(±5s 时钟偏移)。
      if (mtime < beforeBuildMs - 5000) continue;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        best = cand;
      }
    } catch {
      /* ignore */
    }
  }
  return best;
}

function sh(cmd, cwd, timeoutMs) {
  return execSync(cmd, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf-8',
    timeout: timeoutMs,
    maxBuffer: 100 * 1024 * 1024,
    env: {
      ...process.env,
      // 关 husky — self-hosted runner 上 .husky/_/ 权限常挂。
      HUSKY: '0',
      CI: '1',
      // pnpm v10+ 默认对未授权 postinstall 抛 ERR_PNPM_IGNORED_BUILDS 让 install 非零退出 —
      // 降级为 warning,build 阶段再判断是不是真缺 native binary。
      npm_config_fail_on_ignored_builds: 'false',
    },
  });
}

// ERR_PNPM_IGNORED_BUILDS 只是 postinstall 被跳,deps 已装好。真挂的另带 ELIFECYCLE / FETCH / 404 等。
function isPnpmIgnoredBuildsOnly(output) {
  if (!output) return false;
  if (!/ERR_PNPM_IGNORED_BUILDS/.test(output)) return false;
  const realFailures = /(ELIFECYCLE|ERR_PNPM_FETCH|ENOENT|EACCES|ECONN|404 Not Found)/;
  return !realFailures.test(output);
}

export async function buildPortal(
  workDir,
  { installTimeoutMs = 5 * 60 * 1000, buildTimeoutMs = 10 * 60 * 1000 } = {}
) {
  const pkgPath = path.join(workDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { ok: false, skipped: true, reason: 'no package.json — not a node project' };
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  const pm = detectPm(workDir);
  if (!pm) return { ok: false, skipped: true, reason: 'no package manager detected' };
  const buildScript = detectBuildScript(pkg);
  if (!buildScript) {
    return { ok: false, skipped: true, reason: 'no build script in package.json' };
  }

  log(`pm=${pm} build=${buildScript}`);

  const nm = path.join(workDir, 'node_modules');
  log(`📦 ${pm} install (--frozen-lockfile / --immutable / ci)`);
  const t0 = Date.now();
  try {
    const cmd =
      pm === 'pnpm' ? 'pnpm install --frozen-lockfile'
      : pm === 'yarn' ? 'yarn install --immutable'
      : 'npm ci';
    sh(cmd, workDir, installTimeoutMs);
    log(`✅ deps installed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (err) {
    const stderr = err.stderr?.toString() || '';
    const stdout = err.stdout?.toString() || '';
    const merged = [stdout, stderr].filter(Boolean).join('\n--- stderr ---\n').trim() || err.message;

    if (isPnpmIgnoredBuildsOnly(merged) && fs.existsSync(nm) && fs.readdirSync(nm).length > 0) {
      log(`⚠ install 抛 ERR_PNPM_IGNORED_BUILDS 但 node_modules 已建立,视作软警告,继续 build`);
      const ignored = merged.match(/Ignored build scripts:\s*([^\n]+)/)?.[1] || '?';
      log(`  跳过的 postinstall:${ignored.slice(0, 200)}`);

      if (pm === 'pnpm') {
        log(`  🔧 执行 pnpm approve-builds --all 以批准被跳过的构建脚本`);
        try {
          sh('pnpm approve-builds --all', workDir, 30000);
          log(`  ✅ approve-builds 完成`);
        } catch (approveErr) {
          log(`  ⚠ approve-builds 执行失败(非阻断): ${approveErr.message?.split('\n')[0]}`);
        }
      }

      log(`  ✅ deps installed (with warnings) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } else {
      return {
        ok: false,
        phase: 'install',
        error: `${pm} install failed (exit=${err.status ?? '?'}):\n${merged.slice(-2000)}`,
        duration_ms: Date.now() - t0,
      };
    }
  }

  // build
  const beforeBuild = Date.now();
  log(`🏗  ${pm} run ${buildScript}(timeout ${buildTimeoutMs / 1000}s)`);
  try {
    sh(`${pm} run ${buildScript}`, workDir, buildTimeoutMs);
  } catch (err) {
    const stderr = err.stderr?.toString() || '';
    const stdout = err.stdout?.toString() || '';
    const merged = [stdout, stderr].filter(Boolean).join('\n--- stderr ---\n').trim() || err.message;
    return {
      ok: false,
      phase: 'build',
      error: `${pm} run ${buildScript} failed (exit=${err.status ?? '?'}):\n${merged.slice(-3000)}`,
      duration_ms: Date.now() - beforeBuild,
    };
  }
  const buildDuration = Date.now() - beforeBuild;

  const outputDir = detectOutputDir(workDir, beforeBuild);
  if (!outputDir) {
    return {
      ok: false,
      phase: 'detect-output',
      error: `build 成功但未在候选目录(${OUTPUT_DIR_CANDIDATES.join(', ')})找到产物`,
      duration_ms: buildDuration,
    };
  }

  log(`✅ build done in ${(buildDuration / 1000).toFixed(1)}s → ${outputDir}/`);
  return {
    ok: true,
    output_dir: path.join(workDir, outputDir),
    output_dir_rel: outputDir,
    build_script: buildScript,
    pm,
    duration_ms: buildDuration,
  };
}
