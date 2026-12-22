/**
 * Search Phases — utilities and infrastructure for multi-phase issue search.
 *
 * Extracted from issue-discovery.ts to isolate search helpers,
 * caching, spam-filtering, and batched repo search logic.
 */

import { Octokit } from "@octokit/rest";
import {
  type SearchPriority,
  type IssueCandidate,
  type IssueScope,
  SCOPE_LABELS,
} from "./types.js";
import { errorMessage, getHttpStatusCode, isRateLimitError } from "./errors.js";
import { debug, warn } from "./logger.js";
import { getHttpCache, versionedCacheKey } from "./http-cache.js";
import {
  type GitHubSearchItem,
  detectLabelFarmingRepos,
  isViable,
  VET_ATTEMPTS_PER_RESULT,
} from "./issue-filtering.js";
import { IssueVetter } from "./issue-vetting.js";
import { extractRepoFromUrl, sleep } from "./utils.js";
import {
  getSearchBudgetTracker,
  type SearchBudgetTracker,
} from "./search-budget.js";
import { graphqlSearchIssues, graphqlSearchRepos } from "./issue-graphql.js";

const MODULE = "search-phases";

/** Delay between search API calls to avoid GitHub's secondary rate limit (~30 req/min).
 * Set to 2000ms as a safety floor (max 30/min at the limit). The SearchBudgetTracker
 * adds additional adaptive delays when needed. */
const INTER_QUERY_DELAY_MS = 2000;

/**
 * Max candidates kept per repo in the known-repo phases (Phase 0 merged-PR,
 * Phase 1 starred). Matches the final `applyPerRepoCap(viableFirst, 2)` in
 * issue-discovery.ts: returning more than 2 per repo is wasted work because
 * the surplus is discarded there, and it let a single productive repo fill
 * the whole phase cap so the remaining repos were never queried.
 */
export const KNOWN_REPO_PER_REPO_CAP = 2;

/**
 * Delay between broad GraphQL search queries (orgs-phase and Phase 2
 * language fan-out loops). GraphQL `search` bills the points bucket (5000/hr)
 * rather than the REST Search bucket (30/min), so it does not need the 2000ms
 * secondary-rate-limit floor the REST paths use — a lighter 500ms pace keeps
 * the loops civil without the old broad-phase stall.
 */
const GRAPHQL_INTER_QUERY_DELAY_MS = 500;

/**
 * Count of broad GraphQL `search` queries actually issued (cache misses that
 * reached GraphQL) since the last reset. Threaded into the final search
 * summary so the GraphQL points spend is observable alongside the REST Search
 * call count. Module-level to keep the call sites simple; reset per search run.
 */
let graphqlSearchQueryCount = 0;

/** Read the broad GraphQL search query count for the current run. */
export function getGraphQLSearchQueryCount(): number {
  return graphqlSearchQueryCount;
}

/** Reset the broad GraphQL search query counter at the start of a search run. */
export function resetGraphQLSearchQueryCount(): void {
  graphqlSearchQueryCount = 0;
}

// ── Pure utilities ──

/**
 * Build a GitHub Search API label filter from a list of labels.
 *
 * Emits the comma form `label:"a","b"`, which GitHub evaluates as a real OR
 * (live: 48,032 + 43,912 - 10,657 = 81,287 for the two default labels). The
 * parenthesized `(label:"a" OR label:"b")` group is mis-parsed by issue
 * search and returned about 3 percent of the true matches. The comma form is
 * one qualifier, so it consumes none of GitHub's boolean operators.
 */
function buildLabelQuery(labels: string[]): string {
  if (labels.length === 0) return "";
  return `label:${labels.map((l) => JSON.stringify(l)).join(",")}`;
}

/**
 * `language:` search qualifier. Always quoted: without quotes
 * `language:Jupyter Notebook` means language "Jupyter" plus the word
 * "Notebook" (#418).
 */
