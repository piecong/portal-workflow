# portal-workflow

**多社区官网**前端需求/缺陷自动化处理的**协调仓**(首批纳管 openEuler、MindSpore,
新增 portal 改 [`config/portals.yml`](config/portals.yml) 即可)。
任何人(产品、设计、社区、其他工程师)在 atomgit portal 仓或本仓提 issue + 维护者
`/accept`,后续 **需求分析 → 架构设计 → 设计评审 → 代码开发 → 代码评审 → 测试 →
推 AtomGit branch → 提 PR → 部署预览** 全部自动完成,提交者在 issue 评论里就能拿到
预览地址 + 验收清单。

跨平台架构:

- **协调仓** (本仓): `gzbang/portal-workflow` on **GitHub** — issue 池 + GitHub Actions 触发中枢
- **实现仓**: 每条 issue 对应**一个** portal,由 mirror marker(`<!-- mirror-of: <o>/<r>#<N> -->`)
  反查 [`config/portals.yml`](config/portals.yml) 解出来。所有 portal 都托管在 **AtomGit (atomgit.com)**;
  当前纳管的清单见下面 [纳管的 portal](#纳管的-portal)

## 目录

- [纳管的 portal](#纳管的-portal)
- [新增 portal](#新增-portal)
- [整体流程](#整体流程)
- [触发器](#触发器)
- [用法](#用法)
- [流水线 (10 步)](#流水线-10-步)
- [Agents](#agents)
- [仓库结构](#仓库结构)
- [配置 (Secrets / Variables)](#配置-secrets--variables)
- [本地调试](#本地调试)
- [范围与限制](#范围与限制)
- [架构决策 (ADR)](#架构决策-adr)

## 纳管的 portal

权威注册表在 [`config/portals.yml`](config/portals.yml)。当前清单:

| alias | display_name | atomgit 仓 | 默认分支 | 官网 |
| --- | --- | --- | --- | --- |
| `openeuler` | openEuler 社区官网 | [`gzbang/openEuler-portal`](https://atomgit.com/gzbang/openEuler-portal) | `master` | <https://www.openeuler.org/> |
| `mindspore` | 昇思 MindSpore 社区官网 | [`gzbang/mindspore-portal`](https://atomgit.com/gzbang/mindspore-portal) | `dev` | <https://www.mindspore.cn/> |

每条本仓 issue 都通过 mirror body 末尾的 `<!-- mirror-of: <atomgit_owner>/<atomgit_repo>#<N> -->`
marker 绑定到某个 portal(见 ADR-0018);workflow 跑前会有一个 `Resolve portal` step 把
portal 信息解出来,下游 10 步统一用。

## 新增 portal

1. 在 [`config/portals.yml`](config/portals.yml) 的 `portals:` 列表末尾追加一项:

   ```yaml
   - alias: <短名,小写 kebab,长期不变>
     display_name: <中文友好名>
     atomgit:
       owner: <atomgit owner>
       repo: <atomgit repo>
       default_branch: <主分支名,可能是 master / main / dev ...>
     website_url: <官网地址>
   ```

2. 在新 portal 的 atomgit 仓装 mirror webhook(同 openEuler portal 的接入方式),或维护者
   手工在 atomgit issue 上打 `auto-mirror` label / 评论 `/accept`。`mirror-issues.yml` 30 分钟
   扫一次,把新 issue 镜像到本仓并触发主链路。
3. **不需要**告诉 portal-workflow 这个 portal 的框架 / 目录结构 / 构建命令 — agent 进到 portal
   仓后自己探(看 `package.json` `scripts`、`pnpm-workspace.yaml`、`*.config.{ts,js}`)。
   若 agent 探不出来,改的是上游 portal 仓需要规范化的命名/层级,而**不是**在 portal-workflow
   这边加分支(见 ADR-0018)。

## 整体流程

```mermaid
flowchart TB
    USER[/"提交者在本仓提 issue 描述需求/缺陷"/]
    ACCEPT[/"维护者评论 /accept<br/>(唯一手动触发点)"/]

    subgraph chain["portal-self-service.yml 单 job 10 步"]
        direction TB
        S1["[1] requirement-analyst<br/>→ requirements.md"]
        S2["[2] architect<br/>+ [3] design-reviewer 循环 ≤3"]
        S3["[4] clone portal (持久缓存, ~4GB 大仓)"]
        S4["[5] developer<br/>+ [6] code-reviewer 循环 ≤3"]
        S5["[7] tester (vitest 用例 + 跑测)"]
        S6["[8] build smoke (best-effort)"]
        S7["[9] push 到 AtomGit feature/issue-N<br/>+ [10] createPullRequest"]
    end

    PREVIEW["preview-deploy.yml<br/>workflow_dispatch 手动触发 (ADR-0009 过渡期)<br/>k8s 部署 vite-dev pod<br/>https://portal-issue-N.${DOMAIN}/"]
    POLL["poll-pr-status.yml<br/>cron 4h<br/>查 AtomGit PR 合并 + close issue"]

    USER --> ACCEPT --> S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7
    S7 -- "评论 workflow_dispatch URL" --> PREVIEW
    PREVIEW -- "预览 URL 评论回 issue" --> USER
    POLL -- "PR merged → close issue<br/>评论 cleanup URL" --> S7

    classDef trigger fill:#fef3c7,stroke:#92400e
    classDef agent fill:#dbeafe,stroke:#1e40af
    class USER,ACCEPT trigger
    class S1,S2,S4,S5 agent
```

每个阶段结束后都会向 issue 评论 (审计可追溯)。任意阶段失败 → 自动打 `failed` label + 评论失败摘要,用户用 `/retry` 或 `/retry-<stage>` 续跑。

## 触发器

| 触发 | 命令/事件 | Workflow | 行为 |
| --- | --- | --- | --- |
| `issue_comment.created` | `/accept` | portal-self-service.yml | 全 10 步串联跑完 |
| `issue_comment.created` | `/retry` / `/retry-design` / `/retry-develop` / `/retry-test` / `/retry-pr` | portal-self-service.yml | 从指定 stage 续跑 |
| `repository_dispatch` (type=mirror-accepted) | 由 mirror-issues.yml 派发(见 §1B,ADR-0015) | portal-self-service.yml | 等价于在 mirror issue 上 /accept |
| `repository_dispatch` (type=preview-deploy) | 由 stage 6 自动 dispatch | preview-deploy.yml | k8s 部署预览,回评 PR + 协调 issue |
| `repository_dispatch` (type=preview-cleanup) | poll-pr-status 或手工 | preview-deploy.yml | cleanup k8s 资源 |
| `schedule` (cron 4h) + `workflow_dispatch` | - | poll-pr-status.yml | 查 AtomGit PR 状态,merged → close issue + cleanup 预览 |
| `schedule` (cron 30min) + `workflow_dispatch` | - | mirror-issues.yml | 扫 atomgit `auto-mirror` label / 状态=`进行中` / 白名单账号顶格 `/accept` 评论,镜像到本仓 + dispatch `mirror-accepted`(见 §1B) |

## 用法

### 0. 一次性配置

在本仓 (GitHub) 配置 Secrets / Variables:

| 名称 | 类型 | 必填 | 用途 |
| --- | --- | --- | --- |
| `GITHUB_TOKEN` | 内置 secret | - | 本仓 issue / label,GHA 自动注入 |
| `ATOMGIT_TOKEN` | repo secret | ✅ | AtomGit token:clone / push / 建 PR / 评论 / mirror 扫 issue,所有 portal 共用一个(单 token 模型,ADR-0020) |
| `PREVIEW_KUBECONFIG_B64` | repo secret | ✅ | k8s 预览部署(base64 编码 kubeconfig) |
| `PREVIEW_CLONE_TOKEN` | repo secret | - | pod 内 clone portal 用,留空则复用 ATOMGIT_TOKEN |
| `AI_MODEL` | repo variable | - | opencode model,默认 `alibaba-cn/glm-5.1` |
| `AI_AGENT` | repo variable | - | opencode agent,默认 `build` |
| `AI_EXTRA_ARGS` | repo variable | - | 默认 `--dangerously-skip-permissions`(CI 必需) |
| `GIT_AUTHOR_NAME` | repo variable | ✅ | commit author 名;必须是 atomgit 平台任一注册账号的用户名(推荐机器人账号如 `w-robot`,不要求等于 `ATOMGIT_TOKEN` 所属账号) |
| `GIT_AUTHOR_EMAIL` | repo variable | ✅ | commit author 邮箱;必须是 atomgit 平台**已注册账号**的邮箱,否则服务端 hook 会 reject(报错伪装成 "not allowed to push code",别被误导成 token 权限) |
| `PREVIEW_DOMAIN` | repo variable | - | 预览域名,默认 `ai.test.osinfra.cn` |
| `MIRROR_LABEL` | repo variable | - | atomgit "已接纳" label 名,默认 `auto-mirror`(mirror-issues.yml 用) |
| `MIRROR_IN_PROGRESS_STATE` | repo variable | - | atomgit `issue_state` 等价于"已接纳"的取值,默认 `进行中` |

> portal 的 owner / repo / 默认分支**不再用** repo variable 注入,统一从
> [`config/portals.yml`](config/portals.yml) 读;每条本仓 issue 跑主链路前的
> `Resolve portal` step 根据 mirror marker 解出对应 portal。

self-hosted runner (`portal-ci-x86`) 需要预装:

- node 20+ + pnpm
- opencode CLI (sample: `which opencode` 能找到)
- git + kubectl + curl + jq

### 1. 提需求

在本仓 (GitHub) 提 issue,标题 + 正文写清楚:

- 要改什么页面 / 文案 / 配置
- 验收标准 (改完后应该看到什么)
- 截图 / 参考链接 (可选)

例如:
> **Title**: 首页 hero 区文案改成 "拥抱开源,共筑未来"
> **Body**:
> 现在文案是 "...",希望改成 "..."。
> 验收:打开 portal 官网首屏(例如 <https://www.openeuler.org/zh/>)看到新文案。

### 1B. 也可以从 atomgit issue 触发(推荐给非工程师)

真实用户(产品、社区、其他工程师)往往直接在某个 portal 的 atomgit 仓提 issue,不需要切到
GitHub。维护者评估后,在 atomgit 那条 issue 上做以下**任一**动作即可接纳:

- 给 issue 打 label **`auto-mirror`**(推荐,显眼;label 只能 maintainer 打)
- 把 issue 状态改成 **`进行中`**(`MIRROR_IN_PROGRESS_STATE` 可覆盖)
- 由 [`config/portals.yml`](config/portals.yml) 中 `accept_users` 白名单内的 atomgit 账号在
  issue 评论顶格 **`/accept`**(默认仅 `gzbang`)。白名单外的 `/accept` 评论一律忽略,
  避免任意访客触发主链路;留空数组则完全禁用 `/accept` 评论路径

`mirror-issues.yml` 每 30 分钟跑一次(急用可在 GitHub 仓 Actions 页手动跑),会:

1. 遍历 [`config/portals.yml`](config/portals.yml) 里**每个**纳管 portal,扫 atomgit 上所有
   open issue,按上面三种接纳信号筛出 mirror 候选
2. 在本仓自动建一个 `[mirror] <原标题>` 的 issue(带 `mirror:atomgit` label + `<!-- mirror-of: <atomgit_owner>/<atomgit_repo>#<N> -->` 去重 + portal 绑定 marker)
3. 用 `repository_dispatch`(`type=mirror-accepted`,payload 带 `issue_number`)触发 portal-self-service.yml 主链路,等价于一条 `/accept` 评论
   - 不用 `/accept` 评论是因为 workflow 用内置 `GITHUB_TOKEN` 发的评论不会再触发其他 workflow(GitHub 平台规则,详见 ADR-0015)
4. 在 atomgit 原 issue 回评一条 mirror GitHub 链接
5. **自愈**:若本仓已有 mirror issue 但**没有任何 `stage:*` 标签 + 不是 `failed` + 创建超过 15 分钟**(说明上一轮 dispatch 没成功落地),自动补一发 `mirror-accepted` dispatch。详见 ADR-0016

提交者全程在 atomgit 体验,不需要管 GitHub 这边。详见 ADR-0014 / ADR-0015 / ADR-0016。

### 2. 接纳需求

维护者在该 issue 下评论 `/accept`,GitHub Actions 自动跑完整链路 (60min timeout):

1. 评论 ack
2. **需求分析报告** (评论)
3. **设计文档** + **评审报告** (评论,可能迭代多轮)
4. clone 对应 portal 仓(持久缓存,二次后约 10s)
5. **代码改动说明** + **code review** (评论,可能迭代多轮)
6. **测试报告** (评论)
7. Build smoke 报告 (评论)
8. **PR 链接** (评论 + AtomGit 上创建 PR)
9. 预览部署完成 → **预览地址** (评论)

### 3. Review + Merge

维护者在 PR 评论中查看预览,验收 OK 后在 AtomGit 上合并 PR。

`poll-pr-status.yml` 4 小时跑一次,检测到 PR 合并 → 关闭本仓协调 issue + 清理预览资源。

### 4. 重试

某阶段失败时 issue 会评论 `❌ 自动化流程失败,起始阶段: design`,根据失败阶段评论对应命令:

| 失败阶段 | 重试命令 |
| --- | --- |
| 需求分析 | `/accept`(重新跑) |
| 设计 | `/retry-design` |
| 代码开发 | `/retry-develop` |
| 测试 | `/retry-test` |
| 推 PR | `/retry-pr` |
| 不确定 | `/retry`(让 workflow 读 state 自动判断) |

## 流水线 (10 步)

```text
[1] requirement-analyst      读 issue → /tmp/.../requirements.md → 评论
[2] architect                requirements → architecture-design.md
[3] design-reviewer 循环 ≤3  verdict=PASSED → 进 [4]
                              verdict=NEEDS_ADJUSTMENT → architect 修正
                              verdict=FAILED 或 3 轮未过 → 失败停止
[4] clone-portal             持久 cache,checkout feature/issue-N (基于 origin/<portal default_branch>)
[5] developer                改 portal 代码(在 portal working copy 里直接 Edit)
[6] code-reviewer 循环 ≤3   读 git diff origin/<default_branch>...HEAD,verdict 同 [3]
[7] tester                   补 vitest 用例 + pnpm test:unit
[8] build smoke              pnpm install + pnpm build (best-effort,失败不阻塞)
[9] push branch              git push origin feature/issue-N (force-with-lease)
[10] createPR                AtomGit createPullRequest → updatePullRequest fallback
                              dispatch preview-deploy
```

每一步都会更新 issue 的 `stage:*` label,且写 `/tmp/portal-workflow/<issue>/state.json`。两者构成"双轨"状态机:CI 决策看 label,审计 / `/retry` 用 state.json。

## Agents

| Agent | 文件 | 职责 | 评审 verdict |
| --- | --- | --- | --- |
| requirement-analyst | `.github/agents/requirement-analyst.md` | 把 issue 翻译成结构化需求文档 | - |
| architect | `.github/agents/architect.md` | 出实施设计(改哪些文件 / 怎么改) | - |
| design-reviewer | `.github/agents/design-reviewer.md` | 评设计是否覆盖需求 + 风险 | ✅ |
| developer | `.github/agents/developer.md` | 在 portal 仓改代码 | - |
| code-reviewer | `.github/agents/code-reviewer.md` | 评 git diff 是否符合设计 | ✅ |
| tester | `.github/agents/tester.md` | 补 vitest 用例 + 跑测 | - |

每个 agent 的输出末尾会有 `**Decision**: ...` 段,被 [scripts/lib/decision-log.js](scripts/lib/decision-log.js) 自动捕获并追加到 [docs/decisions.md](docs/decisions.md) ADR 编号制,可追溯。

## 仓库结构

```text
portal-workflow/
├── .github/
│   ├── workflows/
│   │   ├── portal-self-service.yml      主链路 10 步 (/accept 触发)
│   │   ├── preview-deploy.yml           k8s 预览 (repository_dispatch / workflow_dispatch)
│   │   └── poll-pr-status.yml           cron 轮询 PR 合并 + cleanup
│   ├── agents/                          6 个 agent prompt
│   └── actions/
│       ├── run-agent/                   通用 opencode 调用器
│       ├── clone-portal/                持久缓存 clone openEuler-portal
│       └── atomgit-pr/                  AtomGit push + createPR 封装
├── scripts/
│   ├── lib/
│   │   ├── atomgit-api.js               AtomGit REST 客户端 (移植自 geo-develop)
│   │   ├── github-api.js                GitHub REST 客户端
│   │   ├── portal-clone.js              持久缓存 clone + push + commit
│   │   ├── portals.js                   config/portals.yml 加载 + mirror marker 反查
│   │   ├── work-context.js              /tmp 工作目录 + state.json
│   │   ├── opencode-run.js              opencode 调用 + 超时 + log
│   │   ├── review-verdict.js            评审循环 + verdict marker 解析
│   │   ├── decision-log.js              ADR 追加 + Decision 抽取
│   │   ├── stage-common.js              stage 脚本通用工具
│   │   ├── kubectl.js                   k8s 子进程 (移植自 openEuler-portal-mirror)
│   │   ├── render.js                    ${...} 模板渲染
│   │   ├── run-agent-cli.js             opencode CLI 包装 (给 action 用)
│   │   └── atomgit-pr-cli.mjs           push + PR CLI 包装
│   ├── stages/
│   │   ├── 01-analyze-requirement.js
│   │   ├── 02-design-architecture.js   (含 review loop)
│   │   ├── 03-implement-feature.js     (含 code-review loop)
│   │   ├── 04-test.js
│   │   ├── 05-build-smoke.js
│   │   └── 06-push-pr.js
│   ├── preview-deploy.js               k8s 部署 (deploy/cleanup/status)
│   ├── poll-pr-status.js               cron: 查 PR + cleanup + close issue
│   ├── resolve-portal.js               workflow step: mirror marker → portals.yml → $GITHUB_OUTPUT/ENV
│   ├── mirror-accepted-issues.js       cron: 多 portal 循环,扫 atomgit 镜像到本仓
│   └── templates/
│       └── vite-dev.yaml                k8s manifest 模板 (从参考项目移植 + AtomGit 适配)
├── config/
│   └── portals.yml                      纳管 portal 注册表(权威唯一)
├── docs/
│   ├── decisions.md                     ADR 编号制
│   └── sessions/                        会话日志 (gitignored)
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

## 配置 (Secrets / Variables)

见上面 [用法 → 一次性配置](#0-一次性配置) 章节的表。

## 本地调试

```bash
pnpm install
export GITHUB_TOKEN=$(grep '^GITHUB_TOKEN' .env | sed 's/.*=[[:space:]]*//' | tr -d ' \r\n')
export ATOMGIT_TOKEN=$(grep '^ATOMGIT_TOKEN' .env | sed 's/.*=[[:space:]]*//' | tr -d ' \r\n')

# 跑某个 stage(需要先有上一阶段的产物 /tmp/portal-workflow/<N>/...)
ISSUE_NUMBER=42 GITHUB_REPOSITORY=gzbang/portal-workflow \
  node scripts/stages/01-analyze-requirement.js

# 单独调用 atomgit-api(以 openEuler portal 为例,换其他 portal 改 owner/repo)
node --input-type=module -e "
import { getRepo } from './scripts/lib/atomgit-api.js';
const r = await getRepo({ owner: 'gzbang', repo: 'openEuler-portal' });
console.log(r.full_name, 'default=', r.default_branch);
"

# 检查 portals.yml 解析 + mirror marker 反查
node -e "import('./scripts/lib/portals.js').then(m => {
  console.log('portals:', m.loadPortals().map(p => p.alias));
  console.log('marker:', m.findByMirrorMarker('<!-- mirror-of: gzbang/mindspore-portal#42 -->')?.alias);
})"

# 跑预览部署 (需要 KUBECONFIG)
KUBECONFIG=~/.kube/config \
PREVIEW_DOMAIN=preview.example.com \
node scripts/preview-deploy.js deploy --pr=123 --portal-owner=gzbang --portal-repo=openEuler-portal

# 跑 PR poll (不会真的关 issue,可以 dry-run 看 stdout)
GITHUB_REPOSITORY=gzbang/portal-workflow node scripts/poll-pr-status.js
```

## 范围与限制

- 纳管多个 portal,清单见 [`config/portals.yml`](config/portals.yml)(当前: openEuler、MindSpore)
- 不预定义 portal 框架/目录:agent 进仓后自己探(看 `package.json` scripts / `pnpm-workspace.yaml` /
  `*.config.{ts,js}`)。如果探不出来,优先看是不是上游 portal 仓的目录/scripts 命名需要规范化,
  而**不是**在 portal-workflow 这边硬编码
- 需求改动**小到中**(< 5 个文件,< 200 行 diff);大改动建议人工介入
- agent 不会改 `.github/`, `Dockerfile`, CI 配置 (硬约束)
- 当前不接 webhook,AtomGit PR 状态靠 cron 4h 轮询(滞后最多 4 小时)
- 预览部署当前**只接 openEuler**(ADR-0009 过渡期),其他 portal 暂不自动预览
- self-hosted runner `portal-ci-x86` 是单点,长时间任务并发能力有限(主链路 timeout 60 min)

## 架构决策 (ADR)

完整 ADR 在 [docs/decisions.md](docs/decisions.md)。所有架构 / 流程变更以 ADR 形式追溯,README 只描述**当前状态**,不解释"为什么"。

agent 在执行中产生的关键技术决策会被 `**Decision**: ...` 段自动捕获并追加到 ADR,issue 评论里也有对应 ADR id 回链。

## 参考

- `openEuler-portal-mirror/.github/workflows/self-edit-workflow.yml` — 需求/设计/开发 5-job 模板
- `openEuler-portal-mirror/.github/workflows/pr-deploy-preview.yml` — k8s 预览
- `geo-develop` — atomgit-api.js + review loop + ADR 模式
