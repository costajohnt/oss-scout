/**
 * Issue Discovery — orchestrates multi-phase issue search across GitHub.
 *
 * Delegates filtering, scoring, vetting, and search infrastructure to focused modules:
 * - issue-filtering.ts  — spam detection, doc-only filtering, per-repo caps
 * - issue-scoring.ts   — viability scores, repo quality bonuses
 * - issue-vetting.ts   — vetting orchestration, recommendation + viability scoring
 * - issue-eligibility.ts — PR existence, claim detection, requirements analysis
 * - repo-health.ts     — project health checks, contribution guidelines
 * - search-phases.ts   — search helpers, caching, batched repo search
 *
 * All state is injected via constructor parameters (ScoutStateReader + ScoutPreferences).
 */

import { Octokit } from "@octokit/rest";
import { getOctokit, checkRateLimit } from "./github.js";
import {
  getSearchBudgetTracker,
  type SearchBudgetTracker,
} from "./search-budget.js";
import { daysBetween, extractRepoFromUrl, sleep } from "./utils.js";
import {
  type SearchPriority,
  type IssueCandidate,
  type ProjectCategory,
  SCOPE_LABELS,
} from "./types.js";
import { CONCRETE_STRATEGIES } from "./schemas.js";
import type {
  IssueScope,
  ScoutPreferences,
  SearchStrategy,
} from "./schemas.js";
import {
  ValidationError,
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
} from "./errors.js";
import { debug, info, warn } from "./logger.js";
import {
  type GitHubSearchItem,
  isDocOnlyIssue,
  nonActionableReason,
  applyPerRepoCap,
  isViable,
  viableFirst,
} from "./issue-filtering.js";
import { IssueVetter, type ScoutStateReader } from "./issue-vetting.js";
import { getTopicsForCategories } from "./category-mapping.js";
import {
  buildEffectiveLabels,
  interleaveArrays,
  KNOWN_REPO_PER_REPO_CAP,
  languageQualifier,
  searchMaintainedRepos,
  filterVetAndScore,
  fetchIssuesFromKnownRepos,
  searchAcrossLanguagesAndLabels,
  getGraphQLSearchQueryCount,
  resetGraphQLSearchQueryCount,
} from "./search-phases.js";
import { rotatingWindow } from "./rotating-window.js";
import {
  fetchWarmRepoCandidates,
  listMaintainedRepoIssues,
  type RepoSource,
} from "./warm-repos.js";
import {
  holdCursors,
  interleaveByRepo,
  sweepStarredRepos,
  trimBacklog,
} from "./starred-sweep.js";
import {
  fetchActivitySeedRepos,
  fetchDependencySeedRepos,
  fetchOrgSeedRepos,
} from "./maintained-seeds.js";
import {
  annotateBoost,
  applyDiversityRatio,
  boostScoreOf,
} from "./personalization.js";

const MODULE = "issue-discovery";

/** If remaining search quota is below this, skip heavy phases (2, 3). */
const LOW_BUDGET_THRESHOLD = 20;

/** If remaining search quota is below this, only run Phase 0. */
const CRITICAL_BUDGET_THRESHOLD = 10;

/**
 * Max issue age (by last activity) for Phase 0 contributed repos. Relaxed well
 * past the default `maxIssueAgeDays` (90) because in a repo the user already
 * knows, an older-but-still-open issue is still worth evaluating — the vetter
 * screens staleness, existing PRs, and claims downstream.
 */
const CONTRIBUTED_REPO_MAX_AGE_DAYS = 365;

/**
 * Cap on Phase 0's share of `maxResults`. Phase 0 (contributed repos) reads
 * every warm repo and can otherwise fill the entire result budget, which
 * closes the still-need-results gate for every later phase (raw length for
 * starred, viable count for broad/maintained) so they never run. Contributed
 * repos are where PRs merge, so they get most of the budget; the remainder
 * keeps new repos coming in.
 */
const PHASE0_MAX_SHARE = 0.8;

/**
 * Phase 0 reads every warm repo in a few batched GraphQL queries, so it needs
 * no rotation. The bound only keeps a very long history from turning into
 * dozens of queries; the list is ordered by merged-PR count, so the repos
 * dropped are the ones with the weakest relationship.
 */
const PHASE0_MAX_REPOS = 200;

/**
 * Repos searched per run by the phases that walk a repo list. Each run takes
 * the next window of the list (see `rotatingWindow`), so these bound REST cost
 * per run without permanently hiding the rest of the list (#324, #333).
 */
const STARRED_REPOS_PER_RUN = 10;
const MAINTAINED_REPOS_PER_RUN = 15;

/**
 * Repos the maintained phase reads from repository search. Above the number of
 * topics in category-mapping.ts, so every chosen topic is represented.
 */
const MAINTAINED_SEARCH_REPOS = 40;

export { rotatingWindow };

// ── Extracted types and standalone functions ──────────────────────────

/** Result from a single search phase. */
interface PhaseResult {
  candidates: IssueCandidate[];
  error: string | null;
  rateLimitHit: boolean;
}

/** Configuration for the issue filter function. */
interface IssueFilterConfig {
  excludedRepos: Set<string>;
  excludeOrgs: Set<string>;
  aiBlocklisted: Set<string>;
  lowScoringRepos: Set<string>;
  skippedUrls: Set<string>;
  maxAgeDays: number;
  now: Date;
  includeDocIssues: boolean;
  /**
   * Lowercased repos where `complexIssues` is unlocked. Empty when the
   * setting is off.
   */
  complexRepos: Set<string>;
}

/** URLs dropped before vetting, by filter. Sets, since phases can overlap. */
type DropCounts = Map<string, Set<string>>;

/** Which filter drops `item`, worded for the log, or null to keep it. */
function dropReason(
  item: GitHubSearchItem,
  config: IssueFilterConfig,
): string | null {
  const repoFullName = extractRepoFromUrl(item.repository_url);
  if (!repoFullName) return "unknown repo";
  // Repo-name sets are lowercased at construction; compare lowercased so
  // user-typed casing (Microsoft/TypeScript) still matches API casing.
  const repoLower = repoFullName.toLowerCase();
  if (config.excludedRepos.has(repoLower)) return "excluded repos";
  const orgName = repoLower.split("/")[0];
  if (orgName && config.excludeOrgs.has(orgName)) return "excluded orgs";
  if (config.aiBlocklisted.has(repoLower)) return "AI-policy repos";
  if (config.lowScoringRepos.has(repoLower)) return "low-scoring repos";
  if (config.skippedUrls.has(item.html_url.toLowerCase())) {
    return "skipped or recently shown";
  }
  // An unparseable updated_at (the adapters map a missing timestamp to
  // "") makes daysBetween return NaN, and NaN > maxAgeDays is false — so
  // undated issues sailed through the staleness filter (#289). Treat an
  // unknown age as failing it.
  const updatedAt = new Date(item.updated_at);
  if (Number.isNaN(updatedAt.getTime())) return "undated";
  if (daysBetween(updatedAt, config.now) > config.maxAgeDays) return "too old";
  if (!config.includeDocIssues && isDocOnlyIssue(item)) return "docs only";
  // Only the warm-repo listing sets maintainerFiled, so phases that
  // search instead keep the title checks even in an unlocked repo.
  const labelsOnly =
    item.maintainerFiled === true && config.complexRepos.has(repoLower);
  return nonActionableReason(item, { labelsOnly });
}

/** Build a reusable filter function from config; drops are added to `dropped`. */
function buildIssueFilter(
  config: IssueFilterConfig,
  dropped: DropCounts,
): (items: GitHubSearchItem[]) => GitHubSearchItem[] {
  return (items: GitHubSearchItem[]) =>
    items.filter((item) => {
      const reason = dropReason(item, config);
      if (reason === null) return true;
      const urls = dropped.get(reason) ?? new Set<string>();
      dropped.set(reason, urls.add(item.html_url));
      return false;
    });
}

