import { describe, it, expect, vi, beforeEach } from "vitest";
import { ScoutStateSchema } from "../core/schemas.js";
import type { SavedCandidate } from "../core/schemas.js";
import type { IssueCandidate } from "../core/types.js";

// Mock local-state module
vi.mock("../core/local-state.js", () => {
  let mockState: any = {
    version: 1,
    savedResults: [],
    preferences: { persistence: "local" },
  };
  return {
    loadLocalState: () => mockState,
    saveLocalState: (state: any) => {
      mockState = state;
    },
    hasLocalState: () => true,
    _setMockState: (state: any) => {
      mockState = state;
    },
    _getMockState: () => mockState,
  };
});

// Stub the shared cache singleton so vetList's stale-entry eviction never
// touches the real ~/.oss-scout/cache in tests.
vi.mock("../core/http-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/http-cache.js")>();
  return {
    ...actual,
    getHttpCache: () =>
      ({ evictStale: () => 0 }) as unknown as ReturnType<
        typeof actual.getHttpCache
      >,
  };
});

async function setMockState(state: any) {
  const mod = (await import("../core/local-state.js")) as any;
  mod._setMockState(state);
}

function makeSavedCandidate(
  overrides: Partial<SavedCandidate> = {},
): SavedCandidate {
  return {
    issueUrl: "https://github.com/owner/repo/issues/1",
    repo: "owner/repo",
    number: 1,
    title: "Fix the bug",
    labels: ["good first issue"],
    recommendation: "approve",
    viabilityScore: 75,
    searchPriority: "normal",
    firstSeenAt: "2026-03-01T00:00:00.000Z",
    lastSeenAt: "2026-03-01T00:00:00.000Z",
    lastScore: 75,
    ...overrides,
  };
}

