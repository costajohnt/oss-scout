import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  applyPreferences,
  mergeGistState,
  mergeStates,
} from "./state-merge.js";
import { ScoutStateSchema } from "./schemas.js";
import type { ScoutState } from "./schemas.js";

function makeState(overrides: Record<string, unknown> = {}): ScoutState {
  return ScoutStateSchema.parse({
    version: 1,
    lastRunAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  });
}

function makeScore(overrides: Record<string, unknown> = {}) {
  return {
    repo: "o/r",
    score: 6,
    mergedPRCount: 1,
    closedWithoutMergeCount: 0,
    avgResponseDays: null,
    lastEvaluatedAt: "2026-06-01T00:00:00.000Z",
    signals: {
      hasActiveMaintainers: false,
      isResponsive: false,
      hasHostileComments: false,
    },
    ...overrides,
  };
}

describe("mergeStates sweep cursors and repo score ties (#408)", () => {
  it("keeps each repo's later sweep cursor, whichever side has it", () => {
    const a = makeState({
      starredSweepCursors: {
        "o/both": "2026-06-05T00:00:00.000Z",
        "o/other": "2026-06-01T00:00:00.000Z",
        "o/a": "2026-06-02T00:00:00.000Z",
      },
    });
    const b = makeState({
      starredSweepCursors: {
        "o/both": "2026-06-01T00:00:00.000Z",
        "o/other": "2026-06-04T00:00:00.000Z",
        "o/b": "2026-06-03T00:00:00.000Z",
      },
    });
    const expected = {
      "o/both": "2026-06-05T00:00:00.000Z",
      "o/other": "2026-06-04T00:00:00.000Z",
      "o/a": "2026-06-02T00:00:00.000Z",
      "o/b": "2026-06-03T00:00:00.000Z",
    };
    expect(mergeStates(a, b).starredSweepCursors).toEqual(expected);
    expect(mergeStates(b, a).starredSweepCursors).toEqual(expected);
  });

  it("keeps the cursors when only one side ever swept", () => {
    const cursors = { "o/r": "2026-06-05T00:00:00.000Z" };
    const swept = makeState({ starredSweepCursors: cursors });
    expect(mergeStates(swept, makeState()).starredSweepCursors).toEqual(
      cursors,
    );
    expect(mergeStates(makeState(), swept).starredSweepCursors).toEqual(
      cursors,
    );
  });

  it("breaks an equal-activity repo score tie by the later evaluation", () => {
    const stale = makeState({ repoScores: { "o/r": makeScore() } });
    const fresh = makeState({
      repoScores: {
        "o/r": makeScore({
          score: 7,
          lastEvaluatedAt: "2026-06-02T00:00:00.000Z",
          signals: {
            hasActiveMaintainers: true,
            isResponsive: false,
            hasHostileComments: false,
          },
        }),
      },
    });
    expect(mergeStates(fresh, stale).repoScores["o/r"].score).toBe(7);
    expect(mergeStates(stale, fresh).repoScores["o/r"].score).toBe(7);
  });
});

