/**
 * Seeds for the maintained phase beyond the star list (#379): other active
 * repos in orgs where the user already has merged PRs, each gated by repo
 * health before any issue is listed, so dead or freshly created repos drop
 * out here instead of costing a full vet.
 *
 * shortcut: seeds come from merged-PR orgs only; dependency (SBOM) and
 * trending-feed seeds and the time-to-first-response / bounty-race signals
 * from #379 are not implemented yet, add them here as extra seed sources.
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
