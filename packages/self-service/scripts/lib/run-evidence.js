// 回溯闭环的证据收集器:把一次 run 留下的产物(state.json + 各 stage markdown + build.log +
// 若有 portal working copy 则当前 diff)拼成一份带长度上限的 markdown,喂给 retrospect-analyst。
//
// self-service / geo-fix 共用:geo 的产物命名不同(fix-result.json / verify.json 等),
// 这里按"扫 work 目录 + 按模式挑文件"而非写死文件名,缺字段自然跳过。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readState, workDir } from './work-context.js';
import { fullDiff } from './portal-clone.js';

const MAX_FILE = 8000; // 单份产物截断上限(字符)
const MAX_DIFF = 16000; // diff 截断上限
const MAX_LOG_TAIL = 4000; // build.log 只取尾部

function truncate(str, max, label = '') {
  if (!str) return '';
  if (str.length <= max) return str;
  const head = str.slice(0, max);
  return `${head}\n\n…[${label || '内容'}已截断,原长 ${str.length} 字符,只展示前 ${max}]`;
}

function tail(str, max) {
  if (!str) return '';
  if (str.length <= max) return str;
  return `…[只展示尾部 ${max} 字符]\n` + str.slice(-max);
}

// work 目录里按模式挑产物。primary 全文(截断),pattern 取每类最新一份。
const PRIMARY = ['requirements.md', 'architecture-design.md', 'test-results.md'];
const PATTERNS = [
  { tag: '代码实现摘要', re: /^implementation-summary.*\.md$/ },
  { tag: '设计评审', re: /^design-review.*\.md$/ },
  { tag: '代码评审', re: /^code-review.*\.md$/ },
  { tag: '维护者评审反馈', re: /^review-feedback.*\.md$/ },
  { tag: 'GEO 修复结果', re: /^fix-result\.json$/ },
  { tag: 'GEO 校验结果', re: /^verify\.json$/ },
];

async function readCapped(dir, name, max) {
  try {
    const raw = await fs.readFile(path.join(dir, name), 'utf8');
    return truncate(raw, max, name);
  } catch {
    return null;
  }
}

// 同模式多份(多轮 review)时取 mtime 最新的一份。
async function latestByPattern(dir, files, re) {
  const matched = files.filter((f) => re.test(f));
  if (matched.length === 0) return null;
  let best = matched[0];
  let bestMtime = 0;
  for (const f of matched) {
    try {
      const st = await fs.stat(path.join(dir, f));
      if (st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs;
        best = f;
      }
    } catch {
      /* ignore */
    }
  }
  return best;
}

// 返回 { state, failedStage, evidenceMarkdown }。
// failedStageLabel:调用方从 workflow env(FAILED_STAGE_LABEL)传入,可空。
// portalDir:若指向 portal git working copy,会附上当前 diff。
// workDirOverride:geo-fix 的产物在 geo-work/<community>-<issue>/(布局不同),
//   调用方解析后传绝对路径;缺省走 self-service 的 work/<issue>/。
export async function collectRunEvidence({
  issueNumber,
  failedStageLabel = '',
  portalDir = '',
  workDirOverride = '',
} = {}) {
  const dir = workDirOverride || workDir(issueNumber);
  let state = {};
  try {
    const raw = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    state = JSON.parse(raw);
  } catch {
    // override 路径无 state.json,或 self-service 走 readState 兜底
    if (!workDirOverride) state = (await readState(issueNumber)) || {};
  }

  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    /* work 目录可能不存在(极早期失败) */
  }

  const sections = [];

  // 1) state.json + 失败定位
  const stateLine = [
    `- 当前 stage: \`${state.stage || '(未知)'}\``,
    failedStageLabel ? `- 失败环节: \`${failedStageLabel}\`` : null,
    state.portal_repo ? `- portal: \`${state.portal_owner}/${state.portal_repo}\`` : null,
    state.build_ok !== undefined ? `- build_ok: \`${state.build_ok}\`` : null,
    state.review_incorporation_rounds
      ? `- 已纳入维护者评审轮次: ${state.review_incorporation_rounds}`
      : null,
  ]
    .filter(Boolean)
    .join('\n');
  sections.push(`### 运行状态(state.json 摘要)\n${stateLine || '(无 state.json)'}`);

  // 2) primary 产物全文
  for (const name of PRIMARY) {
    const content = await readCapped(dir, name, MAX_FILE);
    if (content) sections.push(`### 产物:${name}\n\`\`\`markdown\n${content}\n\`\`\``);
  }

  // 3) pattern 产物各取最新
  for (const { tag, re } of PATTERNS) {
    const pick = await latestByPattern(dir, files, re);
    if (!pick) continue;
    const content = await readCapped(dir, pick, MAX_FILE);
    if (content) sections.push(`### ${tag}(${pick})\n\`\`\`\n${content}\n\`\`\``);
  }

  // 4) build.log 尾部
  const buildLog = await readCapped(dir, 'build.log', Infinity).then((s) =>
    s ? tail(s, MAX_LOG_TAIL) : null
  );
  if (buildLog) sections.push(`### build.log(尾部)\n\`\`\`\n${buildLog}\n\`\`\``);

  // 5) portal 当前 diff(若有 working copy)
  if (portalDir) {
    try {
      const diff = await fullDiff({ dir: portalDir, defaultBranch: state.portal_default_branch || 'master' });
      if (diff && diff.trim()) {
        sections.push(`### portal 当前改动 diff\n\`\`\`diff\n${truncate(diff, MAX_DIFF, 'diff')}\n\`\`\``);
      }
    } catch {
      /* working copy 可能已被清/不在 — 跳过 */
    }
  }

  return {
    state,
    failedStage: failedStageLabel || state.stage || null,
    evidenceMarkdown: sections.join('\n\n'),
  };
}
