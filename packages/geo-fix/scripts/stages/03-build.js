#!/usr/bin/env node
// Stage 3: build。geo 这里是 fail-hard(stage 4 SEO 校验依赖 dist),配 /retry-build。
// skipped(无 package.json / build script)→ stage='built-skipped',stage 4 自己跳过。

import { parseEnv } from '../lib/geo-stage-common.js';
import { readState, writeState } from '../lib/geo-state.js';
import { buildPortal } from '../lib/portal-build.js';
import { log } from '../lib/geo-runner.js';

async function main() {
  const env = parseEnv();
  const state = await readState(env);

  const workDir = state.implement_result?.work_dir;
  if (!workDir) {
    throw new Error('state.implement_result.work_dir 缺失,先跑 stage 2 (implement)');
  }

  log(`[build] ▶ workDir=${workDir}`);
  const buildInfo = await buildPortal(workDir);

  if (buildInfo.ok) {
    log(`[build] ✅ pm=${buildInfo.pm} script=${buildInfo.build_script} output=${buildInfo.output_dir_rel}`);
    await writeState(env, {
      stage: 'built',
      build_result: {
        ok: true,
        pm: buildInfo.pm,
        build_script: buildInfo.build_script,
        output_dir: buildInfo.output_dir,
        output_dir_rel: buildInfo.output_dir_rel,
        duration_ms: buildInfo.duration_ms,
      },
    });
    return;
  }

  if (buildInfo.skipped) {
    log(`[build] ⏭ skipped: ${buildInfo.reason}`);
    await writeState(env, {
      stage: 'built-skipped',
      build_result: {
        ok: false,
        skipped: true,
        reason: buildInfo.reason,
      },
    });
    return;
  }

  await writeState(env, {
    stage: 'built-failed',
    build_result: {
      ok: false,
      skipped: false,
      phase: buildInfo.phase,
      error: (buildInfo.error || '').slice(0, 4000),
      duration_ms: buildInfo.duration_ms,
    },
  });
  throw new Error(`build 失败 phase=${buildInfo.phase}: ${(buildInfo.error || '').split('\n')[0]}`);
}

main().catch((err) => {
  console.error(`[build] ❌ ${err.message}`);
  process.exit(1);
});
