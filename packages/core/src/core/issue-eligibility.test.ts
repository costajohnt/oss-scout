import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./search-budget.js", () => ({
  getSearchBudgetTracker: vi.fn(() => ({
    waitForBudget: vi.fn().mockResolvedValue(undefined),
    recordCall: vi.fn(),
  })),
}));

// A single shared cache instance (#162): the old mock returned a fresh object
// per getHttpCache() call, so a test could never assert that a value written by
// one call was read by the next. Hoisting one instance makes the cache contract
// (cache-hit short-circuits the API; errors are not cached) assertable.
const sharedCache = vi.hoisted(() => ({
  getIfFresh: vi.fn((): unknown => null),
  set: vi.fn(),
}));

vi.mock("./http-cache.js", () => ({
  versionedCacheKey: (key: string) => key,
  getHttpCache: vi.fn(() => sharedCache),
  // Passthrough: dedup behavior itself is covered in http-cache.test.ts
  withInflightDedup: vi.fn(
    async (_cache: unknown, _key: string, fn: () => Promise<unknown>) => fn(),
  ),
}));

import {
  checkNoExistingPR,
  checkNotClaimed,
  checkUserMergedPRsInRepo,
  analyzeRequirements,
  bodyClaimsIssue,
  commentClaimsIssue,
} from "./issue-eligibility.js";
import type { SearchBudgetTracker } from "./search-budget.js";
import type { Octokit } from "@octokit/rest";

// ── Helpers ────────────────────────────────────────────────────────

function httpError(
  status: number,
  message: string,
): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

