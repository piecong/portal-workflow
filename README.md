# portal-workflow(monorepo)

**多社区官网**前端自动化协调仓,集成两条独立的自动化流水线,共用 mirror 入口 + portal 注册表 +
runner(`portal-ci-x86`):

| 子工作流 | 触发 issue | 包 | 详细文档 |
| --- | --- | --- | --- |
| **self-service** (6 stage) | 任何 atomgit 前端需求/缺陷 issue,镜像后跑需求 → 设计 → 开发 → 测试 → push → PR + 预览 | [`packages/self-service/`](packages/self-service/) | 见本 README 下文 |
| **geo-fix** (5 stage) | atomgit 标题以 `[GEO]` 开头的 SEO/GEO 可发现性 issue,parse → implement(开发+评审)→ built → tested(SEO 静态校验)→ push-pr | [`packages/geo-fix/`](packages/geo-fix/) | [packages/geo-fix/README.md](packages/geo-fix/README.md) |

mirror cron 30 分钟扫一次注册 portal 的 atomgit 仓,按维护者**评论命令**分流:
`/accept-geo` → `kind:geo` label + `geo-fix-requested` 事件;`/accept` → `kind:portal`
label + `mirror-accepted` 事件。命令本身是路由权威,标题前缀 `[GEO]` 仅作社区软约定不参与
代码路由;`repository_dispatch` event type 即 workflow 路由 key,无需 if gate(详见 ADR-0024)。

跨平台架构:

- **协调仓** (本仓): `gzbang/portal-workflow` on **GitHub** — issue 池 + GitHub Actions 触发中枢
- **实现仓**: 每条 issue 对应**一个** portal,由 mirror marker(`<!-- mirror-of: <o>/<r>#<N> -->`)
  反查 [`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml) 解出来。所有 portal
  都托管在 **AtomGit (atomgit.com)**;当前纳管的清单见下面 [纳管的 portal](#纳管的-portal)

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

权威注册表在 [`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml)。当前清单:

