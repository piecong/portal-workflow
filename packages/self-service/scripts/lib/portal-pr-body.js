// PR title / body 拼装 — stage 06(首次建 PR)+ stage 07(/incorporate-review 后 update PR)共用。
//
// 历史:这段逻辑原先内联在 stage 06 里。stage 07 改完代码后没 update PR body,导致:
//   - "自动化校验"段的 build_ok 永远是 stage 06 那一刻的快照,review 修复 build 后 PR body 不变
//   - 上游 rebase 信息无处展示(reviewer 看不出本轮 PR 是基于哪个 master sha rebase 的)
// 抽到这里后两个 stage 共用,stage 07 push 后调一次 buildPrBody → updatePullRequest。
//
// 不可对外暴露的内容:
//   - 协调仓 GH issue 号 / `portal-workflow` 字样 / `@github-actions[bot]` 等(reviewer 看不到 / 无意义)
//   - 协调侧概念词("来源:" 段头)
//   - 裸 `#N` 引用(会被 atomgit 误解析成自己仓的 issue#N)+ `fix #N` 触发 atomgit 合并自动关 issue
//     (关 issue 是 poll-pr-status.yml 4h cron 的职责,不让 atomgit 抢)

// Markdown-safe 截断:取前 N 行,若结尾正好把 ``` 围栏切断,自动补一行收尾。
// 检测规则:遍历每行,行首匹配 /^\s*```/ 计数(开/关交替),奇数 → 在 code block 内 → 补 ```。
// 同时剥裸 `#数字` 引用(仅匹配前导非字母数字字符 + `#` + 数字,不动 `#abc`/`### header`)。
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

// 剥协调仓内部细节(`@github-actions[bot]` / `**来源**:` 等),不外露给 atomgit 上游 reviewer。
// 在 excerpt 之后跑(围栏闭合由 excerpt 自己保证)。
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

/**
 * 组装 PR body。
 *
 * 必填字段:
 *   - portalIssueUrl — atomgit 上游 issue 完整 URL("相关 Issue"段需要)
 *
 * 可选字段:
 *   - requirements / design / testResults — 文档原文,内部走 excerpt + sanitize
 *   - build_ok — boolean / undefined,渲染"自动化校验"段
 *   - upstream_sha — string 或 null。非空(stage 07 rebase 后)就在"自动化校验"段加一行
 *     "基于上游 origin/<default> sha `<short>`",方便 reviewer 一眼看出本版基准
 *   - upstream_default_branch — 配合 upstream_sha 显示分支名(默认 "master")
 */
export function buildPrBody({
  portalIssueUrl,
  requirements,
  design,
  testResults,
  build_ok,
  upstream_sha,
  upstream_default_branch = 'master',
}) {
  if (!portalIssueUrl) throw new Error('buildPrBody: portalIssueUrl required');

  // build_ok 三态:true=通过 / false=失败 / null|undefined=未校验(SKIP_BUILD_SMOKE 短路或 stage 5 未跑)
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
  ].join('\n');
}
