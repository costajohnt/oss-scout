/**
 * Seeds for the maintained phase beyond the star list (#379): other active
 * repos in orgs where the user already has merged PRs, each gated by repo
 * health before any issue is listed, so dead or freshly created repos drop
 * out here instead of costing a full vet. A second source is the repos the
 * user's own recently pushed repos depend on, read from GitHub's dependency
 * graph SBOM. A third is recently active repos per configured language, from
 * GitHub's repository search (the OSS Insight trends API is gone).
 *
 * The gate also drops repos whose maintainers went quiet, whose external PRs
 * are mostly bot or bounty races, and whose median first human response on
 * external PRs is slow.
 *
 * shortcut: the remaining #379 work (more seed sources, per-signal weighting
 * instead of hard drops) is not implemented, add it when a source needs it.
 */

import type { Octokit } from "@octokit/rest";
import {
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
  rethrowIfFatal,
} from "./errors.js";
import {
  getHttpCache,
  versionedCacheKey,
  type HttpCache,
} from "./http-cache.js";
import { debug, warn } from "./logger.js";
import type { SearchBudgetTracker } from "./search-budget.js";
import { rotatingWindow } from "./rotating-window.js";
import { languageQualifier } from "./search-phases.js";
import { sleep } from "./utils.js";

const MODULE = "maintained-seeds";

/** Health verdicts are cached this long per repo. */
export const SEED_HEALTH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Orgs read per run (a rotating window), and seed repos kept per org. */
export const SEED_MAX_ORGS = 5;
export const SEED_REPOS_PER_ORG = 5;
/** Repos younger than this are mostly owner-seeded issues; skip them. */
export const SEED_MIN_REPO_AGE_DAYS = 30;
/** Window and floor for the external non-bot merge ratio. */
export const SEED_MERGE_WINDOW_DAYS = 90;
export const SEED_MIN_EXTERNAL_MERGE_RATIO = 0.2;
/** No merge at all in this many days means the maintainer went quiet. */
export const SEED_INACTIVITY_DAYS = 30;
/** Share of external PRs in the merge window that are bot or bounty races. */
export const SEED_MAX_RACE_SHARE = 0.4;
/** Recent external PRs sampled, and the ceiling on their median first response. */
export const SEED_FIRST_RESPONSE_SAMPLE = 5;
export const SEED_MAX_FIRST_RESPONSE_DAYS = 14;
/** User repos whose SBOM is read per run, and dependency seeds kept. */
export const SEED_MAX_DEP_SOURCE_REPOS = 5;
export const SEED_MAX_DEP_SEEDS = 10;
/** Activity seeds kept per language and overall; search results cached a day. */
export const SEED_ACTIVITY_PER_LANGUAGE = 3;
export const SEED_MAX_ACTIVITY_SEEDS = 10;
export const SEED_ACTIVITY_TTL_MS = 24 * 60 * 60 * 1000;
const SEED_ACTIVITY_PUSHED_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const INSIDER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const RACE_MARKER_RE = /bounty|algora|opire|\/claim|resolves via agent/i;
/** Dependency and housekeeping bots: routine, not an agent race. */
const ROUTINE_BOT_RE =
  /^(dependabot|renovate|pre-commit-ci|github-actions|greenkeeper|snyk-bot|allcontributors|release-please)/i;

type SeedUser = { login?: string; type?: string } | null | undefined;

export interface SeedPR {
  number?: number;
  title?: string;
  created_at?: string;
  merged_at?: string | null;
  closed_at?: string | null;
  author_association?: string;
  user?: SeedUser;
  labels?: { name?: string }[];
}

/** Seed repos from one source; `rateLimitHit` when a rate limit cut it short. */
export interface SeedRepos {
  repos: string[];
  rateLimitHit: boolean;
}

export interface SeedHealth {
  passes: boolean;
  reason: string;
}

const isBot = (user: SeedUser) =>
  user?.type === "Bot" || (user?.login ?? "").endsWith("[bot]");

