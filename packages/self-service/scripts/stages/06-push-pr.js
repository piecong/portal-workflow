#!/usr/bin/env node
// Stage 6: commit + push portal feature branch + 提 PR
//
// 输入: portal_dir (有未 commit 的改动)
// 输出: PR URL + 自动派发 preview-deploy(异步,在另一个 workflow 跑)
// 副作用:
//   - portal 仓本地 commit
//   - 推到 AtomGit feature/issue-N
//   - createPullRequest / updatePullRequest
//   - repository_dispatch(preview-deploy)→ preview-deploy.yml 起 k8s pod
//   - state.json.stage = 'pr-created' + portal_pr_url
//
// NOTE: 预览部署自 ADR-0019 起改为自动 dispatch(取代 ADR-0009 过渡期方案)。
//       payload 必须含 pr_number / issue_number / portal_owner / portal_repo —
//       多 portal 时 portal 信息不能省,否则 preview-deploy.js resolvePortalPr 会
//       去错 atomgit 仓查 head 分支。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { commitAll, pushToRemote, diffAgainstDefault, recoverFeatureBranch } from '../lib/portal-clone.js';
import {
  createPullRequest,
  updatePullRequest,
  listPullRequests,
  PullRequestAlreadyExistsError,
  atomgitPrWebUrl,
  addIssueComment as atomgitAddComment,
} from '../lib/atomgit-api.js';
import {
  addIssueComment,
  setStageLabel,
  getIssue,
  dispatchEvent,
} from '../lib/github-api.js';
import { parseEnv, logStage } from '../lib/stage-common.js';
import { readFile, writeState, readState } from '../lib/work-context.js';

const env = parseEnv();
let portalDir = process.env.PORTAL_DIR;
if (!portalDir) throw new Error('env PORTAL_DIR required');

// 分支用 portal 仓的 atomgit issue 号(env.portalIssueNumber 由 resolve-portal.js
// 从 mirror marker 解出),而不是协调仓的 GitHub issue 号 —
//   - PR 是建到 atomgit 上的,reviewer 看分支名希望对应到自己仓里那条 issue
//   - issue 号不会跟其它分支冲突(同一个 portal 仓内唯一)
// fallback:marker 缺失时 stage-common 已自动用 env.issueNumber(协调号),保持兼容。
const branch = `feature/issue-${env.portalIssueNumber}`;

// /retry-pr 自愈:clone-portal 步骤在 push-pr 路径被 if 跳过,cache 可能处于两种坏状态:
//   1) .git 整个不存在(runner 把缓存清了 → spawn git ENOENT)
//   2) .git 存在但 HEAD ≠ feature 分支(上一轮 checkout 失败 exit 128 → HEAD 卡在 master,
//      working tree = master,后面 diff origin/master 必空,但远端 feature 分支上有真实改动
//      → 误报 "没有任何 diff" 跳过 PR)
// 任一情况都走 recoverFeatureBranch:fresh clone(或复用 cache)+ 显式 refspec fetch
// feature 分支 + checkout。后续 commitAll 的 reset --mixed 把 commit 退回 working tree,
// 重新提单一干净 commit(主流程不做副产物盲清,详见 ADR-0017)。
const gitDirExists = await fs.access(path.join(portalDir, '.git')).then(() => true).catch(() => false);
let onFeatureBranch = false;
if (gitDirExists) {
  try {
    const headRef = execSync('git rev-parse --abbrev-ref HEAD', { cwd: portalDir }).toString().trim();
    onFeatureBranch = headRef === branch;
    logStage('push-pr', `PORTAL_DIR=${portalDir} .git=存在 HEAD=${headRef}`);
  } catch (e) {
    logStage('push-pr', `PORTAL_DIR=${portalDir} .git=存在 但 rev-parse 失败: ${e.message}`);
  }
} else {
  logStage('push-pr', `PORTAL_DIR=${portalDir} .git=缺失`);
}
if (!gitDirExists || !onFeatureBranch) {
  const reason = !gitDirExists ? '.git 缺失' : `HEAD 不在 ${branch}`;
  logStage('push-pr', `cache 不可用(${reason})→ 自愈:clone + 从远端拉 ${branch}`);
  portalDir = await recoverFeatureBranch({
    owner: env.portalOwner,
    repo: env.portalRepo,
    defaultBranch: env.portalDefaultBranch,
    featureBranch: branch,
  });
}

let stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });

// diff 为空有两种可能:
//   (a) developer agent 真的没改代码(/accept 走到底,这次需求 trivial)
//   (b) 本地 cache 中 feature/issue-N 的 ref + working tree 被前一轮 refreshCache 的
//       `reset --hard origin/<default>` 毒化:HEAD 符号 ref 还在 feature/issue-N,
//       但实际指向 master sha,working tree = master 内容 → diff 必空,虽然 remote
//       feature/issue-N 上有真实改动
// 仅凭 cache 状态无法分辨 (a) vs (b)(/accept happy path 里 developer 改了未 commit 的代码
// 时,HEAD commit 也等于 origin/master,会误判)。兜底:diff 空就再 recover 一次 — 强制
// 从 remote 拉回 feature/issue-N 的最新内容。recover 后还是空,才认定真没 diff。
if (!stat.trim()) {
  logStage('push-pr', 'diff 为空 → 兜底从 remote recover feature 分支,再次判定');
  try {
    portalDir = await recoverFeatureBranch({
      owner: env.portalOwner,
      repo: env.portalRepo,
      defaultBranch: env.portalDefaultBranch,
      featureBranch: branch,
    });
    stat = await diffAgainstDefault({ dir: portalDir, defaultBranch: env.portalDefaultBranch });
  } catch (e) {
    logStage('push-pr', `recover 失败(${e.message}) — 远端无 ${branch} 分支,确实没 diff`);
  }
}

if (!stat.trim()) {
  await addIssueComment({
    owner: env.owner,
    repo: env.repo,
    issue_number: env.issueNumber,
    body: '⚠️ 检测到 portal 仓没有任何 diff,跳过 push 和 PR(developer 可能判断无需改代码)',
  });
  await writeState(env.issueNumber, { stage: 'pushed-empty', portal_branch: branch });
  process.exit(0);
}

logStage('push-pr', `commit + push ${branch}`);
const issue = await getIssue({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
});

// commit type 推断:
//   - portal-workflow 是私仓,issue 号 / 协调链接对 portal master reviewer 无意义,不写进 commit message
//   - feat/fix/docs/test 等类型按真实改动选,不要硬写 feat
//   - 优先级:
//       1) state.change_type — requirement-analyst 从 issue 语义抽出来的(权威,见 ADR)
//       2) issue labels — 维护者人工打的(次权威)
//       3) diff 文件路径启发式 — 兜底
//   - 之前只走 2/3,fix 缺陷会被默认归成 feat;从 stage 1 引入 change_type 后修掉
const state = (await readState(env.issueNumber)) || {};
const commitType = inferCommitType({ stat, issue, changeType: state.change_type });
// mirror 出来的 GH issue title 是 `[mirror][<atomgit-repo>] <原标题>`(老格式
// `[mirror] <标题>` 仍兼容,正则两段 tag 都吃)。回推 atomgit 的 commit / PR 标题里这两段
// 都得剥 —— 原始提交者看不懂 [mirror](协调侧内部标记)更看不懂 [openEuler-portal]
// (他就在这个仓里,不需要再标一遍),留着只会污染对方仓的 PR 列表。
// 非 mirror 路径(手工开的 GH issue)走原标题不变。
const cleanTitle = issue.title.replace(/^\s*\[mirror\](?:\[[^\]]+\])?\s*/i, '').trim();
const commitMsg = `${commitType}: ${cleanTitle}`;

const committed = await commitAll({ dir: portalDir, message: commitMsg, defaultBranch: env.portalDefaultBranch });
if (!committed) {
  logStage('push-pr', '无新改动可 commit,跳过 push');
}
// 单 token 模型(ADR-0020,参考 geo-fix/scripts/lib/geo-runner.js):
// 全程用 ATOMGIT_TOKEN,push 到不存在的远端分支时 atomgit 自动建分支(refspec
// `HEAD:refs/heads/<branch>`),不需要 ensureRemoteBranch 预创建。
// 真正决定 push 能否成功的不是 token 权限(只要账号有该仓 push 权限),而是
// commit author email 必须是 atomgit 平台注册账号 — 由 commitAll 读
// GIT_AUTHOR_NAME/EMAIL env 保证(workflow yml 配 token 所属账号的真实邮箱)。
await pushToRemote({
  dir: portalDir,
  owner: env.portalOwner,
  repo: env.portalRepo,
  branch,
  force: true,
});

