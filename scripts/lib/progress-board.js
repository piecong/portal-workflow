#!/usr/bin/env node
// 进度板:在 issue 评论里维护一个 checkbox 列表,随各 stage 进展更新
//
// 用法:
//   progress-board.js init  --issue=N --command=/accept --start-stage=init [--run-url=...]
//   progress-board.js mark  --issue=N --stage=1..6 --state=in_progress|done|failed
//
// 渲染规则(纯图标,无 markdown checkbox — 后者在 GitHub issue 里是交互式的,
// 任意用户都能点,点完会改 body,我们下一次 PATCH 会跟用户改动冲掉):
//   - ✅ 标签   → done(已完成)
//   - 🔄 标签   → in_progress(进行中)
//   - ⬜ 标签   → pending(未开始)
//   - ❌ 标签   → failed
//
// 状态文件:$HOME/portal-workflow-data/work/<issue>/board.json(含 comment_id,后续 mark 命令读)
//
// init/mark 走 axios 客户端(github-api.js),不再 spawn `gh` CLI:
//   - 不依赖 runner 上装 gh
//   - 与本仓其他 API 调用一致的重试 / 错误信息
//   - 避免之前 `gh api --input -` 对 JSON body 的两层 shell 转义

import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { workDir as workDirOf } from './work-context.js';
import { addIssueComment, updateIssueComment } from './github-api.js';
import { getStageLabels } from './stages-config.js';

// 6 个阶段的中文名 — 从 config/stages.yml 加载,单一权威(TODO #2)
const STAGES = getStageLabels();

const MARK = {
  pending: '⬜',
  in_progress: '🔄',
  done: '✅',
  failed: '❌',
};

// /retry-<stage> 起跑时,前置 stage 标 done(上一次跑已完成)
const SKIP_UPTO = {
  init: 0,
  design: 1,
  implement: 2,
  tested: 3,
  'push-pr': 5,
  auto: 0,
};

function boardFile(issue) {
  return path.join(workDirOf(issue), 'board.json');
}

function render(state) {
  const lines = [];
  lines.push(`🚀 已接到 \`${state.command}\`,启动自动化流程(start_stage=${state.start_stage})。`);
  lines.push('');
  for (let i = 0; i < state.stages.length; i++) {
    const s = state.stages[i];
    const icon = MARK[s.state] || MARK.pending;
    lines.push(`- ${icon} ${s.label}`);
  }
  if (state.run_url) {
    lines.push('');
    lines.push(`run: ${state.run_url}`);
  }
  return lines.join('\n');
}

function parseRepoEnv() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('GITHUB_REPOSITORY not set');
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`GITHUB_REPOSITORY 格式错误: ${repo}`);
  return { owner, repo: name };
}

async function cmdInit({ issue, command, startStage, runUrl }) {
  const { owner, repo } = parseRepoEnv();

  const skipUpto = SKIP_UPTO[startStage] ?? 0;
  const stages = STAGES.map((label, i) => ({
    label,
    state: i < skipUpto ? 'done' : 'pending',
  }));
  const state = { command, start_stage: startStage, run_url: runUrl, stages };
  const body = render(state);

  const created = await addIssueComment({ owner, repo, issue_number: Number(issue), body });
  if (!created || !created.id) throw new Error(`addIssueComment 没返回 comment id: ${JSON.stringify(created)}`);
  state.comment_id = created.id;

  await fs.mkdir(path.dirname(boardFile(issue)), { recursive: true });
  await fs.writeFile(boardFile(issue), JSON.stringify(state, null, 2));
  console.error(`board init: comment_id=${created.id}`);
}

async function cmdMark({ issue, stage, newState }) {
  const { owner, repo } = parseRepoEnv();
  if (!MARK[newState]) throw new Error(`未知 state: ${newState}`);

  let state;
  try {
    state = JSON.parse(await fs.readFile(boardFile(issue), 'utf8'));
  } catch {
    // board 文件缺失:可能是 /retry 跨 runner 跑(/tmp 没了),静默跳过
    // (workflow log 看得到,但不阻断正经 stage)
    console.error(`(board.json 不存在,跳过 mark issue=${issue} stage=${stage} state=${newState})`);
    return;
  }

  const idx = Number(stage) - 1;
  if (idx < 0 || idx >= state.stages.length) {
    throw new Error(`stage 越界: ${stage}`);
  }
  state.stages[idx].state = newState;

  const body = render(state);
  await updateIssueComment({ owner, repo, comment_id: state.comment_id, body });
  await fs.writeFile(boardFile(issue), JSON.stringify(state, null, 2));
  console.error(`board mark: stage=${stage} (${state.stages[idx].label}) → ${newState}`);
}

const { values, positionals } = parseArgs({
  options: {
    issue: { type: 'string' },
    command: { type: 'string' },
    'start-stage': { type: 'string' },
    'run-url': { type: 'string' },
    stage: { type: 'string' },
    state: { type: 'string' },
  },
  allowPositionals: true,
});

const sub = positionals[0];

if (sub === 'init') {
  if (!values.issue) {
    console.error('init 缺 --issue');
    process.exit(2);
  }
  await cmdInit({
    issue: values.issue,
    command: values.command || '/accept',
    startStage: values['start-stage'] || 'init',
    runUrl: values['run-url'] || '',
  });
} else if (sub === 'mark') {
  if (!values.issue || !values.stage || !values.state) {
    console.error('mark 缺 --issue / --stage / --state');
    process.exit(2);
  }
  await cmdMark({
    issue: values.issue,
    stage: values.stage,
    newState: values.state,
  });
} else {
  console.error('usage: progress-board.js init|mark [--issue=N --stage=1..6 --state=in_progress|done|failed]');
  process.exit(2);
}
