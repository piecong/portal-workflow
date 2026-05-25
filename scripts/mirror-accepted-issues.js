#!/usr/bin/env node
// Mirror AtomGit "已接纳" issue 到 GitHub 协调仓 + 触发主链路 (ADR-0014 / 0015 / 0016 / 0018)
//
// 触发: cron 30min (.github/workflows/mirror-issues.yml) + workflow_dispatch
// 多 portal: 循环 config/portals.yml 注册的每个 portal,逐个跑 mirror 逻辑(ADR-0018)
// 接纳信号(三选一):
//   - A. atomgit issue 上有 label `auto-mirror`(env MIRROR_LABEL 可覆盖)
//        label 只有仓库 maintainer 能打,等价于人工 ack,直接收
//   - B. atomgit issue 任一评论顶格 `/accept`,且**评论人** atomgit_id 在
//        portals.yml 的 `accept_users` 白名单里(收口默认,避免任意访客触发主链路)
//        未配白名单 → 完全禁用 /accept 评论路径
//   - C. atomgit issue 的 `issue_state` = `进行中`(env MIRROR_IN_PROGRESS_STATE
//        可覆盖)。状态只有仓库 maintainer 能改,等价于 label 信号
// 去重:GitHub mirror issue body 嵌 `<!-- mirror-of: owner/repo#N -->` marker;
//      新一轮 poll 扫本仓 label=mirror:atomgit 的 open issue 解析 marker,已 mirror 的跳过。
//      marker 天然带 atomgit owner/repo → 区分 portal 不需要额外 label。
// 触发主链路:用 repository_dispatch(type=mirror-accepted)而不是 /accept 评论 —— GitHub 规定
//      内置 GITHUB_TOKEN 产生的事件不再触发其他 workflow,/accept 评论会被静默丢弃(ADR-0015)。
// 自愈:已有 mirror issue 但**没有任何 stage:* 标签 + 非 failed + 创建超过 15 分钟**,认为
//      上一次 dispatch 没成功落地(可能 portal-self-service 没启动 / 临时 runner 挂),重派
//      一次 mirror-accepted。详见 needsRedispatch + ADR-0016。
// 失败容忍:单条 mirror / redispatch 失败不抛,下一轮 cron 继续重试。
//      单个 portal 整体失败也不抛,继续跑下一个 portal。
import {
  listIssues,
  listIssueComments as atomgitListIssueComments,
  addIssueComment as atomgitAddComment,
} from './lib/atomgit-api.js';
import {
  createIssue,
  listOpenIssuesByLabel,
  dispatchEvent,
} from './lib/github-api.js';
import { loadPortals, parseMirrorMarker, mirrorMarker } from './lib/portals.js';

const ghRepo = process.env.GITHUB_REPOSITORY;
if (!ghRepo) throw new Error('GITHUB_REPOSITORY env required');
const [owner, repo] = ghRepo.split('/');

const MIRROR_LABEL = process.env.MIRROR_LABEL || 'auto-mirror';
const MIRROR_TRACK_LABEL = 'mirror:atomgit';
const DRY_RUN = process.env.MIRROR_DRY_RUN === '1';

// kind 路由 — 两条主链路按 atomgit issue 标题前缀分流:
//   - 标题以 [GEO] 开头(大小写不敏感) → kind:geo,走 SEO/GEO 修复链路(geo-fix.yml)
//   - 其它                               → kind:portal,走 portal 自助 6 stage(portal-self-service.yml)
//
// 体现在两个维度,两边必须一致才不会路由错:
//   1) GitHub mirror issue label:`kind:portal` / `kind:geo`
//      — 给 issue_comment 入口(/retry 等手动评论)用,workflow 在 if: 里查 issue.labels
//   2) repository_dispatch event_type:`mirror-accepted`(portal) / `geo-fix-requested`(geo)
//      — workflow 的 `on.repository_dispatch.types` 是天然 routing key,
//        不能用 client_payload 字段,因为它无法出现在 workflow 的 `on:` 级别的过滤里
//
// 检测口子集中在 mirror 脚本 — 提交者标题前缀是唯一权威,下游只看 label / event_type,
// 不重新解析标题。
const GEO_TITLE_RE = /^\s*\[GEO\]/i;
function pickRoute(atomgitTitle) {
  if (GEO_TITLE_RE.test(atomgitTitle || '')) {
    return { kind: 'geo', label: 'kind:geo', eventType: 'geo-fix-requested' };
  }
  return { kind: 'portal', label: 'kind:portal', eventType: 'mirror-accepted' };
}