function makeMockOctokit(overrides: Record<string, unknown> = {}): Octokit {
  return {
    issues: {
      listEventsForTimeline: vi.fn().mockResolvedValue({ data: [] }),
      listComments: vi.fn(),
    },
    search: {
      issuesAndPullRequests: vi.fn().mockResolvedValue({
        data: { total_count: 0, items: [] },
      }),
    },
    paginate: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as Octokit;
}

// ── checkNoExistingPR ─────────────────────────────────────────────

describe("checkNoExistingPR", () => {
  const pr = (
    number: number,
    state: "OPEN" | "CLOSED" | "MERGED",
    over: {
      author?: string;
      repo?: string;
      updatedAt?: string;
      closedAt?: string;
    } = {},
  ) => ({
    number,
    state,
    url: `https://github.com/${over.repo ?? "owner/repo"}/pull/${number}`,
    updatedAt: over.updatedAt ?? new Date().toISOString(),
    closedAt: over.closedAt,
    author: { login: over.author ?? `user${number}` },
  });
  type PR = ReturnType<typeof pr>;

  const response = (closing: PR[], mentions: PR[], nameWithOwner?: string) => ({
    repository: {
      nameWithOwner,
      issue: {
        closedByPullRequestsReferences: { nodes: closing },
        timelineItems: { nodes: mentions.map((source) => ({ source })) },
      },
    },
  });
  const check = (graphql: ReturnType<typeof vi.fn>, username?: string) =>
    checkNoExistingPR(makeMockOctokit({ graphql }), "owner", "repo", 1, {
      username,
    });
  const checkWith = (closing: PR[], mentions: PR[], username?: string) =>
    check(vi.fn().mockResolvedValue(response(closing, mentions)), username);

  it("passes when nothing links to the issue", async () => {
    expect(await checkWith([], [])).toEqual({ passed: true, linkedPR: null });
  });

  it.each([
    ["OPEN", "open", false],
    ["MERGED", "closed", true],
    ["CLOSED", "closed", false],
  ] as const)("reports a %s closing PR", async (state, expected, merged) => {
    expect(await checkWith([pr(9, state)], [])).toMatchObject({
      passed: false,
      linkedPR: { number: 9, author: "user9", state: expected, merged },
    });
  });

  it("names the open closing PR, not an older merged or mentioning one (#417)", async () => {
    const result = await checkWith(
      [pr(2, "CLOSED"), pr(3, "MERGED"), pr(4, "OPEN")],
      [pr(1, "OPEN"), pr(4, "OPEN")],
    );
    expect(result.linkedPR?.number).toBe(4);
  });

  it.each(["MERGED", "CLOSED"] as const)(
    "ignores a %s PR that only mentions the issue (#417)",
    async (state) => {
      expect((await checkWith([], [pr(5, state)])).passed).toBe(true);
    },
  );

  it("reports an open PR in this repo that only mentions the issue", async () => {
    expect(await checkWith([], [pr(5, "OPEN")])).toMatchObject({
      passed: false,
      linkedPR: { number: 5, state: "open" },
    });
  });

  it("prefers the user's own open mention, then an active one", async () => {
    const stalled = pr(5, "OPEN", { updatedAt: "2020-01-01T00:00:00Z" });
    const mentions = [stalled, pr(6, "OPEN"), pr(7, "OPEN", { author: "Me" })];
    expect((await checkWith([], mentions, "me")).linkedPR?.number).toBe(7);
    expect((await checkWith([], mentions)).linkedPR?.number).toBe(6);
    expect((await checkWith([], [stalled])).linkedPR?.number).toBe(5);
    // Closing PRs go in the same order.
    expect((await checkWith(mentions, [], "me")).linkedPR?.number).toBe(7);
    expect((await checkWith(mentions, [])).linkedPR?.number).toBe(6);
  });

  describe("on a reopened issue", () => {
    const REOPENED = "2026-06-01T00:00:00Z";
    const before = { closedAt: "2026-05-01T00:00:00Z" };
    const after = { closedAt: "2026-07-01T00:00:00Z" };
    const checkReopened = (...closing: PR[]) => {
      const reply = response(closing, []);
      return check(
        vi.fn().mockResolvedValue({
          repository: {
            issue: {
              ...reply.repository.issue,
              reopened: { nodes: [{ createdAt: REOPENED }] },
            },
          },
        }),
      );
    };

    it("ignores closing PRs from before a reopen that followed a merge", async () => {
      expect(
        await checkReopened(pr(2, "CLOSED", before), pr(3, "MERGED", before)),
      ).toEqual({ passed: true, linkedPR: null, mergedBeforeReopen: 3 });
    });

    it("still reports a PR merged or closed after the reopen", async () => {
      const old = pr(3, "MERGED", before);
      expect(
        (await checkReopened(old, pr(4, "MERGED", after))).linkedPR?.number,
      ).toBe(4);
      expect(
        (await checkReopened(old, pr(5, "CLOSED", after))).linkedPR?.number,
      ).toBe(5);
    });

    it("still reports a rejected PR when none was merged", async () => {
      expect(
        (await checkReopened(pr(2, "CLOSED", before))).linkedPR?.number,
      ).toBe(2);
    });
  });

  it("ignores PRs from other repos (#417)", async () => {
    const downstream = { repo: "someone/downstream" };
    const sibling = { repo: "owner/other" };
    expect(
      (
        await checkWith(
          [pr(1, "MERGED", downstream)],
          [pr(2, "OPEN", downstream), pr(3, "OPEN", sibling)],
        )
      ).passed,
    ).toBe(true);
    // A closing PR in a sibling repo of the same owner is real work.
    expect((await checkWith([pr(4, "OPEN", sibling)], [])).passed).toBe(false);
  });

  it("recognises same-repo PRs after a rename", async () => {
    const renamed = pr(5, "OPEN", { repo: "New-Owner/new-name" });
    const result = await check(
      vi.fn().mockResolvedValue(response([], [renamed], "new-owner/New-Name")),
    );
    expect(result.passed).toBe(false);
  });

  it("uses partial data when one source could not be read", async () => {
    const result = await check(
      vi.fn().mockRejectedValue(
        Object.assign(new Error("Resource protected by SAML"), {
          data: response([pr(9, "MERGED")], []),
        }),
      ),
    );
    expect(result.linkedPR?.number).toBe(9);
  });

  it.each(["closedByPullRequestsReferences", "timelineItems"])(
    "is inconclusive, not a pass, when partial data lacks %s",
    async (connection) => {
      const data = response([], []);
      const issue = { ...data.repository.issue, [connection]: null };
      const result = await check(
        vi.fn().mockRejectedValue(
          Object.assign(new Error("Something went wrong"), {
            data: { repository: { issue } },
          }),
        ),
      );
      expect(result).toMatchObject({ passed: true, inconclusive: true });
    },
  );

  it("propagates a rate limit even when it carries partial data", async () => {
    const error = Object.assign(new Error("API rate limit exceeded"), {
      errors: [{ type: "RATE_LIMITED" }],
      data: response([pr(9, "MERGED")], []),
    });
    await expect(check(vi.fn().mockRejectedValue(error))).rejects.toBe(error);
  });
});

describe("checkNoExistingPR with closingOnly", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  type Node = {
    number: number;
    state: "OPEN" | "CLOSED" | "MERGED";
    url?: string;
    updatedAt?: string;
    author?: { login?: string } | null;
  };

  function closingNode(over: Partial<Node> & Pick<Node, "number">): Node {
    return {
      state: "OPEN",
      url: `https://github.com/owner/repo/pull/${over.number}`,
      updatedAt: "2026-04-01T12:00:00Z",
      author: { login: `user${over.number}` },
      ...over,
    };
  }

  function octokitWithClosingPRs(nodes: (Node | null)[] | undefined): Octokit {
    return makeMockOctokit({
      graphql: vi.fn().mockResolvedValue({
        repository: {
          issue:
            nodes === undefined
              ? null
              : {
                  closedByPullRequestsReferences: { nodes },
                  timelineItems: { nodes: [] },
                },
        },
      }),
    });
  }

  function graphqlOf(octokit: Octokit): ReturnType<typeof vi.fn> {
    return (octokit as unknown as { graphql: ReturnType<typeof vi.fn> })
      .graphql;
  }

  it("queries closing PRs with one GraphQL call", async () => {
    const octokit = octokitWithClosingPRs([]);
    await checkNoExistingPR(octokit, "owner", "repo", 42, {
      closingOnly: true,
    });
    const graphql = graphqlOf(octokit);
    expect(graphql).toHaveBeenCalledTimes(1);
    const [query, variables] = graphql.mock.calls[0];
    expect(query).toContain(
      "closedByPullRequestsReferences(first: 20, includeClosedPrs: true)",
    );
    expect(query).toContain("repository(owner: $owner, name: $repo)");
    expect(query).toContain("issue(number: $number)");
    expect(variables).toEqual({ owner: "owner", repo: "repo", number: 42 });
  });

  it("passes when no PR closes the issue", async () => {
    const octokit = octokitWithClosingPRs([]);
    const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result).toEqual({ passed: true, linkedPR: null });
  });

  it("is inconclusive, not a pass, when the issue node itself is missing", async () => {
    const octokit = octokitWithClosingPRs(undefined);
    const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result).toEqual({
      passed: true,
      inconclusive: true,
      reason: "issue not returned by GraphQL",
      linkedPR: null,
    });
  });

  it("fails with an open linkedPR for one OPEN closing PR", async () => {
    const octokit = octokitWithClosingPRs([
      closingNode({ number: 7, author: { login: "alice" } }),
    ]);
    const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result.passed).toBe(false);
    expect(result.inconclusive).toBeUndefined();
    expect(result.linkedPR).toEqual({
      number: 7,
      author: "alice",
      state: "open",
      merged: false,
      url: "https://github.com/owner/repo/pull/7",
      updatedAt: "2026-04-01T12:00:00Z",
    });
  });

  it("lets an OPEN closing PR decide over a CLOSED one", async () => {
    const octokit = octokitWithClosingPRs([
      closingNode({ number: 2, state: "CLOSED" }),
      closingNode({ number: 9, state: "OPEN" }),
    ]);
    const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result.linkedPR).toMatchObject({
      number: 9,
      state: "open",
      merged: false,
    });
  });

  it("reports a closed-unmerged linkedPR when only CLOSED PRs exist", async () => {
    const octokit = octokitWithClosingPRs([
      closingNode({ number: 5, state: "CLOSED", author: { login: "carol" } }),
    ]);
    const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result.passed).toBe(false);
    expect(result.linkedPR).toMatchObject({
      number: 5,
      author: "carol",
      state: "closed",
      merged: false,
    });
  });

  it("is inconclusive when a closing node is null, unless another one blocks", async () => {
    const onlyNull = octokitWithClosingPRs([null]);
    expect(
      await checkNoExistingPR(onlyNull, "owner", "repo", 1, {
        closingOnly: true,
      }),
    ).toMatchObject({ passed: true, inconclusive: true, linkedPR: null });

    const mixed = octokitWithClosingPRs([null, closingNode({ number: 4 })]);
    const result = await checkNoExistingPR(mixed, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result.passed).toBe(false);
    expect(result.linkedPR?.number).toBe(4);
  });

  it("names a deleted author 'ghost' and still blocks the issue", async () => {
    for (const author of [null, undefined, {}]) {
      const octokit = octokitWithClosingPRs([
        closingNode({ number: 6, author: author as Node["author"] }),
      ]);
      const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
        closingOnly: true,
      });
      expect(result.passed).toBe(false);
      expect(result.linkedPR?.author).toBe("ghost");
    }
  });

  it("leaves linkedPR.updatedAt undefined when the node lacks it", async () => {
    const octokit = octokitWithClosingPRs([
      closingNode({ number: 6, updatedAt: undefined }),
    ]);
    const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result.linkedPR?.updatedAt).toBeUndefined();
  });

  it("returns passed:true and inconclusive:true when the GraphQL call fails", async () => {
    const octokit = makeMockOctokit({
      graphql: vi.fn().mockRejectedValue(new Error("GraphQL timeout")),
    });
    const result = await checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
    });
    expect(result.passed).toBe(true);
    expect(result.inconclusive).toBe(true);
    expect(result.reason).toContain("GraphQL timeout");
    expect(result.linkedPR).toBeNull();
  });

  it("propagates a 401 from the GraphQL call", async () => {
    const octokit = makeMockOctokit({
      graphql: vi.fn().mockRejectedValue(httpError(401, "Unauthorized")),
    });
    await expect(
      checkNoExistingPR(octokit, "owner", "repo", 1, { closingOnly: true }),
    ).rejects.toThrow("Unauthorized");
  });

  it("propagates a 429 from the GraphQL call", async () => {
    const octokit = makeMockOctokit({
      graphql: vi
        .fn()
        .mockRejectedValue(httpError(429, "API rate limit exceeded")),
    });
    await expect(
      checkNoExistingPR(octokit, "owner", "repo", 1, { closingOnly: true }),
    ).rejects.toThrow("rate limit");
  });
});

