import { describe, it, expect, vi, beforeEach } from "vitest";
import { ScoutStateSchema } from "../core/schemas.js";
import type { ScoutState } from "../core/schemas.js";
import type { SyncResult } from "../core/types.js";

// Mock local-state module — factory must not reference top-level imports
vi.mock("../core/local-state.js", () => {
  let mockState: any = { version: 1 };
  return {
    loadLocalState: () => mockState,
    saveLocalState: (state: any) => {
      mockState = state;
    },
    hasLocalState: () => true,
    _setMockState: (state: any) => {
      mockState = state;
    },
  };
});

vi.mock("../core/utils.js", async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    requireGitHubToken: () => "fake-token",
    getGitHubToken: () => "fake-token",
  };
});

// Fake scout standing in for the CLI's provided-mode scout: checkpoint() is a
// no-op that reports success, exactly like the real thing (#275).
const syncResult: SyncResult = {
  checked: 2,
  merged: 1,
  closed: 0,
  stillOpen: 1,
  errors: 0,
};
let scoutState: ScoutState;
const fakeScout = {
  syncOpenPRs: vi.fn(async () => {
    scoutState.lastSearchAt = "2026-08-07T00:00:00.000Z";
    return syncResult;
  }),
  getState: () => scoutState,
  saveLocal: vi.fn(),
  checkpoint: vi.fn(async () => true),
};

vi.mock("./command-scout.js", () => ({
  buildCommandScout: async () => fakeScout,
}));

const { runSync } = await import("./sync.js");

async function setMockState(state: any) {
  const mod = (await import("../core/local-state.js")) as any;
  mod._setMockState(state);
}

describe("runSync", () => {
  beforeEach(async () => {
    scoutState = ScoutStateSchema.parse({ version: 1 });
    await setMockState(ScoutStateSchema.parse({ version: 1 }));
    vi.clearAllMocks();
  });

  it("returns the sync result", async () => {
    const result = await runSync();
    expect(result).toEqual(syncResult);
    expect(fakeScout.syncOpenPRs).toHaveBeenCalledOnce();
  });

  it("persists the scout's updated state to the local file (#275)", async () => {
    // Regression: in the CLI's non-gist mode the scout is provided-mode, whose
    // checkpoint() is a no-op returning true. Unless runSync asks withScout to
    // persist, sync reports success while ~/.oss-scout/state.json is unchanged.
    await runSync();
    expect(fakeScout.saveLocal).toHaveBeenCalledOnce();
  });

  it("reports a failed gist sync, and only the final outcome (#439)", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    fakeScout.checkpoint.mockResolvedValueOnce(false);
    expect((await runSync()).persistFailed).toBe(true);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("gist sync failed"),
    );

    // The scout's own push failed, but the retry went through.
    fakeScout.syncOpenPRs.mockResolvedValueOnce({
      ...syncResult,
      persistFailed: true,
    });
    expect((await runSync()).persistFailed).toBeUndefined();
    stderr.mockRestore();
  });

  it("saves what was recorded before a failure, and still reports it", async () => {
    fakeScout.syncOpenPRs.mockRejectedValueOnce(new Error("Bad credentials"));
    await expect(runSync()).rejects.toThrow("Bad credentials");
    expect(fakeScout.saveLocal).toHaveBeenCalledOnce();
  });

  it("reports the original failure when saving fails as well", async () => {
    fakeScout.syncOpenPRs.mockRejectedValueOnce(new Error("Bad credentials"));
    fakeScout.saveLocal.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(runSync()).rejects.toThrow("Bad credentials");
  });

  it("still checkpoints for gist-mode scouts", async () => {
    await runSync();
    expect(fakeScout.checkpoint).toHaveBeenCalled();
  });
});
