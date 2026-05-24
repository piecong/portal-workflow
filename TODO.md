# TODO — 架构评审问题清单

> 本文件汇总一次架构评审(2026-05-25)识别的 17 项优化点,按 P0 / P1 / P2 三档排期。
> 改一项 → 把对应章节移到底部 "Done" 区(保留链接,便于审计)。
>
> **优先级定义**
> - **P0 必修**:结构性 / 安全性 / 数据一致性风险,放任会持续生事故
> - **P1 应改**:已知 bug 或运维痛点,有手动 workaround 但浪费精力
> - **P2 可优化**:清理工作,不紧急但做了能提升可维护性

---

## P0 — 架构层(5 项)

### #1 单体 60min job 是最大的结构性风险

- **现状**:[.github/workflows/portal-self-service.yml:50-326](.github/workflows/portal-self-service.yml#L50-L326) 把 10 步塞进同一个 job
- **症状**:
  - 失败必须靠 `/retry-<stage>` 二次触发,丢失 GitHub Actions 原生 step-level 缓存与重试
  - 60min timeout 是硬上限,大仓 + LLM 重排队就会撞顶
  - 可并行 step(测试 + build smoke)被强制串行
  - 跨 issue 也被 self-hosted runner 卡成串行
- **建议**:拆成 reusable workflow + 多 job,用 needs 链 + workflow_call 保留"一次评论跑全流程"
- **影响面**:`portal-self-service.yml` 重写;stage 脚本几乎不动;需要 outputs 在 job 间传递 issue/portal context

---

### #2 三套状态机并存,真相分散

- **现状**:`state.json`([scripts/lib/work-context.js:108-119](scripts/lib/work-context.js#L108-L119)) + `stage:*` labels([scripts/lib/github-api.js:102-118](scripts/lib/github-api.js#L102-L118)) + `board.json`([scripts/lib/progress-board.js:26-33](scripts/lib/progress-board.js#L26-L33))
- **症状**:
  - 三处定义 stage 枚举,新增/重命名 stage 必漏一处
  - 自愈逻辑([scripts/mirror-accepted-issues.js:63-72](scripts/mirror-accepted-issues.js#L63-L72))靠 label 判存活;`/retry` 靠 state.json;UI 靠 board.json
  - 任一处不同步就出诡异行为
- **建议**:选 label 或 state.json 一个做唯一权威,其他从它派生;每次 `writeState` 同步派生
- **影响面**:`work-context.js` / `github-api.js setStageLabel` / `progress-board.js` / `mirror-accepted-issues.js`

---

### #3 workflow YAML 里手写的 stage gate 极易出 bug

- **现状**:[.github/workflows/portal-self-service.yml:158-302](.github/workflows/portal-self-service.yml#L158-L302) 每 stage 重复 `if: contains(fromJSON('["init","design","implement","tested"]'), steps.parse.outputs.start_stage)`
- **症状**:6 stage × 3 step(开始 / 执行 / 完成) = 18 处手写枚举,新增 stage 必漏
- **建议**:加 `Decide stages` step,一次输出 `should_run_stage_N=true/false`,后面 step 统一 `if: steps.decide.outputs.should_run_stage_2 == 'true'`
- **影响面**:`portal-self-service.yml` 一处;可与 #1 合并改造

---

### #4 每个 stage 重复构造 `portalContext`

- **现状**:
  - [scripts/stages/01-analyze-requirement.js:42-52](scripts/stages/01-analyze-requirement.js#L42-L52)
  - [scripts/stages/02-design-architecture.js:40-50](scripts/stages/02-design-architecture.js#L40-L50)
  - [scripts/stages/03-implement-feature.js:39-48](scripts/stages/03-implement-feature.js#L39-L48)
  - [scripts/stages/04-test.js:38-50](scripts/stages/04-test.js#L38-L50)
- **症状**:
  - 字段名漂移(stage 2 叫 `portal_repo_info`,stage 3/4 叫 `portal_repo`)
  - "托管在 AtomGit,不是 GitHub" 提示有三个不同版本
  - 改字段必漏一处
- **建议**:[scripts/lib/stage-common.js](scripts/lib/stage-common.js) 加 `buildPortalAgentContext(env, { variant })` 工厂,统一字段名 + note
- **影响面**:`stage-common.js` 加 helper,4 个 stage 脚本各改 1 处

---

### #5 self-hosted runner 单点 + cache 共享 = 隐性数据竞争

- **现状**:[scripts/lib/portal-clone.js:124-147](scripts/lib/portal-clone.js#L124-L147) 的 `refreshCache` 对同一 portal 仓的 `$HOME/portal-workflow-data/<repo>/` 做 `git reset --hard`
- **症状**:
  - 跨 issue 同 portal 的 stage 3/4/5/6 全部共享 working tree
  - 任何一个 issue 的 refresh 都会冲掉其他 issue 的 feature 分支 working tree
  - [scripts/stages/06-push-pr.js:43-99](scripts/stages/06-push-pr.js#L43-L99) 的两段 `recoverFeatureBranch` 兜底就是这个问题的症状,不是根治
  - README 自己承认"self-hosted runner `portal-ci-x86` 是单点"靠串行运行隐藏问题;架构不该 bake in 这个假设
- **建议**:每 issue 用 `git worktree add` 独立 working tree,共享 `.git/objects`,clone 一次后续 worktree 几秒
  - 布局:`<DATA_ROOT>/<repo>/`(main,常驻 default 分支)+ `<DATA_ROOT>/<repo>-issue-<N>/`(per-issue worktree)
  - 清理:[scripts/poll-pr-status.js](scripts/poll-pr-status.js) 关 issue 时调 `git worktree remove`
- **影响面**:`portal-clone.js` 重写 `prepareWorkingCopy` / `recoverFeatureBranch`,加 `removeWorktree`;`work-context.js` 加 `issueWorktreeDir`;`poll-pr-status.js` 加清理钩子;`portal-self-service.yml` 三处 inline PORTAL_DIR fallback 改新路径

---

## P1 — 代码层(6 项)

### #6 opencode 没有应用层重试

- **现状**:[scripts/lib/opencode-run.js:169-245](scripts/lib/opencode-run.js#L169-L245) 单次失败直接 reject
- **症状**:LLM 调用网络抖动是常态,任何 stage 一次 timeout / exit≠0 都要人工 `/retry-<stage>`
- **建议**:在 outputFile 不存在 / exit≠0 时自动单次重试,人工 `/retry` 留给"改完反馈再跑"的语义场景
- **影响面**:`opencode-run.js` 加一层 wrapper

---

### #7 `progress-board.js` 用 `gh` CLI 而非 `github-api.js`

- **现状**:[scripts/lib/progress-board.js:72-82](scripts/lib/progress-board.js#L72-L82) 走 shell 进程 + JSON.parse;[scripts/lib/github-api.js](scripts/lib/github-api.js) 已经有完整 axios 客户端 + 重试
- **症状**:两套 HTTP 路径不一致,future 移植 / 测试都困难;`gh` CLI 不可用时静默挂掉
- **建议**:加 `updateIssueComment({ owner, repo, comment_id, body })` 到 `github-api.js`,`progress-board.js` 改用它
- **影响面**:`github-api.js` 加一个 export;`progress-board.js` 替换 gh 调用

---

### #8 ROBOT_TOKEN 缺失静默 fallback 削弱权限边界

- **现状**:[scripts/stages/06-push-pr.js:149](scripts/stages/06-push-pr.js#L149) `token: process.env.ATOMGIT_ROBOT_TOKEN || process.env.ATOMGIT_TOKEN`
- **症状**:设计本意"低权 token 只能 push 已存在分支",生产没配 ROBOT_TOKEN 时静默用高权 token,security boundary 失效且无告警
- **建议**:启动时 `console.warn('⚠️ ATOMGIT_ROBOT_TOKEN 未配置,将使用 ATOMGIT_TOKEN 推 commits(降级权限边界)')`,至少留痕
- **影响面**:`06-push-pr.js` 加一行 warn

---

### #9 PR body 暴力截断破坏 Markdown 结构

- **现状**:[scripts/stages/06-push-pr.js:303-306](scripts/stages/06-push-pr.js#L303-L306) `md.split('\n').slice(0, lines).join('\n')`
- **症状**:若 requirements / design 文档前 60 行落在 fenced code block 中间,PR body 出现未闭合 ``` → AtomGit 渲染全乱
- **建议**:遇到未闭合 ``` 自动补一行 ``` 收尾,或换"提取第一个 H2 段落"的语义截断
- **影响面**:`06-push-pr.js` 改 `excerpt`

---

### #10 mirror 30min cron + 15min self-heal = 用 polling 弥补缺失的 webhook

- **现状**:[scripts/mirror-accepted-issues.js](scripts/mirror-accepted-issues.js) + [.github/workflows/mirror-issues.yml](.github/workflows/mirror-issues.yml)
- **症状**:用户在 atomgit 打 label → 30min cron 才反应 → 又 15min 自愈缓冲 → 最长 45min 用户才看到响应
- **建议**:
  - 中长期:接 AtomGit webhook(若平台支持)做 push 模式,cron 退化为兜底巡检(每 4h 一次即可)
  - 短期:把 cron 调到 5–10 min
- **影响面**:`mirror-issues.yml` cron 表达式;长期需新建 webhook 接收端

---

### #11 没有 unit test / CI 自检

- **现状**:`scripts/lib/` 全部纯函数(portal-clone 的 cache 状态机、review-verdict 解析、portals.yml 加载、`extractAtomgitPrUrl` 正则、`inferCommitType` 启发式)**完全没有自动化测试**
- **症状**:所有正则 / 状态机 / git 边界都靠生产事故来发现
- **建议**:加 `vitest` + `pnpm test` + 一个 PR CI workflow,至少覆盖:
  - [parseVerdict](scripts/lib/review-verdict.js)
  - [parseMirrorMarker](scripts/lib/portals.js)
  - [extractAtomgitPrUrl](scripts/poll-pr-status.js)
  - [inferCommitType](scripts/stages/06-push-pr.js)
  - [stripTokenFromRemote](scripts/lib/portal-clone.js) 后置检查
- **影响面**:新增 `tests/` 目录;`package.json` 加 vitest 依赖 + script;新增 `.github/workflows/ci.yml`

---

## P2 — 可优化(6 项)

### #12 workflow 步骤前置代码重复

- **现状**:4 个 workflow([portal-self-service.yml](.github/workflows/portal-self-service.yml) / [preview-deploy.yml](.github/workflows/preview-deploy.yml) / [mirror-issues.yml](.github/workflows/mirror-issues.yml) / [poll-pr-status.yml](.github/workflows/poll-pr-status.yml))都有:
  ```yaml
  - uses: actions/checkout@v4
    with: { fetch-depth: 1 }
  - run: pnpm install --frozen-lockfile || pnpm install
  ```
- **建议**:抽成 composite action `.github/actions/setup/`
- **影响面**:新增 1 个 composite action,4 个 workflow 各替换 1 处

---

### #13 `stdbuf` 在非 Linux runner 不可用

- **现状**:[scripts/lib/opencode-run.js:150](scripts/lib/opencode-run.js#L150) hardcode `stdbuf -oL -eL`
- **症状**:macOS 本地调试 `stdbuf` 不存在 → 直接挂掉
- **建议**:`command -v stdbuf >/dev/null && PREFIX="stdbuf -oL -eL" || PREFIX=""`,或 Node 侧用 `unbuffer` / `script -q /dev/null`
- **影响面**:`opencode-run.js` 一处

---

### #14 `**Decision**` 抽取范围过宽

- **现状**:[scripts/lib/decision-log.js:74-82](scripts/lib/decision-log.js#L74-L82) 全局正则扫所有 markdown
- **症状**:
  - reviewer 输出里举例时也常写 `**Decision**:` → 误抽
  - 当前架构靠"stage-common 不在某些阶段调 harvestDecisions"绕开
  - [scripts/stages/02-design-architecture.js:143](scripts/stages/02-design-architecture.js#L143) 已注释"不自动入 ADR" → 死代码风险
- **建议**:要么彻底去掉自动 ADR 入库(ADR-0013 事实上已禁用),要么把抽取限定在"最后一个 H2 段落 + 末尾"
- **影响面**:`decision-log.js` 改正则范围,或彻底删除 `harvestDecisions`

---

### #15 `inferCommitType` 启发式 fix vs feat 的硬伤

- **现状**:[scripts/stages/06-push-pr.js:321-353](scripts/stages/06-push-pr.js#L321-L353) 评论已经承认"fix vs feat 仅靠 diff 不可靠区分"
- **症状**:默认 `feat`,所有 bug 修复也变成 `feat: xxx`
- **建议**:在 [requirement-analyst agent](.github/agents/requirement-analyst.md) 输出 schema 加 `change_type: feat|fix|docs|refactor`,从源头拿到语义,不再从 diff 反推
- **影响面**:`requirement-analyst.md` 加 schema 段;`06-push-pr.js` 优先读 state 里的 change_type

---

### #16 一些"幽灵"参数和不必要的 fallback

- **现状**:
  - [scripts/stages/02-design-architecture.js:33-38](scripts/stages/02-design-architecture.js#L33-L38) 拉远端 default_branch 覆盖 yml,但 yml 才是权威(ADR-0018)
  - [scripts/lib/github-api.js:102-118](scripts/lib/github-api.js#L102-L118) 的 `setStageLabel` 每次 stage 推进都 `getIssue` 一次,6 stage = 6 次额外 API 调用
- **建议**:
  - 删 stage 2 的 getRepo 反查
  - `setStageLabel` 接收 `oldStage` 参数,由调用方记录,省一次 fetch
- **影响面**:`02-design-architecture.js` / `github-api.js`

---

### #17 `extractDecisionsFromMarkdown` 与 `parseVerdict` 应集中到一个 `agent-output-parser.js`

- **现状**:[scripts/lib/decision-log.js](scripts/lib/decision-log.js) 和 [scripts/lib/review-verdict.js](scripts/lib/review-verdict.js) 散在两个文件
- **症状**:本质都是"从 LLM markdown 抽结构化字段",future 新增 marker(例如 `**ChangeType**:`)一处加更难
- **建议**:合并成 `scripts/lib/agent-output-parser.js`
- **影响面**:重命名 + 合并 2 个文件;改 import 路径

---

## 建议执行顺序

如果只能挑 3 件做,按 ROI 排序:

1. **#1 + #5**:拆 monolithic job + 每 issue 独立 worktree
   - 解掉**单点串行**和**缓存污染**两个最深的痛点
   - 同时做,避免改 PORTAL_DIR 接口时反复触动
2. **#2 + #3**:统一 state machine
   - 当前 18 处枚举 + 3 套状态是规模化瓶颈
   - 加第 3 个 portal / 第 7 个 stage 时会爆
3. **#11**:给 `scripts/lib/` 加 vitest 测试
   - 投入产出比最高
   - 后续做 #1 / #2 / #5 这种大改时,有测试网保护

---

## Done

<!-- 改完一项 → 把该 section 整段移到这里,加完成日期 -->
