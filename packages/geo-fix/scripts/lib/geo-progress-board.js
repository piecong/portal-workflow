#!/usr/bin/env node
// GH 协调 issue 评论里维护 5 步 GEO 进度,跟 self-service progress-board 同思路。
// --stage=current 哨兵 + board.json `current` 字段反解最后一次 in_progress 的步(用于失败标记)。
// GH_MIRROR_ISSUE 空 → no-op 让 cron / all-portals 模式自动跳过。
// 所有 GH API 失败仅 stderr 警告,不抛 — 进度板是观测信号,不能阻塞主链路。

import { parseArgs } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { addIssueComment, updateIssueComment } from '../../../self-service/scripts/lib/github-api.js';
import { geoStageLabels } from './geo-stages-config.js';

const STAGES = geoStageLabels();

const MARK = {
  pending: '⬜',
  in_progress: '🔄',
  done: '✅',
  failed: '❌',
};

const DATA_ROOT =
  process.env.PORTAL_WORKFLOW_DATA_ROOT || path.join(os.homedir(), 'portal-workflow-data');

function boardFile(issue) {
  return path.join(DATA_ROOT, 'work', 'geo', String(issue), 'board.json');
}

function render(state) {
  const lines = [];
  lines.push(`🚀 已接到 \`${state.command}\`,启动 GEO 自动化修复流程。`);
  lines.push('');
  for (const s of state.stages) {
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

function resolveIssue(cliIssue) {
  const env = (process.env.GH_MIRROR_ISSUE || '').trim();
  const v = cliIssue || env;
  if (!v) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

async function cmdInit({ issue, command, runUrl }) {
  const { owner, repo } = parseRepoEnv();

  const stages = STAGES.map((label) => ({ label, state: 'pending' }));
  const state = {
    issue,
    command,
    run_url: runUrl,
    stages,
    current: null,
    comment_id: null,
  };
  const body = render(state);

  try {
    const created = await addIssueComment({ owner, repo, issue_number: issue, body });
    if (!created || !created.id) {
      console.error(`[geo-board] init: addIssueComment 没返回 comment id: ${JSON.stringify(created)}`);
    } else {
      state.comment_id = created.id;
      console.error(`[geo-board] init: comment_id=${created.id}`);
    }
  } catch (e) {
    console.error(`[geo-board] init: addIssueComment 失败(继续,后续 mark 会 no-op): ${e.message}`);
  }

  await fs.mkdir(path.dirname(boardFile(issue)), { recursive: true });
  await fs.writeFile(boardFile(issue), JSON.stringify(state, null, 2));
}

async function cmdMark({ issue, stage, newState }) {
  const { owner, repo } = parseRepoEnv();
  if (!MARK[newState]) throw new Error(`未知 state: ${newState}`);

  let state;
  try {
    state = JSON.parse(await fs.readFile(boardFile(issue), 'utf8'));
  } catch {
    console.error(`[geo-board] mark: board.json 不存在,跳过 issue=${issue} stage=${stage} state=${newState}`);
    return;
  }

  let idx;
  if (stage === 'current') {
    const cur = state.current;
    if (cur == null) {
      console.error(`[geo-board] mark: --stage=current 但 board 上没有正在进行的步,跳过`);
      return;
    }
    idx = Number(cur) - 1;
  } else {
    idx = Number(stage) - 1;
  }
  if (!Number.isInteger(idx) || idx < 0 || idx >= state.stages.length) {
    throw new Error(`stage 越界: ${stage}`);
  }
  state.stages[idx].state = newState;
  if (newState === 'in_progress') {
    state.current = idx + 1;
  }

  if (!state.comment_id) {
    console.error(`[geo-board] mark: comment_id 缺失(init 发评论失败过),仅落 board.json`);
    await fs.writeFile(boardFile(issue), JSON.stringify(state, null, 2));
    return;
  }

  try {
    const body = render(state);
    await updateIssueComment({ owner, repo, comment_id: state.comment_id, body });
    console.error(`[geo-board] mark: stage=${idx + 1} (${state.stages[idx].label}) → ${newState}`);
  } catch (e) {
    console.error(`[geo-board] mark: updateIssueComment 失败(忽略): ${e.message}`);
  }
  await fs.writeFile(boardFile(issue), JSON.stringify(state, null, 2));
}

const { values, positionals } = parseArgs({
  options: {
    issue: { type: 'string' },
    command: { type: 'string' },
    'run-url': { type: 'string' },
    stage: { type: 'string' },
    state: { type: 'string' },
  },
  allowPositionals: true,
});

const sub = positionals[0];

const issue = resolveIssue(values.issue);
if (!issue) {
  console.error('[geo-board] GH_MIRROR_ISSUE / --issue 为空,跳过');
  process.exit(0);
}

if (sub === 'init') {
  try {
    await cmdInit({
      issue,
      command: values.command || '/accept-geo',
      runUrl: values['run-url'] || '',
    });
  } catch (e) {
    console.error(`[geo-board] init 异常(忽略): ${e.message}`);
    process.exit(0);
  }
} else if (sub === 'mark') {
  if (!values.stage || !values.state) {
    console.error('[geo-board] mark 缺 --stage / --state');
    process.exit(2);
  }
  try {
    await cmdMark({ issue, stage: values.stage, newState: values.state });
  } catch (e) {
    console.error(`[geo-board] mark 异常(忽略): ${e.message}`);
    process.exit(0);
  }
} else {
  console.error('usage: geo-progress-board.js init|mark [--stage=1..5|current --state=in_progress|done|failed]');
  process.exit(2);
}
