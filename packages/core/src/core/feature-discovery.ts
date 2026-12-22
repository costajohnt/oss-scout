/**
 * Feature Discovery — orchestrates `scout features` mode: surfaces
 * feature-scoped contribution opportunities in repos where the user has
 * 3+ merged PRs, ranked into separate "quick wins" and "bigger bets" buckets.
 *
 * Reuses existing infrastructure:
 * - issue-vetting.ts    — per-issue vetting + scoring (with featureSignals)
 * - issue-scoring.ts    — viability score (existing weights + feature bonuses)
 * - http-cache.ts       — response cache
 * - errors.ts           — auth/rate-limit propagation
 *
 * No state singletons — anchor repos are resolved from RepoScore[] passed in.
 */

import type { Octokit } from "@octokit/rest";
import type { RepoScore, Horizon } from "./schemas.js";
import type { IssueCandidate } from "./types.js";
import type { IssueVetter } from "./issue-vetting.js";
import {
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
  OssScoutError,
  rethrowIfFatal,
} from "./errors.js";
import { info, warn } from "./logger.js";
import { extractRepoFromUrl } from "./utils.js";
import { fetchRoadmapIssueRefs } from "./roadmap.js";
import {
  cachedSearchIssues,
  interleaveArrays,
  languageQualifier,
} from "./search-phases.js";
import { queryRepos } from "./warm-repos.js";

const MODULE = "feature-discovery";

/**
 * Anchor repos per GraphQL query. The throttling plugin sends one GraphQL
 * request a second, so batching is what makes a long anchor list fast (#452).
 * With 50 issues each, five of the busiest public repos stay within GitHub's
 * per-query resource limit; 100 each does not.
 */
const REPOS_PER_QUERY = 5;

/**
 * Open unassigned issues read per anchor repo, most recently updated first.
 * Labels are matched here, not in the query, because GitHub can only filter on
 * exact label names.
 */
const ISSUES_PER_REPO = 50;

/**
 * Matches of one repo that count toward "enough to vet". A low number keeps
 * one busy repo from ending the walk before the others are read.
 */
const MATCHES_COUNTED_PER_REPO = 3;

/** Batches in a row without one readable repo before the walk gives up. */
const MAX_DEAD_BATCHES = 2;

/** Ceiling on issues vetted per run, whatever count is asked for. */
const MAX_VETS = 60;

/** Vets in flight at once, as in the search pipeline. */
const VET_CONCURRENCY = 3;

/** Minimum viability score for a feature candidate to surface — same as scout search. */
const MIN_VIABILITY_SCORE = 40;

/** Default minimum merged-PR count for a repo to qualify as an anchor. */
export const ANCHOR_THRESHOLD = 3;

/** Default quick-wins / bigger-bets split ratio (60/40). */
export const DEFAULT_SPLIT_RATIO = 0.6;

/**
 * Resolve anchor repos: those with mergedPRCount >= threshold (default 3),
 * sorted by mergedPRCount descending. ScoutState stores repoScores as a
 * Record<string, RepoScore>, so we read its values.
 *
 * @param threshold Override minimum merged-PR count (#98).
 */
export function resolveAnchorRepos(
  repoScores: Record<string, RepoScore>,
  threshold: number = ANCHOR_THRESHOLD,
): string[] {
  return Object.values(repoScores)
    .filter((rs) => rs.mergedPRCount >= threshold)
    .sort((a, b) => b.mergedPRCount - a.mergedPRCount)
    .map((rs) => rs.repo);
}

/** Labels that promote an issue to the "bigger-bet" bucket. */
export const BIGGER_BET_LABELS = new Set([
  "roadmap",
  "accepted-rfc",
  "proposal",
]);

