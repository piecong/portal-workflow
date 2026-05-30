// 多 portal 注册表读取层。权威来源:同目录 portals.yml。
// mirror marker 长期 contract,改了会破坏历史 mirror 解析:
//   - issue mirror: `<!-- mirror-of: <owner>/<repo>#<N> -->`(self-service / geo-fix)
//   - PR mirror:    `<!-- mirror-of-pr: <owner>/<repo>!<N> -->`(community-preview)
// 用 `!` 区分 PR 与 issue,因为 atomgit 的 issue 和 PR 编号空间独立。
import { promises as fs } from 'node:fs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORTALS_YML = path.resolve(__dirname, 'portals.yml');

let cached = null;

export function loadPortals() {
  if (cached) return cached;
  const raw = readFileSync(PORTALS_YML, 'utf8');
  const parsed = yaml.load(raw);
  if (!parsed || !Array.isArray(parsed.portals) || parsed.portals.length === 0) {
    throw new Error(`portals.yml: portals 字段缺失或为空`);
  }

  // 测试用 env override:alias 已存在则整条替换,否则追加。配错直接抛错,不静默 fallback。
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
    // yml 类型写错降级成空数组(禁用 /accept 路径),不抛错卡死整个 mirror 流程。
    const raw = Array.isArray(p.accept_users) ? p.accept_users : [];
    p.accept_users = raw
      .map((u) => (typeof u === 'string' ? u.trim().toLowerCase() : ''))
      .filter(Boolean);
    // yml 没列则从 website_url 推导一条,保证下游拿到的永远非空。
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

export function findByMirrorMarker(issueBody) {
  const parsed = parseMirrorMarker(issueBody);
  if (!parsed) return null;
  return findByAtomgit({ owner: parsed.owner, repo: parsed.repo });
}

// 正则跟 mirrorMarker 写入侧严格对称,改一边必须改另一边。
export function parseMirrorMarker(body) {
  if (!body) return null;
  const m = body.match(/<!--\s*mirror-of:\s*([^/\s]+)\/([^#\s]+)#(\d+)\s*-->/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

export function mirrorMarker({ owner, repo, number }) {
  return `<!-- mirror-of: ${owner}/${repo}#${number} -->`;
}

// PR mirror marker(community-preview 用)。`!` 区分 PR,与 issue 编号空间隔离。
export function parseMirrorPrMarker(body) {
  if (!body) return null;
  const m = body.match(/<!--\s*mirror-of-pr:\s*([^/\s]+)\/([^!\s]+)!(\d+)\s*-->/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

export function mirrorPrMarker({ owner, repo, number }) {
  return `<!-- mirror-of-pr: ${owner}/${repo}!${number} -->`;
}

// yml 第一条 — 业务约定是 openEuler,但代码不依赖这点。
export function defaultPortal() {
  return loadPortals()[0];
}

export function _resetCacheForTests() {
  cached = null;
}
