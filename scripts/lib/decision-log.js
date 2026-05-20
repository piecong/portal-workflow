// ADR (架构决策记录) 追加 + 同步到 issue 评论
//
// 设计理由 (ADR-0008 在 decisions.md 中描述):
//   - docs/decisions.md 是项目级 ADR(架构决策),只追加不删除,编号 ADR-NNNN
//   - 每次 /accept 跑完一个阶段,如果 agent 输出里识别到 `**Decision**: ...` 段,
//     就抽出来追加到 docs/decisions.md 并评论到 issue
//   - 工作流自身的演进(yml/agent prompt 修改)也通过同一份 decisions.md 追溯
//
// 编号:扫一遍 decisions.md 找最大 ADR-NNNN,+1。
import { promises as fs } from 'node:fs';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(new URL('../../', import.meta.url).pathname);
const DECISIONS_FILE = path.join(PROJECT_ROOT, 'docs', 'decisions.md');

export async function readDecisions() {
  try {
    return await fs.readFile(DECISIONS_FILE, 'utf8');
  } catch {
    return '';
  }
}

export async function nextAdrNumber() {
  const body = await readDecisions();
  const matches = body.match(/ADR-(\d{4})/g) || [];
  let max = 0;
  for (const m of matches) {
    const n = Number(m.slice(4));
    if (n > max) max = n;
  }
  return max + 1;
}

/**
 * 把 ADR 追加到 docs/decisions.md 末尾。
 *
 * @param {object} input
 * @param {string} input.title
 * @param {string} input.status - 默认 "已采纳"
 * @param {string} input.context - 为什么要做这个决定
 * @param {string[]} [input.options] - 备选项 (一行一个)
 * @param {string} input.decision - 选了什么 + 理由
 * @param {string} input.consequences - 后果 / 后续要做的事
 * @param {string} [input.issueRef] - 关联 issue (例如 portal-workflow#42)
 */
export async function appendAdr({ title, status = '已采纳', context, options, decision, consequences, issueRef }) {
  const n = await nextAdrNumber();
  const id = `ADR-${String(n).padStart(4, '0')}`;
  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    '',
    `## ${id}: ${title}`,
    '',
    `- 日期: ${today}`,
    `- 状态: ${status}`,
    ...(issueRef ? [`- 关联: ${issueRef}`] : []),
    `- 上下文: ${context}`,
  ];
  if (options && options.length) {
    lines.push('- 选项:');
    for (const o of options) lines.push(`  - ${o}`);
  }
  lines.push(`- 决定: ${decision}`);
  lines.push(`- 后果: ${consequences}`);
  lines.push('');

  await fs.appendFile(DECISIONS_FILE, lines.join('\n'));
  return { id, today };
}

// 在 agent 输出里抽 `**Decision**: ...` 段。
// 简单规则:正则匹配 `**Decision**: ` 后面到第一个空行 (双换行) 之前的内容。
export function extractDecisionsFromMarkdown(md) {
  const decisions = [];
  const re = /\*\*Decision\*\*:\s*([\s\S]*?)(?:\n\s*\n|\n\*\*|$)/g;
  let m;
  while ((m = re.exec(md)) !== null) {
    decisions.push(m[1].trim());
  }
  return decisions;
}
