/**
 * Issue Vetting — orchestrates individual issue checks and computes
 * recommendation + viability score.
 *
 * Delegates to focused modules:
 * - issue-eligibility.ts — PR existence, claim detection, requirements analysis
 * - repo-health.ts       — project health, contribution guidelines
 */

import { Octokit } from "@octokit/rest";
import { parseGitHubUrl } from "./utils.js";
import {
  type TrackedIssue,
  type IssueVettingResult,
  type SearchPriority,
  type IssueCandidate,
  type ProjectCategory,
  type ProjectHealth,
  type AntiLLMPolicyResult,
  type ScoutPreferences,
  type ScoutState,
  type MergedPRRecord,
  type ClosedPRRecord,
  type OpenPRRecord,
} from "./types.js";
import {
  ValidationError,
  errorMessage,
  getHttpStatusCode,
  isAuthError,
  isRateLimitError,
} from "./errors.js";
import { debug, warn } from "./logger.js";
import {
  calculateRepoQualityBonus,
  calculateViabilityScore,
} from "./issue-scoring.js";
import { repoBelongsToCategory } from "./category-mapping.js";
import {
  checkNoExistingPR,
  checkNotClaimed,
  checkUserMergedPRsInRepo,
  analyzeRequirements,
  bodyClaimsIssue,
  type ClaimCheckResult,
  type ExistingPRCheckResult,
} from "./issue-eligibility.js";
import {
  checkProjectHealth,
  fetchContributionGuidelines,
} from "./repo-health.js";
import { fetchAndScanAntiLLMPolicy } from "./anti-llm-policy.js";
import {
  prefetchIssueCores,
  prefetchMergedPRCounts,
  issueCoreKey,
  looksLikeBotLogin,
  type PrefetchedIssueCore,
  type MergedPRRepoRef,
} from "./issue-graphql.js";
import { getHttpCache, versionedCacheKey } from "./http-cache.js";
import {
  isViable,
  MAINTAINER_ASSOCIATIONS,
  VET_ATTEMPTS_PER_RESULT,
  viableFirst,
} from "./issue-filtering.js";
import {
  getSearchBudgetTracker,
  type SearchBudgetTracker,
} from "./search-budget.js";
import {
  triageWithSLM,
  buildTriageInput,
  type SLMTriageOptions,
} from "./slm-triage.js";

const MODULE = "issue-vetting";

/** Vetting concurrency: kept low to reduce burst pressure on GitHub's secondary rate limit. */
const MAX_CONCURRENT_VETTING = 3;

/** TTL for cached vetting results (15 minutes). Kept short so config changes take effect quickly. */
const VETTING_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * Labels a maintainer applies once an issue is accepted as work to do.
 *
 * ponytail: a word list, so "status: accepted" and "help wanted" match and
 * "unconfirmed" does not, but a repo with its own vocabulary ("S-ready",
 * "P2") is missed. Read the repo's label descriptions if that matters.
 */
const DECIDED_LABEL =
  /\b(?:accepted|confirmed|approved|triaged|planned|help[- _]wanted)\b/i;

/** Qualifiers that flip a DECIDED_LABEL match: "not planned", "to be triaged". */
const DECIDED_LABEL_VETO =
  /\b(?:not|needs?|to[- ]be|wontfix|duplicate|cla|answer)\b/i;

/**
 * Labels and title words that say the work is not settled, whoever filed it:
 * a roadmap or tracking issue, an RFC, something blocked.
 */
const UNDECIDED_MARKER =
  /\b(?:tracking|epic|rfc|roadmap|blocked|on[- ]hold|needs?[- ](?:info|design|discussion|triage|decision))\b/i;

/**
 * More undecided markers, for labels only: "support" as a label is a help
 * request, while the title "Add support for Python 3.14" is decided work.
 */
const UNDECIDED_LABEL = /\b(?:meta|question|discussion|support)\b/i;

/**
 * Feature-mode signals supplied by the caller (orchestrator) — the vetter
 * does NOT extract these from the GitHub issue itself. When passed, they
 * plumb through to `calculateViabilityScore` to apply reaction, comment-depth,
 * milestone, roadmap, and wontfix-no-contributor bonuses.
 */
export type FeatureSignals = {
  reactions: number;
  comments: number;
  hasMilestone: boolean;
  /**
   * Issue is referenced from the repo's ROADMAP.md. Strong maintainer-commitment
   * signal — they've publicly committed to the work in a roadmap doc (#95).
   */
  onRoadmap?: boolean;
  /**
   * Issue exhibits "wontfix-no-contributor" pattern — labeled help-wanted /
   * contributions-welcome / up-for-grabs / bounty, no linked PR, open >= 60
   * days. Maintainer wants it; nobody has stepped up (#96).
   */
  wontfixNoContributor?: boolean;
};

/**
 * SLM pre-triage configuration (oss-autopilot#1122). `host` is the Ollama
 * endpoint; an empty `host` means "use the triage default". A `null` config
 * (not this shape) means SLM triage is disabled (#158).
 */
export interface SLMConfig {
  model: string;
  host: string;
}

/**
 * Read-only interface for accessing scout state during issue vetting.
 * Implementations may be backed by gist persistence, in-memory state, etc.
 */
