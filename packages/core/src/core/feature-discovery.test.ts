import { describe, it, expect, vi, beforeEach } from "vitest";
import type { RepoScore } from "./schemas.js";
import {
  resolveAnchorRepos,
  ANCHOR_THRESHOLD,
  classifyHorizon,
  splitByHorizon,
  discoverFeatures,
  discoverFeaturesBroad,
  detectWontfixNoContributor,
  buildBroadFeatureSearchQuery,
  buildBroadFeatureSearchQueries,
  WONTFIX_MIN_AGE_DAYS,
  type FeatureCandidate,
} from "./feature-discovery.js";
import { resolveErrorCode } from "./errors.js";
import { _clearRoadmapCacheForTests } from "./roadmap.js";

// Broad mode routes through cachedSearchIssues (#121); stub its singletons
// so tests never touch the real ~/.oss-scout cache or budget pacing.
vi.mock("./http-cache.js", () => ({
  versionedCacheKey: (key: string) => key,
  getHttpCache: vi.fn(() => ({
    getIfFresh: vi.fn(() => null),
    set: vi.fn(),
  })),
  // Pass-through: probeRepoFile routes getContent through cachedRequest, so
  // rate-limit/404 errors from the octokit mocks must still reach it unchanged.
  cachedRequest: async (
    _cache: unknown,
    _url: string,
    fetcher: (headers: Record<string, string>) => Promise<{ data: unknown }>,
  ) => (await fetcher({})).data,
  cachedTimeBased: async (
    _cache: unknown,
    _key: string,
    _ttl: number,
    fetcher: () => Promise<unknown>,
  ) => fetcher(),
}));
vi.mock("./search-budget.js", () => ({
  getSearchBudgetTracker: vi.fn(() => ({
    waitForBudget: vi.fn().mockResolvedValue(undefined),
    recordCall: vi.fn(),
  })),
}));

const mkScore = (repo: string, mergedPRCount: number): RepoScore => ({
  repo,
  score: 5,
  mergedPRCount,
  closedWithoutMergeCount: 0,
  avgResponseDays: null,
  lastEvaluatedAt: "2026-05-08T00:00:00Z",
  signals: {
    hasActiveMaintainers: true,
    isResponsive: true,
    hasHostileComments: false,
  },
});

const mkScores = (
  ...entries: Array<[string, number]>
): Record<string, RepoScore> =>
  Object.fromEntries(
    entries.map(([repo, count]) => [repo, mkScore(repo, count)]),
  );

interface ListedIssue {
  html_url: string;
  title: string;
  labels: Array<{ name: string }>;
  comments?: number;
  reactions?: { total_count: number };
  milestone?: { number: number } | null;
  created_at?: string;
  number?: number;
}

/**
 * A graphql mock that answers the aliased batch query repo by repo. An Error
 * becomes a GraphQL error of that type on the repo's alias. `repoFields` adds
 * fields next to a repo's issues.
 */
const listBy = (
  answer: (repo: string) => ListedIssue[] | Error,
  repoFields: (repo: string) => object = () => ({}),
) =>
  vi.fn(async (_query: string, vars: Record<string, string>) => {
    const data: Record<string, unknown> = {};
    const errors: object[] = [];
    for (let r = 0; vars[`o${r}`] !== undefined; r++) {
      const repo = `${vars[`o${r}`]}/${vars[`n${r}`]}`;
      const issues = answer(repo);
      if (issues instanceof Error) {
        data[`r${r}`] = null;
        errors.push({ type: issues.message, path: [`r${r}`] });
        continue;
      }
      data[`r${r}`] = {
        ...repoFields(repo),
        issues: {
          nodes: issues.map((i) => ({
            number: i.number ?? 1,
            url: i.html_url,
            title: i.title,
            createdAt: i.created_at ?? "",
            milestone: i.milestone ?? null,
            comments: { totalCount: i.comments ?? 0 },
            reactions: { totalCount: i.reactions?.total_count ?? 0 },
            labels: { nodes: i.labels },
          })),
        },
      };
    }
    if (errors.length > 0) {
      throw Object.assign(new Error("GraphQL error"), { data, errors });
    }
    return data;
  });
const listing = (issues: ListedIssue[]) => listBy(() => issues);

describe("resolveAnchorRepos", () => {
  it("returns empty array when no scores meet threshold", () => {
    const out = resolveAnchorRepos(mkScores(["a/b", 1], ["c/d", 2]));
    expect(out).toEqual([]);
  });
  it("filters by ANCHOR_THRESHOLD (3)", () => {
    expect(ANCHOR_THRESHOLD).toBe(3);
    const out = resolveAnchorRepos(
      mkScores(["a/b", 2], ["c/d", 3], ["e/f", 5]),
    );
    expect(out).toEqual(["e/f", "c/d"]);
  });
  it("sorts by mergedPRCount desc", () => {
    const out = resolveAnchorRepos(
      mkScores(["a/b", 4], ["c/d", 10], ["e/f", 7]),
    );
    expect(out).toEqual(["c/d", "e/f", "a/b"]);
  });
  it("honors an explicit threshold override", () => {
    const out = resolveAnchorRepos(
      mkScores(["a/b", 3], ["c/d", 5], ["e/f", 8]),
      5,
    );
    expect(out).toEqual(["e/f", "c/d"]);
  });
  it("defaults to ANCHOR_THRESHOLD when threshold is undefined", () => {
    const out = resolveAnchorRepos(mkScores(["a/b", 2], ["c/d", 3]), undefined);
    expect(out).toEqual(["c/d"]);
  });
});

