// runner 上的数据根目录 + 每 issue 工作目录 + state.json 读写。
// 布局:$HOME/portal-workflow-data/{<portal-repo>/, work/<issue>/}
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DATA_ROOT =
  process.env.PORTAL_WORKFLOW_DATA_ROOT || path.join(os.homedir(), 'portal-workflow-data');

// PORTAL_CACHE_DIR / PORTAL_WORKFLOW_TMP 是兼容老接口的 env 入口。
export const PORTAL_CACHE_ROOT =
  process.env.PORTAL_CACHE_DIR || DATA_ROOT;
export const WORK_ROOT =
  process.env.PORTAL_WORKFLOW_TMP || path.join(DATA_ROOT, 'work');

// 旧 cache 根 — prepareWorkingCopy 首次跑时自动清。
export const LEGACY_CACHE_ROOT = path.join(os.homedir(), '.cache', 'portal-workflow');

export function workDir(issueNumber) {
  return path.join(WORK_ROOT, String(issueNumber));
}

export function portalCacheDir({ repo }) {
  return path.join(PORTAL_CACHE_ROOT, repo);
}

export async function ensureWorkDir(issueNumber) {
  const d = workDir(issueNumber);
  await fs.mkdir(d, { recursive: true });
  return d;
}

export async function readState(issueNumber) {
  const f = path.join(workDir(issueNumber), 'state.json');
  try {
    const raw = await fs.readFile(f, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function writeState(issueNumber, partial) {
  const d = await ensureWorkDir(issueNumber);
  const f = path.join(d, 'state.json');
  const current = (await readState(issueNumber)) || { issue_number: Number(issueNumber) };
  const next = {
    ...current,
    ...partial,
    issue_number: Number(issueNumber),
    updated_at: new Date().toISOString(),
  };
  await fs.writeFile(f, JSON.stringify(next, null, 2));
  return next;
}

export async function readFile(issueNumber, name) {
  const f = path.join(workDir(issueNumber), name);
  try {
    return await fs.readFile(f, 'utf8');
  } catch {
    return null;
  }
}

export async function writeFile(issueNumber, name, content) {
  const d = await ensureWorkDir(issueNumber);
  await fs.writeFile(path.join(d, name), content);
}

export async function fileExists(issueNumber, name) {
  try {
    await fs.access(path.join(workDir(issueNumber), name));
    return true;
  } catch {
    return false;
  }
}

