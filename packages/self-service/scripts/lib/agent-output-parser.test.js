// 零依赖单测(Node 20+ 内置 test runner):node --test scripts/lib/agent-output-parser.test.js
// 暂不引 vitest(见 TODO #11),内置 runner 已够覆盖纯函数解析。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict, parseRetrospect } from './agent-output-parser.js';

test('parseVerdict 取最后一个,忽略文中举例', () => {
  const md = '示例 <!-- review-verdict: FAILED -->\n\n结论 <!-- review-verdict: PASSED -->';
  assert.equal(parseVerdict(md), 'PASSED');
});

test('parseRetrospect 抽取 category / confidence / targetFiles', () => {
  const md = [
    '**Root Cause**: developer 反复把 TDK 迁移成另一 portal 风格。',
    '**Category**: `project-doc`',
    '**Confidence**: 0.8',
    '**Target Files**:',
    '- `AGENTS.md`',
    '- `rules/seo.md`',
    '**Proposed Change**: 在 SEO 机制节明确本仓 TDK 目录结构。',
  ].join('\n');
  const r = parseRetrospect(md);
  assert.equal(r.category, 'project-doc');
  assert.equal(r.confidence, 0.8);
  assert.deepEqual(r.targetFiles, ['AGENTS.md', 'rules/seo.md']);
});

test('parseRetrospect 容忍百分数写法并归一化', () => {
  const r = parseRetrospect('**Category**: workflow-prompt\n**Confidence**: 85');
  assert.equal(r.category, 'workflow-prompt');
  assert.equal(r.confidence, 0.85);
});

test('parseRetrospect 取最后一个 category(避免枚举举例误抽)', () => {
  const md = '可选值 one-off / workflow-prompt / project-doc。\n\n**Category**: needs-human';
  assert.equal(parseRetrospect(md).category, 'needs-human');
});

test('parseRetrospect 无 marker 时返回空结构', () => {
  const r = parseRetrospect('一段没有任何 marker 的文本');
  assert.equal(r.category, null);
  assert.equal(r.confidence, null);
  assert.deepEqual(r.targetFiles, []);
});

test('parseRetrospect targetFiles 无反引号时回落到列表项', () => {
  const md = '**Target Files**:\n- AGENTS.md\n- rules/components.md\n\n**Proposed Change**: ...';
  assert.deepEqual(parseRetrospect(md).targetFiles, ['AGENTS.md', 'rules/components.md']);
});