describe("detectWontfixNoContributor", () => {
  const NOW = new Date("2026-05-09T00:00:00Z");
  const oldCreated = new Date(
    NOW.getTime() - (WONTFIX_MIN_AGE_DAYS + 5) * 86400000,
  ).toISOString();
  const recentCreated = new Date(NOW.getTime() - 10 * 86400000).toISOString();

  it("returns true with help-wanted label and old enough age", () => {
    expect(
      detectWontfixNoContributor({
        labels: ["help wanted"],
        createdAt: oldCreated,
        now: NOW,
      }),
    ).toBe(true);
  });
  it("returns false when no qualifying label is present", () => {
    expect(
      detectWontfixNoContributor({
        labels: ["enhancement"],
        createdAt: oldCreated,
        now: NOW,
      }),
    ).toBe(false);
  });
  it("returns false for an issue younger than 60 days", () => {
    expect(
      detectWontfixNoContributor({
        labels: ["help wanted"],
        createdAt: recentCreated,
        now: NOW,
      }),
    ).toBe(false);
  });
  it("matches case-insensitively", () => {
    expect(
      detectWontfixNoContributor({
        labels: ["Help Wanted"],
        createdAt: oldCreated,
        now: NOW,
      }),
    ).toBe(true);
  });
  it("recognises contributions-welcome, up-for-grabs, bounty, pinned, unmaintained", () => {
    for (const label of [
      "contributions welcome",
      "up-for-grabs",
      "bounty",
      "pinned",
      "unmaintained",
    ]) {
      expect(
        detectWontfixNoContributor({
          labels: [label],
          createdAt: oldCreated,
          now: NOW,
        }),
      ).toBe(true);
    }
  });
  it("returns false on unparseable createdAt", () => {
    expect(
      detectWontfixNoContributor({
        labels: ["help wanted"],
        createdAt: "not-a-date",
        now: NOW,
      }),
    ).toBe(false);
  });
  it("respects custom minAgeDays override", () => {
    expect(
      detectWontfixNoContributor({
        labels: ["help wanted"],
        createdAt: recentCreated,
        now: NOW,
        minAgeDays: 5,
      }),
    ).toBe(true);
  });
});

describe("classifyHorizon", () => {
  it("returns bigger-bet when issue has a milestone", () => {
    expect(classifyHorizon({ hasMilestone: true, labels: [] })).toBe(
      "bigger-bet",
    );
  });
  it("returns bigger-bet for roadmap label", () => {
    expect(classifyHorizon({ hasMilestone: false, labels: ["roadmap"] })).toBe(
      "bigger-bet",
    );
  });
  it("returns bigger-bet for accepted-rfc label", () => {
    expect(
      classifyHorizon({ hasMilestone: false, labels: ["accepted-rfc"] }),
    ).toBe("bigger-bet");
  });
  it("returns bigger-bet for proposal label", () => {
    expect(classifyHorizon({ hasMilestone: false, labels: ["proposal"] })).toBe(
      "bigger-bet",
    );
  });
  it("returns quick-win for plain enhancement label", () => {
    expect(
      classifyHorizon({ hasMilestone: false, labels: ["enhancement"] }),
    ).toBe("quick-win");
  });
  it("returns quick-win when no signals fire", () => {
    expect(classifyHorizon({ hasMilestone: false, labels: [] })).toBe(
      "quick-win",
    );
  });
  it("is case-insensitive on label matching", () => {
    expect(classifyHorizon({ hasMilestone: false, labels: ["Roadmap"] })).toBe(
      "bigger-bet",
    );
  });
  it("returns bigger-bet when isOnRoadmap is true even without milestone or label", () => {
    expect(
      classifyHorizon({
        hasMilestone: false,
        labels: ["enhancement"],
        isOnRoadmap: true,
      }),
    ).toBe("bigger-bet");
  });
});

const mkCand = (
  url: string,
  score: number,
  horizon: "quick-win" | "bigger-bet",
): FeatureCandidate =>
  ({
    issue: {
      url,
      repo: "x/y",
      number: 1,
      title: url,
      labels: [],
      updatedAt: "2026-05-08",
    },
    vettingResult: {} as never,
    projectHealth: {} as never,
    antiLLMPolicy: {} as never,
    slmTriage: null,
    recommendation: "approve",
    reasonsToApprove: [],
    reasonsToSkip: [],
    viabilityScore: score,
    searchPriority: "merged_pr",
    horizon,
  }) as never;

describe("splitByHorizon 60/40 split", () => {
  const quickWinPool = [
    mkCand("q1", 90, "quick-win"),
    mkCand("q2", 88, "quick-win"),
    mkCand("q3", 85, "quick-win"),
    mkCand("q4", 82, "quick-win"),
    mkCand("q5", 80, "quick-win"),
    mkCand("q6", 78, "quick-win"),
    mkCand("q7", 75, "quick-win"),
    mkCand("q8", 72, "quick-win"),
  ];
  const biggerBetPool = [
    mkCand("b1", 95, "bigger-bet"),
    mkCand("b2", 92, "bigger-bet"),
    mkCand("b3", 88, "bigger-bet"),
    mkCand("b4", 85, "bigger-bet"),
    mkCand("b5", 80, "bigger-bet"),
  ];

  it("clamps out-of-range ratios so the result never exceeds count (#312)", () => {
    const over = splitByHorizon([...quickWinPool, ...biggerBetPool], 10, 1.5);
    expect(over.quickWins.length + over.biggerBets.length).toBeLessThanOrEqual(
      10,
    );
    // ratio 1.5 clamps to 1: all-quick allocation.
    expect(over.quickWins).toHaveLength(8);
    expect(over.biggerBets).toHaveLength(2);

    const under = splitByHorizon([...quickWinPool, ...biggerBetPool], 10, -1);
    expect(
      under.quickWins.length + under.biggerBets.length,
    ).toBeLessThanOrEqual(10);
  });

  it("returns 6 quick + 4 bigger when count=10 and both abundant", () => {
    const out = splitByHorizon([...quickWinPool, ...biggerBetPool], 10);
    expect(out.quickWins).toHaveLength(6);
    expect(out.biggerBets).toHaveLength(4);
  });
  it("returns 3 quick + 2 bigger when count=5", () => {
    const out = splitByHorizon([...quickWinPool, ...biggerBetPool], 5);
    expect(out.quickWins).toHaveLength(3);
    expect(out.biggerBets).toHaveLength(2);
  });
  it("redirects deficit to other bucket when one is short", () => {
    const out = splitByHorizon(
      [...quickWinPool, biggerBetPool[0], biggerBetPool[1]],
      10,
    );
    // target 6+4, but only 2 bigger bets exist → fill quick to 8.
    expect(out.quickWins).toHaveLength(8);
    expect(out.biggerBets).toHaveLength(2);
  });
  it("returns all of one bucket when other is empty", () => {
    const out = splitByHorizon([...quickWinPool], 10);
    expect(out.quickWins).toHaveLength(8);
    expect(out.biggerBets).toHaveLength(0);
  });
  it("sorts each bucket by score desc", () => {
    const out = splitByHorizon([...quickWinPool, ...biggerBetPool], 10);
    expect(out.quickWins.map((c) => c.viabilityScore)).toEqual([
      90, 88, 85, 82, 80, 78,
    ]);
    expect(out.biggerBets.map((c) => c.viabilityScore)).toEqual([
      95, 92, 88, 85,
    ]);
  });
  it("honors an explicit ratio override (0.5 = 5+5 at count 10)", () => {
    const out = splitByHorizon([...quickWinPool, ...biggerBetPool], 10, 0.5);
    expect(out.quickWins).toHaveLength(5);
    expect(out.biggerBets).toHaveLength(5);
  });
  it("ratio 1.0 puts all into quick wins", () => {
    const out = splitByHorizon([...quickWinPool, ...biggerBetPool], 5, 1);
    expect(out.quickWins).toHaveLength(5);
    expect(out.biggerBets).toHaveLength(0);
  });
  it("ratio 0 puts all into bigger bets when both available", () => {
    const out = splitByHorizon([...quickWinPool, ...biggerBetPool], 4, 0);
    expect(out.quickWins).toHaveLength(0);
    expect(out.biggerBets).toHaveLength(4);
  });
});

