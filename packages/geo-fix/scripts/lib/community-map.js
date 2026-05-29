// 社区 → portal 元数据映射。portals.yml(权威 portal 信息)+ communities.yml(geo 专属字段)按 alias 关联。
// 新增 portal:先注册 portal-registry,再在 communities.yml 加 community 条目(不加就只走主链路不走 geo)。
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { loadPortals } from 'portal-registry';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const COMMUNITIES_YML = path.resolve(__dirname, '..', '..', 'config', 'communities.yml');

function buildMap() {
  const portals = loadPortals();
  const raw = yaml.parse(readFileSync(COMMUNITIES_YML, 'utf8'));
  const communities = Array.isArray(raw?.communities) ? raw.communities : [];
  const map = {};
  for (const c of communities) {
    if (!c?.alias || !c?.community_name) {
      console.warn(`[community-map] communities.yml 条目缺 alias / community_name,skipped: ${JSON.stringify(c)}`);
      continue;
    }
    const p = portals.find((x) => x.alias === c.alias);
    if (!p) {
      console.warn(`[community-map] alias=${c.alias} 在 portal-registry 找不到对应 portal,skipped`);
      continue;
    }
    // 没列 site_hosts 时 fallback 到 portal-registry 的 website_hosts(loader 已保证非空)。
    const siteHosts = Array.isArray(c.site_hosts) && c.site_hosts.length > 0
      ? c.site_hosts.map((h) => String(h).toLowerCase())
      : (p.website_hosts || []);
    const siteBase = (p.website_url || '').replace(/\/+$/, '');
    map[c.community_name] = {
      portal_owner: p.atomgit.owner,
      portal_repo: p.atomgit.repo,
      portal_default_branch: p.atomgit.default_branch,
      site_base: siteBase,
      site_hosts: siteHosts,
      sitemap_url: c.sitemap_url || `${siteBase}/sitemap.xml`,
    };
  }
  return map;
}

export const COMMUNITY_MAP = buildMap();

export const SUPPORTED_COMMUNITIES = Object.keys(COMMUNITY_MAP);

export function getCommunity(name) {
  return COMMUNITY_MAP[name] || null;
}

export function inferCommunityFromUrl(url) {
  try {
    const host = new URL(url).hostname;
    for (const [name, cfg] of Object.entries(COMMUNITY_MAP)) {
      if (cfg.site_hosts.includes(host)) return name;
    }
  } catch {
    // ignore
  }
  return null;
}

// forum/discuss/news 等子站返回 false。
export function isOfficialHost(community, url) {
  const cfg = COMMUNITY_MAP[community];
  if (!cfg) return false;
  try {
    return cfg.site_hosts.includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

// 双域名等价(如 openeuler.org / openeuler.openatom.cn)归一到 site_hosts[0],sitemap 收录匹配必须先归一。
export function canonicalizeUrlHost(community, url) {
  const cfg = COMMUNITY_MAP[community];
  if (!cfg) return url;
  try {
    const u = new URL(url);
    if (cfg.site_hosts.includes(u.hostname) && u.hostname !== cfg.site_hosts[0]) {
      u.hostname = cfg.site_hosts[0];
      return u.toString();
    }
    return url;
  } catch {
    return url;
  }
}

export function inferCommunityFromRepoName(owner, repo) {
  const repoLower = repo.toLowerCase();
  for (const [name, cfg] of Object.entries(COMMUNITY_MAP)) {
    if (cfg.portal_repo.toLowerCase() === repoLower) return name;
    if (cfg.portal_owner.toLowerCase() === owner.toLowerCase() && repoLower.includes(name.toLowerCase())) return name;
  }
  return null;
}
