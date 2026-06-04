// GitHub REST API 客户端(issue 评论 / label / dispatch)。
// 跨 package 复用 — geo-fix 通过相对路径 import,删/改 export 前 grep 一下。
// 保持 portal-agnostic,不要塞 self-service 业务字段。
import axios from 'axios';

const BASE = process.env.GITHUB_API_BASE || 'https://api.github.com';

function client() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN not set');
  return axios.create({
    baseURL: BASE,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'portal-workflow',
    },
    timeout: 30000,
    validateStatus: (s) => s < 500,
  });
}

function reject4xx(res, label) {
  if (res.status >= 300) {
    const e = new Error(`${label} failed: ${res.status} ${JSON.stringify(res.data).slice(0, 400)}`);
    e.response = res;
    throw e;
  }
}

async function retry(fn, label, max = 3) {
  let lastErr;
  for (let i = 0; i < max; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      if (status && status < 500 && status !== 429) throw err;
      if (i === max - 1) throw err;
      const delay = 1000 * Math.pow(2, i);
      console.error(`[github-api] ${label} retry ${i + 1}/${max} in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

export async function addIssueComment({ owner, repo, issue_number, body }) {
  return retry(async () => {
    const res = await client().post(
      `/repos/${owner}/${repo}/issues/${issue_number}/comments`,
      { body }
    );
    reject4xx(res, 'addIssueComment');
    return res.data;
  }, `addIssueComment(${owner}/${repo}#${issue_number})`);
}

// progress-board 滚动更新用。endpoint 是 /issues/comments/{id},不是 /issues/{n}/comments/{id}。
export async function updateIssueComment({ owner, repo, comment_id, body }) {
  return retry(async () => {
    const res = await client().patch(
      `/repos/${owner}/${repo}/issues/comments/${comment_id}`,
      { body }
    );
    reject4xx(res, 'updateIssueComment');
    return res.data;
  }, `updateIssueComment(${owner}/${repo} comment=${comment_id})`);
}

export async function getIssue({ owner, repo, issue_number }) {
  return retry(async () => {
    const res = await client().get(`/repos/${owner}/${repo}/issues/${issue_number}`);
    reject4xx(res, 'getIssue');
    return res.data;
  }, `getIssue(${owner}/${repo}#${issue_number})`);
}

export async function listIssueComments({ owner, repo, issue_number, per_page = 100 }) {
  return retry(async () => {
    const res = await client().get(
      `/repos/${owner}/${repo}/issues/${issue_number}/comments`,
      { params: { per_page } }
    );
    reject4xx(res, 'listIssueComments');
    return Array.isArray(res.data) ? res.data : [];
  }, `listIssueComments(${owner}/${repo}#${issue_number})`);
}

// 用 labels endpoint,不要用 setLabels — 后者会覆盖整个 label 列表。
export async function addIssueLabels({ owner, repo, issue_number, labels }) {
  return retry(async () => {
    const res = await client().post(
      `/repos/${owner}/${repo}/issues/${issue_number}/labels`,
      { labels: Array.isArray(labels) ? labels : [labels] }
    );
    reject4xx(res, 'addIssueLabels');
    return res.data;
  }, `addIssueLabels(${owner}/${repo}#${issue_number})`);
}

export async function removeIssueLabel({ owner, repo, issue_number, name }) {
  return retry(async () => {
    const res = await client().delete(
      `/repos/${owner}/${repo}/issues/${issue_number}/labels/${encodeURIComponent(name)}`
    );
    if (res.status === 404) return null;
    reject4xx(res, 'removeIssueLabel');
    return res.data;
  }, `removeIssueLabel(${owner}/${repo}#${issue_number} -${name})`);
}

// 状态机切换:删 stage:* 旧标签 + 加新标签。oldStage 已知就传,省一次 getIssue。
export async function setStageLabel({ owner, repo, issue_number, newStage, oldStage }) {
  let oldStageLabels;
  if (oldStage) {
    oldStageLabels = oldStage === newStage ? [] : [oldStage];
  } else {
    const issue = await getIssue({ owner, repo, issue_number });
    oldStageLabels = (issue.labels || [])
      .map((l) => (typeof l === 'string' ? l : l.name))
      .filter((n) => n && n.startsWith('stage:'));
  }
  for (const name of oldStageLabels) {
    if (name === newStage) continue;
    try {
      await removeIssueLabel({ owner, repo, issue_number, name });
    } catch (e) {
      console.error(`(removeLabel ${name} failed, 继续: ${e.message})`);
    }
  }
  if (!oldStageLabels.includes(newStage)) {
    await addIssueLabels({ owner, repo, issue_number, labels: [newStage] });
  }
}

export async function closeIssue({ owner, repo, issue_number, comment }) {
  if (comment) {
    await addIssueComment({ owner, repo, issue_number, body: comment });
  }
  return retry(async () => {
    const res = await client().patch(
      `/repos/${owner}/${repo}/issues/${issue_number}`,
      { state: 'closed' }
    );
    reject4xx(res, 'closeIssue');
    return res.data;
  }, `closeIssue(${owner}/${repo}#${issue_number})`);
}

export async function createIssue({ owner, repo, title, body, labels }) {
  const payload = { title };
  if (body !== undefined) payload.body = body;
  if (labels && labels.length) payload.labels = Array.isArray(labels) ? labels : [labels];
  return retry(async () => {
    const res = await client().post(`/repos/${owner}/${repo}/issues`, payload);
    reject4xx(res, 'createIssue');
    return res.data;
  }, `createIssue(${owner}/${repo})`);
}

export async function listOpenIssuesByLabel({ owner, repo, label }) {
  return retry(async () => {
    const res = await client().get(`/repos/${owner}/${repo}/issues`, {
      params: { state: 'open', labels: label, per_page: 100 },
    });
    reject4xx(res, 'listIssuesByLabel');
    return Array.isArray(res.data) ? res.data.filter((i) => !i.pull_request) : [];
  }, `listIssuesByLabel(${owner}/${repo}/${label})`);
}

export async function dispatchEvent({ owner, repo, event_type, client_payload }) {
  return retry(async () => {
    const res = await client().post(`/repos/${owner}/${repo}/dispatches`, {
      event_type,
      client_payload,
    });
    if (res.status === 204) return true;
    reject4xx(res, 'dispatchEvent');
    return true;
  }, `dispatchEvent(${owner}/${repo}: ${event_type})`);
}

// retrospect 闭环的 workflow-prompt PR 用(本仓 GitHub 侧)。head/base 都是同仓分支名。
// 已存在同 head 的 open PR(GitHub 返回 422)→ 反查并返回既有 PR,调用方据此走 update 路径。
export async function listPullRequests({ owner, repo, head, state = 'open', per_page = 100 }) {
  return retry(async () => {
    // head 过滤要求 `owner:branch` 形式;只传 branch 时 GitHub 会忽略过滤,故客户端再筛一遍。
    const params = { state, per_page };
    if (head) params.head = head.includes(':') ? head : `${owner}:${head}`;
    const res = await client().get(`/repos/${owner}/${repo}/pulls`, { params });
    reject4xx(res, 'listPullRequests');
    const list = Array.isArray(res.data) ? res.data : [];
    const branch = head && head.includes(':') ? head.split(':').slice(1).join(':') : head;
    return branch ? list.filter((pr) => pr.head && pr.head.ref === branch) : list;
  }, `listPullRequests(${owner}/${repo} head=${head || '-'})`);
}

export async function createPullRequest({ owner, repo, title, body, head, base }) {
  return retry(async () => {
    const res = await client().post(`/repos/${owner}/${repo}/pulls`, { title, body, head, base });
    // 422 = 同 head 已有 open PR(或 head 无新 commit)。前者反查返回既有 PR,后者抛错。
    if (res.status === 422) {
      const existing = await listPullRequests({ owner, repo, head, state: 'open' });
      if (existing.length) return { ...existing[0], _alreadyExisted: true };
    }
    reject4xx(res, 'createPullRequest');
    return res.data;
  }, `createPullRequest(${owner}/${repo} ${head}→${base})`);
}

export async function updatePullRequest({ owner, repo, number, title, body }) {
  const payload = {};
  if (title !== undefined) payload.title = title;
  if (body !== undefined) payload.body = body;
  if (Object.keys(payload).length === 0) return null;
  return retry(async () => {
    const res = await client().patch(`/repos/${owner}/${repo}/pulls/${number}`, payload);
    reject4xx(res, 'updatePullRequest');
    return res.data;
  }, `updatePullRequest(${owner}/${repo}#${number})`);
}
