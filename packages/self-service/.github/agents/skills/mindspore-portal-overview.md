# mindspore-portal 导读(指针文件)

你现在为 `mindspore/mindspore-portal` 仓工作。**这份文件只是入口指针** —
**真实工程规范全在 portal 仓本身**,改动前**必须**用 Read 工具读完下面列出的文件。

> 本仓上游维护者会持续更新规则;本指针文件只列文件名,**不复制内容**(避免漂移)。

## 必读(在 `portal_dir` 内,改动前一次性读完)

| 文件 | 作用 |
|---|---|
| `AGENTS.md` | 项目总览 + 技术栈 + monorepo 结构 + 各模块约束 |
| `CLAUDE.md` | Claude Code 项目指南(@rules/ 引用入口) |
| `.claude/rules/naming.md` | 路径别名、文件 / 组件 / API / 类型 / i18n 命名 |
| `.claude/rules/components.md` | Vue 组件结构、Props、Emits、Slots、SSR 安全 |
| `.claude/rules/composable.md` | composable 设计、`useXxx` 命名、自动 import |
| `.claude/rules/typescript.md` | 类型组织、命名后缀、严格模式 |
| `.claude/rules/api.md` | `shared/axios` 封装、API 模块组织 |
| `.claude/rules/state.md` | Pinia + `useState` 选用 |
| `.claude/rules/styling.md` | CSS 变量(`--o-*`)、`respond-to` 断点 mixin、SCSS、主题切换 |
| `.claude/rules/nuxt.md` | Nuxt 3 配置、SSR/SSG、路由、middleware |
| `.claude/rules/coding.md` | 通用编码规范 |
| `.claude/rules/git.md` | Commit 信息格式 |

## 框架与关键路径(快速定位用)

- **框架**:Nuxt 3 + Vue 3 Composition API(SSR / SSG 默认开启)
- **pnpm monorepo** — 业务代码主仓 `packages/website/`(99% 改动落在这里)
- **业务关键目录**(全部在 `packages/website/` 下,详见 AGENTS.md):
  - `pages/` / `components/` / `composables/` / `layouts/` / `stores/`
  - `api/` — 接口请求(`api-[模块].ts`)
  - `@types/` — TS 类型(`type-[模块].ts`)
  - `locales/` — i18n(vue-i18n)
  - `content/` — `@nuxt/content` Markdown
  - `assets/style/` — SCSS(`mixin/screen.scss` 已在 `nuxt.config.ts` 全局注入,**不要**组件内 `@use`)
- **HTTP 请求**:走 `shared/axios` 封装实例,**不要**自己 `import axios from 'axios'` 造实例

## 涉及特定改动时加扫(在 `portal_dir/.claude/skills/` 下)

- SEO / GEO 配置(`tdks/` / `jsonlds/`):`.claude/skills/geo/SKILL.md`

> mindspore 上游 skill 比 openEuler 少 —— 出现新 skill 时这一节同步扩展。

## 构建 / lint(stage 脚本会跑,你不用手动跑)

- build:`pnpm build`(根目录,内部跑 `pnpm --filter website build`)
- dev:`pnpm dev`
- lint:`pnpm lint`(ESLint + Prettier)
- 用 **pnpm**,不要 npm / yarn

## 红线复述(更详细见 rules/)

- 改 i18n 文案必须 zh + en 同步,并在 `plugins/i18n.ts` 注册新模块
- 颜色 / 间距 / 圆角 / 阴影 → 用 `--o-*` CSS 变量(`rules/styling.md`),**禁止硬编码**
- 响应式 → `@include respond-to('phone'|'<=pad'|'laptop'|'>laptop')`(`rules/styling.md`),**禁止硬编码** `@media (max-width: ...)`
- SSR 安全:`window` / `document` / `localStorage` / `navigator` 只能在 `onMounted` / `import.meta.client` / `<ClientOnly>` 守护下访问
- HTTP 走 `shared/axios`,不自建 axios 实例
- `.github/` / `nuxt.config.ts` 顶层 / `package.json#dependencies` 不要乱改(除非需求明确)
