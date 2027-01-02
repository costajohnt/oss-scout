import { describe, it, expect, vi } from "vitest";
import {
  checkProjectHealth,
  fetchContributionGuidelines,
} from "./repo-health.js";
import type { Octokit } from "@octokit/rest";

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

// Mock http-cache to pass through to the real fetcher (no caching in tests)
vi.mock("./http-cache.js", () => ({
  versionedCacheKey: (key: string) => key,
  getHttpCache: () => ({ getIfFresh: () => null, set: () => {} }),
  cachedRequest: async (
    _cache: unknown,
    _url: string,
    fetcher: (headers: Record<string, string>) => Promise<{ data: unknown }>,
  ) => {
    const response = await fetcher({});
    return response.data;
  },
  cachedTimeBased: async (
    _cache: unknown,
    _key: string,
    _ttl: number,
    fetcher: () => Promise<unknown>,
  ) => {
    return fetcher();
  },
}));

// ── checkProjectHealth ──

describe("checkProjectHealth", () => {
  it("returns active health for a recently updated repo", async () => {
    const recentDate = new Date().toISOString();
    const octokit = {
      repos: {
        get: vi.fn().mockResolvedValue({
          data: {
            open_issues_count: 15,
            pushed_at: recentDate,
            stargazers_count: 500,
            forks_count: 50,
            language: "TypeScript",
          },
          headers: {},
        }),
        listCommits: vi.fn().mockResolvedValue({
          data: [{ commit: { author: { date: recentDate } } }],
        }),
      },
      // One GraphQL query, two aliased counts: merged and closed-unmerged.
      graphql: vi.fn().mockResolvedValue({
        merged: { issueCount: 9 },
        closedUnmerged: { issueCount: 1 },
      }),
    } as unknown as Octokit;

    const health = await checkProjectHealth(
      octokit,
      "active-org",
      "active-repo",
    );
    expect(health.isActive).toBe(true);
    expect(health.daysSinceLastCommit).toBeLessThan(30);
    expect(health.stargazersCount).toBe(500);
    expect(health.forksCount).toBe(50);
    expect(health.language).toBe("TypeScript");
    expect(health.checkFailed).toBeUndefined();
    if (!health.checkFailed) {
      expect(health.recentMergedPRCount).toBe(9);
      expect(health.recentMergeRate).toBeCloseTo(0.9);
    }
  });

  it("returns inactive health for an old repo", async () => {
    const oldDate = new Date("2023-01-01").toISOString();
    const octokit = {
      repos: {
        get: vi.fn().mockResolvedValue({
          data: {
            open_issues_count: 5,
            pushed_at: oldDate,
            stargazers_count: 10,
            forks_count: 2,
            language: "JavaScript",
          },
          headers: {},
        }),
        listCommits: vi.fn().mockResolvedValue({
          data: [{ commit: { author: { date: oldDate } } }],
        }),
      },
      graphql: vi.fn().mockResolvedValue({
        merged: { issueCount: 0 },
        closedUnmerged: { issueCount: 0 },
      }),
    } as unknown as Octokit;

    const health = await checkProjectHealth(
      octokit,
      "inactive-org",
      "inactive-repo",
    );
    expect(health.isActive).toBe(false);
    expect(health.daysSinceLastCommit).toBeGreaterThan(30);
  });

  it("counts an old commit that was rebase-merged recently as activity (#431)", async () => {
    const oldDate = new Date("2023-01-01").toISOString();
    const octokit = {
      repos: {
        get: vi.fn().mockResolvedValue({
          data: {
            open_issues_count: 5,
            pushed_at: oldDate,
            stargazers_count: 10,
            forks_count: 2,
            language: "JavaScript",
          },
          headers: {},
        }),
        listCommits: vi.fn().mockResolvedValue({
          data: [
            {
              commit: {
                author: { date: oldDate },
                committer: { date: new Date().toISOString() },
              },
            },
          ],
        }),
      },
      graphql: vi.fn().mockResolvedValue({
        merged: { issueCount: 0 },
        closedUnmerged: { issueCount: 0 },
      }),
    } as unknown as Octokit;

    const health = await checkProjectHealth(
      octokit,
      "rebase-org",
      "rebase-repo",
    );
    expect(health.isActive).toBe(true);
  });

  it("propagates a non-fatal merge-stats failure as checkFailed (not a cached success)", async () => {
    // Issue-2 guard: a transient Search API blip must not be baked into the 4h
    // health snapshot as a null merge signal — it fails the whole check so the
    // next call self-heals, mirroring a real health-check failure.
    const recentDate = new Date().toISOString();
    const octokit = {
      repos: {
        get: vi.fn().mockResolvedValue({
          data: {
            open_issues_count: 3,
            pushed_at: recentDate,
            stargazers_count: 100,
            forks_count: 5,
            language: "Go",
          },
          headers: {},
        }),
        listCommits: vi.fn().mockResolvedValue({
          data: [{ commit: { author: { date: recentDate } } }],
        }),
      },
      graphql: vi.fn().mockRejectedValue(new Error("search blip")),
    } as unknown as Octokit;

    const health = await checkProjectHealth(octokit, "blip-org", "blip-repo");
    expect(health.checkFailed).toBe(true);
  });

  it("returns checkFailed: true on API error", async () => {
    const octokit = {
      repos: {
        get: vi.fn().mockRejectedValue(new Error("API error")),
        listCommits: vi.fn().mockRejectedValue(new Error("API error")),
      },
    } as unknown as Octokit;

    const health = await checkProjectHealth(octokit, "error-org", "error-repo");
    expect(health.checkFailed).toBe(true);
    if (health.checkFailed) {
      expect(health.failureReason).toBeDefined();
    }
    // The slim failure shape (#158) carries no snapshot fields.
    expect(health).not.toHaveProperty("isActive");
  });

  it("propagates 401 auth errors instead of swallowing", async () => {
    const authErr = Object.assign(new Error("Unauthorized"), { status: 401 });
    const octokit = {
      repos: {
        get: vi.fn().mockRejectedValue(authErr),
        listCommits: vi.fn().mockRejectedValue(authErr),
      },
    } as unknown as Octokit;

    await expect(
      checkProjectHealth(octokit, "auth-org", "auth-repo"),
    ).rejects.toThrow("Unauthorized");
  });

  it("does not cache a miss when every probe failed transiently (audit L8)", async () => {
    const err = new Error("Service Unavailable") as Error & { status: number };
    err.status = 503;
    const getContent = vi.fn().mockRejectedValue(err);
    const octokit = { repos: { getContent } } as unknown as Octokit;

    await expect(
      fetchContributionGuidelines(octokit, "flaky-org", "flaky-repo"),
    ).resolves.toBeUndefined();
    await expect(
      fetchContributionGuidelines(octokit, "flaky-org", "flaky-repo"),
    ).resolves.toBeUndefined();
    // Four paths probed per call; a cached negative would make the second
    // call hit the network zero times.
    expect(getContent).toHaveBeenCalledTimes(8);
  });

  it("propagates 429 rate-limit errors instead of swallowing", async () => {
    const rateErr = Object.assign(new Error("API rate limit exceeded"), {
      status: 429,
    });
    const octokit = {
      repos: {
        get: vi.fn().mockRejectedValue(rateErr),
        listCommits: vi.fn().mockRejectedValue(rateErr),
      },
    } as unknown as Octokit;

    await expect(
      checkProjectHealth(octokit, "limited-org", "limited-repo"),
    ).rejects.toThrow("rate limit");
  });
});

