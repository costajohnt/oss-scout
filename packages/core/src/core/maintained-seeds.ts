/**
 * Seeds for the maintained phase beyond the star list (#379): other active
 * repos in orgs where the user already has merged PRs, each gated by repo
 * health before any issue is listed, so dead or freshly created repos drop
 * out here instead of costing a full vet. A second source is the repos the
 * user's own recently pushed repos depend on, read from GitHub's dependency
 * graph SBOM.
 *
 * shortcut: seeds come from merged-PR orgs and SBOM dependencies only;
 * trending/activity-feed seeds and the time-to-first-response / bounty-race
 * signals from #379 are not implemented yet, add them here as extra seed
 * sources.
 */

import type { Octokit } from "@octokit/rest";
import { errorMessage, getHttpStatusCode, isRateLimitError } from "./errors.js";
import {
  getHttpCache,
  versionedCacheKey,
  type HttpCache,
} from "./http-cache.js";
import { debug, warn } from "./logger.js";

const MODULE = "maintained-seeds";

/** Health verdicts are cached this long per repo. */
export const SEED_HEALTH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Orgs read per run, and seed repos kept per org. */
export const SEED_MAX_ORGS = 5;
export const SEED_REPOS_PER_ORG = 5;
/** Repos younger than this are mostly owner-seeded issues; skip them. */
export const SEED_MIN_REPO_AGE_DAYS = 30;
/** Window and floor for the external non-bot merge ratio. */
export const SEED_MERGE_WINDOW_DAYS = 90;
export const SEED_MIN_EXTERNAL_MERGE_RATIO = 0.2;
/** User repos whose SBOM is read per run, and dependency seeds kept. */
export const SEED_MAX_DEP_SOURCE_REPOS = 5;
export const SEED_MAX_DEP_SEEDS = 10;

const DAY_MS = 24 * 60 * 60 * 1000;
const INSIDER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export interface SeedPR {
  merged_at?: string | null;
  closed_at?: string | null;
  author_association?: string;
  user?: { login?: string; type?: string } | null;
}

export interface SeedHealth {
  passes: boolean;
  reason: string;
}

/** Pure health verdict for one repo from its creation date and closed PRs. */
export function evaluateSeedHealth(
  createdAt: string | null | undefined,
  closedPRs: SeedPR[],
  now: Date = new Date(),
): SeedHealth {
  const ageDays = createdAt
    ? (now.getTime() - new Date(createdAt).getTime()) / DAY_MS
    : Infinity;
  if (ageDays < SEED_MIN_REPO_AGE_DAYS) {
    return { passes: false, reason: `repo is ${Math.floor(ageDays)}d old` };
  }
  const since = now.getTime() - SEED_MERGE_WINDOW_DAYS * DAY_MS;
  const external = closedPRs.filter((pr) => {
    const closed = pr.closed_at ? new Date(pr.closed_at).getTime() : 0;
    const login = pr.user?.login ?? "";
    return (
      closed >= since &&
      !INSIDER_ASSOCIATIONS.has(pr.author_association ?? "") &&
      pr.user?.type !== "Bot" &&
      !login.endsWith("[bot]")
    );
  });
  const merged = external.filter((pr) => pr.merged_at).length;
  if (merged === 0) {
    return {
      passes: false,
      reason: `no external merges in ${SEED_MERGE_WINDOW_DAYS}d`,
    };
  }
  const ratio = merged / external.length;
  if (ratio < SEED_MIN_EXTERNAL_MERGE_RATIO) {
    return {
      passes: false,
      reason: `external merge ratio ${ratio.toFixed(2)}`,
    };
  }
  return {
    passes: true,
    reason: `${merged}/${external.length} external merged`,
  };
}

