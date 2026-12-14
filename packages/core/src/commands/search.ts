/**
 * Search command — finds contributable issues using multi-strategy search.
 */

import { withScout, persistScout } from "./with-scout.js";
import { isLinkedPRStalled } from "../core/linked-pr.js";
import { ValidationError } from "../core/errors.js";
import type { ScoutState, SearchStrategy } from "../core/schemas.js";

export interface SearchOutput {
  candidates: Array<{
    issue: {
      repo: string;
      repoUrl: string;
      number: number;
      title: string;
      url: string;
      labels: string[];
    };
    recommendation: "approve" | "skip" | "needs_review";
    reasonsToApprove: string[];
    reasonsToSkip: string[];
    searchPriority: string;
    complexityUnlocked?: true;
    viabilityScore: number;
    repoScore?: {
      score: number;
      mergedPRCount: number;
      closedWithoutMergeCount: number;
      isResponsive: boolean;
      lastMergedAt?: string;
    };
    /**
     * Metadata for the first cross-referenced PR linked to this issue, when
     * one exists. `isStalled` flags open PRs that haven't been updated for
     * 30+ days — surfaced as revive opportunities (#97). Scoring is
     * unchanged: the existing -30 viability penalty still applies.
     */
    linkedPR?: {
      number: number;
      state: "open" | "closed";
      url: string;
      updatedAt?: string;
      isStalled: boolean;
    };
    /**
     * Personalization sort-tier signal (#1244). Present only when the
     * caller passed `preferLanguages` / `preferRepos` *and* this
     * candidate matched at least one of them. `boostReasons` is the
     * human-readable explanation (e.g. `"repo affinity: vercel/next.js"`).
     */
    boostScore?: number;
    boostReasons?: string[];
    /**
     * Marks a candidate that filled a reserved diversity slot (#1244).
     * Mutually exclusive with a non-zero `boostScore`.
     */
    diversitySlot?: boolean;
  }>;
  excludedRepos: string[];
  aiPolicyBlocklist: string[];
  rateLimitWarning?: string;
  strategiesUsed: SearchStrategy[];
}

interface SearchCommandOptions {
  maxResults: number;
  state?: ScoutState;
  strategies?: SearchStrategy[];
  /** Run every enabled strategy this search instead of one in rotation (#336). */
  full?: boolean;
  /** Also run the unlabeled incremental starred sweep (#378). */
  starredSweep?: boolean;
  /** Soft sort boost for candidates whose repo language matches (#1244). */
  preferLanguages?: string[];
  /** Soft sort boost for candidates in these `owner/repo` slugs (#1244). */
  preferRepos?: string[];
  /** Soft sort penalty for candidates in these `owner/repo` slugs (#168). */
  avoidRepos?: string[];
  /** Soft sort boost for candidates whose labels match these types (#168). */
  boostIssueTypes?: string[];
  /** Diversity counterweight: fraction of slots reserved for unboosted candidates (#1244). */
  diversityRatio?: number;
}

export async function runSearch(
  options: SearchCommandOptions,
): Promise<SearchOutput> {
  return withScout(
    options.state,
    async (scout) => {
      let result;
      try {
        result = await scout.search({
          maxResults: options.maxResults,
          strategies: options.strategies,
          full: options.full,
          starredSweep: options.starredSweep,
          preferLanguages: options.preferLanguages,
          preferRepos: options.preferRepos,
          avoidRepos: options.avoidRepos,
          boostIssueTypes: options.boostIssueTypes,
          diversityRatio: options.diversityRatio,
        });
      } catch (err) {
        // withScout's persist epilogue only runs when fn resolves, so state
        // mutated before a zero-candidate ValidationError (notably the
        // language-rotation cursor, which advances even when the broad phase
        // found nothing) would be silently dropped. Persist it before
        // rethrowing so the next run leads with a different language slice
        // (#249 follow-up).
        if (err instanceof ValidationError && scout.isDirty()) {
          await persistScout(scout);
        }
        throw err;
      }

      scout.saveResults(result.candidates);

      return {
        candidates: result.candidates.map((c) => {
          const repoScoreRecord = scout.getRepoScoreRecord(c.issue.repo);
          return {
            issue: {
              repo: c.issue.repo,
              repoUrl: `https://github.com/${c.issue.repo}`,
              number: c.issue.number,
              title: c.issue.title,
              url: c.issue.url,
              labels: c.issue.labels,
            },
            recommendation: c.recommendation,
            reasonsToApprove: c.reasonsToApprove,
            reasonsToSkip: c.reasonsToSkip,
            searchPriority: c.searchPriority,
            complexityUnlocked: c.complexityUnlocked,
            viabilityScore: c.viabilityScore,
            repoScore: repoScoreRecord
              ? {
                  score: repoScoreRecord.score,
                  mergedPRCount: repoScoreRecord.mergedPRCount,
                  closedWithoutMergeCount:
                    repoScoreRecord.closedWithoutMergeCount,
                  isResponsive: repoScoreRecord.signals?.isResponsive ?? false,
                  lastMergedAt: repoScoreRecord.lastMergedAt,
                }
              : undefined,
            linkedPR: c.vettingResult.linkedPR
              ? {
                  number: c.vettingResult.linkedPR.number,
                  state: c.vettingResult.linkedPR.state,
                  url: c.vettingResult.linkedPR.url,
                  updatedAt: c.vettingResult.linkedPR.updatedAt,
                  isStalled: isLinkedPRStalled(c.vettingResult.linkedPR),
                }
              : undefined,
            // Keep the JSON output shape stable across the #158 internal
            // refactor: derive the flat boost fields from the structural
            // `personalization` marker.
            boostScore:
              c.personalization?.kind === "boosted"
                ? c.personalization.score
                : undefined,
            boostReasons:
              c.personalization?.kind === "boosted"
                ? c.personalization.reasons
                : undefined,
            diversitySlot:
              c.personalization?.kind === "diversity" ? true : undefined,
          };
        }),
        excludedRepos: result.excludedRepos,
        aiPolicyBlocklist: result.aiPolicyBlocklist,
        rateLimitWarning: result.rateLimitWarning,
        strategiesUsed: result.strategiesUsed,
      };
    },
    { persist: true },
  );
}
