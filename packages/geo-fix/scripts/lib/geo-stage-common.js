// geo-fix stage 共享的 env 解析 + agent context(对照 self-service stage-common.js)。
// geo 没有 mirror marker reverse-lookup,直接从 GEO_ATOMGIT_OWNER/REPO 反查 portal-registry + community-map。
import { findByAtomgit, defaultPortal } from 'portal-registry';
import { COMMUNITY_MAP, inferCommunityFromRepoName } from './community-map.js';

function reqEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`env ${name} required`);
  return v;
}

export function parseEnv() {
  const portalOwner = reqEnv('GEO_ATOMGIT_OWNER');
  const portalRepo = reqEnv('GEO_ATOMGIT_REPO');
  const geoIssueRaw = reqEnv('GEO_ATOMGIT_ISSUE');
  if (!/^\d+$/.test(geoIssueRaw)) {
    throw new Error(`GEO_ATOMGIT_ISSUE 必须是数字,got: ${geoIssueRaw}`);
  }
  const geoIssueNumber = Number(geoIssueRaw);

  const portal = findByAtomgit({ owner: portalOwner, repo: portalRepo }) || defaultPortal();

  const community =
    inferCommunityFromRepoName(portalOwner, portalRepo) ||
    process.env.GEO_COMMUNITY ||
    portal.alias;
  const communityConfig = COMMUNITY_MAP[community] || null;

  const portalDefaultBranch =
    process.env.GEO_PORTAL_DEFAULT_BRANCH ||
    communityConfig?.portal_default_branch ||
    portal.atomgit.default_branch;

  const branchName =
    process.env.GEO_BRANCH_NAME || `geo/fix-${community.toLowerCase()}-${geoIssueNumber}`;

  // 空 → 下游 commentGeoStage / progress-board 自动 no-op。
  const ghMirrorIssueRaw = process.env.GH_MIRROR_ISSUE || '';
  const ghMirrorIssue =
    ghMirrorIssueRaw && /^\d+$/.test(ghMirrorIssueRaw) ? Number(ghMirrorIssueRaw) : null;

  const [ghOwner, ghRepo] = (process.env.GITHUB_REPOSITORY || '').split('/');

  return {
    portalOwner,
    portalRepo,
    portalDefaultBranch,
    portalHost: 'atomgit.com',
    portalUrl: `https://atomgit.com/${portalOwner}/${portalRepo}`,
    portalDisplayName: portal.display_name || portal.alias,
    portalWebsiteUrl: portal.website_url || communityConfig?.site_base || '',
    portalAlias: portal.alias,
    portal,

    geoIssueNumber,
    community,
    communityConfig,
    branchName,

    ghOwner: ghOwner || null,
    ghRepo: ghRepo || null,
    ghMirrorIssue,
  };
}

export function buildAgentContext(env, variant) {
  const base = {
    alias: env.portalAlias,
    display_name: env.portalDisplayName,
    website_url: env.portalWebsiteUrl,
    owner: env.portalOwner,
    repo: env.portalRepo,
    host: env.portalHost,
    url: env.portalUrl,
    default_branch: env.portalDefaultBranch,
    community: env.community,
    site_hosts: env.communityConfig?.site_hosts || [],
    sitemap_url: env.communityConfig?.sitemap_url || null,
  };
  const notes = {
    developer:
      'portal 仓托管在 AtomGit (atomgit.com),不是 GitHub。git remote 已配好,直接 Edit/Write 即可。',
    reviewer:
      'portal 仓托管在 AtomGit。引用文件用 atomgit URL,不是 github URL。',
  };
  return { ...base, note: notes[variant] || notes.developer };
}