/** Health gate for one seed repo, cached for {@link SEED_HEALTH_TTL_MS}. */
export async function passesSeedHealthGate(
  octokit: Octokit,
  fullName: string,
  createdAt: string | null | undefined,
  cache: HttpCache = getHttpCache(),
): Promise<boolean> {
  const key = versionedCacheKey(`seed-health:${fullName.toLowerCase()}`);
  const cached = cache.getEntryIfFresh(key, SEED_HEALTH_TTL_MS);
  if (cached) return cached.body === true;

  const [owner, repo] = fullName.split("/");
  const { data } = await octokit.pulls.list({
    owner: owner!,
    repo: repo!,
    state: "closed",
    sort: "updated",
    direction: "desc",
    per_page: 50,
  });
  const verdict = evaluateSeedHealth(createdAt, data as SeedPR[]);
  debug(
    MODULE,
    `${fullName}: ${verdict.passes ? "pass" : "drop"} (${verdict.reason})`,
  );
  cache.set(key, "", verdict.passes);
  return verdict.passes;
}

/**
 * Healthy, recently pushed repos in the orgs behind `mergedPRRepos`, minus
 * `exclude` (lowercased full names). Accounts that aren't orgs 404 on the
 * org listing and are skipped. Auth errors propagate; a rate limit stops the
 * walk and returns what was found.
 */
export async function fetchOrgSeedRepos(
  octokit: Octokit,
  mergedPRRepos: string[],
  exclude: Set<string>,
  minStars: number,
  cache?: HttpCache,
): Promise<string[]> {
  const owners = [
    ...new Set(mergedPRRepos.map((r) => r.split("/")[0]).filter(Boolean)),
  ].slice(0, SEED_MAX_ORGS) as string[];
  const seeds: string[] = [];

  for (const org of owners) {
    try {
      const { data } = await octokit.repos.listForOrg({
        org,
        type: "public",
        sort: "pushed",
        direction: "desc",
        per_page: 20,
      });
      let kept = 0;
      for (const r of data) {
        if (kept >= SEED_REPOS_PER_ORG) break;
        if (r.archived || r.fork) continue;
        if ((r.stargazers_count ?? 0) < minStars) continue;
        if (exclude.has(r.full_name.toLowerCase())) continue;
        const healthy = await passesSeedHealthGate(
          octokit,
          r.full_name,
          r.created_at,
          cache,
        );
        if (!healthy) continue;
        seeds.push(r.full_name);
        kept++;
      }
    } catch (error) {
      if (getHttpStatusCode(error) === 401) throw error;
      if (isRateLimitError(error)) {
        warn(
          MODULE,
          `Rate limit hit seeding from ${org}:`,
          errorMessage(error),
        );
        break;
      }
      debug(MODULE, `Skipping seed org ${org}: ${errorMessage(error)}`);
    }
  }
  return seeds;
}

/** The subset of an SPDX SBOM package the dependency seeds read. */
export interface SbomPackage {
  downloadLocation?: string;
  externalRefs?: { referenceType?: string; referenceLocator?: string }[];
}

const GITHUB_URL_RE =
  /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?@]|$)/i;
