# 决策日志 (ADR)

> 记录关键技术 / 产品决策。每条独立编号 (ADR-NNNN),**只追加不删除**;新决策追加到文件末尾,保持编号升序。
> 旧决策需要否决时,新写一条 ADR 把旧的标 "已取代 (取代者: ADR-XXXX)"。

## 模板

```text
## ADR-NNNN: <标题>

- 日期: YYYY-MM-DD
- 状态: 提议 / 已采纳 / 已取代 (取代者: ADR-XXXX)
- 关联: (可选)issue / PR / 文件路径
- 上下文: 为什么要做这个决定?面临什么问题?
- 选项:
  - A. ...
  - B. ...
- 决定: 选 X
- 后果: 带来的好处 / 接受的代价 / 后续要做的事
```

---

<!-- 新决策追加到文件末尾,保持升序 -->

## ADR-0001: 协调仓在 GitHub,实现仓在 AtomGit (gitcode.com)

- 日期: 2026-05-20
- 状态: 已采纳
- 上下文: openEuler portal 真实代码托管在 atomgit.com / gitcode.com (双域名同源),但需求/缺陷提交者和维护者更熟悉 GitHub 的 issue + GitHub Actions 体验。需要在两个平台之间做协调。
- 选项:
  - A. 整个流程跑在 AtomGit (用 AtomGit CI/CD)
  - B. 协调仓放 GitHub (本仓),实现仓 (push/PR) 在 AtomGit,跨仓 token 桥接
  - C. 单建 webhook 服务整合
- 决定: B
- 后果:
  - 提交者在 `gzbang/portal-workflow` (GitHub) 提 issue,维护者评论 `/accept`,全自动跑
  - 跨仓操作走 `ATOMGIT_TOKEN`,本仓评论走内置 `GITHUB_TOKEN`
  - GitHub Actions 体验成熟,但 AtomGit 的 PR / 预览生命周期需要本仓 poll 来同步状态 (poll-pr-status.yml)
  - 与 `geo-develop` 仓的协调仓模式 (ADR-0001 in geo-develop) 一致

## ADR-0002: clone 用 self-hosted runner 持久缓存 + 浅克隆

- 日期: 2026-05-20
- 状态: 已采纳
- 关联: scripts/lib/portal-clone.js
- 上下文: openEuler-portal 仓很大 — 实测浅克隆 (--depth 1) 也要 ~3 分钟,工作目录 ~4 GB,13471 文件。每次 /accept 都 fresh clone 不可接受。
- 选项:
  - A. GitHub 托管 runner + actions/cache 缓存 node_modules (clone 本身无法被 actions/cache 加速,且 6 小时上限有压力)
  - B. self-hosted runner (`portal-ci-x86`) + `$HOME/.cache/portal-workflow/portal/` 持久缓存 + 浅克隆 (--depth 50) + `git fetch + reset --hard origin/<default>`
  - C. 用 git worktree (一个 bare repo 多个 worktree)
- 决定: B
- 后果:
  - runner 上需要预留 ~5 GB 空间给 cache
  - 缓存破损 (.git 不全 / fetch 失败) 自动 fallback fresh clone
  - 切 feature 分支用 `git checkout -B <branch> origin/<default>`,确保 base 干净

## ADR-0003: AI 客户端用 opencode + glm-5.1

- 日期: 2026-05-20
- 状态: 已采纳
- 上下文: 需要 LLM 完成需求分析、架构设计、代码开发、评审、测试用例编写等多角色任务。参考项目 `openEuler-portal-mirror` 和 `geo-develop` 已经标准化了 opencode + glm-5.1 的方案。
- 选项:
  - A. 沿用 opencode + glm-5.1 (复用 self-hosted runner 现有配置)
  - B. 接 Claude API
  - C. 接 OpenAI API
- 决定: A
- 后果:
  - workflow env 默认 `AI_MODEL=alibaba-cn/glm-5.1` `AI_AGENT=build` `AI_EXTRA_ARGS=--dangerously-skip-permissions`
  - 通过 repo variable 可灵活切换 model id
  - CI 无 TTY → 必须 `--dangerously-skip-permissions`,否则 opencode 会因读写确认 hang 死 (`geo-develop` 实测)

## ADR-0004: `/accept` 一条命令全自动串联,`/retry` 重试中间步骤

- 日期: 2026-05-20
- 状态: 已采纳
- 关联: .github/workflows/portal-self-service.yml
- 上下文: 用户原意是"接纳需求后,后续全自动",所以不应该按步骤要求多次评论。但全自动失败时不能要求重头跑(浪费 clone + 一次 LLM 调用)。
- 选项:
  - A. 每个阶段单独命令 (`/accept` → `/design` → `/develop` → `/pr`)
  - B. 一条 `/accept` 自动串联全部,失败用 `/retry` 或 `/retry-<stage>` 续跑
- 决定: B
- 后果:
  - 主 workflow 是一个 60min timeout 的大 job,内部 10 步;成功路径只需要一次评论
  - `/retry` 读 `/tmp/portal-workflow/<issue>/state.json` 判断从哪一步续
  - `/retry-design` / `/retry-develop` / `/retry-pr` 显式指定续跑阶段

## ADR-0005: 设计 / 代码评审最多 3 轮,verdict 用结构化标记

- 日期: 2026-05-20
- 状态: 已采纳
- 关联: .github/agents/design-reviewer.md, .github/agents/code-reviewer.md
- 上下文: 需要 reviewer agent 真实拦截不合格的设计 / 代码,但 LLM 多轮自我评审会发散 / 无限循环。
- 选项:
  - A. 不评审,直接进下一步
  - B. 评审 1 轮,通过才进下一步,否则失败
  - C. 评审最多 3 轮,每轮反馈给被评审 agent 修正
- 决定: C,且 reviewer 输出必须用 `<!-- review-verdict: PASSED|NEEDS_ADJUSTMENT|FAILED -->` 结构化标记
- 后果:
  - PASSED → 进下一步
  - NEEDS_ADJUSTMENT → 第 i 轮 (i ≤ 3) 反馈给被评审 agent 修正
  - FAILED → 立即停止,评论失败原因 + 等用户 `/retry`
  - 3 轮还在 NEEDS_ADJUSTMENT,降级为 FAILED,issue 评论 ⚠ 需要人工介入
  - reviewer 输出用 HTML 注释 marker,正则容易稳定解析

## ADR-0006: PR 预览复用 k8s vite-dev 模式

- 日期: 2026-05-20
- 状态: 已采纳
- 关联: .github/workflows/preview-deploy.yml, scripts/preview-deploy.js, scripts/templates/vite-dev.yaml
- 上下文: 用户指定预览部署沿用 `openEuler-portal-mirror/.github/workflows/pr-deploy-preview.yml` 的 k8s 模式 (域名级隔离 `portal-issue-N.${DOMAIN}`,pod 内 clone + vite dev),不走 OBS 路径前缀方案。
- 选项:
  - A. OBS + 路径前缀 (`/pr-N/`) 静态托管 — 需要 vitepress base 动态化
  - B. k8s + 域名级 host (`portal-issue-N.${DOMAIN}`) + vite dev server — 不改 vitepress 配置,改 server.allowedHosts
- 决定: B
- 后果:
  - 沿用现有 `scripts/templates/vite-dev.yaml` (从 openEuler-portal-mirror 移植)
  - clone URL 改 AtomGit 形式 `https://oauth2:$ATOMGIT_TOKEN@atomgit.com/...`
  - vitepress allowedHosts 需在 pod 启动后注入 (从 openEuler-portal-mirror 借了 `VITEPRESS_ALLOWEDHOSTS_PATCH`)
  - 预览域名 / kubeconfig 通过 repo secrets / variables 注入

## ADR-0007: 阶段间状态用 issue labels + /tmp/state.json 双轨,labels 主权威

- 日期: 2026-05-20
- 状态: 已采纳
- 关联: scripts/lib/work-context.js, scripts/lib/github-api.js (setStageLabel)
- 上下文: 每个 issue 走 init → requirement → design → implement → tested → built → pushed → pr-created → merged → closed 状态机。`/retry` 时要能续跑,且要支持人工 ssh runner 查问题。
- 选项:
  - A. 仅 issue labels (`stage:requirement` 等)
  - B. 仅 `/tmp/state.json`
  - C. 双轨:labels (CI 权威) + state.json (本地审计)
- 决定: C
- 后果:
  - workflow 每阶段结束更新 issue 的 `stage:*` label,旧 stage label 自动移除 (setStageLabel)
  - `/tmp/portal-workflow/<issue>/state.json` 同步写,内含 portal_branch / portal_pr_url / preview_url 等
  - `/retry` 决策路径:state.json 缺 → 从 init 重跑;有 → 从 next(state.stage) 续
  - 失败时:打 `failed` label 并保留 `stage:*` (说明卡在哪一步)

## ADR-0008: agent 中的关键决策自动同步到 ADR

- 日期: 2026-05-20
- 状态: 已采纳
- 关联: scripts/lib/decision-log.js
- 上下文: 用户明确"每一次关键决策要有 decision 记录"。agent 在执行过程中(选库、选方案、定 API 形态)的判断应该可追溯。
- 选项:
  - A. 仅人工写 ADR (workflow 自身演进)
  - B. 每个 agent prompt 强制 `**Decision**: ...` 段,workflow 末尾自动抽取追加 ADR
- 决定: B
- 后果:
  - 所有 agent prompt 都要求"若做了关键技术决策,在输出末尾追加 `**Decision**: <一句话决策>` 段"
  - workflow 各 stage 结束扫输出文件,extractDecisionsFromMarkdown 抽取并 appendAdr
  - ADR 编号在 decisions.md 内自动递增,issue 评论里也回链 ADR id

## ADR-0009: 预览部署当前仅手动触发(过渡期)

- 日期: 2026-05-20
- 状态: 已取代 (取代者: ADR-0019)
- 关联: .github/workflows/preview-deploy.yml, scripts/stages/06-push-pr.js, scripts/poll-pr-status.js
- 上下文: 主链路(需求 → 设计 → 评审 → 代码 → 评审 → 测试 → PR)是 LLM 串联,可靠性
  还在验证阶段。第一版若同时把 preview 也接成自动 dispatch,主链路任何小错误都会触发
  一次 k8s 部署,资源浪费 + 无人值守时 pod 占用难以收尾。
- 选项:
  - A. push-pr 完成立刻 dispatch preview-deploy,poll 检测到 merged 自动 dispatch cleanup
  - B. push-pr / poll 不 dispatch,在 issue 评论里贴一条带参数的 workflow_dispatch URL,
    reviewer 自己跑 deploy / cleanup
  - C. 完全删除 preview-deploy 相关代码,以后再加
- 决定: B(过渡期)
- 后果:
  - 主链路 / poll 跑通后,reviewer 点链接跑 workflow_dispatch 即可,体验损失小
  - preview-deploy.yml 的 repository_dispatch 触发段**保留注释**,后续恢复时取消注释即可
  - scripts/stages/06-push-pr.js 和 scripts/poll-pr-status.js 不再 import dispatchEvent
  - 等主链路连续 N 次跑通且 reviewer 对预览有信心后,再写新的 ADR 把本条标"已取代"
  - 不影响主链路核心功能(需求 → PR 完整闭环仍自动)

## ADR-0010: opencode 子进程用 bash + 真实管道 + stdbuf + 进程组,stdio 直通 workflow log

- 日期: 2026-05-21
- 状态: 已采纳
- 关联: scripts/lib/opencode-run.js
- 上下文: 首次跑 workflow (GitHub Actions run 26212911169) 阶段 1 后 hang 死,workflow log
  长时间无任何 opencode 输出。排查发现两个原因叠加:
  - opencode stdout/stderr 默认是 block buffer (4KB),长跑时 workflow log 几分钟不动 → 误判挂死
  - 第一版用 node 自己 `child.stdin.write(prompt); end()` 喂 stdin,glm-5.1 后端在 node-pipe
    形态下偶发不识别 EOF,opencode 进入"等输入"死等
  - 第一版 stdio: 'pipe' 把 stdout 重定向到 log 文件,workflow log 看不到任何东西,
    只能等跑完才知道发生了什么
- 选项:
  - A. 保留 node 管道 + log 文件,加心跳日志兜底
  - B. 切到 bash + 真实管道 + stdbuf -oL -eL,stdio: 'inherit' 直通 workflow log,
    detached + 进程组 SIGKILL(与 geo-develop/scripts/execute-fix-runs.js 一致)
  - C. 用 node 写 PTY (node-pty) 模拟终端
- 决定: B(与 geo-develop 现役方案对齐)
- 后果:
  - `cat $promptFile | stdbuf -oL -eL opencode run - --model X --agent Y ... [ | tee $outputFile ]`
  - reviewer 在 GHA Actions 页面**实时**能看到 agent 在干嘛,排查 hang vs 慢一目了然
  - 进程组 SIGKILL 兜底:opencode fork 出来的 LLM 调用子进程也能被收尾
  - prompt 文件落盘到 `$workDir/opencode-prompt-<label>-<ts>.txt`,SSH 到 runner 后
    `cat prompt | opencode ...` 可一键 replay(故障复现极快)
  - trade-off:本地 log 文件只记 header + replay 命令,完整输出靠 workflow log
    (要 log 文件 + workflow log 双写,需要再 wrap 一层 tee,会侵入 captureStdoutToOutput
    互斥逻辑,目前不值得)
  - 新增 captureStdoutToOutput 选项,给"只读 agent 只 print stdout 不写文件"(如 reviewer)
    场景兜底(对齐 geo-develop runCritic)

## ADR-0011: developer 不 commit,reviewer 的 diff 必须看 working tree

- 日期: 2026-05-22
- 状态: 已采纳
- 关联: scripts/lib/portal-clone.js (diffAgainstDefault / fullDiff), scripts/stages/03-implement-feature.js
- 上下文: issue #1 第一次完整跑通后,code-reviewer 每一轮都报"git_diff 与 git_stat
  均为空,无法验证任何实际代码改动" → NEEDS_ADJUSTMENT,3 轮后 FAILED,死循环。
  根因:stage 3 给 developer 的指令是"用 Edit/Write 改代码,**不要 git commit / push**"
  (避免 developer 在循环中提多个无意义 commit,统一由 stage 6 commitAll),所以 developer
  改完后 HEAD 仍 = origin/master,改动只在 working tree。原 diff 函数用 `git diff
  origin/master...HEAD` (3 点) 只比 commit 历史 → 永远是空 → reviewer 看不到任何改动。
- 选项:
  - A. 让 developer 每轮自己 commit,reviewer 用 3 点 diff
  - B. diff 函数改成 2 参数 `git diff origin/master`,拿 working tree 跟 ref 比,包含未 commit 改动
  - C. developer 改完后 stage 脚本里自动 `git add -A && git commit --amend`,保持 HEAD 跟改动同步
- 决定: B,且 diff 前先 `git add --intent-to-add -A` 兜底 untracked 新建文件
- 后果:
  - `diffAgainstDefault` / `fullDiff` 改用 2 参数形式,working tree 改动直接对 reviewer 可见
  - issue #1 实际跑通后又发现一个延伸 bug:`git diff` 默认**不显示 untracked 文件**,而
    developer 用 Write 工具新建的文件(如 SigListSkeleton.vue)既没 add 也没 commit →
    reviewer 看不到这个文件 → "diff 里没有 X 文件,会编译失败" → 浪费 2 轮 NEEDS_ADJUSTMENT。
    在两个 diff 函数内部先跑 `git add --intent-to-add -A`,这是 git 专为此场景设计的标记 —
    只声明"准备 commit",不真的 stage 内容,后续 stage 6 commitAll 行为完全不变。
  - stage 3 "不要 commit" 的指令保留 (避免循环里污染 commit 历史 / 与 stage 6 commitAll 冲突)
  - stage 6 仍走"先 commitAll 再 push",2 参数 diff 在那一阶段同样工作(working tree 此时
    已 clean,等价于和 origin/master 比 HEAD)
  - 这是个**配套设计**:未来谁想动 stage 3 让 developer commit,需要同步把 diff 切回 3 点;
    谁想让 reviewer 看 commit 历史,必须先让 developer 在每轮内提 commit。两边任改一边都
    会让 diff 失真,所以在这里明确记录约束。

## ADR-0012: AtomGit Web URL 与 API 兼容性归一化

- 日期: 2026-05-22
- 状态: 已采纳
- 关联: scripts/lib/atomgit-api.js (atomgitPrWebUrl), scripts/lib/atomgit-pr-cli.mjs,
  scripts/stages/06-push-pr.js, scripts/poll-pr-status.js, commit 683a96c
- 上下文: issue #1 第一次跑通后暴露两个 AtomGit 平台兼容性 bug,reviewer 体验全坏:
  - bug A (URL 错):AtomGit web 上 PR 的规范入口是 `/pull/<N>`(单数),但 API
    返回的 `html_url` 偶尔是 `/merge_requests/<N>`(legacy 字段);workflow 之前
    自己拼又用了 `/pulls/<N>`(复数)。三种形式都不是当前 web 能点开的真实 URL,
    reviewer 点都 404。
  - bug B (open PR 误判 merged):AtomGit API 对未合并 PR 的 `merged_at` 字段
    返回**空字符串** `""`(标准是 `null`)。`poll-pr-status.js` 用 `merged_at != null`
    判定 → 在 JS 里 `"" != null === true` → open PR 被识别成 merged → 错误关闭协调
    issue + 打 `stage:merged` label + 评论 "✅ PR 已合并",提交者完全被误导。
- 选项:
  - A. 每处用到时各自 if/else 处理,接受散落分布
  - B. 抽一个 `atomgitPrWebUrl({owner, repo, number})` helper,所有展示给人看的 URL
    都过它;merged 判定改用 `Boolean(merged_at)` truthy 检查(空串/null/undefined
    都算未合并)
  - C. 提 issue 到 AtomGit 推他们修接口
