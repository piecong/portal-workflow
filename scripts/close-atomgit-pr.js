#!/usr/bin/env node
// close-atomgit-pr.js
// 输入: GitHub issue ID (协调仓 opensourceways/portal-workflow)
// 从 issue body 的 mirror marker 解出 AtomGit 上游 owner/repo/issue_number,
// 找该 repo 上对应的 workflow PR(feature/issue-* 或 retrospect/ 分支),
// 用 ATOMGIT_ADMIN_TOKEN 关闭 PR,
// 用 ATOMGIT_ROBOT_TOKEN 删除该 PR 上 w-robot 的评论。
//
// Usage: node scripts/close-atomgit-pr.js --issue=<GH_ISSUE_ID>

import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';

const envPath = path.join(import.meta.dirname, '..', '.env');
const envRaw = fs.readFileSync(envPath, 'utf-8');
const envVars = {};
for (const line of envRaw.split('\n')) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
  if (m) envVars[m[1]] = m[2];
}

const GITHUB_ADMIN_TOKEN = envVars.GITHUB_ADMIN_TOKEN;
const ATOMGIT_ADMIN_TOKEN = envVars.ATOMGIT_ADMIN_TOKEN;
const ATOMGIT_ROBOT_TOKEN = envVars.ATOMGIT_ROBOT_TOKEN;

if (!GITHUB_ADMIN_TOKEN || !ATOMGIT_ADMIN_TOKEN || !ATOMGIT_ROBOT_TOKEN) {
  console.error('Missing tokens in .env: need GITHUB_ADMIN_TOKEN, ATOMGIT_ADMIN_TOKEN, ATOMGIT_ROBOT_TOKEN');
  process.exit(1);
}

const GH_OWNER = 'opensourceways';
const GH_REPO = 'portal-workflow';
const ATOMGIT_BASE = 'https://api.atomgit.com';
const ATOMGIT_API = '/api/v5';

const ghClient = axios.create({
  baseURL: 'https://api.github.com',
  headers: { Authorization: `token ${GITHUB_ADMIN_TOKEN}`, Accept: 'application/vnd.github+json' },
  timeout: 30000,
  validateStatus: s => s < 500,
});

const adminClient = axios.create({
  baseURL: ATOMGIT_BASE,
  headers: { Authorization: `Bearer ${ATOMGIT_ADMIN_TOKEN}`, Accept: 'application/json' },
  timeout: 30000,
  validateStatus: s => s < 500,
});

const robotClient = axios.create({
  baseURL: ATOMGIT_BASE,
  headers: { Authorization: `Bearer ${ATOMGIT_ROBOT_TOKEN}`, Accept: 'application/json' },
  timeout: 30000,
  validateStatus: s => s < 500,
});

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function parseIssueArg() {
  const arg = process.argv.find(a => a.startsWith('--issue='));
  if (arg) {
    const n = arg.slice('--issue='.length);
    if (/^\d+$/.test(n)) return Number(n);
  }
  console.error('Usage: node scripts/close-atomgit-pr.js --issue=<GH_ISSUE_ID>');
  process.exit(1);
}

