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
  OssScoutError,
  rethrowIfFatal,
} from "./errors.js";
import { warn } from "./logger.js";
import { sleep, extractRepoFromUrl } from "./utils.js";
import { fetchRoadmapIssueRefs } from "./roadmap.js";
import { cachedSearchIssues, interleaveArrays } from "./search-phases.js";

const MODULE = "feature-discovery";

/** Pause between per-repo issue lists; GraphQL bills the points bucket, so a light pace is enough. */
const INTER_REPO_DELAY_MS = 500;

/**
 * Open unassigned issues read per anchor repo, most recently updated first
 * (GitHub's page maximum). Labels are matched here, not in the query, because
 * GitHub can only filter on exact label names.
 */
const ISSUES_PER_REPO = 100;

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

/**
 * True when `label` contains `term` as whole words, whatever separates them:
 * "type: new feature" and "kind/feature-request" both carry "feature".
 */
function labelHasTerm(label: string, term: string): boolean {
  const words = (s: string): string =>
    ` ${s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()} `;
  return words(label).includes(words(term));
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
  return (
    hasLabelTerm(labels, FEATURE_LABELS) &&
    !hasLabelTerm(labels, FEATURE_EXCLUSION_LABELS)
  );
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

interface FeatureIssuesResponse {
  repository: {
    issues: { nodes: (FeatureIssueNode | null)[] | null } | null;
  } | null;
}

const FEATURE_ISSUES_QUERY = `query featureIssues($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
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
    }
  }
}`;

/**
 * Open, unassigned issues of one repo. GraphQL because the REST issues list
 * mixes in pull requests, which fill the page in a busy repo (#429). A repo
 * that no longer exists has no issues; any other failure throws.
 */
async function listOpenIssues(
  octokit: Octokit,
  owner: string,
  name: string,
): Promise<RawIssueItem[]> {
  let data: FeatureIssuesResponse | undefined;
  try {
    data = await octokit.graphql<FeatureIssuesResponse>(FEATURE_ISSUES_QUERY, {
      owner,
      name,
    });
  } catch (err: unknown) {
    rethrowIfFatal(err);
    const { data: partial, errors } = err as {
      data?: FeatureIssuesResponse | null;
      errors?: Array<{ type?: string }>;
    };
    if (errors?.some((e) => e.type === "NOT_FOUND")) {
      warn(MODULE, `${owner}/${name} no longer exists: ${errorMessage(err)}`);
      return [];
    }
    if (!partial?.repository?.issues?.nodes) throw err;
    data = partial;
  }
  const nodes = data?.repository?.issues?.nodes;
  if (!nodes) throw new Error("GitHub returned no issue list");
  return nodes.flatMap((n) =>
    n
      ? [
          {
            html_url: n.url,
            title: n.title,
            labels: (n.labels?.nodes ?? []).flatMap((l) => (l ? [l] : [])),
            comments: n.comments.totalCount,
            reactions: { total_count: n.reactions.totalCount },
            milestone: n.milestone,
            created_at: n.createdAt,
            number: n.number,
          },
        ]
      : [],
  );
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
    throw Object.assign(
      new OssScoutError(
        `Could not ${action} any of ${total} ${unit}: ${errorMessage(last)}`,
        "FEATURES_UNAVAILABLE",
      ),
      { status: getHttpStatusCode(last) },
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

/**
 * Vet the listed issues, drop the ones ruled out or below the score floor, and
 * split the rest by horizon. Shared tail of the anchor and broad paths.
 * `notes` carries what the listing step could not read.
 */
async function vetAndSplit(
  items: Array<{ item: RawIssueItem; roadmapRefs?: ReadonlySet<number> }>,
  opts: {
    vetter: IssueVetter;
    count: number;
    minStars?: number;
    splitRatio?: number;
    onSkipped?: (candidate: FeatureCandidate) => void;
  },
  emptyMessage: string,
  notes: Array<string | null>,
): Promise<Omit<FeatureSearchResult, "anchorRepos">> {
  const passing: FeatureCandidate[] = [];
  const failures: unknown[] = [];
  for (const { item, roadmapRefs } of items) {
    let candidate: FeatureCandidate | null;
    try {
      candidate = await vetAndClassify(
        item,
        opts.vetter,
        opts.minStars ?? 0,
        roadmapRefs,
      );
    } catch (err: unknown) {
      rethrowIfFatal(err);
      warn(MODULE, `vet failed for ${item.html_url}: ${errorMessage(err)}`);
      // Deleted since it was listed: a miss, not a sign of an outage.
      const status = getHttpStatusCode(err);
      if (status !== 404 && status !== 410) failures.push(err);
      continue;
    }
    if (!candidate) continue;
    if (candidate.recommendation === "skip") {
      opts.onSkipped?.(candidate);
      continue;
    }
    // Drop low-viability results — same threshold as scout search.
    if (candidate.viabilityScore >= MIN_VIABILITY_SCORE) {
      passing.push(candidate);
    }
  }

  const split = splitByHorizon(passing, opts.count, opts.splitRatio);
  const message = [
    split.quickWins.length + split.biggerBets.length === 0
      ? emptyMessage
      : null,
    ...notes,
    incompleteNote("vet", "issues", failures, items.length),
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
 * Auth (401) and rate-limit errors propagate. Per-repo and per-issue failures
 * are named in `message`, and throw when every repo or issue failed.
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
  const perRepo: Array<
    Array<{ item: RawIssueItem; roadmapRefs: ReadonlySet<number> }>
  > = [];
  const failures: unknown[] = [];

  for (let i = 0; i < anchorRepos.length; i++) {
    if (i > 0) await sleep(INTER_REPO_DELAY_MS);
    const [owner, repo] = anchorRepos[i].split("/");
    // Issues list and roadmap fetch run in parallel — roadmap scraping (#95)
    // adds at most one extra GET per anchor repo and the result is reused
    // across every issue in this loop iteration.
    try {
      const [issues, roadmapRefs] = await Promise.all([
        listOpenIssues(opts.octokit, owner, repo),
        fetchRoadmapIssueRefs(opts.octokit, owner, repo),
      ]);
      perRepo.push(
        issues.filter(includeIssue).map((item) => ({ item, roadmapRefs })),
      );
    } catch (err: unknown) {
      rethrowIfFatal(err);
      warn(
        MODULE,
        `failed to list issues for ${anchorRepos[i]}: ${errorMessage(err)}`,
      );
      failures.push(err);
    }
  }

  const note = incompleteNote(
    "list issues in",
    "anchor repos",
    failures,
    anchorRepos.length,
  );
  // One repo can now list a hundred matches, so bound the vetting and take
  // turns between repos: no single one uses up the vets.
  const toVet = interleaveArrays(perRepo).slice(
    0,
    Math.max(DEFAULT_MAX_TO_VET, opts.count * 2),
  );
  return {
    ...(await vetAndSplit(toVet, opts, NO_RESULTS_MESSAGE, [note])),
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

const DEFAULT_MAX_TO_VET = 30;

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
    parts.push(`language:${opts.language}`);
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
 * Auth (401) and rate-limit errors propagate. Other failures of a query or a
 * vet are named in `message`, and throw when all of them failed.
 */
export async function discoverFeaturesBroad(
  opts: DiscoverFeaturesBroadOptions,
): Promise<FeatureSearchResult> {
  const queries = buildBroadFeatureSearchQueries({
    languages: opts.languages,
    excludeRepos: opts.excludeRepos,
    excludeOrgs: opts.excludeOrgs,
  });
  const maxToVet = opts.maxToVet ?? DEFAULT_MAX_TO_VET;

  // cachedSearchIssues pays the budget tracker and the 15-minute search
  // cache; this was previously the only Search API call in the pipeline
  // outside that infrastructure (#121). Runtime items keep the rich
  // fields (milestone, reactions, ...) the narrow cache type omits.
  const merged: RawIssueItem[] = [];
  const seenUrls = new Set<string>();
  const failures: unknown[] = [];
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
      rethrowIfFatal(err);
      warn(MODULE, `broad feature search failed: ${errorMessage(err)}`);
      failures.push(err);
      continue;
    }
    for (const raw of data.items as unknown as RawIssueItem[]) {
      if (seenUrls.has(raw.html_url)) continue;
      seenUrls.add(raw.html_url);
      merged.push(raw);
    }
  }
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

  return {
    // No roadmapRefs: roadmap scraping is per-repo and deliberately skipped
    // on the broad path to keep it cheap. Anchor mode keeps the bonus.
    ...(await vetAndSplit(
      items.map((item) => ({ item })),
      opts,
      NO_BROAD_RESULTS_MESSAGE,
      [note],
    )),
    anchorRepos: [],
  };
}
