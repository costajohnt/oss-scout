/**
 * Zod schemas for all types persisted in oss-scout state.
 *
 * This file is the single source of truth for persisted type shapes.
 * Types are inferred via `z.infer<>` at the bottom.
 */
import { z } from "zod";

// ── Enum schemas ────────────────────────────────────────────────────

// Only "candidate" is ever assigned (TrackedIssue.status is hardcoded in
// issue-vetting). The "claimed" / "in_progress" / "pr_submitted" values were
// vestigial from the autopilot extraction and never set; TrackedIssue is an
// in-memory type, not part of persisted ScoutState, so trimming them carries
// no migration risk (#155).
export const IssueStatusSchema = z.enum(["candidate"]);

export const ProjectCategorySchema = z.enum([
  "nonprofit",
  "devtools",
  "infrastructure",
  "web-frameworks",
  "data-ml",
  "education",
]);

export const IssueScopeSchema = z.enum([
  "beginner",
  "intermediate",
  "advanced",
]);

export const SearchStrategySchema = z.enum([
  "merged",
  "orgs",
  "starred",
  "broad",
  "maintained",
  "all",
]);

/** All concrete strategies (excludes 'all' meta-strategy). */
export const CONCRETE_STRATEGIES = [
  "merged",
  "orgs",
  "starred",
  "broad",
  "maintained",
] as const;

// ── Leaf schemas ────────────────────────────────────────────────────

export const RepoSignalsSchema = z.looseObject({
  hasActiveMaintainers: z.boolean(),
  // Retained for backward compatibility but no longer affects the repo score
  // (#167): nothing computes it, and hasActiveMaintainers is the live activity
  // proxy. Kept so old persisted state and the search JSON output still parse.
  isResponsive: z.boolean(),
  hasHostileComments: z.boolean(),
});

export const RepoScoreSchema = z.looseObject({
  repo: z.string(),
  score: z.number(),
  mergedPRCount: z.number(),
  closedWithoutMergeCount: z.number(),
  avgResponseDays: z.number().nullable(),
  lastMergedAt: z.string().optional(),
  lastEvaluatedAt: z.string(),
  signals: RepoSignalsSchema,
  stargazersCount: z.number().optional(),
  language: z.string().nullable().optional(),
});

export const StoredMergedPRSchema = z.looseObject({
  url: z.string(),
  title: z.string(),
  mergedAt: z.string(),
});

export const StoredClosedPRSchema = z.looseObject({
  url: z.string(),
  title: z.string(),
  closedAt: z.string(),
});

export const StoredOpenPRSchema = z.looseObject({
  url: z.string(),
  title: z.string(),
  openedAt: z.string(),
});

// ── Contribution schemas ────────────────────────────────────────────

export const ContributionGuidelinesSchema = z.object({
  branchNamingConvention: z.string().optional(),
  commitMessageFormat: z.string().optional(),
  prTitleFormat: z.string().optional(),
  requiredChecks: z.array(z.string()).optional(),
  testFramework: z.string().optional(),
  testCoverageRequired: z.boolean().optional(),
  testFileNaming: z.string().optional(),
  linter: z.string().optional(),
  formatter: z.string().optional(),
  styleGuideUrl: z.string().optional(),
  issueClaimProcess: z.string().optional(),
  reviewProcess: z.string().optional(),
  claRequired: z.boolean().optional(),
  rawContent: z.string().optional(),
});