/**
 * Phase 0: watch the repos the user has merged or open PRs in (highest merge
 * probability).
 */
async function runPhase0(
  octokit: Octokit,
  vetter: IssueVetter,
  repos: string[],
  maxResults: number,
  filterIssues: (items: GitHubSearchItem[]) => GitHubSearchItem[],
  repoScore: (repo: string) => number | null,
  minStars: number,
): Promise<PhaseResult> {
  info(
    MODULE,
    `Phase 0: Listing open issues in ${repos.length} merged-PR repos (no label filter)...`,
  );

  const { candidates, allReposFailed, rateLimitHit, vetError } =
    await fetchWarmRepoCandidates(
      octokit,
      vetter,
      repos,
      maxResults,
      filterIssues,
      repoScore,
      minStars,
    );

  info(MODULE, `Found ${candidates.length} candidates from merged-PR repos`);

  return {
    candidates,
    error: allReposFailed ? "All merged-PR repo fetches failed" : vetError,
    rateLimitHit,
  };
}

/**
 * Cap on org: qualifiers in the orgs-phase query. Each qualifier consumes one
 * of GitHub Search's boolean operators, so an unbounded preferredOrgs list
 * would starve (or disable) label filtering. Orgs beyond the cap are dropped
 * with a warning.
 */
const MAX_QUERY_ORGS = 8;

/** Orgs phase: broad-style search scoped to the user's preferred orgs. */
async function runPhaseOrgs(
  octokit: Octokit,
  vetter: IssueVetter,
  orgs: string[],
  languages: string[],
  isAnyLanguage: boolean,
  labels: string[],
  maxResults: number,
  minStars: number,
  phase0RepoSet: Set<string>,
  excludedStarredSet: Set<string>,
  filterIssues: (items: GitHubSearchItem[]) => GitHubSearchItem[],
  tracker: SearchBudgetTracker,
): Promise<PhaseResult> {
  info(MODULE, `Orgs phase: searching ${orgs.length} preferred org(s)...`);

  const queryOrgs = orgs.slice(0, MAX_QUERY_ORGS);
  if (orgs.length > MAX_QUERY_ORGS) {
    warn(
      MODULE,
      `Orgs phase: capping query at ${MAX_QUERY_ORGS} org(s); dropping ${orgs
        .slice(MAX_QUERY_ORGS)
        .join(", ")}`,
    );
  }

  // Multiple org: qualifiers OR together in the GitHub search syntax.
  const orgQuery = queryOrgs.map((o) => `org:${o}`).join(" ");
  try {
    const allItems = await searchAcrossLanguagesAndLabels(
      octokit,
      languages,
      isAnyLanguage,
      labels,
      (langQ) =>
        `is:issue is:open ${langQ} no:assignee ${orgQuery}`
          .replace(/  +/g, " ")
          .trim(),
      maxResults * 3,
      tracker,
      0,
      queryOrgs.length,
    );

    const { candidates, allVetFailed, rateLimitHit } = await filterVetAndScore(
      vetter,
      allItems,
      filterIssues,
      [phase0RepoSet, excludedStarredSet],
      maxResults,
      minStars,
      "Orgs phase",
    );

    info(MODULE, `Found ${candidates.length} candidates from preferred orgs`);

    return {
      candidates,
      error: allVetFailed ? "all vetting failed" : null,
      rateLimitHit,
    };
  } catch (error) {
    if (getHttpStatusCode(error) === 401) throw error;
    const errMsg = errorMessage(error);
    warn(MODULE, `Error in preferred-orgs search: ${errMsg}`);
    return {
      candidates: [],
      error: errMsg,
      rateLimitHit: isRateLimitError(error),
    };
  }
}

/** Phase 1: Search starred repos. */
async function runPhase1(
  octokit: Octokit,
  vetter: IssueVetter,
  repos: string[],
  labels: string[],
  maxResults: number,
  filterIssues: (items: GitHubSearchItem[]) => GitHubSearchItem[],
): Promise<PhaseResult> {
  info(MODULE, `Phase 1: Searching issues in ${repos.length} starred repos...`);

  // Cap labels: starred repos already signal user interest, so fewer labels suffice.
  const phase1Labels = labels.slice(0, 3);
  const reposToSearch = repos.slice(0, STARRED_REPOS_PER_RUN);
  const { candidates, allReposFailed, rateLimitHit } =
    await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      reposToSearch,
      phase1Labels,
      maxResults,
      "starred",
      filterIssues,
    );

  info(MODULE, `Found ${candidates.length} candidates from starred repos`);

  return {
    candidates,
    error: allReposFailed ? "All starred repo fetches failed" : null,
    rateLimitHit,
  };
}

/** Phase 2: General label-filtered search with multi-tier interleaving. */
async function runPhase2(
  octokit: Octokit,
  vetter: IssueVetter,
  scopes: IssueScope[] | undefined,
  labels: string[],
  configLabels: string[],
  languages: string[],
  isAnyLanguage: boolean,
  maxResults: number,
  minStars: number,
  phase0RepoSet: Set<string>,
  excludedStarredSet: Set<string>,
  existingCandidates: IssueCandidate[],
  filterIssues: (items: GitHubSearchItem[]) => GitHubSearchItem[],
  tracker: SearchBudgetTracker,
  languageRotationOffset = 0,
): Promise<PhaseResult> {
  info(MODULE, "Phase 2: General issue search...");
  const seenRepos = new Set(existingCandidates.map((c) => c.issue.repo));

  // Build per-tier label groups. Multi-tier when 2+ scopes; single-tier otherwise.
  const tierLabelGroups: { tier: string; tierLabels: string[] }[] = [];
  if (scopes && scopes.length > 1) {
    for (const scope of scopes) {
      const scopeLabels = SCOPE_LABELS[scope] ?? [];
      if (scopeLabels.length === 0) {
        warn(MODULE, `Scope "${scope}" has no labels, skipping tier`);
        continue;
      }
      tierLabelGroups.push({ tier: scope, tierLabels: scopeLabels });
    }
    const allScopeLabels = new Set(
      scopes.flatMap((s) => SCOPE_LABELS[s] ?? []),
    );
    const customOnly = configLabels.filter((l) => !allScopeLabels.has(l));
    if (customOnly.length > 0) {
      tierLabelGroups.push({ tier: "custom", tierLabels: customOnly });
    }
  } else {
    tierLabelGroups.push({ tier: "general", tierLabels: labels });
  }

  const budgetPerTier = Math.ceil(maxResults / tierLabelGroups.length);
  const tierResults: IssueCandidate[][] = [];
  let error: string | null = null;
  let rateLimitHit = false;

  for (const { tier, tierLabels } of tierLabelGroups) {
    try {
      const allItems = await searchAcrossLanguagesAndLabels(
        octokit,
        languages,
        isAnyLanguage,
        tierLabels,
        (langQ) =>
          `is:issue is:open ${langQ} no:assignee`.replace(/  +/g, " ").trim(),
        budgetPerTier * 3,
        tracker,
        languageRotationOffset,
      );

      info(MODULE, `Phase 2 [${tier}]: processing ${allItems.length} items...`);

      const {
        candidates: tierCandidates,
        allVetFailed,
        rateLimitHit: vetRateLimitHit,
      } = await filterVetAndScore(
        vetter,
        allItems,
        filterIssues,
        [phase0RepoSet, excludedStarredSet, seenRepos],
        budgetPerTier,
        minStars,
        `Phase 2 [${tier}]`,
      );

      tierResults.push(tierCandidates);
      for (const c of tierCandidates) seenRepos.add(c.issue.repo);
      if (allVetFailed) {
        error = (error ? error + "; " : "") + `${tier}: all vetting failed`;
      }
      if (vetRateLimitHit) {
        rateLimitHit = true;
      }
      info(
        MODULE,
        `Found ${tierCandidates.length} candidates from ${tier} tier`,
      );
    } catch (err) {
      if (getHttpStatusCode(err) === 401) throw err;
      const errMsg = errorMessage(err);
      error = (error ? error + "; " : "") + `${tier}: ${errMsg}`;
      if (isRateLimitError(err)) {
        rateLimitHit = true;
      }
      warn(MODULE, `Error in ${tier} tier search: ${errMsg}`);
      tierResults.push([]);
    }
  }

  const interleaved = interleaveArrays(tierResults);
  if (interleaved.length === 0 && error) {
    warn(
      MODULE,
      `All ${tierLabelGroups.length} scope tiers failed in Phase 2: ${error}`,
    );
  }

  return {
    candidates: viableFirst(interleaved).slice(0, maxResults),
    error,
    rateLimitHit,
  };
}