// ── checkNoExistingPR: closingOnly, PRs that only mention the issue ──

describe("checkNoExistingPR with closingOnly: open mentions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  type PRNode = {
    number: number;
    state: "OPEN" | "CLOSED" | "MERGED";
    url?: string;
    updatedAt?: string;
    author?: { login?: string } | null;
  };
  /** A timeline node: `source` is a PR, `{}` for an issue, or null. */
  type TimelineNode = { source?: Partial<PRNode> | null } | null;

  const DAY_MS = 24 * 60 * 60 * 1000;
  const today = () => new Date().toISOString();
  const daysAgo = (n: number) =>
    new Date(Date.now() - n * DAY_MS).toISOString();

  function pr(over: Partial<PRNode> & Pick<PRNode, "number">): PRNode {
    return {
      state: "OPEN",
      url: `https://github.com/owner/repo/pull/${over.number}`,
      updatedAt: today(),
      author: { login: `user${over.number}` },
      ...over,
    };
  }

  function mention(
    over: Partial<PRNode> & Pick<PRNode, "number">,
  ): TimelineNode {
    return { source: pr(over) };
  }

  function octokitWith(opts: {
    closing?: (PRNode | null)[];
    timeline?: TimelineNode[];
    repository?: null;
    issue?: null;
  }): Octokit {
    const issue =
      opts.issue === null
        ? null
        : {
            closedByPullRequestsReferences: { nodes: opts.closing ?? [] },
            timelineItems: { nodes: opts.timeline ?? [] },
          };
    return makeMockOctokit({
      graphql: vi.fn().mockResolvedValue({
        repository: opts.repository === null ? null : { issue },
      }),
    });
  }

  function graphqlOf(octokit: Octokit): ReturnType<typeof vi.fn> {
    return (octokit as unknown as { graphql: ReturnType<typeof vi.fn> })
      .graphql;
  }

  const closingOnly = (
    octokit: Octokit,
    username?: string,
  ): ReturnType<typeof checkNoExistingPR> =>
    checkNoExistingPR(octokit, "owner", "repo", 1, {
      closingOnly: true,
      ...(username === undefined ? {} : { username }),
    });

  it("asks for cross-referenced timeline items with a PullRequest fragment", async () => {
    const octokit = octokitWith({});
    await closingOnly(octokit);
    const [query] = graphqlOf(octokit).mock.calls[0];
    expect(query).toContain(
      "timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 100)",
    );
    expect(query).toContain("... on CrossReferencedEvent");
    expect(query).toContain(
      "... on PullRequest { number state url updatedAt author { login } }",
    );
  });

  it("passes with the mention in openMentions: no closing PR, one open mention by someone else updated today", async () => {
    const updatedAt = today();
    const octokit = octokitWith({
      timeline: [
        mention({ number: 12, author: { login: "alice" }, updatedAt }),
      ],
    });
    const result = await closingOnly(octokit, "me");
    expect(result).toEqual({
      passed: true,
      linkedPR: null,
      openMentions: [
        {
          number: 12,
          author: "alice",
          state: "open",
          merged: false,
          url: "https://github.com/owner/repo/pull/12",
          updatedAt,
        },
      ],
    });
    expect(result.inconclusive).toBeUndefined();
  });

  it("fails with linkedPR when the open mention is the user's own, whatever the casing", async () => {
    const octokit = octokitWith({
      timeline: [mention({ number: 12, author: { login: "Alice" } })],
    });
    const result = await closingOnly(octokit, "ALICE");
    expect(result.passed).toBe(false);
    expect(result.openMentions).toBeUndefined();
    expect(result.linkedPR).toMatchObject({
      number: 12,
      author: "Alice",
      state: "open",
      merged: false,
    });
  });

  it("the user's own open mention blocks even when it is stalled", async () => {
    // Stalled filtering applies to other people's mentions only: a branch of
    // yours that went quiet is still your branch.
    const octokit = octokitWith({
      timeline: [
        mention({
          number: 12,
          author: { login: "alice" },
          updatedAt: daysAgo(45),
        }),
      ],
    });
    const result = await closingOnly(octokit, "alice");
    expect(result.passed).toBe(false);
    expect(result.linkedPR?.number).toBe(12);
  });

  it("the user's own mention wins over an earlier mention by someone else", async () => {
    const octokit = octokitWith({
      timeline: [
        mention({ number: 11, author: { login: "bob" } }),
        mention({ number: 12, author: { login: "alice" } }),
      ],
    });
    const result = await closingOnly(octokit, "alice");
    expect(result.passed).toBe(false);
    expect(result.linkedPR?.number).toBe(12);
  });

  it("leaves a mention last updated 45 days ago out of openMentions", async () => {
    const octokit = octokitWith({
      timeline: [
        mention({
          number: 12,
          author: { login: "alice" },
          updatedAt: daysAgo(45),
        }),
      ],
    });
    const result = await closingOnly(octokit, "me");
    expect(result).toEqual({ passed: true, linkedPR: null });
    expect(result).not.toHaveProperty("openMentions");
  });

  it("keeps a mention updated 29 days ago and drops one at exactly 30", async () => {
    const fresh = await closingOnly(
      octokitWith({
        timeline: [mention({ number: 1, updatedAt: daysAgo(29) })],
      }),
      "me",
    );
    expect(fresh.openMentions?.map((p) => p.number)).toEqual([1]);
    const stale = await closingOnly(
      octokitWith({
        timeline: [mention({ number: 2, updatedAt: daysAgo(30) })],
      }),
      "me",
    );
    expect(stale.openMentions).toBeUndefined();
  });

  it("keeps a mention with no updatedAt (cannot be judged stalled)", async () => {
    const result = await closingOnly(
      octokitWith({
        timeline: [mention({ number: 3, updatedAt: undefined })],
      }),
      "me",
    );
    expect(result.openMentions?.map((p) => p.number)).toEqual([3]);
    expect(result.openMentions?.[0]?.updatedAt).toBeUndefined();
  });

  it.each([["MERGED"], ["CLOSED"]] as const)(
    "ignores a %s mention",
    async (state) => {
      const octokit = octokitWith({
        timeline: [mention({ number: 12, state, author: { login: "alice" } })],
      });
      // Even as the user's own: a finished PR is not a PR in flight.
      const result = await closingOnly(octokit, "alice");
      expect(result).toEqual({ passed: true, linkedPR: null });
    },
  );

  it("ignores cross-references from issues ({}), null sources and null nodes", async () => {
    const octokit = octokitWith({
      timeline: [{ source: {} }, { source: null }, {}, null],
    });
    const result = await closingOnly(octokit, "me");
    expect(result).toEqual({ passed: true, linkedPR: null });
  });

  it("ignores a PR-shaped source missing its number or url", async () => {
    const octokit = octokitWith({
      timeline: [
        {
          source: {
            state: "OPEN",
            url: "https://github.com/owner/repo/pull/1",
          },
        },
        { source: { state: "OPEN", number: 2 } },
      ],
    });
    const result = await closingOnly(octokit, "me");
    expect(result).toEqual({ passed: true, linkedPR: null });
  });

  it("lists two open mentions by other people, in timeline order", async () => {
    const octokit = octokitWith({
      timeline: [
        mention({ number: 12, author: { login: "alice" } }),
        mention({ number: 13, author: { login: "bob" } }),
      ],
    });
    const result = await closingOnly(octokit, "me");
    expect(result.passed).toBe(true);
    expect(result.openMentions?.map((p) => p.number)).toEqual([12, 13]);
  });

  it("reports the closing PR and no openMentions when both exist", async () => {
    const octokit = octokitWith({
      closing: [pr({ number: 7, author: { login: "carol" } })],
      timeline: [
        mention({ number: 12, author: { login: "alice" } }),
        mention({ number: 13, author: { login: "me" } }),
      ],
    });
    const result = await closingOnly(octokit, "me");
    expect(result.passed).toBe(false);
    expect(result.linkedPR?.number).toBe(7);
    expect(result).not.toHaveProperty("openMentions");
    expect(Object.keys(result).sort()).toEqual(["linkedPR", "passed"]);
  });

  it("names a deleted mention author 'ghost'", async () => {
    const result = await closingOnly(
      octokitWith({ timeline: [mention({ number: 4, author: null })] }),
      "me",
    );
    expect(result.openMentions?.[0]?.author).toBe("ghost");
  });

  describe("an empty username never matches an author", () => {
    it.each([
      ["ghost (deleted account)", null],
      ["an empty login", { login: "" }],
      ["a login with no value", {}],
    ])("%s", async (_label, author) => {
      const octokit = octokitWith({
        timeline: [mention({ number: 5, author: author as PRNode["author"] })],
      });
      for (const result of [
        await closingOnly(octokit, ""),
        await closingOnly(octokit),
      ]) {
        expect(result.passed).toBe(true);
        expect(result.linkedPR).toBeNull();
        expect(result.openMentions?.map((p) => p.number)).toEqual([5]);
      }
    });
  });

  it.each([
    ["repository: null", { repository: null as const }],
    ["issue: null", { issue: null as const }],
  ])("is inconclusive when the response has %s", async (_label, shape) => {
    const result = await closingOnly(octokitWith(shape), "me");
    expect(result).toEqual({
      passed: true,
      inconclusive: true,
      reason: "issue not returned by GraphQL",
      linkedPR: null,
    });
  });
});

