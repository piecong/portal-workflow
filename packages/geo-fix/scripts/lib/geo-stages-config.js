// geo-fix 进度板的步骤配置加载器(对照 self-service/scripts/lib/stages-config.js)。
//
// 跟 self-service 同构(ADR-0025 / ADR-0026 修订):线性进展 + 终态,stages.yml 强制
// 要 stage_label 字段;retry_suffix 可空(parse 无独立 retry,用 /accept-geo)。
// stage_label 命名规则:共享阶段不带 geo- 前缀,geo 独有的(如 stage:geo-parse)保留 —
// 只校验 `stage:` 前缀即可(详见 config/stages.yml 顶端说明)。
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

// 根据 id 反查 stage:* GitHub label(05-push-pr.js / 失败兜底用;
// 共享阶段返回 stage:implement 等,geo 独有的 parse 返回 stage:geo-parse)
export function geoStageLabelById(id) {
  const s = loadGeoStages().find((x) => x.id === id);
  return s ? s.stage_label : null;
}

export function _resetCacheForTests() {
  cached = null;
}
