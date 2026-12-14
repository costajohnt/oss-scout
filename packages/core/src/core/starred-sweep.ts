/**
 * Unlabeled incremental starred sweep (#378).
 *
 * The labeled starred pass only sees `good first issue`/`help wanted`, which
 * most real bugs lack. The sweep reads every starred repo, with no label
 * filter, for issues created since that repo's last successful sweep, and
 * drops the obvious noise before anything reaches the vetter. Competing work
 * (cross-referenced open PRs, claims) is checked by the vetter itself.
 */

import type { Octokit } from "@octokit/rest";
import {
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
} from "./errors.js";
import type { GitHubSearchItem } from "./issue-filtering.js";
import { warn } from "./logger.js";
import type { SearchBudgetTracker } from "./search-budget.js";
import { searchIssuesGraphQLFirst } from "./search-phases.js";
import { extractRepoFromUrl } from "./utils.js";

const MODULE = "starred-sweep";

/** Repos per search query; 20 per query returned HTTP 502 in practice. */
export const SWEEP_REPOS_PER_QUERY = 5;

/** Issues with more comments than this are usually contested or design threads. */
export const SWEEP_MAX_COMMENTS = 12;

/** First sweep of a repo looks back this far. */
export const SWEEP_INITIAL_LOOKBACK_DAYS = 30;

/** Labels that mark an issue as not actionable. */
export const SWEEP_NOISE_LABELS = new Set([
  "wontfix",
  "won't fix",
  "duplicate",
  "invalid",
  "question",
  "stale",
  "discussion",
  "blocked",
  "needs-info",
  "needs info",
  "not planned",
]);

export function hasNoiseLabel(item: GitHubSearchItem): boolean {
  return (item.labels ?? []).some((l) =>
    SWEEP_NOISE_LABELS.has(
      (typeof l === "string" ? l : (l.name ?? "")).toLowerCase(),
    ),
  );
}

export interface StarredSweepResult {
  items: GitHubSearchItem[];
  /** Updated per-repo cursors (ISO timestamps); failed batches keep their old value. */
  cursors: Record<string, string>;
  rateLimitHit: boolean;
  allFailed: boolean;
}

/**
 * Search `repos` in batches for open, unassigned, lightly-discussed issues
 * created after each repo's cursor. A batch queries from its oldest cursor
 * and drops items older than their own repo's cursor. Results are sorted
 * oldest first, so a truncated batch advances its cursors only to the newest
 * issue returned and the rest is picked up next run.
 */
export async function sweepStarredRepos(
  octokit: Octokit,
  repos: string[],
  cursors: Record<string, string>,
  now: Date,
  tracker: SearchBudgetTracker,
  search: typeof searchIssuesGraphQLFirst = searchIssuesGraphQLFirst,
): Promise<StarredSweepResult> {
  const initial = new Date(
    now.getTime() - SWEEP_INITIAL_LOOKBACK_DAYS * 86_400_000,
  ).toISOString();
  const sinceOf = (repo: string): string => cursors[repo] ?? initial;
  const nextCursors: Record<string, string> = { ...cursors };
  const items: GitHubSearchItem[] = [];
  let failed = 0;
  let rateLimitHit = false;
  let batches = 0;

  for (let i = 0; i < repos.length; i += SWEEP_REPOS_PER_QUERY) {
    const batch = repos.slice(i, i + SWEEP_REPOS_PER_QUERY);
    batches++;
    const since = batch.map(sinceOf).sort()[0]!;
    const q = [
      ...batch.map((r) => `repo:${r}`),
      "is:issue is:open no:assignee",
      `comments:<=${SWEEP_MAX_COMMENTS}`,
      `created:>${since}`,
    ].join(" ");
    try {
      const res = await search(
        octokit,
        { q, sort: "created", order: "asc", per_page: 100 },
        tracker,
      );
      let newest = NaN;
      for (const item of res.items) {
        // NaN when the source omitted it: the item is kept, the cursor ignores it.
        const created = Date.parse(String(item.created_at ?? ""));
        if (!Number.isNaN(created) && !(created <= newest)) newest = created;
        const repo = extractRepoFromUrl(item.repository_url);
        if (!repo || created <= Date.parse(sinceOf(repo))) continue;
        if (hasNoiseLabel(item)) continue;
        items.push(item);
      }
      const truncated = res.total_count > res.items.length;
      const advanceTo = truncated ? newest : now.getTime();
      if (!Number.isNaN(advanceTo)) {
        for (const r of batch) {
          if (advanceTo > Date.parse(sinceOf(r))) {
            nextCursors[r] = new Date(advanceTo).toISOString();
          }
        }
      }
    } catch (error) {
      if (getHttpStatusCode(error) === 401) throw error;
      failed++;
      if (isRateLimitError(error)) {
        rateLimitHit = true;
        warn(MODULE, `Rate limited; stopping sweep: ${errorMessage(error)}`);
        break;
      }
      warn(
        MODULE,
        `Sweep batch failed (${batch.join(", ")}): ${errorMessage(error)}`,
      );
    }
  }

  return {
    items,
    cursors: nextCursors,
    rateLimitHit,
    allFailed: batches > 0 && failed === batches,
  };
}
