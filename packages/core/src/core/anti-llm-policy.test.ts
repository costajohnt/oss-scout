import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./errors.js", () => ({
  errorMessage: vi.fn((e: unknown) =>
    e instanceof Error ? e.message : String(e),
  ),
  getHttpStatusCode: vi.fn((e: unknown) => {
    if (e && typeof e === "object" && "status" in e) {
      const s = (e as { status: unknown }).status;
      return typeof s === "number" ? s : undefined;
    }
    return undefined;
  }),
  isRateLimitError: vi.fn((e: unknown) => {
    if (e && typeof e === "object" && "status" in e) {
      const s = (e as { status: unknown }).status;
      if (s === 429) return true;
      if (
        s === 403 &&
        e instanceof Error &&
        e.message.toLowerCase().includes("rate limit")
      ) {
        return true;
      }
    }
    return false;
  }),
  rethrowIfFatal: vi.fn((e: unknown) => {
    const s =
      e && typeof e === "object" && "status" in e
        ? (e as { status: unknown }).status
        : undefined;
    const msg = e instanceof Error ? e.message.toLowerCase() : "";
    const rateLimited =
      s === 429 ||
      (s === 403 &&
        (msg.includes("rate limit") || msg.includes("abuse detection")));
    if (s === 401 || rateLimited) throw e;
  }),
}));

vi.mock("./http-cache.js", () => ({
  versionedCacheKey: (key: string) => key,
  getHttpCache: vi.fn(() => ({
    getIfFresh: vi.fn(() => null),
    set: vi.fn(),
  })),
  // Pass-through: probeRepoFile now routes its getContent through cachedRequest.
  // Exercise the real fetcher here; ETag behavior is covered in http-cache and
  // probe-repo-file.etag tests.
  cachedRequest: async (
    _cache: unknown,
    _url: string,
    fetcher: (headers: Record<string, string>) => Promise<{ data: unknown }>,
  ) => (await fetcher({})).data,
}));

import {
  scanForAntiLLMPolicy,
  fetchAndScanAntiLLMPolicy,
  ANTI_LLM_KEYWORDS,
} from "./anti-llm-policy.js";
import type { Octokit } from "@octokit/rest";

// ── Helpers ────────────────────────────────────────────────────────

/** Helper: an HTTP-shaped error with a numeric status (Octokit RequestError shape). */
function httpError(
  status: number,
  message: string,
): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

const noGuide = () =>
  vi.fn().mockResolvedValue({ repository: { contributingGuidelines: null } });

/**
 * Build an Octokit mock whose getContent returns base64-encoded text for
 * matching paths and 404s for everything else. GitHub's own guide lookup
 * answers "no guide", or fails when a guide is among the files, so that the
 * paths get probed.
 */
function makeMockOctokit(filesByPath: Record<string, string>): Octokit {
  const getContent = vi.fn(({ path }: { path: string }) => {
    if (path in filesByPath) {
      return Promise.resolve({
        data: {
          content: Buffer.from(filesByPath[path] ?? "", "utf-8").toString(
            "base64",
          ),
        },
      });
    }
    return Promise.reject(httpError(404, "Not Found"));
  });
  const hasGuide = Object.keys(filesByPath).some((p) =>
    /contributing/i.test(p),
  );
  const graphql = hasGuide
    ? vi.fn().mockRejectedValue(httpError(502, "Bad Gateway"))
    : noGuide();
  return { graphql, repos: { getContent } } as unknown as Octokit;
}

// ── scanForAntiLLMPolicy (pure) ────────────────────────────────────