/**
 * Phase 3: Actively maintained repos. Reads the seed and starred repos first
 * and looks for further repos (by topic, language, stars and recent push) only
 * when those yield nothing viable. `windowsRead` is false when some of the seed
 * and starred repos were not read, or a rate limit cut their vetting short.
 */
async function runPhase3(
  octokit: Octokit,
  vetter: IssueVetter,
  langQuery: string,
  minStars: number,
  projectCategories: ProjectCategory[],
  maxResults: number,
  phase0RepoSet: Set<string>,
  starredRepoSet: Set<string>,
  excludedStarredSet: Set<string>,
  starredRepos: string[],
  existingCandidates: IssueCandidate[],
  filterIssues: (items: GitHubSearchItem[]) => GitHubSearchItem[],
  rotationOffset: number,
  seedSources: RepoSource[],
): Promise<PhaseResult & { windowsRead: boolean }> {
  info(MODULE, "Phase 3: Searching actively maintained repos...");

  const seenRepos = new Set(existingCandidates.map((c) => c.issue.repo));
  const candidates: IssueCandidate[] = [];
  let windowsRead = true;
  let vetFailed = false;
  let rateLimitHit = false;

  /** List, filter and vet the issues of `sources`; false when cut short. */
  const listAndVet = async (
    sources: RepoSource[],
    label: string,
  ): Promise<boolean> => {
    const listed = await listMaintainedRepoIssues(
      octokit,
      sources,
      minStars,
      filterIssues,
    );
    // Vetting right after a rate limit would only hit it again.
    if (listed.rateLimitHit) {
      rateLimitHit = true;
      return listed.complete;
    }
    const vetted = await filterVetAndScore(
      vetter,
      listed.items,
      (items) => items, // filtered by the listing
      [phase0RepoSet, seenRepos],
      maxResults,
      minStars,
      label,
    );
    info(MODULE, `${label}: found ${vetted.candidates.length} candidates`);
    candidates.push(...vetted.candidates);
    vetFailed ||= vetted.allVetFailed;
    rateLimitHit ||= vetted.rateLimitHit;
    return listed.complete;
  };

  // Step 1: the health-gated seed repos (#379) and the starred window. Window
  // the stable starred list, then filter: windowing the filtered list (whose
  // length shifts with the candidates each run has found so far) can skip a
  // repo for many runs (#324).
  const eligibleStarred = rotatingWindow(
    starredRepos,
    MAINTAINED_REPOS_PER_RUN,
    rotationOffset,
  ).filter((r) => !phase0RepoSet.has(r) && !seenRepos.has(r));
  const sources = [
    ...seedSources.map(({ name, repos }) => ({
      name,
      repos: repos.filter(
        (r) =>
          !phase0RepoSet.has(r) && !starredRepoSet.has(r) && !seenRepos.has(r),
      ),
    })),
    { name: "starred window", repos: eligibleStarred },
  ];
  const known = new Set(sources.flatMap((s) => s.repos));
  let error: string | null = null;

  if (known.size > 0) {
    try {
      windowsRead = await listAndVet(sources, "Phase 3 (known repos)");
    } catch (err) {
      if (getHttpStatusCode(err) === 401) throw err;
      error = errorMessage(err);
      rateLimitHit ||= isRateLimitError(err);
      warn(MODULE, `Phase 3 vetting failed: ${error}`);
    }
    // Issues that were listed but not vetted for lack of quota were not
    // offered to the user, so their repos keep their turn (#414).
    if (rateLimitHit) windowsRead = false;
  }

  // Step 2: look for other repos. Skips from step 1 don't count (#437). After a
  // rate limit this would fail the same way, so report that instead (#439).
  if (!rateLimitHit && !candidates.some(isViable)) {
    info(MODULE, "Phase 3: Looking for more repos with repository search...");
    try {
      const found = await searchMaintainedRepos(
        octokit,
        getTopicsForCategories(projectCategories),
        langQuery,
        minStars,
        MAINTAINED_SEARCH_REPOS,
      );
      const repos = found
        .filter(
          (r) =>
            !known.has(r) &&
            !phase0RepoSet.has(r) &&
            !excludedStarredSet.has(r) &&
            !seenRepos.has(r),
        )
        .slice(0, MAINTAINED_SEARCH_REPOS);
      if (repos.length > 0) {
        await listAndVet(
          [{ name: "repository search", repos }],
          "Phase 3 (repository search)",
        );
      }
    } catch (err) {
      if (getHttpStatusCode(err) === 401) throw err;
      error = errorMessage(err);
      rateLimitHit ||= isRateLimitError(err);
      warn(MODULE, `Error in maintained-repo search: ${error}`);
    }
  }

  return {
    candidates,
    error: error ?? (vetFailed ? "all vetting failed" : null),
    rateLimitHit,
    windowsRead,
  };
}

// ── IssueDiscovery class ─────────────────────────────────────────────

/**
 * Multi-phase issue discovery engine that searches GitHub for contributable issues.
 *
 * Search phases (in priority order):
 * 0. Repos where user has merged PRs (highest merge probability)
 * 1. Starred repos
 * 2. General label-filtered search
 * 3. Actively maintained repos
 *
 * Each candidate is vetted for claimability and scored 0-100 for viability.
 */
export class IssueDiscovery {
  private octokit: Octokit;
  private githubToken: string;
  private vetter: IssueVetter;
  private budgetTracker: SearchBudgetTracker;

  /** Set after searchIssues() runs if rate limits affected the search (low pre-flight quota or mid-search rate limit hits). */
  rateLimitWarning: string | null = null;

  /**
   * @param githubToken  - GitHub personal access token or token from `gh auth token`
   * @param preferences  - User's search preferences (languages, labels, scopes, etc.)
   * @param stateReader  - Read-only interface for accessing scout state (merged PRs, starred repos, etc.)
   * @param budgetTracker - Search budget tracker. Defaults to the shared
   *   singleton so existing callers behave identically. A long-lived host
   *   serving concurrent searches can inject a per-search instance so one
   *   search's init() no longer resets the budget state of another (the
   *   shared-singleton concurrency hazard, #156).
   */
  constructor(
    githubToken: string,
    private preferences: ScoutPreferences,
    private stateReader: ScoutStateReader,
    budgetTracker: SearchBudgetTracker = getSearchBudgetTracker(),
  ) {
    this.githubToken = githubToken;
    this.octokit = getOctokit(githubToken);
    this.budgetTracker = budgetTracker;
    // Thread the same tracker into the vetter so the merged-PR Search API
    // call (checkUserMergedPRsInRepo) pays the same budget as the search phases.
    this.vetter = new IssueVetter(
      this.octokit,
      this.stateReader,
      this.budgetTracker,
    );
  }

  /**
   * Get starred repos from the state reader.
   * @returns Array of starred repo names in "owner/repo" format
   */
  getStarredRepos(): string[] {
    return this.stateReader.getStarredRepos();
  }

