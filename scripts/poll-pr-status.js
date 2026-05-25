#!/usr/bin/env node
// PR 状态轮询 (cron 4h)
//
// 1. 扫本仓所有 label=stage:pr-created 的 open issue
// 2. 解析 issue 评论里的 AtomGit PR URL → atomgit-api.getPullRequest 查状态
// 3. 状态分流:
//    - merged  → 关 issue + 评论 ✅ + 自动派发 preview-cleanup(ADR-0019)
//    - closed (非 merge) → 关 issue + 评论 ⚠ + 自动派发 preview-cleanup(人工放弃也清资源)
//    - open    → 跳过 (继续观察)
//
// 幂等 marker: 评论 body 里加 <!-- pr-poll-v1 -->,同状态不重复评 / 不重复派发。
//
// NOTE: 自 ADR-0019 起 preview-cleanup 自动 dispatch(取代 ADR-0009 手动方案)。
//       payload 必须含 pr_number / issue_number / portal_owner / portal_repo —
//       portal 信息从 issue 评论里的 atomgit PR URL 解析(extractAtomgitPrUrl 已抽好)。
import {
  listOpenIssuesByLabel,
  listIssueComments,
  addIssueComment,
  closeIssue,
  setStageLabel,
  dispatchEvent,
  getIssue,
} from './lib/github-api.js';
import { getPullRequest, addIssueComment as atomgitAddComment } from './lib/atomgit-api.js';
import { parseMirrorMarker } from './lib/portals.js';

const POLL_LABEL = process.env.POLL_LABEL || 'stage:pr-created';
const ghRepo = process.env.GITHUB_REPOSITORY;
if (!ghRepo) throw new Error('GITHUB_REPOSITORY env required');
const [owner, repo] = ghRepo.split('/');
const PORTAL_OWNER = process.env.PORTAL_OWNER || 'gzbang';
const PORTAL_REPO = process.env.PORTAL_REPO_NAME || 'openEuler-portal';

const POLL_MARKER = '<!-- pr-poll-v1 -->';

