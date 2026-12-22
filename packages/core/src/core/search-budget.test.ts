import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  SearchBudgetTracker,
  getSearchBudgetTracker,
} from "./search-budget.js";
import { sleep } from "./utils.js";

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./utils.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    sleep: vi.fn().mockResolvedValue(undefined),
  };
});

describe("SearchBudgetTracker", () => {
  let tracker: SearchBudgetTracker;

  beforeEach(() => {
    tracker = new SearchBudgetTracker();
  });

  // Tests below spy on Date.now; restore after each so an assertion failure
  // mid-test can't leak the frozen clock into later tests in this file (#160).
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts with zero calls", () => {
    expect(tracker.getCallsInWindow()).toBe(0);
    expect(tracker.getTotalCalls()).toBe(0);
  });

  it("records calls and reports count", () => {
    tracker.recordCall();
    tracker.recordCall();
    tracker.recordCall();
    expect(tracker.getCallsInWindow()).toBe(3);
    expect(tracker.getTotalCalls()).toBe(3);
  });

  it("canAfford returns true when under budget", () => {
    expect(tracker.canAfford(5)).toBe(true);
    expect(tracker.canAfford(26)).toBe(true); // EFFECTIVE_BUDGET = 30 - 4 = 26
  });

  it("canAfford returns false when at budget", () => {
    // Fill up the budget (26 calls = EFFECTIVE_BUDGET)
    for (let i = 0; i < 26; i++) {
      tracker.recordCall();
    }
    expect(tracker.canAfford(1)).toBe(false);
  });

  it("init resets state", () => {
    tracker.recordCall();
    tracker.recordCall();
    expect(tracker.getTotalCalls()).toBe(2);

    tracker.init(25, new Date(Date.now() + 60000).toISOString());
    expect(tracker.getTotalCalls()).toBe(0);
    expect(tracker.getCallsInWindow()).toBe(0);
  });

  it("init forgets earlier calls and reservations", async () => {
    tracker.recordCall();
    await tracker.waitForBudget(); // reserved, never recorded
    tracker.init(2, new Date(Date.now() + 60_000).toISOString());
    expect(tracker.canAfford(2)).toBe(true);
  });

  it("does not wake at the quota reset when only the local window is full", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(sleep).mockReset();
    vi.mocked(sleep).mockImplementation(async (ms: number) => {
      now += ms;
    });
    tracker.init(30, new Date(now + 10_000).toISOString());
    for (let i = 0; i < 26; i++) tracker.recordCall();
    await tracker.waitForBudget();
    expect(vi.mocked(sleep).mock.calls).toEqual([[60_100]]);
  });

  it("waitForBudget returns immediately when budget available", async () => {
    tracker.recordCall();
    await tracker.waitForBudget(); // should not throw or hang
    expect(tracker.getCallsInWindow()).toBe(1);
  });

  it("waitForBudget waits when budget is full", async () => {
    const { sleep } = await import("./utils.js");
    const realNow = Date.now();

    // Fill up the budget
    for (let i = 0; i < 26; i++) {
      tracker.recordCall();
    }

    // Mock sleep to advance Date.now by 61 seconds so timestamps age out of the window
    vi.mocked(sleep).mockImplementation(async () => {
      vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
    });

    await tracker.waitForBudget();
    // Should have called sleep to wait for budget
    expect(sleep).toHaveBeenCalled();

    // Restore Date.now
    vi.restoreAllMocks();
  });

  it("canAfford respects external budget from init", () => {
    // When GitHub reports only 5 remaining, tracker should refuse after 5 calls
    tracker.init(5, new Date(Date.now() + 60000).toISOString());
    for (let i = 0; i < 5; i++) {
      expect(tracker.canAfford(1)).toBe(true);
      tracker.recordCall();
    }
    expect(tracker.canAfford(1)).toBe(false);
  });

  it("waitForBudget waits for the quota reset when external budget exhausted with no local timestamps", async () => {
    const { sleep } = await import("./utils.js");
    const realNow = Date.now();
    tracker.init(0, new Date(realNow + 5_000).toISOString());

    // Sleep advances the clock past the reset; the loop then replenishes
    // and returns instead of proceeding into a guaranteed 403 (#119)
    vi.mocked(sleep).mockImplementation(async () => {
      vi.spyOn(Date, "now").mockReturnValue(realNow + 6_000);
    });

    await tracker.waitForBudget();
    expect(sleep).toHaveBeenCalled();
    expect(tracker.canAfford(1)).toBe(true);
    vi.restoreAllMocks();
  });

  it("waitForBudget wakes at the quota reset when it comes before the window expiry (audit M2)", async () => {
    const { sleep } = await import("./utils.js");
    vi.mocked(sleep).mockClear();
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(realNow);
    // Preflight says 2 left, resetting in 10s; two calls drain it.
    tracker.init(2, new Date(realNow + 10_000).toISOString());
    tracker.recordCall();
    tracker.recordCall();

    vi.mocked(sleep).mockImplementation(async (ms: number) => {
      vi.spyOn(Date, "now").mockReturnValue(realNow + ms);
    });

    await tracker.waitForBudget();
    // Must wait ~10s for GitHub's reset, not the full 60s sliding window.
    const waited = vi.mocked(sleep).mock.calls[0][0];
    expect(waited).toBeGreaterThan(9_000);
    expect(waited).toBeLessThan(11_000);
    expect(vi.mocked(sleep)).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("waitForBudget returns immediately when external budget exhausted and no reset is known", async () => {
    const { sleep } = await import("./utils.js");
    vi.mocked(sleep).mockClear();
    // No init: resetAt is unknown (0). Simulate external exhaustion by
    // filling the local window instead is not possible without timestamps,
    // so construct the unknown-reset path directly via init with epoch 0.
    tracker.init(0, new Date(0).toISOString());
    await tracker.waitForBudget(); // must not hang
    expect(sleep).not.toHaveBeenCalled();

    // The slot it handed out is reserved: the next caller waits for that call.
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(sleep).mockImplementationOnce(async () => tracker.recordCall());
    vi.mocked(sleep).mockImplementation(async (ms: number) => {
      now += ms;
    });
    await tracker.waitForBudget();
    expect(sleep).toHaveBeenNthCalledWith(1, 250);
  });

  describe("reservation (#287)", () => {
    it("waitForBudget reserves the slot it grants until recordCall lands", async () => {
      tracker.init(2, new Date(Date.now() + 60_000).toISOString());

      await tracker.waitForBudget();
      // One of the two external slots is now reserved by the in-flight call.
      expect(tracker.canAfford(2)).toBe(false);
      expect(tracker.canAfford(1)).toBe(true);

      tracker.recordCall(); // converts the reservation into a recorded call
      expect(tracker.canAfford(1)).toBe(true); // 2 - 1 recorded = 1 left
      expect(tracker.canAfford(2)).toBe(false);
    });

    it("a second concurrent waiter blocks until the reserved call is recorded", async () => {
      const { sleep } = await import("./utils.js");
      vi.mocked(sleep).mockReset();
      const realNow = Date.now();
      // External quota of exactly 1: pre-fix, both waiters passed and the
      // second call overshot into a real 429.
      tracker.init(1, new Date(realNow + 30_000).toISOString());

      await tracker.waitForBudget(); // first caller claims the only slot

      let sleepCount = 0;
      vi.mocked(sleep).mockImplementation(async () => {
        sleepCount++;
        if (sleepCount === 1) {
          // First poll: the in-flight call lands, releasing the reservation
          // but consuming the external quota.
          tracker.recordCall();
        } else {
          // Later waits: advance the clock past the quota reset.
          vi.spyOn(Date, "now").mockReturnValue(realNow + 31_000);
        }
      });

      await tracker.waitForBudget();
      // The second waiter had to wait (for the in-flight call, then for the
      // quota reset) instead of sharing the first caller's slot.
      expect(sleepCount).toBeGreaterThanOrEqual(2);
      // The first wait is a short poll, not the 30 s until the quota reset.
      expect(sleep).toHaveBeenNthCalledWith(1, 250);
      vi.restoreAllMocks();
    });

    it("counts a reservation against the local window too", async () => {
      for (let i = 0; i < 25; i++) tracker.recordCall();
      await tracker.waitForBudget(); // slot 26 of 26; GitHub still has 5 left
      expect(tracker.canAfford(1)).toBe(false);
    });
  });

  describe("external budget replenishment (#119)", () => {
    it("replenishes once resetAt passes and keeps the diagnostics counter", () => {
      const realNow = Date.now();
      tracker.init(1, new Date(realNow + 30_000).toISOString());
      tracker.recordCall();
      expect(tracker.canAfford(1)).toBe(false); // external quota spent

      vi.spyOn(Date, "now").mockReturnValue(realNow + 31_000);
      expect(tracker.canAfford(1)).toBe(true); // window reset, replenished
      expect(tracker.getTotalCalls()).toBe(1); // diagnostics untouched
      vi.restoreAllMocks();
    });

    it("replenishes the full quota, not what the last window left", () => {
      const realNow = Date.now();
      tracker.init(30, new Date(realNow + 10_000).toISOString());
      for (let i = 0; i < 20; i++) tracker.recordCall();
      vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
      expect(tracker.canAfford(26)).toBe(true);
    });

    it("replenishes when init() was never called (#436)", async () => {
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      vi.mocked(sleep).mockImplementation(async (ms: number) => {
        now += ms;
      });
      // vet-list paces itself on the tracker alone. The unfixed tracker spent
      // its starting 30 once and then let one call through per minute.
      for (let i = 0; i < 45; i++) {
        await tracker.waitForBudget();
        tracker.recordCall();
      }
      expect(now - 1_000_000).toBeLessThan(65_000);
      vi.mocked(sleep).mockResolvedValue(undefined);
    });

    it("replenishes repeatedly across multiple windows", () => {
      const realNow = Date.now();
      tracker.init(1, new Date(realNow + 10_000).toISOString());
      tracker.recordCall();
      expect(tracker.canAfford(1)).toBe(false);

      // Two windows later: resetAt advances past now, budget available again
      vi.spyOn(Date, "now").mockReturnValue(realNow + 140_000);
      expect(tracker.canAfford(1)).toBe(true);
      tracker.recordCall();
      expect(tracker.canAfford(1)).toBe(true); // 30 - 1 external remains
      vi.restoreAllMocks();
    });
  });
});

describe("getSearchBudgetTracker", () => {
  it("returns singleton instance", () => {
    const a = getSearchBudgetTracker();
    const b = getSearchBudgetTracker();
    expect(a).toBe(b);
  });
});