export interface ScoutStateReader {
  /** Repos where the user has at least one merged PR. */
  getReposWithMergedPRs(): string[];
  /** Repos where the user has at least one open PR. */
  getReposWithOpenPRs(): string[];
  /**
   * Repos that closed at least one of the user's PRs without merging it.
   * Optional so existing implementations keep compiling; absent reads as none.
   */
  getReposWithClosedPRs?(): string[];
  /** User's starred repos (from GitHub). */
  getStarredRepos(): string[];
  /** Preferred project categories from user preferences. */
  getProjectCategories(): ProjectCategory[];
  /** Numeric quality score for a repo, or null if not evaluated. */
  getRepoScore(repo: string): number | null;
  /**
   * SLM pre-triage config (oss-autopilot#1122). Returns the configured model
   * id and Ollama host, or `null` when SLM triage is not configured — vetIssue
   * skips the SLM call on `null`. Required (#158): the old optional method with
   * an empty-string sentinel could not distinguish "not configured" from "host
   * defaulted"; `SLMConfig | null` makes the absence explicit.
   */
  getSLMTriageConfig(): SLMConfig | null;
  /**
   * Number of the user's PRs closed without merge in this repo (#125).
   * Optional so existing implementations keep compiling; absent reads as 0.
   */
  getClosedWithoutMergeCount?(repo: string): number;
  /**
   * The configured GitHub username, used to tell the user's own in-flight PR
   * apart from a competing one (#166). Optional; absent reads as "unknown".
   */
  getGitHubUsername?(): string;
  /**
   * The `complexIssues` preference. Optional so existing implementations
   * keep compiling; absent reads as "off".
   */
  getComplexIssuesMode?(): "off" | "warm";
}

/**
 * Write side of the scout state, consumed by the bootstrap flow. Defined here
 * next to ScoutStateReader so core/bootstrap.ts can depend on this contract
 * instead of importing the OssScout facade from the package root (an upward
 * dependency). OssScout implements it (#156).
 */
export interface ScoutStateWriter {
  /** Read current preferences (bootstrap reads githubUsername). */
  getPreferences(): Readonly<ScoutPreferences>;
  /** Replace the cached starred-repo list. */
  setStarredRepos(repos: string[]): void;
  /** Record a merged PR (deduplicated by URL). */
  recordMergedPR(pr: MergedPRRecord): void;
  /** Record a PR closed without merge (deduplicated by URL). */
  recordClosedPR(pr: ClosedPRRecord): void;
  /** Record an open PR (deduplicated by URL). */
  recordOpenPR(pr: OpenPRRecord): void;
  /** Snapshot the current state (bootstrap reports counts from it). */
  getState(): Readonly<ScoutState>;
}

/**
 * Repo-intrinsic contribution-acceptance signal from the health snapshot
 * (#248/#249/#1575). Does the repo merge PR-based contributions at all over the
 * last 90 days?
 *   - `true`  — merged at least one PR
 *   - `false` — had closed PRs but merged none (it rejects the work it receives)
 *   - `null`  — no PR activity in the window, or health/counts unavailable;
 *               inconclusive → needs_review, never a hard skip
 *
 * This deliberately does NOT distinguish maintainer self-merges from outside
 * contributions — a solo repo that merges only its own PRs still reads `true`.
 * That contributor-diversity refinement is deferred (#248 secondary); the point
 * here is only to stop auto-approving repos that merge nothing at all.
 */
export function repoAcceptsContributionsFromHealth(
  projectHealth: ProjectHealth,
): boolean | null {
  if (projectHealth.checkFailed || projectHealth.recentMergedPRCount == null) {
    return null;
  }
  if (projectHealth.recentMergedPRCount > 0) return true;
  // No merged PRs. A number (0) for the rate means there WERE closed PRs, none
  // merged — real evidence the repo rejects contributions. A null rate means no
  // closed PRs in the window at all (new/quiet repo) — too little to skip on.
  return projectHealth.recentMergeRate == null ? null : false;
}

/**
 * Inputs to deriveRecommendation: the already-computed check results and
 * affinity signals. Kept as a flat record of primitives so the derivation is a
 * pure function, independently unit-testable (#157).
 */
export interface RecommendationInput {
  noExistingPR: boolean;
  /**
   * The linked PR is the user's own open PR (#166). When true, the existing-PR
   * block is reframed as "you're already on it" — a skip with a clear reason —
   * instead of a competing-PR penalty.
   */
  ownPR: boolean;
  /**
   * The linked PR was already merged (#249 part B). The issue is effectively
   * resolved, so it is a hard skip — surfacing it as a contribution
   * opportunity is noise. Distinct from an open competing PR (which may be
   * revivable). Defaults to false.
   */
  linkedPRMerged?: boolean;
  /**
   * The linked PR was closed without merging (#249 part B). The previous
   * attempt was abandoned or rejected, so default to skip rather than
   * re-surfacing it. Defaults to false.
   */
  linkedPRClosed?: boolean;
  notClaimed: boolean;
  clearRequirements: boolean;
  contributionGuidelinesFound: boolean;
  projectIsActive: boolean;
  projectCheckFailed: boolean;
  projectFailureReason?: string;
  existingPRInconclusive: boolean;
  existingPRReason?: string;
  claimInconclusive: boolean;
  claimReason?: string;
  /** Age in days of a lapsed claim: passes, with a note to ask first (#448). */
  staleClaimDays?: number;
  /** A closing PR merged before the issue was reopened. */
  mergedBeforeReopen?: number;
  mergedCountInconclusive: boolean;
  /** An AI-policy probe failed, so "no policy found" proves nothing (#416). */
  aiPolicyInconclusive?: boolean;
  effectiveMergedCount: number;
  orgName: string;
  orgHasMergedPRs: boolean;
  matchesCategory: boolean;
  issueClosed: boolean;
  /**
   * clearRequirements comes from who filed or accepted the issue, not from
   * its body (`complexIssues: warm`).
   */
  maintainerDecided?: boolean;
  /** noExistingPR && notClaimed && projectActive && clearRequirements. */
  passedAllChecks: boolean;
  /**
   * Whether the repo merges PR-based contributions, from repo-wide recent merge
   * history (#248/#249/#1575). `true` = has recent merged PRs; `false` = had
   * closed PRs but merged none, so "approve" is withheld even when the
   * eligibility checks pass (the high-star zero-merge spam case); `null` =
   * couldn't compute or no PR activity in the window, treated as inconclusive →
   * needs_review, never a hard skip. Distinct from effectiveMergedCount, which
   * is the VIEWER's own history. See repoAcceptsContributionsFromHealth.
   */
  repoAcceptsContributions: boolean | null;
  /**
   * Set when the issue is spoken for without a formal claim: the reporter
   * offered to send the fix in the issue body, or a bot account filed it.
   * A hard skip, like ownPR.
   */
  notTakeableReason?: string;
  /**
   * Weak not-takeable signals (an AI-policy keyword match, a bot-looking
   * login). Each is surfaced as a skip reason and downgrades "approve" to
   * "needs_review" rather than skipping: some matches are conditional ("don't
   * submit AI code you don't understand") or wrong ("bot-hunter" is a person).
   */
  cautionReasons?: string[];
}

