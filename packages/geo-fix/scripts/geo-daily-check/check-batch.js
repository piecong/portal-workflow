#!/usr/bin/env node
// GEO 页面配置检查 — 批量版本,逗号分隔多仓库顺序调用 check-single.js。
// usage: check-batch.js --repo=<urls> [--branch=<b>] [--since=<t>] [--dryRun]
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { _: [] };
  for (const a of argv) {
    if (a.startsWith('--')) {
      const [k, v] = a.replace(/^--/, '').split('=');
      out[k] = v ?? true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function log(prefix, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] ${prefix} ${msg}`);
}

function getRepoName(repoUrl) {
  const url = repoUrl.trim().replace(/\.git$/, '').replace(/^https:\/\/oauth2:[^@]+@/, 'https://');
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]}-${parts[1]}`;
    }
  } catch {}
  const simpleMatch = url.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/);
  if (simpleMatch) {
    return `${simpleMatch[1]}-${simpleMatch[2]}`;
  }
  return url.replace(/[^a-zA-Z0-9_-]/g, '-');
}

async function runCheckSingle(repoUrl, baseArgs, index, total) {
  const scriptPath = path.join(__dirname, 'check-single.js');
  const prefix = `[${index}/${total}]`;
  
  const cmdArgs = [`--repo=${repoUrl}`];
  if (baseArgs.branch) cmdArgs.push(`--branch=${baseArgs.branch}`);
  if (baseArgs.since) cmdArgs.push(`--since=${baseArgs.since}`);
  if (baseArgs.dryRun) cmdArgs.push('--dryRun');
  if (baseArgs.model) cmdArgs.push(`--model=${baseArgs.model}`);
  if (baseArgs.agent) cmdArgs.push(`--agent=${baseArgs.agent}`);
  if (baseArgs.extraArgs) cmdArgs.push(`--extraArgs=${baseArgs.extraArgs}`);
  
  log(prefix, `仓库: ${repoUrl}`);
  log(prefix, `执行: node check-single.js ...`);
  
  const child = spawn('node', [scriptPath, ...cmdArgs], {
    stdio: 'inherit',
    env: process.env,
  });
  
  return new Promise((resolve) => {
    child.on('close', (code) => {
      const success = code === 0;
      log(prefix, success ? '✅ 完成' : `❌ 失败 (code ${code})`);
      resolve({
        repo: repoUrl,
        repoName: getRepoName(repoUrl),
        success,
        code,
      });
    });
    
    child.on('error', (err) => {
      log(prefix, `❌ 启动失败: ${err.message}`);
      resolve({
        repo: repoUrl,
        repoName: getRepoName(repoUrl),
        success: false,
        error: err.message,
      });
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  
  if (!args.repo) {
    log('', `❌ 缺少必要参数: --repo`);
    log('', `用法: node check-batch.js --repo=<repo_urls>`);
    log('', `支持多个仓库，用逗号分隔:`);
    log('', `  --repo=https://atomgit.com/owner1/repo1.git,https://atomgit.com/owner2/repo2.git`);
    log('', `  --repo=owner1/repo1,owner2/repo2`);
    log('', '');
    log('', `可选参数:`);
    log('', `  --branch=<branch>        指定分支 (默认: main)`);
    log('', `  --since=<time>           时间范围 (默认: 1 day ago)`);
    log('', `  --dryRun                 仅检查不生成配置、不提 issue`);
    process.exit(1);
  }
  
  const repos = args.repo.split(',').map(r => r.trim()).filter(r => r);
  
  if (repos.length === 0) {
    log('', `❌ 无有效仓库 URL`);
    process.exit(1);
  }
  
  log('', `检查 ${repos.length} 个仓库: ${repos.map(r => getRepoName(r)).join(', ')}`);
  
  const startTime = Date.now();
  
  const results = [];
  for (let i = 0; i < repos.length; i++) {
    const result = await runCheckSingle(repos[i], args, i + 1, repos.length);
    results.push(result);
  }
  
  const duration = ((Date.now() - startTime) / 1000).toFixed(1);
  
  const succeeded = results.filter(r => r.success);
  const failed = results.filter(r => !r.success);
  
  log('', '');
  log('', `=== 执行汇总 ===`);
  log('', `总仓库数: ${repos.length}`);
  log('', `成功: ${succeeded.length}`);
  log('', `失败: ${failed.length}`);
  log('', `耗时: ${duration}s`);
  
  if (failed.length > 0) {
    log('', `失败仓库:`);
    for (const f of failed) {
      log('', `  - ${f.repoName}: ${f.error || `exit code ${f.code}`}`);
    }
  }
  
  if (failed.length > 0) {
    process.exit(1);
  }
}

main();