// 准备 PR body — 从 requirements / design / test-results 摘要
const requirements = (await readFile(env.issueNumber, 'requirements.md')) || '';
const design = (await readFile(env.issueNumber, 'architecture-design.md')) || '';
const testResults = (await readFile(env.issueNumber, 'test-results.md')) || '';
// state 在前面已读(给 inferCommitType 用),build_ok 等字段直接复用同一份

// PR title / body 都不能出现 "portal-workflow" 字样、不能链回协调 issue 的 GitHub URL —
// portal-workflow 是私仓,AtomGit 这边的 reviewer 没权限点,暴露也无价值。
// 段落之间用 <hr> 分隔以便 AtomGit web 上阅读时区块边界清晰。
//
// 关联 issue 用两条腿:
//   1) atomgit createPR 的 `issue` 字段(本文件下方 createPullRequest 调用传过去) —
//      触发 atomgit web "关联 Issue" 区域(UI 区块),最终用户看 PR 时一眼能看到关联;
//      同时配 close_related_issue:false 防止合并自动关 issue(那是 poll-pr-status 4h cron 的活)
//   2) body 顶部 `## 相关 Issue` + `resolve <atomgit issue 完整 URL>` —— atomgit
//      渲染时把完整 URL 当作 issue 引用,UI 上可点跳;auto-close 行为仍由 createPR 的
//      close_related_issue:false 兜住,合并不会自动关 issue(对齐 poll-pr-status 设计)
//      用完整 URL 而非裸 `#N`:跨仓贴 markdown 时更稳,不会被误解析成其他仓的 issue。
// 上游 PR 必有对应 atomgit 上游 issue(mirror 路径强制),portalIssueNumber 必须存在,
// 否则当作流程异常直接抛 — 非 mirror 旧路径不再支持。
const prTitle = `${commitType}: ${cleanTitle}`;
const portalIssueNumber =
  process.env.PORTAL_ISSUE_NUMBER && /^\d+$/.test(process.env.PORTAL_ISSUE_NUMBER)
    ? Number(env.portalIssueNumber)
    : null;
if (portalIssueNumber === null) {
  throw new Error(
    'PORTAL_ISSUE_NUMBER 缺失 — 上游 PR body 的"相关 Issue"段是必备的,' +
    '请确认 resolve-portal.js 已从 mirror marker 解出 atomgit 上游 issue 号。'
  );
}
const portalIssueUrl = `https://atomgit.com/${env.portalOwner}/${env.portalRepo}/issues/${portalIssueNumber}`;
const prBody = [
  `## 相关 Issue`,
  ``,
  `resolve ${portalIssueUrl}`,
  ``,
  `___`,
  ``,
  `## 需求摘要`,
  sanitizeForUpstream(excerpt(requirements, 60)),
  ``,
  `<hr>`,
  ``,
  `## 设计概览`,
  sanitizeForUpstream(excerpt(design, 80)),
  ``,
  `<hr>`,
  ``,
  `## 自动化校验`,
  `- Build smoke: ${state.build_ok ? '✅ 通过' : '⚠️ 失败'}`,
  `- 单元测试: ${testStatusLabel(testResults)}`,
].join('\n');

logStage('push-pr', `create/update PR ${env.portalOwner}/${env.portalRepo} ${branch} -> ${env.portalDefaultBranch}`);

