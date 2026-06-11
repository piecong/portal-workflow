// stage 脚本共享的 env / agent context / 评论 helper。
import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addIssueComment } from './github-api.js';
import { findByAlias, defaultPortal } from 'portal-registry';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(__filename, '../../..');

export function projectRoot() {
  return PROJECT_ROOT;
}

export function agentPromptFile(name) {
  return path.join(PROJECT_ROOT, '.github', 'agents', `${name}.md`);
}

export async function readAgentRoleDesc(names) {
  const parts = [];
  for (const name of names) {
    try {
      const raw = await fs.readFile(agentPromptFile(name), 'utf8');
      const lines = raw.split('\n');
      const roleLines = [];
      let inRole = false;
      for (const line of lines) {
        if (/^## 角色/.test(line)) { inRole = true; continue; }
        if (/^## /.test(line) && inRole) break;
        if (inRole && line.trim()) roleLines.push(line.trim());
      }
      if (roleLines.length) parts.push(roleLines.join(' ').replace(/\*+/g, '').replace(/多个开源社区官网仓/g, '开源社区官网仓'));
    } catch { /* skip missing */ }
  }
  return parts.join('; ');
}

// PORTAL_* env 由 resolve-portal.js 在 workflow Resolve portal step 注入。
// alias 缺失才 fallback defaultPortal(本地手跑 / 老测试场景)。
export function parseEnv() {
  const issueNumber = Number(process.env.ISSUE_NUMBER || 0);
  if (!issueNumber) throw new Error('env ISSUE_NUMBER required');
  const [owner, repo] = (process.env.GITHUB_REPOSITORY || '').split('/');
  if (!owner || !repo) throw new Error('env GITHUB_REPOSITORY required');

  // 有 alias 就从 yml 反查完整记录,display_name / website_url 等不必每个 env 都注入。
  const alias = process.env.PORTAL_ALIAS;
  const portal = (alias && findByAlias(alias)) || defaultPortal();

  // 单字段 env 允许覆盖(调试用),生产走 portal 记录。
  const portalOwner = process.env.PORTAL_OWNER || portal.atomgit.owner;
  const portalRepo = process.env.PORTAL_REPO_NAME || portal.atomgit.repo;
  const portalDefaultBranch = process.env.PORTAL_DEFAULT_BRANCH || portal.atomgit.default_branch;
  const portalHost = process.env.PORTAL_HOST || 'atomgit.com';
  const portalDisplayName = process.env.PORTAL_DISPLAY_NAME || portal.display_name || portal.alias;
  const portalWebsiteUrl = process.env.PORTAL_WEBSITE_URL || portal.website_url || '';

  // atomgit 上游 issue 号(resolve-portal.js 从 mirror marker 解);用于分支命名 + 回评原 issue。
  // marker 缺失 fallback 协调 issue 号 — 老手工 issue 不全挂,但分支名会带本仓号。
  const rawPortalIssue = process.env.PORTAL_ISSUE_NUMBER;
  const portalIssueNumber =
    rawPortalIssue && /^\d+$/.test(rawPortalIssue) ? Number(rawPortalIssue) : issueNumber;

  return {
    issueNumber,
    owner,
    repo,
    portalAlias: portal.alias,
    portalOwner,
    portalRepo,
    portalDefaultBranch,
    portalHost,
    portalDisplayName,
    portalWebsiteUrl,
    portalIssueNumber,
    // 必须传给 agent context,否则 agent 看到 owner/repo 默认按 GitHub 处理(踩过坑:误调 gh api)。
    portalUrl: `https://${portalHost}/${portalOwner}/${portalRepo}`,
    portal: {
      alias: portal.alias,
      display_name: portalDisplayName,
      website_url: portalWebsiteUrl,
      atomgit: {
        owner: portalOwner,
        repo: portalRepo,
        default_branch: portalDefaultBranch,
      },
    },
  };
}

export function defaultArgs() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'dry-run': { type: 'boolean', default: false },
    },
    strict: false,
  });
  return values;
}

// 所有 stage 给 agent 的 portal_repo 字段从这里出,note 按 agent 角色微调。
export function buildPortalAgentContext(env, variant) {
  const base = {
    alias: env.portal.alias,
    display_name: env.portal.display_name,
    website_url: env.portal.website_url,
    owner: env.portalOwner,
    repo: env.portalRepo,
    host: env.portalHost,
    url: env.portalUrl,
    default_branch: env.portalDefaultBranch,
  };
  const notes = {
    analyst: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub,请勿用 gh / GitHub URL 引用',
    architect: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。所有 PR / issue / push 都走 AtomGit。',
    developer: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。git remote 已配好,直接 Edit/Write 即可。',
    reviewer: 'portal 仓托管在 AtomGit。引用文件用 atomgit URL,不是 github URL。',
    tester: 'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。',
  };
  return { ...base, note: notes[variant] || notes.tester };
}

export async function commentAgentOutput({ owner, repo, issue_number, outputFile, heading }) {
  const md = await fs.readFile(outputFile, 'utf8');
  const body = heading ? `${heading}\n\n${md}` : md;
  return addIssueComment({ owner, repo, issue_number, body });
}

export function tsNow() {
  return new Date().toISOString();
}

export function logStage(name, msg) {
  const ts = tsNow().slice(11, 19);
  console.error(`[${ts}] stage:${name} ${msg}`);
}