// ── commentClaimsIssue ────────────────────────────────────────────

describe("commentClaimsIssue", () => {
  it.each([
    ["I'm working on this already"],
    ["I am working on it right now"],
    ["I'll take this issue"],
    ["I will take this"],
    ["I'd like to work on this feature"],
    ["I would love to work on this"],
    ["Can I work on this?"],
    ["May I work on it please?"],
    ["could i work on this one"],
    ["I'm on it"],
    ["I'll submit a PR shortly"],
    ["This should be assigned to me"],
    ["Bob is working on it"],
    ["Started working on a fix yesterday."],
    ["Thanks for the report. I'm working on this."],
    ["Can I work on the parser bug?"],
    ["can i work on #126"],
    ["May I take this issue?"],
    ["I would like to work on the auth module"],
    ["I'd like to work on issue 42"],
  ])("claims: %s", (body) => {
    expect(commentClaimsIssue(body)).toBe(true);
  });

  it.each([
    ["Is anyone working on this?"],
    ["is anyone working on it currently"],
    ["Who is working on this?"],
    ["Can I work on a repro?"],
    ["Are you still working on it?"],
    ["No one is working on this as far as I know"],
    ["Nobody is working on a fix yet"],
    ["I'm not working on this anymore"],
    ["This would be a nice feature."],
    ["I agree, we should add this."],
    ["Someone should be working on a fix for the upstream bug"],
    ["Could I work on a similar feature in another repo?"],
    ["Can I take 5 minutes to explain the design?"],
    ["I will take 2 weeks off starting Monday"],
  ])("does not claim: %s", (body) => {
    expect(commentClaimsIssue(body)).toBe(false);
  });

  it("evaluates clauses independently within one comment", () => {
    expect(
      commentClaimsIssue("Is anyone working on this? If not, I'll take this."),
    ).toBe(true);
    expect(commentClaimsIssue("Is anyone working on this? Just curious.")).toBe(
      false,
    );
  });
});

// Every text from the tables in #425 and #426.
describe("commentClaimsIssue: false and missed claims (#425, #426)", () => {
  it.each([
    "The extension stopped working on this page after the last update.",
    "Autocomplete isn't working on this version.",
    "Autocomplete isn’t working on this version.",
    "The shortcut is no longer working on this screen.",
    'Filter "only assigned to me" is ignored',
    "Thanks for working on this!",
    "Please comment here before working on this.",
    "I stopped working on this",
    "If you're working on this, please leave a comment",
    "Let me know if Bob is working on this.",
    "I don't think Bob is working on this.",
    "It's working on this page again.",
    "Working on this page is slow.",
    "I'll take this opportunity to thank everyone.",
    "I'll take it up with the team.",
    "I won't work on this.",
    "I don't want to work on this.",
    "If you want to work on this, go ahead.",
    "Please don't assign me.",
    "Assign me button does nothing.",
    "/unassign",
    "Please check that no other contributor is working on this issue.",
    "I can work on two monitors at once.",
    "I can take a look.",
  ])("does not claim: %s", (comment) => {
    expect(commentClaimsIssue(comment)).toBe(false);
  });

  it.each([
    "I'll take this",
    "I’ll take this",
    "I want to work on this issue. Please assign it to me.",
    "Please assign me this issue",
    "I will work on this",
    "I'd like to take this",
    "/assign",
    "Hi!\n/assign @alice",
    "Could you please assign this issue to me?",
    "Can I be assigned to this?",
    "Assign me please",
    "I'm going to fix this over the weekend",
    "Working on this now",
    "Hi all, currently working on this",
    "I've started working on this",
    "I'm working on this, thanks for the pointers",
    "I'm working on this, not sure how long it will take",
    "@bob is already working on this",
    "Bob's working on it",
    "This issue is already assigned to me",
    "I'd like to pick this up",
    "Claiming this",
    "I'm claiming this issue.",
    "may I please work on this",
    "can I take up this issue",
    "Can I pick this issue up?",
    "I can pick this up,",
  ])("claims: %s", (comment) => {
    expect(commentClaimsIssue(comment)).toBe(true);
  });
});