/** Non-insider PRs closed inside the merge window, bots included. */
function windowedOutsidePRs(closedPRs: SeedPR[], now: Date): SeedPR[] {
  const since = now.getTime() - SEED_MERGE_WINDOW_DAYS * DAY_MS;
  return closedPRs.filter(
    (pr) =>
      (pr.closed_at ? new Date(pr.closed_at).getTime() : 0) >= since &&
      !INSIDER_ASSOCIATIONS.has(pr.author_association ?? ""),
  );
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
  const activeSince = now.getTime() - SEED_INACTIVITY_DAYS * DAY_MS;
  if (
    !closedPRs.some(
      (pr) => pr.merged_at && new Date(pr.merged_at).getTime() >= activeSince,
    )
  ) {
    return {
      passes: false,
      reason: `maintainer inactive: no merges in ${SEED_INACTIVITY_DAYS}d`,
    };
  }
  const outside = windowedOutsidePRs(closedPRs, now);
  const external = outside.filter((pr) => !isBot(pr.user));
  const merged = external.filter((pr) => pr.merged_at).length;
  if (merged === 0) {
    return {
      passes: false,
      reason: `no external merges in ${SEED_MERGE_WINDOW_DAYS}d`,
    };
  }
  const raced = outside.filter(
    (pr) =>
      (isBot(pr.user) && !ROUTINE_BOT_RE.test(pr.user?.login ?? "")) ||
      RACE_MARKER_RE.test(
        [pr.title ?? "", ...(pr.labels ?? []).map((l) => l.name ?? "")].join(
          "\n",
        ),
      ),
  ).length;
  const raceShare = raced / outside.length;
  if (raceShare >= SEED_MAX_RACE_SHARE) {
    return {
      passes: false,
      reason: `bot/bounty race: ${Math.round(raceShare * 100)}% of external PRs`,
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

/**
 * Median days from opening to the first non-bot review or comment by someone
 * other than the author, or to the merge (a maintainer merging without a
 * word still responded), over the most recent external PRs; a PR with no
 * response counts as Infinity.
 */
async function medianFirstResponseDays(
  octokit: Octokit,
  owner: string,
  repo: string,
  closedPRs: SeedPR[],
): Promise<number> {
  const sample = windowedOutsidePRs(closedPRs, new Date())
    .filter((pr) => !isBot(pr.user) && pr.number && pr.created_at)
    .sort((a, b) => (b.closed_at ?? "").localeCompare(a.closed_at ?? ""))
    .slice(0, SEED_FIRST_RESPONSE_SAMPLE);
  if (sample.length === 0) return 0;
  const days = await Promise.all(
    sample.map(async (pr) => {
      const [reviews, comments] = await Promise.all([
        octokit.pulls.listReviews({
          owner,
          repo,
          pull_number: pr.number!,
          per_page: 30,
        }),
        octokit.issues.listComments({
          owner,
          repo,
          issue_number: pr.number!,
          per_page: 30,
        }),
      ]);
      const responses = [
        ...reviews.data.map((r) => ({ user: r.user, at: r.submitted_at })),
        ...comments.data.map((c) => ({ user: c.user, at: c.created_at })),
      ]
        .filter(
          (r) =>
            r.at && r.user && !isBot(r.user) && r.user.login !== pr.user?.login,
        )
        .map((r) => new Date(r.at!).getTime());
      if (pr.merged_at) responses.push(new Date(pr.merged_at).getTime());
      return responses.length
        ? (Math.min(...responses) - new Date(pr.created_at!).getTime()) / DAY_MS
        : Infinity;
    }),
  );
  days.sort((a, b) => (a === b ? 0 : a - b));
  const mid = days.length >> 1;
  return days.length % 2 ? days[mid]! : (days[mid - 1]! + days[mid]!) / 2;
}

/**
 * Health gate for one seed repo, cached for {@link SEED_HEALTH_TTL_MS}. When
 * the first-response check fails the repo passes on the cheap checks, but that
 * verdict is not cached. Auth errors and rate limits propagate.
 */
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
  const prs = data as SeedPR[];
  let verdict = evaluateSeedHealth(createdAt, prs);
  let conclusive = true;
  if (verdict.passes) {
    try {
      const median = await medianFirstResponseDays(octokit, owner!, repo!, prs);
      if (median > SEED_MAX_FIRST_RESPONSE_DAYS) {
        verdict = {
          passes: false,
          reason: `median first response ${Number.isFinite(median) ? `${median.toFixed(1)}d` : "never"}`,
        };
      }
    } catch (error) {
      // Skip this signal rather than drop a repo the cheap checks passed.
      rethrowIfFatal(error);
      conclusive = false;
      debug(
        MODULE,
        `${fullName}: first-response skipped: ${errorMessage(error)}`,
      );
    }
  }
  debug(
    MODULE,
    `${fullName}: ${verdict.passes ? "pass" : "drop"} (${verdict.reason})`,
  );
  if (conclusive) cache.set(key, "", verdict.passes, SEED_HEALTH_TTL_MS);
  return verdict.passes;
}

/**
 * Healthy, recently pushed repos in the orgs behind `mergedPRRepos`, minus
 * `exclude` (lowercased full names). Reads {@link SEED_MAX_ORGS} orgs per run;
 * `orgOffset` picks the window, so consecutive runs reach all of them.
 * Accounts that aren't orgs 404 on the org listing and are skipped. Auth
 * errors propagate; a rate limit stops the walk and returns what was found.
 */
export async function fetchOrgSeedRepos(
  octokit: Octokit,
  mergedPRRepos: string[],
  exclude: Set<string>,
  minStars: number,
  orgOffset = 0,
  cache?: HttpCache,
): Promise<SeedRepos> {
  const owners = rotatingWindow(
    [...new Set(mergedPRRepos.map((r) => r.split("/")[0]!).filter(Boolean))],
    SEED_MAX_ORGS,
    orgOffset,
  );
  const seeds: string[] = [];
  let rateLimitHit = false;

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
        rateLimitHit = true;
        break;
      }
      debug(MODULE, `Skipping seed org ${org}: ${errorMessage(error)}`);
    }
  }
  return { repos: seeds, rateLimitHit };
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

