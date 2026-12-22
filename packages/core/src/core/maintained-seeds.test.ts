import { afterEach, describe, it, expect, vi } from "vitest";
import type { Octokit } from "@octokit/rest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { HttpCache } from "./http-cache.js";
import type { SearchBudgetTracker } from "./search-budget.js";
import {
  evaluateSeedHealth,
  fetchActivitySeedRepos,
  fetchDependencySeedRepos,
  fetchOrgSeedRepos,
  githubRepoFromNpmRepository,
  githubRepoFromSbomPackage,
  npmNameFromSbomPackage,
  passesSeedHealthGate,
  SBOM_REPORT_ATTEMPTS,
  type SeedPR,
} from "./maintained-seeds.js";

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

const NOW = new Date("2026-12-01T00:00:00Z");
const daysAgo = (d: number, from = NOW) =>
  new Date(from.getTime() - d * 24 * 60 * 60 * 1000).toISOString();

function pr(overrides: Partial<SeedPR> = {}): SeedPR {
  return {
    merged_at: daysAgo(5),
    closed_at: daysAgo(5),
    author_association: "CONTRIBUTOR",
    user: { login: "someone", type: "User" },
    ...overrides,
  };
}

/** A PR merged just now, for code paths that use the real clock. */
const recentPR = (): SeedPR => {
  const at = daysAgo(1, new Date());
  return pr({ merged_at: at, closed_at: at });
};

function memoryCache(): HttpCache {
  const store = new Map<string, unknown>();
  return {
    getEntryIfFresh: (key: string) =>
      store.has(key)
        ? { etag: "", url: key, body: store.get(key), cachedAt: "" }
        : null,
    set: (key: string, _etag: string, body: unknown) => store.set(key, body),
  } as unknown as HttpCache;
}

const httpError = (message: string, status: number) =>
  Object.assign(new Error(message), { status });

describe("evaluateSeedHealth", () => {
  const old = daysAgo(400);

  it("passes a repo with recent external merges", () => {
    expect(evaluateSeedHealth(old, [pr(), pr()], NOW).passes).toBe(true);
  });

  it("drops a freshly created repo", () => {
    expect(evaluateSeedHealth(daysAgo(10), [pr()], NOW).passes).toBe(false);
  });

  it("drops a repo whose only merges are insiders, bots, or stale", () => {
    const prs = [
      pr({ author_association: "OWNER" }),
      pr({ author_association: "MEMBER" }),
      pr({ user: { login: "renovate[bot]", type: "Bot" } }),
      pr({ user: { login: "dependabot[bot]", type: "User" } }),
      pr({ closed_at: daysAgo(120), merged_at: daysAgo(120) }),
    ];
    const verdict = evaluateSeedHealth(old, prs, NOW);
    expect(verdict.passes).toBe(false);
    expect(verdict.reason).toMatch(/no external merges/);
  });

  it("drops a repo that closes most external PRs unmerged", () => {
    const unmerged = Array.from({ length: 9 }, () => pr({ merged_at: null }));
    const verdict = evaluateSeedHealth(old, [pr(), ...unmerged], NOW);
    expect(verdict.passes).toBe(false);
  });

  it("drops a repo with no merge in 30 days as maintainer-inactive", () => {
    const stale = () => pr({ merged_at: daysAgo(40), closed_at: daysAgo(40) });
    const verdict = evaluateSeedHealth(old, [stale(), stale()], NOW);
    expect(verdict.passes).toBe(false);
    expect(verdict.reason).toMatch(/maintainer inactive/);
  });

  it("drops a repo where bot and bounty PRs reach 40% of external PRs", () => {
    const prs = [
      pr(),
      pr(),
      pr({ labels: [{ name: "💎 Bounty" }] }),
      pr({ title: "/claim #12 fix parser", merged_at: null }),
      pr({ user: { login: "copilot-swe-agent[bot]", type: "Bot" } }),
    ];
    const verdict = evaluateSeedHealth(old, prs, NOW);
    expect(verdict.passes).toBe(false);
    expect(verdict.reason).toMatch(/bot\/bounty race: 60%/);
  });

  it("does not count dependency bots as a race", () => {
    const prs = [
      pr(),
      pr(),
      pr({ user: { login: "dependabot[bot]", type: "Bot" } }),
      pr({ user: { login: "renovate[bot]", type: "Bot" } }),
      pr({ user: { login: "pre-commit-ci[bot]", type: "Bot" } }),
    ];
    expect(evaluateSeedHealth(old, prs, NOW).passes).toBe(true);
  });

  it("passes a repo with a bounty share under 40%", () => {
    const prs = [pr(), pr(), pr(), pr({ labels: [{ name: "algora" }] })];
    expect(evaluateSeedHealth(old, prs, NOW).passes).toBe(true);
  });
});

