#!/usr/bin/env node
// GH mirror issue 切 stage label + 发评论的小工具。GH_MIRROR_ISSUE 空 → no-op exit 0。
// 失败仅 stderr log,不影响 workflow 退出码 — stage 评论是观测信号不能阻塞主链路。
import { setStageLabel, addIssueComment } from '../../self-service/scripts/lib/github-api.js';

const ghIssueRaw = process.env.GH_MIRROR_ISSUE || '';
const ghIssue = Number(ghIssueRaw);
if (!ghIssue || !Number.isFinite(ghIssue) || ghIssue <= 0) {
  console.error(`[comment-geo-stage] GH_MIRROR_ISSUE 未设置(value=${JSON.stringify(ghIssueRaw)}),no-op`);
  process.exit(0);
}

const repoEnv = process.env.GITHUB_REPOSITORY || '';
if (!repoEnv.includes('/')) {
  console.error(`[comment-geo-stage] GITHUB_REPOSITORY 异常(value=${JSON.stringify(repoEnv)}),no-op`);
  process.exit(0);
}
const [owner, repo] = repoEnv.split('/');

const stage = (process.env.STAGE || '').trim();
const body = process.env.STAGE_BODY || '';
const oldStage = (process.env.OLD_STAGE || '').trim();

if (stage && !stage.startsWith('stage:')) {
  console.error(`[comment-geo-stage] STAGE 必须以 'stage:' 开头(收到 ${JSON.stringify(stage)}),不切 label`);
}

async function main() {
  if (stage && stage.startsWith('stage:')) {
    try {
      await setStageLabel({
        owner,
        repo,
        issue_number: ghIssue,
        newStage: stage,
        oldStage: oldStage || undefined,
      });
      console.error(`[comment-geo-stage] setStageLabel ${stage} → ${repoEnv}#${ghIssue}`);
    } catch (e) {
      console.error(`[comment-geo-stage] setStageLabel ${stage} 失败(不阻断主流程): ${e.message}`);
    }
  }
  if (body) {
    try {
      await addIssueComment({
        owner,
        repo,
        issue_number: ghIssue,
        body,
      });
      console.error(`[comment-geo-stage] addIssueComment(${body.length}字) → ${repoEnv}#${ghIssue}`);
    } catch (e) {
      console.error(`[comment-geo-stage] addIssueComment 失败(不阻断主流程): ${e.message}`);
    }
  }
}

main().catch((e) => {
  console.error(`[comment-geo-stage] 顶层异常(不阻断): ${e.message}`);
  process.exit(0);
});