describe("commentClaimsIssue: negation, questions and bot commands", () => {
  it.each([
    "I don't think I will work on this",
    "I'm not sure I can take this on",
    "I doubt I'll fix this soon",
    "I never said I'd like to work on this",
    "I was working on this. Feel free to take it.",
    "I'll fix the title of this issue.",
    "I'll fix the issue template",
    "I can take the screenshots if you need them",
    "I was working on this but gave up, feel free to take it",
    "This was assigned to me but I won't get to it",
    "Just write `I'll take this` and we will assign you",
    'Comments like "I want to work on this" are not needed',
    "Comments like “please assign me” are not needed",
    "~~~\nI'll take this\n~~~",
    "+ [ ] I'll take this",
    "Is anyone working on this??",
    "Please assign me the correct role when I log in through SSO.",
  ])("does not claim: %s", (comment) => {
    expect(commentClaimsIssue(comment)).toBe(false);
  });

  it.each([
    "I'll be working on this",
    "I will be working on this issue this week",
    "I'm interested in working on this",
    "I'd be interested in working on this issue",
    "I'd like to take this up",
    "I'll start working on this tonight",
    "I am planning on working on this",
    "I'd like to start working on this",
    "We are working on this internally",
    "I'd like to work on this issue, is it available?",
    "I'd like to work on this. Is that ok??",
    "If you're not on it, I'll take this",
    "If not I'll take this",
    "If it's not already assigned I'd like to work on this",
    "Since this isn't assigned I'd like to work on this",
    "Hi, if this issue is not being worked on I would like to work on this",
    "I don't see anyone working on this and I'd like to take it",
    "I'm not a maintainer and I'd like to work on this",
    "I'll take this. If I go quiet, feel free to take it over.",
    "I'm not a maintainer but I can take this",
    "Please assign me to this issue",
    "/take",
    "@zulipbot claim",
  ])("claims: %s", (comment) => {
    expect(commentClaimsIssue(comment)).toBe(true);
  });
});

// GitHub allows 65,536 characters in a body or comment, written by anyone.
describe("text matchers stay fast on hostile input (#444)", () => {
  const units = [
    "\n",
    " ",
    " \n",
    "a.",
    "a-",
    "a/",
    "/",
    "1",
    "1. ",
    "\n at ",
    "`",
    "<!--",
    "```",
    "> \t",
    ", ",
    "i ",
    "i'll a and ",
    "working on a ",
    "please assign ",
    "happy to open a ",
    '"',
    "“",
    "~~~",
    "+ [ ",
    "?",
    "?!",
    ": ",
    "i'll fix the a b ",
    "i don't , i'll fix ",
    "i'll take this a",
    "not ",
    "i'm currently working on a pr for ",
  ];
  it.each([
    ["commentClaimsIssue", commentClaimsIssue],
    ["bodyClaimsIssue", bodyClaimsIssue],
    ["analyzeRequirements", analyzeRequirements],
  ])("%s", (_name, matcher) => {
    for (const unit of units) {
      const run = unit.repeat(65_536);
      // The second text puts a claim behind the longest run that is read.
      for (const text of [
        run.slice(0, 65_536),
        run.slice(0, 19_900) + " i'll take this",
      ]) {
        // CPU time: a busy machine must not fail this.
        const start = process.cpuUsage();
        matcher(text);
        expect(
          process.cpuUsage(start).user / 1000,
          `unit ${JSON.stringify(unit)}`,
        ).toBeLessThan(500);
      }
    }
  });

  it.each([
    "@a ",
    "@a\n",
    "@a,",
    "@",
    "@a \t",
    "/unassign @a\n",
    "gave up",
    "don't have time to ",
  ])("checkNotClaimed on a run of %j", async (unit) => {
    const body = unit.repeat(65_536).slice(0, 65_536);
    const octokit = makeMockOctokit({
      issues: {
        listComments: vi
          .fn()
          .mockResolvedValue({ data: [{ body, user: { login: "x" } }] }),
      },
    });
    // CPU time: a busy machine must not fail this.
    const start = process.cpuUsage();
    await checkNotClaimed(octokit, "owner", "repo", 1, 1);
    expect(process.cpuUsage(start).user / 1000).toBeLessThan(500);
  });
});

describe("bodyClaimsIssue", () => {
  // Sentences of the kind found in ordinary bug reports and feature requests.
  it.each([
    "The extension stopped working on this page after the last update.",
    "Autocomplete isn't working on this version.",
    "The shortcut is no longer working on this screen.",
    'Filter "only assigned to me" is ignored',
    'Or a simpler implementation by just hardcoding the filter? As the current selection "only assigned to me" etc. allows?',
    "Tickets assigned to me don't show up in the sidebar.",
    "Dark mode is working on this device but not on my phone.",
    "The plugin was working on it until 2.3.",
    "Our team is working on a fix in our fork.",
    "Copy and paste is not working on this input.",
    "I was working on this file when the editor crashed.",
    "I'd like to fix the column width in my table.",
    "I would like to implement the login flow with this library.",
    "I want to implement this in my app and the docs are unclear.",
    "I will take a screenshot tomorrow.",
    "I'd like to work on this file offline.",
    "I'd like to fix this but I have no idea where to start.",
    "Click 'Assign to me' and nothing happens.",
    "Assign me button does nothing.",
    "/assign",
    "When I pick up the call, the ringtone keeps playing.",
    "Can I take the output of one step and feed it to the next?",
    "Can I work on two branches at once?",
    "The server will take this value and ignore it.",
    "Thanks for working on this project!",
    "If someone is working on this, I can test.",
    "PRs welcome.",
    "- [ ] I'm willing to submit a PR",
    "1. [ ] I'm willing to submit a PR",
    "+ [ ] I'm willing to submit a PR",
    "<!-- I plan to send a PR -->",
    "```\nI plan to send a PR\n```",
    "I'm happy to open a PR, but it will take a few weeks.",
    "I'm happy to open a PR unless someone else has one already.",
    "~~~\nI'd like to work on this.\n~~~",
    "For now I'll fix it by pinning lodash to 4.17.20.",
    "I will fix it locally with a patch in the meantime.",
    "I would like to handle this in my middleware.",
    "Please assign me the correct role when I log in through SSO.",
    "Can I be assigned a role that sees this page?",
    "As a user, I'd like to pick it up from the queue.",
    "I am willing to submit a PR: No",
    "I can open a PR in the UI and the page 404s",
    "Could you assign it to me automatically when I create a ticket?",
    "The editor freezes when I'm working on this.",
  ])("does not claim: %s", (body) => {
    expect(bodyClaimsIssue(body)).toBe(false);
  });

  it.each([
    "I'd like to work on this.",
    "I’ll take this one if that's ok.",
    "I will fix this myself.",
    "I'm happy to open a PR.",
    "I’d be happy to submit a fix.",
    "### Are you willing to submit PR?\n\nYes I am willing to submit a PR!",
    "- [x] I'm willing to submit a PR",
    "Can I work on this?",
    "Please assign this to me.",
    "Please assign me this issue.",
    "Could you please assign this issue to me so I can open the PR?",
    "I'm working on this.",
    "I'll be working on this.",
    "I am currently working on a PR for this.",
    "I'd like to work on this, is that ok?",
  ])("claims: %s", (body) => {
    expect(bodyClaimsIssue(body)).toBe(true);
  });
});

// ── checkNotClaimed ───────────────────────────────────────────────

