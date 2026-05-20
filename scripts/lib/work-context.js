// 单次 /accept 的工作上下文 + state.json 读写
// 工作目录: /tmp/portal-workflow/<issue_number>/
//   - requirements.md
//   - architecture-design.md
//   - review-design-N.md
//   - code-review-N.md
//   - test-results.md
//   - build.log
//   - state.json
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = process.env.PORTAL_WORKFLOW_TMP || path.join(os.tmpdir(), 'portal-workflow');

export function workDir(issueNumber) {
  return path.join(ROOT, String(issueNumber));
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

// 阶段状态:用于 /retry 时判断从哪一步续跑。
// 取值递增,前一步完成才能进下一步。
export const STAGES = [
  'init',
  'requirement',  // requirements.md ✅
  'design',       // architecture-design.md ✅ 且评审通过
  'implement',   // portal 仓 fix 分支有 diff ✅ 且 code-review 通过
  'tested',      // test-results.md ✅
  'built',       // build smoke 跑过 (best-effort,不一定 success)
  'pushed',      // 已 push 到 AtomGit feature 分支
  'pr-created',  // PR URL 已写入 state
  'merged',
  'closed',
];

export function stageIndex(stage) {
  return STAGES.indexOf(stage);
}

export function nextStageOf(stage) {
  const i = stageIndex(stage);
  return i < 0 || i >= STAGES.length - 1 ? null : STAGES[i + 1];
}
