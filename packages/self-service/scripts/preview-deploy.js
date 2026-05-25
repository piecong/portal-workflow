#!/usr/bin/env node
// PR 预览部署 / 清理 / 状态查询
//
// 移植自 openEuler-portal-mirror/scripts/pr-preview.js, 改造点:
//   - PR resolver: GitHub gh CLI → atomgit-api.getPullRequest
//   - clone URL 风格: x-access-token → oauth2 (AtomGit token 形式)
//   - 评论:
//       - AtomGit PR 评论用 atomgit-api.addIssueComment (issue/PR API 路径相同)
//       - 触发本仓 portal-workflow issue 回评用 github-api.addIssueComment
//
// 用法:
//   preview-deploy.js deploy   --pr <N> --issue <portal-workflow-issue> --branch <feature/issue-N>
//   preview-deploy.js cleanup  --pr <N> --issue <portal-workflow-issue>
//   preview-deploy.js status   --pr <N>
import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { kubectl, log, ghaNotice, sleep } from './lib/kubectl.js';
import { renderTemplate, stripEmptyTlsSecret, resolveTemplate } from './lib/render.js';
import { getPullRequest as atomgitGetPullRequest, addIssueComment as atomgitAddIssueComment } from './lib/atomgit-api.js';
import { addIssueComment as ghAddIssueComment } from './lib/github-api.js';

const NAMESPACE = process.env.PREVIEW_NAMESPACE || 'portal-preview';
const DOMAIN = process.env.PREVIEW_DOMAIN || 'ai.test.osinfra.cn';
const IMAGE = process.env.PREVIEW_IMAGE || 'ghcr.io/opensourceways-test/opencode-dev:latest';
const INGRESS_CLASS = process.env.PREVIEW_INGRESS_CLASS || 'nginx';
const TLS_SECRET = process.env.PREVIEW_TLS_SECRET || '';
const HEALTH_PORT = process.env.PREVIEW_PORT || '5173';
const HEALTH_PATH = process.env.PREVIEW_HEALTH_PATH || '/';
const PORTAL_OWNER = process.env.PORTAL_OWNER || 'gzbang';
const PORTAL_REPO = process.env.PORTAL_REPO_NAME || 'openEuler-portal';

// 把 owner / repo 转成 DNS-1123 兼容片段(lowercase + 非 [a-z0-9-] 折叠成 -)。
// k8s ingress host / resource name 都要求小写 + 受限字符集,owner=`openEuler-portal` 这种含大写
// 的会被 ingress controller 拒掉,得规范化。
function sanitize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// 预览实例 ID:owner-repo-pr-N(全小写)。同时用作 ingress host 第一段、k8s 资源名后缀、
// `instance` label 值,3 处一致,便于 kubectl -l instance=<key> 一发命中。
function previewKey(owner, repo, pr) {
  return `${sanitize(owner)}-${sanitize(repo)}-pr-${pr}`;
}

// VitePress allowedHosts 注入 — pod 内修改 app/.vitepress/config.ts 的 vite.server.allowedHosts,
// 避免预览 host 被 vite 拒绝;改完 git update-index --skip-worktree 防 git reset --hard 还原。
const VITEPRESS_ALLOWEDHOSTS_PATCH =
  `( node -e 'const fs=require("fs"),p="app/.vitepress/config.ts";` +
  `let s=fs.readFileSync(p,"utf8");` +
  `if(!s.includes("allowedHosts")){` +
  `s=s.replace(/vite:\\s*\\{/,"vite: { server: { allowedHosts: true, host: \\"0.0.0.0\\" },");` +
  `fs.writeFileSync(p,s)}' && ` +
  `git update-index --skip-worktree app/.vitepress/config.ts 2>/dev/null || true )`;

const _RESULT = {};
function setResult(k, v) { _RESULT[k] = v; }
async function dumpResult(file, extra) {
  if (!file) return;
  const data = { ..._RESULT, ...(extra || {}) };
  try { await fs.writeFile(file, JSON.stringify(data)); } catch (e) {
    log(`(写 --result-file ${file} 失败: ${e.message})`);
  }
}

function previewSelector(key) { return `app=preview,instance=${key}`; }
function resourceName(key) { return `preview-${key}`; }
function ingressHost(key) { return `${key}.${DOMAIN}`; }

async function resolvePortalPr({ owner, repo, prNumber }) {
  const info = await atomgitGetPullRequest({ owner, repo, number: prNumber });
  const branch = info.head?.ref || info.head?.name || info.source_branch;
  const sha = info.head?.sha || info.head?.id || '';
  const cloneUrl = info.head?.repo?.http_url_to_repo
    || info.head?.repo?.clone_url
    || `https://atomgit.com/${owner}/${repo}.git`;
  if (!branch) throw new Error(`无法解析 AtomGit PR ${owner}/${repo}#${prNumber} 的 head 分支`);
  return { branch, sha, cloneUrl };
}