/** npm registry lookups per run that miss the cache. */
export const SEED_MAX_NPM_LOOKUPS = 60;
/** Prefix marking an unresolved npm package in the cached SBOM dependency list. */
const NPM_DEP_PREFIX = "npm:";

/**
 * npm package name for an SBOM package with a `pkg:npm` purl (scope decoded,
 * version dropped), else null. `pkg:githubactions` packages are CI actions,
 * never dependencies, and are not matched.
 */
export function npmNameFromSbomPackage(pkg: SbomPackage): string | null {
  for (const ref of pkg.externalRefs ?? []) {
    if (ref.referenceType !== "purl") continue;
    const m = ref.referenceLocator?.match(/^pkg:npm\/([^?#]+)/i);
    if (!m) continue;
    let name: string;
    try {
      name = decodeURIComponent(m[1]!);
    } catch {
      continue;
    }
    // The version follows the first "@" after a leading scope "@".
    const at = name.indexOf("@", 1);
    return at === -1 ? name : name.slice(0, at);
  }
  return null;
}

/**
 * GitHub `owner/repo` from an npm manifest's `repository` field (string or
 * `{ url }`): github.com URLs in https, git+https, git://, ssh and `.git`
 * forms, plus the `owner/repo` and `github:owner/repo` shorthands.
 */
export function githubRepoFromNpmRepository(
  repository: unknown,
): string | null {
  const raw =
    typeof repository === "string"
      ? repository
      : (repository as { url?: unknown } | null)?.url;
  if (typeof raw !== "string") return null;
  const url = raw.match(GITHUB_URL_RE);
  if (url) return `${url[1]}/${url[2]}`;
  const short = raw.match(/^(?:github:)?([\w.-]+)\/([\w.-]+)$/);
  return short ? `${short[1]}/${short[2]}` : null;
}

/**
 * GitHub repo of an npm package from the registry's `latest` manifest, cached
 * (misses included) for {@link SEED_HEALTH_TTL_MS}. Uncached lookups draw on
 * `budget`; when it is spent, or on a network error, returns null quietly.
 */
async function npmPackageRepo(
  name: string,
  budget: { left: number },
  cache: HttpCache = getHttpCache(),
): Promise<string | null> {
  const key = versionedCacheKey(`seed-npm:${name.toLowerCase()}`);
  const cached = cache.getEntryIfFresh(key, SEED_HEALTH_TTL_MS);
  if (cached) return typeof cached.body === "string" ? cached.body : null;
  if (budget.left <= 0) return null;
  budget.left--;

  try {
    const res = await fetch(
      `https://registry.npmjs.org/${name.replace("/", "%2f")}/latest`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (res.status === 404) {
      cache.set(key, "", null, SEED_HEALTH_TTL_MS);
      return null;
    }
    if (!res.ok) {
      debug(MODULE, `npm registry ${res.status} for ${name}`);
      return null;
    }
    const manifest = (await res.json()) as { repository?: unknown };
    const repo = githubRepoFromNpmRepository(manifest.repository);
    cache.set(key, "", repo, SEED_HEALTH_TTL_MS);
    return repo;
  } catch (error) {
    debug(MODULE, `npm registry lookup ${name}: ${errorMessage(error)}`);
    return null;
  }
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

/** Polls of a generated SBOM report before giving up for this run, and the wait between them. */
export const SBOM_REPORT_ATTEMPTS = 4;
const SBOM_REPORT_RETRY_MS = 2000;
/**
 * A report requested this recently may still be generating, so a "not ready"
 * answer is no reason to request another one.
 */
const SBOM_REPORT_PENDING_MS = 60 * 60 * 1000;

/**
 * The bare SPDX document from a generated SBOM report, or null when the report
 * is still not ready (202 or 404) after `attempts` polls.
 */
async function fetchSbomReport(
  octokit: Octokit,
  sbomUrl: string,
  wait: (ms: number) => Promise<void>,
  attempts = SBOM_REPORT_ATTEMPTS,
): Promise<{ packages?: SbomPackage[] } | null> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await wait(SBOM_REPORT_RETRY_MS);
    try {
      const res = await octokit.request(`GET ${sbomUrl}`);
      if (res.status !== 202) {
        // fetch-report serves the document as text/plain, so Octokit returns a string.
        const data: unknown =
          typeof res.data === "string" ? JSON.parse(res.data) : res.data;
        return data as { packages?: SbomPackage[] };
      }
    } catch (error) {
      if (getHttpStatusCode(error) !== 404 || isRateLimitError(error)) {
        throw error;
      }
    }
  }
  return null;
}

/**
 * GitHub repos one repo's SBOM depends on, plus `npm:<name>` entries for npm
 * packages still to resolve, cached for {@link SEED_HEALTH_TTL_MS}. A report
 * that is not ready in time yields nothing, and its URL is kept so the next
 * run picks it up instead of requesting a new one.
 */
async function sbomDependencyRepos(
  octokit: Octokit,
  fullName: string,
  cache: HttpCache = getHttpCache(),
  wait: (ms: number) => Promise<void> = sleep,
): Promise<string[]> {
  const key = versionedCacheKey(`seed-sbom:${fullName.toLowerCase()}`);
  const cached = cache.getEntryIfFresh(key, SEED_HEALTH_TTL_MS);
  if (cached && Array.isArray(cached.body)) return cached.body as string[];

  const [owner, repo] = fullName.split("/");
  const pendingKey = versionedCacheKey(
    `seed-sbom-url:${fullName.toLowerCase()}`,
  );
  const pendingUrl = cache.getEntryIfFresh(
    pendingKey,
    SEED_HEALTH_TTL_MS,
  )?.body;
  let doc: { packages?: SbomPackage[] } | null = null;
  if (typeof pendingUrl === "string") {
    const recent =
      cache.getEntryIfFresh(pendingKey, SBOM_REPORT_PENDING_MS) !== null;
    try {
      doc = await fetchSbomReport(
        octokit,
        pendingUrl,
        wait,
        recent ? SBOM_REPORT_ATTEMPTS : 1,
      );
      if (!doc && recent) return [];
    } catch (error) {
      rethrowIfFatal(error);
      // An outage says nothing about the report; try its URL again next run.
      const status = getHttpStatusCode(error);
      if (status === undefined || status >= 500) throw error;
      debug(
        MODULE,
        `Pending SBOM report for ${fullName} is gone: ${errorMessage(error)}`,
      );
    }
  }

  if (!doc) {
    let sbomUrl: string | undefined;
    try {
      const { data } = await octokit.request(
        "GET /repos/{owner}/{repo}/dependency-graph/sbom/generate-report",
        { owner: owner!, repo: repo! },
      );
      sbomUrl = (data as { sbom_url?: string }).sbom_url;
    } catch (error) {
      const status = getHttpStatusCode(error);
      // Dependency graph disabled (403) or unavailable (404): remember "none".
      // Only this call says so; the same status from the download does not.
      if ((status !== 403 && status !== 404) || isRateLimitError(error)) {
        throw error;
      }
      debug(MODULE, `No SBOM for ${fullName}: ${errorMessage(error)}`);
      cache.set(key, "", [], SEED_HEALTH_TTL_MS);
      return [];
    }
    if (sbomUrl) {
      cache.set(pendingKey, "", sbomUrl, SEED_HEALTH_TTL_MS);
      doc = await fetchSbomReport(octokit, sbomUrl, wait);
    }
    if (!doc) {
      debug(MODULE, `SBOM report for ${fullName} not ready; skipping`);
      return [];
    }
  }

  const refs = (doc.packages ?? []).map((pkg) => {
    const repo = githubRepoFromSbomPackage(pkg);
    if (repo) return repo;
    const npm = npmNameFromSbomPackage(pkg);
    return npm ? `${NPM_DEP_PREFIX}${npm}` : null;
  });
  const deps = [...new Set(refs.filter((r): r is string => r !== null))];
  cache.set(key, "", deps, SEED_HEALTH_TTL_MS);
  return deps;
}

/**
 * Healthy repos that the user's own recently pushed repos depend on, per
 * GitHub's dependency-graph SBOM, minus `exclude` (lowercased full names) and
 * the user's own repos. Auth errors propagate; a rate limit stops the walk
 * and returns what was found; a missing or disabled SBOM is skipped. `wait`
 * paces SBOM report polls (injected so tests do not sleep).
 */
export async function fetchDependencySeedRepos(
  octokit: Octokit,
  exclude: Set<string>,
  minStars: number,
  cache?: HttpCache,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<SeedRepos> {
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
    return {
      repos: [],
      rateLimitHit: stopsSeedWalk(
        error,
        "listing own repos for dependency seeds",
      ),
    };
  }

  const skip = new Set([...exclude, ...sources.map((s) => s.toLowerCase())]);
  const candidates = new Map<string, string>();
  const npmBudget = { left: SEED_MAX_NPM_LOOKUPS };
  for (const source of sources) {
    try {
      for (const ref of await sbomDependencyRepos(
        octokit,
        source,
        cache,
        wait,
      )) {
        if (candidates.size >= SEED_MAX_DEP_SEEDS * 3) break;
        const dep = ref.startsWith(NPM_DEP_PREFIX)
          ? await npmPackageRepo(
              ref.slice(NPM_DEP_PREFIX.length),
              npmBudget,
              cache,
            )
          : ref;
        if (!dep) continue;
        const lower = dep.toLowerCase();
        if (!skip.has(lower) && !candidates.has(lower)) {
          candidates.set(lower, dep);
        }
      }
    } catch (error) {
      if (stopsSeedWalk(error, `reading SBOM of ${source}`)) {
        return { repos: [], rateLimitHit: true };
      }
    }
  }

  const seeds: string[] = [];
  let rateLimitHit = false;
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
      if (stopsSeedWalk(error, `dependency seed ${dep}`)) {
        rateLimitHit = true;
        break;
      }
    }
  }
  return { repos: seeds, rateLimitHit };
}

interface ActivityRepo {
  full_name: string;
  created_at?: string | null;
}

/**
 * Healthy public repos per language in `languages` (`any` is skipped), pushed
 * in the last week with at least `minStars`, most recently updated first,
 * minus `exclude` (lowercased full names). One Search API call per language,
 * cached for {@link SEED_ACTIVITY_TTL_MS} and paced by `tracker`; when the
 * search quota is spent the walk stops quietly. Auth errors propagate.
 */
export async function fetchActivitySeedRepos(
  octokit: Octokit,
  languages: string[],
  exclude: Set<string>,
  minStars: number,
  tracker: SearchBudgetTracker,
  cache: HttpCache = getHttpCache(),
): Promise<SeedRepos> {
  const seeds: string[] = [];
  let rateLimitHit = false;
  const seen = new Set(exclude);
  const langs = [...new Set(languages.map((l) => l.toLowerCase()))].filter(
    (l) => l && l !== "any",
  );

  for (const lang of langs) {
    if (seeds.length >= SEED_MAX_ACTIVITY_SEEDS) break;
    const key = versionedCacheKey(`seed-activity:${lang}:${minStars}`);
    const cached = cache.getEntryIfFresh(key, SEED_ACTIVITY_TTL_MS);
    let repos: ActivityRepo[];
    if (cached && Array.isArray(cached.body)) {
      repos = cached.body as ActivityRepo[];
    } else {
      if (!tracker.canAfford(1)) {
        debug(MODULE, `Search budget spent; skipping activity seeds`);
        break;
      }
      const pushed = new Date(Date.now() - SEED_ACTIVITY_PUSHED_DAYS * DAY_MS)
        .toISOString()
        .slice(0, 10);
      try {
        await tracker.waitForBudget();
        try {
          const { data } = await octokit.search.repos({
            q: `${languageQualifier(lang)} stars:>=${minStars} pushed:>=${pushed} archived:false fork:false is:public`,
            sort: "updated",
            order: "desc",
            per_page: 20,
          });
          repos = data.items
            .filter((r) => !r.archived && !r.fork && !r.private)
            .map((r) => ({ full_name: r.full_name, created_at: r.created_at }));
        } finally {
          tracker.recordCall();
        }
      } catch (error) {
        if (stopsSeedWalk(error, `activity search for ${lang}`)) {
          rateLimitHit = true;
          break;
        }
        continue;
      }
      cache.set(key, "", repos);
    }

    let kept = 0;
    for (const r of repos) {
      if (kept >= SEED_ACTIVITY_PER_LANGUAGE) break;
      if (seeds.length >= SEED_MAX_ACTIVITY_SEEDS) break;
      const lower = r.full_name.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      try {
        if (
          !(await passesSeedHealthGate(
            octokit,
            r.full_name,
            r.created_at,
            cache,
          ))
        ) {
          continue;
        }
      } catch (error) {
        if (stopsSeedWalk(error, `activity seed ${r.full_name}`)) {
          return { repos: seeds, rateLimitHit: true };
        }
        continue;
      }
      seeds.push(r.full_name);
      kept++;
    }
  }
  return { repos: seeds, rateLimitHit };
}
