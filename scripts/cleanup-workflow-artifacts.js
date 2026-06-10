#!/usr/bin/env node
// cleanup-workflow-artifacts.js
// 1) Delete all open mirror/preview issues on GitHub (opensourceways/portal-workflow)
// 2) Close all workflow-related PRs on AtomGit (all portal repos)
// 3) Delete all w-robot comments on workflow-related AtomGit issues
//
// Usage: node cleanup-workflow-artifacts.js
// Reads tokens from .env in project root.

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

// Portal repos that the workflow operates on
const PORTAL_REPOS = [
  'gzbang/vue-test',
  'openeuler/openEuler-portal',
  'mindspore/mindspore-portal',
  'opengauss/website',
  'openubmc/website',
  'unifiedbus/UnifiedBus-portal',
  'unifiedbus/resources',
  'hifloat/hifloat-portal',
  'hifloat/docs-website',
];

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

// ── Step 1: Delete all open mirror/preview issues on GitHub ──
// Step 1 skipped — user will manually delete GH mirror issues

// ── Step 2: Close all workflow-related PRs on AtomGit ──
async function closeAtomgitPRs() {
  console.log('\n=== Step 2: Close workflow-related PRs on AtomGit ===');
  let closed = 0;

  // Known workflow PR title prefixes
  const workflowBranches = /^feature\/issue-|^docs\/agents-from-issue-|^docs\/agents-issue-|^retrospect\/|^geo\/fix-/;

  for (const repo of PORTAL_REPOS) {
    const [owner, repoName] = repo.split('/');
    try {
      const res = await adminClient.get(`${ATOMGIT_API}/repos/${owner}/${repoName}/pulls?state=open&per_page=100`);
      if (res.status >= 300 || !Array.isArray(res.data)) {
        console.log(`  skip ${repo}: status=${res.status}`);
        continue;
      }
      const prs = res.data;
      for (const pr of prs) {
        const branch = pr.head?.ref || '';
        const title = pr.title || '';
        const isWorkflow = workflowBranches.test(branch);
        if (!isWorkflow) {
          console.log(`  skip ${repo} PR#${pr.number}: ${title.slice(0, 40)} (branch=${branch}) — branch not matched`);
          continue;
        }
        try {
          await adminClient.patch(`${ATOMGIT_API}/repos/${owner}/${repoName}/pulls/${pr.number}`, { state: 'closed' });
          closed++;
          console.log(`  ✅ closed ${repo} PR#${pr.number}: ${title.slice(0, 50)} (branch=${branch})`);
          await sleep(300);
        } catch (e) {
          console.error(`  ❌ close ${repo} PR#${pr.number} failed: ${e.message.slice(0, 100)}`);
        }
      }
    } catch (e) {
      console.error(`  ❌ fetch ${repo} PRs failed: ${e.message.slice(0, 100)}`);
    }
  }
  console.log(`Closed ${closed} workflow PRs`);
}

// ── Step 3: Delete w-robot comments on workflow-related AtomGit issues ──
async function deleteRobotComments() {
  console.log('\n=== Step 3: Delete w-robot comments on AtomGit workflow issues ===');
  let deleted = 0;

  // Workflow-related comments are on issues that have been /accept'd
  // We match comments by: user=w-robot AND body starts with known workflow markers
  const workflowMarkers = [
    /^🤖 已接纳/, /^🚀 已自动提交 PR/, /^⚠️ 自动化处理/,
    /^🔄 \[/, /^✅ \[/, /^❌/, /^📝/, /^📥/, /^💻/,
    /^### 🔄/, /^### ✅/, /^### ❌/,
    /^<!-- portal-draft/, /^<!-- geo-/,
  ];

  for (const repo of PORTAL_REPOS) {
    const [owner, repoName] = repo.split('/');
    try {
      const issuesRes = await adminClient.get(`${ATOMGIT_API}/repos/${owner}/${repoName}/issues?state=open&per_page=100`);
      if (issuesRes.status >= 300 || !Array.isArray(issuesRes.data)) continue;

      for (const issue of issuesRes.data) {
        const issueNum = issue.number;
        try {
          const commentsRes = await robotClient.get(`${ATOMGIT_API}/repos/${owner}/${repoName}/issues/${issueNum}/comments?per_page=100`);
          if (commentsRes.status >= 300 || !Array.isArray(commentsRes.data)) continue;

          const robotComments = commentsRes.data.filter(c =>
            (c.user?.login === 'w-robot') &&
            workflowMarkers.some(m => m.test(c.body || ''))
          );

          for (const c of robotComments) {
            try {
              // AtomGit uses DELETE /repos/:owner/:repo/issues/comments/:id
              const delRes = await robotClient.delete(`${ATOMGIT_API}/repos/${owner}/${repoName}/issues/comments/${c.id}`);
              if (delRes.status < 300) {
                deleted++;
                console.log(`  ✅ deleted ${repo} issue#${issueNum} comment#${c.id}: ${(c.body || '').slice(0, 40)}`);
              } else {
                console.error(`  ❌ delete ${repo} issue#${issueNum} comment#${c.id}: status=${delRes.status}`);
              }
              await sleep(200);
            } catch (e) {
              console.error(`  ❌ delete ${repo} issue#${issueNum} comment#${c.id}: ${e.message.slice(0, 100)}`);
            }
          }
        } catch (e) {
          // skip this issue's comments
        }
      }
    } catch (e) {
      console.error(`  ❌ fetch ${repo} issues: ${e.message.slice(0, 100)}`);
    }
  }
  console.log(`Deleted ${deleted} w-robot workflow comments`);
}

// ── Run all steps ──
async function main() {
  console.log('cleanup-workflow-artifacts.js');
  console.log('='.repeat(50));
  console.log('Step 1: skipped (manual delete)');
  await closeAtomgitPRs();
  await deleteRobotComments();
  console.log('\n='.repeat(50));
  console.log('Done!');
}

main().catch(e => { console.error(`FATAL: ${e.message}`); process.exit(1); });