describe("per-key preference merge (#405)", () => {
  const DAY = "2026-06-0";

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Set preferences on a state as if on the given day of June 2026. */
  function setOn(
    day: number,
    state: ScoutState,
    updates: Partial<ScoutState["preferences"]>,
  ): ScoutState {
    vi.setSystemTime(new Date(`${DAY}${day}T00:00:00.000Z`));
    applyPreferences(state, updates);
    return state;
  }

  /** State as a binary without per-key timestamps would have written it. */
  function legacy(
    preferences: Record<string, unknown>,
    day?: number,
  ): ScoutState {
    return makeState({
      preferences,
      preferencesUpdatedAt: day ? `${DAY}${day}T00:00:00.000Z` : undefined,
    });
  }

  function bothWays(
    a: ScoutState,
    b: ScoutState,
    check: (merged: ScoutState) => void,
  ): void {
    check(mergeStates(a, b));
    check(mergeStates(b, a));
  }

  const TUNED = {
    githubUsername: "alice",
    languages: ["go"],
    excludeRepos: ["spam/repo"],
    persistence: "gist" as const,
  };

  it.each([
    ["stamped per key", () => setOn(1, makeState(), TUNED)],
    ["with one legacy timestamp", () => legacy(TUNED, 1)],
    ["with no timestamp at all", () => legacy(TUNED)],
  ])(
    "a fresh machine that only turned on sync keeps a gist tuned %s",
    (_label, tunedState) => {
      const fresh = setOn(5, makeState(), { persistence: "gist" });
      bothWays(tunedState(), fresh, (merged) =>
        expect(merged.preferences).toMatchObject(TUNED),
      );
      // Same when an older binary wrote the fresh machine's state.
      const freshLegacy = legacy({ persistence: "gist" }, 5);
      bothWays(tunedState(), freshLegacy, (merged) =>
        expect(merged.preferences).toMatchObject(TUNED),
      );
    },
  );

  it("keeps edits to different keys from both sides", () => {
    const base = setOn(1, makeState(), TUNED);
    const a = setOn(2, structuredClone(base), { languages: ["rust"] });
    const b = setOn(3, structuredClone(base), { minStars: 100 });
    bothWays(a, b, (merged) =>
      expect(merged.preferences).toMatchObject({
        languages: ["rust"],
        minStars: 100,
        excludeRepos: ["spam/repo"],
      }),
    );
  });

  it("keeps the later edit to the same key", () => {
    const a = setOn(2, makeState(), { minStars: 100 });
    const b = setOn(3, makeState(), { minStars: 200 });
    bothWays(a, b, (merged) => expect(merged.preferences.minStars).toBe(200));
  });

  it("lets a deliberate default beat an older value", () => {
    const old = setOn(1, makeState(), {
      minStars: 500,
      scope: ["beginner"],
    });
    const back = setOn(2, makeState(), { minStars: 50, scope: undefined });
    bothWays(old, back, (merged) => {
      expect(merged.preferences.minStars).toBe(50);
      expect(merged.preferences.scope).toBeUndefined();
    });
  });

  it("dates older values correctly after the first per-key write", () => {
    // languages was set on day 1 by an older binary; setting minStars on day
    // 5 must not make languages look newer or lose its date.
    const upgraded = setOn(5, legacy(TUNED, 1), { minStars: 100 });
    const newer = setOn(3, makeState(), { languages: ["rust"] });
    const older = legacy({ languages: ["zig"] });
    bothWays(upgraded, newer, (merged) =>
      expect(merged.preferences.languages).toEqual(["rust"]),
    );
    bothWays(upgraded, older, (merged) =>
      expect(merged.preferences.languages).toEqual(["go"]),
    );
  });

  it("credits an older binary's later edit over an earlier per-key one", () => {
    const stamped = setOn(1, makeState(), TUNED);
    // The older binary round-trips the per-key timestamps but only updates
    // preferencesUpdatedAt.
    const edited = structuredClone(stamped);
    edited.preferences.languages = ["rust"];
    edited.preferencesUpdatedAt = `${DAY}4T00:00:00.000Z`;
    bothWays(stamped, edited, (merged) =>
      expect(merged.preferences.languages).toEqual(["rust"]),
    );
  });

  it("recovers from an older binary that overwrote the gist with defaults", () => {
    const tuned = setOn(1, makeState(), TUNED);
    // An older binary on a fresh machine took its own defaults wholesale and
    // carried the gist's per-key timestamps along.
    const wiped = makeState({
      preferences: { persistence: "gist" },
      preferencesUpdatedAt: `${DAY}4T00:00:00.000Z`,
      preferenceTimestamps: tuned.preferenceTimestamps,
    });
    bothWays(tuned, wiped, (merged) => {
      expect(merged.preferences).toMatchObject(TUNED);
      // The older binary compares this field, so it must accept the result.
      expect(merged.preferencesUpdatedAt).toBe(`${DAY}4T00:00:00.000Z`);
    });
  });

  it("recovers also after a third machine synced the overwritten gist", () => {
    const tuned = setOn(1, makeState(), TUNED);
    const wiped = makeState({
      preferences: { persistence: "gist" },
      preferencesUpdatedAt: `${DAY}4T00:00:00.000Z`,
      preferenceTimestamps: tuned.preferenceTimestamps,
    });
    const third = setOn(5, makeState(), { persistence: "gist" });
    const relayed = mergeStates(third, wiped);
    bothWays(tuned, relayed, (merged) =>
      expect(merged.preferences).toMatchObject(TUNED),
    );
  });

  it("settles on one value when timestamps are equal", () => {
    const a = setOn(1, makeState(), { languages: ["go"] });
    const b = setOn(1, makeState(), { languages: ["rust"] });
    expect(mergeStates(a, b).preferences.languages).toEqual(
      mergeStates(b, a).preferences.languages,
    );
  });

  it("a change wins over the value it replaced, despite a slow clock", () => {
    const fast = setOn(9, makeState(), { minStars: 100 });
    const slow = setOn(2, structuredClone(fast), { minStars: 200 });
    bothWays(fast, slow, (merged) =>
      expect(merged.preferences.minStars).toBe(200),
    );
    // An older binary compares this one.
    expect(slow.preferencesUpdatedAt! > fast.preferencesUpdatedAt!).toBe(true);
  });

  it("is idempotent, and merging again changes nothing", () => {
    const states = [
      setOn(5, legacy(TUNED, 1), { minStars: 100 }),
      legacy({ languages: ["zig"], minStars: 7 }, 3),
      legacy({ labels: ["bug"] }),
      setOn(6, makeState(), { persistence: "gist" }),
    ];
    for (const a of states) {
      expect(mergeStates(a, a).preferences).toEqual(a.preferences);
      for (const b of states) {
        const once = mergeStates(a, b);
        expect(mergeStates(once, b)).toEqual(once);
        expect(mergeStates(a, once)).toEqual(once);
      }
    }
  });

  it("never takes persistence from the gist, but takes everything else", () => {
    const gist = setOn(5, makeState(), { ...TUNED, persistence: "local" });
    const local = setOn(1, makeState(), { persistence: "gist" });
    expect(mergeGistState(local, gist).preferences).toMatchObject(TUNED);
    // Two processes on one machine do agree on it.
    bothWays(local, gist, (merged) =>
      expect(merged.preferences.persistence).toBe("local"),
    );
  });

  it("carries preference keys from a newer binary", () => {
    const a = makeState({ preferences: { futureKnob: 3 } });
    bothWays(a, setOn(2, makeState(), { minStars: 9 }), (merged) =>
      expect(merged.preferences).toMatchObject({ futureKnob: 3, minStars: 9 }),
    );
  });
});