describe("discoverFeatures orchestrator", () => {
  beforeEach(() => {
    _clearRoadmapCacheForTests();
  });

  it("returns no-anchors message when repoScores has no qualifying repos", async () => {
    const octokit = { graphql: vi.fn() } as never;
    const vetter = { vetIssue: vi.fn() } as never;
    const result = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 1]),
      count: 10,
    });
    expect(result.anchorRepos).toEqual([]);
    expect(result.quickWins).toEqual([]);
    expect(result.biggerBets).toEqual([]);
    expect(result.message).toContain("No anchor repos yet");
    expect(octokit.graphql).not.toHaveBeenCalled();
  });

  it("filters anchors against excludeRepos/excludeOrgs/aiPolicyBlocklist (#307)", async () => {
    const octokit = {
      graphql: listing([]),
    } as never;
    const vetter = { vetIssue: vi.fn() } as never;
    const result = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(
        ["Excluded/Repo", 5],
        ["blocked/llm", 5],
        ["badorg/thing", 5],
        ["good/repo", 5],
      ),
      count: 10,
      excludeRepos: ["excluded/repo"],
      excludeOrgs: ["badorg"],
      aiPolicyBlocklist: ["blocked/llm"],
    });
    expect(result.anchorRepos).toEqual(["good/repo"]);
    // Only the surviving anchor was queried.
    const calls = (octokit.graphql as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: [string, { owner: string; name: string }]) => c[1],
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ o0: "good", n0: "repo" });
  });

  it("returns no-results message when anchors exist but no feature issues found", async () => {
    const octokit = {
      graphql: listing([]),
    } as never;
    const vetter = { vetIssue: vi.fn() } as never;
    const result = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 4]),
      count: 10,
    });
    expect(result.anchorRepos).toEqual(["a/b"]);
    expect(result.quickWins).toEqual([]);
    expect(result.biggerBets).toEqual([]);
    expect(result.message).toContain("No open feature opportunities");
  });

  it("classifies, vets, and splits issues into horizons", async () => {
    const octokit = {
      graphql: listing([
        {
          html_url: "https://github.com/a/b/issues/1",
          title: "small enhancement",
          labels: [{ name: "enhancement" }],
          updated_at: "2026-05-01",
          comments: 2,
          reactions: { total_count: 4 },
          milestone: null,
          pull_request: undefined,
          assignee: null,
        },
        {
          html_url: "https://github.com/a/b/issues/2",
          title: "big proposal",
          labels: [{ name: "proposal" }],
          updated_at: "2026-05-01",
          comments: 30,
          reactions: { total_count: 50 },
          milestone: { number: 1 },
          pull_request: undefined,
          assignee: null,
        },
      ]),
    } as never;
    const vetter = {
      vetIssue: vi.fn().mockImplementation(async (url: string) => ({
        issue: {
          url,
          repo: "a/b",
          number: 1,
          title: "t",
          labels: [],
          updatedAt: "2026-05-01",
        },
        vettingResult: { passedAllChecks: true, checks: {}, notes: [] },
        projectHealth: {},
        antiLLMPolicy: {
          matched: false,
          matchedKeywords: [],
          sourceFile: null,
        },
        slmTriage: null,
        recommendation: "approve",
        reasonsToApprove: [],
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "merged_pr",
      })),
    } as never;
    const result = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 4]),
      count: 10,
    });
    expect(result.anchorRepos).toEqual(["a/b"]);
    expect(result.quickWins).toHaveLength(1);
    expect(result.biggerBets).toHaveLength(1);
    expect(result.quickWins[0].horizon).toBe("quick-win");
    expect(result.biggerBets[0].horizon).toBe("bigger-bet");
    expect(result.message).toBeNull();
    expect(vetter.vetIssue).toHaveBeenCalledWith(
      "https://github.com/a/b/issues/1",
      {
        featureSignals: {
          reactions: 4,
          comments: 2,
          hasMilestone: false,
          wontfixNoContributor: false,
          onRoadmap: false,
        },
      },
    );
    expect(vetter.vetIssue).toHaveBeenCalledWith(
      "https://github.com/a/b/issues/2",
      {
        featureSignals: {
          reactions: 50,
          comments: 30,
          hasMilestone: true,
          wontfixNoContributor: false,
          onRoadmap: false,
        },
      },
    );
  });

  it("drops anchor candidates below minStars and keeps unknown-star ones", async () => {
    const octokit = {
      graphql: listBy((repo) => [
        {
          html_url: `https://github.com/${repo}/issues/1`,
          title: "enhancement",
          labels: [{ name: "enhancement" }],
        },
      ]),
    } as never;
    const health: Record<string, object> = {
      small: { stargazersCount: 80 },
      big: { stargazersCount: 500 },
      unknown: { checkFailed: true },
    };
    const vetter = {
      vetIssue: vi.fn().mockImplementation(async (url: string) => ({
        issue: { url, repo: "x/y", number: 1, title: "t", labels: [] },
        projectHealth: health[new URL(url).pathname.split("/")[1]!],
        recommendation: "approve",
        reasonsToApprove: [],
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "merged_pr",
      })),
    } as never;
    const result = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["small/r", 6], ["big/r", 5], ["unknown/r", 4]),
      count: 10,
      minStars: 100,
    });
    expect(result.anchorRepos).toEqual(["small/r", "big/r", "unknown/r"]);
    expect(result.quickWins.map((c) => c.issue.url).sort()).toEqual([
      "https://github.com/big/r/issues/1",
      "https://github.com/unknown/r/issues/1",
    ]);
  });

  it("honors anchorThreshold and splitRatio overrides", async () => {
    // Build issues so quick-win and bigger-bet candidates both exist.
    const octokit = {
      graphql: listing([
        {
          html_url: "https://github.com/a/b/issues/1",
          title: "qw",
          labels: [{ name: "enhancement" }],
          comments: 1,
          reactions: { total_count: 1 },
          milestone: null,
          pull_request: undefined,
          assignee: null,
        },
        {
          html_url: "https://github.com/a/b/issues/2",
          title: "bb",
          labels: [{ name: "proposal" }],
          comments: 1,
          reactions: { total_count: 1 },
          milestone: { number: 1 },
          pull_request: undefined,
          assignee: null,
        },
      ]),
    } as never;
    const vetter = {
      vetIssue: vi.fn().mockImplementation(async (url: string) => ({
        issue: {
          url,
          repo: "a/b",
          number: 1,
          title: "t",
          labels: [],
          updatedAt: "2026-05-01",
        },
        vettingResult: { passedAllChecks: true, checks: {}, notes: [] },
        projectHealth: {},
        antiLLMPolicy: {
          matched: false,
          matchedKeywords: [],
          sourceFile: null,
        },
        slmTriage: null,
        recommendation: "approve",
        reasonsToApprove: [],
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "merged_pr",
      })),
    } as never;

    // anchorThreshold 10 → "a/b" (mergedPRCount 4) is below threshold; no anchors.
    const tightened = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 4]),
      count: 10,
      anchorThreshold: 10,
    });
    expect(tightened.anchorRepos).toEqual([]);
    expect(tightened.message).toContain("No anchor repos yet");

    // anchorThreshold 1 enables the anchor; splitRatio 0.5 → 1 quick + 1 bigger
    // (rounding behavior with count=2 and one of each candidate).
    vi.mocked(octokit.graphql).mockClear();
    vi.mocked(vetter.vetIssue).mockClear();
    const split = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 4]),
      count: 2,
      anchorThreshold: 1,
      splitRatio: 0.5,
    });
    expect(split.anchorRepos).toEqual(["a/b"]);
    expect(split.quickWins).toHaveLength(1);
    expect(split.biggerBets).toHaveLength(1);
  });

  it("forwards wontfixNoContributor signal to the vetter when label + age qualify", async () => {
    const oldCreated = new Date(
      Date.now() - (WONTFIX_MIN_AGE_DAYS + 30) * 86400000,
    ).toISOString();
    const octokit = {
      graphql: listing([
        {
          html_url: "https://github.com/a/b/issues/9",
          title: "long-open feature ask",
          labels: [{ name: "enhancement" }, { name: "help wanted" }],
          comments: 1,
          reactions: { total_count: 1 },
          milestone: null,
          pull_request: undefined,
          assignee: null,
          created_at: oldCreated,
        },
      ]),
    } as never;
    const vetter = {
      vetIssue: vi.fn().mockImplementation(async (url: string) => ({
        issue: {
          url,
          repo: "a/b",
          number: 9,
          title: "t",
          labels: [],
          updatedAt: "2026-05-01",
        },
        vettingResult: { passedAllChecks: true, checks: {}, notes: [] },
        projectHealth: {},
        antiLLMPolicy: {
          matched: false,
          matchedKeywords: [],
          sourceFile: null,
        },
        slmTriage: null,
        recommendation: "approve",
        reasonsToApprove: [],
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "merged_pr",
      })),
    } as never;
    await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 4]),
      count: 5,
    });
    expect(vetter.vetIssue).toHaveBeenCalledWith(
      "https://github.com/a/b/issues/9",
      {
        featureSignals: {
          reactions: 1,
          comments: 1,
          hasMilestone: false,
          wontfixNoContributor: true,
          onRoadmap: false,
        },
      },
    );
  });

  it("forwards onRoadmap signal when an issue number appears in ROADMAP.md", async () => {
    const md = "Roadmap:\n- ship #7 soon\n";
    const octokit = {
      graphql: listing([
        {
          html_url: "https://github.com/a/b/issues/7",
          title: "roadmap-listed feature",
          labels: [{ name: "enhancement" }],
          comments: 1,
          reactions: { total_count: 1 },
          milestone: null,
          pull_request: undefined,
          assignee: null,
          created_at: "2026-04-01",
          number: 7,
        },
        {
          html_url: "https://github.com/a/b/issues/8",
          title: "off-roadmap feature",
          labels: [{ name: "enhancement" }],
          comments: 1,
          reactions: { total_count: 1 },
          milestone: null,
          pull_request: undefined,
          assignee: null,
          created_at: "2026-04-01",
          number: 8,
        },
      ]),
      repos: {
        getContent: vi.fn().mockImplementation(async ({ path }) => {
          if (path === "ROADMAP.md") {
            return {
              data: { content: Buffer.from(md, "utf-8").toString("base64") },
            };
          }
          throw Object.assign(new Error("nope"), { status: 404 });
        }),
      },
    } as never;
    const vetter = {
      vetIssue: vi.fn().mockImplementation(async (url: string) => ({
        issue: {
          url,
          repo: "a/b",
          number: 1,
          title: "t",
          labels: [],
          updatedAt: "2026-05-01",
        },
        vettingResult: { passedAllChecks: true, checks: {}, notes: [] },
        projectHealth: {},
        antiLLMPolicy: {
          matched: false,
          matchedKeywords: [],
          sourceFile: null,
        },
        slmTriage: null,
        recommendation: "approve",
        reasonsToApprove: [],
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "merged_pr",
      })),
    } as never;
    const result = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 4]),
      count: 5,
    });
    const calls = vi.mocked(vetter.vetIssue).mock.calls;
    const onRoadmap7 = calls.find(
      (c) => c[0] === "https://github.com/a/b/issues/7",
    )?.[1]?.featureSignals?.onRoadmap;
    const onRoadmap8 = calls.find(
      (c) => c[0] === "https://github.com/a/b/issues/8",
    )?.[1]?.featureSignals?.onRoadmap;
    expect(onRoadmap7).toBe(true);
    expect(onRoadmap8).toBe(false);

    // Horizon classification: roadmap-listed issue forces bigger-bet, off-roadmap stays quick-win.
    const all = [...result.quickWins, ...result.biggerBets];
    const cand7 = all.find(
      (c) => c.issue.url === "https://github.com/a/b/issues/7",
    );
    const cand8 = all.find(
      (c) => c.issue.url === "https://github.com/a/b/issues/8",
    );
    expect(cand7?.horizon).toBe("bigger-bet");
    expect(cand8?.horizon).toBe("quick-win");
  });

  it("does not throw when roadmap fetch returns 404 — issue stays quick-win without other signals", async () => {
    const octokit = {
      graphql: listing([
        {
          html_url: "https://github.com/a/b/issues/100",
          title: "feature with no roadmap",
          labels: [{ name: "enhancement" }],
          comments: 1,
          reactions: { total_count: 1 },
          milestone: null,
          pull_request: undefined,
          assignee: null,
          created_at: "2026-04-01",
          number: 100,
        },
      ]),
      repos: {
        getContent: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error("nf"), { status: 404 })),
      },
    } as never;
    const vetter = {
      vetIssue: vi.fn().mockImplementation(async (url: string) => ({
        issue: {
          url,
          repo: "a/b",
          number: 100,
          title: "t",
          labels: [],
          updatedAt: "2026-05-01",
        },
        vettingResult: { passedAllChecks: true, checks: {}, notes: [] },
        projectHealth: {},
        antiLLMPolicy: {
          matched: false,
          matchedKeywords: [],
          sourceFile: null,
        },
        slmTriage: null,
        recommendation: "approve",
        reasonsToApprove: [],
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "merged_pr",
      })),
    } as never;
    const result = await discoverFeatures({
      octokit,
      vetter,
      repoScores: mkScores(["a/b", 4]),
      count: 5,
    });
    const all = [...result.quickWins, ...result.biggerBets];
    expect(all).toHaveLength(1);
    expect(all[0].horizon).toBe("quick-win");
  });

  it("propagates 401 from roadmap fetch", async () => {
    const auth401 = Object.assign(new Error("unauth"), { status: 401 });
    const octokit = {
      graphql: listing([
        {
          html_url: "https://github.com/a/b/issues/1",
          title: "t",
          labels: [{ name: "enhancement" }],
        },
      ]),
      repos: {
        getContent: vi.fn().mockRejectedValue(auth401),
      },
    } as never;
    const vetter = { vetIssue: vi.fn() } as never;
    await expect(
      discoverFeatures({
        octokit,
        vetter,
        repoScores: mkScores(["a/b", 4]),
        count: 5,
      }),
    ).rejects.toThrow();
  });

  it("propagates auth and rate-limit errors", async () => {
    const error = Object.assign(new Error("401"), { status: 401 });
    const octokit = {
      graphql: vi.fn().mockRejectedValue(error),
    } as never;
    const vetter = { vetIssue: vi.fn() } as never;
    await expect(
      discoverFeatures({
        octokit,
        vetter,
        repoScores: mkScores(["a/b", 4]),
        count: 10,
      }),
    ).rejects.toThrow();
  });
});

