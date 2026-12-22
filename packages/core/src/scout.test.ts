import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createScout, OssScout, toGistOctokit } from "./scout.js";
import { GistStateStore, mergeStates } from "./core/gist-state-store.js";
import type { BootstrapResult } from "./core/gist-state-store.js";
import { ScoutStateSchema } from "./core/schemas.js";
import type { ScoutState } from "./core/schemas.js";
import type { IssueCandidate } from "./core/types.js";
import type { Octokit } from "@octokit/rest";
import { IssueDiscovery } from "./core/issue-discovery.js";
import { ValidationError } from "./core/errors.js";

vi.mock("./core/feature-discovery.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./core/feature-discovery.js")>();
  return {
    ...actual,
    discoverFeatures: vi.fn(),
  };
});

import { discoverFeatures } from "./core/feature-discovery.js";

// In-memory local-state stub so the default ("local") createScout path is
// hermetic and never touches the developer's real ~/.oss-scout/state.json.
// Tests seed `localStateStore.current` (see beforeEach) with a parsed state.
const localStateStore = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("./core/local-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./core/local-state.js")>();
  return {
    ...actual,
    loadLocalState: vi.fn(() => localStateStore.current),
    readLocalState: vi.fn(() => localStateStore.current),
    saveLocalState: vi.fn((s: unknown) => {
      localStateStore.current = s;
    }),
    withStateLock: vi.fn((fn: () => unknown) => fn()),
  };
});

// Stub the shared cache singleton so cache-burning entry points
// (search/features/vetList) never touch the real ~/.oss-scout/cache in tests.
vi.mock("./core/http-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./core/http-cache.js")>();
  const setAt = new Map<string, number>();
  return {
    ...actual,
    getHttpCache: () =>
      ({
        evictStale: () => 0,
        set: (key: string) => setAt.set(key, Date.now()),
        getEntryIfFresh: (key: string, maxAgeMs: number) =>
          Date.now() - (setAt.get(key) ?? -Infinity) <= maxAgeMs ? {} : null,
      }) as unknown as ReturnType<typeof actual.getHttpCache>,
  };
});

// Replace only the GistStateStore class so createScout's gist path is testable
// (#162); mergeStates and the rest of the module stay real.
vi.mock("./core/gist-state-store.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./core/gist-state-store.js")>();
  return { ...actual, GistStateStore: vi.fn() };
});

function makeState(overrides: Partial<ScoutState> = {}): ScoutState {
  return ScoutStateSchema.parse({ version: 1, ...overrides });
}

describe("createScout", () => {
  beforeEach(() => {
    localStateStore.current = ScoutStateSchema.parse({ version: 1 });
  });

  it("default (local) mode loads local state, not throwaway in-memory (#116)", async () => {
    // The stored local state carries a real preference; the default scout
    // must surface it rather than silently starting from blank defaults
    localStateStore.current = ScoutStateSchema.parse({
      version: 1,
      preferences: { githubUsername: "stored-user" },
    });
    const scout = await createScout({ githubToken: "test-token" });
    expect(scout).toBeInstanceOf(OssScout);
    expect(scout.getPreferences().githubUsername).toBe("stored-user");
  });

  it("default (local) mode persists on checkpoint (#116)", async () => {
    const { saveLocalState } = await import("./core/local-state.js");
    const scout = await createScout({ githubToken: "test-token" });
    scout.recordMergedPR({
      url: "https://github.com/o/r/pull/1",
      title: "t",
      mergedAt: "2026-01-01T00:00:00Z",
      repo: "o/r",
    });
    const ok = await scout.checkpoint();
    expect(ok).toBe(true);
    expect(saveLocalState).toHaveBeenCalled();
    // The saved state actually contains the recorded PR (not a no-op success)
    const saved = localStateStore.current as ScoutState;
    expect(saved.mergedPRs).toHaveLength(1);
  });

  it("local-mode checkpoint merges concurrent on-disk changes instead of clobbering them (#294)", async () => {
    // A long-lived scout (the MCP server) checkpoints days after boot; any
    // state.json change the CLI made in between must survive the write.
    const scout = await createScout({ githubToken: "test-token" });
    scout.recordMergedPR({
      url: "https://github.com/o/r/pull/1",
      title: "from scout",
      mergedAt: "2026-01-01T00:00:00Z",
      repo: "o/r",
    });

    // Simulate the CLI writing a different merged PR to disk after the
    // scout booted.
    localStateStore.current = ScoutStateSchema.parse({
      version: 1,
      mergedPRs: [
        {
          url: "https://github.com/o/r/pull/2",
          title: "from CLI",
          mergedAt: "2026-01-02T00:00:00Z",
          repo: "o/r",
        },
      ],
    });

    expect(await scout.checkpoint()).toBe(true);
    const saved = localStateStore.current as ScoutState;
    const urls = saved.mergedPRs.map((p) => p.url);
    expect(urls).toContain("https://github.com/o/r/pull/1");
    expect(urls).toContain("https://github.com/o/r/pull/2");
  });

  it("local-mode checkpoint does not resurrect a PR that was just resolved (#303)", async () => {
    // The on-disk state still lists the PR as open (written before this
    // process resolved it); the checkpoint merge must not union it back.
    const url = "https://github.com/o/r/pull/7";
    localStateStore.current = ScoutStateSchema.parse({
      version: 1,
      openPRs: [{ url, title: "t", openedAt: "2026-06-01T00:00:00Z" }],
    });
    const scout = await createScout({ githubToken: "test-token" });
    scout.recordMergedPR({
      url,
      title: "t",
      mergedAt: "2026-06-02T00:00:00Z",
      repo: "o/r",
    });

    expect(await scout.checkpoint()).toBe(true);
    const saved = localStateStore.current as ScoutState;
    expect(saved.openPRs.find((p) => p.url === url)).toBeUndefined();
    expect(saved.mergedPRs.find((p) => p.url === url)).toBeDefined();
  });

  describe("reloadLocal (#440)", () => {
    const fromCli = () =>
      ScoutStateSchema.parse({
        version: 1,
        preferences: { minStars: 777 },
        preferencesUpdatedAt: "2026-06-02T00:00:00.000Z",
      });

    it("picks up a setting another process saved", async () => {
      const scout = await createScout({ githubToken: "t" });
      localStateStore.current = fromCli();
      scout.reloadLocal();
      expect(scout.getPreferences().minStars).toBe(777);
      expect(scout.isDirty()).toBe(false);
    });

    it("keeps changes that are not saved yet", async () => {
      const scout = await createScout({ githubToken: "t" });
      scout.updatePreferences({ languages: ["go"] });
      scout.skipIssue("https://github.com/o/r/issues/1");
      localStateStore.current = fromCli();

      scout.reloadLocal();

      expect(scout.getPreferences()).toMatchObject({
        minStars: 777,
        languages: ["go"],
      });
      expect(scout.getSkippedIssues()).toHaveLength(1);
      expect(scout.isDirty()).toBe(true);
    });

    it("keeps the loaded state when the file is gone or unreadable", async () => {
      localStateStore.current = fromCli();
      const scout = await createScout({ githubToken: "t" });
      const { readLocalState } = await import("./core/local-state.js");
      vi.mocked(readLocalState).mockReturnValueOnce(null);
      scout.reloadLocal();
      vi.mocked(readLocalState).mockImplementationOnce(() => {
        throw new Error("EACCES");
      });
      scout.reloadLocal();
      expect(scout.getPreferences().minStars).toBe(777);
    });

    it("leaves a caller-owned state alone", async () => {
      const scout = await createScout({
        githubToken: "t",
        persistence: "provided",
        initialState: makeState(),
      });
      localStateStore.current = fromCli();
      scout.reloadLocal();
      expect(scout.getPreferences().minStars).toBe(50);
    });
  });

  it("withLocalLock locks state.json only in local mode", async () => {
    const { withStateLock } = await import("./core/local-state.js");
    vi.mocked(withStateLock).mockClear();
    const provided = await createScout({
      githubToken: "t",
      persistence: "provided",
      initialState: makeState(),
    });
    expect(provided.withLocalLock(() => 1)).toBe(1);
    expect(withStateLock).not.toHaveBeenCalled();

    const local = await createScout({ githubToken: "t" });
    expect(local.withLocalLock(() => 2)).toBe(2);
    expect(withStateLock).toHaveBeenCalledOnce();
  });

  it("creates instance with provided state", async () => {
    const state = makeState({
      preferences: {
        githubUsername: "testuser",
        languages: ["python"],
        labels: ["help wanted"],
        excludeRepos: [],
        aiPolicyBlocklist: [],
        projectCategories: [],
        minStars: 100,
        maxIssueAgeDays: 60,
        includeDocIssues: false,
        minRepoScoreThreshold: 5,
      },
    });
    const scout = await createScout({
      githubToken: "test-token",
      persistence: "provided",
      initialState: state,
    });
    expect(scout.getPreferences().githubUsername).toBe("testuser");
    expect(scout.getPreferences().languages).toEqual(["python"]);
  });
});

