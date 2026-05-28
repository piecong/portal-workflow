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

- **现状**:[.github/workflows/self-service.yml:50-326](.github/workflows/self-service.yml#L50-L326) 把 10 步塞进同一个 job
- **症状**:
  - 失败必须靠 `/retry-<stage>` 二次触发,丢失 GitHub Actions 原生 step-level 缓存与重试
  - 60min timeout 是硬上限,大仓 + LLM 重排队就会撞顶
  - 可并行 step(测试 + build smoke)被强制串行
  - 跨 issue 也被 self-hosted runner 卡成串行
- **建议**:拆成 reusable workflow + 多 job,用 needs 链 + workflow_call 保留"一次评论跑全流程"
- **影响面**:`self-service.yml` 重写;stage 脚本几乎不动;需要 outputs 在 job 间传递 issue/portal context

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
- **影响面**:`portal-clone.js` 重写 `prepareWorkingCopy` / `recoverFeatureBranch`,加 `removeWorktree`;`work-context.js` 加 `issueWorktreeDir`;`poll-pr-status.js` 加清理钩子;`self-service.yml` 三处 inline PORTAL_DIR fallback 改新路径

---

## P1 — 代码层(6 项)

### #6 opencode 没有应用层重试

- **现状**:[scripts/lib/opencode-run.js:169-245](scripts/lib/opencode-run.js#L169-L245) 单次失败直接 reject
- **症状**:LLM 调用网络抖动是常态,任何 stage 一次 timeout / exit≠0 都要人工 `/retry-<stage>`
- **建议**:在 outputFile 不存在 / exit≠0 时自动单次重试,人工 `/retry` 留给"改完反馈再跑"的语义场景
- **影响面**:`opencode-run.js` 加一层 wrapper

---

### #10 mirror 15min cron + 15min self-heal = 用 polling 弥补缺失的 webhook

- **现状**:[scripts/mirror-accepted-issues.js](scripts/mirror-accepted-issues.js) + [.github/workflows/mirror-issues.yml](.github/workflows/mirror-issues.yml) — cron `8,23,38,53 * * * *`(2026-05 从 30min 收紧到 15min)
- **症状**:用户在 atomgit 评论 `/accept` → 15min cron 才反应 → 又 15min 自愈缓冲 → 最长 30min 用户才看到响应
- **建议**:
  - 中长期:接 AtomGit webhook(若平台支持)做 push 模式,cron 退化为兜底巡检(每 4h 一次即可)
  - 短期:再压缩到 5min(需先观测 15min 是否够用,以及 self-hosted runner 的负载)
- **影响面**:`mirror-issues.yml` cron 表达式;长期需新建 webhook 接收端

---

### #11 没有 unit test / CI 自检

- **现状**:`packages/*/scripts/lib/` 全部纯函数(portal-clone 的 cache 状态机、review-verdict 解析、portals.yml 加载、`extractAtomgitPrUrl` 正则、`inferCommitType` 启发式)**完全没有自动化测试**
- **症状**:所有正则 / 状态机 / git 边界都靠生产事故来发现
- **建议**:加 `vitest` + `pnpm test` + 一个 PR CI workflow,至少覆盖:
  - [parseVerdict](packages/self-service/scripts/lib/review-verdict.js)
  - [parseMirrorMarker](packages/shared/portal-registry/portals.js)
  - [extractAtomgitPrUrl](packages/self-service/scripts/poll-pr-status.js)
  - [inferCommitType](packages/self-service/scripts/stages/06-push-pr.js)
  - [stripTokenFromRemote](packages/self-service/scripts/lib/portal-clone.js) 后置检查
- **影响面**:新增 `tests/` 目录;`package.json` 加 vitest 依赖 + script;新增 `.github/workflows/ci.yml`

---

## P2 — 可优化(6 项)

### #18 self-service + geo-fix 重复的 `atomgit-api.js` 收编到 `packages/shared/`

- **现状**:[packages/self-service/scripts/lib/atomgit-api.js](packages/self-service/scripts/lib/atomgit-api.js)
  (~303 行)和 [packages/geo-fix/scripts/lib/atomgit-api.js](packages/geo-fix/scripts/lib/atomgit-api.js)
  (~297 行)两份 client 大部分方法重叠(client/retry/rejectOn4xx/createPR/updatePR/
  listPRs/getRef/getBranch/addIssueComment),但各有独有方法:
  - self-service 独有:`addLabels` / `removeLabels` / `closeIssue` / `PullRequestAlreadyExistsError`
  - geo-fix 独有:`listPullRequestComments` / `getPullRequestComment`
- **症状**:每次改 atomgit API 调用都得两边同步(或主动放任 drift),已经轻度 drift
- **背景**:`/incorporate-review` 落地时(ADR / commit待补)新加的共享方法直接走了
  `packages/shared/atomgit-pr-reviews/`,验证了 shared 包模式(已有 `portal-registry` 先例)。
  那次没顺手收编旧的 atomgit-api.js — 重构风险大于即时收益,留单独立项做
- **建议**:
  - 新建 `packages/shared/atomgit-api/`,合并两份方法(独有方法直接保留)
  - self-service / geo-fix 各自 `import { ... } from 'atomgit-api'` 替换 local lib
  - 验证策略:挪过去之后两边各跑一次真实 staging,对比行为
- **影响面**:两份 atomgit-api.js 删除 + 新建 shared 包;两个 package.json 加依赖;
  所有 stage 脚本 import 路径调整(可全文 search & replace)

---

### #13 `stdbuf` 在非 Linux runner 不可用

- **现状**:[scripts/lib/opencode-run.js:150](scripts/lib/opencode-run.js#L150) hardcode `stdbuf -oL -eL`
- **症状**:macOS 本地调试 `stdbuf` 不存在 → 直接挂掉
- **建议**:`command -v stdbuf >/dev/null && PREFIX="stdbuf -oL -eL" || PREFIX=""`,或 Node 侧用 `unbuffer` / `script -q /dev/null`
- **影响面**:`opencode-run.js` 一处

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

### #12 workflow 步骤前置代码重复 — 2026-05-25

- **方案**:[.github/actions/setup/action.yml](.github/actions/setup/action.yml) composite action,
  封装 checkout (fetch-depth 默认 1)+ pnpm install (--frozen-lockfile 失败降级)。
  4 个 workflow 各替换 1 处:`- uses: ./.github/actions/setup`。

### #3 workflow stage gate 改 decide step — 2026-05-25

- **方案**:加 `Decide which stages to run` step,从 start_stage 一次性算出
  `should_run_stage_1..6` 6 个布尔输出。后面 18 处 step 级 `if:` 统一改成
  `steps.decide.outputs.should_run_stage_N == 'true'`,新增 stage 只改 decide
  case 一处。
- **改动**:[.github/workflows/self-service.yml](.github/workflows/self-service.yml)
  在 `Parse command` 后加 `Decide` step;`grep -c "should_run_stage"` = 23 处
  (1 decide step 内部 + 18 stage 级 if 条件 + 4 注释引用)。js-yaml 解析验证通过。

### #2 三套状态机的 enum 统一到 config/stages.yml — 2026-05-25

- **方案(范围声明)**:本次只解决 _enum 重复_,不重写"三套 state 写入路径合一"
  (那需要重构 workflow YAML 里的进度板调用模式,可单开任务)。
- **改动**:
  - 新建 [config/stages.yml](config/stages.yml) 作为 6 个活跃阶段的单一权威
    (id / label_zh / stage_label / retry_suffix)
  - 新建 [scripts/lib/stages-config.js](scripts/lib/stages-config.js) 加载 + 提供 `getStages` /
    `getStageLabels` / `getStageIds`
  - [progress-board.js](scripts/lib/progress-board.js) 改从 stages-config 读 label,不再 inline
  - [work-context.js](scripts/lib/work-context.js) 删 dead `STAGES` / `stageIndex` /
    `nextStageOf`(无任何外部 import)
  - [self-service.yml](.github/workflows/self-service.yml) /retry case 分支
    加注释声明 retry_suffix 是 stages.yml 的 contract,改一处同步另一处
- **待办**:workflow YAML 的 case 分支因 yaml 不能 import 仍需手工同步;后续可加
  `node scripts/check-stages-config.js` 校验脚本(待 TODO #11 测试基建上线后做)。

### #7 `progress-board.js` 用 `gh` CLI 改走 github-api.js — 2026-05-25

- **方案**:[scripts/lib/github-api.js](scripts/lib/github-api.js) 加
  `updateIssueComment({ owner, repo, comment_id, body })`,
  [scripts/lib/progress-board.js](scripts/lib/progress-board.js) 的 init/mark 全部走 axios,
  不再 spawn `gh` CLI(去掉 `spawnSync`、`--input -` 两层 shell 转义、JSON.parse stdout)。

### #16 幽灵参数和不必要的 fallback — 2026-05-25

- **方案**:
  - **stage 2 getRepo 反查**:已在 #4 顺手删除 — yml 才是 portal default_branch 权威(ADR-0018)
  - **setStageLabel oldStage**:加可选参数,调用方传入已知的前置 label 时跳过 getIssue,
    省一次 API 调用。stage 1 保留全量扫(首次跑可能有 `failed` 残留),stage 2–6 + poll
    都按确定的前置 label 传 hint。
- **改动**:[scripts/lib/github-api.js](scripts/lib/github-api.js) `setStageLabel` 加
  `oldStage` 参数;5 个 stage 脚本 + poll-pr-status 各加一行 `oldStage`。

### #9 PR body 暴力截断破坏 Markdown 结构 — 2026-05-25

- **方案**:`excerpt` 截断后扫描所有 ``` 围栏开 / 关计数;奇数则在末尾补一行 ```
  补全 fence,避免 AtomGit 渲染崩坏。不解析嵌套(规范 markdown 不允许),够用。
- **改动**:[scripts/stages/06-push-pr.js](scripts/stages/06-push-pr.js) `excerpt` 改写,
  smoke test 覆盖 4 个 case(fence 未闭合 / 闭合 / 无 fence / 空)。

### #17 集中 parser 到 `agent-output-parser.js` — 2026-05-25

- **方案**:新建 [scripts/lib/agent-output-parser.js](scripts/lib/agent-output-parser.js)
  作为所有 agent marker 解析的唯一入口,future 加 marker 只改一处。
- **改动**:
  - `parseVerdict` 从 `review-verdict.js` 搬到 parser 文件
  - `extractChangeType` + `VALID_CHANGE_TYPES` 从 `stage-common.js` 搬过来
  - `review-verdict.js` 退化只保留 `reviewLoop` 控制流(+ re-export parseVerdict 兼容旧 import)
  - `stages/01` 改从 parser 文件 import `extractChangeType`

### #14 `**Decision**` 抽取范围过宽 — 2026-05-25

- **方案**:走"彻底删除"路线。`harvestDecisions` / `extractDecisionsFromMarkdown`
  / `appendAdr` 全是死代码(ADR-0013 早已禁用自动入库),保留只会让后续维护者
  误以为还在工作。
- **改动**:删 [scripts/lib/decision-log.js](scripts/lib/decision-log.js)
  整文件;stage-common 删 `harvestDecisions` + 相关 import;同步清理
  README + requirement-analyst.md 里"自动捕获 / 自动追加 ADR"的过时描述。

### #4 每个 stage 重复构造 `portalContext` — 2026-05-25

- **方案**:[scripts/lib/stage-common.js](scripts/lib/stage-common.js) 加
  `buildPortalAgentContext(env, variant)` 工厂,统一返回 `{alias, display_name, ..., note}`;
  variant ∈ {analyst, architect, developer, reviewer, tester} 决定 note 文案。
- **改动**:4 个 stage 脚本 inline 构造全部替换;顺手清掉 stage 2 里
  `getRepo` 反查 default_branch 的幽灵 fallback(yml 才是权威,见 ADR-0018,
  TODO #16 的一半提前做掉)。

### #15 `inferCommitType` 启发式 fix vs feat 的硬伤 — 2026-05-25

- **现状**:`06-push-pr.js inferCommitType` 默认 feat,bug 修复也变成 `feat: xxx`
- **方案**:从源头拿语义。新增 `**Change Type**: <feat|fix|docs|...>` marker 到
  requirement-analyst 输出,stage 1 抽取写入 `state.change_type`,stage 6
  `inferCommitType` 以 state.change_type 为 1 优先级(label 次之,diff 启发式兜底)。
- **改动文件**:
  - [scripts/lib/stage-common.js](scripts/lib/stage-common.js) 加 `extractChangeType` + `VALID_CHANGE_TYPES`
  - [.github/agents/requirement-analyst.md](.github/agents/requirement-analyst.md) 加 marker + 取值规则段
  - [scripts/stages/01-analyze-requirement.js](scripts/stages/01-analyze-requirement.js) 抽取并持久化
  - [scripts/stages/06-push-pr.js](scripts/stages/06-push-pr.js) `inferCommitType` 加 changeType 参数 + 合并 state 读取

### geo-fix 对齐 self-service 5 stage 状态机 — 2026-05-26

- **方案**:把 geo-fix 从 monolithic execute-fix-runs.js 拆成 5 stage 状态机
  (parse → implement → built → tested → push-pr),引入 state.json 持久化 +
  per-stage retry 命令,语义对齐 self-service。详见 ADR-0026。
- **改动文件**:
  - 新建 [packages/geo-fix/scripts/stages/](packages/geo-fix/scripts/stages/) 5 个 stage 脚本
    (01-parse / 02-implement / 03-build / 04-test / 05-push-pr)
  - 新建 [packages/geo-fix/scripts/lib/geo-stage-common.js](packages/geo-fix/scripts/lib/geo-stage-common.js)
    (parseEnv + buildAgentContext)+ [geo-state.js](packages/geo-fix/scripts/lib/geo-state.js)
    (readState/writeState/writeWorkFile)+ [geo-runner.js](packages/geo-fix/scripts/lib/geo-runner.js)
    (pushAndPr / parsePayload / buildPrBody,从 execute-fix-runs.js 抽出)
  - 重命名 `geo-fix-prompt.md` → [geo-developer.md](packages/geo-fix/.github/agents/geo-developer.md)
    / `geo-critic-prompt.md` → [geo-code-reviewer.md](packages/geo-fix/.github/agents/geo-code-reviewer.md)
  - 整体重写 [packages/geo-fix/config/stages.yml](packages/geo-fix/config/stages.yml) (5 stage enum + post_stages)
  - 整体重写 [.github/workflows/geo-fix.yml](.github/workflows/geo-fix.yml)
    (Parse + Decide 双 step + 5 stage 三段式 step + retry 命令扩展)
  - 改 [geo-progress-board.js](packages/geo-fix/scripts/lib/geo-progress-board.js) 适配 5 槽位模板
  - 剥离 `comment-geo-result.js` 内 atomgit 上游回评段(信息进 PR 描述,跟 self-service 对齐;
    该文件后续在 ADR-0027 收尾时整体删除)
  - 文档:根 [README.md](README.md) + [docs/design.md](docs/design.md) 同步,
    [docs/decisions.md](docs/decisions.md) 追加 ADR-0026
- **后续**:
  - critic 改 reviewLoop ≤3 轮(geo 当前单轮 verdict)
  - ~~删 `execute-fix-runs.js` / `comment-geo-result.js`(5 stage 稳定 1-2 轮生产后)~~
    → 已完成,详见 ADR-0027(同时清理了 `scan-geo-issues.js` + workflow legacy mode)
<!-- 改完一项 → 把该 section 整段移到这里,加完成日期 -->
