// portal 仓持久缓存 clone(多 portal 通用:owner/repo/default_branch 由调用方传入,
// 不假设具体 portal;见 ADR-0018)
//
// 大仓 (例如 openEuler-portal:13471 文件 / 4 GB / 浅克隆需 ~3 min),CI 每次 fresh clone 太贵 →
// self-hosted runner 上持久 cache 在 $HOME/portal-workflow-data/<repo>/
// (旧布局 $HOME/.cache/portal-workflow/portal/<owner>-<repo>/ 已弃用,首次进入时自动清理)
//
// 策略:
// 1) cache 存在且 .git 完整 → fetch + reset --hard origin/<default>,然后切 feature 分支
// 2) cache 损坏或不存在 → 整目录 rm -rf,fresh clone --depth 50
// 3) feature 分支基于 origin/<default> 创建,避免合并冲突
//
// remote URL 用 https://oauth2:$ATOMGIT_TOKEN@atomgit.com/...,token 不进 git config (避免 git log 泄漏)
//   — 用 `git -c http.extraHeader=...` 一次性注入,或者 env GIT_ASKPASS,或者干脆 URL 内联(本仓选 URL 内联,
//     因为 push 走同一个 remote 多次,git config 会保留 token,需要 ON-disk 清理)
//   实际选:URL 内联但每次操作完后把 remote 重置成无 token 形式(下面 stripTokenFromRemote)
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
    // 非捕获模式:git 的 stdout 路由到父 node 的 fd 2(stderr),而不是 fd 1。
    // 否则当本模块被 `OUT=$(node -e "...")`(见 clone-portal action.yml)调用时,
    // git checkout/clone/fetch 打到 stdout 的进度行(如 "branch 'X' set up to track 'origin/...'")
    // 会被 bash command substitution 一并捕获,污染返回值 → GHA $GITHUB_OUTPUT 多行 → 整步骤 fail。
    // workflow log 仍能看到 git 进度(只是分类是 stderr 而已)。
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

// 旧布局 `$HOME/.cache/portal-workflow/` 一次性清理。
// 第一次跑到这里时 rm -rf 整个旧目录(可能几 GB),写一个 sentinel 标记到新 root,
// 之后再调本函数立即 return。任何 IO 失败都 swallow,日志留痕即可 —— 用户可以手动清。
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

async function freshClone({ owner, repo, token, dir, branch, depth = 50 }) {
  const parent = path.dirname(dir);
  await fs.mkdir(parent, { recursive: true });
  await fs.rm(dir, { recursive: true, force: true });
  const url = cloneUrl({ owner, repo, token });
  log(`fresh clone --depth ${depth} --branch ${branch} ${maskedUrl(url)} → ${dir}`);
  // `--depth=N` 隐含 `--single-branch`,默认只拉远端 HEAD。如果 atomgit 仓库 HEAD
  // 跟 portals.yml `default_branch` 不一致(例如 mindspore-portal HEAD 指 master 但
  // 配置说 dev),后续 `git checkout -B feature/issue-N origin/<default_branch>`
  // 会因 `origin/<default_branch>` 不存在而 exit 128。显式 `--branch <default_branch>`
  // 让 clone 拉的就是配置里那条 branch,跟下游 checkout 一致。
  if (!branch) throw new Error('freshClone: branch required');
  await runCmd('git', ['clone', `--depth=${depth}`, '--branch', branch, url, dir], { timeout: 900000 });
  await stripTokenFromRemote(dir, { owner, repo });
}

// clone 完成后把 origin 切回无 token URL,后续每次操作前再临时打 token
async function stripTokenFromRemote(dir, { owner, repo }) {
  try {
    await runCmd('git', ['remote', 'set-url', 'origin', publicRemoteUrl({ owner, repo })], { cwd: dir });
  } catch (e) {
    log(`(stripTokenFromRemote 失败,但已 clone 成功: ${e.message})`);
  }
}

