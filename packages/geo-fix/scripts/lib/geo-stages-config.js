// geo-fix 进度板的步骤配置加载器(对照 self-service/scripts/lib/stages-config.js,但更简单)。
//
// 与 self-service 的差异:geo 的 stage:* label 是终态(geo-pr-created / geo-no-changes /
// geo-failed / ...),不是线性进展,所以 stages.yml 没有 `stage_label` 字段,这里也不校验它。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STAGES_YML = path.resolve(__dirname, '..', '..', 'config', 'stages.yml');

let cached = null;

export function loadGeoStages() {
  if (cached) return cached;
  const doc = parseYaml(readFileSync(STAGES_YML, 'utf-8'));
  if (!doc || !Array.isArray(doc.stages) || doc.stages.length === 0) {
    throw new Error(`geo stages.yml 缺失或 stages 列表为空: ${STAGES_YML}`);
  }
  for (const s of doc.stages) {
    if (!s.id || !s.label_zh) {
      throw new Error(`geo stages.yml 条目缺少必填字段 (id / label_zh): ${JSON.stringify(s)}`);
    }
  }
  cached = doc.stages;
  return cached;
}

export function geoStageLabels() {
  return loadGeoStages().map((s) => s.label_zh);
}

export function geoStageIds() {
  return loadGeoStages().map((s) => s.id);
}

export function _resetCacheForTests() {
  cached = null;
}
