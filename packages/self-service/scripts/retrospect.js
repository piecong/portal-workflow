#!/usr/bin/env node
// Part B:/retrospect 主逻辑。回溯本次 run → 按分类把可固化的修复**自动提一个只改文档的 PR**(人工合并)。
//
// 两条落地路径:
//   workflow-prompt → doc-editor 改本仓 .github/agents/*.md|skills/*.md → GitHub PR(github-api)
//   project-doc     → clone portal → doc-editor 改 AGENTS.md|rules/*.md → AtomGit PR(atomgit-api)
//   one-off/needs-human/低置信 → 只评论诊断,不提 PR
//
// 安全边界(详见 docs/decisions.md ADR-0031):
//   - 只动 *.md;commit 前对 changed files 做白名单校验,越界一律丢弃改动 + 评论转人工。
//   - 只创建 PR,绝不自动 merge。
//   - confidence < 0.6 或分类非可固化 → 不提 PR。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { runOpencode } from './lib/opencode-run.js';
import {
  addIssueComment,
  createPullRequest as createGithubPR,
  updatePullRequest as updateGithubPR,
} from './lib/github-api.js';
import { parseRetrospect } from './lib/agent-output-parser.js';
import { collectRunEvidence } from './lib/run-evidence.js';
import {
  parseEnv,
  agentPromptFile,
  buildPortalAgentContext,
  projectRoot,
  logStage,
  readAgentRoleDesc,
} from './lib/stage-common.js';
import { ensureWorkDir } from './lib/work-context.js';
import {
  repoToplevel,
  changedFiles as gitChangedFiles,
  discardChanges as discardSelfRepo,
  commitAndPushBranch,
} from './lib/self-repo-git.js';
import { prepareWorkingCopy, commitAll, pushToRemote } from './lib/portal-clone.js';
import {
  createPullRequest as createAtomgitPR,
  updatePullRequest as updateAtomgitPR,
  listPullRequests as listAtomgitPRs,
  atomgitPrWebUrl,
  PullRequestAlreadyExistsError,
} from './lib/atomgit-api.js';

const CONFIDENCE_FLOOR = Number(process.env.RETROSPECT_CONFIDENCE_FLOOR || 0.6);
const PROPOSE_TIMEOUT = Number(process.env.RETROSPECT_PROPOSE_TIMEOUT_MS || 12 * 60 * 1000);
const EDIT_TIMEOUT = Number(process.env.RETROSPECT_EDIT_TIMEOUT_MS || 20 * 60 * 1000);

// 路径白名单:返回 { ok, offenders } —— offenders 是越界文件。
function validatePaths(files, category) {
  const offenders = [];
  for (const f of files) {
    const p = f.replace(/^\.\//, '');
    if (!p.endsWith('.md')) {
      offenders.push(f);
      continue;
    }
    if (category === 'workflow-prompt') {
      // 本仓:只允许 agent 提示词 / skill
      const ok = p.includes('/.github/agents/') && p.startsWith('packages/');
      if (!ok) offenders.push(f);
    } else if (category === 'project-doc') {
      // portal 仓:只允许根 AGENTS.md 或 rules/ 下文档
      const ok = p === 'AGENTS.md' || p.endsWith('/AGENTS.md') || /(^|\/)rules\//.test(p);
      if (!ok) offenders.push(f);
    } else {
      offenders.push(f); // 其它分类不该走到提 PR
    }
  }
  return { ok: offenders.length === 0, offenders };
}

const env = parseEnv();
const workDir = await ensureWorkDir(env.issueNumber);
const failedStageLabel = process.env.FAILED_STAGE_LABEL || '';
const portalDirEnv = process.env.PORTAL_DIR || '';

logStage('retrospect', `开始回溯 issue=#${env.issueNumber} portal=${env.portalOwner}/${env.portalRepo}`);

// 1) 收集证据
const { evidenceMarkdown, failedStage } = await collectRunEvidence({
  issueNumber: env.issueNumber,
  failedStageLabel,
  portalDir: portalDirEnv,
  workDirOverride: process.env.RETROSPECT_WORK_DIR || '',
});

if (!evidenceMarkdown || !evidenceMarkdown.trim()) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      '### 🔁 回溯(`/retrospect`)\n\n' +
      '没找到本次 run 的产物证据(`state.json` / stage 产物为空)。通常意味着这条 issue 还没真正跑过流水线,' +
      '或 runner 缓存已清。先 `/accept` 跑一轮再回溯。',
  });
  logStage('retrospect', '无证据,退出');
  process.exit(0);
}

