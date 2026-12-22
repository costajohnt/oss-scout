import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { ScoutStateSchema } from "./schemas.js";
import type { ScoutState } from "./schemas.js";

let tempDir: string;

vi.mock("./utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils.js")>()),
  getDataDir: () => tempDir,
}));

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));

const { GistStateStore, mergeStates } = await import("./gist-state-store.js");
const logger = await import("./logger.js");

function makeState(overrides: Partial<ScoutState> = {}): ScoutState {
  return ScoutStateSchema.parse({ version: 1, ...overrides });
}

function makeOctokit(overrides: Record<string, unknown> = {}) {
  return {
    gists: {
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      list: vi.fn(),
      ...overrides,
    },
  };
}

function gistResponse(state: ScoutState, id = "gist-123") {
  return {
    data: {
      id,
      files: {
        "state.json": { content: JSON.stringify(state) },
      },
    },
  };
}

describe("GistStateStore", () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-scout-gist-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("bootstrap", () => {
    it("creates a new gist when none exists", async () => {
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "new-gist-id" } }),
      });

      const store = new GistStateStore(octokit);
      const result = await store.bootstrap();

      expect(result.created).toBe(true);
      expect(result.gistId).toBe("new-gist-id");
      expect(result.state.version).toBe(1);
      expect(result.degraded).toBeUndefined();
      expect(octokit.gists.create).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "oss-scout-state",
          public: false,
        }),
      );
    });

    it("finds existing gist via search", async () => {
      const state = makeState({ preferences: { githubUsername: "testuser" } });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [
            { id: "other-gist", description: "something-else" },
            { id: "found-gist", description: "oss-scout-state" },
          ],
        }),
        get: vi.fn().mockResolvedValue(gistResponse(state, "found-gist")),
      });

      const store = new GistStateStore(octokit);
      const result = await store.bootstrap();

      expect(result.created).toBe(false);
      expect(result.gistId).toBe("found-gist");
      expect(result.state.preferences.githubUsername).toBe("testuser");
    });

    it("uses cached gist ID from local file", async () => {
      fs.writeFileSync(path.join(tempDir, "gist-id"), "cached-id\n");
      const state = makeState();
      const octokit = makeOctokit({
        get: vi.fn().mockResolvedValue(gistResponse(state, "cached-id")),
      });

      const store = new GistStateStore(octokit);
      const result = await store.bootstrap();

      expect(result.created).toBe(false);
      expect(result.gistId).toBe("cached-id");
      expect(octokit.gists.list).not.toHaveBeenCalled();
    });

    it("falls back to search when cached gist ID is invalid", async () => {
      fs.writeFileSync(path.join(tempDir, "gist-id"), "stale-id\n");
      const state = makeState();
      const notFound = Object.assign(new Error("Not Found"), { status: 404 });
      const octokit = makeOctokit({
        get: vi
          .fn()
          .mockRejectedValueOnce(notFound)
          .mockResolvedValueOnce(gistResponse(state, "found-gist")),
        list: vi.fn().mockResolvedValue({
          data: [{ id: "found-gist", description: "oss-scout-state" }],
        }),
      });

      const store = new GistStateStore(octokit);
      const result = await store.bootstrap();

      expect(result.gistId).toBe("found-gist");
      expect(octokit.gists.list).toHaveBeenCalled();
    });

    it("seeds the new gist from the local cache when the old gist was deleted (#410)", async () => {
      fs.writeFileSync(path.join(tempDir, "gist-id"), "deleted-id\n");
      const cachePath = path.join(tempDir, "state-cache.json");
      fs.writeFileSync(
        cachePath,
        JSON.stringify(
          makeState({
            preferences: { githubUsername: "alice" },
            starredRepos: ["o/r"],
            gistId: "deleted-id",
          }),
        ),
      );
      const octokit = makeOctokit({
        get: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("Not Found"), { status: 404 }),
          ),
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "new-id" } }),
      });

      const result = await new GistStateStore(octokit).bootstrap();

      expect(result).toMatchObject({ gistId: "new-id", created: true });
      const pushed = JSON.parse(
        octokit.gists.create.mock.calls[0][0].files["state.json"].content,
      );
      const cached = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
      for (const state of [result.state, pushed, cached]) {
        expect(state.preferences.githubUsername).toBe("alice");
        expect(state.starredRepos).toEqual(["o/r"]);
        expect(state.gistId).toBeUndefined();
      }
    });

    it("does not replace a state cache it cannot read (#438)", async () => {
      const cachePath = path.join(tempDir, "state-cache.json");
      fs.writeFileSync(cachePath, "precious");
      fs.chmodSync(cachePath, 0o000);
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "new-id" } }),
      });

      const result = await new GistStateStore(octokit).bootstrap();

      expect(result.gistId).toBe("new-id");
      fs.chmodSync(cachePath, 0o600);
      expect(fs.readFileSync(cachePath, "utf-8")).toBe("precious");
    });

    it.each([
      ["a known gist id", "gist-1\n"],
      ["a gist found by search", ""],
    ])(
      "keeps unsynced changes from the cache next to the gist's own, with %s",
      async (_name, gistIdFile) => {
        const pr = (n: number) => ({
          url: `https://github.com/x/y/pull/${n}`,
          title: "t",
          mergedAt: "2026-06-01T00:00:00Z",
        });
        fs.writeFileSync(path.join(tempDir, "gist-id"), gistIdFile);
        fs.writeFileSync(
          path.join(tempDir, "state-cache.json"),
          JSON.stringify(makeState({ mergedPRs: [pr(1)] })),
        );
        const octokit = makeOctokit({
          list: vi.fn().mockResolvedValue({
            data: [{ id: "gist-1", description: "oss-scout-state" }],
          }),
          get: vi
            .fn()
            .mockResolvedValue(gistResponse(makeState({ mergedPRs: [pr(2)] }))),
        });

        const { state } = await new GistStateStore(octokit).bootstrap();

        expect(state.mergedPRs.map((p) => p.url).sort()).toEqual([
          pr(1).url,
          pr(2).url,
        ]);
        // Whichever way the gist was found, the next run knows its id.
        expect(fs.readFileSync(path.join(tempDir, "gist-id"), "utf-8")).toBe(
          "gist-1\n",
        );
      },
    );

    it("adopts the gist when only the reply to creating it was lost (#450)", async () => {
      const create = vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("socket hang up"), { status: 500 }),
        );
      const list = vi
        .fn()
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValue({
          data: [{ id: "made-it", description: "oss-scout-state" }],
        });
      const octokit = makeOctokit({
        create,
        list,
        get: vi.fn().mockResolvedValue(gistResponse(makeState(), "made-it")),
      });

      const result = await new GistStateStore(octokit).bootstrap();

      expect(result.gistId).toBe("made-it");
      expect(result.degraded).toBeUndefined();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("stops searching after a short page (account fully scanned)", async () => {
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [{ id: "g1", description: "other1" }],
        }),
        create: vi.fn().mockResolvedValue({ data: { id: "new-id" } }),
      });

      const store = new GistStateStore(octokit);
      const result = await store.bootstrap();

      // One short page proves every gist was seen; no duplicate-risk warning
      expect(octokit.gists.list).toHaveBeenCalledTimes(1);
      expect(result.created).toBe(true);
      expect(vi.mocked(logger.warn)).not.toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining("the account has more"),
      );
    });

    it("scans 10 full pages, then warns about duplicate risk before creating", async () => {
      const fullPage = {
        data: Array.from({ length: 100 }, (_, i) => ({
          id: `g${i}`,
          description: "other",
        })),
      };
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue(fullPage),
        create: vi.fn().mockResolvedValue({ data: { id: "new-id" } }),
      });

      const store = new GistStateStore(octokit);
      const result = await store.bootstrap();

      expect(octokit.gists.list).toHaveBeenCalledTimes(10);
      expect(result.created).toBe(true);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining("the account has more"),
      );
    });

    it("writes gist ID to local cache on bootstrap", async () => {
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "new-gist-id" } }),
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      const cached = fs
        .readFileSync(path.join(tempDir, "gist-id"), "utf-8")
        .trim();
      expect(cached).toBe("new-gist-id");
    });

    it("writes state cache on bootstrap", async () => {
      const state = makeState({
        preferences: { githubUsername: "cached-user" },
      });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [{ id: "gist-1", description: "oss-scout-state" }],
        }),
        get: vi.fn().mockResolvedValue(gistResponse(state, "gist-1")),
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      const cachePath = path.join(tempDir, "state-cache.json");
      expect(fs.existsSync(cachePath)).toBe(true);
      const cached = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
      expect(cached.preferences.githubUsername).toBe("cached-user");
    });

    it("falls back to the local cache when a found gist has unparseable content (data-loss guard #162)", async () => {
      // Seed a local cache so the fallback has something to return.
      const cachedState = makeState({
        preferences: { githubUsername: "cached-user" },
      });
      fs.writeFileSync(
        path.join(tempDir, "state-cache.json"),
        JSON.stringify(cachedState),
      );

      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [{ id: "found-gist", description: "oss-scout-state" }],
        }),
        // The gist exists but its state.json is corrupt, so fetchGistState
        // returns null — we must NOT create a new gist (that would orphan the
        // user's real state); fall back to cache in degraded mode instead.
        get: vi.fn().mockResolvedValue({
          data: {
            id: "found-gist",
            files: { "state.json": { content: "{ not valid json" } },
          },
        }),
        create: vi.fn(),
      });

      const store = new GistStateStore(octokit);
      const result = await store.bootstrap();

      expect(result.degraded).toBe(true);
      expect(result.state.preferences.githubUsername).toBe("cached-user");
      expect(octokit.gists.create).not.toHaveBeenCalled();
    });

    describe("degraded mode", () => {
      it("falls back to local cache on API failure", async () => {
        const cachedState = makeState({
          preferences: { githubUsername: "cached" },
        });
        fs.writeFileSync(
          path.join(tempDir, "state-cache.json"),
          JSON.stringify(cachedState),
        );
        fs.writeFileSync(path.join(tempDir, "gist-id"), "old-id\n");

        const octokit = makeOctokit({
          get: vi
            .fn()
            .mockRejectedValueOnce(new Error("Network error"))
            .mockResolvedValue(gistResponse(makeState())),
          update: vi.fn().mockResolvedValue({ data: { id: "old-id" } }),
        });

        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();

        expect(result.degraded).toBe(true);
        expect(result.state.preferences.githubUsername).toBe("cached");
        expect(result.gistId).toBe("old-id");
        // The network is back: this run can still sync.
        expect(await store.push(result.state)).toBe(true);
      });

      it("returns fresh state when no cache and API fails", async () => {
        const octokit = makeOctokit({
          get: vi.fn().mockRejectedValue(new Error("Network error")),
          list: vi.fn().mockRejectedValue(new Error("Network error")),
        });

        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();

        expect(result.degraded).toBe(true);
        expect(result.gistId).toBe("");
        expect(result.state.version).toBe(1);
      });

      it("propagates 401 (does NOT fall back to cache silently)", async () => {
        // Pre-seed a cache so we can verify it's NOT used as the fallback.
        const sentinelCache = makeState({
          preferences: { githubUsername: "should-not-be-used" },
        });
        fs.writeFileSync(
          path.join(tempDir, "state-cache.json"),
          JSON.stringify(sentinelCache),
        );
        const authErr = Object.assign(new Error("Bad credentials"), {
          status: 401,
        });
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(authErr),
        });

        const store = new GistStateStore(octokit);
        await expect(store.bootstrap()).rejects.toThrow("Bad credentials");
        // Verify cache was not consumed as a side-effect-of-throwing.
        expect(store.getGistId()).toBeNull();
      });

      it("propagates 401 from cached-gist-ID fetch (not just the search path)", async () => {
        // Steady-state regression: any user past their first run has a cached
        // gist-id. A 401 on get-by-id must propagate, not silently fall through
        // to search-and-create-a-new-empty-gist.
        fs.writeFileSync(path.join(tempDir, "gist-id"), "stale-id\n");
        const authErr = Object.assign(new Error("Bad credentials"), {
          status: 401,
        });
        const create = vi.fn();
        const octokit = makeOctokit({
          get: vi.fn().mockRejectedValue(authErr),
          list: vi.fn().mockResolvedValue({ data: [] }),
          create,
        });

        const store = new GistStateStore(octokit);
        await expect(store.bootstrap()).rejects.toThrow("Bad credentials");
        // Critical: must NOT have created a new gist as a side effect of swallowing.
        expect(create).not.toHaveBeenCalled();
      });

      it("falls back to cache on rate-limit (offline mode is desirable)", async () => {
        // Rate-limit recovery deliberately stays as cache fallback so the
        // user can keep working until the limit resets.
        const cachedState = makeState({
          preferences: { githubUsername: "cached-during-ratelimit" },
        });
        fs.writeFileSync(
          path.join(tempDir, "state-cache.json"),
          JSON.stringify(cachedState),
        );
        const rateErr = Object.assign(new Error("API rate limit exceeded"), {
          status: 429,
        });
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(rateErr),
        });

        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();

        expect(result.degraded).toBe(true);
        expect(result.degradedReason).toBe("rate_limit");
        expect(result.state.preferences.githubUsername).toBe(
          "cached-during-ratelimit",
        );
      });

      it("classifies a 5xx server error as 'server'", async () => {
        const serverErr = Object.assign(new Error("Bad gateway"), {
          status: 502,
        });
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(serverErr),
        });
        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();
        expect(result.degraded).toBe(true);
        expect(result.degradedReason).toBe("server");
      });

      it("classifies a 403+rate-limit-message as 'rate_limit'", async () => {
        const abuseErr = Object.assign(
          new Error("You have exceeded a secondary rate limit"),
          { status: 403 },
        );
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(abuseErr),
        });
        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();
        expect(result.degradedReason).toBe("rate_limit");
      });

      it("classifies a 403+abuse-detection-message as 'rate_limit'", async () => {
        // GitHub's older abuse-detection 403s use this phrasing without the
        // "rate limit" substring — resolveErrorCode in errors.ts handles both;
        // the classifier must too.
        const abuseErr = Object.assign(
          new Error("You have triggered an abuse detection mechanism"),
          { status: 403 },
        );
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(abuseErr),
        });
        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();
        expect(result.degradedReason).toBe("rate_limit");
      });

      it("classifies a network error (ENOTFOUND) as 'network'", async () => {
        const netErr = Object.assign(
          new Error("getaddrinfo ENOTFOUND api.github.com"),
          {
            code: "ENOTFOUND",
          },
        );
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(netErr),
        });
        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();
        expect(result.degradedReason).toBe("network");
      });

      it("classifies a Node fetch failure as 'network'", async () => {
        // Node 18+ undici-backed fetch errors arrive as `Error: fetch failed`
        // with no .status and no .code (cause is on err.cause).
        const fetchErr = new Error("fetch failed");
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(fetchErr),
        });
        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();
        expect(result.degradedReason).toBe("network");
      });

      it("classifies an unrecognized error as 'unknown'", async () => {
        const octokit = makeOctokit({
          list: vi.fn().mockRejectedValue(new Error("Something weird")),
        });
        const store = new GistStateStore(octokit);
        const result = await store.bootstrap();
        expect(result.degradedReason).toBe("unknown");
      });
    });
  });

  describe("push", () => {
    it("updates gist and writes local cache", async () => {
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "gist-1" } }),
        update: vi.fn().mockResolvedValue({ data: { id: "gist-1" } }),
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      const newState = makeState({ preferences: { githubUsername: "pushed" } });
      const ok = await store.push(newState);

      expect(ok).toBe(true);
      expect(octokit.gists.update).toHaveBeenCalledWith(
        expect.objectContaining({ gist_id: "gist-1" }),
      );
      const cached = JSON.parse(
        fs.readFileSync(path.join(tempDir, "state-cache.json"), "utf-8"),
      );
      expect(cached.preferences.githubUsername).toBe("pushed");
    });

    it("returns false when no gist ID", async () => {
      const octokit = makeOctokit();
      const store = new GistStateStore(octokit);

      const ok = await store.push(makeState());

      expect(ok).toBe(false);
    });

    it("refuses to write a state that exceeds the 900KB gist limit (#162)", async () => {
      const update = vi.fn().mockResolvedValue({ data: { id: "gist-1" } });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [{ id: "gist-1", description: "oss-scout-state" }],
        }),
        get: vi.fn().mockResolvedValue(gistResponse(makeState(), "gist-1")),
        update,
      });
      const store = new GistStateStore(octokit);
      await store.bootstrap();

      // One saved result with a >900KB title pushes the serialized state past
      // the guard threshold.
      const huge = makeState({
        savedResults: [
          {
            issueUrl: "https://github.com/a/b/issues/1",
            repo: "a/b",
            number: 1,
            title: "x".repeat(1_000_000),
            labels: [],
            recommendation: "approve" as const,
            viabilityScore: 80,
            searchPriority: "normal",
            firstSeenAt: "2026-06-01T00:00:00Z",
            lastSeenAt: "2026-06-01T00:00:00Z",
            lastScore: 80,
          },
        ],
      });

      const ok = await store.push(huge);

      expect(ok).toBe(false);
      expect(update).not.toHaveBeenCalled();
    });

    it("does not overwrite a remote whose content fails validation (#286)", async () => {
      // The remote may hold a newer state version or recoverable corruption;
      // push must fail (keeping the local cache) rather than clobber it.
      const goodState = makeState();
      const update = vi.fn().mockResolvedValue({ data: { id: "gist-1" } });
      const get = vi
        .fn()
        // Bootstrap sees valid content so the store binds to gist-1...
        .mockResolvedValueOnce(gistResponse(goodState, "gist-1"))
        // ...but by push time the remote no longer parses.
        .mockResolvedValue({
          data: {
            id: "gist-1",
            files: { "state.json": { content: "{ not valid json" } },
          },
        });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [{ id: "gist-1", description: "oss-scout-state" }],
        }),
        get,
        update,
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      const localState = makeState({
        preferences: { githubUsername: "local-only" },
      });
      const ok = await store.push(localState);

      expect(ok).toBe(false);
      expect(update).not.toHaveBeenCalled();
      // Local cache still captured the change.
      const cached = JSON.parse(
        fs.readFileSync(path.join(tempDir, "state-cache.json"), "utf-8"),
      );
      expect(cached.preferences.githubUsername).toBe("local-only");
    });

    it("still pushes when the remote gist has no state file yet (missing ≠ invalid, #286)", async () => {
      const update = vi.fn().mockResolvedValue({ data: { id: "gist-1" } });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "gist-1" } }),
        get: vi.fn().mockResolvedValue({
          data: { id: "gist-1", files: {} },
        }),
        update,
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      const ok = await store.push(makeState());
      expect(ok).toBe(true);
      expect(update).toHaveBeenCalled();
    });

    it("merges the concurrent remote state before writing, not last-writer-wins (#117)", async () => {
      // A second machine pushed a merged PR the local copy never saw
      const remoteState = makeState({
        mergedPRs: [
          {
            url: "https://github.com/x/y/pull/99",
            title: "from other machine",
            mergedAt: "2026-06-01T00:00:00Z",
          },
        ],
      });
      const update = vi.fn().mockResolvedValue({ data: { id: "gist-1" } });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [{ id: "gist-1", description: "oss-scout-state" }],
        }),
        get: vi.fn().mockResolvedValue(gistResponse(remoteState, "gist-1")),
        update,
      });

      const store = new GistStateStore(octokit);
      octokit.gists.get.mockResolvedValueOnce(gistResponse(makeState()));
      await store.bootstrap();

      // Local push adds a different PR; the remote one must survive
      const localState = makeState({
        mergedPRs: [
          {
            url: "https://github.com/x/y/pull/1",
            title: "from this machine",
            mergedAt: "2026-06-02T00:00:00Z",
          },
        ],
      });
      const ok = await store.push(localState);
      expect(ok).toBe(true);

      const written = JSON.parse(
        update.mock.calls.at(-1)![0].files["state.json"].content,
      );
      const urls = written.mergedPRs.map((p: { url: string }) => p.url);
      expect(urls).toContain("https://github.com/x/y/pull/99");
      expect(urls).toContain("https://github.com/x/y/pull/1");
      const cached = JSON.parse(
        fs.readFileSync(path.join(tempDir, "state-cache.json"), "utf-8"),
      );
      expect(cached.mergedPRs).toEqual(written.mergedPRs);
    });

    it("keeps this machine's persistence when merging the gist", async () => {
      const update = vi.fn().mockResolvedValue({ data: { id: "gist-1" } });
      const store = new GistStateStore(
        makeOctokit({
          list: vi.fn().mockResolvedValue({
            data: [{ id: "gist-1", description: "oss-scout-state" }],
          }),
          get: vi.fn().mockResolvedValue(gistResponse(makeState(), "gist-1")),
          update,
        }),
      );
      await store.bootstrap();

      const mine = ScoutStateSchema.parse({
        version: 1,
        preferences: { persistence: "gist" },
      });
      // Set later elsewhere, so a plain merge would take it.
      const theirs = ScoutStateSchema.parse({
        version: 1,
        preferencesUpdatedAt: "2026-06-05T00:00:00.000Z",
        preferenceTimestamps: {
          asOf: "2026-06-05T00:00:00.000Z",
          keys: { persistence: "2026-06-05T00:00:00.000Z" },
        },
      });
      store["octokit"].gists.get = vi
        .fn()
        .mockResolvedValue(gistResponse(theirs, "gist-1"));
      await store.push(mine);

      const written = JSON.parse(
        update.mock.calls[0][0].files["state.json"].content,
      ) as ScoutState;
      expect(written.preferences.persistence).toBe("gist");
    });

    it("keeps changes that another process's failed push left in the cache", async () => {
      const get = vi
        .fn()
        .mockResolvedValue(gistResponse(makeState(), "gist-1"));
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({
          data: [{ id: "gist-1", description: "oss-scout-state" }],
        }),
        get,
        update: vi.fn().mockResolvedValue({ data: { id: "gist-1" } }),
      });
      const [one, two] = [
        new GistStateStore(octokit),
        new GistStateStore(octokit),
      ];
      await one.bootstrap();
      const { state } = await two.bootstrap();

      const url = "https://github.com/x/y/pull/1";
      get.mockRejectedValueOnce(
        Object.assign(new Error("refused"), { status: 401 }),
      );
      await expect(
        one.push(
          makeState({
            mergedPRs: [{ url, title: "t", mergedAt: "2026-06-02T00:00:00Z" }],
          }),
        ),
      ).rejects.toThrow("refused");
      expect(await two.push(state)).toBe(true);

      const next = await new GistStateStore(octokit).bootstrap();
      expect(next.state.mergedPRs.map((p) => p.url)).toEqual([url]);
    });

    it("returns false on API error but still writes cache", async () => {
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "gist-1" } }),
        update: vi.fn().mockRejectedValue(new Error("API down")),
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      const ok = await store.push(makeState());

      expect(ok).toBe(false);
      expect(fs.existsSync(path.join(tempDir, "state-cache.json"))).toBe(true);
    });

    it("propagates 401 instead of returning false", async () => {
      const authErr = Object.assign(new Error("Bad credentials"), {
        status: 401,
      });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "gist-1" } }),
        update: vi.fn().mockRejectedValue(authErr),
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      await expect(store.push(makeState())).rejects.toThrow("Bad credentials");
    });

    it("propagates rate-limit instead of returning false", async () => {
      // Local cache is written before the API call, so the user's work is
      // preserved even when push throws — they just get clear feedback that
      // the gist sync failed (vs. a buried warn line).
      const rateErr = Object.assign(new Error("API rate limit exceeded"), {
        status: 429,
      });
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "gist-1" } }),
        update: vi.fn().mockRejectedValue(rateErr),
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      await expect(store.push(makeState())).rejects.toThrow("rate limit");
      // Verify local cache write still happened (push writes cache before API call).
      expect(fs.existsSync(path.join(tempDir, "state-cache.json"))).toBe(true);
    });

    it.each([401, 429])(
      "keeps the changes for the next run when reading the gist fails with %i",
      async (status) => {
        const get = vi
          .fn()
          .mockResolvedValue(gistResponse(makeState(), "gist-1"));
        const octokit = makeOctokit({
          list: vi.fn().mockResolvedValue({
            data: [{ id: "gist-1", description: "oss-scout-state" }],
          }),
          get,
        });
        const store = new GistStateStore(octokit);
        await store.bootstrap();

        get.mockRejectedValueOnce(
          Object.assign(new Error("refused"), { status }),
        );
        const url = "https://github.com/x/y/pull/1";
        await expect(
          store.push(
            makeState({
              mergedPRs: [
                { url, title: "t", mergedAt: "2026-06-02T00:00:00Z" },
              ],
            }),
          ),
        ).rejects.toThrow("refused");

        const next = await new GistStateStore(octokit).bootstrap();
        expect(next.state.mergedPRs.map((p) => p.url)).toEqual([url]);
      },
    );
  });

  describe("getGistId", () => {
    it("returns null before bootstrap", () => {
      const octokit = makeOctokit();
      const store = new GistStateStore(octokit);

      expect(store.getGistId()).toBeNull();
    });

    it("returns gist ID after bootstrap", async () => {
      const octokit = makeOctokit({
        list: vi.fn().mockResolvedValue({ data: [] }),
        create: vi.fn().mockResolvedValue({ data: { id: "test-id" } }),
      });

      const store = new GistStateStore(octokit);
      await store.bootstrap();

      expect(store.getGistId()).toBe("test-id");
    });
  });
});

