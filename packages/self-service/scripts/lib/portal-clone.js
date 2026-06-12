// portal 仓持久缓存 clone(多 portal 通用,详见 ADR-0018)。
// ADR-0032:双 remote 模型 — origin=上游(fetch/rebase 基线),fork=accepter 的 fork(推送)。
// token 走 URL 内联而非 git config,每次操作完 strip 回无 token,避免落盘泄漏。
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PORTAL_CACHE_ROOT, LEGACY_CACHE_ROOT, portalCacheDir } from './work-context.js';

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] portal-clone ${msg}`);
}

function runCmd(cmd, args, { cwd, env, timeout = 600000, captureStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    // git 的 stdout 路由到父 stderr — 本模块被 `OUT=$(node -e ...)` 调用时,
    // git 进度行(branch 'X' set up to track)会污染 command substitution,搞炸 $GITHUB_OUTPUT。
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: captureStdout ? ['ignore', 'pipe', 'inherit'] : ['ignore', 2, 'inherit'],
    });
    let stdout = '';
    if (captureStdout) {
      child.stdout.on('data', (chunk) => (stdout += chunk.toString()));
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} ${args.join(' ')} timeout after ${timeout}ms`));
    }, timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${cmd} ${args.join(' ')} exit ${code}`));
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function dirExists(p) {
  try {
    const s = await fs.stat(p);
    return s.isDirectory();
  } catch {
    return false;
  }
}

function maskedUrl(url) {
  return url.replace(/(https?:\/\/[^:@]+:)([^@]+)(@)/, '$1***$3');
}

function cloneUrl({ owner, repo, token }) {
  if (token) {
    return `https://oauth2:${token}@atomgit.com/${owner}/${repo}.git`;
  }
  return `https://atomgit.com/${owner}/${repo}.git`;
}

function publicRemoteUrl({ owner, repo }) {
  return `https://atomgit.com/${owner}/${repo}.git`;
}

// 旧布局 $HOME/.cache/portal-workflow/ 一次性清理(可能几 GB),写 sentinel 后续 no-op。
async function migrateLegacyCache() {
  const sentinel = path.join(PORTAL_CACHE_ROOT, '.legacy-cleaned');
  try {
    await fs.access(sentinel);
    return; // 已迁移过,后续调用 no-op
  } catch {}
  try {
    await fs.mkdir(PORTAL_CACHE_ROOT, { recursive: true });
    const stat = await fs.stat(LEGACY_CACHE_ROOT).catch(() => null);
    if (stat) {
      log(`迁移旧布局:rm -rf ${LEGACY_CACHE_ROOT}(下次走 fresh clone 到新路径)`);
      await fs.rm(LEGACY_CACHE_ROOT, { recursive: true, force: true });
    }
    await fs.writeFile(sentinel, new Date().toISOString());
  } catch (e) {
    log(`(migrateLegacyCache 失败,继续: ${e.message})`);
  }
}

// clone 上游仓(origin),然后加 fork remote。
// 缓存布局按 <upstreamRepo> 分目录(同上游仓不同 accepter 共享 base cache,feature 分支各自 checkout)。
async function freshClone({ upstreamOwner, upstreamRepo, forkOwner, forkRepo, upstreamToken, forkToken, dir, branch, depth = 50 }) {
  const parent = path.dirname(dir);
  await fs.mkdir(parent, { recursive: true });
  await fs.rm(dir, { recursive: true, force: true });
  const upstreamUrl = cloneUrl({ owner: upstreamOwner, repo: upstreamRepo, token: upstreamToken });
  log(`fresh clone --depth ${depth} --branch ${branch} ${maskedUrl(upstreamUrl)} → ${dir}`);
  if (!branch) throw new Error('freshClone: branch required');
  await runCmd('git', ['clone', `--depth=${depth}`, '--branch', branch, upstreamUrl, dir], { timeout: 900000 });
  await stripTokenFromRemote(dir, 'origin', { owner: upstreamOwner, repo: upstreamRepo });
  // 加 fork remote(accepter 的 fork 仓)
  const forkUrl = cloneUrl({ owner: forkOwner, repo: forkRepo, token: forkToken });
  await runCmd('git', ['remote', 'add', 'fork', forkUrl], { cwd: dir });
  await stripTokenFromRemote(dir, 'fork', { owner: forkOwner, repo: forkRepo });
}

