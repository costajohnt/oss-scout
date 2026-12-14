import { describe, it, expect, vi } from "vitest";
import type { Octokit } from "@octokit/rest";
import type { HttpCache } from "./http-cache.js";
import {
  evaluateSeedHealth,
  fetchOrgSeedRepos,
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
