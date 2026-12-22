/**
 * Issue Filtering — pure functions for filtering and spam detection on search results.
 *
 * Extracted from issue-discovery.ts to isolate filtering logic:
 * label farming detection, doc-only filtering, per-repo caps, templated title detection.
 */

import { extractRepoFromUrl } from "./utils.js";

/** Minimal shape of a GitHub search result item (from octokit.search.issuesAndPullRequests) */
export interface GitHubSearchItem {
  html_url: string;
  repository_url: string;
  updated_at: string;
  title?: string;
  labels?: Array<{ name?: string } | string>;
  /**
   * Repo star count when the search source returned it (GraphQL search does,
   * REST search does not). Lets callers drop sub-minStars repos before vetting.
   */
  repositoryStars?: number;
  [key: string]: unknown;
}

/** Labels that indicate documentation-only issues. */
export const DOC_ONLY_LABELS = new Set([
  "documentation",
  "docs",
  "typo",
  "spelling",
]);

/**
 * Check if an issue's labels are ALL documentation-related.
 * Issues with mixed labels (e.g., "good first issue" + "documentation") pass through.
 * Issues with no labels are not considered doc-only.
 */
export function isDocOnlyIssue(item: GitHubSearchItem): boolean {
  if (!item.labels || !Array.isArray(item.labels) || item.labels.length === 0)
    return false;
  const labelNames = item.labels.map((l) =>
    (typeof l === "string" ? l : l.name || "").toLowerCase(),
  );
  // Filter out empty label names before checking
  const nonEmptyLabels = labelNames.filter((n) => n.length > 0);
  if (nonEmptyLabels.length === 0) return false;
  return nonEmptyLabels.every((n) => DOC_ONLY_LABELS.has(n));
}

/** Author associations that mean the issue was filed from inside the project. */
export const MAINTAINER_ASSOCIATIONS: ReadonlySet<string> = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

/** Labels that mark an issue as a conversation, not a change request. */
const NON_ACTIONABLE_LABELS = new Set(["question", "discussion", "support"]);

/**
 * Question-shaped title: a wh-word, or an auxiliary verb followed by a
 * pronoun/determiner ("Does the X work", "Is there a way", "Can we add").
 * Requiring the continuation keeps negated and imperative bug titles
 * ("Can't open", "Does not compile", "Should not throw", "Will crash if")
 * out of the question bucket.
 */
const QUESTION_TITLE =
  /^(?:(?:how|why|what|when|where|which|who)\b|(?:is|are|does|do|can|could|should|would|will|has|have)\s+(?:i|we|you|it|this|that|these|those|the|a|an|any|anyone|someone|there|my|your|our)\b)/i;

/**
 * Drop issues that are not a change request (#332): labelled as a
 * question/discussion/support thread, titled as a question ("Does X work
 * with Y?"), or given a placeholder title under three words ("logan").
 *
 * `labelsOnly` skips the two title checks. A maintainer writing "Should the
 * exporter stream?" in a repo the user contributes to is scoping work, not
 * asking for support.
 */
export function isNonActionableIssue(
  item: GitHubSearchItem,
  opts: { labelsOnly?: boolean } = {},
): boolean {
  const labelNames = (item.labels ?? []).map((l) =>
    (typeof l === "string" ? l : l.name || "").toLowerCase(),
  );
  if (labelNames.some((n) => NON_ACTIONABLE_LABELS.has(n))) return true;
  if (opts.labelsOnly) return false;
  const title = (item.title ?? "").trim();
  if (title.endsWith("?")) return true;
  if (QUESTION_TITLE.test(title)) return true;
  return title.split(/\s+/).filter(Boolean).length < 3;
}

/** Known beginner-type label names used to detect label-farming repos. */
export const BEGINNER_LABELS = new Set([
  "good first issue",
  "hacktoberfest",
  "easy",
  "up-for-grabs",
  "first-timers-only",
  "beginner-friendly",
  "beginner",
  "starter",
  "newbie",
  "low-hanging-fruit",
  "community",
]);

/** Check if a single issue has an excessive number of beginner labels (>= 5). */
export function isLabelFarming(item: GitHubSearchItem): boolean {
  if (!item.labels || !Array.isArray(item.labels)) return false;
  const labelNames = item.labels.map((l) =>
    (typeof l === "string" ? l : l.name || "").toLowerCase(),
  );
  const beginnerCount = labelNames.filter((n) => BEGINNER_LABELS.has(n)).length;
  return beginnerCount >= 5;
}

/** Detect mass-created issue titles like "Add Trivia Question 61" or "Create Entry #5". */
export function hasTemplatedTitle(title: string): boolean {
  if (!title) return false;
  // Matches "<anything> <category-noun> <number>" where category nouns are typical
  // of mass-created templated issues. This avoids false positives on legitimate titles
  // like "Add support for Python 3" or "Implement RFC 7231" which lack category nouns.
  return /^.+\s+(question|fact|point|item|task|entry|post|challenge|exercise|example|problem|tip|recipe|snippet)\s+#?\d+$/i.test(
    title,
  );
}

/**
 * Batch-analyze search items to detect label-farming repositories.
 * Returns a Set of repo full names (owner/repo) that appear to be spam.
 *
 * A repo is flagged if:
 * - ANY single issue has >= 5 beginner labels (strong individual signal), OR
 * - It has >= 3 issues with templated titles (batch signal)
 */
export function detectLabelFarmingRepos(
  items: GitHubSearchItem[],
): Set<string> {
  const spamRepos = new Set<string>();
  const repoSpamCounts = new Map<string, number>();

  for (const item of items) {
    const repoFullName = extractRepoFromUrl(item.repository_url);
    if (!repoFullName) continue;

    // Strong signal: single issue with 5+ beginner labels
    if (isLabelFarming(item)) {
      spamRepos.add(repoFullName);
      continue;
    }

    // Weaker signal: templated title
    if (item.title && hasTemplatedTitle(item.title)) {
      repoSpamCounts.set(
        repoFullName,
        (repoSpamCounts.get(repoFullName) || 0) + 1,
      );
    }
  }

  // Flag repos with 3+ templated-title issues
  for (const [repo, count] of repoSpamCounts) {
    if (count >= 3) {
      spamRepos.add(repo);
    }
  }

  return spamRepos;
}

/** True for a candidate worth showing: anything the vetter did not mark `skip`. */
export function isViable(candidate: { recommendation: string }): boolean {
  return candidate.recommendation !== "skip";
}

/** Stable partition: viable candidates first, `skip` ones after them. */
export function viableFirst<T extends { recommendation: string }>(
  candidates: T[],
): T[] {
  return [
    ...candidates.filter(isViable),
    ...candidates.filter((c) => !isViable(c)),
  ];
}

/**
 * Apply per-repo cap to candidates.
 * Keeps at most `maxPerRepo` issues from any single repo.
 * Maintains the existing sort order — first N from each repo are kept,
 * excess issues from over-represented repos are dropped.
 */
export function applyPerRepoCap<T extends { issue: { repo: string } }>(
  candidates: T[],
  maxPerRepo: number,
): T[] {
  const repoCounts = new Map<string, number>();
  const kept: T[] = [];

  for (const c of candidates) {
    const count = repoCounts.get(c.issue.repo) || 0;
    if (count < maxPerRepo) {
      kept.push(c);
      repoCounts.set(c.issue.repo, count + 1);
    }
  }

  return kept;
}
