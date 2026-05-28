// AtomGit PR review-feedback 抓取 + 过滤 + 格式化(self-service / geo-fix 共用)
//
// 维护者在 atomgit PR 上留下行内评审 + 一般评论后,在 GH 协调 issue 评论 `/incorporate-review`,
// workflow 调用本模块拉这些 PR 评论(扣掉 bot 自身 + 上一轮已处理),格式化成 markdown
// 喂给 developer / geo-developer 的 `previous_review_feedback` 字段。
//
// AtomGit PR 评论统一走 **单一端点**:
//   GET /api/v5/repos/{owner}/{repo}/pulls/{n}/comments
// 返回**行内评审 + 一般评论混在一起**,按是否带 `path`/`position` 字段区分:
//   - 含 path → 行内评审  - 不含 path → 一般评论(对应 POST 不带 path/position 创建的 general PR comment)
// 注意:**不要**用 `/issues/{n}/comments`! atomgit 的 issue 和 PR 编号不共享空间
// (与 GitHub 把 PR 当 issue 不同),那个端点会拿到同号 issue 的评论 / 404(ADR-0029)。
// 历史 bug:本模块原来按 GitHub 直觉,以为 `/pulls/.../comments` 只返回行内,另起一个
// `/issues/.../comments` 拿一般评论 — 拉 openeuler/openEuler-portal#3106 时 400(Issue
// Not Found),整个 /incorporate-review 链路爆掉。修正:只查 /pulls 端点,客户端按 path 拆分。
//
// 公共契约(不要改):
//   - cursor 用 ISO8601 字符串(state.last_incorporated_review_at);严格过滤 created_at <= cursor
//   - ignoreLogins 大小写不敏感
//   - 返回 latest_created_at 给 caller 写回 state — 没有新评论时为 null
import axios from 'axios';

const BASE = process.env.ATOMGIT_API_BASE || 'https://api.atomgit.com';
const API_PREFIX = '/api/v5';

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] atomgit-pr-reviews ${msg}`);
}

function client(token) {
  const t = token || process.env.ATOMGIT_TOKEN;
  if (!t) throw new Error('ATOMGIT_TOKEN not set');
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

// atomgit PR 一切评论(行内 + 一般)统一走 /pulls/{n}/comments,客户端按 path 拆分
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

// bot 评论一律不喂给 developer agent — 开源社区 PR 上常有大量 CI / lint / coverage / cla
// 等机器回复(openeuler-ci-bot / github-actions[bot] / sonarcloud[bot] / dependabot ...),
// 这些不是维护者评审意见,喂回去只会污染 previous_review_feedback,让 dev agent 误以为
// 要"修 bot 抱怨"。约定:**机器账号的 login 一定含 "bot" 子串**(社区惯例)。
// 大小写不敏感;额外白名单(ignoreLogins)叠加生效。
function isBot(login) {
  return /bot/i.test(login || '');
}

function afterCursor(createdAt, since) {
  if (!since) return true;
  // 严格大于 — 同一时刻的评论上一轮已经收过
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

// 纯评论清单(无 prompt-style 引导段),给 GH 协调 issue / atomgit PR 等
// 人面向的渠道用。dev agent 的 previous_review_feedback 用 formatMarkdown(带引导段)。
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

/**
 * 抓取 + 过滤 + 格式化 AtomGit PR 上的维护者评审反馈。
 *
 * @param {Object} params
 * @param {string} params.owner            atomgit repo owner
 * @param {string} params.repo             atomgit repo name
 * @param {number} params.pull_number      atomgit PR 号
 * @param {string} [params.since]          ISO8601 cursor;只返回 created_at > since 的评论。空 = 全部
 * @param {string[]} [params.ignoreLogins] 额外要过滤掉的 login 列表(大小写不敏感)。
 *   注意:**login 含 "bot" 子串的账号已自动过滤**(社区机器人惯例),无需重复列入;
 *   这个参数只用来过滤非 bot 但仍要忽略的账号(例:提交者自己留的笔记型评论)
 * @param {string} [params.token]          ATOMGIT_TOKEN;不传走 env
 * @returns {Promise<{
 *   comments: Array<{ id: number, type: 'inline'|'general', login: string, body: string,
 *                     created_at: string, path?: string, position?: number }>,
 *   markdown: string,
 *   latest_created_at: string | null,
 *   counts: { inline: number, general: number, total: number, filtered_before: number }
 * }>}
 */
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

  // atomgit `/pulls/{n}/comments` 把行内 + 一般评论混在一起返回 — 按 path 字段拆类型:
  // 含 path → 行内(inline);不含 path 或为空 → 一般评论(general,对应 POST 不带 path 创建的)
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

  // /incorporate-review 命令本身也是 GH 评论 — 不会出现在 atomgit PR 评论里,无需过滤命令文本

  const kept = allRaw.filter((c) => {
    if (isBot(c.login)) return false;
    if (ignore.has(normalizeLogin(c.login))) return false;
    if (!afterCursor(c.created_at, since)) return false;
    return true;
  });

  // 按 created_at 升序,让 developer 按时间顺序读
  kept.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

  const latest =
    kept.length > 0 ? kept[kept.length - 1].created_at : null;

  return {
    comments: kept,
    markdown: formatMarkdown(kept),
    // markdown_slim: 无 prompt-style 引导段,给 GH 协调 issue / atomgit PR 等
    // 人面向的渠道用。dev agent 的 previous_review_feedback 仍用 markdown(带引导)。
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