export interface RecommendationOutput {
  notes: string[];
  reasonsToApprove: string[];
  reasonsToSkip: string[];
  recommendation: "approve" | "skip" | "needs_review";
}

/**
 * True when any check could not be completed. Such a vet is never approved,
 * and never cached: that would pin a transient failure for the whole TTL.
 */
function hasInconclusiveChecks(input: RecommendationInput): boolean {
  return (
    input.projectCheckFailed ||
    input.existingPRInconclusive ||
    input.claimInconclusive ||
    input.mergedCountInconclusive ||
    !!input.aiPolicyInconclusive ||
    input.repoAcceptsContributions === null
  );
}

/**
 * Derive the human-readable notes, approve/skip reasons, and the final
 * recommendation from a vet's check results. Pure: no I/O, no state reads — the
 * caller computes the inputs and threads them in. Extracted from vetIssue so
 * the recommendation logic is testable in isolation (#157).
 */
export function deriveRecommendation(
  input: RecommendationInput,
): RecommendationOutput {
  const notes: string[] = [];
  const reasonsToApprove: string[] = [];
  const reasonsToSkip: string[] = [];

  // Notes (order preserved from the original vetIssue body).
  if (!input.noExistingPR)
    notes.push(
      input.ownPR
        ? "Your PR is already in flight for this issue"
        : input.linkedPRMerged
          ? "A PR for this issue was already merged"
          : input.linkedPRClosed
            ? "A PR for this issue was closed without merging"
            : "Existing PR found for this issue",
    );
  if (!input.notClaimed) notes.push("Issue appears to be claimed by someone");
  else if (input.staleClaimDays !== undefined)
    notes.push(
      `Claimed ${Math.round(input.staleClaimDays / 30)} months ago, no open PR; ask first`,
    );
  if (input.mergedBeforeReopen !== undefined)
    notes.push(
      `Reopened after PR #${input.mergedBeforeReopen} was merged; check what that fix missed`,
    );
  if (input.existingPRInconclusive) {
    notes.push(
      `Could not verify absence of existing PRs: ${input.existingPRReason || "API error"}`,
    );
  }
  if (input.claimInconclusive) {
    notes.push(
      `Could not verify claim status: ${input.claimReason || "API error"}`,
    );
  }
  if (input.projectCheckFailed) {
    notes.push(
      `Could not verify project activity: ${input.projectFailureReason || "API error"}`,
    );
  } else if (!input.projectIsActive) {
    notes.push("Project may be inactive");
  }
  if (input.aiPolicyInconclusive)
    notes.push("Could not verify the repo's AI contribution policy");
  if (!input.clearRequirements) notes.push("Issue requirements are unclear");
  if (!input.contributionGuidelinesFound)
    notes.push("No CONTRIBUTING.md found");
  if (input.repoAcceptsContributions === false)
    notes.push("Repo has merged no PRs in the last 90 days");
  else if (input.repoAcceptsContributions === null)
    notes.push("Could not verify whether the repo merges PRs");

  // Reasons to skip / approve.
  if (!input.noExistingPR) {
    if (input.ownPR) reasonsToSkip.push("You already have a PR in flight");
    else if (input.linkedPRMerged)
      reasonsToSkip.push("Linked PR already merged");
    else if (input.linkedPRClosed)
      reasonsToSkip.push("Linked PR closed without merge");
    else reasonsToSkip.push("Has existing PR");
  }
  if (!input.notClaimed) reasonsToSkip.push("Already claimed");
  if (!input.projectIsActive && !input.projectCheckFailed)
    reasonsToSkip.push("Inactive project");
  if (!input.clearRequirements) reasonsToSkip.push("Unclear requirements");
  if (input.repoAcceptsContributions === false)
    reasonsToSkip.push("Repo has no recent merged PRs");

  if (input.noExistingPR) reasonsToApprove.push("No existing PR");
  if (input.notClaimed) reasonsToApprove.push("Not claimed");
  if (input.projectIsActive && !input.projectCheckFailed)
    reasonsToApprove.push("Active project");
  if (input.clearRequirements) reasonsToApprove.push("Clear requirements");
  if (input.contributionGuidelinesFound)
    reasonsToApprove.push("Has contribution guidelines");
  if (input.effectiveMergedCount > 0) {
    reasonsToApprove.push(
      `Trusted project (${input.effectiveMergedCount} PR${input.effectiveMergedCount > 1 ? "s" : ""} merged)`,
    );
  }
  if (input.orgHasMergedPRs) {
    reasonsToApprove.push(
      `Org affinity (merged PRs in other ${input.orgName} repos)`,
    );
  }
  if (input.matchesCategory) {
    reasonsToApprove.push("Matches preferred project category");
  }
  if (input.issueClosed) {
    reasonsToSkip.push("Issue is closed");
  }
  if (input.notTakeableReason) reasonsToSkip.push(input.notTakeableReason);

  // Recommendation.
  let recommendation: "approve" | "skip" | "needs_review";
  if (input.issueClosed) {
    recommendation = "skip";
  } else if (input.linkedPRMerged || input.linkedPRClosed) {
    // The issue is resolved (merged) or its attempt was abandoned/rejected
    // (closed) — a hard skip, not a revive opportunity (#249 part B). An OPEN
    // competing PR is deliberately NOT caught here; it falls through to the
    // existing competing-PR handling below.
    recommendation = "skip";
  } else if (input.ownPR) {
    // You're already working on this; don't re-surface it as competition.
    recommendation = "skip";
  } else if (input.notTakeableReason) {
    recommendation = "skip";
  } else if (
    input.passedAllChecks &&
    input.repoAcceptsContributions !== false
  ) {
    // Withhold "approve" from a repo that merges nobody, even when the
    // eligibility checks pass — the high-star zero-merge spam case (#249/#1575).
    // A `null` (couldn't compute) still reaches here and is downgraded below.
    recommendation = "approve";
  } else if (reasonsToSkip.length > 2) {
    recommendation = "skip";
  } else {
    recommendation = "needs_review";
  }

  // Downgrade an "approve" when any check was inconclusive — "approve" should
  // only be given when checks actually passed, not when they were skipped.
  if (recommendation === "approve" && hasInconclusiveChecks(input)) {
    recommendation = "needs_review";
    notes.push(
      "Recommendation downgraded: one or more checks were inconclusive",
    );
  }
  if (input.cautionReasons?.length) {
    reasonsToSkip.push(...input.cautionReasons);
    if (recommendation === "approve") recommendation = "needs_review";
  }

  if (input.maintainerDecided)
    notes.push(
      "Requirements taken as decided: maintainer-filed or triage-accepted",
    );

  return { notes, reasonsToApprove, reasonsToSkip, recommendation };
}