async function collectFailure(ns, name, key) {
  const sel = previewSelector(key);
  const parts = [`### 🔻 部署失败诊断 — \`${name}\` (ns=\`${ns}\`, selector \`${sel}\`)`];
  let r = await kubectl(['get', 'pods', '-l', sel, '-o', 'wide'], { ns });
  if (r.stdout.trim()) parts.push('```\n' + r.stdout.trim() + '\n```');
  for (const kind of ['deployment', 'pod']) {
    r = await kubectl(['describe', kind, '-l', sel], { ns });
    const block = (r.stdout || r.stderr || '').trim();
    if (block) {
      parts.push(`<details><summary>kubectl describe ${kind}</summary>\n\n\`\`\`\n${block.slice(-4000)}\n\`\`\`\n</details>`);
    }
  }
  let logs = '';
  r = await kubectl(['logs', `deployment/${name}`, '--all-containers=true', '--tail=200', '--prefix=true'], { ns });
  if (r.stdout.trim()) logs = r.stdout;
  if (logs.trim()) {
    parts.push(`<details><summary>kubectl logs (tail 200)</summary>\n\n\`\`\`\n${logs.trim().slice(-6000)}\n\`\`\`\n</details>`);
  }
  return parts.join('\n\n');
}

async function waitHealthy(ns, key, { tries = 90, interval = 5 } = {}) {
  const sel = previewSelector(key);
  for (let i = 1; i <= tries; i++) {
    const r = await kubectl(
      ['get', 'pods', '-l', sel, '--field-selector=status.phase=Running',
        '-o', 'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}'],
      { ns }
    );
    const pods = r.stdout.split('\n').filter((p) => p.trim());
    if (pods.length) {
      const pod = pods[0];
      const cr = await kubectl(
        ['exec', pod, '--', 'bash', '-c',
          `curl -sS -o /dev/null -m 3 -w '%{http_code}' http://localhost:${HEALTH_PORT}${HEALTH_PATH} 2>/dev/null || echo X`],
        { ns }
      );
      const code = (cr.stdout.trim().split('\n').pop() || 'X').trim();
      log(`  poll[${i * interval}s] ${pod} -> ${code}`);
      if (code === '200') return true;
    } else {
      log(`  poll[${i * interval}s] (no running pod for ${sel})`);
    }
    await sleep(interval * 1000);
  }
  return false;
}

async function devPodIncrementalUpdate(ns, name, branch, key) {
  const sel = previewSelector(key);
  const r = await kubectl(
    ['get', 'pods', '-l', sel, '--field-selector=status.phase=Running',
      '-o', 'jsonpath={.items[*].metadata.name}'],
    { ns }
  );
  const running = r.stdout.split(/\s+/).filter(Boolean);
  if (!running.length) {
    await kubectl(['rollout', 'status', `deployment/${name}`, '--timeout=480s'], { ns });
    return;
  }
  const pod = running[0];
  const hg = await kubectl(['exec', pod, '--', 'bash', '-c', '[ -d /tmp/app/.git ] && echo yes || echo no'], { ns });
  if (hg.stdout.trim() !== 'yes') {
    ghaNotice(`pod ${pod} 内无 /tmp/app/.git, rollout restart`);
    await kubectl(['rollout', 'restart', `deployment/${name}`], { ns });
    await kubectl(['rollout', 'status', `deployment/${name}`, '--timeout=480s'], { ns });
    return;
  }
  ghaNotice(`pod ${pod} 已 running, exec git pull 增量更新 (vite HMR)`);
  const cmd =
    `cd /tmp/app && git fetch origin '${branch}' 2>&1 | tail -3 && ` +
    `git reset --hard origin/'${branch}' 2>&1 | tail -3 && ` +
    `(${VITEPRESS_ALLOWEDHOSTS_PATCH}) && ` +
    `(git diff HEAD@{1} HEAD -- package.json pnpm-lock.yaml 2>/dev/null | grep -q '^[+-]' ` +
    `&& (echo '== deps changed, pnpm install =='; pnpm install --no-frozen-lockfile 2>&1 | tail -5) || true)`;
  await kubectl(['exec', pod, '--', 'bash', '-c', cmd], { ns });
  await sleep(5000);
}

