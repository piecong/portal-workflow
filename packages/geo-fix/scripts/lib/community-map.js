// 社区 → portal 元数据 + geo 专属字段 的映射。
//
// 数据源:
//   - packages/shared/portal-registry/portals.yml(权威):owner / repo / default_branch / website_url
//   - packages/geo-fix/config/communities.yml(geo 专属):community_name(=本 MAP 的 key) /
//     site_hosts / sitemap_url,通过 alias 关联回 portal-registry
//
// 新增 portal 的 geo 配置:
//   1) 先在 portal-registry 注册 portal(必须)
//   2) 再在 communities.yml 加一条 community 关联(可选 — 不加就只走 portal 主链路,
//      geo 链路不处理该 portal)
//
// 历史:本文件原来是手写 JS 字典,owner/repo/branch 跟 portals.yml 双写易漂移。
// monorepo 化后(ADR-0022)抽出 portal-registry 共享包,本文件改为适配层,API 表面不变。
// 当前 consumer:build-fix-tasks / poll-portal-status / analyze-discoverability /
// url-normalize / stages/01-parse(经 geo-stage-common)。
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { loadPortals } from 'portal-registry';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// communities.yml 在包根 config/ 下:scripts/lib/community-map.js → ../../config/communities.yml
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
      // alias 找不到对应 portal-registry 条目 → skip + stderr warn(不抛,允许 portal-registry
      // 增量先于 geo 配置更新;反过来也允许 communities.yml 临时留旧条目)
      console.warn(`[community-map] alias=${c.alias} 在 portal-registry 找不到对应 portal,skipped`);
      continue;
    }
    const siteHosts = Array.isArray(c.site_hosts) && c.site_hosts.length > 0
      ? c.site_hosts.map((h) => String(h).toLowerCase())
      // 兜底:communities.yml 没列 site_hosts 时用 portal-registry 的 website_hosts(loader 已
      // 保证非空,从 website_url 推导一条)
      : (p.website_hosts || []);
    // site_base:去掉 website_url 末尾斜杠,跟原硬编码字典保持一致(原值 'https://www.openeuler.org' 无尾斜杠)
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

// 模块 load 时同步算出来。yml IO 极小(< 1KB),consumer 直接 Object.entries / Object.keys
// 不需要 Proxy 兜底懒加载。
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

// 严格判断 URL 是否属于该 community 的官网域(forum/discuss/news 等子站返回 false)
export function isOfficialHost(community, url) {
  const cfg = COMMUNITY_MAP[community];
  if (!cfg) return false;
  try {
    return cfg.site_hosts.includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

// 把 community 的所有等价 host(openeuler.org / openeuler.openatom.cn …)归一化到 site_hosts[0]。
// openEuler 双域名是同一份代码 + 构建环境变量切换,sitemap 仅产一份,匹配/收录判断必须先归一才不漏。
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
