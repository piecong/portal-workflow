import axios from 'axios';

const BASE = process.env.ATOMGIT_API_BASE || 'https://api.atomgit.com';
const API_PREFIX = '/api/v5';

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] atomgit-api ${msg}`);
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
      'User-Agent': 'geo-fix-workflow',
    },
    timeout: 30000,
    validateStatus: (s) => s < 500,
  });
}

// ADR-0032:accepter 专用 client,fork/push/PR 用。
function accepterClient() {
  const token = process.env.ATOMGIT_ACCEPTER_TOKEN;
  if (!token) throw new Error('ATOMGIT_ACCEPTER_TOKEN not set');
  return axios.create({
    baseURL: BASE,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'geo-fix-workflow',
    },
    timeout: 30000,
    validateStatus: (s) => s < 500,
  });
}

// 评论用 ROBOT_TOKEN 署名 w-robot 跟 commit author 对齐,fallback ATOMGIT_TOKEN(老环境)。
// 跟 self-service 侧 commentClient 对齐,详见 ADR-0029。
function commentClient() {
  const token = process.env.ATOMGIT_ROBOT_TOKEN || process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('ATOMGIT_ROBOT_TOKEN / ATOMGIT_TOKEN not set');
  return axios.create({
    baseURL: BASE,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'geo-fix-workflow',
    },
    timeout: 30000,
    validateStatus: (s) => s < 500,
  });
}

// AtomGit 限流时 HTTP=400,真 429 在 body.error_code(rejectOn4xx 已挂到 err 上)。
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
      const is429 = status === 429 || err.atomgitErrorCode === 429;
      const retryable = !status || status >= 500 || is429;
      if (!retryable || i === max - 1) {
        log(`❌ ${label} failed (attempt ${i + 1}/${max}, status=${status || 'network'}${is429 ? ',429' : ''}): ${err.message}`);
        throw err;
      }
      // 429 走线性长退避跨过 60s 窗口(AtomGit 限额 50/min)。
      const delay = is429 ? 30000 * (i + 1) : baseDelayMs * Math.pow(2, i);
      log(`⚠ ${label} attempt ${i + 1}/${max} failed (${status || 'network'}${is429 ? ',429' : ''}), retry in ${delay}ms: ${err.message.slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function rejectOn4xx(res, label) {
  if (res.status >= 300) {
    const e = new Error(`${label} failed: ${res.status} ${JSON.stringify(res.data).slice(0, 500)}`);
    e.response = res;
    if (res.data && typeof res.data === 'object' && Number(res.data.error_code) === 429) {
      e.atomgitErrorCode = 429;
    }
    throw e;
  }
}

export async function getIssue({ owner, repo, issue_number }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/issues/${issue_number}`);
      rejectOn4xx(res, 'getIssue');
      return res.data;
    },
    { label: `getIssue(${owner}/${repo}#${issue_number})` }
  );
}

// owner-scoped 路径:repo 在 body 里。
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

// PATCH 走 repo-scoped 路径(create 是 owner-scoped),字段名是 `body` 而非 `description`。
export async function updateIssue({ owner, repo, issue_number, title, body, labels }) {
  const payload = {};
  if (title !== undefined) payload.title = title;
  if (body !== undefined) payload.body = body;
  if (labels !== undefined) payload.labels = Array.isArray(labels) ? labels.join(',') : labels;
  if (Object.keys(payload).length === 0) throw new Error('updateIssue: at least one of title/body/labels required');
  return retry(
    async () => {
      const res = await client().patch(`${API_PREFIX}/repos/${owner}/${repo}/issues/${issue_number}`, payload);
      rejectOn4xx(res, 'updateIssue');
      return res.data;
    },
    { label: `updateIssue(${owner}/${repo}#${issue_number})` }
  );
}

export async function listIssues({ owner, repo, state = 'open' }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/issues`, {
        params: { state, per_page: 100 },
      });
      rejectOn4xx(res, 'listIssues');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listIssues(${owner}/${repo})` }
  );
}

