// 单一权威:portal-workflow 在 self-hosted runner 上的数据根目录 + 单次 /accept 的工作上下文 + state.json 读写
//
// 目录布局:
//   $HOME/portal-workflow-data/                    ← DATA_ROOT(可被 PORTAL_WORKFLOW_DATA_ROOT 覆盖)
//   ├── <portal-repo>/                              ← portal clone(几 GB,持久 cache),如 openEuler-portal/
//   └── work/<issue_number>/                        ← 每 issue 工作目录
//       ├── requirements.md
//       ├── architecture-design.md
//       ├── review-design-N.md / code-review-N.md
//       ├── test-results.md / build.log
//       ├── state.json / board.json
//       └── opencode-prompt-*.txt / opencode-*.log  ← agent prompt/log(原来落在 portal cwd,污染 commit)
//
// 旧布局(本次迁移前,自动清理):
//   $HOME/.cache/portal-workflow/portal/<owner>-<repo>/   ← LEGACY_CACHE_ROOT
//   /tmp/portal-workflow/<issue>/                          ← /tmp 工作目录(harmless,留着自然清理)
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ─────────────────────────────────────────────────────────────────────────
// 路径常量
// ─────────────────────────────────────────────────────────────────────────
export const DATA_ROOT =
  process.env.PORTAL_WORKFLOW_DATA_ROOT || path.join(os.homedir(), 'portal-workflow-data');

// portal clone 根目录。默认 = DATA_ROOT,即 $HOME/portal-workflow-data/<repo>/。
// PORTAL_CACHE_DIR 旧接口仍支持(/.github/actions/clone-portal action.yml 的 cache_dir input 用)。
export const PORTAL_CACHE_ROOT =
  process.env.PORTAL_CACHE_DIR || DATA_ROOT;

// 每 issue 工作目录的父目录。PORTAL_WORKFLOW_TMP 旧接口仍支持(测试用)。
export const WORK_ROOT =
  process.env.PORTAL_WORKFLOW_TMP || path.join(DATA_ROOT, 'work');

// 迁移前的旧根目录,prepareWorkingCopy 首次运行时会自动 rm -rf。
export const LEGACY_CACHE_ROOT = path.join(os.homedir(), '.cache', 'portal-workflow');

export function workDir(issueNumber) {
  return path.join(WORK_ROOT, String(issueNumber));
}

// portal clone 目录名:历史上是 `<owner>-<repo>`(为多 owner 兼容),但实际部署里只有
// 一个 owner(gzbang),前缀让目录名冗余。改成纯 `<repo>` 更整洁。
// 注意:这是个 breaking change,但配合 LEGACY_CACHE_ROOT 自动清理,用户无感知。
export function portalCacheDir({ repo }) {
  return path.join(PORTAL_CACHE_ROOT, repo);
}

// ─────────────────────────────────────────────────────────────────────────
// 工作目录读写(每 issue)
// ─────────────────────────────────────────────────────────────────────────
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
