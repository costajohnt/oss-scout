import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IssueCandidate } from "./types.js";
import type { GitHubSearchItem } from "./issue-filtering.js";

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./utils.js", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  extractRepoFromUrl: (url: string) => {
    const api = url.match(/api\.github\.com\/repos\/([^/]+\/[^/]+)/);
    if (api) return api[1];
    const web = url.match(/github\.com\/([^/]+\/[^/]+)/);
    return web ? web[1] : null;
  },
}));

vi.mock("./errors.js", () => ({
  errorMessage: vi.fn((e: unknown) =>
    e instanceof Error ? e.message : String(e),
  ),
  isRateLimitError: vi.fn((e: unknown) => {
    if (e && typeof e === "object" && "status" in e) {
      const s = (e as { status: unknown }).status;
      if (s === 429) return true;
      if (
        s === 403 &&
        e instanceof Error &&
        e.message.toLowerCase().includes("rate limit")
      ) {
        return true;
      }
    }
    return false;
  }),
  getHttpStatusCode: vi.fn((e: unknown) => {
    if (e && typeof e === "object" && "status" in e) {
      const s = (e as { status: unknown }).status;
      return typeof s === "number" ? s : undefined;
    }
    return undefined;
  }),
}));

vi.mock("./search-budget.js", () => ({
  getSearchBudgetTracker: vi.fn(() => ({
    waitForBudget: vi.fn().mockResolvedValue(undefined),
    recordCall: vi.fn(),
  })),
}));

// Mock http-cache: getHttpCache returns a stable mock with no-op caching by default.
const mockCache = {
  getIfFresh: vi.fn(() => null),
  set: vi.fn(),
};
vi.mock("./http-cache.js", () => ({
  versionedCacheKey: (key: string) => key,
  getHttpCache: vi.fn(() => mockCache),
}));

vi.mock("./issue-filtering.js", async (importActual) => ({
  ...(await importActual<typeof import("./issue-filtering.js")>()),
  detectLabelFarmingRepos: vi.fn(() => new Set<string>()),
}));

vi.mock("./issue-vetting.js", () => ({
  IssueVetter: vi.fn(),
}));

const mockGraphqlSearchIssues = vi.fn();
vi.mock("./issue-graphql.js", () => ({
  graphqlSearchIssues: (...args: unknown[]) => mockGraphqlSearchIssues(...args),
}));

import {
  buildEffectiveLabels,
  interleaveArrays,
  cachedSearchIssues,
  searchIssuesGraphQLFirst,
  getGraphQLSearchQueryCount,
  resetGraphQLSearchQueryCount,
  fetchIssuesFromMaintainedRepos,
  searchWithChunkedLabels,
  searchAcrossLanguagesAndLabels,
  buildLanguageVariants,
  filterVetAndScore,
  fetchIssuesFromKnownRepos,
  KNOWN_REPO_PER_REPO_CAP,
} from "./search-phases.js";
import { isRateLimitError } from "./errors.js";
import type { Octokit } from "@octokit/rest";
import type { IssueVetter } from "./issue-vetting.js";

// ── Helpers ────────────────────────────────────────────────────────

function makeItem(url: string, repoFullName: string): GitHubSearchItem {
  return {
    html_url: url,
    repository_url: `https://api.github.com/repos/${repoFullName}`,
    updated_at: "2026-01-01T00:00:00Z",
  };
}

function makeCandidate(
  url: string,
  stars: number,
  checkFailed = false,
): IssueCandidate {
  return {
    issue: {
      url,
      repo: "owner/repo",
      number: 1,
      title: "Test",
      labels: [],
      createdAt: "",
      updatedAt: "",
    },
    vettingResult: {
      recommendation: "approve",
      reasonsToApprove: [],
      reasonsToSkip: [],
      viabilityScore: 80,
    },
    projectHealth: {
      repo: "owner/repo",
      lastCommitAt: "",
      daysSinceLastCommit: 0,
      openIssuesCount: 0,
      avgIssueResponseDays: 0,
      ciStatus: "unknown",
      isActive: true,
      stargazersCount: stars,
      checkFailed,
    },
    recommendation: "approve",
    reasonsToSkip: [],
    reasonsToApprove: [],
    viabilityScore: 80,
    searchPriority: "normal",
  };
}

function makeMockOctokit(items: GitHubSearchItem[] = []): Octokit {
  return {
    search: {
      issuesAndPullRequests: vi
        .fn()
        .mockResolvedValue({ data: { total_count: items.length, items } }),
    },
  } as unknown as Octokit;
}

function makeMockVetter(
  candidates: IssueCandidate[],
  opts?: { allFailed?: boolean; rateLimitHit?: boolean },
) {
  return {
    vetIssuesParallel: vi.fn().mockResolvedValue({
      candidates,
      allFailed: opts?.allFailed ?? false,
      rateLimitHit: opts?.rateLimitHit ?? false,
    }),
  } as unknown as IssueVetter;
}

// ── Tests ──────────────────────────────────────────────────────────

describe("buildEffectiveLabels", () => {
  it("returns beginner labels for single beginner scope", () => {
    const result = buildEffectiveLabels(["beginner"], []);
    expect(result).toEqual(
      expect.arrayContaining([
        "good first issue",
        "help wanted",
        "easy",
        "up-for-grabs",
        "first-timers-only",
        "beginner",
      ]),
    );
    expect(result).toHaveLength(6);
  });

  it("combines labels from multiple scopes", () => {
    const result = buildEffectiveLabels(["beginner", "intermediate"], []);
    // Should include labels from both scopes
    expect(result).toEqual(
      expect.arrayContaining(["good first issue", "enhancement"]),
    );
    expect(result).toHaveLength(10); // 6 beginner + 4 intermediate
  });

  it("merges custom labels with scope labels", () => {
    const result = buildEffectiveLabels(["beginner"], ["my-custom-label"]);
    expect(result).toContain("my-custom-label");
    expect(result).toContain("good first issue");
    expect(result).toHaveLength(7); // 6 beginner + 1 custom
  });

  it("deduplicates overlapping labels", () => {
    // 'good first issue' is already in beginner scope — passing it as custom should not double it
    const result = buildEffectiveLabels(["beginner"], ["good first issue"]);
    const occurrences = result.filter((l) => l === "good first issue");
    expect(occurrences).toHaveLength(1);
    expect(result).toHaveLength(6); // still 6, no duplication
  });
});

