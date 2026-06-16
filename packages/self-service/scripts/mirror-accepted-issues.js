#!/usr/bin/env node
// Mirror atomgit 已接纳 issue 到 GH 协调仓 + 触发主链路(详见 ADR-0024)。
//
// 命令路由(顶格精确匹配 + accept_users 白名单):
//   /accept     → mirror-accepted    → self-service.yml
//   /accept-geo → geo-fix-requested  → geo-fix.yml
//   /draft      → draft-requested    → draft.yml(不建 mirror issue,可重复触发)
//
// 去重:mirror issue body 嵌 `<!-- mirror-of: owner/repo#N -->` marker;
// 触发:必须用 repository_dispatch 而非发 /accept 评论(GITHUB_TOKEN 产生的评论不再触发 workflow);
// 自愈:见 needsRedispatch — 老 mirror 无 stage:* 且非 failed 且超 15min → 重派。
// 失败:单 portal / 单 issue 失败不抛,下一轮 cron 继续重试。
import {
  listIssues,
  listIssueComments as atomgitListIssueComments,
  listPullRequests as atomgitListPullRequests,
  listPullRequestComments as atomgitListPullRequestComments,
  addIssueComment as atomgitAddComment,
} from './lib/atomgit-api.js';
import {
  createIssue,
  listOpenIssuesByLabel,
  listIssueComments as ghListIssueComments,
  dispatchEvent,
  addIssueComment as ghAddIssueComment,
  addIssueLabels,
} from './lib/github-api.js';
import {
  loadPortals,
  parseMirrorMarker,
  mirrorMarker,
  parseMirrorPrMarker,
  mirrorPrMarker,
} from 'portal-registry';

const ghRepo = process.env.GITHUB_REPOSITORY;
if (!ghRepo) throw new Error('GITHUB_REPOSITORY env required');
const [owner, repo] = ghRepo.split('/');

const MIRROR_TRACK_LABEL = 'mirror:atomgit';
const DRY_RUN = process.env.MIRROR_DRY_RUN === '1';

// `kind:*` label 留在 GH mirror 上让 routeFromExisting / workflow guard 在 retry 路径知道老 mirror 走哪条链。
// 老 `kind:portal` 标签等价于 `kind:self-service`(guard 只排除 `kind:geo`),不用迁移。
// `community:<alias>` label 仅用于 GH issue 列表筛选,不参与路由判断。
//
// /preview 单列 SOURCE_TARGET='pr' — 跟其他命令(targets 上游 issue)不同源。
const COMMAND_ROUTES = {
  '/accept':     { kind: 'self-service',      label: 'kind:self-service',      eventType: 'mirror-accepted',   sourceTarget: 'issue' },
  '/accept-geo': { kind: 'geo',               label: 'kind:geo',               eventType: 'geo-fix-requested', sourceTarget: 'issue' },
  '/draft':      { kind: 'draft',             label: null,                     eventType: 'draft-requested',   sourceTarget: 'issue' },
  '/preview':    { kind: 'community-preview', label: 'kind:community-preview', eventType: 'preview-requested', sourceTarget: 'pr' },
};

// 故意不用 startsWith — 会让 /accept 误命中 /accept-geo。strip 全部空白后等值比较。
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

// stage:* label 在 stage 1 落,从 dispatch 到落 label 约 30-60s,15min 缓冲 + cron 15min = 最长 30min。
const REDISPATCH_FRESH_THRESHOLD_MS = 15 * 60 * 1000;

// 自愈重派决策树详见 ADR-0016。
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

// 重派路由:按 kind 标签反查 COMMAND_ROUTES。历史无 label / 老 `kind:portal` → 走 self-service。
function routeFromExisting(mirrorIssue) {
  const names = issueLabelNames(mirrorIssue);
  if (names.includes('kind:community-preview')) return COMMAND_ROUTES['/preview'];
  if (names.includes('kind:geo')) return COMMAND_ROUTES['/accept-geo'];
  return COMMAND_ROUTES['/accept'];
}

