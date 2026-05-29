#!/usr/bin/env node
// 失败时回评 atomgit 上游 issue,跟 PR 创建/合并的回评对称。
// 不暴露 GH run URL / /retry-* 命令 / 内部 agent 名称(atomgit 用户没权限,展示无意义)。
import { addIssueComment } from './lib/atomgit-api.js';

const owner = process.env.PORTAL_OWNER;
const repo = process.env.PORTAL_REPO_NAME;
const rawIssue = process.env.PORTAL_ISSUE_NUMBER;
const stageLabel = process.env.FAILED_STAGE_LABEL || '未知阶段';

if (!owner || !repo) {
  console.log('[comment-failure-upstream] 缺 PORTAL_OWNER / PORTAL_REPO_NAME,跳过');
  process.exit(0);
}
if (!rawIssue || !/^\d+$/.test(rawIssue)) {
  console.log(`[comment-failure-upstream] PORTAL_ISSUE_NUMBER=${rawIssue || '(空)'} 非数字,跳过(可能是手工 GH issue,无对应 atomgit 上游)`);
  process.exit(0);
}

const body =
  `⚠️ 自动化处理在「${stageLabel}」环节暂时失败,维护者已收到通知,会跟进重试。\n\n` +
  `本 issue 后续状态会随重试结果继续更新,无需重复提交。`;

try {
  await addIssueComment({
    owner,
    repo,
    issue_number: Number(rawIssue),
    body,
  });
  console.log(`[comment-failure-upstream] ✓ 回评 atomgit ${owner}/${repo}#${rawIssue} (stage=${stageLabel})`);
} catch (e) {
  console.error(`[comment-failure-upstream] ⚠ 回评失败(不阻塞 workflow): ${e.message}`);
  process.exit(0);
}