describe("deletions and permanence in the skip list (#445)", () => {
  const url = "https://github.com/o/r/issues/1";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const at = (day: number) => `2026-06-0${day}T00:00:00.000Z`;

  function skip(day: number, overrides: Record<string, unknown> = {}) {
    return {
      url,
      repo: "o/r",
      number: 1,
      title: "t",
      skippedAt: at(day),
      permanent: true,
      ...overrides,
    };
  }

  function saved(day: number) {
    return {
      issueUrl: url,
      repo: "o/r",
      number: 1,
      title: "t",
      labels: [],
      recommendation: "approve",
      viabilityScore: 80,
      searchPriority: "normal",
      firstSeenAt: at(1),
      lastSeenAt: at(day),
      lastScore: 80,
    };
  }

  function expectSkips(
    a: Record<string, unknown>,
    b: Record<string, unknown>,
    permanents: boolean[],
  ): void {
    for (const merged of [
      mergeStates(makeState(a), makeState(b)),
      mergeStates(makeState(b), makeState(a)),
    ]) {
      expect(merged.skippedIssues.map((s) => s.permanent)).toEqual(permanents);
      expect(merged.savedResults).toEqual([]);
    }
  }

  it.each([["saved"], [undefined]])(
    "clearing results elsewhere (list: %s) keeps a manual skip",
    (list) => {
      expectSkips(
        { skippedIssues: [skip(2)] },
        { tombstones: [{ url, removedAt: at(3), list }] },
        [true],
      );
    },
  );

  it("an unskip does not delete the saved result", () => {
    const merged = mergeStates(
      makeState({ savedResults: [saved(2)] }),
      makeState({ tombstones: [{ url, removedAt: at(3), list: "skipped" }] }),
    );
    expect(merged.savedResults).toHaveLength(1);
  });

  it("keeps deletions of one URL from both lists", () => {
    expectSkips(
      {
        skippedIssues: [skip(1)],
        tombstones: [{ url, removedAt: at(4), list: "saved" }],
      },
      {
        savedResults: [saved(3)],
        tombstones: [{ url, removedAt: at(2), list: "skipped" }],
      },
      [],
    );
  });

  it("a later temporary skip does not replace a permanent one", () => {
    expectSkips(
      { skippedIssues: [skip(2)] },
      { skippedIssues: [skip(3, { permanent: false, reason: "r" })] },
      [true],
    );
  });

  it("a later permanent vetter skip does not replace a manual one", () => {
    const manual = { skippedIssues: [skip(2)] };
    const vetter = { skippedIssues: [skip(3, { reason: "Issue is closed" })] };
    for (const merged of [
      mergeStates(makeState(manual), makeState(vetter)),
      mergeStates(makeState(vetter), makeState(manual)),
    ]) {
      expect(merged.skippedIssues).toEqual([skip(2)]);
    }
  });

  it("a deletion covers an entry with the same timestamp", () => {
    expectSkips(
      { skippedIssues: [skip(2)] },
      { tombstones: [{ url, removedAt: at(2), list: "skipped" }] },
      [],
    );
  });

  it("a skip hides a saved result whose URL is cased differently", () => {
    expectSkips(
      { skippedIssues: [skip(2)] },
      { savedResults: [{ ...saved(1), issueUrl: url.toUpperCase() }] },
      [true],
    );
  });

  it("a vetter skip loses to a result saved later, a manual one does not", () => {
    const merge = (overrides: Record<string, unknown>) => {
      const a = makeState({ skippedIssues: [skip(2, overrides)] });
      const b = makeState({ savedResults: [saved(3)] });
      return [mergeStates(a, b), mergeStates(b, a)];
    };
    for (const merged of merge({ reason: "Linked PR already merged" })) {
      expect(merged.skippedIssues).toEqual([]);
      expect(merged.savedResults).toHaveLength(1);
    }
    for (const merged of [
      ...merge({}),
      ...merge({ reason: "not for me", source: "user" }),
    ]) {
      expect(merged.skippedIssues).toHaveLength(1);
      expect(merged.savedResults).toEqual([]);
    }
  });

  it("expiry of a temporary copy leaves the permanent one", () => {
    expectSkips(
      { skippedIssues: [skip(2)] },
      { tombstones: [{ url, removedAt: at(5), list: "expired-skips" }] },
      [true],
    );
  });

  it("removing a permanent skip wins over an older copy of it", () => {
    expectSkips(
      { skippedIssues: [skip(2)] },
      { tombstones: [{ url, removedAt: at(3), list: "skipped" }] },
      [],
    );
    // A temporary skip recorded after the removal is a new decision.
    expectSkips(
      { skippedIssues: [skip(2)] },
      {
        skippedIssues: [skip(4, { permanent: false })],
        tombstones: [{ url, removedAt: at(3), list: "skipped" }],
      },
      [false],
    );
  });
});

