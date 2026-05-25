#!/usr/bin/env node
// Stage 5 / 5:提 PR
//
// 复用 geo-runner.js 的 pushAndPr(从 execute-fix-runs.js 抽出),完成:
//   1) git add -A + commit + force-push 到 geo/fix-<community>-<issue> 分支
//   2) listPullRequests:存在 open PR → updatePullRequest;否则 createPullRequest
//      createPullRequest 抛 PullRequestAlreadyExistsError → fallback 到 update(竞态保护)
//   3) PR body 用 buildPrBody(run, verify, critic, buildInfo) 拼接:
//      关联 issue + Verify summary + URL 表 + Verify 详情(逐 URL 状态)+ 代码评审折叠块
//   4) git diff 为空 → 写 state.stage='pushed-empty' + exit 0(workflow 后续 setStageLabel)
//   5) PR 成功创建/更新后回评 atomgit 上游 issue,告知 PR URL + 分支
//      (对齐 self-service stage 6 行为,详见 ADR-0026 修订)
//
// 输入 state:
//   parse_result          tasks.json 路径(读 run/urls/problems/community/portal 等)
//   implement_result      work_dir + agent_output_excerpt + critic
//   build_result          { ok, output_dir, pm, build_script, ... }(可选,build-skipped 时 null)
//   test_result           { summary, blocking, checks_path }(读 checks_path 拿完整 verify)
//
// 输出 state:
//   stage         'push-pr' 或 'pushed-empty'(再或 exit 1)
//   push_result   { has_changes, pr_url, pr_number, pr_action }
//
// 失败语义:
//   - git push 失败 / createPR 既不是 already-exists 又抛错 → exit 1,/retry-pr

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

  // critic:从 stage 2 写的 implement_result.critic 还原(body_excerpt 已截 2000 字)
  const criticIn = state.implement_result?.critic || null;
  const critic = criticIn
    ? {
        ok: true,
        verdict: criticIn.verdict,
        reason: criticIn.reason,
        body: criticIn.body_excerpt || '',
      }
    : null;

  // verify:从 stage 4 写的 checks_path 完整 JSON 文件还原(state.json 只存 summary + path)
  let verify = null;
  if (state.test_result?.checks_path && fs.existsSync(state.test_result.checks_path)) {
    try {
      verify = JSON.parse(fs.readFileSync(state.test_result.checks_path, 'utf-8'));
    } catch (e) {
      log(`[push-pr] ⚠ 读 checks_path 失败,verify 段在 PR body 里会少: ${e.message}`);
    }
  }

  // buildInfo:从 stage 3 还原(buildPrBody 当前不读 buildInfo 字段,但保留接口给 followup)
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

  // 回评 atomgit 上游 issue:跟 self-service 06-push-pr.js 对齐 — PR 创建是上游
  // 提交者最关心的里程碑。失败 swallow,主链路已完成不应再阻断。
  // 文案故意不暴露预览地址(预览地址是内部资源,通过 GH 协调仓 / PR 评论展示)。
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