export function languageQualifier(language: string): string {
  return `language:${JSON.stringify(language)}`;
}

/** Resolve scope tiers into a flat label list, merged with custom labels. */
export function buildEffectiveLabels(
  scopes: IssueScope[],
  customLabels: string[],
): string[] {
  const labels = new Set<string>();
  for (const scope of scopes) {
    for (const label of SCOPE_LABELS[scope] ?? []) labels.add(label);
  }
  for (const label of customLabels) labels.add(label);
  return [...labels];
}

/** Round-robin interleave multiple arrays. */
export function interleaveArrays<T>(arrays: T[][]): T[] {
  const result: T[] = [];
  const maxLen = Math.max(...arrays.map((a) => a.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const arr of arrays) {
      if (i < arr.length) result.push(arr[i]);
    }
  }
  return result;
}

// ── Search caching ──

/** TTL for cached search API results (15 minutes). */
const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * Wrap octokit.search.issuesAndPullRequests with time-based caching.
 * Repeated identical queries within SEARCH_CACHE_TTL_MS return cached results
 * without consuming GitHub API rate limit points.
 */
export async function cachedSearchIssues(
  octokit: Octokit,
  params: {
    q: string;
    sort: "created" | "updated" | "comments" | "reactions" | "interactions";
    order: "asc" | "desc";
    per_page: number;
  },
  // Optional injected budget tracker. Defaults to the shared singleton so
  // existing callers keep the exact same global budget accounting; a host
  // serving concurrent searches can inject a per-search tracker for isolation.
  tracker: SearchBudgetTracker = getSearchBudgetTracker(),
): Promise<{ total_count: number; items: GitHubSearchItem[] }> {
  const cacheKey = versionedCacheKey(
    `search:${params.q}:${params.sort}:${params.order}:${params.per_page}`,
  );
  const cache = getHttpCache();

  // Check cache first
  const cached = cache.getIfFresh(cacheKey, SEARCH_CACHE_TTL_MS);
  if (cached) {
    debug(MODULE, `Search cache hit for query`);
    return cached as { total_count: number; items: GitHubSearchItem[] };
  }

  // Fetch from API
  await tracker.waitForBudget();
  let data: { total_count: number; items: GitHubSearchItem[] };
  try {
    const response = await octokit.search.issuesAndPullRequests(params);
    data = response.data;
  } finally {
    tracker.recordCall();
  }

  // Only cache non-empty results to prevent poisoning from rate-limited responses
  if (data.items.length > 0) {
    cache.set(cacheKey, "", data);
  } else {
    debug(
      MODULE,
      `Skipping cache for empty search result (possible rate limit artifact)`,
    );
  }

  return data;
}

/**
 * GraphQL-first broad issue search with a REST fallback.
 *
 * Same param shape as {@link cachedSearchIssues}. Tries GraphQL
 * `search(type: ISSUE)` first (points bucket, 5000/hr — NOT charged to the
 * SearchBudgetTracker), caching non-empty results under a dedicated
 * `gqlsearch2:` cache key so a GraphQL hit and a REST hit never collide. On a
 * non-fatal GraphQL failure it warns and delegates to the existing
 * budget-tracked `cachedSearchIssues` REST path unchanged. Fatal errors (401 /
 * rate limit) propagate from either layer.
 */
