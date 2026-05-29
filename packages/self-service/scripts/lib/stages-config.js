// 加载 config/stages.yml(stage enum 的单一权威)。
// workflow yaml 无法 import,/retry-<X> case 分支由 retry_suffix 字段约定,目前靠人工同步。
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

export function getStages() {
  return loadStagesConfig().stages;
}

export function getStageLabels() {
  return getStages().map((s) => s.label_zh);
}

export function getStageIds() {
  return getStages().map((s) => s.id);
}

export function _resetCacheForTests() {
  cached = null;
}
