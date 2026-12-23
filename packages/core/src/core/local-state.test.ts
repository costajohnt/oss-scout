import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  loadLocalState,
  saveLocalState,
  hasLocalState,
  withStateLock,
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

  describe("withStateLock (#409)", () => {
    const lockPath = () => path.join(tmpDir, "state.json.lock");
    const holdLock = (owner: string, ageMs = 0) => {
      fs.writeFileSync(lockPath(), owner);
      const at = new Date(Date.now() - ageMs);
      fs.utimesSync(lockPath(), at, at);
    };
    const live = () => `${process.pid} ${os.hostname()} other`;

    beforeEach(() => {
      vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("holds the lock through nested calls and releases it after an error", () => {
      withStateLock(() => {
        expect(withStateLock(() => "inner")).toBe("inner");
        expect(fs.existsSync(lockPath())).toBe(true);
      });
      expect(fs.readdirSync(tmpDir)).toEqual([]);

      expect(() =>
        withStateLock(() => {
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });

    it("fails without running the change while another process holds it", () => {
      holdLock(live());
      const change = vi.fn();
      expect(() => withStateLock(change)).toThrow(/still saving.*\.lock/);
      expect(change).not.toHaveBeenCalled();
      expect(fs.readFileSync(lockPath(), "utf-8")).toBe(live());
    });

    it("does not judge another host's lock by its process id", () => {
      holdLock("999999999 another-host x");
      expect(() => withStateLock(() => {})).toThrow("still saving");
    });

    it.each([
      ["an old lock whose process id is in use again", live],
      ["an old empty lock", () => ""],
    ])("takes over %s, but only after waiting", (_label, owner) => {
      holdLock(owner(), 3_600_000);
      expect(withStateLock(() => "done")).toBe("done");
      expect(vi.mocked(Atomics.wait).mock.calls.length).toBeGreaterThan(50);
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });

    it("does not save after another process took the lock over", () => {
      const state = ScoutStateSchema.parse({ version: 1 });
      saveLocalState(state);
      const before = fs.readFileSync(path.join(tmpDir, "state.json"), "utf-8");

      expect(() =>
        withStateLock(() => {
          holdLock(live());
          saveLocalState({ ...state, lastSearchAt: "2026-01-01" });
        }),
      ).toThrow("nothing was saved");

      expect(fs.readFileSync(path.join(tmpDir, "state.json"), "utf-8")).toBe(
        before,
      );
      // The new owner's lock stays, and no tmp file does.
      expect(fs.readdirSync(tmpDir).sort()).toEqual([
        "state.json",
        "state.json.lock",
      ]);
      expect(fs.readFileSync(lockPath(), "utf-8")).toBe(live());
    });

    it("nests with a second copy of this module in the process", async () => {
      vi.resetModules();
      const copy = await import("./local-state.js");
      expect(copy.withStateLock).not.toBe(withStateLock);
      expect(withStateLock(() => copy.withStateLock(() => "inner"))).toBe(
        "inner",
      );
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });

    it("recovers when a process crashed while taking over a lock", () => {
      const dead = `999999999 ${os.hostname()} x`;
      holdLock(dead);
      fs.writeFileSync(`${lockPath()}.takeover`, dead);
      expect(withStateLock(() => "done")).toBe("done");
      expect(fs.readdirSync(tmpDir)).toEqual([]);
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

    it("removes tmp files of killed saves, but not one being written (#453)", () => {
      const old = path.join(tmpDir, "state.json.tmp.1.0");
      const fresh = path.join(tmpDir, "state.json.tmp.2.0");
      fs.writeFileSync(old, "{");
      fs.writeFileSync(fresh, "{");
      const at = new Date(Date.now() - 3_600_000);
      fs.utimesSync(old, at, at);

      saveLocalState(ScoutStateSchema.parse({ version: 1 }));

      expect(fs.readdirSync(tmpDir).sort()).toEqual([
        "state.json",
        "state.json.tmp.2.0",
      ]);
    });

    it.runIf(fs.existsSync("/dev/full"))(
      "removes the tmp file when the write itself fails (#453)",
      () => {
        // The file is created, then every write to it reports a full disk.
        const target = path.join(tmpDir, "state.json");
        const tmp = `${target}.tmp.${process.pid}.`;
        for (let i = 0; i < 100; i++) fs.symlinkSync("/dev/full", tmp + i);

        expect(() =>
          saveLocalState(ScoutStateSchema.parse({ version: 1 })),
        ).toThrow("ENOSPC");
        expect(fs.readdirSync(tmpDir)).toHaveLength(99);
      },
    );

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
