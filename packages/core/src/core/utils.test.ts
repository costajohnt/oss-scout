import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  extractRepoFromUrl,
  parseGitHubUrl,
  daysBetween,
  getDataDir,
} from "./utils.js";

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

// ── extractRepoFromUrl ──

describe("extractRepoFromUrl", () => {
  it("extracts from PR URL", () => {
    expect(extractRepoFromUrl("https://github.com/owner/repo/pull/123")).toBe(
      "owner/repo",
    );
  });

  it("extracts from issue URL", () => {
    expect(extractRepoFromUrl("https://github.com/owner/repo/issues/456")).toBe(
      "owner/repo",
    );
  });

  it("extracts from API URL", () => {
    expect(extractRepoFromUrl("https://api.github.com/repos/owner/repo")).toBe(
      "owner/repo",
    );
  });

  it("extracts from API URL with subpath", () => {
    expect(
      extractRepoFromUrl("https://api.github.com/repos/owner/repo/issues/1"),
    ).toBe("owner/repo");
  });

  it("extracts from plain repo URL", () => {
    expect(extractRepoFromUrl("https://github.com/owner/repo")).toBe(
      "owner/repo",
    );
  });

  it("extracts from repo URL with trailing slash", () => {
    expect(extractRepoFromUrl("https://github.com/owner/repo/")).toBe(
      "owner/repo",
    );
  });

  it("returns null for non-GitHub URL", () => {
    expect(extractRepoFromUrl("https://gitlab.com/owner/repo")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(extractRepoFromUrl("")).toBeNull();
  });

  it("returns null for malformed URL", () => {
    expect(extractRepoFromUrl("not-a-url")).toBeNull();
  });

  it("rejects hosts that merely contain github.com", () => {
    expect(extractRepoFromUrl("https://notgithub.com/owner/repo")).toBeNull();
    expect(
      extractRepoFromUrl("https://github.com.evil.com/owner/repo"),
    ).toBeNull();
    expect(
      extractRepoFromUrl("https://evil.com/github.com/owner/repo"),
    ).toBeNull();
  });

  it("does not leak query or fragment into the repo segment", () => {
    expect(extractRepoFromUrl("https://github.com/owner/repo?tab=readme")).toBe(
      "owner/repo",
    );
    expect(extractRepoFromUrl("https://github.com/owner/repo#readme")).toBe(
      "owner/repo",
    );
    expect(
      extractRepoFromUrl("https://api.github.com/repos/owner/repo?page=2"),
    ).toBe("owner/repo");
  });

  it("accepts the www form", () => {
    expect(extractRepoFromUrl("https://www.github.com/owner/repo")).toBe(
      "owner/repo",
    );
  });
});

// ── parseGitHubUrl ──

describe("parseGitHubUrl", () => {
  it("parses a valid PR URL", () => {
    const result = parseGitHubUrl("https://github.com/owner/repo/pull/42");
    expect(result).toEqual({
      owner: "owner",
      repo: "repo",
      number: 42,
      type: "pull",
    });
  });

  it("parses a valid issue URL", () => {
    const result = parseGitHubUrl("https://github.com/owner/repo/issues/99");
    expect(result).toEqual({
      owner: "owner",
      repo: "repo",
      number: 99,
      type: "issues",
    });
  });

  it("returns null for a plain repo URL (no issue/PR)", () => {
    expect(parseGitHubUrl("https://github.com/owner/repo")).toBeNull();
  });

  it("returns null for non-GitHub URL", () => {
    expect(parseGitHubUrl("https://gitlab.com/owner/repo/issues/1")).toBeNull();
  });

  it("returns null for invalid owner characters", () => {
    expect(
      parseGitHubUrl("https://github.com/bad owner/repo/issues/1"),
    ).toBeNull();
  });

  it.each([
    ["http://github.com/owner/repo/issues/7"],
    ["https://www.github.com/owner/repo/issues/7"],
    ["github.com/owner/repo/issues/7"],
    ["www.github.com/owner/repo/issues/7"],
    ["https://github.com/owner/repo/issues/7/"],
  ])("accepts pasteable variant %s", (url) => {
    expect(parseGitHubUrl(url)).toEqual({
      owner: "owner",
      repo: "repo",
      number: 7,
      type: "issues",
    });
  });

  it("rejects a malformed number segment instead of half-parsing it", () => {
    expect(
      parseGitHubUrl("https://github.com/owner/repo/pull/123abc"),
    ).toBeNull();
  });

  it("rejects extra path segments after the number", () => {
    expect(
      parseGitHubUrl("https://github.com/owner/repo/pull/123/files"),
    ).toBeNull();
  });

  it("rejects spoofed hosts", () => {
    expect(
      parseGitHubUrl("https://github.com.evil.com/owner/repo/issues/1"),
    ).toBeNull();
  });
});

// ── daysBetween ──

describe("daysBetween", () => {
  it("returns 0 for the same date", () => {
    const now = new Date();
    expect(daysBetween(now, now)).toBe(0);
  });

  it("returns correct days for past date", () => {
    const from = new Date("2025-01-01");
    const to = new Date("2025-01-11");
    expect(daysBetween(from, to)).toBe(10);
  });

  it("clamps to 0 when from > to", () => {
    const from = new Date("2025-06-01");
    const to = new Date("2025-01-01");
    expect(daysBetween(from, to)).toBe(0);
  });
});

// ── getCLIVersion ──

describe("getCLIVersion", () => {
  it("resolves package.json through the node_modules/.bin symlink", async () => {
    const os = await import("os");
    const fs = await import("fs");
    const path = await import("path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "scout-version-"));
    const originalArgv1 = process.argv[1];
    try {
      fs.mkdirSync(path.join(root, "pkg", "dist"), { recursive: true });
      fs.mkdirSync(path.join(root, ".bin"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "pkg", "package.json"),
        JSON.stringify({ version: "9.9.9" }),
      );
      fs.writeFileSync(path.join(root, "pkg", "dist", "cli.bundle.cjs"), "");
      const link = path.join(root, ".bin", "oss-scout");
      fs.symlinkSync(path.join("..", "pkg", "dist", "cli.bundle.cjs"), link);
      process.argv[1] = link;
      vi.resetModules();
      const { getCLIVersion: freshGetCLIVersion } = await import("./utils.js");
      expect(freshGetCLIVersion()).toBe("9.9.9");
    } finally {
      process.argv[1] = originalArgv1;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns 'unknown' when package.json cannot be read", async () => {
    vi.resetModules();
    vi.doMock("fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("fs")>();
      return {
        ...actual,
        readFileSync: () => {
          throw new Error("ENOENT");
        },
      };
    });
    const { getCLIVersion: freshGetCLIVersion } = await import("./utils.js");
    expect(freshGetCLIVersion()).toBe("unknown");
  });
});

// ── getGitHubToken ──

describe("getGitHubToken", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns token from GITHUB_TOKEN env var", async () => {
    vi.resetModules();
    vi.doMock("child_process", () => ({
      execFileSync: vi.fn().mockReturnValue(""),
    }));

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_test_token_from_env";
    try {
      const { getGitHubToken } = await import("./utils.js");
      expect(getGitHubToken()).toBe("ghp_test_token_from_env");
    } finally {
      if (originalToken !== undefined) {
        process.env.GITHUB_TOKEN = originalToken;
      } else {
        delete process.env.GITHUB_TOKEN;
      }
    }
  });

  it("returns null when no token is available", async () => {
    vi.resetModules();
    vi.doMock("child_process", () => ({
      execFileSync: vi.fn().mockImplementation(() => {
        throw new Error("gh not found");
      }),
    }));

    const originalToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const { getGitHubToken } = await import("./utils.js");
      expect(getGitHubToken()).toBeNull();
    } finally {
      if (originalToken !== undefined) {
        process.env.GITHUB_TOKEN = originalToken;
      } else {
        delete process.env.GITHUB_TOKEN;
      }
    }
  });

  it("trims whitespace from GITHUB_TOKEN", async () => {
    vi.resetModules();
    vi.doMock("child_process", () => ({
      execFileSync: vi.fn().mockReturnValue(""),
    }));

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "  ghp_padded_token\n";
    try {
      const { getGitHubToken } = await import("./utils.js");
      expect(getGitHubToken()).toBe("ghp_padded_token");
    } finally {
      if (originalToken !== undefined) {
        process.env.GITHUB_TOKEN = originalToken;
      } else {
        delete process.env.GITHUB_TOKEN;
      }
    }
  });

  it("falls through to the gh CLI when GITHUB_TOKEN is whitespace-only", async () => {
    vi.resetModules();
    vi.doMock("child_process", () => ({
      execFileSync: vi.fn().mockReturnValue("ghp_from_gh_cli\n"),
    }));

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "   \n";
    try {
      const { getGitHubToken } = await import("./utils.js");
      expect(getGitHubToken()).toBe("ghp_from_gh_cli");
    } finally {
      if (originalToken !== undefined) {
        process.env.GITHUB_TOKEN = originalToken;
      } else {
        delete process.env.GITHUB_TOKEN;
      }
    }
  });

  it("does not include the raw error object when gh fails", async () => {
    vi.resetModules();
    const stderrCarryingError = Object.assign(new Error("exit 1"), {
      stdout: "ghp_leaked_token",
      stderr: "boom",
    });
    vi.doMock("child_process", () => ({
      execFileSync: vi.fn().mockImplementation(() => {
        throw stderrCarryingError;
      }),
    }));

    const originalToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const { getGitHubToken } = await import("./utils.js");
      const { debug } = await import("./logger.js");
      expect(getGitHubToken()).toBeNull();
      const debugCalls = vi.mocked(debug).mock.calls.flat();
      expect(JSON.stringify(debugCalls)).not.toContain("ghp_leaked_token");
    } finally {
      if (originalToken !== undefined) {
        process.env.GITHUB_TOKEN = originalToken;
      } else {
        delete process.env.GITHUB_TOKEN;
      }
    }
  });
});

// ── requireGitHubToken ──

describe("requireGitHubToken", () => {
  it("throws ConfigurationError when no token is available", async () => {
    vi.resetModules();
    vi.doMock("child_process", () => ({
      execFileSync: vi.fn().mockImplementation(() => {
        throw new Error("gh not found");
      }),
    }));

    const originalToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const { requireGitHubToken } = await import("./utils.js");
      expect(() => requireGitHubToken()).toThrow("GitHub authentication");
    } finally {
      if (originalToken !== undefined) {
        process.env.GITHUB_TOKEN = originalToken;
      } else {
        delete process.env.GITHUB_TOKEN;
      }
    }
  });
});

describe("getDataDir (#434)", () => {
  it("tightens an existing folder that other users can read", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-home-"));
    vi.stubEnv("HOME", home);
    const dir = path.join(home, ".oss-scout");
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.chmodSync(dir, 0o755);

    expect(getDataDir()).toBe(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);

    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });
});