describe("passesSeedHealthGate first response", () => {
  const ago = (d: number) => daysAgo(d, new Date());
  const author = { login: "contrib", type: "User" };
  const prs = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      pr({
        number: i + 1,
        created_at: ago(30),
        merged_at: ago(2),
        // Distinct close times so the most-recent-first sample is stable.
        closed_at: ago(2 + i),
        user: author,
      }),
    );
  const reply = (login: string, daysAfterOpen: number, type = "User") => ({
    user: { login, type },
    created_at: ago(30 - daysAfterOpen),
    submitted_at: ago(30 - daysAfterOpen),
  });

  function mockOctokit(
    closed: SeedPR[],
    reviews: unknown[] | Error,
    comments: unknown[] = [],
  ) {
    const list = vi.fn().mockResolvedValue({ data: closed });
    const listReviews = vi.fn(async () => {
      if (reviews instanceof Error) throw reviews;
      return { data: reviews };
    });
    const listComments = vi.fn().mockResolvedValue({ data: comments });
    const octokit = {
      pulls: { list, listReviews },
      issues: { listComments },
    } as unknown as Octokit;
    return { octokit, list, listReviews, listComments };
  }
  const gate = (octokit: Octokit) =>
    passesSeedHealthGate(octokit, "o/r", ago(400), memoryCache());

  it("passes when the first human non-author response is fast, ignoring author and bot replies", async () => {
    const { octokit, listReviews, listComments } = mockOctokit(
      prs(7),
      [reply("maintainer", 3)],
      [reply("contrib", 0.1), reply("ci[bot]", 0.2, "Bot")],
    );
    expect(await gate(octokit)).toBe(true);
    expect(listReviews).toHaveBeenCalledTimes(5);
    expect(listComments).toHaveBeenCalledWith(
      expect.objectContaining({ issue_number: 1, per_page: 30 }),
    );
  });

  it("drops a repo whose median first response exceeds 14 days", async () => {
    const { octokit } = mockOctokit(prs(3), [reply("maintainer", 20)]);
    expect(await gate(octokit)).toBe(false);
  });

  it("counts a silent merge as the first response", async () => {
    const fast = prs(3).map((p) => ({ ...p, merged_at: ago(27) }));
    const { octokit } = mockOctokit(fast, []);
    expect(await gate(octokit)).toBe(true);
  });

  it("counts PRs with no response as exceeding the limit", async () => {
    const { octokit } = mockOctokit(prs(3), [], [reply("contrib", 1)]);
    expect(await gate(octokit)).toBe(false);
  });

  it("makes no extra calls when the cheap checks fail", async () => {
    const stale = prs(3).map((p) => ({
      ...p,
      merged_at: ago(40),
      closed_at: ago(40),
    }));
    const { octokit, listReviews, listComments } = mockOctokit(stale, []);
    expect(await gate(octokit)).toBe(false);
    expect(listReviews).not.toHaveBeenCalled();
    expect(listComments).not.toHaveBeenCalled();
  });

  it("skips the signal on a failed check, without caching the pass (#415)", async () => {
    for (const status of [404, 502]) {
      const { octokit, list } = mockOctokit(
        prs(3),
        httpError("no luck", status),
      );
      const cache = memoryCache();
      const run = () => passesSeedHealthGate(octokit, "o/r", ago(400), cache);
      expect(await run()).toBe(true);
      expect(await run()).toBe(true);
      expect(list).toHaveBeenCalledTimes(2);
    }
  });

  it("propagates auth errors and rate limits", async () => {
    for (const [message, status] of [
      ["Bad credentials", 401],
      ["API rate limit exceeded", 429],
    ] as const) {
      const { octokit } = mockOctokit(prs(3), httpError(message, status));
      await expect(gate(octokit)).rejects.toThrow(message);
    }
  });
});

