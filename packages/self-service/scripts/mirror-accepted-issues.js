#!/usr/bin/env node
// Mirror AtomGit 已接纳 issue 到 GitHub 协调仓 + 触发主链路
// (ADR-0014 / 0015 / 0016 / 0018 / 0024)
//
// 触发: cron 30min (.github/workflows/mirror-issues.yml) + workflow_dispatch
// 多 portal: 循环 portal-registry (packages/shared/portal-registry/portals.yml) 注册的每个 portal,
//   逐个跑 mirror 逻辑(ADR-0018)
//
// 接纳信号(ADR-0024):atomgit issue 任一评论顶格匹配命令,且评论人 atomgit_id
// 在 portal-registry 的 `accept_users` 白名单内。命令同时也是**路由权威**(决定走 portal
// 还是 geo);atomgit issue 标题里的 `[GEO]` 前缀仅作社区软约定(肉眼可见),
// **不参与代码路由判断**。
//
// 命令(精确单词匹配 — 把 body 内所有空白 / 换行 strip 掉后等值比较):
//   /accept       → portal 路由 → dispatch mirror-accepted    → self-service.yml
//   /accept-geo   → geo    路由 → dispatch geo-fix-requested  → geo-fix.yml
//
// 本次去除的历史路径(详见 ADR-0024):
//   - `auto-mirror` label 路径:当前 atomgit 仓还没拿到 label 创建权限(申请中)。
//     将来在 `auto-handle` / `auto-handle-geo` 名下重新引入(一刀切重命名,无过渡)
//   - `issue_state=进行中` 路径:状态信号无法区分 portal/geo,放弃
//   - `[GEO]` 标题前缀路由:标题不再是路由权威,改由命令决定
//
// 去重:GH mirror issue body 嵌 `<!-- mirror-of: owner/repo#N -->` marker;
//      新一轮 cron 扫本仓 label=mirror:atomgit 的 open issue 解析 marker,已 mirror
//      的不再重复 mirror。marker 天然带 atomgit owner/repo → 区分 portal 不需要
//      额外 label。
// 触发主链路:用 repository_dispatch(type=mirror-accepted / geo-fix-requested)
//      而不是发 `/accept` 评论 — GitHub 规定 GITHUB_TOKEN 产生的事件不再触发其他
//      workflow(ADR-0015),评论会被静默丢弃。
// 自愈:已有 mirror issue 但**没有任何 stage:* 标签 + 非 failed + 创建超过 15 分钟**,
//      认为上一次 dispatch 没成功落地(可能 self-service 没启动 / 临时
//      runner 挂),重派对应事件。详见 needsRedispatch + ADR-0016。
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
  addIssueComment as ghAddIssueComment,
} from './lib/github-api.js';
import { loadPortals, parseMirrorMarker, mirrorMarker } from 'portal-registry';

const ghRepo = process.env.GITHUB_REPOSITORY;
if (!ghRepo) throw new Error('GITHUB_REPOSITORY env required');
const [owner, repo] = ghRepo.split('/');

const MIRROR_TRACK_LABEL = 'mirror:atomgit';
const DRY_RUN = process.env.MIRROR_DRY_RUN === '1';

// 命令 → 路由表。路由分两条主链路(ADR-0024):
//   - portal: GitHub mirror issue 打 `kind:portal` label,派发 `mirror-accepted` 事件,
//             self-service.yml 接;
//   - geo:    GitHub mirror issue 打 `kind:geo`    label,派发 `geo-fix-requested` 事件,
//             geo-fix.yml 接。
// `kind:*` label 留在 GH mirror 上是为了:
//   1) 自愈重派路径(routeFromExisting)知道老 mirror 当时是哪条路由
//   2) issue_comment 路径(/retry / /retry-geo)在 workflow if-guard 里防错路由
const COMMAND_ROUTES = {
  '/accept':     { kind: 'portal', label: 'kind:portal', eventType: 'mirror-accepted'   },
  '/accept-geo': { kind: 'geo',    label: 'kind:geo',    eventType: 'geo-fix-requested' },
};

// 评论 body → 精确单词匹配:strip 全部空白(空格 / tab / 换行 / CR)后等值比较。
// 这样写的几个边界:
//   - "/accept\n"          ✓ 命中(尾换行被吃)
//   - "  /accept  "        ✓ 命中(前后空白被吃)
//   - "/accept now"        ✗ 不命中(多了 "now",strip 后不等)
//   - "please /accept"     ✗ 不命中
//   - "/accept-geo"        ✓ 命中 geo 路由(完整字符串等值,与 /accept 互不混淆)
// 故意**不**用 startsWith — startsWith('/accept') 也会命中 /accept-geo,容易踩坑。
function classifyComment(body) {
  if (!body) return null;
  const stripped = body.replace(/\s+/g, '');
  return COMMAND_ROUTES[stripped] || null;
}