async function refreshCache({ owner, repo, token, dir, defaultBranch }) {
  log(`refresh existing cache ${dir} (branch=${defaultBranch})`);
  const url = cloneUrl({ owner, repo, token });
  try {
    await runCmd('git', ['remote', 'set-url', 'origin', url], { cwd: dir });
    await runCmd('git', ['fetch', '--depth=50', 'origin', defaultBranch], { cwd: dir, timeout: 300000 });
    // `git reset --hard origin/<default>` 永远作用于 HEAD 当前指向的 branch ref。
    // 如果 cache 上次结束时 HEAD 还在 feature/issue-N(上一轮 stage 6 commit 后没切回 master),
    // 这条 reset 会把 feature/issue-N **ref 整个改写成 origin/<default> sha**,
    // 后续即便 recoverFeatureBranch 显式 checkout origin/feature/issue-N,
    // commitAll 的 reset --mixed 又会把它推回 master sha,毒化循环往复。
    // 修法:reset 前先 detach 到 origin/<default>(`-c advice.detachedHead=false` 抑制噪声日志),
    // 这样 reset --hard 改的是 detached HEAD,不会触碰任何 branch ref。
    await runCmd('git', ['-c', 'advice.detachedHead=false', 'checkout', '-f', '--detach', `origin/${defaultBranch}`], { cwd: dir });
    await runCmd('git', ['reset', '--hard', `origin/${defaultBranch}`], { cwd: dir });
    await runCmd('git', ['clean', '-fdx', '-e', 'node_modules'], { cwd: dir });
    await stripTokenFromRemote(dir, { owner, repo });
    return true;
  } catch (e) {
    log(`refresh failed (${e.message}),退回 fresh clone`);
    await stripTokenFromRemote(dir, { owner, repo }).catch(() => {});
    return false;
  }
}

/**
 * 准备 portal 仓 working copy。完成时:
 *   - cache 目录可写 + .git 健康
 *   - HEAD 在 feature/issue-N 分支上 (若 featureBranch 提供)
 *   - origin URL 是无 token 公网形式 (push 时用 pushToRemote 临时打 token)
 * 返回 working dir 绝对路径。
 */
export async function prepareWorkingCopy({
  owner,
  repo,
  defaultBranch = 'master',
  featureBranch,
  cacheRoot = PORTAL_CACHE_ROOT,
} = {}) {
  if (!owner || !repo) throw new Error('prepareWorkingCopy: owner/repo required');
  const token = process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('ATOMGIT_TOKEN not set');

  // 旧布局自动清理:首次进入新布局时,如果 $HOME/.cache/portal-workflow/ 还在(几 GB
  // 浪费),后台 best-effort rm。失败不阻断(用户可手动清),日志里提示一下。
  await migrateLegacyCache();

  // portal clone 目录名:用纯 <repo>(不带 owner 前缀)。多 owner 部署可通过
  // PORTAL_CACHE_DIR 覆盖 cacheRoot 隔离,而不是靠目录名前缀。
  const dir = cacheRoot === PORTAL_CACHE_ROOT
    ? portalCacheDir({ repo })
    : path.join(cacheRoot, repo);
  const gitDir = path.join(dir, '.git');

  if (await dirExists(gitDir)) {
    const ok = await refreshCache({ owner, repo, token, dir, defaultBranch });
    if (!ok) await freshClone({ owner, repo, token, dir, branch: defaultBranch });
  } else {
    await freshClone({ owner, repo, token, dir, branch: defaultBranch });
  }

  if (featureBranch) {
    // -B = create or reset; 起点 origin/<default>
    await runCmd('git', ['checkout', '-B', featureBranch, `origin/${defaultBranch}`], { cwd: dir });
  }
  return dir;
}

/**
 * /retry-pr 时的自愈:cache 被清(spawn git ENOENT 由 cwd 不存在触发)→ fresh clone
 * + 从远端 fetch feature 分支(上一轮失败的 stage 6 push 留下的脏 commit 还在 remote 上,
 * 拿回来后续 commitAll 的 reset --mixed 路径会自动把内容退到 working tree)。
 *
 * 流程:
 *   1) prepareWorkingCopy 不传 featureBranch → 只刷 master(若 .git 在就 fetch+reset,
 *      不在就 fresh clone)
 *   2) 临时把 origin 切成带 token 的 URL,fetch + checkout feature 分支
 *   3) 远端没有 feature 分支 → 抛错,要求 reviewer 跑完整 /accept
 *
 * 返回 working dir 路径。
 */
