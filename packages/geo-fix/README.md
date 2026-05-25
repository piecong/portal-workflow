# GEO Auto Fix Workflow

GEO(Generative Engine Optimization)自动修复工作流,扫描 AtomGit portal 仓库的 `[GEO]` issue,跑 **5 stage 状态机**自动执行 SEO/GEO 可发现性修复(parse → implement → built → tested → push-pr,见 ADR-0026)。

## 概述

本包提供 geo-fix 链路实现:

- mirror cron 30 分钟扫一次注册 portal,白名单评论 `/accept-geo` → `repository_dispatch type=geo-fix-requested` → 触发本链路
- 5 stage 串联跑:parse(scan + 抽 questions)→ implement(clone + geo-developer + geo-code-reviewer)→ built(agent 自探 build)→ tested(SEO 静态校验)→ push-pr
- 任意 stage 失败 → 评论失败摘要 + 叠加 `failed` label(保留原 `stage:*`,跟 self-service 一致),用 `/retry-develop` / `/retry-build` / `/retry-test` / `/retry-pr` 续跑(或 `/retry-geo` auto)
- 跟 self-service 5 stage 同构,**共享阶段共用 `stage:*` label**(`implement` / `built` / `tested` / `pr-created` / `pushed-empty`),只有 geo 独有阶段加 `geo-` 前缀(`stage:geo-parse` / `stage:geo-skipped`)。`kind:portal` vs `kind:geo` label 已在 workflow `if` guard 做路由分流,stage label 不再分一次命名空间 — 这样 poll-pr-status 共用 cron 自动覆盖 geo 流(详见 ADR-0026)

## 流程图

```mermaid
flowchart TB
    USER[/"atomgit issue<br/>标题 [GEO]"/]
    ACCEPT[/"维护者评论 /accept-geo<br/>(mirror cron 30min 扫)"/]
    MIRROR["mirror-issues.yml<br/>dispatch type=geo-fix-requested"]

    subgraph chain["geo-fix.yml 5 stage"]
        direction TB
        S1["[1/5] parse<br/>scan + build-fix-tasks → tasks.json"]
        S2["[2/5] implement<br/>clone portal + geo-developer + geo-code-reviewer"]
        S3["[3/5] built<br/>agent 自探 build → dist"]
        S4["[4/5] tested<br/>SEO 静态校验(TDK / schema / sitemap / static-render)"]
        S5["[5/5] push-pr<br/>git push + createPR(verify summary 进 PR body)"]
    end

    POLL["poll-pr-status.yml<br/>(由 self-service 兜底关 issue)"]

    USER --> ACCEPT --> MIRROR --> S1 --> S2 --> S3 --> S4 --> S5
    S5 -- "PR 合并" --> POLL

    classDef trigger fill:#fef3c7,stroke:#92400e
    classDef stage fill:#dbeafe,stroke:#1e40af
    class USER,ACCEPT,MIRROR trigger
    class S1,S2,S3,S4,S5 stage
```

每个 stage 跑前/后都更新 GH 协调 issue 的 `stage:*` label + 进度板评论(`geo-progress-board.js`),并把 stage 产物路径写进 `$HOME/portal-workflow-data/geo-work/<community>-<issue>/state.json`。`/retry-<stage>` 命令从 state 读已有产物续跑,不重头扫。

## 快速开始

### 本地调试

```bash
# 安装依赖
pnpm install

# 设置环境变量
export ATOMGIT_TOKEN=xxx
export GEO_GITHUB_TOKEN=xxx

# 扫描 issues
node scripts/scan-geo-issues.js --owner=openeuler --repo=openEuler-portal > issues.json

# 处理单个 issue
cat issues.json | jq -c '.issues[0]' > issue.json
cat issue.json | node scripts/build-fix-tasks.js | node scripts/execute-fix-runs.js | tee result.json | node scripts/comment-geo-result.js --owner=openeuler --repo=openEuler-portal

# Dry-run 测试
node scripts/scan-geo-issues.js --owner=openeuler --repo=openEuler-portal --dry_run=true
```

### Workflow 手动触发

1. 进入 GitHub Actions 页面
2. 选择 `geo-fix` workflow
3. 点击 `Run workflow`
4. 填写参数:
   - atomgit_owner: `openeuler`
   - atomgit_repo: `openEuler-portal`
   - atomgit_issue: 目标 atomgit issue 号(空 → 全量兜底)
   - dry_run: `true`(仅扫描,不真跑 stage)

## Retry 命令

GH 协调 issue 评论支持以下命令(必须带 `kind:geo` label,否则被 self-service workflow 抢走):

