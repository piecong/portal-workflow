// geo state.json 持久化。布局 $HOME/portal-workflow-data/geo-work/<community>-<issue>/。
// 跟 self-service work/<issue>/ 隔离 — 不同 community 的 atomgit 上游可能撞号,community 前缀区分。
// 复用 DATA_ROOT(env 同名)但不 import self-service 的 work-context — 避免跨包硬依赖。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DATA_ROOT =
  process.env.PORTAL_WORKFLOW_DATA_ROOT || path.join(os.homedir(), 'portal-workflow-data');

export const GEO_WORK_ROOT = path.join(DATA_ROOT, 'geo-work');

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
