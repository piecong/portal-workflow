#!/usr/bin/env node
// geo-fix 失败时回评 atomgit 上游 issue,跟 self-service comment-failure-to-upstream.js 对称。
import { addIssueComment } from './lib/atomgit-api.js';

const owner = process.env.GEO_ATOMGIT_OWNER;
const repo = process.env.GEO_ATOMGIT_REPO;
const rawIssue = process.env.GEO_ATOMGIT_ISSUE;
const stageLabel = process.env.FAILED_STAGE_LABEL || '未知阶段';

if (!owner || !repo) {
  console.log('[comment-failure-upstream] 缺 GEO_ATOMGIT_OWNER / GEO_ATOMGIT_REPO,跳过');
  process.exit(0);
}
if (!rawIssue || !/^\d+$/.test(rawIssue)) {
  console.log(`[comment-failure-upstream] GEO_ATOMGIT_ISSUE=${rawIssue || '(空)'} 非数字,跳过(可能是手工 GH issue 或 legacy 全量模式,无对应 atomgit 上游)`);
  process.exit(0);
}

const body =
  `⚠️ GEO 自动化修复在「${stageLabel}」环节暂时失败,维护者已收到通知,会跟进重试。\n\n` +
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