  /**
   * Per-repo sweep cursors after the last searchIssues() that ran the starred
   * sweep (#378); null when it did not run. Set even when the search throws.
   */
  starredSweepCursors: Record<string, string> | null = null;

  /** Issues behind the viable candidates the last starred sweep returned. */
  private sweptViable: GitHubSearchItem[] = [];

  /**
   * Which rotating windows the maintained phase of the last searchIssues()
   * read to the end; null when that phase did not run. A window cut short by a
   * rate limit must be offered again, not skipped until the next cycle (#414).
   */
  maintainedWindowsRead: { starred: boolean; seedOrgs: boolean } | null = null;

  /**
   * The unlabeled starred sweep (#378): list, prefilter, vet. `found` holds
   * the candidates of earlier phases: their issues are not vetted again and
   * count towards the per-repo cap.
   */
  private async runStarredSweep(
    repos: string[],
    cursors: Record<string, string>,
    wanted: number,
    filterIssues: (items: GitHubSearchItem[]) => GitHubSearchItem[],
    found: IssueCandidate[],
  ): Promise<PhaseResult> {
    info(
      MODULE,
      `Starred sweep: ${repos.length} starred repos, no label filter`,
    );
    const now = new Date();
    const sweep = await sweepStarredRepos(
      this.octokit,
      repos,
      cursors,
      now,
      this.budgetTracker,
    );
    const foundUrls = new Set(found.map((c) => c.issue.url));
    const queue = interleaveByRepo(
      trimBacklog(
        filterIssues(sweep.items).filter((i) => !foundUrls.has(i.html_url)),
      ),
    );
    // A cursor only moves past issues that were vetted, filtered out or passed
    // over (#413); whatever is left in the queue is read again next run.
    const saveCursors = (settledUrls: string[]): void => {
      const settled = new Set(settledUrls);
      this.starredSweepCursors = holdCursors(
        sweep.cursors,
        queue.filter((i) => !settled.has(i.html_url)),
        now,
      );
    };
    info(
      MODULE,
      `Starred sweep: ${sweep.items.length} raw, ${queue.length} to vet`,
    );
    // Vetting right after a rate limit would only hit it again.
    if (queue.length === 0 || sweep.rateLimitHit) {
      saveCursors([]);
      return {
        candidates: [],
        error: sweep.allFailed ? "All starred sweep batches failed" : null,
        rateLimitHit: sweep.rateLimitHit,
      };
    }
    // Results past the per-repo cap would be dropped at the end of the search,
    // so leave those issues for the next run instead of vetting them now.
    const toVet = applyPerRepoCap(
      [
        ...found.filter(isViable).map((c) => ({ issue: c.issue })),
        ...queue.map((i) => ({
          issue: {
            url: i.html_url,
            repo: extractRepoFromUrl(i.repository_url) ?? "",
          },
        })),
      ],
      KNOWN_REPO_PER_REPO_CAP,
    )
      .map((c) => c.issue.url)
      .filter((url) => !foundUrls.has(url));
    try {
      const { candidates, allFailed, rateLimitHit, settledUrls } =
        await this.vetter.vetIssuesParallel(toVet, wanted, "starred");
      saveCursors(settledUrls);
      const viable = new Set(
        candidates.filter(isViable).map((c) => c.issue.url),
      );
      this.sweptViable = queue.filter((i) => viable.has(i.html_url));
      return {
        candidates,
        error: allFailed ? "all vetting failed" : null,
        rateLimitHit,
      };
    } catch (error) {
      saveCursors([]);
      if (getHttpStatusCode(error) === 401) throw error;
      const errMsg = errorMessage(error);
      warn(MODULE, `Error vetting starred sweep issues: ${errMsg}`);
      return {
        candidates: [],
        error: errMsg,
        rateLimitHit: isRateLimitError(error),
      };
    }
  }