const GITHUB_PURL_RE = /^pkg:github\/([\w.-]+)\/([\w.-]+?)(?:[@?#/]|$)/i;

/**
 * GitHub `owner/repo` for an SBOM package, only when the SBOM names a GitHub
 * repository (a github.com download location or a `pkg:github` purl);
 * registry purls like `pkg:npm/x` are not resolved.
 */
export function githubRepoFromSbomPackage(pkg: SbomPackage): string | null {
  const url = pkg.downloadLocation?.match(GITHUB_URL_RE);
  if (url) return `${url[1]}/${url[2]}`;
  for (const ref of pkg.externalRefs ?? []) {
    if (ref.referenceType !== "purl") continue;
    const purl = ref.referenceLocator?.match(GITHUB_PURL_RE);
    if (purl) return `${purl[1]}/${purl[2]}`;
  }
  return null;
}

/** Rethrows auth errors; true when a rate limit should stop the walk. */
function stopsSeedWalk(error: unknown, what: string): boolean {
  if (getHttpStatusCode(error) === 401) throw error;
  if (isRateLimitError(error)) {
    warn(MODULE, `Rate limit hit ${what}:`, errorMessage(error));
    return true;
  }
  debug(MODULE, `Skipping ${what}: ${errorMessage(error)}`);
  return false;
}

/** GitHub repos one repo's SBOM depends on, cached for {@link SEED_HEALTH_TTL_MS}. */
async function sbomDependencyRepos(
  octokit: Octokit,
  fullName: string,
  cache: HttpCache = getHttpCache(),
): Promise<string[]> {
  const key = versionedCacheKey(`seed-sbom:${fullName.toLowerCase()}`);
  const cached = cache.getEntryIfFresh(key, SEED_HEALTH_TTL_MS);
  if (cached && Array.isArray(cached.body)) return cached.body as string[];

  const [owner, repo] = fullName.split("/");
  let deps: string[] = [];
  try {
    const { data } = await octokit.request(
      "GET /repos/{owner}/{repo}/dependency-graph/sbom",
      { owner: owner!, repo: repo! },
    );
    const packages =
      (data as unknown as { sbom?: { packages?: SbomPackage[] } }).sbom
        ?.packages ?? [];
    deps = [
      ...new Set(
        packages
          .map(githubRepoFromSbomPackage)
          .filter((r): r is string => r !== null),
      ),
    ];
  } catch (error) {
    const status = getHttpStatusCode(error);
    // Dependency graph disabled (403) or unavailable (404): remember "none".
    if ((status !== 403 && status !== 404) || isRateLimitError(error)) {
      throw error;
    }
    debug(MODULE, `No SBOM for ${fullName}: ${errorMessage(error)}`);
  }
  cache.set(key, "", deps);
  return deps;
}

/**
 * Healthy repos that the user's own recently pushed repos depend on, per
 * GitHub's dependency-graph SBOM, minus `exclude` (lowercased full names) and
 * the user's own repos. Auth errors propagate; a rate limit stops the walk
 * and returns what was found; a missing or disabled SBOM is skipped.
 */
export async function fetchDependencySeedRepos(
  octokit: Octokit,
  exclude: Set<string>,
  minStars: number,
  cache?: HttpCache,
): Promise<string[]> {
  let sources: string[];
  try {
    const { data } = await octokit.repos.listForAuthenticatedUser({
      affiliation: "owner",
      sort: "pushed",
      direction: "desc",
      per_page: SEED_MAX_DEP_SOURCE_REPOS,
    });
    sources = data.filter((r) => !r.archived).map((r) => r.full_name);
  } catch (error) {
    stopsSeedWalk(error, "listing own repos for dependency seeds");
    return [];
  }

  const skip = new Set([...exclude, ...sources.map((s) => s.toLowerCase())]);
  const candidates = new Map<string, string>();
  for (const source of sources) {
    try {
      for (const dep of await sbomDependencyRepos(octokit, source, cache)) {
        const lower = dep.toLowerCase();
        if (!skip.has(lower) && !candidates.has(lower)) {
          candidates.set(lower, dep);
        }
      }
    } catch (error) {
      if (stopsSeedWalk(error, `reading SBOM of ${source}`)) return [];
    }
  }

  const seeds: string[] = [];
  // Bound repo lookups too: most dependencies fail the gate or star floor.
  for (const dep of [...candidates.values()].slice(0, SEED_MAX_DEP_SEEDS * 3)) {
    if (seeds.length >= SEED_MAX_DEP_SEEDS) break;
    try {
      const [owner, repo] = dep.split("/");
      const { data: r } = await octokit.repos.get({
        owner: owner!,
        repo: repo!,
      });
      if (r.archived || r.fork || r.private) continue;
      if ((r.stargazers_count ?? 0) < minStars) continue;
      // The SBOM name may be stale after a rename; dedupe on the live name.
      if (skip.has(r.full_name.toLowerCase())) continue;
      if (seeds.some((s) => s.toLowerCase() === r.full_name.toLowerCase())) {
        continue;
      }
      if (
        !(await passesSeedHealthGate(octokit, r.full_name, r.created_at, cache))
      ) {
        continue;
      }
      seeds.push(r.full_name);
    } catch (error) {
      if (stopsSeedWalk(error, `dependency seed ${dep}`)) break;
    }
  }
  return seeds;
}
