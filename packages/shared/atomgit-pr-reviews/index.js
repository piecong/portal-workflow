// /incorporate-review 用的 PR 评审抓取 + 过滤 + 格式化(self-service / geo-fix 共用)。
//
// 一切评论走单一端点 GET /pulls/{n}/comments,按 path 字段拆 inline vs general。
// 不要用 /issues/{n}/comments — atomgit issue 和 PR 编号不共享空间,会拿错号或 404
// (已踩坑:openeuler/openEuler-portal#3106 case,详见 ADR-0029)。
//
// cursor 用 ISO8601 严格 > 比较;ignoreLogins 大小写不敏感。
import axios from 'axios';

const BASE = process.env.ATOMGIT_API_BASE || 'https://api.atomgit.com';
const API_PREFIX = '/api/v5';

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] atomgit-pr-reviews ${msg}`);
}

function client(token) {
  const t = token || process.env.ATOMGIT_ROBOT_TOKEN;
  if (!t) throw new Error('ATOMGIT_ROBOT_TOKEN not set');
  return axios.create({
    baseURL: BASE,
    headers: {
      Authorization: `Bearer ${t}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'portal-workflow',
    },
    timeout: 30000,
    validateStatus: (s) => s < 500,
  });
}

async function retry(fn, { label = 'http', max = 3, baseDelayMs = 1000 } = {}) {
  let lastErr;
  for (let i = 0; i < max; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const retryable = !status || status >= 500 || status === 429;
      if (!retryable || i === max - 1) {
        log(`❌ ${label} failed (attempt ${i + 1}/${max}, status=${status || 'network'}): ${err.message}`);
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, i);
      log(`⚠ ${label} attempt ${i + 1}/${max} failed (${status || 'network'}), retry in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function rejectOn4xx(res, label) {
  if (res.status >= 300) {
    const e = new Error(`${label} failed: ${res.status} ${JSON.stringify(res.data).slice(0, 500)}`);
    e.response = res;
    throw e;
  }
}

async function fetchAllPullRequestComments({ owner, repo, pull_number, token }) {
  const url = `${API_PREFIX}/repos/${owner}/${repo}/pulls/${pull_number}/comments`;
  return retry(
    async () => {
      const res = await client(token).get(url, { params: { per_page: 100 } });
      rejectOn4xx(res, 'listPullRequestComments');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listPullRequestComments(${owner}/${repo}#${pull_number})` }
  );
}

function normalizeLogin(s) {
  return typeof s === 'string' ? s.trim().toLowerCase() : '';
}

// 约定:机器账号 login 含 "bot" 子串(社区惯例),大小写不敏感。
function isBot(login) {
  return /bot/i.test(login || '');
}

function afterCursor(createdAt, since) {
  if (!since) return true;
  // 严格大于 — 同时刻评论上一轮已收过。
  return new Date(createdAt).getTime() > new Date(since).getTime();
}

function formatComment(c) {
  const author = c.login || c.user_login || '(unknown)';
  const when = c.created_at || '';
  const body = (c.body || '').trim();
  if (c.type === 'inline') {
    const loc = c.path ? `\`${c.path}${c.position ? `:${c.position}` : ''}\`` : '(inline)';
    return `- **@${author}** on ${loc} · ${when}\n${body.split('\n').map((l) => `  > ${l}`).join('\n')}`;
  }
  return `- **@${author}** · ${when}\n${body.split('\n').map((l) => `  > ${l}`).join('\n')}`;
}

// 给 GH 协调 issue / atomgit PR 等人面向渠道用。agent 喂 formatMarkdown(带引导段)。
function formatCommentList(comments) {
  if (comments.length === 0) return '';
  const inline = comments.filter((c) => c.type === 'inline');
  const general = comments.filter((c) => c.type === 'general');
  const sections = [];
  if (general.length > 0) {
    sections.push(`**💬 一般评论 (${general.length} 条)**`);
    sections.push('');
    for (const c of general) sections.push(formatComment(c));
    sections.push('');
  }
  if (inline.length > 0) {
    sections.push(`**🔍 行内评审 (${inline.length} 条)**`);
    sections.push('');
    for (const c of inline) sections.push(formatComment(c));
    sections.push('');
  }
  return sections.join('\n');
}

function formatMarkdown(comments) {
  if (comments.length === 0) return '';
  const preamble = [
    '## 维护者 PR 评审反馈',
    '',
    '> 以下是 AtomGit PR 上维护者留下的、尚未处理的评审意见。请**逐条针对反馈精准修复源代码**,',
    '> **不要**重新发挥;不要绕过评审意见。修完后所有改动会被推回同一 PR 分支。',
    '',
  ].join('\n');
  return preamble + '\n' + formatCommentList(comments);
}

// since=ISO8601 cursor,过滤 created_at <= since。bot login 已自动过滤,ignoreLogins 是额外白名单。
export async function fetchPullRequestReviewFeedback({
  owner,
  repo,
  pull_number,
  since = null,
  ignoreLogins = [],
  token,
}) {
  if (!owner || !repo || !pull_number) {
    throw new Error('fetchPullRequestReviewFeedback: owner/repo/pull_number required');
  }
  const ignore = new Set((ignoreLogins || []).map(normalizeLogin).filter(Boolean));

  const rawComments = await fetchAllPullRequestComments({ owner, repo, pull_number, token });

  // 含 path → inline,否则 general。
  function normalize(raw) {
    return raw
      .map((c) => {
        const login =
          (c.user && (c.user.login || c.user.username)) ||
          c.login ||
          c.username ||
          '';
        const isInline = !!(c.path && String(c.path).trim());
        return {
          id: c.id,
          type: isInline ? 'inline' : 'general',
          login,
          body: c.body || '',
          created_at: c.created_at || c.updated_at || '',
          path: isInline ? c.path : undefined,
          position: isInline ? c.position ?? c.line ?? null : undefined,
        };
      })
      .filter((c) => c.body.trim().length > 0);
  }

  const allRaw = normalize(rawComments);
  const filteredBefore = allRaw.length;

  const kept = allRaw.filter((c) => {
    if (isBot(c.login)) return false;
    if (ignore.has(normalizeLogin(c.login))) return false;
    if (!afterCursor(c.created_at, since)) return false;
    return true;
  });

  kept.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

  const latest =
    kept.length > 0 ? kept[kept.length - 1].created_at : null;

  return {
    comments: kept,
    markdown: formatMarkdown(kept),
    markdown_slim: formatCommentList(kept),
    latest_created_at: latest,
    counts: {
      inline: kept.filter((c) => c.type === 'inline').length,
      general: kept.filter((c) => c.type === 'general').length,
      total: kept.length,
      filtered_before: filteredBefore,
    },
  };
}