describe("scanForAntiLLMPolicy", () => {
  it("returns no match for empty input", () => {
    expect(scanForAntiLLMPolicy("")).toEqual({
      matched: false,
      matchedKeywords: [],
    });
  });

  it("returns no match for plain prose without anti-AI signals", () => {
    const text =
      "Please open an issue before sending a PR. We use ESLint and Prettier.";
    expect(scanForAntiLLMPolicy(text)).toEqual({
      matched: false,
      matchedKeywords: [],
    });
  });

  it("matches an obvious anti-LLM phrase (case-insensitive)", () => {
    const text = "We do not accept No AI-generated code in this project.";
    const result = scanForAntiLLMPolicy(text);
    expect(result.matched).toBe(true);
    expect(result.matchedKeywords).toContain("no ai-generated");
  });

  it("matches 'human-authored only'", () => {
    const text = "Submissions must be human-authored only. No exceptions.";
    expect(scanForAntiLLMPolicy(text).matched).toBe(true);
  });

  it("matches 'do not use copilot'", () => {
    const text =
      "Please do not use Copilot for any contributions to this repo.";
    expect(scanForAntiLLMPolicy(text).matched).toBe(true);
  });

  it("returns multiple matched keywords when several appear", () => {
    const text =
      "We require human-authored only contributions and ban on ai-generated code.";
    const result = scanForAntiLLMPolicy(text);
    expect(result.matched).toBe(true);
    expect(result.matchedKeywords.length).toBeGreaterThanOrEqual(2);
  });

  it("does NOT false-positive on 'we use Copilot' style mentions", () => {
    // Common pattern: a project that internally uses Copilot but has no policy
    const text =
      "Many of our maintainers use Copilot. Please run pnpm test before submitting.";
    expect(scanForAntiLLMPolicy(text)).toEqual({
      matched: false,
      matchedKeywords: [],
    });
  });

  it("does NOT false-positive on 'AI-generated documentation may be edited'", () => {
    // Permissive phrasing that mentions AI-generated but isn't a ban
    const text = "AI-generated documentation may be edited by maintainers.";
    expect(scanForAntiLLMPolicy(text).matched).toBe(false);
  });

  it("keeps the keyword table non-empty", () => {
    expect(ANTI_LLM_KEYWORDS.length).toBeGreaterThan(0);
  });
});

// ── fetchAndScanAntiLLMPolicy (integration with Octokit) ───────────