// /retry-pr 路径:feature 分支可能已经有打开的 PR(上一轮 stage 6 跑到一半中断,PR 已经建好)。
// 先 list 后 create 比 try-create-catch 更稳:
//   - AtomGit "PR 已存在" 的错误体格式不稳定,createPullRequest 的 `/already exists[^!]*!(\d+)/`
//     正则曾漏匹配真冲突 → 直接抛 4xx → stage 6 失败
//   - listPullRequests 已客户端按 head.ref 二次过滤(见 atomgit-api.js),命中率比解析错误文案高
// catch 仅保留作为竞态兜底(list 后到 create 前别人新建了同名 PR,概率极低)
let pr;
const existingList = await listPullRequests({
  owner: env.portalOwner,
  repo: env.portalRepo,
  head: branch,
  state: 'open',
});
if (existingList.length > 0) {
  const existingNumber = existingList[0].number;
  logStage('push-pr', `PR #${existingNumber} 已存在(${branch}),更新而非新建`);
  pr = await updatePullRequest({
    owner: env.portalOwner,
    repo: env.portalRepo,
    number: existingNumber,
    title: prTitle,
    body: prBody,
    issue: portalIssueNumber,
  });
  // AtomGit PATCH /pulls/{N} 响应缺 number 字段(跟 list 不一致),强制用已知值覆盖
  pr = { ...(pr || existingList[0]), number: existingNumber };
} else {
  try {
    pr = await createPullRequest({
      owner: env.portalOwner,
      repo: env.portalRepo,
      title: prTitle,
      body: prBody,
      head: branch,
      base: env.portalDefaultBranch,
      issue: portalIssueNumber,
    });
  } catch (e) {
    if (e instanceof PullRequestAlreadyExistsError) {
      logStage('push-pr', `PR exists #${e.existingNumber}(list 漏 / 竞态),改 update`);
      pr = await updatePullRequest({
        owner: env.portalOwner,
        repo: env.portalRepo,
        number: e.existingNumber,
        title: prTitle,
        body: prBody,
        issue: portalIssueNumber,
      });
      pr = { ...(pr || {}), number: e.existingNumber };
    } else {
      throw e;
    }
  }
}

const prNumber = pr.number;
// 不用 pr.html_url:AtomGit 偶尔返回 /merge_requests/<N>(legacy 形式),用户点击会失败。
// 统一拼成 /pull/<N>(单数,AtomGit web 真正可点的规范形式)。
const prUrl = atomgitPrWebUrl({ owner: env.portalOwner, repo: env.portalRepo, number: prNumber });
logStage('push-pr', `✅ PR #${prNumber}: ${prUrl}`);

await writeState(env.issueNumber, {
  stage: 'pr-created',
  portal_branch: branch,
  portal_pr_number: prNumber,
  portal_pr_url: prUrl,
});

// 派发 preview-deploy 给 preview-deploy.yml(repository_dispatch,异步)。
// 失败不抛 — PR 已创建是主要里程碑,预览失败让 reviewer 看 Actions 自己 retry。
// payload 字段:
//   - pr_number: atomgit PR 号(preview-deploy.js 用它从 atomgit 拿 head 分支)
//   - issue_number: 协调仓 issue 号(本仓全局唯一,preview-deploy.js 派生资源名)
//   - portal_owner / portal_repo: 多 portal 必填,否则去错 atomgit 仓
const portalLabel = env.portal.display_name || env.portalRepo;
const runUrlBase =
  `${process.env.GITHUB_SERVER_URL || 'https://github.com'}` +
  `/${env.owner}/${env.repo}/actions/workflows/preview-deploy.yml`;
let previewDispatched = false;
try {
  await dispatchEvent({
    owner: env.owner,
    repo: env.repo,
    event_type: 'preview-deploy',
    client_payload: {
      pr_number: prNumber,
      issue_number: env.issueNumber,
      portal_owner: env.portalOwner,
      portal_repo: env.portalRepo,
      source: 'stage-6-push-pr',
    },
  });
  previewDispatched = true;
  logStage('push-pr', `✓ dispatch(preview-deploy) pr=${prNumber} issue=${env.issueNumber} portal=${env.portalOwner}/${env.portalRepo}`);
} catch (e) {
  logStage('push-pr', `(dispatch preview-deploy 失败,主链路不受影响,reviewer 可手动跑: ${e.message})`);
}