describe("buildBroadFeatureSearchQuery", () => {
  it("emits the base feature-label clause and excludes overlap labels", () => {
    const q = buildBroadFeatureSearchQuery({});
    expect(q).toContain("is:issue");
    expect(q).toContain("is:open");
    expect(q).toContain("no:assignee");
    // Comma-joined single qualifier: the parenthesized OR-group form
    // returned 0 results live, the comma form is the real any-of.
    expect(q).toContain(
      'label:"enhancement","feature","feature-request","proposal","roadmap","accepted-rfc"',
    );
    expect(q).not.toContain(" OR ");
    expect(q).toContain('-label:"good first issue"');
    expect(q).toContain('-label:"bug"');
    expect(q).toContain('-label:"documentation"');
  });

  it("fans out one query per language instead of an over-limit OR clause (#121)", () => {
    const queries = buildBroadFeatureSearchQueries({
      languages: ["typescript", "python"],
    });
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain('language:"typescript"');
    expect(queries[0]).not.toContain('language:"python"');
    expect(queries[1]).toContain('language:"python"');
    // No query uses an OR-group at all (labels are one comma-joined qualifier)
    for (const q of queries) {
      expect(q).not.toContain(" OR ");
    }
  });

  it("ignores 'any' language preference", () => {
    const queries = buildBroadFeatureSearchQueries({ languages: ["any"] });
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("language:");
  });

  it("includes -repo and -user clauses for excluded repos and orgs", () => {
    const q = buildBroadFeatureSearchQuery({
      excludeRepos: ["evil/repo", "bad/code"],
      excludeOrgs: ["spam-org"],
    });
    expect(q).toContain("-repo:evil/repo");
    expect(q).toContain("-repo:bad/code");
    expect(q).toContain("-user:spam-org");
  });
});