// ── fetchContributionGuidelines ──

describe("fetchContributionGuidelines", () => {
  it("returns guidelines when CONTRIBUTING.md is found", async () => {
    const content =
      "# Contributing\n\nPlease use conventional commits and eslint.";
    const octokit = {
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: { content: Buffer.from(content).toString("base64") },
        }),
      },
    } as unknown as Octokit;

    const guidelines = await fetchContributionGuidelines(
      octokit,
      "found-org",
      "found-repo",
    );
    expect(guidelines).toBeDefined();
    expect(guidelines!.rawContent).toContain("Contributing");
    expect(guidelines!.commitMessageFormat).toBe("conventional commits");
    expect(guidelines!.linter).toBe("ESLint");
  });

  describe("GitHub's own guide lookup (#447)", () => {
    const octokitWith = (graphql: ReturnType<typeof vi.fn>) => {
      const getContent = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error("x"), { status: 404 }));
      return {
        octokit: { graphql, repos: { getContent } } as unknown as Octokit,
        getContent,
      };
    };

    it("uses the guide it returns, without probing paths", async () => {
      const { octokit, getContent } = octokitWith(
        vi.fn().mockResolvedValue({
          repository: { contributingGuidelines: { body: "Use eslint." } },
        }),
      );
      const g = await fetchContributionGuidelines(octokit, "gql", "found");
      expect(g?.linter).toBe("ESLint");
      expect(getContent).not.toHaveBeenCalled();
    });

    it("trusts it when there is no guide, and caches that", async () => {
      const graphql = vi
        .fn()
        .mockResolvedValue({ repository: { contributingGuidelines: null } });
      const { octokit, getContent } = octokitWith(graphql);
      for (let i = 0; i < 2; i++) {
        expect(
          await fetchContributionGuidelines(octokit, "gql", "absent"),
        ).toBeUndefined();
      }
      expect(graphql).toHaveBeenCalledTimes(1);
      expect(getContent).not.toHaveBeenCalled();
    });

    it("probes the common paths when it fails, but not on a dead token", async () => {
      const failing = octokitWith(vi.fn().mockRejectedValue(new Error("502")));
      await fetchContributionGuidelines(failing.octokit, "gql", "failing");
      expect(failing.getContent).toHaveBeenCalledTimes(4);
      // Four 404s do not rule out an .rst guide, so the miss is not cached.
      await fetchContributionGuidelines(failing.octokit, "gql", "failing");
      expect(failing.octokit.graphql).toHaveBeenCalledTimes(2);

      const dead = octokitWith(
        vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("Unauthorized"), { status: 401 }),
          ),
      );
      await expect(
        fetchContributionGuidelines(dead.octokit, "gql", "dead"),
      ).rejects.toThrow("Unauthorized");
    });
  });

  it("extracts a branch-naming convention from a quoted pattern", async () => {
    const content =
      "# Contributing\n\nBranches should be named `feature/short-description`.";
    const octokit = {
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: { content: Buffer.from(content).toString("base64") },
        }),
      },
    } as unknown as Octokit;
    const guidelines = await fetchContributionGuidelines(
      octokit,
      "branch-org",
      "branch-repo",
    );
    expect(guidelines!.branchNamingConvention).toBe(
      "feature/short-description",
    );
  });

  it("scans an attacker-controlled long unterminated line quickly (#152)", async () => {
    // Keywords present, an opening quote, then a very long quote-less tail:
    // the old unbounded [^\\n]* pair was a ReDoS candidate on this shape
    const content = "branch named `" + "x".repeat(500_000);
    const octokit = {
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: { content: Buffer.from(content).toString("base64") },
        }),
      },
    } as unknown as Octokit;
    const start = Date.now();
    const guidelines = await fetchContributionGuidelines(
      octokit,
      "redos-org",
      "redos-repo",
    );
    expect(Date.now() - start).toBeLessThan(1000);
    // No closing quote, so no convention is extracted
    expect(guidelines!.branchNamingConvention).toBeUndefined();
  });

  it("does not flag CLA from incidental substrings like class/clang/clarify", async () => {
    const content =
      "# Contributing\n\nAdd a test class for each module. We use clang-format. " +
      "Please clarify your change in the PR declaration.";
    const octokit = {
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: { content: Buffer.from(content).toString("base64") },
        }),
      },
    } as unknown as Octokit;

    const guidelines = await fetchContributionGuidelines(
      octokit,
      "cla-substr-org",
      "cla-substr-repo",
    );
    expect(guidelines!.claRequired).toBeUndefined();
  });

  it("flags CLA when CLA appears as a standalone word", async () => {
    const content = "# Contributing\n\nYou must sign the CLA before we merge.";
    const octokit = {
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: { content: Buffer.from(content).toString("base64") },
        }),
      },
    } as unknown as Octokit;

    const guidelines = await fetchContributionGuidelines(
      octokit,
      "cla-word-org",
      "cla-word-repo",
    );
    expect(guidelines!.claRequired).toBe(true);
  });

  it("flags CLA on the full contributor license agreement phrase", async () => {
    const content =
      "# Contributing\n\nSign our Contributor License Agreement first.";
    const octokit = {
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: { content: Buffer.from(content).toString("base64") },
        }),
      },
    } as unknown as Octokit;

    const guidelines = await fetchContributionGuidelines(
      octokit,
      "cla-phrase-org",
      "cla-phrase-repo",
    );
    expect(guidelines!.claRequired).toBe(true);
  });

  it("returns undefined when no CONTRIBUTING.md found (404)", async () => {
    const err = new Error("Not Found") as Error & { status: number };
    err.status = 404;
    const octokit = {
      repos: {
        getContent: vi.fn().mockRejectedValue(err),
      },
    } as unknown as Octokit;

    const guidelines = await fetchContributionGuidelines(
      octokit,
      "missing-org",
      "missing-repo",
    );
    expect(guidelines).toBeUndefined();
  });

  it("propagates 401 auth errors instead of swallowing", async () => {
    const err = new Error("Unauthorized") as Error & { status: number };
    err.status = 401;
    const octokit = {
      repos: {
        getContent: vi.fn().mockRejectedValue(err),
      },
    } as unknown as Octokit;

    await expect(
      fetchContributionGuidelines(octokit, "auth-org", "auth-repo"),
    ).rejects.toThrow("Unauthorized");
  });

  it("does not cache a miss when every probe failed transiently (audit L8)", async () => {
    const err = new Error("Service Unavailable") as Error & { status: number };
    err.status = 503;
    const getContent = vi.fn().mockRejectedValue(err);
    const octokit = { repos: { getContent } } as unknown as Octokit;

    await expect(
      fetchContributionGuidelines(octokit, "flaky-org", "flaky-repo"),
    ).resolves.toBeUndefined();
    await expect(
      fetchContributionGuidelines(octokit, "flaky-org", "flaky-repo"),
    ).resolves.toBeUndefined();
    // Four paths probed per call; a cached negative would make the second
    // call hit the network zero times.
    expect(getContent).toHaveBeenCalledTimes(8);
  });

  it("propagates 429 rate-limit errors instead of swallowing", async () => {
    const err = new Error("API rate limit exceeded") as Error & {
      status: number;
    };
    err.status = 429;
    const octokit = {
      repos: {
        getContent: vi.fn().mockRejectedValue(err),
      },
    } as unknown as Octokit;

    await expect(
      fetchContributionGuidelines(octokit, "limited-org", "limited-repo"),
    ).rejects.toThrow("rate limit");
  });

  it("propagates 401 even when a different probe path succeeded first", async () => {
    // Path-restricted token: CONTRIBUTING.md returns content, but
    // .github/CONTRIBUTING.md 401s. Auth misconfig must surface, not be hidden.
    const authErr = new Error("Unauthorized") as Error & { status: number };
    authErr.status = 401;
    const content = "# Contributing\n\nUse conventional commits.";
    const octokit = {
      repos: {
        getContent: vi.fn(({ path }: { path: string }) => {
          if (path === "CONTRIBUTING.md") {
            return Promise.resolve({
              data: { content: Buffer.from(content).toString("base64") },
            });
          }
          if (path === ".github/CONTRIBUTING.md") {
            return Promise.reject(authErr);
          }
          const notFound = new Error("Not Found") as Error & {
            status: number;
          };
          notFound.status = 404;
          return Promise.reject(notFound);
        }),
      },
    } as unknown as Octokit;

    await expect(
      fetchContributionGuidelines(octokit, "mixed-org", "mixed-repo"),
    ).rejects.toThrow("Unauthorized");
  });
});

