#!/usr/bin/env node
// Stage 1 / 5:解析 GEO 问题(对应 self-service 的 requirement + design 合并体,见 ADR-0025)
//
// 流程:getIssue(单条) → 走两条路径之一:
//   A) 标准 — body 含 "## 涉及问题" 表格 → parseProblemIdsFromBody → spawn build-fix-tasks.js
//      → 出 tasks.json(含 questions.json 派生的 urls[] + 各 URL 的 problems[])
//   B) 嗅探 — body 无表格 → 从 body 正则抽 URL → site_hosts 过滤 → 直接造 tasks.json
//      (sniff_mode=true + issue_body 透传给 agent,由 agent 读 issue 描述自己决定要改什么)
//   两条路径任一最终 urls.length == 0 → state.stage = geo-skipped(workflow if guard 自动跳过 2..5)
//
// 跟原实现的差异:
//   - 不再 spawn scan-geo-issues.js(列全部 issue 后再 filter 是 N+1 浪费;mirror 派发已经
//     提供精确的 atomgit_issue,直接 getIssue 单条即可)
//   - 不再调 checkIssueSkipStatus:mirror-accepted-issues.js 的 needsRedispatch 已经在
//     GH 协调 issue label 层做掉了去重(self-service / geo-fix 共享同一套语义,见 ADR-0024)。
//
// 输入 env(由 geo-stage-common.parseEnv 解析):
//   GEO_ATOMGIT_OWNER / GEO_ATOMGIT_REPO / GEO_ATOMGIT_ISSUE   atomgit 上游 ref(必填)
//   GH_MIRROR_ISSUE                                             GH 协调 issue(空时下游 no-op)
//
// 产物:
//   $WORK_DIR/issue.json    上游 issue 原文(便于 stage 2+ debug)
//   $WORK_DIR/tasks.json    01-parse 最终产物(给 02-implement 喂)
//   state.parse_result      指向 tasks.json 绝对路径
//   state.stage             'parse' / 'geo-skipped'
//
// 退出码:
//   0  parse 成功 或 geo-skipped(后续 stage 自然 skip)
//   1  getIssue 失败 / build-fix-tasks 子进程失败(workflow 失败兜底接 retry)

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getIssue } from '../lib/atomgit-api.js';
import { parseEnv } from '../lib/geo-stage-common.js';
import { ensureWorkDir, writeState, writeWorkFile } from '../lib/geo-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, '..');