// 不建 mirror issue / 不打 label / 不写去重 marker,版本号自增由 draft-runner 扫已有 marker 算出。
async function dispatchDraft({ portal, atomgitIssue, comment }) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  const key = `${portalOwner}/${portalRepo}#${atomgitIssue.number}`;

  if (DRY_RUN) {
    console.log(
      `[mirror][${portal.alias}][DRY] would dispatch draft-requested for ${key} (comment id=${comment.id})`
    );
    return;
  }

  await dispatchEvent({
    owner,
    repo,
    event_type: 'draft-requested',
    client_payload: {
      atomgit_owner: portalOwner,
      atomgit_repo: portalRepo,
      atomgit_issue_number: atomgitIssue.number,
      atomgit_comment_id: comment.id,
      portal_alias: portal.alias,
      source: 'mirror',
    },
  });
  console.log(`[mirror][${portal.alias}] ✓ dispatch(draft-requested) ← atomgit ${key} (comment id=${comment.id})`);
}

async function recoverAcceptedBy(mirrorIssue) {
  try {
    const comments = await ghListIssueComments({ owner, repo, issue_number: mirrorIssue.number });
    const sourceComment = comments.find(c => (c.body || '').includes('## 📌 Mirror 来源'));
    if (!sourceComment) {
      console.error(`[mirror] ⚠ GH #${mirrorIssue.number} 无来源 metadata 评论 → 无法恢复 accepted_by,下游 clone/push 将失败`);
      return '';
    }
    const m = sourceComment.body.match(/\*\*接纳\*\*:\s*评论\s*`[^`]+`\s*by\s*`([^`]+)`/);
    if (!m) {
      console.error(`[mirror] ⚠ GH #${mirrorIssue.number} 来源评论格式不匹配 → 无法恢复 accepted_by`);
      return '';
    }
    return m[1];
  } catch (e) {
    console.error(`[mirror] ⚠ recoverAcceptedBy from comments failed: ${e.message}`);
    return '';
  }
}

async function redispatchExisting({ portal, mirrorIssue, atomgitRef }) {
  const route = routeFromExisting(mirrorIssue);
  const sourceTarget = route.sourceTarget || 'issue';
  const sep = sourceTarget === 'pr' ? '!' : '#';
  // ADR-0032:self-heal redispatch 需携带 accepted_by,下游 clone-portal 依赖它派生 fork 身份 + token。
  // 原始 dispatch 由 mirrorOne() 发出,含 accepted_by;但 self-heal redispatch 之前遗漏了它。
  // 从 mirror issue 的来源 metadata 评论恢复 accepter 的 atomgit_id。
  const acceptedBy = await recoverAcceptedBy(mirrorIssue);
  if (DRY_RUN) {
    console.log(
      `[mirror][${portal.alias}][DRY] would re-dispatch ${route.eventType} for GH #${mirrorIssue.number} (← atomgit ${atomgitRef.owner}/${atomgitRef.repo}${sep}${atomgitRef.number}) accepted_by=${acceptedBy || '(none)'}`
    );
    return;
  }
  const payload = {
    issue_number: mirrorIssue.number,
    issue_title: (mirrorIssue.title || '').slice(0, 80),
    source: 'mirror-self-heal',
    kind: route.kind,
    atomgit_owner: portal.atomgit.owner,
    atomgit_repo: portal.atomgit.repo,
    reason: 'no stage label observed, redispatching',
  };
  if (acceptedBy) payload.accepted_by = acceptedBy;
  if (sourceTarget === 'pr') payload.atomgit_pr = atomgitRef.number;
  else payload.atomgit_issue = atomgitRef.number;
  await dispatchEvent({ owner, repo, event_type: route.eventType, client_payload: payload });
  console.log(
    `[mirror][${portal.alias}] ↻ redispatch(${route.eventType}) → GH #${mirrorIssue.number} (← atomgit ${atomgitRef.owner}/${atomgitRef.repo}${sep}${atomgitRef.number}) accepted_by=${acceptedBy || '(none)'}`
  );
}

// 一次性把本仓所有 mirror:atomgit open issue 拉出来,按 marker 分桶 → 各 portal 直接查。
// 不为每个 portal 各扫一次本仓(label 查询 portal 无关,一次足够)。
// 同时索引 issue marker(`owner/repo#N`)和 PR marker(`owner/repo!N`),编号空间不共享,key 前缀也不同。
async function loadExistingMirrorsAllPortals() {
  const mirrors = await listOpenIssuesByLabel({ owner, repo, label: MIRROR_TRACK_LABEL });
  const map = new Map();
  for (const issue of mirrors) {
    const issueRef = parseMirrorMarker(issue.body);
    if (issueRef) {
      map.set(`${issueRef.owner}/${issueRef.repo}#${issueRef.number}`, issue);
      continue;
    }
    const prRef = parseMirrorPrMarker(issue.body);
    if (prRef) {
      map.set(`${prRef.owner}/${prRef.repo}!${prRef.number}`, issue);
    }
  }
  return map;
}

// draft-runner 写回的响应 marker,collectAccepted 用它判断 /draft 是否已被处理过。
const DRAFT_MARKER_RE = /<!--\s*portal-draft\s+v(\d+)\s*-->/i;

function commentTimeMs(c) {
  return c && c.created_at ? new Date(c.created_at).getTime() : 0;
}

// 多评论策略:/accept(-geo) 取首条命中(路由方向锁定);/draft 取最后一条且需未被 marker 响应过。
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

    let acceptHit = null;
    let lastDraft = null;
    let lastDraftResponse = null;

    for (const c of comments) {
      // 响应 marker 不需要白名单,只用做时间戳锚。
      if (c && c.body && DRAFT_MARKER_RE.test(c.body)) {
        if (!lastDraftResponse || commentTimeMs(c) > commentTimeMs(lastDraftResponse)) {
          lastDraftResponse = c;
        }
        continue;
      }
      const route = classifyComment(c.body);
      if (!route) continue;
      if (route.sourceTarget !== 'issue') continue;
      if (!c.user || typeof c.user.login !== 'string') continue;
      if (!acceptUsers.has(c.user.login.toLowerCase())) continue;

      if (route.kind === 'draft') {
        if (!lastDraft || commentTimeMs(c) > commentTimeMs(lastDraft.comment)) {
          lastDraft = { route, comment: c };
        }
      } else if (!acceptHit) {
        acceptHit = { route, comment: c };
      }
    }

    if (acceptHit) {
      const cmd = (acceptHit.comment.body || '').replace(/\s+/g, '');
      accepted.push({
        issue: i,
        reason: `评论 ${cmd} by @${acceptHit.comment.user.login}`,
        route: acceptHit.route,
        acceptedBy: acceptHit.comment.user.login,
        acceptedCmd: cmd,
      });
    }

    if (lastDraft) {
      // 只在 lastDraft 之后没有更新的 draft 响应时才触发
      const draftTime = commentTimeMs(lastDraft.comment);
      const responseTime = commentTimeMs(lastDraftResponse);
      if (responseTime > draftTime) {
        // 最新 /draft 已被响应过 —— 跳过(避免 cron 重复触发同一条命令)
        continue;
      }
      accepted.push({
        issue: i,
        reason: `评论 /draft by @${lastDraft.comment.user.login}`,
        route: lastDraft.route,
        acceptedBy: lastDraft.comment.user.login,
        acceptedCmd: '/draft',
        comment: lastDraft.comment,
      });
    }
  }
  return accepted;
}

