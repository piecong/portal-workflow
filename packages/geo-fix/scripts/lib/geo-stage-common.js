// geo-fix 5 stage 状态机的 stage 脚本通用配置 + 工具(对照 self-service stage-common.js)。
//
// 跟 self-service 的差异:
//   - 没有 PORTAL_* env 注入(geo 没有协调 issue body 里的 mirror marker reverse-lookup),
//     而是从 GEO_ATOMGIT_OWNER / GEO_ATOMGIT_REPO 反查 portal-registry + community-map
//   - 多出 community / communityConfig / branchName / problemIds / targetUrls 等字段
//
// 必填 env(由 .github/workflows/geo-fix.yml "Resolve geo target" step 注入):
//   GEO_ATOMGIT_OWNER       atomgit 上游 portal owner(如 openeuler)
//   GEO_ATOMGIT_REPO        atomgit 上游 portal repo(如 openEuler-portal)
//   GEO_ATOMGIT_ISSUE       atomgit 上游 issue 号
//   GH_MIRROR_ISSUE         GH 协调 issue 号(进度板 / 阶段评论用;空值时 commentGeoStage no-op)
//   ATOMGIT_TOKEN           clone / push / createPR
//   AGENT_FILE              geo-developer.md 绝对路径(02-implement.js 用)
//   CRITIC_AGENT_FILE       geo-code-reviewer.md 绝对路径(02-implement.js 用)
//
// 派生:
//   portal           = findByAtomgit(owner, repo) || defaultPortal()  (portal-registry)
//   community        = inferCommunityFromRepoName(owner, repo)        (community-map)
//   communityConfig  = COMMUNITY_MAP[community]   (site_hosts / sitemap_url 等 geo 专属)
//   branchName       = `geo/fix-${community.toLowerCase()}-${issue}`  (跟 execute-fix-runs.js 一致)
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

  // portal-registry 优先,defaultPortal 兜底(允许测试 portal 不在 registry)
  const portal = findByAtomgit({ owner: portalOwner, repo: portalRepo }) || defaultPortal();

  // community 反查:scan-geo-issues.js / build-fix-tasks.js 用同一套 community-map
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

  // GH 协调 issue 号:空时下游 commentGeoStage / progress-board 自动 no-op
  const ghMirrorIssueRaw = process.env.GH_MIRROR_ISSUE || '';
  const ghMirrorIssue =
    ghMirrorIssueRaw && /^\d+$/.test(ghMirrorIssueRaw) ? Number(ghMirrorIssueRaw) : null;

  // GH 协调仓 owner/repo(addIssueComment / setStageLabel 用)
  const [ghOwner, ghRepo] = (process.env.GITHUB_REPOSITORY || '').split('/');

  return {
    // atomgit 上游(portal)
    portalOwner,
    portalRepo,
    portalDefaultBranch,
    portalHost: 'atomgit.com',
    portalUrl: `https://atomgit.com/${portalOwner}/${portalRepo}`,
    portalDisplayName: portal.display_name || portal.alias,
    portalWebsiteUrl: portal.website_url || communityConfig?.site_base || '',
    portalAlias: portal.alias,
    portal,

    // GEO 专属
    geoIssueNumber,
    community,
    communityConfig,
    branchName,

    // GH 协调仓(进度板 / stage label / 评论)
    ghOwner: ghOwner || null,
    ghRepo: ghRepo || null,
    ghMirrorIssue,
  };
}

// 给 agent context 拼 portal_repo 字段(02-implement.js 用)。
// 跟 self-service buildPortalAgentContext 同思路;variant 调 note 文案。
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
