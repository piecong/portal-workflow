// AtomGit / gitcode.com REST API (v5) 客户端。
// api.atomgit.com 与 api.gitcode.com 同源(返回的 url 字段会切换域名,数据一致),
// 默认走 atomgit,ATOMGIT_API_BASE 可覆盖。
import axios from 'axios';

const BASE = process.env.ATOMGIT_API_BASE || 'https://api.atomgit.com';
const API_PREFIX = '/api/v5';

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] atomgit-api ${msg}`);
}

// AtomGit web 入口是单数 `/pull/<N>`;API 返回的 html_url 偶尔是 legacy `/merge_requests/<N>`
// 或复数 `/pulls/<N>`,统一归一化成单数。REST 路径仍走 `/pulls/<N>` 不动。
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

// accepter 专用 client:fork/push/PR 走 /accept 评论者的 token,归属链统一。
// ATOMGIT_ACCEPTER_TOKEN 由 mirror dispatch 注入(从 ATOMGIT_USER_TOKENS JSON 解出)。
function accepterClient() {
  const token = process.env.ATOMGIT_ACCEPTER_TOKEN;
  if (!token) throw new Error('ATOMGIT_ACCEPTER_TOKEN not set — 需在 ATOMGIT_USER_TOKENS 中配置 accepter 的 token');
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

// 评论专用 client:署名 w-robot 而不是 admin,跟 commit author 对齐,
// 避免上游看到 "commit 是 w-robot、评论是 admin" 的割裂感。
// ROBOT_TOKEN 缺失时 fallback admin(本地脚本 / 老环境兜底)。
// 只用于写评论 — 仓库状态变更(createPullRequest / addLabels 等)仍走 admin,
// 机器人账号通常没权限。详见 ADR-0029。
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
      // AtomGit 限流时 HTTP=400,真 429 在 body.error_code(rejectOn4xx 已挂到 err 上)。
      const is429 = status === 429 || err.atomgitErrorCode === 429;
      const retryable = !status || status >= 500 || is429;
      if (!retryable || i === max - 1) {
        log(`❌ ${label} failed (attempt ${i + 1}/${max}, status=${status || 'network'}${is429 ? ',429' : ''}): ${err.message}`);
        throw err;
      }
      // 429 用线性长退避跨过 60s 窗口(AtomGit 限额 50/min,指数退避无用);其余走指数。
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

// labels 走服务端过滤后再客户端二次筛 — 服务端偶发失灵会造成假阴性(参见 listPullRequests)。
// .labels 字段既可能是 [{name, ...}] 也可能是 string[],做兼容。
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

// 用 admin token 评论 — 给斜杠命令(如 /close)用,社区机器人通常过滤 bot 账号。
export async function addIssueCommentAsAdmin({ owner, repo, issue_number, body }) {
  return retry(
    async () => {
      const res = await client().post(
        `${API_PREFIX}/repos/${owner}/${repo}/issues/${issue_number}/comments`,
        { body }
      );
      rejectOn4xx(res, 'addIssueCommentAsAdmin');
      return res.data;
    },
    { label: `addIssueCommentAsAdmin(${owner}/${repo}#${issue_number})` }
  );
}