function makeIssueCandidate(
  overrides: {
    url?: string;
    noExistingPR?: boolean;
    notClaimed?: boolean;
    recommendation?: "approve" | "skip" | "needs_review";
    viabilityScore?: number;
  } = {},
): IssueCandidate {
  return {
    issue: {
      id: 1,
      url: overrides.url ?? "https://github.com/owner/repo/issues/1",
      repo: "owner/repo",
      number: 1,
      title: "Fix the bug",
      status: "candidate",
      labels: ["good first issue"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      vetted: true,
      vettingResult: {
        passedAllChecks:
          (overrides.noExistingPR ?? true) && (overrides.notClaimed ?? true),
        checks: {
          noExistingPR: overrides.noExistingPR ?? true,
          notClaimed: overrides.notClaimed ?? true,
          projectActive: true,
          clearRequirements: true,
          contributionGuidelinesFound: true,
        },
        notes: [],
      },
    },
    vettingResult: {
      passedAllChecks:
        (overrides.noExistingPR ?? true) && (overrides.notClaimed ?? true),
      checks: {
        noExistingPR: overrides.noExistingPR ?? true,
        notClaimed: overrides.notClaimed ?? true,
        projectActive: true,
        clearRequirements: true,
        contributionGuidelinesFound: true,
      },
      notes: [],
    },
    projectHealth: {
      repo: "owner/repo",
      lastCommitAt: "2026-03-01T00:00:00.000Z",
      daysSinceLastCommit: 1,
      openIssuesCount: 10,
      avgIssueResponseDays: 2,
      ciStatus: "passing",
      isActive: true,
    },
    recommendation: overrides.recommendation ?? "approve",
    reasonsToSkip: [],
    reasonsToApprove: ["Active project"],
    viabilityScore: overrides.viabilityScore ?? 75,
    searchPriority: "normal",
  };
}

describe("vetList", () => {
  beforeEach(async () => {
    const freshState = ScoutStateSchema.parse({ version: 1 });
    await setMockState(freshState);
  });

  it("returns empty results when no saved results", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    const scout = new OssScout("fake-token", state);

    const result = await scout.vetList();

    expect(result.results).toEqual([]);
    expect(result.summary.total).toBe(0);
    expect(result.summary.stillAvailable).toBe(0);
    expect(result.prunedCount).toBeUndefined();
  });

  it("looks up merged-PR counts for all repos in one batch before vetting (#436)", async () => {
    const { OssScout } = await import("../scout.js");
    const { IssueVetter } = await import("../core/issue-vetting.js");
    const scout = new OssScout(
      "fake-token",
      ScoutStateSchema.parse({
        version: 1,
        savedResults: [
          makeSavedCandidate(),
          makeSavedCandidate({
            issueUrl: "https://github.com/other/lib/issues/2",
          }),
        ],
      }),
    );
    const prefetch = vi
      .spyOn(IssueVetter.prototype, "prefetchMergedPRCounts")
      .mockResolvedValue();
    const vet = vi
      .spyOn(scout, "vetIssue")
      .mockResolvedValue(makeIssueCandidate());

    await scout.vetList();

    expect(prefetch).toHaveBeenCalledExactlyOnceWith([
      { owner: "owner", repo: "repo" },
      { owner: "other", repo: "lib" },
    ]);
    expect(prefetch.mock.invocationCallOrder[0]).toBeLessThan(
      vet.mock.invocationCallOrder[0]!,
    );
    prefetch.mockRestore();
  });

  it("classifies still_available issues correctly", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    vi.spyOn(scout, "vetIssue").mockResolvedValue(makeIssueCandidate());

    const result = await scout.vetList();

    expect(result.results).toHaveLength(1);
    expect(result.results[0].status).toBe("still_available");
    expect(result.results[0].recommendation).toBe("approve");
    expect(result.results[0].viabilityScore).toBe(75);
    expect(result.summary.stillAvailable).toBe(1);
  });

  it("classifies claimed issues correctly", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    vi.spyOn(scout, "vetIssue").mockResolvedValue(
      makeIssueCandidate({ notClaimed: false, recommendation: "skip" }),
    );

    const result = await scout.vetList();

    expect(result.results[0].status).toBe("claimed");
    expect(result.summary.claimed).toBe(1);
  });

  it("classifies has_pr issues correctly", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    vi.spyOn(scout, "vetIssue").mockResolvedValue(
      makeIssueCandidate({ noExistingPR: false, recommendation: "skip" }),
    );

    const result = await scout.vetList();

    expect(result.results[0].status).toBe("has_pr");
    expect(result.summary.hasPR).toBe(1);
  });

  it("reports a status transition and persists the new status (#165)", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [
      makeSavedCandidate({ lastStatus: "still_available" }),
    ];
    const scout = new OssScout("fake-token", state);

    // Now claimed.
    vi.spyOn(scout, "vetIssue").mockResolvedValue(
      makeIssueCandidate({ notClaimed: false, recommendation: "skip" }),
    );

    const result = await scout.vetList();

    expect(result.transitions).toHaveLength(1);
    expect(result.transitions[0]).toMatchObject({
      from: "still_available",
      to: "claimed",
    });
    // New status persisted for the next run.
    expect(scout.getSavedResults()[0].lastStatus).toBe("claimed");
  });

  it("emits no transitions on a first run (no prior status) but records status (#165)", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()]; // no lastStatus
    const scout = new OssScout("fake-token", state);

    vi.spyOn(scout, "vetIssue").mockResolvedValue(makeIssueCandidate());

    const result = await scout.vetList();

    expect(result.transitions).toEqual([]);
    expect(scout.getSavedResults()[0].lastStatus).toBe("still_available");
  });

  it("does not report a transition when the status is unchanged (#165)", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [
      makeSavedCandidate({ lastStatus: "still_available" }),
    ];
    const scout = new OssScout("fake-token", state);

    vi.spyOn(scout, "vetIssue").mockResolvedValue(makeIssueCandidate());

    const result = await scout.vetList();
    expect(result.transitions).toEqual([]);
  });

  it("propagates 401 auth errors instead of swallowing per-item", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [
      makeSavedCandidate({ issueUrl: "https://github.com/a/b/issues/1" }),
      makeSavedCandidate({ issueUrl: "https://github.com/a/b/issues/2" }),
    ];
    const scout = new OssScout("fake-token", state);

    const authErr = Object.assign(new Error("Bad credentials"), {
      status: 401,
    });
    vi.spyOn(scout, "vetIssue").mockRejectedValue(authErr);

    await expect(scout.vetList()).rejects.toThrow("Bad credentials");
  });

  it("propagates rate-limit errors instead of producing N error rows", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [
      makeSavedCandidate({ issueUrl: "https://github.com/a/b/issues/1" }),
      makeSavedCandidate({ issueUrl: "https://github.com/a/b/issues/2" }),
    ];
    const scout = new OssScout("fake-token", state);

    const rateErr = Object.assign(new Error("API rate limit exceeded"), {
      status: 429,
    });
    vi.spyOn(scout, "vetIssue").mockRejectedValue(rateErr);

    await expect(scout.vetList()).rejects.toThrow("rate limit");
  });

  it("classifies closed-but-200 issues via issueState (#120)", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    // GitHub returns 200 for closed issues; only issueState reveals it
    vi.spyOn(scout, "vetIssue").mockResolvedValue({
      ...makeIssueCandidate({ recommendation: "skip" }),
      issueState: "closed" as const,
    });

    const result = await scout.vetList({ prune: true });
    expect(result.results[0].status).toBe("closed");
    expect(result.summary.closed).toBe(1);
    expect(result.prunedCount).toBe(1);
    expect(scout.getSavedResults()).toHaveLength(0);
  });

  it("classifies closed issues from 410 (gone) errors", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    const gone = Object.assign(new Error("Gone"), { status: 410 });
    vi.spyOn(scout, "vetIssue").mockRejectedValue(gone);

    const result = await scout.vetList();
    expect(result.results[0].status).toBe("closed");
    expect(result.summary.closed).toBe(1);
  });

  it("classifies closed issues from 404 errors", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    const notFound = Object.assign(new Error("Not Found"), { status: 404 });
    vi.spyOn(scout, "vetIssue").mockRejectedValue(notFound);

    const result = await scout.vetList();

    expect(result.results[0].status).toBe("closed");
    expect(result.results[0].errorMessage).toBe("Not Found");
    expect(result.summary.closed).toBe(1);
  });

  it("classifies generic errors correctly", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    vi.spyOn(scout, "vetIssue").mockRejectedValue(new Error("Network timeout"));

    const result = await scout.vetList();

    expect(result.results[0].status).toBe("error");
    expect(result.results[0].errorMessage).toBe("Network timeout");
    expect(result.summary.errors).toBe(1);
  });

  it("computes summary counts correctly with mixed statuses", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [
      makeSavedCandidate({
        issueUrl: "https://github.com/a/b/issues/1",
        repo: "a/b",
        number: 1,
      }),
      makeSavedCandidate({
        issueUrl: "https://github.com/a/b/issues/2",
        repo: "a/b",
        number: 2,
      }),
      makeSavedCandidate({
        issueUrl: "https://github.com/c/d/issues/3",
        repo: "c/d",
        number: 3,
      }),
      makeSavedCandidate({
        issueUrl: "https://github.com/e/f/issues/4",
        repo: "e/f",
        number: 4,
      }),
    ];
    const scout = new OssScout("fake-token", state);

    let callCount = 0;
    vi.spyOn(scout, "vetIssue").mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return makeIssueCandidate(); // still_available
      if (callCount === 2) return makeIssueCandidate({ notClaimed: false }); // claimed
      if (callCount === 3) {
        throw Object.assign(new Error("Not Found"), { status: 404 }); // closed
      }
      return makeIssueCandidate({ noExistingPR: false }); // has_pr
    });

    const result = await scout.vetList();

    expect(result.summary.total).toBe(4);
    expect(result.summary.stillAvailable).toBe(1);
    expect(result.summary.claimed).toBe(1);
    expect(result.summary.closed).toBe(1);
    expect(result.summary.hasPR).toBe(1);
    expect(result.summary.errors).toBe(0);
  });

  it("prunes unavailable issues from savedResults", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [
      makeSavedCandidate({
        issueUrl: "https://github.com/a/b/issues/1",
        repo: "a/b",
        number: 1,
      }),
      makeSavedCandidate({
        issueUrl: "https://github.com/c/d/issues/2",
        repo: "c/d",
        number: 2,
      }),
      makeSavedCandidate({
        issueUrl: "https://github.com/e/f/issues/3",
        repo: "e/f",
        number: 3,
      }),
    ];
    const scout = new OssScout("fake-token", state);

    let callCount = 0;
    vi.spyOn(scout, "vetIssue").mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return makeIssueCandidate(); // still_available
      if (callCount === 2) return makeIssueCandidate({ notClaimed: false }); // claimed
      throw Object.assign(new Error("Not Found"), { status: 404 }); // closed
    });

    const result = await scout.vetList({ prune: true });

    expect(result.prunedCount).toBe(2);
    expect(scout.getSavedResults()).toHaveLength(1);
    expect(scout.getSavedResults()[0].issueUrl).toBe(
      "https://github.com/a/b/issues/1",
    );
  });

  it("keeps results it could not read when pruning (#450)", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);
    vi.spyOn(scout, "vetIssue").mockRejectedValue(
      Object.assign(new Error("Server Error"), { status: 500 }),
    );

    const result = await scout.vetList({ prune: true });

    expect(result.summary.errors).toBe(1);
    expect(result.prunedCount).toBe(0);
    expect(scout.getSavedResults()).toHaveLength(1);
    expect(scout.getState().tombstones).toEqual([]);
  });

  it("does not call an issue available when its PR check failed (#450)", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate({ lastStatus: "has_pr" })];
    const scout = new OssScout("fake-token", state);
    const vet = vi.spyOn(scout, "vetIssue");
    vet.mockResolvedValue({
      ...makeIssueCandidate(),
      availabilityUnknown: "Server Error",
    });

    const result = await scout.vetList({ prune: true });

    expect(result.results).toMatchObject([{ status: "error", ok: false }]);
    expect(result.transitions).toEqual([]);
    expect(scout.getSavedResults()[0].lastStatus).toBe("has_pr");

    // A check that did complete still counts.
    vet.mockResolvedValue({
      ...makeIssueCandidate({ notClaimed: false }),
      availabilityUnknown: "Server Error",
    });
    expect((await scout.vetList()).results[0].status).toBe("claimed");
  });

  it("records when it saw a status", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);
    vi.spyOn(scout, "vetIssue").mockResolvedValue(makeIssueCandidate());

    await scout.vetList();

    const [saved] = scout.getSavedResults();
    expect(saved.lastStatus).toBe("still_available");
    expect(Date.parse(saved.lastStatusAt!)).not.toBeNaN();
  });

  it("does not prune when prune option is false", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [makeSavedCandidate()];
    const scout = new OssScout("fake-token", state);

    vi.spyOn(scout, "vetIssue").mockRejectedValue(new Error("Not Found"));

    const result = await scout.vetList({ prune: false });

    expect(result.prunedCount).toBeUndefined();
    expect(scout.getSavedResults()).toHaveLength(1);
  });

  it("respects concurrency option", async () => {
    const { OssScout } = await import("../scout.js");
    const state = ScoutStateSchema.parse({ version: 1 });
    state.savedResults = [
      makeSavedCandidate({
        issueUrl: "https://github.com/a/b/issues/1",
        repo: "a/b",
        number: 1,
      }),
      makeSavedCandidate({
        issueUrl: "https://github.com/a/b/issues/2",
        repo: "a/b",
        number: 2,
      }),
      makeSavedCandidate({
        issueUrl: "https://github.com/a/b/issues/3",
        repo: "a/b",
        number: 3,
      }),
    ];
    const scout = new OssScout("fake-token", state);

    let maxConcurrent = 0;
    let currentConcurrent = 0;

    vi.spyOn(scout, "vetIssue").mockImplementation(async () => {
      currentConcurrent++;
      maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
      await new Promise((resolve) => setTimeout(resolve, 10));
      currentConcurrent--;
      return makeIssueCandidate();
    });

    await scout.vetList({ concurrency: 2 });

    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });
});