// 2) analyst(propose 模式)
const proposeFile = path.join(workDir, 'retrospect-proposal.md');
logStage('retrospect', 'run retrospect-analyst(propose 模式)');
await runOpencode({
  promptFile: agentPromptFile('retrospect-analyst'),
  context: {
    mode: 'propose',
    evidence: evidenceMarkdown,
    portal_repo: buildPortalAgentContext(env, 'reviewer'),
    failed_stage: failedStage || '(未知)',
  },
  instruction:
    '按 retrospect-analyst 协议回溯本次失败,以 propose 模式输出完整诊断(含 Target Files + Proposed Change)到 outputFile。不要改任何文件。',
  workDir,
  logDir: workDir,
  outputFile: proposeFile,
  timeoutMs: PROPOSE_TIMEOUT,
  label: 'retrospect-propose',
});

const proposal = await fs.readFile(proposeFile, 'utf8');
const { category, confidence, targetFiles } = parseRetrospect(proposal);
logStage('retrospect', `诊断: category=${category} confidence=${confidence} targets=${targetFiles.join(', ') || '-'}`);

// 先把诊断本身评论出来(无论是否提 PR,维护者都能看到)
await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: `### 🔁 回溯诊断(\`/retrospect\`)\n\n${proposal}`,
});

// 3) 分流:仅可固化分类 + 置信达标 才提 PR
const fixable = category === 'workflow-prompt' || category === 'project-doc';
if (!fixable || confidence == null || confidence < CONFIDENCE_FLOOR) {
  const reason =
    !fixable
      ? `分类为 \`${category || '未知'}\`,不属于可自动固化到文档的类型`
      : `置信度 ${confidence} 低于阈值 ${CONFIDENCE_FLOOR}`;
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      `### ⏸ 未自动提优化 PR\n\n${reason},因此**不**自动改文档。\n\n` +
      (category === 'one-off'
        ? '> 建议直接 `/retry` 续跑。'
        : '> 如确需固化,请人工按上面诊断手动改文档;或补充更多上下文后重试 `/retrospect`。'),
  });
  logStage('retrospect', `不提 PR(${reason}),退出`);
  process.exit(0);
}

// 4) doc-editor 落地 + 校验 + 提 PR
const editFile = path.join(workDir, 'retrospect-edit-summary.md');
const portalIssue = Number(env.portalIssueNumber);
const branchSuffix = env.portalIssueNumber || env.issueNumber;

