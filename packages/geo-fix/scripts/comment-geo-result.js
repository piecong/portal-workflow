#!/usr/bin/env node
// 给 GH 协调 issue 切 stage label + 发修复结果评论(geo-fix 流的可观测信号)。
//
// 历史包袱:这个脚本曾经同时回评 atomgit 上游 issue + GH mirror。ADR-0025 之后:
//   - 修复结果信息进 PR 描述(05-push-pr.js 用 geo-runner.buildPrBody 拼)
//   - atomgit 上游 issue 不再自动回评 — 上游 reviewer 直接看 PR
//   - 本脚本只剩 GH mirror 端:setStageLabel + addIssueComment(同 self-service 风格)
//
// 调用方:execute-fix-runs.js / dry-run 路径(stage 化主链路已经直接调
// geo-runner.pushAndPr + comment-geo-stage.js,不走这里)。
import {
  addIssueComment as ghAddIssueComment,
  setStageLabel as ghSetStageLabel,
} from '../../self-service/scripts/lib/github-api.js';
import { GEO_PROCESSED_MARKER, GEO_SKIP_NO_URLS, GEO_SKIP_NO_PROBLEMS } from './lib/geo-markers.js';
import { parseArgs, log, readInput } from './lib/utils.js';

// geo 流末端 stage 映射:
//   - skip(扫描/任务构建判定跳过)→ geo-skipped
//   - pr_created / no_changes → 两种成功终态
//   - error / agent_failed / verify_failed / critic_blocked → 都归 failed,
//     具体原因看评论内容
// 这些 label 名故意不进 packages/self-service/config/stages.yml(self-service 是
// 线性 stage:requirement→...→pr-created;geo 是 scan/fix/result 分支,语义不同,
// 不强行合一)
function pickGeoStage(result) {
  if (result && result.skip) return 'stage:geo-skipped';
  switch (result?.status) {
    case 'pr_created':
      return 'stage:geo-pr-created';
    case 'no_changes':
      return 'stage:geo-no-changes';
    case 'error':
    case 'agent_failed':
    case 'verify_failed':
    case 'critic_blocked':
      return 'stage:geo-failed';
    default:
      return null;
  }
}

