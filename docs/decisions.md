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
- 上下文: openEuler portal 真实代码托管在 atomgit.com / gitcode.com (双域名同源),但运营人员习惯用 GitHub 的 issue + GitHub Actions 体验。需要在两个平台之间做协调。
- 选项:
  - A. 整个流程跑在 AtomGit (用 AtomGit CI/CD)
  - B. 协调仓放 GitHub (本仓),实现仓 (push/PR) 在 AtomGit,跨仓 token 桥接
  - C. 单建 webhook 服务整合
- 决定: B
- 后果:
  - 运营在 `gzbang/portal-workflow` (GitHub) 提 issue + 评论 `/accept`,全自动跑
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
- 状态: 已采纳(过渡)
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