export async function recoverFeatureBranch({ owner, repo, defaultBranch = 'master', featureBranch, cacheRoot } = {}) {
  if (!featureBranch) throw new Error('recoverFeatureBranch: featureBranch required');
  const token = process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('ATOMGIT_TOKEN not set');

  const dir = await prepareWorkingCopy({ owner, repo, defaultBranch, cacheRoot });
  const url = cloneUrl({ owner, repo, token });
  await runCmd('git', ['remote', 'set-url', 'origin', url], { cwd: dir });
  try {
    // 关键:`git fetch --depth=N origin <branch>`(裸分支名)在 single-branch 浅克隆下
    // 通常只更新 FETCH_HEAD,**不会**创建 refs/remotes/origin/<branch>。
    // 后续 `git checkout -B <branch> origin/<branch>` 就会 exit 128(无此 ref)。
    // 用显式 refspec 强制建立远端跟踪引用,再 checkout。
    const refspec = `+refs/heads/${featureBranch}:refs/remotes/origin/${featureBranch}`;
    try {
      await runCmd('git', ['fetch', '--depth=50', 'origin', refspec], { cwd: dir, timeout: 300000 });
    } catch (e) {
      throw new Error(`远端 ${owner}/${repo} 没有 ${featureBranch} 分支(${e.message}) — cache 已重建但无 feature 分支可恢复,需要 /accept 重头跑`);
    }
    await runCmd('git', ['checkout', '-B', featureBranch, `origin/${featureBranch}`], { cwd: dir });
    log(`✅ 已从远端恢复 ${featureBranch}`);
  } finally {
    await stripTokenFromRemote(dir, { owner, repo }).catch(() => {});
  }
  return dir;
}

/**
 * 临时打开 token push,push 完后立即把 remote 切回公网无 token URL。
 *
 * 单 token 模型(参考 geo-fix/scripts/lib/geo-runner.js):全程用 `ATOMGIT_TOKEN`,
 * push 到不存在的远端分支时 atomgit 会自动建分支,不需要先 ensureRemoteBranch。
 * 早期分 ROBOT_TOKEN(只能推已存在分支) + ATOMGIT_TOKEN(全权)两段权限的做法已废弃 —
 * 实际生产 ROBOT_TOKEN 权限边界没人 audit、新仓还得手工授权,反而成为部署摩擦;权限隔离
 * 由 atomgit 账号本身决定,不在脚本层做。
 */
export async function pushToRemote({ dir, owner, repo, branch, force = true } = {}) {
  const token = process.env.ATOMGIT_TOKEN;
  if (!token) throw new Error('pushToRemote: ATOMGIT_TOKEN required');
  const url = cloneUrl({ owner, repo, token });
  await runCmd('git', ['remote', 'set-url', 'origin', url], { cwd: dir });
  try {
    // 用 `--force` 而非 `--force-with-lease`:
    // 浅克隆 + 显式 refspec fetch 场景下,git 会判定本地 refs/remotes/origin/<branch>
    // "不够新鲜" → stale info 直接 client 端拒绝(根本不联系服务端,误以为是 token 权限问题)。
    // feature/issue-N 是 portal-workflow bot 独占管理的分支:
    //   - workflow concurrency group 按 issue 串行,无并发 push
    //   - 无任何手工 push 入口,reviewer 只看 PR / 改 master
    // 所以纯 force 在此处是安全的。
    // refspec 用 `HEAD:refs/heads/<branch>` 而不是 `<branch>:<branch>`:
    // 远端分支不存在时 atomgit 会按 HEAD 自动创建,无需先 ensureRemoteBranch。
    const args = ['push', force ? '--force' : '', 'origin', `HEAD:refs/heads/${branch}`].filter(Boolean);
    await runCmd('git', args, { cwd: dir, timeout: 300000 });
  } finally {
    await stripTokenFromRemote(dir, { owner, repo }).catch(() => {});
  }
}