/** What a vet found out about an issue and its repo, before any judgment. */
export interface VetFacts {
  issue: Pick<
    PrefetchedIssueCore,
    | "title"
    | "body"
    | "labels"
    | "state"
    | "authorLogin"
    | "authorIsBot"
    | "authorLooksLikeBot"
    | "authorIsMaintainer"
  >;
  /** The configured GitHub username; empty when unknown. */
  username: string;
  existingPRCheck: ExistingPRCheckResult;
  /** Fails for a claim comment or an assignee other than the user. */
  claimCheck: ClaimCheckResult;
  projectHealth: ProjectHealth;
  contributionGuidelinesFound: boolean;
  antiLLMPolicy: AntiLLMPolicyResult;
  /** The user's merged PRs in the repo; null when the count failed. */
  mergedPRCount: number | null;
  orgName: string;
  orgHasMergedPRs: boolean;
  matchesCategory: boolean;
  /** complexIssues is "warm" and the user has a merged PR in the repo. */
  complexityUnlocked: boolean;
}

/**
 * Turn the facts of a vet into the input of deriveRecommendation. Pure. The
 * vet eval calls this too, so a rule added here is measured there (#428).
 */
export function buildRecommendationInput(facts: VetFacts): RecommendationInput {
  const { issue, username, existingPRCheck, claimCheck, projectHealth } = facts;
  const isUser = (login: string | undefined): boolean =>
    username !== "" && login?.toLowerCase() === username.toLowerCase();
  const noExistingPR = existingPRCheck.passed;
  const linkedPR = existingPRCheck.linkedPR;

  // An old claim lapses only when nothing came of it: with an open PR it
  // still stands (#448).
  const staleClaimDays = claimCheck.staleClaimDays;
  const notClaimed =
    claimCheck.passed &&
    !(staleClaimDays !== undefined && linkedPR?.state === "open");

  // Takeability: signals that the issue is spoken for even with no
  // assignee, linked PR or claiming comment. Both read the issue itself, so
  // they cost no API calls.
  const isOwnIssue = isUser(issue.authorLogin);
  let notTakeableReason: string | undefined;
  if (issue.authorIsBot) {
    notTakeableReason = "Filed by a bot account";
  } else if (!isOwnIssue && bodyClaimsIssue(issue.body)) {
    notTakeableReason = "Reporter offered to send the fix";
  }
  const cautionReasons: string[] = [];
  if (!issue.authorIsBot && issue.authorLooksLikeBot)
    cautionReasons.push("Author login looks like a bot");
  const openMentions = existingPRCheck.openMentions ?? [];
  if (openMentions.length > 0)
    cautionReasons.push(
      `Open PR ${openMentions.map((pr) => `#${pr.number}`).join(", ")} mentions this issue`,
    );
  if (facts.antiLLMPolicy.matched)
    cautionReasons.push(
      `AI contribution policy in ${facts.antiLLMPolicy.sourceFile ?? "repo docs"}`,
    );

  // In an unlocked repo, who filed or accepted the issue stands in for
  // code in the body: a maintainer's prose spec is a decided piece of work.
  // Not for an empty body, and not when a label or the title says the
  // work is still open (a tracking issue, an RFC, something blocked).
  const bodyIsClear = analyzeRequirements(issue.body);
  const maintainerDecided =
    facts.complexityUnlocked &&
    !bodyIsClear &&
    issue.body.trim().length >= 50 &&
    ![issue.title, ...issue.labels].some((t) => UNDECIDED_MARKER.test(t)) &&
    !issue.labels.some((l) => UNDECIDED_LABEL.test(l)) &&
    ((!!issue.authorIsMaintainer && !isOwnIssue) ||
      issue.labels.some(
        (l) => DECIDED_LABEL.test(l) && !DECIDED_LABEL_VETO.test(l),
      ));
  const clearRequirements = bodyIsClear || maintainerDecided;

  return {
    noExistingPR,
    // The user's own open PR means "you're already on it", not competition
    // (#166).
    ownPR:
      !noExistingPR &&
      linkedPR?.state === "open" &&
      !linkedPR.merged &&
      isUser(linkedPR.author),
    // Linked-PR lifecycle gate (#249 part B): merged means the issue is
    // resolved, closed-unmerged that the attempt was abandoned or rejected.
    // Both are hard skips. A merged PR has state "closed" and merged true.
    linkedPRMerged: !!linkedPR?.merged,
    linkedPRClosed: linkedPR?.state === "closed" && !linkedPR.merged,
    notClaimed,
    clearRequirements,
    maintainerDecided,
    contributionGuidelinesFound: facts.contributionGuidelinesFound,
    projectIsActive: projectHealth.checkFailed ? false : projectHealth.isActive,
    projectCheckFailed: !!projectHealth.checkFailed,
    projectFailureReason: projectHealth.failureReason,
    existingPRInconclusive: !!existingPRCheck.inconclusive,
    existingPRReason: existingPRCheck.reason,
    staleClaimDays,
    mergedBeforeReopen: existingPRCheck.mergedBeforeReopen,
    claimInconclusive: !!claimCheck.inconclusive,
    claimReason: claimCheck.reason,
    mergedCountInconclusive: facts.mergedPRCount === null,
    aiPolicyInconclusive: !!facts.antiLLMPolicy.inconclusive,
    effectiveMergedCount: facts.mergedPRCount ?? 0,
    orgName: facts.orgName,
    orgHasMergedPRs: facts.orgHasMergedPRs,
    matchesCategory: facts.matchesCategory,
    issueClosed: issue.state === "closed",
    // A failed health check neither penalizes nor credits the repo here;
    // projectCheckFailed blocks the approve.
    passedAllChecks:
      noExistingPR &&
      notClaimed &&
      (projectHealth.checkFailed || projectHealth.isActive) &&
      clearRequirements,
    repoAcceptsContributions: repoAcceptsContributionsFromHealth(projectHealth),
    notTakeableReason,
    cautionReasons,
  };
}