/** Lower-case words of a label, one space apart, whatever separates them. */
function labelWords(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * True when `label` contains `term` as whole words: "type: new feature" and
 * "kind/feature-request" both carry "feature".
 */
function labelHasTerm(label: string, term: string): boolean {
  return ` ${labelWords(label)} `.includes(` ${labelWords(term)} `);
}

/**
 * True when the label, or its value after a prefix such as "type:" or "kind/",
 * is one of FEATURE_EXCLUSION_LABELS. Matching by word would also exclude "not
 * a bug" and "needs documentation".
 */
function isExclusionLabel(label: string): boolean {
  const value = label.split(/[:/]/).pop()!;
  return [...FEATURE_EXCLUSION_LABELS].some(
    (term) =>
      labelWords(label) === labelWords(term) ||
      labelWords(value) === labelWords(term),
  );
}

/** True when any label contains any of the terms. */
function hasLabelTerm(labels: string[], terms: Iterable<string>): boolean {
  const list = [...terms];
  return labels.some((l) => list.some((t) => labelHasTerm(l, t)));
}

/**
 * Classify an issue into "quick-win" or "bigger-bet" based on
 * maintainer-commitment signals (milestone presence, label set, ROADMAP.md
 * membership). Roadmap membership (#95) is treated as an explicit
 * maintainer commitment and forces the bigger-bet horizon.
 */
export function classifyHorizon(input: {
  hasMilestone: boolean;
  labels: string[];
  isOnRoadmap?: boolean;
}): Horizon {
  if (input.hasMilestone || input.isOnRoadmap) return "bigger-bet";
  return hasLabelTerm(input.labels, BIGGER_BET_LABELS)
    ? "bigger-bet"
    : "quick-win";
}

/** A vetted issue candidate stamped with its horizon classification. */
export type FeatureCandidate = IssueCandidate & { horizon: Horizon };

/**
 * Split feature candidates into two buckets respecting a configurable
 * quick-wins / bigger-bets ratio (default 60/40). If either bucket is
 * short, redirect the deficit to the other bucket. Each bucket is
 * sorted by viabilityScore descending.
 *
 * @param ratio Fraction (0..1) of `count` to allocate to quick wins (#99).
 */
export function splitByHorizon(
  candidates: FeatureCandidate[],
  count: number,
  ratio: number = DEFAULT_SPLIT_RATIO,
): { quickWins: FeatureCandidate[]; biggerBets: FeatureCandidate[] } {
  const allQuick = candidates
    .filter((c) => c.horizon === "quick-win")
    .sort((a, b) => b.viabilityScore - a.viabilityScore);
  const allBigger = candidates
    .filter((c) => c.horizon === "bigger-bet")
    .sort((a, b) => b.viabilityScore - a.viabilityScore);

  // Clamp: the public library API validates nothing, and an out-of-range
  // ratio made targetBigger negative and the result exceed count (#312).
  // Same pattern as applyDiversityRatio.
  const clampedRatio = Math.max(0, Math.min(1, ratio));
  const targetQuick = Math.round(count * clampedRatio);
  const targetBigger = count - targetQuick;

  const quickTaken = Math.min(allQuick.length, targetQuick);
  const biggerTaken = Math.min(allBigger.length, targetBigger);

  // Redirect deficits.
  let quickFinal = quickTaken;
  let biggerFinal = biggerTaken;
  const quickDeficit = targetQuick - quickTaken;
  const biggerDeficit = targetBigger - biggerTaken;
  if (quickDeficit > 0) {
    biggerFinal = Math.min(allBigger.length, biggerFinal + quickDeficit);
  }
  if (biggerDeficit > 0) {
    quickFinal = Math.min(allQuick.length, quickFinal + biggerDeficit);
  }

  return {
    quickWins: allQuick.slice(0, quickFinal),
    biggerBets: allBigger.slice(0, biggerFinal),
  };
}

/** Feature labels used to filter issues. Any-of match, by whole words. */
export const FEATURE_LABELS = [
  "enhancement",
  "feature",
  "feature-request",
  "proposal",
  "roadmap",
  "accepted-rfc",
] as const;

/** Labels excluded from feature-mode results (overlap with `scout` territory). */
export const FEATURE_EXCLUSION_LABELS = new Set([
  "good first issue",
  "bug",
  "documentation",
]);

/**
 * Labels that signal "the maintainer wants outside contributions". When any
 * is present, combined with no linked PR and an issue age >= 60 days, the
 * issue is treated as wontfix-no-contributor (#96).
 */
export const WONTFIX_NO_CONTRIBUTOR_LABELS = new Set([
  "help wanted",
  "contributions welcome",
  "up-for-grabs",
  "bounty",
  "pinned",
  "unmaintained",
]);

/** Minimum days an issue must be open to qualify as wontfix-no-contributor. */
export const WONTFIX_MIN_AGE_DAYS = 60;

/**
 * Pure detector for the "wontfix because no contributor stepped up" pattern (#96).
 *
 * True when:
 *   - issue carries any of WONTFIX_NO_CONTRIBUTOR_LABELS, AND
 *   - issue has been open at least `minAgeDays` days (default 60)
 *
 * The orchestrator already filters out assigned issues before reaching the
 * vetter. Linked-PR cases are deliberately not gated here: the existing
 * -30 viability penalty for `hasExistingPR` already discounts those, and
 * checking `hasLinkedPR` would require deferring scoring until after vet,
 * doubling the work for a marginally cleaner signal.
 */
export function detectWontfixNoContributor(input: {
  labels: string[];
  createdAt: string;
  now?: Date;
  minAgeDays?: number;
}): boolean {
  const matched = input.labels.some((l) =>
    WONTFIX_NO_CONTRIBUTOR_LABELS.has(l.toLowerCase()),
  );
  if (!matched) return false;
  const created = new Date(input.createdAt);
  if (Number.isNaN(created.getTime())) return false;
  const now = input.now ?? new Date();
  const ageDays = (now.getTime() - created.getTime()) / (1000 * 60 * 60 * 24);
  return ageDays >= (input.minAgeDays ?? WONTFIX_MIN_AGE_DAYS);
}

export const NO_ANCHORS_MESSAGE =
  "No anchor repos yet (need 3+ merged PRs in a repo). Try `scout search` to build relationships first.";

export const NO_RESULTS_MESSAGE =
  "No open feature opportunities in your anchor repos right now. Check back next week, or try `scout search` for fix-mode work.";

/** For an empty list when the run ended with issues or repos left to check. */
const stoppedEarlyMessage = (
  vetted: number,
  issuesLeft: number,
  reposLeft: number,
): string =>
  `None of the ${vetted} feature issues checked qualified. ${issuesLeft} more issues and ${reposLeft} anchor repos were not checked.`;

export interface FeatureSearchResult {
  quickWins: FeatureCandidate[];
  biggerBets: FeatureCandidate[];
  anchorRepos: string[];
  /** Why the list is empty, or what could not be read. Null when complete. */
  message: string | null;
}

export interface DiscoverFeaturesOptions {
  octokit: Octokit;
  vetter: IssueVetter;
  repoScores: Record<string, RepoScore>;
  count: number;
  /** Override default anchor threshold (3 merged PRs). */
  anchorThreshold?: number;
  /** Override default split ratio (0.6 = 60% quick wins, 40% bigger bets). */
  splitRatio?: number;
  /** Repos the user excluded — anchors must honor them like search does (#307). */
  excludeRepos?: string[];
  /** Orgs the user excluded (#307). */
  excludeOrgs?: string[];
  /** Repos with anti-AI contribution policies (#307). */
  aiPolicyBlocklist?: string[];
  /** Drop candidates from repos below this star count, like search does. */
  minStars?: number;
  /** Issue URLs on the user's skip list; dropped before vetting (#419). */
  skippedUrls?: ReadonlySet<string>;
  /** Called with each issue the vetter ruled out; those are never returned. */
  onSkipped?: (candidate: FeatureCandidate) => void;
}

/**
 * Case-insensitive repo/org exclusion shared by both feature paths (#307).
 * The search pipeline has always honored excludeRepos/excludeOrgs/
 * aiPolicyBlocklist; feature discovery previously bypassed all three on the
 * anchor path and the blocklist on the broad path.
 */
function buildRepoExclusionFilter(opts: {
  excludeRepos?: string[];
  excludeOrgs?: string[];
  aiPolicyBlocklist?: string[];
}): (repoFullName: string) => boolean {
  const excluded = new Set(
    [...(opts.excludeRepos ?? []), ...(opts.aiPolicyBlocklist ?? [])].map((r) =>
      r.toLowerCase(),
    ),
  );
  const excludedOrgs = new Set(
    (opts.excludeOrgs ?? []).map((o) => o.toLowerCase()),
  );
  return (repoFullName: string): boolean => {
    const lower = repoFullName.toLowerCase();
    if (excluded.has(lower)) return false;
    const org = lower.split("/")[0];
    return !(org && excludedOrgs.has(org));
  };
}

/** Keeps feature issues the user has not skipped. URLs compare case-insensitively. */
function buildIssueItemFilter(
  skippedUrls: ReadonlySet<string> = new Set(),
): (item: RawIssueItem) => boolean {
  const skipped = new Set([...skippedUrls].map((u) => u.toLowerCase()));
  return (item) =>
    isFeatureIssue(item) && !skipped.has(item.html_url.toLowerCase());
}

interface RawIssueItem {
  html_url: string;
  title?: string;
  labels?: Array<{ name?: string } | string>;
  comments?: number;
  reactions?: { total_count?: number } | null;
  milestone?: { number?: number } | null;
  pull_request?: unknown;
  assignee?: unknown;
  created_at?: string;
  number?: number;
}

function extractLabels(item: RawIssueItem): string[] {
  if (!Array.isArray(item.labels)) return [];
  return item.labels
    .map((l) => (typeof l === "string" ? l : l?.name))
    .filter((s): s is string => typeof s === "string");
}

function isFeatureIssue(item: RawIssueItem): boolean {
  const labels = extractLabels(item);
  return hasLabelTerm(labels, FEATURE_LABELS) && !labels.some(isExclusionLabel);
}

interface FeatureIssueNode {
  number: number;
  url: string;
  title: string;
  createdAt: string;
  milestone: { number: number } | null;
  comments: { totalCount: number };
  reactions: { totalCount: number };
  labels: { nodes: ({ name: string } | null)[] | null } | null;
}

interface FeatureRepoNode {
  isArchived?: boolean;
  stargazerCount?: number;
  issues: { nodes: (FeatureIssueNode | null)[] | null } | null;
}

const FEATURE_REPO_FIELDS = `isArchived
        stargazerCount
        issues(first: ${ISSUES_PER_REPO}, states: OPEN, filterBy: { assignee: null }, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number
            url
            title
            createdAt
            milestone { number }
            comments { totalCount }
            reactions { totalCount }
            labels(first: 20) { nodes { name } }
          }
        }`;

/**
 * Open, unassigned issues of each repo, or the error that kept it from being
 * read. GraphQL because the REST issues list mixes in pull requests, which
 * fill the page in a busy repo (#429). A repo that no longer exists, is
 * archived or is below `minStars` has no issues. A repo that failed next to
 * others is read once more on its own, so one that breaks its query does not
 * hide its neighbours. `queryFailed` means GitHub answered none of it, as
 * opposed to refusing single repos.
 */
async function listOpenIssues(
  octokit: Octokit,
  repos: string[],
  minStars: number,
  isRetry = false,
): Promise<{ lists: Array<RawIssueItem[] | Error>; queryFailed: boolean }> {
  let data: Record<string, FeatureRepoNode | null | undefined> = {};
  let errorTypes = new Map<string, string>();
  let queryError: Error | null = null;
  try {
    ({ data, errorTypes } = await queryRepos<FeatureRepoNode>(
      octokit,
      repos,
      FEATURE_REPO_FIELDS,
      isRetry,
    ));
  } catch (err: unknown) {
    rethrowIfFatal(err);
    queryError = err instanceof Error ? err : new Error(String(err));
  }

  let queryFailed = queryError !== null;
  const lists: Array<RawIssueItem[] | Error> = [];
  for (const [i, repo] of repos.entries()) {
    const type = errorTypes.get(`r${i}`);
    const node = data[`r${i}`];
    const nodes = node?.issues?.nodes;
    if (type === "NOT_FOUND") {
      warn(MODULE, `${repo} no longer exists or is not visible to this token`);
      lists.push([]);
    } else if (type === "FORBIDDEN") {
      lists.push(
        Object.assign(new Error("GitHub denied access (FORBIDDEN)"), {
          status: 403,
        }),
      );
    } else if (nodes && type === undefined) {
      const usable = !node.isArchived && !(node.stargazerCount! < minStars);
      lists.push(
        usable ? nodes.flatMap((n) => (n ? [toRawIssueItem(n)] : [])) : [],
      );
    } else if (repos.length > 1) {
      const solo = await listOpenIssues(octokit, [repo], minStars, true);
      lists.push(...solo.lists);
      queryFailed &&= solo.queryFailed;
    } else {
      lists.push(
        queryError ?? new Error(type ?? "GitHub returned no issue list"),
      );
    }
  }
  return { lists, queryFailed };
}

function toRawIssueItem(node: FeatureIssueNode): RawIssueItem {
  return {
    html_url: node.url,
    title: node.title,
    labels: (node.labels?.nodes ?? []).flatMap((l) => (l ? [l] : [])),
    comments: node.comments.totalCount,
    reactions: { total_count: node.reactions.totalCount },
    milestone: node.milestone,
    created_at: node.createdAt,
    number: node.number,
  };
}

/**
 * Failures of one step over several repos, queries or issues. All failing is
 * an outage and throws, so it cannot read as "nothing found"; some failing
 * yields a sentence for the result's message (#429).
 */
function incompleteNote(
  action: string,
  unit: string,
  errors: unknown[],
  total: number,
): string | null {
  if (errors.length === 0) return null;
  const last = errors[errors.length - 1];
  if (errors.length === total) {
    // The status keeps resolveErrorCode right when every request was forbidden.
    const status = getHttpStatusCode(last);
    const shared = errors.every((e) => getHttpStatusCode(e) === status);
    throw Object.assign(
      new OssScoutError(
        `Could not ${action} any of ${total} ${unit}: ${errorMessage(last)}`,
        "FEATURES_UNAVAILABLE",
      ),
      { status: shared ? status : undefined },
    );
  }
  const note = `Could not ${action} ${errors.length} of ${total} ${unit}, so this list may be incomplete.`;
  warn(MODULE, note);
  return note;
}

/**
 * Extract feature signals from a raw issue, vet it, and classify its horizon.
 * Shared by the anchor (discoverFeatures) and broad (discoverFeaturesBroad)
 * paths (#157). Returns null when the repo is below the star floor; vetting
 * errors propagate to the caller.
 *
 * `roadmapRefs` is only supplied by the anchor path: when present, the roadmap
 * signal is threaded into both the vet call and the horizon classifier exactly
 * as before; the broad path omits it (roadmap scraping is per-repo and kept out
 * of the cheap broad search).
 */
async function vetAndClassify(
  item: RawIssueItem,
  vetter: IssueVetter,
  minStars: number,
  roadmapRefs?: ReadonlySet<number>,
): Promise<FeatureCandidate | null> {
  const labels = extractLabels(item);
  const hasMilestone = !!item.milestone;
  const reactions = item.reactions?.total_count ?? 0;
  const comments = item.comments ?? 0;
  const wontfixNoContributor = item.created_at
    ? detectWontfixNoContributor({ labels, createdAt: item.created_at })
    : false;
  const useRoadmap = roadmapRefs !== undefined;
  const onRoadmap =
    useRoadmap &&
    typeof item.number === "number" &&
    roadmapRefs.has(item.number);

  const candidate = await vetter.vetIssue(item.html_url, {
    featureSignals: {
      reactions,
      comments,
      hasMilestone,
      wontfixNoContributor,
      ...(useRoadmap ? { onRoadmap } : {}),
    },
  });

  // Same rule as search: a failed health check keeps the candidate, since its
  // star count is unknown. The count comes from the vet, so a repo that grows
  // past the floor qualifies again on its own; a past merge does not exempt
  // an anchor repo.
  if (
    !candidate.projectHealth.checkFailed &&
    (candidate.projectHealth.stargazersCount ?? 0) < minStars
  ) {
    return null;
  }

  const horizon = classifyHorizon({
    hasMilestone,
    labels,
    ...(useRoadmap ? { isOnRoadmap: onRoadmap } : {}),
  });
  return { ...candidate, horizon };
}

interface VetItem {
  item: RawIssueItem;
  roadmapRefs?: ReadonlySet<number>;
}

interface VetOptions {
  vetter: IssueVetter;
  count: number;
  minStars?: number;
  splitRatio?: number;
  onSkipped?: (candidate: FeatureCandidate) => void;
}

/** What one run has vetted so far. */
interface VetRun {
  passing: FeatureCandidate[];
  failures: unknown[];
  vetted: number;
  /** The rate limit that cut the run short. */
  rateLimit: unknown;
}

const newVetRun = (): VetRun => ({
  passing: [],
  failures: [],
  vetted: 0,
  rateLimit: null,
});

/**
 * Keeps a rate limit on the run and returns true, so the caller can stop and
 * still return what passed. Throws a 401. Anything else is the caller's.
 */
function endsRun(run: VetRun, err: unknown): boolean {
  if (!isRateLimitError(err)) {
    rethrowIfFatal(err);
    return false;
  }
  run.rateLimit = err;
  return true;
}

/**
 * Vet the issues and keep the ones neither ruled out nor below the score
 * floor. Stops at a rate limit. Shared by the anchor and broad paths.
 */
async function vetItems(
  items: VetItem[],
  run: VetRun,
  opts: VetOptions,
): Promise<void> {
  if (items.length > 0) info(MODULE, `Vetting ${items.length} issues...`);
  for (let i = 0; i < items.length; i += VET_CONCURRENCY) {
    const batch = items.slice(i, i + VET_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(({ item, roadmapRefs }) =>
        vetAndClassify(item, opts.vetter, opts.minStars ?? 0, roadmapRefs),
      ),
    );
    run.vetted += batch.length;
    let limited = false;
    for (const [j, outcome] of settled.entries()) {
      if (outcome.status === "rejected") {
        const err: unknown = outcome.reason;
        if (endsRun(run, err)) {
          limited = true;
          continue;
        }
        warn(
          MODULE,
          `vet failed for ${batch[j]!.item.html_url}: ${errorMessage(err)}`,
        );
        // Deleted since it was listed: a miss, not a sign of an outage.
        const status = getHttpStatusCode(err);
        if (status !== 404 && status !== 410) run.failures.push(err);
        continue;
      }
      const candidate = outcome.value;
      if (!candidate) continue;
      if (candidate.recommendation === "skip") {
        opts.onSkipped?.(candidate);
        continue;
      }
      // Drop low-viability results — same threshold as scout search.
      if (candidate.viabilityScore >= MIN_VIABILITY_SCORE) {
        run.passing.push(candidate);
      }
    }
    if (limited) return;
  }
}

/**
 * Split what passed by horizon and say what is missing. Throws the rate limit
 * when it left nothing to return. `notes` carries what the listing step could
 * not read.
 */
function finishRun(
  run: VetRun,
  opts: VetOptions,
  emptyMessage: string,
  notes: Array<string | null>,
): Omit<FeatureSearchResult, "anchorRepos"> {
  if (run.rateLimit && run.passing.length === 0) throw run.rateLimit;
  const split = splitByHorizon(run.passing, opts.count, opts.splitRatio);
  const message = [
    split.quickWins.length + split.biggerBets.length === 0
      ? emptyMessage
      : null,
    ...notes,
    incompleteNote("vet", "issues", run.failures, run.vetted),
    run.rateLimit
      ? `Stopped early, so this list may be incomplete: ${errorMessage(run.rateLimit)}`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  return { ...split, message: message || null };
}

/**
 * Orchestrate `scout features`: anchor resolution → per-repo issue listing
 * → feature-signal extraction → vetting → horizon classification → bucket split.
 *
 * Returns separate "quick wins" and "bigger bets" buckets per the 60/40 target,
 * with a human-friendly message when no anchors qualify or no candidates pass
 * the viability threshold.
 *
 * Auth errors (401) propagate. A rate limit ends the run: what passed until
 * then is returned with a note in `message`, and it throws when nothing did.
 * Per-repo and per-issue failures are named in `message`, and throw when every
 * repo or issue failed.
 */
export async function discoverFeatures(
  opts: DiscoverFeaturesOptions,
): Promise<FeatureSearchResult> {
  const includeRepo = buildRepoExclusionFilter(opts);
  const anchorRepos = resolveAnchorRepos(
    opts.repoScores,
    opts.anchorThreshold,
  ).filter(includeRepo);
  if (anchorRepos.length === 0) {
    return {
      quickWins: [],
      biggerBets: [],
      anchorRepos: [],
      message: NO_ANCHORS_MESSAGE,
    };
  }

  const includeIssue = buildIssueItemFilter(opts.skippedUrls);
  const run = newVetRun();
  const failures: unknown[] = [];
  let queue: VetItem[] = [];
  let reposRead = 0;
  let matchesCounted = 0;
  let deadBatches = 0;

  const readBatch = async (batch: string[]): Promise<VetItem[][]> => {
    const { lists, queryFailed } = await listOpenIssues(
      opts.octokit,
      batch,
      opts.minStars ?? 0,
    );
    const matches = await Promise.all(
      lists.map(async (list, j) => {
        if (list instanceof Error) {
          warn(
            MODULE,
            `failed to list issues for ${batch[j]}: ${errorMessage(list)}`,
          );
          return [];
        }
        const items = list.filter(includeIssue);
        if (items.length === 0) return [];
        // Roadmap scraping (#95) is only worth its probes for a repo with
        // something to classify; the refs serve every issue of that repo.
        const [owner, repo] = batch[j]!.split("/");
        const roadmapRefs = await fetchRoadmapIssueRefs(
          opts.octokit,
          owner!,
          repo!,
        );
        return items.map((item) => ({ item, roadmapRefs }));
      }),
    );
    failures.push(...lists.filter((l) => l instanceof Error));
    deadBatches = queryFailed ? deadBatches + 1 : 0;
    return matches;
  };

  info(MODULE, `Reading issues in ${anchorRepos.length} anchor repos...`);
  // Three vets per wanted result leaves room for rejects. When more than that
  // are rejected, later rounds read and vet further, up to MAX_VETS.
  let target = Math.min(Math.max(opts.count * 3, 10), MAX_VETS);
  for (;;) {
    const found: VetItem[][] = [];
    while (
      !run.rateLimit &&
      reposRead < anchorRepos.length &&
      matchesCounted < target
    ) {
      const batch = anchorRepos.slice(reposRead, reposRead + REPOS_PER_QUERY);
      try {
        found.push(...(await readBatch(batch)));
      } catch (err: unknown) {
        // What was read can still be vetted: that is mostly another quota.
        if (endsRun(run, err)) break;
        throw err;
      }
      reposRead += batch.length;
      for (const m of found.slice(-batch.length)) {
        matchesCounted += Math.min(m.length, MATCHES_COUNTED_PER_REPO);
      }
      info(MODULE, `Read ${reposRead} of ${anchorRepos.length} anchor repos`);
      if (deadBatches >= MAX_DEAD_BATCHES) {
        // The API is down; the repos not tried count as failed too.
        const last = failures[failures.length - 1];
        failures.push(...anchorRepos.slice(reposRead).map(() => last));
        reposRead = anchorRepos.length;
      }
    }
    // The repos take turns, so no single one uses up the vets.
    queue = interleaveArrays([queue, ...found]);
    await vetItems(queue.splice(0, target - run.vetted), run, opts);
    const exhausted = queue.length === 0 && reposRead === anchorRepos.length;
    if (
      run.rateLimit ||
      exhausted ||
      run.failures.length === run.vetted ||
      run.passing.length >= opts.count ||
      run.vetted >= MAX_VETS
    ) {
      break;
    }
    target = Math.min(target * 2, MAX_VETS);
  }

  const unread = anchorRepos.length - reposRead;
  return {
    ...finishRun(
      run,
      opts,
      queue.length > 0 || unread > 0
        ? stoppedEarlyMessage(run.vetted, queue.length, unread)
        : NO_RESULTS_MESSAGE,
      [
        run.rateLimit && run.passing.length === 0
          ? null
          : incompleteNote(
              "list issues in",
              "anchor repos",
              failures,
              reposRead,
            ),
      ],
    ),
    anchorRepos,
  };
}

// ── Broad / cross-repo mode (#100) ──────────────────────────────────────

export const NO_BROAD_RESULTS_MESSAGE =
  "No open feature opportunities matched your filters. Try widening your language preferences in `scout config`.";

export interface DiscoverFeaturesBroadOptions {
  octokit: Octokit;
  vetter: IssueVetter;
  count: number;
  /** Languages from user preferences ("any" disables the filter). */
  languages?: string[];
  excludeRepos?: string[];
  excludeOrgs?: string[];
  /** Repos with anti-AI contribution policies, filtered post-search (#307). */
  aiPolicyBlocklist?: string[];
  /** Drop candidates from repos below this star count, like search does. */
  minStars?: number;
  /** Override default split ratio. */
  splitRatio?: number;
  /** Maximum search results to vet (default 30). */
  maxToVet?: number;
  /** Issue URLs on the user's skip list; dropped before vetting (#419). */
  skippedUrls?: ReadonlySet<string>;
  /** Called with each issue the vetter ruled out; those are never returned. */
  onSkipped?: (candidate: FeatureCandidate) => void;
}

const DEFAULT_BROAD_MAX_TO_VET = 30;

/**
 * Build a GitHub Search query for cross-repo feature discovery.
 *
 * Exported separately from `discoverFeaturesBroad` so the query construction
 * is independently testable without mocking the Search API.
 */
export function buildBroadFeatureSearchQuery(opts: {
  /** Single language per query; see buildBroadFeatureSearchQueries. */
  language?: string;
  excludeRepos?: string[];
  excludeOrgs?: string[];
}): string {
  const parts: string[] = ["is:issue", "is:open", "no:assignee"];

  // Feature labels, any-of. GitHub issue search does not evaluate a
  // parenthesized `(label:"a" OR label:"b")` group as a label OR: measured
  // live, the six-label OR-group returned 0 results while the comma form
  // `label:"a","b"` returned 450,842 (and the comma form matches the
  // inclusion-exclusion sum of the single-label counts exactly). The comma
  // form is one qualifier and spends no boolean operators.
  const labelClause = `label:${FEATURE_LABELS.map((l) => JSON.stringify(l)).join(",")}`;
  parts.push(labelClause);

  // Exclude labels that overlap with `scout` territory.
  for (const excl of FEATURE_EXCLUSION_LABELS) {
    parts.push(`-label:"${excl}"`);
  }

  if (opts.language) {
    parts.push(languageQualifier(opts.language));
  }

  // User exclusions.
  for (const repo of opts.excludeRepos ?? []) {
    parts.push(`-repo:${repo}`);
  }
  for (const org of opts.excludeOrgs ?? []) {
    parts.push(`-user:${org}`);
  }

  return parts.join(" ");
}

/**
 * One query per language. A combined `(language:a OR language:b)` clause
 * used to push the query past GitHub's 5-operator limit (#121); the label
 * clause no longer spends operators, but the per-language fan-out stays
 * because multi-language qualifiers combined with a label filter also
 * misbehave on the search backend (see buildLanguageVariants in
 * search-phases.ts). "any" disables the filter.
 */
export function buildBroadFeatureSearchQueries(opts: {
  languages?: string[];
  excludeRepos?: string[];
  excludeOrgs?: string[];
}): string[] {
  const base = {
    excludeRepos: opts.excludeRepos,
    excludeOrgs: opts.excludeOrgs,
  };
  const languages = (opts.languages ?? []).filter(
    (l) => l && l.toLowerCase() !== "any",
  );
  if (languages.length === 0) {
    return [buildBroadFeatureSearchQuery(base)];
  }
  return languages.map((language) =>
    buildBroadFeatureSearchQuery({ ...base, language }),
  );
}

/**
 * Orchestrate broad / cross-repo feature discovery (#100). Bypasses anchor
 * resolution; runs a single GitHub Search API query for feature-labeled
 * open issues across the entire ecosystem, filtered by the user's language
 * preferences and excluded repos/orgs.
 *
 * Designed for first-touch contributors who haven't yet built repo
 * relationships and so wouldn't qualify under the default `scout features`
 * anchor-based path.
 *
 * Auth errors (401) propagate. A rate limit ends the run: what passed until
 * then is returned with a note in `message`, and it throws when nothing did.
 * Other failures of a query or a vet are named in `message`, and throw when
 * all of them failed.
 */
export async function discoverFeaturesBroad(
  opts: DiscoverFeaturesBroadOptions,
): Promise<FeatureSearchResult> {
  const queries = buildBroadFeatureSearchQueries({
    languages: opts.languages,
    excludeRepos: opts.excludeRepos,
    excludeOrgs: opts.excludeOrgs,
  });
  const maxToVet = opts.maxToVet ?? DEFAULT_BROAD_MAX_TO_VET;

  // cachedSearchIssues pays the budget tracker and the 15-minute search
  // cache; this was previously the only Search API call in the pipeline
  // outside that infrastructure (#121). Runtime items keep the rich
  // fields (milestone, reactions, ...) the narrow cache type omits.
  const perQuery: RawIssueItem[][] = [];
  const failures: unknown[] = [];
  const run = newVetRun();
  for (const query of queries) {
    let data;
    try {
      data = await cachedSearchIssues(opts.octokit, {
        q: query,
        sort: "interactions",
        order: "desc",
        per_page: maxToVet,
      });
    } catch (err: unknown) {
      // What was found can still be vetted: search has a quota of its own.
      if (endsRun(run, err)) break;
      warn(MODULE, `broad feature search failed: ${errorMessage(err)}`);
      failures.push(err);
      continue;
    }
    perQuery.push(data.items as unknown as RawIssueItem[]);
  }
  // The languages take turns, so the cut to maxToVet covers all of them (#418).
  const merged = [
    ...new Map(
      interleaveArrays(perQuery).map((raw) => [raw.html_url, raw]),
    ).values(),
  ];
  const note = incompleteNote("run", "searches", failures, queries.length);
  // The queries already carry -repo:/-org: exclusions; the blocklist is
  // filtered here instead so it can't blow GitHub's query-length/operator
  // limits, and the post-filter also backstops the query path (#307).
  const includeRepo = buildRepoExclusionFilter(opts);
  const includeIssue = buildIssueItemFilter(opts.skippedUrls);
  const items = merged
    .filter((it) => !it.pull_request && !it.assignee && includeIssue(it))
    .filter((it) => {
      const repo = extractRepoFromUrl(it.html_url);
      return repo === null || includeRepo(repo);
    })
    .slice(0, maxToVet);

  // No roadmapRefs: roadmap scraping is per-repo and deliberately skipped
  // on the broad path to keep it cheap. Anchor mode keeps the bonus.
  await vetItems(
    items.map((item) => ({ item })),
    run,
    opts,
  );
  return {
    ...finishRun(run, opts, NO_BROAD_RESULTS_MESSAGE, [note]),
    anchorRepos: [],
  };
}