describe("mergeStates with smaller state bugs (#440)", () => {
  it("corrects a stored score that counted one PR as closed and merged", () => {
    const pr = (n: number) => ({
      url: `https://github.com/o/r/pull/${n}`,
      title: "t",
    });
    const doubled = makeState({
      mergedPRs: [{ ...pr(1), mergedAt: "2026-06-02T00:00:00Z" }],
      closedPRs: [
        { ...pr(1), closedAt: "2026-06-01T00:00:00Z" },
        { ...pr(2), closedAt: "2026-06-01T00:00:00Z" },
      ],
      repoScores: {
        "o/r": makeScore({ score: 4, closedWithoutMergeCount: 2 }),
      },
    });
    const once = mergeStates(doubled, makeState());
    // Merging with the uncorrected copy again must not undo or repeat it.
    for (const merged of [
      once,
      mergeStates(once, doubled),
      mergeStates(doubled, once),
      mergeStates(once, once),
    ]) {
      expect(merged.closedPRs.map((p) => p.url)).toEqual([pr(2).url]);
      expect(merged.repoScores["o/r"]).toMatchObject({
        score: 5,
        mergedPRCount: 1,
        closedWithoutMergeCount: 1,
      });
    }
  });

  it("adds up PRs that two writers recorded in one repo", () => {
    const pr = (n: number, day: number) => ({
      url: `https://github.com/o/r/pull/${n}`,
      title: "t",
      mergedAt: `2026-06-0${day}T00:00:00Z`,
      closedAt: `2026-06-0${day}T00:00:00Z`,
    });
    const a = makeState({
      mergedPRs: [pr(1, 1)],
      closedPRs: [pr(3, 1)],
      repoScores: {
        "o/r": makeScore({ score: 5, closedWithoutMergeCount: 1 }),
      },
    });
    const b = makeState({
      mergedPRs: [pr(2, 2)],
      closedPRs: [pr(4, 1)],
      repoScores: {
        "o/r": makeScore({ score: 5, closedWithoutMergeCount: 1 }),
      },
    });
    const once = mergeStates(a, b);
    for (const merged of [once, mergeStates(b, a), mergeStates(once, a)]) {
      expect(merged.repoScores["o/r"]).toMatchObject({
        mergedPRCount: 2,
        closedWithoutMergeCount: 2,
        lastMergedAt: "2026-06-02T00:00:00Z",
      });
    }
  });

  it("keeps counts a host reported without listing the PRs", () => {
    const url = "https://github.com/o/r/pull/1";
    const host = makeState({
      closedPRs: [{ url, title: "t", closedAt: "2026-06-01T00:00:00Z" }],
      repoScores: {
        "o/r": makeScore({ mergedPRCount: 4, closedWithoutMergeCount: 3 }),
      },
    });
    const other = makeState({
      mergedPRs: [{ url, title: "t", mergedAt: "2026-06-02T00:00:00Z" }],
      repoScores: { "o/r": makeScore() },
    });
    const once = mergeStates(host, other);
    for (const merged of [
      once,
      mergeStates(other, host),
      mergeStates(once, host),
      mergeStates(host, once),
    ]) {
      expect(merged.repoScores["o/r"]).toMatchObject({
        mergedPRCount: 4,
        closedWithoutMergeCount: 2,
      });
    }
  });

  it.each([
    ["merges", "closedPRs"],
    ["closures", "mergedPRs"],
  ])("keeps host-reported %s when it corrects the other count", (_l, list) => {
    const prs = [1, 2].map((n) => ({
      url: `https://github.com/o/r/pull/${n}`,
      title: "t",
      mergedAt: "2026-06-01T00:00:00Z",
      closedAt: "2026-06-01T00:00:00Z",
    }));
    const reported = list === "closedPRs" ? [4, 1] : [1, 4];
    const score = makeScore({
      mergedPRCount: reported[0],
      closedWithoutMergeCount: reported[1],
    });
    const a = makeState({ [list]: [prs[0]], repoScores: { "o/r": score } });
    const b = makeState({ [list]: [prs[1]], repoScores: { "o/r": score } });
    expect(mergeStates(a, b).repoScores["o/r"]).toMatchObject({
      mergedPRCount: Math.max(reported[0], 2),
      closedWithoutMergeCount: Math.max(reported[1], 2),
    });
  });

  it("keeps the vet-list status recorded last, whichever copy has it", () => {
    const result = (lastStatus: string, lastStatusAt?: string, day = 1) => ({
      savedResults: [
        {
          issueUrl: "https://github.com/o/r/issues/1",
          repo: "o/r",
          number: 1,
          title: "t",
          labels: [],
          recommendation: "approve",
          viabilityScore: 80,
          searchPriority: "normal",
          firstSeenAt: "2026-06-01T00:00:00Z",
          lastSeenAt: `2026-06-0${day}T00:00:00Z`,
          lastScore: 80,
          lastStatus,
          lastStatusAt,
        },
      ],
    });
    const statuses = (a: object, b: object) => [
      mergeStates(makeState({ ...a }), makeState({ ...b })).savedResults[0]
        .lastStatus,
      mergeStates(makeState({ ...b }), makeState({ ...a })).savedResults[0]
        .lastStatus,
    ];
    expect(
      statuses(
        result("claimed", "2026-06-05T00:00:00Z"),
        result("has_pr", "2026-06-04T00:00:00Z", 3),
      ),
    ).toEqual(["claimed", "claimed"]);
    // From older binaries, without a date: both machines must agree.
    const [one, two] = statuses(result("claimed"), result("has_pr"));
    expect(one).toBe(two);
  });

  it("keeps a lastStatus the newer copy of a result lacks", () => {
    const result = (lastSeenAt: string, lastStatus?: string) => ({
      issueUrl: "https://github.com/o/r/issues/1",
      repo: "o/r",
      number: 1,
      title: "t",
      labels: [],
      recommendation: "approve",
      viabilityScore: 80,
      searchPriority: "normal",
      firstSeenAt: "2026-06-01T00:00:00Z",
      lastSeenAt,
      lastScore: 80,
      lastStatus,
    });
    const vetted = makeState({
      savedResults: [result("2026-06-01T00:00:00Z", "claimed")],
    });
    const seen = makeState({ savedResults: [result("2026-06-02T00:00:00Z")] });
    for (const merged of [
      mergeStates(vetted, seen),
      mergeStates(seen, vetted),
    ]) {
      expect(merged.savedResults).toMatchObject([
        { lastSeenAt: "2026-06-02T00:00:00Z", lastStatus: "claimed" },
      ]);
    }
  });
});

