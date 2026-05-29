import { canonicalizeUrlHost } from './community-map.js';

// /b.html、/b、/b/ 视为同一个 URL,sitemap 收录判断用。
export function normalizeUrlForSitemap(url, community) {
  const canonical = community ? canonicalizeUrlHost(community, url) : url;
  try {
    const u = new URL(canonical);
    let pathname = u.pathname;
    if (pathname !== '/' && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    if (/\.html$/i.test(pathname)) pathname = pathname.slice(0, -'.html'.length);
    return `${u.protocol}//${u.hostname}${pathname}`;
  } catch {
    return canonical;
  }
}
