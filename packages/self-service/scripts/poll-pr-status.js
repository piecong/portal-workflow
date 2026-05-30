#!/usr/bin/env node
// PR 状态轮询(cron 4h)。merged / closed 都自动派发 preview-cleanup 清 k8s 资源(ADR-0019)。
// 评论里加 <!-- pr-poll-v1 --> 做幂等 marker,同状态不重复评。
import {
  listOpenIssuesByLabel,
  listIssueComments,
  addIssueComment,
  closeIssue,
  setStageLabel,
  dispatchEvent,
  getIssue,
} from './lib/github-api.js';
import {
  getPullRequest,
  addIssueComment as atomgitAddComment,
  addIssueCommentAsAdmin as atomgitAddCommentAsAdmin,
} from './lib/atomgit-api.js';
import { parseMirrorMarker, parseMirrorPrMarker } from 'portal-registry';

const POLL_LABEL = process.env.POLL_LABEL || 'stage:pr-created';
const PREVIEW_LABEL = process.env.PREVIEW_POLL_LABEL || 'stage:preview-deployed';
const ghRepo = process.env.GITHUB_REPOSITORY;
if (!ghRepo) throw new Error('GITHUB_REPOSITORY env required');
const [owner, repo] = ghRepo.split('/');
const PORTAL_OWNER = process.env.PORTAL_OWNER || 'gzbang';
const PORTAL_REPO = process.env.PORTAL_REPO_NAME || 'openEuler-portal';

const POLL_MARKER = '<!-- pr-poll-v1 -->';

function extractAtomgitPrUrl(text) {
  const re = /https?:\/\/(?:atomgit|gitcode)\.com\/([^\s/)\]]+)\/([^\s/)\]]+)\/(?:pulls?|merge_requests)\/(\d+)/g;
  const found = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    found.push({ owner: m[1], repo: m[2], number: Number(m[3]), url: m[0] });
  }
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
  // 倒序扫 — 维护者手动改过 PR 链接,最新评论优先。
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
    // 回评 + 评论 `/close` 让社区机器人关 atomgit 上游 issue。
    // 关掉是为了防止下一轮 mirror cron 把它当 open 候选重新 mirror(协调 issue close 后,
    // GH 侧 listOpenIssuesByLabel 漏掉本条 → existingAll 反查不到 → 误判"未 mirror,新建"
    // → 又跑一遍 6 stage)。
    // /close 用 admin token 评论 — 社区机器人通常过滤 bot 账号(w-robot 会被忽略)。
    // 失败 swallow — GH 侧 close + 评论已走完,atomgit 侧只是补足通知 + 去重保护。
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
        try {
          await atomgitAddCommentAsAdmin({
            owner: marker.owner,
            repo: marker.repo,
            issue_number: marker.number,
            body: '/close',
          });
          console.log(`  ✓ /close → atomgit 原 issue ${marker.owner}/${marker.repo}#${marker.number}`);
        } catch (e) {
          console.log(`  (/close atomgit 原 issue 失败,不影响 GH close: ${e.message})`);
        }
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
    // closed without merge → 人工放弃方案,但问题没解决:
    //   - 不关 GH 协调 issue:保留 open 让 mirror cron 的 existingAll 能反查到这条,
    //     避免下一轮把同一个 atomgit 上游 issue 当新候选重复 mirror。
    //   - 不评论 /close 到 atomgit:问题没解决,不能擅自关上游 issue。
    //   - stage label 切到 stage:closed:维护者扫 issue 列表能看出当前状态;想重启走 /retry-pr。
    await addIssueComment({
      owner,
      repo,
      issue_number: num,
      body:
        `${POLL_MARKER}\n## ⚠️ PR 已关闭(未合并)\n\n` +
        `- AtomGit PR: ${pr.url}\n` +
        `- 通常意味着 reviewer 选择不采纳本次自动化方案。\n` +
        `- 本协调 issue **保持 open**,如需重试评论 \`/retry-pr\`;确认放弃可手动关闭。\n\n` +
        `${cleanupSection}\n\n*state=closed*`,
    });
    await setStageLabel({ owner, repo, issue_number: num, newStage: 'stage:closed', oldStage: 'stage:pr-created' });
  }
}

