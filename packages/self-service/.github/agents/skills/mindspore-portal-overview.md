# mindspore-portal 导读(stop-gap)

> **本文件是 stop-gap**:mindspore-portal 上游仓暂无 `AGENTS.md` / `CLAUDE.md` / `rules/`。
> 长期目标是把同等内容推到上游 PR。**上游合入后,本文件改为 ~10 行指针。**
> 当前请把这份当作 portal 仓自带文档来读。

## 框架

- **Nuxt 3.21.6** + `@nuxt/content`(SSR / SSG 默认开启)
- **pnpm monorepo**(根 `pnpm-workspace.yaml`),四个包:
  - `packages/website/` — **业务代码主仓**(99% 改动落在这里)
  - `packages/shared/` — 跨包工具
  - `packages/tokens/` — 设计 token(`pnpm gen:token` 生成)
  - `packages/scripts/` — 构建 / 转换脚本

## 业务代码关键目录(全部在 `packages/website/` 下)

| 目录 | 用途 |
|---|---|
| `pages/` | Nuxt 文件路由(目录名 = URL 段;`index.vue` 是默认页) |
| `components/` | Vue 单文件组件 |
| `composables/` | composable(`useXxx.ts`,Nuxt 自动 import,**不用** 手写 import) |
| `layouts/` | Nuxt layout |
| `locales/{module}/{zh|en}.ts` + `locales/{module}/index.ts` | i18n 翻译,每模块一目录 |
| `plugins/i18n.ts` | i18n 注册入口(新增 locale 模块**必须**在这里加 import + 注册) |
| `tdks/{zh|en}.ts` + `tdks/index.ts` | TDK SEO 配置(**一份 TS 文件大 map**,不是 per-page 目录) |
| `jsonlds/index.ts` | JSON-LD SEO 配置(**一份 default export 大 map**,key 是路由路径) |
| `content/` | `@nuxt/content` 的 Markdown 源 |
| `@types/` | TS 类型定义(参 `@types/tdk.ts` 等) |
| `nuxt.config.ts` | Nuxt 配置入口 |

## 路径别名

| 别名 | 实际路径 | 说明 |
|---|---|---|
| `@/` | `packages/website/` | Nuxt 默认根别名(**与 openEuler 的 `@/` 含义不同,这里是新代码主路径**) |
| `~/` | 同 `@/` | Nuxt 默认,等价 |

## 构建 / dev / lint(stage 脚本会跑,你不用手动跑)

| 命令 | 作用 |
|---|---|
| `pnpm build` | 根目录,内部跑 `pnpm --filter website build`(Nuxt SSG/SSR 构建) |
| `pnpm dev` | 启动开发服务器 |
| `pnpm lint` | ESLint(改完不要自己跑,stage 脚本统一) |
| `pnpm generate` | Nuxt static generate(预渲染) |

## i18n 双语强同步

- 每个模块两个文件 `locales/{module}/zh.ts` + `locales/{module}/en.ts`,**键名一一对应**。
- 改一个键 → **必须**同步改另一个语言。
- 新增模块 → 别忘了在 `packages/website/plugins/i18n.ts` 里 `import` + 注册。
- 文案模块名 + camelCase 键(例:`home.welcomeTitle`)。

## SEO 配置(与 openEuler 完全不同!)

**绝对不要**把 mindspore 的 SEO 重写成 openEuler 风格(`.geo/{lang}/{path}/index.json` per-page 目录)。
mindspore 的真实结构:

- **TDK**:在 `packages/website/tdks/zh.ts` / `en.ts` 里给路由路径加键值对(`{ '/activities': { title, description, keywords } }`)。`index.ts` 做 barrel 导出 + 后缀(`'昇思MindSpore社区'` / `'MindSpore'`)。
- **JSON-LD**:在 `packages/website/jsonlds/index.ts` 里给路由路径加键值对(value 是字符串化的 JSON-LD)。
- **页面标题**:用 `definePageMeta({ title: '...' })` 在 `pages/*.vue` 里设。

## SSR 安全(与 openEuler 同)

`window` / `document` / `localStorage` / `navigator` **只能**:
- 在 `onMounted(() => ...)` 内
- 或用 `import.meta.client` 守护(Nuxt 3 推荐):
  ```ts
  if (import.meta.client) { /* window 操作 */ }
  ```
- 或用 `<ClientOnly>` 包裹纯客户端组件

直接在 `<script setup>` 顶层访问 = **构建期 crash**。这是 stage tested 最高频失败点。

## OpenDesign 组件(与 openEuler 同)

- 优先 `@opensig/opendesign` + `@opendesign-plus`,不要造原子组件。
- 注意 mindspore 还引入了 `@element-plus/nuxt` — 但凡 OpenDesign 有的,**优先 OpenDesign**,Element Plus 仅在 OpenDesign 缺组件时才用。

## 命名 / 类型 / 样式(与 openEuler 共用,详见 `portal-frontend-common.md`)

- 类型后缀:`PropsT` / `QueryT` / `ListT` / `DetailT` / `T`
- 组件:PascalCase;composable:`useXxx`;文件:kebab-case;CSS:BEM
- **禁止硬编码颜色** → 用 `packages/tokens` 输出的 CSS 变量
- **禁止硬编码断点** → 用 portal 仓提供的响应式 mixin(查 `packages/website/assets/style/mixin/` 或 `composables/`)

## 红线复述

- `.github/` / `nuxt.config.ts` 顶层不要乱改(除非需求明确)
- 不要把 `tdks/` 或 `jsonlds/` 拆成 per-page JSON 目录(那是 openEuler 风格,会破坏 mindspore SSR 链路)
- 不要新增依赖(`package.json` dependencies);如必需,在 `Decision:` 段单独说明,本轮 PR 后人工评估
- 改 locale 文件必须双语 + 在 plugins/i18n.ts 注册

## 上游 PR 进度(给维护者看)

> TODO:把以上内容(去掉本指针元信息)整理为 `mindspore-portal/AGENTS.md` + `CLAUDE.md` + `rules/01-06.md`,
> 对照 openEuler-portal 结构,向 mindspore 上游提 PR。上游合入后,本文件改为指针。
