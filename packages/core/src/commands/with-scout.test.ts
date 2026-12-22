import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

let tempDir: string;

vi.mock("../core/utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/utils.js")>()),
  getDataDir: () => tempDir,
  getGitHubToken: () => null,
  requireGitHubToken: () => "fake-token",
}));

import { withScout } from "./with-scout.js";
import { runConfigSet } from "./config.js";
import { runSkip } from "./skip.js";
import { loadLocalState } from "../core/local-state.js";

describe("two writers of state.json (#409)", () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-two-writers-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("a long command keeps what other commands saved while it ran", async () => {
    const skipped = "https://github.com/o/r/issues/1";
    runConfigSet("minStars", "10");

    await withScout(
      loadLocalState(),
      async (scout) => {
        // Meanwhile, in other processes:
        await runSkip({ issueUrl: skipped });
        runConfigSet("languages", "go");
        // ...and this command finishes with a change of its own.
        scout.recordMergedPR({
          url: "https://github.com/o/r/pull/2",
          title: "t",
          mergedAt: "2026-06-01T00:00:00Z",
          repo: "o/r",
        });
      },
      { persist: true },
    );

    const saved = loadLocalState();
    expect(saved.skippedIssues.map((s) => s.url)).toEqual([skipped]);
    expect(saved.preferences).toMatchObject({
      minStars: 10,
      languages: ["go"],
    });
    expect(saved.mergedPRs).toHaveLength(1);
  });

  it("a command that fails merges its changes in the same way", async () => {
    await expect(
      withScout(
        loadLocalState(),
        (scout) => {
          runConfigSet("languages", "go");
          scout.setStarredRepos(["o/r"]);
          throw new Error("rate limited");
        },
        { persist: true },
      ),
    ).rejects.toThrow("rate limited");

    const saved = loadLocalState();
    expect(saved.preferences.languages).toEqual(["go"]);
    expect(saved.starredRepos).toEqual(["o/r"]);
  });
});
