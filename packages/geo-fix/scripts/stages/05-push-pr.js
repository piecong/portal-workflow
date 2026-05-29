#!/usr/bin/env node
// Stage 5: 提 PR(复用 geo-runner.pushAndPr)。git diff 空 → stage='pushed-empty' exit 0。
// PR 成功后回评 atomgit 上游 issue,跟 self-service 06-push-pr.js 对齐。

import fs from 'node:fs';
import { parseEnv } from '../lib/geo-stage-common.js';
import { readState, writeState } from '../lib/geo-state.js';
import { parsePayload, pushAndPr, log } from '../lib/geo-runner.js';
import { addIssueComment as atomgitAddComment } from '../lib/atomgit-api.js';

async function main() {
  const env = parseEnv();
  const state = await readState(env);

  if (!state.parse_result) {
    throw new Error('state.parse_result 缺失,先跑 stage 1 (parse)');
  }
  const tasks = JSON.parse(fs.readFileSync(state.parse_result, 'utf-8'));
  const run = parsePayload(tasks);
  if (run.skip) {
    log(`[push-pr] tasks.skip=true(${run.skip_reason}),跳过`);
    await writeState(env, { stage: 'geo-skipped', skip_reason: run.skip_reason });
    return;
  }

  const workDir = state.implement_result?.work_dir;
  if (!workDir) {
    throw new Error('state.implement_result.work_dir 缺失,先跑 stage 2 (implement)');
  }

  const criticIn = state.implement_result?.critic || null;
  const critic = criticIn
    ? {
        ok: true,
        verdict: criticIn.verdict,
        reason: criticIn.reason,
        body: criticIn.body_excerpt || '',
      }
    : null;

  let verify = null;
  if (state.test_result?.checks_path && fs.existsSync(state.test_result.checks_path)) {
    try {
      verify = JSON.parse(fs.readFileSync(state.test_result.checks_path, 'utf-8'));
    } catch (e) {
      log(`[push-pr] ⚠ 读 checks_path 失败,verify 段在 PR body 里会少: ${e.message}`);
    }
  }

  const buildInfo = state.build_result || null;

  log(`[push-pr] ▶ ${run.community} issue #${run.geo_issue_number} branch=${run.branch_name}`);
  const pushed = await pushAndPr(run, workDir, verify, critic, buildInfo);

  if (!pushed.has_changes) {
    log('[push-pr] ⏭ no changes, stage=pushed-empty');
    await writeState(env, {
      stage: 'pushed-empty',
      push_result: { has_changes: false },
    });
    return;
  }

  await writeState(env, {
    stage: 'push-pr',
    push_result: {
      has_changes: true,
      pr_url: pushed.pr_url,
      pr_number: pushed.pr_number,
      pr_action: pushed.pr_action,
    },
  });
  log(`[push-pr] ✅ PR ${pushed.pr_action}: ${pushed.pr_url}`);

  if (env.portalOwner && env.portalRepo && env.geoIssueNumber) {
    try {
      await atomgitAddComment({
        owner: env.portalOwner,
        repo: env.portalRepo,
        issue_number: env.geoIssueNumber,
        body:
          `🚀 已自动提交 PR:${pushed.pr_url}\n\n` +
          `- 分支:\`${env.branchName || run.branch_name}\`\n` +
          `- 合并后会在此 issue 追评。`,
      });
      log(`[push-pr] ✓ 回评 atomgit ${env.portalOwner}/${env.portalRepo}#${env.geoIssueNumber}`);
    } catch (e) {
      console.error(`[push-pr] ⚠ 回评 atomgit 上游失败(不阻断): ${e.message}`);
    }
  }
}

main().catch((err) => {
  console.error(`[push-pr] ❌ ${err.message}`);
  process.exit(1);
});