function issueLabelNames(issue) {
  return (issue.labels || [])
    .map((l) => (typeof l === 'string' ? l : l && l.name))
    .filter(Boolean);
}

// 自愈阈值:mirror 创建后多久内不重派(避免跟刚 dispatch 出去、还没起步的 run 抢)。
// stage:* label 在 stage 1 Node 脚本里才落,从 dispatch 到那一刻通常 30-60s,
// 给 15 min 缓冲;cron 是 30 min,本次跳过下次还会再判,稳。
const REDISPATCH_FRESH_THRESHOLD_MS = 15 * 60 * 1000;

// 已有 mirror issue 是否需要"自愈"重派 dispatch。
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

// 自愈重派按 mirror 当时打的 kind:* label 决定 event_type:
//   - 有 kind:geo    → geo-fix-requested
//   - 其它(kind:portal / 历史无 kind label)→ mirror-accepted
// 历史无 label 的 mirror 全部是 ADR-0024 之前的 openEuler portal,走 portal 链路天然正确。
function routeFromExisting(mirrorIssue) {
  const names = issueLabelNames(mirrorIssue);
  if (names.includes('kind:geo')) {
    return COMMAND_ROUTES['/accept-geo'];
  }
  return COMMAND_ROUTES['/accept'];
}

async function redispatchExisting({ portal, mirrorIssue, atomgitRef }) {
  const route = routeFromExisting(mirrorIssue);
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

// 唯一接纳信号(ADR-0024):atomgit issue 上有匹配命令(/accept / /accept-geo)的评论,
// 且评论人 atomgit_id 在 portal.accept_users 白名单里。白名单空 → 完全禁用本 portal
// 的评论路径(避免任意访客触发主链路)。
//
// 一条 issue 上多条匹配评论时,**第一条命中**胜出 — 路由方向以最早的明确意图为准。
// 真要切换路由(portal ↔ geo),关闭现有 mirror 重接纳。
async function collectAccepted(portal) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  const acceptUsers = new Set(portal.accept_users || []);

  if (acceptUsers.size === 0) {
    console.log(`[mirror][${portal.alias}] accept_users 白名单为空,本 portal 评论路径禁用,跳过`);
    return [];
  }

  const allOpen = await listIssues({ owner: portalOwner, repo: portalRepo, state: 'open' });
  const accepted = [];
  for (const i of allOpen) {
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
    // 评论按时间顺序 — 第一条命中即停。user.login 大小写不敏感(atomgit 自身也不区分)。
    let hit = null;
    for (const c of comments) {
      const route = classifyComment(c.body);
      if (!route) continue;
      if (!c.user || typeof c.user.login !== 'string') continue;
      if (!acceptUsers.has(c.user.login.toLowerCase())) continue;
      hit = { route, comment: c };
      break;
    }
    if (hit) {
      const cmd = (hit.comment.body || '').replace(/\s+/g, '');
      accepted.push({
        issue: i,
        reason: `评论 ${cmd} by @${hit.comment.user.login}`,
        route: hit.route,
        acceptedBy: hit.comment.user.login,
        acceptedCmd: cmd,
      });
    }
  }
  return accepted;
}

function buildMirrorBody({ portal, atomgitIssue }) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  // marker 是 HTML 注释,渲染时不可见;resolve-portal.js / 自愈逻辑都靠它反查 portal。
  // 正文保持最小化 —— 只放 marker + 原 issue 内容,不写 "镜像自 ..." / "提交者 @xxx"
  // 一类的可见字样到正文(避免 @-mention 通知到非 GitHub 用户、也不混淆原 issue 内容)。
  // 可见的来源信息走 mirrorOne 里的 post-create comment(GH 协调仓内部 metadata,
  // 用户名一律用反引号包裹,避免 GitHub 自动 @-mention)。
  const marker = mirrorMarker({ owner: portalOwner, repo: portalRepo, number: atomgitIssue.number });
  const originalBody = (atomgitIssue.body || '').trim() || '*(原 issue 无正文)*';
  return [marker, '', originalBody].join('\n');
}

