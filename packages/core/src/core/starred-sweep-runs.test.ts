/**
 * The starred sweep over many daily runs: one search says little about it,
 * since what matters is where each run leaves the cursors for the next.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubSearchItem } from "./issue-filtering.js";
import type { ScoutPreferences } from "./schemas.js";
import type { IssueCandidate } from "./types.js";
import type { ScoutStateReader } from "./issue-vetting.js";

const search = vi.hoisted(() => vi.fn());

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("./github.js", () => ({
  getOctokit: vi.fn(() => ({})),
  checkRateLimit: vi.fn(async () => ({
    remaining: 30,
    limit: 30,
    resetAt: new Date(Date.now() + 60_000).toISOString(),
  })),
}));
vi.mock("./search-phases.js", async (importActual) => ({
  ...(await importActual<typeof import("./search-phases.js")>()),
  searchIssuesGraphQLFirst: search,
  fetchIssuesFromKnownRepos: vi.fn(async () => ({
    candidates: [],
    allReposFailed: false,
    rateLimitHit: false,
  })),
}));

import { IssueDiscovery } from "./issue-discovery.js";
import { ScoutPreferencesSchema } from "./schemas.js";

const DAY = 86_400_000;
const START = Date.parse("2026-06-01T12:00:00Z");
const RUNS = 60;
/** How long a shown issue stays hidden; after that a stuck sweep repeats. */
const HIDDEN_DAYS = 7;

function issue(repo: string, n: number, created: number): GitHubSearchItem {
  const at = new Date(created).toISOString();
  return {
    html_url: `https://github.com/${repo}/issues/${n}`,
    repository_url: `https://api.github.com/repos/${repo}`,
    title: `Export fails for case ${n}`,
    created_at: at,
    updated_at: at,
  };
}

/** One sweep a day for RUNS days; returns what was vetted on which day. */
async function simulate(
  busyRepos: string[],
  perDay: number,
  maxResults: number,
) {
  const repos = [...busyRepos, "star/quiet"];
  const issues = busyRepos.flatMap((repo, r) =>
    Array.from({ length: (RUNS + 30) * perDay }, (_, i) =>
      issue(
        repo,
        i + 1,
        // Spread within its slot, so repos do not all file at the same moment.
        START - 30 * DAY + ((i + ((i * 7 + r * 5) % 13) / 13) * DAY) / perDay,
      ),
    ),
  );
  // One new issue in the quiet repo every five days.
  for (let i = 0; i < RUNS / 5; i++) {
    issues.push(issue("star/quiet", i + 1, START + (i * 5 + 0.25) * DAY));
  }
  issues.sort((a, b) =>
    String(a.created_at).localeCompare(String(b.created_at)),
  );

  const all = issues.map((item) => ({
    item,
    repo: item.repository_url.split("/repos/")[1]!,
    created: Date.parse(String(item.created_at)),
  }));

  search.mockImplementation(async (_octokit: unknown, { q }: { q: string }) => {
    const wanted = new Set([...q.matchAll(/repo:(\S+)/g)].map((m) => m[1]));
    const since = Date.parse(/created:>(\S+)/.exec(q)![1]!);
    const hits = all.filter(
      ({ repo, created }) =>
        created > since && created <= Date.now() && wanted.has(repo),
    );
    return {
      total_count: hits.length,
      items: hits.slice(0, 100).map((h) => h.item),
    };
  });

  const vettedOn = new Map<string, number[]>();
  const shownAt = new Map<string, number>();
  let cursors: Record<string, string> = {};
  const history: Array<Record<string, string>> = [];

  for (let day = 0; day < RUNS; day++) {
    vi.setSystemTime(START + day * DAY);
    const discovery = new IssueDiscovery(
      "token",
      ScoutPreferencesSchema.parse({}) as ScoutPreferences,
      {
        getReposWithMergedPRs: () => [],
        getReposWithOpenPRs: () => [],
        getStarredRepos: () => repos,
        getProjectCategories: () => [],
        getRepoScore: () => null,
        getSLMTriageConfig: () => null,
      } satisfies ScoutStateReader,
    );
    (discovery as unknown as { vetter: unknown }).vetter = {
      // Every third issue turns out to be claimed.
      vetIssuesParallel: async (urls: string[], max: number) => {
        const candidates: IssueCandidate[] = [];
        const settledUrls: string[] = [];
        let viable = 0;
        for (const url of urls.slice(0, max * 2)) {
          if (viable >= max) break;
          vettedOn.set(url, [...(vettedOn.get(url) ?? []), day]);
          settledUrls.push(url);
          const [, repo, n] = /github.com\/(.+)\/issues\/(\d+)/.exec(url)!;
          const skip = Number(n) % 3 === 0;
          if (!skip) viable++;
          candidates.push({
            issue: { url, repo, number: Number(n), labels: [] },
            recommendation: skip ? "skip" : "approve",
            searchPriority: "starred",
            viabilityScore: 80,
          } as unknown as IssueCandidate);
        }
        return {
          candidates,
          allFailed: false,
          rateLimitHit: false,
          settledUrls,
        };
      },
    };
    const skippedUrls = new Set(
      [...shownAt]
        .filter(([, at]) => Date.now() - at < HIDDEN_DAYS * DAY)
        .map(([url]) => url),
    );
    const { candidates } = await discovery
      .searchIssues({
        maxResults,
        strategies: ["starred"],
        skippedUrls,
        starredSweep: { cursors },
      })
      .catch(() => ({ candidates: [] as IssueCandidate[] }));
    for (const c of candidates) shownAt.set(c.issue.url, Date.now());
    cursors = discovery.starredSweepCursors!;
    history.push(cursors);
  }
  return { vettedOn, history };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("starred sweep over 60 daily runs", () => {
  it.each([
    { name: "1 issue a day", busy: 1, perDay: 1, max: 10 },
    { name: "4 issues a day", busy: 1, perDay: 4, max: 10 },
    { name: "30 issues a day", busy: 1, perDay: 30, max: 10 },
    { name: "more busy repos than vets", busy: 12, perDay: 4, max: 3 },
  ])("$name: no repeats, cursors move, quiet repo is read", async (c) => {
    const busyRepos = Array.from({ length: c.busy }, (_, i) => `star/busy${i}`);
    const { vettedOn, history } = await simulate(busyRepos, c.perDay, c.max);

    const repeated = [...vettedOn].filter(([, days]) => days.length > 1);
    expect(repeated).toEqual([]);

    // Every quiet issue is vetted on the first run after it was filed.
    for (let i = 0; i < RUNS / 5; i++) {
      const url = `https://github.com/star/quiet/issues/${i + 1}`;
      expect(vettedOn.get(url), url).toEqual([i * 5 + 1]);
    }

    for (const repo of busyRepos) {
      const at = history.map((cursors) => Date.parse(cursors[repo]!));
      expect(at).toEqual([...at].sort((a, b) => a - b));
      // Never further back than the first-sweep lookback.
      at.forEach((cursor, day) =>
        expect(cursor).toBeGreaterThanOrEqual(START + (day - 30) * DAY),
      );
      // Still being vetted in the last ten days of the simulation.
      const recent = [...vettedOn].filter(
        ([url, days]) => url.includes(`/${repo}/`) && days[0]! >= RUNS - 10,
      );
      expect(recent.length, repo).toBeGreaterThan(0);
    }
  });
});