export class IssueVetter {
  private octokit: Octokit;
  private stateReader: ScoutStateReader;
  private budgetTracker: SearchBudgetTracker;

  /**
   * @param octokit      - Authenticated Octokit instance
   * @param stateReader  - Read-only scout state interface
   * @param budgetTracker - Search budget tracker. Defaults to the shared
   *   singleton so existing callers behave identically; inject a per-search
   *   instance to isolate budget accounting in a long-lived concurrent host.
   */
  constructor(
    octokit: Octokit,
    stateReader: ScoutStateReader,
    budgetTracker: SearchBudgetTracker = getSearchBudgetTracker(),
  ) {
    this.octokit = octokit;
    this.stateReader = stateReader;
    this.budgetTracker = budgetTracker;
  }

  /**
   * Vet a specific issue — runs all checks and computes recommendation + viability score.
   * Results are cached for 15 minutes to avoid redundant API calls on repeated searches.
   *
   * `opts.featureSignals` are forwarded directly to scoring; the vetter does
   * not derive them from the fetched issue. Cache key includes a digest of
   * the signals so the same URL with different signals doesn't return a
   * stale score.
   */
  async vetIssue(
    issueUrl: string,
    opts?: {
      featureSignals?: FeatureSignals;
      /**
       * Issue core data already fetched in a batch GraphQL query (#169). When
       * present it replaces the per-issue REST `issues.get`; otherwise the
       * core is fetched via REST. The two paths are normalized to the same
       * shape so behaviour is identical either way.
       */
      prefetched?: PrefetchedIssueCore;
    },
  ): Promise<IssueCandidate> {
    // Check vetting cache first — avoids ~6+ API calls per issue
    const cache = getHttpCache();
    const sigKey = opts?.featureSignals
      ? `:r${opts.featureSignals.reactions}c${opts.featureSignals.comments}m${opts.featureSignals.hasMilestone ? 1 : 0}o${opts.featureSignals.onRoadmap ? 1 : 0}w${opts.featureSignals.wontfixNoContributor ? 1 : 0}`
      : "";
    // The verdict depends on the complexIssues mode, so it is part of the key.
    const complexMode = this.stateReader.getComplexIssuesMode?.() ?? "off";
    const modeKey = complexMode === "off" ? "" : `:cx-${complexMode}`;
    const cacheKey = versionedCacheKey(`vet:${issueUrl}${sigKey}${modeKey}`);
    const cached = cache.getIfFresh(cacheKey, VETTING_CACHE_TTL_MS);
    if (
      cached &&
      typeof cached === "object" &&
      "issue" in cached &&
      "viabilityScore" in cached
    ) {
      debug(MODULE, `Vetting cache hit for ${issueUrl}`);
      return cached as IssueCandidate;
    }

    // Parse URL
    const parsed = parseGitHubUrl(issueUrl);
    if (!parsed || parsed.type !== "issues") {
      throw new ValidationError(`Invalid issue URL: ${issueUrl}`);
    }

    const { owner, repo, number } = parsed;
    const repoFullName = `${owner}/${repo}`;

    // Issue core data: use the batch-prefetched GraphQL result when the caller
    // supplied one (#169), otherwise fetch it per-issue via REST. Both paths
    // normalize to the same shape (fetchIssueCore), so downstream logic is
    // identical regardless of source.
    const core =
      opts?.prefetched ?? (await this.fetchIssueCore(owner, repo, number));

    // Check if the user already has merged PRs in this repo (skip the Search API call)
    const reposWithMergedPRs = this.stateReader.getReposWithMergedPRs();
    // GitHub repo names are case-insensitive; the state and a typed URL can
    // disagree on casing.
    const repoLower = repoFullName.toLowerCase();
    const hasMergedPRsInRepo = reposWithMergedPRs.some(
      (r) => r.toLowerCase() === repoLower,
    );
    // ponytail: unlocks on the state's merged-PR list only. A merge that
    // predates the state (found by the live count below) does not unlock,
    // because the existing-PR check has to pick its mode before that count
    // returns. Sync the state to pick those repos up.
    const complexityUnlocked = complexMode === "warm" && hasMergedPRsInRepo;

    const username = this.stateReader.getGitHubUsername?.() ?? "";
    // Anyone else assigned means the issue is taken, whatever the comments
    // say (#424). The user's own assignment is not a claim against them.
    const assignedToOther = (core.assignees ?? []).some(
      (login) => login.toLowerCase() !== username.toLowerCase(),
    );

    // Run all vetting checks in parallel — delegates to standalone functions
    const [
      existingPRCheck,
      claimCheck,
      projectHealth,
      contributionGuidelines,
      userMergedPRCount,
    ] = await Promise.all([
      checkNoExistingPR(this.octokit, owner, repo, number, {
        closingOnly: complexityUnlocked,
        username,
      }),
      assignedToOther
        ? ({ passed: false } as ClaimCheckResult)
        : checkNotClaimed(
            this.octokit,
            owner,
            repo,
            number,
            core.commentCount,
            username,
          ),
      checkProjectHealth(this.octokit, owner, repo),
      fetchContributionGuidelines(this.octokit, owner, repo),
      hasMergedPRsInRepo
        ? Promise.resolve(0)
        : checkUserMergedPRsInRepo(
            this.octokit,
            owner,
            repo,
            this.budgetTracker,
          ),
    ]);

    // Anti-LLM scan reuses the CONTRIBUTING text just fetched above —
    // dedup'd to avoid 4 redundant getContent calls on cold-cache repos.
    // We deliberately pass undefined (not null) when guidelines is missing,
    // because fetchContributionGuidelines returns undefined for BOTH a 404
    // and a transient 5xx — collapsing them to null would bypass the
    // anti-llm-policy transient-failure cache safeguard.
    const antiLLMPolicy = await fetchAndScanAntiLLMPolicy(
      this.octokit,
      owner,
      repo,
      { contributingText: contributionGuidelines?.rawContent },
    );

    // Merged PR count: prefer local state (authoritative if present), fall
    // back to the live GitHub count to detect contributions made before using
    // oss-scout. null means the live check transiently failed.
    const mergedPRCount = hasMergedPRsInRepo ? 1 : userMergedPRCount;

    // Org-level affinity (user has merged PRs in another repo under same org).
    // GitHub names ignore case, as in hasMergedPRsInRepo.
    const orgName = repoFullName.split("/")[0];
    const repoKey = repoFullName.toLowerCase();
    const orgPrefix = `${orgName.toLowerCase()}/`;
    const orgHasMergedPRs = reposWithMergedPRs.some((r) => {
      const key = r.toLowerCase();
      return key.startsWith(orgPrefix) && key !== repoKey;
    });

    const matchesCategory = repoBelongsToCategory(
      repoFullName,
      this.stateReader.getProjectCategories(),
    );

    const input = buildRecommendationInput({
      issue: core,
      username,
      existingPRCheck,
      claimCheck,
      projectHealth,
      contributionGuidelinesFound: !!contributionGuidelines,
      antiLLMPolicy,
      mergedPRCount,
      orgName,
      orgHasMergedPRs,
      matchesCategory,
      complexityUnlocked,
    });
    const { noExistingPR, notClaimed, clearRequirements } = input;
    const { notes, reasonsToApprove, reasonsToSkip, recommendation } =
      deriveRecommendation(input);

    const vettingResult: IssueVettingResult = {
      passedAllChecks: input.passedAllChecks,
      checks: {
        noExistingPR,
        notClaimed,
        projectActive: projectHealth.checkFailed || projectHealth.isActive,
        clearRequirements,
        contributionGuidelinesFound: input.contributionGuidelinesFound,
      },
      contributionGuidelines,
      linkedPR: existingPRCheck.linkedPR,
      notes,
    };

    const trackedIssue: TrackedIssue = {
      id: core.id,
      url: issueUrl,
      repo: repoFullName,
      number,
      title: core.title,
      status: "candidate",
      labels: core.labels,
      createdAt: core.createdAt,
      updatedAt: core.updatedAt,
      vetted: true,
      vettingResult,
    };

    // Calculate repo quality bonus from star/fork counts. A failed health
    // check carries no counts (#158), so the bonus is 0 in that case.
    const repoQualityBonus = projectHealth.checkFailed
      ? 0
      : calculateRepoQualityBonus(
          projectHealth.stargazersCount ?? 0,
          projectHealth.forksCount ?? 0,
        );
    if (projectHealth.checkFailed && repoQualityBonus === 0) {
      vettingResult.notes.push(
        "Repo quality bonus unavailable: could not fetch star/fork counts due to API error",
      );
    }

    const repoScore = this.stateReader.getRepoScore(repoFullName);
    const viabilityScore = calculateViabilityScore({
      repoScore,
      hasExistingPR: !noExistingPR,
      isClaimed: !notClaimed,
      clearRequirements,
      hasContributionGuidelines: !!contributionGuidelines,
      issueUpdatedAt: core.updatedAt,
      closedWithoutMergeCount:
        this.stateReader.getClosedWithoutMergeCount?.(repoFullName) ?? 0,
      mergedPRCount: input.effectiveMergedCount,
      orgHasMergedPRs,
      repoQualityBonus,
      matchesPreferredCategory: matchesCategory,
      featureSignals: opts?.featureSignals,
    });

    const starredRepos = this.stateReader.getStarredRepos();
    let searchPriority: SearchPriority = "normal";
    if (input.effectiveMergedCount > 0) {
      searchPriority = "merged_pr";
    } else if (starredRepos.includes(repoFullName)) {
      searchPriority = "starred";
    }

    // Optional SLM pre-triage (oss-autopilot#1122). Fail-open: any error
    // path returns null and the rest of the pipeline is unaffected. A null
    // config means SLM triage is disabled (#158).
    const slmConfig = this.stateReader.getSLMTriageConfig();
    let slmTriage: IssueCandidate["slmTriage"] = null;
    if (slmConfig) {
      const slmOpts: SLMTriageOptions = { model: slmConfig.model };
      if (slmConfig.host) slmOpts.host = slmConfig.host;
      slmTriage = await triageWithSLM(
        buildTriageInput({
          issue: { ...trackedIssue, body: core.body },
          linkedPR: existingPRCheck.linkedPR ?? null,
        }),
        slmOpts,
      );
    }

    const result: IssueCandidate = {
      issue: trackedIssue,
      issueState: input.issueClosed ? "closed" : "open",
      vettingResult,
      projectHealth,
      antiLLMPolicy,
      slmTriage,
      recommendation,
      reasonsToSkip,
      reasonsToApprove,
      viabilityScore,
      searchPriority,
      ...(complexityUnlocked ? { complexityUnlocked: true } : {}),
      ...(existingPRCheck.inconclusive || claimCheck.inconclusive
        ? { availabilityUnknown: existingPRCheck.reason ?? claimCheck.reason }
        : {}),
    };

    // Cache the vetting result to avoid redundant API calls on repeated
    // searches — but never results built on inconclusive checks. Next vet
    // retries instead. Mirrors the error-path rule in
    // issue-eligibility's checkUserMergedPRsInRepo.
    if (!hasInconclusiveChecks(input)) {
      cache.set(cacheKey, "", result);
    }

    return result;
  }

