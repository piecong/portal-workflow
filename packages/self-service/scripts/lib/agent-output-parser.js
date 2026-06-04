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

// retrospect-analyst 输出的诊断结构。category 决定 retrospect.js 的分流,
// confidence 是提 PR 的门槛,targetFiles 是 doc-editor 允许触碰的相对路径白名单种子。
export const RETROSPECT_CATEGORIES = ['one-off', 'workflow-prompt', 'project-doc', 'needs-human'];

export function parseRetrospect(markdown) {
  if (!markdown) return { category: null, confidence: null, targetFiles: [] };

  // 取最后一个 Category(避免 agent 在解释枚举时举例误抽)。
  let category = null;
  const catRe = /\*\*Category\*\*:\s*`?\s*(one-off|workflow-prompt|project-doc|needs-human)\s*`?/gi;
  let cm;
  while ((cm = catRe.exec(markdown)) !== null) category = cm[1].toLowerCase();

  let confidence = null;
  const conf = markdown.match(/\*\*Confidence\*\*:\s*([0-9]*\.?[0-9]+)/i);
  if (conf) {
    const n = Number(conf[1]);
    if (!Number.isNaN(n)) confidence = n > 1 ? n / 100 : n; // 容忍 "85" 这种百分数写法
  }

  // Target Files 段:从 marker 到下一个 **bold** marker(或文末)之间,抽反引号路径 + `- ` 列表项。
  const targetFiles = [];
  const secM = markdown.match(/\*\*Target Files\*\*:?\s*([\s\S]*?)(?:\n\s*\*\*[A-Z]|$)/i);
  if (secM) {
    const seg = secM[1];
    const backticked = seg.match(/`([^`]+)`/g) || [];
    for (const b of backticked) {
      const p = b.replace(/`/g, '').trim();
      if (p && !targetFiles.includes(p)) targetFiles.push(p);
    }
    if (targetFiles.length === 0) {
      for (const line of seg.split('\n')) {
        const li = line.match(/^\s*[-*]\s+(.+?)\s*$/);
        if (li) {
          const p = li[1].trim();
          if (p && !targetFiles.includes(p)) targetFiles.push(p);
        }
      }
    }
  }

  return { category, confidence, targetFiles };
}
