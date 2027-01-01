import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

/**
 * CLI smoke tests (#160).
 *
 * The old cli.test.ts never imported ./cli.js — it re-implemented
 * handleCommandError inside the test body and ran typeof checks on other
 * modules, so it could not fail. These tests instead run the real CLI as a
 * child process (via the local tsx binary against the TS source, so no build
 * step is required) and assert on exit codes and stdout, exercising argv
 * parsing, command dispatch, handleCommandError, and the --json contract.
 */

const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
const tsxBin = fileURLToPath(
  new URL("../node_modules/.bin/tsx", import.meta.url),
);

let homeDir: string;

beforeAll(() => {
  // Point HOME at an empty dir so the CLI reads default preferences and never
  // touches the developer's real ~/.oss-scout state.
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-cli-test-"));
});

afterAll(() => {
  fs.rmSync(homeDir, { recursive: true, force: true });
});

function runCli(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(tsxBin, [cliPath, ...args], {
    encoding: "utf-8",
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      GITHUB_TOKEN: "",
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("oss-scout CLI", () => {
  it("prints usage for --help and exits 0", () => {
    const { status, stdout } = runCli(["--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("Usage:");
    expect(stdout).toContain("oss-scout");
    expect(stdout).toContain("config");
  }, 30000);

  it("config <key> shows one preference (#475)", () => {
    expect(runCli(["config", "minStars"])).toMatchObject({
      status: 0,
      stdout: "50\n",
    });
    const json = runCli(["config", "minStars", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({
      success: true,
      data: { minStars: 50 },
    });
    const unknown = runCli(["config", "nope", "--json"]);
    expect(unknown.status).toBe(1);
    expect(JSON.parse(unknown.stdout)).toMatchObject({
      success: false,
      error: expect.stringContaining('Unknown config key: "nope"'),
    });
  }, 30000);

  it("prints a version for --version and exits 0", () => {
    const { status, stdout } = runCli(["--version"]);
    expect(status).toBe(0);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  }, 30000);

  it("config --json emits a success envelope and exits 0", () => {
    const { status, stdout } = runCli(["config", "--json"]);
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toBeDefined();
  }, 30000);

  it.each([
    ["config set, flag last", ["config", "set", "minStars", "7", "--json"], 0],
    ["config set, bad key", ["config", "set", "nope", "1", "--json"], 1],
    ["config reset", ["config", "reset", "--json"], 0],
  ])(
    "%s honors --json (#439)",
    (_name, args, exitCode) => {
      const { status, stdout } = runCli(args);
      expect(status).toBe(exitCode);
      expect(JSON.parse(stdout).success).toBe(exitCode === 0);
    },
    30000,
  );

  it("skip list strips terminal escape codes from titles (#439)", () => {
    const dir = path.join(homeDir, ".oss-scout");
    const file = path.join(dir, "state.json");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        skippedIssues: [
          {
            url: "https://github.com/o/r/issues/1",
            repo: "o/r",
            number: 1,
            title: "\u001b[2Jevil",
            skippedAt: "2026-06-01T00:00:00Z",
          },
        ],
      }),
    );
    try {
      const { stdout } = runCli(["skip", "list"]);
      expect(stdout).toContain("[2Jevil");
      expect(stdout).not.toContain("\u001b");
    } finally {
      fs.rmSync(file);
    }
  }, 30000);

  it("results says when a filter matched nothing (#474)", () => {
    const empty = "No saved results. Run `oss-scout search` to find issues.";
    const filters = [["--since", "2026-06-02"], ["--new-only"]];
    for (const filter of [[], ...filters]) {
      expect(runCli(["results", ...filter]).stdout).toContain(empty);
      expect(runCli(["results", "--markdown", ...filter]).stdout.trim()).toBe(
        "_No saved results._",
      );
    }

    const dir = path.join(homeDir, ".oss-scout");
    const file = path.join(dir, "state.json");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        lastSearchAt: "2026-06-02T00:00:00Z",
        savedResults: [
          {
            issueUrl: "https://github.com/o/r/issues/1",
            repo: "o/r",
            number: 1,
            title: "Fix the bug",
            labels: [],
            recommendation: "approve",
            viabilityScore: 75,
            searchPriority: "normal",
            firstSeenAt: "2026-06-01T00:00:00Z",
            lastSeenAt: "2026-06-01T00:00:00Z",
            lastScore: 75,
          },
        ],
      }),
    );
    try {
      expect(runCli(["results"]).stdout).toContain("Saved results (1):");
      for (const filter of filters) {
        const text = runCli(["results", ...filter]).stdout;
        expect(text).toContain("No saved results match the filter.");
        expect(text).not.toContain(empty);
        expect(runCli(["results", "--markdown", ...filter]).stdout.trim()).toBe(
          "_No saved results match the filter._",
        );
      }
      const json = runCli(["results", "--json", "--since", "2026-06-02"]);
      expect(JSON.parse(json.stdout)).toMatchObject({
        success: true,
        data: [],
      });
    } finally {
      fs.rmSync(file);
    }
  }, 60000);

  it("surfaces a ValidationError as a --json error envelope with exit 1", () => {
    const { status, stdout } = runCli(["search", "abc", "--json"]);
    expect(status).toBe(1);
    const parsed = JSON.parse(stdout);
    expect(parsed.success).toBe(false);
    expect(parsed.errorCode).toBe("VALIDATION");
  }, 30000);

  it("rejects a malformed issue URL on skip add (--json error, exit 1)", () => {
    const { status, stdout } = runCli(["skip", "add", "not-a-url", "--json"]);
    expect(status).toBe(1);
    const parsed = JSON.parse(stdout);
    expect(parsed.success).toBe(false);
  }, 30000);

  it("exits non-zero on an unknown command", () => {
    const { status, stderr } = runCli(["frobnicate"]);
    expect(status).not.toBe(0);
    expect(stderr.toLowerCase()).toContain("unknown command");
  }, 30000);
});

describe("commands running at the same time (#409)", () => {
  /** Exit code of `skip add` run as a separate process. */
  const addSkip = (home: string, n: number) =>
    new Promise<number | null>((resolve, reject) => {
      const args = ["skip", "add", `https://github.com/o/r/issues/${n}`];
      spawn(tsxBin, [cliPath, ...args], {
        stdio: "ignore",
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          GITHUB_TOKEN: "",
        },
      })
        .on("error", reject)
        .on("close", resolve);
    });

  it.each([
    ["with no lock file", false],
    ["with a lock left by a crashed process", true],
  ])(
    "stores every change, starting %s",
    async (_label, crashed) => {
      const home = fs.mkdtempSync(
        path.join(os.tmpdir(), "oss-scout-parallel-"),
      );
      const dir = path.join(home, ".oss-scout");
      fs.mkdirSync(dir, { mode: 0o700 });
      if (crashed) {
        const { pid } = spawnSync(process.execPath, ["-e", ""]);
        fs.writeFileSync(
          path.join(dir, "state.json.lock"),
          `${pid} ${os.hostname()} x`,
        );
      }

      const numbers = Array.from({ length: 16 }, (_, i) => i + 1);
      const codes = await Promise.all(numbers.map((n) => addSkip(home, n)));

      expect(codes).toEqual(numbers.map(() => 0));
      const saved = JSON.parse(
        fs.readFileSync(path.join(dir, "state.json"), "utf-8"),
      ) as { skippedIssues: { number: number }[] };
      expect(
        saved.skippedIssues.map((s) => s.number).sort((a, b) => a - b),
      ).toEqual(numbers);
      expect(
        fs.readdirSync(dir).filter((f) => f.startsWith("state.json")),
      ).toEqual(["state.json"]);
      fs.rmSync(home, { recursive: true, force: true });
    },
    120000,
  );
});

it("search help does not show internal issue numbers", () => {
  const { status, stdout } = runCli(["search", "--help"]);
  expect(status).toBe(0);
  expect(stdout).not.toMatch(/\(#\d+\)/);
}, 30000);





