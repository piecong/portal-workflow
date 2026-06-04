---
name: portal-agents-doc
description: 为开源社区官网前端仓(portal)创建或整改面向 AI 编码工具的文档,产出统一格式的根 AGENTS.md + 根 rules/。当用户要"完善/新建/整改某 portal 的 AGENTS 文档/AI 文档/agent 指南","让 agent 读得懂这个仓","给 openEuler/openGauss/openUBMC/UnifiedBus/hifloat/mindspore 等官网仓补 AGENTS.md",或要保持多个 portal 的 agent 文档格式一致时使用。这些仓由 portal-workflow 自动化流水线驱动,AGENTS.md 是流水线 agent 读取工程规范的唯一入口。
---

# Portal AGENTS 文档生成指南

为开源社区官网前端仓产出**工具无关、格式统一**的 AI 文档。目标读者是 AI 编码工具
(Claude Code / OpenCode / Cursor / Codex / Trae)以及 portal-workflow 流水线里的
architect / developer / code-reviewer 等 agent —— 它们进仓后**第一步就 Read 根 `AGENTS.md`**,
据此找到 `rules/` 细则并实现需求。文档写错 = agent 盲飞或踩坑。

> **谁在用这份 skill**(两类消费者,规则一致):
> 1. **人**(维护者在 Claude Code 里手动整改某 portal 的文档)
> 2. **portal-workflow 的回溯闭环**(`/retrospect` 的 `doc-editor` agent,在 `project-doc` 分类下
>    新建 / 补一条 portal 的 `AGENTS.md` / `rules/*.md` 规则 —— 见 ADR-0031)。
>    doc-editor 多数是**增量修订**(给已有文档补一条规则),见下方「增量修订」节。

## 核心原则(不可妥协)

