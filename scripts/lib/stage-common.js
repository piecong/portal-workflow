// stage 脚本通用配置 + 工具
import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addIssueComment } from './github-api.js';
import { appendAdr, extractDecisionsFromMarkdown } from './decision-log.js';
import { findByAlias, defaultPortal } from './portals.js';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(__filename, '../../..');

export function projectRoot() {
  return PROJECT_ROOT;
}

export function agentPromptFile(name) {
  return path.join(PROJECT_ROOT, '.github', 'agents', `${name}.md`);
}

// 从 GitHub Actions env 解析公共参数。
//
// PORTAL_* env 由 portal-self-service.yml 的 Resolve portal step 从
// config/portals.yml 解析后写 $GITHUB_ENV(详见 scripts/resolve-portal.js)。
// 这里读 env 不再硬编码默认 portal — alias 缺失才 fallback defaultPortal()
// (兼容旧测试场景或本地手跑)。
export function parseEnv() {
  const issueNumber = Number(process.env.ISSUE_NUMBER || 0);
  if (!issueNumber) throw new Error('env ISSUE_NUMBER required');
  const [owner, repo] = (process.env.GITHUB_REPOSITORY || '').split('/');
  if (!owner || !repo) throw new Error('env GITHUB_REPOSITORY required');

  // alias 是 portal 的稳定身份;有 alias 就用它从 yml 反查完整记录,这样
  // display_name / website_url 等不依赖每个 env 都被注入。
  const alias = process.env.PORTAL_ALIAS;
  const portal = (alias && findByAlias(alias)) || defaultPortal();

  // 单独的 env 仍允许覆盖(测试 / 调试场景),但生产路径都从 portal 取
  const portalOwner = process.env.PORTAL_OWNER || portal.atomgit.owner;
  const portalRepo = process.env.PORTAL_REPO_NAME || portal.atomgit.repo;
  const portalDefaultBranch = process.env.PORTAL_DEFAULT_BRANCH || portal.atomgit.default_branch;
  const portalHost = process.env.PORTAL_HOST || 'atomgit.com';
  const portalDisplayName = process.env.PORTAL_DISPLAY_NAME || portal.display_name || portal.alias;
  const portalWebsiteUrl = process.env.PORTAL_WEBSITE_URL || portal.website_url || '';

  // portalIssueNumber = atomgit 上游 issue 号(由 resolve-portal.js 从 mirror marker 解出)。
  // 用途:feature 分支命名(feature/issue-<N>,N 是 portal 仓上的号码,给 atomgit reviewer 看的);
  //      PR / 合并里程碑回评 atomgit 原 issue。
  // marker 缺失时 fallback 协调 issue 号 — 老的手工 issue 不会一下子全挂,但分支名会带本仓号。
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
    // 完整 URL — 务必在传给 agent 的 context 里带上,否则 agent 看到 owner/repo
    // 会默认按 GitHub 仓处理(已踩坑:agent 误判为 GitHub → 误调用 gh api 等)
    portalUrl: `https://${portalHost}/${portalOwner}/${portalRepo}`,
    // 整条 portal 记录暴露给上层,push-pr 评论文案等直接拿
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

// 构造 agent context 里的 portal_repo 字段。所有 stage 给 agent 的 context 都用同一份,
// 字段名 / note 文案一处改全处生效;之前 4 个 stage 各自拼一遍(stage 2 叫 portal_repo_info,
// stage 3/4 叫 portal_repo,note 有 3 个版本),漂移见 TODO #4。
//
// variant 微调 note 文案,适配不同 agent 角色:
//   - 'analyst'   (requirement-analyst): 提醒"不要拼 gh / github URL"
//   - 'architect' (architect):           同上
//   - 'developer' (developer):           额外提醒"git remote 已配好,直接 Edit/Write"
//   - 'reviewer'  (code-reviewer):       额外提醒"引用文件用 atomgit URL"
//   - 'tester'    (tester):              通用 note
//   - 缺省                                通用 note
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

// 把 agent 输出作为评论发到本仓 issue
export async function commentAgentOutput({ owner, repo, issue_number, outputFile, heading }) {
  const md = await fs.readFile(outputFile, 'utf8');
  const body = heading ? `${heading}\n\n${md}` : md;
  return addIssueComment({ owner, repo, issue_number, body });
}

// 扫一份 agent 输出里的 Decision,追加到 ADR
export async function harvestDecisions({ outputFile, title, issueRef }) {
  const md = await fs.readFile(outputFile, 'utf8');
  const decisions = extractDecisionsFromMarkdown(md);
  const adrs = [];
  for (const d of decisions) {
    const adr = await appendAdr({
      title,
      context: `Issue ${issueRef} 自动化流程,agent 在 ${title} 阶段产出的实施决策`,
      decision: d,
      consequences: '由 portal-workflow 自动捕获,后续 review / 实施细节见对应 issue 评论。',
      issueRef,
    });
    adrs.push(adr);
  }
  return adrs;
}

// 从 requirement-analyst 输出里抽 `**Change Type**: <type>` marker。
// 合法值与 conventional commits 一致(也对齐 06-push-pr.js inferCommitType 的输出集);
// 未命中或值不在白名单 → 返回 null,由 06-push-pr.js 回落到 label / diff 启发式。
export const VALID_CHANGE_TYPES = ['feat', 'fix', 'docs', 'refactor', 'test', 'chore', 'style', 'perf'];

export function extractChangeType(markdown) {
  if (!markdown) return null;
  const m = markdown.match(/\*\*Change Type\*\*:\s*([a-zA-Z]+)/);
  if (!m) return null;
  const v = m[1].toLowerCase();
  return VALID_CHANGE_TYPES.includes(v) ? v : null;
}

export function tsNow() {
  return new Date().toISOString();
}

export function logStage(name, msg) {
  const ts = tsNow().slice(11, 19);
  console.error(`[${ts}] stage:${name} ${msg}`);
}
