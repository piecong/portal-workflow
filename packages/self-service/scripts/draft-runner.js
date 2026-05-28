#!/usr/bin/env node
// Draft runner: 拿 atomgit issue 标题 / 正文 / 评论 → 喂 draft-writer agent →
// 输出 4 段结构化草案 → 回评 atomgit 原 issue。
//
// 触发: .github/workflows/draft.yml 的 repository_dispatch(draft-requested)
// 入参(env):
//   ATOMGIT_OWNER       — atomgit 仓 owner
//   ATOMGIT_REPO        — atomgit 仓名
//   ATOMGIT_ISSUE       — atomgit issue 号
//   PORTAL_ALIAS        — (可选)portal-registry 里的 alias,用于 buildPortalAgentContext
//                         传给 agent 当上下文(仅展示用,agent 不会进 portal 仓)
//   ATOMGIT_TOKEN       — atomgit API 鉴权(listIssueComments / addIssueComment 都用)
//   ATOMGIT_ROBOT_TOKEN — (可选)w-robot 账号 token;存在则 main() 顶部 swap 到
//                         ATOMGIT_TOKEN env,使 /draft 评论的署名跟 commit author
//                         (w-robot)对齐(详见 ADR-0029)。缺失时降级回管理员 token。
//
// 工作流:
//   1) listIssueComments 拉全部评论
//   2) 扫 `<!-- portal-draft v(\d+) -->` 找出最高版本号 → 新版本 = max + 1(无则 1)
//   3) 过滤掉历史 draft 评论(避免 LLM 滚雪球读自己输出),把 title/body/comments
//      喂给 draft-writer agent
//   4) agent 输出已带 marker + 4 段模板,直接 addIssueComment 回 atomgit
//
// 失败兜底(catch-all):在 atomgit 评论 "/draft 生成失败: {msg}",**不**走 GH mirror
// 进度板 —— /draft 命令路径不创建 GH mirror issue,没有 GH 协调侧资源。
//
// 与 mirror 链路的关系:
//   - /draft 完全独立,**不**创建 GH mirror issue、**不**打 stage:* label
//   - /draft 可重复触发,版本号 v1 / v2 / v3 ... 自增
//   - /accept 走原 mirror 链路,stage 1 会优先读最新 v? draft 评论作为输入
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import {
  listIssueComments,
  addIssueComment,
} from './lib/atomgit-api.js';
import { runOpencode } from './lib/opencode-run.js';
import { findByAlias, findByAtomgit } from 'portal-registry';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(__filename, '../..');