1. **单一入口 = 根 `AGENTS.md`**,遵循 [agents.md](https://agents.md) 开放标准。所有 AI 工具都读它。
2. **不放 `CLAUDE.md`** —— 新版 Claude Code 自动回退读 AGENTS.md;多一个文件就多一处漂移源。
3. **细则放工具无关的根 `rules/`**(不是 `.claude/rules/` —— `.claude/` 是 Claude 私有命名空间;
   规则是通用知识,放中立目录任何工具都能 Read)。
4. **用普通相对 markdown 链接索引 `rules/*.md`**,**禁止**用 Claude 专有的 `@rules/xxx` eager-import
   语法(其它工具不认,且会强制全量加载)。
5. **AGENTS.md 写实,不臆造** —— 技术栈、UI 库、目录、i18n、SEO/GEO 机制必须**逐项进仓核实**后照实写。
   绝不照抄另一个 portal 的假设(踩过的坑:把 UI 库统一写成 opendesign,但 hifloat 用 shadcn)。
6. **`rules/` 文件名不带数字前缀**(`naming.md` 而非 `01-naming.md`),减少顺序维护负担。
7. **术语用"AI 编码工具 / AI 工具"**,不用"AI 助手"。

## 动手前:进仓核实(强制)

写任何内容前,先用这些命令摸清**真实**情况,不要猜:

```bash
# 框架 / UI 库 / 包管理 / 脚本
node -e "const p=require('./package.json'); console.log(JSON.stringify({deps:p.dependencies,scripts:p.scripts},null,2))"
cat pnpm-workspace.yaml 2>/dev/null            # monorepo? 业务代码在 packages/website/ 还是 app/?
# 目录结构(找业务根)
ls app/.vitepress/src* packages/website app 2>/dev/null
# i18n / 内容
find . -maxdepth 4 -type d \( -iname locales -o -iname i18n -o -iname content \) -not -path '*/node_modules/*'
# SEO / GEO 机制(关键,各仓不同)
find . -maxdepth 4 \( -name .geo -o -iname 'seo-manifest' -o -iname 'sitemap*' -o -iname '*tdk*' -o -iname '*jsonld*' -o -iname 'llms*' -o -name 'set-tdk*' \) -not -path '*/node_modules/*' -not -path '*/.nuxt/*' -not -path '*/.output/*'
```

判定框架族,套对应样板(见 `references/`):
- **VitePress 系**(`vitepress` 依赖,`.vitepress/` 目录)→ 参考 openEuler-portal / openGauss-website
- **Nuxt 系**(`nuxt` 依赖)→ 参考 mindspore-portal(分页 `.geo`)/ UnifiedBus(单文件 tdks)/ hifloat(Nuxt4 + shadcn)

## 增量修订(单条规则)—— 回溯闭环最常见场景

当仓里**已有** `AGENTS.md` / `rules/`,只是缺 / 错某一条规则(例:某次 developer 硬编码色值被
维护者打回,根因是 `rules/styling.md` 没写颜色 token 约定),**不要重写整篇**,做最小修订:

1. **先定位最贴切的落点**:Read 现有 `AGENTS.md` 规范索引 → 找到对应领域的 `rules/<topic>.md`
   (颜色→`styling.md`、命名→`naming.md`、组件→`components.md`、i18n→对应节)。
2. **只追加 / 订正那一条**,语气、缩进、列表风格与既有条目对齐;附一句 **"为什么 / 踩过的坑"**
   (让后来的 agent 理解约束动机,不是干巴巴一句禁令)。
3. **确无合适落点**才新建 `rules/<topic>.md`,并在 `AGENTS.md` 规范索引表加一行相对链接。
4. **diff 越小越好**:不顺手重排无关段落、不改示例之外的代码块。改完 Read 复核。

> 新建整套文档(仓里**没有** AGENTS.md)才走下面的「产出物」全量骨架;已有文档一律走增量。

## 产出物

### 1. 根 `AGENTS.md`(必做)

固定章节骨架(顺序固定,内容按仓填实)。完整模板见
[references/agents-template.md](references/agents-template.md):

1. **顶部声明**:本文件是所有 AI 编码工具的唯一入口 + agents.md 标准 + rules/ 工具无关
2. **§1 项目速览**:一句话定位 + 现网地址 + **技术栈表**(框架 / 语言 / 包管理 / **UI 库** / 状态 /
   i18n / HTTP / 内容 / 样式 / 测试) + **常用命令表**(dev / build 或 generate / lint / test)
3. **§2 目录结构**:树状图(标"99% 改动落这里"的业务根)+ 路径别名表(若有)
4. **§3 SEO / GEO 机制**:**照实写本仓机制**(见下"SEO 形态对照"),并注明
   "GEO/SEO 优化由 portal-workflow geo-fix 链路负责,日常默认不动"
5. **§4 代码规范**:相对链接索引 `rules/*.md` 表 + **红线清单(内联 ~8 条)**,挑本仓最高频踩坑
6. **§5 提交前检查**:lint / build|generate / 双语 / 无 console / commit 格式 checklist

### 2. 根 `rules/`(已有则对齐,没有则按族补齐)

细则文件。**优先复用同族成熟 portal 的 rules/ 作为模板**再按仓裁剪,不要从零写:
- Nuxt 系模板:mindspore-portal `rules/`(10 件:coding/naming/components/typescript/api/state/styling/composable/nuxt/git)
- VitePress 系模板:openEuler-portal `rules/`(6 件:naming/components/typescript/api-and-state/styling/git)

迁移既有 `.claude/rules/` → 根 `rules/`:`git mv .claude/rules rules`,删 `CLAUDE.md`,
把 AGENTS.md 里的路径/`@import` 改成相对链接索引。

## SEO / GEO 形态对照(最易写错,务必核实后照实写)

| 形态 | 数据源 | 注入方式 | 代表 portal |
|---|---|---|---|
| 分页 JSON(VitePress) | `.geo/{tdks,jsonld}/{locale}/{path}/index.json` | `transformPageData` 钩子 | openEuler |
| 单文件字典(VitePress) | `app/.vitepress/tdks/{zh,en}.ts` | `transformPageData` 钩子 | openGauss |
| 分页 JSON(Nuxt) | `.geo/{tdk,jsonld}/<route>/index.json` | `modules/seo-manifest` prerender | mindspore |
| 单文件字典(Nuxt) | `tdks/index.ts` + `json-ld/index.ts` | `middleware/set-tdk.global.ts` | UnifiedBus |
| 页面级 | `useSeoMeta` / `useHead` + `nuxt-llms`(llms.txt) | 页面内 | openUBMC / hifloat |

仓里没有任何集中机制 → **如实写"当前走页面级 useSeoMeta,尚未引入 .geo",并注明 geo-fix 链路会按
mindspore 约定引入** —— 不要凭空造一个 `.geo/` 目录写进文档。

## 完成后自检

逐项核对(参考 [references/review-checklist.md](references/review-checklist.md)):

```bash
# 结构:有根 AGENTS.md + 根 rules/,无 CLAUDE.md
ls AGENTS.md rules/ ; [ -f CLAUDE.md ] && echo "⚠ 删掉 CLAUDE.md"
# 禁用 Claude 私有 import 语法
grep -n '@rules/' AGENTS.md && echo "⚠ 改成相对链接" || echo "✓"
# 链接有效:AGENTS.md 引用的 rules/*.md 都存在
for r in $(grep -oE 'rules/[a-z-]+\.md' AGENTS.md | sort -u); do [ -f "$r" ] || echo "✗ 缺 $r"; done
# 文档里提到的实现文件/目录真实存在(geo/middleware/components.json 等)
# 术语:无"AI 助手"(产品文案 .md 除外)
```

确认:技术栈表与 `package.json` 一致;UI 库写的是**本仓真实库**(别默认 opendesign);
SEO 节与仓内真实机制一致;红线挑的是本仓真会踩的坑。

## 与 portal-workflow 的契约

这些仓被 portal-workflow 流水线纳管。流水线 agent 的"上手第一步"就是
`ls portal_dir` → Read 根 `AGENTS.md` → 按链接读相关 `rules/*.md`。所以:
- AGENTS.md 的 §1 技术栈 / §3 SEO 机制 = agent 判断"这是什么仓、SEO 数据在哪"的唯一依据,**必须准**
- 新 portal 接入流水线**不需要**额外写降级 overview 文档 —— 有 AGENTS.md 即可
- **闭环**:`/retrospect` 发现某 portal 文档缺规则 → `doc-editor` 按本 skill 补一条 → 提 PR →
  维护者合并 → 后续 agent run 自动遵守。本 skill 就是这条"自优化回溯闭环"在 portal 侧的产出规范。