async function cmdDeploy(args) {
  const prInfo = await resolvePortalPr({ owner: args.portalOwner, repo: args.portalRepo, prNumber: args.pr });
  const key = previewKey(args.portalOwner, args.portalRepo, args.pr);
  const name = resourceName(key);
  const host = ingressHost(key);
  const previewUrl = `https://${host}/`;
  const ownerLc = sanitize(args.portalOwner);
  const repoLc = sanitize(args.portalRepo);

  ghaNotice(`deploy ${args.portalOwner}/${args.portalRepo}#${args.pr} branch=${prInfo.branch} -> ${name}`);

  // 1) 建 per-PR clone-token Secret (AtomGit PAT)
  const cloneToken = process.env.PREVIEW_CLONE_TOKEN || process.env.ATOMGIT_TOKEN;
  const cloneSecret = `${name}-clone`;
  if (cloneToken) {
    const sy =
      `apiVersion: v1\nkind: Secret\nmetadata:\n  name: ${cloneSecret}\n  namespace: ${NAMESPACE}\n` +
      `  labels:\n    app: preview\n    instance: "${key}"\n    portal-owner: "${ownerLc}"\n    portal-repo: "${repoLc}"\n    pr: "${args.pr}"\n    managed-by: portal-workflow\n` +
      `type: Opaque\nstringData:\n  token: "${cloneToken}"\n`;
    const r = await kubectl(['apply', '-f', '-'], { ns: NAMESPACE, input: sy });
    log(r.stdout + r.stderr);
  } else {
    log('⚠️ 无 PREVIEW_CLONE_TOKEN / ATOMGIT_TOKEN, pod 将匿名 clone (只对 public 仓有效)');
  }

  // 2) 渲染并 apply 主 manifest
  const mapping = {
    NAME: name,
    NAMESPACE,
    INSTANCE_KEY: key,
    PORTAL_OWNER_LC: ownerLc,
    PORTAL_REPO_LC: repoLc,
    PR: String(args.pr),
    REPO_FULL: `${args.portalOwner}/${args.portalRepo}`,
    BRANCH: prInfo.branch,
    SHA: prInfo.sha,
    IMAGE,
    REPO_CLONE_URL: prInfo.cloneUrl,
    CLONE_SECRET: cloneSecret,
    HEALTH_PATH,
    HEALTH_PORT,
    INGRESS_HOST: host,
    INGRESS_CLASS,
    TLS_SECRET,
    VITE_PATCH: VITEPRESS_ALLOWEDHOSTS_PATCH,
  };
  let manifest = renderTemplate(resolveTemplate('vite-dev'), mapping);
  if (!TLS_SECRET) manifest = stripEmptyTlsSecret(manifest);

  const ar = await kubectl(['apply', '-f', '-'], { ns: NAMESPACE, input: manifest });
  log(ar.stdout + ar.stderr);
  if (ar.rc !== 0) {
    setResult('ready', 'false');
    setResult('preview_url', previewUrl);
    setResult('report', `❌ \`${name}\` apply manifest 失败:\n\`\`\`\n${ar.stderr.trim().slice(-3000)}\n\`\`\``);
    return 1;
  }

  // 3) 增量更新 (如果已 running)
  await devPodIncrementalUpdate(NAMESPACE, name, prInfo.branch, key);

  // 4) 等健康
  const ready = await waitHealthy(NAMESPACE, key);
  await sleep(3000);
  setResult('ready', ready ? 'true' : 'false');
  setResult('preview_url', previewUrl);
  setResult('pr', String(args.pr));
  setResult('instance', key);
  setResult('name', name);

  if (ready) {
    const report = `✅ 预览就绪: **${previewUrl}**`;
    ghaNotice(`preview ready: ${previewUrl}`);
    setResult('report', report);
    return 0;
  }
  const sel = previewSelector(key);
  const report =
    `⚠️ 预览 pod 健康检查未通过 (\`${name}\`, 期望 ${previewUrl})\n\n` +
    (await collectFailure(NAMESPACE, name, key)) +
    `\n\n排查: \`kubectl -n ${NAMESPACE} get pod,svc,ingress -l '${sel}'\``;
  setResult('report', report);
  return 1;
}

async function cmdStatus(args) {
  // status 不再调 atomgit API:只需 owner/repo/pr 算 key,资源命名就够;PR 不存在也不影响 kubectl 探活
  const key = previewKey(args.portalOwner, args.portalRepo, args.pr);
  const sel = previewSelector(key);
  const r = await kubectl(['get', 'deploy,svc,ingress,pod', '-l', sel, '-o', 'wide'], { ns: NAMESPACE });
  process.stdout.write(r.stdout || r.stderr);
  const url = `https://${ingressHost(key)}/`;
  process.stdout.write(`preview_url=${url}\n`);
  setResult('preview_url', url);
  setResult('pr', String(args.pr));
  setResult('instance', key);
  return 0;
}

