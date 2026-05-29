#!/usr/bin/env node
// Stage 4: SEO 静态校验。verifyFixesInWorkDir 在 dist/HTML 上跑 TDK / schema / sitemap / static-render。
// still_failing > 0 但非 blocking 时继续 push-pr,由 reviewer 看 verify 表自己判断。

import fs from 'node:fs';
import { parseEnv } from '../lib/geo-stage-common.js';
import { readState, writeState, writeWorkFile } from '../lib/geo-state.js';
import { verifyFixesInWorkDir } from '../checks/post-fix-verify.js';
import { log } from '../lib/geo-runner.js';

async function main() {
  const env = parseEnv();
  const state = await readState(env);

  const workDir = state.implement_result?.work_dir;
  if (!workDir) {
    throw new Error('state.implement_result.work_dir 缺失,先跑 stage 2 (implement)');
  }

  const agentOutput = state.implement_result?.agent_output_excerpt || '';
  // build-skipped 时退化为只验 sitemap + 源码 TDK,schema / static_render 标 deferred。
  const outputDir = state.build_result?.ok ? state.build_result.output_dir : null;

  if (!state.parse_result) {
    throw new Error('state.parse_result 缺失,先跑 stage 1 (parse)');
  }
  const tasks = JSON.parse(fs.readFileSync(state.parse_result, 'utf-8'));
  const problems = tasks.problems || [];
  const community = tasks.community || env.community;

  log(`[test] ▶ workDir=${workDir} outputDir=${outputDir || '(skipped)'} problems=${problems.length}`);

  const verify = verifyFixesInWorkDir({
    workDir,
    agentOutput,
    problems,
    community,
    outputDir,
  });

  // checks 逐 URL 逐 dim 可能很大,落盘不污染 state.json。
  const checksFile = await writeWorkFile(
    env,
    `verify-${env.community}-${env.geoIssueNumber}.json`,
    JSON.stringify(verify, null, 2),
  );

  log(`[test] summary: fixed=${verify.summary.fixed} still_failing=${verify.summary.still_failing} deferred=${verify.summary.deferred} unverifiable=${verify.summary.unverifiable}`);
  if (verify.blocking) {
    log(`[test] ⚠ blocking=true (fixed=0, still_failing>0) — 当前仍继续(non-blocking),由 PR reviewer 决策`);
  }

  await writeState(env, {
    stage: 'tested',
    test_result: {
      summary: verify.summary,
      blocking: verify.blocking,
      checks_path: checksFile,
    },
  });
  log(`[test] ✅ verify done → ${checksFile}`);
}

main().catch((err) => {
  console.error(`[test] ❌ ${err.message}`);
  process.exit(1);
});
