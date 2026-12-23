import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IssueCandidate, ProjectHealth } from "./types.js";
import { calculateViabilityScore } from "./issue-scoring.js";

// ── Mocks ──────────────────────────────────────────────────────────

// Hoisted so both the errors-module mock's isRateLimitError and isAuthError
// share one fn, keeping their classifications consistent when tests flip it.
const mockIsRateLimitError = vi.hoisted(() => vi.fn((_e?: unknown) => false));

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./utils.js", () => ({
  parseGitHubUrl: vi.fn((url: string) => {
    const match = url.match(
      /github\.com\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)/,
    );
    if (!match) return null;
    return {
      owner: match[1],
      repo: match[2],
      type: match[3],
      number: parseInt(match[4], 10),
    };
  }),
}));

vi.mock("./errors.js", () => ({
  ValidationError: class ValidationError extends Error {
    code = "VALIDATION_ERROR";
    constructor(message: string) {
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
  isRateLimitError: mockIsRateLimitError,
  // Mirrors the real classification, deferring to the mocked
  // isRateLimitError so tests that flip it stay consistent (#290).
  isAuthError: vi.fn((e: unknown) => {
    const s =
      e && typeof e === "object" && "status" in e
        ? (e as { status: unknown }).status
        : undefined;
    return s === 401 || (s === 403 && !mockIsRateLimitError(e));
  }),
  // No-op by default: the prefetch path (#169) calls this on a GraphQL error;
  // these tests exercise the REST fallback, so nothing here is fatal.
  rethrowIfFatal: vi.fn(),
}));

vi.mock("./issue-scoring.js", () => ({
  calculateRepoQualityBonus: vi.fn(() => 5),
  calculateViabilityScore: vi.fn(() => 75),
}));

vi.mock("./category-mapping.js", () => ({
  repoBelongsToCategory: vi.fn(() => false),
}));

vi.mock("./issue-eligibility.js", () => ({
  checkNoExistingPR: vi
    .fn()
    .mockResolvedValue({ passed: true, linkedPR: null }),
  checkNotClaimed: vi.fn().mockResolvedValue({ passed: true }),
  checkUserMergedPRsInRepo: vi.fn().mockResolvedValue(0),
  analyzeRequirements: vi.fn(() => true),
  bodyClaimsIssue: vi.fn(() => false),
  // Imported by issue-graphql's merged-PR prefetch (#182) to build the cache
  // key it writes; keep it consistent with the real implementation's shape.
  mergedPRsCacheKey: (owner: string, repo: string) =>
    `v1:merged-prs:${owner}/${repo}`,
}));

vi.mock("./repo-health.js", () => ({
  checkProjectHealth: vi.fn().mockResolvedValue({
    repo: "owner/repo",
    lastCommitAt: new Date().toISOString(),
    daysSinceLastCommit: 1,
    openIssuesCount: 10,
    avgIssueResponseDays: 2,
    ciStatus: "passing",
    isActive: true,
    stargazersCount: 500,
    forksCount: 50,
    recentMergedPRCount: 20,
    recentMergeRate: 0.9,
  } satisfies ProjectHealth),
  fetchContributionGuidelines: vi.fn().mockResolvedValue({
    url: "https://github.com/owner/repo/blob/main/CONTRIBUTING.md",
    content: "Please read before contributing.",
  }),
}));

vi.mock("./anti-llm-policy.js", () => ({
  fetchAndScanAntiLLMPolicy: vi.fn().mockResolvedValue({
    matched: false,
    matchedKeywords: [],
    sourceFile: null,
  }),
}));

vi.mock("./http-cache.js", () => ({
  versionedCacheKey: (key: string) => key,
  getHttpCache: vi.fn(() => ({
    getIfFresh: vi.fn(() => null),
    set: vi.fn(),
  })),
}));

import { IssueVetter, type ScoutStateReader } from "./issue-vetting.js";
import type { PrefetchedIssueCore } from "./issue-graphql.js";
import {
  checkNoExistingPR,
  checkNotClaimed,
  checkUserMergedPRsInRepo,
  analyzeRequirements,
} from "./issue-eligibility.js";
import {
  checkProjectHealth,
  fetchContributionGuidelines,
} from "./repo-health.js";
import { fetchAndScanAntiLLMPolicy } from "./anti-llm-policy.js";
import { repoBelongsToCategory } from "./category-mapping.js";
import { isRateLimitError } from "./errors.js";
import { getHttpCache } from "./http-cache.js";
import type { Octokit } from "@octokit/rest";

// ── Helpers ────────────────────────────────────────────────────────

function makeStubStateReader(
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

function makeMockOctokit(): Octokit {
  return {
    issues: {
      get: vi.fn().mockResolvedValue({
        data: {
          id: 123,
          html_url: "https://github.com/owner/repo/issues/1",
          title: "Fix the bug",
          body: "1. Steps to reproduce\n2. Expected\n```js\ncode\n```",
          comments: 3,
          labels: [{ name: "bug" }],
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-03-01T00:00:00Z",
        },
      }),
    },
    // Default: an empty batch response so the #169 prefetch resolves no
    // aliases and every issue falls back to the REST `issues.get` above.
    // Tests exercising the prefetch path supply their own graphql mock.
    graphql: vi.fn().mockResolvedValue({}),
  } as unknown as Octokit;
}

function makeVetter(
  stateOverrides: Partial<ScoutStateReader> = {},
): IssueVetter {
  const octokit = makeMockOctokit();
  const stateReader = makeStubStateReader(stateOverrides);
  return new IssueVetter(octokit, stateReader);
}

const VALID_ISSUE_URL = "https://github.com/owner/repo/issues/1";

// ── vetIssue ──────────────────────────────────────────────────────

describe("IssueVetter", () => {
  beforeEach(() => {
    vi.restoreAllMocks();

    // Re-establish default mock implementations after restoreAllMocks
    vi.mocked(checkNoExistingPR).mockResolvedValue({
      passed: true,
      linkedPR: null,
    });
    vi.mocked(checkNotClaimed).mockResolvedValue({ passed: true });
    vi.mocked(checkUserMergedPRsInRepo).mockResolvedValue(0);
    vi.mocked(analyzeRequirements).mockReturnValue(true);
    vi.mocked(checkProjectHealth).mockResolvedValue({
      repo: "owner/repo",
      lastCommitAt: new Date().toISOString(),
      daysSinceLastCommit: 1,
      openIssuesCount: 10,
      avgIssueResponseDays: 2,
      ciStatus: "passing",
      isActive: true,
      stargazersCount: 500,
      forksCount: 50,
      recentMergedPRCount: 20,
      recentMergeRate: 0.9,
    });
    vi.mocked(fetchContributionGuidelines).mockResolvedValue({
      url: "https://github.com/owner/repo/blob/main/CONTRIBUTING.md",
      content: "Please read before contributing.",
    });
    vi.mocked(fetchAndScanAntiLLMPolicy).mockResolvedValue({
      matched: false,
      matchedKeywords: [],
      sourceFile: null,
    });
    vi.mocked(repoBelongsToCategory).mockReturnValue(false);
    vi.mocked(isRateLimitError).mockReturnValue(false);
    vi.mocked(getHttpCache).mockReturnValue({
      getIfFresh: vi.fn(() => null),
      set: vi.fn(),
    } as unknown as ReturnType<typeof getHttpCache>);
  });

  describe("vetIssue", () => {
    function installCacheSpy(): ReturnType<typeof vi.fn> {
      const cacheSet = vi.fn();
      vi.mocked(getHttpCache).mockReturnValue({
        getIfFresh: vi.fn(() => null),
        set: cacheSet,
      } as unknown as ReturnType<typeof getHttpCache>);
      return cacheSet;
    }

    it("caches the result when all checks are conclusive", async () => {
      const cacheSet = installCacheSpy();
      const vetter = makeVetter();
      await vetter.vetIssue(VALID_ISSUE_URL);
      expect(cacheSet).toHaveBeenCalledTimes(1);
    });

    it("does not cache a result built on an inconclusive claim check", async () => {
      const cacheSet = installCacheSpy();
      vi.mocked(checkNotClaimed).mockResolvedValueOnce({
        passed: true,
        inconclusive: true,
        reason: "Network error",
      });
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      // The degraded verdict must not be pinned for the cache TTL
      expect(result.recommendation).toBe("needs_review");
      expect(result.availabilityUnknown).toBe("Network error");
      expect(cacheSet).not.toHaveBeenCalled();
    });

    it("neither approves nor caches when the AI-policy probe failed (#416)", async () => {
      const cacheSet = installCacheSpy();
      vi.mocked(fetchAndScanAntiLLMPolicy).mockResolvedValue({
        matched: false,
        matchedKeywords: [],
        sourceFile: null,
        inconclusive: true,
      });
      const result = await makeVetter().vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("needs_review");
      expect(result.vettingResult.notes).toContain(
        "Could not verify the repo's AI contribution policy",
      );
      expect(cacheSet).not.toHaveBeenCalled();
    });

    it("does not cache when the merged-PR count check transiently failed", async () => {
      const cacheSet = installCacheSpy();
      vi.mocked(checkUserMergedPRsInRepo).mockResolvedValueOnce(null);
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      // Scored as zero merged PRs, but the verdict must not be pinned
      expect(result.recommendation).toBe("needs_review");
      expect(cacheSet).not.toHaveBeenCalled();
    });

    it("does not cache a result when the project health check failed", async () => {
      const cacheSet = installCacheSpy();
      vi.mocked(checkProjectHealth).mockResolvedValueOnce({
        repo: "owner/repo",
        lastCommitAt: null,
        daysSinceLastCommit: null,
        openIssuesCount: 0,
        avgIssueResponseDays: null,
        ciStatus: "unknown",
        isActive: false,
        checkFailed: true,
        failureReason: "Server error",
      });
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(cacheSet).not.toHaveBeenCalled();
      // An outage says nothing about the project: not a failed check.
      expect(result.vettingResult.checks.projectActive).toBe(true);
      expect(result.vettingResult.passedAllChecks).toBe(true);
      expect(result.reasonsToSkip).not.toContain("Inactive project");
      expect(result.recommendation).toBe("needs_review");
    });

    it("passes the stored closed-without-merge count into scoring (#125)", async () => {
      installCacheSpy();
      const vetter = makeVetter({
        getClosedWithoutMergeCount: vi.fn(() => 2),
      });
      await vetter.vetIssue(VALID_ISSUE_URL);
      expect(vi.mocked(calculateViabilityScore)).toHaveBeenCalledWith(
        expect.objectContaining({ closedWithoutMergeCount: 2 }),
      );
    });

    it("defaults the closed-without-merge count to 0 when the reader lacks the method", async () => {
      installCacheSpy();
      const vetter = makeVetter();
      await vetter.vetIssue(VALID_ISSUE_URL);
      expect(vi.mocked(calculateViabilityScore)).toHaveBeenCalledWith(
        expect.objectContaining({ closedWithoutMergeCount: 0 }),
      );
    });

    it("recommends approve when all checks pass", async () => {
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("approve");
      expect(result.vettingResult.passedAllChecks).toBe(true);
      expect(result.viabilityScore).toBeGreaterThan(0);
      expect(result.issueState).toBe("open");
      expect(result).not.toHaveProperty("availabilityUnknown");
    });

    it("uses a prefetched core instead of calling issues.get (#169)", async () => {
      const octokit = makeMockOctokit();
      const getSpy = (
        octokit as unknown as { issues: { get: ReturnType<typeof vi.fn> } }
      ).issues.get;
      const vetter = new IssueVetter(octokit, makeStubStateReader());

      const result = await vetter.vetIssue(VALID_ISSUE_URL, {
        prefetched: {
          id: 999,
          title: "Prefetched title",
          body: "1. repro\n2. expected\n```js\ncode\n```",
          state: "open",
          labels: ["enhancement"],
          commentCount: 0,
          createdAt: "2026-02-01T00:00:00Z",
          updatedAt: "2026-04-01T00:00:00Z",
        },
      });

      expect(getSpy).not.toHaveBeenCalled();
      expect(result.issue.id).toBe(999);
      expect(result.issue.title).toBe("Prefetched title");
      expect(result.issue.labels).toEqual(["enhancement"]);
      expect(result.issue.updatedAt).toBe("2026-04-01T00:00:00Z");
    });

    describe("assignees (#424)", () => {
      const vetAssigned = (assignees: string[], username: string) =>
        makeVetter({ getGitHubUsername: vi.fn(() => username) }).vetIssue(
          VALID_ISSUE_URL,
          { prefetched: assignedCore(assignees) },
        );
      const assignedCore = (assignees: string[]): PrefetchedIssueCore => ({
        id: 7,
        title: "Fix the bug",
        body: "1. repro\n2. expected\n```js\ncode\n```",
        state: "open",
        labels: [],
        commentCount: 0,
        createdAt: "2026-02-01T00:00:00Z",
        updatedAt: "2026-04-01T00:00:00Z",
        assignees,
      });

      it.each([
        [["alice"], "octocat"],
        [["OctoCat", "alice"], "octocat"],
        [["alice"], ""],
      ])("assigned to %j is a claim for user %j", async (assignees, user) => {
        const result = await vetAssigned(assignees, user);
        expect(result.vettingResult.checks.notClaimed).toBe(false);
        expect(result.recommendation).toBe("needs_review");
        expect(result.reasonsToSkip).toContain("Already claimed");
      });

      it.each([[["OctoCat"]], [[]]])(
        "assigned to %j is free for octocat",
        async (assignees) => {
          const result = await vetAssigned(assignees, "octocat");
          expect(result.vettingResult.checks.notClaimed).toBe(true);
          expect(result.recommendation).toBe("approve");
        },
      );

      it("reads assignees from the REST fetch too", async () => {
        const octokit = makeMockOctokit();
        const get = vi.mocked(octokit.issues.get);
        const { data } = await get();
        get.mockResolvedValue({
          data: { ...data, assignees: [{ login: "alice" }] },
        } as never);
        const result = await new IssueVetter(
          octokit,
          makeStubStateReader(),
        ).vetIssue(VALID_ISSUE_URL);
        expect(result.vettingResult.checks.notClaimed).toBe(false);
      });
    });

    it("hard-skips an issue filed by a bot-typed account", async () => {
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL, {
        prefetched: {
          id: 7,
          title: "ci-fix: flaky test",
          body: "1. repro\n2. expected\n```js\ncode\n```",
          state: "open",
          labels: [],
          commentCount: 0,
          createdAt: "2026-02-01T00:00:00Z",
          updatedAt: "2026-04-01T00:00:00Z",
          authorLogin: "ci[bot]",
          authorIsBot: true,
        },
      });
      expect(result.recommendation).toBe("skip");
      expect(result.reasonsToSkip).toContain("Filed by a bot account");
    });

    it("does not treat the user's own offer in the body as a reporter claim", async () => {
      const { bodyClaimsIssue } = await import("./issue-eligibility.js");
      vi.mocked(bodyClaimsIssue).mockReturnValueOnce(true);
      const vetter = makeVetter({ getGitHubUsername: vi.fn(() => "octocat") });
      const result = await vetter.vetIssue(VALID_ISSUE_URL, {
        prefetched: {
          id: 8,
          title: "My own issue",
          body: "I'm happy to open a PR. 1. repro\n2. expected\n```js\ncode\n```",
          state: "open",
          labels: [],
          commentCount: 0,
          createdAt: "2026-02-01T00:00:00Z",
          updatedAt: "2026-04-01T00:00:00Z",
          authorLogin: "OctoCat",
        },
      });
      expect(result.reasonsToSkip).not.toContain(
        "Reporter offered to send the fix",
      );
    });

    it("tells the claim check who the user is (#426)", async () => {
      await makeVetter({ getGitHubUsername: vi.fn(() => "octocat") }).vetIssue(
        VALID_ISSUE_URL,
      );
      expect(vi.mocked(checkNotClaimed).mock.lastCall?.[5]).toBe("octocat");
    });

    it("treats a prefetched closed core as skip (#169)", async () => {
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL, {
        prefetched: {
          id: 1,
          title: "Done",
          body: "done",
          state: "closed",
          labels: [],
          commentCount: 0,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-03-01T00:00:00Z",
        },
      });
      expect(result.issueState).toBe("closed");
      expect(result.recommendation).toBe("skip");
    });

    it("marks a closed issue as skip with issueState closed (#120)", async () => {
      const octokit = makeMockOctokit();
      (
        octokit as unknown as {
          issues: { get: ReturnType<typeof vi.fn> };
        }
      ).issues.get.mockResolvedValueOnce({
        data: {
          id: 123,
          html_url: "https://github.com/owner/repo/issues/1",
          title: "Already fixed",
          body: "done",
          state: "closed",
          comments: 0,
          labels: [],
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-03-01T00:00:00Z",
        },
      });
      const vetter = new IssueVetter(octokit, makeStubStateReader());

      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.issueState).toBe("closed");
      expect(result.recommendation).toBe("skip");
      expect(result.reasonsToSkip).toContain("Issue is closed");
    });

    it("recommends skip when an existing PR is found", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: false,
        linkedPR: null,
      });
      vi.mocked(checkNotClaimed).mockResolvedValueOnce({ passed: false });
      vi.mocked(analyzeRequirements).mockReturnValueOnce(false);
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("skip");
      expect(result.reasonsToSkip).toContain("Has existing PR");
    });

    it("recommends skip when issue is claimed", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: false,
        linkedPR: null,
      });
      vi.mocked(checkNotClaimed).mockResolvedValueOnce({ passed: false });
      vi.mocked(analyzeRequirements).mockReturnValueOnce(false);
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("skip");
      expect(result.reasonsToSkip).toContain("Already claimed");
    });

    it("recommends skip when 2+ skip reasons exist", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: false,
        linkedPR: null,
      });
      vi.mocked(checkNotClaimed).mockResolvedValueOnce({ passed: false });
      vi.mocked(analyzeRequirements).mockReturnValueOnce(false);
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      // Has existing PR + Already claimed + Unclear requirements = 3 reasons
      expect(result.recommendation).toBe("skip");
      expect(result.reasonsToSkip.length).toBeGreaterThanOrEqual(2);
    });

    it("downgrades approve to needs_review when checks are inconclusive", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: true,
        inconclusive: true,
        reason: "API error",
        linkedPR: null,
      });
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("needs_review");
      expect(result.vettingResult.notes).toContain(
        "Recommendation downgraded: one or more checks were inconclusive",
      );
    });

    it("approves past a lapsed claim with a note, unless a PR is open (#448)", async () => {
      vi.mocked(checkNotClaimed).mockResolvedValue({
        passed: true,
        staleClaimDays: 210,
      });
      const lapsed = await makeVetter().vetIssue(VALID_ISSUE_URL);
      expect(lapsed.recommendation).toBe("approve");
      expect(lapsed.vettingResult.notes).toContain(
        "Claimed 7 months ago, no open PR; ask first",
      );

      vi.mocked(checkNoExistingPR).mockResolvedValue({
        passed: false,
        linkedPR: {
          number: 9,
          author: "alice",
          state: "open",
          merged: false,
          url: "https://github.com/owner/repo/pull/9",
        },
      });
      const live = await makeVetter().vetIssue(VALID_ISSUE_URL);
      expect(live.vettingResult.checks.notClaimed).toBe(false);
    });

    it("approves an issue reopened after a merged PR, with a note", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: true,
        linkedPR: null,
        mergedBeforeReopen: 9,
      });
      const result = await makeVetter().vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("approve");
      expect(result.vettingResult.notes).toContain(
        "Reopened after PR #9 was merged; check what that fix missed",
      );
    });

    it("rejects a pull request given as an issue URL (#439)", async () => {
      const octokit = makeMockOctokit();
      const get = vi.mocked(octokit.issues.get);
      const { data } = await get();
      get.mockResolvedValue({
        data: { ...data, pull_request: { url: "u" } },
      } as never);
      await expect(
        new IssueVetter(octokit, makeStubStateReader()).vetIssue(
          VALID_ISSUE_URL,
        ),
      ).rejects.toThrow(
        "https://github.com/owner/repo/pull/1 is a pull request",
      );
    });

    it("throws ValidationError for invalid URL", async () => {
      const vetter = makeVetter();
      await expect(vetter.vetIssue("not-a-url")).rejects.toThrow(
        "Invalid issue URL",
      );
    });

    it("propagates linkedPR metadata from checkNoExistingPR onto vettingResult", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: false,
        linkedPR: {
          number: 99,
          author: "alice",
          state: "open",
          merged: false,
          url: "https://github.com/owner/repo/pull/99",
        },
      });
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.vettingResult.linkedPR).toEqual({
        number: 99,
        author: "alice",
        state: "open",
        merged: false,
        url: "https://github.com/owner/repo/pull/99",
      });
    });

    it("sets vettingResult.linkedPR to null when no linked PR exists", async () => {
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.vettingResult.linkedPR).toBeNull();
    });

    it("classifies the user's own open PR as 'you're already on it' (#166)", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: false,
        linkedPR: {
          number: 99,
          author: "octocat",
          state: "open",
          merged: false,
          url: "https://github.com/owner/repo/pull/99",
        },
      });
      const vetter = makeVetter({
        getGitHubUsername: vi.fn(() => "OctoCat"), // case-insensitive match
      });
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("skip");
      expect(result.reasonsToSkip).toContain("You already have a PR in flight");
      expect(result.reasonsToSkip).not.toContain("Has existing PR");
    });

    it("does not call the user's own closed PR one in flight", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: false,
        linkedPR: {
          number: 99,
          author: "octocat",
          state: "closed",
          merged: false,
          url: "https://github.com/owner/repo/pull/99",
        },
      });
      const vetter = makeVetter({ getGitHubUsername: () => "octocat" });
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("skip");
      expect(result.reasonsToSkip).not.toContain(
        "You already have a PR in flight",
      );
    });

    it("treats a competing PR (different author) as existing-PR competition", async () => {
      vi.mocked(checkNoExistingPR).mockResolvedValueOnce({
        passed: false,
        linkedPR: {
          number: 99,
          author: "someone-else",
          state: "open",
          merged: false,
          url: "https://github.com/owner/repo/pull/99",
        },
      });
      const vetter = makeVetter({
        getGitHubUsername: vi.fn(() => "octocat"),
      });
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.reasonsToSkip).toContain("Has existing PR");
      expect(result.reasonsToSkip).not.toContain(
        "You already have a PR in flight",
      );
    });

    it("attaches antiLLMPolicy default (no match) when scan finds nothing", async () => {
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.antiLLMPolicy).toEqual({
        matched: false,
        matchedKeywords: [],
        sourceFile: null,
      });
    });

    it("attaches antiLLMPolicy match metadata when scan finds anti-LLM keywords", async () => {
      vi.mocked(fetchAndScanAntiLLMPolicy).mockResolvedValueOnce({
        matched: true,
        matchedKeywords: ["no ai-generated", "human-authored only"],
        sourceFile: "CONTRIBUTING.md",
      });
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.antiLLMPolicy).toEqual({
        matched: true,
        matchedKeywords: ["no ai-generated", "human-authored only"],
        sourceFile: "CONTRIBUTING.md",
      });
      expect(result.recommendation).toBe("needs_review");
      expect(result.reasonsToSkip).toContain(
        "AI contribution policy in CONTRIBUTING.md",
      );
    });

    it("does not approve an issue whose author looks like a bot", async () => {
      const octokit = makeMockOctokit();
      const { data } = await octokit.issues.get();
      vi.mocked(octokit.issues.get).mockResolvedValue({
        data: { ...data, user: { login: "triage-bot", type: "User" } },
      } as never);
      const vetter = new IssueVetter(octokit, makeStubStateReader());
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.recommendation).toBe("needs_review");
      expect(result.reasonsToSkip).toContain("Author login looks like a bot");
    });

    it("returns cached result within 15min TTL", async () => {
      const cachedResult: IssueCandidate = {
        issue: {
          id: 1,
          url: VALID_ISSUE_URL,
          repo: "owner/repo",
          number: 1,
          title: "Cached",
          status: "candidate",
          labels: [],
          createdAt: "",
          updatedAt: "",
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
          repo: "owner/repo",
          lastCommitAt: "",
          daysSinceLastCommit: 1,
          openIssuesCount: 5,
          avgIssueResponseDays: 1,
          ciStatus: "passing",
          isActive: true,
        },
        antiLLMPolicy: {
          matched: false,
          matchedKeywords: [],
          sourceFile: null,
        },
        recommendation: "approve",
        reasonsToSkip: [],
        reasonsToApprove: ["Cached"],
        viabilityScore: 90,
        searchPriority: "normal",
      };

      vi.mocked(getHttpCache).mockReturnValue({
        getIfFresh: vi.fn(() => cachedResult),
        set: vi.fn(),
      } as unknown as ReturnType<typeof getHttpCache>);

      const callsBefore = vi.mocked(checkNoExistingPR).mock.calls.length;
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result).toBe(cachedResult);
      // Verify no NEW calls were made (cache short-circuited)
      expect(vi.mocked(checkNoExistingPR).mock.calls.length).toBe(callsBefore);
    });

    it("sets priority to merged_pr when user has merged PRs in repo", async () => {
      vi.mocked(checkUserMergedPRsInRepo).mockResolvedValueOnce(2);
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.searchPriority).toBe("merged_pr");
      expect(result.reasonsToApprove).toContainEqual(
        expect.stringContaining("Trusted project"),
      );
    });

    it("adds org affinity reason when user has merged PRs in same org", async () => {
      const vetter = makeVetter({
        getReposWithMergedPRs: vi.fn(() => ["owner/other-repo"]),
      });
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.reasonsToApprove).toContainEqual(
        expect.stringContaining("Org affinity"),
      );
    });

    it("gives no org affinity for merged PRs in the same repo", async () => {
      const vetter = makeVetter({
        getReposWithMergedPRs: () => ["owner/repo", "Owner/Repo"],
      });
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.reasonsToApprove).not.toContainEqual(
        expect.stringContaining("Org affinity"),
      );
    });

    it("finds org affinity whatever the case of the names", async () => {
      const vetter = makeVetter({
        getReposWithMergedPRs: () => ["OWNER/other"],
      });
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.reasonsToApprove).toContainEqual(
        expect.stringContaining("Org affinity"),
      );
    });

    it("adds category match reason when repo matches preferred category", async () => {
      vi.mocked(repoBelongsToCategory).mockReturnValueOnce(true);
      const vetter = makeVetter();
      const result = await vetter.vetIssue(VALID_ISSUE_URL);
      expect(result.reasonsToApprove).toContain(
        "Matches preferred project category",
      );
    });
  });

  // ── vetIssue: complexIssues ───────────────────────────────────────

  describe("vetIssue — complexIssues", () => {
    const DECIDED_NOTE =
      "Requirements taken as decided: maintainer-filed or triage-accepted";

    /** A maintainer's prose spec: no repro steps, no code block. */
    function proseCore(
      over: Partial<PrefetchedIssueCore> = {},
    ): PrefetchedIssueCore {
      return {
        id: 10,
        title: "Stream the exporter output",
        body: "The exporter buffers everything; it should stream instead.",
        state: "open",
        labels: [],
        commentCount: 0,
        createdAt: "2026-02-01T00:00:00Z",
        updatedAt: "2026-04-01T00:00:00Z",
        authorLogin: "maint",
        ...over,
      };
    }

    /** Vetter with the preference on and owner/repo in the merged-PR list. */
    function unlockedVetter(over: Partial<ScoutStateReader> = {}): IssueVetter {
      return makeVetter({
        getComplexIssuesMode: vi.fn(() => "warm" as const),
        getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
        ...over,
      });
    }

    function existingPROpts(): unknown {
      const call = vi.mocked(checkNoExistingPR).mock.calls.at(-1);
      expect(call).toBeDefined();
      return call![4];
    }

    describe("existing-PR mode", () => {
      it("mode off: timeline path and no complexityUnlocked key, even in a merged-PR repo", async () => {
        const vetter = makeVetter({
          getComplexIssuesMode: vi.fn(() => "off" as const),
          getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
        });
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(existingPROpts()).toEqual({ closingOnly: false, username: "" });
        expect(result).not.toHaveProperty("complexityUnlocked");
      });

      it("reader without getComplexIssuesMode reads as off", async () => {
        const vetter = makeVetter({
          getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
        });
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(existingPROpts()).toEqual({ closingOnly: false, username: "" });
        expect(result).not.toHaveProperty("complexityUnlocked");
      });

      it("mode warm but repo not in the merged-PR list: same as off", async () => {
        const vetter = makeVetter({
          getComplexIssuesMode: vi.fn(() => "warm" as const),
          getReposWithMergedPRs: vi.fn(() => ["owner/other-repo"]),
        });
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(existingPROpts()).toEqual({ closingOnly: false, username: "" });
        expect(result).not.toHaveProperty("complexityUnlocked");
      });

      it("mode warm + merged-PR repo: closing-PR path and complexityUnlocked true", async () => {
        const vetter = unlockedVetter();
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(existingPROpts()).toEqual({ closingOnly: true, username: "" });
        expect(result.complexityUnlocked).toBe(true);
      });

      it("approves an unlocked issue whose only PR is a non-closing mention; mode off does not", async () => {
        // Run the real existing-PR check: the timeline shows an open PR that
        // merely mentions the issue, the closing-PR query shows nothing.
        const actual = await vi.importActual<
          typeof import("./issue-eligibility.js")
        >("./issue-eligibility.js");
        vi.mocked(checkNoExistingPR).mockImplementation(
          actual.checkNoExistingPR,
        );
        function octokitWithMention(): Octokit {
          const octokit = makeMockOctokit();
          (
            octokit as unknown as { graphql: ReturnType<typeof vi.fn> }
          ).graphql = vi.fn().mockResolvedValue({
            repository: {
              issue: {
                closedByPullRequestsReferences: { nodes: [] },
                timelineItems: {
                  nodes: [
                    {
                      source: {
                        number: 99,
                        state: "OPEN",
                        url: "https://github.com/owner/repo/pull/99",
                        updatedAt: "2020-01-01T00:00:00Z",
                        author: { login: "someone-else" },
                      },
                    },
                  ],
                },
              },
            },
          });
          return octokit;
        }

        const off = new IssueVetter(
          octokitWithMention(),
          makeStubStateReader({
            getComplexIssuesMode: vi.fn(() => "off" as const),
            getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
          }),
        );
        const offResult = await off.vetIssue(VALID_ISSUE_URL);
        expect(offResult.vettingResult.checks.noExistingPR).toBe(false);
        expect(offResult.reasonsToSkip).toContain("Has existing PR");
        expect(offResult.recommendation).not.toBe("approve");

        const warm = new IssueVetter(
          octokitWithMention(),
          makeStubStateReader({
            getComplexIssuesMode: vi.fn(() => "warm" as const),
            getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
          }),
        );
        const warmResult = await warm.vetIssue(VALID_ISSUE_URL);
        expect(warmResult.vettingResult.checks.noExistingPR).toBe(true);
        expect(warmResult.vettingResult.linkedPR).toBeNull();
        expect(warmResult.recommendation).toBe("approve");
        expect(warmResult.complexityUnlocked).toBe(true);
      });
    });

    describe("requirements", () => {
      beforeEach(() => {
        vi.mocked(analyzeRequirements).mockReturnValue(false);
      });

      it("prose body + maintainer author + unlocked: clear, with the note", async () => {
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({ authorIsMaintainer: true }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(true);
        expect(result.vettingResult.passedAllChecks).toBe(true);
        expect(result.vettingResult.notes).toContain(DECIDED_NOTE);
        expect(result.reasonsToSkip).not.toContain("Unclear requirements");
      });

      it("same issue with mode off: unclear, no note", async () => {
        const vetter = makeVetter({
          getComplexIssuesMode: vi.fn(() => "off" as const),
          getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
        });
        const result = await vetter.vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({ authorIsMaintainer: true }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(false);
        expect(result.vettingResult.notes).not.toContain(DECIDED_NOTE);
      });

      it("same issue with mode warm outside the merged-PR list: unclear", async () => {
        const vetter = makeVetter({
          getComplexIssuesMode: vi.fn(() => "warm" as const),
          getReposWithMergedPRs: vi.fn(() => ["owner/other-repo"]),
        });
        const result = await vetter.vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({ authorIsMaintainer: true }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(false);
        expect(result.vettingResult.notes).not.toContain(DECIDED_NOTE);
      });

      it("maintainer author who is the configured user: unclear", async () => {
        const vetter = unlockedVetter({
          getGitHubUsername: vi.fn(() => "Maint"),
        });
        const result = await vetter.vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorLogin: "maint",
            authorIsMaintainer: true,
          }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(false);
        expect(result.vettingResult.notes).not.toContain(DECIDED_NOTE);
      });

      it("non-maintainer with label 'status: accepted': clear", async () => {
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorIsMaintainer: false,
            labels: ["status: accepted"],
          }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(true);
        expect(result.vettingResult.notes).toContain(DECIDED_NOTE);
      });

      it("non-maintainer with label 'unconfirmed': unclear", async () => {
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorIsMaintainer: false,
            labels: ["unconfirmed"],
          }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(false);
        expect(result.vettingResult.notes).not.toContain(DECIDED_NOTE);
      });

      it("non-maintainer with label 'help wanted': clear", async () => {
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorIsMaintainer: false,
            labels: ["help wanted"],
          }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(true);
        expect(result.vettingResult.notes).toContain(DECIDED_NOTE);
      });

      it("body that already passes analyzeRequirements: clear without the note", async () => {
        vi.mocked(analyzeRequirements).mockReturnValue(true);
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorIsMaintainer: true,
            labels: ["help wanted"],
          }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(true);
        expect(result.vettingResult.notes).not.toContain(DECIDED_NOTE);
      });
    });

    describe("authorIsMaintainer on the REST fetchIssueCore path", () => {
      it.each([
        ["OWNER", true],
        ["MEMBER", true],
        ["COLLABORATOR", true],
        ["CONTRIBUTOR", false],
        ["NONE", false],
        [undefined, false],
      ])(
        "author_association %s -> maintainer-decided %s",
        async (association, expected) => {
          vi.mocked(analyzeRequirements).mockReturnValue(false);
          const octokit = makeMockOctokit();
          (
            octokit as unknown as { issues: { get: ReturnType<typeof vi.fn> } }
          ).issues.get.mockResolvedValue({
            data: {
              id: 123,
              html_url: VALID_ISSUE_URL,
              title: "Stream the exporter output",
              body: "The exporter buffers everything; it should stream.",
              comments: 0,
              labels: [],
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-03-01T00:00:00Z",
              user: { login: "maint" },
              ...(association === undefined
                ? {}
                : { author_association: association }),
            },
          });
          const vetter = new IssueVetter(
            octokit,
            makeStubStateReader({
              getComplexIssuesMode: vi.fn(() => "warm" as const),
              getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
            }),
          );
          const result = await vetter.vetIssue(VALID_ISSUE_URL);
          expect(result.vettingResult.checks.clearRequirements).toBe(expected);
          expect(result.vettingResult.notes.includes(DECIDED_NOTE)).toBe(
            expected,
          );
        },
      );
    });

    describe("vet cache", () => {
      /** A real key/value store so a hit in one mode is visible to the other. */
      function installMapCache(): Map<string, unknown> {
        const store = new Map<string, unknown>();
        vi.mocked(getHttpCache).mockReturnValue({
          getIfFresh: vi.fn((key: string) => store.get(key) ?? null),
          set: vi.fn((key: string, _etag: string, value: unknown) =>
            store.set(key, value),
          ),
        } as unknown as ReturnType<typeof getHttpCache>);
        return store;
      }

      it("a result cached with mode off is not returned when mode is warm", async () => {
        const store = installMapCache();
        const calls = () => vi.mocked(checkNoExistingPR).mock.calls.length;
        const before = calls();
        const off = makeVetter({
          getComplexIssuesMode: vi.fn(() => "off" as const),
          getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
        });
        const offResult = await off.vetIssue(VALID_ISSUE_URL);
        expect(calls()).toBe(before + 1);

        const warmResult = await unlockedVetter().vetIssue(VALID_ISSUE_URL);
        expect(calls()).toBe(before + 2);
        expect(warmResult).not.toBe(offResult);
        expect(warmResult.complexityUnlocked).toBe(true);
        expect([...store.keys()]).toEqual([
          `vet:${VALID_ISSUE_URL}`,
          `vet:${VALID_ISSUE_URL}:cx-warm`,
        ]);

        // Each mode now hits its own entry
        expect(await off.vetIssue(VALID_ISSUE_URL)).toBe(offResult);
        expect(await unlockedVetter().vetIssue(VALID_ISSUE_URL)).toBe(
          warmResult,
        );
        expect(calls()).toBe(before + 2);
      });

      it("a result cached with mode warm is not returned when mode is off", async () => {
        installMapCache();
        const calls = () => vi.mocked(checkNoExistingPR).mock.calls.length;
        const before = calls();
        const warmResult = await unlockedVetter().vetIssue(VALID_ISSUE_URL);
        expect(calls()).toBe(before + 1);

        const off = makeVetter({
          getComplexIssuesMode: vi.fn(() => "off" as const),
          getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
        });
        const offResult = await off.vetIssue(VALID_ISSUE_URL);
        expect(calls()).toBe(before + 2);
        expect(offResult).not.toBe(warmResult);
        expect(offResult).not.toHaveProperty("complexityUnlocked");
      });
    });

    describe("merged-PR repo match", () => {
      it("unlocks when the state lists the repo in different casing", async () => {
        const vetter = makeVetter({
          getComplexIssuesMode: vi.fn(() => "warm" as const),
          getReposWithMergedPRs: vi.fn(() => ["Foo/Bar"]),
        });
        const liveCountCalls = () =>
          vi.mocked(checkUserMergedPRsInRepo).mock.calls.length;
        const before = liveCountCalls();
        const result = await vetter.vetIssue(
          "https://github.com/foo/bar/issues/1",
        );
        expect(result.complexityUnlocked).toBe(true);
        expect(existingPROpts()).toEqual({ closingOnly: true, username: "" });
        // The same match also stands in for the live merged-PR count.
        expect(liveCountCalls()).toBe(before);
        expect(result.reasonsToApprove).toContain(
          "Trusted project (1 PR merged)",
        );
      });
    });

    describe("open PRs that only mention the issue", () => {
      type MentionNode = {
        number: number;
        state?: "OPEN" | "CLOSED" | "MERGED";
        author?: { login?: string } | null;
        updatedAt?: string;
      };
      const DAY_MS = 24 * 60 * 60 * 1000;

      /** Run the real existing-PR check against a closing-PR GraphQL reply. */
      async function useRealExistingPRCheck(): Promise<void> {
        const actual = await vi.importActual<
          typeof import("./issue-eligibility.js")
        >("./issue-eligibility.js");
        vi.mocked(checkNoExistingPR).mockImplementation(
          actual.checkNoExistingPR,
        );
      }

      function octokitWithMentions(
        mentions: MentionNode[],
        closing: MentionNode[] = [],
      ): Octokit {
        const node = (m: MentionNode) => ({
          number: m.number,
          state: m.state ?? "OPEN",
          url: `https://github.com/owner/repo/pull/${m.number}`,
          updatedAt: m.updatedAt ?? new Date().toISOString(),
          author: m.author === undefined ? { login: "someone" } : m.author,
        });
        const octokit = makeMockOctokit();
        (octokit as unknown as { graphql: ReturnType<typeof vi.fn> }).graphql =
          vi.fn().mockResolvedValue({
            repository: {
              issue: {
                closedByPullRequestsReferences: { nodes: closing.map(node) },
                timelineItems: {
                  nodes: mentions.map((m) => ({ source: node(m) })),
                },
              },
            },
          });
        return octokit;
      }

      function unlockedVetterWith(
        octokit: Octokit,
        username?: string,
      ): IssueVetter {
        return new IssueVetter(
          octokit,
          makeStubStateReader({
            getComplexIssuesMode: vi.fn(() => "warm" as const),
            getReposWithMergedPRs: vi.fn(() => ["owner/repo"]),
            ...(username === undefined
              ? {}
              : { getGitHubUsername: vi.fn(() => username) }),
          }),
        );
      }

      it("someone else's open mention updated today: needs_review with the caution, not 'Has existing PR'", async () => {
        await useRealExistingPRCheck();
        const vetter = unlockedVetterWith(
          octokitWithMentions([{ number: 12, author: { login: "alice" } }]),
          "me",
        );
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(result.vettingResult.checks.noExistingPR).toBe(true);
        expect(result.vettingResult.linkedPR).toBeNull();
        expect(result.vettingResult.passedAllChecks).toBe(true);
        expect(result.recommendation).toBe("needs_review");
        expect(result.reasonsToSkip).toEqual([
          "Open PR #12 mentions this issue",
        ]);
        expect(result.reasonsToSkip).not.toContain("Has existing PR");
        expect(result.reasonsToApprove).toContain("No existing PR");
        expect(result.complexityUnlocked).toBe(true);
      });

      it("the user's own open mention, in different casing: skip, 'You already have a PR in flight'", async () => {
        await useRealExistingPRCheck();
        const vetter = unlockedVetterWith(
          octokitWithMentions([{ number: 12, author: { login: "Alice" } }]),
          "ALICE",
        );
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(existingPROpts()).toEqual({
          closingOnly: true,
          username: "ALICE",
        });
        expect(result.vettingResult.checks.noExistingPR).toBe(false);
        expect(result.vettingResult.linkedPR).toMatchObject({
          number: 12,
          author: "Alice",
          state: "open",
          merged: false,
        });
        expect(result.recommendation).toBe("skip");
        expect(result.reasonsToSkip).toContain(
          "You already have a PR in flight",
        );
        expect(result.reasonsToSkip).not.toContain("Has existing PR");
        expect(result.reasonsToSkip.join("\n")).not.toContain("mentions this");
      });

      it("a mention last updated 45 days ago leaves the issue approvable", async () => {
        await useRealExistingPRCheck();
        const vetter = unlockedVetterWith(
          octokitWithMentions([
            {
              number: 12,
              author: { login: "alice" },
              updatedAt: new Date(Date.now() - 45 * DAY_MS).toISOString(),
            },
          ]),
          "me",
        );
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(result.recommendation).toBe("approve");
        expect(result.reasonsToSkip).toEqual([]);
      });

      it("merged and closed mentions are ignored", async () => {
        await useRealExistingPRCheck();
        const vetter = unlockedVetterWith(
          octokitWithMentions([
            { number: 12, state: "MERGED", author: { login: "me" } },
            { number: 13, state: "CLOSED", author: { login: "alice" } },
          ]),
          "me",
        );
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(result.recommendation).toBe("approve");
        expect(result.vettingResult.linkedPR).toBeNull();
        expect(result.reasonsToSkip).toEqual([]);
      });

      it("two open mentions produce one caution naming both", async () => {
        await useRealExistingPRCheck();
        const vetter = unlockedVetterWith(
          octokitWithMentions([
            { number: 12, author: { login: "alice" } },
            { number: 13, author: { login: "bob" } },
          ]),
          "me",
        );
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(result.recommendation).toBe("needs_review");
        expect(result.reasonsToSkip).toEqual([
          "Open PR #12, #13 mentions this issue",
        ]);
      });

      it("the caution comes from the check's openMentions, independent of the GraphQL shape", async () => {
        vi.mocked(checkNoExistingPR).mockResolvedValue({
          passed: true,
          linkedPR: null,
          openMentions: [
            {
              number: 8,
              author: "alice",
              state: "open",
              merged: false,
              url: "https://github.com/owner/repo/pull/8",
            },
          ],
        });
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL);
        expect(result.recommendation).toBe("needs_review");
        expect(result.reasonsToSkip).toEqual([
          "Open PR #8 mentions this issue",
        ]);
        expect(result.vettingResult.checks.noExistingPR).toBe(true);
      });

      it("a closing PR blocks the issue and no mention caution is added", async () => {
        await useRealExistingPRCheck();
        const vetter = unlockedVetterWith(
          octokitWithMentions(
            [{ number: 12, author: { login: "alice" } }],
            [{ number: 7, author: { login: "carol" } }],
          ),
          "me",
        );
        const result = await vetter.vetIssue(VALID_ISSUE_URL);
        expect(result.vettingResult.checks.noExistingPR).toBe(false);
        expect(result.vettingResult.linkedPR?.number).toBe(7);
        expect(result.reasonsToSkip).toEqual(["Has existing PR"]);
      });

      it.each([
        ["repository: null", { repository: null }],
        ["issue: null", { repository: { issue: null } }],
      ])(
        "a GraphQL reply with %s is inconclusive and the verdict is not cached",
        async (_label, reply) => {
          await useRealExistingPRCheck();
          const cacheSet = vi.fn();
          vi.mocked(getHttpCache).mockReturnValue({
            getIfFresh: vi.fn(() => null),
            set: cacheSet,
          } as unknown as ReturnType<typeof getHttpCache>);
          const octokit = makeMockOctokit();
          (
            octokit as unknown as { graphql: ReturnType<typeof vi.fn> }
          ).graphql = vi.fn().mockResolvedValue(reply);
          const result = await unlockedVetterWith(octokit, "me").vetIssue(
            VALID_ISSUE_URL,
          );
          expect(result.vettingResult.checks.noExistingPR).toBe(true);
          expect(result.recommendation).toBe("needs_review");
          expect(result.vettingResult.notes).toContain(
            "Recommendation downgraded: one or more checks were inconclusive",
          );
          expect(result.vettingResult.notes.join("\n")).toContain(
            "issue not returned by GraphQL",
          );
          expect(cacheSet).not.toHaveBeenCalled();
        },
      );
    });

    describe("maintainer-decided requirements", () => {
      beforeEach(() => {
        vi.mocked(analyzeRequirements).mockReturnValue(false);
      });

      async function clearFor(
        over: Partial<PrefetchedIssueCore>,
      ): Promise<{ clear: boolean; noted: boolean }> {
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({ authorIsMaintainer: true, ...over }),
        });
        return {
          clear: result.vettingResult.checks.clearRequirements,
          noted: result.vettingResult.notes.includes(DECIDED_NOTE),
        };
      }

      it("needs a body of at least 50 characters", async () => {
        expect(await clearFor({ body: "a".repeat(49) })).toEqual({
          clear: false,
          noted: false,
        });
        expect(await clearFor({ body: "a".repeat(50) })).toEqual({
          clear: true,
          noted: true,
        });
      });

      it("does not count surrounding whitespace toward the 50", async () => {
        expect(
          await clearFor({ body: `${" ".repeat(10)}${"a".repeat(49)}\n\n` }),
        ).toEqual({ clear: false, noted: false });
      });

      it("an empty body is unclear", async () => {
        expect(await clearFor({ body: "" })).toEqual({
          clear: false,
          noted: false,
        });
      });

      it.each([
        ["Tracking: Q3 roadmap"],
        ["RFC: new plugin API"],
        ["[Epic] Rewrite the exporter"],
        ["Blocked on upstream fix"],
      ])("title %j marks the work undecided", async (title) => {
        expect(await clearFor({ title })).toEqual({
          clear: false,
          noted: false,
        });
      });

      it.each([
        ["Add support for Python 3.14"],
        ["Rename the meta tag helper"],
        ["Close the discussion panel on Escape"],
        ["Skip the confirm question with --yes"],
      ])("title %j does not (#430)", async (title) => {
        expect(await clearFor({ title })).toEqual({ clear: true, noted: true });
      });

      it.each([
        ["blocked"],
        ["needs-design"],
        ["question"],
        ["support"],
        ["discussion"],
        ["meta"],
        ["on hold"],
      ])(
        "label %j marks the work undecided even next to 'help wanted'",
        async (label) => {
          expect(await clearFor({ labels: ["help wanted", label] })).toEqual({
            clear: false,
            noted: false,
          });
          expect(await clearFor({ labels: [label, "help wanted"] })).toEqual({
            clear: false,
            noted: false,
          });
        },
      );

      it("a body that passes analyzeRequirements is clear regardless of markers or length", async () => {
        vi.mocked(analyzeRequirements).mockReturnValue(true);
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorIsMaintainer: true,
            title: "Tracking: Q3 roadmap",
            labels: ["blocked", "question"],
            body: "short",
          }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(true);
        expect(result.vettingResult.notes).not.toContain(DECIDED_NOTE);
      });
    });

    describe("triage labels on the non-maintainer path", () => {
      beforeEach(() => {
        vi.mocked(analyzeRequirements).mockReturnValue(false);
      });

      async function clearFor(label: string): Promise<boolean> {
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorIsMaintainer: false,
            // 58 characters of prose, past the 50-character floor
            body: "The exporter buffers everything; it should stream instead.",
            labels: [label],
          }),
        });
        const clear = result.vettingResult.checks.clearRequirements;
        expect(result.vettingResult.notes.includes(DECIDED_NOTE)).toBe(clear);
        return clear;
      }

      it.each([
        ["status: accepted"],
        ["confirmed"],
        ["approved"],
        ["triaged"],
        ["planned"],
        ["help wanted"],
        ["help-wanted"],
        ["help_wanted"],
        ["Help Wanted"],
      ])("label %j: clear", async (label) => {
        expect(await clearFor(label)).toBe(true);
      });

      it.each([
        ["not planned"],
        ["not-planned"],
        ["to be triaged"],
        ["needs-triaged"],
        ["to-be-confirmed"],
        ["not approved"],
        ["wontfix-confirmed"],
        ["duplicate-confirmed"],
        ["cla: approved"],
        ["accepted-answer"],
        ["unconfirmed"],
        ["unplanned"],
      ])("label %j: not clear", async (label) => {
        expect(await clearFor(label)).toBe(false);
      });

      it("one vetoed label does not cancel a separate accepted one", async () => {
        const result = await unlockedVetter().vetIssue(VALID_ISSUE_URL, {
          prefetched: proseCore({
            authorIsMaintainer: false,
            labels: ["not planned", "help wanted"],
          }),
        });
        expect(result.vettingResult.checks.clearRequirements).toBe(true);
      });
    });
  });

  // ── vetIssuesParallel ─────────────────────────────────────────────

  describe("vetIssuesParallel", () => {
    it("dedups duplicate input URLs instead of corrupting the pending map (#129)", async () => {
      const vetter = makeVetter();
      const vetSpy = vi.spyOn(vetter, "vetIssue");
      const urls = [
        "https://github.com/owner/repo/issues/1",
        "https://github.com/owner/repo/issues/1",
        "https://github.com/owner/repo/issues/2",
      ];
      const result = await vetter.vetIssuesParallel(urls, 10);
      expect(vetSpy).toHaveBeenCalledTimes(2);
      expect(result.candidates.length).toBe(2);
      expect(result.allFailed).toBe(false);
    });

    it("returns multiple candidates on success", async () => {
      const vetter = makeVetter();
      const urls = [
        "https://github.com/owner/repo/issues/1",
        "https://github.com/owner/repo/issues/2",
      ];
      const result = await vetter.vetIssuesParallel(urls, 10);
      expect(result.candidates.length).toBe(2);
      expect(result.allFailed).toBe(false);
      expect(result.rateLimitHit).toBe(false);
    });

    it("respects concurrency limit (MAX_CONCURRENT_VETTING=3)", async () => {
      // Create 5 URLs — only 3 should be in flight at once
      const urls = Array.from(
        { length: 5 },
        (_, i) => `https://github.com/owner/repo/issues/${i + 1}`,
      );

      let maxConcurrent = 0;
      let currentConcurrent = 0;

      // Use the real Octokit mock but track concurrency
      const octokit = makeMockOctokit();
      vi.mocked(checkNoExistingPR).mockImplementation(async () => {
        currentConcurrent++;
        maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
        await new Promise((r) => setTimeout(r, 10));
        currentConcurrent--;
        return { passed: true, linkedPR: null };
      });

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      await vetter.vetIssuesParallel(urls, 10);
      expect(maxConcurrent).toBeLessThanOrEqual(3);
    });

    it("returns successful candidates when some fail (partial failure)", async () => {
      const octokit = {
        issues: {
          get: vi
            .fn()
            .mockResolvedValueOnce({
              data: {
                id: 1,
                html_url: "https://github.com/owner/repo/issues/1",
                title: "Good issue",
                body: "1. Step\n2. Step\n```code```",
                comments: 0,
                labels: [],
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-03-01T00:00:00Z",
              },
            })
            .mockRejectedValueOnce(new Error("Not found")),
        },
      } as unknown as Octokit;

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      const result = await vetter.vetIssuesParallel(
        [
          "https://github.com/owner/repo/issues/1",
          "https://github.com/owner/repo/issues/2",
        ],
        10,
      );
      expect(result.candidates.length).toBe(1);
      expect(result.allFailed).toBe(false);
    });

    it("sets allFailed:true when all vetting attempts fail", async () => {
      const octokit = {
        issues: {
          get: vi.fn().mockRejectedValue(new Error("Server error")),
        },
      } as unknown as Octokit;

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      const result = await vetter.vetIssuesParallel(
        [
          "https://github.com/owner/repo/issues/1",
          "https://github.com/owner/repo/issues/2",
        ],
        10,
      );
      expect(result.candidates).toHaveLength(0);
      expect(result.allFailed).toBe(true);
    });

    it("sets rateLimitHit:true when failures are rate-limit errors", async () => {
      vi.mocked(isRateLimitError).mockReturnValue(true);

      const octokit = {
        issues: {
          get: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error("rate limit exceeded"), { status: 429 }),
            ),
        },
      } as unknown as Octokit;

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      const result = await vetter.vetIssuesParallel(
        ["https://github.com/owner/repo/issues/1"],
        10,
      );
      expect(result.rateLimitHit).toBe(true);
    });

    it("batch-prefetches via GraphQL and skips per-issue issues.get (#169)", async () => {
      const node = (databaseId: number, number: number) => ({
        databaseId,
        title: `Issue ${number}`,
        body: "1. repro\n2. expected\n```code```",
        state: "OPEN" as const,
        labels: { nodes: [{ name: "bug" }] },
        comments: { totalCount: 0 },
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
      });
      const getSpy = vi.fn();
      const octokit = {
        issues: { get: getSpy },
        graphql: vi.fn().mockResolvedValue({
          i0: { issue: node(11, 1) },
          i1: { issue: node(22, 2) },
        }),
      } as unknown as Octokit;
      const vetter = new IssueVetter(octokit, makeStubStateReader());

      const result = await vetter.vetIssuesParallel(
        [
          "https://github.com/owner/repo/issues/1",
          "https://github.com/owner/repo/issues/2",
        ],
        10,
      );

      expect(result.candidates).toHaveLength(2);
      expect(getSpy).not.toHaveBeenCalled();
      expect(
        (octokit as unknown as { graphql: ReturnType<typeof vi.fn> }).graphql,
      ).toHaveBeenCalledTimes(1);
      expect(result.candidates.map((c) => c.issue.id).sort()).toEqual([11, 22]);
    });

    it("falls back to issues.get for issues the GraphQL batch omits (#169)", async () => {
      const getSpy = vi.fn().mockResolvedValue({
        data: {
          id: 222,
          html_url: "https://github.com/owner/repo/issues/2",
          title: "Fetched via REST",
          body: "1. repro\n2. expected\n```code```",
          comments: 0,
          labels: [],
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-03-01T00:00:00Z",
        },
      });
      const octokit = {
        issues: { get: getSpy },
        // Only issue 1 resolves in the batch; issue 2 is absent.
        graphql: vi.fn().mockResolvedValue({
          i0: {
            issue: {
              databaseId: 111,
              title: "Issue 1",
              body: "1. repro\n2. expected\n```code```",
              state: "OPEN",
              labels: { nodes: [] },
              comments: { totalCount: 0 },
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-03-01T00:00:00Z",
            },
          },
          i1: { issue: null },
        }),
      } as unknown as Octokit;
      const vetter = new IssueVetter(octokit, makeStubStateReader());

      const result = await vetter.vetIssuesParallel(
        [
          "https://github.com/owner/repo/issues/1",
          "https://github.com/owner/repo/issues/2",
        ],
        10,
      );

      expect(result.candidates).toHaveLength(2);
      // Exactly one REST fetch — for the issue the batch could not resolve.
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).toHaveBeenCalledWith(
        expect.objectContaining({ issue_number: 2 }),
      );
    });

    it("prefetches merged-PR counts only for repos not already known (#182)", async () => {
      // graphql serves both the issue-core batch and the merged-PR batch;
      // the merged-PR query is the one containing a `search(` selection.
      const graphql = vi.fn().mockImplementation((query: string) => {
        if (query.includes("search(")) {
          return Promise.resolve({ r0: { issueCount: 0 } });
        }
        // Empty core batch → both issues fall back to REST issues.get.
        return Promise.resolve({});
      });
      const octokit = {
        issues: {
          get: vi.fn().mockResolvedValue({
            data: {
              id: 1,
              html_url: "https://github.com/owner/repo1/issues/1",
              title: "Issue",
              body: "1. repro\n2. expected\n```code```",
              comments: 0,
              labels: [],
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-03-01T00:00:00Z",
            },
          }),
        },
        graphql,
      } as unknown as Octokit;
      const vetter = new IssueVetter(
        octokit,
        makeStubStateReader({
          getGitHubUsername: vi.fn(() => "octocat"),
          // repo1 is already known → must be excluded from the prefetch.
          getReposWithMergedPRs: vi.fn(() => ["owner/repo1"]),
        }),
      );

      await vetter.vetIssuesParallel(
        [
          "https://github.com/owner/repo1/issues/1",
          "https://github.com/owner/repo2/issues/2",
        ],
        10,
      );

      const searchCall = graphql.mock.calls.find(([q]) =>
        (q as string).includes("search("),
      );
      expect(searchCall).toBeTruthy();
      const [, variables] = searchCall as [string, Record<string, string>];
      const serialized = JSON.stringify(variables);
      expect(serialized).toContain("repo:owner/repo2");
      // The already-known repo is skipped — it never reaches the Search API.
      expect(serialized).not.toContain("repo:owner/repo1");
    });

    it("does not prefetch merged-PR counts when the username is unknown (#182)", async () => {
      const graphql = vi.fn().mockResolvedValue({});
      const octokit = {
        issues: {
          get: vi.fn().mockResolvedValue({
            data: {
              id: 1,
              html_url: "https://github.com/owner/repo/issues/1",
              title: "Issue",
              body: "1. repro\n2. expected\n```code```",
              comments: 0,
              labels: [],
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-03-01T00:00:00Z",
            },
          }),
        },
        graphql,
      } as unknown as Octokit;
      // makeStubStateReader has no getGitHubUsername → prefetch is skipped.
      const vetter = new IssueVetter(octokit, makeStubStateReader());

      await vetter.vetIssuesParallel(
        ["https://github.com/owner/repo/issues/1"],
        10,
      );

      // Only the issue-core batch runs; no merged-PR search query is issued.
      const searchCall = graphql.mock.calls.find(([q]) =>
        (q as string).includes("search("),
      );
      expect(searchCall).toBeUndefined();
    });

    it("propagates 401 auth errors instead of swallowing per-item", async () => {
      const authErr = Object.assign(new Error("Bad credentials"), {
        status: 401,
      });
      const octokit = {
        issues: { get: vi.fn().mockRejectedValue(authErr) },
      } as unknown as Octokit;

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      await expect(
        vetter.vetIssuesParallel(
          [
            "https://github.com/owner/repo/issues/1",
            "https://github.com/owner/repo/issues/2",
            "https://github.com/owner/repo/issues/3",
          ],
          10,
        ),
      ).rejects.toThrow("Bad credentials");
    });

    it("surfaces an auth error when every attempted vet is forbidden (#290/#305)", async () => {
      const samlErr = Object.assign(
        new Error("Resource protected by organization SAML enforcement"),
        { status: 403 },
      );
      const octokit = {
        issues: { get: vi.fn().mockRejectedValue(samlErr) },
      } as unknown as Octokit;

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      await expect(
        vetter.vetIssuesParallel(
          [
            "https://github.com/owner/repo/issues/1",
            "https://github.com/owner/repo/issues/2",
            "https://github.com/owner/repo/issues/3",
            "https://github.com/owner/repo/issues/4",
            "https://github.com/owner/repo/issues/5",
          ],
          10,
        ),
      ).rejects.toThrow("SAML enforcement");
      // Once the first 403 settles, the repo is skipped — at most the first
      // concurrent wave (MAX_CONCURRENT_VETTING = 3) is attempted, not all 5.
      expect(
        (octokit.issues.get as ReturnType<typeof vi.fn>).mock.calls.length,
      ).toBeLessThanOrEqual(3);
    });

    it("keeps partial results when a bare 403 is repo-scoped (#305)", async () => {
      // owner1's org enforces SAML; owner2 vets fine. The batch must return
      // owner2's candidate instead of discarding everything.
      const samlErr = Object.assign(
        new Error("Resource protected by organization SAML enforcement"),
        { status: 403 },
      );
      const goodIssue = {
        data: {
          id: 123,
          html_url: "https://github.com/owner2/repo/issues/9",
          title: "Fix the bug",
          body: "1. Steps\n2. Expected\n```js\ncode\n```",
          comments: 0,
          labels: [{ name: "bug" }],
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-03-01T00:00:00Z",
        },
      };
      const octokit = {
        issues: {
          get: vi
            .fn()
            .mockImplementation(({ owner }: { owner: string }) =>
              owner === "owner1"
                ? Promise.reject(samlErr)
                : Promise.resolve(goodIssue),
            ),
        },
        graphql: vi.fn().mockResolvedValue({}),
      } as unknown as Octokit;

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      const result = await vetter.vetIssuesParallel(
        [
          "https://github.com/owner1/repo/issues/1",
          "https://github.com/owner2/repo/issues/9",
        ],
        10,
      );
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0].issue.repo).toBe("owner2/repo");
      expect(result.allFailed).toBe(false);
    });

    it("does NOT abort the batch on a rate-limit 403", async () => {
      mockIsRateLimitError.mockReturnValue(true);
      const rlErr = Object.assign(new Error("API rate limit exceeded"), {
        status: 403,
      });
      const octokit = {
        issues: { get: vi.fn().mockRejectedValue(rlErr) },
      } as unknown as Octokit;

      const stateReader = makeStubStateReader();
      const vetter = new IssueVetter(octokit, stateReader);
      const result = await vetter.vetIssuesParallel(
        ["https://github.com/owner/repo/issues/1"],
        10,
      );
      expect(result.rateLimitHit).toBe(true);
    });

    describe("result limit vs attempt limit (#437)", () => {
      const urls = (n: number) =>
        Array.from(
          { length: n },
          (_, i) => `https://github.com/owner/repo/issues/${i + 1}`,
        );
      /** Vetter whose verdict (or error) for issue N is `verdict(N)`. */
      function verdictVetter(verdict: (n: number) => string | Error) {
        const vetter = makeVetter();
        const vet = vi
          .spyOn(vetter, "vetIssue")
          .mockImplementation(async (url: string) => {
            const v = verdict(Number(url.split("/").pop()));
            if (v instanceof Error) throw v;
            return { issue: { url }, recommendation: v } as IssueCandidate;
          });
        return { vetter, vet };
      }

      it("does not count skips towards maxResults", async () => {
        const { vetter } = verdictVetter((n) => (n <= 14 ? "skip" : "approve"));
        const { candidates } = await vetter.vetIssuesParallel(urls(20), 10);
        expect(candidates).toHaveLength(10);
        expect(candidates.slice(0, 6).map((c) => c.recommendation)).toEqual(
          Array(6).fill("approve"),
        );
      });

      it("vets at most twice maxResults, however many issues are skips", async () => {
        const { vetter, vet } = verdictVetter(() => "skip");
        await vetter.vetIssuesParallel(urls(100), 10);
        expect(vet).toHaveBeenCalledTimes(20);
      });

      it("settles vetted and permanently failed issues, not transient failures or unreached ones", async () => {
        const failed = (status: number) =>
          Object.assign(new Error(`HTTP ${status}`), { status });
        const { vetter } = verdictVetter(
          (n) =>
            ({ 1: "skip", 2: failed(404), 3: failed(502) })[n] ?? "approve",
        );
        const all = urls(10);
        const { settledUrls } = await vetter.vetIssuesParallel(all, 2);
        expect(settledUrls).toEqual(expect.arrayContaining([all[0], all[1]]));
        expect(settledUrls).not.toContain(all[2]);
        // Two viable results, each settled; issues past the attempt cap are not.
        expect(settledUrls).not.toContain(all[9]);
      });

      it("stops the batch at a 401, though other issues vetted fine", async () => {
        const { vetter, vet } = verdictVetter((n) =>
          n === 1
            ? Object.assign(new Error("Bad credentials"), { status: 401 })
            : "approve",
        );
        await expect(vetter.vetIssuesParallel(urls(10), 10)).rejects.toThrow(
          "Bad credentials",
        );
        // Only what was in flight already (MAX_CONCURRENT_VETTING).
        expect(vet).toHaveBeenCalledTimes(3);
      });

      it("does not settle a viable issue that it leaves out", async () => {
        // Three run at once, so one finishes after both slots are taken.
        const { vetter } = verdictVetter(() => "approve");
        const result = await vetter.vetIssuesParallel(urls(4), 2);
        expect(result.settledUrls).toEqual(
          result.candidates.map((c) => c.issue.url),
        );
        expect(result.candidates).toHaveLength(2);
      });
    });
  });

  // ── feature signals plumbing ──────────────────────────────────────

  describe("IssueVetter feature signals", () => {
    /**
     * Helper: builds a vetter and a `scoreOf` reader. The mocked
     * `calculateViabilityScore` is rewired to apply the same
     * featureSignals math as the real implementation so we can verify
     * the option threads through end-to-end without depending on the
     * full scoring constants (which Task 2 already covers).
     */
    function buildVetterUnderTest() {
      // Rewire the mock to apply ONLY the featureSignals delta on top of
      // a fixed base — this isolates the plumbing under test.
      vi.mocked(calculateViabilityScore).mockImplementation(
        (params: Parameters<typeof calculateViabilityScore>[0]) => {
          let score = 50;
          if (params.featureSignals) {
            const fs = params.featureSignals;
            score += Math.min(Math.floor(fs.reactions / 2), 10);
            if (fs.comments >= 5) score += 5;
            if (fs.hasMilestone) score += 5;
          }
          return score;
        },
      );

      // Fresh cache per call so signals are not collapsed into one entry.
      vi.mocked(getHttpCache).mockReturnValue({
        getIfFresh: vi.fn(() => null),
        set: vi.fn(),
      } as unknown as ReturnType<typeof getHttpCache>);

      const vetter = makeVetter();
      const scoreOf = (c: IssueCandidate) => c.viabilityScore;
      return { vetter, scoreOf };
    }

    it("plumbs featureSignals through to scoring", async () => {
      const baselineUrl = "https://github.com/foo/bar/issues/100";
      const { vetter, scoreOf } = buildVetterUnderTest();
      const baseline = await vetter.vetIssue(baselineUrl);
      const boosted = await vetter.vetIssue(baselineUrl, {
        featureSignals: { reactions: 20, comments: 10, hasMilestone: true },
      });
      // 10 (reactions cap) + 5 (comments) + 5 (milestone) = 20
      expect(scoreOf(boosted)).toBe(scoreOf(baseline) + 20);
    });

    it("forwards featureSignals to calculateViabilityScore", async () => {
      const { vetter } = buildVetterUnderTest();
      await vetter.vetIssue("https://github.com/foo/bar/issues/101", {
        featureSignals: { reactions: 7, comments: 2, hasMilestone: false },
      });
      expect(calculateViabilityScore).toHaveBeenCalledWith(
        expect.objectContaining({
          featureSignals: { reactions: 7, comments: 2, hasMilestone: false },
        }),
      );
    });

    it("omits featureSignals when caller does not pass them", async () => {
      const { vetter } = buildVetterUnderTest();
      await vetter.vetIssue("https://github.com/foo/bar/issues/102");
      const call = vi.mocked(calculateViabilityScore).mock.calls.at(-1);
      expect(call?.[0].featureSignals).toBeUndefined();
    });

    it("uses a distinct cache key per featureSignals combination", async () => {
      // Pre-seed a cached IssueCandidate keyed under the no-signals key.
      // If signals were not part of the cache key, the call below would
      // return that pre-seeded result — and `set` would never run.
      const sentinel = { issue: {}, viabilityScore: -1 } as IssueCandidate;
      const getIfFresh = vi.fn((key: string) =>
        key === "vet:https://github.com/foo/bar/issues/103" ? sentinel : null,
      );
      const set = vi.fn();
      vi.mocked(getHttpCache).mockReturnValue({
        getIfFresh,
        set,
      } as unknown as ReturnType<typeof getHttpCache>);

      const vetter = makeVetter();
      const result = await vetter.vetIssue(
        "https://github.com/foo/bar/issues/103",
        { featureSignals: { reactions: 4, comments: 0, hasMilestone: true } },
      );

      // Should NOT be the sentinel — different signal key avoided the collision.
      expect(result).not.toBe(sentinel);
      expect(set).toHaveBeenCalled();
      // Confirm the lookup used a signals-suffixed key including the new
      // onRoadmap (`o`) and wontfixNoContributor (`w`) flags.
      expect(getIfFresh).toHaveBeenCalledWith(
        "vet:https://github.com/foo/bar/issues/103:r4c0m1o0w0",
        expect.any(Number),
      );
    });
  });
});
