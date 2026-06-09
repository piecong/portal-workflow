#!/usr/bin/env node
// 从协调 issue body 的 mirror marker 解出 portal,写 $GITHUB_OUTPUT + $GITHUB_ENV(必须同步)。
// marker 缺失 → fallback defaultPortal(老手工 issue 兼容)。
// portal_issue_number = atomgit 上游号(给分支命名 / 回评用),空时下游 fallback 到 ISSUE_NUMBER。
import { promises as fs } from 'node:fs';
import { getIssue } from './lib/github-api.js';
import { findByMirrorMarker, defaultPortal, parseMirrorMarker } from 'portal-registry';

function log(msg) {
  console.log(`[resolve-portal] ${msg}`);
}

function parseIssueNumber() {
  const fromEnv = process.env.ISSUE_NUMBER;
  if (fromEnv && /^\d+$/.test(fromEnv)) return Number(fromEnv);
  const arg = process.argv.find((a) => a.startsWith('--issue='));
  if (arg) {
    const n = arg.slice('--issue='.length);
    if (/^\d+$/.test(n)) return Number(n);
  }
  throw new Error('ISSUE_NUMBER env 或 --issue=<n> 必填');
}

function parseRepo() {
  const r = process.env.GITHUB_REPOSITORY;
  if (!r || !r.includes('/')) {
    throw new Error('GITHUB_REPOSITORY env 必填(GitHub Actions 自动设置)');
  }
  const [owner, repo] = r.split('/');
  return { owner, repo };
}

