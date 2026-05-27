// geo-fix 5 stage 共享 runner:stages/02..05 都要用的工具函数。
// 原从 execute-fix-runs.js 抽出,后者已删(legacy monolithic 路径下线)。
//
// 公开 API:
//   - clonePortal(run)                              clone / refresh portal 工作目录
//   - runOpencode(run, workDir, agentFile, contextFile, outputFile, options)  spawn opencode
//   - buildSlimContext(run, workDir, outputFile)    给 agent 的精简 context payload
//   - runCritic(run, workDir, ctxDir, agentOutput, verify)  单轮 critic verdict
//   - buildPrBody(run, verify, critic, buildInfo)   PR 描述拼接
//   - pushAndPr(run, workDir, verify, critic, buildInfo)    push + createPR / updatePR
//   - parsePayload(input)                           parse-task / build-fix-tasks 产物 → run
//   - portalCacheDir(run)                           $HOME/.cache/geo-bot/portals/<owner>-<repo>
//   - log(msg)                                      统一 timestamped stderr
//
// 注意:
//   - log() 用模块级 T0 计时,跨 stage 重新 import 会重置;每个 stage 脚本自己看相对时间即可
//   - 所有 git/network helper 都用 ATOMGIT_TOKEN 拼 oauth2 URL;**严禁** log 到 stdout
//     (会污染 stage script 末尾输出的 JSON);log() 走 stderr 是故意的

import fs from 'fs';
import path from 'path';
import { execSync, spawn } from 'node:child_process';
import {
  createPullRequest,
  updatePullRequest,
  listPullRequests,
  PullRequestAlreadyExistsError,
} from './atomgit-api.js';

process.env.GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_NAME || 'w-robot';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_AUTHOR_EMAIL || '827900127@qq.com';
process.env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_NAME || process.env.GIT_AUTHOR_NAME;
process.env.GIT_COMMITTER_EMAIL = process.env.GIT_COMMITTER_EMAIL || process.env.GIT_AUTHOR_EMAIL;

