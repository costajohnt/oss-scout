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
import { errorMessage, getHttpStatusCode, isRateLimitError } from "./errors.js";
import type { GitHubSearchItem } from "./issue-filtering.js";
import { info, warn } from "./logger.js";
import type { SearchBudgetTracker } from "./search-budget.js";
import { interleaveArrays, searchIssuesGraphQLFirst } from "./search-phases.js";
import { extractRepoFromUrl } from "./utils.js";

const MODULE = "starred-sweep";

/** Repos per search query; 20 per query returned HTTP 502 in practice. */
export const SWEEP_REPOS_PER_QUERY = 5;

/** Issues with more comments than this are usually contested or design threads. */
export const SWEEP_MAX_COMMENTS = 12;

/** First sweep of a repo looks back this far. */
export const SWEEP_INITIAL_LOOKBACK_DAYS = 30;

/**
 * Longest a cursor waits for an issue that was not vetted. Not above the
 * default recently-surfaced TTL (7 days), after which issues already shown
 * beyond a waiting cursor would come back.
 */
export const SWEEP_MAX_HOLD_DAYS = 7;

/**
 * Unvetted issues kept per repo, newest first; two runs' worth at two vets per
 * repo. A short burst is worked off, while a repo that always files more than
 * can be vetted is read near its newest issues instead of a week behind.
 */
export const SWEEP_BACKLOG_PER_REPO = 4;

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

/** Creation time in ms; NaN when the source omitted it. */
const createdMs = (item: GitHubSearchItem): number =>
  Date.parse(String(item.created_at ?? ""));

/** Keep each repo's newest {@link SWEEP_BACKLOG_PER_REPO} issues; log the rest. */
export function trimBacklog(items: GitHubSearchItem[]): GitHubSearchItem[] {
  const kept = new Map<string, number>();
  const newestFirst = [...items].sort(
    (a, b) => (createdMs(b) || 0) - (createdMs(a) || 0),
  );
  const trimmed = newestFirst.filter((item) => {
    const count = kept.get(item.repository_url) ?? 0;
    kept.set(item.repository_url, count + 1);
    return count < SWEEP_BACKLOG_PER_REPO;
  });
  if (trimmed.length < items.length) {
    info(
      MODULE,
      `Starred sweep: passing over ${items.length - trimmed.length} older issue(s) in repos with more than ${SWEEP_BACKLOG_PER_REPO} waiting`,
    );
  }
  return trimmed;
}

/**
 * Vetting order for swept issues: one issue per repo per round. Within a repo
 * the oldest comes first, so every settled issue lets the repo's cursor move.
 * The repo with the fewest waiting issues leads, then the one whose next issue
 * is oldest, and so on in turn. When there are more repos than vets, a quiet
 * repo's one new issue is still read at once and no repo waits for ever.
 */
export function interleaveByRepo(
  items: GitHubSearchItem[],
): GitHubSearchItem[] {
  const byRepo = new Map<string, GitHubSearchItem[]>();
  const oldestFirst = [...items].sort(
    (a, b) => (createdMs(a) || 0) - (createdMs(b) || 0),
  );
  for (const item of oldestFirst) {
    const queue = byRepo.get(item.repository_url);
    if (queue) queue.push(item);
    else byRepo.set(item.repository_url, [item]);
  }
  // Ordered by each repo's oldest issue, since that is how they were added.
  const oldestLead = [...byRepo.values()];
  const quietLead = [...oldestLead].sort((a, b) => a.length - b.length);
  const lead = interleaveArrays([quietLead, oldestLead]);
  return interleaveArrays([...new Set(lead)]);
}

/**
 * Move cursors back to just before the oldest issue in `unhandled` for each
 * repo, so the next sweep reads those issues again. A cursor is held for at
 * most {@link SWEEP_MAX_HOLD_DAYS}; issues older than that are given up
 * (logged), so a repo whose turn does not come cannot fall behind for ever.
 */
export function holdCursors(
  cursors: Record<string, string>,
  unhandled: GitHubSearchItem[],
  now: Date,
): Record<string, string> {
  const limit = now.getTime() - SWEEP_MAX_HOLD_DAYS * 86_400_000;
  const held = { ...cursors };
  const givenUp = new Map<string, number>();
  for (const item of unhandled) {
    const repo = extractRepoFromUrl(item.repository_url);
    // GitHub timestamps have second precision and the query is `created:>`.
    const before = createdMs(item) - 1000;
    if (!repo || !held[repo] || Number.isNaN(before)) continue;
    if (before < limit) givenUp.set(repo, (givenUp.get(repo) ?? 0) + 1);
    const target = Math.max(before, limit);
    if (target < Date.parse(held[repo])) {
      held[repo] = new Date(target).toISOString();
    }
  }
  if (givenUp.size > 0) {
    info(
      MODULE,
      `Starred sweep: giving up on issues older than ${SWEEP_MAX_HOLD_DAYS} days that were never vetted: ${[
        ...givenUp,
      ]
        .map(([repo, count]) => `${repo} (${count})`)
        .join(", ")}`,
    );
  }
  return held;
}

export interface StarredSweepResult {
  items: GitHubSearchItem[];
  /**
   * Per-repo cursors (ISO timestamps) past every issue read; failed batches
   * keep their old value. Callers that do not handle every item must pass the
   * rest to {@link holdCursors} before persisting them.
   */
  cursors: Record<string, string>;
  rateLimitHit: boolean;
  allFailed: boolean;
}

/**
 * Search `repos` in batches for open, unassigned, lightly-discussed issues
 * created after each repo's cursor. A batch queries from its oldest cursor
 * and drops items older than their own repo's cursor. When a batch has more
 * issues than one page, its repos are queried one by one instead, so a repo
 * with a backlog cannot fill the page and hide its neighbours' new issues.
 * Results are sorted newest first: when a single repo still overflows its page,
 * the unread rest is older than the backlog {@link trimBacklog} keeps.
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

  const queue: string[][] = [];
  for (let i = 0; i < repos.length; i += SWEEP_REPOS_PER_QUERY) {
    queue.push(repos.slice(i, i + SWEEP_REPOS_PER_QUERY));
  }

  for (let batch = queue.shift(); batch; batch = queue.shift()) {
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
        { q, sort: "created", order: "desc", per_page: 100 },
        tracker,
      );
      const truncated = res.total_count > res.items.length;
      if (truncated && batch.length > 1) {
        queue.unshift(...batch.map((r) => [r]));
        continue;
      }
      for (const item of res.items) {
        // NaN when the source omitted it: the item is kept.
        const created = createdMs(item);
        const repo = extractRepoFromUrl(item.repository_url);
        if (!repo || created <= Date.parse(sinceOf(repo))) continue;
        if (hasNoiseLabel(item)) continue;
        items.push(item);
      }
      for (const r of batch) {
        if (now.getTime() > Date.parse(sinceOf(r))) {
          nextCursors[r] = now.toISOString();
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
