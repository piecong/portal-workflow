// geo-fix 5 stage enum 的单一权威加载器(对照 self-service stages-config.js)。
// stage_label 共享阶段不带 geo- 前缀,geo 独有阶段(如 stage:geo-parse)保留。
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
    if (!s.id || !s.label_zh || !s.stage_label) {
      throw new Error(
        `geo stages.yml 条目缺少必填字段 (id / label_zh / stage_label): ${JSON.stringify(s)}`,
      );
    }
    if (!s.stage_label.startsWith('stage:')) {
      throw new Error(
        `geo stages.yml stage_label 必须以 'stage:' 开头: ${JSON.stringify(s)}`,
      );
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

export function geoStageLabelById(id) {
  const s = loadGeoStages().find((x) => x.id === id);
  return s ? s.stage_label : null;
}

export function _resetCacheForTests() {
  cached = null;
}