// 扫 atomgit open PR 找 /preview 评论(白名单内)。返回 candidate 列表。
// 跟 collectAccepted(扫 issue)结构对称,但 source target 是 PR。
async function collectAcceptedPreviews(portal) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  const acceptUsers = new Set(portal.accept_users || []);

  if (acceptUsers.size === 0) {
    return [];
  }

  let openPrs;
  try {
    openPrs = await atomgitListPullRequests({ owner: portalOwner, repo: portalRepo, state: 'open' });
  } catch (e) {
    console.error(`[mirror][${portal.alias}] 扫 atomgit open PR 失败,跳过 /preview 路径: ${e.message}`);
    return [];
  }

  const accepted = [];
  for (const pr of openPrs) {
    let comments;
    try {
      comments = await atomgitListPullRequestComments({
        owner: portalOwner,
        repo: portalRepo,
        pull_number: pr.number,
      });
    } catch (e) {
      console.error(`[mirror][${portal.alias}] 扫 atomgit PR #${pr.number} 评论失败,跳过: ${e.message}`);
      continue;
    }

    // /preview 只取首个命中(后续重复评不再触发新 mirror — 已有 mirror 走自愈 redispatch 路径)。
    let hit = null;
    for (const c of comments) {
      const route = classifyComment(c.body);
      if (!route || route.kind !== 'community-preview') continue;
      if (!c.user || typeof c.user.login !== 'string') continue;
      if (!acceptUsers.has(c.user.login.toLowerCase())) continue;
      hit = { route, comment: c };
      break;
    }

    if (hit) {
      const cmd = (hit.comment.body || '').replace(/\s+/g, '');
      accepted.push({
        pr,
        reason: `PR 评论 ${cmd} by @${hit.comment.user.login}`,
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
  // body 只放 marker + 原 issue 内容,不写"提交者 @xxx"避免 @-mention 到非 GH 用户。
  // 来源 metadata 走单独评论(buildSourceInfoComment),用户名包反引号防 ghost-mention。
  const marker = mirrorMarker({ owner: portalOwner, repo: portalRepo, number: atomgitIssue.number });
  const originalBody = (atomgitIssue.body || '').trim() || '*(原 issue 无正文)*';
  return [marker, '', originalBody].join('\n');
}

// 用户名包反引号,**绝不**用 `@username` — atomgit ID ≠ GitHub ID,会 ghost-mention 无关账号。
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
  // 标题格式: [${community}-mirror][${repo}] — 同社区多仓可区分。
  // 06-push-pr.js 的 cleanTitle 正则同步认 `[community-mirror][repo]` 整段剥掉。
  const title = `[${portal.alias}-mirror][${portalRepo}] ${atomgitIssue.title}`;
  const body = buildMirrorBody({ portal, atomgitIssue });

  if (DRY_RUN) {
    console.log(`[mirror][${portal.alias}][DRY] would create GH issue mirroring ${key}: "${title}" (route=${route.kind})`);
    return null;
  }

  // 仅用于 GH issue 列表按社区筛选;POST /issues 自动创建不存在的 label。
  const communityLabel = `community:${portal.alias}`;
  const created = await createIssue({
    owner,
    repo,
    title,
    body,
    labels: [MIRROR_TRACK_LABEL, route.label, communityLabel],
  });
  console.log(`[mirror][${portal.alias}] ✓ 创建 GH issue #${created.number} ← atomgit ${key} (${route.label}, ${communityLabel})`);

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

  // event_type 即 workflow routing key。必须用 repository_dispatch 而非发评论 —
  // GITHUB_TOKEN 产生的事件不会再触发其他 workflow(ADR-0015)。
  // ADR-0032:dispatch payload 只传 accepted_by;fork_repo 由下游 resolve-portal 从 atomgit_repo + '-workflow' 推算。
  // GitHub dispatch payload 限 10 属性,不单独传 atomgit_fork_owner/atomgit_fork_repo。
  await dispatchEvent({
    owner,
    repo,
    event_type: route.eventType,
    client_payload: {
      issue_number: created.number,
      issue_title: (created.title || '').slice(0, 80),
      source: 'mirror',
      kind: route.kind,
      atomgit_owner: portalOwner,
      atomgit_repo: portalRepo,
      atomgit_issue: atomgitIssue.number,
      // ADR-0032:accepted_by = atomgit_fork_owner(accepter 的 atomgit_id);
      // 不单独传 atomgit_fork_repo — 下游 resolve-portal.js 从 atomgit_repo + '-workflow' 推算。
      // GitHub dispatch payload 限 10 属性,3 个 fork 字段合并为 1 个 accepted_by。
      accepted_by: acceptedBy,
      reason,
    },
  });
  console.log(`[mirror][${portal.alias}] ✓ dispatch(${route.eventType}) → GH #${created.number}`);

  // 不暴露协调仓 URL / 预览地址(都是内部资源,atomgit 上游公开)。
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

// community-preview 专用:建一个轻量 GH 协调 issue 承接预览状态/URL,**不**回评 atomgit PR
// (预览 URL 是内部资源,不对外暴露;运营从 GH issue 拿 URL)。
async function mirrorPreviewPr({ portal, atomgitPr, reason, route, acceptedBy, acceptedCmd }) {
  const portalOwner = portal.atomgit.owner;
  const portalRepo = portal.atomgit.repo;
  const key = `${portalOwner}/${portalRepo}!${atomgitPr.number}`;
  const title = `[${portal.alias}-preview][${portalRepo}] PR #${atomgitPr.number}: ${atomgitPr.title || ''}`.slice(0, 200);

  const atomgitPrUrl = `https://atomgit.com/${portalOwner}/${portalRepo}/pull/${atomgitPr.number}`;
  const marker = mirrorPrMarker({ owner: portalOwner, repo: portalRepo, number: atomgitPr.number });
  const body = [
    marker,
    '',
    `**预览 PR**: [${portalOwner}/${portalRepo}#${atomgitPr.number}](${atomgitPrUrl})`,
    `**接纳**: 评论 \`${acceptedCmd}\` by \`${acceptedBy}\``,
    '',
    '> 本 issue 仅承载预览部署状态与访问 URL,不对应任何上游 issue。',
    '> 预览 URL 会在部署完成后由 `community-preview.yml` 评论到此。',
  ].join('\n');

  if (DRY_RUN) {
    console.log(`[mirror][${portal.alias}][DRY] would create GH preview-mirror for ${key}`);
    return null;
  }

  const communityLabel = `community:${portal.alias}`;
  const created = await createIssue({
    owner,
    repo,
    title,
    body,
    labels: [MIRROR_TRACK_LABEL, route.label, communityLabel],
  });
  console.log(`[mirror][${portal.alias}] ✓ 创建 GH preview-mirror #${created.number} ← atomgit ${key}`);

  await dispatchEvent({
    owner,
    repo,
    event_type: route.eventType,
    client_payload: {
      issue_number: created.number,
      issue_title: (created.title || '').slice(0, 80),
      source: 'mirror',
      kind: route.kind,
      atomgit_owner: portalOwner,
      atomgit_repo: portalRepo,
      atomgit_pr: atomgitPr.number,
      accepted_by: acceptedBy,
      reason,
    },
  });
  console.log(`[mirror][${portal.alias}] ✓ dispatch(${route.eventType}) → GH #${created.number}`);
  return created;
}

// existingAll 跨 portal 共享(避免每个 portal 各扫一次本仓 label),内层按 owner/repo#N 反查本 portal 的。
async function processPortal({ portal, existingAll }) {
  const acceptUsersStr = portal.accept_users && portal.accept_users.length
    ? portal.accept_users.join(',')
    : '(empty — /accept comment path disabled)';
  console.log(
    `[mirror][${portal.alias}] start; atomgit=${portal.atomgit.owner}/${portal.atomgit.repo} ` +
      `accept_users=${acceptUsersStr}`
  );

  // 给现有 mirror 补 community:<alias> 标签(POST /labels 是 additive,先 in-memory 跳过已带的)。
  const communityLabel = `community:${portal.alias}`;
  let backfilled = 0;
  for (const [, mirror] of existingAll) {
    const ref = parseMirrorMarker(mirror.body);
    if (!ref) continue;
    if (ref.owner !== portal.atomgit.owner || ref.repo !== portal.atomgit.repo) continue;
    if (issueLabelNames(mirror).includes(communityLabel)) continue;
    if (DRY_RUN) {
      console.log(`[mirror][${portal.alias}][DRY] would backfill ${communityLabel} → GH #${mirror.number}`);
      continue;
    }
    try {
      await addIssueLabels({ owner, repo, issue_number: mirror.number, labels: [communityLabel] });
      backfilled++;
      console.log(`[mirror][${portal.alias}] ✓ backfill ${communityLabel} → GH #${mirror.number}`);
    } catch (e) {
      console.error(`[mirror][${portal.alias}] ⚠ backfill ${communityLabel} → GH #${mirror.number} 失败: ${e.message}`);
    }
  }
  if (backfilled > 0) console.log(`[mirror][${portal.alias}] community label 回填: ${backfilled} 个 mirror`);

  let candidates;
  try {
    candidates = await collectAccepted(portal);
  } catch (e) {
    console.error(`[mirror][${portal.alias}] ✗ collectAccepted 失败: ${e.message}`);
    return { portal: portal.alias, todo: 0, ok: 0, fail: 0, heal: 0, healOk: 0, healFail: 0, draft: 0, draftOk: 0, draftFail: 0, skipped: 0, error: e.message };
  }
  console.log(`[mirror][${portal.alias}] atomgit 已接纳候选: ${candidates.length}`);

  const todo = [];
  const toRedispatch = [];
  const drafts = [];
  for (const cand of candidates) {
    const { issue, reason, route, acceptedBy, acceptedCmd, comment } = cand;
    // /draft 命令路径独立 —— 不创建 GH mirror,不查 existingAll,直接 dispatch
    if (route.kind === 'draft') {
      drafts.push({ issue, comment });
      continue;
    }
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
  console.log(
    `[mirror][${portal.alias}] 新增待 mirror: ${todo.length}  自愈待重派: ${toRedispatch.length}  /draft 派发: ${drafts.length}`
  );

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

  let draftOk = 0;
  let draftFail = 0;
  for (const { issue, comment } of drafts) {
    try {
      await dispatchDraft({ portal, atomgitIssue: issue, comment });
      draftOk++;
    } catch (e) {
      console.error(
        `[mirror][${portal.alias}] ✗ /draft dispatch atomgit #${issue.number} 失败: ${e.message}`
      );
      draftFail++;
    }
  }

  // community-preview 路径(扫 atomgit open PR 的 /preview 评论)。
  let previewCandidates;
  try {
    previewCandidates = await collectAcceptedPreviews(portal);
  } catch (e) {
    console.error(`[mirror][${portal.alias}] ✗ collectAcceptedPreviews 失败: ${e.message}`);
    previewCandidates = [];
  }

  const previewTodo = [];
  const previewToRedispatch = [];
  for (const cand of previewCandidates) {
    const key = `${portal.atomgit.owner}/${portal.atomgit.repo}!${cand.pr.number}`;
    const existed = existingAll.get(key);
    if (!existed) {
      previewTodo.push(cand);
      continue;
    }
    const verdict = needsRedispatch(existed);
    if (verdict.redispatch) {
      console.log(
        `[mirror][${portal.alias}] · ${key} 已有 GH preview-mirror #${existed.number},但 ${verdict.reason} → 自愈重派`
      );
      previewToRedispatch.push({
        mirrorIssue: existed,
        atomgitRef: { owner: portal.atomgit.owner, repo: portal.atomgit.repo, number: cand.pr.number },
      });
    } else {
      console.log(
        `[mirror][${portal.alias}] · ${key} 已有 GH preview-mirror #${existed.number},${verdict.reason},跳过`
      );
    }
  }

  let previewOk = 0;
  let previewFail = 0;
  for (const { pr, reason, route, acceptedBy, acceptedCmd } of previewTodo) {
    try {
      await mirrorPreviewPr({ portal, atomgitPr: pr, reason, route, acceptedBy, acceptedCmd });
      previewOk++;
    } catch (e) {
      console.error(`[mirror][${portal.alias}] ✗ atomgit PR !${pr.number} preview-mirror 失败: ${e.message}`);
      previewFail++;
    }
  }

  let previewHealOk = 0;
  let previewHealFail = 0;
  for (const { mirrorIssue, atomgitRef } of previewToRedispatch) {
    try {
      await redispatchExisting({ portal, mirrorIssue, atomgitRef });
      previewHealOk++;
    } catch (e) {
      console.error(
        `[mirror][${portal.alias}] ✗ preview 自愈重派 GH #${mirrorIssue.number} 失败: ${e.message}`
      );
      previewHealFail++;
    }
  }

  const skipped = candidates.length - todo.length - toRedispatch.length - drafts.length;
  console.log(
    `[mirror][${portal.alias}] preview todo: ${previewTodo.length} (ok=${previewOk}, fail=${previewFail});` +
      ` heal: ${previewToRedispatch.length} (ok=${previewHealOk}, fail=${previewHealFail})`
  );
  return {
    portal: portal.alias,
    todo: todo.length,
    ok,
    fail,
    heal: toRedispatch.length,
    healOk,
    healFail,
    draft: drafts.length,
    draftOk,
    draftFail,
    skipped,
    previewTodo: previewTodo.length,
    previewOk,
    previewFail,
    previewHeal: previewToRedispatch.length,
    previewHealOk,
    previewHealFail,
  };
}

async function main() {
  // ADR-0032:read + write 全走 ATOMGIT_ROBOT_TOKEN(w-robot);fork/push/PR 走 ATOMGIT_ACCEPTER_TOKEN。
  // 不需要 token swap — atomgit-api.js client() 已统一用 ROBOT_TOKEN。
  if (process.env.ATOMGIT_ROBOT_TOKEN) {
    console.log('[mirror] ATOMGIT_ROBOT_TOKEN set: 回评 atomgit 署名 w-robot;read API 也走 ROBOT_TOKEN');
  } else {
    console.log('[mirror] ⚠ ATOMGIT_ROBOT_TOKEN not set, 将无法操作 atomgit');
  }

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
      draft: acc.draft + (r.draft || 0),
      draftOk: acc.draftOk + (r.draftOk || 0),
      draftFail: acc.draftFail + (r.draftFail || 0),
      skipped: acc.skipped + (r.skipped || 0),
    }),
    { todo: 0, ok: 0, fail: 0, heal: 0, healOk: 0, healFail: 0, draft: 0, draftOk: 0, draftFail: 0, skipped: 0 }
  );
  const summary =
    `mirror done; portals=${portals.length} ` +
    `new=${totals.todo} ok=${totals.ok} fail=${totals.fail} ` +
    `heal=${totals.heal} healOk=${totals.healOk} healFail=${totals.healFail} ` +
    `draft=${totals.draft} draftOk=${totals.draftOk} draftFail=${totals.draftFail} ` +
    `skipped=${totals.skipped}`;
  console.log(`[mirror] ${summary}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    const lines = [
      `### Mirror summary`,
      `- ${summary}`,
      ``,
      `| portal | new | ok | fail | heal | healOk | healFail | draft | draftOk | draftFail | skipped | error |`,
      `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|`,
    ];
    for (const r of results) {
      lines.push(
        `| ${r.portal} | ${r.todo ?? '-'} | ${r.ok ?? '-'} | ${r.fail ?? '-'} | ${r.heal ?? '-'} | ${r.healOk ?? '-'} | ${r.healFail ?? '-'} | ${r.draft ?? '-'} | ${r.draftOk ?? '-'} | ${r.draftFail ?? '-'} | ${r.skipped ?? '-'} | ${r.error || ''} |`
      );
    }
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
}

await main();