async function stripTokenFromRemote(dir, remoteName, { owner, repo }) {
  try {
    await runCmd('git', ['remote', 'set-url', remoteName, publicRemoteUrl({ owner, repo })], { cwd: dir });
  } catch (e) {
    log(`(stripTokenFromRemote ${remoteName} 失败: ${e.message})`);
  }
}

async function stripAllTokens(dir, { upstreamOwner, upstreamRepo, forkOwner, forkRepo }) {
  await stripTokenFromRemote(dir, 'origin', { owner: upstreamOwner, repo: upstreamRepo }).catch(() => {});
  await stripTokenFromRemote(dir, 'fork', { owner: forkOwner, repo: forkRepo }).catch(() => {});
}

async function refreshCache({ upstreamOwner, upstreamRepo, forkOwner, forkRepo, upstreamToken, forkToken, dir, defaultBranch }) {
  log(`refresh existing cache ${dir} (branch=${defaultBranch})`);
  const upstreamUrl = cloneUrl({ owner: upstreamOwner, repo: upstreamRepo, token: upstreamToken });
  const forkUrl = cloneUrl({ owner: forkOwner, repo: forkRepo, token: forkToken });
  try {
    // origin 指上游,fetch base 分支
    await runCmd('git', ['remote', 'set-url', 'origin', upstreamUrl], { cwd: dir });
    await runCmd('git', ['fetch', '--depth=50', 'origin', defaultBranch], { cwd: dir, timeout: 300000 });
    await runCmd('git', ['-c', 'advice.detachedHead=false', 'checkout', '-f', '--detach', `origin/${defaultBranch}`], { cwd: dir });
    await runCmd('git', ['reset', '--hard', `origin/${defaultBranch}`], { cwd: dir });
    await runCmd('git', ['clean', '-fdx', '-e', 'node_modules'], { cwd: dir });
    // fork remote 也要确保 URL 正确(accepter 可能变了)
    try {
      await runCmd('git', ['remote', 'set-url', 'fork', forkUrl], { cwd: dir });
    } catch {
      // fork remote 不存在(旧 cache),加一个
      await runCmd('git', ['remote', 'add', 'fork', forkUrl], { cwd: dir });
    }
    await stripAllTokens(dir, { upstreamOwner, upstreamRepo, forkOwner, forkRepo });
    return true;
  } catch (e) {
    log(`refresh failed (${e.message}),退回 fresh clone`);
    await stripAllTokens(dir, { upstreamOwner, upstreamRepo, forkOwner, forkRepo }).catch(() => {});
    return false;
  }
}

// 返回 working dir。完成时 .git 健康、HEAD 在 featureBranch 上(若传)、origin/fork 是无 token URL。
// ADR-0032:origin=上游(fetch 基线),fork=accepter 的 fork(推送目标)。
// ATOMGIT_ACCEPTER_TOKEN 用于 fork 操作;ATOMGIT_ROBOT_TOKEN 用于 upstream fetch。
// ATOMGIT_FORK_OWNER + ATOMGIT_FORK_REPO 指明 accepter 的 fork 仓位置。
export async function prepareWorkingCopy({
  owner,
  repo,
  defaultBranch = 'master',
  featureBranch,
  cacheRoot = PORTAL_CACHE_ROOT,
} = {}) {
  if (!owner || !repo) throw new Error('prepareWorkingCopy: owner/repo required');
  const upstreamToken = process.env.ATOMGIT_ROBOT_TOKEN;
  if (!upstreamToken) throw new Error('ATOMGIT_ROBOT_TOKEN not set');
  const forkToken = process.env.ATOMGIT_ACCEPTER_TOKEN;
  if (!forkToken) throw new Error('ATOMGIT_ACCEPTER_TOKEN not set — ADR-0032 fork model requires accepter token');
  const forkOwner = process.env.ATOMGIT_FORK_OWNER;
  const forkRepo = process.env.ATOMGIT_FORK_REPO;
  if (!forkOwner || !forkRepo) throw new Error('ATOMGIT_FORK_OWNER / ATOMGIT_FORK_REPO not set — accepter fork identity required');

  await migrateLegacyCache();

  const dir = cacheRoot === PORTAL_CACHE_ROOT
    ? portalCacheDir({ repo })
    : path.join(cacheRoot, repo);
  const gitDir = path.join(dir, '.git');

  if (await dirExists(gitDir)) {
    const ok = await refreshCache({ upstreamOwner: owner, upstreamRepo: repo, forkOwner, forkRepo, upstreamToken, forkToken, dir, defaultBranch });
    if (!ok) await freshClone({ upstreamOwner: owner, upstreamRepo: repo, forkOwner, forkRepo, upstreamToken, forkToken, dir, branch: defaultBranch });
  } else {
    await freshClone({ upstreamOwner: owner, upstreamRepo: repo, forkOwner, forkRepo, upstreamToken, forkToken, dir, branch: defaultBranch });
  }

  if (featureBranch) {
    // feature 分支基于 upstream(origin)最新 default,不基于 fork(可能过时)
    await runCmd('git', ['checkout', '-B', featureBranch, `origin/${defaultBranch}`], { cwd: dir });
  }
  // ADR-0032:覆盖 local git config 的 user.name/email — 自托管 runner 全局 config 可能是 w-robot,
  // local config 优先级高于 GIT_AUTHOR_* env,developer agent 的 git commit 会用 local config 而非 env。
  const authorName = process.env.GIT_AUTHOR_NAME || 'portal-workflow-bot';
  const authorEmail = process.env.GIT_AUTHOR_EMAIL || 'bot@portal-workflow.local';
  await runCmd('git', ['config', 'user.name', authorName], { cwd: dir });
  await runCmd('git', ['config', 'user.email', authorEmail], { cwd: dir });
  return dir;
}

