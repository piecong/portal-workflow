#!/usr/bin/env node
// 给 .github/actions/atomgit-pr 用的 CLI 包装。
// push 分支 + create-or-update PR,把 pr_number / pr_url 写到 GITHUB_OUTPUT。
import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import { pushToRemote } from './portal-clone.js';
import {
  createPullRequest,
  updatePullRequest,
  listPullRequests,
  PullRequestAlreadyExistsError,
  atomgitPrWebUrl,
} from './atomgit-api.js';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    dir: { type: 'string' },
    owner: { type: 'string' },
    repo: { type: 'string' },
    branch: { type: 'string' },
    base: { type: 'string', default: 'master' },
    title: { type: 'string' },
    'body-env': { type: 'string' },
    body: { type: 'string', default: '' },
    output: { type: 'string', default: '' },
  },
  strict: true,
});

for (const k of ['dir', 'owner', 'repo', 'branch', 'title']) {
  if (!values[k]) {
    console.error(`missing --${k}`);
    process.exit(2);
  }
}

const body = values['body-env'] ? (process.env[values['body-env']] || '') : values.body;
const { dir, owner, repo, branch, base, title } = values;

async function appendOutput(kv) {
  if (!values.output) {
    console.log(kv);
    return;
  }
  await fs.appendFile(values.output, kv + '\n');
}

console.error(`[atomgit-pr] push ${owner}/${repo}:${branch} from ${dir}`);
await pushToRemote({ dir, owner, repo, branch, force: true });

console.error(`[atomgit-pr] create/update PR ${branch} -> ${base}`);
let pr;
try {
  pr = await createPullRequest({ owner, repo, title, body, head: branch, base });
} catch (e) {
  if (e instanceof PullRequestAlreadyExistsError) {
    console.error(`[atomgit-pr] PR already exists #${e.existingNumber},fallback update`);
    pr = await updatePullRequest({ owner, repo, number: e.existingNumber, title, body });
    if (!pr) pr = { number: e.existingNumber };
  } else {
    // 兜底:listPullRequests 兜底找一遍
    const list = await listPullRequests({ owner, repo, head: branch, state: 'open' });
    if (list.length > 0) {
      console.error(`[atomgit-pr] createPR 失败但 list 找到 #${list[0].number},fallback update`);
      pr = await updatePullRequest({ owner, repo, number: list[0].number, title, body });
      if (!pr) pr = list[0];
    } else {
      throw e;
    }
  }
}

const number = pr.number;
// AtomGit html_url 偶尔返回 /merge_requests/<N>,web 规范是 /pull/<N>(单数)。统一归一化。
const url = atomgitPrWebUrl({ owner, repo, number });

console.error(`[atomgit-pr] ✅ PR #${number}: ${url}`);
await appendOutput(`pr_number=${number}`);
await appendOutput(`pr_url=${url}`);