// 从 issue body 抽 "## 涉及问题" 表格里的 q_NNN 列(原 scan-geo-issues.js 同款)。
// 候选门槛:body 含该表格 → 走标准链路;否则走 sniff 链路。
function parseProblemIdsFromBody(body) {
  if (!body) return [];
  const match = body.match(/## 涉及问题\s*\n\|.+\|\s*\n\|.+\|\s*\n((?:\|.+\|\s*\n?)+)/);
  if (!match) return [];
  const rows = match[1].trim().split('\n').filter((r) => r.includes('|'));
  return rows
    .map((r) => r.split('|').map((c) => c.trim()).filter(Boolean)[0])
    .filter((id) => id && id.startsWith('q_'));
}

// sniff 兜底:从 body 抽所有 URL(markdown 链接 + 裸 URL),按 site_hosts 过滤到本 community 官网域。
// 不要求严格表格格式;给 agent 一个 URL 候选集 + issue_body 原文,让它自己决定要改什么。
function extractOfficialUrlsFromBody(body, siteHosts) {
  if (!body || !siteHosts?.length) return [];
  const hostSet = new Set(siteHosts.map((h) => h.toLowerCase()));
  const urlRe = /https?:\/\/[^\s)<>"'`]+/g;
  const seen = new Set();
  const out = [];
  for (const raw of body.match(urlRe) || []) {
    // 剥末尾标点 .,;)】 之类(markdown 链接闭合 ) 容易粘上)
    const url = raw.replace(/[)\]，。、,.;:!?》】]+$/, '');
    if (seen.has(url)) continue;
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (hostSet.has(host)) {
        seen.add(url);
        out.push(url);
      }
    } catch {
      // ignore 非法 URL
    }
  }
  return out;
}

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

  console.error(
    `[parse] community=${env.community} portal=${env.portalOwner}/${env.portalRepo} issue=${env.geoIssueNumber}`,
  );

  // 1) 直接拉单条 issue(替代旧的 spawn scan-geo-issues.js 全量扫)
  const issue = await getIssue({
    owner: env.portalOwner,
    repo: env.portalRepo,
    issue_number: env.geoIssueNumber,
  });
  const issueUrl =
    issue.html_url ||
    issue.url ||
    `https://atomgit.com/${env.portalOwner}/${env.portalRepo}/issues/${env.geoIssueNumber}`;
  const issueTitle = issue.title || `[GEO] ${env.geoIssueNumber}`;
  const issueBody = issue.body || '';

  await writeWorkFile(env, 'issue.json', JSON.stringify(issue, null, 2));

  // 2) 分流:标准格式(含 "## 涉及问题" 表格)→ Path A;否则 → Path B (sniff)
  const problemIds = parseProblemIdsFromBody(issueBody);
  console.error(
    `[parse] body 解析问题 ID 数: ${problemIds.length}${problemIds.length ? ` (${problemIds.join(', ')})` : ' → sniff fallback'}`,
  );

  let tasks;
  if (problemIds.length > 0) {
    // ── Path A:标准链路 — 喂 build-fix-tasks.js 拼 questions.json + analyze
    const issuePayload = {
      portal: {
        owner: env.portalOwner,
        repo: env.portalRepo,
        base_branch: env.portalDefaultBranch,
      },
      community: env.community,
      issues: [
        {
          number: env.geoIssueNumber,
          title: issueTitle,
          url: issueUrl,
          body: issueBody,
          problem_ids: problemIds,
        },
      ],
    };
    const tasksRaw = runNode('build-fix-tasks.js', [], JSON.stringify(issuePayload));
    tasks = JSON.parse(tasksRaw);
  } else {
    // ── Path B:sniff 兜底 — 从 body 正则抽 URL + site_hosts 过滤,直接造 tasks.json
    const siteHosts = env.communityConfig?.site_hosts || [];
    const sniffedUrls = extractOfficialUrlsFromBody(issueBody, siteHosts);
    console.error(
      `[parse] sniff: body 抽到 ${sniffedUrls.length} 条官网域 URL${sniffedUrls.length ? '\n  ' + sniffedUrls.join('\n  ') : ''}`,
    );

    const cfg = env.communityConfig || {};
    if (sniffedUrls.length === 0) {
      tasks = {
        run_at: new Date().toISOString(),
        portal: {
          owner: env.portalOwner,
          repo: env.portalRepo,
          base_branch: env.portalDefaultBranch,
        },
        community: env.community,
        issue: { number: env.geoIssueNumber, url: issueUrl, title: issueTitle },
        skip: true,
        skip_reason: 'sniff 模式:body 无官网域 URL,放弃',
        urls: [],
        problems: [],
      };
    } else {
      tasks = {
        run_at: new Date().toISOString(),
        portal: {
          owner: env.portalOwner,
          repo: env.portalRepo,
          base_branch: env.portalDefaultBranch,
        },
        community: env.community,
        issue: { number: env.geoIssueNumber, url: issueUrl, title: issueTitle },
        // sniff_mode + issue_body:geo-runner.parsePayload 透传到 buildSlimContext,
        // agent 看到 mode='sniff' + issue_body 时切到"自己读描述决定维度"分支(geo-developer.md)
        sniff_mode: true,
        issue_body: issueBody,
        urls: sniffedUrls.map((u) => ({
          url: u,
          question_id: null,
          question_text: '(sniff: 见 issue_body)',
        })),
        problems: [],
      };
    }
  }

  const tasksFile = await writeWorkFile(env, 'tasks.json', JSON.stringify(tasks, null, 2));

  if (tasks.skip) {
    await writeState(env, {
      stage: 'geo-skipped',
      skip_reason: tasks.skip_reason || 'parse 判 skip',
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
    sniff_mode: tasks.sniff_mode === true,
  });
  console.error(
    `[parse] ✅ parse_result=${tasksFile} urls=${(tasks.urls || []).length} problems=${(tasks.problems || []).length}${tasks.sniff_mode ? ' [sniff]' : ''}`,
  );
}

main().catch((err) => {
  console.error(`[parse] ❌ ${err.message}`);
  process.exit(1);
});