  /**
   * Fetch a single issue's core fields via REST and normalize them to the same
   * shape as a GraphQL prefetch (#169). The REST fallback path when no
   * prefetched core was supplied.
   */
  private async fetchIssueCore(
    owner: string,
    repo: string,
    number: number,
  ): Promise<PrefetchedIssueCore> {
    const { data: ghIssue } = await this.octokit.issues.get({
      owner,
      repo,
      issue_number: number,
    });
    // GitHub's issues API also answers for pull request numbers (#439).
    if (ghIssue.pull_request) {
      throw new ValidationError(
        `Not an issue: https://github.com/${owner}/${repo}/pull/${number} is a pull request`,
      );
    }
    return {
      id: ghIssue.id,
      title: ghIssue.title,
      body: ghIssue.body || "",
      state: ghIssue.state === "closed" ? "closed" : "open",
      labels: ghIssue.labels.map((l) =>
        typeof l === "string" ? l : l.name || "",
      ),
      commentCount: ghIssue.comments,
      createdAt: ghIssue.created_at,
      updatedAt: ghIssue.updated_at,
      authorLogin: ghIssue.user?.login,
      authorIsBot:
        ghIssue.user?.type === "Bot" ||
        /\[bot\]$/i.test(ghIssue.user?.login ?? ""),
      authorLooksLikeBot: looksLikeBotLogin(ghIssue.user?.login),
      authorIsMaintainer: MAINTAINER_ASSOCIATIONS.has(
        ghIssue.author_association ?? "",
      ),
      assignees: (ghIssue.assignees ?? []).map((a) => a.login),
    };
  }

