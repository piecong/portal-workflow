// agent 输出结构化字段抽取层。
//
// 各 stage 的 agent 在 markdown 输出末尾打 marker,这里集中所有 marker 的解析。
// 加新 marker(例如 `**Priority**:` / `<!-- adr-link: -->`)只改本文件 + 调用方 import 一处。
//
// 现有 marker:
//   - `<!-- review-verdict: PASSED | NEEDS_ADJUSTMENT | FAILED -->`(design-reviewer / code-reviewer)
//   - `**Change Type**: <feat|fix|docs|refactor|test|chore|style|perf>`(requirement-analyst)
//
// 历史:之前 parseVerdict 在 review-verdict.js,extractChangeType 在 stage-common.js,
// 散在两个文件。TODO #17 合并到本文件,review-verdict.js 退化只留 reviewLoop 控制流。

// ─── review verdict ──────────────────────────────────────────────────────
// 取最后一个 marker(避免 agent 在中间举例时误抽)。
const VERDICT_RE = /<!--\s*review-verdict:\s*(PASSED|NEEDS_ADJUSTMENT|FAILED)\s*-->/gi;

export function parseVerdict(markdown) {
  if (!markdown) return null;
  let last = null;
  let m;
  // 重置 lastIndex,避免全局正则跨调用残留 state
  VERDICT_RE.lastIndex = 0;
  while ((m = VERDICT_RE.exec(markdown)) !== null) {
    last = m[1].toUpperCase();
  }
  return last;
}

// ─── change type ─────────────────────────────────────────────────────────
// 合法值与 conventional commits 一致(也对齐 06-push-pr.js inferCommitType 的输出集);
// 未命中或值不在白名单 → 返回 null,由 06-push-pr.js 回落到 label / diff 启发式。
export const VALID_CHANGE_TYPES = ['feat', 'fix', 'docs', 'refactor', 'test', 'chore', 'style', 'perf'];

export function extractChangeType(markdown) {
  if (!markdown) return null;
  const m = markdown.match(/\*\*Change Type\*\*:\s*([a-zA-Z]+)/);
  if (!m) return null;
  const v = m[1].toLowerCase();
  return VALID_CHANGE_TYPES.includes(v) ? v : null;
}