| alias | display_name | atomgit 仓 | 默认分支 | 官网 |
| --- | --- | --- | --- | --- |
| `openeuler` | openEuler 社区官网 | [`openeuler/openEuler-portal`](https://atomgit.com/openeuler/openEuler-portal) | `master` | <https://www.openeuler.org/> |
| `mindspore` | 昇思 MindSpore 社区官网 | [`mindspore/mindspore-portal`](https://atomgit.com/mindspore/mindspore-portal) | `dev` | <https://www.mindspore.cn/> |

每条本仓 issue 都通过 mirror body 末尾的 `<!-- mirror-of: <atomgit_owner>/<atomgit_repo>#<N> -->`
marker 绑定到某个 portal(见 ADR-0018);workflow 跑前会有一个 `Resolve portal` step 把
portal 信息解出来,下游 10 步统一用。

## 新增 portal

1. 在 [`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml) 的 `portals:` 列表末尾追加一项:

   ```yaml
   - alias: <短名,小写 kebab,长期不变>
     display_name: <中文友好名>
     atomgit:
       owner: <atomgit owner>
       repo: <atomgit repo>
       default_branch: <主分支名,可能是 master / main / dev ...>
     website_url: <官网地址>
   ```

2. 在 [`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml) 该 portal 的
   `accept_users` 字段把维护者的 atomgit 账号加进来。维护者在 atomgit issue 评论
   `/accept`(portal 链路)或 `/accept-geo`(GEO 链路),`mirror-issues.yml` 30 分钟扫一次,
   把新 issue 镜像到本仓并触发对应主链路。
3. **不需要**告诉 portal-workflow 这个 portal 的框架 / 目录结构 / 构建命令 — agent 进到 portal
   仓后自己探(看 `package.json` `scripts`、`pnpm-workspace.yaml`、`*.config.{ts,js}`)。
   若 agent 探不出来,改的是上游 portal 仓需要规范化的命名/层级,而**不是**在 portal-workflow
   这边加分支(见 ADR-0018)。

## 整体流程

```mermaid
flowchart TB
    USER[/"提交者在本仓提 issue 描述需求/缺陷"/]
    ACCEPT[/"维护者评论 /accept<br/>(唯一手动触发点)"/]

    subgraph chain["self-service.yml 单 job 10 步"]
        direction TB
        S1["[1] requirement-analyst<br/>→ requirements.md"]
        S2["[2] architect<br/>+ [3] design-reviewer 循环 ≤3"]
        S3["[4] clone portal (持久缓存, ~4GB 大仓)"]
        S4["[5] developer<br/>+ [6] code-reviewer 循环 ≤3"]
        S5["[7] tester (vitest 用例 + 跑测)"]
        S6["[8] build smoke (best-effort)"]
        S7["[9] push 到 AtomGit feature/issue-N<br/>+ [10] createPullRequest"]
    end

    PREVIEW["preview-deploy.yml<br/>workflow_dispatch 手动触发 (ADR-0009 过渡期)<br/>k8s 部署 vite-dev pod<br/>https://${owner}-${repo}-pr-${PR}.${DOMAIN}/"]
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
| `issue_comment.created` | `/accept` | self-service.yml | 全 10 步串联跑完 |
| `issue_comment.created` | `/retry` / `/retry-design` / `/retry-develop` / `/retry-test` / `/retry-pr` | self-service.yml | 从指定 stage 续跑 |
| `repository_dispatch` (type=mirror-accepted) | 由 mirror-issues.yml 派发(见 §1B,ADR-0015) | self-service.yml | 等价于在 mirror issue 上 /accept |
| `repository_dispatch` (type=preview-deploy) | 由 stage 6 自动 dispatch | preview-deploy.yml | k8s 部署预览,回评 PR + 协调 issue |
| `repository_dispatch` (type=preview-cleanup) | poll-pr-status 或手工 | preview-deploy.yml | cleanup k8s 资源 |
| `schedule` (cron 4h) + `workflow_dispatch` | - | poll-pr-status.yml | 查 AtomGit PR 状态,merged → close issue + cleanup 预览 |
| `schedule` (cron 30min) + `workflow_dispatch` | - | mirror-issues.yml | 扫 atomgit issue 评论,白名单账号顶格 `/accept` → dispatch `mirror-accepted`;`/accept-geo` → dispatch `geo-fix-requested`(命令本身是路由权威,见 §1B / ADR-0024) |
| `repository_dispatch` (type=geo-fix-requested) | mirror 派发(`/accept-geo` 评论) | geo-fix.yml | 跑 SEO/GEO 修复 5 stage 链路(parse → implement → built → tested → push-pr) |
| `issue_comment.created` + `kind:geo` label | `/accept-geo` / `/retry-geo` / `/retry-develop` / `/retry-build` / `/retry-test` / `/retry-pr` | geo-fix.yml | 单 issue 重跑 GEO 修复;`/retry-build` 为 geo 专属(self-service 的 build smoke 不需要),其余 retry 命令与 self-service 同名,workflow 按 `kind:geo` label 分流(详见 ADR-0026) |
| `workflow_dispatch`(不传 owner/repo) | - | geo-fix.yml | 全量兜底:扫所有 portal 的 `[GEO]` open issue(标题前缀仅作扫窗过滤,不参与路由) |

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

> portal 的 owner / repo / 默认分支**不再用** repo variable 注入,统一从
> [`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml) 读;每条本仓 issue 跑主链路前的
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
GitHub。维护者评估后,在 atomgit 那条 issue 顶格评论以下命令之一即可接纳并选择路由(详见 ADR-0024):

- **`/accept`** → 进 portal 6 stage 主链路(需求 → 设计 → 开发 → 测试 → push → PR + 预览)
- **`/accept-geo`** → 进 GEO 2 agent 链路(SEO/GEO 可发现性修复)

匹配规则:命令必须**精确单词匹配**(strip 全部空白 / 换行后等值比较),`/accept now` /
`please /accept` 等都不算。评论人 atomgit 账号必须在
[`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml) 该 portal 的 `accept_users`
白名单(默认仅 `gzbang`);白名单外评论一律忽略,避免任意访客触发主链路;
留空数组则完全禁用本 portal 的评论路径。

> atomgit 标题前缀 `[GEO]` 只是社区软约定(肉眼可见的视觉信号),**代码不据此路由**。
> 同一条 issue 走 portal 还是 geo,以维护者第一条匹配评论的命令为准。要切换路由
> 需要关闭已有 mirror 后重新评论接纳。

`mirror-issues.yml` 每 30 分钟跑一次(急用可在 GitHub 仓 Actions 页手动跑),会:

1. 遍历 [`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml) 里**每个**纳管 portal,
   扫 atomgit 上所有 open issue 的评论,按上面的命令 + 白名单筛出接纳候选
2. 在本仓自动建一个 `[mirror] <原标题>` 的 issue(带 `mirror:atomgit` label + `kind:portal` /
   `kind:geo` label + `<!-- mirror-of: <atomgit_owner>/<atomgit_repo>#<N> -->` 去重 + portal 绑定 marker)
3. **按命令派发**:
   - `/accept` → `repository_dispatch type=mirror-accepted` → **self-service.yml**
   - `/accept-geo` → `repository_dispatch type=geo-fix-requested` → **geo-fix.yml**
   - 不用回评 `/accept` 是因为 workflow 用内置 `GITHUB_TOKEN` 发的评论不会再触发其他 workflow
     (GitHub 平台规则,详见 ADR-0015)
4. 在 atomgit 原 issue 回评一条 mirror 启动通知(不暴露协调仓 URL)
5. **自愈**:若本仓已有 mirror issue 但**没有任何 `stage:*` 标签 + 不是 `failed` + 创建超过 15 分钟**
   (说明上一轮 dispatch 没成功落地),自动按 `kind:*` label 补一发对应 event_type 的 dispatch。
   详见 ADR-0016

提交者全程在 atomgit 体验,不需要管 GitHub 这边。详见 ADR-0014 / ADR-0015 / ADR-0016 / ADR-0024。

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

portal 链路 6 个 agent(`packages/self-service/.github/agents/`):

| Agent | 文件 | 职责 | 评审 verdict |
| --- | --- | --- | --- |
| requirement-analyst | `requirement-analyst.md` | 把 issue 翻译成结构化需求文档 | - |
| architect | `architect.md` | 出实施设计(改哪些文件 / 怎么改) | - |
| design-reviewer | `design-reviewer.md` | 评设计是否覆盖需求 + 风险 | ✅ |
| developer | `developer.md` | 在 portal 仓改代码 | - |
| code-reviewer | `code-reviewer.md` | 评 git diff 是否符合设计 | ✅ |
| tester | `tester.md` | 补 vitest 用例 + 跑测 | - |

GEO 链路 2 个 agent(`packages/geo-fix/.github/agents/`):

| Agent | 文件 | 职责 |
| --- | --- | --- |
| geo-developer | `geo-developer.md` | 按 questions.json 修复 SEO/GEO 可发现性问题(`geo-` 前缀为 namespace,语义对齐 self-service developer) |
| geo-code-reviewer | `geo-code-reviewer.md` | pre-push 校验 fix 是否真的命中目标 URL/问题(语义对齐 self-service code-reviewer) |

每个 agent 输出末尾的 `**Decision**: ...` 段仅在 issue 评论里展示给提交者 / reviewer 阅读,**不自动追加到 [docs/decisions.md](packages/self-service/docs/decisions.md)**(ADR-0013)。ADR 是跨需求长期生效的架构决策,由维护者人工写入。

## 仓库结构

monorepo(pnpm workspace),根目录只放 GHA workflow / actions 入口 + workspace 元数据;
真正的代码 / agent prompt / 配置都在 `packages/*/` 里(详见 ADR-0022 monorepo 合并 +
ADR-0023 workflow 命名)。

```text
portal-workflow/
├── .github/                                  GHA 入口(根级是 GHA 唯一认可的位置)
│   ├── workflows/
│   │   ├── self-service.yml           portal 6 stage 主链路 (/accept 触发)
│   │   ├── preview-deploy.yml                k8s 预览 (repository_dispatch / workflow_dispatch)
│   │   ├── poll-pr-status.yml                cron 4h 轮询 portal PR 合并 + cleanup
│   │   ├── mirror-issues.yml                 cron 30min mirror + 按 /accept|/accept-geo 评论分流
│   │   └── geo-fix.yml                       GEO 2 agent 链路 (geo-fix-requested / /accept-geo)
│   └── actions/
│       ├── setup/                            checkout + pnpm install(workflow 复用)
│       ├── run-agent/                        通用 opencode 调用器(scripts 在 packages/self-service/)
│       ├── clone-portal/                     持久缓存 clone atomgit portal 仓
│       └── atomgit-pr/                       AtomGit push + createPR 封装
├── packages/
│   ├── shared/                               跨包共享(workspace 内部 deps)
│   │   └── portal-registry/                  纳管 portal 注册表(权威唯一)
│   │       ├── portals.yml                   alias / atomgit owner+repo+branch / website_url / accept_users
│   │       ├── portals.js                    loader + mirror marker 解析(8 个 export)
│   │       └── package.json                  name=portal-registry, deps=js-yaml
│   ├── self-service/                         portal 主链路(6 stage)
│   │   ├── .github/agents/                   6 个 agent prompt (requirement / architect / ... / tester)
│   │   ├── scripts/
│   │   │   ├── lib/                          atomgit-api / github-api / portal-clone / opencode-run / stage-common ...
│   │   │   ├── stages/01..06-*.js            6 stage 脚本(含 review loop)
│   │   │   ├── preview-deploy.js             k8s 部署 (deploy/cleanup/status)
│   │   │   ├── poll-pr-status.js             cron: 查 portal PR + cleanup + close issue
│   │   │   ├── resolve-portal.js             workflow step: mirror marker → portal-registry → $GITHUB_OUTPUT
│   │   │   ├── mirror-accepted-issues.js     cron: 多 portal 循环 mirror,按评论命令分流
│   │   │   └── templates/vite-dev.yaml       k8s manifest 模板
│   │   ├── config/stages.yml                 stage enum(发评论 / 打 label / retry)单一权威
│   │   ├── docs/decisions.md                 ADR 编号制
│   │   └── package.json                      axios / dotenv / js-yaml / portal-registry(workspace)
│   └── geo-fix/                              GEO 修复链路(5 stage 状态机,parse → implement → built → tested → push-pr)
│       ├── .github/agents/                   geo-developer.md + geo-code-reviewer.md
│       ├── scripts/
│       │   ├── lib/                          atomgit-api / github-api / community-map / geo-stage-common / geo-state / geo-runner / geo-progress-board / portal-build ...
│       │   ├── stages/                       geo 5 stage 脚本(01-parse / 02-implement / 03-build / 04-test / 05-push-pr)
│       │   ├── checks/                       SEO 静态校验(tdk / schema / sitemap-inclusion / static-render / post-fix-verify)
│       │   ├── scan-geo-issues.js            列 atomgit [GEO] open issue + 过滤已处理
│       │   ├── build-fix-tasks.js            issue → fix-task 队列(含 questions.json)
│       │   ├── execute-fix-runs.js           (legacy / dry-run 兜底)旧 monolithic 修复脚本,5 stage 稳定后下一轮删
│       │   ├── comment-geo-result.js         GH mirror 结果评论 + stage 终态 label(atomgit 上游不再自动回评,见 ADR-0026)
│       │   └── poll-portal-status.js         (暂未启用)轮询 GEO PR 状态
│       ├── config/communities.yml            geo 专属(site_hosts / sitemap_url),按 alias 关联 portal-registry
│       ├── config/stages.yml                 geo 5 stage enum(id / label_zh / stage_label / retry_suffix),单一权威
│       ├── README.md
│       └── package.json                      axios / jsdom / playwright-core / yaml / portal-registry(workspace)
├── pnpm-workspace.yaml                       packages/* + packages/shared/* 声明(后者放共享包,前者不递归)
├── package.json                              workspace root(name=portal-workflow-monorepo,无 deps)
└── README.md                                 本文档
```

> GHA 只识别根级的 `.github/workflows/` 和 `.github/actions/`,所以这两个目录不能下沉到 `packages/`。
> workflow 用 `defaults.run.working-directory: packages/<pkg>/` 让所有 `run:` 步骤 CWD 落到正确的包;
> composite action 通过 `${{ github.workspace }}/packages/<pkg>/scripts/...` 拿绝对路径(`defaults`
> 不影响 `uses:`)。

## 配置 (Secrets / Variables)

见上面 [用法 → 一次性配置](#0-一次性配置) 章节的表。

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

# 跑预览部署 (需要 KUBECONFIG)
KUBECONFIG=~/.kube/config \
PREVIEW_DOMAIN=preview.example.com \
node scripts/preview-deploy.js deploy --pr=123 --portal-owner=openeuler --portal-repo=openEuler-portal

# 跑 PR poll (不会真的关 issue,可以 dry-run 看 stdout)
GITHUB_REPOSITORY=gzbang/portal-workflow node scripts/poll-pr-status.js

# === GEO 链路(packages/geo-fix/) ===
cd ../geo-fix

# scan 某 portal 的 [GEO] open issue(stdout JSON)
node scripts/scan-geo-issues.js --owner=gzbang --repo=openEuler-portal | jq .

# 单 issue dry-run(把 scan 结果 jq 到目标 issue 后串 build-fix-tasks)
node scripts/scan-geo-issues.js --owner=gzbang --repo=openEuler-portal \
  | jq '.issues |= map(select(.number == 123))' \
  | jq '.issues[0] + {community: .community}' \
  | node scripts/build-fix-tasks.js
```

## 范围与限制

- 纳管多个 portal,清单见 [`portal-registry/portals.yml`](packages/shared/portal-registry/portals.yml)(当前: openEuler、MindSpore)
- 不预定义 portal 框架/目录:agent 进仓后自己探(看 `package.json` scripts / `pnpm-workspace.yaml` /
  `*.config.{ts,js}`)。如果探不出来,优先看是不是上游 portal 仓的目录/scripts 命名需要规范化,
  而**不是**在 portal-workflow 这边硬编码
- 需求改动**小到中**(< 5 个文件,< 200 行 diff);大改动建议人工介入
- agent 不会改 `.github/`, `Dockerfile`, CI 配置 (硬约束)
- 当前不接 webhook,AtomGit PR 状态靠 cron 4h 轮询(滞后最多 4 小时)
- 预览部署当前**只接 openEuler**(ADR-0009 过渡期),其他 portal 暂不自动预览
- GEO 链路目前只跑 fix + critic + push PR,不接预览(SEO 改动通常在 robots.txt / sitemap.xml / meta
  级别,预览意义有限),PR 合并通过 portal 链路的 `poll-pr-status` 兜底关 issue
- self-hosted runner `portal-ci-x86` 是单点,长时间任务并发能力有限(portal 链路 60min / GEO 链路 60min)

## 架构决策 (ADR)

完整 ADR 在 [packages/self-service/docs/decisions.md](packages/self-service/docs/decisions.md)。
所有架构 / 流程变更以 ADR 形式追溯,README 只描述**当前状态**,不解释"为什么"。

最近相关 ADR:

- ADR-0018 多 portal 纳管 registry-driven
- ADR-0019 预览部署恢复自动派发
- ADR-0020 单 token 模型(commit author 独立配置)
- ADR-0021 /accept 评论收口(白名单 + 状态信号)
- ADR-0022 self-service + geo-fix monorepo 合并
- ADR-0023 workflow 命名约定([N·分层] 前缀)
- ADR-0024 接纳/路由模型(atomgit 评论命令驱动)
- ADR-0025 portal-registry 抽出 packages/shared/ 共享包
- ADR-0026 geo-fix 对齐 self-service 5 stage 状态机(parse → implement → built → tested → push-pr)

## 参考

- `openEuler-portal-mirror/.github/workflows/self-edit-workflow.yml` — 需求/设计/开发 5-job 模板
- `openEuler-portal-mirror/.github/workflows/pr-deploy-preview.yml` — k8s 预览