function buildComment(result) {
  const lines = [];
  const issueNum = result.issue_number || result.issue?.number;
  const issueUrl = result.issue_url || result.issue?.url;

  if (result.skip) {
    lines.push('## ⏭ GEO 处理跳过');
    lines.push('');
    lines.push(`**原因**: ${result.skip_reason}`);
    lines.push('');
    if (issueUrl) {
      lines.push(`> 关联issue: [#${issueNum}](${issueUrl})`);
    }
    lines.push('');
    lines.push('本次不做修复处理。如需重新处理，请更新issue内容后删除本评论。');
    lines.push('');
    const marker = result.skip_reason?.includes('无官网URLs') ? GEO_SKIP_NO_URLS : GEO_SKIP_NO_PROBLEMS;
    lines.push(marker);
    return lines.join('\n');
  }

  if (result.status === 'error') {
    lines.push('## ❌ GEO 自动修复失败');
    lines.push('');
    lines.push(`**错误**: ${result.error || '未知错误'}`);
    lines.push('');
    if (issueUrl) {
      lines.push(`> 关联issue: [#${issueNum}](${issueUrl})`);
    }
    lines.push('');
    lines.push('请检查错误日志或手动修复。');
    lines.push('');
    lines.push(GEO_PROCESSED_MARKER);
    return lines.join('\n');
  }

  if (result.status === 'no_changes') {
    lines.push('## ⏭ GEO 自动修复完成');
    lines.push('');
    lines.push('**状态**: 无需修改 (agent分析后未发现需要修复的问题)');
    lines.push('');
    if (issueUrl) {
      lines.push(`> 关联issue: [#${issueNum}](${issueUrl})`);
    }
    if (result.urls && result.urls.length > 0) {
      lines.push('');
      lines.push('| URL | 状态 |');
      lines.push('| --- | --- |');
      for (const u of result.urls) {
        lines.push(`| [${shortUrl(u.url)}](${u.url}) | ✅ 已检查 |`);
      }
    }
    if (result.verify) {
      lines.push('');
      lines.push(`**Verify**: ${renderVerifySummary(result.verify)}`);
    }
    lines.push('');
    lines.push(GEO_PROCESSED_MARKER);
    return lines.join('\n');
  }

  lines.push('## 🤖 GEO 自动修复结果');
  lines.push('');

  const statusEmoji = result.status === 'pr_created' ? '✅' : '❓';
  const statusText = result.status === 'pr_created' ? 'PR已创建' : result.status;
  lines.push(`| 项 | 值 |`);
  lines.push(`| --- | --- |`);
  lines.push(`| 状态 | ${statusEmoji} ${statusText} |`);
  if (result.pr_number) {
    const prLink = result.pr_url || `https://atomgit.com/${result.portal?.owner}/${result.portal?.repo}/pulls/${result.pr_number}`;
    lines.push(`| PR | [#${result.pr_number}](${prLink}) |`);
  }
  if (result.branch) {
    lines.push(`| 分支 | \`${result.branch}\` |`);
  }
  lines.push('');

  if (issueUrl) {
    lines.push(`> 关联issue: [#${issueNum}](${issueUrl})`);
    lines.push('');
  }

  if (result.verify) {
    lines.push('### Verify 结果');
    lines.push('');
    lines.push(renderVerifySummary(result.verify));
    if (result.verify.checks && result.verify.checks.length > 0) {
      lines.push('');
      lines.push('| URL | 状态 | Before | After |');
      lines.push('| --- | --- | --- | --- |');
      for (const c of result.verify.checks) {
        const icon = { fixed: '✅', still_failing: '❌', deferred: '⏭', unverifiable: '❓' }[c.status] || '·';
        lines.push(`| [${shortUrl(c.url)}](${c.url}) | ${icon} ${c.status} | ${cell(c.before || '-')} | ${cell(c.after || '-')} |`);
      }
    }
    lines.push('');
  }

  if (result.critic) {
    lines.push('### Critic 审查');
    lines.push('');
    const verdictEmoji = { pass: '🟢', warn: '🟡', block: '🔴' }[result.critic.verdict] || '❓';
    lines.push(`**判定**: ${verdictEmoji} ${result.critic.verdict || 'unknown'}`);
    if (result.critic.reason) {
      lines.push(`**原因**: ${result.critic.reason}`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('修复完成后，PR合并将自动触发重验并关闭本issue。');
  lines.push('');
  lines.push(GEO_PROCESSED_MARKER);

  return lines.join('\n');
}

function shortUrl(u, max = 50) {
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

function renderVerifySummary(verify) {
  if (!verify?.summary) return '(无verify结果)';
  const s = verify.summary;
  const parts = [];
  if (s.fixed > 0) parts.push(`✅ 已修复 ${s.fixed}`);
  if (s.still_failing > 0) parts.push(`❌ 未修复 ${s.still_failing}`);
  if (s.deferred > 0) parts.push(`⏭ 跳过 ${s.deferred}`);
  if (s.unverifiable > 0) parts.push(`❓ 无法验证 ${s.unverifiable}`);
  return parts.length > 0 ? parts.join(' / ') : '(无校验项)';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  
  let result;
  try {
    result = await readInput(args);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }

  const owner = args.owner || result.portal?.owner;
  const repo = args.repo || result.portal?.repo;
  const issueNumber = result.issue_number || result.issue?.number;

  if (!owner || !repo || !issueNumber) {
    console.error('❌ 缺少必要参数: --owner, --repo 或 issue_number');
    process.exit(1);
  }

  log(`▶ GH mirror 评论结果(关联 atomgit ${owner}/${repo}#${issueNumber})`);
  log(`  状态: ${result.status || (result.skip ? 'skip' : 'unknown')}`);

  const body = buildComment(result);
  log(`  评论长度: ${body.length} 字符`);

  const ghMirrorRaw = process.env.GH_MIRROR_ISSUE || '';
  const ghMirror = Number(ghMirrorRaw);
  const ghRepoEnv = process.env.GITHUB_REPOSITORY || '';
  if (!(ghMirror > 0 && Number.isFinite(ghMirror) && ghRepoEnv.includes('/'))) {
    log('  ⏭ 无 GH mirror issue(GH_MIRROR_ISSUE 空 / GITHUB_REPOSITORY 异常),no-op');
    const output = {
      run_at: new Date().toISOString(),
      issue_number: issueNumber,
      comment_url: null,
      comment_id: null,
      status: 'skipped-no-mirror',
    };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  // GH 协调 mirror issue 端:切 stage label + 发结果评论(self-service 风格统一)。
  // 任一失败仅 log,不阻断 — 评论是可观测信号,不是主链路一部分。
  const [ghOwner, ghRepoName] = ghRepoEnv.split('/');
  const newStage = pickGeoStage(result);
  if (newStage) {
    try {
      await ghSetStageLabel({
        owner: ghOwner,
        repo: ghRepoName,
        issue_number: ghMirror,
        newStage,
        // 大概率从 scan-done 进来,免一次 getIssue;万一不是,setStageLabel 也会
        // 把目标 label 加上,只是会多留一个旧 stage:* — 影响有限
        oldStage: 'stage:geo-scanned',
      });
      log(`✓ GH mirror ${ghRepoEnv}#${ghMirror} stage → ${newStage}`);
    } catch (e) {
      log(`(GH mirror setStageLabel 失败,不阻断: ${e.message})`);
    }
  }

  let commentUrl = null;
  let commentId = null;
  try {
    const c = await ghAddIssueComment({
      owner: ghOwner,
      repo: ghRepoName,
      issue_number: ghMirror,
      body,
    });
    commentUrl = c?.html_url || c?.url || null;
    commentId = c?.id || null;
    log(`✓ GH mirror ${ghRepoEnv}#${ghMirror} 评论已添加`);
  } catch (e) {
    log(`(GH mirror addIssueComment 失败,不阻断: ${e.message})`);
  }

  const output = {
    run_at: new Date().toISOString(),
    issue_number: issueNumber,
    comment_url: commentUrl,
    comment_id: commentId,
    status: 'commented',
  };
  console.log(JSON.stringify(output, null, 2));
}

main().catch(err => {
  console.error(`❌ ${err.message}`);
  process.exit(1);
});