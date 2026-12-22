import { describe, it, expect } from "vitest";
import { mergeStates } from "./state-merge.js";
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