- 决定: B
- 后果:
  - 凡是要展示给提交者 / reviewer / PR 评论里的 web URL,**统一**用 `atomgitPrWebUrl()`
    拼,**不要**用 `pr.html_url`(API 返回值不可信)
  - 凡是判定 PR 状态用的字段,只要可能取到空串(merged_at / closed_at 等),
    必须 `Boolean(field)` truthy 比对,不要 `!= null` / `=== null`
  - REST API 路径 `/pulls/<N>`(复数)**不动** —— 那是 API contract,不是 web URL,
    AtomGit 服务端用的就是复数路由
  - 这条规则适用于未来所有跨 GitHub ↔ AtomGit 接面:**永远不要假设 AtomGit 字段
    遵守 GitHub API 的语义/类型契约**;每发现一个 quirk 就在本 ADR 追加要点

## ADR-0013: runner-side 数据目录单一权威 + 三层 PR 净化 + 旧布局自动迁移

- 日期: 2026-05-22
- 状态: 已采纳;**防线 1(cleanWorkflowArtifacts)已被 ADR-0017 取代**(`.claude/.geo/`
  可能是合法 tracked 在 portal master 上的内容,主流程 `rm -rf` 会把合法文件当 deletion
  收进 commit;主流程不再做盲清,偶发需要清理由维护者手工 rm)
- 关联: scripts/lib/work-context.js (DATA_ROOT / PORTAL_CACHE_ROOT / WORK_ROOT),
  scripts/lib/portal-clone.js (migrateLegacyCache / cleanWorkflowArtifacts),
  scripts/lib/opencode-run.js (logDir 参数),
  .github/agents/developer.md (改动范围硬性约束),
  .github/workflows/portal-self-service.yml, .github/actions/{clone-portal,run-agent}/action.yml
- 上下文: issue #1 第二次跑通后产出的 AtomGit PR #1 含 **1239 个文件改动**,远超预期(SIG
  loading state 这个需求实际只该 touch ~13 个文件)。事后审计 PR files API,定位到三个
  互相独立的污染源:
  1. **opencode 物化 `~/.claude/` 到 cwd**:opencode 启动时会把 user-level `~/.claude/skills/`
     和 `.claude/commands/` materialize 到当前工作目录;developer agent 的 cwd 被设为 portal
     working tree,于是 `.claude/` (91 文件)被 stage 6 的 `git add -A` 收进 commit。
  2. **developer agent freelance 大重构**:LLM 把 `app/.vitepress/{tdks,jsonld,sitemap}/`
     的现有体系**整个重写**成 `.geo/<lang>/<page>/index.json` 一页一文件的布局
     (1084 文件)—— 这是 geo-develop 仓的风格,LLM 不知怎么就跨仓串味了。
  3. **opencode 副产物落 portal cwd**:`opencode-prompt-*.txt` 和 `opencode-*.log`
     之前直接写在 `workDir`(stage 3 = portal cwd),如果 cleanWorkflowArtifacts 漏清就被
     `git add -A` 抓进 commit;之前只清这俩文件,没考虑 `.claude/.geo/`。

  同时附带一个目录布局问题:portal clone 在 `$HOME/.cache/portal-workflow/portal/<owner>-<repo>/`,
  per-issue 工作目录在 `/tmp/portal-workflow/<issue>/`,两地分头管理,user SSH 上 runner
  排查时要跨两个根目录找文件,不优雅。
- 选项:
  - A. 仅修 cleanWorkflowArtifacts(治标),不动目录布局
  - B. 三层防御 + 单一权威目录(治本):
    - 目录:统一到 `$HOME/portal-workflow-data/{<repo>,work/<issue>}/`,由 work-context.js
      单一权威,可被 PORTAL_WORKFLOW_DATA_ROOT 覆盖
    - 防线 1:cleanWorkflowArtifacts 扩展为 `rm -rf .claude .geo opencode-prompt-*.txt opencode-*.log`
    - 防线 2:opencode-run.js 加 `logDir` 参数,stage 3 显式传 work-context.workDir(N),让
      prompt dump / log 直接落到 issue 工作目录(根本不进 portal cwd)
    - 防线 3:developer.md 明确禁止 freelance `app/.vitepress/{tdks,jsonld,sitemap}/`
      重写为 per-page JSON(且禁列 `.claude/.geo/.opencode/` 隐藏目录),并设单 PR 改动文件数
      ~设计文档列出数 ± 2 的硬性上限(30 文件硬封顶,触发立即终止 + Decision 标记)
  - C. 还原旧 PR + 写脚本检测 PR 大小阈值后拒绝 push,治标但延迟暴露问题
- 决定: B
- 后果:
  - **目录布局**:`$HOME/portal-workflow-data/` 是唯一 runner 持久数据根,portal clone
    和所有 issue 工作目录都在它下面,user SSH 排查只需 `cd $HOME/portal-workflow-data`
    一处即可。portal clone 目录名去掉 `<owner>-` 前缀,多 owner 部署通过覆盖根目录隔离(
    不是靠目录名前缀)
  - **旧布局自动迁移**:`migrateLegacyCache()` 首次跑到时 `rm -rf $HOME/.cache/portal-workflow/`,
    写 `$DATA_ROOT/.legacy-cleaned` sentinel 保证只执行一次,失败 swallow 不阻断流程
    (用户感知:第一次 /accept 慢一点,fresh clone 到新路径,后续无感)
  - **防御要并行存在**:任何**一层**单独够用,但 LLM 的行为是黑盒,三层叠加才能扛住未来
    新的污染模式(例如 opencode 升级换了 `~/.claude/` 物化路径)
  - **stage 3 必须传 logDir**:任何**未来新增的会改 portal 代码**的 agent stage,opencode
    调用都必须 `workDir: portalDir + logDir: workDirOf(issue)`;不传 logDir = 走 workDir
    = 把日志写进 git tree → 重蹈污染。在 [opencode-run.js](../packages/self-service/scripts/lib/opencode-run.js)
    JSDoc 里写明这个约束。
  - **不需要 PR 大小自动拒绝**:developer.md 的 30 文件硬上限 + reviewer 评审循环是软约束,
    够用了。再加机器阈值会增加假阴性 reject 真实改动的风险。
  - **workflow yml fallback 路径**:portal-self-service.yml 三处 PORTAL_DIR 兜底、clone-portal
    action 描述、run-agent action 的 WORK_DIR 都对齐新布局;PORTAL_CACHE_DIR 和
    PORTAL_WORKFLOW_TMP 旧 env 接口保留(向后兼容,优先级最高)

## ADR-0014: AtomGit issue 触发主链路:label `auto-mirror` + 评论 `/accept` 双信号 + 30min cron mirror

- 日期: 2026-05-22
- 状态: 已采纳
- 关联: scripts/mirror-accepted-issues.js, .github/workflows/mirror-issues.yml,
  scripts/lib/atomgit-api.js (listIssues / listIssueComments),
  scripts/lib/github-api.js (createIssue)
- 上下文: 第一版只有 GitHub 协调仓有触发入口(必须在本仓提 issue + 维护者评论 `/accept`),
  但真实用户(产品、社区、其他工程师)的肌肉记忆是直接在 atomgit `gzbang/openEuler-portal`
  上提 issue。强迫他们改流程不现实,而把整套流程迁到 atomgit 又会丢掉 GitHub Actions 生态。
  需要一座桥:把 atomgit 上"已接纳"的 issue 自动镜像到 GitHub 协调仓,自动触发主链路,
  提交者全程不离开 atomgit。
- 选项:
  - A. 强制双仓(用户教育 + atomgit issue 模板加引导链接到 GitHub):0 代码,但提交者每次
    要切平台,长期会被吐槽
  - B. 维护者手动代提(看到 atomgit 新 issue 就在 GitHub 建对应 issue + `/accept`):0 代码
    但维护者多一步动作,N 大了会忘 / 累
  - C. 定时任务镜像 + 自动 /accept(本 ADR):一次性写脚本,后续完全自动
  - D. atomgit webhook → GitHub `repository_dispatch`(零延迟,但需要 atomgit 支持 outgoing
    webhook + 一个稳定可达的 endpoint;短期不一定能搞定)
- 决定: C
- 后果:
  - **双信号都支持**:atomgit 端的"接纳"动作可以是 ① 打 label `auto-mirror`(主,显眼)
    或 ② 评论顶格 `/accept`(跟 GitHub 这边命令对称)。脚本同时扫两个,任一命中即 mirror
  - **mirror 后自动 /accept**:维护者已经在 atomgit 表态接纳,没必要再来 GitHub 重复一次。
    脚本建好 mirror issue 后立刻评论 `/accept`,portal-self-service.yml 主链路自动开跑
  - **新独立 30min cron**(`.github/workflows/mirror-issues.yml`,`cron: '23,53 * * * *'`),
    不挤现有 4h poll-pr-status.yml;延迟最大 30 分钟,急用维护者可手动 dispatch
  - **去重靠 GitHub mirror 自身 marker**:mirror issue body 嵌
    `<!-- mirror-of: <atomgit-owner>/<atomgit-repo>#<N> -->`,新一轮 poll 扫本仓
    `label=mirror:atomgit` 的 open issue 解析 marker → 已 mirror 的跳过。**不**用
    state.json / 单独 mirror.json,避免双数据源同步问题
  - **回评 atomgit 原 issue**:mirror 建好后 atomgit 那条 issue 收到一条机器评论,
    带 GitHub mirror 链接 + 后续状态会回评到本 issue 的说明
  - **接口契约**:label 名 `auto-mirror` / 跟踪 label `mirror:atomgit` / marker 格式
    `<!-- mirror-of: ... -->` 成为长期 contract,后续改名需新写 ADR 否则会破坏去重
  - **公网 runner vs self-hosted**:实测用 `portal-ci-x86` self-hosted runner 复用
    pnpm 缓存最稳;mirror 是纯 API 调用,不需要 portal cache / opencode / kubectl
  - **不在本期范围**:
    - mirror issue 处理过程的主要里程碑(PR 创建 / 合并 / 预览地址)回评到 atomgit 原 issue
      —— 需要在 stage 6 / poll-pr-status / preview-deploy 三处增加"如果是 mirror issue
      就反向通知 atomgit"逻辑,留作下一个 ADR
    - atomgit label 清理(mirror 后改名为 `auto-mirror:processed`)—— GitHub 端 marker
      去重已经够用,暂不引入

## ADR-0015: mirror 触发主链路改用 repository_dispatch(`/accept` 评论被 GITHUB_TOKEN 静默丢弃)

- 日期: 2026-05-24
- 状态: 已采纳(部分取代 ADR-0014 中"mirror 后自动 /accept"实现细节)
- 关联: scripts/mirror-accepted-issues.js (mirrorOne dispatchEvent),
  .github/workflows/portal-self-service.yml (repository_dispatch 入口 + Parse command 兼容),
  observed run: opensourceways/portal-workflow Actions run 26351482978(skipped)
- 上下文: ADR-0014 落地后第一次端到端跑(atomgit issue → mirror-issues.yml → mirror issue #3
  → 自动 `/accept` 评论 → 预期触发 portal-self-service.yml),实际现象:
  - mirror 脚本用 `GITHUB_TOKEN` 调 `addIssueComment(body='/accept')` 成功,GH issue #3
    上能看到 `github-actions[bot]` 发的 `/accept` 评论
  - portal-self-service.yml **完全没有触发**(不是 if 判定失败,是 run 根本不创建)
  - 真正被创建的 run 26351482978 triggering_actor 是 `opensourceways-bot`(组织 welcome
    机器人,跟我们无关),它发的"Welcome To opensourceways Community"评论触发了
    workflow → 评论 body 不以 `/accept` 开头 → job 级 `if:` false → **skipped**
  - 也就是说我们 mirror 脚本"自动 /accept"那一步**在 GitHub 平台上等于没发生**

  根因是 GitHub Actions 的官方递归保护:**workflow 用内置 `GITHUB_TOKEN` 做的任何动作
  (评论 issue / push / 改 PR 等)产生的事件,不会再触发任何 workflow**。引用:
  <https://docs.github.com/en/actions/using-workflows/triggering-a-workflow#triggering-a-workflow-from-a-workflow>
  这是为了防止 workflow 互相 trigger 导致无限循环,行为是平台级别的,client 端无任何提示。
- 选项:
  - A. mirror-issues.yml 用 **PAT** 替代 `GITHUB_TOKEN` 发那条 `/accept` 评论
    - 改动小;但 PAT 绑死个人账号,过期/换人要手动重配 secret,长期维护负担
  - B. 配 **GitHub App** + `actions/create-github-app-token@v1` 生成 installation token
    - 最规范;但需要建 App + 安装到 repo + 维护 App 私钥 secret,setup 成本高
  - C. mirror 脚本**不再发 /accept 评论**,改用 **`repository_dispatch`** 自带的事件类型
    `mirror-accepted` 触发 portal-self-service.yml,payload 带 `issue_number`
    - 内置 `GITHUB_TOKEN` 派发 `repository_dispatch` **可以**触发本仓 workflow(平台白名单),
      绕开整个递归保护问题;不引入额外 secret;触发链路从"评论文本约定"升级为"显式事件契约",
      更稳更易扩展(以后可在 payload 加 `command` 字段重跑指定 stage)
    - 代价:portal-self-service.yml 原本只读 `github.event.comment.body` /
      `github.event.issue.number`,现在要兼容两种 event(if / concurrency / Parse step /
      feature_branch 引用都要并容)
- 决定: C
- 后果:
  - **mirror 脚本**:`addIssueComment(... '/accept')` 删除,改 `dispatchEvent({
    event_type: 'mirror-accepted', client_payload: { issue_number, source: 'mirror',
    atomgit_owner, atomgit_repo, atomgit_issue, reason } })`
  - **portal-self-service.yml**:
    - `on:` 加 `repository_dispatch: types: [mirror-accepted]`
    - job 级 `if:` 用 `github.event_name` 分流:`repository_dispatch && action == 'mirror-accepted'`
      或 `issue_comment && !pr && /accept|/retry`
    - `ISSUE_NUMBER` 和 `concurrency.group` 用
      `github.event.issue.number || github.event.client_payload.issue_number` 兜底
    - Parse command 步骤按 `EVENT_NAME` 分流:dispatch 默认 `/accept`(允许 payload.command
      覆盖,给未来 mirror 端按需重跑 stage 留口子)
    - 凡是 step 内引用 issue 编号一律走 `$ISSUE_NUMBER` env(已设)或 `${{ env.ISSUE_NUMBER }}`,
      不再直接读 `github.event.issue.number`
  - **跟 ADR-0014 的关系**:ADR-0014 的"接纳信号 = label + /accept 评论"+"mirror 后回评 atomgit"
    继续有效;只是"在 GitHub mirror issue 上自动 /accept 触发主链路"这步的实现细节被替换
    成 `repository_dispatch`。ADR-0014 不撤回,本 ADR 是它的实施修正
  - **运维新约束**:任何**未来从 workflow 触发其他 workflow**的场景,都要先问自己"我用的
    token 是不是 `GITHUB_TOKEN`?是的话事件会被丢";要么用 `repository_dispatch`(本仓内
    本 workflow → 本 workflow,走平台白名单),要么换 PAT/App token(跨仓或需要 PR/push 触发)
  - **复盘**:本 ADR 的根因(GITHUB_TOKEN 递归保护)在 GitHub 官方文档里就一行字,
    设计 ADR-0014 时漏看了。以后涉及 workflow 链式触发,先在沙箱里跑通**点火**那一步
    再设计后续阶段,不要纸面推到底再一次性实施
  - **未在本 ADR 范围**:mirror issue #3 是当时实验产物,可由维护者手工评论 `/accept`
    (真实账号发,不是 bot)续跑,或手工 `gh api ... -X POST .../dispatches -f
    event_type=mirror-accepted -f client_payload[issue_number]=3` 重跑
    (这条已在 ADR-0016 通过自愈机制覆盖)

## ADR-0016: mirror 脚本自愈:已有 mirror 但卡住时自动重派 dispatch