describe("interleaveArrays", () => {
  it("round-robins two equal-length arrays", () => {
    const result = interleaveArrays([
      ["a1", "a2", "a3"],
      ["b1", "b2", "b3"],
    ]);
    expect(result).toEqual(["a1", "b1", "a2", "b2", "a3", "b3"]);
  });

  it("handles unequal-length arrays (shorter stops, longer continues)", () => {
    const result = interleaveArrays([["a1", "a2", "a3"], ["b1"]]);
    expect(result).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("returns the other array when one is empty", () => {
    const result = interleaveArrays([[], ["b1", "b2"]]);
    expect(result).toEqual(["b1", "b2"]);
  });

  it("returns empty array when both are empty", () => {
    const result = interleaveArrays([[], []]);
    expect(result).toEqual([]);
  });
});

describe("cachedSearchIssues", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("calls octokit search and returns results", async () => {
    const items = [
      makeItem("https://github.com/owner/repo/issues/1", "owner/repo"),
    ];
    const octokit = makeMockOctokit(items);

    const result = await cachedSearchIssues(octokit, {
      q: "is:issue is:open",
      sort: "created",
      order: "desc",
      per_page: 10,
    });

    expect(result.total_count).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].html_url).toBe(
      "https://github.com/owner/repo/issues/1",
    );
  });

  it("returns cached results on second call with same query", async () => {
    const items = [
      makeItem("https://github.com/owner/repo/issues/1", "owner/repo"),
    ];
    const octokit = makeMockOctokit(items);
    const cachedResult = { total_count: 1, items };

    // First call: cache miss, hits API, result gets cached (non-empty)
    mockCache.getIfFresh.mockReturnValueOnce(null);
    await cachedSearchIssues(octokit, {
      q: "test",
      sort: "created",
      order: "desc",
      per_page: 10,
    });
    expect(mockCache.set).toHaveBeenCalledTimes(1);

    // Second call: cache hit, returns cached result
    mockCache.getIfFresh.mockReturnValueOnce(cachedResult);
    const result2 = await cachedSearchIssues(octokit, {
      q: "test",
      sort: "created",
      order: "desc",
      per_page: 10,
    });

    expect(result2).toEqual(cachedResult);
    // octokit was only called once (second call returned cache)
    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
  });

  it("does not cache empty results to prevent rate-limit poisoning", async () => {
    const octokit = makeMockOctokit([]);

    await cachedSearchIssues(octokit, {
      q: "test",
      sort: "created",
      order: "desc",
      per_page: 10,
    });

    // Empty results should NOT be cached
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it("calls API again for a different query", async () => {
    const octokit = makeMockOctokit([]);

    await cachedSearchIssues(octokit, {
      q: "query-a",
      sort: "created",
      order: "desc",
      per_page: 10,
    });
    await cachedSearchIssues(octokit, {
      q: "query-b",
      sort: "created",
      order: "desc",
      per_page: 10,
    });

    // Different queries produce different cache keys, so API is called both times
    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(2);
  });
});

describe("searchIssuesGraphQLFirst", () => {
  const params = {
    q: "is:issue is:open",
    sort: "created" as const,
    order: "desc" as const,
    per_page: 10,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCache.getIfFresh.mockReturnValue(null);
    resetGraphQLSearchQueryCount();
  });

  it("returns GraphQL results without a REST search call or budget accounting", async () => {
    const gqlResult = {
      total_count: 3,
      items: [makeItem("https://github.com/a/b/issues/1", "a/b")],
    };
    mockGraphqlSearchIssues.mockResolvedValue(gqlResult);
    const octokit = makeMockOctokit([]);
    const tracker = {
      waitForBudget: vi.fn().mockResolvedValue(undefined),
      recordCall: vi.fn(),
    } as unknown as import("./search-budget.js").SearchBudgetTracker;

    const result = await searchIssuesGraphQLFirst(octokit, params, tracker);

    expect(result).toEqual(gqlResult);
    expect(octokit.search.issuesAndPullRequests).not.toHaveBeenCalled();
    expect(tracker.recordCall).not.toHaveBeenCalled();
    expect(getGraphQLSearchQueryCount()).toBe(1);
  });

  it("folds sort/order into the query string passed to GraphQL", async () => {
    mockGraphqlSearchIssues.mockResolvedValue({ total_count: 0, items: [] });
    await searchIssuesGraphQLFirst(makeMockOctokit([]), {
      ...params,
      sort: "updated",
      order: "desc",
    });
    expect(mockGraphqlSearchIssues).toHaveBeenCalledWith(
      expect.anything(),
      "is:issue is:open sort:updated-desc",
      10,
    );
  });

  it("clamps per_page to 100 when passing first to GraphQL", async () => {
    mockGraphqlSearchIssues.mockResolvedValue({ total_count: 0, items: [] });
    await searchIssuesGraphQLFirst(makeMockOctokit([]), {
      ...params,
      per_page: 300,
    });
    expect(mockGraphqlSearchIssues).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      100,
    );
  });

  it("falls back to REST search with budget accounting on GraphQL null", async () => {
    mockGraphqlSearchIssues.mockResolvedValue(null);
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);
    const tracker = {
      waitForBudget: vi.fn().mockResolvedValue(undefined),
      recordCall: vi.fn(),
    } as unknown as import("./search-budget.js").SearchBudgetTracker;

    const result = await searchIssuesGraphQLFirst(octokit, params, tracker);

    expect(result.items).toHaveLength(1);
    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
    // REST fallback pays the budget tracker.
    expect(tracker.recordCall).toHaveBeenCalledTimes(1);
    // GraphQL query count only counts successful GraphQL calls.
    expect(getGraphQLSearchQueryCount()).toBe(0);
  });

  it("caches a non-empty GraphQL result under the gqlsearch2: key", async () => {
    mockGraphqlSearchIssues.mockResolvedValue({
      total_count: 1,
      items: [makeItem("https://github.com/a/b/issues/1", "a/b")],
    });
    await searchIssuesGraphQLFirst(makeMockOctokit([]), params);

    expect(mockCache.set).toHaveBeenCalledTimes(1);
    expect(mockCache.set.mock.calls[0][0]).toContain("gqlsearch2:");
  });

  it("does not cache an empty GraphQL result", async () => {
    mockGraphqlSearchIssues.mockResolvedValue({ total_count: 0, items: [] });
    await searchIssuesGraphQLFirst(makeMockOctokit([]), params);
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it("returns a gqlsearch cache hit without calling GraphQL", async () => {
    const cached = {
      total_count: 1,
      items: [makeItem("https://github.com/a/b/issues/1", "a/b")],
    };
    mockCache.getIfFresh.mockReturnValue(cached);
    const octokit = makeMockOctokit([]);

    const result = await searchIssuesGraphQLFirst(octokit, params);

    expect(result).toEqual(cached);
    expect(mockGraphqlSearchIssues).not.toHaveBeenCalled();
    expect(octokit.search.issuesAndPullRequests).not.toHaveBeenCalled();
  });
});

