#!/usr/bin/env node
// 失败回评 atomgit 上游 issue —— 跟 self-service 的 comment-failure-to-upstream.js 对称,
// 把 geo-fix 流水线失败也透出给 atomgit 提交者(GEO 修复 issue 的原始上游),让他们
// 知道 "还在处理 / 这一步炸了 / 维护者会跟进",而不是停留在最初的 "已接纳" 评论。
//
// 触发位置:.github/workflows/geo-fix.yml 的 `Comment failure summary` step 之后追加
// 一个 step 跑本脚本。
//
// 读取的 env(对照 geo-fix.yml 已有的 stage-step env 字段命名):
//   - ATOMGIT_TOKEN       (workflow 级 env,已存在)
//   - GEO_ATOMGIT_OWNER   (steps.target.outputs.owner)
//   - GEO_ATOMGIT_REPO    (steps.target.outputs.repo)
//   - GEO_ATOMGIT_ISSUE   (steps.target.outputs.issue;空 / 非数字 → no-op)
//   - FAILED_STAGE_LABEL  (yml 计算的人话阶段名,如 "[2/5] 代码开发 + 评审")
//
// 失败不抛:跟 self-service 版同步,回评失败也不让 step 红。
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
