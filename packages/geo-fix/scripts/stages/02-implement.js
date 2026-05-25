#!/usr/bin/env node
// Stage 2 / 5:代码开发 + 评审
//
// 对应 self-service implement(同语义):
//   1) clonePortal:上游 portal 工作目录(token 拼 oauth2 URL,带 cache 复用)
//   2) runOpencode(AGENT_FILE):geo-developer agent 自动改源码
//   3) runCritic(CRITIC_AGENT_FILE):geo-code-reviewer 单轮 verdict — pass/warn/block
//
// 跟 execute-fix-runs.js phase 1+3+6 的等价拆分(中间的 baseline build 移到 stage 3 单独跑)。
// critic 当前是**单轮**(plan:本次保持,不接 reviewLoop ≤3 轮 — 那是 followup)。
//
// 输入:state.parse_result → tasks.json,包含 portal/community/urls/problems 等
// 输出 state:
//   stage              'implement' 或抛错 exit 1
//   implement_result   { work_dir, agent_output_excerpt, critic: { verdict, reason, body_excerpt } }
//
// 失败语义:
//   - 子进程 opencode 退出非零 / 超时 → 抛 exit 1,workflow 失败兜底接 /retry-develop
//   - critic verdict=block → 同上 exit 1,/retry-develop 让 agent 再试一次
//   - critic verdict=pass / warn → 接受,继续后续 stage
//   - critic 配置缺失 / 子进程错(verdict=unknown)→ 当作通过(self-service 也是 best-effort,
//     避免 critic 自身故障阻塞整链路)

import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from '../lib/geo-stage-common.js';
import { ensureWorkDir, readState, writeState, writeWorkFile } from '../lib/geo-state.js';
import {
  clonePortal,
  runOpencode,
  buildSlimContext,
  runCritic,
  parsePayload,
  log,
} from '../lib/geo-runner.js';

async function main() {
  const env = parseEnv();
  const wd = await ensureWorkDir(env);

  const state = await readState(env);
  if (!state.parse_result) {
    throw new Error('state.parse_result 缺失,先跑 stage 1 (parse) 或用 /accept-geo 重头');
  }
  const tasks = JSON.parse(fs.readFileSync(state.parse_result, 'utf-8'));

  const run = parsePayload(tasks);
  if (run.skip) {
    // parse 阶段已经判 skip 了不该到这里 — 但兜底防御
    log(`[implement] tasks.skip=true(${run.skip_reason}),跳过`);
    await writeState(env, { stage: 'geo-skipped', skip_reason: run.skip_reason });
    return;
  }

  const agentFile = process.env.AGENT_FILE;
  if (!agentFile || !fs.existsSync(agentFile)) {
    throw new Error(`AGENT_FILE not found: ${agentFile || '(unset)'}`);
  }

  log(`[implement] ▶ ${run.community} issue #${run.geo_issue_number}, ${run.urls.length} URLs`);

  // 1) clone 上游 portal(work dir 在 $HOME/.cache/geo-bot/portals/<owner>-<repo>)
  const workDir = clonePortal(run);

  // 2) agent context 用 stage work dir(stable per-issue,跨 stage 共享)避免污染 portal cache
  const contextFile = await writeWorkFile(
    env,
    `fix-context-${run.community}-${run.geo_issue_number}.json`,
    JSON.stringify(buildSlimContext(run, workDir, path.join(wd, `output-${run.community}-${run.geo_issue_number}.md`)), null, 2),
  );
  const outputMd = path.join(wd, `output-${run.community}-${run.geo_issue_number}.md`);

  log('[implement] runOpencode (agent fix)');
  const ocRes = await runOpencode(run, workDir, agentFile, contextFile, outputMd);
  let agentOutput = '';
  if (fs.existsSync(outputMd)) agentOutput = fs.readFileSync(outputMd, 'utf-8').slice(0, 4000);
  if (!ocRes.ok) {
    throw new Error(`opencode (agent) 失败: ${ocRes.error || '未知'}`);
  }

  // 3) critic — 单轮 verdict;verify 还没跑(stage 3/4 之后才有),传 null
  log('[implement] runCritic');
  const critic = process.env.CRITIC_DISABLE === '1'
    ? null
    : await runCritic(run, workDir, wd, agentOutput, null);

  if (critic && critic.verdict === 'block') {
    // critic 否决 → exit 1,workflow 失败兜底告诉用户 /retry-develop
    // 写 state 让用户/审计能追溯本轮 critic 结论
    await writeState(env, {
      stage: 'implement-blocked',
      implement_result: {
        work_dir: workDir,
        agent_output_excerpt: agentOutput.slice(0, 1000),
        critic: {
          verdict: critic.verdict,
          reason: critic.reason,
          body_excerpt: (critic.body || '').slice(0, 2000),
        },
      },
    });
    throw new Error(`critic 判 block: ${critic.reason || '(无理由)'}`);
  }

  await writeState(env, {
    stage: 'implement',
    implement_result: {
      work_dir: workDir,
      agent_output_excerpt: agentOutput.slice(0, 1000),
      critic: critic
        ? {
            verdict: critic.verdict,
            reason: critic.reason,
            body_excerpt: (critic.body || '').slice(0, 2000),
          }
        : null,
    },
  });
  log(`[implement] ✅ critic=${critic?.verdict || 'skipped'}`);
}

main().catch((err) => {
  console.error(`[implement] ❌ ${err.message}`);
  process.exit(1);
});
