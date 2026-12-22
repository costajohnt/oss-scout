import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  loadLocalState,
  saveLocalState,
  hasLocalState,
} from "./local-state.js";
import { ScoutStateSchema } from "./schemas.js";
import type { ScoutState } from "./schemas.js";

// Mock getDataDir to use a temp directory
let tmpDir: string;

vi.mock("./utils.js", () => ({
  getDataDir: () => tmpDir,
}));

vi.mock("./logger.js", () => ({
  debug: () => {},
  warn: () => {},
}));

describe("local-state", () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("hasLocalState", () => {
    it("returns false when no state file exists", () => {
      expect(hasLocalState()).toBe(false);
    });

    it("returns true when state file exists", () => {
      const state = ScoutStateSchema.parse({ version: 1 });
      fs.writeFileSync(path.join(tmpDir, "state.json"), JSON.stringify(state));
      expect(hasLocalState()).toBe(true);
    });
  });

  describe("loadLocalState", () => {
    it("returns fresh default state when no file exists", () => {
      const state = loadLocalState();
      expect(state.version).toBe(1);
      expect(state.preferences.languages).toEqual(["any"]);
      expect(state.repoScores).toEqual({});
    });

    it("loads existing valid state", () => {
      const existing = ScoutStateSchema.parse({
        version: 1,
        preferences: { githubUsername: "testuser", languages: ["python"] },
      });
      fs.writeFileSync(
        path.join(tmpDir, "state.json"),
        JSON.stringify(existing),
      );

      const state = loadLocalState();
      expect(state.preferences.githubUsername).toBe("testuser");
      expect(state.preferences.languages).toEqual(["python"]);
    });

    it("returns fresh state on corrupt JSON", () => {
      fs.writeFileSync(path.join(tmpDir, "state.json"), "{invalid json");

      const state = loadLocalState();
      expect(state.version).toBe(1);
      expect(state.preferences.languages).toEqual(["any"]);

      // Verify a .corrupt backup was created
      const files = fs.readdirSync(tmpDir);
      const backups = files.filter((f) => f.startsWith("state.json.corrupt."));
      expect(backups.length).toBe(1);
    });

    it("returns fresh state on invalid schema", () => {
      fs.writeFileSync(
        path.join(tmpDir, "state.json"),
        JSON.stringify({ version: 99 }),
      );

      const state = loadLocalState();
      expect(state.version).toBe(1);

      // Verify a .corrupt backup was created
      const files = fs.readdirSync(tmpDir);
      const backups = files.filter((f) => f.startsWith("state.json.corrupt."));
      expect(backups.length).toBe(1);
    });
  });

  describe("a state file that must not be replaced (#438)", () => {
    const statePath = () => path.join(tmpDir, "state.json");

    it("stops with the path when the file exists but cannot be read", () => {
      fs.writeFileSync(statePath(), "precious");
      fs.chmodSync(statePath(), 0o000);

      expect(() => loadLocalState()).toThrow(
        /Cannot read .*state\.json.*EACCES/,
      );

      fs.chmodSync(statePath(), 0o600);
      expect(fs.readdirSync(tmpDir)).toEqual(["state.json"]);
      expect(fs.readFileSync(statePath(), "utf-8")).toBe("precious");
    });

    it("stops when the file is damaged and cannot be backed up", () => {
      fs.writeFileSync(statePath(), "{invalid json");
      fs.chmodSync(tmpDir, 0o500);
      try {
        expect(() => loadLocalState()).toThrow("could not be backed up");
      } finally {
        fs.chmodSync(tmpDir, 0o700);
      }
    });

    it("backs the same damaged file up once, however often it is loaded", () => {
      fs.writeFileSync(statePath(), "{invalid json");
      loadLocalState();
      loadLocalState();
      const backups = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(".corrupt."));
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(path.join(tmpDir, backups[0]), "utf-8")).toBe(
        "{invalid json",
      );
    });
  });

  describe("saveLocalState", () => {
    it("writes state to file", () => {
      const state = ScoutStateSchema.parse({
        version: 1,
        preferences: { githubUsername: "saved-user" },
      });
      saveLocalState(state);

      const raw = fs.readFileSync(path.join(tmpDir, "state.json"), "utf-8");
      const loaded = JSON.parse(raw);
      expect(loaded.preferences.githubUsername).toBe("saved-user");
    });

    it("performs atomic write (no tmp files left behind)", () => {
      const state = ScoutStateSchema.parse({ version: 1 });
      saveLocalState(state);
      saveLocalState(state);

      expect(fs.existsSync(path.join(tmpDir, "state.json"))).toBe(true);
      const leftovers = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(".tmp"));
      expect(leftovers).toEqual([]);
    });

    it("cleans up the unique tmp file when the rename fails", () => {
      const state = ScoutStateSchema.parse({ version: 1 });
      // Force a real rename failure: a file cannot replace a directory
      fs.mkdirSync(path.join(tmpDir, "state.json"));

      expect(() => saveLocalState(state)).toThrow();
      const leftovers = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(".tmp"));
      expect(leftovers).toEqual([]);
    });

    it("overwrites existing state", () => {
      const state1: ScoutState = ScoutStateSchema.parse({
        version: 1,
        preferences: { githubUsername: "first" },
      });
      saveLocalState(state1);

      const state2: ScoutState = ScoutStateSchema.parse({
        version: 1,
        preferences: { githubUsername: "second" },
      });
      saveLocalState(state2);

      const loaded = loadLocalState();
      expect(loaded.preferences.githubUsername).toBe("second");
    });
  });
});

describe("unknown-key round-trip (#137)", () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("save then load preserves fields this binary does not know about", () => {
    const state = ScoutStateSchema.parse({ version: 1 });
    (state as Record<string, unknown>).futureField = { keep: "me" };
    saveLocalState(state);

    const loaded = loadLocalState();
    expect((loaded as Record<string, unknown>).futureField).toEqual({
      keep: "me",
    });
  });
});
