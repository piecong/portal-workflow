#!/usr/bin/env node
// 给 GH mirror issue 切 stage label + 发评论,合并成一个原子小工具。
//
// 触发方式:
//   - geo-fix.yml 的 mirror-dispatch 路径在 scan-done / fix-done / failure 节点 invoke
//   - cron / workflow_dispatch 路径下 GH_MIRROR_ISSUE 为空 → no-op exit 0(没有 mirror issue 可评)
//
// 与 self-service 一致:portal-agnostic GH HTTP 用 self-service/lib/github-api.js
// (跨 package 相对路径 import,详见该文件顶端注释)。
//
// 失败策略:setStageLabel / addIssueComment 任一失败仅 stderr log,不影响 workflow 退出码 —
// stage 评论是观测信号,不是主链路一部分,丢失一条评论不应阻断主流程。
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
