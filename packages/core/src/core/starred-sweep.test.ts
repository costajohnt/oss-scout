import { describe, it, expect, vi } from "vitest";
import { info } from "./logger.js";
import type { Octokit } from "@octokit/rest";
import type { SearchBudgetTracker } from "./search-budget.js";
import type { GitHubSearchItem } from "./issue-filtering.js";
import {
  hasNoiseLabel,
  holdCursors,
  interleaveByRepo,
  sweepStarredRepos,
} from "./starred-sweep.js";

vi.mock("./logger.js", () => ({ info: vi.fn(), warn: vi.fn() }));

const octokit = {} as Octokit;
const tracker = {} as SearchBudgetTracker;
const NOW = new Date("2026-12-14T00:00:00.000Z");

function item(
  repo: string,
  n: number,
  created: string,
  labels: string[] = [],
): GitHubSearchItem {
  return {
    html_url: `https://github.com/${repo}/issues/${n}`,
    repository_url: `https://api.github.com/repos/${repo}`,
    updated_at: created,
    created_at: created,
    labels: labels.map((name) => ({ name })),
  };
}

describe("sweepStarredRepos", () => {
  it("batches 5 repos per query with no label filter and the oldest cursor", async () => {
    const repos = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"];
    const search = vi.fn().mockResolvedValue({ total_count: 0, items: [] });
    await sweepStarredRepos(
      octokit,
      repos,
      { "a/2": "2026-12-01T00:00:00.000Z", "a/1": "2026-12-10T00:00:00.000Z" },
      NOW,
      tracker,
      search,
    );
    expect(search).toHaveBeenCalledTimes(2);
    const q1 = search.mock.calls[0]![1].q as string;
    expect(q1).toContain("repo:a/1 repo:a/2 repo:a/3 repo:a/4 repo:a/5");
    expect(q1).toContain("no:assignee");
    expect(q1).toContain("comments:<=12");
    expect(q1).not.toContain("label:");
    // a/3..a/5 have no cursor, so the 30-day lookback is the oldest.
    expect(q1).toContain("created:>2026-11-14T00:00:00.000Z");
    expect(search.mock.calls[1]![1].q).toContain("repo:a/6");
  });

  it("drops noise labels and items older than their repo's cursor, advances cursors", async () => {
    const search = vi.fn().mockResolvedValue({
      total_count: 3,
      items: [
        item("a/1", 1, "2026-12-05T00:00:00Z"), // before a/1's cursor
        item("a/2", 2, "2026-12-05T00:00:00Z"),
        item("a/2", 3, "2026-12-06T00:00:00Z", ["Duplicate"]),
      ],
    });
    const res = await sweepStarredRepos(
      octokit,
      ["a/1", "a/2"],
      { "a/1": "2026-12-10T00:00:00.000Z", "a/2": "2026-12-01T00:00:00.000Z" },
      NOW,
      tracker,
      search,
    );
    expect(res.items.map((i) => i.html_url)).toEqual([
      "https://github.com/a/2/issues/2",
    ]);
    expect(res.cursors).toEqual({
      "a/1": NOW.toISOString(),
      "a/2": NOW.toISOString(),
    });
  });

  it("advances a truncated batch only to the newest issue seen", async () => {
    const search = vi.fn().mockResolvedValue({
      total_count: 500,
      items: [item("a/1", 1, "2026-12-02T00:00:00Z")],
    });
    const res = await sweepStarredRepos(
      octokit,
      ["a/1"],
      { "a/1": "2026-12-01T00:00:00.000Z" },
      NOW,
      tracker,
      search,
    );
    expect(res.cursors["a/1"]).toBe("2026-12-02T00:00:00.000Z");
  });

  it("queries the repos of an overflowing batch one by one", async () => {
    const search = vi.fn(async (_octokit: unknown, { q }: { q: string }) =>
      q.includes("repo:a/busy")
        ? {
            total_count: 500,
            items: [item("a/busy", 1, "2026-12-02T00:00:00Z")],
          }
        : {
            total_count: 1,
            items: [item("a/quiet", 1, "2026-12-12T00:00:00Z")],
          },
    );
    const res = await sweepStarredRepos(
      octokit,
      ["a/busy", "a/quiet"],
      {
        "a/busy": "2026-12-01T00:00:00.000Z",
        "a/quiet": "2026-12-10T00:00:00.000Z",
      },
      NOW,
      tracker,
      search as unknown as Parameters<typeof sweepStarredRepos>[5],
    );
    expect(search).toHaveBeenCalledTimes(3);
    expect(res.items.map((i) => i.html_url.slice(19))).toEqual([
      "a/busy/issues/1",
      "a/quiet/issues/1",
    ]);
    expect(res.cursors).toEqual({
      "a/busy": "2026-12-02T00:00:00.000Z",
      "a/quiet": NOW.toISOString(),
    });
  });

  it("keeps cursors of a failed batch and reports all-failed", async () => {
    const search = vi.fn().mockRejectedValue(new Error("502"));
    const cursors = { "a/1": "2026-12-01T00:00:00.000Z" };
    const res = await sweepStarredRepos(
      octokit,
      ["a/1"],
      cursors,
      NOW,
      tracker,
      search,
    );
    expect(res.cursors).toEqual(cursors);
    expect(res.allFailed).toBe(true);
    expect(res.items).toEqual([]);
  });
});

describe("interleaveByRepo", () => {
  it("takes one issue per repo per round, oldest first, leading from both ends", () => {
    const items = [
      item("a/1", 1, "2026-12-01T00:00:00Z"),
      item("a/1", 2, "2026-12-02T00:00:00Z"),
      item("a/1", 3, "2026-12-03T00:00:00Z"),
      item("b/2", 1, "2026-12-05T00:00:00Z"),
      item("c/3", 1, "2026-12-01T12:00:00Z"),
    ];
    expect(interleaveByRepo(items).map((i) => i.html_url.slice(19))).toEqual([
      "b/2/issues/1",
      "a/1/issues/1",
      "c/3/issues/1",
      "a/1/issues/2",
      "a/1/issues/3",
    ]);
  });
});

describe("holdCursors", () => {
  it("moves a cursor back before the oldest unhandled issue of its repo only", () => {
    const now = NOW.toISOString();
    expect(
      holdCursors(
        { "a/1": now, "b/2": now },
        [
          item("a/1", 2, "2026-12-03T00:00:00Z"),
          item("a/1", 1, "2026-12-01T00:00:00Z"),
        ],
        NOW,
      ),
    ).toEqual({ "a/1": "2026-11-30T23:59:59.000Z", "b/2": now });
  });

  it("holds a cursor for at most the first-sweep lookback and logs the rest", () => {
    expect(
      holdCursors(
        { "a/1": NOW.toISOString() },
        [
          item("a/1", 1, "2026-10-01T00:00:00Z"),
          item("a/1", 2, "2026-12-01T00:00:00Z"),
        ],
        NOW,
      ),
    ).toEqual({ "a/1": "2026-11-14T00:00:00.000Z" });
    expect(info).toHaveBeenCalledWith(
      "starred-sweep",
      expect.stringContaining("a/1 (1)"),
    );
  });
});

describe("hasNoiseLabel", () => {
  it("matches noise labels case-insensitively", () => {
    expect(hasNoiseLabel(item("a/1", 1, "", ["Needs-Info"]))).toBe(true);
    expect(hasNoiseLabel(item("a/1", 1, "", ["bug"]))).toBe(false);
  });
});
