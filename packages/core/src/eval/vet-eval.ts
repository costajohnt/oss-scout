/**
 * Vet eval — runner.
 *
 * Feeds each fixture's frozen vet-time facts through oss-scout's CURRENT
 * production decision path:
 *   - buildRecommendationInput + deriveRecommendation (issue-vetting.ts), the
 *     same two calls vetIssue makes, on the real issue title/body/labels
 *   - calculateRepoQualityBonus + calculateViabilityScore (issue-scoring.ts)
 *
 * This deliberately does NOT replay the I/O in vetIssue (Octokit calls,
 * GraphQL prefetch, etc.): GitHub's search and timeline APIs cannot be
 * reliably time-traveled to reconstruct historical existing-PR/claim state.
 *
 * One important wrinkle: calculateViabilityScore's freshness bonus compares
 * against the REAL current date, which would make every historical fixture
 * look maximally stale. So the runner shifts the issue's last activity as of
 * the vet date (`updatedAtVetTime`) to keep the vet-time freshness gap:
 * `now - (vetDate - updatedAtVetTime)`.
 */
import {
  calculateRepoQualityBonus,
  calculateViabilityScore,
} from "../core/issue-scoring.js";
import {
  buildRecommendationInput,
  deriveRecommendation,
} from "../core/issue-vetting.js";
import { looksLikeBotLogin } from "../core/issue-graphql.js";
import type { VerdictGrade, VetEvalResult, VetFixture } from "./types.js";

/**
 * Grade a recommendation against the ground-truth expected verdict. Three
 * outcomes, not two — see VerdictGrade's doc comment for why "cautious"
 * (a needs_review that isn't confidently right, but isn't a confident
 * miss either) is kept distinct from "correct" and "wrong".
 */
export function gradeVerdict(
  recommendation: "approve" | "skip" | "needs_review",
  expectedVerdict: "pursue" | "skip",
): VerdictGrade {
  if (expectedVerdict === "pursue") {
    if (recommendation === "approve") return "correct";
    if (recommendation === "needs_review") return "cautious";
    return "wrong"; // recommendation === "skip"
  }
  // expectedVerdict === "skip"
  if (recommendation === "skip") return "correct";
  if (recommendation === "needs_review") return "cautious";
  return "wrong"; // recommendation === "approve"
}

/**
 * Freshness-preserving synthetic updatedAt: shifts the real historical
 * updatedAt forward so that `daysBetween(synthetic, Date.now())` equals
 * `daysBetween(actualUpdatedAt, vetDate)` — i.e. reproduces the same
 * "how stale was this issue AT VET TIME" gap against today's clock.
 */
export function syntheticUpdatedAt(
  issueUpdatedAt: string,
  vetDate: string,
  now: Date = new Date(),
): string {
  const updatedMs = new Date(issueUpdatedAt).getTime();
  const vetMs = new Date(vetDate).getTime();
  // vetDate has day resolution: activity later the same day is a zero gap.
  // Anything after that day is rejected by the fixture schema.
  const gapMs = Math.max(0, vetMs - updatedMs);
  return new Date(now.getTime() - gapMs).toISOString();
}

export function runFixture(
  fixture: VetFixture,
  now: Date = new Date(),
): VetEvalResult {
  const { issue, vetTimeFacts, repoMeta } = fixture;
  const input = buildRecommendationInput({
    issue: {
      ...issue,
      state: "open", // fixtures freeze the OPEN, at-vet-time state
      authorLooksLikeBot: looksLikeBotLogin(issue.authorLogin),
    },
    username: "",
    existingPRCheck: {
      passed: !vetTimeFacts.hasExistingPR,
      linkedPR: vetTimeFacts.closedPR
        ? { ...vetTimeFacts.closedPR, state: "closed", merged: false }
        : null,
    },
    claimCheck: { passed: !vetTimeFacts.isClaimed },
    projectHealth: {
      repo: `${fixture.owner}/${fixture.repo}`,
      lastCommitAt: fixture.vetDate,
      daysSinceLastCommit: 0,
      openIssuesCount: 0,
      avgIssueResponseDays: 0,
      ciStatus: "unknown",
      isActive: vetTimeFacts.projectActive,
      stargazersCount: repoMeta.stars,
      forksCount: repoMeta.forks,
      // Historical fixtures predate the repo-wide merge signal
      // (#248/#249/#1575); assume acceptance so that gate stays inert.
      recentMergedPRCount: 1,
      recentMergeRate: 1,
    },
    contributionGuidelinesFound: vetTimeFacts.contributionGuidelinesFound,
    // Not recorded at vet time.
    antiLLMPolicy: { matched: false, matchedKeywords: [], sourceFile: null },
    mergedPRCount: vetTimeFacts.mergedPRCount,
    orgName: fixture.owner,
    orgHasMergedPRs: vetTimeFacts.orgHasMergedPRs,
    matchesCategory: vetTimeFacts.matchesPreferredCategory,
    complexityUnlocked: false,
  });
  const { recommendation, reasonsToSkip } = deriveRecommendation(input);

  const viabilityScore = calculateViabilityScore({
    repoScore: null,
    hasExistingPR: !input.noExistingPR,
    isClaimed: !input.notClaimed,
    clearRequirements: input.clearRequirements,
    hasContributionGuidelines: input.contributionGuidelinesFound,
    issueUpdatedAt: syntheticUpdatedAt(
      issue.updatedAtVetTime,
      fixture.vetDate,
      now,
    ),
    closedWithoutMergeCount: vetTimeFacts.closedWithoutMergeCount,
    mergedPRCount: input.effectiveMergedCount,
    orgHasMergedPRs: input.orgHasMergedPRs,
    repoQualityBonus: calculateRepoQualityBonus(repoMeta.stars, repoMeta.forks),
    matchesPreferredCategory: input.matchesCategory,
  });

  const pursued = recommendation !== "skip";
  const verdictGrade: VerdictGrade = fixture.measurable
    ? gradeVerdict(recommendation, fixture.expectedVerdict)
    : "cautious"; // unmeasurable fixtures aren't graded; see summarize()

  return {
    fixture,
    clearRequirements: input.clearRequirements,
    recommendation,
    reasonsToSkip,
    viabilityScore,
    pursued,
    verdictGrade,
  };
}