// atomgit issue.issue_state 是 portal 自己的工作流状态(中文),实测取值:
//   "待办的" / "进行中" / "已完成" / ...(详见 atomgit API 响应)
// 默认 "进行中" 等价于 maintainer 在 atomgit web 上把 issue 推进到执行阶段 — 用作
// 等价的接纳信号(maintainer 操作,不会被普通访客触发)。
const IN_PROGRESS_STATE = process.env.MIRROR_IN_PROGRESS_STATE || '进行中';

// 自愈阈值:mirror 创建后多久内不重派(避免跟刚 dispatch 出去、还没起步的 run 抢)。
// stage:* label 在 stage 1 Node 脚本里才落,从 dispatch 到那一刻通常 30-60s,
// 给 15 min 缓冲;cron 是 30 min,本次跳过下次还会再判,稳。
const REDISPATCH_FRESH_THRESHOLD_MS = 15 * 60 * 1000;

// /accept 判定与主 workflow trigger 保持一致:首行 trim 后 startsWith('/accept')
function commentMatchesAccept(body) {
  if (!body) return false;
  const firstLine = body.split('\n')[0].trim();
  return firstLine.startsWith('/accept');
}

function issueLabelNames(issue) {
  return (issue.labels || [])
    .map((l) => (typeof l === 'string' ? l : l && l.name))
    .filter(Boolean);
}

// 已有 mirror issue 是否需要"自愈"重派 mirror-accepted dispatch。
// 决策树(详见 ADR-0016):
//   - 有任意 stage:* label  → 主链路至少跑到了 stage 1,不重派
//   - 有 failed label       → 用户在 /retry 流程里,不重派(避免抢 retry)
//   - 创建 < FRESH 阈值     → 上一轮 cron 刚 dispatch,等下一轮再看,不重派
//   - 其它                  → 卡住了(dispatch 丢了 / workflow 没启动 / 配置漏了),重派
function needsRedispatch(mirrorIssue) {
  const names = issueLabelNames(mirrorIssue);
  if (names.some((n) => n.startsWith('stage:'))) return { redispatch: false, reason: 'has stage:* label' };
  if (names.includes('failed')) return { redispatch: false, reason: 'has failed label (manual /retry)' };
  const createdAt = mirrorIssue.created_at ? new Date(mirrorIssue.created_at).getTime() : 0;
  if (createdAt && Date.now() - createdAt < REDISPATCH_FRESH_THRESHOLD_MS) {
    return { redispatch: false, reason: 'fresh mirror (< 15min)' };
  }
  return { redispatch: true, reason: 'no stage label and not fresh' };
}

// 自愈重派同样按 kind 走对应 event_type:
//   - 已经打了 kind:geo label → geo-fix-requested(老的 geo mirror 续命)
//   - 其它(包括 kind:portal / 历史无 kind label 的)→ mirror-accepted
// 历史无 label 的 mirror 默认按 portal 路由 — 本次改动落地前所有 mirror 都是 openEuler,
// 走 portal 链路天然正确,不强求老 issue 补 label。
function routeFromExisting(mirrorIssue, fallbackTitle) {
  const names = issueLabelNames(mirrorIssue);
  if (names.includes('kind:geo')) {
    return { kind: 'geo', label: 'kind:geo', eventType: 'geo-fix-requested' };
  }
  if (names.includes('kind:portal')) {
    return { kind: 'portal', label: 'kind:portal', eventType: 'mirror-accepted' };
  }
  // 旧 mirror 没 kind:* label,按标题前缀兜底(本仓 mirror title = `[mirror] <原 atomgit title>`)
  return pickRoute(fallbackTitle);
}