| 命令 | 起始 stage | 用途 |
| --- | --- | --- |
| `/accept-geo` | parse | 全跑 5 stage |
| `/retry-geo` | auto | 读 state.json 续跑(对应失败兜底场景) |
| `/retry-develop` | implement | 重跑 geo-developer + geo-code-reviewer |
| `/retry-build` | built | 重跑 build(geo 专属) |
| `/retry-test` | tested | 重跑 SEO 静态校验 |
| `/retry-pr` | push-pr | 重跑 push + createPR |

stage 同名 retry 命令跟 self-service 共享,workflow 按 `kind:geo` label 分流(详见 ADR-0024 / ADR-0026)。

## 核心脚本

5 stage 主链路(`scripts/stages/`):

| 脚本 | Stage | 用途 |
| --- | --- | --- |
| `stages/01-parse.js` | parse | scan atomgit [GEO] issue → questions.json → tasks.json |
| `stages/02-implement.js` | implement | clone portal + geo-developer 自动修复 + geo-code-reviewer 评审 |
| `stages/03-build.js` | built | 调 `portal-build.buildPortal(workDir)` 自探 pm + build script + output dir |
| `stages/04-test.js` | tested | 调 `verifyFixesInWorkDir(...)` 在 dist 上跑 SEO 静态校验 |
| `stages/05-push-pr.js` | push-pr | git commit + push + createPR(verify summary + critic 评审进 PR body) |

辅助脚本:

| 脚本 | 用途 |
| --- | --- |
| `scan-geo-issues.js` | 列 atomgit `[GEO]` open issue + 过滤已处理(被 01-parse 调用) |
| `build-fix-tasks.js` | 从 issue 抽 problem_ids,查 questions.json,构建 tasks(被 01-parse 调用) |
| `comment-geo-stage.js` | GH 协调 issue 切 stage 标签 + 阶段评论 |
| `comment-geo-result.js` | GH 协调 issue 终态评论(stage 化主链路不走;execute-fix-runs.js / dry-run 兜底用) |
| `execute-fix-runs.js` | (legacy)旧 monolithic 修复脚本,5 stage 稳定后下一轮删 |
| `poll-portal-status.js` | (暂未启用)轮询 portal PR 合并 + 关 issue,目前借 self-service 的 `poll-pr-status` 兜底 |

## 修复维度

| 维度 | 检查 | 实现 |
|------|------|------|
| 静态化(SSG/SSR) | HTTP 抓 vs Browser 抓,内容差异判 SPA | `scripts/checks/static-render.js` |
| Schema(JSON-LD) | 解析 `<script type=application/ld+json>` + 字段 | `scripts/checks/schema.js` |
| TDK | `<title>` 10-60 字符 / `<meta description>` 50-160 字符 | `scripts/checks/tdk.js` |
| Sitemap 包含性 | 拉 sitemap.xml(支持 sitemapindex 递归) | `scripts/checks/sitemap-inclusion.js` |

## 防重复处理机制

### 双重检查

1. **评论标记检查**: 检查 issue 评论是否已有 `<!-- geo-processed v1 -->` 标记
2. **PR分支检查**: 检查 portal 仓库是否已有 `geo/fix-{community}-{issue_number}` 分支的 open PR
   - 若 PR 存在，进一步检查 PR 评论是否包含 `/retest-geo`
   - 有 `/retest-geo` 且 PR 未更新 → 继续处理（重新修复）
   - 无 `/retest-geo` 或 PR 已更新 → 跳过

### 跳过逻辑

- 无问题ID → 跳过
- issue评论有"GEO 自动修复失败" → 继续处理（上次失败）
- issue评论有跳过标记（无问题/无官网URL） → 跳过
- issue评论有成功标记 + 无PR → 继续处理（可能上次没创建成功）
- issue评论有成功标记 + 有PR + PR评论无 `/retest-geo` → 跳过
- issue评论有成功标记 + 有PR + PR评论有 `/retest-geo` + PR已更新 → 跳过
- issue评论有成功标记 + 有PR + PR评论有 `/retest-geo` + PR未更新 → 继续处理
- issue无处理标记 + 有PR + PR评论无 `/retest-geo` → 跳过
- issue无处理标记 + 有PR + PR评论有 `/retest-geo` + PR已更新 → 跳过
- issue无处理标记 + 有PR + PR评论有 `/retest-geo` + PR未更新 → 继续处理

## Issue 格式要求

### 标题

必须以 `[GEO]` 开头。

示例: `[GEO] openEuler Compass-CI 持续集成平台页面SEO优化`

### Body 表格

必须包含 `## 涉及问题` 表格:

```markdown
## 涉及问题
| 问题ID | 问题 | 引用率 | 已引用平台 |
| --- | --- | --- | --- |
| q_074 | openEuler Compass-CI... | 15% | ChatGPT, Perplexity |
| q_123 | ... | 8% | Gemini |
```

第一列 `问题ID` (q_xxx 格式) 用于匹配 questions.json 数据。

## Community 配置

