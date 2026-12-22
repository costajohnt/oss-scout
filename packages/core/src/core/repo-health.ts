/**
 * Repo Health — project health checks and contribution guidelines fetching.
 *
 * Extracted from issue-vetting.ts to isolate repo-level checks
 * from issue-level eligibility logic.
 */

import { Octokit } from "@octokit/rest";
import { daysBetween } from "./utils.js";
import { type ContributionGuidelines, type ProjectHealth } from "./types.js";
import {
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
  rethrowIfFatal,
} from "./errors.js";
import { warn } from "./logger.js";
import {
  getHttpCache,
  cachedRequest,
  cachedTimeBased,
  versionedCacheKey,
} from "./http-cache.js";
import { probeRepoFile } from "./probe-repo-file.js";

const MODULE = "repo-health";

/** Window for measuring repo-wide merge behavior. */
const MERGE_WINDOW_DAYS = 90;

/**
 * Repo-intrinsic merge signal: how much outside work a repo actually merges,
 * measured from repo-wide PR history over the last 90 days (#248/#249/#1575) —
 * NOT the viewer's own contribution relationship. One GraphQL query with two
 * aliased issueCount searches (merged, closed-unmerged), so it draws from the
 * 5000-point GraphQL bucket instead of the 30/min REST Search bucket it used to
 * drain (two Search calls per repo); the result is cached with the
 * surrounding health snapshot, so repeated candidates from one repo pay nothing.
 *
 * Errors are NOT swallowed here: they propagate to checkProjectHealth's outer
 * catch, which turns the whole snapshot into `checkFailed` (and, crucially, does
 * not cache it) so a transient search blip self-heals on the next call. Handling
 * the error here and returning nulls instead would pin an inconclusive signal in
 * the 4h health cache for the whole repo. `recentMergedPRCount` is therefore
 * always a real number on the success path; `recentMergeRate` is null only when
 * there were genuinely no closed PRs in the window.
 */
