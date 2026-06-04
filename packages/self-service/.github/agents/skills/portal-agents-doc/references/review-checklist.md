# Portal AGENTS 文档自检清单

整改 / 新建完一个 portal 的 AI 文档后逐项核对。

## 结构

- [ ] 仓库**根**有 `AGENTS.md`
- [ ] 仓库**根**有 `rules/`(细则文件;不在 `.claude/rules/`)
- [ ] **没有** `CLAUDE.md`(若迁移自旧布局,确认已删)
- [ ] `rules/` 文件名**不带数字前缀**(`naming.md`,非 `01-naming.md`)

## 入口约定

- [ ] AGENTS.md 顶部声明"所有 AI 编码工具的唯一入口" + 链接 agents.md 标准
- [ ] **无 `@rules/xxx` eager-import 语法**;一律用相对 markdown 链接 `[rules/x.md](rules/x.md)`
- [ ] 全文无"AI 助手"措辞(用"AI 编码工具 / AI 工具";产品文案 `.md` 不在此列)

## 内容真实性(最易出错)

- [ ] §1 技术栈表与 `package.json` 的 deps / scripts **逐项一致**
- [ ] **UI 库写的是本仓真实库**(核实 deps:opendesign? element-plus? shadcn?),没有照抄别的 portal
- [ ] §2 目录树与实际 `ls` 一致;标了业务根
- [ ] §3 SEO 机制与仓内真实文件一致(`.geo/` vs `tdks.ts` vs `useSeoMeta` vs `nuxt-llms`),没凭空造目录
- [ ] 文档提到的所有实现文件/目录真实存在(geo / middleware / seo-manifest / components.json / lib/utils.ts)

## 链接有效性

```bash
for r in $(grep -oE 'rules/[a-z-]+\.md' AGENTS.md | sort -u); do [ -f "$r" ] || echo "✗ 缺 $r"; done
grep -n '@rules/' AGENTS.md && echo "⚠ 还有 @import" || echo "✓ 无 @import"
```

- [ ] AGENTS.md 引用的每个 `rules/*.md` 都存在
- [ ] §3 / 红线里引用的 `.claude/skills/*` 等链接路径存在(若引用)

## 红线质量

- [ ] 红线 ~8 条,挑的是**本仓**真会踩的坑(不是泛泛而谈)
- [ ] 含通用高危项:SSR/SSG 安全、i18n 双语同步、token 化(禁硬编码)、改动规模

## 流水线契约(若该仓被 portal-workflow 纳管)

- [ ] portal-registry `portals.yml` 里有该 portal 记录(alias / atomgit / website_url / accept_users)
- [ ] 无需再写降级 overview 文档 —— AGENTS.md 即流水线 agent 入口