// /retry-pr 自愈:从 fork remote 恢复 feature 分支。
export async function recoverFeatureBranch({ owner, repo, defaultBranch = 'master', featureBranch, cacheRoot } = {}) {
  if (!featureBranch) throw new Error('recoverFeatureBranch: featureBranch required');
  const forkToken = process.env.ATOMGIT_ACCEPTER_TOKEN;
  if (!forkToken) throw new Error('ATOMGIT_ACCEPTER_TOKEN not set');
  const forkOwner = process.env.ATOMGIT_FORK_OWNER;
  const forkRepo = process.env.ATOMGIT_FORK_REPO;
  if (!forkOwner || !forkRepo) throw new Error('ATOMGIT_FORK_OWNER / ATOMGIT_FORK_REPO not set');

  const dir = await prepareWorkingCopy({ owner, repo, defaultBranch, cacheRoot });
  const forkUrl = cloneUrl({ owner: forkOwner, repo: forkRepo, token: forkToken });
  await runCmd('git', ['remote', 'set-url', 'fork', forkUrl], { cwd: dir });
  try {
    const refspec = `+refs/heads/${featureBranch}:refs/remotes/fork/${featureBranch}`;
    try {
      await runCmd('git', ['fetch', '--depth=50', 'fork', refspec], { cwd: dir, timeout: 300000 });
    } catch (e) {
      throw new Error(`fork ${forkOwner}/${forkRepo} 没有 ${featureBranch} 分支(${e.message}) — 需 /accept 重头跑`);
    }
    await runCmd('git', ['checkout', '-B', featureBranch, `fork/${featureBranch}`], { cwd: dir });
    log(`✅ 已从 fork 恢复 ${featureBranch}`);
  } finally {
    await stripAllTokens(dir, { upstreamOwner: owner, upstreamRepo: repo, forkOwner, forkRepo }).catch(() => {});
  }
  return dir;
}

// ADR-0032:push 到 fork remote(accepter 的 fork 仓),不再推上游。
// ATOMGIT_ACCEPTER_TOKEN 注入 fork URL;ATOMGIT_FORK_OWNER/ATOMGIT_FORK_REPO 指明目标。
export async function pushToRemote({ dir, owner, repo, branch, force = true } = {}) {
  const forkToken = process.env.ATOMGIT_ACCEPTER_TOKEN;
  if (!forkToken) throw new Error('pushToRemote: ATOMGIT_ACCEPTER_TOKEN required');
  const forkOwner = process.env.ATOMGIT_FORK_OWNER;
  const forkRepo = process.env.ATOMGIT_FORK_REPO;
  if (!forkOwner || !forkRepo) throw new Error('pushToRemote: ATOMGIT_FORK_OWNER / ATOMGIT_FORK_REPO required');
  const forkUrl = cloneUrl({ owner: forkOwner, repo: forkRepo, token: forkToken });
  await runCmd('git', ['remote', 'set-url', 'fork', forkUrl], { cwd: dir });
  try {
    const args = ['push', force ? '--force' : '', 'fork', `HEAD:refs/heads/${branch}`].filter(Boolean);
    await runCmd('git', args, { cwd: dir, timeout: 300000 });
  } finally {
    await stripAllTokens(dir, { upstreamOwner: owner, upstreamRepo: repo, forkOwner, forkRepo }).catch(() => {});
  }
}