// PR 评论列表。同样走 pulls 命名空间,跟 addPullRequestComment 对称。
export async function listPullRequestComments({ owner, repo, pull_number, per_page = 100 }) {
  return retry(
    async () => {
      const res = await client().get(
        `${API_PREFIX}/repos/${owner}/${repo}/pulls/${pull_number}/comments`,
        { params: { per_page } }
      );
      rejectOn4xx(res, 'listPullRequestComments');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listPullRequestComments(${owner}/${repo}#${pull_number})` }
  );
}

// PR 级评论必须走 pulls 命名空间。atomgit 的 issue 和 PR 不共享编号空间,
// POST /issues/N/comments 会落到 issue #N(可能完全无关)— 已踩坑:gzbang/vue-test#2 案。
// 本函数只暴露 general 评论(挂 PR Conversation 顶层);inline reply 走 atomgit-pr-reviews。
export async function addPullRequestComment({ owner, repo, pull_number, body }) {
  return retry(
    async () => {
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

// ADR-0032:跨 fork PR 必须用 accepter token 创建 — admin token 只能从 owner repo 分支提 PR。
// accepterToken=true 时走 accepterClient(),否则走 admin client()。
// 跨仓 PR 参数(head + fork_path 必填):
//   head: username:branch(如 piecong:feature/issue-2) — 跨仓时必须是 username:branch 格式,裸分支名 AtomGit 只在上游找返回 404。
//   forkPath: owner/repo(如 piecong/vue-test-workflow) — 指定 fork 仓库路径,跨仓 PR 必填。
export async function createPullRequest({ owner, repo, title, body, head, base, issue, accepterToken = false, forkPath }) {
  const c = accepterToken ? accepterClient() : client();
  return retry(
    async () => {
      const payload = {
        title,
        body,
        head,
        base,
        close_related_issue: true,
      };
      if (issue !== undefined && issue !== null) payload.issue = issue;
      if (forkPath) payload.fork_path = forkPath;
      const res = await c.post(`${API_PREFIX}/repos/${owner}/${repo}/pulls`, payload);
      if (res.status >= 300) {
        const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
        const m = raw.match(/already exists[^!]*!(\d+)/);
        if (m) throw new PullRequestAlreadyExistsError(Number(m[1]), raw);
        rejectOn4xx(res, 'createPullRequest');
      }
      return res.data;
    },
    { label: `createPullRequest(${owner}/${repo}, head=${head}${forkPath ? `, fork_path=${forkPath}` : ''})` }
  );
}

export async function updatePullRequest({ owner, repo, number, title, body, issue, accepterToken = false }) {
  const c = accepterToken ? accepterClient() : client();
  const payload = {};
  if (title !== undefined) payload.title = title;
  if (body !== undefined) payload.body = body;
  if (issue !== undefined && issue !== null) payload.issue = issue;
  if (Object.keys(payload).length === 0) return null;
  payload.close_related_issue = true;
  return retry(
    async () => {
      const res = await c.patch(`${API_PREFIX}/repos/${owner}/${repo}/pulls/${number}`, payload);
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

// AtomGit head 过滤偶发失灵,客户端再筛一遍。
// head 参数:username:branch(跨仓 PR)或裸 branch(本仓 PR)。
// API query 只传裸 branch;客户端按 head.ref 过滤 branch,再按 head.repo.full_name 过滤 fork 仓库。
export async function listPullRequests({ owner, repo, head, state = 'open', accepterToken = false, forkPath }) {
  const c = accepterToken ? accepterClient() : client();
  const params = { state, per_page: 100 };
  const branch = head && head.includes(':') ? head.split(':').slice(1).join(':') : head;
  if (branch) params.head = branch;
  const list = await retry(
    async () => {
      const res = await c.get(`${API_PREFIX}/repos/${owner}/${repo}/pulls`, { params });
      rejectOn4xx(res, 'listPullRequests');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listPullRequests(${owner}/${repo})` }
  );
  if (!branch) return list;
  return list.filter((pr) => {
    if ((pr.head && pr.head.ref) !== branch) return false;
    if (forkPath && pr.head && pr.head.repo && pr.head.repo.full_name) {
      return pr.head.repo.full_name === forkPath;
    }
    return true;
  });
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

// ADR-0032:accepter 即提交者 — fork 上游仓到 accepter 账号下,fork 名 = repo + '-workflow'。
// 返回 { owner: forkOwner, repo: forkRepo, created: bool }。
export async function ensureFork({ upstreamOwner, upstreamRepo, accepter, forkSuffix = '-workflow' }) {
  const forkRepo = `${upstreamRepo}${forkSuffix}`;
  const c = accepterClient();
  const res = await c.get(`${API_PREFIX}/repos/${accepter}/${forkRepo}`);
  if (res.status < 300) {
    log(`fork ${accepter}/${forkRepo} 已存在`);
    return { owner: accepter, repo: forkRepo, created: false };
  }
  // AtomGit 对"仓库不存在"可能返回 404 或 400(Project not found),都视为不存在 → 走创建。
  if (res.status !== 404 && res.status !== 400) {
    rejectOn4xx(res, 'ensureFork-check');
  }
  log(`创建 fork ${accepter}/${forkRepo} ← ${upstreamOwner}/${upstreamRepo}`);
  const forkRes = await retry(
    async () => {
      const r = await c.post(`${API_PREFIX}/repos/${upstreamOwner}/${upstreamRepo}/forks`, { name: forkRepo });
      rejectOn4xx(r, 'ensureFork-create');
      return r.data;
    },
    { label: `ensureFork-create(${upstreamOwner}/${upstreamRepo} → ${accepter}/${forkRepo})` }
  );
  // fork 创建后 AtomGit 可能需数秒就绪,轮询确认。
  const maxWaitMs = 60_000;
  const intervalMs = 5_000;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const check = await c.get(`${API_PREFIX}/repos/${accepter}/${forkRepo}`);
    if (check.status < 300) {
      log(`fork ${accepter}/${forkRepo} 已就绪`);
      return { owner: accepter, repo: forkRepo, created: true };
    }
    log(`fork 未就绪,${intervalMs}ms 后重试...`);
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`fork ${accepter}/${forkRepo} 创建后 ${maxWaitMs / 1000}s 仍未就绪`);
}

// 从 ATOMGIT_USER_TOKENS JSON 中按 accepter atomgit_id 解出 token + email。
// 格式 1(旧): { "gzbang": "ghp_xxx" }
// 格式 2(新): [{"atomgit_id":"gzbang","atomgit_email":"gzbang@x.com","atomgit_token":"ghp_xxx"}]
// 返回 { accepter: atomgit_id, token, email } 或 null。
export function resolveAccepterToken({ acceptedBy }) {
  const raw = process.env.ATOMGIT_USER_TOKENS;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    // format 2: array of objects
    if (Array.isArray(parsed)) {
      const id = acceptedBy?.toLowerCase();
      const hit = parsed.find(e => e.atomgit_id?.toLowerCase() === id);
      if (!hit) return null;
      return { accepter: hit.atomgit_id, token: hit.atomgit_token, email: hit.atomgit_email || null };
    }
    // format 1: plain map
    if (typeof parsed === 'object') {
      const id = acceptedBy?.toLowerCase();
      const originalId = Object.keys(parsed).find(k => k.toLowerCase() === id) || acceptedBy;
      const val = parsed[originalId] || parsed[id] || parsed[acceptedBy];
      if (!val) return null;
      if (typeof val === 'string') {
        return { accepter: originalId, token: val, email: null };
      }
      if (typeof val === 'object' && val.token) {
        return { accepter: originalId, token: val.token, email: val.email || null };
      }
    }
    return null;
  } catch {
    return null;
  }
}