export async function commitAll({ dir, message, defaultBranch = 'master' }) {
  // commit author email 必须是 atomgit 平台任一注册账号的邮箱 —
  // atomgit 服务端 hook 会校验,不通过则 reject,错误信息伪装成 "not allowed to push code",
  // 别被误导成 token 权限问题(token 权限是另一道独立的检查)。
  // 注意:author **不要求**等于 token 所属账号,做"代提交"完全可以:
  //   - push 走 ATOMGIT_TOKEN(管理员账号,有该仓 push 权限)
  //   - author 写 w-robot(机器人账号,注册过即可),让 PR 时间线显示自动化提交
  // 所以不硬编码 `bot@portal-workflow.local`(查无此人 → reject),改成读 env:
  //   - workflow yml 里设 GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL = 任一已注册账号信息
  //   - 留 portal-workflow-bot 兜底,纯本地调试时仍能跑(不 push 就不会触发服务端检查)
  // 参考 geo-fix/scripts/lib/geo-runner.js 的单 token 模型(ADR-0020)。
  const authorName = process.env.GIT_AUTHOR_NAME || 'portal-workflow-bot';
  const authorEmail = process.env.GIT_AUTHOR_EMAIL || 'bot@portal-workflow.local';

  // 兜底:若 HEAD 已偏离 origin/<default>(上次 stage 6 已 commit 但 push 后挂掉,/retry-pr 重跑),
  // 先 reset --mixed 把 commit 撤回(改动留在 working tree),再重新 commit + force-push,
  // 避免把上次的脏 commit 重新 push。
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

  // 注:主流程不对 .claude/ / .geo/ / opencode-* 做任何盲清(ADR-0017)。
  // 这些 path 可能是 developer agent 解决 geo 类需求时合法写的内容,也可能已被合进
  // portal master,主流程没有判断哪些是脏数据的语义。维护者偶发想清 working tree
  // 时,直接 SSH 上 runner / 本地 cd 进 portal 仓手动 rm + 起独立 PR。

  await runCmd('git', ['add', '-A'], { cwd: dir });
  // 没改动则跳过 (porcelain 输出空)
  const status = await runCmd('git', ['status', '--porcelain'], { cwd: dir, captureStdout: true });
  if (!status.trim()) {
    log('no changes to commit');
    return false;
  }
  // user.name/email 一次性注入,不写 git config(避免污染共享 cache)。
  // GIT_AUTHOR_* / GIT_COMMITTER_* env 在 spawn 时已继承,但 git 优先级:
  //   `-c user.email=` > $GIT_AUTHOR_EMAIL > git config user.email
  // 所以显式 `-c` 才能稳定覆盖 cache 残留的旧 config。
  await runCmd('git', ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`,
    'commit', '-m', message], { cwd: dir });
  return true;
}

// 注意:用 2 参数 `git diff <ref>` 而非 3 点 `<ref>...HEAD`。
// developer agent 改完代码不 commit(见 stage 03 指令),HEAD 仍 = origin/master,
// 3 点语法只比 commit 历史 → 永远是空 → reviewer 看不到任何改动 → NEEDS_ADJUSTMENT 死循环。
// 2 参数版本拿 working tree 跟 ref 比,包含未 commit 的改动。
//
// 但 `git diff` 默认**不显示 untracked 文件**,而 developer 用 Write 工具新建的文件
// (例如 SigListSkeleton.vue)既没 add 也没 commit。所以在 diff 前先 `git add --intent-to-add -A`:
//   - --intent-to-add 只声明"这些 untracked 文件准备 commit",**不真的 stage 内容**
//   - `git diff` 就能看到新文件的完整内容(以增量行形式)
//   - 后续 stage 6 的 commitAll(`git add -A` + commit)行为完全不变
async function markUntrackedForDiff(dir) {
  try {
    await runCmd('git', ['add', '--intent-to-add', '-A'], { cwd: dir });
  } catch (e) {
    // 空 working tree 时也安全;失败也别阻塞 diff,workflow log 会留痕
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
