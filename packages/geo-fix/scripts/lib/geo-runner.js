// geo-fix stages/02..05 共享的 runner 工具。
// 所有 log 走 stderr — stage 脚本末尾输出 JSON,stdout 污染会让上层解析炸。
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

// ADR-0032:if accepter identity available,override GIT_AUTHOR_* with accepter info.
const _forkOwner = process.env.ATOMGIT_FORK_OWNER;
const _userTokensRaw = process.env.ATOMGIT_USER_TOKENS;
if (_forkOwner && _userTokensRaw) {
  try {
    const parsed = JSON.parse(_userTokensRaw);
    let _email = null;
    if (Array.isArray(parsed)) {
      const hit = parsed.find(e => e.atomgit_id?.toLowerCase() === _forkOwner.toLowerCase());
      if (hit) _email = hit.atomgit_email;
    } else if (typeof parsed === 'object') {
      const val = parsed[_forkOwner] || parsed[_forkOwner.toLowerCase()];
      if (typeof val === 'string') { _email = null; }
      else if (typeof val === 'object') { _email = val.email; }
    }
    if (_email) {
      process.env.GIT_AUTHOR_NAME = _forkOwner;
      process.env.GIT_AUTHOR_EMAIL = _email;
      process.env.GIT_COMMITTER_NAME = _forkOwner;
      process.env.GIT_COMMITTER_EMAIL = _email;
      log(`ADR-0032: GIT_AUTHOR=${_forkOwner}/${_email}`);
    } else {
      process.env.GIT_AUTHOR_NAME = _forkOwner;
      process.env.GIT_COMMITTER_NAME = _forkOwner;
      log(`ADR-0032: GIT_AUTHOR_NAME=${_forkOwner} (no email in token map, using default email)`);
    }
  } catch { /* ignore */ }
}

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

// 标准路径:build-fix-tasks 产出 problems[] + urls[]。
// sniff 路径:issue body 非标准,01-parse 透传 issue_body 让 agent 自己读描述决定改什么。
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
    sniff_mode: input.sniff_mode === true,
    issue_body: input.issue_body || null,
  };
}

export function portalCacheDir(run) {
  const base = process.env.GEO_PORTAL_CACHE_DIR || path.join(process.env.HOME || '/tmp', '.cache/geo-bot/portals');
  return path.join(base, `${run.portal_owner}-${run.portal_repo}`);
}

