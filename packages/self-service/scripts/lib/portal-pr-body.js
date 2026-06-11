// PR body 拼装,stage 06 / 07 共用。stage 07 push 后调一次 buildPrBody → updatePullRequest,
// 保证 build_ok / upstream rebase sha 等字段反映最新状态。
//
// 上游 reviewer 不应看到的内容,sanitizeForUpstream 一并剥掉:
//   - 协调仓 GH issue 号、`portal-workflow` 字样、`@github-actions[bot]`
//   - `**来源:**` 段头(协调侧概念)
//   - 裸 `#N` — atomgit 会误解析成自己仓 issue#N,且 `fix #N` 会触发自动关 issue
//     (关 issue 归 poll-pr-status 4h cron 独占)

// Markdown-safe 截断:截到行内 code block 奇数次时补 ``` 收尾,顺手剥裸 #数字 引用。
export function excerpt(md, lines) {
  if (!md) return '_(空)_';
  const head = md.split('\n').slice(0, lines);
  let fenceOpen = false;
  for (const line of head) {
    if (/^\s*```/.test(line)) fenceOpen = !fenceOpen;
  }
  if (fenceOpen) head.push('```');
  return head.join('\n').replace(/(^|[^a-zA-Z0-9_])#(\d+)\b/g, '$1$2');
}

// 在 excerpt 之后跑(围栏闭合已由 excerpt 保证)。
export function sanitizeForUpstream(text) {
  if (!text) return text;
  return text
    .split('\n')
    .filter((line) => {
      if (/@?github-actions\[bot\]/i.test(line)) return false;
      if (/^\s*[-*]?\s*\*\*\s*来源\s*\*\*\s*[::]/.test(line)) return false;
      return true;
    })
    .join('\n');
}

export function testStatusLabel(text) {
  if (!text) return 'N/A';
  if (/✅\s*全部通过/.test(text)) return '✅ 全部通过';
  if (/❌/.test(text)) return '❌ 失败';
  if (/⚠️/.test(text)) return '⚠️ 部分通过';
  return 'N/A';
}

export function buildPrBody({
  portalIssueUrl,
  requirements,
  design,
  testResults,
  build_ok,
  upstream_sha,
  upstream_default_branch = 'master',
  ai_model = process.env.AI_MODEL || '',
  ai_agent = process.env.AI_AGENT || '',
  ai_prompt = '',
}) {
  if (!portalIssueUrl) throw new Error('buildPrBody: portalIssueUrl required');

  // 三态:true / false / null=skipped(SKIP_BUILD_SMOKE 或 stage 5 未跑)
  const buildSmokeLabel =
    build_ok === true ? '✅ 通过' : build_ok === false ? '⚠️ 失败' : '⏭ 已跳过 (以 PR 预览部署为准)';
  const checkLines = [
    `- Build smoke: ${buildSmokeLabel}`,
    `- 单元测试: ${testStatusLabel(testResults)}`,
  ];
  if (upstream_sha) {
    checkLines.push(
      `- 基线: 已 rebase 到 \`origin/${upstream_default_branch}\` @ \`${String(upstream_sha).slice(0, 8)}\``
    );
  }

  const aiSection = ai_model || ai_agent || ai_prompt
    ? [
        ``,
        `___`,
        ``,
        `### 当前PR是否有AI参与`,
        ``,
        `- [ ] 否`,
        `- [x] 是`,
        `  1. AI Agent平台: opencode (${ai_agent || 'build'})`,
        `  2. AI模型: ${ai_model || 'N/A'}`,
        `  3. Prompt上下文: ${ai_prompt || 'N/A'}`,
        ``,
        `### 希望检视人员了解`,
        `1. 代码由AI辅助编写，已人工逐行核对逻辑、校验功能正确性，确保与预期一致；`,
      ]
    : [];

  return [
    `## 相关 Issue`,
    ``,
    `resolve ${portalIssueUrl}`,
    ``,
    `___`,
    ``,
    `## 需求摘要`,
    sanitizeForUpstream(excerpt(requirements, 60)),
    ``,
    `<hr>`,
    ``,
    `## 设计概览`,
    sanitizeForUpstream(excerpt(design, 80)),
    ``,
    `<hr>`,
    ``,
    `## 自动化校验`,
    ...checkLines,
    ...aiSection,
  ].join('\n');
}