describe("checkNotClaimed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns passed:true when there are no comments", async () => {
    const octokit = makeMockOctokit();
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 0);
    expect(result.passed).toBe(true);
  });

  function makeCommentsOctokit(
    listComments: ReturnType<typeof vi.fn>,
  ): Octokit {
    return makeMockOctokit({
      issues: {
        listEventsForTimeline: vi.fn().mockResolvedValue({ data: [] }),
        listComments,
      },
    });
  }

  it('returns passed:false when a comment says "i\'m working on this"', async () => {
    const octokit = makeCommentsOctokit(
      vi.fn().mockResolvedValue({
        data: [{ body: "I'm working on this already" }],
      }),
    );
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 3);
    expect(result.passed).toBe(false);
  });

  it('returns passed:false when a comment says "i\'ll take this"', async () => {
    const octokit = makeCommentsOctokit(
      vi.fn().mockResolvedValue({ data: [{ body: "I'll take this issue" }] }),
    );
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 2);
    expect(result.passed).toBe(false);
  });

  it("ignores claims by the configured user, whatever the casing (#426)", async () => {
    const claimBy = (login: string) =>
      makeCommentsOctokit(
        vi.fn().mockResolvedValue({
          data: [{ body: "I'll take this", user: { login } }],
        }),
      );
    const check = (login: string, username?: string) =>
      checkNotClaimed(claimBy(login), "owner", "repo", 1, 1, username);
    expect((await check("OctoCat", "octocat")).passed).toBe(true);
    expect((await check("alice", "octocat")).passed).toBe(false);
    expect((await check("OctoCat")).passed).toBe(false);
  });

  it.each([{ login: "welcome", type: "Bot" }, { login: "welcome[bot]" }])(
    "ignores comments by the bot %j (#425)",
    async (user) => {
      const octokit = makeCommentsOctokit(
        vi.fn().mockResolvedValue({
          data: [{ body: "Bob is working on this issue.", user }],
        }),
      );
      const result = await checkNotClaimed(octokit, "owner", "repo", 1, 1);
      expect(result.passed).toBe(true);
    },
  );

  it("lets an old claim lapse, judged by the newest one (#448)", async () => {
    const check = (...ages: number[]) =>
      checkNotClaimed(
        makeCommentsOctokit(
          vi.fn().mockResolvedValue({
            data: ages.map((days) => ({
              body: "I'll take this",
              created_at: new Date(
                Date.now() - days * 86_400_000,
              ).toISOString(),
            })),
          }),
        ),
        "owner",
        "repo",
        1,
        ages.length,
      );
    expect(await check(400, 200)).toEqual({
      passed: true,
      staleClaimDays: 200,
    });
    expect(await check(400, 10)).toEqual({ passed: false });
    expect(await check(90)).toEqual({ passed: false });
    expect(await check(91)).toEqual({ passed: true, staleClaimDays: 91 });
  });

  describe("dates a claim by later activity", () => {
    let username = "";
    beforeEach(() => {
      username = "";
    });
    const check = (
      ...comments: [login: string, days: number, body: string][]
    ) =>
      checkNotClaimed(
        makeCommentsOctokit(
          vi.fn().mockResolvedValue({
            data: comments.map(([login, days, body]) => ({
              body,
              user: { login },
              created_at: new Date(
                Date.now() - days * 86_400_000,
              ).toISOString(),
            })),
          }),
        ),
        "owner",
        "repo",
        1,
        comments.length,
        username,
      );
    type Row = [login: string, days: number, body: string];
    const old: Row = ["Alice", 150, "I'll take this"];
    const fresh: Row = ["Alice", 20, "I'll take this"];
    const lapsed = { passed: true, staleClaimDays: 150 };

    it.each<Row>([
      ["Alice", 20, "Tests pass locally now."],
      ["bob", 20, "This is reserved for @alice."],
      ["bob", 20, "Hi @alice!\nThis stays assigned to you."],
      ["bob", 20, "As you can see it is assigned to @alice."],
      ["bob", 20, "@alice is working on this."],
    ])("%s, %i days ago, keeps it alive: %s", async (...later) => {
      expect(await check(old, later)).toEqual({ passed: false });
    });

    it.each<Row>([
      ["bob", 20, "@alice that approach looks right."],
      ["bob", 20, "@alice are you still working on this?"],
      ["bob", 20, "Hi @alice,\n\nare you still working on this?"],
      ["bob", 20, "@carol this also breaks on Windows."],
      ["stale[bot]", 20, "@alice this issue is stale."],
    ])("%s, %i days ago, does not renew it: %s", async (...later) => {
      expect(await check(old, later)).toEqual(lapsed);
    });

    it("never outlives 180 days from the last claim", async () => {
      const news: Row = ["Alice", 1, "Still polishing the tests."];
      const madeAt = (days: number): Row => ["Alice", days, "I'll take this"];
      expect(await check(madeAt(180), news)).toEqual({ passed: false });
      expect(await check(madeAt(181), news)).toEqual({
        passed: true,
        staleClaimDays: 181,
      });
      expect(await check(madeAt(400), madeAt(100), news)).toEqual({
        passed: false,
      });
    });

    it.each<Row>([
      ["Alice", 10, "/unassign"],
      ["Alice", 10, "@zulipbot abandon"],
      ["Alice", 10, "I gave up on this, sorry."],
      ["Alice", 10, "I'm no longer working on this"],
      ["Alice", 10, "I don't have time for this anymore"],
      ["Alice", 10, "Busy month, someone else can take this"],
      ["Alice", 10, "Feel free to take over."],
      ["bob", 10, "/unassign @alice"],
      ["bob", 10, "@alice unassigning you, no update in a month."],
      ["bob", 10, "Hi @alice!\nThis is up for grabs again."],
      ["bob", 10, "@alice anyone can take this now."],
      ["bob", 10, "@alice I freed this due to inactivity."],
      [
        "zulipbot",
        10,
        "@alice You have been unassigned from this issue because you have not made any updates for over 14 days. To pick it up again, comment on this issue with the command `@zulipbot claim`. Thanks!",
      ],
    ])("%s, %i days ago, ends it: %s", async (...later) => {
      expect(await check(fresh, later)).toEqual({ passed: true });
    });

    it.each<Row>([
      ["Alice", 10, "Draft is up on my branch, feel free to take a look."],
      [
        "Alice",
        10,
        "I can't work on this until Monday, but it is almost done.",
      ],
      ["Alice", 10, "I can't continue until the parser change lands."],
      ["Alice", 10, "I won't have time this week, will push on the weekend."],
      [
        "Alice",
        10,
        "@al feel free to work on the docs in parallel, the code is mine.",
      ],
      ["Alice", 10, "I gave up on the first approach, the second one works."],
      ["bob", 10, "/unassign @carol"],
      ["bob", 10, "@alice no update yet?"],
      [
        "zulipbot",
        10,
        "@alice If we don't hear back, you will be automatically unassigned in 4 days.",
      ],
    ])("%s, %i days ago, does not end it: %s", async (...later) => {
      expect(await check(fresh, later)).toEqual({ passed: false });
    });

    it.each(["/assign @alice", "@alice is working on this"])(
      "counts %j as alice's claim, whoever wrote it",
      async (body) => {
        const claim: Row = ["bob", 20, body];
        expect(await check(claim)).toEqual({ passed: false });
        expect(await check(claim, ["Alice", 10, "/unassign"])).toEqual({
          passed: true,
        });
        expect(await check(claim, ["bob", 10, "/unassign"])).toEqual({
          passed: false,
        });
        username = "Alice";
        expect(await check(claim)).toEqual({ passed: true });
      },
    );

    it("keeps `/assign @me` the commenter's own claim", async () => {
      expect(
        await check(["bob", 20, "/assign @me"], ["bob", 10, "/unassign"]),
      ).toEqual({ passed: true });
    });
  });

  it("returns passed:true when comments are normal discussion", async () => {
    const octokit = makeCommentsOctokit(
      vi.fn().mockResolvedValue({
        data: [
          { body: "This would be a nice feature." },
          { body: "I agree, we should add this." },
        ],
      }),
    );
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 2);
    expect(result.passed).toBe(true);
  });

  it("fetches only the first page for small comment counts", async () => {
    const listComments = vi.fn().mockResolvedValue({ data: [] });
    const octokit = makeCommentsOctokit(listComments);
    await checkNotClaimed(octokit, "owner", "repo", 1, 50);
    expect(listComments).toHaveBeenCalledTimes(1);
    expect(listComments).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, per_page: 100 }),
    );
  });

  it("fetches only the two newest pages for large comment counts", async () => {
    const listComments = vi.fn().mockResolvedValue({ data: [] });
    const octokit = makeCommentsOctokit(listComments);
    await checkNotClaimed(octokit, "owner", "repo", 1, 250);
    expect(listComments).toHaveBeenCalledTimes(2);
    expect(listComments).toHaveBeenCalledWith(
      expect.objectContaining({ page: 2 }),
    );
    expect(listComments).toHaveBeenCalledWith(
      expect.objectContaining({ page: 3 }),
    );
  });

  it("detects a claim on the second-to-last page", async () => {
    const listComments = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ body: "I'm working on this already" }],
      })
      .mockResolvedValueOnce({ data: [{ body: "Any update?" }] });
    const octokit = makeCommentsOctokit(listComments);
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 150);
    expect(result.passed).toBe(false);
  });

  it("fetches one page past a full last page so fresh claims aren't missed (#293)", async () => {
    // commentCount says 100 (1 page), but a claim landed as comment 101
    // after the prefetch. The full page-1 response signals a possible
    // page boundary crossing; the tail page must be fetched.
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      body: `comment ${i}`,
    }));
    const listComments = vi
      .fn()
      .mockResolvedValueOnce({ data: fullPage })
      .mockResolvedValueOnce({ data: [{ body: "I'll take this issue" }] });
    const octokit = makeCommentsOctokit(listComments);
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 100);
    expect(listComments).toHaveBeenCalledTimes(2);
    expect(listComments).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 2 }),
    );
    expect(result.passed).toBe(false);
  });

  it("does not fetch an extra page when the last page is short", async () => {
    const listComments = vi
      .fn()
      .mockResolvedValue({ data: [{ body: "normal discussion" }] });
    const octokit = makeCommentsOctokit(listComments);
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 50);
    expect(listComments).toHaveBeenCalledTimes(1);
    expect(result.passed).toBe(true);
  });

  it("returns passed:true and inconclusive:true on API error", async () => {
    const octokit = makeCommentsOctokit(
      vi.fn().mockRejectedValue(new Error("Network error")),
    );
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 5);
    expect(result.passed).toBe(true);
    expect(result.inconclusive).toBe(true);
    expect(result.reason).toContain("Network error");
  });

  it("propagates 401 auth errors instead of swallowing", async () => {
    const octokit = makeCommentsOctokit(
      vi.fn().mockRejectedValue(httpError(401, "Unauthorized")),
    );
    await expect(
      checkNotClaimed(octokit, "owner", "repo", 1, 3),
    ).rejects.toThrow("Unauthorized");
  });

  it("propagates 429 rate-limit errors instead of swallowing", async () => {
    const octokit = makeCommentsOctokit(
      vi.fn().mockRejectedValue(httpError(429, "API rate limit exceeded")),
    );
    await expect(
      checkNotClaimed(octokit, "owner", "repo", 1, 3),
    ).rejects.toThrow("rate limit");
  });

  it("returns passed:true when commentCount is zero (skips API)", async () => {
    const listComments = vi.fn();
    const octokit = makeCommentsOctokit(listComments);
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 0);
    expect(result.passed).toBe(true);
    expect(listComments).not.toHaveBeenCalled();
  });

  it("performs case insensitive matching on claim phrases", async () => {
    const octokit = makeCommentsOctokit(
      vi
        .fn()
        .mockResolvedValue({ data: [{ body: "WORKING ON IT right now" }] }),
    );
    const result = await checkNotClaimed(octokit, "owner", "repo", 1, 1);
    expect(result.passed).toBe(false);
  });
});

