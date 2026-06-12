// portal-workflow 本仓(GitHub 侧)的 git 小封装,给 retrospect 的 workflow-prompt PR 用。
// portal 仓(AtomGit)那条路径用 portal-clone.js,不走这里。
//
// 前提:actions/checkout 默认 persist-credentials=true,origin 已带 GITHUB_TOKEN,可直接 push。
// commit author/committer 取 workflow 注入的 GIT_AUTHOR_*/GIT_COMMITTER_* env。
import { spawn } from 'node:child_process';

function git(args, { cwd, captureStdout = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`git ${args.join(' ')} exit ${code}: ${err.trim() || out.trim()}`));
      } else {
        resolve(captureStdout ? out : '');
      }
    });
  });
}

export async function repoToplevel(cwd = process.cwd()) {
  return (await git(['rev-parse', '--show-toplevel'], { cwd })).trim();
}

// git status --porcelain → 改动文件相对路径列表(含未跟踪)。重命名取目标名。
// 必须 --untracked-files=all:默认 -unormal 会把"整个新目录"折叠成单条 `dir/`(如 doc-editor
// 新建 rules/ 目录写 rules/styling.md → 默认只报 `rules/`),路径白名单按 .md 后缀判定时
// `rules/` 会被误判越界、整体回滚。-uall 展开成逐个文件(`rules/styling.md`)才正确。
export async function changedFiles(dir) {
  const raw = await git(['status', '--porcelain', '--untracked-files=all'], { cwd: dir });
  const files = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let p = line.slice(3); // 去掉 XY + 空格
    if (p.includes(' -> ')) p = p.split(' -> ').pop();
    files.push(p.replace(/^"|"$/g, '').trim());
  }
  return files;
}

// 丢弃本仓工作树改动(违规越界时回滚)。best-effort。
export async function discardChanges(dir) {
  try {
    await git(['checkout', '--', '.'], { cwd: dir });
  } catch {
    /* ignore */
  }
  try {
    await git(['clean', '-fd', '--', 'packages'], { cwd: dir }); // 只清 packages 下新增文件,不碰 runner 其它产物
  } catch {
    /* ignore */
  }
}

// 建分支 + add -A + commit + 强推。返回 false 表示无改动可提。
export async function commitAndPushBranch({ dir, branch, message }) {
  const authorName = process.env.GIT_AUTHOR_NAME || 'portal-workflow-bot';
  const authorEmail = process.env.GIT_AUTHOR_EMAIL || 'bot@portal-workflow.local';
  const coAuthoredBy = `\nCo-Authored-By: ${process.env.AI_AGENT || 'OpenCode'}`;
  await git(['checkout', '-B', branch], { cwd: dir });
  await git(['add', '-A'], { cwd: dir });
  const status = await git(['status', '--porcelain'], { cwd: dir });
  if (!status.trim()) return false;
  await git(['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', message + coAuthoredBy], { cwd: dir, captureStdout: false });
  // 强推:retrospect/issue-N 分支由 bot 独占,重跑覆盖,幂等。
  await git(['push', '--force', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir, captureStdout: false });
  return true;
}
