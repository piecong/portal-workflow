// stage 脚本通用配置 + 工具
import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addIssueComment } from './github-api.js';
import { appendAdr, extractDecisionsFromMarkdown } from './decision-log.js';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(__filename, '../../..');

export function projectRoot() {
  return PROJECT_ROOT;
}

export function agentPromptFile(name) {
  return path.join(PROJECT_ROOT, '.github', 'agents', `${name}.md`);
}

// 从 GitHub Actions env 解析公共参数
export function parseEnv() {
  const issueNumber = Number(process.env.ISSUE_NUMBER || 0);
  if (!issueNumber) throw new Error('env ISSUE_NUMBER required');
  const [owner, repo] = (process.env.GITHUB_REPOSITORY || '').split('/');
  if (!owner || !repo) throw new Error('env GITHUB_REPOSITORY required');
  const portalOwner = process.env.PORTAL_OWNER || 'gzbang';
  const portalRepo = process.env.PORTAL_REPO_NAME || 'openEuler-portal';
  const portalHost = process.env.PORTAL_HOST || 'atomgit.com';
  return {
    issueNumber,
    owner,
    repo,
    portalOwner,
    portalRepo,
    portalDefaultBranch: process.env.PORTAL_DEFAULT_BRANCH || 'master',
    portalHost,
    // 完整 URL — 务必在传给 agent 的 context 里带上,否则 agent 看到 owner/repo
    // 会默认按 GitHub 仓处理(已踩坑:agent 误判为 GitHub → 误调用 gh api 等)
    portalUrl: `https://${portalHost}/${portalOwner}/${portalRepo}`,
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

export function tsNow() {
  return new Date().toISOString();
}

export function logStage(name, msg) {
  const ts = tsNow().slice(11, 19);
  console.error(`[${ts}] stage:${name} ${msg}`);
}