// ── checkUserMergedPRsInRepo ──────────────────────────────────────

describe("checkUserMergedPRsInRepo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default to a cache miss so the existing tests exercise the API path.
    sharedCache.getIfFresh.mockReturnValue(null);
  });

  it("short-circuits on a cache hit without calling the Search API (#162)", async () => {
    sharedCache.getIfFresh.mockReturnValue(7);
    const search = vi.fn();
    const octokit = makeMockOctokit({
      search: { issuesAndPullRequests: search },
    });
    const result = await checkUserMergedPRsInRepo(octokit, "owner", "repo");
    expect(result).toBe(7);
    expect(search).not.toHaveBeenCalled();
  });

  it("caches a successful count under the versioned key (#162)", async () => {
    const octokit = makeMockOctokit({
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 3, items: [{}, {}, {}] },
        }),
      },
    });
    await checkUserMergedPRsInRepo(octokit, "owner", "repo");
    expect(sharedCache.set).toHaveBeenCalledWith(
      "merged-prs:owner/repo",
      "",
      3,
    );
  });

  it("does not cache the result on a non-fatal API error (#162)", async () => {
    const octokit = makeMockOctokit({
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockRejectedValue(new Error("Search failed")),
      },
    });
    const result = await checkUserMergedPRsInRepo(octokit, "owner", "repo");
    expect(result).toBeNull();
    expect(sharedCache.set).not.toHaveBeenCalled();
  });

  it("returns the count when merged PRs are found", async () => {
    const octokit = makeMockOctokit({
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 3, items: [{}, {}, {}] },
        }),
      },
    });
    const result = await checkUserMergedPRsInRepo(octokit, "owner", "repo");
    expect(result).toBe(3);
  });

  it("returns 0 when no merged PRs are found", async () => {
    const octokit = makeMockOctokit({
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 0, items: [] },
        }),
      },
    });
    const result = await checkUserMergedPRsInRepo(octokit, "owner", "repo");
    expect(result).toBe(0);
  });

  it("returns null on API error (non-fatal, not cached, distinguishable from a real zero)", async () => {
    const octokit = makeMockOctokit({
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockRejectedValue(new Error("Search failed")),
      },
    });
    const result = await checkUserMergedPRsInRepo(octokit, "owner", "repo");
    expect(result).toBeNull();
  });

  it.each([
    ["succeeds", () => Promise.resolve({ data: { total_count: 1 } })],
    ["fails", () => Promise.reject(new Error("Search failed"))],
  ])("waits for budget and records the call when it %s", async (_n, reply) => {
    const steps: string[] = [];
    const tracker = {
      waitForBudget: async () => void steps.push("wait"),
      recordCall: () => void steps.push("record"),
    } as unknown as SearchBudgetTracker;
    const search = vi.fn(() => {
      steps.push("search");
      return reply();
    });
    await checkUserMergedPRsInRepo(
      makeMockOctokit({ search: { issuesAndPullRequests: search } }),
      "owner",
      "repo",
      tracker,
    );
    expect(steps).toEqual(["wait", "search", "record"]);
  });

  it("propagates 401 auth errors instead of returning 0", async () => {
    const octokit = makeMockOctokit({
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockRejectedValue(httpError(401, "Unauthorized")),
      },
    });
    await expect(
      checkUserMergedPRsInRepo(octokit, "owner", "repo"),
    ).rejects.toThrow("Unauthorized");
  });

  it("propagates 429 rate-limit errors instead of returning 0", async () => {
    const octokit = makeMockOctokit({
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockRejectedValue(httpError(429, "API rate limit exceeded")),
      },
    });
    await expect(
      checkUserMergedPRsInRepo(octokit, "owner", "repo"),
    ).rejects.toThrow("rate limit");
  });
});