async function redispatchExisting({ portal, mirrorIssue, atomgitRef }) {
  const route = routeFromExisting(mirrorIssue, mirrorIssue.title);
  if (DRY_RUN) {
    console.log(
      `[mirror][${portal.alias}][DRY] would re-dispatch ${route.eventType} for GH #${mirrorIssue.number} (← atomgit ${atomgitRef.owner}/${atomgitRef.repo}#${atomgitRef.number})`
    );
    return;
  }
  await dispatchEvent({
    owner,
    repo,
    event_type: route.eventType,
    client_payload: {
      issue_number: mirrorIssue.number,
      // issue_title 仅用于 workflow run-name 展示(Actions 列表不用点进 run 就能看处理哪条)。
      // truncate 80 字符避免 run-name 过长。
      issue_title: (mirrorIssue.title || '').slice(0, 80),
      source: 'mirror-self-heal',
      kind: route.kind,
      atomgit_owner: portal.atomgit.owner,
      atomgit_repo: portal.atomgit.repo,
      atomgit_issue: atomgitRef.number,
      reason: 'no stage label observed, redispatching',
    },
  });
  console.log(
    `[mirror][${portal.alias}] ↻ redispatch(${route.eventType}) → GH #${mirrorIssue.number} (← atomgit ${atomgitRef.owner}/${atomgitRef.repo}#${atomgitRef.number})`
  );
}

// 一次性把本仓所有 mirror:atomgit open issue 拉出来,按 marker 分桶 → 各 portal 直接查。
// 不为每个 portal 各扫一次本仓(label 查询 portal 无关,一次足够)。
async function loadExistingMirrorsAllPortals() {
  const mirrors = await listOpenIssuesByLabel({ owner, repo, label: MIRROR_TRACK_LABEL });
  const map = new Map();
  for (const issue of mirrors) {
    const ref = parseMirrorMarker(issue.body);
    if (!ref) continue;
    map.set(`${ref.owner}/${ref.repo}#${ref.number}`, issue);
  }
  return map;
}

async function collectAccepted(portal) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  // 白名单已在 loadPortals() 里小写化 + 过滤,这里直接进 Set。
  // size=0 → /accept 评论路径完全禁用(label / 进行中 状态仍可触发)。
  const acceptUsers = new Set(portal.accept_users || []);

  // A: label 命中 — maintainer 操作,直接收
  const labeled = await listIssues({
    owner: portalOwner,
    repo: portalRepo,
    state: 'open',
    labels: MIRROR_LABEL,
  });
  const byNum = new Map();
  for (const i of labeled) byNum.set(i.number, { issue: i, reason: `label=${MIRROR_LABEL}` });

  // B + C: 一次拉全量 open,在同一遍循环里判 state 和评论(各路径互斥跳过)
  const allOpen = await listIssues({ owner: portalOwner, repo: portalRepo, state: 'open' });
  for (const i of allOpen) {
    if (byNum.has(i.number)) continue;

    // C: issue_state = 进行中 → 直接收(maintainer 在 atomgit web 上推进状态,等价 label)。
    //    放在评论扫描之前,省一次 listIssueComments 调用。
    if (i.issue_state === IN_PROGRESS_STATE) {
      byNum.set(i.number, { issue: i, reason: `issue_state=${IN_PROGRESS_STATE}` });
      continue;
    }

    // B: /accept 评论,且评论人 atomgit_id 在白名单。白名单空 → 路径禁用。
    if (acceptUsers.size === 0) continue;

    let comments;
    try {
      comments = await atomgitListIssueComments({
        owner: portalOwner,
        repo: portalRepo,
        issue_number: i.number,
      });
    } catch (e) {
      console.error(`[mirror][${portal.alias}] 扫 atomgit #${i.number} 评论失败,跳过: ${e.message}`);
      continue;
    }
    // 评论 user.login 大小写不敏感比较 — atomgit 自己也不区分 login 大小写
    const hit = comments.find(
      (c) =>
        commentMatchesAccept(c.body) &&
        c.user &&
        typeof c.user.login === 'string' &&
        acceptUsers.has(c.user.login.toLowerCase())
    );
    if (hit) {
      byNum.set(i.number, { issue: i, reason: `评论 /accept by @${hit.user.login}` });
    }
  }
  return Array.from(byNum.values());
}

function buildMirrorBody({ portal, atomgitIssue }) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  // marker 是 HTML 注释,渲染时不可见;resolve-portal.js / 自愈逻辑都靠它反查 portal。
  // 故意**不**在正文里写 "镜像自 atomgit issue ..." / "提交者 @xxx" / "Portal: ..."
  // 这些可见字样 —— 协调仓对外是黑盒,不暴露源 issue 出处 / 上游账号(避免 @-mention
  // 通知到非 GitHub 用户、也不引导 reviewer 跳出去 atomgit 看)。维护者真要查源 issue,
  // 直接看 issue body 源码里的 mirror-of marker 即可。
  const marker = mirrorMarker({ owner: portalOwner, repo: portalRepo, number: atomgitIssue.number });
  const originalBody = (atomgitIssue.body || '').trim() || '*(原 issue 无正文)*';
  return [marker, '', originalBody].join('\n');
}