const DRAFT_MARKER_RE = /<!--\s*portal-draft\s+v(\d+)\s*-->/i;

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] draft-runner ${msg}`);
}

// 扫评论列表找当前最高版本号。无 marker 则返回 0(下一版 = 1)。
// 断号也按 max + 1(不补洞),保证版本号单调。
export function findCurrentDraftVersion(comments) {
  let max = 0;
  for (const c of comments || []) {
    const body = c && c.body;
    if (!body) continue;
    const m = body.match(DRAFT_MARKER_RE);
    if (!m) continue;
    const v = Number(m[1]);
    if (Number.isFinite(v) && v > max) max = v;
  }
  return max;
}

// 过滤掉所有 draft marker 评论,留给 agent 的 context 不应含历史草案 —
// 避免 LLM 把自己的旧输出当成 ground truth 滚雪球。
function filterNonDraftComments(comments) {
  return (comments || []).filter((c) => !(c && c.body && DRAFT_MARKER_RE.test(c.body)));
}

async function main() {
  // /draft 是辅助工具,ADR-0020 的单 token 主链路模型不动 —— 但本进程内的所有 atomgit
  // API 调用(全部经 atomgit-api.js 读 ATOMGIT_TOKEN env)优先走 ROBOT_TOKEN,让评论
  // 署名跟 commit author(w-robot)对齐。缺失时降级回管理员 token,不致命(详见 ADR-0029)。
  if (process.env.ATOMGIT_ROBOT_TOKEN) {
    process.env.ATOMGIT_TOKEN = process.env.ATOMGIT_ROBOT_TOKEN;
    log('using ATOMGIT_ROBOT_TOKEN (w-robot) for atomgit API calls');
  } else {
    log('⚠ ATOMGIT_ROBOT_TOKEN not set, falling back to ATOMGIT_TOKEN (admin) — 评论署名将是管理员账号');
  }

  const atomgitOwner = process.env.ATOMGIT_OWNER;
  const atomgitRepo = process.env.ATOMGIT_REPO;
  const atomgitIssue = Number(process.env.ATOMGIT_ISSUE);
  if (!atomgitOwner || !atomgitRepo || !atomgitIssue) {
    throw new Error('env ATOMGIT_OWNER / ATOMGIT_REPO / ATOMGIT_ISSUE required');
  }

  // portal 信息只用于 agent context 展示 — 拿不到不致命,降级到 alias-only
  const portalAlias = process.env.PORTAL_ALIAS;
  let portal = null;
  if (portalAlias) portal = findByAlias(portalAlias);
  if (!portal) portal = findByAtomgit({ owner: atomgitOwner, repo: atomgitRepo });

  log(
    `start atomgit=${atomgitOwner}/${atomgitRepo}#${atomgitIssue} ` +
      `portal=${portal ? portal.alias : '(unknown)'}`
  );

  // 拉 issue 元数据(title / body / user)。listIssueComments 只拿评论,
  // 单独再调一次 issue 详情接口 —— atomgit-api.js 没有 getIssue,
  // 这里直接复用 listIssues 然后挑(参数太重)效率差;改用 axios 单条接口最直接。
  // 注:为最小改动 / 不污染 atomgit-api.js,直接用 fetch 拉 issue 详情。
  const issueDetail = await fetchAtomgitIssue({ owner: atomgitOwner, repo: atomgitRepo, number: atomgitIssue });

  let comments = [];
  try {
    comments = await listIssueComments({
      owner: atomgitOwner,
      repo: atomgitRepo,
      issue_number: atomgitIssue,
    });
  } catch (e) {
    log(`⚠ listIssueComments 失败,按空评论继续: ${e.message}`);
    comments = [];
  }

  const currentMax = findCurrentDraftVersion(comments);
  const nextVersion = currentMax + 1;
  log(`current max draft version=${currentMax} → next=v${nextVersion}`);

  const cleanComments = filterNonDraftComments(comments).map((c) => ({
    id: c.id,
    user_login: (c.user && c.user.login) || '',
    body: (c.body || '').slice(0, 4000), // 防超长
    created_at: c.created_at,
  }));

  // 临时工作目录 — /draft 不绑定 GH issue,不用 workDir(N) 那套
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-draft-'));
  const outputFile = path.join(tmpDir, `draft-v${nextVersion}.md`);
  const promptFile = path.join(
    PROJECT_ROOT,
    '.github',
    'agents',
    'draft-writer.md'
  );

  const portalContext = portal
    ? {
        alias: portal.alias,
        display_name: portal.display_name || portal.alias,
        website_url: portal.website_url || '',
      }
    : { alias: '(unknown)', display_name: '(unknown)', website_url: '' };

  try {
    await runOpencode({
      promptFile,
      context: {
        version: nextVersion,
        portal_repo: portalContext,
        atomgit_issue: {
          owner: atomgitOwner,
          repo: atomgitRepo,
          number: atomgitIssue,
          title: issueDetail.title || '',
          body: issueDetail.body || '(no body)',
          user_login: (issueDetail.user && issueDetail.user.login) || '',
        },
        comments: cleanComments,
      },
      instruction: `基于 atomgit issue 标题 / 正文 / 评论,产出版本号为 v${nextVersion} 的结构化草案。第一行必须是 \`<!-- portal-draft v${nextVersion} -->\`。`,
      workDir: tmpDir,
      outputFile,
      label: `draft-v${nextVersion}`,
    });
  } catch (e) {
    log(`❌ agent 失败: ${e.message}`);
    // 失败兜底:回评 atomgit,人手再 /draft
    try {
      await addIssueComment({
        owner: atomgitOwner,
        repo: atomgitRepo,
        issue_number: atomgitIssue,
        body:
          `⚠️ \`/draft v${nextVersion}\` 生成失败: ${e.message}\n\n` +
          `稍后再评论 \`/draft\` 重试,或者由维护者人工撰写草案。`,
      });
    } catch (innerErr) {
      log(`⚠ 失败兜底回评也失败(放弃): ${innerErr.message}`);
    }
    throw e;
  }

  const draftBody = await fs.readFile(outputFile, 'utf8');

  // sanity check:第一行必须是 marker,否则 agent 没按规矩来
  const firstLine = draftBody.split('\n', 1)[0] || '';
  if (!DRAFT_MARKER_RE.test(firstLine)) {
    log(`⚠ agent 输出首行不是 marker: "${firstLine.slice(0, 80)}",仍然发布`);
  }

  await addIssueComment({
    owner: atomgitOwner,
    repo: atomgitRepo,
    issue_number: atomgitIssue,
    body: draftBody,
  });

  log(`✅ posted draft v${nextVersion} → atomgit ${atomgitOwner}/${atomgitRepo}#${atomgitIssue}`);
}

// atomgit-api.js 没暴露 getIssue,这里就近一行调 — 不引入新 lib 接口(避免本 PR 范围扩散)。
// BASE / API_PREFIX / token 复用 atomgit-api.js 同一 env (ATOMGIT_API_BASE / ATOMGIT_TOKEN)
async function fetchAtomgitIssue({ owner, repo, number }) {
  const base = process.env.ATOMGIT_API_BASE || 'https://api.atomgit.com';
  const token = process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('ATOMGIT_TOKEN not set');
  const url = `${base}/api/v5/repos/${owner}/${repo}/issues/${number}`;
  const { default: axios } = await import('axios');
  const res = await axios.get(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': 'portal-workflow',
    },
    timeout: 30000,
    validateStatus: (s) => s < 500,
  });
  if (res.status >= 300) {
    throw new Error(`fetchAtomgitIssue ${owner}/${repo}#${number} failed: ${res.status}`);
  }
  return res.data || {};
}

// 允许作为 module 被测试 import(findCurrentDraftVersion);
// 直接跑(node draft-runner.js)时执行 main。
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  await main();
}