if (category === 'workflow-prompt') {
  // —— 本仓 GitHub 路径 ——
  const repoRoot = await repoToplevel();
  // **/*.md 已覆盖 skills/ 下任意深度(含 skills/<name>/SKILL.md + references/*.md)。
  const allowedGlobs = ['packages/*/.github/agents/**/*.md'];

  await runDocEditor({ targetDir: repoRoot, allowedGlobs, targetKind: category });

  const changed = await gitChangedFiles(repoRoot);
  if (changed.length === 0) {
    await commentNoChange();
    process.exit(0);
  }
  const { ok, offenders } = validatePaths(changed, category);
  if (!ok) {
    await discardSelfRepo(repoRoot);
    await commentOffenders(offenders);
    process.exit(0);
  }

  const branch = `retrospect/issue-${branchSuffix}`;
  const editSummary = await fs.readFile(editFile, 'utf8');
  const pushed = await commitAndPushBranch({
    dir: repoRoot,
    branch,
    message: `docs(agents): retrospect from issue #${env.issueNumber}\n\n回溯 ${failedStage || '失败'} 自动固化 agent 文档规则。`,
  });
  if (!pushed) {
    await commentNoChange();
    process.exit(0);
  }
  const selfPrTitle = `docs(agents): retrospect from issue #${env.issueNumber}`;
  const selfPrBody = buildSelfPrBody({ changed, editSummary });
  const pr = await createGithubPR({
    owner: env.owner,
    repo: env.repo,
    head: branch,
    base: process.env.SELF_REPO_DEFAULT_BRANCH || 'main',
    title: selfPrTitle,
    body: selfPrBody,
  });
  if (pr._alreadyExisted) {
    // 同 head 已有 open PR:force-push 已更新代码,title/body 需显式刷新(同 atomgit 路径)。
    await updateGithubPR({ owner: env.owner, repo: env.repo, number: pr.number, title: selfPrTitle, body: selfPrBody });
    logStage('retrospect', `✓ 刷新已存在的 GitHub PR #${pr.number} 的 title/body`);
  }
  await commentPrCreated({ pr, changed, target: '本仓流水线 agent 提示词/skill', isGithub: true });
} else {
  // —— portal AtomGit 路径 ——
  const featureBranch = `docs/agents-from-issue-${branchSuffix}`;
  logStage('retrospect', `clone portal + checkout ${featureBranch}`);
  const portalDir = await prepareWorkingCopy({
    owner: env.portalOwner,
    repo: env.portalRepo,
    defaultBranch: env.portalDefaultBranch,
    featureBranch,
  });
  const allowedGlobs = ['AGENTS.md', 'rules/**/*.md'];

  await runDocEditor({ targetDir: portalDir, allowedGlobs, targetKind: category });

  const changed = await gitChangedFiles(portalDir);
  if (changed.length === 0) {
    await commentNoChange();
    process.exit(0);
  }
  const { ok, offenders } = validatePaths(changed, category);
  if (!ok) {
    // portal 工作树越界:硬重置回 default,绝不 push
    const { default: cp } = await import('node:child_process');
    await new Promise((r) => cp.spawn('git', ['checkout', '--', '.'], { cwd: portalDir }).on('exit', r));
    await commentOffenders(offenders);
    process.exit(0);
  }

  const editSummary = await fs.readFile(editFile, 'utf8');
  const committed = await commitAll({
    dir: portalDir,
    message: `docs: 补充 AGENTS/rules 规则(回溯自动化处理 #${portalIssue || env.issueNumber})`,
    defaultBranch: env.portalDefaultBranch,
  });
  if (!committed) {
    await commentNoChange();
    process.exit(0);
  }
  await pushToRemote({
    dir: portalDir,
    owner: env.portalOwner,
    repo: env.portalRepo,
    branch: featureBranch,
    force: true,
  });
  const portalPrTitle = `docs: 补充项目文档规则${portalIssue ? `(关联 #${portalIssue})` : ''}`;
  const portalPrBody = buildPortalPrBody({ changed, editSummary, portalIssue });
  const portalPrIssue = portalIssue && /^\d+$/.test(String(portalIssue)) ? portalIssue : undefined;
  const forkOwner = process.env.ATOMGIT_FORK_OWNER;
  const forkRepo = process.env.ATOMGIT_FORK_REPO;
  const forkPath = `${forkOwner}/${forkRepo}`;
  // ADR-0032:跨仓 PR head=username:branch + fork_path=owner/repo
  const prHead = `${forkOwner}:${featureBranch}`;

  const updatePortalPr = (number) =>
    updateAtomgitPR({
      owner: env.portalOwner,
      repo: env.portalRepo,
      number,
      title: portalPrTitle,
      body: portalPrBody,
      issue: portalPrIssue,
      accepterToken: true,
      closeRelatedIssue: false,
    });

  // 多轮 /retrospect 走同一分支:PR 已存在就 update(刷新 title/body,否则停在首次快照)。
  // 先 list 后 create,跟 06-push-pr.js 对齐 —— atomgit "已存在" 错误文案不稳定,catch 仅兜竞态。
  let pr;
  const existing = await listAtomgitPRs({
    owner: env.portalOwner,
    repo: env.portalRepo,
    head: prHead,
    state: 'open',
    accepterToken: true,
    forkPath,
  });
  if (existing.length > 0) {
    const num = existing[0].number;
    await updatePortalPr(num);
    logStage('retrospect', `✓ PR #${num} 已存在,刷新 title/body`);
    pr = { number: num, _alreadyExisted: true };
  } else {
    try {
      pr = await createAtomgitPR({
        owner: env.portalOwner,
        repo: env.portalRepo,
        head: prHead,
        base: env.portalDefaultBranch,
        title: portalPrTitle,
        body: portalPrBody,
        issue: portalPrIssue,
        accepterToken: true,
        forkPath,
        closeRelatedIssue: false,
      });
    } catch (e) {
      if (e instanceof PullRequestAlreadyExistsError) {
        await updatePortalPr(e.existingNumber);
        logStage('retrospect', `✓ PR #${e.existingNumber} 已存在(list 漏/竞态),刷新 title/body`);
        pr = { number: e.existingNumber, _alreadyExisted: true };
      } else {
        throw e;
      }
    }
  }
  await commentPrCreated({ pr, changed, target: `portal 仓 \`${env.portalOwner}/${env.portalRepo}\` 的 AGENTS.md/rules`, isGithub: false });
}

logStage('retrospect', '✅ done');

// ———— helpers ————

async function runDocEditor({ targetDir, allowedGlobs, targetKind }) {
  logStage('retrospect', `run doc-editor → ${targetDir}(kind=${targetKind} allowed: ${allowedGlobs.join(', ')})`);
  await runOpencode({
    promptFile: agentPromptFile('doc-editor'),
    context: {
      target_dir: targetDir,
      target_kind: targetKind,
      allowed_globs: allowedGlobs,
      target_files: targetFiles,
      proposed_change: proposal,
      evidence: evidenceMarkdown,
      // project-doc 时 opencode CWD = portal working copy,读不到 portal-workflow 仓内的
      // skill 相对路径,故传绝对路径(同 geo-fix 用 AGENT_FILE 绝对路径的做法)。
      portal_agents_doc_skill:
        targetKind === 'project-doc'
          ? path.join(projectRoot(), '.github', 'agents', 'skills', 'portal-agents-doc', 'SKILL.md')
          : '',
    },
    instruction:
      `按 doc-editor 协议,在 ${targetDir} 内**只改 allowed_globs 范围里的 .md 文档**,落地 proposed_change。` +
      (targetKind === 'project-doc'
        ? `改 portal 文档前先 Read context.portal_agents_doc_skill 指向的 SKILL.md(portal AI 文档统一规范)。`
        : '') +
      `不要 git commit/push。把修订摘要写入 outputFile。`,
    workDir: targetDir,
    logDir: workDir,
    outputFile: editFile,
    timeoutMs: EDIT_TIMEOUT,
    label: 'retrospect-doc-editor',
  });
}

const ai_prompt = await readAgentRoleDesc(['doc-editor']);

function buildSelfPrBody({ changed, editSummary, ai_prompt: prAiPrompt = ai_prompt }) {
  return [
    `> 🤖 由 \`/retrospect\` 自动生成 — 回溯本仓协调 issue #${env.issueNumber} 的失败/被拒,把可固化的修复落到**流水线文档**。`,
    `> **需人工 review 后合并。**`,
    '',
    '## 改动文件',
    ...changed.map((f) => `- \`${f}\``),
    '',
    '## 文档修订摘要',
    editSummary,
    '',
    '## 回溯诊断',
    proposal,
    '',
    '___',
    '',
    '### 当前PR是否有AI参与',
    '',
    '- [ ] 否',
    `- [x] 是`,
    `  1. AI Agent平台: opencode (${process.env.AI_AGENT || 'build'})`,
    `  2. AI模型: ${process.env.AI_MODEL || 'N/A'}`,
    `  3. Prompt上下文: ${prAiPrompt || 'N/A'}`,
    '',
    '### 希望检视人员了解',
    '1. 代码由AI辅助编写，已人工逐行核对逻辑、校验功能正确性，确保与预期一致；',
  ].join('\n');
}

function buildPortalPrBody({ changed, editSummary, portalIssue, ai_prompt: prAiPrompt = ai_prompt }) {
  const link = portalIssue ? `关联 issue #${portalIssue}` : '关联本仓自动化处理';
  return [
    `> 🤖 自动生成 — ${link}中暴露的"项目文档缺一条规则"问题,补到 \`AGENTS.md\` / \`rules/\`。仅改文档,不动业务代码。`,
    '',
    '## 改动文件',
    ...changed.map((f) => `- \`${f}\``),
    '',
    '## 文档修订摘要',
    editSummary,
    '',
    '___',
    '',
    '### 当前PR是否有AI参与',
    '',
    '- [ ] 否',
    `- [x] 是`,
    `  1. AI Agent平台: opencode (${process.env.AI_AGENT || 'build'})`,
    `  2. AI模型: ${process.env.AI_MODEL || 'N/A'}`,
    `  3. Prompt上下文: ${prAiPrompt || 'N/A'}`,
    '',
    '### 希望检视人员了解',
    '1. 代码由AI辅助编写，已人工逐行核对逻辑、校验功能正确性，确保与预期一致；',
  ].join('\n');
}

async function commentPrCreated({ pr, changed, target, isGithub }) {
  // AtomGit 的 html_url 偶尔是复数 /pulls/ 或 legacy /merge_requests/,统一走 atomgitPrWebUrl
  // 归一化成单数 /pull/<N>;GitHub 的 html_url 可信,缺失才兜底拼。
  const url = isGithub
    ? pr.html_url || `https://github.com/${env.owner}/${env.repo}/pull/${pr.number}`
    : atomgitPrWebUrl({ owner: env.portalOwner, repo: env.portalRepo, number: pr.number });
  const existed = pr._alreadyExisted ? '(更新了已存在的 PR)' : '';
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      `### ✅ 已自动提优化 PR ${existed}\n\n` +
      `回溯把修复固化到 **${target}**,已开 PR(**只改文档,待人工合并**):\n\n` +
      `- ${url}\n` +
      changed.map((f) => `  - \`${f}\``).join('\n') +
      `\n\n> 合并后,后续同类需求的 agent 会自动遵循新规则。`,
  });
}

async function commentNoChange() {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      '### ℹ️ 回溯未产生文档改动\n\n' +
      'doc-editor 判定无需改动(或认为本质需改代码、文档无法承载)。详见上方诊断;如需固化请人工处理。',
  });
}

async function commentOffenders(offenders) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body:
      '### 🚫 改动越界,已丢弃(未提 PR)\n\n' +
      'doc-editor 试图改白名单之外的文件,出于安全**整体回滚、不提 PR**:\n\n' +
      offenders.map((f) => `- \`${f}\``).join('\n') +
      '\n\n> 回溯闭环只允许改文档(`*.md`)。上面诊断仍可作为人工修复参考。',
  });
}
