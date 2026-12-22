/**
 * Roadmap scraping (#95) — fetches a repo's ROADMAP.md (or variant) and
 * extracts referenced GitHub issue numbers. Used by feature-discovery to
 * apply an `onRoadmap` bonus when the maintainer has publicly committed
 * to an issue in their roadmap doc.
 *
 * Cached for 1 hour per repo. 404s are cached as empty sets so repos
 * without a roadmap don't get re-probed every run.
 *
 * Auth (401) and rate-limit errors propagate, matching the rest of the
 * codebase's error strategy. Other errors degrade gracefully (warn + empty).
 */

import type { Octokit } from "@octokit/rest";
import { probeRepoFile } from "./probe-repo-file.js";

/** TTL for roadmap fetch results (1 hour). */
const CACHE_TTL_MS = 60 * 60 * 1000;

/** Paths probed in priority order. First success wins. */
const ROADMAP_PATHS = [
  "ROADMAP.md",
  "docs/ROADMAP.md",
  ".github/ROADMAP.md",
  "Roadmap.md",
  "roadmap.md",
] as const;

/** Backstop on how much of the file is scanned; real roadmaps are far smaller. */
const MAX_SCAN_CHARS = 200_000;

interface CacheEntry {
  refs: Set<number>;
  fetchedAt: number;
}

const roadmapCache = new Map<string, CacheEntry>();

/** Drop expired entries. Called from each fetch. */
function pruneCache(): void {
  const cutoff = Date.now() - CACHE_TTL_MS;
  for (const [key, value] of roadmapCache.entries()) {
    if (value.fetchedAt < cutoff) roadmapCache.delete(key);
  }
}

/**
 * Parse markdown content for issue number references.
 *
 * Extracts:
 *   - bare `#NNN` references that are not on a markdown heading line
 *   - `<owner>/<repo>#NNN` cross-repo refs that match the repo we're parsing for
 *   - `https://github.com/<owner>/<repo>/issues/NNN` URLs that match the
 *     repo we're parsing for (URLs to other repos are ignored)
 *
 * The match for cross-repo `owner/repo#N` and full URLs is intentional:
 * scattered references to unrelated repos in a roadmap shouldn't bump
 * scores in those repos.
 */
export function parseRoadmapIssueRefs(
  content: string,
  owner: string,
  repo: string,
): Set<number> {
  content = content.slice(0, MAX_SCAN_CHARS);
  const refs = new Set<number>();
  const ownerRepoLower = `${owner}/${repo}`.toLowerCase();

  // `owner/repo#N` cross-repo style refs — must match the current repo.
  // We escape regex metachars in case repo names contain `.` or `-`.
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fullRefPattern = new RegExp(
    `\\b${escape(owner)}/${escape(repo)}#(\\d+)\\b`,
    "gi",
  );
  for (const m of content.matchAll(fullRefPattern)) {
    const n = Number.parseInt(m[1], 10);
    if (n > 0) refs.add(n);
  }

  // Bare `#N` references, scanned line-by-line so we can skip markdown
  // headings (`# title`, `## section`) — those aren't issue refs. We also
  // strip out `owner/repo#N` matches first so `#N` in a cross-repo ref to
  // a different repo doesn't leak in as a bare match.
  // The bounds (GitHub names are at most 100 characters) and starting only at
  // the front of a name keep it linear (#444).
  const fullRefStripPattern = /(?<![\w.-])[\w.-]{1,100}\/[\w.-]{1,100}#\d+\b/gi;
  // Skip fenced code blocks and inline code spans: `color: #333` in a code
  // sample is a hex color, not issue 333 (#315). A prose-level 3-digit
  // color outside code remains indistinguishable — accepted residual.
  let inFence = false;
  for (const line of content.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*#+\s/.test(line)) continue;
    const stripped = line
      .replace(fullRefStripPattern, "")
      .replace(/`[^`]*`/g, "");
    for (const m of stripped.matchAll(/(?:^|[^&\w])#(\d+)\b/g)) {
      const n = Number.parseInt(m[1], 10);
      if (n > 0) refs.add(n);
    }
  }

  // Full GitHub issue URLs scoped to this repo.
  const urlPattern =
    /https?:\/\/github\.com\/([\w.-]{1,100}\/[\w.-]{1,100})\/issues\/(\d+)/gi;
  for (const m of content.matchAll(urlPattern)) {
    if (m[1].toLowerCase() === ownerRepoLower) {
      const n = Number.parseInt(m[2], 10);
      if (n > 0) refs.add(n);
    }
  }

  return refs;
}

/**
 * Fetch and parse the repo's ROADMAP.md, returning the set of referenced
 * issue numbers. Returns an empty set if no roadmap is found.
 *
 * Probes ROADMAP_PATHS sequentially until a 200 response is received.
 * Auth/rate-limit errors propagate; other errors are logged and degrade
 * to an empty set.
 */
export async function fetchRoadmapIssueRefs(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<Set<number>> {
  const cacheKey = `${owner}/${repo}`.toLowerCase();
  const cached = roadmapCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.refs;
  }

  // Concurrent feature vets of issues from one repo share a probe (#124)
  const inflight = roadmapInflight.get(cacheKey);
  if (inflight) return inflight;
  const promise = fetchRoadmapIssueRefsUncached(octokit, owner, repo, cacheKey);
  roadmapInflight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    roadmapInflight.delete(cacheKey);
  }
}

const roadmapInflight = new Map<string, Promise<Set<number>>>();

async function fetchRoadmapIssueRefsUncached(
  octokit: Octokit,
  owner: string,
  repo: string,
  cacheKey: string,
): Promise<Set<number>> {
  for (const path of ROADMAP_PATHS) {
    // probeRepoFile rethrows 401/rate-limit, treats 404 and non-content
    // payloads as a null text, and warns on 5xx — all of which we degrade past
    // by trying the next path.
    const { text } = await probeRepoFile(octokit, owner, repo, path);
    if (!text) continue;
    const refs = parseRoadmapIssueRefs(text, owner, repo);
    roadmapCache.set(cacheKey, { refs, fetchedAt: Date.now() });
    pruneCache();
    return refs;
  }

  // No roadmap found (or all probes errored softly). Cache the empty result
  // so we don't re-probe every run.
  const empty = new Set<number>();
  roadmapCache.set(cacheKey, { refs: empty, fetchedAt: Date.now() });
  pruneCache();
  return empty;
}

/** Test-only: clear the in-memory cache. */
export function _clearRoadmapCacheForTests(): void {
  roadmapCache.clear();
}