// ── analyzeRequirements ───────────────────────────────────────────

describe("analyzeRequirements", () => {
  it("returns true for numbered steps + code blocks", () => {
    const body =
      "1. First step\n2. Second step\n```js\nconsole.log('hello');\n```\nPlease implement this.";
    expect(analyzeRequirements(body)).toBe(true);
  });

  it("returns false for keywords + length alone (#332)", () => {
    const body =
      "This feature should allow users to configure the output format. " +
      "We expect the CLI to accept a --format flag with values json, table, csv. " +
      "The default should be table. Users should be able to pipe output to other tools.";
    expect(analyzeRequirements(body)).toBe(false);
  });

  it("returns true for expected-vs-actual + a source file reference", () => {
    const body =
      "Running the command should print the version, but it prints unknown. " +
      "The lookup lives in src/core/utils.ts and reads argv[1] without resolving it.";
    expect(analyzeRequirements(body)).toBe(true);
  });

  it("returns false for a support question with a long body and 'should' (#332)", () => {
    const body =
      "Does the self-signed certificate work on your appliance? We have one and it should " +
      "be fine according to the docs, we want to know before rolling it out to the whole " +
      "fleet. Any pointers appreciated, thanks in advance for the help everyone.";
    expect(analyzeRequirements(body)).toBe(false);
  });

  it("returns true for numbered steps + expected-vs-actual", () => {
    const body =
      "We need a new feature that should handle edge cases properly. " +
      "1. Parse the input\n2. Validate the data\n" +
      "This must be backward compatible with the existing API. " +
      "Additional context: the system currently processes about 1000 requests per second.";
    expect(analyzeRequirements(body)).toBe(true);
  });

  it.each([
    ["Node.js", false],
    ["Next.js/Nuxt.js", false],
    ["Vue.js or Express.js", false],
    ["src/index.js", true],
    ["lib/chart.js/helpers.js and test/run.js", true],
    ["utils.ts", true],
  ])("naming %s as a code reference: %s (#430)", (name, expected) => {
    expect(
      analyzeRequirements(
        `It would be nice if this library could run on ${name} some day, please consider it.`,
      ),
    ).toBe(expected);
  });

  it.each([
    ["short", "This is broken. Please fix it."],
    ["short, though it names a file", "Please fix utils.ts, it is broken."],
    [
      "steps without expected-vs-actual",
      "1. Open the settings page\n2. Click on the save button\n3. It crashes",
    ],
    [
      "expected-vs-actual without steps",
      "The settings page should keep my changes but it loses them every time.",
    ],
  ])("returns false for a vague body: %s", (_name, body) => {
    expect(analyzeRequirements(body)).toBe(false);
  });

  it("returns false for empty/null body", () => {
    expect(analyzeRequirements("")).toBe(false);
    expect(analyzeRequirements(null as unknown as string)).toBe(false);
  });

  it("returns false for only 1 indicator", () => {
    // Only has length > 200, no steps/code/keywords
    const body =
      "Lorem ipsum dolor sit amet, consectetur adipiscing elit. " +
      "Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. " +
      "Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris " +
      "nisi ut aliquip ex ea commodo consequat.";
    expect(analyzeRequirements(body)).toBe(false);
  });
});

describe("commentClaimsIssue: offers to send the fix", () => {
  it.each([
    "I'm happy to open a src-only PR with golden cases.",
    "I can send this as a PR if that works.",
    "I'd love to contribute this myself and open a PR if accepted.",
    "I'm happy to have a go at this.",
    "I plan to make the focused reservation fix described here.",
    "Glad to submit a patch.",
    "Happy to send a PR for this.",
  ])("treats %j as a claim", (body) => {
    expect(commentClaimsIssue(body)).toBe(true);
  });

  it.each([
    "Happy to accept a PR for this!",
    "We'd be happy to review a PR.",
    "PRs welcome.",
    "Anyone willing to submit a PR is welcome.",
    "If someone is happy to send a PR, I'll review it.",
    "If you're keen to write a fix, see CONTRIBUTING.md",
    "<!-- If you're willing to submit a PR, please say so -->",
    "### Participation\n\n- [ ] I am willing to submit a pull request for this issue.",
    "> I'm happy to open a PR",
    "I'm not willing to send a PR, sorry.",
    "I'd be happy to submit a fix but I don't know Rust.",
    "I'd love to contribute this myself but don't have time right now.",
    "I can open it in VS Code but not in Vim.",
    "I can send it to you privately if you need the crash dump.",
    "Happy to give it a try if you push a build.",
  ])("does not treat the invitation %j as a claim", (body) => {
    expect(commentClaimsIssue(body)).toBe(false);
  });

  it("treats a checked issue-form offer as a claim", () => {
    expect(
      commentClaimsIssue("- [x] I'm willing to submit a PR to fix this issue"),
    ).toBe(true);
  });
});

describe("commentClaimsIssue: round-2 offer phrasings", () => {
  it.each([
    "We would be happy to submit a PR if this approach is welcome!",
    "We're happy to open a PR.",
    "Hi, I'd like to investigate and fix this issue.",
    "I'd love to tackle this.",
  ])("treats %j as a claim", (body) => {
    expect(commentClaimsIssue(body)).toBe(true);
  });

  it.each([
    "We would be happy to review a PR.",
    "We're not willing to send a PR for this.",
    "I'd like to investigate this further before anyone fixes it?",
  ])("does not treat %j as a claim", (body) => {
    expect(commentClaimsIssue(body)).toBe(false);
  });
});
