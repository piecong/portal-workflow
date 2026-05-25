// geo-fix 5 stage 状态机的 state.json 持久化(对照 self-service work-context.js)。
//
// 目录布局:
//   $HOME/portal-workflow-data/                            ← DATA_ROOT
//   └── geo-work/<community>-<issue>/                      ← 每条 geo issue 的工作目录
//       ├── state.json                                      ← 本文件读写对象
//       ├── tasks.json / fix-result.json / verify.json      ← 各 stage 产物
//       └── board.json                                      ← geo-progress-board.js 数据
//
// 跟 self-service 的 work/<issue>/ 隔离:issue 号是协调仓的 mirror issue 号,
// 不同 community 的 atomgit 上游可能撞号,所以前缀 community 区分。
//
// state.json schema(示意,字段可按 stage 增长):
//   {
//     "stage": "parse|implement|built|tested|push-pr|pushed-empty|geo-skipped",
//                (失败兜底由 workflow 切 label 直接打 'failed',state.json 不写 failed)
//     "community": "openEuler",
//     "geo_issue_number": 123,
//     "gh_mirror_issue": 45,
//     "portal_owner": "openeuler",
//     "portal_repo": "openEuler-portal",
//     "portal_default_branch": "master",
//     "branch_name": "geo/fix-openeuler-123",
//     "parse_result": "/abs/path/tasks.json",
//     "implement_result": "/abs/path/fix-result.json",
//     "build_result": { "ok": true, "skipped": false, "output_dir": "...", "pm": "pnpm" },
//     "test_result": "/abs/path/verify.json",
//     "ts_started": "...",
//     "ts_updated": "..."
//   }
//
// 复用 self-service 的 DATA_ROOT(PORTAL_WORKFLOW_DATA_ROOT env 覆盖)以保持一致;
// 不直接 import self-service 的 work-context.js,避免跨包硬依赖(geo 包是独立 npm 包)。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DATA_ROOT =
  process.env.PORTAL_WORKFLOW_DATA_ROOT || path.join(os.homedir(), 'portal-workflow-data');

export const GEO_WORK_ROOT = path.join(DATA_ROOT, 'geo-work');

// workKey 是 <community>-<geoIssueNumber>;community 用原大小写,目录名跟 atomgit 上游对得上
export function workDir({ community, geoIssueNumber }) {
  if (!community || !geoIssueNumber) {
    throw new Error(`workDir 需要 community + geoIssueNumber,got: ${community} / ${geoIssueNumber}`);
  }
  return path.join(GEO_WORK_ROOT, `${community}-${geoIssueNumber}`);
}

export function stateFile(env) {
  return path.join(workDir(env), 'state.json');
}

export async function ensureWorkDir(env) {
  const d = workDir(env);
  await fs.mkdir(d, { recursive: true });
  return d;
}

export async function readState(env) {
  try {
    const raw = await fs.readFile(stateFile(env), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

// patch 浅合并到现有 state,ts_updated 自动刷新;首次写入补 ts_started
export async function writeState(env, patch) {
  await ensureWorkDir(env);
  const cur = await readState(env);
  const next = {
    community: env.community,
    geo_issue_number: env.geoIssueNumber,
    ...cur,
    ...patch,
    ts_started: cur.ts_started || new Date().toISOString(),
    ts_updated: new Date().toISOString(),
  };
  await fs.writeFile(stateFile(env), JSON.stringify(next, null, 2));
  return next;
}

export async function readWorkFile(env, name) {
  try {
    return await fs.readFile(path.join(workDir(env), name), 'utf8');
  } catch {
    return null;
  }
}

export async function writeWorkFile(env, name, content) {
  await ensureWorkDir(env);
  await fs.writeFile(path.join(workDir(env), name), content);
  return path.join(workDir(env), name);
}