describe("filterVetAndScore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("filters out issues from excludedRepoSets", async () => {
    const items = [
      makeItem("https://github.com/excluded/repo/issues/1", "excluded/repo"),
      makeItem("https://github.com/good/repo/issues/2", "good/repo"),
    ];
    const excludedSet = new Set(["excluded/repo"]);
    const vetter = makeMockVetter([makeCandidate("url", 100)]);

    await filterVetAndScore(
      vetter,
      items,
      (items) => items,
      [excludedSet],
      10,
      0,
      "Phase2",
    );

    // Vetter should only receive the non-excluded issue
    const vetterCall = vi.mocked(vetter.vetIssuesParallel).mock.calls[0];
    expect(vetterCall[0]).toEqual(["https://github.com/good/repo/issues/2"]);
  });

  it("drops items with a known star count below minStars before vetting", async () => {
    const items = [
      {
        ...makeItem("https://github.com/tiny/repo/issues/1", "tiny/repo"),
        repositoryStars: 3,
      },
      {
        ...makeItem("https://github.com/big/repo/issues/2", "big/repo"),
        repositoryStars: 900,
      },
      makeItem("https://github.com/unknown/repo/issues/3", "unknown/repo"),
    ];
    const vetter = makeMockVetter([makeCandidate("url", 100)]);

    await filterVetAndScore(
      vetter,
      items,
      (items) => items,
      [],
      10,
      50,
      "Phase2",
    );

    // Known-tiny repo never reaches the vetter; unknown star count still does.
    const vetterCall = vi.mocked(vetter.vetIssuesParallel).mock.calls[0];
    expect(vetterCall[0]).toEqual([
      "https://github.com/big/repo/issues/2",
      "https://github.com/unknown/repo/issues/3",
    ]);
  });

  it("filters out low-star repos below minStars", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const lowStarCandidate = makeCandidate("url", 5); // 5 stars
    const vetter = makeMockVetter([lowStarCandidate]);

    const result = await filterVetAndScore(
      vetter,
      items,
      (items) => items,
      [],
      10,
      50, // minStars = 50
      "Phase2",
    );

    expect(result.candidates).toHaveLength(0); // filtered out because 5 < 50
  });

  it("keeps candidates with checkFailed regardless of star count", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const checkFailedCandidate = makeCandidate("url", 0, true); // 0 stars but checkFailed
    const vetter = makeMockVetter([checkFailedCandidate]);

    const result = await filterVetAndScore(
      vetter,
      items,
      (items) => items,
      [],
      10,
      50,
      "Phase2",
    );

    expect(result.candidates).toHaveLength(1); // kept despite 0 stars
  });

  it("vets remaining issues in parallel via vetter", async () => {
    const items = [
      makeItem("https://github.com/a/b/issues/1", "a/b"),
      makeItem("https://github.com/c/d/issues/2", "c/d"),
    ];
    const vetter = makeMockVetter([
      makeCandidate("url1", 100),
      makeCandidate("url2", 100),
    ]);

    await filterVetAndScore(
      vetter,
      items,
      (items) => items,
      [],
      10,
      0,
      "Phase2",
    );

    expect(vetter.vetIssuesParallel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(vetter.vetIssuesParallel).mock.calls[0][0]).toEqual([
      "https://github.com/a/b/issues/1",
      "https://github.com/c/d/issues/2",
    ]);
  });

  it("returns scored candidates from vetter", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const candidate = makeCandidate("url", 200);
    const vetter = makeMockVetter([candidate]);

    const result = await filterVetAndScore(
      vetter,
      items,
      (items) => items,
      [],
      10,
      0,
      "Phase2",
    );

    expect(result.candidates).toEqual([candidate]);
    expect(result.allVetFailed).toBe(false);
    expect(result.rateLimitHit).toBe(false);
  });
});

function makeMockOctokitWithRest(
  issues: Array<{
    html_url: string;
    updated_at: string;
    title: string;
    labels: Array<{ name?: string } | string>;
  }> = [],
) {
  return {
    issues: {
      listForRepo: vi.fn().mockResolvedValue({ data: issues }),
    },
    search: {
      issuesAndPullRequests: vi
        .fn()
        .mockResolvedValue({ data: { total_count: 0, items: [] } }),
    },
  } as unknown as Octokit;
}

