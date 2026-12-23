/**
 * E2E test — exercises the real OssScout search pipeline end-to-end.
 *
 * Only the Octokit boundary is mocked (canned search / timeline / repo / content
 * responses). Discovery, phase gating, filtering, vetting, scoring, and
 * persistence all run for real, so this catches cross-phase regressions that a
 * test mocking the whole IssueDiscovery engine cannot (#161).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

let tmpDir: string;

// Mock only the Octokit boundary. getOctokit is shared by discovery, the
// budget pre-flight (checkRateLimit), and vetting, so one fake octokit drives
// the whole pipeline. checkRateLimit stays real (it calls the mocked
// getOctokit internally).
const { fakeOctokit } = vi.hoisted(() => {
  // Recent so the issue survives buildIssueFilter's maxIssueAgeDays (90) gate
  // and the repo reads as active. created_at can stay old.
  const recentIso = new Date(
    Date.now() - 3 * 24 * 60 * 60 * 1000,
  ).toISOString();
  const issueItem = {
    id: 101,
    html_url: "https://github.com/test-org/test-repo/issues/7",
    number: 7,
    title: "Add dark mode support to the settings panel",
    body: "We should add a dark mode toggle. Steps: 1) add a theme context, 2) wire the toggle, 3) persist the choice.",
    labels: [{ name: "good first issue" }, { name: "enhancement" }],
    created_at: "2025-01-01T00:00:00Z",
    updated_at: recentIso,
    state: "open",
    user: { login: "maintainer" },
    repository_url: "https://api.github.com/repos/test-org/test-repo",
  };

  const fakeOctokit = {
    rateLimit: {
      get: vi.fn().mockResolvedValue({
        data: {
          resources: {
            // reset is read via new Date(reset * 1000); use a far-future epoch.
            search: { remaining: 5000, limit: 5000, reset: 4102444800 },
            core: { remaining: 5000, limit: 5000, reset: 4102444800 },
          },
        },
      }),
    },
    search: {
      issuesAndPullRequests: vi.fn(async ({ q }: { q: string }) => {
        // The user's merged-PR affinity check searches for is:pr is:merged.
        if (typeof q === "string" && q.includes("is:pr")) {
          return { data: { total_count: 0, items: [] } };
        }
        // Issue discovery broad phases now go through GraphQL (see `graphql`
        // below), so a REST is:issue search here would be a regression.
        return { data: { total_count: 1, items: [issueItem] } };
      }),
    },
    // GraphQL boundary. Routes by operation-name substring so every
    // GraphQL shape the pipeline issues answers correctly:
    //   - warmRepoIssues      → merged-phase listing of warm repos (Phase 0)
    //   - searchIssuesBroad   → broad issue search (Phase 2 / Phase 3 fallback)
    //   - batchMergedPRCounts → merged-PR affinity prefetch
    //   - repoMergeStats      → project-health merge stats
    //   - batchIssueCores     → per-issue core prefetch used by the vetter
    graphql: vi.fn(
      async (query: string, variables: Record<string, unknown>) => {
        if (typeof query === "string" && query.includes("warmRepoIssues")) {
          // One open, unassigned, PR-less issue in the canned repo; any other
          // warm repo resolves with no issues.
          const res: Record<string, unknown> = {};
          for (const key of Object.keys(variables ?? {})) {
            const m = key.match(/^o(\d+)$/);
            if (!m) continue;
            const repo = `${variables[`o${m[1]}`]}/${variables[`n${m[1]}`]}`;
            res[`r${m[1]}`] = {
              nameWithOwner: repo,
              isArchived: false,
              issues: {
                nodes:
                  repo === "test-org/test-repo"
                    ? [
                        {
                          url: issueItem.html_url,
                          title: issueItem.title,
                          createdAt: issueItem.created_at,
                          updatedAt: issueItem.updated_at,
                          authorAssociation: "MEMBER",
                          viewerDidAuthor: false,
                          assignees: { totalCount: 0 },
                          comments: { totalCount: 0 },
                          labels: { nodes: issueItem.labels },
                          closedByPullRequestsReferences: { totalCount: 0 },
                        },
                      ]
                    : [],
              },
            };
          }
          return res;
        }
        if (typeof query === "string" && query.includes("searchIssuesBroad")) {
          return {
            search: {
              issueCount: 1,
              nodes: [
                {
                  url: issueItem.html_url,
                  title: issueItem.title,
                  updatedAt: issueItem.updated_at,
                  labels: { nodes: issueItem.labels },
                  repository: { nameWithOwner: "test-org/test-repo" },
                },
              ],
            },
          };
        }
        if (
          typeof query === "string" &&
          query.includes("batchMergedPRCounts")
        ) {
          // Identity gate needs viewer.login === configured username ("tester").
          const res: Record<string, unknown> = { viewer: { login: "tester" } };
          for (const key of Object.keys(variables ?? {})) {
            const m = key.match(/^q(\d+)$/);
            if (m) res[`r${m[1]}`] = { issueCount: 0 };
          }
          return res;
        }
        if (typeof query === "string" && query.includes("linkedPRs")) {
          return {
            repository: {
              issue: {
                closedByPullRequestsReferences: { nodes: [] },
                timelineItems: { nodes: [] },
              },
            },
          };
        }
        if (typeof query === "string" && query.includes("contributingGuide")) {
          return { repository: { contributingGuidelines: null } };
        }
        if (typeof query === "string" && query.includes("repoMergeStats")) {
          return {
            merged: { issueCount: 8 },
            closedUnmerged: { issueCount: 2 },
          };
        }
        if (typeof query === "string" && query.includes("batchIssueCores")) {
          const res: Record<string, unknown> = {};
          for (const key of Object.keys(variables ?? {})) {
            const m = key.match(/^num(\d+)$/);
            if (m) {
              res[`i${m[1]}`] = {
                issue: {
                  databaseId: 101,
                  title: issueItem.title,
                  body: issueItem.body,
                  state: "OPEN",
                  labels: { nodes: issueItem.labels },
                  comments: { totalCount: 0 },
                  createdAt: issueItem.created_at,
                  updatedAt: issueItem.updated_at,
                },
              };
            }
          }
          return res;
        }
        return {};
      },
    ),
    issues: {
      // vetIssue re-fetches the full issue by URL.
      get: vi.fn().mockResolvedValue({
        data: {
          id: 101,
          number: 7,
          title: "Add dark mode support to the settings panel",
          body: "We should add a dark mode toggle. Steps: 1) add a theme context, 2) wire the toggle, 3) persist the choice.",
          state: "open",
          labels: [{ name: "good first issue" }, { name: "enhancement" }],
          created_at: "2025-01-01T00:00:00Z",
          updated_at: recentIso,
          user: { login: "maintainer" },
          html_url: "https://github.com/test-org/test-repo/issues/7",
        },
      }),
      listComments: vi.fn().mockResolvedValue({ data: [] }),
      listForRepo: vi.fn().mockResolvedValue({ data: [] }),
    },
    repos: {
      get: vi.fn().mockResolvedValue({
        data: {
          pushed_at: recentIso,
          stargazers_count: 500,
          forks_count: 40,
          open_issues_count: 12,
          owner: { login: "test-org" },
          name: "test-repo",
        },
      }),
      listCommits: vi.fn().mockResolvedValue({
        data: [{ commit: { author: { date: recentIso } } }],
      }),
      // No CONTRIBUTING / CODE_OF_CONDUCT / README files: 404 = clean absent.
      getContent: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("Not Found"), { status: 404 }),
        ),
    },
  };
  return { fakeOctokit };
});

vi.mock("../core/github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/github.js")>();
  return {
    ...actual,
    getOctokit: () =>
      fakeOctokit as unknown as ReturnType<typeof actual.getOctokit>,
    // checkRateLimit calls github.js's INTERNAL getOctokit (intra-module
    // binding the export override can't reach), so stub it directly.
    checkRateLimit: async () => ({
      remaining: 5000,
      limit: 5000,
      resetAt: new Date(4102444800000).toISOString(),
    }),
  };
});

// Real on-disk cache, pointed at a temp dir so the pipeline's caching runs for
// real without touching ~/.oss-scout.
vi.mock("../core/http-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/http-cache.js")>();
  let cache: InstanceType<typeof actual.HttpCache> | null = null;
  return {
    ...actual,
    getHttpCache: () => {
      if (!cache) cache = new actual.HttpCache(tmpDir);
      return cache;
    },
  };
});

vi.mock("../core/logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  setLogLevel: vi.fn(),
  getLogLevel: vi.fn(() => "info"),
  enableDebug: vi.fn(),
}));

const { OssScout } = await import("../scout.js");
const { ScoutStateSchema } = await import("../core/schemas.js");

function freshScout(extraState: Record<string, unknown> = {}) {
  const state = ScoutStateSchema.parse({
    version: 1,
    preferences: {
      githubUsername: "tester",
      // Permissive filters so the canned issue survives to vetting.
      languages: ["any"],
      labels: ["good first issue", "help wanted"],
      minStars: 0,
      minRepoScoreThreshold: 1,
    },
    ...extraState,
  });
  return new OssScout("test-token", state);
}

describe("search pipeline e2e (#161)", () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-e2e-"));
    vi.clearAllMocks();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("runs discovery, vetting, and scoring against the Octokit boundary", async () => {
    const scout = freshScout();

    const result = await scout.search({
      maxResults: 5,
      interPhaseDelayMs: 0,
      broadPhaseDelayMs: 0,
    });

    // The real discovery engine selected at least one strategy and the canned
    // issue crossed phase gating + filtering into a vetted candidate.
    expect(result.strategiesUsed.length).toBeGreaterThan(0);
    expect(result.candidates.length).toBeGreaterThan(0);

    const candidate = result.candidates[0];
    expect(candidate.issue.repo).toBe("test-org/test-repo");
    expect(candidate.issue.number).toBe(7);
    // Scoring ran for real (a number in range), not a canned value.
    expect(typeof candidate.viabilityScore).toBe("number");
    expect(candidate.viabilityScore).toBeGreaterThanOrEqual(0);
    // Vetting ran for real: no PR (empty timeline) and not claimed (no comments).
    expect(candidate.vettingResult.checks.noExistingPR).toBe(true);
    expect(candidate.vettingResult.checks.notClaimed).toBe(true);
    // The real project-health check consumed the repo + commits responses.
    expect(fakeOctokit.repos.get).toHaveBeenCalled();
    // Merge stats come from GraphQL; a missing route would fail health quietly.
    expect(candidate.projectHealth.checkFailed).toBeFalsy();
    expect(candidate.projectHealth.recentMergedPRCount).toBe(8);

    // The broad issue search now runs on GraphQL, so no REST is:issue search
    // should ever be issued (is:pr affinity/vetting queries are unaffected).
    const issueSearchCalls =
      fakeOctokit.search.issuesAndPullRequests.mock.calls.filter(
        ([arg]: [{ q?: string }]) =>
          typeof arg?.q === "string" && arg.q.includes("is:issue"),
      );
    expect(issueSearchCalls).toHaveLength(0);

    // The GraphQL boundary was exercised for the broad search.
    expect(fakeOctokit.graphql).toHaveBeenCalled();
  });

  it("reads merged-PR repos through the warm-repo GraphQL listing, not a REST issue walk", async () => {
    // A merged PR in the canned repo makes it a warm repo, so the merged
    // phase (Phase 0) runs for real: GraphQL listing, ranking, then the real
    // vetter on the listed issue.
    const scout = freshScout({
      mergedPRs: [
        {
          url: "https://github.com/test-org/test-repo/pull/3",
          title: "Earlier fix",
          mergedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });

    const result = await scout.search({
      maxResults: 5,
      strategies: ["merged"],
      interPhaseDelayMs: 0,
      broadPhaseDelayMs: 0,
    });

    expect(result.strategiesUsed).toEqual(["merged"]);
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    expect(candidate.issue.repo).toBe("test-org/test-repo");
    expect(candidate.issue.number).toBe(7);
    expect(candidate.searchPriority).toBe("merged_pr");
    expect(candidate.vettingResult.checks.noExistingPR).toBe(true);
    expect(candidate.projectHealth.checkFailed).toBeFalsy();

    // One batched listing query, with the repo passed as variables.
    const warmCalls = fakeOctokit.graphql.mock.calls.filter(
      ([query]: [string]) =>
        typeof query === "string" && query.includes("warmRepoIssues"),
    );
    expect(warmCalls).toHaveLength(1);
    expect(warmCalls[0][1]).toEqual({ o0: "test-org", n0: "test-repo" });
    // The merged phase no longer pages each repo's issues over REST.
    expect(fakeOctokit.issues.listForRepo).not.toHaveBeenCalled();
  });

  it("persists vetted results via saveResults (the command-layer bookkeeping)", async () => {
    const scout = freshScout();
    const result = await scout.search({
      maxResults: 5,
      interPhaseDelayMs: 0,
      broadPhaseDelayMs: 0,
    });

    // search() returns candidates; the command layer persists them. Mirror it.
    scout.saveResults(result.candidates);

    const saved = scout.getSavedResults();
    expect(saved.length).toBe(result.candidates.length);
    expect(saved.some((r) => r.issueUrl.includes("test-repo/issues/7"))).toBe(
      true,
    );
  });

  it("does not return an issue skipped with different URL casing (#440)", async () => {
    const scout = freshScout();
    scout.skipIssue("https://github.com/Test-Org/Test-Repo/issues/7");
    await expect(
      scout.search({
        maxResults: 5,
        strategies: ["broad"],
        interPhaseDelayMs: 0,
        broadPhaseDelayMs: 0,
      }),
    ).rejects.toThrow("No issue candidates found");
  });

  it("advances the persisted language-rotation offset across consecutive runs (#249 follow-up)", async () => {
    const scout = freshScout();
    expect(scout.getState().searchRotation.languageOffset).toBe(0);

    // Pin the broad strategy: round-robin (#336) would otherwise alternate
    // strategies across runs, and only broad moves the language cursor.
    const first = await scout.search({
      maxResults: 5,
      strategies: ["broad"],
      interPhaseDelayMs: 0,
      broadPhaseDelayMs: 0,
    });
    expect(first.strategiesUsed).toContain("broad");
    expect(scout.getState().searchRotation.languageOffset).toBe(1);
    const firstRotatedAt = scout.getState().searchRotation.lastRotatedAt;
    expect(firstRotatedAt).toBeDefined();

    // A second, consecutive run reads back the advanced cursor and moves it
    // forward again, so the broad phase's language fan-out starts somewhere
    // new each time instead of always at languages[0].
    const second = await scout.search({
      maxResults: 5,
      strategies: ["broad"],
      interPhaseDelayMs: 0,
      broadPhaseDelayMs: 0,
    });
    expect(second.strategiesUsed).toContain("broad");
    expect(scout.getState().searchRotation.languageOffset).toBe(2);
  });

  // With no contributed/starred repos or preferred orgs, only broad and
  // maintained can run. The cursor moves past the strategy that led, so
  // consecutive searches alternate instead of every blocked position falling
  // forward onto broad (#336).
  it("takes turns between the strategies that can run (#336)", async () => {
    const scout = freshScout();
    const opts = { maxResults: 5, interPhaseDelayMs: 0, broadPhaseDelayMs: 0 };

    const leads = [];
    for (let i = 0; i < 4; i++) {
      leads.push((await scout.search(opts)).strategiesUsed[0]);
    }

    expect(leads).toEqual(["broad", "maintained", "broad", "maintained"]);
  });
});