// GH 协调 issue 上贴一条来源 metadata 评论(给维护者看)。
// 跟 mirror body 的"对外黑盒"语义分离:body 保持纯净,来源信息走评论 channel。
// 用户名 / 命令一律包反引号,**绝不**用 `@username` 形式 —— atomgit 用户名不一定是
// GitHub 用户名,直接 @ 会触发 GitHub 给非相关账号发 ghost-mention 通知。
function buildSourceInfoComment({ portal, atomgitIssue, route, acceptedBy, acceptedCmd }) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  const atomgitUrl = `https://atomgit.com/${portalOwner}/${portalRepo}/issues/${atomgitIssue.number}`;
  const lines = [
    '## 📌 Mirror 来源',
    '',
    `- **Portal**: \`${portal.alias}\`${portal.display_name ? ` — ${portal.display_name}` : ''}`,
    `- **源 issue**: [${portalOwner}/${portalRepo}#${atomgitIssue.number}](${atomgitUrl})`,
    `- **路由**: \`${route.label}\` → \`${route.eventType}\``,
    `- **接纳**: 评论 \`${acceptedCmd}\` by \`${acceptedBy}\`(atomgit)`,
    '',
    '> 协调仓内部 metadata,跟踪 mirror 处理流程(ADR-0024)。',
  ];
  return lines.join('\n');
}

async function mirrorOne({ portal, atomgitIssue, reason, route, acceptedBy, acceptedCmd }) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  const key = `${portalOwner}/${portalRepo}#${atomgitIssue.number}`;
  // 多 portal 时 GH 协调仓 issue 列表会混在一起,光看 `[mirror]` 区分不出来自哪个仓 ——
  // 加上 atomgit.repo 前缀(`[mirror][openEuler-portal]`)一眼能分清。
  // 用 atomgit.repo 而非 alias:同一社区将来可能纳管多个仓(主站 portal + 文档站 + 论坛
  // portal 等),alias 是"社区"粒度区分不开,repo 是仓库粒度天然唯一。
  // 06-push-pr.js 的 cleanTitle 正则同步认 `[mirror][<repo>]` 整段剥掉,
  // 不污染回推 atomgit 的 PR / commit 标题。
  const title = `[mirror][${portalRepo}] ${atomgitIssue.title}`;
  const body = buildMirrorBody({ portal, atomgitIssue });

  if (DRY_RUN) {
    console.log(`[mirror][${portal.alias}][DRY] would create GH issue mirroring ${key}: "${title}" (route=${route.kind})`);
    return null;
  }

  const created = await createIssue({
    owner,
    repo,
    title,
    body,
    labels: [MIRROR_TRACK_LABEL, route.label],
  });
  console.log(`[mirror][${portal.alias}] ✓ 创建 GH issue #${created.number} ← atomgit ${key} (${route.label})`);

  // 来源 metadata 评论(GH 协调 issue 内部可见,维护者一眼能看到镜像自哪儿、谁接纳的)。
  // 失败不抛 —— 评论只是 metadata,不影响主链路 dispatch。
  try {
    await ghAddIssueComment({
      owner,
      repo,
      issue_number: created.number,
      body: buildSourceInfoComment({ portal, atomgitIssue, route, acceptedBy, acceptedCmd }),
    });
    console.log(`[mirror][${portal.alias}] ✓ 贴来源 metadata 评论 → GH #${created.number}`);
  } catch (e) {
    console.error(`[mirror][${portal.alias}] ⚠ 贴来源评论失败(主链路不受影响): ${e.message}`);
  }

  // 触发主链路 — event_type 即 workflow 的 routing key:
  //   mirror-accepted     → self-service.yml(6 stage)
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
  // 故意不暴露协调仓 URL / 预览地址(协调仓 + 预览都是内部资源,atomgit 上游公开)。
  // 文案只承诺真的会回评 atomgit 原 issue 的事项:
  //   - PR 创建:self-service 06-push-pr.js + geo-fix 05-push-pr.js 都会回评
  //   - PR 合并:poll-pr-status.js 扫 stage:pr-created 自动覆盖两个流(共享 label)
  try {
    await atomgitAddComment({
      owner: portalOwner,
      repo: portalRepo,
      issue_number: atomgitIssue.number,
      body:
        `🤖 已接纳本 issue,自动化处理流程已启动。\n\n` +
        `主要里程碑(PR 创建 / 合并)会回评到本 issue。`,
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
      `accept_users=${acceptUsersStr}`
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
  for (const { issue, reason, route, acceptedBy, acceptedCmd } of candidates) {
    const key = `${portal.atomgit.owner}/${portal.atomgit.repo}#${issue.number}`;
    const existed = existingAll.get(key);
    if (!existed) {
      todo.push({ issue, reason, route, acceptedBy, acceptedCmd });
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
  for (const { issue, reason, route, acceptedBy, acceptedCmd } of todo) {
    try {
      await mirrorOne({ portal, atomgitIssue: issue, reason, route, acceptedBy, acceptedCmd });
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
  console.log(`[mirror] portals=${portals.map((p) => p.alias).join(',')} dryRun=${DRY_RUN}`);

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