export async function searchIssuesGraphQLFirst(
  octokit: Octokit,
  params: {
    q: string;
    sort: "created" | "updated" | "comments" | "reactions" | "interactions";
    order: "asc" | "desc";
    per_page: number;
  },
  tracker: SearchBudgetTracker = getSearchBudgetTracker(),
): Promise<{ total_count: number; items: GitHubSearchItem[] }> {
  // "gqlsearch2": items gained repositoryStars; entries cached before that
  // would otherwise hide it for the TTL.
  const cacheKey = versionedCacheKey(
    `gqlsearch2:${params.q}:${params.sort}:${params.order}:${params.per_page}`,
  );
  const cache = getHttpCache();

  const cached = cache.getIfFresh(cacheKey, SEARCH_CACHE_TTL_MS);
  if (cached) {
    debug(MODULE, `GraphQL search cache hit for query`);
    return cached as { total_count: number; items: GitHubSearchItem[] };
  }

  // GraphQL `search` has no `sort` argument — fold ordering into the query.
  const gqlQuery = `${params.q} sort:${params.sort}-${params.order}`;
  const gql = await graphqlSearchIssues(
    octokit,
    gqlQuery,
    Math.min(params.per_page, 100),
  );

  if (gql) {
    graphqlSearchQueryCount++;
    // Mirror cachedSearchIssues: only cache non-empty results so a transient
    // empty response can't poison the cache for the TTL.
    if (gql.items.length > 0) {
      cache.set(cacheKey, "", gql);
    } else {
      debug(
        MODULE,
        `Skipping cache for empty GraphQL search result (possible transient artifact)`,
      );
    }
    return gql;
  }

  // Non-fatal GraphQL failure: fall back to the REST Search path (budget-tracked).
  warn(
    MODULE,
    `GraphQL broad search unavailable; falling back to REST search API`,
  );
  return cachedSearchIssues(octokit, params, tracker);
}

/** A repo pushed longer ago than this is not actively maintained. */
export const MAINTAINED_PUSHED_DAYS = 30;

/** Repository searches sent in one GraphQL query. */
const REPO_SEARCHES_PER_QUERY = 10;

/**
 * Public repos pushed recently with at least `minStars`, most recently updated
 * first: one repository search per topic, the topics taking turns (GitHub ANDs
 * repeated `topic:` qualifiers and rejects OR between qualifiers). Without
 * topics, one search over everything `langQuery` matches. Returns at least
 * `wanted` names when GitHub has that many.
 *
 * `topic:`, `pushed:` and `stars:` only work in repository search. In an issue
 * search GitHub matches them as plain text (#435, #331).
 *
 * Costs GraphQL points, not REST Search quota. There is no REST fallback: the
 * issues of the repos are listed over GraphQL as well.
 */