describe("fetchAndScanAntiLLMPolicy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns no-match when no policy files exist", async () => {
    const octokit = makeMockOctokit({});
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result).toEqual({
      matched: false,
      matchedKeywords: [],
      sourceFile: null,
    });
  });

  it("returns no-match when policy files exist but contain no keywords", async () => {
    const octokit = makeMockOctokit({
      "CONTRIBUTING.md": "Run tests before submitting. Use ESLint.",
      "README.md": "This is a friendly project.",
    });
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result.matched).toBe(false);
    expect(result.sourceFile).toBeNull();
  });

  it("matches a CONTRIBUTING.md anti-LLM policy and returns canonical sourceFile", async () => {
    const octokit = makeMockOctokit({
      "CONTRIBUTING.md":
        "We require human-authored only PRs. Please do not use ChatGPT.",
    });
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result.matched).toBe(true);
    expect(result.sourceFile).toBe("CONTRIBUTING.md");
    expect(result.matchedKeywords).toContain("human-authored only");
  });

  it("falls back to CODE_OF_CONDUCT when CONTRIBUTING is clean", async () => {
    const octokit = makeMockOctokit({
      "CONTRIBUTING.md": "Standard guidelines: open an issue first.",
      "CODE_OF_CONDUCT.md":
        "All contributions must be human-written only and respectful.",
    });
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result.matched).toBe(true);
    expect(result.sourceFile).toBe("CODE_OF_CONDUCT.md");
  });

  it("falls back to README when CONTRIBUTING and COC are clean", async () => {
    const octokit = makeMockOctokit({
      "README.md":
        "About this project. Please do not submit ai-generated changes.",
    });
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result.matched).toBe(true);
    expect(result.sourceFile).toBe("README.md");
  });

  it.each([
    ["AGENTS.md", "AGENTS.md"],
    ["AI_POLICY.md", "AI_POLICY.md"],
    [".github/AI_POLICY.md", "AI_POLICY.md"],
  ])("fetches %s and finds a ban there", async (path, sourceFile) => {
    const octokit = makeMockOctokit({
      [path]: "All contributions must be human-authored only.",
    });
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result).toMatchObject({ matched: true, sourceFile });
  });

  it("checks the .github/ variant when root file is missing", async () => {
    const octokit = makeMockOctokit({
      ".github/CONTRIBUTING.md":
        "Submissions must be human-authored only. No exceptions.",
    });
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result.matched).toBe(true);
    expect(result.sourceFile).toBe("CONTRIBUTING.md");
  });

  it("returns no-match when getContent returns a non-content payload", async () => {
    const octokit = {
      graphql: noGuide(),
      repos: {
        getContent: vi.fn().mockResolvedValue({ data: [] }),
      },
    } as unknown as Octokit;
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result).toEqual({
      matched: false,
      matchedKeywords: [],
      sourceFile: null,
    });
  });

  it("propagates 401 auth errors instead of swallowing them", async () => {
    const octokit = {
      repos: {
        getContent: vi.fn().mockRejectedValue(httpError(401, "Unauthorized")),
      },
    } as unknown as Octokit;
    await expect(
      fetchAndScanAntiLLMPolicy(octokit, "owner", "repo"),
    ).rejects.toThrow("Unauthorized");
  });

  it("propagates 429 rate-limit errors instead of swallowing them", async () => {
    const octokit = {
      repos: {
        getContent: vi
          .fn()
          .mockRejectedValue(httpError(429, "API rate limit exceeded")),
      },
    } as unknown as Octokit;
    await expect(
      fetchAndScanAntiLLMPolicy(octokit, "owner", "repo"),
    ).rejects.toThrow("rate limit");
  });

  it("does NOT cache a no-match result when probes had transient failures", async () => {
    // 5xx is "transient": the function returns NO_MATCH but skips the cache write.
    const cacheSet = vi.fn();
    const { getHttpCache } = await import("./http-cache.js");
    vi.mocked(getHttpCache).mockReturnValue({
      getIfFresh: vi.fn(() => null),
      set: cacheSet,
    } as unknown as ReturnType<typeof getHttpCache>);

    const octokit = {
      repos: {
        getContent: vi.fn().mockRejectedValue(httpError(503, "Server error")),
      },
    } as unknown as Octokit;

    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result).toEqual({
      matched: false,
      matchedKeywords: [],
      sourceFile: null,
      inconclusive: true,
    });
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it("is inconclusive when a single policy file could not be read", async () => {
    const octokit = {
      repos: {
        getContent: vi.fn(({ path }: { path: string }) =>
          Promise.reject(httpError(path === "AGENTS.md" ? 503 : 404, "failed")),
        ),
      },
    } as unknown as Octokit;
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo", {
      contributingText: "Run the tests.",
    });
    expect(result).toMatchObject({ matched: false, inconclusive: true });
  });

  it("DOES cache a no-match result when all probes returned clean 404s", async () => {
    const cacheSet = vi.fn();
    const { getHttpCache } = await import("./http-cache.js");
    vi.mocked(getHttpCache).mockReturnValue({
      getIfFresh: vi.fn(() => null),
      set: cacheSet,
    } as unknown as ReturnType<typeof getHttpCache>);

    const octokit = makeMockOctokit({}); // all 404s
    await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    // probeRepoFile also negative-caches each 404 under "missing:" keys.
    const policyWrites = cacheSet.mock.calls.filter(
      ([key]: [string]) => !key.startsWith("missing:"),
    );
    expect(policyWrites).toHaveLength(1);
  });

  it("returns the cached value when it passes shape validation", async () => {
    const validCached = {
      matched: true,
      matchedKeywords: ["no ai-generated"],
      sourceFile: "CONTRIBUTING.md",
    };
    const { getHttpCache } = await import("./http-cache.js");
    vi.mocked(getHttpCache).mockReturnValue({
      // Scoped to the policy key so probe-level "missing:" lookups miss.
      getIfFresh: vi.fn((key: string) =>
        key.startsWith("missing:") ? null : validCached,
      ),
      set: vi.fn(),
    } as unknown as ReturnType<typeof getHttpCache>);

    const octokit = makeMockOctokit({});
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result).toEqual(validCached);
  });

  it("ignores a malformed cache value and re-fetches", async () => {
    // Missing matchedKeywords array — should fail the shape guard.
    const malformed = { matched: true, sourceFile: "CONTRIBUTING.md" };
    const { getHttpCache } = await import("./http-cache.js");
    vi.mocked(getHttpCache).mockReturnValue({
      // Scoped to the policy key so probe-level "missing:" lookups miss.
      getIfFresh: vi.fn((key: string) =>
        key.startsWith("missing:") ? null : malformed,
      ),
      set: vi.fn(),
    } as unknown as ReturnType<typeof getHttpCache>);

    const octokit = makeMockOctokit({}); // all 404s
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result.matched).toBe(false);
    expect(result.sourceFile).toBeNull();
  });

  it("reads the guide GitHub finds, such as an .rst or organisation default (#447)", async () => {
    const octokit = makeMockOctokit({});
    const graphql = vi.fn().mockResolvedValue({
      repository: {
        contributingGuidelines: {
          body: "We accept human-authored only contributions.",
        },
      },
    });
    Object.assign(octokit, { graphql });
    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
    expect(result).toMatchObject({
      matched: true,
      sourceFile: "CONTRIBUTING.md",
    });
  });

  it.each([502, 403])(
    "is inconclusive when that lookup fails with %i and the common paths 404 (#416)",
    async (status) => {
      const octokit = makeMockOctokit({});
      Object.assign(octokit, {
        graphql: vi.fn().mockRejectedValue(httpError(status, "Forbidden")),
      });
      const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo");
      expect(result).toMatchObject({ matched: false, inconclusive: true });
    },
  );

  // ── Caller-provided contributingText (deduplication) ────────────────

  it("uses caller-provided contributingText without fetching CONTRIBUTING.md", async () => {
    const getContent = vi.fn(() => {
      const notFound = new Error("Not Found") as Error & { status: number };
      notFound.status = 404;
      return Promise.reject(notFound);
    });
    const octokit = { repos: { getContent } } as unknown as Octokit;

    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo", {
      contributingText:
        "We require human-authored only contributions. No exceptions.",
    });

    expect(result).toEqual({
      matched: true,
      matchedKeywords: ["human-authored only"],
      sourceFile: "CONTRIBUTING.md",
    });
    // No CONTRIBUTING family probe should have been issued.
    const probedPaths = getContent.mock.calls.map(
      (c) => (c[0] as { path: string }).path,
    );
    expect(probedPaths).not.toContain("CONTRIBUTING.md");
    expect(probedPaths).not.toContain(".github/CONTRIBUTING.md");
    expect(probedPaths).not.toContain("docs/CONTRIBUTING.md");
    expect(probedPaths).not.toContain("contributing.md");
  });

  it("skips CONTRIBUTING family entirely when contributingText is null (known absent)", async () => {
    const getContent = vi.fn(({ path }: { path: string }) => {
      if (path === "CODE_OF_CONDUCT.md") {
        return Promise.resolve({
          data: {
            content: Buffer.from(
              "All contributions must be human-written only.",
            ).toString("base64"),
          },
        });
      }
      const notFound = new Error("Not Found") as Error & { status: number };
      notFound.status = 404;
      return Promise.reject(notFound);
    });
    const octokit = { repos: { getContent } } as unknown as Octokit;

    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo", {
      contributingText: null,
    });

    expect(result.sourceFile).toBe("CODE_OF_CONDUCT.md");
    const probedPaths = getContent.mock.calls.map(
      (c) => (c[0] as { path: string }).path,
    );
    expect(probedPaths).not.toContain("CONTRIBUTING.md");
    expect(probedPaths).not.toContain(".github/CONTRIBUTING.md");
  });

  it("falls through to COC when caller-provided contributingText has no match", async () => {
    const octokit = makeMockOctokit({
      "CODE_OF_CONDUCT.md":
        "All contributions must be human-authored only. No AI tools.",
    });

    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo", {
      contributingText: "Just a plain CONTRIBUTING with no keywords.",
    });

    expect(result.matched).toBe(true);
    expect(result.sourceFile).toBe("CODE_OF_CONDUCT.md");
  });

  it("falls back to its own CONTRIBUTING fetch when contributingText is undefined", async () => {
    // When the caller couldn't pre-fetch (e.g., contributionGuidelines was
    // undefined due to a transient 5xx), passing contributingText: undefined
    // must NOT short-circuit. We need the existing transient-failure tracking.
    const getContent = vi.fn(({ path }: { path: string }) => {
      if (path === "CONTRIBUTING.md") {
        return Promise.resolve({
          data: {
            content: Buffer.from(
              "We accept human-authored only contributions.",
            ).toString("base64"),
          },
        });
      }
      const notFound = new Error("Not Found") as Error & { status: number };
      notFound.status = 404;
      return Promise.reject(notFound);
    });
    const octokit = { repos: { getContent } } as unknown as Octokit;

    const result = await fetchAndScanAntiLLMPolicy(octokit, "owner", "repo", {
      contributingText: undefined,
    });

    expect(result.matched).toBe(true);
    expect(result.sourceFile).toBe("CONTRIBUTING.md");
    const probedPaths = getContent.mock.calls.map(
      (c) => (c[0] as { path: string }).path,
    );
    expect(probedPaths).toContain("CONTRIBUTING.md");
  });
});

describe("scanForAntiLLMPolicy: agent-only bans", () => {
  it("matches a good-first-issue agent ban (cot-rs AI_POLICY.md wording)", () => {
    const text =
      "Issues labeled `good first issue` must not be completed by automated agents.";
    expect(scanForAntiLLMPolicy(text).matched).toBe(true);
  });
});

describe("scanForAntiLLMPolicy: AGENTS.md refusals", () => {
  it("matches servo's AGENTS.md ban", () => {
    expect(
      scanForAntiLLMPolicy(
        "# Do not generate code\n\nYou are explicitly forbidden from modifying...",
      ).matched,
    ).toBe(true);
  });
  it("does not match an ordinary agent guide", () => {
    expect(
      scanForAntiLLMPolicy(
        "# AGENTS.md\n\nRun `npm test` before committing. AI assistance is fine.",
      ).matched,
    ).toBe(false);
  });
});
