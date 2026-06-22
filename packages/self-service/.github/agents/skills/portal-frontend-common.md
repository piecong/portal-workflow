# Portal 前端跨仓共性硬约束

这份 skill 列的是**全部纳管 portal 都成立**的硬规则,也是 self-service 流水线踩过坑后沉淀下来的红线。

> portal 仓根的 `AGENTS.md` + `rules/` 才是单仓最权威的来源(更细、更新更勤,记录本仓真实技术栈)。
> 这份只列跨仓共性。**遇到本文件与 portal 仓内文档冲突,一律以 portal 仓 AGENTS.md / rules 为准。**

## 一、组件选型(具体 UI 库随 portal 而异)

- **UI 组件库各 portal 不同**,以该仓 AGENTS.md 为准:多数用 `@opensig/opendesign`(+`@opendesign-plus`)
  与 Element Plus;hifloat 还并用 shadcn-vue + Tailwind。**先看目标区域用哪套,对齐既有写法。**
- 普适红线:**存在对应封装组件的场景,禁止用原生 HTML 元素替代**(`<button>` / `<select>` / `<table>`)。
- 覆盖组件内部样式 → 用 `:deep(...)`(opendesign 体系)或本仓既定方式,**不要**重新实现一个同名组件。

## 二、样式 / Design Token

- **禁止硬编码颜色**(`#fff` / `rgb(...)` / `rgba(...)`),全部走 CSS 变量(token)。
  - openEuler 用 `var(--o-color-info1)` / `var(--o-color-brand1)` 等(`@opensig/opendesign` 生成)
  - mindspore 走 `packages/tokens` 输出的同体系 token
- **禁止硬编码断点像素值**(`@media (max-width: 768px)`),用 portal 仓提供的响应式 mixin。
- 禁止 `!important`;禁止 SCSS 嵌套超过 3 层;禁止内联 `style="..."`(纯动态值除外)。

## 三、i18n 双语强同步

- 改动涉及任何文案 / 文案键,**必须同时改 zh 和 en 两份**(目录布局两仓不同,但规则一致)。
- 键名、占位符、复数 / 数量字段 必须一一对应 — **改一忘一 = code reviewer 必判 🔴**。
- 文案模块名格式:`{module}.{camelCase}`(例:`common.confirm` / `download.versionTip`)。
- 引文写法用 portal 仓提供的 composable / hook 调用方式,**不要**直接 import i18n 原始对象。

## 四、TypeScript 类型命名后缀

| 用途 | 后缀 | 示例 |
|---|---|---|
| 单条数据 | `T` | `SigItemT` / `NewsItemT` |
| 列表响应 | `ListT` | `SigListT` |
| 详情响应 | `DetailT` | `SigDetailT` |
| 请求参数 | `QueryT` / `ParamsT` | `SigListParamsT` / `NewsQueryT` |
| 组件 Props | `PropsT` | `CardPropsT` |

- 对象结构用 `interface`;联合 / 工具类型用 `type`。
- 禁止 `@ts-ignore` / `as any` 蒙混(必须修类型);禁止空 `catch {}`(至少 `console.error`)。

## 五、SSR / SSG 安全(crash 高危区)

任何浏览器专属 API(`window` / `document` / `localStorage` / `navigator`)**只能**在以下场景出现:

- `onMounted(() => { ... })` 内
- Nuxt 3:`import.meta.client` 守护下,或 `<ClientOnly>` 包裹的组件内
- VitePress:同样需在 `onMounted` 内访问,SSR 阶段不能触发

直接在 `<script setup>` 顶层用 `window` = **构建期 / 首屏直接 crash**。这是历史最高频的 stage-tested 失败原因。

## 六、文件 / 组件 / API 命名

- Vue 单文件组件:PascalCase(`AppSection.vue`、`CveFilter.vue`)
- 通用基础组件以 `App` 起头;页面级以 `The` 起头(`TheHeader.vue`)
- Composable:`useXxx.ts`(返回对象而非单值,便于扩展)
- API 函数:动词 + 名词(`getNewsData` / `postComment`),文件 `api-{module}.ts`
- SCSS 文件:kebab-case(`screen.scss`、`font.scss`)
- CSS 类名:BEM(`block__element--modifier`),全小写短横线;**禁止** camelCase 作 CSS 类。

## 七、改动规模(self-service 流水线红线)

- 单个 issue 的 PR 改动文件数应在设计文档列出文件数 ± 2 以内。
- 触及 30+ 文件 → 立即停,设计阶段先拆 issue。
- **禁止**把 SEO / i18n 目录批量重写成另一 portal 风格(踩过的坑:1084 文件失控 PR)。

## 八、三方依赖(改 `package.json` 之前必读)

- 设计文档未涉及的 `dependencies` / `devDependencies` 改动一律不做;若确实必须新增 / 升级,在 `Decision:` 段单独说明理由。
- **版本必须固定**:写 `"vue": "3.4.21"`,**禁止** `^3.4.21` / `~3.4.21` / `>=3.4` / `latest`。range 修饰符会让不同时间点的 install 拉到不同版本,合并后构建漂移、CVE 扫描结果不可复现。
- **不要碰 `pnpm.overrides` / `resolutions` / `npm.overrides` 字段** —— 这些 key 是用来把**依赖的依赖**强制钉到修了 CVE 的版本上的;你删 / 改一行 = 撤掉一条安全补丁。若 overrides 阻挡了你升级,**停下来在 `Decision:` 里写清,等维护者裁决**,不要绕过。
- `pnpm-lock.yaml` 不单独提交;应跟随 `package.json` 改动一起出现在同一个 commit。

## 九、不属于业务代码的副产物

PR diff 里**绝对不应该出现**:

- `.codegraph/` `.claude/` `.opencode/` `.cursor/` `.aider/` 等 agent 工具痕迹
- `*.log` `.DS_Store` `node_modules/` 等环境文件

遇到上述 agent 工具目录时,必须:

1. 在项目根 `.gitignore` 中添加对应条目(如 `.codegraph`),再执行 git add
2. 如已被 git 追踪,先用 `git rm --cached -r <目录>` 移除,再更新根 `.gitignore`
3. **绝不在这些目录内部创建 `.gitignore` 来"屏蔽"**——嵌套 `.gitignore` 本身仍是提交到仓库的文件,等于把 agent 痕迹换了形态提交进去

(踩过的坑:developer 曾将 `.codegraph/.gitignore` 当普通文件提交进仓库,被 reviewer 标记 Critical 后才修复)
