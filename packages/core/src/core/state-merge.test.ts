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