  /**
   * Batch-prefetch merged-PR counts for the repos in a vetting batch (#182),
   * warming the cache `checkUserMergedPRsInRepo` reads so each per-repo Search
   * API call becomes a cache hit.
   *
   * Two repos are intentionally excluded:
   * - Repos already known to have the user's merged PRs
   *   (`getReposWithMergedPRs`): `vetIssue` short-circuits those to a merged
   *   count of 1 and never calls the Search API, so prefetching them is waste.
   * - Everything, when the GitHub username is unknown: the GraphQL `author:`
   *   filter needs a concrete login and the REST path falls back to `@me`.
   */
  async prefetchMergedPRCounts(issueRefs: MergedPRRepoRef[]): Promise<void> {
    const username = this.stateReader.getGitHubUsername?.() ?? "";
    if (!username) return;

    const alreadyKnown = new Set(this.stateReader.getReposWithMergedPRs());
    const seen = new Set<string>();
    const repos: MergedPRRepoRef[] = [];
    for (const { owner, repo } of issueRefs) {
      const full = `${owner}/${repo}`;
      if (alreadyKnown.has(full) || seen.has(full)) continue;
      seen.add(full);
      repos.push({ owner, repo });
    }
    if (repos.length === 0) return;
    await prefetchMergedPRCounts(this.octokit, username, repos);
  }