const T0 = Date.now();
export function log(msg) {
  const t = ((Date.now() - T0) / 1000).toFixed(1);
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts} +${t}s] ${msg}`);
}

function sh(cmd, opts = {}) {
  return execSync(cmd, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', ...opts });
}

function tryRun(cmd, opts) {
  try {
    sh(cmd, opts);
    return true;
  } catch (err) {
    log(`    ⚠ git failed: ${cmd} — ${err.message.split('\n')[0]}`);
    return false;
  }
}

// 01-parse.js 输出 → "run" payload(stage 02..05 用)。
//
// 两种 tasks 形态都进这条入口:
//   - 标准:01-parse 走 build-fix-tasks.js → 有 problems[] + question 派生的 urls[]
//   - sniff(非标准 body):01-parse 自己造 tasks → sniff_mode=true + issue_body 透传 +
//     从 issue body 正则提到的 urls[](problems[] = [])
// sniff_mode + issue_body 在 buildSlimContext 里再拼进 agent 上下文,告知 agent
// 这是兜底场景、要自己读 issue 里的描述决定要改什么。
export function parsePayload(input) {
  if (input.skip) {
    return { skip: true, skip_reason: input.skip_reason, ...input };
  }
  if (!input.urls || input.urls.length === 0) {
    return { skip: true, skip_reason: '无待修复URLs', ...input };
  }

  const issues = input.issues || [];
  const firstIssue = issues[0] || input.issue;
  if (!firstIssue && !input.portal) {
    throw new Error('payload格式错误: 缺少issue或portal信息');
  }

  const portal = input.portal || {};
  const community = input.community || 'unknown';
  const issueNum = firstIssue?.number || input.issue_number || 0;

  const problems = (input.problems || []).map(p => ({
    dimension: p.dimension || 'all',
    description: p.description || '',
    url: p.url,
    suggestion: p.suggestion,
  }));

  return {
    skip: false,
    community,
    portal_owner: portal.owner,
    portal_repo: portal.repo,
    portal_base_branch: portal.base_branch || 'master',
    geo_issue_number: issueNum,
    geo_issue_url: firstIssue?.url || input.issue_url,
    geo_issue_title: firstIssue?.title || input.issue_title || `[GEO] ${issueNum}`,
    branch_name: `geo/fix-${community.toLowerCase()}-${issueNum}`,
    urls: input.urls,
    problems,
    portal,
    // sniff fallback:01-parse 标记非标准 issue 走 agent 嗅探;下游 buildSlimContext
    // 据此把 issue_body 原文塞进 agent context。两个字段都 optional,标准路径里都缺。
    sniff_mode: input.sniff_mode === true,
    issue_body: input.issue_body || null,
  };
}

export function portalCacheDir(run) {
  const base = process.env.GEO_PORTAL_CACHE_DIR || path.join(process.env.HOME || '/tmp', '.cache/geo-bot/portals');
  return path.join(base, `${run.portal_owner}-${run.portal_repo}`);
}

export function clonePortal(run) {
  const token = process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('ATOMGIT_TOKEN missing');
  const url = `https://oauth2:${token}@atomgit.com/${run.portal_owner}/${run.portal_repo}.git`;
  const workDir = portalCacheDir(run);
  const base = run.portal_base_branch;

  log(`  📁 portal cache dir: ${workDir}`);
  fs.mkdirSync(path.dirname(workDir), { recursive: true });

  const hasCache = fs.existsSync(path.join(workDir, '.git'));
  if (hasCache) {
    log('  ♻️  cache exists, refreshing...');
    tryRun(`git remote set-url origin ${url}`, { cwd: workDir });
    tryRun(`git fetch --depth=1 origin ${base}`, { cwd: workDir });
    tryRun(`git checkout -B ${base} origin/${base}`, { cwd: workDir });
    tryRun(`git reset --hard origin/${base}`, { cwd: workDir });
    tryRun(`git clean -fdx`, { cwd: workDir });
    try {
      const leftovers = sh(`git for-each-ref --format='%(refname:short)' refs/heads/`, { cwd: workDir })
        .split('\n').map(s => s.trim()).filter(b => b && b !== base);
      for (const b of leftovers) tryRun(`git branch -D ${b}`, { cwd: workDir });
    } catch {}
  }

  if (!fs.existsSync(path.join(workDir, '.git'))) {
    log(`  📥 fresh clone: --depth=1 --branch=${base}`);
    const t0 = Date.now();
    sh(`git clone --depth=1 --branch=${base} ${url} ${workDir}`);
    log(`  ✅ cloned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  return workDir;
}

export function runOpencode(run, workDir, agentFile, contextFile, outputFile, options = {}) {
  const opencode = process.env.OPENCODE_BIN || 'opencode';
  const model = process.env.AI_MODEL || 'alibaba-cn/glm-5';
  const agent = process.env.AI_AGENT || 'build';
  const extra = process.env.AI_EXTRA_ARGS || '--dangerously-skip-permissions';
  const timeoutMs = options.timeoutMs ?? Number(process.env.OPENCODE_TIMEOUT_MS || 25 * 60 * 1000);
  const label = options.label || 'fix';
  const taskLine = options.taskLine || `请在 ${workDir} 内执行修复,并将处理清单写入 ${outputFile}。`;

  const prompt = `${fs.readFileSync(agentFile, 'utf-8')}\n\n## 上下文\n\n${fs.readFileSync(contextFile, 'utf-8')}\n\n${taskLine}`;

  const ctxDir = path.dirname(contextFile);
  const promptFile = path.join(ctxDir, `opencode-prompt-${label}-${run.community}-${run.geo_issue_number}.txt`);
  fs.writeFileSync(promptFile, prompt);

  const opencodeArgs = ['run', '-', '--model', model, '--agent', agent, ...(extra ? extra.split(' ').filter(Boolean) : [])];
  const argsShell = opencodeArgs.map(a => (/[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ');

  log(`  🤖 starting opencode [${label}] (timeout=${timeoutMs / 1000}s)`);
  log(`     bin: ${opencode}, args: ${JSON.stringify(opencodeArgs)}`);

  const bashCmd = `${opencode} ${argsShell} < "${promptFile}" 2>/dev/null`;
  const stdoutDest = options.captureStdoutTo || outputFile;

  const t0 = Date.now();
  return new Promise(resolve => {
    let timedOut = false;
    const child = spawn('bash', ['-c', bashCmd], {
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: workDir,
      detached: true,
    });

    const outStream = stdoutDest ? fs.createWriteStream(stdoutDest) : null;
    outStream?.on('error', err => log(`  ⚠ write ${stdoutDest} failed: ${err.message}`));

    child.stdout.pipe(process.stderr, { end: false });
    if (outStream) {
      child.stdout.pipe(outStream, { end: false });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      log(`  ⏱ opencode 超时 ${timeoutMs / 1000}s, SIGKILL`);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    }, timeoutMs);

    child.on('close', () => outStream?.end());

    child.on('error', err => {
      clearTimeout(timer);
      log(`  ❌ opencode spawn error: ${err.message}`);
      outStream?.end();
      resolve({ ok: false, error: err.message });
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const dur = ((Date.now() - t0) / 1000).toFixed(1);
      if (timedOut) {
        log(`  ❌ TIMEOUT after ${dur}s`);
        resolve({ ok: false, error: 'timeout' });
      } else if (signal) {
        log(`  ❌ killed by signal=${signal} after ${dur}s`);
        resolve({ ok: false, error: `signal: ${signal}` });
      } else {
        log(`  ✅ opencode exit=${code} in ${dur}s`);
        resolve({ ok: code === 0, promptFile });
      }
    });
  });
}

export function buildSlimContext(run, workDir, outputFile) {
  const byUrl = new Map();
  for (const u of run.urls || []) {
    const url = u.url;
    if (!byUrl.has(url)) byUrl.set(url, { url, issues: [] });
    byUrl.get(url).issues.push({
      question_id: u.question_id,
      question_text: u.question_text,
    });
  }
  for (const p of run.problems || []) {
    if (byUrl.has(p.url)) {
      byUrl.get(p.url).issues.push({
        dimension: p.dimension,
        description: p.description,
      });
    }
  }
  const ctx = {
    portal: { owner: run.portal_owner, repo: run.portal_repo, work_dir: workDir, base_branch: run.portal_base_branch },
    fixes: [...byUrl.values()],
    output_file: outputFile,
  };
  // sniff 模式:agent 拿不到 problems(分析跳过),只有 urls + 原 issue body。
  // mode 字段 + issue_body 给 agent 一个明确的入口走"自己嗅探"分支(读描述、决定维度)。
  if (run.sniff_mode) {
    ctx.mode = 'sniff';
    ctx.issue_body = run.issue_body || '';
  }
  return ctx;
}

export async function runCritic(run, workDir, ctxDir, agentOutput, verify) {
  const criticPrompt = process.env.CRITIC_AGENT_FILE;
  if (!criticPrompt || !fs.existsSync(criticPrompt)) {
    log(`  ⚠ critic prompt 未配置,跳过`);
    return null;
  }

  let diff = '';
  try { diff = sh('git diff --no-color HEAD', { cwd: workDir }); } catch {}
  if (diff.length > 20000) diff = diff.slice(0, 20000) + `\n\n... (截断)`;

  const contextPayload = {
    portal: { owner: run.portal_owner, repo: run.portal_repo, base_branch: run.portal_base_branch },
    urls: run.urls,
    problems: run.problems,
    agent_output: agentOutput || '(empty)',
    verify_summary: verify?.summary || null,
    verify_checks: verify?.checks || [],
    git_diff: diff,
  };
  const criticContextFile = path.join(ctxDir, `critic-context-${run.community}-${run.geo_issue_number}.json`);
  fs.writeFileSync(criticContextFile, JSON.stringify(contextPayload, null, 2));

  const criticOut = path.join(ctxDir, `critic-output-${run.community}-${run.geo_issue_number}.md`);
  const oc = await runOpencode(run, workDir, criticPrompt, criticContextFile, criticOut, {
    label: 'critic',
    timeoutMs: 5 * 60 * 1000,
    captureStdoutTo: criticOut,
    taskLine: '你是 critic,只审不改。不要执行任何 git 操作、不要修改任何文件,审查结论(Markdown)直接 print 到 stdout。',
  });

  if (!oc.ok) {
    log(`  ⚠ critic opencode 失败`);
    return { ok: false, verdict: 'unknown' };
  }

  let body = '';
  if (fs.existsSync(criticOut)) body = fs.readFileSync(criticOut, 'utf-8').slice(0, 4000);
  const verdictMatch = body.match(/Critic 结论\s*[:：]\s*(pass|warn|block)/i);
  const verdict = (verdictMatch && verdictMatch[1].toLowerCase()) || 'unknown';

  let reason = null;
  if (verdictMatch) {
    const tail = body.slice(body.indexOf(verdictMatch[0]) + verdictMatch[0].length);
    for (const line of tail.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith('#')) break;
      reason = t.replace(/^[((]/, '').replace(/[))]$/, '').trim();
      break;
    }
  }
  log(`  🧐 critic verdict=${verdict}${reason ? ` — ${reason.slice(0, 80)}` : ''}`);
  return { ok: true, body, verdict, reason };
}

function shortUrl(u, max = 64) {
  if (!u || u.length <= max) return u;
  try {
    const x = new URL(u);
    return x.hostname + x.pathname.slice(0, max - x.hostname.length - 1) + '…';
  } catch {
    return u.slice(0, max - 1) + '…';
  }
}

function cell(s) {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// 剥裸 `#数字`(`fix #99` / `issue #27` → `fix 99` / `issue 27`)。
// 目的:
//   1) atomgit 把 PR body / title / commit 里裸 `#N` 当成自己仓 issue 自动 cross-link,
//      但这里的 N 通常是 GitHub 协调仓号 / atomgit 上游号,语义不匹配 →
//      错位链到 /issues/N。
//   2) `fix #N` / `fixes #N` 是 atomgit 合并后自动关 issue 的关键字,这里关 issue
//      由 poll-pr-status.yml 4h cron 独占职责,不让 PR 抢。
// 不动:markdown 显式链接 `[issue #27](url)` 里 `#27` 是 link text 不被 atomgit 解析;
//      `#abc` hex 颜色不动;`### Header` 不动(`#` 后非数字)。
function stripIssueRefs(s) {
  if (!s) return s;
  return String(s).replace(/(^|[^a-zA-Z0-9_])#(\d+)\b/g, '$1$2');
}

export function buildPrBody(run, verify, critic, buildInfo) {
  // PR body 开头固定模板:`## 相关 Issue` + `resolve <atomgit issue 完整 URL>` + `___` 分隔
  // (对齐 self-service 06-push-pr.js)。
  // 用完整 URL 而非裸 `#N`:跨仓贴 markdown 时更稳,不会被 atomgit 误解析成其他仓的 issue。
  // auto-close 行为由 atomgit-api.js createPullRequest 内部硬编码的 close_related_issue:false
  // 兜住,合并不会自动关 issue,统一由 poll-pr-status 4h cron 在 PR merge 后关。
  // 上游 PR 必有对应的 atomgit 上游 issue,run.geo_issue_number 缺失视为流程异常直接抛。
  if (!run.geo_issue_number) {
    throw new Error('buildPrBody: run.geo_issue_number 缺失 — 上游 PR body 的"相关 Issue"段是必备的');
  }
  const issueUrl = `https://atomgit.com/${run.portal_owner}/${run.portal_repo}/issues/${run.geo_issue_number}`;

  const verifyBadge = verify?.summary ? [
    verify.summary.fixed > 0 ? `✅ 已修复 ${verify.summary.fixed}` : null,
    verify.summary.still_failing > 0 ? `❌ 未修复 ${verify.summary.still_failing}` : null,
    verify.summary.deferred > 0 ? `⏭ 跳过 ${verify.summary.deferred}` : null,
  ].filter(Boolean).join(' / ') : null;

  const lines = [];
  lines.push('## 相关 Issue', '', `resolve ${issueUrl}`, '', '___', '');
  if (verifyBadge) {
    lines.push(`**Verify**: ${verifyBadge}`, '');
  }
  lines.push(
    `| URL | 问题 |`,
    `| --- | --- |`,
    ...run.urls.map(u => `| [${shortUrl(u.url)}](${u.url}) | ${u.question_id || '-'} |`),
  );

  if (verify?.checks?.length > 0) {
    lines.push('', '**Verify详情**', '', '| URL | 状态 | Before | After |', '| --- | --- | --- | --- |');
    for (const c of verify.checks) {
      const icon = { fixed: '✅', still_failing: '❌', deferred: '⏭', unverifiable: '❓' }[c.status] || '·';
      lines.push(`| [${shortUrl(c.url)}](${c.url}) | ${icon} ${c.status} | ${cell(c.before || '-')} | ${cell(c.after || '-')} |`);
    }
  }

  if (critic?.body) {
    const verdictBadge = { pass: '🟢', warn: '🟡', block: '🔴' }[critic.verdict] || '❓';
    lines.push('', '<details open>', `<summary>📋 代码评审: ${verdictBadge} ${critic.verdict}</summary>`, '', stripIssueRefs(critic.body.slice(0, 3000)), '', '</details>');
  }

  lines.push('', '<sub>由 geo-fix 自动化生成</sub>');
  return lines.join('\n');
}

export async function pushAndPr(run, workDir, verify, critic, buildInfo) {
  // agent 在 workDir 里偶尔会写一些 output*.md 草稿,提交前清掉避免污染 PR diff
  for (const f of fs.readdirSync(workDir)) {
    if (/^output(-.*)?\.md$/i.test(f)) {
      try { fs.unlinkSync(path.join(workDir, f)); } catch {}
    }
  }

  const status = sh('git status --porcelain', { cwd: workDir }).trim();
  if (!status) {
    log('  ⏭ no changes from agent, skipping push');
    return { has_changes: false };
  }
  log(`  📝 agent made ${status.split('\n').length} file change(s)`);

  log('  📦 git add + commit + push');
  sh('git add -A \':!pnpm-workspace.yaml\'', { cwd: workDir });
  const staged = sh('git diff --cached --name-only', { cwd: workDir }).trim();
  if (!staged) {
    log('  ⏭ 暂存区为空(可能全被排除规则过滤), skipping commit & push');
    return { has_changes: false };
  }
  log(`  📑 staged ${staged.split('\n').length} file(s):\n${staged.split('\n').map(s => `      ${s}`).join('\n')}`);
  const msg = `feat(geo): fix discoverability for issue ${run.geo_issue_number} (${run.community})`;
  sh(`git commit -m "${msg}"`, { cwd: workDir });

  const localSha = sh('git rev-parse HEAD', { cwd: workDir }).trim();
  const commitInfo = sh('git log -1 --shortstat --format=%h%x09%s', { cwd: workDir }).trim();
  log(`  📍 local HEAD ${localSha.slice(0, 12)}\n${commitInfo.split('\n').map(s => `      ${s}`).join('\n')}`);

  const remoteBeforeRaw = (() => {
    try { return sh(`git ls-remote origin ${run.branch_name}`, { cwd: workDir }).trim(); }
    catch { return ''; }
  })();
  const remoteBeforeSha = remoteBeforeRaw.split(/\s+/)[0] || '(none)';
  log(`  📍 remote ${run.branch_name} before push: ${remoteBeforeSha === '(none)' ? '(分支不存在)' : remoteBeforeSha.slice(0, 12)}`);

  try {
    // stderr inherit 让 push 进度/错误直接打到 workflow log;stdout pipe 走丢避免污染脚本末尾 JSON 输出
    execSync(`git push -f origin HEAD:${run.branch_name}`, { cwd: workDir, stdio: ['ignore', 'pipe', 'inherit'] });
  } catch (err) {
    log(`  ❌ git push 失败 (exit=${err.status ?? '?'})`);
    throw err;
  }

  const remoteAfterRaw = sh(`git ls-remote origin ${run.branch_name}`, { cwd: workDir }).trim();
  const remoteAfterSha = remoteAfterRaw.split(/\s+/)[0] || '';
  log(`  📍 remote ${run.branch_name} after push: ${remoteAfterSha.slice(0, 12)}`);

  if (remoteAfterSha !== localSha) {
    log(`  ⚠ 警告: remote SHA(${remoteAfterSha.slice(0, 12)}) ≠ local HEAD(${localSha.slice(0, 12)}),push exit 0 但实际 ref 未对齐`);
  } else if (remoteBeforeSha === remoteAfterSha) {
    log(`  ⚠ 警告: remote SHA 推前推后未变(${remoteAfterSha.slice(0, 12)}),实际是 no-op push`);
  } else {
    log(`  ✅ pushed to ${run.branch_name} (${remoteBeforeSha === '(none)' ? '新建分支' : `${remoteBeforeSha.slice(0, 12)} → ${remoteAfterSha.slice(0, 12)}`})`);
  }

  // PR title 不带 `#` —— atomgit 会把 `fix #N` 当成合并自动关 issue 的关键字,
  // 我们要让 poll-pr-status.yml 独占关 issue 职责。issue 关联走 PR body 显式链接(`[issue #N](url)`)。
  const prTitle = `[GEO] fix ${run.geo_issue_number}: ${stripIssueRefs(run.geo_issue_title)}`;
  const prBody = buildPrBody(run, verify, critic, buildInfo);

  const existing = await listPullRequests({
    owner: run.portal_owner,
    repo: run.portal_repo,
    head: run.branch_name,
    state: 'open',
  });

  // atomgit createPR `issue` 字段:填上游 issue 号后,PR 页"关联 Issue" UI 区域会显式
  // 挂上该 issue,比单靠 body 里 markdown 链接稳。仅在 run.geo_issue_number 是正整数
  // 时传(防 0 / NaN 触发 4xx)。
  const upstreamIssueNumber = Number.isInteger(run.geo_issue_number) && run.geo_issue_number > 0
    ? run.geo_issue_number
    : null;

  let pr, action;
  if (Array.isArray(existing) && existing.length > 0) {
    log(`  ♻️ PR existed (#${existing[0].number}), updating`);
    pr = await updatePullRequest({
      owner: run.portal_owner,
      repo: run.portal_repo,
      number: existing[0].number,
      title: prTitle,
      body: prBody,
      issue: upstreamIssueNumber,
    }) || existing[0];
    action = 'updated';
  } else {
    log('  ✨ creating new PR');
    try {
      pr = await createPullRequest({
        owner: run.portal_owner,
        repo: run.portal_repo,
        title: prTitle,
        body: prBody,
        head: run.branch_name,
        base: run.portal_base_branch,
        issue: upstreamIssueNumber,
      });
      action = 'created';
    } catch (err) {
      if (err instanceof PullRequestAlreadyExistsError) {
        log(`  ♻️ atomgit 报已有 PR #${err.existingNumber}`);
        pr = await updatePullRequest({
          owner: run.portal_owner,
          repo: run.portal_repo,
          number: err.existingNumber,
          title: prTitle,
          body: prBody,
          issue: upstreamIssueNumber,
        }) || { number: err.existingNumber };
        action = 'updated';
      } else {
        throw err;
      }
    }
  }

  const prUrl = pr.html_url || pr.url || `https://atomgit.com/${run.portal_owner}/${run.portal_repo}/pulls/${pr.number}`;
  log(`  ✅ PR ${action}: ${prUrl}`);

  return { has_changes: true, pr_url: prUrl, pr_number: pr.number, pr_action: action };
}