describe("mergeStates keeps the newer copy, whichever side has it (#443)", () => {
  // Recent, because a merge drops deletions older than 90 days.
  const [older, newer] = [2, 1].map((days) =>
    new Date(Date.now() - days * 86_400_000).toISOString(),
  );
  const url = (n: number) => `https://github.com/o/r/issues/${n}`;

  /** One side's copy of the same three entries, stamped `at`. */
  function side(title: string, at: string, stateRevision: number): ScoutState {
    const issue = { repo: "o/r", title };
    return makeState({
      stateRevision,
      savedResults: [
        {
          ...issue,
          issueUrl: url(1),
          number: 1,
          labels: [],
          recommendation: "approve",
          viabilityScore: 70,
          searchPriority: "normal",
          firstSeenAt: older,
          lastSeenAt: at,
          lastScore: 70,
        },
      ],
      skippedIssues: [{ ...issue, url: url(2), number: 2, skippedAt: at }],
      tombstones: [{ url: url(3), removedAt: at, list: "saved" }],
    });
  }

  it.each([
    ["local newer", newer, older, "local"],
    ["remote newer", older, newer, "remote"],
    ["equal", newer, newer, "local"],
  ])("%s", (_name, localAt, remoteAt, winner) => {
    const merged = mergeStates(
      side("local", localAt, localAt === newer ? 8 : 7),
      side("remote", remoteAt, remoteAt === newer ? 8 : 7),
    );
    expect(merged.savedResults).toMatchObject([
      { title: winner, lastSeenAt: newer },
    ]);
    expect(merged.skippedIssues).toMatchObject([
      { title: winner, skippedAt: newer },
    ]);
    expect(merged.tombstones).toMatchObject([{ removedAt: newer }]);
    expect(merged.stateRevision).toBe(8);
  });
});
