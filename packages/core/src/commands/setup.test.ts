import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ScoutPreferencesSchema, ScoutStateSchema } from "../core/schemas.js";
import { mergeStates } from "../core/state-merge.js";

let tempDir: string;

vi.mock("../core/utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/utils.js")>()),
  getDataDir: () => tempDir,
}));

import { runSetup, runSetupAndSave } from "./setup.js";
import { runConfigSet } from "./config.js";
import { loadLocalState } from "../core/local-state.js";

/**
 * Creates a mock readline interface that answers questions in sequence.
 */
function mockReadline(answers: string[]) {
  let index = 0;
  return {
    question(_query: string, callback: (answer: string) => void) {
      callback(answers[index++] ?? "");
    },
    close() {},
  };
}

describe("runSetup", () => {
  it("accepts all defaults", async () => {
    const rl = mockReadline([
      "", // username (use detected)
      "", // languages
      "", // labels
      "", // scope
      "", // minStars
      "", // projectCategories
      "", // excludeRepos
    ]);

    const prefs = await runSetup({
      rl,
      detectUsername: async () => "detected-user",
    });

    expect(prefs.githubUsername).toBe("detected-user");
    expect(prefs.languages).toEqual(["any"]);
    expect(prefs.labels).toEqual(["good first issue", "help wanted"]);
    expect(prefs.scope).toEqual(["beginner", "intermediate", "advanced"]);
    expect(prefs.minStars).toBe(50);
    expect(prefs.projectCategories).toEqual([]);
    expect(prefs.excludeRepos).toEqual([]);
  });

  it("accepts custom values", async () => {
    const rl = mockReadline([
      "customuser", // username
      "python, rust", // languages
      "bug, enhancement", // labels
      "beginner", // scope
      "100", // minStars
      "devtools, data-ml", // projectCategories
      "owner/repo1, owner/repo2", // excludeRepos
    ]);

    const prefs = await runSetup({
      rl,
      detectUsername: async () => "detected-user",
    });

    expect(prefs.githubUsername).toBe("customuser");
    expect(prefs.languages).toEqual(["python", "rust"]);
    expect(prefs.labels).toEqual(["bug", "enhancement"]);
    expect(prefs.scope).toEqual(["beginner"]);
    expect(prefs.minStars).toBe(100);
    expect(prefs.projectCategories).toEqual(["devtools", "data-ml"]);
    expect(prefs.excludeRepos).toEqual(["owner/repo1", "owner/repo2"]);
  });

  it("handles no detected username", async () => {
    const rl = mockReadline([
      "manualuser", // username (no detection)
      "",
      "",
      "",
      "",
      "",
      "",
    ]);

    const prefs = await runSetup({
      rl,
      detectUsername: async () => "",
    });

    expect(prefs.githubUsername).toBe("manualuser");
  });

  it("handles invalid minStars gracefully", async () => {
    const rl = mockReadline([
      "", // username
      "", // languages
      "", // labels
      "", // scope
      "not-a-number", // minStars — should fall back to 50
      "",
      "",
    ]);

    const prefs = await runSetup({
      rl,
      detectUsername: async () => "",
    });

    expect(prefs.minStars).toBe(50);
  });

  it("filters invalid scope values", async () => {
    const rl = mockReadline([
      "",
      "",
      "",
      "beginner, expert, advanced", // expert is invalid
      "",
      "",
      "",
    ]);

    const prefs = await runSetup({
      rl,
      detectUsername: async () => "",
    });

    expect(prefs.scope).toEqual(["beginner", "advanced"]);
  });

  it("filters invalid category values", async () => {
    const rl = mockReadline([
      "",
      "",
      "",
      "",
      "",
      "devtools, gaming", // gaming is invalid
      "",
    ]);

    const prefs = await runSetup({
      rl,
      detectUsername: async () => "",
    });

    expect(prefs.projectCategories).toEqual(["devtools"]);
  });

  it("accepts whole numbers for minStars, floors -5 to 0, and ignores non-numeric input with a warning (#465)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const current = ScoutPreferencesSchema.parse({ minStars: 50 });
    try {
      const runWith = (val: string) =>
        runSetup({
          rl: mockReadline(["", "", "", "", val]),
          detectUsername: async () => "alice",
          current,
        });

      expect((await runWith("")).minStars).toBe(50);
      expect((await runWith("100")).minStars).toBe(100);
      expect((await runWith("-5")).minStars).toBe(0);
      expect(
        errSpy.mock.calls.some((c) => String(c[0]).includes("ignoring")),
      ).toBe(false);

      expect((await runWith("1,000")).minStars).toBe(50);
      expect(
        errSpy.mock.calls.some((c) => String(c[0]).includes("ignoring")),
      ).toBe(true);

      errSpy.mockClear();
      expect((await runWith("100abc")).minStars).toBe(50);
      expect(
        errSpy.mock.calls.some((c) => String(c[0]).includes("ignoring")),
      ).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("repos to exclude must be owner/repo (#473)", () => {
  const run = (answers: string[], excludeRepos: string[] = []) =>
    runSetup({
      rl: mockReadline(["", "", "", "", "", "", ...answers]),
      detectUsername: async () => "alice",
      current: ScoutPreferencesSchema.parse({ excludeRepos }),
    });

  it("names the bad entry and asks again", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const prefs = await run(["a/b, react", "facebook/react", "gemma4:e4b"]);

      expect(prefs.excludeRepos).toEqual(["facebook/react"]);
      expect(prefs.slmTriageModel).toBe("gemma4:e4b");
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Invalid value(s) for "excludeRepos": "react". Expected format: owner/repo',
        ),
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("keeps the current list when the second answer is Enter", async () => {
    expect((await run(["react", ""], ["a/b"])).excludeRepos).toEqual(["a/b"]);
  });
});

describe("non-interactive safety (#131)", () => {
  it("fails fast without an injected rl when stdin is not a TTY", async () => {
    // Under vitest, process.stdin.isTTY is falsy, which is exactly the
    // CI/piped context the guard protects
    await expect(runSetup({ detectUsername: async () => "" })).rejects.toThrow(
      "interactive",
    );
  });

  it("rejects instead of silently exiting when input ends mid-flow", async () => {
    let closeListener: (() => void) | undefined;
    const rl = {
      question: (_q: string, _cb: (a: string) => void) => {
        // Simulate piped stdin ending before any answer arrives
        closeListener?.();
      },
      close: () => {},
      on: (event: "close", listener: () => void) => {
        if (event === "close") closeListener = listener;
      },
      off: () => {},
    };

    await expect(
      runSetup({ rl, detectUsername: async () => "user" }),
    ).rejects.toThrow("preferences were not saved");
  });
});

describe("re-running setup (#406)", () => {
  const TUNED = ScoutPreferencesSchema.parse({
    githubUsername: "alice",
    languages: ["go"],
    labels: ["bug"],
    scope: ["beginner"],
    minStars: 200,
    projectCategories: ["devtools"],
    excludeRepos: ["spam/repo"],
    slmTriageModel: "gemma4:e4b",
    persistence: "gist",
    preferredOrgs: ["vercel"],
    excludeOrgs: ["spam"],
    aiPolicyBlocklist: ["a/b"],
    boostIssueTypes: ["bug"],
  });
  const detectUsername = async () => "someone-else";

  it("keeps every preference when each prompt is answered with Enter", async () => {
    const prefs = await runSetup({
      current: TUNED,
      rl: mockReadline([]),
      detectUsername,
    });
    expect(prefs).toEqual(TUNED);
  });

  it("shows the current values as the prompt defaults", async () => {
    const prompts: string[] = [];
    await runSetup({
      current: TUNED,
      rl: {
        question(query, callback) {
          prompts.push(query);
          callback("");
        },
        close() {},
      },
      detectUsername,
    });
    for (const [i, value] of [
      "alice",
      "go",
      "bug",
      "beginner",
      "200",
      "devtools",
      "spam/repo",
      "gemma4:e4b",
    ].entries()) {
      expect(prompts[i]).toContain(`[${value}]`);
    }
  });

  it("changes only what is answered, and can clear a value", async () => {
    const prefs = await runSetup({
      current: TUNED,
      rl: mockReadline(["", "rust", "", "all", "", "none", "none", "none"]),
      detectUsername,
    });
    expect(prefs).toEqual({
      ...TUNED,
      languages: ["rust"],
      scope: ["beginner", "intermediate", "advanced"],
      projectCategories: [],
      excludeRepos: [],
      slmTriageModel: "",
    });
  });
});

describe("runSetupAndSave", () => {
  const detectUsername = async () => "alice";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-setup-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps a setting another command saves while the prompts are open", async () => {
    runConfigSet("preferredOrgs", "vercel");
    const inner = mockReadline(["", "rust"]);
    const rl = {
      ...inner,
      question(query: string, callback: (answer: string) => void) {
        if (query.startsWith("Minimum")) runConfigSet("excludeOrgs", "spam");
        inner.question(query, callback);
      },
    };

    await runSetupAndSave({ rl, detectUsername });

    expect(loadLocalState().preferences).toMatchObject({
      githubUsername: "alice",
      languages: ["rust"],
      preferredOrgs: ["vercel"],
      excludeOrgs: ["spam"],
    });
  });

  it("on a new machine, Enter does not override synced preferences (#405)", async () => {
    await runSetupAndSave({ rl: mockReadline([]), detectUsername });
    const local = loadLocalState();
    expect(local.preferences.scope).toHaveLength(3);

    const gist = ScoutStateSchema.parse({
      version: 1,
      preferences: { languages: ["go"], scope: ["beginner"], minStars: 9 },
      preferencesUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(mergeStates(local, gist).preferences).toMatchObject({
      githubUsername: "alice",
      languages: ["go"],
      scope: ["beginner"],
      minStars: 9,
    });
  });
});