定义在 `scripts/lib/community-map.js`:

| Community | Portal仓库 | 官网域 |
|-----------|------------|--------|
| openEuler | openeuler/openEuler-portal | www.openeuler.org, www.openeuler.openatom.cn |
| MindSpore | mindspore/mindspore-portal | www.mindspore.cn |

## 配置 (repo secrets / variables)

| 名称 | 类型 | 必填 | 用途 |
|------|------|------|------|
| `ATOMGIT_TOKEN` | repo secret | ✅ | AtomGit API 认证 |
| `GEO_GITHUB_TOKEN` | repo secret | ✅ | GitHub geo-workflow 仓库访问 (获取 questions.json) |
| `AI_MODEL` | repo variable | - | opencode 模型 id，默认 `alibaba-cn/glm-5` |
| `AI_AGENT` | repo variable | - | opencode agent，默认 `build` |
| `OPENCODE_TIMEOUT_MS` | env | - | opencode 单次超时，默认 25min |
| `GEO_BUILD_DISABLE` | env | - | 设 `1` 跳过 baseline + post-agent build |
| `CRITIC_DISABLE` | env | - | 设 `1` 跳过 critic |

## 仓库结构

```text
packages/geo-fix/
├── .github/agents/
│   ├── geo-developer.md         opencode developer prompt (修复 SEO/GEO 问题)
│   └── geo-code-reviewer.md     opencode reviewer prompt (verdict pass/warn/block)
├── config/
│   ├── stages.yml               geo 5 stage enum 单一权威 (parse/implement/built/tested/push-pr)
│   └── communities.yml          geo 专属 community 配置 (site_hosts / sitemap_url)
├── scripts/
│   ├── stages/
│   │   ├── 01-parse.js          stage 1: scan + build-fix-tasks
│   │   ├── 02-implement.js      stage 2: clone + agent fix + critic review
│   │   ├── 03-build.js          stage 3: agent 自探 build
│   │   ├── 04-test.js           stage 4: SEO 静态校验
│   │   └── 05-push-pr.js        stage 5: push + createPR
│   ├── lib/
│   │   ├── atomgit-api.js       AtomGit REST 客户端 (retry + 所有 API)
│   │   ├── github-api.js        GH 协调仓 issue / label / 评论封装(re-export 自 self-service)
│   │   ├── community-map.js     community → portal 仓 + 官网 host
│   │   ├── geo-stage-common.js  parseEnv + buildAgentContext (跟 self-service stage-common 对齐)
│   │   ├── geo-state.js         state.json 读写 (readState / writeState / writeWorkFile)
│   │   ├── geo-workflow-data.js questions.json 获取 + portal cache dir
│   │   ├── geo-progress-board.js GH 协调 issue 5 槽位进度板 helper (init / mark)
│   │   ├── geo-runner.js        push + createPR 流程封装(原 execute-fix-runs.js 抽出)
│   │   ├── geo-stages-config.js stages.yml loader (loadGeoStages 等 4 export)
│   │   ├── geo-markers.js       GEO_PROCESSED_MARKER 等标记常量
│   │   ├── portal-build.js      portal 构建(detect pm / build script / output dir)
│   │   └── utils.js             parseArgs / log / readInput 等
│   ├── checks/
│   │   ├── static-render.js     SSG/SSR 判定
│   │   ├── schema.js            JSON-LD 解析
│   │   ├── tdk.js               title / description / keywords 检查
│   │   ├── sitemap-inclusion.js sitemap.xml 收录检查
│   │   └── post-fix-verify.js   stage 4 顶层入口 (verifyFixesInWorkDir)
│   ├── scan-geo-issues.js       列 [GEO] open issue + 过滤已处理 (01-parse 调用)
│   ├── build-fix-tasks.js       issue → tasks.json (含 questions.json)(01-parse 调用)
│   ├── comment-geo-stage.js     GH 协调 issue 切 stage label + 阶段评论
│   ├── comment-geo-result.js    GH 协调 issue 终态评论 (legacy / dry-run 兜底)
│   ├── execute-fix-runs.js      (legacy) 旧 monolithic 修复脚本,5 stage 稳定后下一轮删
│   └── poll-portal-status.js    (暂未启用) 轮询 GEO PR 合并状态
├── docs/
│   └── design.md                架构决策与流程文档
└── package.json                 axios / jsdom / playwright-core / yaml / portal-registry(workspace)
```

GHA 入口(workflow + composite action)只能放仓库根级,见根 README 的[仓库结构](../../README.md#仓库结构)。

## 详细文档

- 完整流程说明、脚本接口、配置参数见: [docs/design.md](docs/design.md)
- 架构决策见根仓 [packages/self-service/docs/decisions.md](../self-service/docs/decisions.md)(geo-fix 相关:ADR-0022 / ADR-0024 / ADR-0026)