- 日期: 2026-05-24
- 状态: 已采纳
- 关联: scripts/mirror-accepted-issues.js (needsRedispatch / redispatchExisting),
  observed run 26353974025 (实验产物 #3 卡住,人工补救)
- 上下文: ADR-0015 把"mirror 后触发主链路"从 `/accept` 评论改成 `repository_dispatch` 之后,
  端到端走第一次时遇到一个新边界:**mirror issue 已经存在但主链路从来没启动过**。
  实验产物 issue #3 就是这种情况 —— 它是用旧的 `/accept` 评论实现版本创建的,评论被
  GITHUB_TOKEN 规则丢弃,portal-self-service 没跑。下一轮 cron 进来时,mirror 脚本只看到
  "有 marker = 已 mirror = 跳过",并不知道主链路其实**根本没启动**。
  类似情况未来也会出现:
  - dispatch 接口偶发 5xx 没重派成功
  - portal-self-service.yml 改坏被 yml lint 拒绝 → run 不创建
  - self-hosted runner 临时下线 / 标签错配,run 排队后 timeout
  - 或人工 `gh api ... dispatches` 救援漏跑某条
  共同表现:GH mirror issue 存在 + 没有任何 `stage:*` 标签 + 没有 `failed` 标签(failed 是
  跑过但失败,跟"从没跑"是两件事)。需要 mirror 脚本自己识别并补一发 dispatch。
- 选项:
  - A. 不做自愈:卡住的 mirror 永远要人工干预(写命令 / 评论 /retry),透明度高
    但每次都得维护者出手,违反 ADR-0014 "提交者全程在 atomgit" 的设计意图
  - B. 自愈但激进:任何已存在 mirror 只要 candidate 还在 atomgit 端命中,就 redispatch
    → 每 30 min 都会派一次,跟正在跑的 60min job concurrency 排队,白白吃 LLM 额度
  - C. 自愈但保守:仅当 mirror **没有任何 stage:* label + 没有 failed label + 创建超过
    15 分钟** 才 redispatch
- 决定: C
- 后果:
  - **三层守门**(needsRedispatch 函数内):
    1. 有任意 `stage:*` label → 主链路至少跑到了 stage 1 setStageLabel 那一行,不重派
       (重派要么排队浪费 LLM,要么干扰正在跑的状态)
    2. 有 `failed` label → 用户在 /retry 流程里,自愈不能跟 retry 抢
    3. mirror issue 创建 < 15 min → 上一轮 cron 刚 dispatch,stage 1 setStageLabel 还没
       落到 GH(实测 dispatch → stage label 之间 30-60s,留 15 min 缓冲);本轮跳过,
       下轮 cron(30 min 后)若仍无 stage label 再补
  - **redispatch payload 标记 source: 'mirror-self-heal'**,跟首次 `source: 'mirror'`
    区分,方便后续 portal-self-service.yml 在 Parse step / failure summary 里识别
    (本期未消费,留作 telemetry)
  - **redispatch 不重建 issue / 不再回评 atomgit**:只补一发 dispatchEvent,语义干净;
    回评只在"首次 mirror"那一刻发(已在 atomgit 原 issue 上能看到 GH mirror 链接)
  - **不依赖 workflow run API 做判定**:本来可以查 `actions/runs?event=repository_dispatch`
    交叉验证有没有 run 跑过,但那个 API 量大、分页烦、依赖 token 范围。"看 issue 上有没有
    stage:* label"是更可靠的、与主链路同处一个数据源的信号
  - **30 min cron + 15 min 阈值的搭配**:正常路径下(dispatch 几秒后开始跑,30-60s 落
    stage 1 label),阈值生效前主链路已经标记,自愈不会误触发。只有真正卡住超过 15 min
    的 mirror 才会被救一次,且每 30 min cron 周期最多救一次
  - **干跑(MIRROR_DRY_RUN=1)同样支持**:redispatchExisting 也尊重 DRY_RUN,只 log
    不实际调 dispatch,方便排查"哪些 mirror 会被自愈"
  - **不在本 ADR 范围**:
    - 自愈次数上限 / 退避(同一 mirror 被多次自愈仍不跑,N 次后告警)—— 30 min 一次 +
      15 min 阈值已经够稀疏,先观察再加限流
    - 把 `mirror-self-heal` 这个 source 在 portal-self-service 的失败评论里露出来,
      方便提交者一眼分辨"是 mirror 救回来的还是首次跑的"—— 后续优化

## ADR-0017: 副产物清理从主流程移除,清理动作完全交给维护者

- 日期: 2026-05-24
- 状态: 已采纳;取代 ADR-0013 防线 1(cleanWorkflowArtifacts)
- 关联: scripts/lib/portal-clone.js (commitAll 移除 cleanWorkflowArtifacts 调用 + 函数本身),
  scripts/stages/06-push-pr.js (头部注释更新)
- 上下文: ADR-0013 防线 1 在 `commitAll` 里 `rm -rf .claude .geo opencode-prompt-*.txt
  opencode-*.log`,然后再 `git add -A`。其前提假设是"这几个 path 一定是工作流副产物
  污染,清掉总没错"。但**这个假设是错的**:`.claude/` 和 `.geo/` 是 developer agent
  解决某些 portal 需求(例如 geo-develop 风格的多语言 per-page JSON、agent skill 复用)
  时合法可以写、且可能已经被合进 portal master 的目录。
  当 portal master **本来就有** `.claude/` / `.geo/`(被合并的合法内容)时,清理脚本
  的盲目 rm 会把"合法 tracked 文件"当成"应清污染",问题链:
  1. workflow 从 origin/master 检出 feature 分支,working tree 自带这俩目录(合法)
  2. `cleanWorkflowArtifacts` `rm -rf` 把它们从 working tree 抹掉
  3. `git add -A` 看到 "tracked 文件不见了" → 全部记成 deletion
  4. stage 6 commit 多出大量 `delete mode 100644 .claude/...` 行
  5. 推到 AtomGit 的 PR 把这些"清理操作"当成需求改动的一部分,reviewer 看到一大堆
     莫名的 delete

  实测:本周一次 run stage 6 commit 出现 **1177 个 `delete mode`** 行,污染 PR diff
  且**删了 portal master 上的合法文件**。本质问题:防线 1 把"清理副产物"和"判定哪些
  内容是副产物"两件事混在主流程里做了 —— 后者根本不该由 CI 自动决策,只能由维护者
  case-by-case 看。
- 选项:
  - A. 修 cleanWorkflowArtifacts 让它先 `git check-ignore` / `git ls-files` 区分
    tracked 与 untracked,只删 untracked → 治标,但还是把"是否该清"的语义判断写死在
    CI 里,未来 portal 团队把 `.claude/` 加进 master 的 tracked 文件后仍会误判
  - B. 直接移除主流程的副产物清理。CI 不再假设任何 path 是"必清的污染";维护者偶发
    需要清(例如某次 issue 跑废了想恢复一个干净 working tree),自己 SSH 上 runner
    或本地 cd 进 portal 仓手动 rm 即可,不在本仓提供脚本
  - C. 在 portal 仓里把 `.claude/.geo/` 加进 `.gitignore`,并删掉 master 上的版本
    —— 这是反向操作:假设这俩目录不该 tracked。但 developer agent 解决 geo 问题时
    本来就该能写,加 ignore 会让真实改动看不见,不可行
- 决定: B(纯移除,不提供替代脚本)。曾考虑提供一个独立 CLI 脚本封装清理动作,但维护者
  指出"维护者真的想清就直接 rm,够了,不必为偶发动作维护一个新脚本"。
- 后果:
  - **scripts/lib/portal-clone.js**:删 `cleanWorkflowArtifacts` 函数 + commitAll 里
    的调用;留 reset --mixed 兜底逻辑不变。`git add -A` 现在严格按 working tree 当前
    内容 + tracked 状态记差异,跟 origin/master 的对比恢复"只反映 developer agent
    的真实改动",**不再误删 portal master 的合法文件**
  - **stage 6 头部注释更新**:之前提到 "cleanWorkflowArtifacts 清 opencode 副产物" 的
    描述改成 "主流程不做副产物盲清,详见 ADR-0017"
  - **ADR-0013 防线 1 取代,防线 2/3 含义需修正**:
    - 防线 2(opencode logDir 隔离 prompt dump / log)仍然有效且必要 —— 这些是真正的
      CI 工件,不该进 portal cwd
    - 防线 3 的"单 PR 改动 ~30 文件硬上限"仍然合理(防 LLM freelance 大重构);但其中
      "developer.md 禁列 `.claude/.geo/.opencode/` 隐藏目录"这一条**应去除** ——
      developer agent 解决 geo 类需求时合法可以写这些目录,禁掉等于禁了某类需求
  - **历史 1239 文件 PR 的回溯**:那次 PR 的根因不是"agent 写错地方了",而是 LLM
    freelance 把现有 vitepress 体系**整个改写**成 per-page JSON。防线 3 的 30 文件
    上限是针对这个真实问题的;`.claude/.geo/` 是症状不是病因
  - **不在本 ADR 范围**:
    - developer.md 中"禁列 `.claude/.geo/.opencode/` 隐藏目录"那一行的修订 —— 单独
      改 prompt,本 ADR 只提需求方向
    - 维护者偶发想清 portal working tree 时:SSH 上 self-hosted runner 或本地 cd
      进 portal clone,直接 `rm -rf <path>` 并视情况起一个独立 chore PR 上 atomgit。
      本仓不提供封装

## ADR-0018: 多 portal 纳管 registry-driven,框架/目录由 agent 现场探测不预定义

- 状态: Accepted
- 日期: 2026-05-24
- 上下文:
  原本 portal-workflow 全栈把"portal 仓"硬编码成**唯一的** `gzbang/openEuler-portal`:
  workflow yml 里 PORTAL_OWNER/REPO/DEFAULT_BRANCH 是 env 默认值;stage-common.js
  的 `parseEnv()` 只输出一组 portal 字段;agent prompt 里反复出现 "openEuler-portal"
  / "VitePress" / `app/.vitepress/...` 路径;`mirror-accepted-issues.js` 只扫一个
  atomgit 仓。

  现在需要把同一套自动化流程复用到多个开源社区官网(首批新增 MindSpore:atomgit
  `gzbang/mindspore-portal`,默认分支 `dev`,Nuxt 3 + pnpm monorepo,业务代码在
  `packages/website/`),后续会持续新增。两个核心问题需要决策:
  1. **怎么把 issue 绑到 portal**?方案 A:维护者人手打 `portal:<alias>` label;
     方案 B:复用 mirror 已经写在 issue body 末尾的 `<!-- mirror-of: <o>/<r>#<N> -->`
     marker,反查 registry。A 多一步人为操作,容易漏;B 不增加任何外部动作
  2. **registry 要存多详细**?选项有:
     - 极简:只存 portal 绑定信息(alias / atomgit 三元组 / display_name / website_url)
     - 中等:再加上框架类型(vitepress / nuxt3)、构建命令(`pnpm build`)、业务代码
       位置(`packages/website/`)
     - 详细:再加上 i18n 目录、路由文件、locale 文件 glob 等等
  middle/detailed 看起来"agent 工作更省力",但会让 portal-workflow 必须为每种新
  portal 加一个分支;agent prompt 也要按框架分版本维护,长期变成"少量 portal 享受
  自动化 + 大量 portal 卡在'还不支持你这个框架'"的状态
- 选项:
  - A. mirror marker 反查 + 极简 registry(只放绑定信息),框架/目录/构建命令一律
     让 agent 进仓自己探(看 `package.json` `scripts`、`pnpm-workspace.yaml`、
     `*.config.{ts,js}`、`ls` 目录树)
  - B. mirror marker 反查 + 中等 registry,registry 里写明框架类型 + 构建命令 +
     业务代码位置
  - C. `portal:<alias>` label 绑定 + 中等 registry
  - D. 在 atomgit 自动 sniff 仓的 framework,生成中等 registry,本仓自动同步
- 决定: A。
  原因:portal-workflow 不该为"上游 portal 仓没有遵守可发现性"兜底 —— 如果一个
  portal 的目录布局连 LLM 看了 `package.json` + `ls` 都猜不出来,那是上游 portal
  仓的可发现性问题(命名 / scripts 规范化、加 README),让上游 portal 整改远比在
  portal-workflow 加 N 个分支可持续。registry 只放"绑定必需的最少信息",
  保证新增 portal 是 4 行 yaml 的开销而不是"对接一次新框架"的工程量。
  mirror marker 已经存在(用于 mirror issue 去重),复用它做绑定不需要新增 schema
  也不需要维护者多一步动作。
- 后果:
  - **新增 `config/portals.yml`**(yaml,js-yaml 解析;js-yaml 已在 deps 中)。字段
    极简:`alias / display_name / atomgit{owner,repo,default_branch} / website_url`。
    **不存** framework / monorepo / layout / scripts 命名
  - **新增 `scripts/lib/portals.js`**(权威 loader):`loadPortals` / `findByAlias`
    / `findByAtomgit` / `findByMirrorMarker` / `parseMirrorMarker` / `mirrorMarker`
    / `defaultPortal`。模块级 `let cached = null` 缓存。mirror marker 正则同时为
    "写 marker"和"读 marker"的唯一来源,避免两边漂移
  - **新增 `scripts/resolve-portal.js`**:portal-self-service.yml 的 `Resolve portal`
    step 调它 —— 读 issue body → 解 marker → 查 yml → 把 portal 字段同时写
    `$GITHUB_OUTPUT`(供 step 表达式 `${{ steps.resolve.outputs.portal_owner }}`)
    和 `$GITHUB_ENV`(供下游 bash / node `process.env` 透明拿到)。marker 缺失或
    fetch 失败 → fallback `defaultPortal()`(yml 第一条)
  - **portal-self-service.yml**:删 `PORTAL_OWNER` / `PORTAL_REPO_NAME` /
    `PORTAL_DEFAULT_BRANCH` 顶层 env 默认值,插入 `Resolve portal` step;clone-portal
    action 的入参从 `${{ env.PORTAL_OWNER }}` 改成 `${{ steps.resolve.outputs.portal_owner }}`
  - **mirror-issues.yml + mirror-accepted-issues.js**:循环 `loadPortals()`,对每个
    portal 跑原有逻辑;mirror body marker 不变(就是 portal 绑定的真相)
  - **scripts/lib/stage-common.js**:`parseEnv()` 扩展返回 `portalAlias` /
    `portalDisplayName` / `portalWebsiteUrl` / `portal`(完整 portal 对象),供
    stage 6 评论文案等使用
  - **scripts/lib/opencode-run.js + 各 stage**:注入给 agent 的 `portal_repo` 上下文
    加 `alias` / `display_name` / `website_url`。**不注入** framework / layout /
    build —— agent 进仓自己 `ls` + 读 `package.json` 探
  - **`.github/agents/*.md` 全部重写**:去掉所有 "openEuler-portal" / "vitepress" /
    `app/.vitepress/...` 硬编码,改成 portal-agnostic 引导,要求 agent 进仓先确认
    框架 / monorepo 结构 / 测试脚本名再下手。架构师设计文档新增 §0 段(仓情概览,
    进仓核实后填),design-reviewer 把 §0 段缺失或与实仓不符列为 🔴
  - **长期 contract**:`<!-- mirror-of: <o>/<r>#<N> -->` marker 格式**不能再改** —— 已被
    用作 portal 绑定的真相 + mirror 去重双重职责。任何调整都需要新 ADR + 双写迁移
  - **新增 portal 的标准动作**(README 同步):
    1. 在 `config/portals.yml` 加 4 行
    2. 在 atomgit 仓装 mirror webhook 或允许维护者打 `auto-mirror` label
    3. 不需要碰 portal-workflow 任何其他代码 / agent prompt
  - **不在本 ADR 范围**:
    - 预览部署多 portal 化(目前 `preview-deploy.yml` 仍只为 openEuler 接入了 k8s
      配置;其他 portal 暂不自动预览,在 §"范围与限制" 显式说明)
    - 构建命令参数化:目前所有纳管 portal 都跑 `pnpm install / pnpm build /
      pnpm test:unit`,真出现差异时再决定参数化方式
    - 给 agent 加"框架专家提示"模板(nuxt3 / vitepress 专属 hints):先观察新 portal
      实跑效果,有真实问题再补

## ADR-0019: 预览部署恢复自动派发(取代 ADR-0009 过渡方案)

- 日期: 2026-05-24
- 状态: 已采纳;取代 ADR-0009
- 关联: .github/workflows/preview-deploy.yml(on.repository_dispatch + concurrency.group),
  scripts/stages/06-push-pr.js(stage 6 dispatch preview-deploy),
  scripts/poll-pr-status.js(merged/closed 时 dispatch preview-cleanup),
  scripts/lib/github-api.js (dispatchEvent)
- 上下文: ADR-0009 当时把 preview 的自动 dispatch 关掉是 **过渡期** 的取舍 —— 主链路
  (需求 → 设计 → 评审 → 代码 → 评审 → 测试 → PR)第一版可靠性还在验证,担心 LLM 小错
  把 k8s pod 跑一通。现在条件已变:
  - 主链路连续多次成功端到端(issue #1 之后多条 mirror issue 都跑通)
  - reviewer 反馈"PR 评论里贴 workflow_dispatch URL,自己跑一次"体验差,reviewer
    每次还得对照评论填 pr/issue/portal_owner/portal_repo 四个参数,容易出错
  - ADR-0018 多 portal 化落地之后,手填 portal_owner/portal_repo 更尴尬 ——
    不同 portal 的 PR 编号会重叠(MindSpore PR #1 跟 openEuler PR #1 在我们 k8s
    资源上必须能区分),手动派发等于把"我现在在 deploy 哪个 portal"这件事完全
    甩给 reviewer 记忆
  与此同时多 portal 也带来一个新顾虑:**接了多个 atomgit 仓后,PR 编号会撞,
  自动派发要怎么保证不串味**?分析下来 k8s 这边是安全的:
  - `scripts/preview-deploy.js` 里资源命名键 = `(slug, issue)`,其中 `issue` 是
    协调仓 GitHub issue 号 —— 本仓全局唯一,跨 portal 不重复
  - PR 编号只在 `resolvePortalPr` 里被用来去 atomgit 拿 head 分支(`portal_owner` +
    `portal_repo` + `pr_number` 三个一起才是 atomgit 端定位 PR 的完整 key),不参与
    k8s 资源命名 / ingress host / selector
  - 因此只要派发 payload 同时带 `pr_number + portal_owner + portal_repo`(去 atomgit
    取 head 用)+ `issue_number`(k8s 资源 key),自动派发对多 portal 天然安全。
    `concurrency.group` 也跟着改键 issue_number 而非 pr_number,避免不同 portal 的
    PR #1 跟 PR #1 被错误地串行
- 选项:
  - A. 一直手动(继承 ADR-0009)
  - B. 自动派发 + concurrency 用 PR 号兜底(简单但多 portal 时 PR 号会撞 → 不同
    portal 的同号 PR 被错误串行,且 cleanup 错位)
  - C. 自动派发 + concurrency 用 issue 号(本仓全局唯一)+ payload 强制带四元组
    `pr_number / issue_number / portal_owner / portal_repo`(多 portal 安全)
- 决定: C
- 后果:
  - **preview-deploy.yml**:`on.repository_dispatch.types: [preview-deploy, preview-cleanup]`
    取消注释;`concurrency.group` 优先用 `issue_number` 兜底链
    `issue_number → inputs.issue → pr_number → inputs.pr`(后两个仅手动场景兜底)
  - **scripts/stages/06-push-pr.js**:PR 创建成功后调
    `dispatchEvent({event_type: 'preview-deploy', client_payload: {pr_number,
    issue_number, portal_owner, portal_repo, source: 'stage-6-push-pr'}})`;
    失败 swallow + log,issue 评论里说"已自动派发"或"派发失败,需手动 + 给出完整
    手动 dispatch 参数"
  - **scripts/poll-pr-status.js**:检测到 PR `merged` 或 `closed` 时,先 dispatch
    `preview-cleanup`(payload 同上,portal_owner/repo 从 `extractAtomgitPrUrl`
    解析出来,避免依赖 env 单 portal 默认值),再关 issue。dispatch 失败不阻塞 issue
    关闭(issue 关闭是主里程碑,残留 k8s 资源 reviewer 兜底)
  - **payload 四元组是长期 contract**:任何**新的**事件源(以后写新的 reviewer 命令、
    手动救援脚本、第三方 webhook 兜底)dispatch `preview-deploy`/`preview-cleanup`
    时,**必须**带齐 `pr_number / issue_number / portal_owner / portal_repo`,否则
    `resolvePortalPr` 会去错 atomgit 仓 / 拿不到 head 分支。已在两个发出点(stage 6
    / poll)和 preview-deploy.yml 头部注释里同时写明
  - **失败模式不阻塞主链路**:dispatch 是次要副作用,不能让"派发抛错"反过来挡住
    "PR 已成功创建"或"协调 issue 已成功关闭"。两处都用 try/catch + log,fallback
    评论给出完整手动 dispatch 参数(action / pr / issue / portal_owner / portal_repo)
    让 reviewer 一键 retry
  - **ADR-0009 标记为已取代**:不撤回上下文(过渡期决策本身没错,只是条件变了),
    在 ADR-0009 状态行加 "已取代 (取代者: ADR-0019)"
  - **不在本 ADR 范围**:
    - preview-deploy.js 本身的多 portal 化 —— 当前 `PREVIEW_IMAGE` /
      `PREVIEW_SLUG` 等还按 openEuler 这一份 k8s 配置走;接 MindSpore 等其他 portal
      的预览需要另起 ADR(可能要按 portal 分 slug / 分 image / 分域名前缀)
    - dispatch 失败自动重试 / 退避:目前一次性 best-effort,失败给手动 hint,
      实跑观察到稳定的 5xx 抖动再补
    - 在 issue 评论里区分"自动派发的预览"vs"手动 dispatch 的预览":payload 已有
      `source` 字段(`stage-6-push-pr` / `poll-pr-status`),将来 preview-deploy.js
      可以在回评里附带这个出处,本期未消费

## ADR-0020: 单 token 模型 — 全程用 ATOMGIT_TOKEN(管理员),commit author 独立配置

- 日期: 2026-05-24
- 状态: 已采纳
- 关联: scripts/lib/portal-clone.js / scripts/stages/06-push-pr.js /
  .github/workflows/portal-self-service.yml / README.md;参考
  geo-develop/scripts/execute-fix-runs.js
- 上下文: 早期想搞两段 token 权限隔离:
  - `ATOMGIT_ROBOT_TOKEN`(w-robot,低权,只读 / 推已存在分支)做日常操作
  - `ATOMGIT_TOKEN`(管理员,全权)做特权操作 / 兜底
  实际跑下来 w-robot 在 portal 仓**没有 push 权限**,push commits 走不通;给 w-robot
  逐仓授权又意味着每接一个新 portal 都要手工补一次,部署摩擦大。同时 atomgit 服务端
  有一道独立的 commit author 校验:author email 必须是平台任一**已注册账号**(可以是
  w-robot,**不要求**等于 token 所属账号),否则 hook reject 报 "not allowed to
  push code"(伪装成 token 权限问题,极易误导排查方向)。
- 选项:
  - A. 维持双 token:为每个新 portal 给 w-robot 单独申请 push 权限
  - B. 单 token 模型:全程用 `ATOMGIT_TOKEN`(管理员账号),commit author 用
    `GIT_AUTHOR_NAME/EMAIL` 独立配成机器人账号(代提交)
- 决定: B(参考 geo-develop)
- 后果:
  - workflow yml 只配一个 `ATOMGIT_TOKEN` secret;`ATOMGIT_ROBOT_TOKEN` 不再使用
  - `pushToRemote` 直接 `HEAD:refs/heads/<branch>` refspec,远端不存在分支时
    atomgit 自动建,**不需要 ensureRemoteBranch 预创建**
  - commit author 由 `vars.GIT_AUTHOR_NAME` / `vars.GIT_AUTHOR_EMAIL` 决定;推荐配成
    `w-robot` 之类的机器人账号,让 PR 时间线显示"自动化提交"而不是某个管理员真人
  - **author 校验失败的诊断**:如果 push 报 "not allowed to push code" 但 token 确认
    无误,先查 `GIT_AUTHOR_EMAIL` 是否是 atomgit 平台已注册账号 —— 不是的话改 vars
    立即解,**别误改 token 权限**
  - 长期 contract:不再为单仓 token 权限做隔离;权限边界由 atomgit 账号本身决定

## ADR-0021: /accept 评论收口 — atomgit_id 白名单 + issue 状态等价信号

- 日期: 2026-05-25
- 状态: 已采纳
- 关联: scripts/mirror-accepted-issues.js / scripts/lib/portals.js /
  config/portals.yml / README.md(§1B + 触发器表)
- 上下文: mirror-accepted-issues.js 原本支持两条接纳信号 ——
  - A. atomgit issue 打 `auto-mirror` label(maintainer 操作,天然 gated)
  - B. atomgit issue 任一评论顶格 `/accept`
  问题:B 路径不限发评人。atomgit issue 默认对所有登录账号开放评论,意味着任意访客
  顶格回一条 `/accept` 就能镜像到协调仓并起整条主链路(消耗 self-hosted runner + LLM
  调用配额),滥用空间过大。需要在保留"评论触发"这条用户友好路径的同时收口。
- 选项:
  - A. 完全废除 `/accept` 评论路径,只留 label
    - 优点:零滥用风险
    - 缺点:label 需要仓库权限,非 maintainer 用户无法用;损失"评论也能触发"
      的易用性
  - B. 把"评论人"做成白名单,只接受白名单 atomgit_id 的 `/accept`
    - 优点:仍保留评论路径;白名单可按 portal 独立配
    - 缺点:白名单要维护;新增 portal / 新增 maintainer 时要改 portals.yml
  - C. 不动评论路径,在协调仓侧加二次确认(/accept 后再让管理员点)
    - 优点:不动 mirror 脚本
    - 缺点:把审批延后到协调仓,但 mirror issue / 第一次 dispatch 已经消耗了一次
      runner;且让流程变成两段确认,损失自动化体验
- 决定: B,**并叠加一条等价信号**:
  atomgit issue 的 `issue_state` 等于 `进行中`(可由 `MIRROR_IN_PROGRESS_STATE`
  覆盖)时也直接收 —— atomgit web 上把 issue 推进到"进行中"只能 maintainer 操作,
  跟 label / `/accept` by maintainer 等价
- 后果:
  - portals.yml 每个 portal 加 `accept_users: [<atomgit_id>, ...]` 字段;
    默认只列 `gzbang`(当前 owner)。留空数组 → `/accept` 评论路径**完全禁用**,
    只剩 label + issue_state 信号
  - mirror 脚本 `collectAccepted` 改为按"label > issue_state=进行中 > /accept by
    whitelist"三路径筛选;判 issue_state 在判评论之前(省一次 listIssueComments
    调用)
  - 比较 atomgit_id 大小写不敏感(atomgit 本身不区分),yml 加载时统一小写化
  - **收口默认值是"白名单只含当前 owner"**,而不是"白名单空 = 禁用 /accept":
    保留一条最常用的人工触发路径,避免迁移当天 maintainer 误以为评论失效
  - 不影响 GitHub 协调仓侧的 `/accept`(那条由 portal-self-service.yml 直接监听
    issue_comment 触发,issue 在私仓,permission 已经天然 gated 在仓成员)
  - 后续若要更细粒度(例如"任何标星该 portal repo 的账号都能 /accept"),不改 yml
    schema,加新 path D 即可

## ADR-0022: portal-workflow 与 geo-develop 合并为 monorepo + 用 mirror 统一入口分流

- 日期: 2026-05-25
- 状态: Accepted
- 背景:
  - 原本有两个独立仓:`portal-workflow`(本仓,portal 6 stage 主链路)与
    `geo-develop`(标题以 `[GEO]` 开头的 SEO/GEO 修复链路)
  - 两个仓共用 ATOMGIT_TOKEN / 同一 portal 注册表概念 / 同一 self-hosted runner
    (`portal-ci-x86` 与 `portal-x86` 是**同一台物理机**)/ 同一组 atomgit-api 客户端
    / 同一份"mirror atomgit issue 到 GitHub 协调仓"的逻辑
  - 两边各自维护 portal owner/repo 列表(community-map.js vs portals.yml),
    新增 portal(如 MindSpore)需要双倍改动,容易漂移
  - 触发方式不一致:portal 链路是 `/accept` 评论 + mirror dispatch,GEO 是单纯
    cron 全量扫,提交者不知道自己的 issue 什么时候被处理
- 选项:
  - A. 两个仓继续独立,只共享 portals.yml(symlink / 跨仓 fetch)。简单但漂移风险高
  - B. **portal-workflow 作为唯一协调仓,geo-develop 进 packages/geo-develop/ 成为
    monorepo 一员;mirror 按标题前缀分流到不同 workflow**
  - C. 把 GEO 链路改写成 portal-self-service 的第 7 个 stage(在已有 6 stage 后串)。
    实现成本高 + 阶段语义不一致(GEO 不需要 design review),拒绝
- 决定: B
- 后果:
  - **目录结构**: `packages/portal-workflow/`(本仓原内容)+ `packages/geo-develop/`
    (从原 geo-develop 仓 cp 进来,不保留 git history,由用户授权放弃)+ 根级
    `.github/`(GHA 只识根级 workflows / actions,不能下沉)+ `pnpm-workspace.yaml`
    + root `package.json`(workspace 元数据,无业务 deps)
  - **路径解析**:
    - workflow 用 `defaults.run.working-directory: packages/<pkg>/` 让 `run:` 步骤
      CWD 落到正确包。`defaults` **不影响** `uses:` 里的相对路径(`./.github/actions/...`
      始终从 repo root 看)
    - composite action 拿绝对路径用 `${{ github.workspace }}/packages/<pkg>/scripts/...`,
      不能用 `${{ github.action_path }}/../../../scripts/...` 之类的相对跳出,
      因为 action 本身放在根级 `.github/actions/`,跳出去走到 repo root,与脚本所在
      包不在同一层
    - scripts 内部 `__dirname` 相对路径自动跟随移动,无需修改(`scripts/lib/foo.js`
      引用 `../../config/portals.yml` 仍解析到包内 `config/portals.yml`)
  - **mirror 分流**(本 ADR 的关键收益):
    - 标题前缀 `[GEO]` → label `kind:geo` + `repository_dispatch type=geo-fix-requested`
      → `geo-fix.yml`
    - 其他 → label `kind:portal` + `repository_dispatch type=mirror-accepted`
      → `portal-self-service.yml`
    - `event_type` 即 workflow `on.repository_dispatch.types` 的路由 key,**无需 if
      gate**;label 仅用于自愈重派 / 人工查阅区分
    - 自愈逻辑同步按 `kind:*` label 选择重派事件
  - **runner 单点**: 两条链路共跑 `portal-ci-x86`(原 geo-develop 仓用的
    `portal-x86` 是同一台物理机别名),保留单 runner 模型,不引入第二个 self-hosted
    runner。GEO 链路 timeout 60min 与 portal 链路对齐,真撞了 concurrency group
    会按 atomgit_owner+repo 串行
  - **概念统一**:
    - GEO 链路也接 `/accept` / `/retry` 评论(限 `kind:geo` label),与 portal 链路
      触发口一致;提交者体验对齐
    - GEO 链路 community-map.js 的 owner 字段对齐 `gzbang`(ADR-0021 / Step 1b),
      跟 portals.yml 同步演进
  - **不做的事**:
    - 不抽 packages/shared/(token / api client 客户端虽然概念相同,但 portal 链路
      与 GEO 链路依赖的 atomgit-api 内部细节不完全一致,强抽出来要先做 contract
      对齐,得不偿失。本期保留各包独立的 lib/atomgit-api.js,等真出现要同步改的
      时候再合)
    - 不合 poll-pr-status.js 与 poll-portal-status.js(后者目前在 geo-develop 仓
      暂未启用,合并是空操作;留待真启用 GEO PR 轮询时再做)
    - geo-develop 老仓不保留 git history(用户授权放弃)
- 补丁(2026-05-25,本 ADR 落地当天):
  - `packages/portal-workflow/` → `packages/self-service/`,`packages/geo-develop/`
    → `packages/geo-fix/`,对齐 workflow yml 文件名(`portal-self-service.yml` /
    `geo-fix.yml`),并消除"仓名 portal-workflow 套包名 portal-workflow"的二级嵌套
    歧义;两包 `package.json` 的 `name` 字段同步改为 `self-service` / `geo-fix`
  - 受影响:5 个 workflow 的 `defaults.run.working-directory`、3 个 composite action
    里的 `${{ github.workspace }}/packages/<pkg>/...` 绝对路径、`geo-fix.yml` 里跨包
    `import('../self-service/scripts/lib/portals.js')`、README + 本 ADR 上文中
    `packages/portal-workflow` / `packages/geo-develop` 字面引用
  - 不影响:scripts 内部 `__dirname` 相对路径、portal/geo agent prompt 内部、运行时
    缓存目录(`$HOME/portal-workflow-data/` 仍沿用,该名称由 `PORTAL_WORKFLOW_DATA_ROOT`
    控制,与包名解耦)、本 ADR 上文"决定/后果"原文(保留作为历史记录)
- 补丁(ADR-0024):本 ADR "mirror 分流" 一节按 **标题前缀 `[GEO]`** 路由的方案
  在落地后第二天即被 **ADR-0024 评论命令驱动路由** 取代 —— atomgit 标题前缀仅作社区
  软约定(肉眼可见的视觉信号),代码层面不再用标题做路由判断,改由 `/accept` / `/accept-geo`
  两条评论命令决定。具体差异:
  - 本 ADR 写的 "标题前缀 `[GEO]` → label `kind:geo` + dispatch geo-fix-requested"
    现已改为 "`/accept-geo` 评论 → label `kind:geo` + dispatch geo-fix-requested"
  - 本 ADR 写的 "其他 → label `kind:portal` + dispatch mirror-accepted"
    现已改为 "`/accept` 评论 → label `kind:portal` + dispatch mirror-accepted"
  - "GEO 链路也接 `/accept` / `/retry` 评论" 改为 "GEO 链路接 `/accept-geo` / `/retry-geo`
    评论"(命令名带 `-geo` 后缀避免 `startsWith('/accept')` 跨路径误命中)
  - 本 ADR "决定/后果" 原文保留作为历史记录,但路由部分以 ADR-0024 为准
  - **monorepo 合并**部分(packages 目录结构、跨包 import、runner 单点等)仍然有效,
    不受 ADR-0024 影响

## ADR-0023: workflow 命名约定 — `[N·分层]` 前缀按触发拓扑给 GitHub Actions 左栏分组

- 日期: 2026-05-25
- 状态: 已采纳
- 关联: `.github/workflows/*.yml` 的 `name:` 字段
- 上下文:
  - monorepo 合并(ADR-0022)后,本仓 workflows 从 2 个增长到 6 个:
    `mirror-issues / portal-self-service / geo-fix / poll-pr-status /
    preview-deploy / preview-cleanup`(并仍在增加)
  - GitHub Actions 左栏只能按 workflow `name:` 字段的**字母顺序**排列,
    无法分组 / 加 tag / 加图标。多 workflow 时一眼看不出哪几个是入口、哪几个是
    被触发的下游,排查"为什么 portal-self-service 没起步"得来回跳
  - 6 个 workflows 在触发拓扑上其实有清晰的分层:
    1. **入口层**:从外部信号(atomgit / cron / 维护者评论)进入本仓的 workflow
    2. **主链路层**:由入口派发到的核心业务 workflow(portal 6 stage / GEO 修复)
    3. **派生层**:由主链路或定时任务派生的下游 workflow(预览部署、PR 轮询)
- 选项:
  - A. 不命名约定,按 workflow 文件名自然字母排列。简单但 UI 不分组
  - B. 在 workflow `name:` 字段加**字母序友好的分层前缀**(`[1·入口]` / `[2·主链路]`
    / `[3·派生]`),字母排序下自然形成分组
  - C. 用 emoji 前缀(🚪 入口 / 🚂 主链路 / 🌿 派生)。视觉强,但字母序不稳定
    (emoji 在不同 locale 排序行为不一致),且与文档 / commit message 复制粘贴时
    格式损失
  - D. 自建 GitHub Pages 导航页给 workflows 分组。维护成本高,与 Actions 原生 UI 分裂
- 决定: B
- 具体约定:
  - `[1·入口] <显示名>`:从外部信号触发的 workflow。当前 `mirror-issues.yml`
  - `[2·主链路] <显示名>`:核心业务 workflow,由入口或评论派发。当前
    `portal-self-service.yml` / `geo-fix.yml`
  - `[3·派生] <显示名>`:由主链路或定时任务派生的下游。当前 `poll-pr-status.yml` /
    `preview-deploy.yml` / `preview-cleanup.yml`
  - `·` 用全角间隔号(U+00B7 → 视觉显示用 U+2027),不要用 `-` / `:` /
    `_`(字母序里这几个会被插到字符序列里影响后续排序的稳定性)
- 后果:
  - GitHub Actions 左栏自然形成"入口 → 主链路 → 派生"三层视觉分组,
    新增 workflow 时根据触发拓扑选层级即可
  - **新增 workflow 时**:先想清楚它是被谁触发的:
    - 直接对接外部信号(atomgit / cron) → `[1·入口]`
    - 被入口或评论 dispatch → `[2·主链路]`
    - 被主链路 dispatch / 定时跑收尾 → `[3·派生]`
  - 显示名建议同时加 `run-name:` 字段展示触发源(`run-name: "X ← ${{ github.event_name }}"`),
    Actions 列表里不用点进 run 就能看是 cron / dispatch / 手动哪种触发
  - 不影响 workflow 文件名(`portal-self-service.yml` 等)— 文件名是 git 资产,
    重命名要改 secrets/permission 引用、PR / 评论里的链接,代价高;只动 `name:` 字段
    UI 即可分组
  - 不影响 workflow 文件路径(根级 `.github/workflows/`,GitHub Actions 限制不能下沉)

## ADR-0024: 接纳/路由模型 — atomgit 评论命令 `/accept` 与 `/accept-geo` 驱动,字符串精确匹配

- 日期: 2026-05-25
- 状态: 已采纳;取代 ADR-0021 的 "issue_state=进行中 等价信号" 和 ADR-0022 的
  "标题前缀分流" 子项
- 关联: `scripts/mirror-accepted-issues.js` / `.github/workflows/mirror-issues.yml`
  / `.github/workflows/portal-self-service.yml` / `.github/workflows/geo-fix.yml`
  / README §1B
- 上下文:
  - ADR-0014 用 `auto-mirror` label + `/accept` 评论双信号;ADR-0021 加上
    "issue_state=进行中" 作为第三条等价信号;ADR-0022 用标题前缀 `[GEO]` 分流到
    GEO 链路
  - 实际运行中暴露的问题:
    1. **atomgit 当前不给本仓发 label 创建权限**(申请中,无明确时间表),
       `auto-mirror` 路径长期无法启用,代码里挂着但用不上
    2. **issue 状态信号无法区分 portal/geo 路由** —— 都是 "进行中" 一个状态,
       回到了"必须配合标题前缀"才能分流的状态,失去了"状态信号" 的简洁性
    3. **标题前缀 `[GEO]` 作为代码路由权威**与"标题是社区可见软约定" 之间冲突:
       维护者改标题(润色 / 翻译)会无意改变路由;同时一个"看起来像 portal 改进"
       的需求也可能其实需要走 GEO 修复链路,标题预判不准
  - 三个信号同时活着 → 路由判定函数复杂、文档难写、维护者每次都得回去翻 ADR 确认
    顺序;且没有一个信号能同时**显式表达接纳意图 + 显式选择路由方向**
- 选项:
  - A. 等 atomgit label 权限到位,继续 ADR-0014 + 0021 + 0022 三信号模型
    - 缺点:无明确等待时间;权限到位后还要走过渡期改回三信号,等于改两次
  - B. **去掉 label 路径 + 去掉 issue_state 路径,只留评论命令,把命令本身做成路由权威**:
    - `/accept`        → portal 路由
    - `/accept-geo`    → geo 路由
    - 标题前缀 `[GEO]` 降级为**社区软约定**(肉眼可见),代码不再据此路由
    - 评论人必须在 `portal.accept_users` 白名单内(ADR-0021 收口逻辑保留)
  - C. 走"统一 `/accept` 命令 + 协调仓侧二次选择路由" 的两段式
    - 缺点:增加一次交互,且路由信息在协调仓侧才出现,atomgit 提交者看不到自己被
      路由到哪条链路
- 决定: B
- 实现要点:
  - **匹配规则:精确单词匹配,先 strip 所有空白(空格 / tab / 换行 / CR)再做 `===` 比较**
    - 边界:`"/accept\n"` ✓、`"  /accept  "` ✓、`"/accept now"` ✗、
      `"please /accept"` ✗、`"/accept-geo"` ✓(命中 geo 路由)
    - 故意**不用** `startsWith('/accept')` —— 它也会命中 `/accept-geo`,
      容易踩坑(GH-side 的 issue_comment if-guard 必须显式排除,见下)
    - 实现:`body.replace(/\s+/g, '')` 后查 `COMMAND_ROUTES` 表
  - **白名单**:`portal.accept_users` 空数组 → 本 portal 评论路径**完全禁用**
    (取代 ADR-0021 的 "白名单空 = 仅 /accept 禁用,label/state 仍开" 默认)
  - **多评论排序**:同一 issue 多条匹配评论时,**第一条命中胜出** —— 路由方向以
    最早的明确意图为准。要切换路由(portal ↔ geo),关闭 mirror 后重新接纳
  - **GH-side if-guard**(portal-self-service.yml / geo-fix.yml 的
    `issue_comment` 触发分支)必须显式区分两条命令:
    - portal-self-service:`startsWith('/accept') && !startsWith('/accept-geo')` +
      `startsWith('/retry') && !startsWith('/retry-geo')`
    - geo-fix:`startsWith('/accept-geo') || startsWith('/retry-geo')`
    - 三条都必须叠加 `kind:portal` / `kind:geo` label 检查,防止跨路径误命中
  - **mirror issue 上的 `kind:*` label 保留**(虽然不再参与路由,因为路由权威
    是评论命令),用于:
    1. 自愈重派路径(routeFromExisting)知道老 mirror 当时是哪条路由 → 重派对的事件
    2. GH-side `issue_comment` workflow 的 if-guard 防错路由
- 后果:
  - mirror-accepted-issues.js 简化:删 `MIRROR_LABEL` / `MIRROR_IN_PROGRESS_STATE`
    env、删 label / state 路径、把 `collectAccepted` 改为只扫评论 + classifyComment 路由
  - mirror-issues.yml env 同步去掉 `MIRROR_LABEL` / `MIRROR_IN_PROGRESS_STATE`,README
    "Variables" 表同步删除两项
  - ADR-0021 的 "白名单 + label + state" 三信号收口模型 → 收敛到 "白名单 + 两条命令"
    单信号收口;白名单逻辑保留(白名单空 → 评论路径完全禁用)
  - ADR-0022 的"标题前缀分流"部分被本 ADR 取代;ADR-0022 在末尾追加"补丁(ADR-0024)"
    指向本 ADR;ADR-0022 的 monorepo 合并部分不受影响
  - **未来 label 权限到位时**:不重新引入 `auto-mirror` label,而是一刀切换成
    `auto-handle` / `auto-handle-geo`(命名与路由一致),不保留 `auto-mirror` 兼容
    路径,因为它从未在生产中跑过
  - 标题前缀 `[GEO]` 仍保留 —— 仅作社区软约定:atomgit web 上看 issue 列表时一眼
    分辨,但**代码不再用它路由**。scan-geo-issues.js 仍用 `[GEO]` 标题做候选过滤,
    那是 GEO 链路内部对 atomgit 全量 issue 的缩窗,不是主路径路由
  - 提交者体验更明确:atomgit 评论 `/accept-geo` 就走 GEO 链路,评论 `/accept` 就走
    portal 链路,**不依赖标题怎么写**;同时白名单仍然 gated,任意访客评论无效

## ADR-0025: portal-registry 抽出 packages/shared/ 共享包,geo 专属字段拆到 communities.yml

- 日期: 2026-05-25
- 状态: 已采纳
- 关联: `packages/shared/portal-registry/{portals.yml,portals.js,package.json}`(新增) /
  `packages/geo-fix/config/communities.yml`(新增) /
  `packages/geo-fix/scripts/lib/community-map.js`(改写为适配层) /
  `packages/self-service/scripts/{mirror-accepted-issues,resolve-portal,poll-pr-status,lib/stage-common}.js`
  (改 import) / `.github/workflows/geo-fix.yml`(改跨包 import 路径);
  上承 ADR-0018(多 portal 注册表)+ ADR-0022(monorepo 合并)
- 上下文:
  ADR-0022 monorepo 化之后,portal 元数据(owner / repo / default_branch)被**两处维护**:
  1. `packages/self-service/config/portals.yml` — portal 链路用的权威源
  2. `packages/geo-fix/scripts/lib/community-map.js` 顶部硬编码字典 ——
     owner / repo / branch 跟 portals.yml **完全重复**,外加 geo 链路独有的
     `site_hosts` / `sitemap_url`

  实际表现:
  - geo-fix.yml 已经在跨包 import `../self-service/scripts/lib/portals.js`(loadPortals
    枚举 portal list),证明 geo 链路其实在用 self-service 包的内部文件;monorepo
    内"跨包用 lib 里的相对路径"是 anti-pattern,要么抽公共,要么定明确依赖
  - community-map.js 文件头注释早就承诺过 "后续 monorepo 化之后
    (packages/shared/portal-registry/portals.yml) community-map 将退役" —— 现在已经
    monorepo,该兑现
  - 新增 portal(如 MindSpore)时,owner / repo 在 portals.yml 和 community-map.js
    必须同步改,容易漂移
- 选项:
  - A. 维持现状,接受跨包 import lib 文件 + 双写 portal 元数据
  - B. **portals.yml + loader 抽到 `packages/shared/portal-registry/` 共享包**,
    geo 专属字段独立到 `packages/geo-fix/config/communities.yml`,通过 `alias` 关联
    回 portal-registry;community-map.js 保留作为适配层(API 表面 0 改动,内部从
    portal-registry + communities.yml merge),5 个 consumer
    (scan-geo-issues / build-fix-tasks / poll-portal-status / analyze-discoverability /
    url-normalize)0 改动
  - C. 把 geo 专属字段塞进 portals.yml(加 `geo:` 子字段)而不是独立文件 ——
    portal-registry 会被 geo 概念污染,语义不干净
- 决定: B
- 后果:
  - **新建 `packages/shared/portal-registry/`**:
    - `package.json` (name=`portal-registry`, type=module, exports=`./portals.js`,
      deps=js-yaml)
    - `portals.yml`(从 self-service 搬,内容不变)
    - `portals.js`(从 self-service 搬,只改 PORTALS_YML 路径为同目录;8 个 export
      保持:`loadPortals` / `findByAlias` / `findByAtomgit` / `findByMirrorMarker` /
      `parseMirrorMarker` / `mirrorMarker` / `defaultPortal` / `_resetCacheForTests`)
  - **新建 `packages/geo-fix/config/communities.yml`**:每条记录通过 `alias` 关联
    portal-registry,只放 geo 专属的 `community_name` / `site_hosts` / `sitemap_url`
    三字段,owner/repo/branch 运行时从 portal-registry 派生(避免双写漂移)
  - **community-map.js 改成适配层**:`buildMap()` 在模块 load 时跑一次(yml IO 极小,
    不需要 Proxy 懒加载),merge portal-registry 数据 + communities.yml geo 字段;
    `site_hosts` 缺省时回退到 portal-registry 的 `website_hosts`;alias 在
    portal-registry 找不到对应 portal → stderr warn + skip(不抛,允许 registry 增量
    先于 geo 配置更新)
  - **API 表面 0 改动**:`COMMUNITY_MAP` / `SUPPORTED_COMMUNITIES` / `getCommunity` /
    `inferCommunityFromUrl` / `isOfficialHost` / `canonicalizeUrlHost` /
    `inferCommunityFromRepoName` 7 个 export 全部保留,5 个 consumer 不需要改一行
  - **改 import**:self-service 4 个脚本和 geo-fix.yml 一处跨包 import 全部从
    `'./lib/portals.js'` / `'../self-service/scripts/lib/portals.js'` 改成
    `'portal-registry'`,走 pnpm workspace symlink 解析(CWD 在 `packages/<pkg>`,
    `node_modules/portal-registry` 是 workspace symlink → `packages/shared/portal-registry`)
  - **删除** `packages/self-service/config/portals.yml` +
    `packages/self-service/scripts/lib/portals.js`(用 `git rm`,避免遗留同名旧文件
    在 pnpm 缓存里被误 resolve)
  - **新增 portal 的标准动作**(更新 ADR-0018 的步骤):
    1. 在 `packages/shared/portal-registry/portals.yml` 加 4 行(必须)
    2. 如要走 geo 链路,**额外**在 `packages/geo-fix/config/communities.yml` 加一条
       关联(可选,不加则只走 portal 主链路)
    3. 仍然不需要碰任何代码 / agent prompt
  - **长期 contract**:
    - portal-registry 作为 workspace 内 unscoped 包名(`portal-registry`),
      跟现有 `self-service` / `geo-fix` 风格一致;改名需要更新所有 import
    - portal-registry **不放** geo 专属字段;后续如果再有第三个链路(假设有 SEO 之外
      的新链路)也走同一模式 —— 自己的包 config/ 下加 alias-关联的 yml,不污染
      portal-registry
  - **不在本 ADR 范围**:
    - portal-registry 不引入 unit test(TODO #11 待办,本次仍 punt)
    - communities.yml 不引入 schema 验证(误填只会 stderr warn,不阻塞)
    - accept_users 仍在 portals.yml(它是 portal 协调链路语义,不是 geo 专属)

## ADR-0026: geo-fix 对齐 self-service 5 stage 状态机 — parse → implement → built → tested → push-pr

- 日期: 2026-05-26
- 状态: 已采纳
- 关联: `.github/workflows/geo-fix.yml`(整体重写) /
  `packages/geo-fix/config/stages.yml`(整体重写,5 stage) /
  `packages/geo-fix/scripts/stages/{01-parse,02-implement,03-build,04-test,05-push-pr}.js`(新建) /
  `packages/geo-fix/scripts/lib/{geo-stage-common,geo-state,geo-runner,geo-progress-board}.js`
  (新建 / 改写) /
  `packages/geo-fix/.github/agents/{geo-developer,geo-code-reviewer}.md`(重命名自
  `geo-fix-prompt.md` / `geo-critic-prompt.md`);上承 ADR-0022(monorepo)+
  ADR-0024(命令路由)+ ADR-0025(portal-registry 抽出)
- 上下文:
  - ADR-0022 后,geo-fix 跟 self-service 同处一个 monorepo,但流水线设计差异巨大:
    - **self-service**:6 stage 状态机([config/stages.yml](../packages/self-service/config/stages.yml))
      requirement → design → implement → tested → built → push-pr,每 stage 独立脚本
      + state.json 持久化 + `/retry-<stage>` 精细化重试 + `stage:*` label 标识
    - **geo-fix**:**单 job monolithic**,`execute-fix-runs.js`(后于 ADR-0027 删除)
      一个文件里黑盒跑"clone → opencode → verify → critic → PR" 7 phase,失败兜底
      回到第 1 步重跑(已写好的代码改动 + 已构建的 dist 全丢)
  - 实际暴露的问题:
    1. ❌ 没有 `/retry-<stage>` —— 任意 phase 错就重头跑,15 分钟以上的 GHA 时间浪费
    2. ❌ 进度板 4 个临时 step,跟 `stage:*` 终态 label 不对应 ——
       reviewer 看 GHA UI 只看到 "Scan + fix" 一个 step 在转圈
    3. ❌ agent prompt 文件名 `geo-fix-prompt.md` / `geo-critic-prompt.md` 跟
       self-service 的 `developer.md` / `code-reviewer.md` 风格割裂
    4. ❌ geo 链路在 atomgit 上游 issue 自动回评,但实际信息已经在 PR 描述里 ——
       双重信息源,且 atomgit 回评是 lib reuse(`addIssueComment`)的剩余调用
- 选项:
  - A. 维持 monolithic,只重命名 agent prompt + 整理进度板
    - 缺点:`/retry-<stage>` 永远做不到;execute-fix-runs.js 越来越胖
  - B. **5 stage 状态机**:parse / implement / built / tested / push-pr,跟 self-service
    同构;每 stage 独立脚本 + state.json 持久化 + per-stage retry;agent prompt 重命名;
    atomgit 上游回评剥离(信息进 PR 描述,跟 self-service 对齐)
  - C. 完全照抄 self-service 6 stage(requirement → design → implement → tested →
    built → push-pr)
    - 缺点:geo 没有"自然语言需求 → 设计"的歧义阶段(scan + build-fix-tasks 直接产
      结构化 tasks),硬塞两个空 stage 难看
- 决定: B,5 stage 排布如下:

  | # | geo stage | self-service 对应 | 内容 | retry_suffix |
  | - | --- | --- | --- | --- |
  | 1 | `parse` | requirement + design 合并 | scan atomgit issue → 抽 problem_ids → build fix tasks | null(`/accept-geo` 重头) |
  | 2 | `implement` | implement(同名) | clone portal + geo-developer 修复 + geo-code-reviewer 代码评审 | `develop` |
  | 3 | `built` | built | **agent 自探** pm + build script + output dir → 跑出 dist | `build` |
  | 4 | `tested` | tested | 在 dist 上跑 SEO 静态校验(TDK / schema / sitemap-inclusion / static-render) | `test` |
  | 5 | `push-pr` | push-pr(同名) | git push + createPR(verify summary + critic 评审进 PR body) | `pr` |

- 关键差异点(geo 跟 self-service 不一致的地方,本 ADR 显式定下):
  - **built 在 tested 之前**(self-service 是 tested → built):
    geo 的 tested 是 **SEO 静态校验**(扫 dist 里的 sitemap.xml / HTML / JSON-LD),
    依赖 dist 存在,所以必须先 built。self-service 是单元测试,不依赖 dist。
  - **built 是 fail-hard + 有 retry**(self-service 的 build 是 best-effort 无 retry):
    geo 的 tested 强依赖 build 产物,built 失败 → tested 没法跑 → 整流程必须停。
    引入 `/retry-build` 命令(geo 专属,self-service 不需要)
  - **stage label 跟 self-service 共享 `stage:*` 命名空间(geo 独有阶段才加 `geo-` 前缀)**:
    最初的草案把所有 geo 阶段都加 `geo-` 前缀(`stage:geo-implement` / `stage:geo-built`
    / ...)以避免跨 workflow 命名冲突。**实施时反转**:命名空间分流已经由 `kind:portal`
    / `kind:geo` label 在 workflow `if` guard 里做了,stage label 再分一次冗余,反而
    会让共用 cron(poll-pr-status 扫 `stage:pr-created`)需要双 label 兼容才能覆盖 geo。
    最终规则:**共享阶段不带前缀,共用同一个 GitHub label**:`stage:implement` /
    `stage:built` / `stage:tested` / `stage:pr-created`,加上终态 `pushed-empty` /
    `failed` / `merged` / `closed`(后两个由 poll 写);**geo 独有的保留 `geo-` 前缀**:
    `stage:geo-parse` / `stage:geo-skipped`。收益:poll-pr-status / 失败兜底逻辑零改动
    自动覆盖 geo 流;`failed` label 也跟 self-service 一样**叠加**(`gh issue edit
    --add-label failed`,不替换 stage:* — 保留原阶段以便定位在哪炸)
  - **agent 自探 build**(不在 portal-registry 配 build 命令):
    复用现成 [portal-build.js](../packages/geo-fix/scripts/lib/portal-build.js) 的 detect
    策略(pm:pnpm-lock > yarn.lock > package-lock;build script:build:geo > build
    > docs:build > ...;output dir:dist > app/.vitepress/dist > .output/public > ...
    挑 build 后修改时间最新的)。符合 ADR-0018 "portal-workflow 不预定义上游层级"。
  - **critic 当前单轮 verdict**(self-service code-reviewer 是 reviewLoop ≤3 轮):
    本次保持 geo 现状(verdict pass/warn/block,block 失败 stage)。改成 reviewLoop
    属于 followup,不在本 ADR 范围
  - **atomgit 上游 issue 不再自动回评**:
    `comment-geo-result.js` 内 `addIssueComment` 调用整段删除;
    `comment-geo-result.js` 整体降级为 legacy 路径(execute-fix-runs.js / dry-run 兜底
    才走),stage 化主链路用 `comment-geo-stage.js` 切 stage label + 阶段评论。
    信息载体改为 PR 描述,reviewer 直接看 PR
- retry 命令矩阵:

  | 命令 | 触发 stage | 备注 |
  | --- | --- | --- |
  | `/accept-geo` | parse(全跑) | 沿用现有 |
  | `/retry-geo` | auto(读 state 续跑) | 沿用现有 |
  | `/retry-develop` | implement | **跟 self-service 同名**,workflow if guard 按 `kind:geo` label 分流 |
  | `/retry-build` | built | **geo 新增**(self-service 没有) |
  | `/retry-test` | tested | 跟 self-service 同名 |
  | `/retry-pr` | push-pr | 跟 self-service 同名 |

  跨 workflow 同名命令冲突由两边 if guard 互斥(self-service:`!contains(... 'kind:geo')`;
  geo-fix:`contains(... 'kind:geo')`),不会双触发
- state.json 持久化:存储路径 `$HOME/portal-workflow-data/geo-work/<community>-<issue>/state.json`,
  跟 self-service 的 `work/<issue>/state.json` 隔离命名空间(避免 issue 号撞)。每个
  stage 跑完写 `state.<stage>_result` 路径,下一 stage 从 state 读上游产物。`/retry-<stage>`
  直接从 state 续跑,不重头扫
- 后果:
  - **新建** 5 个 stage 脚本 + `geo-stage-common.js`(parseEnv + buildAgentContext)+
    `geo-state.js`(readState/writeState/writeWorkFile)+ `geo-runner.js`
    (pushAndPr / parsePayload / buildPrBody,从 execute-fix-runs.js 抽出)
  - **重命名** `geo-fix-prompt.md` → `geo-developer.md` /
    `geo-critic-prompt.md` → `geo-code-reviewer.md`(`geo-` 前缀作 namespace,跟
    self-service 的 `developer.md` / `code-reviewer.md` 在文件名一眼区分)
  - **改写** `config/stages.yml`(5 stage enum)、`geo-progress-board.js`(5 槽位模板)、
    `comment-geo-result.js`(剥离 atomgit 回评段)、`.github/workflows/geo-fix.yml`
    (整体重写:Parse + Decide 双 step + 5 stage step + retry 命令扩展 +
    AGENT_FILE/CRITIC_AGENT_FILE 路径同步改)
  - **~~保留~~**(原计划:`execute-fix-runs.js` / `comment-geo-result.js` 留作 dry-run
    / 兜底)→ 已删,见 ADR-0027(scan-geo-issues.js / execute-fix-runs.js /
    comment-geo-result.js 一并清理 + geo-fix.yml legacy mode 拆除 + 01-parse 内联
    `getIssue` + sniff fallback)
  - **新增 portal 的影响**:0 改动 — portal-registry + communities.yml 改动同 ADR-0025,
    不需要碰 stage 脚本 / agent prompt
  - **观测信号**:GH 协调 issue 上的 `stage:*` label 是单一权威(实施时已反转命名空间,
    跟 self-service 共享):push-pr 成功切 `stage:pr-created`(poll-pr-status 共用 cron
    自动检测合并 → 切 `stage:merged`),no-changes 切 `stage:pushed-empty`,parse 跳过切
    `stage:geo-skipped`(geo 独有);失败叠加 `failed` label(不替换 stage:*,保留原阶段
    定位在哪炸,跟 self-service.yml 完全一致)。进度板评论是辅助可观测信号,不参与决策
- 不在范围:
  - critic 改 reviewLoop ≤3 轮(geo 当前单轮 verdict,作为 followup)
  - ~~删除 `execute-fix-runs.js` / `comment-geo-result.js`(本次保留兜底,5 stage 稳定后
    下一轮)~~ → 已删,见 ADR-0027
  - GEO 链路接 poll-portal-status / 自动 close issue(GEO 当前未启用,借 self-service
    的 `poll-pr-status` 兜底)
  - self-service 加 `/retry-build`(self-service 的 build smoke 是 best-effort,无需 retry)

## ADR-0027: geo-fix 收尾清理 — 删 monolithic + legacy mode,parse 内联 + sniff fallback

- 日期: 2026-05-26
- 状态: 已采纳
- 关联: 删除 `packages/geo-fix/scripts/{scan-geo-issues,execute-fix-runs,comment-geo-result}.js` /
  `.github/workflows/geo-fix.yml`(拆 `portal-all` / `all-portals` 模式) /
  `packages/geo-fix/scripts/stages/01-parse.js`(内联 `getIssue` + sniff fallback) /
  `packages/geo-fix/AGENTS.md`(全量重写) /
  `packages/geo-fix/package.json`(scripts 收敛);承接 ADR-0026 的"5 stage 主链路稳定后清理"
- 上下文:
  - ADR-0026 落地后 5 stage 主链路跑了几轮稳定,但仓里还留着 3 个"过渡兜底":
    - `scan-geo-issues.js`(原 4h cron 全量扫,5 stage 不再用)
    - `execute-fix-runs.js`(原 monolithic 7 phase 跑,5 stage 已抽到 lib/geo-runner.js)
    - `comment-geo-result.js`(原 dry-run 用,5 stage 走 comment-geo-stage.js)
    - workflow 里 `portal-all` / `all-portals` 两个 mode 分支(同样依赖 scan + execute-fix-runs)
  - 同时 01-parse.js 还在 spawn `scan-geo-issues.js` 当子进程,绕了一圈才拿到 issue body
  - 实际暴露的问题:
    1. 死代码增加 reviewer 阅读负担(`grep execute-fix-runs` 仍有数十处注释 / doc 引用)
    2. workflow `if: steps.target.outputs.mode == 'single'` 散布在 15 处 step guard,
       维护时容易漏改
    3. 非标准格式 issue(无 "涉及 question" 表格)走 scan 路径会直接 skip,变相要求上游
       严格按模板;但 geo SEO 类 issue 大量是社区贡献者随手写的纯文本,sniff 能力缺失
- 选项:
  - A. 维持现状(全部留着兜底)— 缺点:技术债越攒越厚
  - B. **本次全删 + 01-parse.js 内联 getIssue + sniff fallback**(标准格式走
    `parseProblemIdsFromBody` 提 problem_ids;非标准 → mode='sniff' + 原 issue_body 同时
    塞给 agent,filtered URLs 走 community.site_hosts 白名单)— 推荐
  - C. 删 monolithic 但留 scan(scan 改成单 issue 模式给 01-parse 用)— 缺点:scan 的
    全 portal 遍历能力没人用,精简成 single 模式也是绕一层
- 决定: B
- 关键设计点:
  - **01-parse.js 双路径**:
    - 标准路径:`parseProblemIdsFromBody(body)` → 拿 `[problemId, ...]` 数组 →
      `buildFixTasksForIssue` → tasks.json(已有逻辑,保持)
    - sniff 路径:正则抽 issue body 里所有 URL → 按 `community.site_hosts` 过滤
      官方域 → 同时把过滤后的 URLs **+** 原始 issue_body 一并塞给 agent
      (`buildSlimContext` 注 `mode: 'sniff'` + `issue_body` 字段;agent 自己判该修哪些 URL
      的 TDK / schema)
  - **mirror 层去重靠 needsRedispatch**:不再用 scan 的全量遍历去重,
    `mirror-accepted-issues.js` 已有 `needsRedispatch` 在 GH label 层判 dedup,够用
  - **workflow if guard 全量简化**:5 stage × 3 step 各自 `if:` 前的
    `steps.target.outputs.mode == 'single' &&` 前缀全删(共 15 处);删 "Build target list (legacy modes)" /
    "Scan + fix each portal (legacy modes)" / "Dry run summary" 三个 step;
    `Init geo progress board` 和 `Comment failure to atomgit upstream` 的 mode guard
    简化为无条件 / 仅 failure() 触发(helper 在 GH_MIRROR_ISSUE 空时自然 no-op)
  - **AGENTS.md 全量重写**:原 doc 描述的是 4h cron + monolithic 流水线,跟现在的
    repository_dispatch / issue_comment 触发 + 5 stage state machine 已完全不符 →
    重写覆盖触发器矩阵 / per-stage retry / 标准 vs sniff 双路径 / 本地调试命令
  - **community-map.js / communities.yml 的 consumer 注释收敛**:
    旧注释列了 5 个 consumer(含 scan-geo-issues),改为当前实际 consumer
    (build-fix-tasks / poll-portal-status / analyze-discoverability / url-normalize /
    stages/01-parse 经 geo-stage-common)
  - **self-service 内对 execute-fix-runs.js 的注释引用**:redirect 到
    `lib/geo-runner.js`(保留跨包注解的意图,但指向真实存在的文件)
- 后果:
  - 删 3 个脚本 + 3 个 workflow step + 15 处 mode guard;reviewer 不再被 monolithic 历史
    版本干扰
  - `package.json` scripts 从 6 个收敛到 3 个(analyze / build-tasks / poll)
  - 01-parse.js 从"spawn 子进程 + 解析 stdout"变成"直接 getIssue + 解析 body",
    单次 GHA 节约 ~30s(无 child process 冷启动)
  - sniff fallback 让非标准格式 issue 也能进 5 stage 链路,降低社区贡献者的门槛
  - 历史 ADR(0024 / 0025 / 0026)里描述 scan / execute-fix-runs / comment-geo-result
    的段落**保留不动**——它们记录的是"那个时间点的设计",删掉会丢失决策追溯能力。
    本 ADR 是 update,而不是改写历史
  - docs/design.md 的"辅助脚本表" / "目录树" / "本地调试 GEO 片段"同步更新到当前真实状态
- 不在范围:
  - 删 geo-daily-check(用户明确"先不删,我到时候再看")
  - critic 改 reviewLoop ≤3 轮(继续作为 followup,ADR-0026 也是这么标的)
  - sniff 路径的精确度评估(本次先上线;若 false-positive 多再加正则约束 / agent prompt 微调)
  - portal-registry 加 geo 专属字段(已在 ADR-0025 分离到 communities.yml,本次零改动)

## ADR-0028: 引入 `/draft` 命令 + 收紧 stage 1,self-service / geo-fix 业务层不合并

- 日期: 2026-05-27
- 状态: 已采纳
- 关联: 新增 `.github/workflows/draft.yml` /
  `packages/self-service/scripts/draft-runner.js` /
  `packages/self-service/.github/agents/draft-writer.md`;
  修改 `packages/self-service/scripts/mirror-accepted-issues.js`(`/draft` 路由 +
  `community:<alias>` 标签)/
  `packages/self-service/scripts/stages/01-analyze-requirement.js`(优先读 atomgit
  draft 评论作输入)/
  `packages/self-service/.github/agents/requirement-analyst.md`(加输入假设、删
  风险点 / 下一步建议两段)/
  `packages/geo-fix/.github/agents/geo-developer.md`(sniff 段动词从"决定"收紧成
  "提取 + 归类");承接 ADR-0024(命令路由)/ ADR-0019(共享层禁过度抽象)
- 上下文:
  - self-service stage 1 "需求分析" agent 实际在做"边整理边推测实现",输出 5 段里
    后两段(风险点 / 下一步建议)已飘到 design 层。根因不是 agent 名字错(SDLC
    意义上 requirement analysis 是对的),而是**输入太原始** —— atomgit 提交者
    写的 issue 多数是松散口语化描述,agent 只能凭猜补完整。
  - 用户**不接受**强制 issue 模板的方案(死板、且解决不了语义偏差)
  - 用户希望 maintainer 有机会和 issue 作者**先对话校准需求**,确认介入后再触发流水线
  - 对话必须发生在 atomgit(贡献者在 atomgit,不能逼他们来 GitHub)
  - 同时用户问 "self-service / geo-fix 这俩流水线长得像,能不能合一个 N-stage 通用
    流水线 + config 切分?"—— 深入看,差异在**业务层**不在**编排层**;基础设施层
    (portal-registry / mirror / stage label / state.json)已经共享。
- 决策:
  1. **引入 `/draft` 命令**(辅助命令,不进主链路):
     - mirror-accepted-issues.js 加路由,匹配到 `/draft` 评论时只 dispatch
       `draft-requested` 事件,**不创建 GH mirror issue / 不打 label**
     - draft.yml workflow 接收事件 → draft-runner.js 拉 atomgit issue + 评论 →
       喂 draft-writer agent 产出 4 段结构化模板(背景 / 期望行为 / 验收标准 / 范围)
       → 回评 atomgit 原 issue,首行嵌 `<!-- portal-draft v{N} -->` marker
     - `/draft` 可重复触发,版本号自增(扫现有 marker max+1);收口防 cron 重复
       触发:`/draft` 评论之后有同版 marker 响应则跳过
     - 维护者 + 作者在 atomgit 评论区继续对话校准;满意后评论 `/accept` 进主链路
  2. **收紧 stage 1**:
     - 01-analyze-requirement.js 优先从 atomgit 拉最新 `<!-- portal-draft v? -->`
       评论作 `issue.body`,带 `input_source = "draft-v{N}"` 注入 context
     - 没找到 draft 评论时降级用原 GH issue body,日志 warn 推荐先 `/draft`
     - requirement-analyst.md 顶部加"输入假设"段;原第 3 段"技术约束"改名"已知约束"
       且严格收敛(只能写 draft 里明确提到的约束,禁推测技术栈 / 影响范围 ——
       那是 architect 的活);**删**原第 4 段(风险点)、第 5 段(下一步建议)
     - 保留 `**Change Type**` / `**Decision**` marker(stage 6 commit type / 评论
       展示依赖,不动契约)
  3. **mirror issue 加 `community:<portal.alias>` 标签**(本次顺手做):
     - mirrorOne 创建 GH mirror issue 时多带一个 `community:<alias>` 标签,alias
       用 portal-registry 里的品牌大小写(openEuler / MindSpore / openGauss)
     - processPortal 入口加 in-memory backfill 一次:扫已有 open mirror,缺标签的
       补一发 addIssueLabels;已有则零 API 调用。失败不阻断主流程
     - 不参与 workflow 路由判断(路由信号在 mirror-of marker + kind:* label),
       只是 GH issue 列表里维护者按社区筛选用
  4. **geo-developer.md sniff 段动词收紧**:
     - 原文 "**要改什么维度**得你自己读 `issue_body` 决定" → 改为 "**改哪个维度**
       要靠你**从 `issue_body` 中提取** + 跟现网现状对照后**归类**"
     - 加 ⚠ 段明确"你的角色是提取 + 归类,不是评估 + 建议",防止 agent 自己评估
       该不该修 / 补建议
  5. **self-service / geo-fix 业务层不合并**(归档分析,而非新行为):
     - 共享 / 不共享矩阵:

       | 维度 | 共享 | 各自 |
       |---|---|---|
       | portal-registry / portals.yml | ✅ ADR-0017 | |
       | atomgit-api / github-api | ✅ | |
       | mirror 流(mirror-accepted-issues.js + mirror-issues.yml) | ✅(`/accept` / `/accept-geo` 同一 entry 路由) | |
       | stage label 语义(`stage:*` + `failed`)| ✅ ADR-0026 | |
       | state.json + writeWorkFile | ✅ ADR-0026 | |
       | progress-board | ✅(geo 用 5 槽位变体) | |
       | poll-pr-status | ✅(同 cron 覆盖两边) | |
       | `community:<alias>` label | ✅(本次 ADR 引入)| |
       | **stage 业务语义** | | self-service: requirement → design → implement → built → tested → push-pr<br>geo-fix: parse → implement → built → tested → push-pr |
       | **输入格式** | | self-service: 自然语言 issue + `/draft` 模板<br>geo-fix: `## 涉及问题` 表 + sniff fallback |
       | **agent prompt** | | self-service: 5 agent(analyst / architect / developer / reviewer / tester)<br>geo-fix: 2 agent(geo-developer / geo-code-reviewer) |
       | **测试策略** | | self-service: agent driven(tester agent)<br>geo-fix: 静态 SEO 校验(post-fix-verify.js,确定性规则) |
       | **build 语义** | | self-service: pnpm build 通过即 ok<br>geo-fix: build 可被 `GEO_BUILD_DISABLE` 跳过,只为 static_render 校验 |

     - 不合的理由:
       1. **业务差异不是 if/else 能消化**:geo-fix 的 SEO 校验维度(TDK / schema /
          sitemap / static_render)对 self-service 完全无意义;self-service 的
          review-loop ≤3 轮 + verdict gating 对 geo-fix 单轮 verdict 是过度设计。
          强行合并 = 大量"flag 关掉这段逻辑"的 dead path,可读性反而下降。
       2. **共享部分已下沉到底**:portal-registry / mirror / stage label / state.json
          / community label 都已是公共基础设施;新加 portal 或新加 stage 不需改两份。
       3. **演进节奏不同**:self-service 跟 LLM 能力演进(prompt / review 策略),
          geo-fix 跟 SEO 标准演进(新维度 / 新校验规则)。合在一起会互相拖累。
       4. **agent prompt 不能复用**:不同 domain(产品需求 vs SEO 优化)的 prompt
          工程是两套独立学问,共享"通用 agent" 会让两边都变弱。
- 后果:
  - atomgit issue → `/draft` 出标准模板 → 维护者 + 作者校准 → `/accept` 进主链路 →
    stage 1 直接拿结构化输入;requirement-analyst 提示词从"边整理边推测"收紧成
    "从已结构化 draft 抽 spec 字段",越界生产 design / plan 的根因消除
  - 老 issue 没经 `/draft`:01 stage 自动降级用原 issue body,流程不中断,只是
    在评论里加一行 ⚠ 提示"未经 /draft 校准,本次分析基于原始 body 推断"
  - `/draft` 命令路径全独立:不创建 GH mirror issue / 不打 label / 可重复触发;
    跟 `/accept` 互相不冲突,可在同一 issue 反复使用
  - GH 协调仓 issue 列表多了 `community:<alias>` 标签维度,维护者一眼能筛社区;
    现有 open mirror 由 backfill 自动补齐,不需要人手回扫
  - ADR-0019 关于"共享层禁过度抽象"得到一次具体应用 —— 矩阵把"哪些层该共享 /
    哪些层各自做"明面写下来,后续新链路(若有 `/accept-translate` 等)按矩阵对照
    决定,不再凭直觉决定要不要"合并通用流水线"
- 不在范围:
  - atomgit issue 模板(用户自己加,不动 portal 仓)
  - AtomGit webhook(cron 30 min 延迟见 TODO #10,本 ADR 不解决)
  - `/draft` 状态机化(不引入 "draft pending / accepted" 状态;`/draft` 与
    `/accept` 互相独立,`/accept` 始终取最新 draft)
  - geo-fix 加 `/draft-geo`(输入已结构化,无需求)
  - agent 文件重命名(requirement-analyst 名字保留 SDLC 标准术语,问题在 prompt
    不在名字)
  - 修改 stage 2-6 脚本(stage 1 输出契约不破,下游零改动)
  - draft-runner 自动重试(失败评论提示人工再 `/draft`,见 TODO #6)
  - 找"还能再共享什么":继续抽象会触发 ADR-0019 警告的过度复用

## ADR-0029: 上游 atomgit 评论走 ROBOT_TOKEN,与 commit author 署名对齐(ADR-0020 的辅助例外)

- 日期: 2026-05-28
- 状态: 已采纳
- 关联:
  - `.github/workflows/draft.yml` + `packages/self-service/scripts/draft-runner.js`
  - `.github/workflows/mirror-issues.yml` + `packages/self-service/scripts/mirror-accepted-issues.js`
    (接纳回评 "🤖 已接纳本 issue,自动化处理流程已启动")
  - `.github/workflows/self-service.yml` + `packages/self-service/scripts/stages/07-incorporate-review.js`
    (stage 07 回评 atomgit PR 的"修改点摘要 / PR Review意见修复"评论;走 PR 级评论端点
    `atomgit-api.addPullRequestComment`(POST /pulls/N/comments),scoped swap,
    只覆盖本次评论,后续 pushToRemote 仍走 admin)
  - 上下文延续 ADR-0020(单 token 主链路) + ADR-0028(`/draft` 引入)
- 上下文: ADR-0020 已经把主链路统一到 `ATOMGIT_TOKEN`(管理员账号),`ATOMGIT_ROBOT_TOKEN`
  原计划"不再使用"。但 commit author 仍然是 `w-robot`(由 `GIT_AUTHOR_NAME/EMAIL`
  独立配,见 ADR-0020 后果段)。结果在 atomgit issue / PR 时间线上观感错位:
  - commits 的 author 是 `w-robot`
  - 但 atomgit 上游 issue 上 "已接纳" 回评 + `/draft` 草案评论的发布人却是 admin 账号
  人工 reviewer 视觉上分不清"哪些动作是自动化的、哪些是真人维护者的",降低了
  "自动化提交"标识效力。本 ADR 只覆盖**回到 atomgit 上游 issue/PR 的评论**;协调仓侧
  GH mirror issue 评论用 `GITHUB_TOKEN`,跟本 ADR 无关。
- 选项:
  - A. 维持现状,文档说明 admin token 是发评人
    - 优点:零改动,ADR-0020 单 token 模型纯净
    - 缺点:观感错位继续存在
  - B. 主链路所有 atomgit 操作(含 push / PR / label)全切回 robot token
    - 优点:全面署名一致
    - 缺点:打破 ADR-0020 单 token 假设;主链路涉及 push / PR 创建 / 状态修改,
      robot 在不同 portal 仓的权限矩阵不一致(见 ADR-0020 上下文)
  - C. 仅"上游 atomgit 评论"路径切到 robot token,主链路 push/PR/label 不动
    - 优点:范围限定在"署名可见性最高、权限最低"的纯评论操作;robot 在 public 仓
      默认就能 read + 评论;失败 fallback 到 admin token,不致命
    - 缺点:增加一处"两 token 共存"特例,需文档清晰说明
- 决定: C
- 后果:
  - `.github/workflows/draft.yml` / `.github/workflows/mirror-issues.yml` 额外注入
    `ATOMGIT_ROBOT_TOKEN` env(可选 secret,缺失不致命)
  - `draft-runner.js` 和 `mirror-accepted-issues.js` 各自 `main()` 顶部 swap:存在
    robot token 时覆盖 `process.env.ATOMGIT_TOKEN`,后续该进程内所有 atomgit API 调用
    (含 listIssues / listIssueComments / addIssueComment / fetchAtomgitIssue)均以
    w-robot 身份发出;缺失时 log warning 并降级到 admin token
  - mirror 整体 swap 安全:本进程对 atomgit 的写操作**只有一处**(接纳回评),
    其他都是 read(public 仓 robot 也能 read)
  - 07-incorporate-review.js 的 swap 是 **scoped**(只 try/finally 包住那一次
    `atomgitAddPRComment` 调用,有改动 / 无改动两条路径各一处):因为同进程后面还要
    pushToRemote(force-push 到 feature 分支),而 lib/portal-clone.js 的 push 模型现在
    统一吃 ATOMGIT_TOKEN env,robot 跨 portal 仓 push 权限不稳定(详见 self-service.yml
    env 块注释),因此 push 必须仍跑 admin
  - 07 这两次回评走 **PR 级评论端点**(`POST /pulls/N/comments`),不再走 issues 端点。
    背景:atomgit/gitcode 的 issue 和 PR 编号不共享空间,`POST /issues/N/comments`
    会写到 issue #N(可能完全无关),误用导致同号 issue 收到污染评论(gzbang/vue-test#2 案);
    `preview-deploy.js` 同样犯过此误,本轮一并修掉(直接移除 atomgit 那条,只保留 GH
    协调 issue 回评 — 预览 URL 维护者从 GH 那侧看)。新增 `atomgit-api.addPullRequestComment`
    专门做 general PR comment
  - 主链路 push / createPR / 06-push-pr 回评 / progress-board 等继续严格走 admin token
    路径,**不引入** ROBOT_TOKEN swap,ADR-0020 边界不变
  - 长期 contract:**只**有"回 atomgit 上游 + 纯评论 + 不涉及 push/label/state"的
    workflow 才走 ROBOT_TOKEN swap。新增辅助命令(如假想的 `/preview-debug`)若同样
    要"署名对齐",照本 ADR 实施;但若涉及推分支 / 改 label / 改 state,必须留在
    admin token 模型,理由同 ADR-0020(robot 跨 portal 仓权限授予摩擦大)。
- 不在范围:
  - 把 commit author 切回 admin(GIT_AUTHOR_NAME/EMAIL 仍是 w-robot,ADR-0020 后果不动)
  - self-service 06-push-pr.js 的 atomgit PR 评论也切到 robot:06 同时还要 createPR
    (需 admin 权限),且 stage 06 此时 PR 还不存在,提交者主要在 GH 协调 issue 那侧看
    进度,署名错位的可见性收益低,继续走 admin
  - geo-fix 主链路类似不在范围
  - 给 atomgit-api.js 加 `token` 参数(主链路 18+ 处调用要改,风险扩散;
    env swap 是更小切口)

## ADR-0030: stage 07 在 develop 之前 rebase feature 分支到 `origin/<default>`,冲突喂给 developer 重做

- 日期: 2026-05-28
- 状态: 已采纳
- 关联:
  - `packages/self-service/scripts/lib/portal-clone.js`(新增 `rebaseOntoDefault`)
  - `packages/self-service/scripts/lib/portal-pr-body.js`(新增,从 stage 06 抽出,
    新增 `upstream_sha` 字段在"自动化校验"段显示基线)
  - `packages/self-service/scripts/stages/07-incorporate-review.js`
    (rebase 调用 + 冲突拼 `upstream_conflict_feedback` 给 developer + push 后
    `updatePullRequest` 刷新 body)
  - `.github/agents/developer.md`(新增"输入"字段 `upstream_conflict_feedback`)
  - 延续 ADR-0017(squash 一 PR 一 commit) + ADR-0020(单 admin token)
- 上下文: stage 06 / 07 走 squash 模型(`reset --mixed origin/<default>` + 整树 commit +
  `--force` push),保证 PR 永远只有一个 commit、parent 永远是最新 master。这个模型在
  master 不动时无问题;但 **PR review 期间上游 master 会合入新 commit**,此时:
  - 若新 master 改的文件**不与**我们 PR 重叠 — squash 仍然干净:reset 把 HEAD 移到新
    master,working tree 还保留我们的 patch,add+commit 出来的新 commit = 我们 patch
    叠在新 master 上,正确。
  - 若新 master 改的文件**与**我们 PR 重叠 — **静默丢失上游变更**:reset 强制把 HEAD
    指针移到 master-new,但 working tree 还是上一轮 commit 时的 working tree(= master-old +
    我们 patch),add+commit 出的新 commit 的 diff = `-(master 新变更) + 我们 patch`,
    把上游这一轮的工作直接擦掉,PR 合并后造成 master 回归 bug。
  本地复现:gzbang/vue-test 在 stage 07 期间手动在 master 推了一个 vite.config 改动,
  /incorporate-review 跑完后 PR diff 里多了一段"删除 vite.config.optimizeDeps"的反向 patch。
  问题不在 stage 06 而是 stage 07 — stage 06 后 reviewer 看 PR 那段时间(可能数小时到数天)
  master 完全可能动,而 stage 07 复用 stage 06 的 squash 模型却没有"先把 master 拉一下"
  这一步。
- 选项:
  - A. 维持现状,在 PR description 加显著警告"reviewer 自己负责检查 master 是否漂移"
    - 优点:零代码改动
    - 缺点:把责任推给人 — 维护者一周才扫一次 PR,master 漂移检查不会做;静默丢失上游
      变更的代价是"合并后 master 出 bug",cost 大,文档警告抵不上
  - B. 放弃 squash,改 merge commit 模型(每次 review 反馈一个新 commit,push 不 force)
    - 优点:Git 原生处理上游冲突;rebase 责任移到 reviewer 那侧(`git merge` PR 分支时)
    - 缺点:推翻 ADR-0017 squash 模型(每个 PR ≤ 1 commit 是 portal 团队 review 偏好);
      多个 review 轮次后 PR commit log 噪声大;且 atomgit 的 merge 按钮默认 squash,
      但 commit message 模板会被替换为 PR title + 全 commit list,丢失 stage 6 的
      conventional commit
  - C. **保留 squash,在 stage 07 develop 之前显式 `git rebase origin/<default>` 拉新 master**
    - 优点:squash 模型不变;rebase 自动处理无冲突合并(常见情况);冲突时显式中断有机会处理
    - 缺点:实现要选两条路 — 冲突时怎么办(C1 让流程失败、C2 自动处理并通知)
  - D. C + 冲突时**把冲突信息塞给 developer agent,让它在新 master 基础上重做**
    - 优点:对人零额外操作(不需要维护者本地 rebase / 解冲突);冲突文件保持 master 新版
      作为基线,developer 在它上面重新满足维护者评审反馈 → 同时满足"上游新代码"和
      "维护者反馈";LLM 适合做这种"读两份代码 + 重写"的小任务
    - 缺点:agent 拿到的"冲突文件 master 新版"只是 60 行 excerpt(避免 prompt 爆炸),
      复杂冲突可能误解;agent 重做仍可能写错,需要维护者再 review 一轮
- 决定: D
  - rebase 实现细节:
    1. `git fetch --depth=50 origin <default>` — depth 50 已够深(基本 fleet 通用)
    2. 判 HEAD^ 是否 = upstream:相等 → `up-to-date`,跳 rebase 不破坏 working tree
    3. 否则 `git rebase origin/<default>`:成功 → `auto-merged`,继续
    4. 失败 → `git rebase --abort` + `git reset --hard origin/<default>`(把 working tree
       清零到 master-new) + 对每个**非冲突**文件 `git checkout HEAD-old -- f` 恢复
       我们上一轮的实现 + **冲突文件保留 master 新版**(`reset --hard` 已落)
    5. 拼 `upstream_conflict_feedback` 字段:头部说明 + 每个冲突文件 60 行
       `ours_excerpt` / `theirs_excerpt`,塞进 developer 的 context
    6. developer 据此重写冲突文件,继续满足 `previous_review_feedback`
  - PR body 刷新(本 ADR 同时引入):stage 07 push 后调一次 `updatePullRequest` 重算 body,
    把"自动化校验"段的 `build_ok` 刷新成本轮真实值(可能从 false → true,即"上轮 build
    失败这轮修好了"),并加一行 `基线: 已 rebase 到 origin/<default> @ <short_sha>`
    让 reviewer 一眼看出本版基准
- 后果:
  - lib/portal-clone.js 新增 `rebaseOntoDefault({dir, owner, repo, defaultBranch})`,
    返回 `{rebased, reason, upstream_sha, conflictFiles[]}` — `reason ∈ {up-to-date,
    auto-merged, conflict}`
  - 抽 lib/portal-pr-body.js:从 stage 06 内联函数移过来(`excerpt` / `sanitizeForUpstream` /
    `testStatusLabel` / `buildPrBody`),stage 06 + 07 共用,避免 stage 07 改完代码后 PR
    body 漂移到 stage 06 当时的快照
  - stage 07 流程多一步:fetch + rebase(<2s 当 no conflict);冲突场景多一条 GH 协调
    issue 评论"🔀 上游 master 冲突自动处理 (第 N 轮)"提示提交者 / 维护者
  - developer.md `## 输入` 段新增 `upstream_conflict_feedback` 字段,明确"只针对冲突
    文件按 master 新版基础上重写,**不要**简单覆盖回老版本"
  - stage 06 第一次建 PR 不需要 rebase(刚 clone 出来就是最新 master)。本 ADR 只覆盖
    stage 07 反复迭代场景,stage 06 调用 `buildPrBody` 时 **不传** `upstream_sha`,
    PR body 不显示基线段(首次建 PR 那一刻没有意义)
  - `--force` push 保留(不切到 `--force-with-lease`):shallow clone 下 lease 检查在
    `refs/remotes/origin/<branch>` 上常 stale,导致合法的 squash push 被拒;ADR-0017
    本来就要求"PR 分支唯一权威是本 stage push 出来的内容",force 是显式承认
  - 长期 contract:任何在 master 上有可能漂移的二次 push 路径(将来若新增类似
    `/refresh-pr` 命令)都必须先 `rebaseOntoDefault`;主链路 stage 06 / geo-fix 也复用
    同一个 helper(geo-fix 当前是 build-only 路径不需要,有需要时直接 import)
- 不在范围:
  - 改 squash 模型 → 见选项 B 否决
  - rebase 后跑额外 vitest / build smoke 验证:smoke 在已有路径里跑,vitest 仅 stage 04
    跑(测试与 review 是两条独立反馈路径,ADR 不动)
  - 引入 `--force-with-lease`(shallow clone 不兼容,见上)
  - 给 reviewer 在 atomgit PR 上加"冲突自动处理"评论:已经在 GH 协调 issue 评了,
    atomgit 那侧的"💻 修改点摘要"评论里 developer 会引用冲突文件,够用了;每多一处评
    论增加 atomgit token rate budget,边际收益低
  - 把 rebase 暴露成独立 `/rebase-pr` 命令:目前只有 stage 07 一处需要,YAGNI
  - geo-fix 同步 rebase:geo-fix 当前不走 review-iteration 模型,需求出现再加
  - depth 自动加深(`--deepen`):stage 07 用的 shallow cache 已统一 depth=50,不解决
    "feature 分支与 master fork point 离得超远"的极端场景(那种 issue 应该单独
    `/retry-pr` 重新 build),本 ADR 不引入

## ADR-0031: 失败 / 被拒后的自优化回溯闭环(`/retrospect`),只动文档 + 自动提 PR + 人工合并

- 日期: 2026-06-04
- 状态: 已采纳
- 关联:
  - `.github/workflows/retrospect.yml`(新增派生链路,`/retrospect` 触发)
  - `packages/self-service/.github/agents/retrospect-analyst.md`(诊断 agent)
  - `packages/self-service/.github/agents/doc-editor.md`(受限文档编辑 agent)
  - `packages/self-service/scripts/retrospect.js`(主逻辑) + `scripts/diagnose-run.js`(自动诊断)
  - `packages/self-service/scripts/lib/run-evidence.js`(证据收集) + `lib/self-repo-git.js`(本仓 git)
  - `packages/self-service/scripts/lib/github-api.js`(新增 `createPullRequest` / `updatePullRequest` / `listPullRequests`)
  - `packages/self-service/scripts/lib/agent-output-parser.js`(新增 `parseRetrospect`)
  - 失败路径 hook:`self-service.yml` / `geo-fix.yml` 的 `Comment failure summary` 后
  - 延续 ADR-0018(规则真理源在上游 portal 文档,不在流水线里硬编码)
- 上下文: 流水线有两个反馈信号,但都不让系统变聪明 ——
  (1) **agent 改不成功**:失败 → `failed` label + 失败评论;恢复靠人工 `/retry-<stage>` 用**同样的
  prompt** 重跑,无记忆。
  (2) **维护者觉得改的有问题**:`/incorporate-review`(stage 07)把评审喂给 developer 做**窄改**,
  只修这一个 PR,流水线本身不进步。
  ADR-0018 早已确立"怎么改某 portal 的真理源是它自己的 `AGENTS.md` / `rules/*.md`(+ 跨仓 skill),
  agent 反复踩坑时正确修复是把规则写进上游文档"。缺的是一个把"这次为什么失败 / 被拒"自动沉淀回
  文档的闭环。
- 选项:
  - A. 全自动:失败即自动诊断 + 自动改文档 + 自动合并
    - 缺点:每次失败都烧 LLM、对一次性抖动也提 PR、绕过 review 风险高
  - B. 纯手动:只加 `/retrospect` 命令
    - 缺点:维护者得记得用;失败现场没有引导
  - C. **手动命令 + 自动诊断建议**:失败/incorporate-review 后自动追加一条**只诊断不改**的根因评论
    (引导是否 `/retry` vs `/retrospect`);`/retrospect` 才真正回溯并**自动提 PR**(人工合并)
  - 落地范围:只动文档(`*.md`)两类目标 —— 本仓 agent 提示词/skill(GitHub PR)、portal 的
    `AGENTS.md`/`rules`(AtomGit PR);**不动**脚本/配置/业务代码
- 决定: 选 C。
  - 分类四档(`one-off` / `workflow-prompt` / `project-doc` / `needs-human`),由 `retrospect-analyst`
    输出 `**Category**` / `**Confidence**` / `**Target Files**` marker(`parseRetrospect` 解析)
  - 仅 `workflow-prompt` / `project-doc` 且 `confidence ≥ 0.6` 才提 PR;其余只评论诊断
  - `doc-editor` 给定 `allowed_globs`(只 `*.md`);`retrospect.js` 在 commit 前对 `git diff --name-only`
    做**路径白名单校验**,任一越界 → 整体回滚改动、不提 PR、评论转人工
  - 两类 PR 都**只创建不合并**;workflow-prompt 走 `retrospect/issue-<N>` 分支强推 + GitHub PR,
    project-doc 走 `docs/agents-from-issue-<N>` 分支 + AtomGit PR(复用 portal-clone / atomgit-api)
  - 这是**唯一被授权改 `AGENTS.md` / `rules/`** 的路径(developer 在正常 stage 硬禁改这些元文件,
    见 developer.md);两者职责解耦 —— developer 改业务代码,retrospect 改规则文档,各走各的 PR
- 后果:
  - 独立 workflow,job-level `if` 守 `/retrospect` 且 startsWith 不与 `/accept` `/retry` 冲突,
    不分 `kind:self-service` / `kind:geo`(证据收集兼容两条链路,portal 由 mirror marker 反解)
  - 自动诊断 best-effort:单次 opencode、短超时、`continue-on-error`、脚本自身吞异常 exit 0,
    绝不阻塞主失败路径;`RETROSPECT_AUTO_DISABLE` var 可整体关
  - geo-fix 产物在 `geo-work/<community>-<issue>/`(布局与 self-service 的 `work/<issue>/` 不同),
    `run-evidence.js` 加 `workDirOverride`,workflow 用 glob 按 atomgit issue 号定位后经
    `RETROSPECT_WORK_DIR` 传入;找不到则按"无证据"友好退出
  - 新增 vitest 替代品:用 Node 内置 `node --test` 覆盖 `parseRetrospect`(暂不引 vitest,见 TODO #11)
- 不在范围:
  - 自动改脚本 / `stages.yml` / verdict 逻辑(那属于 `needs-human`,转人工)
  - 自动合并 PR(永远人工 review)
  - 把 `design.md` / `decisions.md` 作为**自动优化目标**(本 ADR 自身是手写沉淀)
  - 跨多次失败聚合分析 / 趋势统计(单 run 回溯优先,后续可加)

## ADR-0032: fork 仓推送模型 — accepter 账号 fork 上游 portal 仓,feature 分支推到 fork,PR 从 fork 开到上游

- 日期: 2026-06-09
- 状态: 已采纳
- 关联:
  - `packages/self-service/scripts/lib/portal-clone.js`(clone + remote 管理)
  - `packages/self-service/scripts/lib/atomgit-api.js`(PR CRUD + fork CRUD + token 分发 + closeRelatedIssue 参数)
  - `packages/self-service/scripts/stages/06-push-pr.js`(push 目标改 fork remote)
  - `packages/self-service/scripts/mirror-accepted-issues.js`(dispatch 时传 acceptedBy + accepter token + 自愈 redispatch 携带 accepted_by)
  - `packages/self-service/scripts/resolve-portal.js`(3 层 accepted_by 恢复: dispatch payload → state.json → GH 来源评论)
  - `packages/geo-fix/scripts/lib/geo-runner.js`(clone + push)
  - `packages/geo-fix/scripts/lib/atomgit-api.js`(同上)
  - `packages/geo-fix/scripts/stages/01-parse.js`(写入 accepted_by 到 geo state.json)
  - `.github/workflows/geo-fix.yml`(workflow_dispatch accepted_by 输入 + state.json 恢复修复)
  - GitHub Secret `ATOMGIT_USER_TOKENS`(JSON `{atomgit_id: token}` 映射)
  - 取代 ADR-0020 单 token 模型的"直接推上游"子项
  - 延续 ADR-0024(`/accept` 命令路由 + accept_users 白名单,acceptedBy 已在 dispatch payload 里)
  - 廍续 ADR-0029(评论归属 ROBOT_TOKEN,与 push/PR 的 accepter token 分离)
  - 廍续 ADR-0030(rebase 冲突处理,remote 从 origin→upstream)
- 上下文: 当前推送模型是 **直接在上游 portal 仓库创建 feature 分支并 force-push**(ADR-0020)。
  工作流用 ATOMGIT_TOKEN(admin 权限)直接往 `openeuler/openEuler-portal` 等 upstream 仓推
  `feature/issue-42` 分支,再从该分支开 PR 到 master。在纳管自己的测试仓(gzbang/vue-test)时
  这没问题,但在开源社区真实场景下有根本性障碍:
  (1) **上游仓库写权限不可假设**:openEuler/openGauss 等社区仓库的 push 权限由社区 PMC 控制,
  admin token 并非对所有纳管仓库都有写权限。当前"一个 admin token 打所有仓库"的前提
  (ADR-0020)在扩展新社区时会断裂 — 新社区不一定会给 admin 账号 push 权限。
  (2) **分支污染**:每次 /accept 都在上游仓库留一个 `feature/issue-N` 分支,PR 合并后分支残留在
  remote(AtomGit 没有"合并后自动删分支"的设置),长期累积几十个僵尸分支,维护者清理成本高。
  (3) **不符合开源社区惯例**:在 GitHub/AtomGit 等平台,社区贡献者标准做法是 **fork → 改 → PR**,
  直接在上游建分支是 maintainer 权限行为。用 maintainer 权限做自动化贡献,与"社区贡献应走
  fork 模型"的文化不符,也给社区审核带来困惑("为什么有个 bot 在我们仓库建分支?")。
  (4) **归属混乱**:当前 commit author 是 w-robot(GIT_AUTHOR_NAME),PR 提交者是 admin token 对应账号,
  评论回评又是另一套 token(ADR-0029 ROBOT_TOKEN)。审核者无法区分"这个 PR 到底代表谁的意图",
  PR timeline 上三个不同账号轮流出现,归属链断裂。
  (5) **close_related_issue 替代 /close**(已完成):已改为 `close_related_issue: true`,
  AtomGit 平台在 PR merge 时自动关关联 issue。fork→上游 的 PR 同样生效,不影响 fork 方案。
- 选项:
  - A. 维持现状 — 继续直接推上游(零改动,但权限问题随新社区纳管必暴露)
  - B. 统一 robot fork — w-robot fork 每个上游 portal 仓,feature 分支推到 w-robot 的 fork,
    PR 从 fork 开到上游(解决权限和分支污染,但归属仍然是 w-robot,审核者看不出"谁触发的")
  - C. **accepter 即提交者** — `/accept` 评论者的账号 fork 上游仓,用该账号的 token
    push + 创建 PR,commit author 也对齐该账号。PR timeline 全链归属统一:谁 accept,
    整条链路就由谁代表;不同 accepter 在同一上游仓的 fork 各自独立,互不干扰
- 决定: 选 C。
  - **Token 分发机制**:
    - 新增 GitHub Secret `ATOMGIT_USER_TOKENS`,值为 JSON 对象 `{atomgit_id: token}`,
      例如 `{"gzbang": "ghp_xxx", "persimmonzzz": "ghp_yyy"}`
    - `mirror-accepted-issues.js` 在 dispatch payload 中已传 `acceptedBy`(ADR-0024);
      新增:从 `ATOMGIT_USER_TOKENS` 解析出 accepter 的 token,作为
      `ATOMGIT_ACCEPTER_TOKEN` env 传入 pipeline workflow
    - Pipeline 各 stage 用 `ATOMGIT_ACCEPTER_TOKEN` 做 fork/push/PR 操作;
      `ATOMGIT_TOKEN` 仅用于读取上游 issue/PR 列表 + 评论(ADR-0029 ROBOT_TOKEN 评论归属不变)
    - accepter 不在 `ATOMGIT_USER_TOKENS` 映射中 → 流程报错,评论提示"未配置 accepter token,
      请联系管理员"
  - **Fork 命名约定**:
    - fork 仓库名 = 上游仓库名 + `-workflow` 后缀
      (例如 openEuler-portal → gzbang/openEuler-portal-workflow;
      website → gzbang/website-workflow)
    - 后缀避免与 accepter 可能已有的同名个人 fork 冲突
  - **Fork 管理**(`atomgit-api.js` 新增 `ensureFork`):
    - `POST /repos/<owner>/<repo>/forks` 创建 fork,`name` 参数指定 `<repo>-workflow`
    - `GET /repos/<accepter>/<repo>-workflow` 检查 fork 是否已存在(跳过创建)
    - fork 创建后轮询就绪(最长 60s)
    - fork 是持久资源,合入后不删(下次同一 accepter + 同一 portal 直接复用)
    - 同一上游仓可能存在多个 accepter 的 fork(如 gzbang/openEuler-portal-workflow +
      persimmonzzz/openEuler-portal-workflow),各自独立,互不干扰
  - **Clone 模型调整**(`portal-clone.js`):
    - remote 命名:upstream → 上游 base 仓(fetch/PR base);fork → accepter 的 fork 仓(推送目标)
    - `prepareWorkingCopy`:
      1. 确保 fork 存在(`ensureFork`,用 accepter token)
      2. clone from fork(带 upstream remote)
      3. `git fetch upstream <default>` + `git checkout -B feature/issue-N upstream/<default>`
        (基于最新上游,而非 fork 的可能过时的 default branch)
    - 缓存刷新:`refreshCache` 改为 fetch from upstream,保证缓存基线始终跟上游同步
    - self-hosted runner 缓存(ADR-0002)需按 `<accepter>/<repo>-workflow` 分目录,
      不同 accepter 的缓存互不干扰
  - **Push 模型调整**(`06-push-pr.js` + `portal-clone.js pushToRemote`):
    - `pushToRemote` push 目标从 `origin HEAD:refs/heads/<branch>` 改为
      `fork HEAD:refs/heads/<branch>`
    - force-push 语义不变(`--force`,ADR-0017 squash 模型保留)
    - URL 内联 token 改为 `ATOMGIT_ACCEPTER_TOKEN`(而非 `ATOMGIT_TOKEN`);
      `stripTokenFromRemote` 分别 strip fork + upstream 两个 remote
  - **Commit author 对齐**:
    - `GIT_AUTHOR_NAME/EMAIL` 不再使用固定的 w-robot(ADR-0020 改);
      改为从 `ATOMGIT_USER_TOKENS` 映射中推导 accepter 的 atomgit 账号名,
      或从 mirror dispatch payload 的 `acceptedBy` 直接取
    - 同一 accepter 的所有 PR:commit author、PR 提交者、评论者(if ROBOT_TOKEN = accepter token)
      三者对齐,审核者一眼看出"这条链路由谁负责"
  - **PR 创建调整**(`atomgit-api.js createPullRequest`):
    - `head` 参数从 `feature/issue-N` 改为 `<accepter>:feature/issue-N`
      (AtomGit API v5 跨 fork PR 的 head 格式为 `<forkOwner>:<branchRef>`)
    - `owner/repo`(PR 目标)仍为上游仓(openeuler/openEuler-portal 等)
    - `close_related_issue: true` 保留(fork→上游的 PR merge 同样自动关关联 issue)
    - `issue` 字段(关联上游 issue 号)保留
    - PR 创建用的 token 改为 `ATOMGIT_ACCEPTER_TOKEN`
  - **Rebase 调整**(`portal-clone.js rebaseOntoDefault`,ADR-0030):
    - `git fetch origin <default>` 改为 `git fetch upstream <default>`
    - 其余 rebase 逻辑(冲突→developer 重做)不变
  - **Geo-fix 同步改动**:
    - `geo-runner.js clonePortal`: clone from fork,fetch from upstream
    - `geo-runner.js pushAndPr`: push 到 fork,PR head 改为 `<accepter>:geo/fix-...`
    - `geo-fix/scripts/lib/atomgit-api.js`: 同 self-service,新增 `ensureFork`
  - **评论归属(ADR-0029 不变)**:
    - 回评 atomgit 上游 issue/PR 的评论仍走 ROBOT_TOKEN(w-robot),
      与 accepter 的 push/PR token 分离;评论是通知性质,不需要归属对齐到 accepter
  - **预览部署不受影响**:
    - preview-deploy 通过 `refs/pull/N/head` 从上游仓 fetch,
      fork 模型下 PR 在上游仓可见,不需要改
- 后果:
  - **归属全链统一**:谁 `/accept`,整条链路(commit/PR/timeline)就由谁代表,
    审核者一眼看出 PR 来源;不同 accepter 的 PR 各自独立,不会混淆
  - **权限最小化**:accepter 只需自己 fork 仓的 push 权限(自己的 fork 自然有写权限),
    不再需要上游仓库的任何写权限;`ATOMGIT_TOKEN` 可降级为只读(fetch + 评论)
  - **分支污染消除**:feature 分支只在 accepter 的 fork 仓,上游仓库不再累积僵尸分支
  - **符合开源惯例**:PR 从个人 fork 开到上游,社区审核者看到的是标准社区贡献流程
  - **Token 管理**:一个 Secret(`ATOMGIT_USER_TOKENS`)存所有 accepter 的 token,
    新增 accepter 只需在 Secret JSON 里加一条 key-value;portals.yml 的 `accept_users`
    白名单(ADR-0021/0024)与 `ATOMGIT_USER_TOKENS` 的 key 集合应保持一致 —
    白名单允许的 accepter 必须在 token 映射中有对应 token,否则流程报错
  - **改动量**:核心改动在 `portal-clone.js`(remote + token 分发)、`atomgit-api.js`(fork CRUD +
    PR head 格式 + accepter token client)、`06-push-pr.js`(push 目标);
    `mirror-accepted-issues.js` 需改(dispatch payload 增加 accepter token);
    geo-fix 同步但逻辑一致;`poll-pr-status.js` 不需改(仍从上游仓查 PR 状态)
  - **长期 contract**:
    - `ATOMGIT_USER_TOKENS` 是唯一存放 accepter token 的位置,
      格式 `{atomgit_id: token}`,key 必须与 `accept_users` 白名单一致
    - fork 仓库名约定:`<repo>-workflow`,不可更改(改了等于重建所有 fork)
    - remote 名称约定:upstream(fetch/PR base) vs fork(推送),所有新脚本必须遵守
    - `createPullRequest` head 格式约定:`<accepter>:<branchRef>`,不再是裸 `<branchRef>`
    - `GIT_AUTHOR_NAME/EMAIL` 从 accepter 推导,不再固定 w-robot;
      但 AtomGit server 要求 author email 是注册账号(ADR-0020 的 author 验证规则不变),
      accepter 必须是 AtomGit 注册账号,否则 push 报 "not allowed to push code"
  - **风险**:
    - accepter 未配置 token → 流程报错 → 需管理员更新 `ATOMGIT_USER_TOKENS` Secret;
      可在 mirror 阶段预检:`acceptedBy` 在白名单但不在 token 映射中 → 评论提示,不触发 pipeline
    - AtomGit fork API 可能不支持自定义 fork 名(`name` 参数);
      如不支持 → fork 名为原仓库名,可能与 accepter 已有 fork 冲突 → 需验证 API
    - 同一上游仓多个 accepter 各有 fork → fork 仓数量 = portal 数 × accepter 数,
      需定期清理不再活跃的 accepter fork(可选,不急)
    - 首次 fork 延迟:~30s,后续直接复用
- 不在范围:
  - fork 分支自动清理(合入后定期删 fork 上的 feature 分支,可后续加)
  - fork default_branch 自动同步(可选优化,不影响开发基线)
  - `ATOMGIT_USER_TOKENS` 与 `accept_users` 白名单的一致性自动校验
    (可后续在 mirror 阶段加预检,但初期手动保持一致即可)
  - AtomGit fork API `name` 参数支持的验证(需实测)
  - 从 fork 模型回退到直接推模型的开关(不建议;如某 accepter token 缺失应报错而非回退)
