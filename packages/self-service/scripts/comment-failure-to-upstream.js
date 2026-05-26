#!/usr/bin/env node
// 失败回评 atomgit 上游 issue —— 跟 06-push-pr.js / poll-pr-status.js 的"PR 创建" /
// "PR 合并" 回评对称,把"流水线失败"也透出给 atomgit 提交者(上游社区用户)。
//
// 不带这个 hook 时,失败只回评 GH 协调仓(私仓,atomgit 用户没权限看),atomgit
// 那头会停留在最初的"已接纳本 issue,自动化处理流程已启动",直到永久。这条 hook
// 让 atomgit 用户知道"还在处理 / 这一步炸了 / 维护者会跟进"。
//
// 触发位置:.github/workflows/self-service.yml 的 `Comment failure summary` step
// 之后追加一个 step 跑本脚本。
//
// 读取的 env:
//   - ATOMGIT_TOKEN          (workflow 级 env,已存在)
//   - PORTAL_OWNER           (resolve-portal.js 写到 $GITHUB_ENV)
//   - PORTAL_REPO_NAME       (同上)
//   - PORTAL_ISSUE_NUMBER    (同上;仅在 mirror marker 解出真实上游号时存在;
//                             非数字 / 缺失 → 本脚本 no-op 跳过)
//   - FAILED_STAGE_LABEL     (yml 计算的人话阶段名,如 "[4/6] 代码开发 + 评审")
//
// 不暴露:
//   - GH actions run URL(协调仓私仓,atomgit 用户没权限点)
//   - /retry-* 命令(走 accept_users 白名单,atomgit 用户没权限触发)
//   - 内部 agent 名称(developer / code-reviewer 等,实现细节,对上游无意义)
//
// 失败不抛:回评失败也不让 step 红 — GH 那头已经有完整失败摘要,atomgit 回评只是
// 锦上添花,不该阻塞 workflow 收尾。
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