function makeRestIssue(
  repoFullName: string,
  number: number,
  opts?: { title?: string; labels?: Array<{ name?: string } | string> },
) {
  return {
    html_url: `https://github.com/${repoFullName}/issues/${number}`,
    updated_at: "2026-01-01T00:00:00Z",
    title: opts?.title ?? `Issue ${number}`,
    labels: opts?.labels ?? [],
  };
}

describe("fetchIssuesFromKnownRepos", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fetches issues from multiple repos", async () => {
    const issues = [makeRestIssue("a/b", 1), makeRestIssue("a/b", 2)];
    const octokit = makeMockOctokitWithRest(issues);
    const candidate1 = makeCandidate("https://github.com/a/b/issues/1", 100);
    const candidate2 = makeCandidate("https://github.com/c/d/issues/1", 100);
    const vetter = {
      vetIssuesParallel: vi
        .fn()
        .mockResolvedValueOnce({
          candidates: [candidate1],
          allFailed: false,
          rateLimitHit: false,
        })
        .mockResolvedValueOnce({
          candidates: [candidate2],
          allFailed: false,
          rateLimitHit: false,
        }),
    } as unknown as IssueVetter;

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b", "c/d"],
      [],
      10,
      "merged_pr",
      (items) => items,
    );

    expect(result.candidates).toHaveLength(2);
    expect(result.allReposFailed).toBe(false);
    expect(result.rateLimitHit).toBe(false);
    // Should call listForRepo for each repo
    expect(
      (
        octokit as unknown as {
          issues: { listForRepo: ReturnType<typeof vi.fn> };
        }
      ).issues.listForRepo,
    ).toHaveBeenCalledTimes(2);
    // Vetter called once per repo
    expect(vetter.vetIssuesParallel).toHaveBeenCalledTimes(2);
  });

  it("defaults to per_page 5 and honors an explicit perPage", async () => {
    const octokitDefault = makeMockOctokitWithRest([]);
    await fetchIssuesFromKnownRepos(
      octokitDefault,
      makeMockVetter([]),
      ["a/b"],
      [],
      10,
      "merged_pr",
      (items) => items,
    );
    expect(
      (
        octokitDefault as unknown as {
          issues: { listForRepo: ReturnType<typeof vi.fn> };
        }
      ).issues.listForRepo,
    ).toHaveBeenCalledWith(expect.objectContaining({ per_page: 5 }));

    const octokitDeep = makeMockOctokitWithRest([]);
    await fetchIssuesFromKnownRepos(
      octokitDeep,
      makeMockVetter([]),
      ["a/b"],
      [],
      10,
      "merged_pr",
      (items) => items,
      30,
    );
    expect(
      (
        octokitDeep as unknown as {
          issues: { listForRepo: ReturnType<typeof vi.fn> };
        }
      ).issues.listForRepo,
    ).toHaveBeenCalledWith(expect.objectContaining({ per_page: 30 }));
  });

  it("handles empty results", async () => {
    const octokit = makeMockOctokitWithRest([]);
    const vetter = makeMockVetter([]);

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b"],
      [],
      10,
      "merged_pr",
      (items) => items,
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.allReposFailed).toBe(false);
    // Vetter should not be called when there are no issues
    expect(vetter.vetIssuesParallel).not.toHaveBeenCalled();
  });

  it("handles per-repo errors gracefully", async () => {
    const octokit = {
      issues: {
        listForRepo: vi
          .fn()
          .mockResolvedValueOnce({
            data: [makeRestIssue("a/b", 1)],
          })
          .mockRejectedValueOnce(new Error("404 Not Found")),
      },
      search: {
        issuesAndPullRequests: vi.fn(),
      },
    } as unknown as Octokit;
    const candidates = [makeCandidate("https://github.com/a/b/issues/1", 100)];
    const vetter = makeMockVetter(candidates);

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b", "c/d"],
      [],
      10,
      "merged_pr",
      (items) => items,
    );

    // Should still return results from the repo that succeeded
    expect(result.candidates).toHaveLength(1);
    expect(result.allReposFailed).toBe(false);
  });

  it("stops when maxResults reached", async () => {
    const octokit = {
      issues: {
        listForRepo: vi.fn().mockResolvedValue({
          data: [makeRestIssue("a/b", 1)],
        }),
      },
      search: {
        issuesAndPullRequests: vi.fn(),
      },
    } as unknown as Octokit;
    const candidates = [makeCandidate("https://github.com/a/b/issues/1", 100)];
    const vetter = makeMockVetter(candidates);

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b", "c/d", "e/f"],
      [],
      1, // maxResults = 1
      "merged_pr",
      (items) => items,
    );

    expect(result.candidates).toHaveLength(1);
    // Should only call listForRepo once since maxResults was reached after first repo
    expect(
      (
        octokit as unknown as {
          issues: { listForRepo: ReturnType<typeof vi.fn> };
        }
      ).issues.listForRepo,
    ).toHaveBeenCalledTimes(1);
  });

  // Vetter that honors its maxResults arg, like the real one, so per-repo
  // capping is observable in the returned candidates.
  function makeCappingVetter() {
    return {
      vetIssuesParallel: vi.fn(async (urls: string[], max: number) => ({
        candidates: urls.slice(0, max).map((u) => makeCandidate(u, 100)),
        allFailed: false,
        rateLimitHit: false,
      })),
    } as unknown as IssueVetter;
  }

  function makeTenIssueOctokit() {
    return {
      issues: {
        listForRepo: vi.fn(
          async ({ owner, repo }: { owner: string; repo: string }) => ({
            data: Array.from({ length: 10 }, (_, i) =>
              makeRestIssue(`${owner}/${repo}`, i + 1),
            ),
          }),
        ),
      },
      search: { issuesAndPullRequests: vi.fn() },
    } as unknown as Octokit;
  }

  it("queries every repo and vets at most KNOWN_REPO_PER_REPO_CAP per repo", async () => {
    const octokit = makeTenIssueOctokit();
    const vetter = makeCappingVetter();

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b", "c/d", "e/f"],
      [],
      6,
      "merged_pr",
      (items) => items,
    );

    const listForRepo = (
      octokit as unknown as {
        issues: { listForRepo: ReturnType<typeof vi.fn> };
      }
    ).issues.listForRepo;
    // Before the per-repo cap, repo 1 alone filled maxResults and repos 2-3
    // were never queried.
    expect(listForRepo).toHaveBeenCalledTimes(3);
    expect(vetter.vetIssuesParallel).toHaveBeenCalledTimes(3);
    for (const call of vi.mocked(vetter.vetIssuesParallel).mock.calls) {
      expect(call[1]).toBe(KNOWN_REPO_PER_REPO_CAP);
    }
    expect(result.candidates).toHaveLength(6);
    for (const repo of ["a/b", "c/d", "e/f"]) {
      expect(
        result.candidates.filter((c) =>
          c.issue.url.startsWith(`https://github.com/${repo}/`),
        ),
      ).toHaveLength(KNOWN_REPO_PER_REPO_CAP);
    }
  });

  it("keeps reading repos while the vetter only returns skips (#437)", async () => {
    const octokit = makeTenIssueOctokit();
    const vetter = makeMockVetter([
      { ...makeCandidate("https://github.com/a/b/issues/1", 100) },
      { ...makeCandidate("https://github.com/a/b/issues/2", 100) },
    ]);
    vi.mocked(vetter.vetIssuesParallel).mockResolvedValueOnce({
      candidates: [1, 2].map((n) => ({
        ...makeCandidate(`https://github.com/x/y/issues/${n}`, 100),
        recommendation: "skip" as const,
      })),
      allFailed: false,
      rateLimitHit: false,
      settledUrls: [],
    });

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["x/y", "a/b", "e/f"],
      [],
      2,
      "starred",
      (items) => items,
    );

    expect(vetter.vetIssuesParallel).toHaveBeenCalledTimes(2);
    expect(
      result.candidates.filter((c) => c.recommendation !== "skip"),
    ).toHaveLength(2);
  });

  it("stops once the spread-out cap reaches maxResults and never exceeds it", async () => {
    const octokit = makeTenIssueOctokit();
    const vetter = makeCappingVetter();

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b", "c/d", "e/f"],
      [],
      3,
      "merged_pr",
      (items) => items,
    );

    // repo 1 -> 2, repo 2 -> 1 (remaining), repo 3 skipped
    expect(result.candidates).toHaveLength(3);
    expect(
      (
        octokit as unknown as {
          issues: { listForRepo: ReturnType<typeof vi.fn> };
        }
      ).issues.listForRepo,
    ).toHaveBeenCalledTimes(2);
    expect(vi.mocked(vetter.vetIssuesParallel).mock.calls[1][1]).toBe(1);
  });

  it("applies filter function", async () => {
    const issues = [makeRestIssue("a/b", 1), makeRestIssue("a/b", 2)];
    const octokit = makeMockOctokitWithRest(issues);
    const vetter = makeMockVetter([]);

    await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b"],
      [],
      10,
      "merged_pr",
      // Filter that removes all items
      () => [],
    );

    // Vetter should not be called because filter removed all items
    expect(vetter.vetIssuesParallel).not.toHaveBeenCalled();
  });

  it("returns allReposFailed: true when all repos fail", async () => {
    const octokit = {
      issues: {
        listForRepo: vi.fn().mockRejectedValue(new Error("API error")),
      },
      search: {
        issuesAndPullRequests: vi.fn(),
      },
    } as unknown as Octokit;
    const vetter = makeMockVetter([]);

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b", "c/d"],
      [],
      10,
      "merged_pr",
      (items) => items,
    );

    expect(result.allReposFailed).toBe(true);
    expect(result.candidates).toHaveLength(0);
  });

  it("tracks rateLimitHit", async () => {
    vi.mocked(isRateLimitError).mockReturnValue(true);

    const octokit = {
      issues: {
        listForRepo: vi.fn().mockRejectedValue(new Error("rate limit")),
      },
      search: {
        issuesAndPullRequests: vi.fn(),
      },
    } as unknown as Octokit;
    const vetter = makeMockVetter([]);

    const result = await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["a/b"],
      [],
      10,
      "merged_pr",
      (items) => items,
    );

    expect(result.rateLimitHit).toBe(true);
  });

  it("queries once per label (any-of semantics, not the AND comma-join) (#118)", async () => {
    const octokit = makeMockOctokitWithRest([]);
    const vetter = makeMockVetter([]);

    await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["owner/repo"],
      ["good first issue", "help wanted"],
      10,
      "starred",
      (items) => items,
    );

    const listForRepo = (
      octokit as unknown as {
        issues: { listForRepo: ReturnType<typeof vi.fn> };
      }
    ).issues.listForRepo;
    expect(listForRepo).toHaveBeenCalledTimes(2);
    expect(listForRepo).toHaveBeenCalledWith(
      expect.objectContaining({ labels: "good first issue" }),
    );
    expect(listForRepo).toHaveBeenCalledWith(
      expect.objectContaining({ labels: "help wanted" }),
    );
  });

  it("merges per-label results and dedups issues carrying multiple labels (#118)", async () => {
    const issueA = {
      html_url: "https://github.com/owner/repo/issues/1",
      title: "A",
      updated_at: "2026-01-01T00:00:00Z",
      labels: [{ name: "good first issue" }, { name: "help wanted" }],
    };
    const issueB = {
      html_url: "https://github.com/owner/repo/issues/2",
      title: "B",
      updated_at: "2026-01-01T00:00:00Z",
      labels: [{ name: "help wanted" }],
    };
    const listForRepo = vi
      .fn()
      .mockResolvedValueOnce({ data: [issueA] })
      .mockResolvedValueOnce({ data: [issueA, issueB] });
    const octokit = {
      issues: { listForRepo },
    } as unknown as Octokit;
    const seen: string[] = [];
    const vetter = {
      vetIssuesParallel: vi.fn(async (urls: string[]) => {
        seen.push(...urls);
        return { candidates: [], allFailed: false, rateLimitHit: false };
      }),
    } as unknown as IssueVetter;

    await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["owner/repo"],
      ["good first issue", "help wanted"],
      10,
      "starred",
      (items) => items,
    );

    expect(seen).toEqual([
      "https://github.com/owner/repo/issues/1",
      "https://github.com/owner/repo/issues/2",
    ]);
  });

  it("omits labels param when labels array is empty", async () => {
    const octokit = makeMockOctokitWithRest([]);
    const vetter = makeMockVetter([]);

    await fetchIssuesFromKnownRepos(
      octokit,
      vetter,
      ["owner/repo"],
      [],
      10,
      "merged_pr",
      (items) => items,
    );

    const call = (
      octokit as unknown as {
        issues: { listForRepo: ReturnType<typeof vi.fn> };
      }
    ).issues.listForRepo.mock.calls[0][0];
    expect(call).not.toHaveProperty("labels");
  });
});

