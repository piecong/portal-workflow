# Portal Workflow 设计文档

本文档介绍 portal-workflow monorepo 的整体技术架构、两条主链路(self-service / geo-fix)的内部
流程、agent 编排细节、以及共享基础设施(mirror / preview / poll / portal-registry)。

> 想要快速跑通 → 看 [根 README](../README.md)。想看为什么这么设计(架构决策历史)→ 看 [decisions.md](decisions.md)。

## 目录

- [整体架构](#整体架构)
- [Agent 编排流程](#agent-编排流程)
- [self-service 链路(6 stage)](#self-service-链路6-stage)
- [geo-fix 链路(5 stage)](#geo-fix-链路5-stage)
- [自优化回溯闭环(retrospect)](#自优化回溯闭环retrospect)
- [共享基础设施](#共享基础设施)
- [仓库结构](#仓库结构)
- [配置参考](#配置参考)
- [本地调试](#本地调试)
- [范围与限制](#范围与限制)

## 整体架构

跨平台两层 + 三条主链路 + 三个共享基础设施。

- **平台两层**:上游 portal 仓托管在 **AtomGit**(atomgit.com);本仓(`gzbang/portal-workflow`)
  是 issue 池 + GitHub Actions 触发中枢,托管在 **GitHub**。
- **主链路三条**:`self-service`(6 stage,通用需求/缺陷)、`geo-fix`(5 stage,SEO/GEO 修复)、
  `community-preview`(运营自己提 PR 拿临时预览,无 stage)。分别由 `/accept` / `/accept-geo` /
  `/preview` 评论命令路由(ADR-0024)。
- **共享基础设施**:`mirror-issues`(15 分钟扫 atomgit issue / PR 评论,按命令分流派发,
  含 `/accept`、`/accept-geo`、`/draft`、`/preview`)、`preview-deploy`(k8s 部署 vite-dev pod,
  base 仓 `refs/pull/N/head` 模型,fork 私有仓也可)、`poll-pr-status`(4 小时轮询 PR 状态、
  close issue、cleanup 预览)。

```mermaid
flowchart TB
    USER[/"提交者在 atomgit portal 仓提 issue<br/>或运营自己在 atomgit PR 评论"/]
    ACCEPT[/"维护者顶格评论<br/>/accept · /accept-geo · /preview"/]
    MIRROR["mirror-issues.yml<br/>cron 15min<br/>扫 issue 评论 + PR 评论 + 白名单分流"]
    GHISSUE[("GH 协调 mirror issue<br/>kind:self-service · kind:geo · kind:community-preview<br/>+ stage:* label")]

    subgraph chains["主链路(三条)"]
        direction LR
        SS["self-service.yml<br/>6 stage<br/>requirement → design →<br/>implement → built →<br/>tested → push-pr"]
        GF["geo-fix.yml<br/>5 stage<br/>parse → implement →<br/>built → tested → push-pr"]
        CP["community-preview.yml<br/>无 stage<br/>直接调 preview-deploy"]
    end

    PR["AtomGit portal 仓 PR<br/>feature/issue-N · geo/fix-... · 运营自己的 PR"]
    PREVIEW["preview-deploy.yml<br/>k8s vite-dev pod<br/>base 仓 fetch refs/pull/N/head<br/>fork 私有仓也可"]
    POLL["poll-pr-status.yml<br/>cron 4h<br/>查 PR 合并 + close issue"]
    DONE[/"PR 合并 → issue 关闭<br/>预览资源 cleanup"/]

    USER --> ACCEPT --> MIRROR --> GHISSUE
    GHISSUE -- "kind:self-service · /accept" --> SS
    GHISSUE -- "kind:geo · /accept-geo" --> GF
    GHISSUE -- "kind:community-preview · /preview" --> CP
    SS --> PR
    GF --> PR
    CP --> PREVIEW
    PR -- "self-service" --> PREVIEW
    PREVIEW -- "预览 URL 仅评回 GH 协调 issue" --> GHISSUE
    PR --> POLL --> DONE

    classDef trigger fill:#fef3c7,stroke:#92400e
    classDef chain fill:#dbeafe,stroke:#1e40af
    classDef infra fill:#dcfce7,stroke:#166534
    class USER,ACCEPT trigger
    class SS,GF,CP chain
    class MIRROR,PREVIEW,POLL infra
```

**关键点**:

- `kind:self-service` / `kind:geo` label 在 mirror 阶段就贴好,workflow `if` guard 按 label 分流;
  共享阶段(`implement` / `built` / `tested` / `push-pr`)直接共用 `stage:*` label,
  geo 专属阶段才用 `stage:geo-*` 前缀(ADR-0026)
- 任意 stage 失败 → 叠加 `failed` label(不替换原 `stage:*`,保留失败位置信息)+ 评论失败摘要
- `repository_dispatch` event_type(`mirror-accepted` / `geo-fix-requested`)本身即 workflow 路由 key
  (ADR-0024 + ADR-0015)

## Agent 编排流程

self-service 6 agent + geo-fix 2 agent,均由 opencode CLI 驱动,共用 state.json 持久化 +
progress board 进度可视化。另有 2 个跨链路的 retrospect agent(`retrospect-analyst` / `doc-editor`),
不在主链路 happy path 内,见 [自优化回溯闭环](#自优化回溯闭环retrospect)。

```mermaid
flowchart TB
    subgraph ss["self-service · packages/self-service/.github/agents/"]
        direction TB
        A1["requirement-analyst<br/>issue → requirements.md"]
        A2["architect<br/>→ architecture-design.md"]
        A3{{"design-reviewer<br/>verdict gate"}}
        A4["developer<br/>改 portal 代码"]
        A5{{"code-reviewer<br/>verdict gate"}}
        A6["tester<br/>补 vitest + 跑测"]
        A1 --> A2 --> A3
        A3 -- PASSED --> A4
        A3 -- NEEDS_ADJUSTMENT<br/>(≤2 轮,第 2 轮算过) --> A2
        A3 -- FAILED --> X1[("失败 → failed label")]
        A4 --> A5
        A5 -- PASSED --> A6
        A5 -- NEEDS_ADJUSTMENT<br/>(≤3 轮) --> A4
        A5 -- FAILED · 超 3 轮 --> X1
    end

    subgraph gf["geo-fix · packages/geo-fix/.github/agents/"]
        direction TB
        B1["geo-developer<br/>按 tasks.json 修 SEO/GEO"]
        B2{{"geo-code-reviewer<br/>verdict gate(单轮)"}}
        B1 --> B2
        B2 -- pass · warn --> B3[("继续 build → test → PR")]
        B2 -- block --> X2[("失败 → failed label")]
    end

    STATE[("state.json<br/>$HOME/portal-workflow-data/<br/>work/&lt;issue&gt;/ · geo-work/&lt;community&gt;-&lt;issue&gt;/")]
    BOARD[("progress board<br/>GH mirror issue 评论<br/>6 槽位 / 5 槽位")]

    A1 -.写产物路径.-> STATE
    A4 -.写产物路径.-> STATE
    B1 -.写产物路径.-> STATE
    ss -.每 stage 起止.-> BOARD
    gf -.每 stage 起止.-> BOARD

    classDef agent fill:#dbeafe,stroke:#1e40af
    classDef verdict fill:#fef3c7,stroke:#92400e
    classDef fail fill:#fecaca,stroke:#991b1b
    classDef store fill:#e9d5ff,stroke:#6b21a8
    class A1,A2,A4,A6,B1 agent
    class A3,A5,B2 verdict
    class X1,X2 fail
    class STATE,BOARD store
```

**verdict 协议**(reviewer 输出末尾必须有的字段):

- self-service 三档:`PASSED` / `NEEDS_ADJUSTMENT` / `FAILED`,前两档触发 review loop;
  设计阶段(stage 02)≤2 轮且**第 2 轮 NEEDS_ADJUSTMENT 直接算过**(passOnMaxIterAdjust:
  后续 stage 03 还有 code-reviewer 把关);代码阶段(stage 03)≤3 轮,超轮即 fail-fast。
  `FAILED` 任何阶段都直接 fail-fast
- geo-fix 三档:`pass` / `warn` / `block`,**单轮**判定,无 review loop(geo 当前实现,
  ADR-0026 后续 followup 再考虑 ≤3 轮)

**状态持久化**:

- `state.json` 记录每个 stage 的产物绝对路径(requirements.md / architecture-design.md /
  diff / build summary / test report / pr url 等),per-stage retry 时下游 stage 读它就能续跑
- progress board 是 GH mirror issue 上的一条 sticky 评论,workflow 用 `progress-board.js`
  helper 在每个 stage 起止 mark in_progress / done,reviewer 在 issue 页就能看实时进度

## self-service 链路(6 stage)

### 触发器

| 触发 | 命令/事件 | 行为 |
| --- | --- | --- |
| `issue_comment.created` | `/accept` | 全 6 stage 串联跑完 |
| `issue_comment.created` | `/retry` / `/retry-design` / `/retry-develop` / `/retry-test` / `/retry-pr` | 从指定 stage 续跑(`/retry` auto 读 state 判断) |
| `issue_comment.created` | `/incorporate-review` | PR 已建 + 有维护者人工评审后,纳入并 force-push(独立 follow-up,详见下文 stage 07) |
| `repository_dispatch` (type=mirror-accepted) | 由 mirror 派发(`/accept` atomgit 评论) | 等价 mirror issue 上 /accept |
| `repository_dispatch` (type=preview-deploy) | 由 push-pr stage 自动 dispatch | 触发预览部署 |

### 6 stage 详解

stage 脚本编号 01..06 对应 6 个状态机 stage(脚本里有 clone-portal 内联 setup,
不算独立 stage);**07 是独立的 follow-up 命令,不属于 happy path,见下节**。

```text
[01] requirement-analyst   读 issue → /tmp/.../requirements.md → 评论
[02] architect             requirements → architecture-design.md
     + design-reviewer 循环 ≤2 (PASSED 进下一阶段;NEEDS_ADJUSTMENT 第 1 轮回修、第 2 轮直接算过;FAILED 失败)
[--] clone-portal          (内联 setup)持久 cache,checkout feature/issue-N(基于 origin/<portal default_branch>)
[03] developer             改 portal 代码(在 portal working copy 里直接 Edit)
     + code-reviewer 循环 ≤3 (读 git diff;PASSED 进下一阶段;NEEDS_ADJUSTMENT 修正;FAILED/超 3 轮 失败)
[04] tester                补 vitest 用例 + pnpm test:unit
[05] build smoke           pnpm install + pnpm build(best-effort,失败不阻塞)— lib/build-smoke.js
[06] push branch + createPR git push feature/issue-N + AtomGit createPR/updatePR fallback
                           dispatch preview-deploy
```

> stage **id** 与 GH 协调 issue 上的 `stage:*` label 一一对应(`requirement` / `design` /
> `implement` / `tested` / `built` / `pr-created`);build 是 best-effort 无单独 retry 命令
> (失败不阻塞),其他每个 stage 都有对应 `/retry-<suffix>`(详见
> [`packages/self-service/config/stages.yml`](../packages/self-service/config/stages.yml) +
> ADR-0026)。

### Stage 07 `/incorporate-review`(PR Review意见纳入)

PR 建好(`stage:pr-created`)后,维护者通常会在 atomgit PR 上留行内/一般评审。在 GH 协调
issue 评论 `/incorporate-review` 触发本 stage:

1. **拉评审**:`packages/shared/atomgit-pr-reviews` 取 atomgit PR 的行内 + 一般评论,严格过滤
   `created_at > state.last_incorporated_review_at`(首次为 null = 全量)+ bot login 黑名单
2. **回评协调 issue**(`markdown_slim`,无 dev-agent 引导段)+ 落盘 `review-feedback-<round>.md`
3. **rebase 到 `origin/<default>`**(ADR-0030):review 期间 master 可能漂移,squash 模型下
   `commitAll` 的 `reset --mixed` 会静默吞掉与我们 PR 重叠文件的上游变更。`rebaseOntoDefault`
   三种结果:`up-to-date` / `auto-merged` 直接进 4;`conflict` 则中断 rebase → reset 到 master
   新版 → 非冲突文件 `git checkout` 回我们上一轮的版本 → 冲突文件保留 master 新版 →
   拼 `upstream_conflict_feedback` 字段塞给 developer + 在 GH 协调 issue 留一条提示评论
4. **窄改**:把评审塞进 developer agent 的 `previous_review_feedback` 字段(带 prefix 标记
   "👥 维护者评审"),冲突时同时塞 `upstream_conflict_feedback`,developer 在已 checkout
   的 feature 分支上 Edit/Write,**冲突文件按 master 新版基础上重写**(不要回退)
5. **Build smoke**(复用 `lib/build-smoke.js`):若 `state.build_ok === false`(上轮已失败)
   则**跳过**省时间;否则跑一次,更新 `state.build_ok`
6. **commit + force-push**:commit 标题沿用 `pr.title`(stage 06 起的标题),force-push 后远端
   commit message 完全替换 — 多轮评审不污染时间线
7. **刷新 PR body**(ADR-0030):push 成功后调一次 `updatePullRequest`,用 `lib/portal-pr-body.js`
   `buildPrBody` 重算 — `build_ok` 取本轮真实值(上轮失败这轮修好就翻 true),并追加
   "基线: 已 rebase 到 `origin/<default>` @ `<short_sha>`"行,reviewer 看 PR 一眼知道本版基准
8. **回评 atomgit PR**:把"怎么改的"也回评到 atomgit PR,让维护者直接在原 PR 看到响应

输入产物(必须存在):`state.portal_pr_number` / `state.portal_branch`(取 atomgit
`PR.head.ref` 兜底)。
输出产物:`state.last_incorporated_review_at` cursor + `state.review_incorporation_rounds`
计数器。**stage label 不变**(仍是 `pr-created`),不是 retry,跑多轮也不重建 PR。

边界(三类 review feedback):

| 反馈来源 | 谁发现 | 反馈形式 | 处理路径 |
| --- | --- | --- | --- |
| stage 03 `code-reviewer` | LLM | review markdown | 03 内部 reviewer loop ≤3 轮 |
| stage 04 `tester` 失败 | vitest | test report | 04 内部 test-driven 修复 |
| stage 07 `/incorporate-review` | 维护者(人) | atomgit PR 行内/一般评论 | 独立 follow-up,**人工触发** |

三类都走 developer 的 `previous_review_feedback`,但 prefix 不同,developer 据此识别来源
(详见 [`developer.md`](../packages/self-service/.github/agents/developer.md))。

### state.json schema(self-service)

存储路径:`$HOME/portal-workflow-data/work/<issue>/state.json`

```json
{
  "stage": "requirement|design|implement|tested|built|pr-created",
  "issue_number": 42,
  "portal_owner": "openeuler",
  "portal_repo": "openEuler-portal",
  "portal_default_branch": "master",
  "branch_name": "feature/issue-42",
  "requirements_md": "/abs/path/requirements.md",
  "design_md": "/abs/path/architecture-design.md",
  "diff_summary": "...",
  "test_report": "...",
  "build_ok": true,
  "build_phase": "build",
  "build_log_file": "/abs/path/build.log",
  "portal_pr_number": 123,
  "portal_pr_url": "https://atomgit.com/.../pulls/123",
  "portal_branch": "feature/issue-42",
  "last_incorporated_review_at": "2026-05-20T14:21:00Z",
  "review_incorporation_rounds": 2,
  "ts_started": "...",
  "ts_updated": "..."
}
```

`last_incorporated_review_at` + `review_incorporation_rounds` 是 stage 07 `/incorporate-review`
独有字段;`build_ok=false` 会让下一轮 `/incorporate-review` 跳过 build smoke 省时间。

由 [`packages/self-service/scripts/lib/work-context.js`](../packages/self-service/scripts/lib/work-context.js)
的 `readState` / `writeState` 读写。

## geo-fix 链路(5 stage)

### 流程图

```mermaid
flowchart TB
    USER[/"atomgit issue<br/>body 含 ## 涉及问题 表格"/]
    ACCEPT[/"维护者评论 /accept-geo<br/>(mirror cron 15min 扫)"/]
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

每个 stage 跑前/后都更新 GH 协调 issue 的 `stage:*` label + 进度板评论(`geo-progress-board.js`),
并把 stage 产物路径写进 `$HOME/portal-workflow-data/geo-work/<community>-<issue>/state.json`。

### Retry 命令

GH 协调 issue 评论支持以下命令(必须带 `kind:geo` label,否则被 self-service workflow 抢走):

| 命令 | 起始 stage | 用途 |
| --- | --- | --- |
| `/accept-geo` | parse | 全跑 5 stage |
| `/retry-geo` | auto | 读 state.json 续跑(对应失败兜底场景) |
| `/retry-develop` | implement | 重跑 geo-developer + geo-code-reviewer |
| `/retry-build` | built | 重跑 build(geo 专属,self-service 没有) |
| `/retry-test` | tested | 重跑 SEO 静态校验 |
| `/retry-pr` | push-pr | 重跑 push + createPR |

stage 同名 retry 命令跟 self-service 共享,workflow 按 `kind:geo` label 分流(详见 ADR-0024 / ADR-0026)。

### 核心脚本

5 stage 主链路(`packages/geo-fix/scripts/stages/`):

| 脚本 | Stage | 用途 |
| --- | --- | --- |
| `stages/01-parse.js` | parse | scan atomgit open issue(候选门槛 body 含 `## 涉及问题` 表格)→ questions.json → tasks.json |
| `stages/02-implement.js` | implement | clone portal + geo-developer 自动修复 + geo-code-reviewer 评审 |
| `stages/03-build.js` | built | 调 `portal-build.buildPortal(workDir)` 自探 pm + build script + output dir |
| `stages/04-test.js` | tested | 调 `verifyFixesInWorkDir(...)` 在 dist 上跑 SEO 静态校验 |
| `stages/05-push-pr.js` | push-pr | git commit + push + createPR(verify summary + critic 评审进 PR body) |

辅助脚本:

| 脚本 | 用途 |
| --- | --- |
| `build-fix-tasks.js` | 从 issue 抽 problem_ids,查 questions.json,构建 tasks(标准链路,被 01-parse 调用) |
| `comment-geo-stage.js` | GH 协调 issue 切 stage 标签 + 阶段评论 |
| `comment-failure-to-upstream.js` | 失败时回评 atomgit 上游 issue,把 GH 失败透出给提交者 |
| `analyze-discoverability.js` | 跑现网 URL 抓取 + 分析,build-fix-tasks 内部调 |
| `poll-portal-status.js` | (暂未启用)轮询 portal PR 合并 + 关 issue,目前借 self-service 的 `poll-pr-status` 兜底 |

### state.json schema(geo-fix)

存储路径:`$HOME/portal-workflow-data/geo-work/<community>-<issue>/state.json`(跟 self-service
的 `work/<issue>/` 隔离,避免 issue 号撞 namespace)。

```json
{
  "stage": "parse|implement|built|tested|push-pr",
  "geo_issue_number": 123,
  "gh_mirror_issue": 45,
  "portal_owner": "openeuler",
  "portal_repo": "openEuler-portal",
  "portal_default_branch": "master",
  "community": "openEuler",
  "branch_name": "geo/fix-openeuler-123",
  "parse_result": "/abs/path/tasks.json",
  "implement_result": "/abs/path/fix-result.json",
  "build_result": { "ok": true, "output_dir": "...", "pm": "pnpm" },
  "test_result": "/abs/path/verify.json",
  "ts_started": "...",
  "ts_updated": "..."
}
```

### SEO 静态校验维度(tested 阶段)

| 维度 | 检查 | 实现 |
| --- | --- | --- |
| 静态化(SSG/SSR) | HTTP 抓 vs Browser 抓,内容差异判 SPA | `packages/geo-fix/scripts/checks/static-render.js` |
| Schema(JSON-LD) | 解析 `<script type=application/ld+json>` + 字段 | `packages/geo-fix/scripts/checks/schema.js` |
| TDK | `<title>` 10-60 字符 / `<meta description>` 50-160 字符 | `packages/geo-fix/scripts/checks/tdk.js` |
| Sitemap 包含性 | 拉 sitemap.xml(支持 sitemapindex 递归) | `packages/geo-fix/scripts/checks/sitemap-inclusion.js` |

顶层入口 `verifyFixesInWorkDir(...)` 在
[`packages/geo-fix/scripts/checks/post-fix-verify.js`](../packages/geo-fix/scripts/checks/post-fix-verify.js)。

### Community 配置

定义在 [`packages/geo-fix/scripts/lib/community-map.js`](../packages/geo-fix/scripts/lib/community-map.js):

| Community | Portal 仓 | 官网域 |
| --- | --- | --- |
| openEuler | openeuler/openEuler-portal | www.openeuler.org, www.openeuler.openatom.cn |
| MindSpore | mindspore/mindspore-portal | www.mindspore.cn |

### Issue 格式要求

标题:无前缀要求(/accept-geo 命令本身就是路由权威,scan 不再按标题前缀过滤)。

Body 必须包含 `## 涉及问题` 表格(scan 的唯一候选门槛):

```markdown
## 涉及问题
| 问题ID | 问题 | 引用率 | 已引用平台 |
| --- | --- | --- | --- |
| q_074 | openEuler Compass-CI... | 15% | ChatGPT, Perplexity |
| q_123 | ... | 8% | Gemini |
```

第一列 `问题ID`(q_xxx 格式)用于匹配 questions.json 数据。

### 防重复处理机制

**双重检查**:

1. **评论标记检查**:检查 issue 评论是否已有 `<!-- geo-processed v1 -->` 标记
2. **PR 分支检查**:检查 portal 仓库是否已有 `geo/fix-{community}-{issue_number}` 分支的 open PR
   - 若 PR 存在,进一步检查 PR 评论是否包含 `/retest-geo`
   - 有 `/retest-geo` 且 PR 未更新 → 继续处理(重新修复)
   - 无 `/retest-geo` 或 PR 已更新 → 跳过

**跳过逻辑**:

- 无问题 ID → 跳过
- issue 评论有"GEO 自动修复失败" → 继续处理(上次失败)
- issue 评论有跳过标记(无问题 / 无官网 URL) → 跳过
- issue 评论有成功标记 + 无 PR → 继续处理(可能上次没创建成功)
- issue 评论有成功标记 + 有 PR + PR 评论无 `/retest-geo` → 跳过
- issue 评论有成功标记 + 有 PR + PR 评论有 `/retest-geo` + PR 已更新 → 跳过
- issue 评论有成功标记 + 有 PR + PR 评论有 `/retest-geo` + PR 未更新 → 继续处理

## 自优化回溯闭环(retrospect)

self-service / geo-fix 把"做需求"做完了,但两个失败信号(stage 失败、维护者评审)原本只会触发
**用同一套 prompt 重跑**(`/retry`)或**只修这一个 PR 的窄改**(`/incorporate-review`)——流水线本身
不进步。retrospect 闭环补上"从失败 / 被拒里学到东西并固化回文档"的能力(详见 ADR-0031)。

设计前提(ADR-0018):"怎么改某个 portal"的真理源是**项目级文档** —— 每个 portal 仓的 `AGENTS.md` +
`rules/*.md`(developer / reviewer 上手强制第一读),以及跨仓 skill `portal-frontend-common.md`。
agent 反复踩同一类坑时,正确修复是把规则写进文档,而不是在流水线里硬编码特例。retrospect 就是把这条
原则自动化的闭环。

```mermaid
flowchart TB
    FAIL[/"stage 失败 / /incorporate-review 跑完"/]
    DIAG["diagnose-run.js<br/>(自动, best-effort)"]
    ANALYST{{"retrospect-analyst<br/>诊断: Category + Confidence"}}
    DIAGCMT[("GH 协调 issue<br/>追加『根因诊断』评论<br/>建议 /retry · /retrospect · 人工")]

    CMD[/"维护者评论 /retrospect"/]
    RETRO["retrospect.js"]
    EVID["run-evidence.js<br/>收集 state + 产物 + diff"]
    PROPOSE{{"retrospect-analyst (propose)<br/>→ Target Files + Proposed Change"}}
    GATE{"category ∈ {workflow-prompt, project-doc}<br/>且 confidence ≥ 0.6 ?"}
    EDITOR["doc-editor<br/>只改 allowed_globs 内 *.md"]
    WL{"路径白名单校验<br/>git diff --name-only"}
    GHPR[("GitHub PR<br/>本仓 .github/agents/*.md")]
    AGPR[("AtomGit PR<br/>portal AGENTS.md / rules/*.md")]
    SKIP[("只评论诊断<br/>不提 PR / 越界整体回滚")]

    FAIL --> DIAG --> ANALYST --> DIAGCMT
    CMD --> RETRO --> EVID --> PROPOSE --> GATE
    GATE -- 否 --> SKIP
    GATE -- 是 --> EDITOR --> WL
    WL -- 越界 --> SKIP
    WL -- workflow-prompt --> GHPR
    WL -- project-doc --> AGPR

    classDef trigger fill:#fef3c7,stroke:#92400e
    classDef agent fill:#dbeafe,stroke:#1e40af
    classDef verdict fill:#fef3c7,stroke:#92400e
    classDef store fill:#e9d5ff,stroke:#6b21a8
    classDef fail fill:#fecaca,stroke:#991b1b
    class FAIL,CMD trigger
    class DIAG,RETRO,EVID,EDITOR agent
    class ANALYST,PROPOSE,GATE,WL verdict
    class DIAGCMT,GHPR,AGPR store
    class SKIP fail
```

### 触发与分类

| 入口 | 触发 | 行为 |
| --- | --- | --- |
| 自动诊断 | 任一 stage `failure()` / `/incorporate-review` 跑完 | `diagnose-run.js` 单次跑 `retrospect-analyst`(diagnose 模式),追加一条**只读诊断**评论。best-effort、`continue-on-error`、`RETROSPECT_AUTO_DISABLE` 可关 |
| `/retrospect` | 维护者在 mirror issue 顶格评论 | `retrospect.yml` → `retrospect.js`:收集证据 → analyst(propose 模式)→ 按分类自动提**只改文档**的 PR |

分类(`retrospect-analyst` 输出 `**Category**` marker,`parseRetrospect` 解析):

| category | 含义 | 落地 |
| --- | --- | --- |
| `one-off` | LLM 超时 / 网络等一次性抖动 | 不提 PR,建议 `/retry` |
| `workflow-prompt` | 流水线 agent 提示词 / skill 缺约束(跨 portal 普遍) | PR 到**本仓**(GitHub),改 `packages/*/.github/agents/*.md` |
| `project-doc` | 某 portal 自己的 `AGENTS.md` / `rules` 缺规则(该仓特有) | PR 到**该 portal 仓**(AtomGit),改 `AGENTS.md` / `rules/*.md` |
| `needs-human` | 真·超范围(需求过大 / 涉及禁改文件) | 不提 PR,转人工 |

### 安全边界

- **只动 `*.md`**:`doc-editor` 给定 `allowed_globs`;`retrospect.js` 在 commit 前对 `git diff --name-only`
  做白名单校验(`validatePaths`),任一文件越界 → **整体回滚改动 + 不提 PR + 评论转人工**。
- **置信门槛**:仅 `workflow-prompt` / `project-doc` 且 `confidence ≥ 0.6`(`RETROSPECT_CONFIDENCE_FLOOR`
  可调)才提 PR。
- **只创建不合并**:两类 PR 都人工 review;workflow-prompt 走 `retrospect/issue-<N>` 分支(GitHub PR),
  project-doc 走 `docs/agents-from-issue-<N>` 分支(AtomGit PR,复用 `portal-clone` + `atomgit-api`)。
- **职责解耦**:developer 在正常 stage **硬禁**改 `AGENTS.md` / `rules/`;retrospect 是**唯一被授权**改
  这些元文件的路径,与业务代码改动各走各的 PR。

### 核心文件

| 文件 | 作用 |
| --- | --- |
| [`.github/workflows/retrospect.yml`](../.github/workflows/retrospect.yml) | `/retrospect` 派生链路入口 |
| [`agents/retrospect-analyst.md`](../packages/self-service/.github/agents/retrospect-analyst.md) | 诊断 agent(diagnose / propose 双模式) |
| [`agents/doc-editor.md`](../packages/self-service/.github/agents/doc-editor.md) | 受限文档编辑 agent(只改 allowed_globs 内 `*.md`);改 portal 文档时强制读 `skills/portal-agents-doc` |
| [`agents/skills/portal-agents-doc/`](../packages/self-service/.github/agents/skills/portal-agents-doc/) | portal AGENTS.md / rules 文档统一规范(agents.md 标准 / 无 CLAUDE.md / SEO 形态对照 / 增量修订);`doc-editor` 走 `project-doc` 路径时的产出契约 |
| [`scripts/diagnose-run.js`](../packages/self-service/scripts/diagnose-run.js) | 失败后自动诊断评论(best-effort) |
| [`scripts/retrospect.js`](../packages/self-service/scripts/retrospect.js) | `/retrospect` 主逻辑 + 路径白名单 + 两条 PR 分流 |
| [`scripts/lib/run-evidence.js`](../packages/self-service/scripts/lib/run-evidence.js) | 证据收集(`workDirOverride` 兼容 geo-work 布局) |
| [`scripts/lib/self-repo-git.js`](../packages/self-service/scripts/lib/self-repo-git.js) | 本仓 git(建分支 / commit / 强推),给 workflow-prompt PR 用 |

> geo-fix 产物在 `geo-work/<community>-<issue>/`,与 self-service 的 `work/<issue>/` 布局不同;
> 两个 workflow 用 glob 按 atomgit issue 号定位后经 `RETROSPECT_WORK_DIR` 显式传入,找不到则按
> "无证据"友好退出。

## 共享基础设施

### portal-registry(`packages/shared/portal-registry/`)

权威 portal 注册表,workspace 内部 deps(ADR-0025)。

- [`portals.yml`](../packages/shared/portal-registry/portals.yml):alias / atomgit owner+repo+branch /
  website_url / accept_users 白名单
- [`portals.js`](../packages/shared/portal-registry/portals.js):8 个 export — `loadPortals` /
  `findByAtomgit` / `findByMirrorMarker` / `defaultPortal` / `mirrorMarker` / `parseMirrorMarker` 等
- mirror marker:`<!-- mirror-of: <atomgit_owner>/<atomgit_repo>#<N> -->`,贴在 GH mirror issue
  body 末尾,反查时解析 owner/repo 得到 portal alias

### atomgit-pr-reviews(`packages/shared/atomgit-pr-reviews/`)

self-service stage 07 `/incorporate-review` + geo-fix 后续同类命令复用的 PR 评审抓取库。

- 单 export `fetchPullRequestReviewFeedback({owner, repo, pull_number, since, ignoreLogins})`
- 同时拉**行内评论**(`/pulls/{n}/comments`)+ **一般评论**(`/issues/{n}/comments`,atomgit
  把 PR 当 issue 复用 namespace),按 `created_at` 升序合并
- 严格 cursor 过滤(`created_at > since`,同一时刻不重复)+ bot login 黑名单(大小写不敏感)
- 返回两种 markdown 格式:
  - `markdown` — 带"请逐条针对反馈精准修源代码"prompt-style 引导段,**喂给 developer agent**
  - `markdown_slim` — 纯评论清单,**贴 GH 协调 issue / atomgit PR** 给人看,避免引导段噪音

### lib/build-smoke(`packages/self-service/scripts/lib/build-smoke.js`)

stage 05(happy path)+ stage 07(评审纳入后)共用的 `pnpm install --prefer-offline`
→ `pnpm build` 执行器。日志 append 到同一份 `build.log`(多轮 build 串到一起方便排查),
返回 `{ buildOk, phase, tail }`,best-effort 不阻塞。`formatBuildSmokeComment(...)` 拼贴
评论 markdown(stage 5 / 7 UI 一致)。

> geo-fix 链路有独立的 [`packages/geo-fix/scripts/lib/portal-build.js`](../packages/geo-fix/scripts/lib/portal-build.js)
> — 那个是为了产 dist 给 post-fix-verify 用(自探 pm + script + output dir),意图不同,
> 暂不合并(详见 ADR-0026 / TODO `atomgit-api.js 收编待办`)。

### mirror 流(`packages/self-service/scripts/mirror-accepted-issues.js`)

`mirror-issues.yml` 15 分钟跑一次(`8,23,38,53 * * * *`),遍历 portals.yml 注册的每个 portal:

1. **扫 issue 评论**:atomgit 所有 open issue 的评论,按 `/accept` / `/accept-geo` / `/draft`
   命令 + `accept_users` 白名单筛出候选(精确单词匹配,strip 全部空白 / 换行后等值比较)
2. **扫 PR 评论**(community-preview 路径):atomgit 所有 open PR 的评论,按 `/preview` 命令
   并用同一份 `accept_users` 白名单筛候选
3. 在本仓自动建对应 GH 协调 issue:
   - issue 源:`[mirror][<repo>] <原标题>`,body 嵌 `<!-- mirror-of: owner/repo#N -->`
   - PR 源:`[preview][<repo>] PR #N: <原标题>`,body 嵌 `<!-- mirror-of-pr: owner/repo!N -->`
4. 贴来源 metadata 评论(仅 issue 路径;PR 路径只放精简 body)
5. **按命令派发**:
   - `/accept` → `mirror-accepted` → `self-service.yml`
   - `/accept-geo` → `geo-fix-requested` → `geo-fix.yml`
   - `/preview` → `preview-requested` → `community-preview.yml`(详见
     [community-preview](#community-previewcommunity-previewyml) 节)
   - `/draft` → `draft-requested` → `draft.yml`(辅助工具,`draft-writer` agent 把 atomgit issue
     整成"背景/期望/验收/范围"4 段草案,带 `<!-- portal-draft v{N} -->` marker 回评到原 atomgit
     issue;**不**建 mirror issue、**不**打 stage label,可多次 `/draft` 出 v1/v2/v3。`/accept`
     走主链路时 stage 1 `requirement-analyst` 会优先把最新版 draft 评论作为输入。详见
     [`scripts/draft-runner.js`](../packages/self-service/scripts/draft-runner.js)
     与 [`agents/draft-writer.md`](../packages/self-service/.github/agents/draft-writer.md))
6. 在 atomgit 原 issue 回评 mirror 启动通知(仅 issue 路径;PR 路径**不回评**,预览资源不外露)
7. **自愈**:若本仓已有 mirror issue 但**无任何 `stage:*` label + 非 failed + 创建超过 15 分钟**,
   自动按 `kind:*` label 补一发对应 event_type 的 dispatch(ADR-0016);PR mirror 也走同一逻辑

> `GITHUB_TOKEN` 触发的评论不会再触发其他 workflow(GitHub 平台规则),所以必须用
> `repository_dispatch` 而不是发 `/accept` 评论(ADR-0015)。

### preview-deploy(`preview-deploy.yml`)

PR 创建后,push-pr stage 自动 `dispatch type=preview-deploy`,触发 `preview-deploy.yml`
的 k8s 部署 vite-dev pod:

- 域名:`https://${owner}-${repo}-pr-${PR}.${PREVIEW_DOMAIN}/`(默认 `ai.test.osinfra.cn`)
- 部署完成后评论 PR + 协调 issue
- **clone 模型**:始终从 base 仓 fetch `refs/pull/N/head`(atomgit 跟 GitHub 一样支持 PR ref),
  fork 仓不参与;**私有 fork 也可预览**(bot token 只需要 base 仓读权限)
- cleanup:由 `poll-pr-status` 检测到 PR merged → dispatch `preview-cleanup` 清掉 k8s 资源

### community-preview(`community-preview.yml`)

运营自己提的 PR(非自动化生成)拿临时预览环境的链路,跟 self-service / geo-fix 解耦:

1. 运营在 atomgit **PR** 顶格评论 `/preview`(必须在 `accept_users` 白名单内)
2. `mirror-issues.yml` 15min cron 扫到 → 派发 `repository_dispatch type=preview-requested`
3. 本仓建一份**轻量** GH 协调 issue(打 `kind:community-preview` label,body 嵌
   `<!-- mirror-of-pr: owner/repo!N -->` PR marker)— 用 `!` 区分 PR 跟 issue 的编号空间
4. `community-preview.yml` 调用 `preview-deploy.js deploy`(完全复用 self-service preview infra)
5. 部署成功后切 `stage:preview-deployed` label,**预览 URL 只评到本仓协调 issue**,
   atomgit PR 那边完全不动(预览资源不对外暴露)
6. **部署失败时**:打 `failed` + `stage:preview-failed` label,阻断 mirror cron
   `needsRedispatch` 无限重派(否则每 15min cron 看到"无 stage:* + 无 failed"会不断重新 dispatch)
7. atomgit PR merged / closed 后 `poll-pr-status` 走独立分支:派 `preview-cleanup` + 关协调 issue

**重试**:在本仓 GH 协调 issue 上评论 `/retry-preview`(需有 `kind:community-preview` label),
workflow 会移除 `failed` + `stage:preview-failed` label、从 issue body 的 `mirror-of-pr` marker
解析 atomgit PR 编号和 portal 信息,重新跑 deploy。

**跟 self-service 的关键差异**:

- 触发对象是 PR 评论(不是 issue 评论);白名单跟 `/accept` 共用
- 协调 issue 只承载预览状态,**没有** 6/5 stage 状态机
- 不回评 atomgit(URL 是内部资源,运营从 GH 协调 issue 取)
- PR mirror marker 用 `!`(PR)而不是 `#`(issue),`portal-registry.parseMirrorPrMarker`
  / `mirrorPrMarker` 跟 issue marker 完全独立,互不串扰
- 失败状态管理:`failed` + `stage:preview-failed` label 阻断自愈重派;
  `/retry-preview` 清除失败 label 后重跑

**clone 模型**(同 preview-deploy 节):始终从 base 仓 fetch `refs/pull/N/head`,
fork 仓不参与 → 私有 fork 也可预览。

### poll-pr-status(`poll-pr-status.yml`)

4 小时跑一次,扫两类 issue:

**self-service / geo-fix 主链路** — 扫 `stage:pr-created` open issue:

1. 解 mirror marker 拿 portal 信息,查 AtomGit 上对应 PR 的合并状态
2. merged → 关本仓协调 issue + dispatch `preview-cleanup` + admin token 评论 `/close` 到 atomgit
   上游 issue(社区机器人接管关闭)
3. closed without merge → **不关**本仓协调 issue(避免 mirror cron `existingAll` 反查不到导致重派),
   切 `stage:closed` label,文案提示维护者保持 open 或手动关掉

**community-preview** — 扫 `stage:preview-deployed` open issue:

1. 解 PR mirror marker 拿 atomgit PR 信息
2. merged / closed → 派 `preview-cleanup` + 关协调 issue(预览 issue 是状态容器,PR 终态即关,
   不需要保留 — `/preview` 是显式人工命令,重启走重评)

> `stage:pr-created` 跨 self-service / geo-fix 共享,`stage:preview-deployed` 是
> community-preview 专属;一个 cron 覆盖三条链路(ADR-0026)。

### stage label 共享语义

| label | self-service | geo-fix | community-preview |
| --- | --- | --- | --- |
| `stage:requirement` | ✅ | — | — |
| `stage:design` | ✅ | — | — |
| `stage:geo-parse` | — | ✅(geo 专属) | — |
| `stage:implement` | ✅ | ✅(共享) | — |
| `stage:built` | ✅ | ✅(共享) | — |
| `stage:tested` | ✅ | ✅(共享) | — |
| `stage:pr-created` | ✅ | ✅(共享) | — |
| `stage:pushed-empty` | ✅ | ✅(共享) | — |
| `stage:geo-skipped` | — | ✅(geo 专属) | — |
| `stage:preview-deployed` | — | — | ✅(preview 专属) |
| `stage:preview-failed` | — | — | ✅(preview 专属,失败时叠加) |
| `failed` | ✅ 叠加 | ✅ 叠加 | ✅ 叠加 |

- 共享阶段直接共用,只有 geo 独有阶段加 `geo-` 前缀
- 失败 label 是 `failed`,**叠加**而非替换原 `stage:*`,保留失败位置信息便于精准 retry
- `kind:self-service` / `kind:geo` label 在 workflow `if` guard 分流,避免共享 retry 命令(
  `/retry-develop` / `/retry-test` / `/retry-pr`)被错路由抢走(ADR-0024)

## 仓库结构

monorepo(pnpm workspace),根目录只放 GHA workflow / actions 入口 + workspace 元数据;真正的
代码 / agent prompt / 配置都在 `packages/*/` 里(详见 ADR-0022 monorepo 合并 + ADR-0023 workflow
命名 + ADR-0025 portal-registry 抽出)。

```text
portal-workflow/
├── .github/                                  GHA 入口(根级是 GHA 唯一认可的位置)
│   ├── workflows/
│   │   ├── self-service.yml                  portal 6 stage 主链路 (/accept 触发)
│   │   ├── preview-deploy.yml                k8s 预览 (repository_dispatch / workflow_dispatch)
│   │   ├── poll-pr-status.yml                cron 4h 轮询 portal PR 合并 + cleanup
│   │   ├── mirror-issues.yml                 cron 15min mirror + 按 /accept|/accept-geo|/draft 评论分流
│   │   ├── geo-fix.yml                       GEO 5 stage 链路 (geo-fix-requested / /accept-geo)
│   │   └── retrospect.yml                    回溯自优化派生链路 (/retrospect 触发,只改文档提 PR)
│   └── actions/
│       ├── setup/                            checkout + pnpm install(workflow 复用)
│       ├── run-agent/                        通用 opencode 调用器(scripts 在 packages/self-service/)
│       ├── clone-portal/                     持久缓存 clone atomgit portal 仓
│       └── atomgit-pr/                       AtomGit push + createPR 封装
├── docs/                                     项目级文档
│   ├── design.md                             本文档(技术全景 + 流程图)
│   └── decisions.md                          ADR 历史(31 条决策记录)
├── packages/
│   ├── shared/                               跨包共享(workspace 内部 deps)
│   │   ├── portal-registry/                  纳管 portal 注册表(权威唯一)
│   │   │   ├── portals.yml                   alias / atomgit owner+repo+branch / website_url / accept_users
│   │   │   ├── portals.js                    loader + mirror marker 解析(8 个 export)
│   │   │   └── package.json                  name=portal-registry, deps=js-yaml
│   │   └── atomgit-pr-reviews/               atomgit PR 评审抓取 + 过滤 + 格式化(stage 07 / geo 同类命令复用)
│   ├── self-service/                         portal 主链路(6 stage + 1 follow-up + retrospect)
│   │   ├── .github/agents/                   agent prompt(含 retrospect-analyst / doc-editor)
│   │   │   └── skills/                       跨仓 skill:portal-frontend-common(代码红线) + portal-agents-doc(AGENTS/rules 文档规范)
│   │   ├── scripts/
│   │   │   ├── lib/                          atomgit-api / github-api / portal-clone / opencode-run / build-smoke / stage-common / run-evidence / self-repo-git ...
│   │   │   ├── stages/01..06-*.js            6 stage 脚本(含 review loop)
│   │   │   ├── stages/07-incorporate-review.js  follow-up:维护者 PR 评审纳入 + force-push
│   │   │   ├── retrospect.js                 /retrospect:回溯 + 只改文档自动提 PR
│   │   │   ├── diagnose-run.js               失败后自动根因诊断评论(best-effort)
│   │   │   ├── preview-deploy.js             k8s 部署 (deploy/cleanup/status)
│   │   │   ├── poll-pr-status.js             cron: 查 portal PR + cleanup + close issue
│   │   │   ├── resolve-portal.js             workflow step: mirror marker → portal-registry
│   │   │   ├── mirror-accepted-issues.js     cron: 多 portal 循环 mirror,按评论命令分流
│   │   │   └── templates/vite-dev.yaml       k8s manifest 模板
│   │   ├── config/stages.yml                 stage enum(发评论 / 打 label / retry)单一权威
│   │   └── package.json                      axios / dotenv / js-yaml / portal-registry / atomgit-pr-reviews(workspace)
│   └── geo-fix/                              GEO 修复链路(5 stage)
│       ├── .github/agents/                   geo-developer.md + geo-code-reviewer.md
│       ├── scripts/
│       │   ├── lib/                          atomgit-api / community-map / geo-stage-common / geo-state / portal-build ...
│       │   ├── stages/                       geo 5 stage 脚本(01-parse / 02-implement / 03-build / 04-test / 05-push-pr)
│       │   ├── checks/                       SEO 静态校验(tdk / schema / sitemap / static-render / post-fix-verify)
│       │   ├── build-fix-tasks.js            issue problem_ids → fix-task 队列(含 questions.json + analyze)
│       │   ├── analyze-discoverability.js    现网 URL 抓取 + GEO 维度分析
│       │   ├── comment-geo-stage.js          GH mirror 切 stage label + 阶段评论
│       │   ├── comment-failure-to-upstream.js 失败回评 atomgit 上游 issue
│       │   └── poll-portal-status.js         (暂未启用)
│       ├── config/communities.yml            geo 专属(site_hosts / sitemap_url),按 alias 关联 portal-registry
│       ├── config/stages.yml                 geo 5 stage enum,单一权威
│       └── package.json                      axios / jsdom / playwright-core / yaml / portal-registry / atomgit-pr-reviews(workspace)
├── pnpm-workspace.yaml                       packages/* + packages/shared/* 声明
├── package.json                              workspace root(name=portal-workflow-monorepo,无 deps)
├── TODO.md                                   持续维护的 followup 清单
└── README.md                                 使用说明(小白入口)
```

> GHA 只识别根级的 `.github/workflows/` 和 `.github/actions/`,所以这两个目录不能下沉到
> `packages/`。workflow 用 `defaults.run.working-directory: packages/<pkg>/` 让所有 `run:` 步骤
> CWD 落到正确的包;composite action 通过 `${{ github.workspace }}/packages/<pkg>/scripts/...`
> 拿绝对路径(`defaults` 不影响 `uses:`)。

## 配置参考

### Secrets(必填,本仓 Settings → Secrets)

| 名称 | 用途 |
| --- | --- |
| `GITHUB_TOKEN` | 内置,GHA 自动注入,本仓 issue / label |
| `ATOMGIT_TOKEN` | AtomGit token:clone / push / createPR / 评论 / mirror 扫 issue(所有 portal 共用一个,单 token 模型,ADR-0020) |
| `ATOMGIT_ROBOT_TOKEN` | (可选)w-robot 账号 token;用于 `/draft` 草案回评 + mirror 接纳回评 + `/incorporate-review` 在 atomgit PR 的"修改点摘要"回评,让 atomgit 评论署名跟 commit author 对齐。缺失时降级到 `ATOMGIT_TOKEN`(admin),不致命(ADR-0029) |
| `PREVIEW_KUBECONFIG_B64` | k8s 预览部署(base64 编码 kubeconfig) |
| `PREVIEW_CLONE_TOKEN` | (可选)pod 内 clone portal 用,留空则复用 `ATOMGIT_TOKEN` |
| `GEO_GITHUB_TOKEN` | (geo-fix only)访问 geo-workflow 仓获取 questions.json |

### Variables(repo variables,可调整默认)

| 名称 | 默认 | 用途 |
| --- | --- | --- |
| `AI_MODEL` | `alibaba-cn/glm-5.1` | opencode model |
| `AI_AGENT` | `build` | opencode agent |
| `AI_EXTRA_ARGS` | `--dangerously-skip-permissions` | CI 必需 |
| `GIT_AUTHOR_NAME` | (必填) | commit author 名;必须是 atomgit 平台任一注册账号的用户名(推荐机器人账号如 `w-robot`) |
| `GIT_AUTHOR_EMAIL` | (必填) | commit author 邮箱;必须是 atomgit 平台**已注册账号**的邮箱,否则服务端 hook 会 reject |
| `PREVIEW_DOMAIN` | `ai.test.osinfra.cn` | 预览域名 |

### 可选环境变量

| 名称 | 用途 |
| --- | --- |
| `OPENCODE_TIMEOUT_MS` | opencode 单次超时,默认 25min |
| `GEO_BUILD_DISABLE` | 设 `1` 跳过 geo-fix 的 baseline + post-agent build |
| `CRITIC_DISABLE` | 设 `1` 跳过 geo-fix critic 评审 |

### portal-registry 注册

详见 [根 README §新增 portal](../README.md#新增-portal)。

### Runner 依赖

self-hosted runner `portal-ci-x86` 需预装:

- node 20+ + pnpm
- opencode CLI(`which opencode` 能找到)
- git + kubectl + curl + jq

## 本地调试

monorepo 用 pnpm workspace,根目录 `pnpm install` 同时装两包依赖。

```bash
pnpm install
export GITHUB_TOKEN=$(grep '^GITHUB_TOKEN' .env | sed 's/.*=[[:space:]]*//' | tr -d ' \r\n')
export ATOMGIT_TOKEN=$(grep '^ATOMGIT_TOKEN' .env | sed 's/.*=[[:space:]]*//' | tr -d ' \r\n')

# === portal 链路(packages/self-service/) ===
cd packages/self-service

# 跑某个 stage(需要先有上一阶段产物 $HOME/portal-workflow-data/work/<N>/...)
ISSUE_NUMBER=42 GITHUB_REPOSITORY=gzbang/portal-workflow \
  node scripts/stages/01-analyze-requirement.js

# 检查 portal-registry 解析 + mirror marker 反查
# (CWD 在 packages/self-service,workspace symlink 让 import('portal-registry') 解到 shared 包)
node -e "import('portal-registry').then(m => {
  console.log('portals:', m.loadPortals().map(p => p.alias));
  console.log('marker:', m.findByMirrorMarker('<!-- mirror-of: mindspore/mindspore-portal#42 -->')?.alias);
})"

# 跑预览部署(需要 KUBECONFIG)
KUBECONFIG=~/.kube/config \
PREVIEW_DOMAIN=preview.example.com \
node scripts/preview-deploy.js deploy --pr=123 --portal-owner=openeuler --portal-repo=openEuler-portal

# 跑 PR poll(不会真的关 issue,可以 dry-run 看 stdout)
GITHUB_REPOSITORY=gzbang/portal-workflow node scripts/poll-pr-status.js

# === GEO 链路(packages/geo-fix/) ===
cd ../geo-fix

# 跑单 stage(env 必填 GEO_ATOMGIT_OWNER/REPO/ISSUE,后续 stage 读 state.json 续跑)
GEO_ATOMGIT_OWNER=openeuler GEO_ATOMGIT_REPO=openEuler-portal GEO_ATOMGIT_ISSUE=123 \
  node scripts/stages/01-parse.js

# 单 issue dry-run build-fix-tasks(标准链路,需要预先构造 issue payload)
echo '{
  "portal": {"owner":"openeuler","repo":"openEuler-portal"},
  "issues": [{"number":123,"problem_ids":["q_074"]}]
}' | node scripts/build-fix-tasks.js
```

## 范围与限制

- 纳管多个 portal,清单见 [`portal-registry/portals.yml`](../packages/shared/portal-registry/portals.yml)
  (当前: openEuler、MindSpore、openGauss、openUBMC、UnifiedBus、HiFloat)
- 不预定义 portal 框架 / 目录:agent 进仓后自己探(看 `package.json` scripts / `pnpm-workspace.yaml` /
  `*.config.{ts,js}`)。如果探不出来,优先看是不是上游 portal 仓的目录 / scripts 命名需要规范化,
  而**不是**在 portal-workflow 这边硬编码(ADR-0018)
- 需求改动**小到中**(< 5 个文件,< 200 行 diff);大改动建议人工介入
- agent 不会改 `.github/`, `Dockerfile`, CI 配置(硬约束)
- 当前不接 webhook,AtomGit PR 状态靠 cron 4h 轮询(滞后最多 4 小时)
- 预览部署对所有 portal 开放(通过 base 仓 `refs/pull/N/head` fetch,fork 私有仓也可)
- GEO 链路目前只跑 fix + critic + push PR,**不接预览**(SEO 改动通常在 robots.txt / sitemap.xml /
  meta 级别,预览意义有限),PR 合并通过 portal 链路的 `poll-pr-status` 兜底关 issue
- self-hosted runner `portal-ci-x86` 是单点,长时间任务并发能力有限(portal 链路 60min /
  GEO 链路 60min)

## 参考

- [架构决策历史(31 条 ADR)](decisions.md)
- [README · 使用说明](../README.md)
- [TODO · followup 清单](../TODO.md)
