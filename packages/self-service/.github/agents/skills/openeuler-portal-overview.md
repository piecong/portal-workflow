# openEuler-portal 导读(指针文件)

你现在为 `openeuler/openEuler-portal` 仓工作。**这份文件只是入口指针** —
**真实工程规范全在 portal 仓本身**,改动前**必须**用 Read 工具读完下面列出的文件。

> 本仓上游维护者会持续更新规则;本指针文件只列文件名,**不复制内容**(避免漂移)。

## 必读(在 `portal_dir` 内,改动前一次性读完)

| 文件 | 作用 |
|---|---|
| `AGENTS.md` | 项目总览 + SEO 配置规则 + 代码规范摘要 |
| `CLAUDE.md` | Claude Code 项目指南(@rules/ 引用入口) |
| `rules/01-naming.md` | 路径别名、文件 / 组件 / API / 类型 / i18n 命名 |
| `rules/02-components.md` | Vue 组件结构、Props、OpenDesign 使用、SSR 安全 |
| `rules/03-typescript.md` | 类型组织、命名后缀、Ref 标注、禁止事项 |
| `rules/04-api-and-state.md` | API 调用、Pinia 状态、loading / try-catch |
| `rules/05-styling.md` | CSS 变量、响应式 mixin、SCSS、主题切换 |
| `rules/06-git.md` | Commit 信息格式 |

## 框架与关键路径(快速定位用)

- **框架**:VitePress 1.6.x(.md 页面 + Vue 组件 + theme)
- **业务代码新版**:`app/.vitepress/src-new/`(路径别名 `~@/`,**所有新功能必须用此别名**)
- **页面 md**:`app/zh/` / `app/en/`(双语镜像)
- **SEO/GEO 配置**:`.geo/tdks/{locale}/{path}/index.json` + `.geo/jsonld/{locale}/{path}/index.json`(由 `transformPageData` 钩子在 `app/.vitepress/config.ts` 注入)
- **SCSS Token**:`var(--o-*)` 前缀(由 `@opensig/opendesign` 生成)
- **响应式 mixin**:`@include respond-to('phone'|'<=pad_v'|'<=pad'|'laptop'|'>laptop')`(已全局注入,**不要**手动 `@use`)
- **JS 响应式状态**:`const { isPhone, lePadV, gtPad } = useScreen()`

## 路径别名(命名规范来自 rules/01-naming.md)

| 别名 | 实际路径 | 用途 |
|---|---|---|
| `~@/` | `app/.vitepress/src-new/` | **新代码必用** |
| `@/` | `app/.vitepress/src/` | 旧代码;**禁止新增引用** |
| `opendesign` | `./opendesign` | 本地 OpenDesign 组件库 |

## 涉及特定改动时加扫(在 `portal_dir/.claude/skills/` 下)

| 改动类型 | Skill 目录 |
|---|---|
| 写 / 改 Vue 组件 | `.claude/skills/vue-best-practices/SKILL.md` |
| 用 / 覆盖 OpenDesign 组件 | `.claude/skills/opendesign-components/SKILL.md` |
| 单页 TDK / SEO meta | `.claude/skills/meta-tags-optimizer/` |
| 单页 JSON-LD | `.claude/skills/schema-markup-generator/` |
| 批量生成 SEO 配置 | `.claude/skills/sitemap-meta-tags-batch-generator/` / `sitemap-schema-batch-generator/` |

## 构建 / lint(stage 脚本会跑,你不用手动跑)

- build:`pnpm build`(根目录)
- lint:`pnpm lint`
- 仓大(13k+ 文件):**用 `rg`,不用 `find`**

## 红线复述(更详细见 rules/)

- 新代码用 `~@/`,**不要**用 `@/`
- `.github/` / `Dockerfile` / `package.json#dependencies` 不要改(除非需求明确)
- **不要**把 `.geo/` 目录批量改成 per-page JSON 之外的结构(踩过的坑)
- 改 i18n 文案必须 zh + en 同步