describe("mergeStates", () => {
  // Tombstone fixtures below use fixed 2026-06 dates, and mergeTombstones
  // drops anything older than 90 days from Date.now(). Pin the clock so the
  // fixtures never age past the TTL.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-03T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses remote preferences when neither side has a timestamp", () => {
    const local = makeState({ preferences: { githubUsername: "local" } });
    const remote = makeState({ preferences: { githubUsername: "remote" } });

    const merged = mergeStates(local, remote);

    expect(merged.preferences.githubUsername).toBe("remote");
  });

  it("keeps the fresher preferences by preferencesUpdatedAt (#117)", () => {
    const local = makeState({
      preferences: { githubUsername: "local" },
      preferencesUpdatedAt: "2026-06-02T00:00:00Z",
    });
    const remote = makeState({
      preferences: { githubUsername: "remote" },
      preferencesUpdatedAt: "2026-06-01T00:00:00Z",
    });

    // Local edit is newer, so it must not be reverted to the remote copy
    expect(mergeStates(local, remote).preferences.githubUsername).toBe("local");
    // ...and remote wins when remote is newer
    expect(mergeStates(remote, local).preferences.githubUsername).toBe("local");
  });

  it("does not resurrect a tombstoned skip on merge (#117)", () => {
    const url = "https://github.com/a/b/issues/9";
    // Local removed the skip (tombstone); remote still has it
    const local = makeState({
      skippedIssues: [],
      tombstones: [{ url, removedAt: "2026-06-02T00:00:00Z", list: "skipped" }],
    });
    const remote = makeState({
      skippedIssues: [
        {
          url,
          repo: "a/b",
          number: 9,
          title: "t",
          skippedAt: "2026-06-01T00:00:00Z",
        },
      ],
    });

    const merged = mergeStates(local, remote);
    expect(merged.skippedIssues.find((s) => s.url === url)).toBeUndefined();
  });

  it("does not resurrect a tombstoned saved result on merge (#117)", () => {
    const issueUrl = "https://github.com/a/b/issues/5";
    const local = makeState({
      savedResults: [],
      tombstones: [{ url: issueUrl, removedAt: "2026-06-02T00:00:00Z" }],
    });
    const remote = makeState({
      savedResults: [
        {
          issueUrl,
          repo: "a/b",
          number: 5,
          title: "t",
          labels: [],
          recommendation: "approve" as const,
          viabilityScore: 80,
          searchPriority: "normal",
          firstSeenAt: "2026-06-01T00:00:00Z",
          lastSeenAt: "2026-06-01T00:00:00Z",
          lastScore: 80,
        },
      ],
    });

    expect(
      mergeStates(local, remote).savedResults.find(
        (r) => r.issueUrl === issueUrl,
      ),
    ).toBeUndefined();
  });

  it("allows a re-skip after a tombstone (newer timestamp wins) (#117)", () => {
    const url = "https://github.com/a/b/issues/9";
    // User unskipped (tombstone at T1) then re-skipped (skippedAt at T2 > T1)
    const local = makeState({
      skippedIssues: [
        {
          url,
          repo: "a/b",
          number: 9,
          title: "t",
          skippedAt: "2026-06-03T00:00:00Z",
        },
      ],
      tombstones: [{ url, removedAt: "2026-06-02T00:00:00Z", list: "skipped" }],
    });
    const remote = makeState({ skippedIssues: [] });

    const merged = mergeStates(local, remote);
    expect(merged.skippedIssues.find((s) => s.url === url)).toBeDefined();
  });

  it("does not resurrect a resolved PR into openPRs (#303)", () => {
    // Sync recorded PR A as merged and pruned it from openPRs; the other
    // side (on-disk copy in local mode, or another machine's gist) still
    // lists A as open. The union must not bring it back.
    const url = "https://github.com/a/b/pull/5";
    const local = makeState({
      openPRs: [],
      mergedPRs: [{ url, title: "t", mergedAt: "2026-06-02T00:00:00Z" }],
    });
    const remote = makeState({
      openPRs: [{ url, title: "t", openedAt: "2026-06-01T00:00:00Z" }],
    });

    const merged = mergeStates(local, remote);
    expect(merged.openPRs.find((p) => p.url === url)).toBeUndefined();
    expect(merged.mergedPRs.find((p) => p.url === url)).toBeDefined();

    // Same for closed-without-merge, and symmetric (remote resolved).
    const local2 = makeState({
      openPRs: [{ url, title: "t", openedAt: "2026-06-01T00:00:00Z" }],
    });
    const remote2 = makeState({
      openPRs: [],
      closedPRs: [{ url, title: "t", closedAt: "2026-06-02T00:00:00Z" }],
    });
    const merged2 = mergeStates(local2, remote2);
    expect(merged2.openPRs.find((p) => p.url === url)).toBeUndefined();
  });

  it("drops tombstones with an unparseable removedAt instead of keeping them forever (#292)", () => {
    // A corrupt removedAt never ages past the 90-day TTL and, compared
    // lexically in applyTombstones, would suppress its URL on every merge.
    const url = "https://github.com/a/b/issues/9";
    const local = makeState({
      tombstones: [{ url, removedAt: "zzz-not-a-date" }],
    });
    const remote = makeState({
      savedResults: [
        {
          issueUrl: url,
          repo: "a/b",
          number: 9,
          title: "t",
          labels: [],
          recommendation: "approve" as const,
          viabilityScore: 80,
          searchPriority: "normal",
          firstSeenAt: "2026-06-01T00:00:00Z",
          lastSeenAt: "2026-06-01T00:00:00Z",
          lastScore: 80,
        },
      ],
    });

    const merged = mergeStates(local, remote);
    expect(merged.tombstones.find((t) => t.url === url)).toBeUndefined();
  });

  it("does not resurrect a skipped URL into saved results from remote (#117)", () => {
    // Local skipped an issue (which removes it from savedResults). Remote
    // still has it saved. The merge must not let the remote saved copy
    // reappear, because a skip is the authoritative signal to suppress it.
    const url = "https://github.com/a/b/issues/7";
    const local = makeState({
      savedResults: [],
      skippedIssues: [
        {
          url,
          repo: "a/b",
          number: 7,
          title: "t",
          skippedAt: "2026-06-03T00:00:00Z",
        },
      ],
    });
    const remote = makeState({
      savedResults: [
        {
          issueUrl: url,
          repo: "a/b",
          number: 7,
          title: "t",
          labels: [],
          recommendation: "approve" as const,
          viabilityScore: 80,
          searchPriority: "normal",
          firstSeenAt: "2026-06-01T00:00:00Z",
          lastSeenAt: "2026-06-01T00:00:00Z",
          lastScore: 80,
        },
      ],
    });

    const merged = mergeStates(local, remote);
    expect(merged.savedResults.find((r) => r.issueUrl === url)).toBeUndefined();
    expect(merged.skippedIssues.find((s) => s.url === url)).toBeDefined();
  });

  it("merges skipped issues by URL, keeping the newer skippedAt and unioning distinct URLs (#162)", () => {
    const shared = "https://github.com/a/b/issues/1";
    const local = makeState({
      skippedIssues: [
        {
          url: shared,
          repo: "a/b",
          number: 1,
          title: "old",
          skippedAt: "2026-06-01T00:00:00Z",
        },
      ],
    });
    const remote = makeState({
      skippedIssues: [
        {
          url: shared,
          repo: "a/b",
          number: 1,
          title: "newer",
          skippedAt: "2026-06-05T00:00:00Z",
        },
        {
          url: "https://github.com/a/b/issues/2",
          repo: "a/b",
          number: 2,
          title: "remote-only",
          skippedAt: "2026-06-02T00:00:00Z",
        },
      ],
    });

    const merged = mergeStates(local, remote);
    const sharedEntry = merged.skippedIssues.find((s) => s.url === shared);
    expect(sharedEntry?.title).toBe("newer");
    expect(sharedEntry?.skippedAt).toBe("2026-06-05T00:00:00Z");
    expect(
      merged.skippedIssues.find(
        (s) => s.url === "https://github.com/a/b/issues/2",
      ),
    ).toBeDefined();
    expect(merged.skippedIssues).toHaveLength(2);
  });

  it("unions mergedPRs by URL", () => {
    const local = makeState({
      mergedPRs: [
        {
          url: "https://github.com/a/b/pull/1",
          title: "PR1",
          mergedAt: "2026-01-01T00:00:00Z",
        },
        {
          url: "https://github.com/a/b/pull/2",
          title: "PR2",
          mergedAt: "2026-01-02T00:00:00Z",
        },
      ],
    });
    const remote = makeState({
      mergedPRs: [
        {
          url: "https://github.com/a/b/pull/2",
          title: "PR2-updated",
          mergedAt: "2026-01-02T00:00:00Z",
        },
        {
          url: "https://github.com/a/b/pull/3",
          title: "PR3",
          mergedAt: "2026-01-03T00:00:00Z",
        },
      ],
    });

    const merged = mergeStates(local, remote);

    expect(merged.mergedPRs).toHaveLength(3);
    const urls = merged.mergedPRs.map((p) => p.url);
    expect(urls).toContain("https://github.com/a/b/pull/1");
    expect(urls).toContain("https://github.com/a/b/pull/2");
    expect(urls).toContain("https://github.com/a/b/pull/3");
  });

  it("unions closedPRs by URL", () => {
    const local = makeState({
      closedPRs: [
        {
          url: "https://github.com/a/b/pull/1",
          title: "PR1",
          closedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    const remote = makeState({
      closedPRs: [
        {
          url: "https://github.com/a/b/pull/2",
          title: "PR2",
          closedAt: "2026-01-02T00:00:00Z",
        },
      ],
    });

    const merged = mergeStates(local, remote);

    expect(merged.closedPRs).toHaveLength(2);
  });

  it("unions openPRs by URL", () => {
    const local = makeState({
      openPRs: [
        {
          url: "https://github.com/a/b/pull/1",
          title: "PR1",
          openedAt: "2026-01-01T00:00:00Z",
        },
        {
          url: "https://github.com/a/b/pull/2",
          title: "PR2",
          openedAt: "2026-01-02T00:00:00Z",
        },
      ],
    });
    const remote = makeState({
      openPRs: [
        {
          url: "https://github.com/a/b/pull/2",
          title: "PR2",
          openedAt: "2026-01-02T00:00:00Z",
        },
        {
          url: "https://github.com/a/b/pull/3",
          title: "PR3",
          openedAt: "2026-01-03T00:00:00Z",
        },
      ],
    });

    const merged = mergeStates(local, remote);

    expect(merged.openPRs).toHaveLength(3);
    const urls = merged.openPRs.map((p) => p.url);
    expect(urls).toContain("https://github.com/a/b/pull/1");
    expect(urls).toContain("https://github.com/a/b/pull/2");
    expect(urls).toContain("https://github.com/a/b/pull/3");
  });

  it("tolerates legacy state missing openPRs field", () => {
    // Simulate a pre-feature state by stripping openPRs after parse.
    const local = makeState({
      openPRs: [
        {
          url: "https://github.com/a/b/pull/1",
          title: "PR1",
          openedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    const remote = makeState();
    // Cast because the current schema requires openPRs; we're simulating
    // legacy persisted state that predates the field.
    delete (remote as { openPRs?: unknown }).openPRs;

    const merged = mergeStates(local, remote);

    expect(merged.openPRs).toHaveLength(1);
    expect(merged.openPRs[0].url).toBe("https://github.com/a/b/pull/1");
  });

  it("keeps repo score with higher activity", () => {
    const local = makeState({
      repoScores: {
        "org/repo": {
          repo: "org/repo",
          score: 7,
          mergedPRCount: 3,
          closedWithoutMergeCount: 0,
          avgResponseDays: null,
          lastEvaluatedAt: "2026-01-01T00:00:00Z",
          signals: {
            hasActiveMaintainers: true,
            isResponsive: true,
            hasHostileComments: false,
          },
        },
      },
    });
    const remote = makeState({
      repoScores: {
        "org/repo": {
          repo: "org/repo",
          score: 5,
          mergedPRCount: 1,
          closedWithoutMergeCount: 0,
          avgResponseDays: null,
          lastEvaluatedAt: "2026-01-02T00:00:00Z",
          signals: {
            hasActiveMaintainers: false,
            isResponsive: false,
            hasHostileComments: false,
          },
        },
      },
    });

    const merged = mergeStates(local, remote);

    expect(merged.repoScores["org/repo"].mergedPRCount).toBe(3);
    expect(merged.repoScores["org/repo"].score).toBe(7);
  });

  it("keeps remote repo score when activity is equal", () => {
    const local = makeState({
      repoScores: {
        "org/repo": {
          repo: "org/repo",
          score: 6,
          mergedPRCount: 2,
          closedWithoutMergeCount: 0,
          avgResponseDays: null,
          lastEvaluatedAt: "2026-01-01T00:00:00Z",
          signals: {
            hasActiveMaintainers: true,
            isResponsive: true,
            hasHostileComments: false,
          },
        },
      },
    });
    const remote = makeState({
      repoScores: {
        "org/repo": {
          repo: "org/repo",
          score: 5,
          mergedPRCount: 2,
          closedWithoutMergeCount: 0,
          avgResponseDays: 3,
          lastEvaluatedAt: "2026-01-02T00:00:00Z",
          signals: {
            hasActiveMaintainers: false,
            isResponsive: false,
            hasHostileComments: false,
          },
        },
      },
    });

    const merged = mergeStates(local, remote);

    expect(merged.repoScores["org/repo"].avgResponseDays).toBe(3);
  });

  it("merges repo scores from both sides", () => {
    const local = makeState({
      repoScores: {
        "org/local-only": {
          repo: "org/local-only",
          score: 5,
          mergedPRCount: 1,
          closedWithoutMergeCount: 0,
          avgResponseDays: null,
          lastEvaluatedAt: "2026-01-01T00:00:00Z",
          signals: {
            hasActiveMaintainers: true,
            isResponsive: true,
            hasHostileComments: false,
          },
        },
      },
    });
    const remote = makeState({
      repoScores: {
        "org/remote-only": {
          repo: "org/remote-only",
          score: 6,
          mergedPRCount: 2,
          closedWithoutMergeCount: 0,
          avgResponseDays: null,
          lastEvaluatedAt: "2026-01-01T00:00:00Z",
          signals: {
            hasActiveMaintainers: true,
            isResponsive: true,
            hasHostileComments: false,
          },
        },
      },
    });

    const merged = mergeStates(local, remote);

    expect(merged.repoScores["org/local-only"]).toBeDefined();
    expect(merged.repoScores["org/remote-only"]).toBeDefined();
  });

  it("uses fresher starredRepos based on timestamp", () => {
    const local = makeState({
      starredRepos: ["org/old-star"],
      starredReposLastFetched: "2026-01-01T00:00:00Z",
    });
    const remote = makeState({
      starredRepos: ["org/new-star"],
      starredReposLastFetched: "2026-01-15T00:00:00Z",
    });

    const merged = mergeStates(local, remote);

    expect(merged.starredRepos).toEqual(["org/new-star"]);
  });

  it("uses local starredRepos when local timestamp is fresher", () => {
    const local = makeState({
      starredRepos: ["org/local-star"],
      starredReposLastFetched: "2026-01-20T00:00:00Z",
    });
    const remote = makeState({
      starredRepos: ["org/remote-star"],
      starredReposLastFetched: "2026-01-01T00:00:00Z",
    });

    const merged = mergeStates(local, remote);

    expect(merged.starredRepos).toEqual(["org/local-star"]);
  });

  it("merges savedResults by issueUrl, keeping newer lastSeenAt", () => {
    const local = makeState({
      savedResults: [
        {
          issueUrl: "https://github.com/a/b/issues/1",
          repo: "a/b",
          number: 1,
          title: "Old title",
          labels: ["bug"],
          recommendation: "approve" as const,
          viabilityScore: 70,
          searchPriority: "normal",
          firstSeenAt: "2026-01-01T00:00:00Z",
          lastSeenAt: "2026-01-10T00:00:00Z",
          lastScore: 70,
        },
      ],
    });
    const remote = makeState({
      savedResults: [
        {
          issueUrl: "https://github.com/a/b/issues/1",
          repo: "a/b",
          number: 1,
          title: "New title",
          labels: ["bug"],
          recommendation: "skip" as const,
          viabilityScore: 40,
          searchPriority: "normal",
          firstSeenAt: "2026-01-01T00:00:00Z",
          lastSeenAt: "2026-01-20T00:00:00Z",
          lastScore: 40,
        },
        {
          issueUrl: "https://github.com/c/d/issues/2",
          repo: "c/d",
          number: 2,
          title: "Remote only",
          labels: [],
          recommendation: "approve" as const,
          viabilityScore: 80,
          searchPriority: "normal",
          firstSeenAt: "2026-01-05T00:00:00Z",
          lastSeenAt: "2026-01-15T00:00:00Z",
          lastScore: 80,
        },
      ],
    });

    const merged = mergeStates(local, remote);

    expect(merged.savedResults).toHaveLength(2);
    const issue1 = merged.savedResults.find(
      (r) => r.issueUrl === "https://github.com/a/b/issues/1",
    );
    expect(issue1!.title).toBe("New title");
    expect(issue1!.recommendation).toBe("skip");
  });

  it("picks fresher timestamp for lastSearchAt", () => {
    const local = makeState({ lastSearchAt: "2026-01-15T00:00:00Z" });
    const remote = makeState({ lastSearchAt: "2026-01-01T00:00:00Z" });

    const merged = mergeStates(local, remote);

    expect(merged.lastSearchAt).toBe("2026-01-15T00:00:00Z");
  });

  it("uses remote gistId", () => {
    const local = makeState({ gistId: "local-gist" });
    const remote = makeState({ gistId: "remote-gist" });

    const merged = mergeStates(local, remote);

    expect(merged.gistId).toBe("remote-gist");
  });

  describe("searchRotation (#249 follow-up)", () => {
    it("picks the side with the fresher lastRotatedAt", () => {
      const local = makeState({
        searchRotation: {
          languageOffset: 1,
          lastRotatedAt: "2026-06-02T00:00:00Z",
        },
      });
      const remote = makeState({
        searchRotation: {
          languageOffset: 5,
          lastRotatedAt: "2026-06-01T00:00:00Z",
        },
      });

      // Local is fresher despite a smaller offset — timestamp wins.
      expect(mergeStates(local, remote).searchRotation).toEqual(
        local.searchRotation,
      );
      // ...and remote wins when remote is fresher.
      expect(mergeStates(remote, local).searchRotation).toEqual(
        local.searchRotation,
      );
    });

    it("falls back to the larger languageOffset when neither side has a timestamp", () => {
      const local = makeState({
        searchRotation: { languageOffset: 2 },
      });
      const remote = makeState({
        searchRotation: { languageOffset: 7 },
      });

      expect(mergeStates(local, remote).searchRotation).toEqual(
        remote.searchRotation,
      );
      expect(mergeStates(remote, local).searchRotation).toEqual(
        remote.searchRotation,
      );
    });

    it("prefers the side with a timestamp over the side without one", () => {
      const local = makeState({
        searchRotation: {
          languageOffset: 0,
          lastRotatedAt: "2026-06-01T00:00:00Z",
        },
      });
      const remote = makeState({
        searchRotation: { languageOffset: 9 },
      });

      expect(mergeStates(local, remote).searchRotation).toEqual(
        local.searchRotation,
      );
    });
  });
});

describe("mergeStates unknown-key round-trip (#137)", () => {
  it("carries unknown top-level keys through a merge, remote wins on conflict", () => {
    const local = makeState() as Record<string, unknown>;
    local.futureLocalOnly = "from-local";
    local.futureShared = "local-value";
    const remote = makeState() as Record<string, unknown>;
    remote.futureRemoteOnly = "from-remote";
    remote.futureShared = "remote-value";

    const merged = mergeStates(
      local as unknown as ScoutState,
      remote as unknown as ScoutState,
    ) as Record<string, unknown>;

    expect(merged.futureLocalOnly).toBe("from-local");
    expect(merged.futureRemoteOnly).toBe("from-remote");
    expect(merged.futureShared).toBe("remote-value");
    // Known merged fields are still computed, not blindly overwritten
    expect(merged.version).toBe(1);
  });
});