// stage 07 /incorporate-review 入口:fetch + rebase 让单 commit 永远 sit on origin/<default> 最新。
// 不直接走 commitAll 的 reset --mixed 路径,否则 master 漂移 + add -A 会 silent revert 上游变更。
//
// 三种结果:up-to-date / auto-merged 直接通过;conflict 时 abort + reset 到 master 新版,
// 非冲突文件 checkout 回我们版本,冲突文件保持 master 新版等 developer 看 conflictFiles 重写。
export async function rebaseOntoDefault({ dir, owner, repo, defaultBranch = 'master' } = {}) {
  if (!dir) throw new Error('rebaseOntoDefault: dir required');
  if (!owner || !repo) throw new Error('rebaseOntoDefault: owner/repo required');
  const upstreamToken = process.env.ATOMGIT_ROBOT_TOKEN;
  if (!upstreamToken) throw new Error('rebaseOntoDefault: ATOMGIT_ROBOT_TOKEN required');
  const forkOwner = process.env.ATOMGIT_FORK_OWNER;
  const forkRepo = process.env.ATOMGIT_FORK_REPO;

  // fetch 从 upstream(origin),不是 fork
  const upstreamUrl = cloneUrl({ owner, repo, token: upstreamToken });
  await runCmd('git', ['remote', 'set-url', 'origin', upstreamUrl], { cwd: dir });

  try {
    await runCmd('git', ['fetch', '--depth=50', 'origin', defaultBranch], {
      cwd: dir,
      timeout: 300000,
    });

    const upstreamSha = (
      await runCmd('git', ['rev-parse', `origin/${defaultBranch}`], { cwd: dir, captureStdout: true })
    ).trim();
    const headSha = (
      await runCmd('git', ['rev-parse', 'HEAD'], { cwd: dir, captureStdout: true })
    ).trim();

    let headParent = '';
    try {
      headParent = (
        await runCmd('git', ['rev-parse', 'HEAD^'], { cwd: dir, captureStdout: true })
      ).trim();
    } catch {
      headParent = '';
    }

    if (headParent && headParent === upstreamSha) {
      log(`up-to-date: HEAD^ 已是 origin/${defaultBranch} (${upstreamSha.slice(0, 8)}),无需 rebase`);
      return { rebased: false, reason: 'up-to-date', upstream_sha: upstreamSha, conflictFiles: [] };
    }

    log(`rebase HEAD (${headSha.slice(0, 8)}) onto origin/${defaultBranch} (${upstreamSha.slice(0, 8)})`);
    try {
      await runCmd('git', ['rebase', `origin/${defaultBranch}`], { cwd: dir });
      log(`✅ rebase 成功`);
      return { rebased: true, reason: 'auto-merged', upstream_sha: upstreamSha, conflictFiles: [] };
    } catch (rebaseErr) {
      log(`⚠️ rebase 冲突:${rebaseErr.message}`);
      let conflictPathsRaw = '';
      try {
        conflictPathsRaw = await runCmd(
          'git',
          ['diff', '--name-only', '--diff-filter=U'],
          { cwd: dir, captureStdout: true }
        );
      } catch (e) {
        log(`(列冲突文件失败: ${e.message})`);
      }
      const conflictPaths = conflictPathsRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      const conflictDetails = [];
      for (const p of conflictPaths) {
        const ours = await runCmd('git', ['show', `${headSha}:${p}`], { cwd: dir, captureStdout: true }).catch(
          () => ''
        );
        const theirs = await runCmd('git', ['show', `${upstreamSha}:${p}`], {
          cwd: dir,
          captureStdout: true,
        }).catch(() => '');
        conflictDetails.push({
          path: p,
          ours_excerpt: excerptForFeedback(ours, 60),
          theirs_excerpt: excerptForFeedback(theirs, 60),
        });
      }

      await runCmd('git', ['rebase', '--abort'], { cwd: dir }).catch((e) => {
        log(`(rebase --abort 失败,继续: ${e.message})`);
      });

      const ourFilesRaw = await runCmd(
        'git',
        ['diff', '--name-only', `${upstreamSha}..${headSha}`],
        { cwd: dir, captureStdout: true }
      ).catch(() => '');
      const ourFiles = ourFilesRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      const conflictSet = new Set(conflictPaths);
      const nonConflictFiles = ourFiles.filter((f) => !conflictSet.has(f));

      await runCmd('git', ['reset', '--hard', `origin/${defaultBranch}`], { cwd: dir });
      for (const f of nonConflictFiles) {
        try {
          await runCmd('git', ['checkout', headSha, '--', f], { cwd: dir });
        } catch (e) {
          log(`(checkout ${f} from ${headSha.slice(0, 8)} 失败,跳过: ${e.message})`);
        }
      }
      log(
        `已 reset 到 origin/${defaultBranch};` +
          `${nonConflictFiles.length} 非冲突文件恢复我们版本;` +
          `${conflictPaths.length} 冲突文件保持 master 新版`
      );

      return {
        rebased: false,
        reason: 'conflict',
        upstream_sha: upstreamSha,
        conflictFiles: conflictDetails,
        nonConflictFiles,
      };
    }
  } finally {
    if (forkOwner && forkRepo) {
      await stripAllTokens(dir, { upstreamOwner: owner, upstreamRepo: repo, forkOwner, forkRepo }).catch(() => {});
    } else {
      await stripTokenFromRemote(dir, 'origin', { owner, repo }).catch(() => {});
    }
  }
}

