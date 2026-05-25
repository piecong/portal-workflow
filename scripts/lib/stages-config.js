// 加载 config/stages.yml 单一权威 enum,暴露给 JS 侧使用(TODO #2)。
//
// progress-board.js 渲染 UI 用 label_zh;workflow YAML(yaml 不能 import)继续
// 自己维护 /retry-<X> 的 case 分支,但 retry_suffix 字段是它的 contract 声明 —
// future 想做 `node scripts/check-stages-config.js` 校验 yml 和 yaml 同步,
// 现在先靠人工。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const __filename = fileURLToPath(import.meta.url);
const STAGES_YML = path.resolve(path.dirname(__filename), '..', '..', 'config', 'stages.yml');

let cached = null;

export function loadStagesConfig() {
  if (cached) return cached;
  const raw = readFileSync(STAGES_YML, 'utf8');
  const parsed = yaml.load(raw);
  if (!parsed || !Array.isArray(parsed.stages) || parsed.stages.length === 0) {
    throw new Error(`config/stages.yml: stages 字段缺失或为空`);
  }
  for (const s of parsed.stages) {
    if (!s.id || !s.label_zh || !s.stage_label) {
      throw new Error(`config/stages.yml: 条目字段缺失 — ${JSON.stringify(s)}`);
    }
    if (!s.stage_label.startsWith('stage:')) {
      throw new Error(`config/stages.yml: stage_label 必须以 'stage:' 开头 — ${s.stage_label}`);
    }
  }
  cached = parsed;
  return cached;
}

// 6 个活跃阶段的完整定义(progress-board / workflow audit 都用这个)
export function getStages() {
  return loadStagesConfig().stages;
}

// 仅 label_zh 列表 — progress-board 用
export function getStageLabels() {
  return getStages().map((s) => s.label_zh);
}

// 仅 id 列表 — state.json `stage` 字段对照表
export function getStageIds() {
  return getStages().map((s) => s.id);
}

// 测试用:清掉进程级 cache。
export function _resetCacheForTests() {
  cached = null;
}
