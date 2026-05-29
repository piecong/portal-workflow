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

  // $GITHUB_OUTPUT 小写 key,$GITHUB_ENV 大写 key,两个出口同步写。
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
  ];
  const envFile = process.env.GITHUB_ENV;
  if (envFile) {
    await fs.appendFile(envFile, envLines.join('\n') + '\n');
  }

  log(`alias=${portal.alias} owner=${portal.atomgit.owner} repo=${portal.atomgit.repo} branch=${portal.atomgit.default_branch} portal_issue=${issueStr || '(none)'} (${source})`);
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