async function mirrorOne({ portal, atomgitIssue, reason }) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  const key = `${portalOwner}/${portalRepo}#${atomgitIssue.number}`;
  const title = `[mirror] ${atomgitIssue.title}`;
  const body = buildMirrorBody({ portal, atomgitIssue });

  if (DRY_RUN) {
    console.log(`[mirror][${portal.alias}][DRY] would create GH issue mirroring ${key}: "${title}"`);
    return null;
  }

  const route = pickRoute(atomgitIssue.title);
  const created = await createIssue({
    owner,
    repo,
    title,
    body,
    labels: [MIRROR_TRACK_LABEL, route.label],
  });
  console.log(`[mirror][${portal.alias}] ✓ 创建 GH issue #${created.number} ← atomgit ${key} (${route.label})`);

  // 触发主链路 — kind 决定派发哪个事件,事件类型即 workflow 的 routing key:
  //   mirror-accepted     → portal-self-service.yml(6 stage)
  //   geo-fix-requested   → geo-fix.yml(2 agent)
  // 不能用 addIssueComment('/accept') —— GitHub 规定 GITHUB_TOKEN 产生的事件不会
  // 再触发其他 workflow,会被静默丢弃(详见 ADR-0015)。改用 repository_dispatch。
  await dispatchEvent({
    owner,
    repo,
    event_type: route.eventType,
    client_payload: {
      issue_number: created.number,
      // issue_title 仅用于 workflow run-name 展示;truncate 80 字符
      issue_title: (created.title || '').slice(0, 80),
      source: 'mirror',
      kind: route.kind,
      atomgit_owner: portalOwner,
      atomgit_repo: portalRepo,
      atomgit_issue: atomgitIssue.number,
      reason,
    },
  });
  console.log(`[mirror][${portal.alias}] ✓ dispatch(${route.eventType}) → GH #${created.number}`);

  // 回评 atomgit 原 issue。失败不抛 — mirror 主链路已启动,回评只是通知。
  // 故意不暴露协调仓 URL:协调仓对提交者是黑盒。
  // 文案只承诺真的会回评 atomgit 原 issue 的事项:PR 创建(stage 6)+ PR 合并(poll)。
  // 预览地址只评 atomgit PR,不评原 issue —— 提交者要看预览自己点 PR 进去。
  try {
    await atomgitAddComment({
      owner: portalOwner,
      repo: portalRepo,
      issue_number: atomgitIssue.number,
      body:
        `🤖 已接纳本 issue,自动化处理流程已启动。\n\n` +
        `主要里程碑(PR 创建 / 合并)会回评到本 issue,预览地址会评论在自动创建的 PR 上。`,
    });
    console.log(`[mirror][${portal.alias}] ✓ 回评 atomgit ${key}`);
  } catch (e) {
    console.error(`[mirror][${portal.alias}] ⚠ 回评 atomgit ${key} 失败(主链路不受影响): ${e.message}`);
  }
  return created;
}