export function clonePortal(run) {
  const upstreamToken = process.env.ATOMGIT_ROBOT_TOKEN;
  if (!upstreamToken) throw new Error('ATOMGIT_ROBOT_TOKEN missing');
  const forkToken = process.env.ATOMGIT_ACCEPTER_TOKEN
  if (!forkToken) throw new Error('ATOMGIT_ACCEPTER_TOKEN missing — ADR-0032 fork model');
  const forkOwner = process.env.ATOMGIT_FORK_OWNER
  const forkRepo = process.env.ATOMGIT_FORK_REPO
  if (!forkOwner || !forkRepo) throw new Error('ATOMGIT_FORK_OWNER / ATOMGIT_FORK_REPO missing')

  const upstreamUrl = `https://oauth2:${upstreamToken}@atomgit.com/${run.portal_owner}/${run.portal_repo}.git`;
  const forkUrl = `https://oauth2:${forkToken}@atomgit.com/${forkOwner}/${forkRepo}.git`;
  const publicUpstreamUrl = `https://atomgit.com/${run.portal_owner}/${run.portal_repo}.git`;
  const publicForkUrl = `https://atomgit.com/${forkOwner}/${forkRepo}.git`;
  const workDir = portalCacheDir(run);
  const base = run.portal_base_branch;

  log(`  📁 portal cache dir: ${workDir}`);
  fs.mkdirSync(path.dirname(workDir), { recursive: true });

  const hasCache = fs.existsSync(path.join(workDir, '.git'));
  if (hasCache) {
    log('  ♻️  cache exists, refreshing...');
    tryRun(`git remote set-url origin ${upstreamUrl}`, { cwd: workDir });
    tryRun(`git fetch --depth=1 origin ${base}`, { cwd: workDir });
    tryRun(`git checkout -B ${base} origin/${base}`, { cwd: workDir });
    tryRun(`git reset --hard origin/${base}`, { cwd: workDir });
    tryRun(`git clean -fdx`, { cwd: workDir });
    try {
      const leftovers = sh(`git for-each-ref --format='%(refname:short)' refs/heads/`, { cwd: workDir })
        .split('\n').map(s => s.trim()).filter(b => b && b !== base);
      for (const b of leftovers) tryRun(`git branch -D ${b}`, { cwd: workDir });
    } catch {}
    try {
      tryRun(`git remote set-url fork ${forkUrl}`, { cwd: workDir });
    } catch {
      tryRun(`git remote add fork ${forkUrl}`, { cwd: workDir });
    }
  }

  if (!fs.existsSync(path.join(workDir, '.git'))) {
    log(`  📥 fresh clone upstream + fork remote`);
    const t0 = Date.now();
    sh(`git clone --depth=1 --branch=${base} ${upstreamUrl} ${workDir}`);
    log(`  ✅ cloned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    tryRun(`git remote add fork ${forkUrl}`, { cwd: workDir });
  }

  tryRun(`git remote set-url origin ${publicUpstreamUrl}`, { cwd: workDir });
  tryRun(`git remote set-url fork ${publicForkUrl}`, { cwd: workDir });
  // ADR-0032:覆盖 local git config — 自托管 runner 全局 config 可能是 w-robot,
  // local config 优先级高于 GIT_AUTHOR_* env,opencode 的 git commit 会用 local config。
  const authorName = process.env.GIT_AUTHOR_NAME || 'w-robot';
  const authorEmail = process.env.GIT_AUTHOR_EMAIL || '827900127@qq.com';
  tryRun(`git config user.name "${authorName}"`, { cwd: workDir });
  tryRun(`git config user.email "${authorEmail}"`, { cwd: workDir });
  return workDir;
}

export function runOpencode(run, workDir, agentFile, contextFile, outputFile, options = {}) {
  const opencode = process.env.OPENCODE_BIN || 'opencode';
  const model = process.env.AI_MODEL || 'alibaba-cn/glm-5.1';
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

// 剥裸 `#N` — atomgit 会当成自己仓 issue 自动 cross-link,且 `fix #N` 触发合并自动关 issue
// (关 issue 归 poll-pr-status 独占)。markdown link / 颜色 / header 不动。
function stripIssueRefs(s) {
  if (!s) return s;
  return String(s).replace(/(^|[^a-zA-Z0-9_])#(\d+)\b/g, '$1$2');
}

export function buildPrBody(run, verify, critic, buildInfo) {
  // 跟 self-service 06-push-pr.js 对齐:resolve <完整 URL>,而非裸 #N。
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
  // agent 偶发写 output*.md 草稿到 workDir,提交前清掉避免污染 PR diff。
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

  const forkToken = process.env.ATOMGIT_ACCEPTER_TOKEN;
  const forkOwner = process.env.ATOMGIT_FORK_OWNER;
  const forkRepo = process.env.ATOMGIT_FORK_REPO;
  if (!forkToken || !forkOwner || !forkRepo) throw new Error('pushAndPr: ATOMGIT_ACCEPTER_TOKEN / ATOMGIT_FORK_OWNER / ATOMGIT_FORK_REPO required');
  const forkUrl = `https://oauth2:${forkToken}@atomgit.com/${forkOwner}/${forkRepo}.git`;

  const remoteBeforeRaw = (() => {
    try { return sh(`git ls-remote fork ${run.branch_name}`, { cwd: workDir }).trim(); }
    catch { return ''; }
  })();
  const remoteBeforeSha = remoteBeforeRaw.split(/\s+/)[0] || '(none)';
  log(`  📍 remote ${run.branch_name} before push: ${remoteBeforeSha === '(none)' ? '(分支不存在)' : remoteBeforeSha.slice(0, 12)}`);

  try {
    sh(`git remote set-url fork ${forkUrl}`, { cwd: workDir });
    // stderr inherit 让 push 进度直通 workflow log;stdout pipe 避免污染脚本末尾 JSON。
    execSync(`git push -f fork HEAD:${run.branch_name}`, { cwd: workDir, stdio: ['ignore', 'pipe', 'inherit'] });
    sh(`git remote set-url fork https://atomgit.com/${forkOwner}/${forkRepo}.git`, { cwd: workDir });
  } catch (err) {
    sh(`git remote set-url fork https://atomgit.com/${forkOwner}/${forkRepo}.git`, { cwd: workDir });
    log(`  ❌ git push 失败 (exit=${err.status ?? '?'})`);
    throw err;
  }

  const remoteAfterRaw = sh(`git ls-remote fork ${run.branch_name}`, { cwd: workDir }).trim();
  const remoteAfterSha = remoteAfterRaw.split(/\s+/)[0] || '';
  log(`  📍 remote ${run.branch_name} after push: ${remoteAfterSha.slice(0, 12)}`);

  if (remoteAfterSha !== localSha) {
    log(`  ⚠ 警告: remote SHA(${remoteAfterSha.slice(0, 12)}) ≠ local HEAD(${localSha.slice(0, 12)}),push exit 0 但实际 ref 未对齐`);
  } else if (remoteBeforeSha === remoteAfterSha) {
    log(`  ⚠ 警告: remote SHA 推前推后未变(${remoteAfterSha.slice(0, 12)}),实际是 no-op push`);
  } else {
    log(`  ✅ pushed to ${run.branch_name} (${remoteBeforeSha === '(none)' ? '新建分支' : `${remoteBeforeSha.slice(0, 12)} → ${remoteAfterSha.slice(0, 12)}`})`);
  }

  // 不带 `#` — 防 atomgit `fix #N` 触发合并自动关 issue(归 poll-pr-status 独占)。
  const prTitle = `[GEO] fix ${run.geo_issue_number}: ${stripIssueRefs(run.geo_issue_title)}`;
  const prBody = buildPrBody(run, verify, critic, buildInfo);

  // ADR-0032:AtomGit 跨仓 PR 需要两个必填参数:
  //   head=username:branch(如 piecong:geo/fix-X) — 跨仓 PR head 格式,裸分支名 AtomGit 只在上游找返回 404
  //   fork_path=owner/repo(如 piecong/vue-test-workflow) — 指定 fork 仓库,跨仓必填
  const prHead = `${forkOwner}:${run.branch_name}`;
  const forkPath = `${forkOwner}/${forkRepo}`;
  const existing = await listPullRequests({
    owner: run.portal_owner,
    repo: run.portal_repo,
    head: prHead,
    state: 'open',
    accepterToken: true,
    forkPath,
  });

  // issue 字段触发 atomgit "关联 Issue" UI 区域,比 body 里 markdown 链接稳。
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
      accepterToken: true,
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
        head: prHead,
        base: run.portal_base_branch,
        issue: upstreamIssueNumber,
        accepterToken: true,
        forkPath,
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
          accepterToken: true,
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