describe("searchWithChunkedLabels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCache.getIfFresh.mockReturnValue(null);
    // Default: GraphQL unavailable so these tests exercise the REST fallback
    // and keep asserting on octokit.search.issuesAndPullRequests unchanged.
    mockGraphqlSearchIssues.mockResolvedValue(null);
  });

  it("uses GraphQL (no REST search) when GraphQL succeeds", async () => {
    mockGraphqlSearchIssues.mockResolvedValue({
      total_count: 1,
      items: [makeItem("https://github.com/a/b/issues/1", "a/b")],
    });
    const octokit = makeMockOctokit([]);

    const result = await searchWithChunkedLabels(
      octokit,
      ["good first issue"],
      0,
      (labelQ) => `is:issue is:open ${labelQ}`,
      10,
    );

    expect(result).toHaveLength(1);
    expect(mockGraphqlSearchIssues).toHaveBeenCalledTimes(1);
    // GraphQL answered → the REST Search API is never touched.
    expect(octokit.search.issuesAndPullRequests).not.toHaveBeenCalled();
  });

  it("emits one comma-joined label qualifier for 2 labels (real OR, not an OR-group)", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);

    const result = await searchWithChunkedLabels(
      octokit,
      ["good first issue", "help wanted"],
      0,
      (labelQ) => `is:issue is:open ${labelQ}`,
      10,
    );

    expect(result).toHaveLength(1);
    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
    const call = (
      octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
    ).mock.calls[0][0];
    expect(call.q).toBe(
      'is:issue is:open label:"good first issue","help wanted"',
    );
  });

  it("issues a single query with all 6 labels comma-joined", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);

    await searchWithChunkedLabels(
      octokit,
      [
        "good first issue",
        "help wanted",
        "easy",
        "up-for-grabs",
        "first-timers-only",
        "beginner",
      ],
      0,
      (labelQ) => `is:issue ${labelQ}`,
      10,
    );

    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
    const call = (
      octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
    ).mock.calls[0][0];
    expect(call.q).toBe(
      'is:issue label:"good first issue","help wanted","easy","up-for-grabs","first-timers-only","beginner"',
    );
  });

  it("does not produce OR-group syntax for multi-label queries (#331)", async () => {
    // Regression guard: the old code emitted `(label:"a" OR label:"b")` which
    // GitHub's search backend mis-parses and returns ~3% of expected matches.
    // The comma form `label:"a","b"` is GitHub's documented multi-label OR
    // and is a single qualifier (no boolean operators consumed).
    mockGraphqlSearchIssues.mockResolvedValue(null); // force REST path
    const octokit = makeMockOctokit([]);

    await searchWithChunkedLabels(
      octokit,
      ["bounty", "reward"],
      0,
      (labelQ) => `is:issue is:open ${labelQ}`,
      10,
    );

    const q = (octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>)
      .mock.calls[0][0].q as string;
    // Must use comma form
    expect(q).toContain('label:"bounty","reward"');
    // Must NOT use OR-group form
    expect(q).not.toContain("(label:");
    expect(q).not.toContain(" OR ");
  });

  it('emits label:"x" for a single label and nothing for none', async () => {
    const octokit = makeMockOctokit([]);

    await searchWithChunkedLabels(
      octokit,
      ["good first issue"],
      0,
      (labelQ) => `is:issue ${labelQ}`.trim(),
      10,
    );
    await searchWithChunkedLabels(
      octokit,
      [],
      0,
      (labelQ) => `is:issue ${labelQ}`.trim(),
      10,
    );

    const queries = (
      octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
    ).mock.calls.map((c) => c[0].q as string);
    expect(queries).toEqual(['is:issue label:"good first issue"', "is:issue"]);
  });
});