describe("passesSeedHealthGate", () => {
  it("keeps the verdict for 7 days across the daily eviction (#415)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-seeds-"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const cache = new HttpCache(dir);
      const list = vi.fn().mockResolvedValue({ data: [recentPR()] });
      const octokit = { pulls: { list } } as unknown as Octokit;
      const run = async (days: number) => {
        vi.setSystemTime(Date.now() + days * 24 * 60 * 60 * 1000);
        cache.evictStale();
        await passesSeedHealthGate(octokit, "o/r", daysAgo(400), cache);
      };
      await run(0);
      await run(3);
      await run(3);
      expect(list).toHaveBeenCalledTimes(1);
      await run(2);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caches the verdict so the PR list is read once", async () => {
    const list = vi.fn().mockResolvedValue({ data: [recentPR()] });
    const octokit = { pulls: { list } } as unknown as Octokit;
    const cache = memoryCache();
    const created = daysAgo(400);

    const first = await passesSeedHealthGate(octokit, "o/r", created, cache);
    const second = await passesSeedHealthGate(octokit, "o/r", created, cache);

    expect([first, second]).toEqual([true, true]);
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("fetchOrgSeedRepos", () => {
  const repo = (full_name: string, extra: Record<string, unknown> = {}) => ({
    full_name,
    archived: false,
    fork: false,
    stargazers_count: 500,
    created_at: "2020-01-01T00:00:00Z",
    ...extra,
  });

  it("keeps healthy org repos and skips excluded, archived, forks, low stars, dead repos and non-org owners", async () => {
    const listForOrg = vi.fn(async ({ org }: { org: string }) => {
      if (org === "someuser") throw httpError("Not Found", 404);
      return {
        data: [
          repo("acme/known"),
          repo("acme/old", { archived: true }),
          repo("acme/fork", { fork: true }),
          repo("acme/tiny", { stargazers_count: 1 }),
          repo("acme/dead"),
          repo("acme/good"),
        ],
      };
    });
    const list = vi.fn(async ({ repo: name }: { repo: string }) => ({
      data: name === "dead" ? [] : [recentPR()],
    }));
    const octokit = {
      repos: { listForOrg },
      pulls: { list },
    } as unknown as Octokit;

    const { repos: seeds } = await fetchOrgSeedRepos(
      octokit,
      ["acme/known", "acme/other", "someuser/thing"],
      new Set(["acme/known"]),
      50,
      0,
      memoryCache(),
    );

    expect(seeds).toEqual(["acme/good"]);
    expect(listForOrg).toHaveBeenCalledTimes(2);
  });

  it("reads the next window of orgs each run and reports a rate limit (#414)", async () => {
    const listForOrg = vi.fn(async (_: { org: string }) => ({ data: [] }));
    const octokit = { repos: { listForOrg } } as unknown as Octokit;
    const merged = Array.from({ length: 7 }, (_, i) => `org${i}/repo`);
    const run = (offset: number) =>
      fetchOrgSeedRepos(octokit, merged, new Set(), 0, offset, memoryCache());

    await run(0);
    expect((await run(1)).rateLimitHit).toBe(false);
    expect(new Set(listForOrg.mock.calls.map(([a]) => a.org)).size).toBe(7);

    listForOrg.mockRejectedValue(httpError("API rate limit exceeded", 429));
    expect(await run(0)).toEqual({ repos: [], rateLimitHit: true });
  });

  it("propagates auth errors", async () => {
    const authError = httpError("Bad credentials", 401);
    const listForOrg = vi.fn().mockRejectedValue(authError);
    const octokit = { repos: { listForOrg } } as unknown as Octokit;

    await expect(
      fetchOrgSeedRepos(octokit, ["acme/x"], new Set(), 0, 0, memoryCache()),
    ).rejects.toThrow("Bad credentials");
  });
});

describe("githubRepoFromSbomPackage", () => {
  it("maps github download locations and pkg:github purls only", () => {
    expect(
      githubRepoFromSbomPackage({
        downloadLocation: "git+https://github.com/acme/lib.git",
      }),
    ).toBe("acme/lib");
    expect(
      githubRepoFromSbomPackage({
        downloadLocation: "NOASSERTION",
        externalRefs: [
          {
            referenceType: "purl",
            referenceLocator: "pkg:github/actions/checkout@v4",
          },
        ],
      }),
    ).toBe("actions/checkout");
    expect(
      githubRepoFromSbomPackage({
        downloadLocation: "NOASSERTION",
        externalRefs: [
          { referenceType: "purl", referenceLocator: "pkg:npm/lodash@4" },
        ],
      }),
    ).toBeNull();
  });
});

describe("fetchDependencySeedRepos", () => {
  // Bare SPDX document, as fetch-report returns it (not wrapped in `sbom`).
  const sbom = (...urls: string[]) => ({
    packages: urls.map((downloadLocation) => ({ downloadLocation })),
  });
  const notReady = { status: 202 };
  const noWait = async () => {};
  const repoData = (
    full_name: string,
    extra: Record<string, unknown> = {},
  ) => ({
    data: {
      full_name,
      archived: false,
      fork: false,
      private: false,
      stargazers_count: 500,
      created_at: "2020-01-01T00:00:00Z",
      ...extra,
    },
  });

  /**
   * `sboms` maps a repo to an Error thrown by generate-report, a bare SPDX
   * document, or an array of fetch-report answers consumed in order
   * (`notReady`, an Error, or the document; the last one repeats).
   */
  function mockOctokit(sboms: Record<string, unknown>) {
    const listForAuthenticatedUser = vi.fn(async () => ({
      data: [
        { full_name: "me/app", archived: false },
        { full_name: "me/cli", archived: false },
        { full_name: "me/gone", archived: false },
      ],
    }));
    const polls: Record<string, number> = {};
    const request = vi.fn(
      async (route: string, params?: { owner: string; repo: string }) => {
        if (route.endsWith("/dependency-graph/sbom/generate-report")) {
          const name = `${params!.owner}/${params!.repo}`;
          const r = sboms[name];
          if (r instanceof Error) throw r;
          return {
            status: 201,
            data: {
              sbom_url: `https://api.github.com/repos/${name}/dependency-graph/sbom/fetch-report/abc`,
            },
          };
        }
        const name = route.match(
          /repos\/([^/]+\/[^/]+)\/dependency-graph/,
        )![1]!;
        const r = sboms[name];
        const answers = Array.isArray(r) ? r : [r];
        const i = Math.min(polls[name] ?? 0, answers.length - 1);
        polls[name] = (polls[name] ?? 0) + 1;
        const a = answers[i];
        if (a instanceof Error) throw a;
        if (a === notReady) return { status: 202, data: {} };
        // The real endpoint answers text/plain, which Octokit leaves unparsed.
        return { status: 200, data: JSON.stringify(a) };
      },
    );
    const get = vi.fn(
      async ({ owner, repo }: { owner: string; repo: string }) =>
        repoData(
          `${owner}/${repo}`,
          repo === "tiny" ? { stargazers_count: 1 } : {},
        ),
    );
    const list = vi.fn(async ({ repo }: { repo: string }) => ({
      data: repo === "dead" ? [] : [recentPR()],
    }));
    const octokit = {
      request,
      repos: { listForAuthenticatedUser, get },
      pulls: { list },
    } as unknown as Octokit;
    return { octokit, request, get };
  }

  it("keeps healthy dependency repos, deduped against exclusions and own repos", async () => {
    const { octokit, get } = mockOctokit({
      "me/app": sbom(
        "https://github.com/dep/good",
        "https://github.com/dep/known",
        "https://github.com/me/cli",
        "NOASSERTION",
      ),
      "me/cli": sbom(
        "https://github.com/Dep/Good",
        "https://github.com/dep/tiny",
        "https://github.com/dep/dead",
      ),
      "me/gone": httpError("Not Found", 404),
    });

    const { repos: seeds } = await fetchDependencySeedRepos(
      octokit,
      new Set(["dep/known"]),
      50,
      memoryCache(),
    );

    expect(seeds).toEqual(["dep/good"]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("caches SBOM reads, including a missing dependency graph", async () => {
    const { octokit, request } = mockOctokit({
      "me/app": sbom("https://github.com/dep/good"),
      "me/cli": httpError("Forbidden", 403),
      "me/gone": httpError("Not Found", 404),
    });
    const cache = memoryCache();

    await fetchDependencySeedRepos(octokit, new Set(), 0, cache);
    await fetchDependencySeedRepos(octokit, new Set(), 0, cache);

    // generate-report + fetch-report for me/app, generate-report for the others.
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls.map(([route]) => route)).not.toContain(
      "GET /repos/{owner}/{repo}/dependency-graph/sbom",
    );
  });

  it("reads the bare SPDX document from the generated report URL", async () => {
    const { octokit, request } = mockOctokit({
      "me/app": sbom("https://github.com/dep/good"),
      "me/cli": httpError("Not Found", 404),
      "me/gone": httpError("Not Found", 404),
    });

    await expect(
      fetchDependencySeedRepos(octokit, new Set(), 0, memoryCache(), noWait),
    ).resolves.toMatchObject({ repos: ["dep/good"] });
    expect(request).toHaveBeenCalledWith(
      "GET https://api.github.com/repos/me/app/dependency-graph/sbom/fetch-report/abc",
    );
  });

  it("retries a report that is not ready yet, then reads it", async () => {
    const wait = vi.fn(async () => {});
    const { octokit } = mockOctokit({
      "me/app": [
        notReady,
        httpError("Not Found", 404),
        sbom("https://github.com/dep/good"),
      ],
      "me/cli": httpError("Not Found", 404),
      "me/gone": httpError("Not Found", 404),
    });

    await expect(
      fetchDependencySeedRepos(octokit, new Set(), 0, memoryCache(), wait),
    ).resolves.toMatchObject({ repos: ["dep/good"] });
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it("keeps the URL of a report that is not ready for the next run (#415)", async () => {
    const wait = vi.fn(async () => {});
    const sboms: Record<string, unknown> = {
      "me/app": [notReady],
      "me/cli": httpError("Not Found", 404),
      "me/gone": httpError("Not Found", 404),
    };
    const { octokit, request } = mockOctokit(sboms);
    const cache = memoryCache();

    await expect(
      fetchDependencySeedRepos(octokit, new Set(), 0, cache, wait),
    ).resolves.toMatchObject({ repos: [] });
    expect(wait).toHaveBeenCalledTimes(SBOM_REPORT_ATTEMPTS - 1);

    // The next run picks up the report instead of requesting a new one.
    sboms["me/app"] = sbom("https://github.com/dep/good");
    request.mockClear();
    await expect(
      fetchDependencySeedRepos(octokit, new Set(), 0, cache, wait),
    ).resolves.toMatchObject({ repos: ["dep/good"] });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toContain("/fetch-report/abc");
  });

  it("requests a new report once a pending one is old or gone (#415)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-seeds-"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const sboms: Record<string, unknown> = {
        "me/app": [notReady],
        "me/cli": httpError("Not Found", 404),
        "me/gone": httpError("Not Found", 404),
      };
      const { octokit, request } = mockOctokit(sboms);
      const cache = new HttpCache(dir);
      const run = async () => {
        request.mockClear();
        await fetchDependencySeedRepos(octokit, new Set(), 0, cache, noWait);
        return request.mock.calls.filter(([route]) =>
          route.endsWith("generate-report"),
        ).length;
      };
      expect(await run()).toBe(3);
      expect(await run()).toBe(0); // still generating
      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      cache.evictStale();
      expect(await run()).toBe(1); // polled once more, then replaced
      expect(request.mock.calls[0]![0]).toContain("/fetch-report/abc");
      sboms["me/app"] = httpError("Gone", 410);
      await expect(run()).resolves.toBe(1);
    } finally {
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not take a 403 on the report download for a disabled graph (#415)", async () => {
    const sboms: Record<string, unknown> = {
      "me/app": [httpError("Forbidden", 403)],
      "me/cli": httpError("Not Found", 404),
      "me/gone": httpError("Not Found", 404),
    };
    const { octokit } = mockOctokit(sboms);
    const cache = memoryCache();
    const run = () =>
      fetchDependencySeedRepos(octokit, new Set(), 0, cache, noWait);
    expect((await run()).repos).toEqual([]);
    sboms["me/app"] = sbom("https://github.com/dep/good");
    expect((await run()).repos).toEqual(["dep/good"]);
  });

  it("returns nothing on a rate limit and propagates auth errors", async () => {
    const limited = mockOctokit({
      "me/app": httpError("API rate limit exceeded", 429),
    });
    await expect(
      fetchDependencySeedRepos(limited.octokit, new Set(), 0, memoryCache()),
    ).resolves.toMatchObject({ repos: [] });

    const authError = httpError("Bad credentials", 401);
    const octokit = {
      repos: { listForAuthenticatedUser: vi.fn().mockRejectedValue(authError) },
    } as unknown as Octokit;
    await expect(
      fetchDependencySeedRepos(octokit, new Set(), 0, memoryCache()),
    ).rejects.toThrow("Bad credentials");
  });

  describe("npm dependencies", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const purlSbom = (...purls: string[]) => ({
      packages: purls.map((referenceLocator) => ({
        downloadLocation: "NOASSERTION",
        externalRefs: [{ referenceType: "purl", referenceLocator }],
      })),
    });
    const registry: Record<string, unknown> = {
      "https://registry.npmjs.org/@scope%2fpkg/latest": {
        repository: { url: "git+https://github.com/scope/pkg.git" },
      },
      "https://registry.npmjs.org/lodash/latest": {
        repository: "git://github.com/lodash/lodash.git",
      },
      "https://registry.npmjs.org/gl/latest": {
        repository: { url: "https://gitlab.com/gl/gl.git" },
      },
      "https://registry.npmjs.org/own/latest": {
        repository: "git@github.com:me/cli.git",
      },
    };
    function stubRegistry() {
      const fetchMock = vi.fn(async (url: string) => {
        const body = registry[url];
        return {
          ok: body !== undefined,
          status: body === undefined ? 404 : 200,
          json: async () => body,
        };
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }
    const sboms = {
      "me/app": purlSbom(
        "pkg:github/me/app",
        "pkg:githubactions/actions/checkout@4",
        "pkg:npm/%40scope/pkg@1.2.3",
        "pkg:npm/lodash@4.17.21",
        "pkg:npm/gl@1.0.0",
        "pkg:npm/missing@1.0.0",
        "pkg:npm/own@1.0.0",
      ),
      "me/cli": httpError("Not Found", 404),
      "me/gone": httpError("Not Found", 404),
    };

    it("resolves npm purls through the registry, skipping self, actions, non-GitHub repos and 404s", async () => {
      const fetchMock = stubRegistry();
      const { octokit, get } = mockOctokit(sboms);

      const { repos: seeds } = await fetchDependencySeedRepos(
        octokit,
        new Set(),
        0,
        memoryCache(),
      );

      expect(seeds).toEqual(["scope/pkg", "lodash/lodash"]);
      expect(get).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "https://registry.npmjs.org/@scope%2fpkg/latest",
        "https://registry.npmjs.org/lodash/latest",
        "https://registry.npmjs.org/gl/latest",
        "https://registry.npmjs.org/missing/latest",
        "https://registry.npmjs.org/own/latest",
      ]);
    });

    it("caches registry answers, misses included", async () => {
      const fetchMock = stubRegistry();
      const { octokit } = mockOctokit(sboms);
      const cache = memoryCache();

      await fetchDependencySeedRepos(octokit, new Set(), 0, cache);
      await fetchDependencySeedRepos(octokit, new Set(), 0, cache);

      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it("degrades quietly when the registry is unreachable", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("ECONNRESET")),
      );
      const { octokit } = mockOctokit(sboms);

      await expect(
        fetchDependencySeedRepos(octokit, new Set(), 0, memoryCache()),
      ).resolves.toMatchObject({ repos: [] });
    });
  });
});

describe("fetchActivitySeedRepos", () => {
  const item = (full_name: string, extra: Record<string, unknown> = {}) => ({
    full_name,
    archived: false,
    fork: false,
    private: false,
    created_at: "2020-01-01T00:00:00Z",
    ...extra,
  });
  const tracker = (affordable = true) =>
    ({
      canAfford: vi.fn(() => affordable),
      waitForBudget: vi.fn(async () => {}),
      recordCall: vi.fn(),
    }) as unknown as SearchBudgetTracker & {
      recordCall: ReturnType<typeof vi.fn>;
    };

  function mockOctokit(byLang: Record<string, unknown>) {
    const search = vi.fn(async ({ q }: { q: string }) => {
      const lang = q.match(/language:"([^"]+)"/)![1]!;
      const r = byLang[lang];
      if (r instanceof Error) throw r;
      return { data: { items: r ?? [] } };
    });
    const list = vi.fn(async ({ repo }: { repo: string }) => ({
      data: repo === "dead" ? [] : [recentPR()],
    }));
    const octokit = {
      search: { repos: search },
      pulls: { list },
    } as unknown as Octokit;
    return { octokit, search };
  }

  it("keeps healthy active repos per language, capped and deduped", async () => {
    const { octokit, search } = mockOctokit({
      typescript: [
        item("ts/known"),
        item("ts/dead"),
        item("ts/a"),
        item("ts/b"),
        item("ts/c"),
        item("ts/d"),
      ],
      go: [item("TS/A"), item("go/x"), item("go/fork", { fork: true })],
    });
    const t = tracker();

    const { repos: seeds } = await fetchActivitySeedRepos(
      octokit,
      ["TypeScript", "any", "Go"],
      new Set(["ts/known"]),
      50,
      t,
      memoryCache(),
    );

    expect(seeds).toEqual(["ts/a", "ts/b", "ts/c", "go/x"]);
    expect(search).toHaveBeenCalledTimes(2);
    expect(t.recordCall).toHaveBeenCalledTimes(2);
    const q = search.mock.calls[0]![0] as { q: string; sort: string };
    expect(q.q).toMatch(/stars:>=50 pushed:>=\d{4}-\d{2}-\d{2}/);
    expect(q.q).toMatch(/archived:false fork:false/);
    expect(q.sort).toBe("updated");
  });

  it("caches the per-language search", async () => {
    const { octokit, search } = mockOctokit({ rust: [item("rs/a")] });
    const cache = memoryCache();

    await fetchActivitySeedRepos(
      octokit,
      ["rust"],
      new Set(),
      0,
      tracker(),
      cache,
    );
    const again = await fetchActivitySeedRepos(
      octokit,
      ["rust"],
      new Set(),
      0,
      tracker(),
      cache,
    );

    expect(again.repos).toEqual(["rs/a"]);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("skips quietly when the budget is spent or the search is rate limited, and propagates auth errors", async () => {
    const { octokit, search } = mockOctokit({ rust: [item("rs/a")] });
    await expect(
      fetchActivitySeedRepos(
        octokit,
        ["rust"],
        new Set(),
        0,
        tracker(false),
        memoryCache(),
      ),
    ).resolves.toMatchObject({ repos: [] });
    expect(search).not.toHaveBeenCalled();

    const limited = mockOctokit({
      rust: httpError("API rate limit exceeded", 429),
      go: [item("go/x")],
    });
    await expect(
      fetchActivitySeedRepos(
        limited.octokit,
        ["rust", "go"],
        new Set(),
        0,
        tracker(),
        memoryCache(),
      ),
    ).resolves.toMatchObject({ repos: [] });
    expect(limited.search).toHaveBeenCalledTimes(1);

    const auth = mockOctokit({ rust: httpError("Bad credentials", 401) });
    await expect(
      fetchActivitySeedRepos(
        auth.octokit,
        ["rust"],
        new Set(),
        0,
        tracker(),
        memoryCache(),
      ),
    ).rejects.toThrow("Bad credentials");
  });
});

describe("npmNameFromSbomPackage", () => {
  const pkg = (referenceLocator: string) => ({
    externalRefs: [{ referenceType: "purl", referenceLocator }],
  });

  it("decodes scopes and drops versions", () => {
    expect(npmNameFromSbomPackage(pkg("pkg:npm/%40types/node@20.1.0"))).toBe(
      "@types/node",
    );
    expect(npmNameFromSbomPackage(pkg("pkg:npm/commander@12.0.0"))).toBe(
      "commander",
    );
    expect(npmNameFromSbomPackage(pkg("pkg:npm/zod"))).toBe("zod");
  });

  it("ignores non-npm purls, including GitHub Actions", () => {
    expect(
      npmNameFromSbomPackage(pkg("pkg:githubactions/actions/checkout@4")),
    ).toBeNull();
    expect(npmNameFromSbomPackage(pkg("pkg:github/acme/lib"))).toBeNull();
  });
});

describe("githubRepoFromNpmRepository", () => {
  it("normalises GitHub URL forms and rejects other hosts", () => {
    expect(
      githubRepoFromNpmRepository({ url: "git+https://github.com/a/b.git" }),
    ).toBe("a/b");
    expect(githubRepoFromNpmRepository("git://github.com/a/b.git")).toBe("a/b");
    expect(
      githubRepoFromNpmRepository("git+ssh://git@github.com/a/b.git"),
    ).toBe("a/b");
    expect(githubRepoFromNpmRepository("git@github.com:a/b.git")).toBe("a/b");
    expect(githubRepoFromNpmRepository("github:a/b")).toBe("a/b");
    expect(githubRepoFromNpmRepository("a/b")).toBe("a/b");
    expect(
      githubRepoFromNpmRepository({ url: "https://gitlab.com/a/b.git" }),
    ).toBeNull();
    expect(githubRepoFromNpmRepository(undefined)).toBeNull();
  });
});
