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
 * Labels that invite contributors, in any spelling ("good-first-issue",
 * "status: help wanted", "PRs welcome"). A maintainer already judged the
 * issue workable, so a title ending in "?" is fine (#427).
 */
const CONTRIBUTOR_LABEL =
  /good[\s_-]*first|first[\s_-]*timers|help[\s_-]*wanted|(?:contributions?|prs?)[\s_-]*welcome|up[\s_-]*for[\s_-]*grabs|low[\s_-]*hanging|hacktoberfest|\bbeginner|^(?:easy|starter|newbie)$/i;

/**
 * Question-shaped title: an auxiliary verb followed by a pronoun/determiner
 * ("Does the X work", "Is there a way"), or a wh-word followed by a question
 * ("How do I", "Why isn't", "What's the best way"). Requiring the
 * continuation keeps ordinary titles out: negated and imperative ones ("Can't
 * open", "Do the migration once", "Have a dark theme") and those that merely
 * start with a wh-word ("When saving a file, the editor crashes", "Where
 * clause with NULL throws", "What's New dialog is empty"). "When", "where" and
 * "who" also start plain clauses, so there the auxiliary must be followed by a
 * pronoun or determiner, or the title must end with a question mark ("When are
 * two tabs open the state desyncs" is a bug report). A "How to ..." title that
 * names a page and what is wrong with it is a docs bug.
 */
const QUESTION_TITLE = new RegExp(
  "^(?:" +
    [
      "(?:is|are|does|can|could|should|would|will|has)\\s+(?:i|we|you|it|this|that|these|those|the|a|an|any|anyone|someone|there|my|your|our)\\b",
      "(?:do|have)\\s+(?:i|we|you|they|any|anyone|someone)\\b",
      "(?:how|why|what|which)\\s+(?:do|does|did|is|are|was|were|can|could|should|would|will)\\b(?!['’]t|-)(?!\\s+(?:new|null|not)\\b)",
      "(?:when|where|who)\\s+(?:do|does|did|is|are|was|were|can|could|should|would|will)\\b(?!['’]t|-)(?:\\s+(?:i|we|you|they|he|she|it|this|that|these|those|the|a|an|any|anyone|someone|there|my|your|our)\\b(?!-)|(?=.*[?？؟]$))",
      "why\\s+(?:\\w+n['’]t|(?:is|are|does|do|can|will)\\s+not)\\b",
      "(?:how|why|what|where|who)['’]s\\s+(?!new\\b)",
      "how\\s+(?:to\\s(?!.*\\b(?:page|guide|section|tutorial|docs?|link)\\s+(?:is|are|has|404s?|broken|missing|outdated)\\b)|(?:many|much|long|often|come)\\b)",
      "(?:what|which)\\s+\\S+\\s+(?:do|does|can|should)\\s+(?:i|we|you)\\b",
    ].join("|") +
    ")",
  "i",
);

/** Question mark in Latin, full-width (Chinese, Japanese) and Arabic form. */
const QUESTION_MARK_END = /[?？؟]$/;

/** Renovate's standing issue; nothing to contribute there. */
const DEPENDENCY_DASHBOARD = /^\W*(?:dependency|renovate) dashboard$/i;

/** Scripts written without spaces, where counting words says nothing. */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Why {@link nonActionableReason} drops an issue, worded for the log. */
export type NonActionableReason =
  | "question or discussion labels"
  | "dependency dashboards"
  | "question titles"
  | "short titles";

/**
 * Why an issue is not a change request (#332), or null when it may be one:
 * labelled as a question/discussion/support thread, a dependency dashboard,
 * titled as a question ("Does X work with Y?"), or given a one-word
 * placeholder title ("logan").
 *
 * With a label that invites contributors, a trailing question mark is not held
 * against the issue. A one-word title still is: "logan" says nothing, whatever
 * its labels.
 *
 * `labelsOnly` skips the title checks. A maintainer writing "Should the
 * exporter stream?" in a repo the user contributes to is scoping work, not
 * asking for support.
 */
export function nonActionableReason(
  item: GitHubSearchItem,
  opts: { labelsOnly?: boolean } = {},
): NonActionableReason | null {
  const labelNames = (item.labels ?? []).map((l) =>
    (typeof l === "string" ? l : l.name || "").toLowerCase(),
  );
  if (labelNames.some((n) => NON_ACTIONABLE_LABELS.has(n))) {
    return "question or discussion labels";
  }
  if (opts.labelsOnly) return null;
  const title = (item.title ?? "").trim();
  if (DEPENDENCY_DASHBOARD.test(title)) return "dependency dashboards";
  if (QUESTION_TITLE.test(title)) return "question titles";
  if (!/\S\s+\S/.test(title) && !UNSPACED_SCRIPT.test(title)) {
    return "short titles";
  }
  if (
    QUESTION_MARK_END.test(title) &&
    !labelNames.some((n) => CONTRIBUTOR_LABEL.test(n))
  ) {
    return "question titles";
  }
  return null;
}

/** Whether {@link nonActionableReason} finds a reason to drop the issue. */
export function isNonActionableIssue(
  item: GitHubSearchItem,
  opts: { labelsOnly?: boolean } = {},
): boolean {
  return nonActionableReason(item, opts) !== null;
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

/** Issues that may be vetted per result asked for. */
export const VET_ATTEMPTS_PER_RESULT = 2;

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