async function fetchRepoMergeStats(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<{ recentMergedPRCount: number; recentMergeRate: number | null }> {
  const since = new Date(Date.now() - MERGE_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  const scope = `repo:${owner}/${repo} is:pr closed:>=${since}`;
  const data = await octokit.graphql<{
    merged: { issueCount: number };
    closedUnmerged: { issueCount: number };
  }>(
    `query repoMergeStats($merged: String!, $closedUnmerged: String!) {
      merged: search(type: ISSUE, query: $merged, first: 0) { issueCount }
      closedUnmerged: search(type: ISSUE, query: $closedUnmerged, first: 0) { issueCount }
    }`,
    {
      merged: `${scope} is:merged`,
      closedUnmerged: `${scope} is:unmerged is:closed`,
    },
  );
  const merged = data.merged.issueCount;
  const closedUnmerged = data.closedUnmerged.issueCount;
  const denom = merged + closedUnmerged;
  return {
    recentMergedPRCount: merged,
    recentMergeRate: denom > 0 ? merged / denom : null,
  };
}

// ── Cache for contribution guidelines ──

const guidelinesCache = new Map<
  string,
  { guidelines: ContributionGuidelines | undefined; fetchedAt: number }
>();

/** TTL for cached contribution guidelines (1 hour). */
const CACHE_TTL_MS = 60 * 60 * 1000;

/** TTL for cached project health results (4 hours). Health data (stars, commits, CI) changes slowly. */
const HEALTH_CACHE_TTL_MS = 4 * 60 * 60 * 1000;

/** Max entries in the guidelines cache before pruning. */
const CACHE_MAX_SIZE = 100;

/** Remove expired and excess entries from the guidelines cache. */
function pruneCache(): void {
  const now = Date.now();

  // First, remove expired entries (older than CACHE_TTL_MS)
  for (const [key, value] of guidelinesCache.entries()) {
    if (now - value.fetchedAt > CACHE_TTL_MS) {
      guidelinesCache.delete(key);
    }
  }

  // Then, if still over size limit, remove oldest entries
  if (guidelinesCache.size > CACHE_MAX_SIZE) {
    const entries = Array.from(guidelinesCache.entries()).sort(
      (a, b) => a[1].fetchedAt - b[1].fetchedAt,
    );

    const toRemove = entries.slice(0, guidelinesCache.size - CACHE_MAX_SIZE);
    for (const [key] of toRemove) {
      guidelinesCache.delete(key);
    }
  }
}

// ── Project health ──

/**
 * Check the health of a GitHub project: recent commits, CI status, star/fork counts.
 * Results are cached for HEALTH_CACHE_TTL_MS (4 hours).
 */
export async function checkProjectHealth(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<ProjectHealth> {
  const cache = getHttpCache();
  // Versioned (#158): the cached ProjectHealth is read back with an unchecked
  // cast, and its shape has changed before (#248 added recentMergedPRCount) —
  // a stale-shaped entry degraded every approve to needs_review for the
  // cache TTL (#285).
  const healthCacheKey = versionedCacheKey(`health:${owner}/${repo}`);

  try {
    return await cachedTimeBased(
      cache,
      healthCacheKey,
      HEALTH_CACHE_TTL_MS,
      async () => {
        // Get repo info (with ETag caching — repo metadata changes infrequently)
        const url = `/repos/${owner}/${repo}`;
        const repoData = await cachedRequest(
          cache,
          url,
          (headers) =>
            octokit.repos.get({ owner, repo, headers }) as Promise<{
              data: {
                open_issues_count: number;
                pushed_at: string;
                stargazers_count: number;
                forks_count: number;
                language: string | null;
              };
              headers: Record<string, string>;
            }>,
        );

        // Get recent commits (ETag-cached — an unchanged tip revalidates as a
        // free 304 once the surrounding health TTL expires).
        const commitsUrl = `/repos/${owner}/${repo}/commits?per_page=1`;
        const commits = await cachedRequest(
          cache,
          commitsUrl,
          (headers) =>
            octokit.repos.listCommits({
              owner,
              repo,
              per_page: 1,
              headers,
            }) as Promise<{
              data: Array<{
                commit?: {
                  author?: { date?: string } | null;
                  committer?: { date?: string } | null;
                } | null;
              }>;
              headers: Record<string, string>;
            }>,
        );

        const lastCommit = commits[0];
        // Committer date, not author date: a commit written weeks ago and
        // rebase-merged today is activity today (#431).
        const lastCommitAt =
          lastCommit?.commit?.committer?.date ||
          lastCommit?.commit?.author?.date ||
          repoData.pushed_at;
        const daysSinceLastCommit = daysBetween(new Date(lastCommitAt));

        const ciStatus: "passing" | "failing" | "unknown" = "unknown";

        const mergeStats = await fetchRepoMergeStats(octokit, owner, repo);

        return {
          repo: `${owner}/${repo}`,
          lastCommitAt,
          daysSinceLastCommit,
          openIssuesCount: repoData.open_issues_count,
          avgIssueResponseDays: 0, // Would need more API calls to calculate
          ciStatus,
          isActive: daysSinceLastCommit < 30,
          stargazersCount: repoData.stargazers_count,
          forksCount: repoData.forks_count,
          language: repoData.language,
          recentMergedPRCount: mergeStats.recentMergedPRCount,
          recentMergeRate: mergeStats.recentMergeRate,
        };
      },
    );
  } catch (error) {
    rethrowIfFatal(error);
    const errMsg = errorMessage(error);
    warn(
      MODULE,
      `Error checking project health for ${owner}/${repo}: ${errMsg}`,
    );
    // The check failed: only the repo and the reason are known. The
    // discriminated ProjectHealth type intentionally has no place for the
    // neutral-default snapshot fields this used to fabricate (#158).
    return {
      repo: `${owner}/${repo}`,
      checkFailed: true,
      failureReason: errMsg,
    };
  }
}

// ── Contribution guidelines ──

/**
 * Fetch and parse CONTRIBUTING.md (or variants) from a GitHub repo.
 * Probes multiple paths in parallel: CONTRIBUTING.md, .github/CONTRIBUTING.md,
 * docs/CONTRIBUTING.md, contributing.md. Results are cached for CACHE_TTL_MS.
 */
export async function fetchContributionGuidelines(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<ContributionGuidelines | undefined> {
  const cacheKey = `${owner}/${repo}`;

  // Check cache first
  const cached = guidelinesCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.guidelines;
  }

  // Concurrent vets of issues from one repo share a single probe (#124)
  const inflight = guidelinesInflight.get(cacheKey);
  if (inflight) return inflight;
  const promise = fetchContributionGuidelinesUncached(octokit, owner, repo);
  guidelinesInflight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    guidelinesInflight.delete(cacheKey);
  }
}

const guidelinesInflight = new Map<
  string,
  Promise<ContributionGuidelines | undefined>
>();

async function fetchContributionGuidelinesUncached(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<ContributionGuidelines | undefined> {
  const cacheKey = `${owner}/${repo}`;

  const filesToCheck = [
    "CONTRIBUTING.md",
    ".github/CONTRIBUTING.md",
    "docs/CONTRIBUTING.md",
    "contributing.md",
  ];

  // Probe all paths in parallel — take the first success in priority order.
  // probeRepoFile rethrows 401/rate-limit, so those still surface here as
  // rejected results for the pre-scan below; 404s and 5xx come back as a null
  // text (the primitive warns on 5xx, so no extra warn is needed here).
  const results = await Promise.allSettled(
    filesToCheck.map((file) => probeRepoFile(octokit, owner, repo, file)),
  );

  // Pre-scan: auth/rate-limit must propagate even if a faster probe succeeded —
  // otherwise a path-restricted token that 401s on .github/CONTRIBUTING.md but
  // wins on CONTRIBUTING.md would silently hide the auth misconfiguration.
  for (const result of results) {
    if (result.status !== "rejected") continue;
    if (
      getHttpStatusCode(result.reason) === 401 ||
      isRateLimitError(result.reason)
    ) {
      throw result.reason;
    }
  }

  for (const result of results) {
    if (result.status === "fulfilled" && result.value.text) {
      const guidelines = parseContributionGuidelines(result.value.text);
      guidelinesCache.set(cacheKey, { guidelines, fetchedAt: Date.now() });
      pruneCache();
      return guidelines;
    }
  }

  // Cache the negative result too, unless a probe failed transiently (5xx,
  // network): a blip must not pin "no CONTRIBUTING" for an hour (audit L8).
  const transient = results.some(
    (r) => r.status === "fulfilled" && r.value.transient,
  );
  if (!transient) {
    guidelinesCache.set(cacheKey, {
      guidelines: undefined,
      fetchedAt: Date.now(),
    });
    pruneCache();
  }
  return undefined;
}

// Word boundary matters: a bare substring check matches "class", "clang", etc.
const CLA = String.raw`(?:cla|contributor license agreement)\b`;
const CLA_MENTION = new RegExp(String.raw`\b${CLA}`);
/** "no CLA is required", "you don't need to sign a CLA", "a CLA is not required". */
const CLA_NEGATED = new RegExp(
  [
    String.raw`\bno (?:(?:signed|formal|separate|additional) )?${CLA}`,
    String.raw`(?:\bnot|n't) (?:(?:currently|yet) )?(?:require|need|have|use|ask)\b[^.]{0,60}\b${CLA}`,
    String.raw`\b${CLA}[^.]{0,40}(?:\bnot|n't) (?:(?:currently|be) )?(?:required|needed|necessary|require|need)\b`,
  ].join("|"),
);
/** "You don't need to sign the CLA again", "... for typo fixes": it exists. */
const CLA_EXCEPTION = /\b(?:again|if|unless|until|for|when)\b/;

/** True when some sentence mentions a CLA without ruling it out. */
function requiresCla(lowerContent: string): boolean {
  return lowerContent
    .split(/[.!?]\s|\n[ \t]*\n/)
    .map((sentence) => sentence.replace(/\s+/g, " "))
    .some(
      (sentence) =>
        CLA_MENTION.test(sentence) &&
        (!CLA_NEGATED.test(sentence) || CLA_EXCEPTION.test(sentence)),
    );
}

/**
 * Parse the raw content of a CONTRIBUTING.md file to extract structured guidelines:
 * branch naming, commit format, test framework, linter, formatter, CLA requirement.
 */
function parseContributionGuidelines(content: string): ContributionGuidelines {
  const guidelines: ContributionGuidelines = {
    rawContent: content,
  };

  const lowerContent = content.toLowerCase();

  // Detect branch naming conventions. CONTRIBUTING.md is attacker-controlled
  // (it belongs to the repo being vetted): the unbounded [^\n]* pair forced
  // quadratic backtracking on a long quote-less line, stalling the vet
  // (#152). Bounded quantifiers keep the scan linear-ish; real conventions
  // sit well inside 200 chars of their keyword.
  if (lowerContent.includes("branch")) {
    const branchMatch = content.match(
      /branch[^\n]{0,200}?(?:named?|format|convention)[^\n]{0,200}?[`"]([^`"\n]{1,100})[`"]/i,
    );
    if (branchMatch) {
      guidelines.branchNamingConvention = branchMatch[1];
    }
  }

  // Detect commit message format
  if (lowerContent.includes("conventional commit")) {
    guidelines.commitMessageFormat = "conventional commits";
  } else if (lowerContent.includes("commit message")) {
    const commitMatch = content.match(
      /commit message[^\n]{0,200}?[`"]([^`"\n]{1,100})[`"]/i,
    );
    if (commitMatch) {
      guidelines.commitMessageFormat = commitMatch[1];
    }
  }

  // Whole names only, so "perspective" is not RSpec (#440). The "rc" suffix
  // covers ".eslintrc" and ".prettierrc".
  const mentions = (tool: string): boolean =>
    new RegExp(`(?<![a-z])${tool}(?:rc)?(?![a-z])`).test(lowerContent);

  // Detect test framework
  if (mentions("jest")) guidelines.testFramework = "Jest";
  else if (mentions("rspec")) guidelines.testFramework = "RSpec";
  else if (mentions("pytest")) guidelines.testFramework = "pytest";
  else if (mentions("mocha")) guidelines.testFramework = "Mocha";

  // Detect linter
  if (mentions("eslint")) guidelines.linter = "ESLint";
  else if (mentions("rubocop")) guidelines.linter = "RuboCop";
  else if (mentions("prettier")) guidelines.formatter = "Prettier";

  if (requiresCla(lowerContent)) {
    guidelines.claRequired = true;
  }

  return guidelines;
}