describe("buildLanguageVariants", () => {
  it("returns a single empty variant when isAnyLanguage is true", () => {
    expect(buildLanguageVariants(["typescript", "python"], true, true)).toEqual(
      [""],
    );
  });

  it("returns a single empty variant when languages is empty", () => {
    expect(buildLanguageVariants([], false, true)).toEqual([""]);
  });

  it("returns a single language qualifier for one language", () => {
    expect(buildLanguageVariants(["typescript"], false, true)).toEqual([
      "language:typescript",
    ]);
  });

  it("combines multi-language into one ANDed clause when no labels are present", () => {
    expect(
      buildLanguageVariants(["typescript", "python"], false, false),
    ).toEqual(["language:typescript language:python"]);
  });

  it("fans out per-language when 2+ languages combine with labels", () => {
    expect(
      buildLanguageVariants(["typescript", "python", "rust"], false, true),
    ).toEqual(["language:typescript", "language:python", "language:rust"]);
  });
});

describe("searchAcrossLanguagesAndLabels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCache.getIfFresh.mockReturnValue(null);
    // Exercise the REST fallback so these tests keep asserting on the REST
    // Search mock (GraphQL is covered directly elsewhere).
    mockGraphqlSearchIssues.mockResolvedValue(null);
  });

  it("issues one search call when only one language is configured", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);

    await searchAcrossLanguagesAndLabels(
      octokit,
      ["typescript"],
      false,
      ["good first issue"],
      (langQ) => `is:issue is:open ${langQ} no:assignee`,
      10,
    );

    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
    const call = (
      octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
    ).mock.calls[0][0];
    expect(call.q).toContain("language:typescript");
  });

  it("fans out one call per language when 2+ languages combine with labels", async () => {
    // Regression guard for oss-autopilot#1331: GitHub Search returns 0 results
    // when multi-`language:` AND combines with a label OR-group. We must issue
    // one query per language and union the results instead.
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);

    await searchAcrossLanguagesAndLabels(
      octokit,
      ["typescript", "python", "rust"],
      false,
      ["good first issue", "help wanted"],
      (langQ) => `is:issue is:open ${langQ} no:assignee`,
      10,
    );

    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(3);
    const calls = (
      octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
    ).mock.calls;
    const queries = calls.map((c) => c[0].q);
    expect(queries[0]).toContain("language:typescript");
    expect(queries[0]).not.toContain("language:python");
    expect(queries[1]).toContain("language:python");
    expect(queries[2]).toContain("language:rust");
  });

  it("issues a single combined-language call when 2+ languages have no labels", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);

    await searchAcrossLanguagesAndLabels(
      octokit,
      ["typescript", "python"],
      false,
      [],
      (langQ) => `is:issue is:open ${langQ} no:assignee`,
      10,
    );

    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
    const call = (
      octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
    ).mock.calls[0][0];
    expect(call.q).toContain("language:typescript");
    expect(call.q).toContain("language:python");
  });

  it("deduplicates issues that appear in multiple language results", async () => {
    const sharedItem = makeItem("https://github.com/a/b/issues/1", "a/b");
    const uniqueItem = makeItem("https://github.com/c/d/issues/2", "c/d");

    let callCount = 0;
    const octokit = {
      search: {
        issuesAndPullRequests: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1)
            return { data: { total_count: 1, items: [sharedItem] } };
          return {
            data: { total_count: 2, items: [sharedItem, uniqueItem] },
          };
        }),
      },
    } as unknown as Octokit;

    const result = await searchAcrossLanguagesAndLabels(
      octokit,
      ["typescript", "python"],
      false,
      ["good first issue"],
      (langQ) => `is:issue is:open ${langQ} no:assignee`,
      10,
    );

    expect(result).toHaveLength(2);
    expect(result.map((i) => i.html_url)).toEqual([
      "https://github.com/a/b/issues/1",
      "https://github.com/c/d/issues/2",
    ]);
  });

  it("skips language qualifiers entirely when isAnyLanguage is true", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);

    await searchAcrossLanguagesAndLabels(
      octokit,
      ["typescript", "python"],
      true,
      ["good first issue"],
      (langQ) => `is:issue is:open ${langQ} no:assignee`,
      10,
    );

    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
    const call = (
      octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
    ).mock.calls[0][0];
    expect(call.q).not.toContain("language:");
  });

  it("does not split labels when reservedOps is high (comma form is one qualifier)", async () => {
    const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
    const octokit = makeMockOctokit(items);

    // 8 org: qualifiers reserved plus 4 labels used to force 2+ chunks;
    // the comma form spends no boolean operators, so it is one query.
    await searchAcrossLanguagesAndLabels(
      octokit,
      ["typescript"],
      false,
      ["l1", "l2", "l3", "l4"],
      (langQ) => `is:issue is:open ${langQ} no:assignee`,
      10,
      undefined,
      0,
      8,
    );

    expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
    const q = (octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>)
      .mock.calls[0][0].q as string;
    expect(q).toContain('label:"l1","l2","l3","l4"');
    expect(q).not.toContain(" OR ");
  });

  describe("startOffset rotation (#249 follow-up)", () => {
    it("rotates the variant order so the offset-th language leads", async () => {
      const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
      const octokit = makeMockOctokit(items);

      await searchAcrossLanguagesAndLabels(
        octokit,
        ["typescript", "python", "rust"],
        false,
        ["good first issue", "help wanted"],
        (langQ) => `is:issue is:open ${langQ} no:assignee`,
        10,
        undefined,
        1,
      );

      const calls = (
        octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
      ).mock.calls;
      const queries = calls.map((c) => c[0].q);
      // offset 1 → [python, rust, typescript]
      expect(queries[0]).toContain("language:python");
      expect(queries[1]).toContain("language:rust");
      expect(queries[2]).toContain("language:typescript");
    });

    it("wraps via modulo when the offset is >= the variant count", async () => {
      const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
      const octokit = makeMockOctokit(items);

      await searchAcrossLanguagesAndLabels(
        octokit,
        ["typescript", "python", "rust"],
        false,
        ["good first issue", "help wanted"],
        (langQ) => `is:issue is:open ${langQ} no:assignee`,
        10,
        undefined,
        4, // 4 % 3 === 1, same rotation as offset 1
      );

      const calls = (
        octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
      ).mock.calls;
      const queries = calls.map((c) => c[0].q);
      expect(queries[0]).toContain("language:python");
      expect(queries[1]).toContain("language:rust");
      expect(queries[2]).toContain("language:typescript");
    });

    it("is a no-op with a single variant regardless of offset", async () => {
      const items = [makeItem("https://github.com/a/b/issues/1", "a/b")];
      const octokit = makeMockOctokit(items);

      await searchAcrossLanguagesAndLabels(
        octokit,
        ["typescript"],
        false,
        ["good first issue"],
        (langQ) => `is:issue is:open ${langQ} no:assignee`,
        10,
        undefined,
        5,
      );

      expect(octokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
      const call = (
        octokit.search.issuesAndPullRequests as ReturnType<typeof vi.fn>
      ).mock.calls[0][0];
      expect(call.q).toContain("language:typescript");
    });
  });
});

