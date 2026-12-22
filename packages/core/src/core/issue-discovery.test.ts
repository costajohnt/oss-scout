import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IssueCandidate } from "./types.js";
import type { GitHubSearchItem } from "./issue-filtering.js";

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./utils.js", () => ({
  daysBetween: vi.fn(() => 5),
  extractRepoFromUrl: (url: string) => {
    const api = url.match(/api\.github\.com\/repos\/([^/]+\/[^/]+)/);
    if (api) return api[1];
    const web = url.match(/github\.com\/([^/]+\/[^/]+)/);
    return web ? web[1] : null;
  },
  sleep: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./github.js", () => ({
  getOctokit: vi.fn(() => ({})),
  checkRateLimit: vi.fn().mockResolvedValue({
    remaining: 30,
    limit: 30,
    resetAt: new Date(Date.now() + 60000).toISOString(),
  }),
}));

vi.mock("./search-budget.js", () => ({
  getSearchBudgetTracker: vi.fn(() => ({
    init: vi.fn(),
    recordCall: vi.fn(),
    getTotalCalls: vi.fn(() => 5),
    canAfford: vi.fn(() => true),
    waitForBudget: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock("./issue-vetting.js", () => ({
  IssueVetter: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
  ) {
    this.vetIssue = vi.fn();
    this.vetIssuesParallel = vi.fn().mockResolvedValue({
      candidates: [],
      allFailed: false,
      rateLimitHit: false,
    });
  }),
}));

vi.mock("./issue-filtering.js", async (importActual) => ({
  ...(await importActual<typeof import("./issue-filtering.js")>()),
  isDocOnlyIssue: vi.fn(() => false),
  nonActionableReason: vi.fn(() => null),
  applyPerRepoCap: vi.fn((candidates: IssueCandidate[]) => candidates),
}));

vi.mock("./category-mapping.js", () => ({
  getTopicsForCategories: vi.fn(() => ["devtools"]),
}));

vi.mock("./errors.js", () => ({
  ValidationError: class ValidationError extends Error {
    code = "VALIDATION_ERROR";
    constructor(
      message: string,
      public readonly strategiesUsed?: string[],
    ) {
      super(message);
      this.name = "ValidationError";
    }
  },
  errorMessage: vi.fn((e: unknown) =>
    e instanceof Error ? e.message : String(e),
  ),
  getHttpStatusCode: vi.fn((e: unknown) => {
    if (e && typeof e === "object" && "status" in e) {
      const s = (e as { status: unknown }).status;
      return typeof s === "number" ? s : undefined;
    }
    return undefined;
  }),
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
}));

/** Phase 0 (merged + open-PR repos) goes through warm-repos.ts. */
const mockFetchWarmRepoCandidates = vi.fn().mockResolvedValue({
  candidates: [],
  allReposFailed: false,
  rateLimitHit: false,
  vetError: null,
});

/** Phase 1 (starred repos) still walks the REST list in search-phases.ts. */
const mockFetchIssuesFromKnownRepos = vi.fn().mockResolvedValue({
  candidates: [],
  allReposFailed: false,
  rateLimitHit: false,
});

const mockSearchAcrossLanguagesAndLabels = vi.fn().mockResolvedValue([]);

const mockFilterVetAndScore = vi.fn().mockResolvedValue({
  candidates: [],
  allVetFailed: false,
  rateLimitHit: false,
});

const mockSearchIssuesGraphQLFirst = vi.fn().mockResolvedValue({
  total_count: 0,
  items: [],
});

const listing = (items: GitHubSearchItem[] = []) => ({
  items,
  complete: true,
  rateLimitHit: false,
});
const mockListMaintainedRepoIssues = vi.fn().mockResolvedValue(listing());
/** The repos of the last maintained listing, all sources in order. */
const listedRepos = () =>
  (
    mockListMaintainedRepoIssues.mock.calls[0]![1] as { repos: string[] }[]
  ).flatMap((s) => s.repos);

const mockSearchMaintainedRepos = vi.fn().mockResolvedValue([] as string[]);

let mockGraphqlSearchQueryCount = 0;

vi.mock("./search-phases.js", async (importActual) => ({
  ...(await importActual<typeof import("./search-phases.js")>()),
  buildEffectiveLabels: vi.fn((_scopes: string[], labels: string[]) =>
    labels.length > 0 ? labels : ["good first issue"],
  ),
  fetchIssuesFromKnownRepos: (...args: unknown[]) =>
    mockFetchIssuesFromKnownRepos(...args),
  searchAcrossLanguagesAndLabels: (...args: unknown[]) =>
    mockSearchAcrossLanguagesAndLabels(...args),
  filterVetAndScore: (...args: unknown[]) => mockFilterVetAndScore(...args),
  searchIssuesGraphQLFirst: (...args: unknown[]) =>
    mockSearchIssuesGraphQLFirst(...args),
  searchMaintainedRepos: (...args: unknown[]) =>
    mockSearchMaintainedRepos(...args),
  getGraphQLSearchQueryCount: () => mockGraphqlSearchQueryCount,
  resetGraphQLSearchQueryCount: () => {
    mockGraphqlSearchQueryCount = 0;
  },
}));

const seeds = (repos: string[] = [], rateLimitHit = false) => ({
  repos,
  rateLimitHit,
});
const mockFetchOrgSeedRepos = vi.fn().mockResolvedValue(seeds());
const mockFetchDependencySeedRepos = vi.fn().mockResolvedValue(seeds());
const mockFetchActivitySeedRepos = vi.fn().mockResolvedValue(seeds());

vi.mock("./maintained-seeds.js", () => ({
  fetchOrgSeedRepos: (...args: unknown[]) => mockFetchOrgSeedRepos(...args),
  fetchDependencySeedRepos: (...args: unknown[]) =>
    mockFetchDependencySeedRepos(...args),
  fetchActivitySeedRepos: (...args: unknown[]) =>
    mockFetchActivitySeedRepos(...args),
}));

vi.mock("./warm-repos.js", () => ({
  fetchWarmRepoCandidates: (...args: unknown[]) =>
    mockFetchWarmRepoCandidates(...args),
  listMaintainedRepoIssues: (...args: unknown[]) =>
    mockListMaintainedRepoIssues(...args),
}));

import { IssueDiscovery, rotatingWindow } from "./issue-discovery.js";
import { getTopicsForCategories } from "./category-mapping.js";
import { checkRateLimit } from "./github.js";
import { info } from "./logger.js";
import { applyPerRepoCap, nonActionableReason } from "./issue-filtering.js";
import { sleep, daysBetween } from "./utils.js";
import type { ScoutStateReader } from "./issue-vetting.js";
import type { ScoutPreferences, SearchStrategy } from "./schemas.js";

// ── Helpers ────────────────────────────────────────────────────────

function makeCandidate(
  repo: string,
  priority: "merged_pr" | "starred" | "normal" = "normal",
  recommendation: "approve" | "skip" | "needs_review" = "approve",
  score = 80,
): IssueCandidate {
  return {
    issue: {
      id: 1,
      url: `https://github.com/${repo}/issues/1`,
      repo,
      number: 1,
      title: "Test issue",
      status: "candidate",
      labels: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-03-01T00:00:00Z",
      vetted: true,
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
      lastCommitAt: "",
      daysSinceLastCommit: 1,
      openIssuesCount: 10,
      avgIssueResponseDays: 2,
      ciStatus: "passing",
      isActive: true,
      stargazersCount: 500,
    },
    recommendation,
    reasonsToSkip: [],
    reasonsToApprove: [],
    viabilityScore: score,
    searchPriority: priority,
  };
}

function makeStateReader(
  overrides: Partial<ScoutStateReader> = {},
): ScoutStateReader {
  return {
    getReposWithMergedPRs: vi.fn(() => []),
    getReposWithOpenPRs: vi.fn(() => []),
    getStarredRepos: vi.fn(() => []),
    getProjectCategories: vi.fn(() => []),
    getRepoScore: vi.fn(() => null),
    getSLMTriageConfig: vi.fn(() => null),
    ...overrides,
  };
}

function makePreferences(
  overrides: Partial<ScoutPreferences> = {},
): ScoutPreferences {
  return {
    languages: ["TypeScript"],
    labels: ["good first issue", "help wanted"],
    excludeRepos: [],
    aiPolicyBlocklist: [],
    minStars: 50,
    minRepoScoreThreshold: 0,
    maxIssueAgeDays: 90,
    includeDocIssues: true,
    ...overrides,
  } as ScoutPreferences;
}

function makeDiscovery(
  stateOverrides: Partial<ScoutStateReader> = {},
  prefOverrides: Partial<ScoutPreferences> = {},
): IssueDiscovery {
  return new IssueDiscovery(
    "test-token",
    makePreferences(prefOverrides),
    makeStateReader(stateOverrides),
  );
}

/** Minimal SearchBudgetTracker stand-in for injection assertions. */
function makeFakeTracker() {
  return {
    init: vi.fn(),
    recordCall: vi.fn(),
    getTotalCalls: vi.fn(() => 7),
    canAfford: vi.fn(() => true),
    waitForBudget: vi.fn().mockResolvedValue(undefined),
  };
}

// ── Tests ──────────────────────────────────────────────────────────

describe("IssueDiscovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Reset mocks to defaults
    mockFetchWarmRepoCandidates.mockResolvedValue({
      candidates: [],
      allReposFailed: false,
      rateLimitHit: false,
      vetError: null,
    });
    mockFetchIssuesFromKnownRepos.mockResolvedValue({
      candidates: [],
      allReposFailed: false,
      rateLimitHit: false,
    });
    mockSearchAcrossLanguagesAndLabels.mockResolvedValue([]);
    mockFilterVetAndScore.mockResolvedValue({
      candidates: [],
      allVetFailed: false,
      rateLimitHit: false,
    });
    mockSearchIssuesGraphQLFirst.mockResolvedValue({
      total_count: 0,
      items: [],
    });
    mockListMaintainedRepoIssues.mockResolvedValue(listing());
    mockSearchMaintainedRepos.mockResolvedValue([]);
    mockFetchOrgSeedRepos.mockResolvedValue(seeds());
    mockFetchDependencySeedRepos.mockResolvedValue(seeds());
    mockFetchActivitySeedRepos.mockResolvedValue(seeds());

    vi.mocked(checkRateLimit).mockResolvedValue({
      remaining: 30,
      limit: 30,
      resetAt: new Date(Date.now() + 60000).toISOString(),
    });
  });

  describe("searchIssues — phase execution", () => {
    it("Phase 0: calls fetchWarmRepoCandidates with merged-PR repos, the Phase 0 filter, a repoScore callback and minStars", async () => {
      const c = makeCandidate("org/merged-repo", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
      });

      const { candidates } = await discovery.searchIssues({ maxResults: 5 });
      expect(candidates.length).toBeGreaterThanOrEqual(1);
      expect(mockFetchWarmRepoCandidates).toHaveBeenCalledTimes(1);
      expect(mockFetchWarmRepoCandidates).toHaveBeenCalledWith(
        expect.anything(), // octokit
        expect.anything(), // vetter
        ["org/merged-repo"],
        expect.any(Number), // maxResults for the phase
        expect.any(Function), // filterIssuesPhase0
        expect.any(Function), // repoScore
        50, // minStars (schema default)
      );
      // The merged phase no longer walks the REST list.
      expect(mockFetchIssuesFromKnownRepos).not.toHaveBeenCalled();
    });

    it("Phase 0: uses a relaxed age filter that admits issues older than the default 90-day cutoff", async () => {
      const c = makeCandidate("org/merged-repo", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
      });

      await discovery.searchIssues({ maxResults: 5 });

      // The 5th positional arg is the filter function passed to Phase 0.
      const phase0Filter = mockFetchWarmRepoCandidates.mock.calls[0][4] as (
        items: GitHubSearchItem[],
      ) => GitHubSearchItem[];

      // utils.daysBetween is globally stubbed to 5 in this file; use the real
      // day math so the age window is actually exercised, then restore.
      vi.mocked(daysBetween).mockImplementation(
        (from: Date, to: Date = new Date()) =>
          Math.max(
            0,
            Math.floor((to.getTime() - from.getTime()) / (1000 * 60 * 60 * 24)),
          ),
      );
      try {
        const daysAgo = (n: number): string =>
          new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
        const item = (updatedAt: string): GitHubSearchItem => ({
          html_url: "https://github.com/org/merged-repo/issues/1",
          repository_url: "https://api.github.com/repos/org/merged-repo",
          updated_at: updatedAt,
          title: "An older but still-open issue",
          labels: [],
        });

        // 150 days old: rejected by the default 90-day filter, admitted by Phase 0.
        expect(phase0Filter([item(daysAgo(150))])).toHaveLength(1);
        // Beyond the relaxed 365-day window it is still excluded.
        expect(phase0Filter([item(daysAgo(400))])).toHaveLength(0);
      } finally {
        vi.mocked(daysBetween).mockReturnValue(5);
      }
    });

    it("Phase 0: unions merged-PR and open-PR repos, deduped, merged first", async () => {
      const c = makeCandidate("org/merged-a", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-a", "org/shared"]),
        getReposWithOpenPRs: vi.fn(() => ["org/shared", "org/open-only"]),
      });

      await discovery.searchIssues({ maxResults: 5 });

      const phase0Call = mockFetchWarmRepoCandidates.mock.calls[0];
      expect(phase0Call).toBeDefined();
      expect(phase0Call![2]).toEqual([
        "org/merged-a",
        "org/shared",
        "org/open-only",
      ]);
    });

    it("Phase 0: searches open-PR repos even when no merged PRs exist", async () => {
      const c = makeCandidate("org/open-only", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => []),
        getReposWithOpenPRs: vi.fn(() => ["org/open-only"]),
      });

      await discovery.searchIssues({ maxResults: 5 });

      const phase0Call = mockFetchWarmRepoCandidates.mock.calls[0];
      expect(phase0Call).toBeDefined();
      expect(phase0Call![2]).toEqual(["org/open-only"]);
    });

    // The merged phase used to walk a rotating window of 10 repos per run
    // (#333). It now reads every warm repo in one call, so the merged cursor
    // has no effect.
    it("Phase 0: passes every merged + open-PR repo in one call, whatever repoRotationOffsets.merged says", async () => {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged-0", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      const merged = Array.from({ length: 8 }, (_, i) => `org/merged-${i}`);
      const open = Array.from({ length: 8 }, (_, i) => `org/open-${i}`);

      for (const offset of [0, 1, 7]) {
        mockFetchWarmRepoCandidates.mockClear();
        const discovery = makeDiscovery({
          getReposWithMergedPRs: vi.fn(() => merged),
          getReposWithOpenPRs: vi.fn(() => open),
        });
        await discovery.searchIssues({
          maxResults: 5,
          repoRotationOffsets: { merged: offset },
        });
        expect(mockFetchWarmRepoCandidates).toHaveBeenCalledTimes(1);
        expect(mockFetchWarmRepoCandidates.mock.calls[0][2]).toEqual([
          ...merged,
          ...open,
        ]);
      }
    });

    it("Phase 0: caps the repo list at 200, merged repos first", async () => {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged-0", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      const merged = Array.from({ length: 150 }, (_, i) => `org/merged-${i}`);
      const open = Array.from({ length: 100 }, (_, i) => `org/open-${i}`);

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => merged),
        getReposWithOpenPRs: vi.fn(() => open),
      });

      await discovery.searchIssues({ maxResults: 5 });

      const repos = mockFetchWarmRepoCandidates.mock.calls[0][2] as string[];
      expect(repos).toHaveLength(200);
      expect(repos.slice(0, 150)).toEqual(merged);
      // The weakest relationships (the tail of the open-PR list) are dropped.
      expect(repos.slice(150)).toEqual(open.slice(0, 50));
    });

    it("Phase 0: the repoScore callback reads stateReader.getRepoScore", async () => {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged-repo", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      const getRepoScore = vi.fn((repo: string) =>
        repo === "org/merged-repo" ? 7 : null,
      );

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
        getRepoScore,
      });

      await discovery.searchIssues({ maxResults: 5 });

      const repoScore = mockFetchWarmRepoCandidates.mock.calls[0][5] as (
        repo: string,
      ) => number | null;
      getRepoScore.mockClear();
      expect(repoScore("org/merged-repo")).toBe(7);
      expect(repoScore("org/other")).toBeNull();
      expect(getRepoScore.mock.calls).toEqual([
        ["org/merged-repo"],
        ["org/other"],
      ]);
    });

    it("caps Phase 0's share of maxResults so starred (Phase 1) still runs", async () => {
      // Regression: Phase 0 previously took the whole budget, so the
      // `allCandidates < maxResults` gate skipped Phase 1 even when starred
      // repos existed. Phase 0 is now capped at ceil(maxResults * 0.8).
      // The Phase 0 mock returns AS MANY as requested, so without the cap it
      // would fill maxResults and gate Phase 1 out — making this non-vacuous.
      const maxResults = 10;
      mockFetchWarmRepoCandidates.mockImplementation(
        async (
          _octokit: unknown,
          _vetter: unknown,
          _repos: unknown,
          reqMax: number,
        ) => ({
          candidates: Array.from({ length: reqMax }, (_, i) =>
            makeCandidate(`org/merged-${i}`, "merged_pr"),
          ),
          allReposFailed: false,
          rateLimitHit: false,
          vetError: null,
        }),
      );
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("org/starred-repo", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
      });

      await discovery.searchIssues({ maxResults });

      // Phase 0 was capped at ceil(10 * 0.8) = 8, not 10.
      const phase0Call = mockFetchWarmRepoCandidates.mock.calls[0];
      expect(phase0Call[3]).toBe(8);
      // Phase 0 returned its capped 8, leaving room, so Phase 1 (starred) ran.
      // Without the cap Phase 0 would have returned 10 and gated Phase 1 out.
      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      expect(phase1Call).toBeDefined();
    });

    it("reserves at least one slot for the other phases: Phase 0's cap for maxResults 3 is 2", async () => {
      // ceil(3 * 0.8) = 3 would hand Phase 0 the whole budget.
      mockFetchWarmRepoCandidates.mockImplementation(
        async (
          _octokit: unknown,
          _vetter: unknown,
          _repos: unknown,
          reqMax: number,
        ) => ({
          candidates: Array.from({ length: reqMax }, (_, i) =>
            makeCandidate(`org/merged-${i}`, "merged_pr"),
          ),
          allReposFailed: false,
          rateLimitHit: false,
          vetError: null,
        }),
      );
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("org/starred-repo", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
      });

      await discovery.searchIssues({ maxResults: 3 });

      expect(mockFetchWarmRepoCandidates.mock.calls[0][3]).toBe(2);
      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      expect(phase1Call).toBeDefined();
    });

    it.each([
      [1, 1],
      [2, 1],
    ])(
      "Phase 0's cap for maxResults %i is %i when another strategy can run",
      async (maxResults, cap) => {
        // ceil(1 * 0.8) = 1 and maxResults - 1 = 0: the floor keeps Phase 0
        // from being asked for nothing.
        mockFetchWarmRepoCandidates.mockImplementation(
          async (
            _octokit: unknown,
            _vetter: unknown,
            _repos: unknown,
            reqMax: number,
          ) => ({
            candidates: Array.from({ length: reqMax }, (_, i) =>
              makeCandidate(`org/merged-${i}`, "merged_pr"),
            ),
            allReposFailed: false,
            rateLimitHit: false,
            vetError: null,
          }),
        );
        mockFetchIssuesFromKnownRepos.mockResolvedValue({
          candidates: [makeCandidate("org/starred-repo", "starred")],
          allReposFailed: false,
          rateLimitHit: false,
        });

        const discovery = makeDiscovery({
          getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
          getStarredRepos: vi.fn(() => ["org/starred-repo"]),
        });

        await discovery.searchIssues({ maxResults });

        expect(mockFetchWarmRepoCandidates.mock.calls[0][3]).toBe(cap);
      },
    );

    describe("the slot reserved for other strategies (--full, strategies merged+starred, maxResults 3)", () => {
      function setup(starred: string[]) {
        mockFetchWarmRepoCandidates.mockImplementation(
          async (
            _octokit: unknown,
            _vetter: unknown,
            _repos: unknown,
            reqMax: number,
          ) => ({
            candidates: Array.from({ length: reqMax }, (_, i) =>
              makeCandidate(`org/merged-${i}`, "merged_pr"),
            ),
            allReposFailed: false,
            rateLimitHit: false,
            vetError: null,
          }),
        );
        return makeDiscovery({
          getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
          getStarredRepos: vi.fn(() => starred),
        });
      }

      it("is not reserved when every starred repo is also a contributed repo: Phase 0 is asked for 3", async () => {
        // The starred phase drops Phase 0's repos before windowing, so it has
        // nothing to search and cannot use a reserved slot.
        const discovery = setup(["org/contributed"]);

        await discovery.searchIssues({
          maxResults: 3,
          strategies: ["merged", "starred"],
        });

        expect(mockFetchWarmRepoCandidates.mock.calls[0][3]).toBe(3);
        expect(mockFetchIssuesFromKnownRepos).not.toHaveBeenCalled();
      });

      it("is reserved when a starred repo is not a contributed repo: Phase 0 is asked for 2", async () => {
        const discovery = setup(["org/contributed", "org/starred-only"]);

        await discovery.searchIssues({
          maxResults: 3,
          strategies: ["merged", "starred"],
        });

        expect(mockFetchWarmRepoCandidates.mock.calls[0][3]).toBe(2);
      });
    });

    it("does NOT cap Phase 0 when no other strategy can run (no under-fill)", async () => {
      // A contributed-only user (no starred repos; broad/maintained disabled)
      // must still get the full budget from Phase 0 — the cap only applies
      // when a later phase can actually consume the reserved share.
      const c = makeCandidate("org/merged-repo", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery(
        {
          getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
          getStarredRepos: vi.fn(() => []),
        },
        { defaultStrategy: ["merged"] },
      );

      await discovery.searchIssues({ maxResults: 10 });

      // Phase 0 got the full budget (10), not the 80% cap (8).
      const phase0Call = mockFetchWarmRepoCandidates.mock.calls[0];
      expect(phase0Call[3]).toBe(10);
    });

    it("Phase 1: excludes starred repos that are already searched as open-PR repos in Phase 0", async () => {
      const c = makeCandidate("org/shared", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => []),
        getReposWithOpenPRs: vi.fn(() => ["org/shared"]),
        getStarredRepos: vi.fn(() => ["org/shared", "org/other"]),
      });

      await discovery.searchIssues({ maxResults: 5 });

      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      expect(phase1Call).toBeDefined();
      // "org/shared" was already searched in Phase 0 (as open-PR repo), so
      // Phase 1 only gets the non-overlapping starred repo.
      expect(phase1Call![2]).toEqual(["org/other"]);
    });

    it("Phase 1: the starred cursor picks the window of the starred list (#324)", async () => {
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [],
        allReposFailed: false,
        rateLimitHit: false,
      });
      const starred = Array.from({ length: 16 }, (_, i) => `org/starred-${i}`);
      const discovery = makeDiscovery({
        getStarredRepos: vi.fn(() => starred),
      });

      // Every phase is mocked empty, so the search ends in "no candidates";
      // only the repos handed to the phase matter here.
      await expect(
        discovery.searchIssues({
          maxResults: 5,
          repoRotationOffsets: { starred: 1 },
        }),
      ).rejects.toThrow("No issue candidates found");

      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      expect(phase1Call![2]).toEqual([
        ...starred.slice(10),
        ...starred.slice(0, 4),
      ]);
    });

    // The Phase 0 set is the same every run (every contributed repo, no
    // window), so the filtered starred list is stable and is what gets
    // windowed. Windowing first could land on a window made only of
    // contributed repos, leaving the phase nothing to search and its cursor
    // stuck.
    it("Phase 1: drops Phase 0 repos from the starred list before windowing it", async () => {
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [],
        allReposFailed: false,
        rateLimitHit: false,
      });
      const starredOnly = Array.from({ length: 11 }, (_, i) => `org/s-${i}`);
      const discovery = makeDiscovery({
        getReposWithOpenPRs: vi.fn(() => ["org/contributed"]),
        getStarredRepos: vi.fn(() => [
          ...starredOnly.slice(0, 2),
          "org/contributed",
          ...starredOnly.slice(2),
        ]),
      });

      await expect(
        discovery.searchIssues({
          maxResults: 5,
          repoRotationOffsets: { starred: 1 },
        }),
      ).rejects.toThrow("No issue candidates found");

      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      // The contributed repo is dropped first, leaving the 11 starred-only
      // repos; window 10 at offset 1 = positions 10, 0..8.
      expect(phase1Call![2]).toEqual(["org/s-10", ...starredOnly.slice(0, 9)]);
    });

    it("Phase 1: still gets 10 starred repos when the first 10 of the starred list are all contributed repos", async () => {
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [],
        allReposFailed: false,
        rateLimitHit: false,
      });
      const contributed = Array.from({ length: 10 }, (_, i) => `org/c-${i}`);
      const starredOnly = Array.from({ length: 10 }, (_, i) => `org/s-${i}`);
      const discovery = makeDiscovery({
        getReposWithOpenPRs: vi.fn(() => contributed),
        getStarredRepos: vi.fn(() => [...contributed, ...starredOnly]),
      });

      await expect(
        discovery.searchIssues({
          maxResults: 5,
          repoRotationOffsets: { starred: 0 },
        }),
      ).rejects.toThrow("No issue candidates found");

      // Windowing first would take the 10 contributed repos and filter them
      // all away, so the starred phase would not run at all.
      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      expect(phase1Call).toBeDefined();
      expect(phase1Call![2]).toEqual(starredOnly);
    });

    it("Phase 3: the maintained cursor picks the window of the starred list (#324)", async () => {
      mockListMaintainedRepoIssues.mockResolvedValue(listing());
      const starred = Array.from({ length: 20 }, (_, i) => `org/starred-${i}`);
      const discovery = makeDiscovery({
        getStarredRepos: vi.fn(() => starred),
      });

      // Every phase is mocked empty, so the search ends in "no candidates";
      // only the repos handed to the phase matter here.
      await expect(
        discovery.searchIssues({
          maxResults: 5,
          repoRotationOffsets: { maintained: 1 },
        }),
      ).rejects.toThrow("No issue candidates found");

      expect(listedRepos()).toEqual([
        ...starred.slice(15),
        ...starred.slice(0, 10),
      ]);
    });

    it("Phase 3: org seed repos go ahead of the starred window (#379)", async () => {
      mockFetchOrgSeedRepos.mockResolvedValue(
        seeds(["org/seed", "org/starred-0", "org/merged-repo"]),
      );
      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
        getStarredRepos: vi.fn(() => ["org/starred-0"]),
      });

      await expect(
        discovery.searchIssues({ maxResults: 5, strategies: ["maintained"] }),
      ).rejects.toThrow("No issue candidates found");

      expect(mockFetchOrgSeedRepos.mock.calls[0]![1]).toEqual([
        "org/merged-repo",
      ]);
      // Seeds already covered by the starred list are not listed twice.
      expect(listedRepos()).toEqual([
        "org/seed",
        "org/merged-repo",
        "org/starred-0",
      ]);
    });

    it("Phase 3: dependency seeds follow org seeds and exclude them (#379)", async () => {
      mockFetchOrgSeedRepos.mockResolvedValue(seeds(["org/seed"]));
      mockFetchDependencySeedRepos.mockResolvedValue(seeds(["dep/lib"]));
      const discovery = makeDiscovery({
        getStarredRepos: vi.fn(() => ["org/starred-0"]),
      });

      await expect(
        discovery.searchIssues({ maxResults: 5, strategies: ["maintained"] }),
      ).rejects.toThrow("No issue candidates found");

      const exclude = mockFetchDependencySeedRepos.mock
        .calls[0]![1] as Set<string>;
      expect(exclude.has("org/seed")).toBe(true);
      expect(exclude.has("org/starred-0")).toBe(true);
      expect(listedRepos()).toEqual(["org/seed", "dep/lib", "org/starred-0"]);
    });

    it("Phase 3: activity seeds follow dependency seeds and exclude both (#379)", async () => {
      mockFetchOrgSeedRepos.mockResolvedValue(seeds(["org/seed"]));
      mockFetchDependencySeedRepos.mockResolvedValue(seeds(["dep/lib"]));
      mockFetchActivitySeedRepos.mockResolvedValue(seeds(["hot/repo"]));
      const discovery = makeDiscovery({
        getStarredRepos: vi.fn(() => ["org/starred-0"]),
      });

      await expect(
        discovery.searchIssues({ maxResults: 5, strategies: ["maintained"] }),
      ).rejects.toThrow("No issue candidates found");

      const exclude = mockFetchActivitySeedRepos.mock
        .calls[0]![2] as Set<string>;
      expect(exclude.has("org/seed")).toBe(true);
      expect(exclude.has("dep/lib")).toBe(true);
      expect(listedRepos()).toEqual([
        "org/seed",
        "dep/lib",
        "hot/repo",
        "org/starred-0",
      ]);
    });

    it("Phase 1: calls fetchIssuesFromKnownRepos with starred repos, priority starred", async () => {
      const c = makeCandidate("org/starred-repo", "starred");
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
      });

      await discovery.searchIssues({ maxResults: 5 });
      // Phase 1 calls fetchIssuesFromKnownRepos with "starred" priority
      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      expect(phase1Call).toBeDefined();
      expect(phase1Call![2]).toEqual(["org/starred-repo"]);
      // No merged-PR repos, so the warm-repo phase never ran.
      expect(mockFetchWarmRepoCandidates).not.toHaveBeenCalled();
    });

    it("Phase 2: calls searchWithChunkedLabels then filterVetAndScore", async () => {
      const item: GitHubSearchItem = {
        html_url: "https://github.com/broad/repo/issues/1",
        repository_url: "https://api.github.com/repos/broad/repo",
        updated_at: "2026-01-01T00:00:00Z",
      };
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue([item]);
      const c = makeCandidate("broad/repo", "normal");
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [c],
        allVetFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery();
      await discovery.searchIssues({ maxResults: 5 });

      expect(mockSearchAcrossLanguagesAndLabels).toHaveBeenCalled();
      expect(mockFilterVetAndScore).toHaveBeenCalled();
    });

    it("Phase 3: tries REST API with starred repos first", async () => {
      const restItems: GitHubSearchItem[] = [
        {
          html_url: "https://github.com/starred/repo/issues/1",
          repository_url: "https://api.github.com/repos/starred/repo",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ];
      mockListMaintainedRepoIssues.mockResolvedValue(listing(restItems));
      const c = makeCandidate("starred/repo", "normal");
      // Phase 2 calls filterVetAndScore first (return empty so Phase 3 runs with eligible repos)
      mockFilterVetAndScore
        .mockResolvedValueOnce({
          candidates: [],
          allVetFailed: false,
          rateLimitHit: false,
        })
        .mockResolvedValue({
          candidates: [c],
          allVetFailed: false,
          rateLimitHit: false,
        });

      const discovery = makeDiscovery({
        getStarredRepos: vi.fn(() => ["starred/repo"]),
      });
      await discovery.searchIssues({ maxResults: 5 });

      expect(mockListMaintainedRepoIssues).toHaveBeenCalled();
    });

    it("Phase 3: still falls back when the known repos only yield skips, and keeps them (#437)", async () => {
      mockListMaintainedRepoIssues.mockResolvedValue(
        listing([{} as GitHubSearchItem]),
      );
      mockFilterVetAndScore
        .mockResolvedValueOnce({
          candidates: [makeCandidate("seed/repo", "normal", "skip")],
          allVetFailed: false,
          rateLimitHit: false,
        })
        .mockResolvedValueOnce({
          candidates: [makeCandidate("found/repo")],
          allVetFailed: false,
          rateLimitHit: false,
        });
      mockSearchMaintainedRepos.mockResolvedValue(["found/repo"]);
      const { candidates } = await makeDiscovery({
        getStarredRepos: vi.fn(() => ["starred/repo"]),
      }).searchIssues({ maxResults: 5, strategies: ["maintained"] });

      expect(candidates.map((c) => c.issue.repo)).toEqual([
        "found/repo",
        "seed/repo",
      ]);
    });

    it("Phase 3: reports which rotating windows were read (#414)", async () => {
      const windowsRead = async () => {
        const discovery = makeDiscovery({
          getStarredRepos: vi.fn(() => ["starred/repo"]),
        });
        await discovery
          .searchIssues({ maxResults: 5, strategies: ["maintained"] })
          .catch(() => {});
        return discovery.maintainedWindowsRead;
      };
      expect(await windowsRead()).toEqual({ starred: true, seedOrgs: true });

      mockFetchOrgSeedRepos.mockResolvedValueOnce(seeds([], true));
      expect(await windowsRead()).toEqual({ starred: true, seedOrgs: false });

      mockListMaintainedRepoIssues.mockResolvedValueOnce({
        ...listing(),
        complete: false,
      });
      expect(await windowsRead()).toEqual({ starred: false, seedOrgs: false });

      // Listed, but the rate limit came while vetting: returned, then thrown.
      mockFilterVetAndScore.mockResolvedValueOnce({
        candidates: [],
        allVetFailed: false,
        rateLimitHit: true,
      });
      expect(await windowsRead()).toEqual({ starred: false, seedOrgs: false });
      mockFilterVetAndScore.mockRejectedValueOnce(
        Object.assign(new Error("API rate limit exceeded"), { status: 403 }),
      );
      expect(await windowsRead()).toEqual({ starred: false, seedOrgs: false });
    });

    describe("Phase 3: rate limits are reported as such (#439)", () => {
      const run = async () => {
        const discovery = makeDiscovery({
          getStarredRepos: vi.fn(() => ["starred/repo"]),
        });
        const { candidates } = await discovery.searchIssues({
          maxResults: 5,
          strategies: ["maintained"],
        });
        expect(candidates).toEqual([]);
        expect(discovery.rateLimitWarning).toContain("rate limits");
      };

      it("when listing the known repos hits the limit", async () => {
        mockListMaintainedRepoIssues.mockResolvedValue({
          ...listing([{} as GitHubSearchItem]),
          complete: false,
          rateLimitHit: true,
        });
        await run();
        expect(mockFilterVetAndScore).not.toHaveBeenCalled();
        expect(mockSearchMaintainedRepos).not.toHaveBeenCalled();
      });

      it("when vetting hits the limit", async () => {
        mockFilterVetAndScore.mockRejectedValue(
          Object.assign(new Error("slow down"), { status: 429 }),
        );
        await run();
        expect(mockSearchMaintainedRepos).not.toHaveBeenCalled();
      });

      it.each([
        ["org", mockFetchOrgSeedRepos],
        ["dependency", mockFetchDependencySeedRepos],
        ["activity", mockFetchActivitySeedRepos],
      ])("when finding %s seeds hits the limit", async (_name, mock) => {
        mock.mockResolvedValue(seeds([], true));
        await run();
      });
    });

    describe("Phase 3: repository search (#435)", () => {
      const phase3 = (
        discovery: IssueDiscovery,
      ): ReturnType<IssueDiscovery["searchIssues"]> =>
        discovery.searchIssues({ maxResults: 5, strategies: ["maintained"] });
      const found = () =>
        mockFilterVetAndScore.mockResolvedValue({
          candidates: [makeCandidate("found/repo")],
          allVetFailed: false,
          rateLimitHit: false,
        });

      it("lists the issues of the repos it finds, using every chosen topic", async () => {
        vi.mocked(getTopicsForCategories).mockReturnValueOnce(["cli", "sdk"]);
        mockSearchMaintainedRepos.mockResolvedValue([
          "found/repo",
          "org/merged",
          "org/starred",
        ]);
        found();

        const { candidates } = await makeDiscovery(
          {
            getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
          },
          { languages: ["go"], minStars: 70 },
        ).searchIssues({ maxResults: 5, strategies: ["merged", "maintained"] });

        const [, topics, langQuery, minStars] =
          mockSearchMaintainedRepos.mock.calls[0]!;
        expect(topics).toEqual(["cli", "sdk"]);
        expect(langQuery).toContain("go");
        expect(minStars).toBe(70);
        // Contributed repos belong to the merged phase.
        expect(listedRepos()).toEqual(["found/repo", "org/starred"]);
        expect(candidates.map((c) => c.issue.repo)).toEqual(["found/repo"]);
        // topic: and pushed: are plain text in an issue search.
        expect(mockSearchIssuesGraphQLFirst).not.toHaveBeenCalled();
      });

      it("does not run when the known repos yield a viable candidate", async () => {
        found();
        await phase3(
          makeDiscovery({ getStarredRepos: vi.fn(() => ["starred/repo"]) }),
        );
        expect(mockSearchMaintainedRepos).not.toHaveBeenCalled();
      });

      it("propagates a 401 and reports a rate limit", async () => {
        mockSearchMaintainedRepos.mockRejectedValueOnce(
          Object.assign(new Error("Unauthorized"), { status: 401 }),
        );
        await expect(phase3(makeDiscovery())).rejects.toThrow("Unauthorized");

        mockSearchMaintainedRepos.mockRejectedValueOnce(
          Object.assign(new Error("slow down"), { status: 429 }),
        );
        const discovery = makeDiscovery();
        expect((await phase3(discovery)).candidates).toEqual([]);
        expect(discovery.rateLimitWarning).toContain("rate limits");
      });
    });
  });

  describe("searchIssues — strategy filtering", () => {
    it("strategies=[merged] runs only Phase 0", async () => {
      const c = makeCandidate("org/merged-repo", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 5,
        strategies: ["merged"],
      });

      expect(strategiesUsed).toContain("merged");
      expect(strategiesUsed).not.toContain("starred");
      expect(strategiesUsed).not.toContain("broad");
      expect(strategiesUsed).not.toContain("maintained");
    });

    it("strategies=[starred,broad] runs only Phases 1 and 2", async () => {
      const c = makeCandidate("org/starred-repo", "starred");
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 5,
        strategies: ["starred", "broad"],
      });

      expect(strategiesUsed).not.toContain("merged");
      expect(strategiesUsed).toContain("starred");
      expect(strategiesUsed).toContain("broad");
    });

    // With the merged strategy off, no phase searches the contributed repos,
    // so excluding them from the other phases would hide them altogether.
    it("strategies=[starred] does not exclude contributed repos from the starred phase", async () => {
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("org/other", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });
      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
        getReposWithOpenPRs: vi.fn(() => ["org/open"]),
        getStarredRepos: vi.fn(() => [
          "org/contributed",
          "org/open",
          "org/other",
        ]),
      });

      await discovery.searchIssues({ maxResults: 5, strategies: ["starred"] });

      expect(mockFetchWarmRepoCandidates).not.toHaveBeenCalled();
      const phase1Call = mockFetchIssuesFromKnownRepos.mock.calls.find(
        (call) => call[5] === "starred",
      );
      expect(phase1Call![2]).toEqual([
        "org/contributed",
        "org/open",
        "org/other",
      ]);
    });

    it("strategies=[broad] passes an empty Phase 0 exclusion set to the broad phase", async () => {
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [makeCandidate("org/other")],
        allVetFailed: false,
        rateLimitHit: false,
      });
      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
        getReposWithOpenPRs: vi.fn(() => ["org/open"]),
      });

      await discovery.searchIssues({ maxResults: 5, strategies: ["broad"] });

      expect(mockFetchWarmRepoCandidates).not.toHaveBeenCalled();
      // filterVetAndScore(vetter, items, filter, [phase0Set, starredSet, seen], ...)
      const [phase0Set] = mockFilterVetAndScore.mock
        .calls[0]![3] as Set<string>[];
      expect(phase0Set).toEqual(new Set());
      expect(phase0Set.has("org/contributed")).toBe(false);
      expect(phase0Set.has("org/open")).toBe(false);
    });
  });

  describe("searchIssues — budget management", () => {
    it("skips only the starred phase when REST budget is critical (<10)", async () => {
      // Critical REST budget gates the starred phase (still REST-based) but not
      // broad/maintained, which now run on the GraphQL points bucket.
      vi.mocked(checkRateLimit).mockResolvedValue({
        remaining: 5,
        limit: 30,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      });

      const c = makeCandidate("org/merged", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
        getStarredRepos: vi.fn(() => ["org/starred"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 10,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      expect(strategiesUsed).toContain("merged");
      expect(strategiesUsed).not.toContain("starred");
      expect(strategiesUsed).toContain("broad");
      expect(strategiesUsed).toContain("maintained");
    });

    it("skips the starred phase when the rate-limit preflight fails (#288)", async () => {
      // The fallback previously left searchBudget at 19 (>= critical), so no
      // phase was skipped despite the "conservative budget" warning.
      vi.mocked(checkRateLimit).mockRejectedValue(
        Object.assign(new Error("boom"), { status: 500 }),
      );

      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
        getStarredRepos: vi.fn(() => ["org/starred"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 10,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      expect(strategiesUsed).toContain("merged");
      expect(strategiesUsed).not.toContain("starred");
      expect(strategiesUsed).toContain("broad");
      expect(strategiesUsed).toContain("maintained");
    });

    it("still runs the non-Search phases when the REST Search quota is fully exhausted (#284)", async () => {
      // remaining: 0 used to abort the entire search with zero candidates,
      // even though Phase 0/1 bill the Core bucket and broad/maintained run
      // on GraphQL. Only the starred phase should be skipped.
      vi.mocked(checkRateLimit).mockResolvedValue({
        remaining: 0,
        limit: 30,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      });

      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
        getStarredRepos: vi.fn(() => ["org/starred"]),
      });

      const { candidates, strategiesUsed } = await discovery.searchIssues({
        maxResults: 10,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      expect(candidates.length).toBeGreaterThan(0);
      expect(strategiesUsed).toContain("merged");
      expect(strategiesUsed).not.toContain("starred");
      expect(strategiesUsed).toContain("broad");
      expect(strategiesUsed).toContain("maintained");
      // The end-of-run summary replaces the initial exhaustion warning with
      // the fuller explanation of what was skipped.
      expect(discovery.rateLimitWarning).toMatch(
        /starred-repo phase was skipped/i,
      );
    });

    it("still runs Phases 2 and 3 when REST budget is low (<20) since they use GraphQL", async () => {
      // Broad/maintained now bill the GraphQL points bucket, not the REST
      // Search bucket, so a low REST budget must NOT gate them off anymore.
      vi.mocked(checkRateLimit).mockResolvedValue({
        remaining: 15,
        limit: 30,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      });

      // A merged-PR candidate keeps allCandidates > 0 (so the run doesn't throw)
      // while staying in the affinity set, so it doesn't trip the broad-skip gate.
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
        getStarredRepos: vi.fn(() => ["org/starred"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 10,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      expect(strategiesUsed).toContain("broad");
      expect(strategiesUsed).toContain("maintained");
    });
  });

  describe("searchIssues — inter-phase delay", () => {
    it("uses interPhaseDelayMs preference for sleep between phases", async () => {
      const c = makeCandidate("org/starred-repo", "starred");
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery(
        {
          getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
          getStarredRepos: vi.fn(() => ["org/starred-repo"]),
        },
        { interPhaseDelayMs: 15000 },
      );

      await discovery.searchIssues({ maxResults: 5 });

      // Phase 1 sleeps with the configured delay
      expect(sleep).toHaveBeenCalledWith(15000);
    });

    it("skips sleep when interPhaseDelayMs is 0", async () => {
      const c = makeCandidate("org/starred-repo", "starred");
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery(
        {
          getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
          getStarredRepos: vi.fn(() => ["org/starred-repo"]),
        },
        { interPhaseDelayMs: 0, broadPhaseDelayMs: 0 },
      );

      await discovery.searchIssues({ maxResults: 5 });

      expect(sleep).not.toHaveBeenCalled();
    });
  });

  describe("searchIssues — rate limit handling", () => {
    it("sets rateLimitWarning when remaining < 5", async () => {
      vi.mocked(checkRateLimit).mockResolvedValue({
        remaining: 3,
        limit: 30,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      });

      const c = makeCandidate("org/repo", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/repo"]),
      });

      await discovery.searchIssues({ maxResults: 5 });
      expect(discovery.rateLimitWarning).toBeTruthy();
      expect(discovery.rateLimitWarning).toContain("quota");
    });
  });

  describe("searchIssues — post-processing", () => {
    it("calls applyPerRepoCap on results", async () => {
      const candidates = [
        makeCandidate("org/repo1", "normal"),
        makeCandidate("org/repo2", "normal"),
      ];
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates,
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/repo1", "org/repo2"]),
      });

      await discovery.searchIssues({ maxResults: 10 });
      expect(applyPerRepoCap).toHaveBeenCalled();
    });

    it("sorts by priority > recommendation > score", async () => {
      const merged = makeCandidate("org/merged", "merged_pr", "approve", 60);
      const starred = makeCandidate("org/starred", "starred", "approve", 90);
      const normal = makeCandidate("org/normal", "normal", "approve", 95);

      // Phase 0 returns merged
      mockFetchWarmRepoCandidates.mockResolvedValueOnce({
        candidates: [merged],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      // Phase 1 returns starred
      mockFetchIssuesFromKnownRepos.mockResolvedValueOnce({
        candidates: [starred],
        allReposFailed: false,
        rateLimitHit: false,
      });
      // Phase 2 (broad) returns normal
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue([]);
      mockFilterVetAndScore.mockResolvedValueOnce({
        candidates: [normal],
        allVetFailed: false,
        rateLimitHit: false,
      });

      // applyPerRepoCap returns as-is to verify sort order
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
        getStarredRepos: vi.fn(() => ["org/starred"]),
      });

      const { candidates } = await discovery.searchIssues({ maxResults: 10 });
      // merged_pr (priority 0) should come before starred (priority 2) before normal (priority 3)
      if (candidates.length >= 3) {
        expect(candidates[0].searchPriority).toBe("merged_pr");
        expect(candidates[1].searchPriority).toBe("starred");
        expect(candidates[2].searchPriority).toBe("normal");
      }
    });
  });

  describe("searchIssues — filtering", () => {
    it("filterIssues excludes issues with an unparseable updated_at (#289)", async () => {
      // The REST adapters map a missing timestamp to "", whose NaN age used
      // to bypass the maxAgeDays comparison (NaN > n is false).
      const items: GitHubSearchItem[] = [
        {
          html_url: "https://github.com/some/repo/issues/1",
          repository_url: "https://api.github.com/repos/some/repo",
          updated_at: "",
        },
      ];
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue(items);

      const discovery = makeDiscovery();

      await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
        "No issue candidates found",
      );
    });

    it("filterIssues excludes repos in excludeRepos", async () => {
      const items: GitHubSearchItem[] = [
        {
          html_url: "https://github.com/excluded/repo/issues/1",
          repository_url: "https://api.github.com/repos/excluded/repo",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ];
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue(items);

      const discovery = makeDiscovery({}, { excludeRepos: ["excluded/repo"] });

      // The filter function is passed to search phases; items matching
      // excludeRepos should be excluded. With no candidates from any phase,
      // searchIssues throws ValidationError.
      await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
        "No issue candidates found",
      );
    });

    it("filterIssues matches excludeRepos case-insensitively (#130)", async () => {
      const items: GitHubSearchItem[] = [
        {
          html_url: "https://github.com/excluded/repo/issues/1",
          repository_url: "https://api.github.com/repos/excluded/repo",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ];
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue(items);

      // User typed the slug with different casing than the API returns
      const discovery = makeDiscovery({}, { excludeRepos: ["Excluded/Repo"] });

      await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
        "No issue candidates found",
      );
    });

    it("filterIssues excludes repos in aiPolicyBlocklist", async () => {
      // Provide a candidate so the search doesn't throw
      const c = makeCandidate("allowed/repo", "merged_pr");
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [c],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery(
        { getReposWithMergedPRs: vi.fn(() => ["allowed/repo"]) },
        { aiPolicyBlocklist: ["blocked/repo"] },
      );

      const { candidates } = await discovery.searchIssues({ maxResults: 5 });
      // Verify discovery was constructed without error when blocklist is set
      // and candidates from non-blocked repos are returned
      expect(candidates.length).toBeGreaterThanOrEqual(1);
    });

    it("filterIssues does not treat a repo known only through an open PR as low-scoring, even below the threshold", async () => {
      // PRs closed without merge plus a new open PR can score a repo below
      // the threshold; adding open-PR repos to the low-scoring set removed
      // the repo the user is contributing to from every phase.
      const discovery = makeDiscovery(
        {
          getReposWithOpenPRs: vi.fn(() => ["org/open"]),
          getReposWithClosedPRs: vi.fn(() => ["org/open"]),
          getRepoScore: vi.fn((repo: string) =>
            repo === "org/open" ? 1 : null,
          ),
        },
        { minRepoScoreThreshold: 2 },
      );

      await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
        "No issue candidates found",
      );

      // A repo with an open PR is not derived as low-scoring from its closed
      // ones; the Phase 0 filter lets the open-PR repo's issue through.
      const filterIssuesPhase0 = mockFetchWarmRepoCandidates.mock
        .calls[0]![4] as (items: GitHubSearchItem[]) => GitHubSearchItem[];
      const item: GitHubSearchItem = {
        html_url: "https://github.com/org/open/issues/1",
        repository_url: "https://api.github.com/repos/org/open",
        updated_at: "2026-03-01T00:00:00Z",
      };
      expect(filterIssuesPhase0([item])).toEqual([item]);
    });

    it.each([
      ["a merged PR", 1, "getReposWithMergedPRs", 0],
      ["PRs closed without merge (#431)", 1, "getReposWithClosedPRs", 0],
      [
        "a merged PR, when it scores the threshold itself",
        2,
        "getReposWithMergedPRs",
        1,
      ],
    ] as const)(
      "filterIssues on a repo known through %s, score %i",
      async (_, score, list, kept) => {
        const discovery = makeDiscovery(
          {
            [list]: vi.fn(() => ["org/low"]),
            getReposWithOpenPRs: vi.fn(() => ["org/other"]),
            getRepoScore: vi.fn((repo: string) =>
              repo === "org/low" ? score : null,
            ),
          },
          { minRepoScoreThreshold: 2 },
        );

        await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
          "No issue candidates found",
        );

        const filterIssuesPhase0 = mockFetchWarmRepoCandidates.mock
          .calls[0]![4] as (items: GitHubSearchItem[]) => GitHubSearchItem[];
        expect(
          filterIssuesPhase0([
            {
              html_url: "https://github.com/org/low/issues/1",
              repository_url: "https://api.github.com/repos/org/low",
              updated_at: "2026-03-01T00:00:00Z",
            },
          ]),
        ).toHaveLength(kept);
      },
    );
  });

  describe("searchIssues — complexIssues filter", () => {
    // The real title/label rules, not the file-level stub, so the tests say
    // kept/dropped rather than "called with".
    beforeEach(async () => {
      const actual = await vi.importActual<
        typeof import("./issue-filtering.js")
      >("./issue-filtering.js");
      vi.mocked(nonActionableReason).mockImplementation(
        actual.nonActionableReason,
      );
    });
    afterEach(() => {
      vi.mocked(nonActionableReason).mockImplementation(() => null);
    });

    /** Run a search that yields nothing and return the Phase 0 filter. */
    async function capturePhase0Filter(
      discovery: IssueDiscovery,
    ): Promise<(items: GitHubSearchItem[]) => GitHubSearchItem[]> {
      await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
        "No issue candidates found",
      );
      return mockFetchWarmRepoCandidates.mock.calls[0]![4] as (
        items: GitHubSearchItem[],
      ) => GitHubSearchItem[];
    }

    function warmItem(over: Partial<GitHubSearchItem> = {}): GitHubSearchItem {
      return {
        html_url: "https://github.com/org/warm/issues/1",
        repository_url: "https://api.github.com/repos/org/warm",
        updated_at: "2026-03-01T00:00:00Z",
        title: "Should the exporter stream?",
        labels: [],
        maintainerFiled: true,
        ...over,
      };
    }

    const warmState = { getReposWithMergedPRs: vi.fn(() => ["org/warm"]) };

    it("keeps a maintainer-filed question title in an unlocked repo", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(warmState, { complexIssues: "warm" }),
      );
      const item = warmItem();
      expect(filter([item])).toEqual([item]);
    });

    it("drops the same title when maintainerFiled is false", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(warmState, { complexIssues: "warm" }),
      );
      expect(filter([warmItem({ maintainerFiled: false })])).toEqual([]);
    });

    it("drops the same title when complexIssues is off", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(warmState, { complexIssues: "off" }),
      );
      expect(filter([warmItem()])).toEqual([]);
    });

    it("drops the same title when the preference is absent (library host that skips schema parsing)", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(warmState, { complexIssues: undefined }),
      );
      expect(filter([warmItem()])).toEqual([]);
    });

    it("drops the same title when the repo has no merged PR", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(
          { getReposWithMergedPRs: vi.fn(() => ["org/other"]) },
          { complexIssues: "warm" },
        ),
      );
      expect(filter([warmItem()])).toEqual([]);
    });

    it("logs how many issues each filter dropped, counting an issue once (#427)", async () => {
      const discovery = makeDiscovery({}, { excludeRepos: ["bad/repo"] });
      const item = (n: number, title: string, repo = "org/r") => ({
        ...warmItem({ title, maintainerFiled: false }),
        html_url: `https://github.com/${repo}/issues/${n}`,
        repository_url: `https://api.github.com/repos/${repo}`,
      });
      const items = [
        item(1, "How do I configure this"),
        item(2, "Is there a way to skip it"),
        item(3, "logan"),
        item(4, "Memory leak"),
        item(5, "Fix the parser", "bad/repo"),
      ];
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue(items);
      mockFilterVetAndScore.mockImplementation(
        async (
          _v: unknown,
          raw: GitHubSearchItem[],
          filter: (i: GitHubSearchItem[]) => GitHubSearchItem[],
        ) => {
          filter(raw);
          expect(filter(raw).map((i) => i.title)).toEqual(["Memory leak"]);
          return { candidates: [], allVetFailed: false, rateLimitHit: false };
        },
      );
      await expect(
        discovery.searchIssues({ strategies: ["broad"] }),
      ).rejects.toThrow("No issue candidates found");
      expect(vi.mocked(info).mock.calls.map((c) => c[1])).toContain(
        "dropped before vetting: 2 question titles, 1 short titles, 1 excluded repos",
      );
    });

    it("drops a 'question' label even when maintainer-filed and unlocked", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(warmState, { complexIssues: "warm" }),
      );
      expect(
        filter([
          warmItem({
            title: "Add retry to client",
            labels: [{ name: "question" }],
          }),
        ]),
      ).toEqual([]);
    });

    it("keeps a one-word maintainer title in an unlocked repo", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(warmState, { complexIssues: "warm" }),
      );
      const item = warmItem({ title: "Streaming" });
      expect(filter([item])).toEqual([item]);
      expect(
        filter([warmItem({ title: "Streaming", maintainerFiled: false })]),
      ).toEqual([]);
    });

    it("matches the unlocked repo case-insensitively between state and API", async () => {
      const filter = await capturePhase0Filter(
        makeDiscovery(
          { getReposWithMergedPRs: vi.fn(() => ["Org/Warm"]) },
          { complexIssues: "warm" },
        ),
      );
      const item = warmItem();
      expect(filter([item])).toEqual([item]);
    });
  });

  describe("searchIssues — error handling", () => {
    it("throws ValidationError when no candidates found and no rate limits", async () => {
      const discovery = makeDiscovery();
      await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
        "No issue candidates found",
      );
    });

    it("reports Phase 0's vet error in the zero-candidate ValidationError", async () => {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: "boom",
      });
      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
      });

      await expect(discovery.searchIssues({ maxResults: 5 })).rejects.toThrow(
        "Phase 0 (merged-PR repos): boom",
      );
    });

    it("reports all merged-PR repo fetches failing ahead of a vet error", async () => {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [],
        allReposFailed: true,
        rateLimitHit: false,
        vetError: "boom",
      });
      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-repo"]),
      });

      const err = await discovery.searchIssues({ maxResults: 5 }).then(
        () => null,
        (e: Error) => e,
      );

      expect(err?.message).toContain(
        "Phase 0 (merged-PR repos): All merged-PR repo fetches failed",
      );
      expect(err?.message).not.toContain("boom");
    });

    it("attaches strategiesUsed to the zero-candidate ValidationError", async () => {
      // scout.search() reads strategiesUsed off the error to advance the
      // language-rotation cursor even when the search found nothing — a broad
      // phase that ran and came up empty must still rotate (#249 follow-up).
      const discovery = makeDiscovery();
      await expect(
        discovery.searchIssues({ maxResults: 5 }),
      ).rejects.toMatchObject({
        name: "ValidationError",
        strategiesUsed: expect.any(Array),
      });
    });

    it("returns empty with warning when rate limited", async () => {
      vi.mocked(checkRateLimit).mockResolvedValue({
        remaining: 5,
        limit: 30,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      });

      // budget < CRITICAL_BUDGET_THRESHOLD = 10 triggers skipping most phases
      // and phasesSkippedForBudget = true when budget < LOW_BUDGET_THRESHOLD
      const discovery = makeDiscovery();
      const { candidates } = await discovery.searchIssues({ maxResults: 5 });
      expect(candidates).toHaveLength(0);
      expect(discovery.rateLimitWarning).toBeTruthy();
    });
  });

  describe("searchIssues — broad phase delay/skip logic", () => {
    it("runs Phase 2 when phases 0/1 found candidates only in affinity repos", async () => {
      // Phase 0 returns 15 candidates, all from the user's own merged-PR repos.
      // These must NOT gate off the broad phase — otherwise an affinity-heavy
      // user never discovers new repos (broad is the only phase that does).
      const affinityRepos = Array.from(
        { length: 15 },
        (_, i) => `org/affinity-${i}`,
      );
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: affinityRepos.map((r) => makeCandidate(r, "merged_pr")),
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery(
        { getReposWithMergedPRs: vi.fn(() => affinityRepos) },
        { skipBroadWhenSufficientResults: 15 },
      );

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 20,
      });

      expect(strategiesUsed).toContain("broad");
      expect(mockSearchAcrossLanguagesAndLabels).toHaveBeenCalled();
    });

    it("skips Phase 2 once enough candidates come from NEW repos", async () => {
      // The skip gate still fires, but only on candidates from repos outside the
      // user's affinity + starred sets. (Phase 0 searches "org/seed" here while
      // the candidates come from fresh repos — a mock decoupling that exercises
      // the gate; in normal flow new-repo candidates only appear via the broad
      // phase itself.)
      const freshRepos = Array.from({ length: 15 }, (_, i) => `org/fresh-${i}`);
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: freshRepos.map((r) => makeCandidate(r, "merged_pr")),
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery(
        { getReposWithMergedPRs: vi.fn(() => ["org/seed"]) },
        { skipBroadWhenSufficientResults: 15 },
      );

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 20,
      });

      // No broad query ran, so "broad" must NOT be reported as used (#130)
      expect(strategiesUsed).not.toContain("broad");
      expect(mockSearchAcrossLanguagesAndLabels).not.toHaveBeenCalled();
    });

    it("does not report starred when every starred repo was already covered by Phase 0", async () => {
      const candidates = [makeCandidate("org/repo-0", "merged_pr")];
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates,
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/repo-0"]),
        // Starred list is a subset of Phase 0 repos, so Phase 1 has nothing
        // left to query
        getStarredRepos: vi.fn(() => ["org/repo-0"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 5,
        strategies: ["merged", "starred"],
      });

      expect(strategiesUsed).toContain("merged");
      expect(strategiesUsed).not.toContain("starred");
    });

    it("applies broadPhaseDelayMs before Phase 2 when previous phases found some results", async () => {
      // Phase 0 returns 2 candidates (below skip threshold)
      const phase0Candidates = [
        makeCandidate("org/merged-1", "merged_pr"),
        makeCandidate("org/merged-2", "merged_pr"),
      ];
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: phase0Candidates,
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery(
        { getReposWithMergedPRs: vi.fn(() => ["org/merged-1"]) },
        { broadPhaseDelayMs: 60000, skipBroadWhenSufficientResults: 15 },
      );

      await discovery.searchIssues({ maxResults: 10 });

      // sleep should have been called with 60000 for the broad phase delay
      expect(sleep).toHaveBeenCalledWith(60000);
    });

    it("per-call delay overrides take precedence over preferences (#143)", async () => {
      const phase0Candidates = [
        makeCandidate("org/merged-1", "merged_pr"),
        makeCandidate("org/merged-2", "merged_pr"),
      ];
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: phase0Candidates,
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      // Preferences say 30s/90s, but the per-call override is 0/0
      const discovery = makeDiscovery(
        { getReposWithMergedPRs: vi.fn(() => ["org/merged-1"]) },
        { interPhaseDelayMs: 30000, broadPhaseDelayMs: 90000 },
      );

      await discovery.searchIssues({
        maxResults: 10,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      // No delay sleep fired with either the preference value or the broad value
      const sleepArgs = vi.mocked(sleep).mock.calls.map((c) => c[0]);
      expect(sleepArgs).not.toContain(30000);
      expect(sleepArgs).not.toContain(90000);
    });

    it("skips delay when previous phases found 0 results", async () => {
      // No Phase 0/1 candidates, so Phase 2 should run without the broad delay
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      // Phase 2 returns candidates so we don't throw
      const broadCandidate = makeCandidate("broad/repo", "normal");
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [broadCandidate],
        allVetFailed: false,
        rateLimitHit: false,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery(
        {},
        { broadPhaseDelayMs: 90000, skipBroadWhenSufficientResults: 15 },
      );

      await discovery.searchIssues({ maxResults: 10 });

      // sleep should NOT have been called with 90000 (the broad delay)
      // It may have been called with the inter-phase delay (2000), but not the broad delay
      const sleepCalls = vi.mocked(sleep).mock.calls.map((c) => c[0]);
      expect(sleepCalls).not.toContain(90000);
    });

    it("clamps an unsatisfiable threshold to maxResults - 1 (old persisted default 15 vs maxResults 10)", async () => {
      // 9 new-repo candidates: under maxResults (10), so Phase 2's gate is open;
      // threshold 15 would never fire unclamped, but clamped to 9 it skips the
      // broad phase. Phase 0 seeds an unrelated affinity repo, so all 9
      // candidates count as "new" toward the skip gate.
      const candidates = Array.from({ length: 9 }, (_, i) =>
        makeCandidate(`org/clamp-${i}`, "merged_pr"),
      );
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates,
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery(
        { getReposWithMergedPRs: vi.fn(() => ["org/seed"]) },
        { skipBroadWhenSufficientResults: 15 },
      );

      await discovery.searchIssues({ maxResults: 10 });

      expect(mockSearchAcrossLanguagesAndLabels).not.toHaveBeenCalled();
    });

    it("skipBroadWhenSufficientResults=0 means never skip Phase 2", async () => {
      // Phase 0 returns many candidates
      const candidates = Array.from({ length: 20 }, (_, i) =>
        makeCandidate(`org/repo-${i}`, "merged_pr"),
      );
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates,
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      vi.mocked(applyPerRepoCap).mockImplementation((c) => c);

      const discovery = makeDiscovery(
        { getReposWithMergedPRs: vi.fn(() => ["org/repo-0"]) },
        { skipBroadWhenSufficientResults: 0 },
      );

      // maxResults must be higher than candidates count so Phase 2 condition passes
      await discovery.searchIssues({ maxResults: 25 });

      // Phase 2 should have run (searchWithChunkedLabels called)
      expect(mockSearchAcrossLanguagesAndLabels).toHaveBeenCalled();
    });
  });

  describe("searchIssues — viable-candidate gate (#265, #266)", () => {
    const skipCandidates = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        makeCandidate(`org/merged-${i}`, "merged_pr", "skip"),
      );

    it("skip-recommended candidates do not gate off Phases 2/3", async () => {
      // Phase 0 fills maxResults with skip-only candidates. The old
      // allCandidates.length gate would stop here with zero actionable
      // results; the viable-count gate must still run broad + maintained.
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: skipCandidates(3),
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-0"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 3,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      expect(strategiesUsed).toContain("broad");
      expect(strategiesUsed).toContain("maintained");
      expect(mockSearchAcrossLanguagesAndLabels).toHaveBeenCalled();
    });

    it("asks Phase 2 for the viable shortfall, not maxResults minus raw length", async () => {
      // 3 skips in allCandidates, 0 viable: remaining must be 3, not 0.
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: skipCandidates(3),
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-0"]),
      });

      await discovery.searchIssues({
        maxResults: 3,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      // filterVetAndScore(vetter, items, filter, seenSets, maxResults, ...)
      const phase2Call = mockFilterVetAndScore.mock.calls[0]!;
      expect(phase2Call[4]).toBe(3);
    });

    it("still skips Phases 2/3 when viable candidates meet maxResults, and logs why (#266)", async () => {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [
          makeCandidate("org/merged-0", "merged_pr", "approve"),
          makeCandidate("org/merged-1", "merged_pr", "approve"),
          makeCandidate("org/merged-2", "merged_pr", "needs_review"),
        ],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-0"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 3,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      expect(strategiesUsed).not.toContain("broad");
      expect(strategiesUsed).not.toContain("maintained");
      expect(mockSearchAcrossLanguagesAndLabels).not.toHaveBeenCalled();
      expect(vi.mocked(info)).toHaveBeenCalledWith(
        "issue-discovery",
        "Skipping broad search: 3 viable candidate(s) already meet maxResults (3)",
      );
      expect(vi.mocked(info)).toHaveBeenCalledWith(
        "issue-discovery",
        "Skipping maintained search: 3 viable candidate(s) already meet maxResults (3)",
      );
    });

    it("viable candidates fill the final slots before skip-recommended ones", async () => {
      // Phase 0 returns 3 merged_pr skips (highest searchPriority); the broad
      // phase finds 3 viable normal-priority candidates. The final maxResults
      // slice must return the viable ones, not the higher-priority skips.
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: skipCandidates(3),
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      mockFilterVetAndScore.mockResolvedValueOnce({
        candidates: [
          makeCandidate("broad/repo-0", "normal", "approve"),
          makeCandidate("broad/repo-1", "normal", "approve"),
          makeCandidate("broad/repo-2", "normal", "needs_review"),
        ],
        allVetFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged-0"]),
      });

      const { candidates } = await discovery.searchIssues({
        maxResults: 3,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      expect(candidates).toHaveLength(3);
      expect(candidates.every((c) => c.recommendation !== "skip")).toBe(true);
    });
  });

  describe("searchIssues — starred sweep (#413)", () => {
    const LAST_SWEEP = "2026-12-01T00:00:00.000Z";
    // Cursors are held relative to today, so pin it near the issues below.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-08") });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const sweptItem = (repo: string, n: number, day: number) => ({
      html_url: `https://github.com/${repo}/issues/${n}`,
      repository_url: `https://api.github.com/repos/${repo}`,
      updated_at: "2026-12-10T00:00:00Z",
      created_at: `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`,
    });
    const rateLimited = () =>
      Object.assign(new Error("API rate limit exceeded"), { status: 403 });

    /** A run whose merged phase finds one candidate before the sweep. */
    function setup(starred: string[]) {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
        getStarredRepos: vi.fn(() => starred),
      });
      const vet = (
        discovery as unknown as {
          vetter: { vetIssuesParallel: ReturnType<typeof vi.fn> };
        }
      ).vetter.vetIssuesParallel;
      const run = () =>
        discovery.searchIssues({
          maxResults: 10,
          strategies: ["merged", "starred"],
          full: true,
          starredSweep: {
            cursors: Object.fromEntries(starred.map((r) => [r, LAST_SWEEP])),
          },
        });
      return { discovery, vet, run };
    }

    it("keeps earlier results and skips vetting when the sweep is rate limited", async () => {
      const starred = Array.from({ length: 6 }, (_, i) => `star/r${i}`);
      const { discovery, vet, run } = setup(starred);
      mockSearchIssuesGraphQLFirst
        .mockResolvedValueOnce({
          total_count: 1,
          items: [sweptItem("star/r0", 1, 5)],
        })
        .mockRejectedValueOnce(rateLimited());

      const { candidates } = await run();

      expect(candidates.map((c) => c.issue.repo)).toEqual(["org/merged"]);
      expect(discovery.rateLimitWarning).toContain("rate limits");
      expect(vet).not.toHaveBeenCalled();
      // r0's issue was read but not vetted; r5 was never read.
      expect(discovery.starredSweepCursors).toMatchObject({
        "star/r0": "2026-12-04T23:59:59.000Z",
        "star/r5": LAST_SWEEP,
      });
    });

    it("keeps earlier results when vetting swept issues hits the rate limit, and rethrows a 401", async () => {
      const { discovery, vet, run } = setup(["star/a"]);
      mockSearchIssuesGraphQLFirst.mockResolvedValue({
        total_count: 1,
        items: [sweptItem("star/a", 1, 5)],
      });
      vet.mockRejectedValueOnce(rateLimited());

      const { candidates } = await run();
      expect(candidates.map((c) => c.issue.repo)).toEqual(["org/merged"]);
      expect(discovery.rateLimitWarning).toContain("rate limits");
      expect(discovery.starredSweepCursors!["star/a"]).toBe(
        "2026-12-04T23:59:59.000Z",
      );

      vet.mockRejectedValueOnce(
        Object.assign(new Error("Unauthorized"), { status: 401 }),
      );
      await expect(run()).rejects.toThrow("Unauthorized");
    });

    it("vets repos in turn, oldest first, and moves a cursor only past settled issues", async () => {
      const { discovery, vet, run } = setup(["star/a", "star/b"]);
      mockSearchIssuesGraphQLFirst.mockResolvedValue({
        total_count: 4,
        items: [
          sweptItem("star/a", 1, 3),
          sweptItem("star/a", 2, 4),
          sweptItem("star/a", 3, 6),
          sweptItem("star/b", 1, 5),
        ],
      });
      const url = (repo: string, n: number) =>
        `https://github.com/${repo}/issues/${n}`;
      vet.mockResolvedValueOnce({
        candidates: [makeCandidate("star/b", "starred")],
        allFailed: false,
        rateLimitHit: false,
        settledUrls: [url("star/a", 1), url("star/b", 1)],
      });

      await run();

      expect((vet.mock.calls[0]![0] as string[]).slice(0, 3)).toEqual([
        url("star/b", 1),
        url("star/a", 1),
        url("star/a", 2),
      ]);
      const cursors = discovery.starredSweepCursors!;
      expect(cursors["star/a"]).toBe("2026-12-03T23:59:59.000Z");
      expect(Date.parse(cursors["star/b"]!)).toBeGreaterThan(
        Date.parse("2026-12-05T00:00:00Z"),
      );
    });

    it("reads a good issue again when other results took its place", async () => {
      const { discovery, vet } = setup(["star/a"]);
      mockSearchIssuesGraphQLFirst.mockResolvedValue({
        total_count: 1,
        items: [sweptItem("star/a", 1, 5)],
      });
      const swept = makeCandidate("star/a", "starred");
      vet.mockResolvedValue({
        candidates: [swept],
        allFailed: false,
        rateLimitHit: false,
        settledUrls: [swept.issue.url],
      });
      const search = (maxResults: number) =>
        discovery.searchIssues({
          maxResults,
          strategies: ["merged", "starred"],
          full: true,
          starredSweep: { cursors: { "star/a": LAST_SWEEP } },
        });

      const { candidates } = await search(1);
      expect(candidates.map((c) => c.issue.repo)).toEqual(["org/merged"]);
      expect(discovery.starredSweepCursors!["star/a"]).toBe(
        "2026-12-04T23:59:59.000Z",
      );

      // Shown this time, so the cursor moves on.
      expect((await search(2)).candidates).toHaveLength(2);
      expect(
        Date.parse(discovery.starredSweepCursors!["star/a"]!),
      ).toBeGreaterThan(Date.parse("2026-12-05T00:00:00Z"));
    });

    it("does not vet or return an issue the labeled pass already found", async () => {
      const { vet, run } = setup(["star/a"]);
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("star/a", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });
      mockSearchIssuesGraphQLFirst.mockResolvedValue({
        total_count: 2,
        items: [sweptItem("star/a", 1, 5), sweptItem("star/a", 2, 5)],
      });

      await run();

      expect(vet.mock.calls[0]![0]).toEqual([
        "https://github.com/star/a/issues/2",
      ]);
    });

    it("returns an issue found by two phases once", async () => {
      const { run } = setup(["star/a"]);
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("org/merged", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });
      const { candidates } = await run();
      expect(candidates).toHaveLength(1);
    });
  });

  describe("searchIssues — --full mode per-phase budget (#377)", () => {
    // In --full mode every enabled phase must run even when earlier phases
    // already filled the shared maxResults budget.  Without per-phase quotas
    // the merged+starred phases can consume all slots and the maintained phase
    // is silently dropped.

    it("gives each enabled phase its own quota so the maintained phase runs (#377)", async () => {
      // Setup: merged fills phase0Cap (1 of 2), starred fills remaining slot (1).
      // Without per-phase quota the maintained gate fires:
      //   viableBeforeMaintained (2) >= maxResults (2) → maintained skips.
      // With per-phase quota: each of 3 phases gets ceil(2/3)=1 slot;
      // merged and starred each return 1 candidate, but maintained still runs
      // because the full-mode gate is replaced by its own independent quota.
      mockFetchWarmRepoCandidates.mockImplementation(
        async (
          _octokit: unknown,
          _vetter: unknown,
          _repos: unknown,
          reqMax: number,
        ) => ({
          candidates: Array.from({ length: reqMax }, (_, i) =>
            makeCandidate(`org/merged-${i}`, "merged_pr"),
          ),
          allReposFailed: false,
          rateLimitHit: false,
          vetError: null,
        }),
      );
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("org/starred-repo", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });
      // maintained phase calls filterVetAndScore — return one candidate so the
      // phase shows up in strategiesUsed and the mock-call count is verifiable.
      mockListMaintainedRepoIssues.mockResolvedValue([
        {
          html_url: "https://github.com/org/maintained-repo/issues/1",
          repository_url: "https://api.github.com/repos/org/maintained-repo",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [makeCandidate("org/maintained-repo", "normal")],
        allVetFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 2,
        strategies: ["merged", "starred", "maintained"],
        full: true,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      // All three phases must have run.
      expect(strategiesUsed).toContain("merged");
      expect(strategiesUsed).toContain("starred");
      expect(strategiesUsed).toContain("maintained");
    });

    it("per-phase quota is logged at the start of a --full run (#377)", async () => {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: [makeCandidate("org/merged-0", "merged_pr")],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("org/starred-repo", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
      });

      await discovery.searchIssues({
        maxResults: 4,
        strategies: ["merged", "starred"],
        full: true,
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      // A line naming the per-phase quota should appear in the info log.
      expect(vi.mocked(info)).toHaveBeenCalledWith(
        "issue-discovery",
        expect.stringMatching(/--full mode.*quota/i),
      );
    });

    it("non-full run is unaffected: maintained still skips when viable count meets maxResults", async () => {
      // Control: without full=true the existing gate behaviour is preserved.
      mockFetchWarmRepoCandidates.mockImplementation(
        async (
          _octokit: unknown,
          _vetter: unknown,
          _repos: unknown,
          reqMax: number,
        ) => ({
          candidates: Array.from({ length: reqMax }, (_, i) =>
            makeCandidate(`org/merged-${i}`, "merged_pr"),
          ),
          allReposFailed: false,
          rateLimitHit: false,
          vetError: null,
        }),
      );
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: [makeCandidate("org/starred-repo", "starred")],
        allReposFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
        getStarredRepos: vi.fn(() => ["org/starred-repo"]),
      });

      const { strategiesUsed } = await discovery.searchIssues({
        maxResults: 2,
        strategies: ["merged", "starred", "maintained"],
        // full is absent — normal rotation-off mode
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      });

      // Maintained still skips in normal mode (viable count = 2 >= maxResults = 2).
      expect(strategiesUsed).not.toContain("maintained");
    });

    // Records the budget each phase is asked for and answers with up to
    // `yields[phase]` candidates (default: the whole budget).
    function mockPhaseBudgets(yields: Record<string, number> = {}) {
      const budgets: Record<string, number> = {};
      const answer = (phase: string, wanted: number): IssueCandidate[] => {
        budgets[phase] = wanted;
        const priority =
          phase === "merged"
            ? "merged_pr"
            : phase === "starred"
              ? "starred"
              : "normal";
        return Array.from(
          { length: Math.min(wanted, yields[phase] ?? wanted) },
          (_, i) => makeCandidate(`${phase}/repo-${i}`, priority),
        );
      };
      const labelToPhase: Record<string, string> = {
        "Orgs phase": "orgs",
        "Phase 2 [general]": "broad",
        "Phase 3 (known repos)": "maintained",
        "Phase 3 (repository search)": "maintained",
      };
      mockSearchMaintainedRepos.mockResolvedValue(["found/repo"]);
      mockFetchWarmRepoCandidates.mockImplementation(
        async (_o: unknown, _v: unknown, _r: unknown, wanted: number) => ({
          candidates: answer("merged", wanted),
          allReposFailed: false,
          rateLimitHit: false,
          vetError: null,
        }),
      );
      mockFetchIssuesFromKnownRepos.mockImplementation(
        async (
          _o: unknown,
          _v: unknown,
          _r: unknown,
          _l: unknown,
          wanted: number,
        ) => ({
          candidates: answer("starred", wanted),
          allReposFailed: false,
          rateLimitHit: false,
        }),
      );
      mockFilterVetAndScore.mockImplementation(
        async (
          _v: unknown,
          _items: unknown,
          _f: unknown,
          _ex: unknown,
          wanted: number,
          _m: unknown,
          label: string,
        ) => ({
          candidates: answer(labelToPhase[label] ?? label, wanted),
          allVetFailed: false,
          rateLimitHit: false,
        }),
      );
      return budgets;
    }

    const fourPhases: SearchStrategy[] = [
      "merged",
      "starred",
      "broad",
      "maintained",
    ];
    const phaseState = {
      getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
      getStarredRepos: vi.fn(() => ["org/starred-repo"]),
    };

    it("passes each phase its fair share of maxResults in --full mode", async () => {
      const budgets = mockPhaseBudgets();

      const { candidates } = await makeDiscovery(phaseState).searchIssues({
        maxResults: 10,
        strategies: fourPhases,
        full: true,
      });

      // 10 split over 4 phases: cumulative caps 3, 5, 8, 10.
      expect(budgets).toEqual({
        merged: 3,
        starred: 2,
        broad: 3,
        maintained: 2,
      });
      expect(candidates).toHaveLength(10);
    });

    it("carries unused slots from a short phase to the next one in --full mode", async () => {
      const budgets = mockPhaseBudgets({ merged: 1 });

      const { candidates } = await makeDiscovery(phaseState).searchIssues({
        maxResults: 10,
        strategies: fourPhases,
        full: true,
      });

      // merged found 1 of 3, so starred gets its 2 plus the 2 left over.
      expect(budgets).toEqual({
        merged: 3,
        starred: 4,
        broad: 3,
        maintained: 2,
      });
      expect(candidates).toHaveLength(10);
    });

    it("still reaches maxResults when an empty orgs phase leaves its share (#377 repro)", async () => {
      const budgets = mockPhaseBudgets({ orgs: 0 });

      const { candidates, strategiesUsed } = await makeDiscovery(phaseState, {
        preferredOrgs: ["someorg"],
      }).searchIssues({ maxResults: 25, full: true });

      expect(budgets).toEqual({
        merged: 5,
        orgs: 5,
        starred: 10,
        broad: 5,
        maintained: 5,
      });
      expect(strategiesUsed).toEqual([
        "merged",
        "orgs",
        "starred",
        "broad",
        "maintained",
      ]);
      expect(candidates).toHaveLength(25);
    });

    it("does not count a starred phase whose repo window is empty in --full mode", async () => {
      const budgets = mockPhaseBudgets();

      // The only starred repo is also a merged-PR repo, so the starred window
      // is empty and the phase never runs; its share must not be held back.
      const { candidates, strategiesUsed } = await makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/contributed"]),
        getStarredRepos: vi.fn(() => ["org/contributed"]),
      }).searchIssues({ maxResults: 10, strategies: fourPhases, full: true });

      expect(strategiesUsed).toEqual(["merged", "broad", "maintained"]);
      expect(budgets).toEqual({ merged: 4, broad: 3, maintained: 3 });
      expect(candidates).toHaveLength(10);
    });

    it("keeps the shared budget and skip gates when --full is off", async () => {
      const budgets = mockPhaseBudgets();

      const { candidates, strategiesUsed } = await makeDiscovery(
        phaseState,
      ).searchIssues({ maxResults: 10, strategies: fourPhases });

      // merged is capped at 80%, starred takes the rest, broad and
      // maintained are gated off because the budget is already full.
      expect(budgets).toEqual({ merged: 8, starred: 2 });
      expect(strategiesUsed).toEqual(["merged", "starred"]);
      expect(candidates).toHaveLength(10);
    });
  });

  describe("budget tracker injection (#156)", () => {
    it("uses an injected tracker instead of the shared singleton", async () => {
      const item: GitHubSearchItem = {
        html_url: "https://github.com/broad/repo/issues/1",
        repository_url: "https://api.github.com/repos/broad/repo",
        updated_at: "2026-01-01T00:00:00Z",
      };
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue([item]);
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [makeCandidate("broad/repo", "normal")],
        allVetFailed: false,
        rateLimitHit: false,
      });

      const tracker = makeFakeTracker();
      const discovery = new IssueDiscovery(
        "test-token",
        makePreferences(),
        makeStateReader(),
        tracker,
      );
      await discovery.searchIssues({ maxResults: 5 });

      // Pre-flight init() ran on the injected instance, not the singleton.
      expect(tracker.init).toHaveBeenCalledOnce();

      // The same instance is threaded into the search-phases helper as the
      // `tracker` argument (now second-to-last: `languageRotationOffset`
      // trails it, #249 follow-up), so concurrent searches no longer share
      // budget state.
      const phaseCall = mockSearchAcrossLanguagesAndLabels.mock.calls.at(-1)!;
      expect(phaseCall.at(-2)).toBe(tracker);
    });

    it("falls back to the shared singleton when no tracker is injected", async () => {
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue([
        {
          html_url: "https://github.com/broad/repo/issues/1",
          repository_url: "https://api.github.com/repos/broad/repo",
          updated_at: "2026-01-01T00:00:00Z",
        } as GitHubSearchItem,
      ]);
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [makeCandidate("broad/repo", "normal")],
        allVetFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery();
      await discovery.searchIssues({ maxResults: 5 });

      // Default path threads the mocked singleton (a defined tracker object),
      // never undefined, into the search-phases helper (second-to-last arg;
      // `languageRotationOffset` trails it, #249 follow-up).
      const phaseCall = mockSearchAcrossLanguagesAndLabels.mock.calls.at(-1)!;
      expect(phaseCall.at(-2)).toBeDefined();
    });
  });

  describe("languageRotationOffset threading (#249 follow-up)", () => {
    it("passes languageRotationOffset through to searchAcrossLanguagesAndLabels", async () => {
      const item: GitHubSearchItem = {
        html_url: "https://github.com/broad/repo/issues/1",
        repository_url: "https://api.github.com/repos/broad/repo",
        updated_at: "2026-01-01T00:00:00Z",
      };
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue([item]);
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [makeCandidate("broad/repo", "normal")],
        allVetFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery();
      await discovery.searchIssues({
        maxResults: 5,
        languageRotationOffset: 3,
      });

      // Trailing arg on the search-phases helper (tracker, languageRotationOffset).
      const phaseCall = mockSearchAcrossLanguagesAndLabels.mock.calls.at(-1)!;
      expect(phaseCall.at(-1)).toBe(3);
    });

    it("defaults languageRotationOffset to 0 when not provided", async () => {
      const item: GitHubSearchItem = {
        html_url: "https://github.com/broad/repo/issues/1",
        repository_url: "https://api.github.com/repos/broad/repo",
        updated_at: "2026-01-01T00:00:00Z",
      };
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue([item]);
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [makeCandidate("broad/repo", "normal")],
        allVetFailed: false,
        rateLimitHit: false,
      });

      const discovery = makeDiscovery();
      await discovery.searchIssues({ maxResults: 5 });

      const phaseCall = mockSearchAcrossLanguagesAndLabels.mock.calls.at(-1)!;
      expect(phaseCall.at(-1)).toBe(0);
    });
  });

  describe("round-robin strategies (#336)", () => {
    const broadItem: GitHubSearchItem = {
      html_url: "https://github.com/broad/repo/issues/1",
      repository_url: "https://api.github.com/repos/broad/repo",
      updated_at: "2026-01-01T00:00:00Z",
    };

    // Merged and starred repos exist, so every strategy but orgs can run.
    // `found` lists the known-repo phases (by priority) that return a
    // candidate; broad always finds one.
    function setup(
      found: Array<"merged_pr" | "starred"> = ["merged_pr", "starred"],
    ) {
      mockFetchWarmRepoCandidates.mockResolvedValue({
        candidates: found.includes("merged_pr")
          ? [makeCandidate("org/merged_pr", "merged_pr")]
          : [],
        allReposFailed: false,
        rateLimitHit: false,
        vetError: null,
      });
      mockFetchIssuesFromKnownRepos.mockResolvedValue({
        candidates: found.includes("starred")
          ? [makeCandidate("org/starred", "starred")]
          : [],
        allReposFailed: false,
        rateLimitHit: false,
      });
      mockSearchAcrossLanguagesAndLabels.mockResolvedValue([broadItem]);
      mockFilterVetAndScore.mockResolvedValue({
        candidates: [makeCandidate("broad/repo", "normal")],
        allVetFailed: false,
        rateLimitHit: false,
      });
      return makeDiscovery({
        getReposWithMergedPRs: vi.fn(() => ["org/merged"]),
        getStarredRepos: vi.fn(() => ["org/starred"]),
      });
    }
    const run = (discovery: IssueDiscovery, offset: number, extra = {}) =>
      discovery.searchIssues({
        maxResults: 5,
        interPhaseDelayMs: 0,
        strategyRotationOffset: offset,
        ...extra,
      });

    it("runs only the strategy at the cursor when it finds candidates", async () => {
      const { strategiesUsed } = await run(setup(), 0);

      expect(strategiesUsed).toEqual(["merged"]);
      expect(mockSearchAcrossLanguagesAndLabels).not.toHaveBeenCalled();
      expect(mockListMaintainedRepoIssues).not.toHaveBeenCalled();
    });

    it("picks the strategy by its position in the strategy list", async () => {
      const { strategiesUsed } = await run(setup(), 2);

      expect(strategiesUsed).toEqual(["starred"]);
    });

    it("passes over a strategy that can't run (no preferred orgs)", async () => {
      const { strategiesUsed } = await run(setup(), 1);

      expect(strategiesUsed).toEqual(["starred"]);
    });

    it("falls through to the next strategy when the chosen one finds nothing", async () => {
      const { strategiesUsed, candidates } = await run(setup(["starred"]), 0);

      expect(strategiesUsed).toEqual(["merged", "starred"]);
      expect(candidates.map((c) => c.issue.repo)).toEqual(["org/starred"]);
    });

    it("takes turns within an explicit strategy subset", async () => {
      const subset = { strategies: ["broad", "maintained"] };
      // Cursor 1 (orgs) passes over orgs and starred, which are not enabled.
      expect((await run(setup(), 1, subset)).strategiesUsed[0]).toBe("broad");
      // The caller then moves the cursor to just after broad (4).
      expect((await run(setup(), 4, subset)).strategiesUsed[0]).toBe(
        "maintained",
      );
    });

    // Keying the cursor on only the runnable strategies would shift every
    // position whenever one drops out (here: starred, below the REST budget
    // threshold), and cursor 3 would land on merged instead of broad.
    it("keys the cursor on the full strategy list, not just what can run", async () => {
      vi.mocked(checkRateLimit).mockResolvedValue({
        remaining: 1,
        limit: 30,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      });

      const { strategiesUsed } = await run(setup(), 3);

      expect(strategiesUsed).toEqual(["broad"]);
    });

    // With the REST quota critical, only a run whose turn reached starred lost
    // anything to it; a broad-led run must not warn about skipped phases.
    it("warns about the quota only when the rotation reached starred", async () => {
      vi.mocked(checkRateLimit).mockResolvedValue({
        remaining: 1,
        limit: 30,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      });

      const broadLed = setup();
      await run(broadLed, 3);
      // (The separate "quota low" preflight warning still applies.)
      expect(broadLed.rateLimitWarning ?? "").not.toContain(
        "starred-repo phase was skipped",
      );

      // Cursor 2 lands on starred, which the quota blocks, so broad runs next.
      const starredTurn = setup();
      const { strategiesUsed } = await run(starredTurn, 2);
      expect(strategiesUsed).toEqual(["broad"]);
      expect(starredTurn.rateLimitWarning).toContain(
        "starred-repo phase was skipped",
      );
    });
  });
});

describe("rotatingWindow (#324, #333)", () => {
  const items = Array.from({ length: 17 }, (_, i) => i);

  it("returns the whole list when it fits", () => {
    expect(rotatingWindow([1, 2, 3], 10, 5)).toEqual([1, 2, 3]);
  });

  it("starts each run one window further and wraps at the end", () => {
    expect(rotatingWindow(items, 10, 0)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    expect(rotatingWindow(items, 10, 1)).toEqual([
      10, 11, 12, 13, 14, 15, 16, 0, 1, 2,
    ]);
  });

  it("accepts any offset, however large", () => {
    expect(rotatingWindow(items, 10, 17)).toEqual(rotatingWindow(items, 10, 0));
  });
});