function extractAtomgitPrUrl(text) {
  // 匹配 https://atomgit.com/{owner}/{repo}/pulls/{N}  或 gitcode.com/...
  const re = /https?:\/\/(?:atomgit|gitcode)\.com\/([^\s/)\]]+)\/([^\s/)\]]+)\/(?:pulls?|merge_requests)\/(\d+)/g;
  const found = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    found.push({ owner: m[1], repo: m[2], number: Number(m[3]), url: m[0] });
  }
  // 去重
  const seen = new Set();
  return found.filter((p) => {
    const k = `${p.owner}/${p.repo}#${p.number}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function findPortalPrForIssue(issueNumber) {
  const comments = await listIssueComments({ owner, repo, issue_number: issueNumber });
  // 从最新评论往旧扫(维护者手动改过 PR 链接 → 最新优先)
  for (const c of comments.slice().reverse()) {
    const prs = extractAtomgitPrUrl(c.body || '');
    if (prs.length) return prs[0];
  }
  return null;
}

async function hasAlreadyCommentedForState(issueNumber, state) {
  const comments = await listIssueComments({ owner, repo, issue_number: issueNumber });
  return comments.some((c) => (c.body || '').includes(POLL_MARKER) && (c.body || '').includes(`state=${state}`));
}

async function processIssue(issue) {
  const num = issue.number;
  console.log(`[poll] processing issue #${num}: ${issue.title}`);
  const pr = await findPortalPrForIssue(num);
  if (!pr) {
    console.log(`  no AtomGit PR URL in comments, skip`);
    return;
  }
  console.log(`  found ${pr.owner}/${pr.repo}#${pr.number}`);

  let prInfo;
  try {
    prInfo = await getPullRequest({ owner: pr.owner, repo: pr.repo, number: pr.number });
  } catch (e) {
    console.log(`  getPullRequest 失败: ${e.message}`);
    return;
  }
  const state = prInfo.state;     // open / closed
  // AtomGit 对 open PR 返回 merged_at='' (空串而非 null),`!= null` 在 JS 里 '' != null === true,
  // 会把 open PR 误判为 merged → 错误关闭协调 issue。改用 truthy 检查(只要有非空 merge 时间戳算合并)。
  const merged = prInfo.merged === true || Boolean(prInfo.merged_at);
  const finalState = merged ? 'merged' : state;
  console.log(`  PR state=${state} merged=${merged} → finalState=${finalState}`);

  if (finalState === 'open') return;

  if (await hasAlreadyCommentedForState(num, finalState)) {
    console.log(`  已为 state=${finalState} 评过论 (幂等跳过)`);
    return;
  }

  // 自动派发 preview-cleanup(ADR-0019)。失败不抛 — issue 已关闭是主要里程碑,
  // 残留资源 reviewer 手动跑兜底。portal 信息从 extractAtomgitPrUrl 拿到的 pr.owner/pr.repo,
  // 不依赖 PORTAL_OWNER/PORTAL_REPO_NAME env(多 portal 场景)。
  let cleanupDispatched = false;
  try {
    await dispatchEvent({
      owner,
      repo,
      event_type: 'preview-cleanup',
      client_payload: {
        pr_number: pr.number,
        issue_number: num,
        portal_owner: pr.owner,
        portal_repo: pr.repo,
        source: 'poll-pr-status',
        reason: `pr ${finalState}`,
      },
    });
    cleanupDispatched = true;
    console.log(`  ✓ dispatch(preview-cleanup) pr=${pr.number} issue=${num} portal=${pr.owner}/${pr.repo}`);
  } catch (e) {
    console.log(`  (dispatch preview-cleanup 失败,issue 仍按计划关闭: ${e.message})`);
  }

  const cleanupUrl =
    `${process.env.GITHUB_SERVER_URL || 'https://github.com'}` +
    `/${owner}/${repo}/actions/workflows/preview-deploy.yml`;
  const cleanupSection = cleanupDispatched
    ? `### 🧹 预览资源清理\n已自动派发 preview-cleanup workflow。如长时间无效果,可到 ${cleanupUrl} 手动 retry。`
    : `### 🧹 预览资源清理(自动派发失败,需手动)\n请到 ${cleanupUrl} 跑 workflow_dispatch:\n` +
      `- action: \`cleanup\`\n- pr: \`${pr.number}\`\n- issue: \`${num}\`\n` +
      `- portal_owner: \`${pr.owner}\`\n- portal_repo: \`${pr.repo}\``;

  if (finalState === 'merged') {
    await addIssueComment({
      owner,
      repo,
      issue_number: num,
      body: `${POLL_MARKER}\n## ✅ PR 已合并\n\n- AtomGit PR: ${pr.url}\n\n${cleanupSection}\n\n*state=merged*`,
    });
    // 回评 atomgit 原 issue:合并是最终里程碑,提交者最关心这一条。
    // 从协调 issue body 的 mirror marker 反查原 issue 号(不依赖额外 env)。
    // 失败 swallow — 协调侧 close + GH 评论已经走完,atomgit 侧只是通知。
    try {
      const coordIssue = await getIssue({ owner, repo, issue_number: num });
      const marker = parseMirrorMarker(coordIssue.body || '');
      if (marker) {
        await atomgitAddComment({
          owner: marker.owner,
          repo: marker.repo,
          issue_number: marker.number,
          body: `✅ 合并完成:${pr.url}\n\n本 issue 的自动化处理已闭环。`,
        });
        console.log(`  ✓ 回评 atomgit 原 issue ${marker.owner}/${marker.repo}#${marker.number}`);
      }
    } catch (e) {
      console.log(`  (回评 atomgit 原 issue 失败,不影响 close: ${e.message})`);
    }
    await setStageLabel({ owner, repo, issue_number: num, newStage: 'stage:merged', oldStage: 'stage:pr-created' });
    await closeIssue({
      owner,
      repo,
      issue_number: num,
      comment: '🔒 自动化流程闭环 — PR 已合并,关闭本协调 issue。',
    });
  } else {
    // closed without merge → 人工放弃
    await addIssueComment({
      owner,
      repo,
      issue_number: num,
      body: `${POLL_MARKER}\n## ⚠️ PR 已关闭(未合并)\n\n- AtomGit PR: ${pr.url}\n- 通常意味着 reviewer 选择不采纳本次自动化方案。\n\n${cleanupSection}\n\n*state=closed*`,
    });
    await setStageLabel({ owner, repo, issue_number: num, newStage: 'stage:closed', oldStage: 'stage:pr-created' });
    await closeIssue({
      owner,
      repo,
      issue_number: num,
      comment: '🔒 PR 未合并,关闭本协调 issue。若仍要继续,重开 issue 并 `/retry-pr`。',
    });
  }
}

const openIssues = await listOpenIssuesByLabel({ owner, repo, label: POLL_LABEL });
console.log(`[poll] ${openIssues.length} open issue(s) with label ${POLL_LABEL}`);
for (const issue of openIssues) {
  try {
    await processIssue(issue);
  } catch (e) {
    console.log(`[poll] issue #${issue.number} 处理失败: ${e.message}`);
  }
}
console.log('[poll] done');