export interface VetEvalSummary {
  results: VetEvalResult[];
  measurable: VetEvalResult[];
  unmeasurable: VetEvalResult[];
  accuracy: {
    correct: number;
    cautious: number;
    wrong: number;
    total: number;
    /** (correct + cautious) / total — a needs_review isn't a confident
     * miss, so it's not counted against the lenient rate. */
    lenientRate: number;
    /** correct / total — only a confident, exactly-right verdict counts. */
    strictRate: number;
  };
  byOutcomeLabel: Record<
    string,
    { count: number; avgScore: number; pursuedRate: number }
  >;
}

export function summarize(results: VetEvalResult[]): VetEvalSummary {
  const measurable = results.filter((r) => r.fixture.measurable);
  const unmeasurable = results.filter((r) => !r.fixture.measurable);
  const correct = measurable.filter((r) => r.verdictGrade === "correct").length;
  const cautious = measurable.filter(
    (r) => r.verdictGrade === "cautious",
  ).length;
  const wrong = measurable.filter((r) => r.verdictGrade === "wrong").length;

  const byOutcomeLabel: VetEvalSummary["byOutcomeLabel"] = {};
  for (const r of results) {
    const label = r.fixture.outcome.label;
    byOutcomeLabel[label] ??= { count: 0, avgScore: 0, pursuedRate: 0 };
    const bucket = byOutcomeLabel[label];
    bucket.count += 1;
    bucket.avgScore += r.viabilityScore;
    bucket.pursuedRate += r.pursued ? 1 : 0;
  }
  for (const bucket of Object.values(byOutcomeLabel)) {
    bucket.avgScore = bucket.avgScore / bucket.count;
    bucket.pursuedRate = bucket.pursuedRate / bucket.count;
  }

  return {
    results,
    measurable,
    unmeasurable,
    accuracy: {
      correct,
      cautious,
      wrong,
      total: measurable.length,
      lenientRate:
        measurable.length > 0 ? (correct + cautious) / measurable.length : 0,
      strictRate: measurable.length > 0 ? correct / measurable.length : 0,
    },
    byOutcomeLabel,
  };
}

/** Confidently wrong verdicts, known misses included. */
export function describeWrongVerdicts(summary: VetEvalSummary): string[] {
  return summary.measurable
    .filter((r) => r.verdictGrade === "wrong")
    .map(
      (r) =>
        `${r.fixture.id}: ${r.recommendation}, expected ${r.fixture.expectedVerdict}` +
        ` (${r.reasonsToSkip.join("; ") || "no reasons to skip"})` +
        (r.fixture.knownMiss ? ` [known miss: ${r.fixture.knownMiss}]` : ""),
    );
}

/**
 * What the CLI exits with 1 for: wrong verdicts nobody has accepted, and
 * knownMiss markers that no longer hold.
 */
export function evalFailures(summary: VetEvalSummary): string[] {
  const isWrong = (r: VetEvalResult) => r.verdictGrade === "wrong";
  const fresh = summary.measurable.filter(
    (r) => isWrong(r) && !r.fixture.knownMiss,
  );
  const fixed = summary.results.filter(
    (r) => r.fixture.knownMiss && !isWrong(r),
  );
  return [
    ...fresh.map((r) => `${r.fixture.id}: wrong verdict`),
    ...fixed.map(
      (r) => `${r.fixture.id}: no longer a miss, remove its knownMiss`,
    ),
  ];
}
