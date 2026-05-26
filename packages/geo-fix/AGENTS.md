# GEO Auto Fix Workflow

本包提供 `[2·主链路] GEO Fix` 自动化 workflow,接 atomgit portal 仓的 `[GEO]` 前缀 issue,
跑 5 stage 状态机自动修 SEO/GEO 可发现性(TDK / schema / sitemap / static-render)。

## Workflow 触发

- **mirror 派发**:维护者在 atomgit issue 评论 `/accept-geo`,`mirror-accepted-issues.js`
  据此 `repository_dispatch` 派发(ADR-0024)
- **issue_comment**:GH 协调 issue 上 `/accept-geo` / `/retry-geo` / `/retry-develop`
  / `/retry-build` / `/retry-test` / `/retry-pr`(per-stage 重试)
- **workflow_dispatch**:手动兜底,必传 atomgit_owner/repo/issue

## 5 stage 状态机(ADR-0025)

```
parse → implement → built → tested → push-pr
```

state 持久化在 `$HOME/portal-workflow-data/geo-work/<community>-<issue>/state.json`,
任一 `/retry-<X>` 由 workflow Decide step 算出 should_run_stage_N 跳过已完成的 stage。

## 详细文档

完整流程说明、脚本接口、配置参数见仓库根 [docs/design.md](../../docs/design.md)。

## 关键文件

| 文件 | 用途 |
|------|------|
| `.github/workflows/geo-fix.yml` | 主 workflow(repo root) |
| `scripts/stages/01-parse.js` | 拉单条 issue → 标准表格 / sniff 分流 → tasks.json |
| `scripts/stages/02-implement.js` | spawn opencode 跑 geo-developer + geo-code-reviewer |
| `scripts/stages/03-build.js` | portal 自探构建产物 |
| `scripts/stages/04-test.js` | SEO 静态校验(TDK / schema / sitemap / static-render) |
| `scripts/stages/05-push-pr.js` | push atomgit 分支 + createPR / updatePR |
| `scripts/build-fix-tasks.js` | 标准链路:question_id → questions.json → analyze → tasks.json |
| `scripts/lib/atomgit-api.js` | AtomGit API 封装(axios + retry) |
| `scripts/lib/geo-runner.js` | stage 02..05 共享 helper(clonePortal / runOpencode / pushAndPr) |
| `scripts/lib/community-map.js` | atomgit owner+repo → community + site_hosts 反查 |

## Issue 格式要求

**标准格式**:body 含 `## 涉及问题` 表格,01-parse 抽 `q_*` ID 喂 build-fix-tasks:

```markdown
## 涉及问题
| 问题ID | 问题 | 引用率 | 已引用平台 |
| q_074 | ... | 15% | ChatGPT |
```

**sniff 兜底**:body 没表格时 01-parse 正则抽 URL(按 community.site_hosts 过滤),
连同 issue body 原文一起塞给 agent,由 agent 自己读描述决定要改的维度
(geo-developer.md `Sniff 模式` 章节)。

## 本地调试

```bash
# 5 stage 单独跑(需要先 export GEO_ATOMGIT_OWNER/REPO/ISSUE)
node scripts/stages/01-parse.js
node scripts/stages/02-implement.js
node scripts/stages/03-build.js
node scripts/stages/04-test.js
node scripts/stages/05-push-pr.js

# 标准链路 question → tasks 单测
echo '{"portal":{"owner":"...","repo":"..."},"issues":[{"problem_ids":["q_074"], ...}]}' \
  | node scripts/build-fix-tasks.js
```