function excerptForFeedback(s, n = 60) {
  if (!s) return '_(文件不存在或读取失败)_';
  const lines = s.split('\n');
  if (lines.length <= n) return s;
  return lines.slice(0, n).join('\n') + `\n... (truncated, total ${lines.length} lines)`;
}

export async function commitAll({ dir, message, defaultBranch = 'master' }) {
  // GIT_AUTHOR_EMAIL 必须是 atomgit 已注册账号邮箱 — 服务端 hook 校验失败会伪装成
  // "not allowed to push code"。author 可以跟 push token 账号不同(代提交模型)。
  const authorName = process.env.GIT_AUTHOR_NAME || 'portal-workflow-bot';
  const authorEmail = process.env.GIT_AUTHOR_EMAIL || 'bot@portal-workflow.local';

  // /retry-pr 兜底:上轮 commit 但 push 挂掉留下的脏 commit,reset --mixed 撤掉重做。
  try {
    const headSha = await runCmd('git', ['rev-parse', 'HEAD'], { cwd: dir, captureStdout: true });
    const baseSha = await runCmd('git', ['rev-parse', `origin/${defaultBranch}`], { cwd: dir, captureStdout: true });
    if (headSha.trim() && baseSha.trim() && headSha.trim() !== baseSha.trim()) {
      log(`HEAD (${headSha.trim().slice(0,8)}) ≠ origin/${defaultBranch} (${baseSha.trim().slice(0,8)}),reset --mixed 重做 commit`);
      await runCmd('git', ['reset', '--mixed', `origin/${defaultBranch}`], { cwd: dir });
    }
  } catch (e) {
    log(`(HEAD/origin 比对失败,跳过 reset: ${e.message})`);
  }

  // 不盲清 .claude/ / .geo/ / opencode-*(ADR-0017)— 可能是 developer 合法产物。
  await runCmd('git', ['add', '-A'], { cwd: dir });
  const status = await runCmd('git', ['status', '--porcelain'], { cwd: dir, captureStdout: true });
  if (!status.trim()) {
    log('no changes to commit');
    return false;
  }
  // -c user.email 优先级高于 env 和 git config,稳定覆盖共享 cache 里的残留 config。
  const coAuthoredBy = `\nCo-Authored-By: ${process.env.AI_AGENT || 'OpenCode'}`;
  await runCmd('git', ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`,
    'commit', '-m', message + coAuthoredBy], { cwd: dir });
  return true;
}

// developer 改完不 commit,HEAD 仍 = origin/master → 3 点 diff 永远空。
// 必须用 2 参数 git diff <ref> 拿 working tree 比;前置 --intent-to-add 让 untracked 文件也出现在 diff。
async function markUntrackedForDiff(dir) {
  try {
    await runCmd('git', ['add', '--intent-to-add', '-A'], { cwd: dir });
  } catch (e) {
    log(`(git add --intent-to-add 失败,继续算 diff: ${e.message})`);
  }
}

export async function diffAgainstDefault({ dir, defaultBranch = 'master' }) {
  await markUntrackedForDiff(dir);
  return runCmd('git', ['diff', '--stat', `origin/${defaultBranch}`], {
    cwd: dir,
    captureStdout: true,
  });
}

export async function fullDiff({ dir, defaultBranch = 'master' }) {
  await markUntrackedForDiff(dir);
  return runCmd('git', ['diff', `origin/${defaultBranch}`], {
    cwd: dir,
    captureStdout: true,
  });
}
