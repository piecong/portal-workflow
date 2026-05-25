// GitHub REST API 轻量客户端 (本仓 issue 评论 / label / dispatch)
//
// 注意:本模块同时被 packages/geo-fix 通过相对路径 import 复用
// (packages/geo-fix/scripts/comment-geo-stage.js → ../../self-service/scripts/lib/github-api.js)。
// 设计上是 portal-agnostic 的 GH HTTP 客户端,不要在这里塞 self-service 业务字段。
// 删除/重命名 export 之前先 grep 跨 package 用法。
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

// 改一条已发布的 issue 评论(progress-board 持续更新进度条用)。
// GitHub API: PATCH /repos/{owner}/{repo}/issues/comments/{comment_id} —
// 注意 endpoint 是 /issues/comments/{id},不是 /issues/{n}/comments/{id}(easy mistake)。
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

// 状态(stage:*)labels 用 label API,不要用 setLabels(会覆盖整个 label 列表)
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

// 删除该 issue 上以 stage: 开头的所有 label,然后加上指定的新 stage label,实现状态机切换。
//
// oldStage(可选):调用方已知上一阶段 label name 时传进来,省一次 getIssue 调用。
// 不传 → 走 getIssue 兜底扫所有 stage:* label(慢但安全,适合首次设置 / state.json 丢失时)。
// 之前每个 stage 推进都吃一次 getIssue,6 stage = 6 次额外 API 调用。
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

// repository_dispatch 触发本仓另一个 workflow (预览部署 / 清理)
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