describe("parseContributionGuidelines branches (#162)", () => {
  function octokitWithContent(content: string): Octokit {
    return {
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: { content: Buffer.from(content).toString("base64") },
        }),
      },
    } as unknown as Octokit;
  }

  // repo-health keeps a module-level guideline cache keyed by owner/repo, so
  // each case must use a distinct repo slug or it would read a prior result.
  async function parse(content: string, repo: string) {
    return fetchContributionGuidelines(octokitWithContent(content), "o", repo);
  }

  it.each([
    ["jest", "testFramework", "Jest"],
    ["rspec", "testFramework", "RSpec"],
    ["pytest", "testFramework", "pytest"],
    ["mocha", "testFramework", "Mocha"],
    ["rubocop", "linter", "RuboCop"],
    ["prettier", "formatter", "Prettier"],
  ] as const)("detects %s as %s=%s", async (keyword, field, expected) => {
    const g = await parse(`# Contributing\n\nWe use ${keyword} here.`, keyword);
    expect(g?.[field as keyof typeof g]).toBe(expected);
  });

  it("detects Prettier formatter alongside a linter", async () => {
    const eslintAndPrettier = await parse(
      "# Contributing\n\nRun eslint and prettier before opening a PR.",
      "eslint-and-prettier",
    );
    expect(eslintAndPrettier?.linter).toBe("ESLint");
    expect(eslintAndPrettier?.formatter).toBe("Prettier");

    const rubocopAndPrettier = await parse(
      "# Contributing\n\nRun rubocop and prettier before opening a PR.",
      "rubocop-and-prettier",
    );
    expect(rubocopAndPrettier?.linter).toBe("RuboCop");
    expect(rubocopAndPrettier?.formatter).toBe("Prettier");
  });

  it.each([
    ["Try to see it from the user's perspective.", "perspective"],
    ["No jesting in the issue tracker.", "jesting"],
  ])("finds no test framework in %j (#440)", async (text, repo) => {
    expect((await parse(text, repo))?.testFramework).toBeUndefined();
  });

  it.each([
    ["Config lives in .eslintrc.json", "eslintrc", "linter", "ESLint"],
    ["Run `bundle exec rspec`.", "rspec-code", "testFramework", "RSpec"],
    ["We use ts-jest.", "ts-jest", "testFramework", "Jest"],
  ] as const)("still reads %j", async (text, repo, field, expected) => {
    expect((await parse(text, repo))?.[field]).toBe(expected);
  });

  it.each([
    ["No CLA is required.", undefined],
    ["You do not need to sign a CLA.", undefined],
    ["We don't require a\nContributor License Agreement.", undefined],
    ["A CLA is not required.", undefined],
    ["You must sign the CLA.", true],
    ["We cannot merge without a signed CLA.", true],
    ["No pull request is merged without a CLA.", true],
    ["You do not need to sign the CLA again. ", true],
    ["No CLA is needed for typo fixes.", true],
    ["Sign the CLA first. You do not need to sign a CLA twice.", true],
  ])("reads the CLA rule in %j as %s (#440)", async (text, expected) => {
    const repo = `cla-${text.replace(/\W+/g, "-")}`;
    expect((await parse(text, repo))?.claRequired).toBe(expected);
  });

  it("extracts a quoted non-conventional commit message format", async () => {
    const g = await parse(
      "# Contributing\n\nYour commit message must match `[JIRA-123] summary`.",
      "commit-fmt",
    );
    expect(g?.commitMessageFormat).toBe("[JIRA-123] summary");
  });

  it("leaves parser fields undefined when no keywords are present", async () => {
    const g = await parse(
      "# Contributing\n\nBe nice and open a PR.",
      "no-keywords",
    );
    expect(g?.testFramework).toBeUndefined();
    expect(g?.linter).toBeUndefined();
    expect(g?.formatter).toBeUndefined();
    expect(g?.commitMessageFormat).toBeUndefined();
    expect(g?.claRequired).toBeUndefined();
  });
});

describe("fetchContributionGuidelines in-flight dedup (#124)", () => {
  it("concurrent same-repo callers share one probe round", async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    const getContent = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const octokit = { repos: { getContent } } as unknown as Octokit;

    const a = fetchContributionGuidelines(octokit, "dedup-org", "dedup-repo");
    const b = fetchContributionGuidelines(octokit, "dedup-org", "dedup-repo");
    // Let the probes register, then resolve every pending path
    await new Promise((r) => setImmediate(r));
    for (const resolve of resolvers) {
      resolve({
        data: {
          content: Buffer.from("# Contributing\nUse eslint.").toString(
            "base64",
          ),
        },
      });
    }

    const [ga, gb] = await Promise.all([a, b]);
    expect(getContent).toHaveBeenCalledTimes(4);
    expect(ga!.linter).toBe("ESLint");
    expect(gb!.linter).toBe("ESLint");
  });
});
