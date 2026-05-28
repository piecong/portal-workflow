// AtomGit / gitcode.com REST API (v5) 客户端
// 复用 geo-fix scripts/lib/atomgit-api.js,本仓增加 closeIssue / addLabels / removeLabels
//
// 实测 api.atomgit.com 与 api.gitcode.com 同源 (返回 url 字段会切换域名,数据一致),
// 本仓默认走 api.atomgit.com,可通过 ATOMGIT_API_BASE 覆盖。
import axios from 'axios';

const BASE = process.env.ATOMGIT_API_BASE || 'https://api.atomgit.com';
const API_PREFIX = '/api/v5';

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] atomgit-api ${msg}`);
}

// AtomGit web 入口规范是 `/pull/<N>`(单数)。但 REST API 返回的 html_url 偶尔是
// `/merge_requests/<N>`(legacy),并且 stage 6 之前的兜底拼接用过 `/pulls/<N>`(复数)。
// 三种形式都和真实可点 URL 不一致 → 统一归一化成 `/pull/<N>`。
// REST API 路径仍是复数 `/pulls/<N>`,不在这归一(那是 API,不是 web URL)。
export function atomgitPrWebUrl({ owner, repo, number }) {
  return `https://atomgit.com/${owner}/${repo}/pull/${number}`;
}

function client() {
  const token = process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('ATOMGIT_TOKEN not set');
  return axios.create({
    baseURL: BASE,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'portal-workflow',
    },
    timeout: 30000,
    validateStatus: (s) => s < 500,
  });
}