export async function searchMaintainedRepos(
  octokit: Octokit,
  topics: string[],
  langQuery: string,
  minStars: number,
  wanted: number,
): Promise<string[]> {
  const pushedSince = new Date(Date.now() - MAINTAINED_PUSHED_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const queries = (topics.length > 0 ? topics : [""]).map((topic) =>
    [
      topic && `topic:${topic}`,
      langQuery,
      `stars:>=${minStars} pushed:>=${pushedSince} archived:false is:public sort:updated-desc`,
    ]
      .filter(Boolean)
      .join(" "),
  );
  const first = Math.max(10, Math.ceil(wanted / queries.length));
  const perTopic: string[][] = [];
  for (let i = 0; i < queries.length; i += REPO_SEARCHES_PER_QUERY) {
    if (i > 0) await sleep(GRAPHQL_INTER_QUERY_DELAY_MS);
    graphqlSearchQueryCount++;
    perTopic.push(
      ...(await graphqlSearchRepos(
        octokit,
        queries.slice(i, i + REPO_SEARCHES_PER_QUERY),
        first,
      )),
    );
  }
  return [...new Set(interleaveArrays(perTopic))];
}

// ── Search infrastructure ──

/**
 * Fetch open issues from known repos using REST API (no Search API quota).
 * Used by Phase 1 (starred repos). Phase 0 (merged-PR repos) reads its repos
 * through warm-repos.ts instead.
 *
 * Instead of the Search API (`octokit.search.issuesAndPullRequests`), this
 * calls `GET /repos/{owner}/{repo}/issues` which counts against the much
 * larger Core API rate limit and avoids consuming the scarce Search quota.
 */
export async function fetchIssuesFromKnownRepos(
  octokit: Octokit,
  vetter: IssueVetter,
  repos: string[],
  labels: string[],
  maxResults: number,
  priority: SearchPriority,
  filterFn: (items: GitHubSearchItem[]) => GitHubSearchItem[],
  perPage = 5,
): Promise<{
  candidates: IssueCandidate[];
  allReposFailed: boolean;
  rateLimitHit: boolean;
}> {
  const candidates: IssueCandidate[] = [];
  let failedRepos = 0;
  let rateLimitFailures = 0;

  // Skips do not count (#437), so the vets are bounded on their own: a list
  // full of claimed issues must not cost several vets for every repo in it.
  let viableCount = 0;
  let attemptsLeft = maxResults * VET_ATTEMPTS_PER_RESULT;

  for (let i = 0; i < repos.length; i++) {
    if (viableCount >= maxResults || attemptsLeft <= 0) break;

    // Delay between repos to avoid REST secondary rate limits
    if (i > 0) await sleep(INTER_QUERY_DELAY_MS);

    const repoFullName = repos[i];
    const [owner, repo] = repoFullName.split("/");

    try {
      // One query per label: the REST `labels` parameter is AND semantics
      // (issues carrying ALL listed labels), so a comma-joined list like
      // "good first issue,help wanted" returned ~nothing (#118). Querying
      // per label and merging restores the intended any-of behavior.
      const labelFilters: Array<string | undefined> =
        labels.length > 0 ? labels : [undefined];
      const seenUrls = new Set<string>();
      const rawIssues: Awaited<
        ReturnType<typeof octokit.issues.listForRepo>
      >["data"] = [];
      for (const label of labelFilters) {
        const response = await octokit.issues.listForRepo({
          owner,
          repo,
          state: "open",
          sort: "created",
          direction: "desc",
          per_page: perPage,
          ...(label !== undefined ? { labels: label } : {}),
        });
        for (const issue of response.data) {
          if (seenUrls.has(issue.html_url)) continue;
          seenUrls.add(issue.html_url);
          rawIssues.push(issue);
        }
      }

      // Filter out pull requests (REST issues endpoint returns both) and assigned issues
      const issuesOnly = rawIssues.filter(
        (item) => !("pull_request" in item) && !item.assignee,
      );

      const mapped: GitHubSearchItem[] = issuesOnly.map((issue) => ({
        html_url: issue.html_url,
        repository_url: `https://api.github.com/repos/${repoFullName}`,
        updated_at: issue.updated_at ?? "",
        title: issue.title,
        labels: issue.labels as Array<{ name?: string } | string>,
      }));

      if (mapped.length > 0) {
        const filtered = filterFn(mapped);
        if (filtered.length > 0) {
          // Per-repo cap so one productive repo cannot fill the phase and
          // starve the rest of the list (audit finding: Phase 0 queried 1 of
          // 10 merged-PR repos). The vetter bounds its own attempts.
          const remainingNeeded = Math.min(
            KNOWN_REPO_PER_REPO_CAP,
            maxResults - viableCount,
          );
          const {
            candidates: vetted,
            rateLimitHit: vetRateLimitHit,
            attempted,
          } = await vetter.vetIssuesParallel(
            filtered.slice(0, attemptsLeft).map((item) => item.html_url),
            remainingNeeded,
            priority,
          );
          attemptsLeft -= attempted;
          const kept = vetted.slice(0, remainingNeeded);
          candidates.push(...kept);
          viableCount += kept.filter(isViable).length;
          if (vetRateLimitHit) rateLimitFailures++;
        }
      }
    } catch (error) {
      if (getHttpStatusCode(error) === 401) throw error;
      failedRepos++;
      if (isRateLimitError(error)) {
        rateLimitFailures++;
      }
      warn(
        MODULE,
        `Error fetching issues from ${repoFullName}:`,
        errorMessage(error),
      );
    }
  }

  const allReposFailed = failedRepos === repos.length && repos.length > 0;
  const rateLimitHit = rateLimitFailures > 0;
  if (allReposFailed) {
    warn(
      MODULE,
      `All ${repos.length} repo(s) failed for ${priority} phase. ` +
        `This may indicate a systemic issue (rate limit, auth, network).`,
    );
  }

  return { candidates, allReposFailed, rateLimitHit };
}

/**
 * Search with the full label list folded into one `label:"a","b"` qualifier.
 *
 * Labels used to be chunked across several OR-group queries to stay within
 * GitHub's boolean operator budget; the comma form is a single qualifier, so
 * every label list now fits in one query. The name and signature are kept so
 * callers are unchanged.
 *
 * @param octokit      Authenticated Octokit instance
 * @param labels       Full label list
 * @param _reservedOps Unused; retained for signature compatibility
 * @param buildQuery   Callback that receives a label query string and returns the full search query
 * @param perPage      Number of results per API call
 */
export async function searchWithChunkedLabels(
  octokit: Octokit,
  labels: string[],
  _reservedOps: number,
  buildQuery: (labelQuery: string) => string,
  perPage: number,
  tracker: SearchBudgetTracker = getSearchBudgetTracker(),
): Promise<GitHubSearchItem[]> {
  const data = await searchIssuesGraphQLFirst(
    octokit,
    {
      q: buildQuery(buildLabelQuery(labels)),
      sort: "created",
      order: "desc",
      per_page: perPage,
    },
    tracker,
  );
  return data.items;
}

/**
 * Build per-call language qualifier strings, fanning out across languages
 * when a multi-language + labels combination would trip GitHub Search's
 * empty-result edge case (multi-`language:` AND with a label OR-group
 * silently returns 0 — see https://github.com/costajohnt/oss-autopilot/issues/1331).
 */
export function buildLanguageVariants(
  languages: string[],
  isAnyLanguage: boolean,
  hasLabels: boolean,
): string[] {
  if (isAnyLanguage || languages.length === 0) return [""];
  if (languages.length === 1) return [languageQualifier(languages[0])];
  if (!hasLabels) return [languages.map(languageQualifier).join(" ")];
  return languages.map(languageQualifier);
}

/**
 * Search across languages, deduplicating results. The languages take turns in
 * the returned list, so a caller that only uses the front of it still covers
 * all of them (#418).
 *
 * Fans out one query per language when 2+ languages are paired with labels
 * (works around a GitHub Search backend edge case where the multi-language
 * AND combined with a label OR-group returns 0). For each language variant,
 * delegates to searchWithChunkedLabels.
 *
 * @param octokit         Authenticated Octokit instance
 * @param languages       Configured languages (used as `language:X` qualifiers)
 * @param isAnyLanguage   When true, skip language qualifiers entirely
 * @param labels          Label list passed to searchWithChunkedLabels
 * @param buildBaseQuery  Builds the query prefix from a language qualifier string;
 *                        e.g. `(langQ) => `is:issue is:open ${langQ} no:assignee`.trim()`
 * @param perPage         Results per API call
 * @param startOffset     Rotation cursor (#249 follow-up): rotates the
 *                        language-variant list so consecutive runs don't all
 *                        start the fan-out at the same variant. Wrapped via
 *                        modulo here, so a persisted offset that outgrew the
 *                        current variant count (or a shrunk language list)
 *                        never needs clamping by the caller.
 * @param reservedOps     Unused; retained for signature compatibility
 */
export async function searchAcrossLanguagesAndLabels(
  octokit: Octokit,
  languages: string[],
  isAnyLanguage: boolean,
  labels: string[],
  buildBaseQuery: (langQuery: string) => string,
  perPage: number,
  tracker: SearchBudgetTracker = getSearchBudgetTracker(),
  startOffset = 0,
  reservedOps = 0,
): Promise<GitHubSearchItem[]> {
  const variants = buildLanguageVariants(
    languages,
    isAnyLanguage,
    labels.length > 0,
  );
  const k = variants.length > 0 ? startOffset % variants.length : 0;
  const langVariants = [...variants.slice(k), ...variants.slice(0, k)];
  const perLanguage: GitHubSearchItem[][] = [];

  for (let i = 0; i < langVariants.length; i++) {
    if (i > 0) await sleep(GRAPHQL_INTER_QUERY_DELAY_MS);
    perLanguage.push(
      await searchWithChunkedLabels(
        octokit,
        labels,
        reservedOps,
        (labelQ) =>
          `${buildBaseQuery(langVariants[i])} ${labelQ}`
            .replace(/  +/g, " ")
            .trim(),
        perPage,
        tracker,
      ),
    );
  }

  const seenUrls = new Set<string>();
  return interleaveArrays(perLanguage).filter((item) => {
    if (seenUrls.has(item.html_url)) return false;
    seenUrls.add(item.html_url);
    return true;
  });
}

/**
 * Shared pipeline: spam-filter, repo-exclusion, vetting, and star-count filter.
 * Used by Phases 2 and 3 to convert raw search results into vetted candidates.
 */
export async function filterVetAndScore(
  vetter: IssueVetter,
  items: GitHubSearchItem[],
  filterIssues: (items: GitHubSearchItem[]) => GitHubSearchItem[],
  excludedRepoSets: Set<string>[],
  remainingNeeded: number,
  minStars: number,
  phaseLabel: string,
): Promise<{
  candidates: IssueCandidate[];
  allVetFailed: boolean;
  rateLimitHit: boolean;
}> {
  const spamRepos = detectLabelFarmingRepos(items);
  if (spamRepos.size > 0) {
    const spamCount = items.filter((i) =>
      spamRepos.has(extractRepoFromUrl(i.repository_url) ?? ""),
    ).length;
    debug(
      MODULE,
      `[SPAM_FILTER] Filtered ${spamCount} issues from ${spamRepos.size} label-farming repos: ${[...spamRepos].join(", ")}`,
    );
  }

  // Drop repos already known to be below minStars before vetting: the vetter's
  // attempt budget was otherwise spent mostly on tiny repos and
  // the post-vet STAR_FILTER below discarded nearly all of them. Items from
  // REST search carry no star count and still rely on the post-vet filter.
  let preVetStarDropped = 0;
  const itemsToVet = filterIssues(items).filter((item) => {
    const repoFullName = extractRepoFromUrl(item.repository_url);
    if (!repoFullName) return false;
    if (spamRepos.has(repoFullName)) return false;
    if (
      typeof item.repositoryStars === "number" &&
      item.repositoryStars < minStars
    ) {
      preVetStarDropped++;
      return false;
    }
    return excludedRepoSets.every((s) => !s.has(repoFullName));
  });
  if (preVetStarDropped > 0) {
    debug(
      MODULE,
      `[STAR_FILTER] Dropped ${preVetStarDropped} ${phaseLabel} items below ${minStars} stars before vetting`,
    );
  }

  if (itemsToVet.length === 0) {
    debug(
      MODULE,
      `[${phaseLabel}] All ${items.length} items filtered before vetting`,
    );
    return { candidates: [], allVetFailed: false, rateLimitHit: false };
  }

  const {
    candidates: results,
    allFailed: allVetFailed,
    rateLimitHit,
  } = await vetter.vetIssuesParallel(
    itemsToVet.map((i) => i.html_url),
    remainingNeeded,
    "normal",
  );

  const starFiltered = results.filter((c) => {
    if (c.projectHealth.checkFailed) return true;
    const stars = c.projectHealth.stargazersCount ?? 0;
    return stars >= minStars;
  });
  const starFilteredCount = results.length - starFiltered.length;
  if (starFilteredCount > 0) {
    debug(
      MODULE,
      `[STAR_FILTER] Filtered ${starFilteredCount} ${phaseLabel} candidates below ${minStars} stars`,
    );
  }

  return { candidates: starFiltered, allVetFailed, rateLimitHit };
}