describe("discoverFeaturesBroad", () => {
  function makeVetter() {
    return {
      vetIssue: vi.fn().mockImplementation(async (url: string) => ({
        issue: {
          url,
          repo: "x/y",
          number: 1,
          title: "t",
          labels: [],
          updatedAt: "2026-05-01",
        },
        vettingResult: { passedAllChecks: true, checks: {}, notes: [] },
        projectHealth: {},
        antiLLMPolicy: {
          matched: false,
          matchedKeywords: [],
          sourceFile: null,
        },
        slmTriage: null,
        recommendation: "approve",
        reasonsToApprove: [],
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "normal",
      })),
    } as never;
  }

  it("uses the Search API with the constructed query", async () => {
    const search = vi.fn().mockResolvedValue({ data: { items: [] } });
    const octokit = {
      search: { issuesAndPullRequests: search },
    } as never;
    const result = await discoverFeaturesBroad({
      octokit,
      vetter: makeVetter(),
      count: 10,
      languages: ["typescript"],
      excludeRepos: ["foo/bar"],
    });
    expect(search).toHaveBeenCalledTimes(1);
    const call = search.mock.calls[0][0];
    expect(call.q).toContain('language:"typescript"');
    expect(call.q).toContain("-repo:foo/bar");
    expect(call.sort).toBe("interactions");
    expect(call.order).toBe("desc");
    expect(result.anchorRepos).toEqual([]);
    expect(result.message).toContain("No open feature opportunities");
  });

  it("vets and classifies broad-mode results", async () => {
    const octokit = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            items: [
              {
                html_url: "https://github.com/x/y/issues/1",
                title: "small enhancement",
                labels: [{ name: "enhancement" }],
                comments: 1,
                reactions: { total_count: 1 },
                milestone: null,
                pull_request: undefined,
                assignee: null,
                created_at: "2026-04-01",
                number: 1,
              },
              {
                html_url: "https://github.com/x/y/issues/2",
                title: "big proposal",
                labels: [{ name: "proposal" }],
                comments: 1,
                reactions: { total_count: 1 },
                milestone: { number: 1 },
                pull_request: undefined,
                assignee: null,
                created_at: "2026-04-01",
                number: 2,
              },
            ],
          },
        }),
      },
    } as never;
    const result = await discoverFeaturesBroad({
      octokit,
      vetter: makeVetter(),
      count: 10,
    });
    expect(result.quickWins).toHaveLength(1);
    expect(result.biggerBets).toHaveLength(1);
    expect(result.anchorRepos).toEqual([]);
    expect(result.message).toBeNull();
  });

  it("filters aiPolicyBlocklist repos out of broad results (#307)", async () => {
    const item = (repo: string, n: number) => ({
      html_url: `https://github.com/${repo}/issues/${n}`,
      title: `feature ${n}`,
      labels: [{ name: "enhancement" }],
      comments: 1,
      reactions: { total_count: 1 },
      milestone: null,
      pull_request: undefined,
      assignee: null,
      created_at: "2026-04-01",
      number: n,
    });
    const search = vi.fn().mockResolvedValue({
      data: { items: [item("Blocked/LLM", 1), item("good/repo", 2)] },
    });
    const octokit = { search: { issuesAndPullRequests: search } } as never;
    const vetter = makeVetter();

    await discoverFeaturesBroad({
      octokit,
      vetter,
      count: 10,
      aiPolicyBlocklist: ["blocked/llm"],
    });

    const vettedUrls = (
      vetter as { vetIssue: ReturnType<typeof vi.fn> }
    ).vetIssue.mock.calls.map((c: [string]) => c[0]);
    expect(vettedUrls).toHaveLength(1);
    expect(vettedUrls[0]).toContain("good/repo");
  });

  it("fans out per language and dedups across queries (#121)", async () => {
    const item = (n: number) => ({
      html_url: `https://github.com/x/y/issues/${n}`,
      title: `feature ${n}`,
      labels: [{ name: "enhancement" }],
      comments: 1,
      reactions: { total_count: 1 },
      milestone: null,
      pull_request: undefined,
      assignee: null,
      created_at: "2026-04-01",
      number: n,
    });
    const search = vi
      .fn()
      .mockResolvedValueOnce({ data: { items: [item(1), item(2)] } })
      .mockResolvedValueOnce({ data: { items: [item(2), item(3)] } });
    const octokit = { search: { issuesAndPullRequests: search } } as never;
    const vetter = makeVetter();

    const result = await discoverFeaturesBroad({
      octokit,
      vetter,
      count: 10,
      languages: ["typescript", "python"],
    });

    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[0][0].q).toContain('language:"typescript"');
    expect(search.mock.calls[1][0].q).toContain('language:"python"');
    // Issue 2 appeared in both result sets but is vetted once
    const vetted = (
      vetter as unknown as { vetIssue: ReturnType<typeof vi.fn> }
    ).vetIssue.mock.calls.map((c) => c[0]);
    expect(vetted).toEqual([
      "https://github.com/x/y/issues/1",
      "https://github.com/x/y/issues/2",
      "https://github.com/x/y/issues/3",
    ]);
    expect(result.message).toBeNull();
  });

  it("vets issues of every language when the results exceed maxToVet (#418)", async () => {
    const page = (lang: string) => ({
      data: {
        items: [1, 2, 3, 4].map((n) => ({
          html_url: `https://github.com/${lang}/r/issues/${n}`,
          title: `feature ${n}`,
          labels: [{ name: "enhancement" }],
          number: n,
        })),
      },
    });
    const search = vi.fn(async ({ q }: { q: string }) =>
      page(q.includes('language:"Jupyter Notebook"') ? "nb" : "ts"),
    );
    const vetter = makeVetter();
    await discoverFeaturesBroad({
      octokit: { search: { issuesAndPullRequests: search } } as never,
      vetter,
      count: 10,
      languages: ["typescript", "Jupyter Notebook"],
      maxToVet: 4,
    });
    const vetted = (
      vetter as unknown as { vetIssue: ReturnType<typeof vi.fn> }
    ).vetIssue.mock.calls.map((c) => (c[0] as string).slice(19));
    expect(vetted).toEqual([
      "ts/r/issues/1",
      "nb/r/issues/1",
      "ts/r/issues/2",
      "nb/r/issues/2",
    ]);
  });

  it("propagates 401 errors from the Search API", async () => {
    const octokit = {
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error("401"), { status: 401 })),
      },
    } as never;
    await expect(
      discoverFeaturesBroad({
        octokit,
        vetter: makeVetter(),
        count: 5,
      }),
    ).rejects.toThrow();
  });

  it("throws when every search fails instead of reporting no results (#429)", async () => {
    const octokit = {
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockRejectedValue(new Error("transient")),
      },
    } as never;
    await expect(
      discoverFeaturesBroad({ octokit, vetter: makeVetter(), count: 5 }),
    ).rejects.toThrow("Could not run any of 1 searches: transient");
  });

  it("keeps the other languages when one search fails, and says so (#429)", async () => {
    const octokit = {
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockRejectedValueOnce(new Error("transient"))
          .mockResolvedValueOnce({
            data: {
              items: [
                {
                  html_url: "https://github.com/x/y/issues/1",
                  labels: [{ name: "enhancement" }],
                },
              ],
            },
          }),
      },
    } as never;
    const result = await discoverFeaturesBroad({
      octokit,
      vetter: makeVetter(),
      count: 5,
      languages: ["typescript", "python"],
    });
    expect(result.quickWins).toHaveLength(1);
    expect(result.message).toContain("Could not run 1 of 2 searches");
  });
});