// 评论专用 client:所有写到 atomgit 上游(issue / PR)的评论统一署名 w-robot,
// 不要署名管理员账号(ATOMGIT_TOKEN)。管理员账号是流水线运维身份(建 PR / 改 label /
// 合 PR 都用它),把它当成评论作者会让上游用户误以为是"某个真人维护者亲自回复",
// 也跟 commit author(w-robot,GIT_AUTHOR_NAME/EMAIL 配的)不一致,看 PR 时间线
// 会出现 commit 是 w-robot、评论是管理员的割裂感。
//
// 策略:ATOMGIT_ROBOT_TOKEN 存在 → 用它(w-robot);否则 fallback ATOMGIT_TOKEN
// (旧环境 / 本地脚本 / 没配机器人账号的下游 portal 仍能跑,只是评论署名变成管理员)。
// 适用范围:addIssueComment / addPullRequestComment 这两个写评论的函数,其它
// (createPullRequest / updatePullRequest / closeIssue / addLabels …)仍走 admin
// ATOMGIT_TOKEN,因为这些是仓库状态变更,机器人账号通常没权限。
// 历史背景:ADR-0029 原本要求在每个调用点做 scoped swap,代码到处是 try/finally
// 还原 env;现在把策略下沉到 lib 层,调用点不需要任何 swap 样板。
function commentClient() {
  const token = process.env.ATOMGIT_ROBOT_TOKEN || process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('ATOMGIT_ROBOT_TOKEN / ATOMGIT_TOKEN not set');
  return axios.create({
    baseURL: BASE,
    headers: {
      Authorization: `Bearer ${token}`,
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
      if (err.nonRetryable) {
        log(`⏹ ${label} nonRetryable: ${err.message}`);
        throw err;
      }
      const status = err.response?.status;
      // AtomGit 反人类:限流时 HTTP status=400,真实 429 藏在 body.error_code 里
      // (rejectOn4xx 已把 error_code 挂到 err.atomgitErrorCode 上)
      const is429 = status === 429 || err.atomgitErrorCode === 429;
      const retryable = !status || status >= 500 || is429;
      if (!retryable || i === max - 1) {
        log(`❌ ${label} failed (attempt ${i + 1}/${max}, status=${status || 'network'}${is429 ? ',429' : ''}): ${err.message}`);
        throw err;
      }
      // 429 用线性长退避(AtomGit 限额 50/min,1-2s 指数退避完全无用,要跨过 60s 窗口);
      // 其余 5xx / 网络错走原指数退避
      const delay = is429 ? 30000 * (i + 1) : baseDelayMs * Math.pow(2, i);
      log(`⚠ ${label} attempt ${i + 1}/${max} failed (${status || 'network'}${is429 ? ',429' : ''}), retry in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function rejectOn4xx(res, label) {
  if (res.status >= 300) {
    const e = new Error(`${label} failed: ${res.status} ${JSON.stringify(res.data).slice(0, 500)}`);
    e.response = res;
    // AtomGit 限流编码塞在 body.error_code(HTTP 状态可能是 400),exposed 给 retry 判断
    if (res.data && typeof res.data === 'object' && Number(res.data.error_code) === 429) {
      e.atomgitErrorCode = 429;
    }
    throw e;
  }
}

export async function getRepo({ owner, repo }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}`);
      rejectOn4xx(res, 'getRepo');
      return res.data;
    },
    { label: `getRepo(${owner}/${repo})` }
  );
}

export async function createIssue({ owner, repo, title, body, labels }) {
  const payload = { repo, title, body };
  if (labels && labels.length) payload.labels = Array.isArray(labels) ? labels.join(',') : labels;
  return retry(
    async () => {
      const res = await client().post(`${API_PREFIX}/repos/${owner}/issues`, payload);
      rejectOn4xx(res, 'createIssue');
      return res.data;
    },
    { label: `createIssue(${owner}/${repo})` }
  );
}

export async function updateIssue({ owner, repo, issue_number, title, body, labels, state }) {
  const payload = {};
  if (title !== undefined) payload.title = title;
  if (body !== undefined) payload.body = body;
  if (labels !== undefined) payload.labels = Array.isArray(labels) ? labels.join(',') : labels;
  if (state !== undefined) payload.state = state;
  if (Object.keys(payload).length === 0) throw new Error('updateIssue: nothing to update');
  return retry(
    async () => {
      const res = await client().patch(`${API_PREFIX}/repos/${owner}/${repo}/issues/${issue_number}`, payload);
      rejectOn4xx(res, 'updateIssue');
      return res.data;
    },
    { label: `updateIssue(${owner}/${repo}#${issue_number})` }
  );
}

export async function findIssueByTitlePrefix({ owner, repo, prefix, state = 'all' }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/issues`, {
        params: { state, per_page: 100 },
      });
      rejectOn4xx(res, 'listIssues');
      const list = Array.isArray(res.data) ? res.data : [];
      return list.find((i) => typeof i.title === 'string' && i.title.startsWith(prefix)) || null;
    },
    { label: `findIssueByTitlePrefix(${owner}/${repo})` }
  );
}

// AtomGit issue 列表。labels 可选 — 服务端过滤,但对照 listPullRequests 的 head 兜底经验,
// 我们再客户端按 label name 包含再过一遍,避免服务端过滤失灵导致 N+1 假阴性。
// 返回的 issue 对象 .labels 是 [{ name, color, ... }] 或 string[](实测两种都见过,做兼容)。
export async function listIssues({ owner, repo, state = 'open', labels, per_page = 100 }) {
  const params = { state, per_page };
  if (labels) params.labels = labels;
  const list = await retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/issues`, { params });
      rejectOn4xx(res, 'listIssues');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listIssues(${owner}/${repo} state=${state}${labels ? ` labels=${labels}` : ''})` }
  );
  // atomgit 偶发返回 PR 混在 issue 列表里 — 过滤掉
  const issuesOnly = list.filter((i) => !i.pull_request);
  if (!labels) return issuesOnly;
  const want = new Set(String(labels).split(',').map((s) => s.trim()).filter(Boolean));
  return issuesOnly.filter((i) => {
    const names = (i.labels || []).map((l) => (typeof l === 'string' ? l : l && l.name)).filter(Boolean);
    return names.some((n) => want.has(n));
  });
}

export async function listIssueComments({ owner, repo, issue_number, per_page = 100 }) {
  return retry(
    async () => {
      const res = await client().get(
        `${API_PREFIX}/repos/${owner}/${repo}/issues/${issue_number}/comments`,
        { params: { per_page } }
      );
      rejectOn4xx(res, 'listIssueComments');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listIssueComments(${owner}/${repo}#${issue_number})` }
  );
}

export async function addIssueComment({ owner, repo, issue_number, body }) {
  return retry(
    async () => {
      // commentClient:署名 w-robot(ATOMGIT_ROBOT_TOKEN)而非管理员账号,见 commentClient 注释
      const res = await commentClient().post(
        `${API_PREFIX}/repos/${owner}/${repo}/issues/${issue_number}/comments`,
        { body }
      );
      rejectOn4xx(res, 'addIssueComment');
      return res.data;
    },
    { label: `addIssueComment(${owner}/${repo}#${issue_number})` }
  );
}

// PR 级评论(general PR comment,非行内)— 走 pulls 命名空间,不要混到 issues 命名空间。
// 背景: atomgit/gitcode 的 issue 和 PR **不共享编号空间**,`POST /issues/N/comments`
// 写到的是 issue #N(可能完全无关),不是 PR #N — 之前 preview-deploy / stage 07
// 误用 addIssueComment(issue_number=PR_NUM) 导致评论错落到同号 issue 上(gzbang/vue-test#2 案)。
// 不传 path/position = general 评论(挂在 PR Conversation 顶层),传了就是 inline。本函数
// 只暴露 general 用法;真要 inline reply 走 atomgit-pr-reviews 那条线。
export async function addPullRequestComment({ owner, repo, pull_number, body }) {
  return retry(
    async () => {
      // commentClient:署名 w-robot(ATOMGIT_ROBOT_TOKEN)而非管理员账号,见 commentClient 注释
      const res = await commentClient().post(
        `${API_PREFIX}/repos/${owner}/${repo}/pulls/${pull_number}/comments`,
        { body }
      );
      rejectOn4xx(res, 'addPullRequestComment');
      return res.data;
    },
    { label: `addPullRequestComment(${owner}/${repo}#${pull_number})` }
  );
}

