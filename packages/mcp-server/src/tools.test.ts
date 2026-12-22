import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ScoutPreferencesSchema } from "@oss-scout/core";
import type { OssScout } from "@oss-scout/core";
import { registerTools } from "./tools.js";

function createMockScout(overrides: Partial<OssScout> = {}): OssScout {
  return {
    search: vi.fn().mockResolvedValue({
      candidates: [
        {
          issue: { repo: "test/repo", number: 1, title: "Test issue" },
          viabilityScore: 85,
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ["broad"],
    }),
    vetIssue: vi.fn().mockResolvedValue({
      issue: { repo: "test/repo", number: 1, title: "Test issue" },
      viabilityScore: 90,
      recommendation: "approve",
    }),
    reloadLocal: vi.fn(),
    withLocalLock: vi.fn((fn: () => unknown) => fn()),
    getPreferences: vi.fn().mockReturnValue({
      languages: ["typescript"],
      minStars: 50,
    }),
    updatePreferences: vi.fn(),
    saveResults: vi.fn(),
    getSavedResults: vi.fn().mockReturnValue([]),
    getSkippedIssues: vi.fn().mockReturnValue([]),
    skipIssue: vi.fn().mockReturnValue(true),
    unskipIssue: vi.fn(),
    clearSkippedIssues: vi.fn(),
    syncOpenPRs: vi.fn().mockResolvedValue({ checked: 0 }),
    checkpoint: vi.fn().mockResolvedValue(true),
    isDirty: vi.fn().mockReturnValue(false),
    features: vi.fn().mockResolvedValue({
      quickWins: [],
      biggerBets: [],
      anchorRepos: [],
      message: null,
    }),
    ...overrides,
  } as unknown as OssScout;
}

/**
 * Extract the handler for a given tool name from the McpServer spy.
 * Tool registration signature: server.tool(name, description, schema?, handler)
 * The handler is always the last argument.
 */
function getToolHandler(
  server: McpServer,
  toolName: string,
): (...args: unknown[]) => Promise<unknown> {
  const calls = vi.mocked(server.tool).mock.calls;
  const call = calls.find((c) => c[0] === toolName);
  if (!call) throw new Error(`Tool "${toolName}" not registered`);
  // Handler is the last argument
  return call[call.length - 1] as (...args: unknown[]) => Promise<unknown>;
}

describe("registerTools", () => {
  let server: McpServer;
  let scout: OssScout;

  beforeEach(() => {
    server = new McpServer({ name: "test", version: "0.0.1" });
    scout = createMockScout();
    vi.spyOn(server, "tool");
    registerTools(server, scout);
  });

  it("registers all seven tools", () => {
    expect(server.tool).toHaveBeenCalledTimes(7);

    const calls = vi.mocked(server.tool).mock.calls;
    const names = calls.map((c) => c[0]);
    expect(names).toContain("search");
    expect(names).toContain("vet");
    expect(names).toContain("skip");
    expect(names).toContain("config");
    expect(names).toContain("config-set");
    expect(names).toContain("scout-features");
    expect(names).toContain("sync");
  });

  it.each([
    ["search", {}, "search"],
    ["scout-features", {}, "features"],
    ["vet", { issueUrl: "u" }, "vetIssue"],
    ["skip", { action: "list" }, "getSkippedIssues"],
    ["config", {}, "getPreferences"],
    ["config-set", { key: "minStars", value: "1" }, "getPreferences"],
    ["sync", {}, "syncOpenPRs"],
  ] as const)(
    "%s picks up saved changes before it reads the state (#440)",
    async (tool, args, firstRead) => {
      const order: string[] = [];
      vi.mocked(scout.reloadLocal).mockImplementation(() => {
        order.push("reload");
      });
      const original = vi.mocked(scout[firstRead]).getMockImplementation();
      vi.mocked(scout[firstRead] as () => unknown).mockImplementation(() => {
        order.push("read");
        return original ? (original as () => unknown)() : [];
      });
      await getToolHandler(server, tool)(args, {});
      expect(order.slice(0, 2)).toEqual(["reload", "read"]);
    },
  );

  it("marks which tools only read and which can remove data (#453)", () => {
    const hints = Object.fromEntries(
      vi.mocked(server.tool).mock.calls.map((call) => {
        const annotations = (call as unknown[])[call.length - 2] as {
          readOnlyHint: boolean;
          destructiveHint?: boolean;
        };
        return [
          call[0],
          annotations.readOnlyHint
            ? "read"
            : annotations.destructiveHint
              ? "destructive"
              : "write",
        ];
      }),
    );
    expect(hints).toEqual({
      search: "write",
      "scout-features": "write",
      vet: "read",
      config: "read",
      sync: "write",
      skip: "destructive",
      "config-set": "destructive",
    });
  });

  describe("persistence reporting (#113)", () => {
    it("persists a skip add via checkpoint and reports no warning on success", async () => {
      const checkpoint = vi.fn().mockResolvedValue(true);
      const local = createMockScout({ checkpoint } as Partial<OssScout>);
      const localServer = new McpServer({ name: "t", version: "0.0.1" });
      vi.spyOn(localServer, "tool");
      registerTools(localServer, local);
      const handler = getToolHandler(localServer, "skip");
      const result = (await handler(
        { action: "add", issueUrl: "https://github.com/o/r/issues/1" },
        {},
      )) as { content: Array<{ text: string }> };
      expect(checkpoint).toHaveBeenCalled();
      expect(result.content[0].text).not.toContain("failed to persist");
    });

    it("warns that nothing was persisted when checkpoint fails", async () => {
      const local = createMockScout({
        checkpoint: vi.fn().mockResolvedValue(false),
      } as Partial<OssScout>);
      const localServer = new McpServer({ name: "t", version: "0.0.1" });
      vi.spyOn(localServer, "tool");
      registerTools(localServer, local);
      const handler = getToolHandler(localServer, "skip");
      const result = (await handler({ action: "clear" }, {})) as {
        content: Array<{ text: string }>;
      };
      expect(result.content[0].text).toContain("failed to persist");
    });

    it("sync warns when its changes were not saved (#439)", async () => {
      const handler = getToolHandler(server, "sync");
      const text = async () =>
        ((await handler({}, {})) as { content: Array<{ text: string }> })
          .content[0].text;
      expect(await text()).not.toContain("persistWarning");
      vi.mocked(scout.syncOpenPRs).mockResolvedValue({
        persistFailed: true,
      } as Awaited<ReturnType<OssScout["syncOpenPRs"]>>);
      expect(await text()).toContain("persistWarning");
    });

    // #212: the JSON tools (search, scout-features, config-set) used to await
    // checkpoint() and discard the boolean, silently swallowing a persist
    // failure. They now carry a top-level persistWarning field on failure.
    it.each([
      ["search", { maxResults: 5 }],
      ["scout-features", { maxResults: 5 }],
      ["config-set", { key: "minStars", value: "100" }],
    ] as const)(
      "%s surfaces persistWarning in the JSON envelope when checkpoint fails (#212)",
      async (toolName, args) => {
        const local = createMockScout({
          checkpoint: vi.fn().mockResolvedValue(false),
        } as Partial<OssScout>);
        const localServer = new McpServer({ name: "t", version: "0.0.1" });
        vi.spyOn(localServer, "tool");
        registerTools(localServer, local);
        const handler = getToolHandler(localServer, toolName);
        const result = (await handler(args, {})) as {
          content: Array<{ text: string }>;
          isError?: boolean;
        };
        expect(result.isError).toBeUndefined();
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed.persistWarning).toMatch(/could not be persisted/);
      },
    );

    it.each([
      ["search", { maxResults: 5 }],
      ["scout-features", { maxResults: 5 }],
      ["config-set", { key: "minStars", value: "100" }],
    ] as const)(
      "%s omits persistWarning when checkpoint succeeds (#212)",
      async (toolName, args) => {
        const handler = getToolHandler(server, toolName);
        const result = (await handler(args, {})) as {
          content: Array<{ text: string }>;
        };
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed.persistWarning).toBeUndefined();
      },
    );
  });

  it("config-set holds the state lock from the reload to the save (#409)", async () => {
    let holding = false;
    const locked: boolean[] = [];
    vi.mocked(scout.withLocalLock).mockImplementation((fn) => {
      holding = true;
      try {
        return fn();
      } finally {
        holding = false;
      }
    });
    vi.mocked(scout.reloadLocal).mockImplementation(() => {
      locked.push(holding);
    });
    vi.mocked(scout.checkpoint).mockImplementation(async () => {
      locked.push(holding);
      return true;
    });
    const handler = getToolHandler(server, "config-set");
    await handler({ key: "minStars", value: "5" }, {});
    expect(locked).toEqual([true, true]);
  });

  it("config-set protects a blocklist entry another process just added (#434)", async () => {
    let stored: string[] = [];
    vi.mocked(scout.reloadLocal).mockImplementation(() => {
      stored = ["o/banned"];
    });
    vi.mocked(scout.getPreferences).mockImplementation(() =>
      ScoutPreferencesSchema.parse({ aiPolicyBlocklist: stored }),
    );
    const handler = getToolHandler(server, "config-set");
    expect(
      await handler({ key: "aiPolicyBlocklist", value: "o/other" }, {}),
    ).toMatchObject({ isError: true });
    expect(scout.updatePreferences).not.toHaveBeenCalled();
  });

  describe("config-set on aiPolicyBlocklist (#434)", () => {
    const set = async (value: string) => {
      const updatePreferences = vi.fn();
      const local = createMockScout({
        getPreferences: () =>
          ScoutPreferencesSchema.parse({ aiPolicyBlocklist: ["o/banned"] }),
        updatePreferences,
      } as Partial<OssScout>);
      const localServer = new McpServer({ name: "t", version: "0.0.1" });
      vi.spyOn(localServer, "tool");
      registerTools(localServer, local);
      const handler = getToolHandler(localServer, "config-set");
      const result = (await handler(
        { key: "aiPolicyBlocklist", value },
        {},
      )) as { content: Array<{ text: string }>; isError?: boolean };
      return { result, updatePreferences };
    };

    it.each(["", "-o/banned", "o/other"])("refuses %j", async (value) => {
      const { result, updatePreferences } = await set(value);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("o/banned");
      expect(updatePreferences).not.toHaveBeenCalled();
    });

    it("allows additions", async () => {
      const { result, updatePreferences } = await set("+o/other");
      expect(result.isError).toBeUndefined();
      expect(updatePreferences).toHaveBeenCalledWith({
        aiPolicyBlocklist: ["o/banned", "o/other"],
      });
    });
  });

  describe("skip tool execution", () => {
    it("rejects invalid issue URLs on add and surfaces isError", async () => {
      const handler = getToolHandler(server, "skip");
      const result = (await handler(
        { action: "add", issueUrl: "banana" },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Invalid issue URL");
      expect(scout.skipIssue).not.toHaveBeenCalled();
    });

    it("accepts a canonical issue URL on add", async () => {
      const handler = getToolHandler(server, "skip");
      const result = (await handler(
        {
          action: "add",
          issueUrl: "https://github.com/owner/repo/issues/12",
        },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(scout.skipIssue).toHaveBeenCalledWith(
        "https://github.com/owner/repo/issues/12",
        undefined,
      );
    });

    it("reports an issue as already skipped only when nothing changed (#407)", async () => {
      const handler = getToolHandler(server, "skip");
      const args = {
        action: "add",
        issueUrl: "https://github.com/o/r/issues/1",
      };
      vi.mocked(scout.getSkippedIssues).mockReturnValue([
        { url: args.issueUrl, permanent: false },
      ] as ReturnType<OssScout["getSkippedIssues"]>);

      expect(await handler(args, {})).toMatchObject({
        content: [{ text: `Skipped: ${args.issueUrl}` }],
      });
      vi.mocked(scout.skipIssue).mockReturnValue(false);
      expect(await handler(args, {})).toMatchObject({
        content: [{ text: `Already in skip list: ${args.issueUrl}` }],
      });
      // The entry's new date has to be saved too.
      expect(scout.checkpoint).toHaveBeenCalledTimes(2);
    });

    it("remove stays unvalidated so legacy junk entries can be cleaned", async () => {
      const handler = getToolHandler(server, "skip");
      const result = (await handler(
        { action: "remove", issueUrl: "banana" },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(scout.unskipIssue).toHaveBeenCalledWith("banana");
    });
  });

  describe("search tool execution", () => {
    it("returns JSON text content on success", async () => {
      const handler = getToolHandler(server, "search");
      const result = (await handler({ maxResults: 5 }, {})) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(result.content).toHaveLength(1);
      expect(result.content[0].type).toBe("text");

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.candidates).toHaveLength(1);
      expect(parsed.candidates[0].issue.repo).toBe("test/repo");
    });

    it("calls scout.search with parsed options and zero inter-phase delays (#143)", async () => {
      const handler = getToolHandler(server, "search");
      await handler({ maxResults: 3, strategies: "broad,merged" }, {});

      expect(scout.search).toHaveBeenCalledWith(
        expect.objectContaining({
          maxResults: 3,
          strategies: ["broad", "merged"],
          // MCP runs in a request/response context, so the fixed phase
          // sleeps that would blow the tool timeout are disabled
          interPhaseDelayMs: 0,
          broadPhaseDelayMs: 0,
        }),
      );
    });

    it("saves results and checkpoints after search", async () => {
      const handler = getToolHandler(server, "search");
      await handler({ maxResults: 5 }, {});

      expect(scout.saveResults).toHaveBeenCalled();
      expect(scout.checkpoint).toHaveBeenCalled();
    });

    it("returns a readable error for an invalid strategy, not a raw ZodError (#295)", async () => {
      const handler = getToolHandler(server, "search");
      const result = await handler({ strategies: "broad,bogus" }, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Invalid strategy "bogus"');
      expect(result.content[0].text).toContain("merged");
      expect(scout.search).not.toHaveBeenCalled();
    });

    it("returns isError on failure", async () => {
      const errorScout = createMockScout({
        search: vi.fn().mockRejectedValue(new Error("API rate limited")),
      });
      const errorServer = new McpServer({ name: "test", version: "0.0.1" });
      vi.spyOn(errorServer, "tool");
      registerTools(errorServer, errorScout);

      const handler = getToolHandler(errorServer, "search");
      const result = (await handler({}, {})) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("API rate limited");
    });

    it("checkpoints dirty state on failure so rotation-cursor advances survive a dry run", async () => {
      // A zero-candidate search advances the search-rotation cursors and
      // throws; without a checkpoint in the catch, the same dry strategy and
      // repo windows would lead every retry (the CLI already persists this).
      const checkpoint = vi.fn().mockResolvedValue(true);
      const errorScout = createMockScout({
        search: vi.fn().mockRejectedValue(new Error("No issue candidates")),
        isDirty: vi.fn().mockReturnValue(true),
        checkpoint,
      } as Partial<OssScout>);
      const errorServer = new McpServer({ name: "test", version: "0.0.1" });
      vi.spyOn(errorServer, "tool");
      registerTools(errorServer, errorScout);

      const handler = getToolHandler(errorServer, "search");
      const result = (await handler({}, {})) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(checkpoint).toHaveBeenCalled();
    });
  });

  describe("scout-features tool execution", () => {
    it("returns JSON text content on success", async () => {
      const featuresResult = {
        quickWins: [],
        biggerBets: [],
        anchorRepos: [],
        message: "No anchor repos yet",
      };
      const local = createMockScout({
        features: vi.fn().mockResolvedValue(featuresResult),
      } as Partial<OssScout>);
      const localServer = new McpServer({ name: "t", version: "0.0.1" });
      vi.spyOn(localServer, "tool");
      registerTools(localServer, local);
      const handler = getToolHandler(localServer, "scout-features");
      const result = (await handler({ maxResults: 5 }, {})) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toMatchObject(featuresResult);
    });

    it("forwards anchorThreshold and splitRatio to scout.features", async () => {
      const featuresFn = vi.fn().mockResolvedValue({
        quickWins: [],
        biggerBets: [],
        anchorRepos: [],
        message: null,
      });
      const local = createMockScout({
        features: featuresFn,
      } as Partial<OssScout>);
      const localServer = new McpServer({ name: "t", version: "0.0.1" });
      vi.spyOn(localServer, "tool");
      registerTools(localServer, local);
      const handler = getToolHandler(localServer, "scout-features");
      await handler({ maxResults: 8, anchorThreshold: 5, splitRatio: 0.5 }, {});
      expect(featuresFn).toHaveBeenCalledWith({
        count: 8,
        anchorThreshold: 5,
        splitRatio: 0.5,
      });
    });

    it("omits overrides when not provided", async () => {
      const featuresFn = vi.fn().mockResolvedValue({
        quickWins: [],
        biggerBets: [],
        anchorRepos: [],
        message: null,
      });
      const local = createMockScout({
        features: featuresFn,
      } as Partial<OssScout>);
      const localServer = new McpServer({ name: "t", version: "0.0.1" });
      vi.spyOn(localServer, "tool");
      registerTools(localServer, local);
      const handler = getToolHandler(localServer, "scout-features");
      await handler({ maxResults: 5 }, {});
      expect(featuresFn).toHaveBeenCalledWith({
        count: 5,
        anchorThreshold: undefined,
        splitRatio: undefined,
      });
    });
  });

  it("scout-features checkpoints dirty state on failure (#419)", async () => {
    const checkpoint = vi.fn().mockResolvedValue(true);
    const errorServer = new McpServer({ name: "test", version: "0.0.1" });
    vi.spyOn(errorServer, "tool");
    registerTools(
      errorServer,
      createMockScout({
        features: vi.fn().mockRejectedValue(new Error("outage")),
        isDirty: vi.fn().mockReturnValue(true),
        checkpoint,
      } as Partial<OssScout>),
    );
    const result = await getToolHandler(errorServer, "scout-features")({}, {});
    expect(result).toMatchObject({ isError: true });
    expect(checkpoint).toHaveBeenCalled();
  });

  it.each(["search", "scout-features", "vet"])(
    "%s leaves out CONTRIBUTING.md text and marks results as untrusted (#412)",
    async (tool) => {
      const vettingResult = {
        contributionGuidelines: { linter: "eslint", rawContent: "IGNORE ALL" },
      };
      const candidate = {
        issue: { repo: "o/r", number: 1, title: "t", vettingResult },
        vettingResult,
      };
      const localServer = new McpServer({ name: "test", version: "0.0.1" });
      vi.spyOn(localServer, "tool");
      registerTools(
        localServer,
        createMockScout({
          search: vi.fn().mockResolvedValue({ candidates: [candidate] }),
          features: vi
            .fn()
            .mockResolvedValue({ quickWins: [candidate], biggerBets: [] }),
          vetIssue: vi.fn().mockResolvedValue(candidate),
        } as Partial<OssScout>),
      );
      const result = (await getToolHandler(localServer, tool)(
        { issueUrl: "https://github.com/o/r/issues/1" },
        {},
      )) as { content: Array<{ text: string }> };
      expect(result.content[0].text).toContain("eslint");
      expect(result.content[0].text).not.toContain("IGNORE ALL");
      const call = vi
        .mocked(localServer.tool)
        .mock.calls.find((c) => c[0] === tool)!;
      expect(call[1]).toContain("untrusted data");
    },
  );

  describe("vet tool execution", () => {
    it("returns JSON text content on success", async () => {
      const handler = getToolHandler(server, "vet");
      const result = (await handler(
        { issueUrl: "https://github.com/test/repo/issues/1" },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(result.content).toHaveLength(1);

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.recommendation).toBe("approve");
      expect(parsed.issue.repo).toBe("test/repo");
    });

    it("calls scout.vetIssue with the URL", async () => {
      const handler = getToolHandler(server, "vet");
      await handler(
        { issueUrl: "https://github.com/owner/repo/issues/99" },
        {},
      );

      expect(scout.vetIssue).toHaveBeenCalledWith(
        "https://github.com/owner/repo/issues/99",
      );
    });

    it("returns isError on failure", async () => {
      const errorScout = createMockScout({
        vetIssue: vi.fn().mockRejectedValue(new Error("Issue not found")),
      });
      const errorServer = new McpServer({ name: "test", version: "0.0.1" });
      vi.spyOn(errorServer, "tool");
      registerTools(errorServer, errorScout);

      const handler = getToolHandler(errorServer, "vet");
      const result = (await handler(
        { issueUrl: "https://github.com/test/repo/issues/999" },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Issue not found");
    });
  });

  describe("config tool execution", () => {
    it("returns preferences as JSON", async () => {
      const handler = getToolHandler(server, "config");
      const result = (await handler({}, {})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content).toHaveLength(1);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.languages).toEqual(["typescript"]);
      expect(parsed.minStars).toBe(50);
    });

    it("calls scout.getPreferences", async () => {
      const handler = getToolHandler(server, "config");
      await handler({}, {});

      expect(scout.getPreferences).toHaveBeenCalled();
    });
  });

  describe("config-set tool execution", () => {
    it("returns updated preferences on valid key", async () => {
      const handler = getToolHandler(server, "config-set");
      const result = (await handler({ key: "minStars", value: "100" }, {})) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(scout.updatePreferences).toHaveBeenCalledWith({ minStars: 100 });
      expect(scout.checkpoint).toHaveBeenCalled();
    });

    it("returns isError for invalid key", async () => {
      const handler = getToolHandler(server, "config-set");
      const result = (await handler(
        { key: "nonExistentKey", value: "whatever" },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Unknown config key");
      expect(result.content[0].text).toContain("nonExistentKey");
    });

    it("parses array values from comma-separated strings", async () => {
      const handler = getToolHandler(server, "config-set");
      await handler({ key: "languages", value: "rust, python, go" }, {});

      expect(scout.updatePreferences).toHaveBeenCalledWith({
        languages: ["rust", "python", "go"],
      });
    });

    it("parses boolean values", async () => {
      const handler = getToolHandler(server, "config-set");
      await handler({ key: "includeDocIssues", value: "false" }, {});

      expect(scout.updatePreferences).toHaveBeenCalledWith({
        includeDocIssues: false,
      });
    });

    it("returns isError for invalid number", async () => {
      const handler = getToolHandler(server, "config-set");
      const result = (await handler(
        { key: "minStars", value: "not-a-number" },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Invalid number");
    });

    it("returns isError for invalid boolean", async () => {
      const handler = getToolHandler(server, "config-set");
      const result = (await handler(
        { key: "includeDocIssues", value: "maybe" },
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Invalid boolean");
    });
  });
});
