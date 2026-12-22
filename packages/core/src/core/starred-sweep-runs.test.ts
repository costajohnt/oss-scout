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
/** Runs before this one still feel the first sweep. */
const STEADY = 30;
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

interface Scenario {
  busy: number;
  perDay: number;
  /** Quiet repos, each with a new issue every 20 days. */
  quiet: number;
  max: number;
}

/** One sweep a day for RUNS days, with the vets, cursors and queries of each. */
async function simulate({ busy, perDay, quiet, max: maxResults }: Scenario) {
  const busyRepos = Array.from({ length: busy }, (_, i) => `star/busy${i}`);
  const quietRepos = Array.from({ length: quiet }, (_, i) => `star/quiet${i}`);
  // Spread the busy repos over the batches: the worst case for overflow.
  const step = Math.ceil(quiet / busy);
  const repos = busyRepos.flatMap((repo, i) => [
    repo,
    ...quietRepos.slice(i * step, (i + 1) * step),
  ]);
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
  const quietDue = new Map<string, number>();
  quietRepos.forEach((repo, r) => {
    for (let n = 0; n < RUNS / 20; n++) {
      const day = n * 20 + (r % 20);
      if (day + 1 >= RUNS) continue;
      const filed = issue(repo, n + 1, START + (day + 0.25) * DAY);
      issues.push(filed);
      quietDue.set(filed.html_url, day + 1);
    }
  });

  const all = issues.map((item) => ({
    item,
    repo: item.repository_url.split("/repos/")[1]!,
    created: Date.parse(String(item.created_at)),
  }));
  const byRepo = new Map(repos.map((repo) => [repo, [] as typeof all]));
  for (const entry of all) byRepo.get(entry.repo)!.push(entry);
  const createdAt = new Map(all.map((i) => [i.item.html_url, i.created]));

  search.mockReset();
  search.mockImplementation(async (_octokit: unknown, { q }: { q: string }) => {
    const since = Date.parse(/created:>(\S+)/.exec(q)![1]!);
    const hits = [...q.matchAll(/repo:(\S+)/g)]
      .flatMap((m) => byRepo.get(m[1]!)!)
      .filter(({ created }) => created > since && created <= Date.now())
      .sort((a, b) => b.created - a.created);
    return {
      total_count: hits.length,
      items: hits.slice(0, 100).map((h) => h.item),
    };
  });

  const vettedOn = new Map<string, number[]>();
  const shownAt = new Map<string, number>();
  let cursors: Record<string, string> = {};
  const history: Array<Record<string, string>> = [];
  const queries: number[] = [];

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
    queries.push(search.mock.calls.length - queries.reduce((a, b) => a + b, 0));
  }
  // Age in days of each busy-repo issue when it was vetted, once settled in.
  const ages = [...vettedOn]
    .filter(([url]) => url.includes("/busy"))
    .flatMap(([url, days]) =>
      days
        .filter((day) => day >= STEADY)
        .map((day) => START / DAY + day - createdAt.get(url)! / DAY),
    )
    .sort((a, b) => a - b);
  return {
    vettedOn,
    history,
    busyRepos,
    quietDue,
    medianAge: ages[Math.floor(ages.length / 2)]!,
    steadyQueries: Math.max(...queries.slice(STEADY)),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("starred sweep over 60 daily runs", { timeout: 30_000 }, () => {
  it.each([
    {
      name: "1 issue a day",
      busy: 1,
      perDay: 1,
      quiet: 1,
      max: 10,
      queries: 1,
    },
    {
      name: "4 issues a day",
      busy: 1,
      perDay: 4,
      quiet: 1,
      max: 10,
      queries: 1,
    },
    {
      name: "30 issues a day",
      busy: 1,
      perDay: 30,
      quiet: 4,
      max: 10,
      queries: 1,
    },
    {
      name: "more busy repos than vets",
      busy: 12,
      perDay: 4,
      quiet: 1,
      max: 3,
      queries: 3,
    },
    {
      name: "50 stars, 10 busy",
      busy: 10,
      perDay: 15,
      quiet: 40,
      max: 10,
      queries: 10,
    },
    {
      name: "200 stars, 40 busy",
      busy: 40,
      perDay: 5,
      quiet: 160,
      max: 10,
      queries: 40,
    },
  ])("$name: fresh issues, no repeats, quiet repos read", async (c) => {
    const { vettedOn, history, busyRepos, quietDue, ...steady } =
      await simulate(c);

    const repeated = [...vettedOn].filter(([, days]) => days.length > 1);
    expect(repeated).toEqual([]);

    // Every quiet issue is vetted on the first run after it was filed, or the
    // one after that when there are far more repos waiting than vets.
    for (const [url, day] of quietDue) {
      const late = vettedOn.get(url)![0]! - day;
      expect(late, url).toBeLessThanOrEqual(c.busy === 40 ? 1 : 0);
    }

    expect(steady.medianAge).toBeLessThan(1.5);
    // One query per five repos: no batch overflows once settled in.
    expect(steady.steadyQueries).toBeLessThanOrEqual(c.queries);

    for (const repo of busyRepos) {
      const at = history.map((cursors) => Date.parse(cursors[repo]!));
      expect(at).toEqual([...at].sort((a, b) => a - b));
      at.forEach((cursor, day) =>
        expect(cursor).toBeGreaterThanOrEqual(START + (day - 7) * DAY),
      );
      // Still being vetted in the last ten days of the simulation.
      const recent = [...vettedOn].filter(
        ([url, days]) => url.includes(`/${repo}/`) && days[0]! >= RUNS - 10,
      );
      expect(recent.length, repo).toBeGreaterThan(0);
    }
  });
});