export class PullRequestAlreadyExistsError extends Error {
  constructor(existingNumber, raw) {
    super(`Another open PR already exists: #${existingNumber}`);
    this.name = 'PullRequestAlreadyExistsError';
    this.existingNumber = existingNumber;
    this.raw = raw;
    this.nonRetryable = true;
  }
}

// close_related_issue: false —— AtomGit PR 资源里有这个字段(默认 true),控制"合并后
// 是否自动关闭已关联的 issue"。本仓 poll-pr-status.yml 4h cron 独占关 issue 职责
// (语义统一、可重试、可观测),不让 atomgit 抢。所有 createPullRequest 调用都显式传 false。
//
// issue: AtomGit PR 创建 body 里有专门的 `issue` 字段,填上游 issue 号后会把 PR 显式
// 关联到该 issue(atomgit web 上"关联 Issue"区域显示),比靠 body 里 markdown 链接
// 更可控。仅当上游 issue 号确实存在(mirror marker 解出来时)传,否则忽略字段。
export async function createPullRequest({ owner, repo, title, body, head, base, issue }) {
  return retry(
    async () => {
      const payload = {
        title,
        body,
        head,
        base,
        close_related_issue: false,
      };
      if (issue !== undefined && issue !== null) payload.issue = issue;
      const res = await client().post(`${API_PREFIX}/repos/${owner}/${repo}/pulls`, payload);
      if (res.status >= 300) {
        const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
        const m = raw.match(/already exists[^!]*!(\d+)/);
        if (m) throw new PullRequestAlreadyExistsError(Number(m[1]), raw);
        rejectOn4xx(res, 'createPullRequest');
      }
      return res.data;
    },
    { label: `createPullRequest(${owner}/${repo})` }
  );
}

export async function updatePullRequest({ owner, repo, number, title, body, issue }) {
  const payload = {};
  if (title !== undefined) payload.title = title;
  if (body !== undefined) payload.body = body;
  if (issue !== undefined && issue !== null) payload.issue = issue;
  if (Object.keys(payload).length === 0) return null;
  // 同 createPullRequest:update 也强制把"合并后关 issue"关掉,避免 atomgit
  // 在 PATCH 时把字段重置回默认 true。
  payload.close_related_issue = false;
  return retry(
    async () => {
      const res = await client().patch(`${API_PREFIX}/repos/${owner}/${repo}/pulls/${number}`, payload);
      rejectOn4xx(res, 'updatePullRequest');
      return res.data;
    },
    { label: `updatePullRequest(${owner}/${repo}#${number})` }
  );
}

export async function closePullRequest({ owner, repo, number }) {
  return retry(
    async () => {
      const res = await client().patch(`${API_PREFIX}/repos/${owner}/${repo}/pulls/${number}`, {
        state: 'closed',
      });
      rejectOn4xx(res, 'closePullRequest');
      return res.data;
    },
    { label: `closePullRequest(${owner}/${repo}#${number})` }
  );
}

export async function getPullRequest({ owner, repo, number }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/pulls/${number}`);
      rejectOn4xx(res, 'getPullRequest');
      return res.data;
    },
    { label: `getPullRequest(${owner}/${repo}#${number})` }
  );
}

// AtomGit head 过滤偶发失灵,客户端再筛一遍。`owner:branch` 风格只取 branch 部分。
export async function listPullRequests({ owner, repo, head, state = 'open' }) {
  const params = { state, per_page: 100 };
  const branch = head && head.includes(':') ? head.split(':').slice(1).join(':') : head;
  if (branch) params.head = branch;
  const list = await retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/pulls`, { params });
      rejectOn4xx(res, 'listPullRequests');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listPullRequests(${owner}/${repo})` }
  );
  if (!branch) return list;
  return list.filter((pr) => (pr.head && pr.head.ref) === branch);
}

export async function getRef({ owner, repo, ref }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/git/refs/${ref}`);
      if (res.status === 404) return null;
      rejectOn4xx(res, 'getRef');
      return res.data;
    },
    { label: `getRef(${owner}/${repo}@${ref})` }
  );
}

export async function getBranch({ owner, repo, branch }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/branches/${branch}`);
      if (res.status === 404) return null;
      rejectOn4xx(res, 'getBranch');
      return res.data;
    },
    { label: `getBranch(${owner}/${repo}@${branch})` }
  );
}