// community-preview 走独立的处理路径:协调 issue body 嵌 `<!-- mirror-of-pr: ... -->` marker,
// 直接解出 atomgit PR 信息查状态;不像 self-service 还得扫评论里的 PR URL。
// PR merged / closed → dispatch preview-cleanup(复用 preview-deploy.yml 的 cleanup 类型)+ 关 GH 协调 issue。
// 不评论 /close 到 atomgit:这里源是 PR(不是 issue),且 community-preview 不暴露任何信息到 atomgit。
async function processPreviewMirror(issue) {
  const num = issue.number;
  console.log(`[poll-preview] processing issue #${num}: ${issue.title}`);
  const ref = parseMirrorPrMarker(issue.body || '');
  if (!ref) {
    console.log(`  no PR mirror marker in body, skip`);
    return;
  }
  const atomgitPrUrl = `https://atomgit.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;
  console.log(`  ← atomgit PR ${ref.owner}/${ref.repo}!${ref.number}`);

  let prInfo;
  try {
    prInfo = await getPullRequest({ owner: ref.owner, repo: ref.repo, number: ref.number });
  } catch (e) {
    console.log(`  getPullRequest 失败: ${e.message}`);
    return;
  }
  const state = prInfo.state;
  const merged = prInfo.merged === true || Boolean(prInfo.merged_at);
  const finalState = merged ? 'merged' : state;
  console.log(`  PR state=${state} merged=${merged} → finalState=${finalState}`);

  if (finalState === 'open') return;

  if (await hasAlreadyCommentedForState(num, finalState)) {
    console.log(`  已为 state=${finalState} 评过论 (幂等跳过)`);
    return;
  }

  // 派发 preview-cleanup 清 k8s 资源(复用 preview-deploy.yml 的 cleanup handler)。
  let cleanupDispatched = false;
  try {
    await dispatchEvent({
      owner,
      repo,
      event_type: 'preview-cleanup',
      client_payload: {
        pr_number: ref.number,
        issue_number: num,
        portal_owner: ref.owner,
        portal_repo: ref.repo,
        source: 'poll-pr-status-preview',
        reason: `pr ${finalState}`,
      },
    });
    cleanupDispatched = true;
    console.log(`  ✓ dispatch(preview-cleanup) pr=${ref.number} issue=${num} portal=${ref.owner}/${ref.repo}`);
  } catch (e) {
    console.log(`  (dispatch preview-cleanup 失败,issue 仍按计划关闭: ${e.message})`);
  }

  const cleanupUrl =
    `${process.env.GITHUB_SERVER_URL || 'https://github.com'}` +
    `/${owner}/${repo}/actions/workflows/preview-deploy.yml`;
  const cleanupSection = cleanupDispatched
    ? `### 🧹 预览资源清理\n已自动派发 preview-cleanup workflow。`
    : `### 🧹 预览资源清理(自动派发失败,需手动)\n请到 ${cleanupUrl} 跑 workflow_dispatch:\n` +
      `- action: \`cleanup\`\n- pr: \`${ref.number}\`\n- issue: \`${num}\`\n` +
      `- portal_owner: \`${ref.owner}\`\n- portal_repo: \`${ref.repo}\``;

  const stateHead = finalState === 'merged' ? '✅ PR 已合并' : '⚠️ PR 已关闭(未合并)';
  await addIssueComment({
    owner,
    repo,
    issue_number: num,
    body:
      `${POLL_MARKER}\n## ${stateHead}\n\n` +
      `- AtomGit PR: ${atomgitPrUrl}\n\n` +
      `${cleanupSection}\n\n*state=${finalState}*`,
  });

  // community-preview 协调 issue 本身只是预览状态容器,PR 终态就关掉,不保留 — 不像 self-service
  // 拒绝路径需要保留协调 issue 让 mirror cron existingAll 反查防重派(参见 processIssue 注释)。
  // PR mirror 的去重 key 是 `owner/repo!N`,closed mirror 漏掉的代价是 atomgit PR 重新评 /preview
  // 时会建一份新 mirror — 但 /preview 是显式人工命令,这种情况是用户主动重启,不算 bug。
  const targetStage = finalState === 'merged' ? 'stage:preview-merged' : 'stage:preview-closed';
  await setStageLabel({ owner, repo, issue_number: num, newStage: targetStage, oldStage: PREVIEW_LABEL });
  await closeIssue({
    owner,
    repo,
    issue_number: num,
    comment: `🔒 PR ${finalState},预览资源已清理,关闭本协调 issue。`,
  });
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

const previewIssues = await listOpenIssuesByLabel({ owner, repo, label: PREVIEW_LABEL });
console.log(`[poll-preview] ${previewIssues.length} open issue(s) with label ${PREVIEW_LABEL}`);
for (const issue of previewIssues) {
  try {
    await processPreviewMirror(issue);
  } catch (e) {
    console.log(`[poll-preview] issue #${issue.number} 处理失败: ${e.message}`);
  }
}

console.log('[poll] done');