  /**
   * Search for issues matching our criteria.
   * Searches in priority order: merged-PR repos first (no label filter), then starred
   * repos, then general search, then actively maintained repos.
   * Filters out issues from low-scoring and excluded repos.
   *
   * @param options - Search configuration
   * @param options.languages - Programming languages to filter by
   * @param options.labels - Issue labels to search for
   * @param options.maxResults - Maximum candidates to return (default: 10)
   * @returns Scored and sorted issue candidates
   * @throws {ValidationError} If no candidates found and no rate limits prevented the search
   *
   * @example
   * ```typescript
   * import { IssueDiscovery } from '@oss-scout/core';
   *
   * const discovery = new IssueDiscovery(token, preferences, stateReader);
   * const candidates = await discovery.searchIssues({ maxResults: 5 });
   * for (const c of candidates) {
   *   console.log(`${c.issue.repo}#${c.issue.number}: ${c.viabilityScore}/100`);
   * }
   * ```
   */
  async searchIssues(
    options: {
      languages?: string[];
      labels?: string[];
      maxResults?: number;
      strategies?: SearchStrategy[];
      skippedUrls?: Set<string>;
      preferLanguages?: string[];
      preferRepos?: string[];
      avoidRepos?: string[];
      boostIssueTypes?: string[];
      diversityRatio?: number;
      interPhaseDelayMs?: number;
      broadPhaseDelayMs?: number;
      /**
       * Rotation cursor (#249 follow-up) for Phase 2's language-variant
       * fan-out. Rotates which language leads the broad search each run
       * instead of always starting at languages[0]. Modulo'd against the
       * variant count at use site, so any value is safe to pass.
       */
      languageRotationOffset?: number;
      /**
       * Rotation cursors (#324, #333) for the phases that cap how many repos
       * they walk per run. Wrapped at use site, so any value is safe to pass.
       * `merged` is ignored: the merged phase reads every repo each run.
       */
      repoRotationOffsets?: {
        merged?: number;
        starred?: number;
        maintained?: number;
        /** Orgs the maintained phase seeds from (#414). */
        seedOrgs?: number;
      };
      /**
       * Round-robin cursor (#336). When set, the search runs one strategy per
       * run instead of every enabled phase: the first enabled, runnable
       * strategy at or after this position in CONCRETE_STRATEGIES (wrapped),
       * falling through to the next only if it finds nothing viable. The
       * first entry of `strategiesUsed` is the one that led. Undefined keeps
       * the run-every-phase behavior.
       */
      strategyRotationOffset?: number;
      /**
       * When true the caller is running every enabled phase in one shot
       * (`--full` flag, #377). Every enabled phase runs and gets a fair share
       * of `maxResults` plus any slots earlier phases left unused, so an early
       * phase can no longer consume the whole budget and silently starve later
       * ones. Per-phase budget and yield are logged so starvation is visible.
       */
      full?: boolean;
      /**
       * Run the unlabeled incremental starred sweep (#378) after the labeled
       * starred pass. `cursors` maps repo to the ISO time of its last
       * successful sweep; the updated map lands in `starredSweepCursors`.
       */
      starredSweep?: { cursors: Record<string, string> };
    } = {},
  ): Promise<{
    candidates: IssueCandidate[];
    strategiesUsed: SearchStrategy[];
  }> {
    const config = this.preferences;
    const languages = options.languages || config.languages;
    const scopes = config.scope;
    const labels =
      options.labels ||
      (scopes ? buildEffectiveLabels(scopes, config.labels) : config.labels);
    const maxResults = options.maxResults || 10;
    const minStars = config.minStars ?? 50;
    // Provided configs (library mode) skip schema parsing, so the fallbacks
    // here must match the schema defaults: 0, the budget tracker paces calls (#334).
    const interPhaseDelay =
      options.interPhaseDelayMs ?? config.interPhaseDelayMs ?? 0;

    // Strategy selection. Empty arrays count as "unset" so a stored
    // defaultStrategy of [] can't silently produce zero-strategy searches.
    const ALL_STRATEGIES: readonly SearchStrategy[] = CONCRETE_STRATEGIES;
    const pickStrategies = (
      ...candidates: Array<readonly SearchStrategy[] | undefined>
    ): readonly SearchStrategy[] =>
      candidates.find((c) => c && c.length > 0) ?? ["all"];
    const rawStrategies = pickStrategies(
      options.strategies,
      config.defaultStrategy,
    );
    const enabledStrategies = new Set<SearchStrategy>(
      rawStrategies.includes("all") ? ALL_STRATEGIES : rawStrategies,
    );
    const strategiesUsed: SearchStrategy[] = [];

    const allCandidates: IssueCandidate[] = [];
    const phaseErrors: Record<string, string | null> = {};
    let rateLimitHitDuringSearch = false;

    // The standard inter-phase pause for rate-limit management. Phases 1, 2,
    // and 3 all apply this identical delay before querying (Phase 0 is first,
    // so it never waits). The broad phase wraps this with an extra cooldown.
    const applyInterPhaseDelay = async (): Promise<void> => {
      if (interPhaseDelay > 0) {
        info(
          MODULE,
          `Waiting ${(interPhaseDelay / 1000).toFixed(0)}s between phases for rate limit management...`,
        );
        await sleep(interPhaseDelay);
      }
    };

    // Fold a phase's result into the running totals. Every phase accumulates
    // candidates, records its error under a stable key, and flips the
    // rate-limit flag the same way; only the key and the result differ.
    const recordPhaseResult = (key: string, result: PhaseResult): void => {
      // Two phases can cover the same repo, and an issue listed twice would
      // take both of that repo's slots (#413).
      const seen = new Set(allCandidates.map((c) => c.issue.url));
      allCandidates.push(
        ...result.candidates.filter((c) => !seen.has(c.issue.url)),
      );
      phaseErrors[key] = result.error;
      if (result.rateLimitHit) rateLimitHitDuringSearch = true;
    };

    // Skip-recommended candidates (already claimed, linked PR merged, etc.)
    // are not actionable results, so the gates deciding whether later phases
    // still need to run, and how many results they are asked for, count only
    // viable (non-skip) candidates (#265, #437).
    // Gating on allCandidates.length let a run hit the cap with zero
    // actionable candidates and never reach the phases that surface new repos.
    const viableCandidateCount = (): number =>
      allCandidates.filter(isViable).length;

    // Pre-flight rate limit check
    this.rateLimitWarning = null;
    this.starredSweepCursors = null;
    this.sweptViable = [];
    this.maintainedWindowsRead = null;
    // Fresh GraphQL broad-search counter for this run so the summary reports
    // only this search's GraphQL query spend.
    resetGraphQLSearchQueryCount();
    const tracker = this.budgetTracker;
    // Fallback below the critical threshold so a failed preflight actually
    // skips the starred phase — the old fallback of 19 passed the gate and
    // made the "conservative budget" warning a lie (#288).
    let searchBudget = CRITICAL_BUDGET_THRESHOLD - 1;
    // Tracked so the summary says "quota unknown" instead of presenting the
    // fabricated fallback number as a real reading (#309).
    let preflightFailed = false;
    try {
      const rateLimit = await checkRateLimit(this.githubToken);
      searchBudget = rateLimit.remaining;
      tracker.init(rateLimit.remaining, rateLimit.resetAt);
      if (rateLimit.remaining < 5) {
        const resetTime = new Date(rateLimit.resetAt).toLocaleTimeString(
          "en-US",
          { hour12: false },
        );
        this.rateLimitWarning = `GitHub search API quota low (${rateLimit.remaining}/${rateLimit.limit} remaining, resets at ${resetTime}). Search may be slow.`;
        warn(MODULE, this.rateLimitWarning);
      }
      if (searchBudget < CRITICAL_BUDGET_THRESHOLD) {
        info(
          MODULE,
          `Search budget critical (${searchBudget} remaining) — skipping the starred phase; broad/maintained still run on GraphQL (points bucket)`,
        );
      } else if (searchBudget < LOW_BUDGET_THRESHOLD) {
        info(
          MODULE,
          `Search budget low (${searchBudget} remaining) — broad/maintained run on GraphQL (points bucket), unaffected by REST search quota`,
        );
      }
    } catch (error) {
      if (getHttpStatusCode(error) === 401) throw error;
      preflightFailed = true;
      tracker.init(
        CRITICAL_BUDGET_THRESHOLD,
        new Date(Date.now() + 60000).toISOString(),
      );
      warn(
        MODULE,
        "Could not check rate limit — using conservative budget, skipping the starred phase:",
        errorMessage(error),
      );
    }

    if (searchBudget <= 0) {
      // An exhausted REST Search bucket is no reason to abort the run:
      // Phase 0 lists on GraphQL and vets on the much larger Core API bucket,
      // Phase 1 reads the Core bucket, and broad/maintained run on GraphQL
      // (#284). The starred-phase gate below already skips the
      // one budget-gated phase, and the tracker paces the remaining
      // merge-stat search calls until the quota resets.
      this.rateLimitWarning =
        "GitHub search API quota exhausted — skipping the starred phase; other phases don't use it.";
      warn(MODULE, this.rateLimitWarning);
    }

    // Derive search context
    const mergedPRRepos = this.stateReader.getReposWithMergedPRs();
    const openPRRepos = this.stateReader.getReposWithOpenPRs();
    const starredRepos = this.getStarredRepos();
    const starredRepoSet = new Set(starredRepos);
    const lowScoringRepos = new Set(
      this.deriveLowScoringRepos(config.minRepoScoreThreshold).map((r) =>
        r.toLowerCase(),
      ),
    );

    // Build query parts
    const isAnyLanguage = languages.some((l) => l.toLowerCase() === "any");
    const langQuery = isAnyLanguage
      ? ""
      : languages.map(languageQualifier).join(" ");

    // Build reusable filter (repo-name sets lowercased; see buildIssueFilter)
    const aiBlocklisted = new Set(
      config.aiPolicyBlocklist.map((r) => r.toLowerCase()),
    );
    if (aiBlocklisted.size > 0) {
      debug(
        MODULE,
        `[AI_POLICY_FILTER] Filtering issues from ${aiBlocklisted.size} blocklisted repo(s): ${[...aiBlocklisted].join(", ")}`,
      );
    }
    const baseFilterConfig = {
      excludedRepos: new Set(config.excludeRepos.map((r) => r.toLowerCase())),
      excludeOrgs: new Set(
        (config.excludeOrgs ?? []).map((o) => o.toLowerCase()),
      ),
      aiBlocklisted,
      lowScoringRepos,
      skippedUrls: new Set(
        [...(options.skippedUrls ?? [])].map((u) => u.toLowerCase()),
      ),
      now: new Date(),
      includeDocIssues: config.includeDocIssues ?? true,
      complexRepos: new Set(
        config.complexIssues === "warm"
          ? mergedPRRepos.map((r) => r.toLowerCase())
          : [],
      ),
    };
    const dropped: DropCounts = new Map();
    const filterIssues = buildIssueFilter(
      { ...baseFilterConfig, maxAgeDays: config.maxIssueAgeDays || 90 },
      dropped,
    );
    // Phase 0 (contributed repos) gets a relaxed age window so the existing
    // backlog surfaces, not just issues active in the last 90 days.
    const filterIssuesPhase0 = buildIssueFilter(
      { ...baseFilterConfig, maxAgeDays: CONTRIBUTED_REPO_MAX_AGE_DAYS },
      dropped,
    );

    // Phase 0: Repos the user has engaged with — merged PRs first (strongest
    // signal), then open PRs (active engagement even without a merge yet).
    // Every one is read each run; `repoRotationOffsets.merged` is no longer
    // consulted. Empty when the merged strategy is off: the list doubles as
    // the other phases' exclusion set, and excluding repos that no phase will
    // search would hide them altogether.
    const repoRotation = options.repoRotationOffsets ?? {};
    const phase0Repos = enabledStrategies.has("merged")
      ? [...new Set([...mergedPRRepos, ...openPRRepos])].slice(
          0,
          PHASE0_MAX_REPOS,
        )
      : [];
    const phase0RepoSet = new Set(phase0Repos);
    const preferredOrgs = config.preferredOrgs ?? [];
    // Filter, then window. The Phase 0 set is the same every run now, so the
    // filtered list is stable; windowing first could land on ten repos that
    // are all in the set, leaving nothing to search and the cursor stuck
    // (it only advances when the phase runs).
    const starredToSearch = rotatingWindow(
      starredRepos.filter((r) => !phase0RepoSet.has(r)),
      STARRED_REPOS_PER_RUN,
      repoRotation.starred ?? 0,
    );

    // Whether each strategy has anything to search this run. Broad and
    // maintained always can; the starred phase is also REST-budget-gated.
    const canRun: Record<SearchStrategy, boolean> = {
      all: false,
      merged: phase0Repos.length > 0,
      orgs: preferredOrgs.length > 0,
      starred:
        starredToSearch.length > 0 && searchBudget >= CRITICAL_BUDGET_THRESHOLD,
      broad: true,
      maintained: true,
    };

    // Keep starred repos out of the other phases only when the starred phase
    // will search them. Otherwise nothing would, and their issues could never
    // be found (#437).
    const excludedStarredSet =
      enabledStrategies.has("starred") && canRun.starred
        ? starredRepoSet
        : new Set<string>();

    // One runner per strategy: query the phase for up to `wanted` candidates,
    // fold the result in, and record the strategy as used. Both execution
    // modes below call these; they differ only in which phases run and when.
    const broadDelay =
      options.broadPhaseDelayMs ?? config.broadPhaseDelayMs ?? 0;
    const runStrategy: Record<
      Exclude<SearchStrategy, "all">,
      (wanted: number) => Promise<void>
    > = {
      merged: async (wanted) => {
        recordPhaseResult(
          "0",
          await runPhase0(
            this.octokit,
            this.vetter,
            phase0Repos,
            wanted,
            filterIssuesPhase0,
            (repo) => this.stateReader.getRepoScore(repo),
            minStars,
          ),
        );
        strategiesUsed.push("merged");
      },
      orgs: async (wanted) => {
        recordPhaseResult(
          "orgs",
          await runPhaseOrgs(
            this.octokit,
            this.vetter,
            preferredOrgs,
            languages,
            isAnyLanguage,
            labels,
            wanted,
            minStars,
            phase0RepoSet,
            excludedStarredSet,
            filterIssues,
            tracker,
          ),
        );
        strategiesUsed.push("orgs");
      },
      starred: async (wanted) => {
        const before = viableCandidateCount();
        recordPhaseResult(
          "1",
          await runPhase1(
            this.octokit,
            this.vetter,
            starredToSearch,
            labels,
            wanted,
            filterIssues,
          ),
        );
        // The labeled pass is the cheap fast path; the sweep is the coverage
        // mechanism over every starred repo (#378).
        const found = viableCandidateCount() - before;
        if (options.starredSweep && found < wanted) {
          recordPhaseResult(
            "1sweep",
            await this.runStarredSweep(
              starredRepos.filter((r) => !phase0RepoSet.has(r)),
              options.starredSweep.cursors,
              wanted - found,
              filterIssues,
              allCandidates,
            ),
          );
        }
        // Recorded only when the phase actually queried (#130)
        strategiesUsed.push("starred");
      },
      broad: async (wanted) => {
        recordPhaseResult(
          "2",
          await runPhase2(
            this.octokit,
            this.vetter,
            scopes,
            labels,
            config.labels,
            languages,
            isAnyLanguage,
            wanted,
            minStars,
            phase0RepoSet,
            excludedStarredSet,
            allCandidates,
            filterIssues,
            tracker,
            options.languageRotationOffset ?? 0,
          ),
        );
        strategiesUsed.push("broad");
      },
      maintained: async (wanted) => {
        const seedExclude = new Set(
          [...phase0RepoSet, ...starredRepoSet].map((r) => r.toLowerCase()),
        );
        const orgSeeds = await fetchOrgSeedRepos(
          this.octokit,
          mergedPRRepos,
          seedExclude,
          minStars,
          repoRotation.seedOrgs,
        );
        for (const r of orgSeeds.repos) seedExclude.add(r.toLowerCase());
        const depSeeds = await fetchDependencySeedRepos(
          this.octokit,
          seedExclude,
          minStars,
        );
        for (const r of depSeeds.repos) seedExclude.add(r.toLowerCase());
        const activitySeeds = await fetchActivitySeedRepos(
          this.octokit,
          languages,
          seedExclude,
          minStars,
          tracker,
        );
        const result = await runPhase3(
          this.octokit,
          this.vetter,
          langQuery,
          minStars,
          config.projectCategories ?? [],
          wanted,
          phase0RepoSet,
          starredRepoSet,
          excludedStarredSet,
          starredRepos,
          allCandidates,
          filterIssues,
          repoRotation.maintained ?? 0,
          [
            { name: "org seeds", repos: orgSeeds.repos },
            { name: "dependency seeds", repos: depSeeds.repos },
            { name: "activity seeds", repos: activitySeeds.repos },
          ],
        );
        recordPhaseResult("3", {
          ...result,
          rateLimitHit:
            result.rateLimitHit ||
            orgSeeds.rateLimitHit ||
            depSeeds.rateLimitHit ||
            activitySeeds.rateLimitHit,
        });
        this.maintainedWindowsRead = {
          starred: result.windowsRead,
          seedOrgs: result.windowsRead && !orgSeeds.rateLimitHit,
        };
        strategiesUsed.push("maintained");
      },
    };

    // Whether this run passed over the starred strategy for lack of REST
    // search quota (drives the rate-limit note below).
    let starredSkippedForBudget = searchBudget < CRITICAL_BUDGET_THRESHOLD;

    if (options.strategyRotationOffset !== undefined) {
      // Round-robin (#336): one strategy per run, rotating across runs, so a
      // search costs one phase's API calls instead of all of them. The cursor
      // is a position in the full strategy list; the run takes the first
      // strategy from there that is enabled and has something to search, and
      // the caller moves the cursor to just after it. Keying on the fixed full
      // list keeps positions stable when the runnable set changes, and moving
      // past the strategy that ran keeps the turns fair when some can't run.
      // If the chosen strategy finds nothing viable, fall through to the next
      // so a run is never empty just because its strategy was dry.
      const cursor = options.strategyRotationOffset;
      const n = CONCRETE_STRATEGIES.length;
      const order = CONCRETE_STRATEGIES.map(
        (_, i) => CONCRETE_STRATEGIES[(cursor + i) % n]!,
      ).filter((s) => enabledStrategies.has(s));
      // Only a quota block on starred's own turn counts as a skip; a run that
      // never reached starred didn't lose anything to the quota.
      starredSkippedForBudget = false;
      for (const strategy of order) {
        if (!canRun[strategy]) {
          if (strategy === "starred" && starredToSearch.length > 0) {
            starredSkippedForBudget = true;
          }
          continue;
        }
        if (strategiesUsed.length > 0) await applyInterPhaseDelay();
        info(MODULE, `Round-robin: running the ${strategy} strategy`);
        await runStrategy[strategy](maxResults - viableCandidateCount());
        if (viableCandidateCount() > 0) break;
      }
    } else {
      // All enabled phases in fixed order.
      const orgsPhaseEnabled = canRun.orgs && enabledStrategies.has("orgs");

      // --full mode (#377): every enabled phase runs, and none is skipped
      // because earlier phases already filled the budget. Phases split
      // maxResults evenly in the fixed order below: the k-th phase to run may
      // fill the results up to ceil(maxResults * k / runnablePhaseCount), so
      // its budget is its fair share plus whatever earlier phases left unused.
      // A phase that comes up short passes its slots on to the next one, and
      // the total can still reach maxResults. Each phase asks for at least one
      // candidate so it still queries when maxResults is below the phase
      // count. Per-phase budget and yield are logged so a starved phase shows.
      const isFullMode = options.full === true;
      const runnablePhaseCount = isFullMode
        ? [
            canRun.merged && enabledStrategies.has("merged"),
            orgsPhaseEnabled,
            // canRun.starred already requires a non-empty starred window
            // and REST quota, the same conditions the starred phase checks.
            canRun.starred && enabledStrategies.has("starred"),
            enabledStrategies.has("broad"),
            enabledStrategies.has("maintained"),
          ].filter(Boolean).length
        : 0;
      const perPhaseQuota = isFullMode
        ? Math.ceil(maxResults / Math.max(1, runnablePhaseCount))
        : 0;
      if (isFullMode) {
        info(
          MODULE,
          `--full mode: ${runnablePhaseCount} phase(s) enabled, per-phase quota ${perPhaseQuota} (maxResults ${maxResults})`,
        );
      }

      let fullPhasesStarted = 0;
      const runFullPhase = async (
        strategy: Exclude<SearchStrategy, "all">,
      ): Promise<void> => {
        fullPhasesStarted++;
        const budget = Math.max(
          1,
          Math.ceil(
            (maxResults * fullPhasesStarted) / Math.max(1, runnablePhaseCount),
          ) - viableCandidateCount(),
        );
        const before = allCandidates.length;
        await runStrategy[strategy](budget);
        info(
          MODULE,
          `--full ${strategy}: yielded ${allCandidates.length - before} of budget ${budget}`,
        );
      };

      // Only cap Phase 0 when a later phase can actually consume the reserved
      // budget — otherwise (no starred repos, broad/maintained disabled) the
      // reservation would just shrink the result set with nothing to fill it.
      const otherStrategiesCanRun =
        orgsPhaseEnabled ||
        (canRun.starred && enabledStrategies.has("starred")) ||
        enabledStrategies.has("broad") ||
        enabledStrategies.has("maintained");

      if (canRun.merged && enabledStrategies.has("merged")) {
        // Cap Phase 0's share so it can't consume the whole budget and starve
        // the starred/broad phases (which only run while results are needed).
        // At least one slot stays reserved: rounding 80% up would otherwise
        // hand Phase 0 the whole budget for maxResults under 5.
        const phase0Cap = otherStrategiesCanRun
          ? Math.max(
              1,
              Math.min(
                Math.ceil(maxResults * PHASE0_MAX_SHARE),
                maxResults - 1,
              ),
            )
          : maxResults;
        if (isFullMode) {
          await runFullPhase("merged");
        } else {
          await runStrategy.merged(
            Math.min(maxResults - viableCandidateCount(), phase0Cap),
          );
        }
      }

      // Orgs phase: preferred organizations (broad-style search with org:
      // qualifiers). Runs before starred so org results get first claim on the
      // remaining budget — the user asked for these orgs explicitly.
      if (
        (isFullMode || viableCandidateCount() < maxResults) &&
        orgsPhaseEnabled
      ) {
        await applyInterPhaseDelay();
        if (isFullMode) {
          await runFullPhase("orgs");
        } else {
          await runStrategy.orgs(maxResults - viableCandidateCount());
        }
      }

      // Phase 1: Starred repos
      if (
        (isFullMode || viableCandidateCount() < maxResults) &&
        starredRepos.length > 0 &&
        searchBudget >= CRITICAL_BUDGET_THRESHOLD &&
        enabledStrategies.has("starred")
      ) {
        await applyInterPhaseDelay();
        if (starredToSearch.length > 0) {
          if (isFullMode) {
            await runFullPhase("starred");
          } else {
            await runStrategy.starred(maxResults - viableCandidateCount());
          }
        }
      }

      // Phase 2: General search (with rate limit mitigation)
      // Clamp to maxResults - 1: the phase gate below already skips the whole
      // phase at >= maxResults, so any larger threshold would be unsatisfiable
      // (the default 15 vs default maxResults 10 made this dead config). 0
      // stays "never skip".
      const configuredSkipThreshold =
        config.skipBroadWhenSufficientResults ?? 8;
      const skipThreshold =
        configuredSkipThreshold > 0
          ? Math.min(configuredSkipThreshold, maxResults - 1)
          : 0;

      const viableBeforeBroad = viableCandidateCount();
      if (
        !isFullMode &&
        viableBeforeBroad >= maxResults &&
        enabledStrategies.has("broad")
      ) {
        // Log the gate skip (#266): without this line a gated-off phase is
        // indistinguishable in the log from one that silently failed.
        info(
          MODULE,
          `Skipping broad search: ${viableBeforeBroad} viable candidate(s) already meet maxResults (${maxResults})`,
        );
      } else if (enabledStrategies.has("broad")) {
        // In normal mode: skip broad search only if we already have enough
        // VIABLE candidates from NEW repos. Phases 0/1 only ever search the
        // user's affinity + starred repos, so counting their candidates here
        // would gate off the broad phase — the one phase that surfaces repos
        // the user hasn't touched. Counting only viable new-repo candidates
        // keeps "sufficient results" meaning "enough NEW work" — not "we
        // re-found issues in the same repos" and not "we found issues the
        // vetter already ruled out" (#265). Preferred-org candidates are
        // affinity results too — the user named those orgs — so they must not
        // gate off the broad phase either.
        // In full mode: broad always runs with its share of the budget; skip
        // gates are bypassed so every enabled phase queries (#377).
        const preferredOrgSet = new Set(
          preferredOrgs.map((o) => o.toLowerCase()),
        );
        const newRepoCandidateCount = isFullMode
          ? 0
          : allCandidates.filter(
              (c) =>
                isViable(c) &&
                !phase0RepoSet.has(c.issue.repo) &&
                !starredRepoSet.has(c.issue.repo) &&
                !preferredOrgSet.has(
                  c.issue.repo.split("/")[0]?.toLowerCase() ?? "",
                ),
            ).length;
        if (
          !isFullMode &&
          skipThreshold > 0 &&
          newRepoCandidateCount >= skipThreshold
        ) {
          info(
            MODULE,
            `Skipping broad search: already found ${newRepoCandidateCount} viable candidate(s) from new repos (threshold: ${skipThreshold})`,
          );
        } else {
          // Always apply baseline inter-phase delay
          await applyInterPhaseDelay();

          // Apply additional broad-phase cooldown, but skip if previous phases found nothing
          if (allCandidates.length > 0 && broadDelay > 0) {
            info(
              MODULE,
              `Waiting ${(broadDelay / 1000).toFixed(0)}s for rate limit cooldown before broad search...`,
            );
            await sleep(broadDelay);
          } else if (allCandidates.length === 0) {
            info(
              MODULE,
              `Skipping broad phase delay: no results from previous phases, proceeding immediately`,
            );
          }

          // Viable shortfall, not raw length: skip candidates already in
          // allCandidates must not shrink what phase 2 is asked to find (#265).
          // In full mode the phase takes its share instead (#377).
          if (isFullMode) {
            await runFullPhase("broad");
          } else {
            await runStrategy.broad(maxResults - viableBeforeBroad);
          }
        }
      }

      // Phase 3: Actively maintained repos
      const viableBeforeMaintained = viableCandidateCount();
      if (
        !isFullMode &&
        viableBeforeMaintained >= maxResults &&
        enabledStrategies.has("maintained")
      ) {
        // Gate-skip log (#266), same reason as the broad phase above.
        info(
          MODULE,
          `Skipping maintained search: ${viableBeforeMaintained} viable candidate(s) already meet maxResults (${maxResults})`,
        );
      } else if (enabledStrategies.has("maintained")) {
        await applyInterPhaseDelay();
        if (isFullMode) {
          await runFullPhase("maintained");
        } else {
          await runStrategy.maintained(maxResults - viableBeforeMaintained);
        }
      }
    }

    // Without this line a filter that drops good issues goes unnoticed (#427).
    if (dropped.size > 0) {
      info(
        MODULE,
        `dropped before vetting: ${[...dropped]
          .sort(([, a], [, b]) => b.size - a.size)
          .map(([reason, urls]) => `${urls.size} ${reason}`)
          .join(", ")}`,
      );
    }

    // Build result / error summary. With broad/maintained now on GraphQL (which
    // does not draw from the REST Search bucket), only the starred phase is
    // still REST-budget-gated (CRITICAL). So "phases skipped for budget" now
    // means the starred phase was dropped, not the heavy broad/maintained ones.
    const phasesSkippedForBudget = starredSkippedForBudget;
    const budgetNote = phasesSkippedForBudget
      ? preflightFailed
        ? " The starred-repo phase was skipped as a precaution because the rate-limit check failed (quota unknown); the other strategies don't use that quota."
        : ` The starred-repo phase was skipped due to critically low API quota (${searchBudget} remaining); the other strategies don't use that quota.`
      : "";

    if (allCandidates.length === 0) {
      const errorDetails = [
        phaseErrors["0"]
          ? `Phase 0 (merged-PR repos): ${phaseErrors["0"]}`
          : null,
        phaseErrors["orgs"]
          ? `Orgs phase (preferred orgs): ${phaseErrors["orgs"]}`
          : null,
        phaseErrors["1"]
          ? `Phase 1 (starred repos): ${phaseErrors["1"]}`
          : null,
        phaseErrors["1sweep"]
          ? `Starred sweep: ${phaseErrors["1sweep"]}`
          : null,
        phaseErrors["2"] ? `Phase 2 (general): ${phaseErrors["2"]}` : null,
        phaseErrors["3"]
          ? `Phase 3 (maintained repos): ${phaseErrors["3"]}`
          : null,
      ].filter(Boolean);
      const details =
        errorDetails.length > 0 ? ` ${errorDetails.join(". ")}.` : "";

      if (rateLimitHitDuringSearch || phasesSkippedForBudget) {
        this.rateLimitWarning =
          `Search returned no results due to GitHub API rate limits.${details}${budgetNote} ` +
          `Try again after the rate limit resets.`;
        return { candidates: [], strategiesUsed };
      }

      throw new ValidationError(
        `No issue candidates found across all search phases.${details} ` +
          "Try adjusting your search criteria (languages, labels) or check your network connection.",
        strategiesUsed,
      );
    }

    if (rateLimitHitDuringSearch || phasesSkippedForBudget) {
      this.rateLimitWarning =
        `Search results may be incomplete: GitHub API rate limits were hit during search.${budgetNote} ` +
        `Found ${allCandidates.length} candidate${allCandidates.length === 1 ? "" : "s"} but some search phases were limited. ` +
        `Try again after the rate limit resets for complete results.`;
    }

    // Personalization annotation (#1244, extended #168): tag candidates with a
    // net `personalization` marker (preferRepos/preferLanguages/boostIssueTypes
    // add, avoidRepos subtracts) before sorting so the sort tier has values to
    // read. Returns a new array (no in-place candidate mutation, #158); a no-op
    // when none of the bias lists are supplied.
    const ranked = annotateBoost(allCandidates, {
      preferLanguages: options.preferLanguages,
      preferRepos: options.preferRepos,
      avoidRepos: options.avoidRepos,
      boostIssueTypes: options.boostIssueTypes,
    });

    // Sort by priority, recommendation, boost (#1244), then viability score
    ranked.sort((a, b) => {
      const priorityOrder: Record<SearchPriority, number> = {
        merged_pr: 0,
        starred: 1,
        normal: 2,
      };
      const priorityDiff =
        priorityOrder[a.searchPriority] - priorityOrder[b.searchPriority];
      if (priorityDiff !== 0) return priorityDiff;

      const recommendationOrder = { approve: 0, needs_review: 1, skip: 2 };
      const recDiff =
        recommendationOrder[a.recommendation] -
        recommendationOrder[b.recommendation];
      if (recDiff !== 0) return recDiff;

      // Personalization tier (#1244): higher boost wins. boostScoreOf treats
      // an unboosted candidate as 0 so they rank below boosted peers but stay
      // ordered among themselves by viabilityScore. No-op when
      // `preferLanguages`/`preferRepos` are absent — every candidate scores 0
      // and the difference collapses.
      const boostDiff = boostScoreOf(b) - boostScoreOf(a);
      if (boostDiff !== 0) return boostDiff;

      return b.viabilityScore - a.viabilityScore;
    });

    // Viable candidates fill the final slots first (#265): the sort above
    // ranks searchPriority before recommendation, so a skip-recommended
    // phase-0/1 candidate would otherwise displace a viable broad-phase one
    // from the maxResults slice — exactly the candidates the viable-count
    // gate ran phases 2/3 to find. Skips only occupy leftover slots.
    const capped = applyPerRepoCap(
      viableFirst(ranked),
      KNOWN_REPO_PER_REPO_CAP,
    );

    // Diversity counterweight (#1244): when `diversityRatio > 0`, reserve
    // a fraction of the final slots for candidates that matched neither
    // preference list. No-op when the ratio is 0 or absent — collapses to
    // the original `slice(0, maxResults)` behavior.
    const finalPicks = applyDiversityRatio(
      capped,
      maxResults,
      options.diversityRatio ?? 0,
    );

    // A good sweep issue that lost its place to other results was never shown,
    // so the next sweep has to read it again.
    if (this.starredSweepCursors) {
      const shown = new Set(finalPicks.map((c) => c.issue.url));
      this.starredSweepCursors = holdCursors(
        this.starredSweepCursors,
        this.sweptViable.filter((i) => !shown.has(i.html_url)),
        new Date(),
      );
    }

    info(
      MODULE,
      `Search complete: ${tracker.getTotalCalls()} REST Search API call(s) + ${getGraphQLSearchQueryCount()} GraphQL broad-search query/queries used, ${finalPicks.length} candidates returned`,
    );
    return { candidates: finalPicks, strategiesUsed };
  }