function parseMirrorMarker(body) {
  if (!body) return null;
  const m = body.match(/<!--\s*mirror-of:\s*([^/\s]+)\/([^#\s]+)#(\d+)\s*-->/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

const robotCommentMarkers = [
  /^🤖 已接纳/, /^🚀 已自动提交 PR/, /^⚠️ 自动化处理/,
  /^🔄 \[/, /^✅ \[/, /^❌/, /^📝/, /^📥/, /^💻/,
  /^### 🔄/, /^### ✅/, /^### ❌/,
];

async function main() {
  const ghIssueId = parseIssueArg();
  console.log(`Fetching GitHub issue ${GH_OWNER}/${GH_REPO}#${ghIssueId}...`);

  const ghRes = await ghClient.get(`/repos/${GH_OWNER}/${GH_REPO}/issues/${ghIssueId}`);
  if (ghRes.status >= 300) {
    console.error(`Failed to fetch GH issue: ${ghRes.status}`);
    process.exit(1);
  }
  const ghIssue = ghRes.data;
  const marker = parseMirrorMarker(ghIssue.body || '');
  if (!marker) {
    console.error('No mirror marker found in GH issue body. Cannot locate AtomGit upstream.');
    process.exit(1);
  }
  console.log(`Mirror marker → AtomGit ${marker.owner}/${marker.repo}#${marker.number}`);

  const { owner, repo, number: upstreamIssue } = marker;

  const branchPrefix = `feature/issue-${upstreamIssue}`;
  const prsRes = await adminClient.get(`${ATOMGIT_API}/repos/${owner}/${repo}/pulls?state=open&per_page=100`);
  if (prsRes.status >= 300 || !Array.isArray(prsRes.data)) {
    console.error(`Failed to fetch AtomGit PRs: ${prsRes.status}`);
    process.exit(1);
  }

  const matchedPRs = prsRes.data.filter(pr => {
    const branch = pr.head?.ref || '';
    return branch === branchPrefix || branch.startsWith(`${branchPrefix}-`);
  });

  if (matchedPRs.length === 0) {
    console.log(`No open PR with branch ${branchPrefix} found on AtomGit. Done.`);
    return;
  }

  console.log(`Found ${matchedPRs.length} matching PR(s):`);
  for (const pr of matchedPRs) {
    console.log(`  PR#${pr.number}: ${pr.title.slice(0, 60)} (branch=${pr.head?.ref || '?'})`);
  }

  let closedCount = 0;
  for (const pr of matchedPRs) {
    try {
      const closeRes = await adminClient.patch(`${ATOMGIT_API}/repos/${owner}/${repo}/pulls/${pr.number}`, { state: 'closed' });
      if (closeRes.status < 300) {
        closedCount++;
        console.log(`  ✅ closed PR#${pr.number}`);
      } else {
        console.error(`  ❌ close PR#${pr.number}: status=${closeRes.status}`);
      }
      await sleep(300);
    } catch (e) {
      console.error(`  ❌ close PR#${pr.number}: ${e.message.slice(0, 100)}`);
    }
  }
  console.log(`Closed ${closedCount} PR(s)`);

  let deletedCount = 0;
  const targets = [
    { label: `issue#${upstreamIssue}`, path: `${ATOMGIT_API}/repos/${owner}/${repo}/issues/${upstreamIssue}/comments` },
  ];
  for (const pr of matchedPRs) {
    targets.push({ label: `PR#${pr.number}`, path: `${ATOMGIT_API}/repos/${owner}/${repo}/pulls/${pr.number}/comments` });
  }

  for (const { label, path } of targets) {
    try {
      const commentsRes = await robotClient.get(`${path}?per_page=100`);
      if (commentsRes.status >= 300 || !Array.isArray(commentsRes.data)) continue;

      const robotComments = commentsRes.data.filter(c =>
        c.user?.login === 'w-robot' &&
        robotCommentMarkers.some(m => m.test(c.body || ''))
      );

      for (const c of robotComments) {
        try {
          const delRes = await robotClient.delete(`${ATOMGIT_API}/repos/${owner}/${repo}/issues/comments/${c.id}`);
          if (delRes.status < 300) {
            deletedCount++;
            console.log(`  ✅ deleted ${label} comment#${c.id}: ${(c.body || '').slice(0, 40)}`);
          } else {
            console.error(`  ❌ delete ${label} comment#${c.id}: status=${delRes.status}`);
          }
          await sleep(200);
        } catch (e) {
          console.error(`  ❌ delete ${label} comment#${c.id}: ${e.message.slice(0, 100)}`);
        }
      }
    } catch (e) {
      console.error(`  ❌ fetch ${label} comments: ${e.message.slice(0, 100)}`);
    }
  }
  console.log(`Deleted ${deletedCount} w-robot comment(s)`);
}

main().catch(e => { console.error(`FATAL: ${e.message}`); process.exit(1); });