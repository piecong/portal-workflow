#!/usr/bin/env node
// Stage 4 / 5:SEO 静态校验(对照 self-service 的 tested,但跑的是 geo 专属的 SEO checks)
//
// 流程:
//   读 state.implement_result.work_dir   portal 工作目录
//   读 state.implement_result.agent_output_excerpt  agent 自报的修复清单(parseAgentOutput 用)
//   读 state.build_result.output_dir     build 产物目录(stage 3 写,build-skipped 时是 null)
//   读 state.parse_result → tasks.problems  待修复 problem 列表
//   verifyFixesInWorkDir({...}) → { checks, summary, blocking }
//
// 失败语义:
//   - verifyFixesInWorkDir 抛错 → exit 1,workflow 失败兜底接 /retry-test
//   - summary.still_failing > 0 但 blocking=false(部分进展)→ 不失败,继续 push-pr,
//     让 reviewer 在 PR body 的 verify 表里自己看(沿用 execute-fix-runs.js 现有行为)
//   - summary.blocking=true(零进展 + 全错)→ 当前**仍然继续**(geo 现有行为),
//     不在本次重构范围(改成 block 是 followup,见 plan "不在范围")
//
// 输入 state:implement_result / build_result / parse_result
// 输出 state:
//   stage         'tested'
//   test_result   { summary, blocking, checks_path } — checks 过大时落盘,state 只存路径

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
  // build-skipped 时 outputDir=null,verifyFixesInWorkDir 会自动退化为只验 sitemap + 源码 TDK,
  // schema / static_render 标 deferred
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

  // checks 数组可能很大(逐 URL 逐 dim),落盘避免污染 state.json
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
