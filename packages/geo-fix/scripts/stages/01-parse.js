#!/usr/bin/env node
// Stage 1 / 5:解析 GEO 问题
//
// 对应 self-service 的 requirement + design 合并体(详见 ADR-0025):
//   scan-geo-issues.js  → 列 atomgit 上游全部 [GEO] open issue,带 checkIssueSkipStatus 过滤
//   build-fix-tasks.js  → 把目标 issue 翻译成结构化 fix tasks(URL 列表 + problem 描述)
//
// 跟旧 workflow 的 "Scan + fix" step 第 1-2 段等价,只是改用 spawnSync 调子脚本(不动
// scan-geo-issues.js / build-fix-tasks.js 的 CLI 形态)+ 落 state.json 给后面 stage 读。
//
// 输入 env(由 geo-stage-common.parseEnv 解析):
//   GEO_ATOMGIT_OWNER / GEO_ATOMGIT_REPO / GEO_ATOMGIT_ISSUE   atomgit 上游 ref(必填)
//   GH_MIRROR_ISSUE                                             GH 协调 issue(空时下游 no-op)
//
// 产物:
//   $WORK_DIR/scan.json     scan-geo-issues.js 全量输出
//   $WORK_DIR/issue.json    单条 issue 内嵌 community(给 build-fix-tasks.js 喂)
//   $WORK_DIR/tasks.json    build-fix-tasks.js 输出(后面 stage 用)
//   state.parse_result      指向 tasks.json 绝对路径
//   state.stage             'parse' / 'geo-skipped'
//
// 退出码:
//   0  parse 成功 或 geo-skipped(都让 workflow 后续 stage 自然 skip)
//   1  scan / build-fix-tasks 子进程失败(workflow 失败兜底接 retry)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from '../lib/geo-stage-common.js';
import { ensureWorkDir, writeState, writeWorkFile } from '../lib/geo-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, '..');

function runNode(script, args, stdin) {
  const r = spawnSync('node', [path.join(SCRIPTS_DIR, script), ...args], {
    input: stdin,
    stdio: ['pipe', 'pipe', 'inherit'],
    encoding: 'utf-8',
    maxBuffer: 50 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`${script} 退出码 ${r.status}`);
  }
  return r.stdout;
}

async function main() {
  const env = parseEnv();
  const wd = await ensureWorkDir(env);

  console.error(`[parse] community=${env.community} portal=${env.portalOwner}/${env.portalRepo} issue=${env.geoIssueNumber}`);

  // 1) scan-geo-issues.js:列上游全部 [GEO] open issue(全量扫,带 checkIssueSkipStatus 过滤)
  const scanRaw = runNode('scan-geo-issues.js', [
    `--owner=${env.portalOwner}`,
    `--repo=${env.portalRepo}`,
  ]);
  const scan = JSON.parse(scanRaw);
  await writeWorkFile(env, 'scan.json', JSON.stringify(scan, null, 2));

  // 2) 收敛到目标 issue。AtomGit 的 issue.number 是字符串("3" 不是 3),所以用 String()
  //    比较,避免 JS 严格相等下 number 和 string 不等;也跟 workflow 旧实现的 jq --arg n
  //    + tostring 兼容(对原 workflow 而言,fix 是 0a2f617 已经修过)
  const target = (scan.issues || []).find(
    (it) => String(it.number) === String(env.geoIssueNumber),
  );
  const issueCount = target ? 1 : 0;

  console.error(`[parse] scan 命中 ${(scan.issues || []).length} 条,目标 issue ${env.geoIssueNumber} ${target ? '命中' : '未命中'}`);

  if (issueCount === 0) {
    // 目标 issue 已 close / 已 mark processed / 不在 [GEO] 集 — 终态 geo-skipped,
    // 后续 stage 由 workflow if guard 自然跳过
    await writeState(env, {
      stage: 'geo-skipped',
      skip_reason: 'target issue 不在 scan 结果中(已 close / 已处理 / 已跳过)',
      portal_owner: env.portalOwner,
      portal_repo: env.portalRepo,
      portal_default_branch: env.portalDefaultBranch,
      gh_mirror_issue: env.ghMirrorIssue,
      branch_name: env.branchName,
    });
    console.error('[parse] → state.stage=geo-skipped,exit 0');
    return;
  }

  // 3) 单 issue 拼回 community + 上游 portal owner/repo,喂给 build-fix-tasks.js
  //    (build-fix-tasks.js 期望 input.issues:[{number, problem_ids, ...}] + input.community,
  //    用 stdin 走 readInput,等价于 --input=<file>)
  const issuePayload = {
    portal: {
      owner: env.portalOwner,
      repo: env.portalRepo,
      base_branch: env.portalDefaultBranch,
    },
    community: env.community,
    issues: [target],
  };
  await writeWorkFile(env, 'issue.json', JSON.stringify(issuePayload, null, 2));

  const tasksRaw = runNode('build-fix-tasks.js', [], JSON.stringify(issuePayload));
  const tasks = JSON.parse(tasksRaw);
  const tasksFile = await writeWorkFile(env, 'tasks.json', JSON.stringify(tasks, null, 2));

  // build-fix-tasks.js 自己也会标 skip(skip:true + skip_reason),这种情况进同一 geo-skipped 终态
  if (tasks.skip) {
    await writeState(env, {
      stage: 'geo-skipped',
      skip_reason: tasks.skip_reason || 'build-fix-tasks 判 skip',
      parse_result: tasksFile,
      portal_owner: env.portalOwner,
      portal_repo: env.portalRepo,
      portal_default_branch: env.portalDefaultBranch,
      gh_mirror_issue: env.ghMirrorIssue,
      branch_name: env.branchName,
    });
    console.error(`[parse] → state.stage=geo-skipped (${tasks.skip_reason}),exit 0`);
    return;
  }

  await writeState(env, {
    stage: 'parse',
    parse_result: tasksFile,
    portal_owner: env.portalOwner,
    portal_repo: env.portalRepo,
    portal_default_branch: env.portalDefaultBranch,
    gh_mirror_issue: env.ghMirrorIssue,
    branch_name: env.branchName,
    url_count: (tasks.urls || []).length,
    problem_count: (tasks.problems || []).length,
  });
  console.error(`[parse] ✅ parse_result=${tasksFile} urls=${(tasks.urls || []).length} problems=${(tasks.problems || []).length}`);
}

main().catch((err) => {
  console.error(`[parse] ❌ ${err.message}`);
  process.exit(1);
});
