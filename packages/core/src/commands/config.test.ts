import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  runConfigShow,
  runConfigShowKey,
  runConfigSet,
  runConfigReset,
  getConfigData,
  getConfigValue,
} from "./config.js";
import { PREFERENCE_KEYS } from "../core/preference-fields.js";
import { ScoutPreferencesSchema, ScoutStateSchema } from "../core/schemas.js";
import { mergeStates } from "../core/state-merge.js";
import type { ScoutState } from "../core/schemas.js";

// Mock getDataDir to use a temp directory
let tempDir: string;

vi.mock("../core/utils.js", () => ({
  getDataDir: () => tempDir,
}));

vi.mock("../core/logger.js", () => ({
  debug: () => {},
}));

function writeState(state: ScoutState): void {
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(
    path.join(tempDir, "state.json"),
    JSON.stringify(state, null, 2),
  );
}

function readState(): ScoutState {
  return JSON.parse(fs.readFileSync(path.join(tempDir, "state.json"), "utf-8"));
}

function makeState(prefsOverrides: Record<string, unknown> = {}): ScoutState {
  return {
    version: 1 as const,
    preferences: ScoutPreferencesSchema.parse(prefsOverrides),
    repoScores: {},
    starredRepos: [],
    mergedPRs: [],
    closedPRs: [],
    lastRunAt: new Date().toISOString(),
  };
}