describe("discoverFeatures on outages, rejects and busy repos (#429)", () => {
  beforeEach(() => _clearRoadmapCacheForTests());

  const issue = (n: number, ...labels: string[]): ListedIssue => ({
    html_url: `https://github.com/a/b/issues/${n}`,
    title: `t${n}`,
    labels: labels.map((name) => ({ name })),
    number: n,
  });
  const vetted = (url: string, recommendation = "approve") => ({
    issue: { url, repo: "a/b", number: 1, title: "t", labels: [] },
    projectHealth: {},
    recommendation,
    viabilityScore: 57,
  });
  const vetter = (
    vetIssue: (url: string) => Promise<unknown> = async (url) => vetted(url),
  ) => ({ vetIssue: vi.fn(vetIssue) }) as never;
  const run = (
    graphql: ReturnType<typeof vi.fn>,
    v = vetter(),
    extra: object = {},
  ) =>
    discoverFeatures({
      octokit: { graphql } as never,
      vetter: v,
      repoScores: mkScores(["a/b", 5], ["c/d", 4]),
      count: 10,
      ...extra,
    });

  it("throws when no anchor repo could be listed", async () => {
    await expect(
      run(vi.fn().mockRejectedValue(new Error("fetch failed"))),
    ).rejects.toThrow("Could not list issues in any of 2 anchor repos");
  });

  it("returns what the other repos hold when one fails, and says so", async () => {
    const graphql = listBy((repo) =>
      repo === "a/b"
        ? new Error("RESOURCE_LIMITS_EXCEEDED")
        : [issue(1, "enhancement")],
    );
    const result = await run(graphql);
    expect(result.quickWins).toHaveLength(1);
    expect(result.message).toContain(
      "Could not list issues in 1 of 2 anchor repos",
    );
    // The failed repo was tried again on its own.
    expect(graphql.mock.calls.map((c) => c[1])).toEqual([
      { o0: "a", n0: "b", o1: "c", n1: "d" },
      { o0: "a", n0: "b", request: { retries: 0 } },
    ]);
  });

  it("treats a deleted anchor repo as empty, not as an outage", async () => {
    const result = await run(listBy(() => new Error("NOT_FOUND")));
    expect(result.message).toContain("No open feature opportunities");
    expect(result.message).not.toContain("Could not");
  });

  it("throws when every vet fails", async () => {
    await expect(
      run(
        listing([issue(1, "enhancement"), issue(2, "enhancement")]),
        vetter(async () => {
          throw Object.assign(new Error("bad gateway"), { status: 502 });
        }),
      ),
    ).rejects.toThrow("bad gateway");
  });

  it("does not return an issue the vetter ruled out, and reports it", async () => {
    const onSkipped = vi.fn();
    const result = await run(
      listBy((repo) =>
        repo === "a/b"
          ? [issue(1, "enhancement"), issue(2, "enhancement")]
          : [],
      ),
      vetter(async (url) =>
        vetted(url, url.endsWith("/1") ? "skip" : "needs_review"),
      ),
      { onSkipped },
    );
    expect(result.quickWins.map((c) => c.issue.url)).toEqual([
      "https://github.com/a/b/issues/2",
    ]);
    expect(onSkipped).toHaveBeenCalledOnce();
  });

  it.each(["anchor", "broad"])(
    "does not vet issues on the skip list, %s mode (#419)",
    async (mode) => {
      const listed = [issue(1, "enhancement"), issue(2, "enhancement")];
      const v = vetter();
      const skippedUrls = new Set(["https://github.com/A/B/issues/1"]);
      if (mode === "anchor") {
        await run(listing(listed), v, {
          skippedUrls,
          repoScores: mkScores(["a/b", 5]),
        });
      } else {
        await discoverFeaturesBroad({
          octokit: {
            search: {
              issuesAndPullRequests: async () => ({ data: { items: listed } }),
            },
          } as never,
          vetter: v,
          count: 10,
          skippedUrls,
        });
      }
      const { vetIssue } = v as { vetIssue: ReturnType<typeof vi.fn> };
      expect(vetIssue.mock.calls.map((c) => c[0])).toEqual([
        "https://github.com/a/b/issues/2",
      ]);
    },
  );

  it("asks for unassigned issues only and matches labels by word", async () => {
    const graphql = listBy((repo) =>
      repo === "a/b"
        ? [
            issue(1, "type: new feature"),
            issue(2, "kind/proposal"),
            issue(3, "type: new feature", "type: bug"),
            issue(4, "featured"),
            issue(5),
          ]
        : [],
    );
    const result = await run(graphql);
    expect(graphql.mock.calls[0]![0]).toContain("filterBy: { assignee: null }");
    expect(result.quickWins.map((c) => c.issue.url)).toEqual([
      "https://github.com/a/b/issues/1",
    ]);
    expect(result.biggerBets.map((c) => c.issue.url)).toEqual([
      "https://github.com/a/b/issues/2",
    ]);
  });

  it("bounds the vets and shares them between repos", async () => {
    const many = Array.from({ length: 100 }, (_, i) =>
      issue(i + 1, "enhancement"),
    );
    const other = {
      ...issue(1, "enhancement"),
      html_url: "https://github.com/c/d/issues/1",
    };
    const v = vetter();
    await run(
      listBy((repo) => (repo === "a/b" ? many : [other])),
      v,
    );
    const urls = vi
      .mocked((v as { vetIssue: (url: string) => unknown }).vetIssue)
      .mock.calls.map((c) => c[0]);
    expect(urls).toHaveLength(30);
    expect(urls).toContain(other.html_url);
  });

  const manyAnchors = (n: number) =>
    mkScores(
      ...Array.from({ length: n }, (_, i): [string, number] => [
        `org/r${i}`,
        100 - i,
      ]),
    );

  it("reads 30 anchor repos in a few queries without waiting (#452)", async () => {
    const graphql = listing([]);
    const started = Date.now();
    await run(graphql, vetter(), { repoScores: manyAnchors(30) });
    expect(graphql).toHaveBeenCalledTimes(6);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("stops reading anchor repos once there is enough to vet (#452)", async () => {
    const graphql = listBy((repo) =>
      [1, 2, 3, 4].map((n) => ({
        ...issue(n, "enhancement"),
        html_url: `https://github.com/${repo}/issues/${n}`,
      })),
    );
    const v = vetter();
    await run(graphql, v, { repoScores: manyAnchors(30), count: 5 });
    // 15 vets wanted, at most 3 counted per repo, 5 repos per query.
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(
      (v as { vetIssue: ReturnType<typeof vi.fn> }).vetIssue,
    ).toHaveBeenCalledTimes(15);
  });

  it("gives up after two unreadable batches (#452)", async () => {
    const graphql = vi.fn().mockRejectedValue(new Error("fetch failed"));
    await expect(
      run(graphql, vetter(), { repoScores: manyAnchors(30) }),
    ).rejects.toThrow("any of 30 anchor repos: fetch failed");
    // Each batch once, then its five repos alone.
    expect(graphql).toHaveBeenCalledTimes(12);
  });

  /** `n` feature issues in every repo. */
  const inEveryRepo =
    (n: number) =>
    (repo: string): ListedIssue[] =>
      Array.from({ length: n }, (_, i) => ({
        ...issue(i + 1, "enhancement"),
        html_url: `https://github.com/${repo}/issues/${i + 1}`,
      }));
  const vetCalls = (v: never): string[] =>
    (v as { vetIssue: ReturnType<typeof vi.fn> }).vetIssue.mock.calls.map(
      (c) => c[0] as string,
    );
  const rateLimit = Object.assign(new Error("API rate limit exceeded"), {
    status: 429,
  });

  it("reads past anchors the token may not see", async () => {
    const graphql = listBy((repo) =>
      Number(repo.slice("org/r".length)) < 10
        ? new Error("FORBIDDEN")
        : inEveryRepo(1)(repo),
    );
    const result = await run(graphql, vetter(), {
      repoScores: manyAnchors(12),
    });
    expect(result.quickWins).toHaveLength(2);
    expect(result.message).toContain(
      "Could not list issues in 10 of 12 anchor repos",
    );
  });

  it("reports missing access, not an outage, when every anchor is forbidden", async () => {
    const err = await run(listBy(() => new Error("FORBIDDEN"))).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ status: 403 });
    expect(resolveErrorCode(err)).toBe("AUTH_REQUIRED");
  });

  it("spends no vets on archived repos or repos below minStars", async () => {
    const v = vetter();
    await run(
      listBy(inEveryRepo(1), (repo) => ({
        isArchived: repo === "old/r",
        stargazerCount: repo === "small/r" ? 5 : 500,
      })),
      v,
      {
        repoScores: mkScores(["old/r", 9], ["small/r", 8], ["big/r", 7]),
        minStars: 50,
      },
    );
    expect(vetCalls(v)).toEqual(["https://github.com/big/r/issues/1"]);
  });

  it("keeps reading and vetting while too few issues pass", async () => {
    // Only the last five of 30 repos hold issues that pass.
    const v = vetter(async (url) =>
      vetted(url, /org\/r2[5-9]\//.test(url) ? "approve" : "skip"),
    );
    const result = await run(listBy(inEveryRepo(1)), v, {
      repoScores: manyAnchors(30),
      count: 5,
    });
    expect(result.quickWins).toHaveLength(5);
    expect(result.message).toBeNull();
  });

  it("does not claim nothing is open when the vet limit ended the run", async () => {
    const v = vetter(async (url) => vetted(url, "skip"));
    const result = await run(listBy(inEveryRepo(3)), v, {
      repoScores: manyAnchors(30),
    });
    expect(vetCalls(v)).toHaveLength(60);
    expect(result.message).toBe(
      "None of the 60 feature issues checked qualified. 0 more issues and 10 anchor repos were not checked.",
    );
  });

  it.each(["anchor", "broad"])(
    "returns what passed before a rate limit, %s mode",
    async (mode) => {
      const v = vetter(async (url) => {
        if (Number(url.split("/").pop()) > 4) throw rateLimit;
        return vetted(url);
      });
      const listed = inEveryRepo(9)("a/b");
      const result =
        mode === "anchor"
          ? await run(listing(listed), v, { repoScores: mkScores(["a/b", 5]) })
          : await discoverFeaturesBroad({
              octokit: {
                search: {
                  issuesAndPullRequests: async () => ({
                    data: { items: listed },
                  }),
                },
              } as never,
              vetter: v,
              count: 10,
            });
      expect(result.quickWins).toHaveLength(4);
      expect(result.message).toContain("API rate limit exceeded");
      // The batch that met the limit was the last one.
      expect(vetCalls(v)).toHaveLength(6);
    },
  );

  it("vets what was listed before a rate limit on the listing", async () => {
    const answer = listBy(inEveryRepo(1));
    const graphql = vi
      .fn()
      .mockImplementationOnce(answer)
      .mockRejectedValueOnce(rateLimit);
    const result = await run(graphql, vetter(), {
      repoScores: manyAnchors(30),
    });
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(result.quickWins).toHaveLength(5);
    expect(result.message).toContain("API rate limit exceeded");
  });

  it("throws a rate limit when nothing passed, and a 401 always", async () => {
    const failAfterFirst = (err: Error) =>
      vetter(async (url) => {
        if (!url.endsWith("/1")) throw err;
        return vetted(url);
      });
    const listed = listing([issue(1, "enhancement"), issue(2, "enhancement")]);
    const limited = vetter(async () => {
      throw rateLimit;
    });
    await expect(run(listed, limited)).rejects.toBe(rateLimit);
    const unauthorized = Object.assign(new Error("bad token"), { status: 401 });
    await expect(run(listed, failAfterFirst(unauthorized))).rejects.toBe(
      unauthorized,
    );
  });

  it("excludes by the whole label or the value after its prefix", async () => {
    const labels = [
      "not a bug",
      "status: no-bug",
      "needs documentation",
      "Bug",
      "type: bug",
      "kind/documentation",
      "good-first-issue",
    ];
    const v = vetter();
    await run(
      listing(labels.map((l, i) => issue(i + 1, "enhancement", l))),
      v,
      { repoScores: mkScores(["a/b", 5]) },
    );
    expect(vetCalls(v).map((u) => u.split("/").pop())).toEqual(["1", "2", "3"]);
  });

  it("reports progress on stderr, never on stdout (#452)", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await run(listing([]));
      expect(stderr.mock.calls.flat().join("\n")).toContain(
        "Read 2 of 2 anchor repos",
      );
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });
});