  /**
   * Vet multiple issues in parallel with concurrency limit.
   *
   * Stops at `maxResults` viable candidates: a `skip` verdict does not use up
   * a result (#437). What bounds the API cost instead is the number of issues
   * vetted, at most `maxResults * VET_ATTEMPTS_PER_RESULT`; URLs past that are
   * ignored, so callers can pass their whole ranked list. Returns at most
   * `maxResults` candidates, viable ones first.
   *
   * `settledUrls` are the issues that need no second look: vetted, or gone or
   * forbidden for good. It leaves out issues never reached, transient
   * failures, and viable candidates past `maxResults` that are not returned.
   */
  async vetIssuesParallel(
    urls: string[],
    maxResults: number,
    priority?: SearchPriority,
  ): Promise<{
    candidates: IssueCandidate[];
    allFailed: boolean;
    rateLimitHit: boolean;
    settledUrls: string[];
    attempted: number;
  }> {
    const candidates: IssueCandidate[] = [];
    const settledUrls: string[] = [];
    let viableCount = 0;
    const pending = new Map<string, Promise<void>>();
    let failedVettingCount = 0;
    let rateLimitFailures = 0;
    let attemptedCount = 0;
    // Capture the first 401 so we can re-throw after in-flight tasks settle.
    // Per-item tolerance is right for transient failures, but a 401 means
    // the token is invalid and no other issue will succeed either —
    // continuing to log per-issue warnings buries the actual problem.
    let firstAuthError: unknown = null;
    // Bare (non-rate-limit) 403s are frequently repo-scoped — SAML-enforced
    // orgs, fine-grained PATs without a grant for one repo — so they must
    // not abort the batch and discard good results (#305). Skip further
    // issues from the forbidden repo; only if every attempted vet was
    // forbidden do we surface it as an auth failure (dead token).
    let firstForbiddenError: unknown = null;
    let forbiddenCount = 0;
    const forbiddenRepos = new Set<string>();

    // Dedup defensively: the pending map is keyed by URL, so a duplicate
    // input would overwrite the in-flight entry and its finally-cleanup
    // would deregister the second task, letting allSettled return while a
    // vet still runs (#129). Callers dedup today, but nothing enforced it.
    const uniqueUrls = [...new Set(urls)].slice(
      0,
      maxResults * VET_ATTEMPTS_PER_RESULT,
    );

    // Batch-prefetch issue core data in one GraphQL query (#169), replacing N
    // per-issue REST `issues.get` calls. Any URL the prefetch can't resolve
    // (parse failure, deleted issue, non-fatal GraphQL error) is simply absent
    // from the map and vetIssue falls back to REST for it. A fatal error (401 /
    // rate limit) propagates out of prefetchIssueCores and aborts the batch,
    // matching the per-issue auth-error handling below.
    const issueRefs = uniqueUrls.flatMap((url) => {
      const p = parseGitHubUrl(url);
      return p && p.type === "issues"
        ? [{ owner: p.owner, repo: p.repo, number: p.number }]
        : [];
    });
    // Two independent GraphQL prefetches run concurrently: issue cores (#169)
    // and merged-PR counts (#182). The merged-PR prefetch pre-populates the
    // same cache checkUserMergedPRsInRepo reads, replacing scout's dominant
    // REST Search-API consumer with a single batched GraphQL query per ~15
    // repos (which bills the GraphQL points bucket, not the Search bucket).
    const [prefetched] = await Promise.all([
      prefetchIssueCores(this.octokit, issueRefs),
      this.prefetchMergedPRCounts(issueRefs),
    ]);
    const prefetchFor = (url: string): PrefetchedIssueCore | undefined => {
      const p = parseGitHubUrl(url);
      return p && p.type === "issues"
        ? prefetched.get(issueCoreKey(p.owner, p.repo, p.number))
        : undefined;
    };

    for (const url of uniqueUrls) {
      if (viableCount >= maxResults) break;
      if (firstAuthError) break; // stop scheduling once auth has failed
      const parsedUrl = parseGitHubUrl(url);
      const repoKey = parsedUrl ? `${parsedUrl.owner}/${parsedUrl.repo}` : null;
      if (repoKey && forbiddenRepos.has(repoKey)) {
        debug(MODULE, `Skipping ${url}: repo already returned 403`);
        continue;
      }
      attemptedCount++;

      const core = prefetchFor(url);
      const task = this.vetIssue(url, core ? { prefetched: core } : undefined)
        .then((candidate) => {
          if (isViable(candidate)) {
            // Finished after the last slot was filled: not returned.
            if (viableCount >= maxResults) return;
            viableCount++;
          }
          // Override the priority if provided
          if (priority) {
            candidate.searchPriority = priority;
          }
          candidates.push(candidate);
          settledUrls.push(url);
        })
        .catch((error) => {
          // A 401 is token-global: no other issue can succeed, so stop the
          // batch (#290).
          if (getHttpStatusCode(error) === 401) {
            firstAuthError ??= error;
            return;
          }
          // A bare 403 is treated as repo-scoped (#305): skip this repo's
          // remaining issues but keep vetting the rest of the batch.
          if (isAuthError(error)) {
            firstForbiddenError ??= error;
            forbiddenCount++;
            failedVettingCount++;
            settledUrls.push(url);
            if (repoKey) forbiddenRepos.add(repoKey);
            warn(
              MODULE,
              `Access forbidden for ${url} (SAML/token scope?) — skipping this repo:`,
              errorMessage(error),
            );
            return;
          }
          failedVettingCount++;
          if (isRateLimitError(error)) {
            rateLimitFailures++;
          }
          const status = getHttpStatusCode(error);
          if (status === 404 || status === 410) settledUrls.push(url);
          warn(MODULE, `Error vetting issue ${url}:`, errorMessage(error));
        })
        .finally(() => pending.delete(url));

      pending.set(url, task);

      // Limit concurrency — wait for at least one to complete before launching more
      if (pending.size >= MAX_CONCURRENT_VETTING) {
        await Promise.race(pending.values());
      }
    }

    // Wait for remaining
    await Promise.allSettled(pending.values());

    if (firstAuthError) {
      if (candidates.length > 0) {
        warn(
          MODULE,
          `Auth failed mid-batch after ${candidates.length} successful vet(s) — discarding partial results`,
        );
      }
      throw firstAuthError;
    }

    // Every attempted vet was forbidden — that's not repo-scoped, the token
    // is effectively dead for this search. Surface it as the auth error it
    // is instead of an empty result (#305).
    if (
      firstForbiddenError &&
      attemptedCount > 0 &&
      forbiddenCount === attemptedCount
    ) {
      throw firstForbiddenError;
    }

    const allFailed =
      failedVettingCount === attemptedCount && attemptedCount > 0;
    if (allFailed) {
      warn(
        MODULE,
        `All ${attemptedCount} issue(s) failed vetting. ` +
          `This may indicate a systemic issue (rate limit, auth, network).`,
      );
    }

    return {
      candidates: viableFirst(candidates).slice(0, maxResults),
      allFailed,
      rateLimitHit: rateLimitFailures > 0,
      settledUrls,
      attempted: attemptedCount,
    };
  }
}
