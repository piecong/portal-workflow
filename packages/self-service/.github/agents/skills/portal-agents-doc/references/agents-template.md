# AGENTS.md 模板(占位符按仓填实)

> 复制本骨架到 portal 仓根 `AGENTS.md`,把 `{{...}}` 占位与示例替换为**进仓核实后**的真实内容。
> 章节顺序固定;表格行按仓增减。

```markdown
# {{Portal 显示名}} — Agent 指南

> 本文件是所有 AI 编码工具（Claude Code、OpenCode、Cursor、Codex、Trae 等）在本仓工作的**唯一入口**，
> 遵循 [agents.md](https://agents.md) 开放标准。详细规则在仓库根 `rules/`，本文件以相对链接索引，任何工具均可按需 Read。

---

## 1. 项目速览

[{{Portal 显示名}}]({{现网地址}})，基于 **{{框架}}** 构建（{{SSR/SSG/静态}}）。

| 类别 | 选型 |
|------|------|
| 框架 | {{VitePress 1.x / Nuxt 3 / Nuxt 4}} + Vue 3 Composition API |
| 语言 | TypeScript |
| 包管理器 | **pnpm**{{ monorepo,业务代码在 packages/website/ — 若是}} |
| UI 组件库 | {{照实写:@opensig/opendesign + @opendesign-plus + Element Plus / shadcn-vue + Tailwind / ...}} |
| 状态管理 | Pinia{{ + Nuxt useState}} |
| 国际化 | vue-i18n（{{locales 位置}}，双语必须同步） |
| HTTP | axios（{{封装位置,如 shared/}}，不要自建实例） |
| 内容管理 | {{@nuxt/content（content/）— 若有}} |
| 样式 | SCSS + OpenDesign token（`--o-*`）{{ / Tailwind — 若有}} |
| 测试 | {{Vitest / 无}} |

### 常用命令

| 命令 | 用途 |
|------|------|
| `pnpm dev` | 启动开发服务器 |
| `pnpm {{build / generate}}` | {{生产构建 / SSG 静态生成}} |
| `pnpm lint`{{ / pnpm fix}} | ESLint 检查{{ / 修复}} |
| `pnpm {{test / ut}}` | 单元测试 |

---

## 2. 目录结构

\```
{{树状图,标注业务根"99% 改动落这里";含 rules/ 与 AGENTS.md 行}}
\```

### 路径别名（若有）

| 别名 | 实际路径 | 用途 |
|------|---------|------|
| {{`~@/` / `@/` / `@/components/ui` ...}} | ... | ... |

---

## 3. SEO / GEO 机制

{{照实描述本仓机制 —— 见 SKILL.md "SEO/GEO 形态对照"。例如:}}
{{- 数据源 / 注入方式 / 关键文件路径}}
{{- 加改某页 TDK 改哪里;不要在组件里重复注入}}

> GEO/SEO 可发现性优化由 portal-workflow 的 geo-fix 链路负责，日常需求**默认不动** {{SEO 配置}}。

---

## 4. 代码规范（必读）

详细规则放在仓库根 `rules/`，按需 Read：

| 规范领域 | 文件 |
|---------|------|
| 命名约定 | [rules/naming.md](rules/naming.md) |
| 组件规范 | [rules/components.md](rules/components.md) |
| TypeScript | [rules/typescript.md](rules/typescript.md) |
| {{API 与状态 / API + 状态分开,按 rules 实际文件}} | [rules/{{api-and-state / api}}.md](rules/...) |
| 样式规范 | [rules/styling.md](rules/styling.md) |
| {{Nuxt 规范 — Nuxt 仓才有}} | [rules/nuxt.md](rules/nuxt.md) |
| Git 工作流 | [rules/git.md](rules/git.md) |

### 红线（最高频踩坑）

{{挑本仓真会踩的 ~8 条,例如:}}
1. **{{新功能只用 ~@/ 别名 / 改动落在 packages/website/ / UI 双体系不要混用}}**。
2. **优先用 {{本仓 UI 库}} 组件**，存在对应组件的场景禁止用原生 HTML 替代；覆盖样式用 `:deep()`。
3. **{{Vue API 显式 import（VitePress）/ Nuxt 自动导入（Nuxt）}}**。
4. **HTTP 走封装实例**，禁止自建 axios。
5. **样式用 CSS 变量**，禁止硬编码颜色/断点；禁止 `!important`、SCSS 嵌套 > 3 层。
6. **SSR/SSG 安全**：`window`/`document` 只能在 `onMounted` / `import.meta.client` / `<ClientOnly>` 下访问。
7. **i18n 双语同步**：改文案必须同时改 zh / en。
8. **类型命名**：`XxxItemT` / `XxxListT` / `XxxDetailT` / `XxxQueryT`；禁止 `any`。

---

## 5. 提交前检查

- [ ] `pnpm lint` 无 error
- [ ] `pnpm {{build / generate}}` 无报错
- [ ] zh / en 双语页面均已验证（涉及 i18n 时）
- [ ] 无 `console.log` / `debugger` 残留
- [ ] commit 信息符合 `type(scope): 描述`
```
