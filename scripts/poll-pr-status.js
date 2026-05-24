#!/usr/bin/env node
// PR 状态轮询 (cron 4h)
//
// 1. 扫本仓所有 label=stage:pr-created 的 open issue
// 2. 解析 issue 评论里的 AtomGit PR URL → atomgit-api.getPullRequest 查状态
// 3. 状态分流:
//    - merged  → 关 issue + 评论 ✅ + 提示手动跑 cleanup (ADR-0009 过渡期)
//    - closed (非 merge) → 关 issue + 评论 ⚠ (人工放弃)
//    - open    → 跳过 (继续观察)
//
// 幂等 marker: 评论 body 里加 <!-- pr-poll-v1 -->,同状态不重复评。
//
// NOTE: 当前不自动 dispatch preview-cleanup,改为评论里贴一个 workflow_dispatch URL
//       让 reviewer 手动跑(过渡期,见 ADR-0009)。
import {
  listOpenIssuesByLabel,
  listIssueComments,
  addIssueComment,
  closeIssue,
  setStageLabel,
} from './lib/github-api.js';
import { getPullRequest } from './lib/atomgit-api.js';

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

  // 过渡期(ADR-0009):预览 cleanup 不再自动 dispatch,贴一个手动 workflow_dispatch URL 给 reviewer
  const cleanupUrl =
    `${process.env.GITHUB_SERVER_URL || 'https://github.com'}` +
    `/${owner}/${repo}/actions/workflows/preview-deploy.yml`;
  const cleanupHint =
    `### 🧹 预览资源清理(手动)\n\n` +
    `请到 ${cleanupUrl} 跑 workflow_dispatch:\n` +
    `- action: \`cleanup\`\n- pr: \`${pr.number}\`\n- issue: \`${num}\`\n`;

  if (finalState === 'merged') {
    await addIssueComment({
      owner,
      repo,
      issue_number: num,
      body: `${POLL_MARKER}\n## ✅ PR 已合并\n\n- AtomGit PR: ${pr.url}\n\n${cleanupHint}\n*state=merged*`,
    });
    await setStageLabel({ owner, repo, issue_number: num, newStage: 'stage:merged' });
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
      body: `${POLL_MARKER}\n## ⚠️ PR 已关闭(未合并)\n\n- AtomGit PR: ${pr.url}\n- 通常意味着 reviewer 选择不采纳本次自动化方案。\n\n${cleanupHint}\n*state=closed*`,
    });
    await setStageLabel({ owner, repo, issue_number: num, newStage: 'stage:closed' });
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
