#!/usr/bin/env node
// Stage 3 / 5:Build
//
// 对应 self-service 的 built stage(同名),但 geo 这里是 fail-hard:
//   - geo 的 tested(stage 4)依赖 build 产物(dist/HTML)做 SEO 静态校验
//   - build 失败 → tested 没法跑 → 整流程必须停;故引入 /retry-build(geo 专属)
//   - self-service 的 built 是 best-effort smoke,本质不一样
//
// 输入 state:implement_result.work_dir(stage 2 写的 portal 工作目录)
// 输出 state:
//   stage         'built' / 'built-skipped' / 抛错 exit 1
//   build_result  { ok, skipped?, pm, build_script, output_dir, output_dir_rel, duration_ms, reason? }
//
// 失败语义(对照 portal-build.js 的 3 种返回):
//   - ok=true                                    → 正常,继续 stage 4
//   - ok=false, skipped=true(无 package.json / 无 build script)
//                                                → 降级:写 state.stage='built-skipped',
//                                                  exit 0,workflow 让 stage 4 自己根据
//                                                  build_result.skipped 跳过
//   - ok=false, skipped=false(install/build 失败 / 找不到 dist)
//                                                → exit 1,workflow 失败兜底接 /retry-build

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
    // 无 package.json / 无 build script — 不是 node 项目,降级到不验 SEO 直接 push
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

  // install / build / detect-output 失败 — fail-hard,workflow 失败兜底接 /retry-build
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