async function cmdCleanup(args) {
  // cleanup 也不依赖 atomgit API(PR 可能已被关 / 仓库可能已不可访问),直接按 (owner, repo, pr) 算 key
  const key = previewKey(args.portalOwner, args.portalRepo, args.pr);
  const name = resourceName(key);
  const sel = previewSelector(key);
  for (const kind of ['ingress', 'deployment', 'service', 'job', 'pod', 'secret']) {
    const r = await kubectl(['delete', kind, '-l', sel, '--ignore-not-found', '--timeout=60s'], { ns: NAMESPACE });
    log(r.stdout + r.stderr);
  }
  for (const kind of ['ingress', 'deployment', 'service', 'pod']) {
    await kubectl(['delete', kind, name, '--ignore-not-found', '--timeout=60s'], { ns: NAMESPACE });
  }
  await kubectl(['delete', 'secret', `${name}-clone`, '--ignore-not-found', '--timeout=60s'], { ns: NAMESPACE });
  ghaNotice(`cleanup done: ${args.portalOwner}/${args.portalRepo}#${args.pr} key=${key} (${sel})`);
  setResult('ready', 'cleanup');
  setResult('preview_url', '');
  setResult('pr', String(args.pr));
  setResult('instance', key);
  setResult('report', `🧹 已清理预览资源 \`${name}\` (selector \`${sel}\`)`);
  return 0;
}

function parseCli(argv) {
  const [, , cmd, ...rest] = argv;
  if (!cmd || !['deploy', 'cleanup', 'status'].includes(cmd)) {
    process.stderr.write(
      'usage: preview-deploy.js <deploy|cleanup|status> --pr <N> [--issue <coordinator-issue>] [--portal-owner <o>] [--portal-repo <r>] [--result-file <p>]\n'
    );
    process.exit(2);
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      pr: { type: 'string' },
      issue: { type: 'string', default: '' },
      'portal-owner': { type: 'string', default: PORTAL_OWNER },
      'portal-repo': { type: 'string', default: PORTAL_REPO },
      'result-file': { type: 'string', default: '' },
    },
    strict: true,
  });
  if (!values.pr) { process.stderr.write('--pr 必填\n'); process.exit(2); }
  return {
    cmd,
    pr: values.pr,
    coordinatorIssue: values.issue,
    portalOwner: values['portal-owner'],
    portalRepo: values['portal-repo'],
    resultFile: values['result-file'],
  };
}

async function main() {
  const args = parseCli(process.argv);
  let rc = 0;
  try {
    if (args.cmd === 'deploy') rc = await cmdDeploy(args);
    else if (args.cmd === 'status') rc = await cmdStatus(args);
    else if (args.cmd === 'cleanup') rc = await cmdCleanup(args);
  } catch (e) {
    const msg = `❌ preview-deploy ${args.cmd} 异常: ${e.message}`;
    log(msg);
    setResult('ready', 'false');
    setResult('report', msg);
    rc = 2;
  }
  // 评论 PR (用 atomgit-api, issue/PR 评论 API 同一个 endpoint)
  const reportMd = _RESULT.report || '';
  if (args.cmd !== 'status' && reportMd) {
    let head;
    if (_RESULT.ready === 'cleanup') head = '## 🧹 预览已清理';
    else if (_RESULT.ready === 'true' && _RESULT.preview_url) head = `## 🚢 预览部署\n\n**预览地址: ${_RESULT.preview_url}**`;
    else head = '## 🚢 预览部署';
    try {
      await atomgitAddIssueComment({
        owner: args.portalOwner,
        repo: args.portalRepo,
        issue_number: args.pr,
        body: `${head}\n\n${reportMd}`,
      });
    } catch (e) {
      log(`AtomGit PR 评论失败 (不阻塞): ${e.message}`);
    }
    // 也回评本仓的协调 issue
    if (args.coordinatorIssue) {
      try {
        const ghOwner = (process.env.GITHUB_REPOSITORY || '').split('/')[0];
        const ghRepo = (process.env.GITHUB_REPOSITORY || '').split('/')[1];
        if (ghOwner && ghRepo) {
          await ghAddIssueComment({
            owner: ghOwner,
            repo: ghRepo,
            issue_number: Number(args.coordinatorIssue),
            body: `${head}\n\n${reportMd}`,
          });
        }
      } catch (e) {
        log(`本仓 issue 回评失败 (不阻塞): ${e.message}`);
      }
    }
  }
  await dumpResult(args.resultFile, { exit_code: rc, ...args });
  process.exit(rc);
}

main();