const previewSection = previewDispatched
  ? `### 🚀 预览部署(已自动派发)\n` +
    `preview-deploy workflow 已 dispatch,稍后会在本 issue 追加预览 URL。\n\n` +
    `如长时间无回响,可到 ${runUrlBase} 手动 retry。`
  : `### 🛠 预览部署(自动派发失败,需手动)\n` +
    `请到 ${runUrlBase} 跑 workflow_dispatch:\n` +
    `- action: \`deploy\`\n- pr: \`${prNumber}\`\n- issue: \`${env.issueNumber}\`\n` +
    `- portal_owner: \`${env.portalOwner}\`\n- portal_repo: \`${env.portalRepo}\``;

const prComment =
  `## 🚀 PR 已提交\n\n` +
  `- ${portalLabel} PR: ${prUrl}\n` +
  `- 分支: \`${branch}\`\n\n` +
  previewSection;

await addIssueComment({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  body: prComment,
});

// 回评 atomgit 原 issue:PR 创建是给提交者(在 atomgit 那边)的关键里程碑。
// 故意只贴 PR URL + 分支,**不贴**预览地址 — 用户明确要求预览只评 PR 不评源 issue
// (预览部署由 preview-deploy.js 评 atomgit PR,提交者要看预览自己点 PR 进去)。
// 仅在 PORTAL_ISSUE_NUMBER 真的从 mirror marker 解出来时回评:fallback 路径
// (老的人工非 mirror issue)没源 issue 可评,跳过。
const rawPortalIssue = process.env.PORTAL_ISSUE_NUMBER;
if (rawPortalIssue && /^\d+$/.test(rawPortalIssue)) {
  try {
    await atomgitAddComment({
      owner: env.portalOwner,
      repo: env.portalRepo,
      issue_number: Number(rawPortalIssue),
      body: `🚀 已自动提交 PR:${prUrl}\n\n` + `- 分支:\`${branch}\`\n- 合并后会在此 issue 追评。`,
    });
    logStage('push-pr', `✓ 回评 atomgit 原 issue ${env.portalOwner}/${env.portalRepo}#${rawPortalIssue}`);
  } catch (e) {
    // 回评失败不阻塞主流程 — PR 已经在 atomgit 上了,提交者主动看也能看到
    logStage('push-pr', `(回评 atomgit 原 issue 失败,不影响主流程: ${e.message})`);
  }
}

await setStageLabel({
  owner: env.owner,
  repo: env.repo,
  issue_number: env.issueNumber,
  newStage: 'stage:pr-created',
  oldStage: 'stage:built',
});