export async function listIssueComments({ owner, repo, issue_number }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/issues/${issue_number}/comments`, {
        params: { per_page: 100 },
      });
      rejectOn4xx(res, 'listIssueComments');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listIssueComments(${owner}/${repo}#${issue_number})` }
  );
}

export async function findIssueByTitlePrefix({ owner, repo, prefix, state = 'all' }) {
  const list = await listIssues({ owner, repo, state });
  return list.find((i) => typeof i.title === 'string' && i.title.startsWith(prefix)) || null;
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

// AtomGit "already exists" 错误里带 `!NNNN` 的 MR 号,解出给上层 fallback update。
export class PullRequestAlreadyExistsError extends Error {
  constructor(existingNumber, raw) {
    super(`Another open PR already exists: #${existingNumber}`);
    this.name = 'PullRequestAlreadyExistsError';
    this.existingNumber = existingNumber;
    this.raw = raw;
    this.nonRetryable = true;
  }
}

// close_related_issue: true — PR merge 时 atomgit 自动关关联 issue,不需要 admin token 权限。
// issue: 上游 issue 号会显式关联到 atomgit web 的"关联 Issue"区,比 body markdown 链接更可控。
// ADR-0032:跨 fork PR 必须用 accepter token 创建。
// 跨仓 PR 参数(head + fork_path 必填):
//   head: username:branch(如 piecong:feature/issue-2) — 跨仓时必须是 username:branch 格式。
//   forkPath: owner/repo(如 piecong/vue-test-workflow) — 指定 fork 仓库路径,跨仓必填。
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

// atomgit head 过滤偶发失灵 → 客户端再筛一遍。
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

export async function ensureFork({ upstreamOwner, upstreamRepo, accepter, forkSuffix = '-workflow' }) {
  const forkRepo = `${upstreamRepo}${forkSuffix}`;
  const c = accepterClient();
  const res = await c.get(`${API_PREFIX}/repos/${accepter}/${forkRepo}`);
  if (res.status < 300) {
    log(`fork ${accepter}/${forkRepo} 已存在`);
    return { owner: accepter, repo: forkRepo, created: false };
  }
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
  const maxWaitMs = 60_000;
  const intervalMs = 5_000;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const check = await c.get(`${API_PREFIX}/repos/${accepter}/${forkRepo}`);
    if (check.status < 300) {
      log(`fork ${accepter}/${forkRepo} 已就绪`);
      return { owner: accepter, repo: forkRepo, created: true };
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`fork ${accepter}/${forkRepo} 创建后 ${maxWaitMs / 1000}s 仍未就绪`);
}

export function resolveAccepterToken({ acceptedBy }) {
  const raw = process.env.ATOMGIT_USER_TOKENS;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const id = acceptedBy?.toLowerCase();
      const hit = parsed.find(e => e.atomgit_id?.toLowerCase() === id);
      if (!hit) return null;
      return { accepter: hit.atomgit_id, token: hit.atomgit_token, email: hit.atomgit_email || null };
    }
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

export async function listPullRequestComments({ owner, repo, pull_number }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/pulls/${pull_number}/comments`, {
        params: { per_page: 100 },
      });
      rejectOn4xx(res, 'listPullRequestComments');
      return Array.isArray(res.data) ? res.data : [];
    },
    { label: `listPullRequestComments(${owner}/${repo}#${pull_number})` }
  );
}

export async function getPullRequestComment({ owner, repo, comment_id }) {
  return retry(
    async () => {
      const res = await client().get(`${API_PREFIX}/repos/${owner}/${repo}/pulls/comments/${comment_id}`);
      rejectOn4xx(res, 'getPullRequestComment');
      return res.data;
    },
    { label: `getPullRequestComment(${owner}/${repo}#${comment_id})` }
  );
}