export const LinkedPRSchema = z.object({
  number: z.number(),
  author: z.string(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  url: z.string(),
  /**
   * ISO-8601 timestamp of the linked PR's last update. Optional so existing
   * persisted state validates unchanged. Used by `isLinkedPRStalled` to
   * surface stale revive opportunities (#97).
   */
  updatedAt: z.string().optional(),
});

export const IssueVettingResultSchema = z.object({
  passedAllChecks: z.boolean(),
  checks: z.object({
    noExistingPR: z.boolean(),
    notClaimed: z.boolean(),
    projectActive: z.boolean(),
    clearRequirements: z.boolean(),
    contributionGuidelinesFound: z.boolean(),
  }),
  contributionGuidelines: ContributionGuidelinesSchema.optional(),
  linkedPR: LinkedPRSchema.nullable().optional(),
  notes: z.array(z.string()),
});

export const TrackedIssueSchema = z.object({
  id: z.number(),
  url: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  status: IssueStatusSchema,
  labels: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  vetted: z.boolean(),
  vettingResult: IssueVettingResultSchema.optional(),
});

// ── Skipped issue schema ──────────────────────────────────────────

export const SkippedIssueSchema = z.looseObject({
  url: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  skippedAt: z.string(),
  /** Why it was skipped: the vetter's reasons, or what a host passed (#343). */
  reason: z.string().optional(),
  /**
   * Who skipped it: "vetter", or "user" for a manual skip or a host's. Absent
   * in older entries; read it through isManualSkip in state-merge.ts. A plain
   * string, so a value from a newer binary still loads.
   */
  source: z.string().optional(),
  /**
   * Whether this entry is permanent. Manual skips are permanent (true); vetter-
   * derived skips for transient conditions (linked PR closed, own PR in flight,
   * accumulated soft-skips) are non-permanent (false) and eligible for
   * cullExpiredSkips. Entries without this field (written before #348) default
   * to true so they are never silently dropped.
   */
  permanent: z.boolean().default(true),
});

// ── Saved candidate schema ─────────────────────────────────────────

export const HorizonSchema = z.enum(["quick-win", "bigger-bet"]);

export const SavedCandidateSchema = z.looseObject({
  issueUrl: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  labels: z.array(z.string()),
  recommendation: z.enum(["approve", "skip", "needs_review"]),
  viabilityScore: z.number(),
  // Tightened from z.string() to the actual 3-value union (#158). `.catch`
  // keeps old persisted state loadable: any unrecognized stored value (or a
  // future-version value) decodes to "normal" instead of failing the parse.
  searchPriority: z.enum(["merged_pr", "starred", "normal"]).catch("normal"),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  lastScore: z.number(),
  horizon: HorizonSchema.optional(),
  /**
   * Availability status recorded by the previous `vet-list` run, so the next
   * run can report transitions ("was available, now claimed") instead of
   * re-diffing full snapshots (#165). "error" is never stored.
   */
  lastStatus: z
    .enum(["still_available", "claimed", "closed", "has_pr"])
    .optional(),
  /** When lastStatus was recorded. Absent in older state. */
  lastStatusAt: z.string().optional(),
});

// ── Scout preferences schema ────────────────────────────────────────

export const PersistenceModeSchema = z.enum(["local", "gist"]);

/** See `complexIssues` in ScoutPreferencesSchema. */
export const ComplexIssuesModeSchema = z.enum(["off", "warm"]);

export const ScoutPreferencesSchema = z.looseObject({
  githubUsername: z.string().default(""),
  languages: z.array(z.string()).default(["any"]),
  labels: z.array(z.string()).default(["good first issue", "help wanted"]),
  scope: z.array(IssueScopeSchema).optional(),
  excludeRepos: z.array(z.string()).default([]),
  excludeOrgs: z.array(z.string()).default([]),
  // Orgs whose repos the "orgs" search phase targets with org: qualifiers.
  // Empty (the default) disables the phase even when the strategy is enabled.
  preferredOrgs: z.array(z.string()).default([]),
  aiPolicyBlocklist: z.array(z.string()).default(["matplotlib/matplotlib"]),
  projectCategories: z.array(ProjectCategorySchema).default([]),
  minStars: z.number().min(0).default(50),
  maxIssueAgeDays: z.number().default(90),
  includeDocIssues: z.boolean().default(true),
  minRepoScoreThreshold: z.number().default(4),
  // Fixed pause before a search moves on to the next strategy. Defaults to
  // 0 (#334): SearchBudgetTracker already paces every search call against
  // the 30/min window and the pre-flight quota, so the old 30s pin only
  // added wall clock. Retained as a knob for hosts that want spacing.
  interPhaseDelayMs: z.number().min(0).max(120000).default(0),
  persistence: PersistenceModeSchema.default("local"),
  defaultStrategy: z.array(SearchStrategySchema).optional(),
  /**
   * Persisted personalization defaults (#168). The `--prefer-languages`,
   * `--prefer-repos`, and `--diversity-ratio` search flags override these when
   * passed, so a stored preference removes the need to retype the boost every
   * search. Empty / 0 disables the corresponding signal (same as the flags).
   */
  preferLanguages: z.array(z.string()).default([]),
  preferRepos: z.array(z.string()).default([]),
  diversityRatio: z.number().min(0).max(1).default(0),
  // Soft penalty (milder than the hard excludeRepos filter): candidates in
  // these `owner/repo` slugs are pushed down the ranking but not removed (#168).
  avoidRepos: z.array(z.string()).default([]),
  // Soft boost for candidates whose issue labels match one of these types,
  // case-insensitive (e.g. "bug", "good first issue") (#168).
  boostIssueTypes: z.array(z.string()).default([]),
  // Broad-phase cooldown. Now that the broad phase runs on GraphQL (points
  // bucket, 5000/hr) rather than the REST Search bucket (30/min), the long
  // secondary-rate-limit cooldown is no longer needed; defaults to 0 (no extra
  // pause). Retained as a knob for hosts that still want to throttle the phase.
  broadPhaseDelayMs: z.number().min(0).max(300000).default(0),
  /**
   * Skip the expensive broad phase once this many candidates were found by
   * the cheaper phases. Clamped at runtime to maxResults - 1 so it stays
   * satisfiable; 0 disables skipping entirely.
   */
  skipBroadWhenSufficientResults: z.number().int().min(0).max(100).default(8),
  /**
   * Optional Ollama model id used for SLM pre-triage during vetting
   * (oss-autopilot#1122). Empty disables the feature. Recommended values:
   * `gemma4:e4b` (default for capable hardware) or `gemma4:e2b` /
   * `qwen3:1.7b` for low-RAM machines.
   */
  slmTriageModel: z.string().default(""),
  /**
   * Override the Ollama HTTP host. Defaults to `http://127.0.0.1:11434`
   * when empty. Useful when Ollama runs on a different machine on the
   * local network.
   */
  slmTriageHost: z.string().default(""),
  /**
   * Surface issues that are not starter-shaped. "warm" unlocks them in repos
   * where the user already has a merged PR, and nowhere else: there a PR
   * that merely mentions the issue no longer counts as an existing PR (only
   * one that closes it does), a maintainer-filed or triage-accepted issue
   * passes the requirements check without code in its body, and a
   * maintainer-filed issue is not dropped for a question-shaped or short
   * title. Unlocked candidates carry `complexityUnlocked: true`. "off" (the
   * default) keeps the same rules everywhere.
   */
  complexIssues: ComplexIssuesModeSchema.default("off"),
  /**
   * Minimum merged-PR count for a repo to qualify as an anchor in
   * `scout features` (#98). Lowering surfaces more anchors at the cost
   * of weaker prior engagement signal.
   */
  featuresAnchorThreshold: z.number().int().min(1).max(50).default(3),
  /**
   * Quick-wins / bigger-bets split ratio for `scout features` (#99).
   * 0.6 means 60% quick wins, 40% bigger bets when both pools are
   * abundant. Deficits redirect to the other bucket.
   */
  featuresSplitRatio: z.number().min(0).max(1).default(0.6),
});

// ── Root state schema ───────────────────────────────────────────────

/**
 * Bump when adding a compatible migration step to `migrateScoutState`.
 * Fresh state is born at this revision; persisted state below it is
 * migrated on load.
 */
export const CURRENT_STATE_REVISION = 2;

// Persisted schemas are loose (unknown keys round-trip) so an older binary
// loading state written by a newer one cannot silently strip and then
// persist away the newer fields (#137).
export const ScoutStateSchema = z.looseObject({
  version: z.literal(1),

  /**
   * Highest compatible migration applied to this state (see
   * `parseScoutState`). Unlike `version`, a bump here never locks out an
   * older binary: the key round-trips through the loose schema, and every
   * migration it tracks leaves the shape valid for version 1 readers.
   * State written before the counter existed reads as 0.
   */
  stateRevision: z.number().int().min(0).default(CURRENT_STATE_REVISION),

  preferences: ScoutPreferencesSchema.default(() =>
    ScoutPreferencesSchema.parse({}),
  ),

  repoScores: z.record(z.string(), RepoScoreSchema).default({}),

  starredRepos: z.array(z.string()).default([]),
  starredReposLastFetched: z.string().optional(),

  mergedPRs: z.array(StoredMergedPRSchema).default([]),
  closedPRs: z.array(StoredClosedPRSchema).default([]),
  openPRs: z.array(StoredOpenPRSchema).default([]),

  savedResults: z.array(SavedCandidateSchema).default([]),
  skippedIssues: z.array(SkippedIssueSchema).default([]),

  /**
   * Deletion tombstones (#117). Without these, the gist union-merge would
   * resurrect any saved result or skipped issue removed on one machine the
   * next time it merged against another machine's copy that still had it.
   * A tombstone suppresses an item across a merge until the item is
   * re-added with a newer timestamp. Pruned after 90 days.
   */
  tombstones: z
    .array(
      z.looseObject({
        url: z.string(),
        removedAt: z.string(),
        /**
         * Which list the deletion is for (#445): "saved", "skipped", "closed"
         * (a closed PR that was reopened),
         * "expired-skips" (only temporary skips) or "vetter-skips" (any skip
         * the vetter recorded, never a manual one). Absent in older state and
         * read as "saved". A plain string, so a value from a newer binary
         * still loads.
         */
        list: z.string().optional(),
      }),
    )
    .default([]),

  /**
   * When any preference was last changed (#117). Binaries older than
   * `preferenceTimestamps` merge the whole preferences object by this, so it
   * is still written.
   */
  preferencesUpdatedAt: z.string().optional(),

  /**
   * When each preference key was last set (#405), so a merge can take one key
   * from each side. `asOf` is the `preferencesUpdatedAt` these cover: a later
   * `preferencesUpdatedAt` means an older binary changed preferences without
   * recording which key. Read through `preferenceSetAt` in state-merge.ts.
   */
  preferenceTimestamps: z
    .looseObject({
      asOf: z.string(),
      keys: z.record(z.string(), z.string()),
    })
    .optional(),

  lastSearchAt: z.string().optional(),
  lastRunAt: z.string().default(() => new Date().toISOString()),

  gistId: z.string().optional(),

  /**
   * Diversity cursor for Phase 2's broad search (#249 follow-up). Without
   * this, every run started the language-variant fan-out at index 0, so the
   * broad phase only ever queried the first configured language before
   * moving on. Not a rate-limit mechanism — purely rotates which language
   * variant leads each run. `languageOffset` advances (no modulo; the
   * consumer wraps at use time so a shrinking language list never needs
   * clamping here).
   *
   * `starredOffset` and `maintainedOffset` do the same for the repo lists
   * those phases cap per run (#324, #333): each run searches the next window
   * of the list instead of always the first N, so every starred repo gets
   * searched within a few runs. `phase0Offset` is still advanced but no
   * longer read: the merged phase reads every contributed repo each run.
   *
   * `seedOrgOffset` does the same for the orgs the maintained phase takes seed
   * repos from (#414). Both it and `maintainedOffset` stay put when a rate
   * limit kept the phase from reading its window.
   *
   * `strategyOffset` is the round-robin cursor (#336): a position in
   * CONCRETE_STRATEGIES. A search runs the first usable strategy from there,
   * and the cursor moves to just after the strategy that led.
   */
  searchRotation: z
    .looseObject({
      languageOffset: z.number().int().min(0).default(0),
      phase0Offset: z.number().int().min(0).default(0),
      starredOffset: z.number().int().min(0).default(0),
      maintainedOffset: z.number().int().min(0).default(0),
      seedOrgOffset: z.number().int().min(0).optional(),
      strategyOffset: z.number().int().min(0).default(0),
      lastRotatedAt: z.string().optional(),
    })
    .default(() => ({
      languageOffset: 0,
      phase0Offset: 0,
      starredOffset: 0,
      maintainedOffset: 0,
      strategyOffset: 0,
    })),
  /**
   * Unlabeled starred sweep cursors (#378): repo to the ISO time of its last
   * successful sweep. The next sweep only reads issues created after it.
   */
  starredSweepCursors: z.record(z.string(), z.string()).optional(),
});

/**
 * Single entry point for parsing persisted state (local file, gist, gist
 * cache). Migrations belong here so no load site ever sees unmigrated data.
 * Unknown keys round-trip via the loose schemas above.
 *
 * Two kinds of migration exist. A shape change that older binaries cannot
 * read bumps `version` (none has shipped yet). A compatible fix-up of
 * already-valid data bumps `CURRENT_STATE_REVISION` and adds a step below;
 * the persisted `stateRevision` records which steps a state has been
 * through, so a value the user later sets on purpose is never rewritten
 * again.
 */
export function parseScoutState(raw: unknown): ScoutState {
  return ScoutStateSchema.parse(migrateScoutState(raw));
}

/**
 * The `interPhaseDelayMs` default before #344 dropped it to 0. Zod
 * materialises defaults at parse time and saves persist the parsed state,
 * so every state written under the old default carries this literal (#349).
 */
const LEGACY_INTER_PHASE_DELAY_MS = 30000;

function migrateScoutState(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const state = raw as Record<string, unknown>;
  const revision =
    typeof state.stateRevision === "number" ? state.stateRevision : 0;
  if (revision >= CURRENT_STATE_REVISION) return raw;

  let migrated = state;
  if (revision < 1) migrated = dropInheritedInterPhaseDelay(migrated);
  if (revision < 2) migrated = clampNegativeMinStars(migrated);
  return { ...migrated, stateRevision: CURRENT_STATE_REVISION };
}

/**
 * Revision 1: a stored `interPhaseDelayMs` of 30000 on a pre-revision state
 * is the inherited default, not a choice, so it becomes the new default of 0
 * (#349). Anyone who wants the spacing back can set the knob again; once the
 * state is at revision 1 that value sticks.
 */
function dropInheritedInterPhaseDelay(
  state: Record<string, unknown>,
): Record<string, unknown> {
  const prefs = state.preferences;
  if (typeof prefs !== "object" || prefs === null || Array.isArray(prefs)) {
    return state;
  }
  const preferences = prefs as Record<string, unknown>;
  if (preferences.interPhaseDelayMs !== LEGACY_INTER_PHASE_DELAY_MS) {
    return state;
  }
  return { ...state, preferences: { ...preferences, interPhaseDelayMs: 0 } };
}

/**
 * Revision 2: a stored negative `minStars` could exist in states written
 * before strict non-negative validation was added (#421). Reset to the
 * default of 50 so the state loads cleanly.
 */
function clampNegativeMinStars(
  state: Record<string, unknown>,
): Record<string, unknown> {
  const prefs = state.preferences;
  if (typeof prefs !== "object" || prefs === null || Array.isArray(prefs)) {
    return state;
  }
  const preferences = prefs as Record<string, unknown>;
  if (typeof preferences.minStars !== "number" || preferences.minStars >= 0) {
    return state;
  }
  return { ...state, preferences: { ...preferences, minStars: 50 } };
}

// ── Inferred types ──────────────────────────────────────────────────

export type ProjectCategory = z.infer<typeof ProjectCategorySchema>;
export type IssueScope = z.infer<typeof IssueScopeSchema>;
export type SearchStrategy = z.infer<typeof SearchStrategySchema>;
export type RepoSignals = z.infer<typeof RepoSignalsSchema>;
export type RepoScore = z.infer<typeof RepoScoreSchema>;
export type StoredMergedPR = z.infer<typeof StoredMergedPRSchema>;
export type StoredClosedPR = z.infer<typeof StoredClosedPRSchema>;
export type StoredOpenPR = z.infer<typeof StoredOpenPRSchema>;
export type ContributionGuidelines = z.infer<
  typeof ContributionGuidelinesSchema
>;
export type LinkedPR = z.infer<typeof LinkedPRSchema>;
export type IssueVettingResult = z.infer<typeof IssueVettingResultSchema>;
export type TrackedIssue = z.infer<typeof TrackedIssueSchema>;
export type ScoutPreferences = z.infer<typeof ScoutPreferencesSchema>;
export type Horizon = z.infer<typeof HorizonSchema>;
export type SavedCandidate = z.infer<typeof SavedCandidateSchema>;
export type SkippedIssue = z.infer<typeof SkippedIssueSchema>;
export type ScoutState = z.infer<typeof ScoutStateSchema>;
export type SearchRotation = ScoutState["searchRotation"];
