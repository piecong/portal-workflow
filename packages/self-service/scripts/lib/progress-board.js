#!/usr/bin/env node
// 在 issue 评论里维护一个 stage 进度条,跨 stage 滚动更新同一条评论。
// 用图标而非 markdown checkbox — 后者任意用户都能点,会跟下次 PATCH 互覆盖。
// 状态文件 $HOME/portal-workflow-data/work/<issue>/board.json 缓存 comment_id。

import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { workDir as workDirOf } from './work-context.js';
import { addIssueComment, updateIssueComment } from './github-api.js';
import { getStageLabels } from './stages-config.js';

const STAGES = getStageLabels();

const MARK = {
  pending: '⬜',
  in_progress: '🔄',
  done: '✅',
  failed: '❌',
};

// /retry-<stage> 入口时,前置 stage 标 done(认为上一轮已跑完)。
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
    // /retry 跨 runner 时 board.json 可能丢,静默跳过不阻断主 stage。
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