// Markdown-safe 截断:取前 N 行,若结尾正好把 ``` 围栏切断,自动补一行收尾。
// 旧版直接 slice(0, N) 在 fenced code block 中间断,AtomGit 渲染整页崩坏。
// 检测规则:从头到截断点遍历每一行,行首匹配 /^\s*```/ 计数(开 / 关交替),
// 累计奇数 → 在 code block 内 → 截断处需补 ```;偶数 → 完整,不补。
// 不解析 inline ``,不解析 fenced 内嵌套(规范 markdown 不允许),够用。
//
// 额外:剥掉裸 `#数字` 引用 — requirement-analyst 写的 requirements.md 里
// 经常出现 `issue #27`(指 GitHub 协调仓 issue 号),原样落到 atomgit PR body
// 后会被 atomgit 自动解析成自己仓的 /issues/27,跨链错位(协调仓号 ≠ atomgit 号)。
// 同时也避免 `fix #N` 这类被 atomgit 当成 PR 合并自动关 issue 的关键字 —
// 关 issue 由 poll-pr-status.yml 做,不让 atomgit 抢。
// 仅匹配前导非字母数字字符 + `#` + 数字,不动 `#abc`(hex 颜色)或 `### header`。
function excerpt(md, lines) {
  if (!md) return '_(空)_';
  const head = md.split('\n').slice(0, lines);
  let fenceOpen = false;
  for (const line of head) {
    if (/^\s*```/.test(line)) fenceOpen = !fenceOpen;
  }
  if (fenceOpen) head.push('```');
  return head.join('\n').replace(/(^|[^a-zA-Z0-9_])#(\d+)\b/g, '$1$2');
}

// 剥掉协调仓内部细节,避免暴露给 atomgit 上游 reviewer。
// requirement-analyst agent 输出的 requirements.md 经常带 "**来源**: @github-actions[bot] 提的 issue NNN"
// 这种行,issue 号是协调仓的 GH 号(已被 excerpt() 剥 # 但 actor 名仍在),
// 对 atomgit reviewer 没意义,反而让人误以为协调流程外泄。
// 规则:
//   1) 整行剥:行内含 `@github-actions[bot]` 或 `github-actions[bot]` → 整行删除
//   2) 整行剥:行匹配 `^\s*[-*]?\s*\*\*来源\*\*\s*[::]` → 整行删除("来源:" 段是协调侧概念,不外露)
// 不动 markdown 其它结构,保持 fenced code 完整(此函数在 excerpt 之后跑,围栏闭合
// 由 excerpt 自己保证)。
function sanitizeForUpstream(text) {
  if (!text) return text;
  return text
    .split('\n')
    .filter((line) => {
      if (/@?github-actions\[bot\]/i.test(line)) return false;
      if (/^\s*[-*]?\s*\*\*\s*来源\s*\*\*\s*[::]/.test(line)) return false;
      return true;
    })
    .join('\n');
}

function testStatusLabel(text) {
  if (!text) return 'N/A';
  if (/✅\s*全部通过/.test(text)) return '✅ 全部通过';
  if (/❌/.test(text)) return '❌ 失败';
  if (/⚠️/.test(text)) return '⚠️ 部分通过';
  return 'N/A';
}

// 推断 commit / PR 的 type 前缀(feat/fix/docs/test/refactor/chore/style/perf)。
// 顺序(高 → 低):
//   1) changeType — requirement-analyst 从 issue 语义抽出来的(权威)
//      stage 1 把它写到 state.json,这里通过参数透传;命中即返回
//   2) issue labels — 维护者人工打的(次权威)
//   3) diff 文件路径全 doc 或全 test → docs / test
//   4) 默认 feat
// 历史背景:以前只走 2/3,缺陷修复 issue 没打 label 时被默认归成 feat;
// 从 stage 1 引入 change_type 后,这种误判由 requirement-analyst 在源头消除。
function inferCommitType({ stat, issue, changeType }) {
  // 内联 set:之前在模块底部用 `const VALID = new Set(...)` 声明 + 顶部第 134 行的
  // `inferCommitType(...)` 调用,top-level 顺序执行进 TDZ → ReferenceError。
  // 函数局部声明就没这个坑(且 inferCommitType 只在这里调用一次,作用域一致更直观)。
  const VALID = new Set(['feat', 'fix', 'docs', 'refactor', 'test', 'chore', 'style', 'perf']);
  if (changeType && VALID.has(changeType)) return changeType;

  const labels = (issue.labels || [])
    .map((l) => (typeof l === 'string' ? l : l && l.name) || '')
    .map((s) => s.toLowerCase());

  const hit = (re) => labels.some((l) => re.test(l));
  if (hit(/^(bug|fix)\b/)) return 'fix';
  if (hit(/^(doc|documentation)\b/)) return 'docs';
  if (hit(/^test\b/)) return 'test';
  if (hit(/^refactor\b/)) return 'refactor';
  if (hit(/^chore\b/)) return 'chore';
  if (hit(/^style\b/)) return 'style';
  if (hit(/^perf\b/)) return 'perf';
  if (hit(/^(feat|feature|enhancement)\b/)) return 'feat';

  // stat 形如:`docs/foo.md | 12 +-----\n src/bar.js | 3 +-`
  const files = (stat || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('|'))
    .map((l) => l.split('|')[0].trim())
    .filter(Boolean);

  if (files.length > 0) {
    const isDoc = (f) => f.endsWith('.md') || f.startsWith('docs/') || /^README/i.test(f);
    const isTest = (f) =>
      /(^|\/)(__tests__|tests?|spec)\//.test(f) || /\.(test|spec)\.[jt]sx?$/.test(f);
    if (files.every(isDoc)) return 'docs';
    if (files.every((f) => isDoc(f) || isTest(f)) && files.some(isTest)) return 'test';
  }

  return 'feat';
}
