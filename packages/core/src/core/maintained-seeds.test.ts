import { afterEach, describe, it, expect, vi } from "vitest";
import type { Octokit } from "@octokit/rest";
import type { HttpCache } from "./http-cache.js";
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

  it("skips the signal on a 404 or rate limit instead of dropping", async () => {
    for (const err of [
      httpError("Not Found", 404),
      httpError("API rate limit exceeded", 429),
    ]) {
      const { octokit } = mockOctokit(prs(3), err);
      expect(await gate(octokit)).toBe(true);
    }
  });

  it("propagates auth errors", async () => {
    const { octokit } = mockOctokit(prs(3), httpError("Bad credentials", 401));
    await expect(gate(octokit)).rejects.toThrow("Bad credentials");
  });
});

describe("passesSeedHealthGate", () => {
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

    const seeds = await fetchOrgSeedRepos(
      octokit,
      ["acme/known", "acme/other", "someuser/thing"],
      new Set(["acme/known"]),
      50,
      memoryCache(),
    );

    expect(seeds).toEqual(["acme/good"]);
    expect(listForOrg).toHaveBeenCalledTimes(2);
  });

  it("propagates auth errors", async () => {
    const authError = httpError("Bad credentials", 401);
    const listForOrg = vi.fn().mockRejectedValue(authError);
    const octokit = { repos: { listForOrg } } as unknown as Octokit;

    await expect(
      fetchOrgSeedRepos(octokit, ["acme/x"], new Set(), 0, memoryCache()),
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
  const sbom = (...urls: string[]) => ({
    data: {
      sbom: {
        packages: urls.map((downloadLocation) => ({ downloadLocation })),
      },
    },
  });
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

  function mockOctokit(sboms: Record<string, unknown>) {
    const listForAuthenticatedUser = vi.fn(async () => ({
      data: [
        { full_name: "me/app", archived: false },
        { full_name: "me/cli", archived: false },
        { full_name: "me/gone", archived: false },
      ],
    }));
    // Route-aware mock: handles the async SBOM endpoints.
    // POST initiates generation; GET/{sbom_id} polls for completion.
    const request = vi.fn(
      async (
        route: string,
        params: { owner: string; repo: string; sbom_id?: string },
      ) => {
        const { owner, repo } = params;
        const r = sboms[`${owner}/${repo}`];
        if (r instanceof Error) throw r;
        if (route === "POST /repos/{owner}/{repo}/dependency-graph/sboms") {
          return { data: { id: `sbom-${owner}-${repo}` } };
        }
        // GET poll: unwrap the packages from the old-format sbom response.
        const sbomBody = (
          r as { data?: Record<string, unknown> } | null | undefined
        )?.data;
        return {
          data: {
            status: "completed",
            ...(sbomBody ?? { sbom: { packages: [] } }),
          },
        };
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

  it("regression #401: requests SBOM asynchronously with POST then polls GET/{sbom_id}, not the deprecated synchronous GET", async () => {
    const packages = [{ downloadLocation: "https://github.com/dep/lib" }];
    const request = vi.fn(
      async (route: string, params: Record<string, string>) => {
        if (route === "POST /repos/{owner}/{repo}/dependency-graph/sboms") {
          return { data: { id: "sbom-99" } };
        }
        if (
          route === "GET /repos/{owner}/{repo}/dependency-graph/sboms/{sbom_id}"
        ) {
          expect(params.sbom_id).toBe("sbom-99");
          return { data: { status: "completed", sbom: { packages } } };
        }
        // Any other route (including old sync endpoint) is unexpected.
        throw Object.assign(new Error(`unexpected route: ${route}`), {
          status: 404,
        });
      },
    );
    const octokit = {
      request,
      repos: {
        listForAuthenticatedUser: vi.fn().mockResolvedValue({
          data: [{ full_name: "me/proj", archived: false }],
        }),
        get: vi.fn(async ({ owner, repo }: { owner: string; repo: string }) =>
          repoData(`${owner}/${repo}`),
        ),
      },
      pulls: { list: vi.fn().mockResolvedValue({ data: [recentPR()] }) },
    } as unknown as Octokit;

    await fetchDependencySeedRepos(octokit, new Set(), 0, memoryCache());

    const routes = request.mock.calls.map(([r]) => r as string);
    expect(routes).toContain(
      "POST /repos/{owner}/{repo}/dependency-graph/sboms",
    );
    expect(routes).toContain(
      "GET /repos/{owner}/{repo}/dependency-graph/sboms/{sbom_id}",
    );
    expect(routes).not.toContain(
      "GET /repos/{owner}/{repo}/dependency-graph/sbom",
    );
  });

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

    const seeds = await fetchDependencySeedRepos(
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

    // me/app: POST + GET poll = 2; me/cli (403): POST throws = 1; me/gone (404): POST throws = 1.
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("returns nothing on a rate limit and propagates auth errors", async () => {
    const limited = mockOctokit({
      "me/app": httpError("API rate limit exceeded", 429),
    });
    await expect(
      fetchDependencySeedRepos(limited.octokit, new Set(), 0, memoryCache()),
    ).resolves.toEqual([]);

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
      data: {
        sbom: {
          packages: purls.map((referenceLocator) => ({
            downloadLocation: "NOASSERTION",
            externalRefs: [{ referenceType: "purl", referenceLocator }],
          })),
        },
      },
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

      const seeds = await fetchDependencySeedRepos(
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
      ).resolves.toEqual([]);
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

    const seeds = await fetchActivitySeedRepos(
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

    expect(again).toEqual(["rs/a"]);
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
    ).resolves.toEqual([]);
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
    ).resolves.toEqual([]);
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