describe("OssScout", () => {
  function makeScout(stateOverrides: Partial<ScoutState> = {}): OssScout {
    return new OssScout("test-token", makeState(stateOverrides));
  }

  describe("state reads", () => {
    it("returns empty arrays for fresh state", () => {
      const scout = makeScout();
      expect(scout.getReposWithMergedPRs()).toEqual([]);
      expect(scout.getStarredRepos()).toEqual([]);
    });

    it("returns preferences", () => {
      const scout = makeScout();
      const prefs = scout.getPreferences();
      expect(prefs.languages).toEqual(["any"]);
    });

    it("returns null for unknown repo score", () => {
      const scout = makeScout();
      expect(scout.getRepoScore("unknown/repo")).toBeNull();
    });

    it("returns score for known repo", () => {
      const scout = makeScout({
        repoScores: {
          "owner/repo": {
            repo: "owner/repo",
            score: 8,
            mergedPRCount: 3,
            closedWithoutMergeCount: 0,
            avgResponseDays: null,
            lastEvaluatedAt: "2025-01-01T00:00:00Z",
            signals: {
              hasActiveMaintainers: true,
              isResponsive: true,
              hasHostileComments: false,
            },
          },
        },
      });
      expect(scout.getRepoScore("owner/repo")).toBe(8);
    });
  });

  describe("recordMergedPR", () => {
    it("adds PR to state", () => {
      const scout = makeScout();
      scout.recordMergedPR({
        url: "https://github.com/owner/repo/pull/1",
        title: "Fix bug",
        mergedAt: "2025-01-01T00:00:00Z",
        repo: "owner/repo",
      });
      expect(scout.getState().mergedPRs).toHaveLength(1);
      expect(scout.getReposWithMergedPRs()).toEqual(["owner/repo"]);
      expect(scout.isDirty()).toBe(true);
    });

    it("deduplicates by URL", () => {
      const scout = makeScout();
      const pr = {
        url: "https://github.com/owner/repo/pull/1",
        title: "Fix bug",
        mergedAt: "2025-01-01T00:00:00Z",
        repo: "owner/repo",
      };
      scout.recordMergedPR(pr);
      scout.recordMergedPR(pr);
      expect(scout.getState().mergedPRs).toHaveLength(1);
    });

    it("updates repo score", () => {
      const scout = makeScout();
      scout.recordMergedPR({
        url: "https://github.com/owner/repo/pull/1",
        title: "Fix bug",
        mergedAt: "2025-01-01T00:00:00Z",
        repo: "owner/repo",
      });
      const score = scout.getRepoScoreRecord("owner/repo");
      expect(score).toBeDefined();
      expect(score!.mergedPRCount).toBe(1);
      expect(score!.score).toBeGreaterThanOrEqual(1);
      expect(score!.score).toBeLessThanOrEqual(10);
    });
  });

  describe("recordOpenPR", () => {
    it("adds PR to state and surfaces repo via getReposWithOpenPRs", () => {
      const scout = makeScout();
      scout.recordOpenPR({
        url: "https://github.com/owner/repo/pull/1",
        title: "Draft PR",
        openedAt: "2026-01-01T00:00:00Z",
        repo: "owner/repo",
      });
      expect(scout.getState().openPRs).toHaveLength(1);
      expect(scout.getReposWithOpenPRs()).toEqual(["owner/repo"]);
      expect(scout.isDirty()).toBe(true);
    });

    it("deduplicates by URL", () => {
      const scout = makeScout();
      const pr = {
        url: "https://github.com/owner/repo/pull/1",
        title: "Draft",
        openedAt: "2026-01-01T00:00:00Z",
        repo: "owner/repo",
      };
      scout.recordOpenPR(pr);
      scout.recordOpenPR(pr);
      expect(scout.getState().openPRs).toHaveLength(1);
    });

    it("does not update repo score (open PRs are not a merge signal)", () => {
      const scout = makeScout();
      scout.recordOpenPR({
        url: "https://github.com/owner/repo/pull/1",
        title: "Draft",
        openedAt: "2026-01-01T00:00:00Z",
        repo: "owner/repo",
      });
      expect(scout.getRepoScoreRecord("owner/repo")).toBeUndefined();
    });
  });

  describe("recordClosedPR", () => {
    it("adds PR to state and updates score", () => {
      const scout = makeScout();
      scout.recordClosedPR({
        url: "https://github.com/owner/repo/pull/1",
        title: "Rejected PR",
        closedAt: "2025-01-01T00:00:00Z",
        repo: "owner/repo",
      });
      expect(scout.getState().closedPRs).toHaveLength(1);
      const score = scout.getRepoScoreRecord("owner/repo");
      expect(score!.closedWithoutMergeCount).toBe(1);
    });

    it("deduplicates by URL", () => {
      const scout = makeScout();
      const pr = {
        url: "https://github.com/owner/repo/pull/1",
        title: "Rejected",
        closedAt: "2025-01-01T00:00:00Z",
        repo: "owner/repo",
      };
      scout.recordClosedPR(pr);
      scout.recordClosedPR(pr);
      expect(scout.getState().closedPRs).toHaveLength(1);
    });
  });

  describe("getClosedWithoutMergeCount", () => {
    it("returns the tracked repo-score count when a score record exists", () => {
      const scout = makeScout();
      scout.recordClosedPR({
        url: "https://github.com/owner/repo/pull/1",
        title: "Rejected PR",
        closedAt: "2025-01-01T00:00:00Z",
        repo: "owner/repo",
      });
      scout.recordClosedPR({
        url: "https://github.com/owner/repo/pull/2",
        title: "Also rejected",
        closedAt: "2025-02-01T00:00:00Z",
        repo: "owner/repo",
      });
      expect(scout.getClosedWithoutMergeCount("owner/repo")).toBe(2);
    });

    it("falls back to counting closedPRs when no score record exists", () => {
      const state = makeState({
        closedPRs: [
          {
            url: "https://github.com/owner/repo/pull/9",
            title: "Old rejection",
            closedAt: "2024-01-01T00:00:00Z",
          },
        ],
      });
      const scout = new OssScout("fake-token", state);
      expect(scout.getClosedWithoutMergeCount("owner/repo")).toBe(1);
      expect(scout.getClosedWithoutMergeCount("other/repo")).toBe(0);
    });
  });

  describe("updatePreferences", () => {
    it("updates specific preferences", () => {
      const scout = makeScout();
      scout.updatePreferences({ languages: ["rust"], minStars: 200 });
      expect(scout.getPreferences().languages).toEqual(["rust"]);
      expect(scout.getPreferences().minStars).toBe(200);
      expect(scout.isDirty()).toBe(true);
    });

    it("preserves other preferences", () => {
      const scout = makeScout();
      scout.updatePreferences({ languages: ["rust"] });
      expect(scout.getPreferences().labels).toEqual([
        "good first issue",
        "help wanted",
      ]);
    });
  });

  describe("deletion tombstones (#117)", () => {
    it("records a tombstone when an issue is unskipped", () => {
      const scout = makeScout();
      scout.skipIssue("https://github.com/a/b/issues/1");
      scout.unskipIssue("https://github.com/a/b/issues/1");
      const tombstones = scout.getState().tombstones ?? [];
      expect(tombstones.map((t) => t.url)).toContain(
        "https://github.com/a/b/issues/1",
      );
    });

    it("records tombstones when the skip list is cleared", () => {
      const scout = makeScout();
      scout.skipIssue("https://github.com/a/b/issues/1");
      scout.skipIssue("https://github.com/a/b/issues/2");
      scout.clearSkippedIssues();
      const urls = (scout.getState().tombstones ?? []).map((t) => t.url);
      expect(urls).toContain("https://github.com/a/b/issues/1");
      expect(urls).toContain("https://github.com/a/b/issues/2");
    });

    it("records tombstones when results are cleared", () => {
      const scout = makeScout({
        savedResults: [
          {
            issueUrl: "https://github.com/a/b/issues/3",
            repo: "a/b",
            number: 3,
            title: "t",
            labels: [],
            recommendation: "approve",
            viabilityScore: 80,
            searchPriority: "normal",
            firstSeenAt: "2026-06-01T00:00:00Z",
            lastSeenAt: "2026-06-01T00:00:00Z",
            lastScore: 80,
          },
        ],
      });
      scout.clearResults();
      expect((scout.getState().tombstones ?? []).map((t) => t.url)).toContain(
        "https://github.com/a/b/issues/3",
      );
    });

    it("does not record a tombstone when unskip removes nothing", () => {
      const scout = makeScout();
      scout.unskipIssue("https://github.com/a/b/issues/nope");
      expect(scout.getState().tombstones ?? []).toHaveLength(0);
    });
  });

  describe("transient vs permanent skip routing (#348)", () => {
    function makeCandidate(
      url: string,
      reasonsToSkip: string[],
    ): IssueCandidate {
      return {
        issue: {
          url,
          repo: "o/r",
          number: 1,
          title: "t",
          body: "",
          labels: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          commentsCount: 0,
          author: "user",
        },
        recommendation: "skip",
        reasonsToSkip,
        reasonsToApprove: [],
        viabilityScore: 0,
        searchPriority: "normal",
        notes: [],
      };
    }

    it("marks terminal skip (issue closed) as permanent", () => {
      const scout = makeScout();
      scout.saveResults([
        makeCandidate("https://github.com/o/r/issues/1", ["Issue is closed"]),
      ]);
      const entry = scout
        .getSkippedIssues()
        .find((s) => s.url === "https://github.com/o/r/issues/1");
      expect(entry?.permanent).toBe(true);
    });

    it("marks terminal skip (linked PR merged) as permanent", () => {
      const scout = makeScout();
      scout.saveResults([
        makeCandidate("https://github.com/o/r/issues/2", [
          "Linked PR already merged",
        ]),
      ]);
      const entry = scout
        .getSkippedIssues()
        .find((s) => s.url === "https://github.com/o/r/issues/2");
      expect(entry?.permanent).toBe(true);
    });

    it("marks transient skip (closed competing PR) as non-permanent", () => {
      const scout = makeScout();
      scout.saveResults([
        makeCandidate("https://github.com/o/r/issues/3", [
          "Linked PR closed without merge",
        ]),
      ]);
      const entry = scout
        .getSkippedIssues()
        .find((s) => s.url === "https://github.com/o/r/issues/3");
      expect(entry?.permanent).toBe(false);
    });

    it("marks transient skip (own in-flight PR) as non-permanent", () => {
      const scout = makeScout();
      scout.saveResults([
        makeCandidate("https://github.com/o/r/issues/4", [
          "You already have a PR in flight",
        ]),
      ]);
      const entry = scout
        .getSkippedIssues()
        .find((s) => s.url === "https://github.com/o/r/issues/4");
      expect(entry?.permanent).toBe(false);
    });

    it("marks transient skip (soft-skip accumulation) as non-permanent", () => {
      const scout = makeScout();
      scout.saveResults([
        makeCandidate("https://github.com/o/r/issues/5", [
          "Already claimed",
          "Inactive project",
          "Unclear requirements",
        ]),
      ]);
      const entry = scout
        .getSkippedIssues()
        .find((s) => s.url === "https://github.com/o/r/issues/5");
      expect(entry?.permanent).toBe(false);
    });

    it("cullExpiredSkips does not remove permanent entries", () => {
      const scout = makeScout({
        skippedIssues: [
          {
            url: "https://github.com/o/r/issues/10",
            repo: "o/r",
            number: 10,
            title: "t",
            skippedAt: "2025-01-01T00:00:00Z",
            permanent: true,
          },
        ],
      });
      scout.cullExpiredSkips(1);
      expect(scout.getSkippedIssues()).toHaveLength(1);
    });

    it("cullExpiredSkips removes expired non-permanent entries", () => {
      const scout = makeScout({
        skippedIssues: [
          {
            url: "https://github.com/o/r/issues/11",
            repo: "o/r",
            number: 11,
            title: "t",
            skippedAt: "2025-01-01T00:00:00Z",
            permanent: false,
          },
        ],
      });
      scout.cullExpiredSkips(1);
      expect(scout.getSkippedIssues()).toHaveLength(0);
    });

    it("cullExpiredSkips tombstones culled entries so a merge cannot restore them", () => {
      const expired = {
        url: "https://github.com/o/r/issues/14",
        repo: "o/r",
        number: 14,
        title: "t",
        skippedAt: "2025-01-01T00:00:00Z",
        permanent: false,
      };
      const scout = makeScout({ skippedIssues: [{ ...expired }] });
      expect(scout.cullExpiredSkips(1)).toBe(1);
      expect((scout.getState().tombstones ?? []).map((t) => t.url)).toEqual([
        expired.url,
      ]);

      // Another machine's gist copy still carries the expired transient skip.
      const merged = mergeStates(
        scout.getState(),
        makeState({ skippedIssues: [{ ...expired }] }),
      );
      expect(merged.skippedIssues.map((s) => s.url)).not.toContain(expired.url);
    });

    it("cullExpiredSkips records no tombstones when nothing expires", () => {
      const scout = makeScout({
        skippedIssues: [
          {
            url: "https://github.com/o/r/issues/15",
            repo: "o/r",
            number: 15,
            title: "t",
            skippedAt: "2025-01-01T00:00:00Z",
            permanent: true,
          },
        ],
      });
      expect(scout.cullExpiredSkips(1)).toBe(0);
      expect(scout.getState().tombstones ?? []).toHaveLength(0);
      expect(scout.isDirty()).toBe(false);
    });

    it("a permanent upgrade survives another machine's cull of the transient copy", () => {
      const transient = {
        url: "https://github.com/o/r/issues/16",
        repo: "o/r",
        number: 16,
        title: "t",
        skippedAt: "2025-01-01T00:00:00Z",
        permanent: false,
      };
      vi.useFakeTimers();
      try {
        // Machine A culls its expired transient copy.
        vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
        const a = makeScout({ skippedIssues: [{ ...transient }] });
        a.cullExpiredSkips(1);
        // Later, machine B sees a terminal reason and upgrades the same entry.
        vi.setSystemTime(new Date("2026-06-02T00:00:00Z"));
        const b = makeScout({ skippedIssues: [{ ...transient }] });
        b.skipIssue(transient.url, {
          permanent: true,
          reason: "Issue is closed",
        });

        const merged = mergeStates(a.getState(), b.getState());
        const entry = merged.skippedIssues.find((s) => s.url === transient.url);
        expect(entry?.permanent).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("cullExpiredSkips keeps non-permanent entries within TTL", () => {
      const scout = makeScout({
        skippedIssues: [
          {
            url: "https://github.com/o/r/issues/12",
            repo: "o/r",
            number: 12,
            title: "t",
            skippedAt: new Date().toISOString(),
            permanent: false,
          },
        ],
      });
      scout.cullExpiredSkips(90);
      expect(scout.getSkippedIssues()).toHaveLength(1);
    });

    it("backward compat: entries without permanent field are treated as permanent", () => {
      // Entries written before #348 lack the permanent field. Zod's .default(true)
      // hydrates it when loading from disk; simulate that path by bypassing the
      // TS type system to inject a pre-#348 entry directly.
      const scout = makeScout();
      // biome-ignore: simulating pre-#348 state that lacks the permanent field
      (scout as any).state.skippedIssues = [
        {
          url: "https://github.com/o/r/issues/13",
          repo: "o/r",
          number: 13,
          title: "t",
          skippedAt: "2025-01-01T00:00:00Z",
        },
      ];
      scout.cullExpiredSkips(1);
      expect(scout.getSkippedIssues()).toHaveLength(1);
    });

    it("skipIssue upgrades a transient entry to permanent when a terminal reason arrives", () => {
      const scout = makeScout();
      // First call: transient skip (e.g. closed competing PR)
      scout.skipIssue("https://github.com/o/r/issues/20", {
        permanent: false,
        reason: "Linked PR closed without merge",
      });
      expect(
        scout
          .getSkippedIssues()
          .find((s) => s.url === "https://github.com/o/r/issues/20")?.permanent,
      ).toBe(false);

      // Second call: terminal reason (issue got closed later)
      scout.skipIssue("https://github.com/o/r/issues/20", {
        permanent: true,
        reason: "Issue is closed",
      });
      expect(
        scout
          .getSkippedIssues()
          .find((s) => s.url === "https://github.com/o/r/issues/20")?.permanent,
      ).toBe(true);
      // Confirm the entry is not duplicated
      expect(
        scout
          .getSkippedIssues()
          .filter((s) => s.url === "https://github.com/o/r/issues/20"),
      ).toHaveLength(1);
    });

    it("skipIssue does not downgrade a permanent entry to transient", () => {
      const scout = makeScout();
      scout.skipIssue("https://github.com/o/r/issues/21", { permanent: true });
      scout.skipIssue("https://github.com/o/r/issues/21", { permanent: false });
      expect(
        scout
          .getSkippedIssues()
          .find((s) => s.url === "https://github.com/o/r/issues/21")?.permanent,
      ).toBe(true);
    });
  });

  describe("a vetter skip meets a later decision (#407)", () => {
    const url = "https://github.com/o/r/issues/1";

    function candidate(recommendation: "approve" | "skip"): IssueCandidate {
      return {
        issue: { url, repo: "o/r", number: 1, title: "t", labels: [] },
        recommendation,
        reasonsToSkip: [],
        reasonsToApprove: [],
        viabilityScore: 70,
        searchPriority: "normal",
      } as unknown as IssueCandidate;
    }

    function vetterSkip(overrides: Record<string, unknown> = {}) {
      return {
        url,
        repo: "o/r",
        number: 1,
        title: "t",
        skippedAt: "2026-06-01T00:00:00.000Z",
        permanent: false,
        reason: "Has existing PR",
        ...overrides,
      };
    }

    it.each([
      ["temporary", {}],
      [
        "permanent, let through again under complexIssues warm",
        { permanent: true, reason: "Linked PR already merged" },
      ],
    ])(
      "a result vetted as good replaces its %s skip, also after a merge",
      (_label, overrides) => {
        const before = makeState({ skippedIssues: [vetterSkip(overrides)] });
        const scout = new OssScout("t", structuredClone(before));

        scout.saveResults([candidate("approve")]);

        for (const state of [
          scout.getState(),
          mergeStates(scout.getState(), before),
          mergeStates(before, scout.getState()),
        ]) {
          expect(state.skippedIssues).toEqual([]);
          expect(state.savedResults.map((r) => r.issueUrl)).toEqual([url]);
        }
      },
    );

    it("does not save a manually skipped issue", () => {
      const scout = new OssScout("t", makeState());
      scout.skipIssue(url);
      scout.saveResults([candidate("approve")]);
      expect(scout.getSavedResults()).toEqual([]);
      expect(scout.getSkippedIssues()).toHaveLength(1);
    });

    it("a manual skip made while the search ran survives its result", () => {
      vi.useFakeTimers();
      try {
        const before = makeState({ skippedIssues: [vetterSkip()] });
        const user = new OssScout("t", structuredClone(before));
        const search = new OssScout("t", structuredClone(before));
        vi.setSystemTime(new Date("2026-06-02T00:00:00Z"));
        user.skipIssue(url);
        vi.setSystemTime(new Date("2026-06-03T00:00:00Z"));
        search.saveResults([candidate("approve")]);

        for (const merged of [
          mergeStates(search.getState(), user.getState()),
          mergeStates(user.getState(), search.getState()),
        ]) {
          expect(merged.skippedIssues).toMatchObject([
            { url, permanent: true },
          ]);
          expect(merged.savedResults).toEqual([]);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["temporary", {}],
      ["permanent", { permanent: true, reason: "Linked PR already merged" }],
    ])("skipping by hand takes over a %s vetter skip", (_label, overrides) => {
      const before = makeState({ skippedIssues: [vetterSkip(overrides)] });
      const scout = new OssScout("t", structuredClone(before));

      expect(scout.skipIssue(url, { title: "t" })).toBe(true);
      expect(scout.skipIssue(url)).toBe(false);

      // A reason would let complexIssues "warm" search it again.
      for (const state of [
        scout.getState(),
        mergeStates(before, scout.getState()),
      ]) {
        expect(state.skippedIssues).toHaveLength(1);
        expect(state.skippedIssues[0].permanent).toBe(true);
        expect(state.skippedIssues[0].reason).toBeUndefined();
      }
    });
  });

  describe("smaller state bugs (#440)", () => {
    const url = "https://github.com/o/r/issues/1";

    it("saving a result again keeps lastStatus and unknown fields", () => {
      const saved = {
        issueUrl: url,
        repo: "o/r",
        number: 1,
        title: "old",
        labels: [],
        recommendation: "approve" as const,
        viabilityScore: 80,
        searchPriority: "normal" as const,
        firstSeenAt: "2026-06-01T00:00:00.000Z",
        lastSeenAt: "2026-06-01T00:00:00.000Z",
        lastScore: 80,
        horizon: "quick-win" as const,
        lastStatus: "still_available" as const,
        futureField: 1,
      };
      const before = makeState({ savedResults: [saved] });
      const scout = new OssScout("t", structuredClone(before));

      scout.saveResults([
        {
          issue: { url, repo: "o/r", number: 1, title: "new", labels: [] },
          recommendation: "approve",
          reasonsToSkip: [],
          viabilityScore: 90,
          searchPriority: "normal",
        } as unknown as IssueCandidate,
      ]);

      expect(scout.getSavedResults()).toMatchObject([
        {
          title: "new",
          viabilityScore: 90,
          firstSeenAt: saved.firstSeenAt,
          horizon: "quick-win",
          lastStatus: "still_available",
          futureField: 1,
        },
      ]);
    });

    it("treats differently-cased URLs as the same skip", () => {
      const other = "https://github.com/O/R/issues/1";
      const scout = new OssScout("t", makeState());
      expect(scout.skipIssue(other)).toBe(true);
      expect(scout.skipIssue(url)).toBe(false);
      expect(scout.getSkippedIssues()).toHaveLength(1);

      scout.unskipIssue(url);
      expect(scout.getSkippedIssues()).toEqual([]);
      const merged = mergeStates(
        scout.getState(),
        makeState({
          skippedIssues: [
            {
              url: other,
              repo: "O/R",
              number: 1,
              title: "",
              skippedAt: "2026-06-01T00:00:00.000Z",
              permanent: true,
            },
          ],
        }),
      );
      expect(merged.skippedIssues).toEqual([]);
    });

    it("counts a PR that was closed, reopened and merged only as merged", () => {
      const pr = {
        url: "https://github.com/o/r/pull/1",
        title: "t",
        repo: "o/r",
      };
      const scout = new OssScout("t", makeState());
      scout.recordClosedPR({ ...pr, closedAt: "2026-06-01T00:00:00Z" });
      const whileClosed = structuredClone(scout.getState());
      scout.recordOpenPR({ ...pr, openedAt: "2026-06-02T00:00:00Z" });
      scout.recordMergedPR({ ...pr, mergedAt: "2026-06-03T00:00:00Z" });

      for (const state of [
        scout.getState(),
        mergeStates(scout.getState(), whileClosed),
        mergeStates(whileClosed, scout.getState()),
      ]) {
        expect(state.mergedPRs).toHaveLength(1);
        expect(state.closedPRs).toEqual([]);
        expect(state.openPRs).toEqual([]);
        expect(state.repoScores["o/r"]).toMatchObject({
          score: 6,
          mergedPRCount: 1,
          closedWithoutMergeCount: 0,
        });
      }
    });
  });

  describe("merging with other machines", () => {
    const url = "https://github.com/o/r/issues/1";
    const vetterEntry = {
      url,
      repo: "o/r",
      number: 1,
      title: "t",
      skippedAt: "2026-06-01T00:00:00.000Z",
      permanent: false,
      reason: "Has existing PR",
    };
    const approved = {
      issue: { url, repo: "o/r", number: 1, title: "t", labels: [] },
      recommendation: "approve",
      reasonsToSkip: [],
      viabilityScore: 70,
      searchPriority: "normal",
    } as unknown as IssueCandidate;

    /** The two merge directions. */
    const both = (a: OssScout, b: OssScout) => [
      mergeStates(a.getState(), b.getState()),
      mergeStates(b.getState(), a.getState()),
    ];

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-06-10T00:00:00.000Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps tracking a PR that was reopened, and notices when it closes again", () => {
      const pr = {
        url: "https://github.com/o/r/pull/1",
        title: "t",
        repo: "o/r",
      };
      const before = makeScout();
      before.recordClosedPR({ ...pr, closedAt: "2026-06-01T00:00:00Z" });
      expect(before.getRepoScore("o/r")).toBe(4);

      const scout = new OssScout("t", structuredClone(before.getState()));
      scout.recordOpenPR({ ...pr, openedAt: "2026-05-01T00:00:00Z" });
      for (const state of [scout.getState(), ...both(scout, before)]) {
        expect(state.openPRs.map((p) => p.url)).toEqual([pr.url]);
        expect(state.closedPRs).toEqual([]);
        expect(state.repoScores["o/r"]).toMatchObject({
          score: 5,
          closedWithoutMergeCount: 0,
        });
      }

      // GitHub's clock can be behind ours.
      const later = new OssScout("t", structuredClone(scout.getState()));
      later.recordClosedPR({ ...pr, closedAt: "2026-06-09T23:59:00Z" });
      for (const merged of both(later, scout)) {
        expect(merged.openPRs).toEqual([]);
        expect(merged.closedPRs).toHaveLength(1);
        expect(merged.repoScores["o/r"].closedWithoutMergeCount).toBe(1);
      }
    });

    it("dates a result after the deletion of the skip it replaces", () => {
      // Older binaries apply that deletion to saved results as well.
      const scout = makeScout({ skippedIssues: [{ ...vetterEntry }] });
      scout.saveResults([approved]);
      const { savedResults, tombstones } = scout.getState();
      expect(tombstones).toMatchObject([{ url, list: "vetter-skips" }]);
      expect(savedResults[0].lastSeenAt > tombstones[0].removedAt).toBe(true);
    });

    it("deletes and adds again on a machine whose clock is behind", () => {
      const ahead = makeScout();
      ahead.skipIssue(url);
      vi.setSystemTime(new Date("2026-06-09T00:00:00.000Z"));

      const behind = new OssScout("t", structuredClone(ahead.getState()));
      behind.unskipIssue(url);
      for (const merged of both(ahead, behind)) {
        expect(merged.skippedIssues).toEqual([]);
      }

      const again = new OssScout("t", structuredClone(behind.getState()));
      again.skipIssue(url);
      for (const merged of both(again, behind)) {
        expect(merged.skippedIssues).toHaveLength(1);
      }

      again.unskipIssue(url);
      again.saveResults([approved]);
      const cleared = new OssScout("t", structuredClone(again.getState()));
      cleared.clearResults();
      for (const merged of both(again, cleared)) {
        expect(merged.savedResults).toEqual([]);
      }
    });

    it("skipping by hand again outlives an unskip made in between", () => {
      const first = makeScout();
      first.skipIssue(url);
      const other = new OssScout("t", structuredClone(first.getState()));
      vi.setSystemTime(new Date("2026-06-11T00:00:00.000Z"));
      other.unskipIssue(url);
      vi.setSystemTime(new Date("2026-06-12T00:00:00.000Z"));
      const saved = new OssScout("t", structuredClone(first.getState()));
      expect(saved.skipIssue(url)).toBe(false);
      expect(saved.isDirty()).toBe(true);
      for (const merged of both(saved, other)) {
        expect(merged.skippedIssues).toHaveLength(1);
      }
    });

    it("a host's skip with a reason is not taken for the vetter's", () => {
      const scout = makeScout();
      scout.skipIssue(url, { reason: "not for me" });
      scout.saveResults([approved]);
      expect(scout.getSavedResults()).toEqual([]);
      expect(scout.getSkippedIssues()).toMatchObject([
        { reason: "not for me", source: "user" },
      ]);

      const vetted = makeScout();
      vetted.saveResults([
        {
          ...approved,
          recommendation: "skip",
          reasonsToSkip: ["Issue is closed"],
        },
      ]);
      expect(vetted.getSkippedIssues()).toMatchObject([
        { permanent: true, source: "vetter" },
      ]);
      vetted.saveResults([approved]);
      expect(vetted.getSkippedIssues()).toEqual([]);
      expect(vetted.getSavedResults()).toHaveLength(1);
    });

    it("an expired temporary skip leaves another machine's permanent one", () => {
      const here = makeScout({
        skippedIssues: [
          { ...vetterEntry, skippedAt: "2026-01-02T00:00:00.000Z" },
        ],
      });
      const there = makeScout({
        skippedIssues: [
          {
            ...vetterEntry,
            permanent: true,
            skippedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });
      expect(here.cullExpiredSkips()).toBe(1);
      for (const merged of both(here, there)) {
        expect(merged.skippedIssues).toMatchObject([{ permanent: true }]);
      }
    });

    it("drops expired tombstones without a merge", () => {
      const scout = makeScout({
        tombstones: [
          { url: "old", removedAt: "2026-01-01T00:00:00.000Z", list: "saved" },
        ],
      });
      scout.skipIssue(url);
      scout.unskipIssue(url);
      expect(scout.getState().tombstones.map((t) => t.url)).toEqual([url]);
    });
  });

  describe("setStarredRepos", () => {
    it("updates starred repos with timestamp", () => {
      const scout = makeScout();
      scout.setStarredRepos(["owner/repo1", "owner/repo2"]);
      expect(scout.getStarredRepos()).toEqual(["owner/repo1", "owner/repo2"]);
      expect(scout.getState().starredReposLastFetched).toBeDefined();
    });
  });

  describe("checkpoint", () => {
    it("resets dirty flag", async () => {
      const scout = makeScout();
      scout.updatePreferences({ languages: ["go"] });
      expect(scout.isDirty()).toBe(true);
      await scout.checkpoint();
      expect(scout.isDirty()).toBe(false);
    });

    it("returns true when not dirty", async () => {
      const scout = makeScout();
      const result = await scout.checkpoint();
      expect(result).toBe(true);
    });
  });

  it("getReposWithClosedPRs lists each rejecting repo once (#431)", () => {
    const closed = (n: number) => ({
      url: `https://github.com/org/repo/pull/${n}`,
      title: "t",
      closedAt: "2026-01-01T00:00:00Z",
    });
    const scout = new OssScout(
      "test-token",
      makeState({ closedPRs: [closed(1), closed(2)] }),
    );
    expect(scout.getReposWithClosedPRs()).toEqual(["org/repo"]);
  });

  describe("getReposWithMergedPRs", () => {
    it("sorts by merge count descending", () => {
      const scout = makeScout();
      // Add 1 PR to repo-a
      scout.recordMergedPR({
        url: "https://github.com/a/repo/pull/1",
        title: "PR 1",
        mergedAt: "2025-01-01T00:00:00Z",
        repo: "a/repo",
      });
      // Add 2 PRs to repo-b
      scout.recordMergedPR({
        url: "https://github.com/b/repo/pull/1",
        title: "PR 1",
        mergedAt: "2025-01-01T00:00:00Z",
        repo: "b/repo",
      });
      scout.recordMergedPR({
        url: "https://github.com/b/repo/pull/2",
        title: "PR 2",
        mergedAt: "2025-01-02T00:00:00Z",
        repo: "b/repo",
      });
      expect(scout.getReposWithMergedPRs()).toEqual(["b/repo", "a/repo"]);
    });
  });

  describe("score calculation", () => {
    it("clamps score to 1-10 range", () => {
      const scout = makeScout();
      // Record many closed PRs to drive score down
      for (let i = 1; i <= 5; i++) {
        scout.recordClosedPR({
          url: `https://github.com/bad/repo/pull/${i}`,
          title: `Rejected ${i}`,
          closedAt: "2025-01-01T00:00:00Z",
          repo: "bad/repo",
        });
      }
      const score = scout.getRepoScoreRecord("bad/repo");
      expect(score!.score).toBeGreaterThanOrEqual(1);
    });

    it("increases score for merged PRs", () => {
      const scout = makeScout();
      scout.recordMergedPR({
        url: "https://github.com/good/repo/pull/1",
        title: "PR",
        mergedAt: "2025-01-01T00:00:00Z",
        repo: "good/repo",
      });
      const score = scout.getRepoScoreRecord("good/repo");
      expect(score!.score).toBeGreaterThan(5); // base is 5, merged adds
    });
  });
});

describe("OssScout.features", () => {
  it("delegates to discoverFeatures and persists results with horizon stamped", async () => {
    const fakeQuick = {
      issue: {
        url: "https://github.com/foo/bar/issues/1",
        repo: "foo/bar",
        number: 1,
        title: "qw",
        labels: ["enhancement"],
        updatedAt: "2026-05-08",
      },
      vettingResult: { passedAllChecks: true, checks: {}, notes: [] },
      projectHealth: {},
      antiLLMPolicy: { matched: false, matchedKeywords: [], sourceFile: null },
      slmTriage: null,
      recommendation: "approve",
      reasonsToApprove: [],
      reasonsToSkip: [],
      viabilityScore: 80,
      searchPriority: "merged_pr",
      horizon: "quick-win" as const,
    };
    const fakeBigger = {
      ...fakeQuick,
      issue: {
        ...fakeQuick.issue,
        url: "https://github.com/foo/bar/issues/2",
        number: 2,
      },
      horizon: "bigger-bet" as const,
    };
    vi.mocked(discoverFeatures).mockResolvedValue({
      quickWins: [fakeQuick],
      biggerBets: [fakeBigger],
      anchorRepos: ["foo/bar"],
      message: null,
    } as never);

    const state = ScoutStateSchema.parse({
      version: 1,
      repoScores: {
        "foo/bar": {
          repo: "foo/bar",
          score: 5,
          mergedPRCount: 4,
          closedWithoutMergeCount: 0,
          avgResponseDays: null,
          lastEvaluatedAt: "2026-05-08T00:00:00Z",
          signals: {
            hasActiveMaintainers: true,
            isResponsive: true,
            hasHostileComments: false,
          },
        },
      },
    });
    const scout = new OssScout("test-token", state);
    const result = await scout.features({ count: 10 });
    expect(result.quickWins).toHaveLength(1);
    expect(result.biggerBets).toHaveLength(1);
    expect(scout.getSavedResults().find((r) => r.number === 1)?.horizon).toBe(
      "quick-win",
    );
    expect(scout.getSavedResults().find((r) => r.number === 2)?.horizon).toBe(
      "bigger-bet",
    );
  });

  it("forwards featuresAnchorThreshold + featuresSplitRatio prefs to discoverFeatures", async () => {
    vi.mocked(discoverFeatures).mockResolvedValue({
      quickWins: [],
      biggerBets: [],
      anchorRepos: [],
      message: null,
    } as never);
    const state = ScoutStateSchema.parse({
      version: 1,
      preferences: {
        featuresAnchorThreshold: 5,
        featuresSplitRatio: 0.4,
      },
    });
    const scout = new OssScout("test-token", state);
    await scout.features();
    expect(discoverFeatures).toHaveBeenCalledWith(
      expect.objectContaining({
        anchorThreshold: 5,
        splitRatio: 0.4,
        count: 10,
      }),
    );
  });

  it("passes the skip list to feature discovery (#419)", async () => {
    vi.mocked(discoverFeatures).mockResolvedValue({
      quickWins: [],
      biggerBets: [],
      anchorRepos: [],
      message: null,
    });
    const scout = new OssScout("test-token", makeState());
    const url = "https://github.com/foo/bar/issues/9";
    scout.skipIssue(url);
    await scout.features();
    expect(vi.mocked(discoverFeatures).mock.lastCall![0].skippedUrls).toEqual(
      new Set([url]),
    );
  });

  it("records when a run started, also when it fails (#419)", async () => {
    const started = "2026-06-01T10:00:00.000Z";
    vi.useFakeTimers({ now: new Date(started) });
    const failLater = async () => {
      vi.setSystemTime(new Date("2026-06-01T10:05:00Z"));
      throw new ValidationError("nothing found");
    };
    try {
      vi.mocked(discoverFeatures).mockImplementationOnce(failLater);
      const features = new OssScout("test-token", makeState());
      await expect(features.features()).rejects.toThrow("nothing found");
      expect(features.getState().lastSearchAt).toBe(started);
      expect(features.isDirty()).toBe(true);

      vi.setSystemTime(new Date(started));
      const spy = vi
        .spyOn(IssueDiscovery.prototype, "searchIssues")
        .mockImplementationOnce(failLater);
      const search = new OssScout("test-token", makeState());
      await expect(search.search()).rejects.toThrow("nothing found");
      expect(search.getState().lastSearchAt).toBe(started);
      expect(search.isDirty()).toBe(true);
      spy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts issues the vetter ruled out on the skip list (#429)", async () => {
    vi.mocked(discoverFeatures).mockImplementation(async (opts) => {
      opts.onSkipped?.({
        issue: {
          url: "https://github.com/foo/bar/issues/3",
          repo: "foo/bar",
          number: 3,
          title: "done",
        },
        recommendation: "skip",
        reasonsToSkip: ["Linked PR already merged"],
      } as never);
      return {
        quickWins: [],
        biggerBets: [],
        anchorRepos: [],
        message: null,
      };
    });
    const scout = new OssScout("test-token", makeState());
    await scout.features();
    expect(scout.getSkippedIssues()).toMatchObject([
      { url: "https://github.com/foo/bar/issues/3", permanent: true },
    ]);
    expect(scout.getSavedResults()).toEqual([]);
  });

  it("dates a run and its results after a run from a faster clock", async () => {
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    vi.mocked(discoverFeatures).mockRejectedValueOnce(new Error("x"));
    const scout = new OssScout(
      "test-token",
      makeState({ lastSearchAt: ahead }),
    );
    await expect(scout.features()).rejects.toThrow("x");
    scout.saveResults([
      {
        issue: {
          url: "https://github.com/foo/bar/issues/1",
          repo: "foo/bar",
          number: 1,
          title: "t",
          labels: [],
        },
        recommendation: "approve",
        viabilityScore: 1,
        searchPriority: "normal",
      } as never,
    ]);
    // `results --new-only` shows results first seen since the last run.
    const { lastSearchAt } = scout.getState();
    expect(lastSearchAt! > ahead).toBe(true);
    expect(scout.getSavedResults()[0].firstSeenAt >= lastSearchAt!).toBe(true);
  });

  it("complexIssues warm: retries only transient vetter skips, once a day", async () => {
    const TRANSIENT = "https://github.com/foo/bar/issues/41";
    const PERMANENT = "https://github.com/foo/bar/issues/42";
    const BY_HOST = "https://github.com/foo/bar/issues/43";
    const skip = (url: string, reason: string, permanent: boolean) => ({
      url,
      repo: "foo/bar",
      number: 1,
      title: "t",
      skippedAt: new Date().toISOString(),
      reason,
      permanent,
    });
    const seen: ReadonlySet<string>[] = [];
    vi.mocked(discoverFeatures).mockImplementation(async (opts) => {
      seen.push(opts.skippedUrls!);
      if (!opts.skippedUrls!.has(TRANSIENT)) {
        opts.onSkipped?.({
          issue: { url: TRANSIENT, repo: "foo/bar", number: 1, title: "t" },
          recommendation: "skip",
          reasonsToSkip: ["Has existing PR"],
        } as never);
      }
      return { quickWins: [], biggerBets: [], anchorRepos: [], message: null };
    });
    const scout = new OssScout(
      "test-token",
      makeState({
        preferences: { complexIssues: "warm" } as never,
        mergedPRs: [
          {
            url: "https://github.com/foo/bar/pull/9",
            title: "merged",
            mergedAt: "2026-01-01T00:00:00Z",
          },
        ],
        skippedIssues: [
          skip(TRANSIENT, "Has existing PR", false),
          skip(PERMANENT, "Linked PR already merged", true),
          // Reads like the vetter's, but is someone's own decision.
          { ...skip(BY_HOST, "Has existing PR", false), source: "user" },
        ],
      }),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await scout.features();
      await scout.features();
      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      await scout.features();
      await scout.features();
    } finally {
      vi.useRealTimers();
    }
    const retried = [PERMANENT, BY_HOST];
    const remembered = [TRANSIENT, PERMANENT, BY_HOST];
    expect(seen.map((s) => [...s].sort())).toEqual([
      retried,
      remembered,
      retried,
      remembered,
    ]);
  });

  it("does not write CONTRIBUTING.md text to state (#412)", () => {
    const vettingResult = {
      contributionGuidelines: { rawContent: "CONTRIBUTING TEXT" },
    };
    const candidate = (n: number, recommendation: string) =>
      ({
        issue: {
          url: `https://github.com/foo/bar/issues/${n}`,
          repo: "foo/bar",
          number: n,
          title: "t",
          labels: [],
          vettingResult,
        },
        vettingResult,
        recommendation,
        reasonsToSkip: [],
        viabilityScore: 80,
        searchPriority: "normal",
      }) as never;
    const scout = new OssScout("test-token", makeState());
    scout.saveResults([candidate(1, "approve"), candidate(2, "skip")]);
    expect(scout.getSavedResults()).toHaveLength(1);
    expect(scout.getSkippedIssues()).toHaveLength(1);
    expect(JSON.stringify(scout.getState())).not.toContain("CONTRIBUTING TEXT");
  });

  it("per-call overrides take precedence over preferences", async () => {
    vi.mocked(discoverFeatures).mockResolvedValue({
      quickWins: [],
      biggerBets: [],
      anchorRepos: [],
      message: null,
    } as never);
    const state = ScoutStateSchema.parse({
      version: 1,
      preferences: {
        featuresAnchorThreshold: 5,
        featuresSplitRatio: 0.4,
      },
    });
    const scout = new OssScout("test-token", state);
    await scout.features({ count: 4, anchorThreshold: 2, splitRatio: 0.75 });
    expect(discoverFeatures).toHaveBeenCalledWith(
      expect.objectContaining({
        anchorThreshold: 2,
        splitRatio: 0.75,
        count: 4,
      }),
    );
  });
});

describe("OssScout checkpoint + scoring branches (#162)", () => {
  type GistStoreArg = ConstructorParameters<typeof OssScout>[2];

  it("returns false and keeps the dirty flag when the gist push fails", async () => {
    const push = vi.fn().mockResolvedValue(false);
    const gistStore = { push } as unknown as GistStoreArg;
    const scout = new OssScout(
      "test-token",
      ScoutStateSchema.parse({ version: 1 }),
      gistStore,
    );

    // Dirty the scout so checkpoint actually attempts a push.
    scout.updatePreferences({ minStars: 123 });

    expect(await scout.checkpoint()).toBe(false);
    expect(push).toHaveBeenCalledTimes(1);

    // Still dirty: the next checkpoint must retry the push, not no-op.
    expect(await scout.checkpoint()).toBe(false);
    expect(push).toHaveBeenCalledTimes(2);
  });

  it("returns true without pushing when nothing is dirty", async () => {
    const push = vi.fn().mockResolvedValue(true);
    const gistStore = { push } as unknown as GistStoreArg;
    const scout = new OssScout(
      "test-token",
      ScoutStateSchema.parse({ version: 1 }),
      gistStore,
    );

    expect(await scout.checkpoint()).toBe(true);
    expect(push).not.toHaveBeenCalled();
  });

  describe("updateRepoScore signal branches", () => {
    function scoreAfter(update: Parameters<OssScout["updateRepoScore"]>[1]) {
      const scout = new OssScout(
        "test-token",
        ScoutStateSchema.parse({ version: 1 }),
      );
      scout.updateRepoScore("owner/repo", update);
      return scout.getRepoScore("owner/repo");
    }

    it("subtracts 2 for hostile comments", () => {
      expect(scoreAfter({ signals: { hasHostileComments: true } })).toBe(3);
    });

    it("adds 1 for active maintainers", () => {
      expect(scoreAfter({ signals: { hasActiveMaintainers: true } })).toBe(6);
    });

    it("does not score isResponsive (#167: dead weight dropped)", () => {
      // isResponsive no longer affects the score: base 5 with no other signal.
      expect(scoreAfter({ signals: { isResponsive: true } })).toBe(5);
    });

    it("tops out at 9 with all positive signals (isResponsive unscored)", () => {
      // base 5 + merged(+3) + active(+1) = 9; the [1,10] clamp is now
      // defensive only since isResponsive's +1 was removed (#167).
      expect(
        scoreAfter({
          mergedPRCount: 3,
          signals: { isResponsive: true, hasActiveMaintainers: true },
        }),
      ).toBe(9);
    });

    it("clamps the lower bound at 1", () => {
      expect(
        scoreAfter({
          closedWithoutMergeCount: 3,
          signals: { hasHostileComments: true },
        }),
      ).toBe(1);
    });
  });
});

describe("createScout gist mode (#162)", () => {
  function stubBootstrap(result: BootstrapResult): void {
    // Must be a real function (not an arrow) so `new GistStateStore()` works.
    vi.mocked(GistStateStore).mockImplementation(function () {
      return {
        bootstrap: vi.fn().mockResolvedValue(result),
      } as unknown as GistStateStore;
    });
  }

  beforeEach(() => {
    localStateStore.current = ScoutStateSchema.parse({ version: 1 });
    vi.mocked(GistStateStore).mockReset();
  });

  it("adopts the bootstrapped gistId when no override is supplied", async () => {
    stubBootstrap({
      gistId: "boot-gist",
      state: ScoutStateSchema.parse({ version: 1 }),
      created: false,
    });
    const scout = await createScout({
      githubToken: "test-token",
      persistence: "gist",
    });
    expect(scout.getState().gistId).toBe("boot-gist");
  });

  it("never takes persistence from the gist", async () => {
    localStateStore.current = ScoutStateSchema.parse({
      version: 1,
      preferences: { persistence: "gist" },
    });
    const at = "2026-06-05T00:00:00.000Z";
    stubBootstrap({
      gistId: "g",
      state: ScoutStateSchema.parse({
        version: 1,
        preferences: { minStars: 7 },
        preferencesUpdatedAt: at,
        preferenceTimestamps: {
          asOf: at,
          keys: { persistence: at, minStars: at },
        },
      }),
      created: false,
    });
    const scout = await createScout({ githubToken: "t", persistence: "gist" });
    expect(scout.getPreferences()).toMatchObject({
      persistence: "gist",
      minStars: 7,
    });
  });

  it("config.gistId overrides the bootstrapped gistId", async () => {
    stubBootstrap({
      gistId: "boot-gist",
      state: ScoutStateSchema.parse({ version: 1 }),
      created: false,
    });
    const scout = await createScout({
      githubToken: "test-token",
      persistence: "gist",
      gistId: "explicit-gist",
    });
    expect(scout.getState().gistId).toBe("explicit-gist");
  });

  it("merges the bootstrapped gist state with local state (array union)", async () => {
    const skip = (n: number) => ({
      url: `https://github.com/o/r/issues/${n}`,
      repo: "o/r",
      number: n,
      title: `skip ${n}`,
      skippedAt: "2026-06-01T00:00:00Z",
    });
    // A local-only skip and a gist-only skip must both survive the merge —
    // proving mergeStates(local, gist) actually ran rather than the gist
    // state being adopted wholesale.
    localStateStore.current = ScoutStateSchema.parse({
      version: 1,
      skippedIssues: [skip(1)],
    });
    stubBootstrap({
      gistId: "g",
      state: ScoutStateSchema.parse({ version: 1, skippedIssues: [skip(2)] }),
      created: false,
    });
    const scout = await createScout({
      githubToken: "test-token",
      persistence: "gist",
    });
    const urls = scout.getSkippedIssues().map((s) => s.url);
    expect(urls).toContain("https://github.com/o/r/issues/1");
    expect(urls).toContain("https://github.com/o/r/issues/2");
  });

  it("still builds a scout when bootstrap reports a degraded (offline) result", async () => {
    stubBootstrap({
      gistId: "g",
      state: ScoutStateSchema.parse({ version: 1 }),
      created: false,
      degraded: true,
      degradedReason: "rate_limit",
    });
    const scout = await createScout({
      githubToken: "test-token",
      persistence: "gist",
    });
    expect(scout).toBeInstanceOf(OssScout);
  });
});

describe("toGistOctokit adapter (#162)", () => {
  function fakeOctokit(gists: Record<string, unknown>): Octokit {
    return { gists } as unknown as Octokit;
  }

  it("get maps files and drops undefined file entries", async () => {
    const adapter = toGistOctokit(
      fakeOctokit({
        get: async () => ({
          data: {
            id: "g1",
            files: { "state.json": { content: "{}" }, dropme: null },
          },
        }),
      }),
    );
    const { data } = await adapter.gists.get({ gist_id: "g1" });
    expect(data.id).toBe("g1");
    expect(data.files).toEqual({
      "state.json": { content: "{}" },
      dropme: undefined,
    });
  });

  it("get passes through null files", async () => {
    const adapter = toGistOctokit(
      fakeOctokit({ get: async () => ({ data: { id: "g1", files: null } }) }),
    );
    const { data } = await adapter.gists.get({ gist_id: "g1" });
    expect(data.files).toBeNull();
  });

  it("get throws when the response has no id", async () => {
    const adapter = toGistOctokit(
      fakeOctokit({
        get: async () => ({ data: { id: undefined, files: null } }),
      }),
    );
    await expect(adapter.gists.get({ gist_id: "g1" })).rejects.toThrow(/no id/);
  });

  it("create returns the id and throws without one", async () => {
    const create = vi.fn(async () => ({ data: { id: "new" } }));
    const ok = toGistOctokit(fakeOctokit({ create }));
    expect((await ok.gists.create({ files: {} })).data.id).toBe("new");
    // A resend after a lost reply would leave a second gist (#450).
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ request: { retries: 0 } }),
    );

    const bad = toGistOctokit(
      fakeOctokit({ create: async () => ({ data: { id: undefined } }) }),
    );
    await expect(bad.gists.create({ files: {} })).rejects.toThrow(/no id/);
  });

  it("update returns the id and throws without one", async () => {
    const ok = toGistOctokit(
      fakeOctokit({ update: async () => ({ data: { id: "g1" } }) }),
    );
    expect((await ok.gists.update({ gist_id: "g1", files: {} })).data.id).toBe(
      "g1",
    );

    const bad = toGistOctokit(
      fakeOctokit({ update: async () => ({ data: { id: undefined } }) }),
    );
    await expect(
      bad.gists.update({ gist_id: "g1", files: {} }),
    ).rejects.toThrow(/no id/);
  });

  it("list filters out id-less gists and defaults description to null", async () => {
    const adapter = toGistOctokit(
      fakeOctokit({
        list: async () => ({
          data: [
            { id: "g1", description: "mine" },
            { id: undefined, description: "skip" },
            { id: "g2" },
          ],
        }),
      }),
    );
    const { data } = await adapter.gists.list({});
    expect(data).toEqual([
      { id: "g1", description: "mine" },
      { id: "g2", description: null },
    ]);
  });
});

describe("OssScout.vetList partial-results discard (#162)", () => {
  function savedCandidate(n: number) {
    return {
      issueUrl: `https://github.com/o/r/issues/${n}`,
      repo: "o/r",
      number: n,
      title: `Issue ${n}`,
      labels: [],
      recommendation: "approve" as const,
      viabilityScore: 80,
      searchPriority: "normal" as const,
      firstSeenAt: "2026-06-01T00:00:00Z",
      lastSeenAt: "2026-06-01T00:00:00Z",
      lastScore: 80,
    };
  }

  it("discards a successful partial result and rethrows when a 401 lands mid-batch", async () => {
    const scout = new OssScout(
      "test-token",
      ScoutStateSchema.parse({
        version: 1,
        savedResults: [savedCandidate(1), savedCandidate(2)],
      }),
    );

    const okCandidate = {
      issueState: "open",
      vettingResult: { checks: { noExistingPR: true, notClaimed: true } },
      recommendation: "approve",
      viabilityScore: 80,
    } as unknown as IssueCandidate;
    const authErr = Object.assign(new Error("Bad credentials"), {
      status: 401,
    });

    // concurrency:1 forces the first issue to fully resolve (a real success
    // that gets discarded) before the second throws the fatal 401.
    vi.spyOn(scout, "vetIssue")
      .mockResolvedValueOnce(okCandidate)
      .mockRejectedValueOnce(authErr);

    await expect(scout.vetList({ concurrency: 1 })).rejects.toThrow(
      "Bad credentials",
    );
  });
});

describe("OssScout.search recently-surfaced rotation (#249)", () => {
  function savedResult(url: string, lastSeenAt: string) {
    return {
      issueUrl: url,
      repo: "o/r",
      number: 1,
      title: "t",
      labels: [],
      recommendation: "approve" as const,
      viabilityScore: 80,
      searchPriority: "normal" as const,
      firstSeenAt: lastSeenAt,
      lastSeenAt,
      lastScore: 80,
    };
  }

  const RECENT_URL = "https://github.com/o/recent/issues/1";
  const STALE_URL = "https://github.com/o/stale/issues/2";
  const SKIPPED_URL = "https://github.com/o/skip/issues/3";

  function makeScout(now: number) {
    const recent = new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString();
    const stale = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
    return new OssScout(
      "test-token",
      ScoutStateSchema.parse({
        version: 1,
        savedResults: [
          savedResult(RECENT_URL, recent),
          savedResult(STALE_URL, stale),
        ],
        skippedIssues: [
          {
            url: SKIPPED_URL,
            repo: "o/skip",
            number: 3,
            title: "t",
            skippedAt: recent,
          },
        ],
      }),
    );
  }

  function captureSkippedUrls() {
    let captured: Set<string> | undefined;
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockImplementation(
      async (opts: { skippedUrls?: Set<string> }) => {
        captured = opts.skippedUrls;
        return { candidates: [], strategiesUsed: [] };
      },
    );
    return () => captured;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("excludes results surfaced within the TTL while still excluding the skip list", async () => {
    const scout = makeScout(Date.now());
    const getCaptured = captureSkippedUrls();

    await scout.search();

    const skipped = getCaptured();
    expect(skipped).toBeDefined();
    // Explicit skip-list exclusion is preserved.
    expect(skipped!.has(SKIPPED_URL)).toBe(true);
    // A result surfaced 1 day ago is excluded so "search again" rotates.
    expect(skipped!.has(RECENT_URL)).toBe(true);
    // A result last surfaced 30 days ago is past the TTL and may resurface.
    expect(skipped!.has(STALE_URL)).toBe(false);
  });

  it("does not exclude recently-surfaced results when excludeRecentlySurfaced is false", async () => {
    const scout = makeScout(Date.now());
    const getCaptured = captureSkippedUrls();

    await scout.search({ excludeRecentlySurfaced: false });

    const skipped = getCaptured();
    expect(skipped!.has(SKIPPED_URL)).toBe(true);
    expect(skipped!.has(RECENT_URL)).toBe(false);
  });
});

describe("OssScout.search skip list under complexIssues", () => {
  const LINKED_URL = "https://github.com/org/repo/issues/1";
  const CLOSED_URL = "https://github.com/org/repo/issues/2";
  const MANUAL_URL = "https://github.com/org/repo/issues/3";
  const OTHER_REPO_URL = "https://github.com/org/other/issues/4";
  const EXISTING_URL = "https://github.com/org/repo/issues/5";
  const CLOSED_PR_URL = "https://github.com/org/repo/issues/6";

  function skip(url: string, repo: string, reason?: string) {
    return {
      url,
      repo,
      number: Number(url.split("/").pop()),
      title: "t",
      skippedAt: new Date().toISOString(),
      ...(reason === undefined ? {} : { reason, permanent: false }),
    };
  }

  /**
   * `undefined` leaves the preference out and any value other than off/warm
   * is written after parsing: both stand in for a library host that passes
   * state without running it through the schema.
   */
  function makeScout(complexIssues?: string) {
    const parsed = complexIssues === "off" || complexIssues === "warm";
    const state = ScoutStateSchema.parse({
      version: 1,
      preferences: parsed ? { complexIssues } : {},
      // The merged-PR list is derived from the URL and keeps its casing;
      // the skip entries below name the same repo in lower case.
      mergedPRs: [
        {
          url: "https://github.com/Org/Repo/pull/9",
          title: "merged",
          mergedAt: "2026-01-01T00:00:00Z",
        },
      ],
      skippedIssues: [
        skip(LINKED_URL, "org/repo", "Linked PR already merged"),
        skip(CLOSED_URL, "org/repo", "Issue is closed"),
        skip(MANUAL_URL, "org/repo"),
        skip(OTHER_REPO_URL, "org/other", "Linked PR already merged"),
        skip(EXISTING_URL, "org/repo", "Has existing PR"),
        skip(CLOSED_PR_URL, "org/repo", "Linked PR closed without merge"),
      ],
    });
    if (parsed) return new OssScout("test-token", state);
    const preferences = { ...state.preferences } as Record<string, unknown>;
    if (complexIssues === undefined) delete preferences.complexIssues;
    else preferences.complexIssues = complexIssues;
    return new OssScout("test-token", {
      ...state,
      preferences: preferences as typeof state.preferences,
    });
  }

  function captureSkippedUrls() {
    let captured: Set<string> | undefined;
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockImplementation(
      async (opts: { skippedUrls?: Set<string> }) => {
        captured = opts.skippedUrls;
        return { candidates: [], strategiesUsed: [] };
      },
    );
    return () => captured!;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("the merged-PR list keeps the casing from the PR URL", () => {
    expect(makeScout("warm").getReposWithMergedPRs()).toEqual(["Org/Repo"]);
  });

  it("warm: linked-PR skips in a contributed repo are vetted again; everything else stays skipped", async () => {
    const scout = makeScout("warm");
    const getCaptured = captureSkippedUrls();
    await scout.search({ excludeRecentlySurfaced: false });
    const skipped = getCaptured();
    expect(skipped.has(LINKED_URL)).toBe(false);
    expect(skipped.has(EXISTING_URL)).toBe(false);
    expect(skipped.has(CLOSED_PR_URL)).toBe(false);
    expect(skipped.has(CLOSED_URL)).toBe(true);
    expect(skipped.has(MANUAL_URL)).toBe(true);
    expect(skipped.has(OTHER_REPO_URL)).toBe(true);
    expect(skipped.size).toBe(3);
  });

  it("off: the same linked-PR skip stays skipped", async () => {
    const scout = makeScout("off");
    const getCaptured = captureSkippedUrls();
    await scout.search({ excludeRecentlySurfaced: false });
    expect(getCaptured().has(LINKED_URL)).toBe(true);
    expect(getCaptured().size).toBe(6);
  });

  it("no preference: same as off", async () => {
    const scout = makeScout();
    const getCaptured = captureSkippedUrls();
    await scout.search({ excludeRecentlySurfaced: false });
    expect(getCaptured().has(LINKED_URL)).toBe(true);
    expect(getCaptured().size).toBe(6);
  });

  it("a value outside the schema (unparsed library state) does not unlock anything", async () => {
    const scout = makeScout("on" as never);
    const getCaptured = captureSkippedUrls();
    await scout.search({ excludeRecentlySurfaced: false });
    expect(getCaptured().has(LINKED_URL)).toBe(true);
    expect(getCaptured().size).toBe(6);
  });

  it("warm: the skip entries themselves are left in the state", async () => {
    const scout = makeScout("warm");
    captureSkippedUrls();
    await scout.search({ excludeRecentlySurfaced: false });
    expect(scout.getState().skippedIssues.map((s) => s.url)).toContain(
      LINKED_URL,
    );
  });
});

describe("OssScout.getComplexIssuesMode", () => {
  it("returns the warm preference", () => {
    const scout = new OssScout(
      "test-token",
      makeState({ preferences: { complexIssues: "warm" } } as never),
    );
    expect(scout.getComplexIssuesMode()).toBe("warm");
  });

  it("returns off for the schema default", () => {
    const scout = new OssScout("test-token", makeState());
    expect(scout.getState().preferences.complexIssues).toBe("off");
    expect(scout.getComplexIssuesMode()).toBe("off");
  });

  it("returns off when the preference is absent (state not schema-parsed)", () => {
    const state = makeState();
    const preferences = { ...state.preferences };
    delete (preferences as Partial<typeof preferences>).complexIssues;
    const scout = new OssScout("test-token", { ...state, preferences });
    expect(scout.getPreferences().complexIssues).toBeUndefined();
    expect(scout.getComplexIssuesMode()).toBe("off");
  });
});

describe("OssScout.search language rotation cursor (#249 follow-up)", () => {
  function makeRotationScout(searchRotation?: {
    languageOffset: number;
    lastRotatedAt?: string;
  }) {
    return new OssScout(
      "test-token",
      ScoutStateSchema.parse({
        version: 1,
        ...(searchRotation ? { searchRotation } : {}),
      }),
    );
  }

  function mockDiscoverySearch(strategiesUsed: string[]) {
    let capturedOffset: number | undefined;
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockImplementation(
      async (opts: { languageRotationOffset?: number }) => {
        capturedOffset = opts.languageRotationOffset;
        return {
          candidates: [],
          strategiesUsed: strategiesUsed as never[],
        };
      },
    );
    return () => capturedOffset;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the persisted offset and passes it to searchIssues", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    const getCapturedOffset = mockDiscoverySearch(["broad"]);

    await scout.search();

    expect(getCapturedOffset()).toBe(2);
  });

  it("advances the offset and stamps lastRotatedAt when the broad phase ran", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    mockDiscoverySearch(["merged", "broad"]);

    await scout.search();

    const rotation = scout.getState().searchRotation;
    expect(rotation.languageOffset).toBe(3);
    expect(rotation.lastRotatedAt).toBeDefined();
  });

  it("does not advance the offset when the broad phase did not run", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    mockDiscoverySearch(["merged", "starred"]);

    await scout.search();

    const rotation = scout.getState().searchRotation;
    expect(rotation.languageOffset).toBe(2);
  });

  it("starts at offset 0 for a fresh state with no prior rotation", async () => {
    const scout = makeRotationScout();
    const getCapturedOffset = mockDiscoverySearch(["broad"]);

    await scout.search();

    expect(getCapturedOffset()).toBe(0);
    expect(scout.getState().searchRotation.languageOffset).toBe(1);
  });

  it("advances the offset when a zero-candidate search throws after the broad phase ran", async () => {
    // A broad phase that ran and found nothing must still rotate — otherwise
    // the same barren language slice leads every subsequent run (#249
    // follow-up). searchIssues throws ValidationError with strategiesUsed
    // attached; scout.search advances off the error, then rethrows.
    const scout = makeRotationScout({ languageOffset: 2 });
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockRejectedValue(
      new ValidationError("No issue candidates found", ["merged", "broad"]),
    );

    await expect(scout.search()).rejects.toThrow("No issue candidates found");

    const rotation = scout.getState().searchRotation;
    expect(rotation.languageOffset).toBe(3);
    expect(rotation.lastRotatedAt).toBeDefined();
    expect(scout.isDirty()).toBe(true);
  });

  it("does not advance the offset when the zero-candidate error's broad phase did not run", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockRejectedValue(
      new ValidationError("No issue candidates found", ["merged", "starred"]),
    );

    await expect(scout.search()).rejects.toThrow("No issue candidates found");

    expect(scout.getState().searchRotation.languageOffset).toBe(2);
  });

  it("passes the repo-window cursors to searchIssues (#324, #333)", async () => {
    const scout = new OssScout(
      "test-token",
      ScoutStateSchema.parse({
        version: 1,
        searchRotation: {
          languageOffset: 0,
          phase0Offset: 4,
          starredOffset: 5,
          maintainedOffset: 6,
        },
      }),
    );
    let captured: unknown;
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockImplementation(
      async (opts: { repoRotationOffsets?: unknown }) => {
        captured = opts.repoRotationOffsets;
        return { candidates: [], strategiesUsed: [] as never[] };
      },
    );

    await scout.search();

    expect(captured).toEqual({ merged: 4, starred: 5, maintained: 6 });
  });

  it("advances only the repo cursors of the phases that ran (#324, #333)", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    mockDiscoverySearch(["merged", "maintained"]);

    await scout.search();

    const rotation = scout.getState().searchRotation;
    expect(rotation.phase0Offset).toBe(1);
    expect(rotation.starredOffset).toBe(0);
    expect(rotation.maintainedOffset).toBe(1);
    expect(rotation.languageOffset).toBe(2);
    expect(rotation.lastRotatedAt).toBeDefined();
  });

  it("keeps the maintained cursors when that phase could not read its windows (#414)", async () => {
    const scout = makeRotationScout({ languageOffset: 0 });
    let read = { starred: false, seedOrgs: false };
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockImplementation(
      async function (this: IssueDiscovery) {
        this.maintainedWindowsRead = read;
        return { candidates: [], strategiesUsed: ["maintained"] };
      },
    );

    await scout.search();
    expect(scout.getState().searchRotation).toMatchObject({
      maintainedOffset: 0,
      seedOrgOffset: 0,
    });

    read = { starred: true, seedOrgs: true };
    await scout.search();
    expect(scout.getState().searchRotation).toMatchObject({
      maintainedOffset: 1,
      seedOrgOffset: 1,
    });
  });

  it("passes the round-robin strategy cursor to searchIssues (#336)", async () => {
    const scout = new OssScout(
      "test-token",
      ScoutStateSchema.parse({
        version: 1,
        searchRotation: { languageOffset: 0, strategyOffset: 7 },
      }),
    );
    let captured: number | undefined;
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockImplementation(
      async (opts: { strategyRotationOffset?: number }) => {
        captured = opts.strategyRotationOffset;
        return { candidates: [], strategiesUsed: ["broad"] as never[] };
      },
    );

    await scout.search();

    expect(captured).toBe(7);
    // Broad (position 3) led, so the next search starts just after it.
    expect(scout.getState().searchRotation.strategyOffset).toBe(4);
  });

  it("runs every phase instead of round-robin for a full search (#336)", async () => {
    const scout = new OssScout(
      "test-token",
      ScoutStateSchema.parse({
        version: 1,
        searchRotation: { languageOffset: 0, strategyOffset: 7 },
      }),
    );
    let captured: { strategyRotationOffset?: number } | undefined;
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockImplementation(
      async (opts: { strategyRotationOffset?: number }) => {
        captured = opts;
        return { candidates: [], strategiesUsed: ["merged"] as never[] };
      },
    );

    await scout.search({ full: true });

    expect(captured).toBeDefined();
    expect(captured!.strategyRotationOffset).toBeUndefined();
    // The round-robin turn order survives a full search.
    expect(scout.getState().searchRotation.strategyOffset).toBe(7);
  });

  // Orgs has no repo/language cursor of its own; a run that used only orgs
  // must still move the strategy cursor, or every search would pick orgs.
  it("advances the strategy cursor when only the orgs strategy ran (#336)", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    mockDiscoverySearch(["orgs"]);

    await scout.search();

    const rotation = scout.getState().searchRotation;
    // Orgs is position 1, so the next search starts at 2.
    expect(rotation.strategyOffset).toBe(2);
    expect(rotation.languageOffset).toBe(2);
  });

  it("leaves the strategy cursor alone when no strategy ran (#336)", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    mockDiscoverySearch([]);

    await scout.search();

    expect(scout.getState().searchRotation.strategyOffset).toBe(0);
  });

  it("does not advance the offset on a non-ValidationError failure", async () => {
    const scout = makeRotationScout({ languageOffset: 2 });
    vi.spyOn(IssueDiscovery.prototype, "searchIssues").mockRejectedValue(
      new Error("network exploded"),
    );

    await expect(scout.search()).rejects.toThrow("network exploded");

    expect(scout.getState().searchRotation.languageOffset).toBe(2);
  });
});