describe("fetchIssuesFromMaintainedRepos", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeMockOctokitForRest(opts: {
    repoData?: {
      pushed_at: string;
      stargazers_count: number;
      archived: boolean;
    };
    issues?: Array<{
      html_url: string;
      updated_at: string;
      title: string;
      labels: Array<{ name?: string } | string>;
      pull_request?: unknown;
    }>;
    repoError?: Error;
  }): Octokit {
    return {
      repos: {
        get: opts.repoError
          ? vi.fn().mockRejectedValue(opts.repoError)
          : vi.fn().mockResolvedValue({
              data: opts.repoData ?? {
                pushed_at: new Date().toISOString(),
                stargazers_count: 200,
                archived: false,
              },
            }),
      },
      issues: {
        listForRepo: vi.fn().mockResolvedValue({
          data: opts.issues ?? [],
        }),
      },
    } as unknown as Octokit;
  }

  it("fetches issues from actively maintained repos", async () => {
    const octokit = makeMockOctokitForRest({
      repoData: {
        pushed_at: new Date().toISOString(),
        stargazers_count: 200,
        archived: false,
      },
      issues: [
        {
          html_url: "https://github.com/owner/repo/issues/1",
          updated_at: "2026-01-01T00:00:00Z",
          title: "Fix bug",
          labels: [{ name: "bug" }],
        },
      ],
    });

    const result = await fetchIssuesFromMaintainedRepos(
      octokit,
      ["owner/repo"],
      50,
      10,
    );

    expect(result).toHaveLength(1);
    expect(result[0].html_url).toBe("https://github.com/owner/repo/issues/1");
    expect(result[0].repository_url).toBe(
      "https://api.github.com/repos/owner/repo",
    );
    expect(result[0].title).toBe("Fix bug");
  });

  it("skips repos that were pushed more than 30 days ago", async () => {
    const sixtyDaysAgo = new Date();
    sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60);

    const octokit = makeMockOctokitForRest({
      repoData: {
        pushed_at: sixtyDaysAgo.toISOString(),
        stargazers_count: 200,
        archived: false,
      },
      issues: [
        {
          html_url: "https://github.com/owner/repo/issues/1",
          updated_at: "2026-01-01T00:00:00Z",
          title: "Bug",
          labels: [],
        },
      ],
    });

    const result = await fetchIssuesFromMaintainedRepos(
      octokit,
      ["owner/repo"],
      50,
      10,
    );

    expect(result).toHaveLength(0);
  });

  it("skips repos below minimum star threshold", async () => {
    const octokit = makeMockOctokitForRest({
      repoData: {
        pushed_at: new Date().toISOString(),
        stargazers_count: 10,
        archived: false,
      },
    });

    const result = await fetchIssuesFromMaintainedRepos(
      octokit,
      ["owner/repo"],
      50, // minStars = 50, repo has 10
      10,
    );

    expect(result).toHaveLength(0);
  });

  it("skips archived repos", async () => {
    const octokit = makeMockOctokitForRest({
      repoData: {
        pushed_at: new Date().toISOString(),
        stargazers_count: 200,
        archived: true,
      },
    });

    const result = await fetchIssuesFromMaintainedRepos(
      octokit,
      ["owner/repo"],
      50,
      10,
    );

    expect(result).toHaveLength(0);
  });

  it("filters out pull requests from the issues endpoint", async () => {
    const octokit = makeMockOctokitForRest({
      issues: [
        {
          html_url: "https://github.com/owner/repo/issues/1",
          updated_at: "2026-01-01T00:00:00Z",
          title: "Real issue",
          labels: [],
        },
        {
          html_url: "https://github.com/owner/repo/pull/2",
          updated_at: "2026-01-01T00:00:00Z",
          title: "A pull request",
          labels: [],
          pull_request: {
            url: "https://api.github.com/repos/owner/repo/pulls/2",
          },
        },
      ],
    });

    const result = await fetchIssuesFromMaintainedRepos(
      octokit,
      ["owner/repo"],
      50,
      10,
    );

    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("Real issue");
  });

  it("handles API errors gracefully and continues", async () => {
    const octokit = makeMockOctokitForRest({
      repoError: new Error("Not Found"),
    });

    const result = await fetchIssuesFromMaintainedRepos(
      octokit,
      ["bad/repo"],
      50,
      10,
    );

    expect(result).toHaveLength(0);
  });

  it("stops fetching when maxResults * 3 items are collected", async () => {
    // Create an octokit that returns 4 issues per repo
    const makeIssues = (repoName: string) =>
      Array.from({ length: 4 }, (_, i) => ({
        html_url: `https://github.com/${repoName}/issues/${i + 1}`,
        updated_at: "2026-01-01T00:00:00Z",
        title: `Issue ${i + 1}`,
        labels: [],
      }));

    const octokit = {
      repos: {
        get: vi.fn().mockResolvedValue({
          data: {
            pushed_at: new Date().toISOString(),
            stargazers_count: 200,
            archived: false,
          },
        }),
      },
      issues: {
        listForRepo: vi.fn().mockResolvedValue({
          data: makeIssues("owner/repo"),
        }),
      },
    } as unknown as Octokit;

    // maxResults=1, so cap is 1*3=3 items
    const result = await fetchIssuesFromMaintainedRepos(
      octokit,
      ["owner/repo1", "owner/repo2", "owner/repo3"],
      50,
      1,
    );

    // Should stop after collecting >= 3 items (cap is maxResults * 3)
    expect(result.length).toBeLessThanOrEqual(4); // first repo yields 4, then stops
    expect(
      (octokit.repos.get as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(1);
  });
});
