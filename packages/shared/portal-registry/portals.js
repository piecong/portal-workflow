// 多 portal 注册表读取层(monorepo shared 包)。
//
// 唯一权威来源:同目录 portals.yml。
// 所有需要"我现在在为哪个 portal 干活"的代码都从这里查 — 不要在别处复制 alias
// 或 atomgit 三元组。新增 portal 改 yml,代码 0 行改动。
//
// mirror marker 解析:portal 绑定靠 mirror issue body 里的
// `<!-- mirror-of: <atomgit_owner>/<atomgit_repo>#<N> -->`(由
// mirror-accepted-issues.js 写入)反查 portals.yml。这个 marker 格式是长期 contract,
// 改了会破坏所有历史 mirror issue 的 portal 解析。
import { promises as fs } from 'node:fs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// portals.yml 与本文件同目录(扁平包结构)
const PORTALS_YML = path.resolve(__dirname, 'portals.yml');

let cached = null;

export function loadPortals() {
  if (cached) return cached;
  const raw = readFileSync(PORTALS_YML, 'utf8');
  const parsed = yaml.load(raw);
  if (!parsed || !Array.isArray(parsed.portals) || parsed.portals.length === 0) {
    throw new Error(`portals.yml: portals 字段缺失或为空`);
  }

  // PORTAL_OVERRIDES_JSON env(测试用):不动 portals.yml 注入额外/替换 portal 条目。
  // 形如 `[{"alias":"test","atomgit":{"owner":"...","repo":"...","default_branch":"master"},
  //        "website_url":"...","accept_users":["..."]}, ...]`,字段同 yml 条目。
  // 匹配规则:alias 已存在 → 整条替换;否则追加。GH repo Settings → Variables 里挂
  // PORTAL_OVERRIDES_JSON,workflow yml env 透传过来 — 测试 portal 不进 git,merge 回 main 时无冲突。
  // 解析 / 数组校验失败抛错,**不静默 fallback**:配错了让 CI 早期红,比一路用旧 yml 偷偷跑要好。
  const overrideRaw = process.env.PORTAL_OVERRIDES_JSON;
  if (overrideRaw && overrideRaw.trim()) {
    let overrides;
    try {
      overrides = JSON.parse(overrideRaw);
    } catch (e) {
      throw new Error(`PORTAL_OVERRIDES_JSON 解析失败(必须是合法 JSON 数组): ${e.message}`);
    }
    if (!Array.isArray(overrides)) {
      throw new Error('PORTAL_OVERRIDES_JSON 必须是 portal 对象数组');
    }
    for (const ov of overrides) {
      if (!ov || !ov.alias) {
        throw new Error('PORTAL_OVERRIDES_JSON 每条 entry 必须含 alias');
      }
      const idx = parsed.portals.findIndex((p) => p.alias === ov.alias);
      if (idx >= 0) parsed.portals[idx] = ov;
      else parsed.portals.push(ov);
    }
  }

  for (const p of parsed.portals) {
    if (!p.alias || !p.atomgit || !p.atomgit.owner || !p.atomgit.repo || !p.atomgit.default_branch) {
      throw new Error(`portals.yml: 条目字段缺失 — ${JSON.stringify(p)}`);
    }
    // accept_users 字段统一成"小写 atomgit_id 字符串数组"。yml 写错类型(数字、null)
    // 时降级成空数组而非抛错 — 抛错会卡死整个 mirror 流程,不如静默禁用 /accept 路径
    // (label / 进行中 状态仍可触发),再由调用方按需告警。
    const raw = Array.isArray(p.accept_users) ? p.accept_users : [];
    p.accept_users = raw
      .map((u) => (typeof u === 'string' ? u.trim().toLowerCase() : ''))
      .filter(Boolean);
    // website_hosts 字段:下游 SEO/GEO 检查判断 URL 是否属于本 portal 官网域。
    // yml 没列则从 website_url 推导一条 — 保证下游拿到的永远是非空数组,
    // 不用每个 caller 再各自 fallback。
    const hosts = Array.isArray(p.website_hosts)
      ? p.website_hosts.map((h) => (typeof h === 'string' ? h.trim().toLowerCase() : '')).filter(Boolean)
      : [];
    if (hosts.length === 0 && p.website_url) {
      try { hosts.push(new URL(p.website_url).hostname.toLowerCase()); } catch { /* ignore */ }
    }
    p.website_hosts = hosts;
  }
  cached = parsed.portals;
  return cached;
}

export function findByAlias(alias) {
  if (!alias) return null;
  return loadPortals().find((p) => p.alias === alias) || null;
}

export function findByAtomgit({ owner, repo }) {
  if (!owner || !repo) return null;
  return loadPortals().find(
    (p) => p.atomgit.owner === owner && p.atomgit.repo === repo
  ) || null;
}

// 从 mirror issue body 抽 `<!-- mirror-of: <o>/<r>#<N> -->` 反查 portal。
// 找不到 marker 或 marker 指向未注册的 atomgit 仓 → 返回 null,调用方决定 fallback。
export function findByMirrorMarker(issueBody) {
  const parsed = parseMirrorMarker(issueBody);
  if (!parsed) return null;
  return findByAtomgit({ owner: parsed.owner, repo: parsed.repo });
}

// 抽出 mirror marker 的原始三元组 — 不查表,仅做正则解析。供 mirror 脚本自己用。
// 正则和 scripts/mirror-accepted-issues.js 写入侧严格对称,改一边必须改另一边。
export function parseMirrorMarker(body) {
  if (!body) return null;
  const m = body.match(/<!--\s*mirror-of:\s*([^/\s]+)\/([^#\s]+)#(\d+)\s*-->/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

// 生成 marker 字符串。mirror-accepted-issues.js 写入端也用这个,保证格式一致。
export function mirrorMarker({ owner, repo, number }) {
  return `<!-- mirror-of: ${owner}/${repo}#${number} -->`;
}

// fallback:yml 第一条。用于 marker 解析失败时兜底(老的人工 issue / 测试场景)。
// 第一条按业务约定放 openEuler,但代码不依赖这点 — 哪条在第一位就是 default。
export function defaultPortal() {
  return loadPortals()[0];
}

// 测试用:清掉进程级 cache。生产代码不应该调。
export function _resetCacheForTests() {
  cached = null;
}
