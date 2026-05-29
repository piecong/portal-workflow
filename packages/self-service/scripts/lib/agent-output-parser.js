// agent markdown 输出的 marker 解析集中处。新增 marker 时改这里 + 调用方一处。

// 取最后一个 marker — 避免 agent 在文中举例时误抽。
const VERDICT_RE = /<!--\s*review-verdict:\s*(PASSED|NEEDS_ADJUSTMENT|FAILED)\s*-->/gi;

export function parseVerdict(markdown) {
  if (!markdown) return null;
  let last = null;
  let m;
  VERDICT_RE.lastIndex = 0;
  while ((m = VERDICT_RE.exec(markdown)) !== null) {
    last = m[1].toUpperCase();
  }
  return last;
}

// 与 conventional commits 对齐;未命中由 06-push-pr.js 回落到 label / diff 启发式。
export const VALID_CHANGE_TYPES = ['feat', 'fix', 'docs', 'refactor', 'test', 'chore', 'style', 'perf'];

export function extractChangeType(markdown) {
  if (!markdown) return null;
  const m = markdown.match(/\*\*Change Type\*\*:\s*([a-zA-Z]+)/);
  if (!m) return null;
  const v = m[1].toLowerCase();
  return VALID_CHANGE_TYPES.includes(v) ? v : null;
}
