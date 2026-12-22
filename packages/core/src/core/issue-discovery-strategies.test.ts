/**
 * Tests for configurable search strategy selection.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { SearchStrategySchema, CONCRETE_STRATEGIES } from "./schemas.js";
import type { SearchStrategy } from "./schemas.js";

// ── Shared mock state ──────────────────────────────────────────────

const mockVetIssuesParallel = vi.fn();

vi.mock("./github.js", () => ({
  getOctokit: () => ({}),
  checkRateLimit: vi.fn().mockResolvedValue({
    remaining: 100,
    limit: 100,
    resetAt: new Date().toISOString(),
  }),
}));

vi.mock("./search-budget.js", () => ({
  getSearchBudgetTracker: () => ({
    init: vi.fn(),
    getTotalCalls: () => 0,
  }),
}));

vi.mock("./search-phases.js", () => ({
  buildEffectiveLabels: vi.fn((_scopes: unknown, labels: string[]) => labels),
  interleaveArrays: vi.fn((arrays: unknown[][]) => arrays.flat()),
  searchIssuesGraphQLFirst: vi
    .fn()
    .mockResolvedValue({ total_count: 0, items: [] }),
  fetchIssuesFromMaintainedRepos: vi.fn().mockResolvedValue([]),
  filterVetAndScore: vi.fn().mockResolvedValue({
    candidates: [],
    allVetFailed: false,
    rateLimitHit: false,
  }),
  KNOWN_REPO_PER_REPO_CAP: 2,
  languageQualifier: (l: string) => `language:"${l}"`,
  searchMaintainedRepos: vi.fn().mockResolvedValue([]),
  fetchIssuesFromKnownRepos: vi.fn().mockResolvedValue({
    candidates: [],
    allReposFailed: false,
    rateLimitHit: false,
  }),
  searchAcrossLanguagesAndLabels: vi.fn().mockResolvedValue([]),
  getGraphQLSearchQueryCount: () => 0,
  resetGraphQLSearchQueryCount: () => {},
}));

// Phase 0 (merged) reads warm repos through this module; Phase 1 (starred)
// still goes through fetchIssuesFromKnownRepos above.
vi.mock("./warm-repos.js", () => ({
  listMaintainedRepoIssues: vi
    .fn()
    .mockResolvedValue({ items: [], complete: true, rateLimitHit: false }),
  fetchWarmRepoCandidates: vi.fn().mockResolvedValue({
    candidates: [],
    allReposFailed: false,
    rateLimitHit: false,
  }),
}));

vi.mock("./maintained-seeds.js", () => ({
  fetchOrgSeedRepos: vi
    .fn()
    .mockResolvedValue({ repos: [], rateLimitHit: false }),
  fetchDependencySeedRepos: vi
    .fn()
    .mockResolvedValue({ repos: [], rateLimitHit: false }),
  fetchActivitySeedRepos: vi
    .fn()
    .mockResolvedValue({ repos: [], rateLimitHit: false }),
}));

vi.mock("./issue-vetting.js", () => {
  return {
    IssueVetter: class MockIssueVetter {
      vetIssuesParallel = mockVetIssuesParallel;
      vetIssue = vi.fn();
    },
  };
});

vi.mock("./utils.js", () => ({
  daysBetween: () => 1,
  sleep: vi.fn().mockResolvedValue(undefined),
  extractRepoFromUrl: (url: string) => {
    const api = url.match(/api\.github\.com\/repos\/([^/]+\/[^/]+)/);
    if (api) return api[1];
    const web = url.match(/github\.com\/([^/]+\/[^/]+)/);
    return web ? web[1] : null;
  },
}));

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./errors.js", () => ({
  ValidationError: class ValidationError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "ValidationError";
    }
  },
  errorMessage: (e: unknown) => String(e),
  getHttpStatusCode: () => null,
  isRateLimitError: () => false,
}));

vi.mock("./category-mapping.js", () => ({
  getTopicsForCategories: () => [],
}));

// ── Helper ─────────────────────────────────────────────────────────

function makeFakeCandidate(repo: string, priority: string) {
  return {
    issue: {
      id: 1,
      url: `https://github.com/${repo}/issues/1`,
      repo,
      number: 1,
      title: "Test issue",
      status: "candidate",
      labels: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      vetted: true,
    },
    vettingResult: {
      passedAllChecks: true,
      checks: {
        noExistingPR: true,
        notClaimed: true,
        projectActive: true,
        clearRequirements: true,
        contributionGuidelinesFound: true,
      },
      notes: [],
    },
    projectHealth: {
      repo,
      lastCommitAt: new Date().toISOString(),
      daysSinceLastCommit: 1,
      openIssuesCount: 10,
      avgIssueResponseDays: 2,
      ciStatus: "passing" as const,
      isActive: true,
    },
    recommendation: "approve" as const,
    reasonsToSkip: [],
    reasonsToApprove: ["active"],
    viabilityScore: 80,
    searchPriority: priority,
  };
}

// ── Import after mocks ─────────────────────────────────────────────

const { IssueDiscovery } = await import("./issue-discovery.js");
const {
  fetchIssuesFromKnownRepos,
  searchAcrossLanguagesAndLabels,
  filterVetAndScore,
} = await import("./search-phases.js");
const { fetchWarmRepoCandidates } = await import("./warm-repos.js");
const { warn } = await import("./logger.js");

const basePreferences = {
  githubUsername: "test",
  languages: ["typescript"],
  labels: ["good first issue"],
  excludeRepos: [],
  aiPolicyBlocklist: [],
  projectCategories: [],
  minStars: 50,
  maxIssueAgeDays: 90,
  includeDocIssues: true,
  minRepoScoreThreshold: 4,
};

const baseStateReader = {
  getReposWithMergedPRs: () => [] as string[],
  getReposWithOpenPRs: () => [] as string[],
  getStarredRepos: () => [] as string[],
  getProjectCategories: () => [] as string[],
  getRepoScore: () => null,
  getSLMTriageConfig: () => null,
};

describe("Strategy Selection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (fetchWarmRepoCandidates as ReturnType<typeof vi.fn>).mockResolvedValue({
      candidates: [makeFakeCandidate("owner/merged-repo", "merged_pr")],
      allReposFailed: false,
      rateLimitHit: false,
    });
    (fetchIssuesFromKnownRepos as ReturnType<typeof vi.fn>).mockResolvedValue({
      candidates: [],
      allReposFailed: false,
      rateLimitHit: false,
    });
    mockVetIssuesParallel.mockResolvedValue({
      candidates: [],
      allFailed: false,
      rateLimitHit: false,
    });
  });

  it("returns strategiesUsed in the result", async () => {
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
    };
    const discovery = new IssueDiscovery("token", basePreferences, stateReader);
    const result = await discovery.searchIssues({ strategies: ["merged"] });
    expect(result).toHaveProperty("strategiesUsed");
    expect(result).toHaveProperty("candidates");
    expect(result.strategiesUsed).toContain("merged");
  });

  it("only runs merged strategy when specified", async () => {
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
      getStarredRepos: () => ["owner/starred"],
    };
    const discovery = new IssueDiscovery("token", basePreferences, stateReader);
    const result = await discovery.searchIssues({ strategies: ["merged"] });
    expect(result.strategiesUsed).toEqual(["merged"]);
    expect(fetchWarmRepoCandidates).toHaveBeenCalledTimes(1);
    expect(fetchIssuesFromKnownRepos).not.toHaveBeenCalled();
  });

  it("only runs starred strategy when specified", async () => {
    const stateReader = {
      ...baseStateReader,
      getStarredRepos: () => ["owner/starred"],
    };
    (fetchIssuesFromKnownRepos as ReturnType<typeof vi.fn>).mockResolvedValue({
      candidates: [makeFakeCandidate("owner/starred", "starred")],
      allReposFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery("token", basePreferences, stateReader);
    const result = await discovery.searchIssues({ strategies: ["starred"] });
    expect(result.strategiesUsed).toEqual(["starred"]);
    expect(fetchIssuesFromKnownRepos).toHaveBeenCalledTimes(1);
    expect(fetchWarmRepoCandidates).not.toHaveBeenCalled();
  });

  it('runs all strategies when "all" is specified', async () => {
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
      getStarredRepos: () => ["owner/starred"],
    };
    const discovery = new IssueDiscovery("token", basePreferences, stateReader);
    const result = await discovery.searchIssues({
      strategies: ["all"],
      maxResults: 100,
    });
    expect(result.strategiesUsed).toContain("merged");
  });

  it('defaults to "all" when no strategies specified', async () => {
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
    };
    const discovery = new IssueDiscovery("token", basePreferences, stateReader);
    const result = await discovery.searchIssues({});
    expect(result.strategiesUsed).toContain("merged");
  });

  it("uses defaultStrategy from preferences when no options.strategies", async () => {
    const prefs = {
      ...basePreferences,
      defaultStrategy: ["merged"] as SearchStrategy[],
    };
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
      getStarredRepos: () => ["owner/starred"],
    };
    const discovery = new IssueDiscovery("token", prefs, stateReader);
    const result = await discovery.searchIssues({});
    expect(result.strategiesUsed).toEqual(["merged"]);
    expect(fetchWarmRepoCandidates).toHaveBeenCalledTimes(1);
    expect(fetchIssuesFromKnownRepos).not.toHaveBeenCalled();
  });

  it("treats an empty defaultStrategy as unset and falls back to all", async () => {
    const prefs = {
      ...basePreferences,
      defaultStrategy: [] as SearchStrategy[],
    };
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
      getStarredRepos: () => ["owner/starred"],
    };
    const discovery = new IssueDiscovery("token", prefs, stateReader);
    const result = await discovery.searchIssues({});
    // [] must not produce a zero-strategy (silently empty) search
    expect(result.strategiesUsed.length).toBeGreaterThan(0);
  });

  it("treats empty options.strategies as unset and applies defaultStrategy", async () => {
    const prefs = {
      ...basePreferences,
      defaultStrategy: ["merged"] as SearchStrategy[],
    };
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
      getStarredRepos: () => ["owner/starred"],
    };
    const discovery = new IssueDiscovery("token", prefs, stateReader);
    const result = await discovery.searchIssues({ strategies: [] });
    expect(result.strategiesUsed).toEqual(["merged"]);
  });

  it("can combine multiple strategies", async () => {
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
      getStarredRepos: () => ["owner/starred"],
    };
    (fetchWarmRepoCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      {
        candidates: [makeFakeCandidate("owner/repo", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
      },
    );
    (
      fetchIssuesFromKnownRepos as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      candidates: [makeFakeCandidate("owner/starred", "starred")],
      allReposFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery("token", basePreferences, stateReader);
    const result = await discovery.searchIssues({
      strategies: ["merged", "starred"],
      maxResults: 100,
    });
    expect(result.strategiesUsed).toContain("merged");
    expect(result.strategiesUsed).toContain("starred");
    expect(result.strategiesUsed).not.toContain("broad");
    expect(result.strategiesUsed).not.toContain("maintained");
  });

  it("throws ValidationError when enabled phase has no data", async () => {
    const discovery = new IssueDiscovery(
      "token",
      basePreferences,
      baseStateReader,
    );
    await expect(
      discovery.searchIssues({ strategies: ["merged"] }),
    ).rejects.toThrow(/No issue candidates found/);
    expect(fetchWarmRepoCandidates).not.toHaveBeenCalled();
    expect(fetchIssuesFromKnownRepos).not.toHaveBeenCalled();
  });
});

describe("orgs strategy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVetIssuesParallel.mockResolvedValue({
      candidates: [],
      allFailed: false,
      rateLimitHit: false,
    });
  });

  const orgPrefs = {
    ...basePreferences,
    preferredOrgs: ["one", "two"],
  };

  it("runs the orgs phase with org: qualifiers in the query", async () => {
    (filterVetAndScore as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      candidates: [makeFakeCandidate("one/repo", "normal")],
      allVetFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery("token", orgPrefs, baseStateReader);
    const result = await discovery.searchIssues({ strategies: ["orgs"] });
    expect(result.strategiesUsed).toEqual(["orgs"]);
    expect(searchAcrossLanguagesAndLabels).toHaveBeenCalledTimes(1);
    const buildQuery = (
      searchAcrossLanguagesAndLabels as ReturnType<typeof vi.fn>
    ).mock.calls[0][4] as (langQ: string) => string;
    const query = buildQuery("language:typescript");
    expect(query).toContain("org:one org:two");
    expect(query).toContain("is:issue is:open");
  });

  it("skips the orgs phase when preferredOrgs is empty", async () => {
    const discovery = new IssueDiscovery(
      "token",
      { ...basePreferences, preferredOrgs: [] },
      baseStateReader,
    );
    await expect(
      discovery.searchIssues({ strategies: ["orgs"] }),
    ).rejects.toThrow(/No issue candidates found/);
    expect(searchAcrossLanguagesAndLabels).not.toHaveBeenCalled();
  });

  it("skips the orgs phase when the strategy is not enabled", async () => {
    const stateReader = {
      ...baseStateReader,
      getReposWithMergedPRs: () => ["owner/repo"],
    };
    (fetchWarmRepoCandidates as ReturnType<typeof vi.fn>).mockResolvedValue({
      candidates: [makeFakeCandidate("owner/repo", "merged_pr")],
      allReposFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery("token", orgPrefs, stateReader);
    const result = await discovery.searchIssues({ strategies: ["merged"] });
    expect(result.strategiesUsed).toEqual(["merged"]);
    expect(searchAcrossLanguagesAndLabels).not.toHaveBeenCalled();
  });

  it("org-phase candidates do not suppress the broad phase", async () => {
    // 8 viable org-phase candidates (>= default skipBroadWhenSufficientResults
    // of 8) must not trip the broad-skip gate, because they come from the
    // user's own preferred orgs, not new repos.
    (filterVetAndScore as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      candidates: Array.from({ length: 8 }, (_, i) =>
        makeFakeCandidate(`one/repo${i}`, "normal"),
      ),
      allVetFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery("token", orgPrefs, baseStateReader);
    const result = await discovery.searchIssues({
      strategies: ["orgs", "broad"],
      maxResults: 10,
    });
    expect(result.strategiesUsed).toContain("orgs");
    expect(result.strategiesUsed).toContain("broad");
  });

  it("excludes starred repos so orgs-phase results can't duplicate the starred phase", async () => {
    // A starred repo inside a preferred org must surface once (via the starred
    // phase), not twice. The orgs phase passes starredRepoSet as an excluded
    // set; this mock honors excludedRepoSets like the real filterVetAndScore.
    (filterVetAndScore as ReturnType<typeof vi.fn>).mockImplementation(
      (
        _vetter: unknown,
        items: { repository_url: string }[],
        _filterIssues: unknown,
        excludedRepoSets: Set<string>[],
      ) => {
        const candidates = items
          .map((it) => {
            const m = it.repository_url.match(
              /api\.github\.com\/repos\/([^/]+\/[^/]+)/,
            );
            return m ? m[1] : null;
          })
          .filter((repo): repo is string => repo !== null)
          .filter((repo) => excludedRepoSets.every((s) => !s.has(repo)))
          .map((repo) => makeFakeCandidate(repo, "normal"));
        return Promise.resolve({
          candidates,
          allVetFailed: false,
          rateLimitHit: false,
        });
      },
    );
    (
      searchAcrossLanguagesAndLabels as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        html_url: "https://github.com/one/starred-repo/issues/1",
        repository_url: "https://api.github.com/repos/one/starred-repo",
      },
    ]);
    (fetchIssuesFromKnownRepos as ReturnType<typeof vi.fn>).mockResolvedValue({
      candidates: [makeFakeCandidate("one/starred-repo", "starred")],
      allReposFailed: false,
      rateLimitHit: false,
    });
    const stateReader = {
      ...baseStateReader,
      getStarredRepos: () => ["one/starred-repo"],
    };
    const discovery = new IssueDiscovery("token", orgPrefs, stateReader);
    const result = await discovery.searchIssues({
      strategies: ["orgs", "starred"],
      maxResults: 10,
    });
    const occurrences = result.candidates.filter(
      (c) => c.issue.repo === "one/starred-repo",
    );
    expect(occurrences).toHaveLength(1);
  });

  it("only excludes starred repos when the starred phase will search them (#437)", async () => {
    const stateReader = {
      ...baseStateReader,
      getStarredRepos: () => ["one/starred-repo"],
    };
    const excludedFor = async (strategies: ("orgs" | "starred")[]) => {
      (filterVetAndScore as ReturnType<typeof vi.fn>).mockClear();
      await new IssueDiscovery("token", orgPrefs, stateReader)
        .searchIssues({ strategies, maxResults: 10 })
        .catch(() => {});
      const sets = (filterVetAndScore as ReturnType<typeof vi.fn>).mock
        .calls[0]![3] as Set<string>[];
      return sets.some((s) => s.has("one/starred-repo"));
    };

    expect(await excludedFor(["orgs"])).toBe(false);
    expect(await excludedFor(["orgs", "starred"])).toBe(true);

    // Enabled but not able to run: the REST search quota is spent.
    const { checkRateLimit } = await import("./github.js");
    vi.mocked(checkRateLimit).mockResolvedValueOnce({
      remaining: 0,
      limit: 30,
      resetAt: new Date().toISOString(),
    });
    expect(await excludedFor(["orgs", "starred"])).toBe(false);
  });

  it("caps org: qualifiers at MAX_QUERY_ORGS and warns about dropped orgs", async () => {
    const manyOrgs = Array.from({ length: 10 }, (_, i) => `org${i + 1}`);
    (filterVetAndScore as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      candidates: [makeFakeCandidate("org1/repo", "normal")],
      allVetFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery(
      "token",
      { ...basePreferences, preferredOrgs: manyOrgs },
      baseStateReader,
    );
    await discovery.searchIssues({ strategies: ["orgs"] });
    const buildQuery = (
      searchAcrossLanguagesAndLabels as ReturnType<typeof vi.fn>
    ).mock.calls[0][4] as (langQ: string) => string;
    const query = buildQuery("");
    expect(query.match(/org:/g)).toHaveLength(8);
    expect(query).toContain("org:org8");
    expect(query).not.toContain("org:org9");
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/org9.*org10/),
    );
  });

  it("forwards the org count as reservedOps to the label-chunked search", async () => {
    const manyOrgs = Array.from({ length: 10 }, (_, i) => `org${i + 1}`);
    (filterVetAndScore as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      candidates: [makeFakeCandidate("org1/repo", "normal")],
      allVetFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery(
      "token",
      { ...basePreferences, preferredOrgs: manyOrgs },
      baseStateReader,
    );
    await discovery.searchIssues({ strategies: ["orgs"] });
    // reservedOps (9th arg) must equal the sliced org count, not the raw count.
    const call = (searchAcrossLanguagesAndLabels as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(call[8]).toBe(8);
  });

  it("non-org new-repo candidates still suppress the broad phase", async () => {
    (filterVetAndScore as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      candidates: Array.from({ length: 8 }, (_, i) =>
        makeFakeCandidate(`elsewhere${i}/repo`, "normal"),
      ),
      allVetFailed: false,
      rateLimitHit: false,
    });
    const discovery = new IssueDiscovery("token", orgPrefs, baseStateReader);
    const result = await discovery.searchIssues({
      strategies: ["orgs", "broad"],
      maxResults: 10,
    });
    expect(result.strategiesUsed).toContain("orgs");
    expect(result.strategiesUsed).not.toContain("broad");
  });
});

describe("SearchStrategySchema", () => {
  it("validates all concrete strategies", () => {
    for (const strategy of CONCRETE_STRATEGIES) {
      expect(SearchStrategySchema.safeParse(strategy).success).toBe(true);
    }
  });

  it('validates the "all" meta-strategy', () => {
    expect(SearchStrategySchema.safeParse("all").success).toBe(true);
  });

  it('validates the "orgs" strategy', () => {
    expect(SearchStrategySchema.safeParse("orgs").success).toBe(true);
    expect(CONCRETE_STRATEGIES).toContain("orgs");
  });

  it("rejects invalid strategy names", () => {
    expect(SearchStrategySchema.safeParse("invalid").success).toBe(false);
    expect(SearchStrategySchema.safeParse("").success).toBe(false);
    expect(SearchStrategySchema.safeParse(123).success).toBe(false);
  });

  it('CONCRETE_STRATEGIES excludes "all"', () => {
    expect(CONCRETE_STRATEGIES).not.toContain("all");
    expect(CONCRETE_STRATEGIES).toHaveLength(5);
  });
});
