#!/usr/bin/env node
// Resolve portal step:在 portal-self-service.yml 的 install 阶段后跑。
//
// 输入:
//   $GITHUB_REPOSITORY (owner/repo of 协调仓)
//   $ISSUE_NUMBER 或 --issue=<n>
//   $GITHUB_TOKEN
// 输出:
//   $GITHUB_OUTPUT — portal_alias / portal_owner / portal_repo /
//     portal_default_branch / portal_display_name / portal_website_url /
//     portal_issue_number
//     供 with:、env: 等 step 级表达式引用(${{ steps.resolve.outputs.portal_owner }})
//   $GITHUB_ENV — 同样大写(PORTAL_ALIAS / PORTAL_OWNER / PORTAL_REPO_NAME /
//     PORTAL_DEFAULT_BRANCH / PORTAL_DISPLAY_NAME / PORTAL_WEBSITE_URL /
//     PORTAL_ISSUE_NUMBER),让所有 Node 子进程通过 process.env 透明拿到,
//     parseEnv() 不需要 step 级 env 注入。两个出口必须同步写,保持单一真相。
//
// portal_issue_number = mirror marker 里的 atomgit 上游 issue 号:
//   feature 分支命名、回评原 issue 都要用它,而不是 GitHub 协调仓的 ISSUE_NUMBER —
//   atomgit 那边的提交者只认自己仓里那条 issue 号,分支名也是给那边 reviewer 看的。
//   marker 缺失 / fallback 路径 → 空字符串,下游 stage-common 自己 fallback 到 ISSUE_NUMBER。
//
// 工作原理:
//   1) 读协调 issue body
//   2) 匹配 `<!-- mirror-of: <atomgit_owner>/<atomgit_repo>#<N> -->`
//   3) 查 portal-registry (packages/shared/portal-registry/portals.yml) 拿整条 portal 配置
//   4) 写 $GITHUB_OUTPUT + $GITHUB_ENV
// fallback:marker 缺失 / 指向未注册 portal → defaultPortal()(yml 第一条),
// log 提示,exit 0。让旧的手工 issue 仍能跑通(yml 第一条按约定是 openeuler)。
import { promises as fs } from 'node:fs';
import { getIssue } from './lib/github-api.js';
import { findByMirrorMarker, defaultPortal, parseMirrorMarker } from 'portal-registry';

function log(msg) {
  console.log(`[resolve-portal] ${msg}`);
}

function parseIssueNumber() {
  const fromEnv = process.env.ISSUE_NUMBER;
  if (fromEnv && /^\d+$/.test(fromEnv)) return Number(fromEnv);
  const arg = process.argv.find((a) => a.startsWith('--issue='));
  if (arg) {
    const n = arg.slice('--issue='.length);
    if (/^\d+$/.test(n)) return Number(n);
  }
  throw new Error('ISSUE_NUMBER env 或 --issue=<n> 必填');
}

function parseRepo() {
  const r = process.env.GITHUB_REPOSITORY;
  if (!r || !r.includes('/')) {
    throw new Error('GITHUB_REPOSITORY env 必填(GitHub Actions 自动设置)');
  }
  const [owner, repo] = r.split('/');
  return { owner, repo };
}

async function writeOutputs(portal, source, portalIssueNumber) {
  // portalIssueNumber 可能为 0 / null(marker 缺失),输出空字符串 — 下游用 ${VAR:-fallback}
  // 或 stage-common 的 fallback 接住。
  const issueStr = portalIssueNumber ? String(portalIssueNumber) : '';

  // $GITHUB_OUTPUT 用小写 key,符合 GHA 表达式习惯(steps.X.outputs.portal_owner)
  const outputLines = [
    `portal_alias=${portal.alias}`,
    `portal_owner=${portal.atomgit.owner}`,
    `portal_repo=${portal.atomgit.repo}`,
    `portal_default_branch=${portal.atomgit.default_branch}`,
    `portal_display_name=${portal.display_name || portal.alias}`,
    `portal_website_url=${portal.website_url || ''}`,
    `portal_issue_number=${issueStr}`,
    `portal_source=${source}`,
  ];
  const outFile = process.env.GITHUB_OUTPUT;
  if (outFile) {
    await fs.appendFile(outFile, outputLines.join('\n') + '\n');
  }

  // $GITHUB_ENV 用大写 key,parseEnv() 读 PORTAL_OWNER / PORTAL_REPO_NAME 等,
  // 透传到 stage 脚本的 process.env,不需要每 step 手动 env: 注入
  const envLines = [
    `PORTAL_ALIAS=${portal.alias}`,
    `PORTAL_OWNER=${portal.atomgit.owner}`,
    `PORTAL_REPO_NAME=${portal.atomgit.repo}`,
    `PORTAL_DEFAULT_BRANCH=${portal.atomgit.default_branch}`,
    `PORTAL_DISPLAY_NAME=${portal.display_name || portal.alias}`,
    `PORTAL_WEBSITE_URL=${portal.website_url || ''}`,
    `PORTAL_ISSUE_NUMBER=${issueStr}`,
  ];
  const envFile = process.env.GITHUB_ENV;
  if (envFile) {
    await fs.appendFile(envFile, envLines.join('\n') + '\n');
  }

  log(`alias=${portal.alias} owner=${portal.atomgit.owner} repo=${portal.atomgit.repo} branch=${portal.atomgit.default_branch} portal_issue=${issueStr || '(none)'} (${source})`);
}

async function main() {
  const issueNumber = parseIssueNumber();
  const { owner, repo } = parseRepo();
  log(`fetch issue ${owner}/${repo}#${issueNumber}`);

  let issue;
  try {
    issue = await getIssue({ owner, repo, issue_number: issueNumber });
  } catch (e) {
    log(`getIssue 失败: ${e.message} → fallback defaultPortal`);
    await writeOutputs(defaultPortal(), 'fallback-fetch-failed', null);
    return;
  }

  const marker = parseMirrorMarker(issue.body || '');
  const portal = findByMirrorMarker(issue.body || '');
  if (portal) {
    // marker 解析成功 + portal 注册 → 用 atomgit 上游 issue 号
    await writeOutputs(portal, 'mirror-marker', marker ? marker.number : null);
    return;
  }

  log('issue body 无 mirror marker 或 marker 指向未注册 portal → fallback defaultPortal');
  // 无 marker 时也不输出 portal_issue_number — 下游 fallback 到 ISSUE_NUMBER
  await writeOutputs(defaultPortal(), 'fallback-default', null);
}

main().catch((e) => {
  console.error(`[resolve-portal] FATAL: ${e.message}`);
  process.exit(1);
});