  /**
   * Vet a specific issue for claimability and project health.
   * @param issueUrl - Full GitHub issue URL
   * @returns The vetted issue candidate with recommendation and scores
   * @throws {ValidationError} If the URL is invalid or the issue cannot be fetched
   */
  async vetIssue(issueUrl: string): Promise<IssueCandidate> {
    return this.vetter.vetIssue(issueUrl);
  }

  /**
   * Derive low-scoring repos from the state reader.
   * A repo is considered "low-scoring" if its score is below the threshold.
   * Repos that only ever rejected the user's PRs count too (#431), unless the
   * user has a PR open there now.
   */
  private deriveLowScoringRepos(threshold: number): string[] {
    const lowScoring: string[] = [];
    const openPRRepos = new Set(this.stateReader.getReposWithOpenPRs());
    const knownRepos = new Set([
      ...(this.stateReader.getReposWithClosedPRs?.() ?? []).filter(
        (r) => !openPRRepos.has(r),
      ),
      ...this.stateReader.getReposWithMergedPRs(),
      ...this.stateReader.getStarredRepos(),
    ]);
    for (const repo of knownRepos) {
      const score = this.stateReader.getRepoScore(repo);
      if (score !== null && score < threshold) {
        lowScoring.push(repo);
      }
    }
    return lowScoring;
  }
}