describe("config command", () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-config-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("runConfigShow", () => {
    it("should display current preferences in human-readable format", () => {
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      writeState(makeState({ githubUsername: "testuser", minStars: 100 }));

      runConfigShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("testuser");
      expect(output).toContain("100");
      consoleSpy.mockRestore();
    });

    it("lists every preference, including ones it has no label for (#422)", () => {
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      writeState(
        makeState({ avoidRepos: ["a/b", "c/d"], complexIssues: "warm" }),
      );

      runConfigShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      consoleSpy.mockRestore();
      for (const key of PREFERENCE_KEYS) expect(output).toContain(`${key}:`);
      expect(output).toMatch(/avoidRepos: +a\/b, c\/d/);
      expect(output).toMatch(/complexIssues: +warm/);
      expect(output).toMatch(/scope: +\(all\)/);
    });

    it("formats millisecond delays as exact seconds without rounding (#464)", () => {
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        writeState(
          makeState({ interPhaseDelayMs: 400, broadPhaseDelayMs: 1500 }),
        );
        runConfigShow();
        let output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
        expect(output).toContain("400ms (0.4s)");
        expect(output).toContain("1500ms (1.5s)");

        consoleSpy.mockClear();
        writeState(makeState({ interPhaseDelayMs: 15000 }));
        runConfigShow();
        output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
        expect(output).toContain("15000ms (15s)");
      } finally {
        consoleSpy.mockRestore();
      }
    });
  });

  describe("a single preference (#475)", () => {
    const show = (key: string): string => {
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        runConfigShowKey(key);
        return consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      } finally {
        consoleSpy.mockRestore();
      }
    };

    it("shows only that preference, formatted as in the full list", () => {
      writeState(
        makeState({
          minStars: 100,
          languages: ["typescript", "rust"],
          interPhaseDelayMs: 2500,
        }),
      );
      expect(show("minStars")).toBe("100");
      expect(show("languages")).toBe("typescript, rust");
      expect(show("interPhaseDelayMs")).toBe("2500ms (2.5s)");
    });

    it("shows what an unset preference means", () => {
      expect(show("scope")).toBe("(all)");
      expect(show("excludeRepos")).toBe("(none)");
      expect(show("githubUsername")).toBe("(not set)");
    });

    it("returns only that preference for --json, null when unset", () => {
      writeState(makeState({ minStars: 100 }));
      expect(getConfigValue("minStars")).toEqual({ minStars: 100 });
      expect(getConfigValue("scope")).toEqual({ scope: null });
    });

    it.each(["nope", "toString", "__proto__"])(
      "rejects the unknown key %j as config set does",
      (key) => {
        const unknown = `Unknown config key: "${key}". Valid keys: `;
        expect(() => show(key)).toThrow(unknown);
        expect(() => getConfigValue(key)).toThrow(unknown);
        expect(() => runConfigSet(key, "1")).toThrow(unknown);
      },
    );
  });

  describe("getConfigData", () => {
    it("should return current preferences as an object", () => {
      writeState(makeState({ githubUsername: "alice", minStars: 200 }));

      const data = getConfigData();

      expect(data.githubUsername).toBe("alice");
      expect(data.minStars).toBe(200);
    });

    it("should return defaults when no state file exists", () => {
      const data = getConfigData();
      const defaults = ScoutPreferencesSchema.parse({});

      expect(data.githubUsername).toBe(defaults.githubUsername);
      expect(data.minStars).toBe(defaults.minStars);
    });
  });

  describe("runConfigSet", () => {
    describe("string fields", () => {
      it("should set githubUsername", () => {
        writeState(makeState());

        const result = runConfigSet("githubUsername", "newuser");

        expect(result.githubUsername).toBe("newuser");
        expect(readState().preferences.githubUsername).toBe("newuser");
      });
    });

    describe("number fields", () => {
      it("should set minStars", () => {
        writeState(makeState());

        const result = runConfigSet("minStars", "200");

        expect(result.minStars).toBe(200);
        expect(readState().preferences.minStars).toBe(200);
      });

      it("should set maxIssueAgeDays", () => {
        writeState(makeState());

        const result = runConfigSet("maxIssueAgeDays", "30");

        expect(result.maxIssueAgeDays).toBe(30);
      });

      it("should reject non-numeric values", () => {
        writeState(makeState());

        expect(() => runConfigSet("minStars", "abc")).toThrow("Invalid number");
      });

      it("should set interPhaseDelayMs", () => {
        writeState(makeState());

        const result = runConfigSet("interPhaseDelayMs", "15000");

        expect(result.interPhaseDelayMs).toBe(15000);
        expect(readState().preferences.interPhaseDelayMs).toBe(15000);
      });

      it("should reject interPhaseDelayMs above max", () => {
        writeState(makeState());

        expect(() => runConfigSet("interPhaseDelayMs", "200000")).toThrow();
      });
    });

    describe("boolean fields", () => {
      it("should set includeDocIssues to false", () => {
        writeState(makeState());

        const result = runConfigSet("includeDocIssues", "false");

        expect(result.includeDocIssues).toBe(false);
      });

      it("should accept yes/no", () => {
        writeState(makeState());

        const result = runConfigSet("includeDocIssues", "yes");
        expect(result.includeDocIssues).toBe(true);

        const result2 = runConfigSet("includeDocIssues", "no");
        expect(result2.includeDocIssues).toBe(false);
      });

      it("should reject invalid boolean values", () => {
        writeState(makeState());

        expect(() => runConfigSet("includeDocIssues", "maybe")).toThrow(
          "Invalid boolean",
        );
      });
    });

    describe("array fields", () => {
      it("should set languages as comma-separated", () => {
        writeState(makeState());

        const result = runConfigSet("languages", "python, rust, go");

        expect(result.languages).toEqual(["python", "rust", "go"]);
      });

      it("should append with + prefix", () => {
        writeState(makeState({ languages: ["typescript", "javascript"] }));

        const result = runConfigSet("languages", "+python");

        expect(result.languages).toEqual([
          "typescript",
          "javascript",
          "python",
        ]);
      });

      it("should not duplicate when appending existing value", () => {
        writeState(makeState({ languages: ["typescript", "javascript"] }));

        const result = runConfigSet("languages", "+typescript");

        expect(result.languages).toEqual(["typescript", "javascript"]);
      });

      it("should remove with - prefix", () => {
        writeState(
          makeState({ languages: ["typescript", "javascript", "python"] }),
        );

        const result = runConfigSet("languages", "-javascript");

        expect(result.languages).toEqual(["typescript", "python"]);
      });

      it("should handle multi-value append", () => {
        writeState(makeState({ languages: ["typescript"] }));

        const result = runConfigSet("languages", "+python, rust");

        expect(result.languages).toEqual(["typescript", "python", "rust"]);
      });

      it("should handle multi-value remove", () => {
        writeState(
          makeState({ languages: ["typescript", "javascript", "python"] }),
        );

        const result = runConfigSet("languages", "-typescript, python");

        expect(result.languages).toEqual(["javascript"]);
      });

      it("should set labels", () => {
        writeState(makeState());

        const result = runConfigSet("labels", "bug, enhancement");

        expect(result.labels).toEqual(["bug", "enhancement"]);
      });

      it("should set excludeRepos", () => {
        writeState(makeState());

        const result = runConfigSet("excludeRepos", "owner/repo1, owner/repo2");

        expect(result.excludeRepos).toEqual(["owner/repo1", "owner/repo2"]);
      });
    });

    describe("scope field", () => {
      it("should set scope with valid values", () => {
        writeState(makeState());

        const result = runConfigSet("scope", "beginner, intermediate");

        expect(result.scope).toEqual(["beginner", "intermediate"]);
      });

      it("should reject invalid scope values", () => {
        writeState(makeState());

        expect(() => runConfigSet("scope", "expert")).toThrow("Invalid value");
      });

      it("should append to scope with +", () => {
        writeState(makeState({ scope: ["beginner"] }));

        const result = runConfigSet("scope", "+intermediate");

        expect(result.scope).toEqual(["beginner", "intermediate"]);
      });

      it("should remove from scope with -", () => {
        writeState(
          makeState({ scope: ["beginner", "intermediate", "advanced"] }),
        );

        const result = runConfigSet("scope", "-advanced");

        expect(result.scope).toEqual(["beginner", "intermediate"]);
      });
    });

    describe("projectCategories field", () => {
      it("should set valid categories", () => {
        writeState(makeState());

        const result = runConfigSet(
          "projectCategories",
          "devtools, infrastructure",
        );

        expect(result.projectCategories).toEqual([
          "devtools",
          "infrastructure",
        ]);
      });

      it("should reject invalid categories", () => {
        writeState(makeState());

        expect(() => runConfigSet("projectCategories", "invalid")).toThrow(
          "Invalid value",
        );
      });
    });

    describe("features tunables", () => {
      it("should set featuresAnchorThreshold as integer", () => {
        writeState(makeState());

        const result = runConfigSet("featuresAnchorThreshold", "5");

        expect(result.featuresAnchorThreshold).toBe(5);
        expect(readState().preferences.featuresAnchorThreshold).toBe(5);
      });

      it("should reject featuresAnchorThreshold above max", () => {
        writeState(makeState());

        expect(() => runConfigSet("featuresAnchorThreshold", "51")).toThrow();
      });

      it("should set featuresSplitRatio as float", () => {
        writeState(makeState());

        const result = runConfigSet("featuresSplitRatio", "0.7");

        expect(result.featuresSplitRatio).toBe(0.7);
        expect(readState().preferences.featuresSplitRatio).toBe(0.7);
      });

      it("should reject featuresSplitRatio above 1", () => {
        writeState(makeState());

        expect(() => runConfigSet("featuresSplitRatio", "1.5")).toThrow();
      });

      it("should reject non-numeric featuresSplitRatio", () => {
        writeState(makeState());

        expect(() => runConfigSet("featuresSplitRatio", "abc")).toThrow(
          "Invalid number",
        );
      });
    });

    describe("broad phase settings", () => {
      it("should set broadPhaseDelayMs", () => {
        writeState(makeState());

        const result = runConfigSet("broadPhaseDelayMs", "60000");

        expect(result.broadPhaseDelayMs).toBe(60000);
        expect(readState().preferences.broadPhaseDelayMs).toBe(60000);
      });

      it("should set skipBroadWhenSufficientResults", () => {
        writeState(makeState());

        const result = runConfigSet("skipBroadWhenSufficientResults", "20");

        expect(result.skipBroadWhenSufficientResults).toBe(20);
        expect(readState().preferences.skipBroadWhenSufficientResults).toBe(20);
      });

      it("should set skipBroadWhenSufficientResults to 0 to disable skipping", () => {
        writeState(makeState());

        const result = runConfigSet("skipBroadWhenSufficientResults", "0");

        expect(result.skipBroadWhenSufficientResults).toBe(0);
      });
    });

    describe("SLM triage fields", () => {
      it("should set slmTriageModel (#153)", () => {
        writeState(makeState());

        const result = runConfigSet("slmTriageModel", "gemma4:e4b");

        expect(result.slmTriageModel).toBe("gemma4:e4b");
        expect(readState().preferences.slmTriageModel).toBe("gemma4:e4b");
      });

      it("should set slmTriageHost (#153)", () => {
        writeState(makeState());

        const result = runConfigSet("slmTriageHost", "http://10.0.0.5:11434");

        expect(result.slmTriageHost).toBe("http://10.0.0.5:11434");
      });
    });

    describe("complexIssues field", () => {
      it("defaults to off and accepts warm", () => {
        writeState(makeState());
        expect(readState().preferences.complexIssues).toBe("off");

        const result = runConfigSet("complexIssues", "warm");

        expect(result.complexIssues).toBe("warm");
        expect(readState().preferences.complexIssues).toBe("warm");
      });

      it("rejects an unknown mode and leaves the state untouched", () => {
        writeState(makeState());

        expect(() => runConfigSet("complexIssues", "anchor")).toThrow(
          "Invalid value",
        );
        expect(readState().preferences.complexIssues).toBe("off");
      });
    });

    it("records only the key it set, so other keys still merge (#405)", () => {
      runConfigSet("persistence", "gist");

      const { preferences } = mergeStates(
        ScoutStateSchema.parse(readState()),
        ScoutStateSchema.parse({
          ...makeState({ languages: ["go"] }),
          preferencesUpdatedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(preferences.languages).toEqual(["go"]);
      expect(preferences.persistence).toBe("gist");
    });

    it("fails without touching a state file it cannot read (#438)", () => {
      writeState(makeState({ languages: ["go"] }));
      const file = path.join(tempDir, "state.json");
      fs.chmodSync(file, 0o000);

      expect(() => runConfigSet("minStars", "7")).toThrow("Cannot read");

      fs.chmodSync(file, 0o600);
      expect(readState().preferences.languages).toEqual(["go"]);
    });

    describe("validation", () => {
      it("should reject unknown keys", () => {
        writeState(makeState());

        expect(() => runConfigSet("unknownKey", "value")).toThrow(
          "Unknown config key",
        );
      });

      it("should include valid keys in error message", () => {
        writeState(makeState());

        expect(() => runConfigSet("bad", "value")).toThrow("Valid keys:");
      });
    });
  });

  describe("runConfigReset", () => {
    it("should reset preferences to defaults", () => {
      writeState(
        makeState({
          githubUsername: "custom",
          minStars: 999,
          languages: ["rust"],
        }),
      );

      const result = runConfigReset();
      const defaults = ScoutPreferencesSchema.parse({});

      expect(result.githubUsername).toBe(defaults.githubUsername);
      expect(result.minStars).toBe(defaults.minStars);
      expect(result.languages).toEqual(defaults.languages);
    });

    it("should persist reset state to disk", () => {
      writeState(makeState({ minStars: 999 }));

      runConfigReset();

      const saved = readState();
      expect(saved.preferences.minStars).toBe(50); // default
    });

    it("wins over older values in the gist, key by key (#405)", () => {
      const gist = ScoutStateSchema.parse({
        ...makeState({ scope: ["beginner"], minStars: 999, futureKnob: 1 }),
        preferencesUpdatedAt: "2026-01-01T00:00:00.000Z",
      });
      writeState(makeState());

      runConfigReset();

      const { preferences } = mergeStates(
        ScoutStateSchema.parse(readState()),
        gist,
      );
      expect(preferences.scope).toBeUndefined();
      expect(preferences.minStars).toBe(50);
    });

    it("should preserve non-preference state", () => {
      const state = makeState({ githubUsername: "user" });
      state.starredRepos = ["org/repo"];
      writeState(state);

      runConfigReset();

      const saved = readState();
      expect(saved.starredRepos).toEqual(["org/repo"]);
    });
  });
});