async function writeOutputs(portal, source, portalIssueNumber) {
  const issueStr = portalIssueNumber ? String(portalIssueNumber) : '';

  // ADR-0032:derive accepter identity + token + email.
  // repository_dispatch path: ATOMGIT_FORK_OWNER/ATOMGIT_FORK_REPO already set from dispatch payload.
  // issue_comment path: no payload → derive from ACCEPTED_BY_GH(GH comment author login) matched against ATOMGIT_USER_TOKENS keys.
  // The token map keys are AtomGit IDs;ACCEPTED_BY_GH is a GitHub login — we try case-insensitive match.
  const dispatchForkOwner = process.env.ATOMGIT_FORK_OWNER || '';
  const dispatchForkRepo = process.env.ATOMGIT_FORK_REPO || '';
  const acceptedByGh = process.env.ACCEPTED_BY_GH || process.env.ACCEPTED_BY || '';
  const userTokensRaw = process.env.ATOMGIT_USER_TOKENS;

  let acceptedBy = dispatchForkOwner;
  let forkRepo = dispatchForkRepo;
  let accepterToken = '';
  let accepterEmail = '';

  if (userTokensRaw) {
    try {
      const parsed = JSON.parse(userTokensRaw);
      // format 2: array [{atomgit_id, atomgit_email, atomgit_token}]
      if (Array.isArray(parsed)) {
        // dispatch path: fork owner already known,find matching entry
        if (acceptedBy) {
          const hit = parsed.find(e => e.atomgit_id?.toLowerCase() === acceptedBy.toLowerCase());
          if (hit) { accepterToken = hit.atomgit_token; accepterEmail = hit.atomgit_email || ''; }
        }
        // issue_comment path: no fork owner → try matching GH login against atomgit_id
        if (!acceptedBy && acceptedByGh) {
          const ghLower = acceptedByGh.toLowerCase();
          const hit = parsed.find(e => e.atomgit_id?.toLowerCase() === ghLower);
          if (hit) { acceptedBy = hit.atomgit_id; accepterToken = hit.atomgit_token; accepterEmail = hit.atomgit_email || ''; }
        }
      }
      // format 1: plain map {id: token} or {id: {token, email}}
      else if (typeof parsed === 'object') {
        if (acceptedBy) {
          const val = parsed[acceptedBy] || parsed[acceptedBy.toLowerCase()];
          if (typeof val === 'string') { accepterToken = val; }
          else if (typeof val === 'object' && val.token) { accepterToken = val.token; accepterEmail = val.email || ''; }
        }
        if (!acceptedBy && acceptedByGh) {
          const ghLower = acceptedByGh.toLowerCase();
          for (const [key, val] of Object.entries(parsed)) {
            if (key.toLowerCase() === ghLower) {
              acceptedBy = key;
              if (typeof val === 'string') { accepterToken = val; }
              else if (typeof val === 'object' && val.token) { accepterToken = val.token; accepterEmail = val.email || ''; }
              break;
            }
          }
        }
      }
    } catch { /* ignore */ }
  }

  // compute fork repo from upstream repo + '-workflow' suffix if not already set
  if (!forkRepo && acceptedBy) {
    forkRepo = `${portal.atomgit.repo}-workflow`;
  }

  if (!accepterToken && acceptedBy && userTokensRaw) {
    throw new Error(
      `accepter "${acceptedBy}" 在 ATOMGIT_USER_TOKENS 中未找到对应 token — ` +
      `请更新 GitHub Secret ATOMGIT_USER_TOKENS 添加该 accepter 的 token`
    );
  }
  if (!accepterToken && acceptedBy && !userTokensRaw) {
    log('⚠ ADR-0032 fork model: ATOMGIT_USER_TOKENS not configured. Fork/push will fail. ' +
        '请配置 GitHub Secret ATOMGIT_USER_TOKENS (格式: [{atomgit_id, atomgit_email, atomgit_token}])');
  }
  if (!acceptedBy && !userTokensRaw) {
    log('⚠ ADR-0032 fork model: no accepter identity + no ATOMGIT_USER_TOKENS. ' +
        'Fork/push will fail. Configure ATOMGIT_USER_TOKENS Secret to enable fork model.');
  }

  // ADR-0032:GIT_AUTHOR_* from accepter identity(fallback to bot if no accepter email).
  const gitAuthorName = acceptedBy || process.env.GIT_AUTHOR_NAME || 'portal-workflow-bot';
  const gitAuthorEmail = accepterEmail || process.env.GIT_AUTHOR_EMAIL || 'bot@portal-workflow.local';

  const outputLines = [
    `portal_alias=${portal.alias}`,
    `portal_owner=${portal.atomgit.owner}`,
    `portal_repo=${portal.atomgit.repo}`,
    `portal_default_branch=${portal.atomgit.default_branch}`,
    `portal_display_name=${portal.display_name || portal.alias}`,
    `portal_website_url=${portal.website_url || ''}`,
    `portal_issue_number=${issueStr}`,
    `portal_source=${source}`,
  ];
  const outFile = process.env.GITHUB_OUTPUT;
  if (outFile) {
    await fs.appendFile(outFile, outputLines.join('\n') + '\n');
  }

  const envLines = [
    `PORTAL_ALIAS=${portal.alias}`,
    `PORTAL_OWNER=${portal.atomgit.owner}`,
    `PORTAL_REPO_NAME=${portal.atomgit.repo}`,
    `PORTAL_DEFAULT_BRANCH=${portal.atomgit.default_branch}`,
    `PORTAL_DISPLAY_NAME=${portal.display_name || portal.alias}`,
    `PORTAL_WEBSITE_URL=${portal.website_url || ''}`,
    `PORTAL_ISSUE_NUMBER=${issueStr}`,
    `ATOMGIT_ACCEPTER_TOKEN=${accepterToken}`,
    `ATOMGIT_FORK_OWNER=${acceptedBy}`,
    `ATOMGIT_FORK_REPO=${forkRepo}`,
    `ACCEPTED_BY=${acceptedBy}`,
    `GIT_AUTHOR_NAME=${gitAuthorName}`,
    `GIT_AUTHOR_EMAIL=${gitAuthorEmail}`,
    `GIT_COMMITTER_NAME=${gitAuthorName}`,
    `GIT_COMMITTER_EMAIL=${gitAuthorEmail}`,
  ];
  const envFile = process.env.GITHUB_ENV;
  if (envFile) {
    await fs.appendFile(envFile, envLines.join('\n') + '\n');
  }

  // mask accepter token in GitHub Actions logs — values written to $GITHUB_ENV are NOT auto-masked.
  const maskFile = process.env.GITHUB_STEP_SUMMARY ? process.env.GITHUB_PATH : null;
  if (accepterToken && process.env.GITHUB_OUTPUT) {
    // register mask before any step that might print the env
    await fs.appendFile(process.env.GITHUB_OUTPUT, `accepter_token_masked=${accepterToken}\n`);
    // ::add-mask is the canonical way to prevent secret leakage in logs
    console.log(`::add-mask::${accepterToken}`);
  }

  log(`alias=${portal.alias} owner=${portal.atomgit.owner} repo=${portal.atomgit.repo} branch=${portal.atomgit.default_branch} portal_issue=${issueStr || '(none)'} fork_owner=${acceptedBy || '(none)'} fork_repo=${forkRepo || '(none)'} git_author=${gitAuthorName}/${gitAuthorEmail} (${source})`);
}

async function main() {
  const issueNumber = parseIssueNumber();
  const { owner, repo } = parseRepo();
  log(`fetch issue ${owner}/${repo}#${issueNumber}`);

  let issue;
  try {
    issue = await getIssue({ owner, repo, issue_number: issueNumber });
  } catch (e) {
    log(`getIssue 失败: ${e.message} → fallback defaultPortal`);
    await writeOutputs(defaultPortal(), 'fallback-fetch-failed', null);
    return;
  }

  const marker = parseMirrorMarker(issue.body || '');
  const portal = findByMirrorMarker(issue.body || '');
  if (portal) {
    await writeOutputs(portal, 'mirror-marker', marker ? marker.number : null);
    return;
  }

  log('issue body 无 mirror marker 或 marker 指向未注册 portal → fallback defaultPortal');
  await writeOutputs(defaultPortal(), 'fallback-default', null);
}

main().catch((e) => {
  console.error(`[resolve-portal] FATAL: ${e.message}`);
  process.exit(1);
});