// 单个 portal 的 mirror 主循环:列候选 → 与已有 mirror 对账 → 新建 / 自愈重派。
// existingAll 是跨 portal 共享的 map(避免每个 portal 各扫一次本仓 label),内层按
// `<owner>/<repo>#<N>` key 查只属于本 portal 的。
async function processPortal({ portal, existingAll }) {
  const acceptUsersStr = portal.accept_users && portal.accept_users.length
    ? portal.accept_users.join(',')
    : '(empty — /accept comment path disabled)';
  console.log(
    `[mirror][${portal.alias}] start; atomgit=${portal.atomgit.owner}/${portal.atomgit.repo} ` +
      `label=${MIRROR_LABEL} in_progress=${IN_PROGRESS_STATE} accept_users=${acceptUsersStr}`
  );

  let candidates;
  try {
    candidates = await collectAccepted(portal);
  } catch (e) {
    console.error(`[mirror][${portal.alias}] ✗ collectAccepted 失败: ${e.message}`);
    return { portal: portal.alias, todo: 0, ok: 0, fail: 0, heal: 0, healOk: 0, healFail: 0, skipped: 0, error: e.message };
  }
  console.log(`[mirror][${portal.alias}] atomgit 已接纳候选: ${candidates.length}`);

  const todo = [];
  const toRedispatch = [];
  for (const { issue, reason } of candidates) {
    const key = `${portal.atomgit.owner}/${portal.atomgit.repo}#${issue.number}`;
    const existed = existingAll.get(key);
    if (!existed) {
      todo.push({ issue, reason });
      continue;
    }
    const verdict = needsRedispatch(existed);
    if (verdict.redispatch) {
      console.log(
        `[mirror][${portal.alias}] · ${key} 已有 GH mirror #${existed.number},但 ${verdict.reason} → 自愈重派`
      );
      toRedispatch.push({
        mirrorIssue: existed,
        atomgitRef: { owner: portal.atomgit.owner, repo: portal.atomgit.repo, number: issue.number },
      });
    } else {
      console.log(
        `[mirror][${portal.alias}] · ${key} 已有 GH mirror #${existed.number},${verdict.reason},跳过`
      );
    }
  }
  console.log(`[mirror][${portal.alias}] 新增待 mirror: ${todo.length}  自愈待重派: ${toRedispatch.length}`);

  let ok = 0;
  let fail = 0;
  for (const { issue, reason } of todo) {
    try {
      await mirrorOne({ portal, atomgitIssue: issue, reason });
      ok++;
    } catch (e) {
      console.error(`[mirror][${portal.alias}] ✗ atomgit #${issue.number} mirror 失败: ${e.message}`);
      fail++;
    }
  }

  let healOk = 0;
  let healFail = 0;
  for (const { mirrorIssue, atomgitRef } of toRedispatch) {
    try {
      await redispatchExisting({ portal, mirrorIssue, atomgitRef });
      healOk++;
    } catch (e) {
      console.error(
        `[mirror][${portal.alias}] ✗ 自愈重派 GH #${mirrorIssue.number} 失败: ${e.message}`
      );
      healFail++;
    }
  }

  const skipped = candidates.length - todo.length - toRedispatch.length;
  return {
    portal: portal.alias,
    todo: todo.length,
    ok,
    fail,
    heal: toRedispatch.length,
    healOk,
    healFail,
    skipped,
  };
}

async function main() {
  const portals = loadPortals();
  console.log(`[mirror] portals=${portals.map((p) => p.alias).join(',')} label=${MIRROR_LABEL} dryRun=${DRY_RUN}`);

  const existingAll = await loadExistingMirrorsAllPortals();
  console.log(`[mirror] 已有 mirror(GH open,全 portal): ${existingAll.size}`);

  const results = [];
  for (const portal of portals) {
    try {
      const r = await processPortal({ portal, existingAll });
      results.push(r);
    } catch (e) {
      console.error(`[mirror][${portal.alias}] ✗ 整体失败(跳过,继续下一个 portal): ${e.message}`);
      results.push({ portal: portal.alias, error: e.message });
    }
  }

  // 汇总打印
  const totals = results.reduce(
    (acc, r) => ({
      todo: acc.todo + (r.todo || 0),
      ok: acc.ok + (r.ok || 0),
      fail: acc.fail + (r.fail || 0),
      heal: acc.heal + (r.heal || 0),
      healOk: acc.healOk + (r.healOk || 0),
      healFail: acc.healFail + (r.healFail || 0),
      skipped: acc.skipped + (r.skipped || 0),
    }),
    { todo: 0, ok: 0, fail: 0, heal: 0, healOk: 0, healFail: 0, skipped: 0 }
  );
  const summary =
    `mirror done; portals=${portals.length} ` +
    `new=${totals.todo} ok=${totals.ok} fail=${totals.fail} ` +
    `heal=${totals.heal} healOk=${totals.healOk} healFail=${totals.healFail} skipped=${totals.skipped}`;
  console.log(`[mirror] ${summary}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    const lines = [
      `### Mirror summary`,
      `- label: \`${MIRROR_LABEL}\``,
      `- ${summary}`,
      ``,
      `| portal | new | ok | fail | heal | healOk | healFail | skipped | error |`,
      `|---|---:|---:|---:|---:|---:|---:|---:|---|`,
    ];
    for (const r of results) {
      lines.push(
        `| ${r.portal} | ${r.todo ?? '-'} | ${r.ok ?? '-'} | ${r.fail ?? '-'} | ${r.heal ?? '-'} | ${r.healOk ?? '-'} | ${r.healFail ?? '-'} | ${r.skipped ?? '-'} | ${r.error || ''} |`
      );
    }
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
}

await main();
