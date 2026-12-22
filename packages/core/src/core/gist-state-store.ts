/**
 * Gist-backed state persistence for oss-scout.
 *
 * Stores ScoutState as a private GitHub Gist, with a local file cache
 * as fallback when the API is unavailable.
 */

import * as fs from "fs";
import * as path from "path";
import { ScoutStateSchema, parseScoutState } from "./schemas.js";
import type { ScoutState } from "./schemas.js";
import { getDataDir } from "./utils.js";
import { readStateFile, withFileLock, writeFileAtomic } from "./local-state.js";
import { mergeGistState } from "./state-merge.js";
import { debug, warn } from "./logger.js";
import {
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
  rethrowIfFatal,
} from "./errors.js";

export { mergeStates } from "./state-merge.js";

const MODULE = "gist-state";

const GIST_DESCRIPTION = "oss-scout-state";
const GIST_FILENAME = "state.json";
const GIST_ID_FILE = "gist-id";
const CACHE_FILE = "state-cache.json";
const SEARCH_MAX_PAGES = 10;

/** Minimal Octokit interface for gist operations — keeps the class testable. */
export interface GistOctokitLike {
  gists: {
    get(params: { gist_id: string }): Promise<{
      data: {
        id: string;
        files: Record<string, { content?: string } | undefined> | null;
      };
    }>;
    create(params: {
      description: string;
      public: boolean;
      files: Record<string, { content: string }>;
    }): Promise<{
      data: { id: string };
    }>;
    update(params: {
      gist_id: string;
      files: Record<string, { content: string }>;
    }): Promise<{ data: { id: string } }>;
    list(params: { per_page: number; page: number }): Promise<{
      data: Array<{ id: string; description: string | null }>;
    }>;
  };
}

/** Why bootstrap fell back to local-cache mode, when known. */
export type DegradedReason = "rate_limit" | "network" | "server" | "unknown";

export interface BootstrapResult {
  gistId: string;
  state: ScoutState;
  created: boolean;
  degraded?: boolean;
  degradedReason?: DegradedReason;
}

/** Classify an unknown error into a DegradedReason for user-facing messaging. */
function classifyDegradedReason(err: unknown): DegradedReason {
  // isRateLimitError covers 429, 403 + "rate limit" (including secondary),
  // and 403 + "abuse detection" (#138) — single source of truth.
  if (isRateLimitError(err)) return "rate_limit";
  const status = getHttpStatusCode(err);
  if (status !== undefined && status >= 500 && status < 600) return "server";
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (
      code === "ECONNREFUSED" ||
      code === "ENOTFOUND" ||
      code === "ETIMEDOUT" ||
      code === "ECONNRESET" ||
      code === "EAI_AGAIN"
    ) {
      return "network";
    }
  }
  // Node 18+ fetch errors arrive as `Error: fetch failed` with the cause set.
  if (
    err instanceof Error &&
    err.message.toLowerCase().includes("fetch failed")
  ) {
    return "network";
  }
  return "unknown";
}

function getGistIdPath(): string {
  return path.join(getDataDir(), GIST_ID_FILE);
}

function getCachePath(): string {
  return path.join(getDataDir(), CACHE_FILE);
}

export class GistStateStore {
  private gistId: string | null = null;

  /** The cache exists but could not be read, so it must not be replaced. */
  private cacheUnreadable = false;

  constructor(private octokit: GistOctokitLike) {}

  /**
   * Bootstrap: find an existing gist or create a new one.
   * Falls back to local cache if the API is unavailable.
   */
  async bootstrap(): Promise<BootstrapResult> {
    try {
      return await this.bootstrapFromApi();
    } catch (err) {
      // 401 means the token is invalid — fail loudly so the user re-auths.
      // Rate-limit / network / 5xx fall back to local cache so the user can
      // keep working offline until the issue resolves.
      if (getHttpStatusCode(err) === 401) throw err;
      warn(MODULE, `API bootstrap failed: ${errorMessage(err)}`);
      return this.bootstrapFromCache(classifyDegradedReason(err));
    }
  }

  /**
   * Push state to the gist. Also writes to local cache as fallback.
   */
  async push(state: ScoutState): Promise<boolean> {
    // First, because an auth or rate-limit error below throws. The next
    // bootstrap merges the cache into the gist, so nothing is lost.
    this.writeCache(state);

    if (!this.gistId) {
      warn(MODULE, "No gist ID — cannot push");
      return false;
    }

    // Fetch the current gist and merge before writing, so a concurrent push
    // from another machine is not blindly clobbered (#117). The deletion
    // tombstones in the merge keep removals from resurfacing. A fetch
    // failure (not auth/rate-limit, which propagate) degrades to writing the
    // local snapshot, the prior best-effort behavior.
    //
    // Known limitation: the Gists API has no conditional update, so this
    // read-merge-write has a small race window — two machines pushing
    // near-simultaneously can drop additions made between the loser's fetch
    // and write (tombstones protect only deletions). Union-merge keeps the
    // window's blast radius to the most recent additions.
    let toWrite = state;
    try {
      const remote = await this.fetchGistState(this.gistId);
      if (remote.kind === "ok") {
        toWrite = mergeGistState(state, remote.state);
      } else if (remote.kind === "invalid") {
        // The remote holds content this binary can't validate — possibly a
        // newer state version or recoverable corruption. Overwriting would
        // destroy it; mirror the bootstrap guard ("using local cache to
        // avoid data loss") and report sync failure instead (#286).
        warn(
          MODULE,
          "Remote gist content failed validation — not overwriting it. Changes saved locally; gist sync skipped.",
        );
        return false;
      }
    } catch (err) {
      rethrowIfFatal(err);
      warn(
        MODULE,
        `Could not fetch gist before push, writing local snapshot: ${errorMessage(err)}`,
      );
    }

    this.writeCache(toWrite);

    const json = JSON.stringify(toWrite, null, 2);
    if (json.length > 900000) {
      warn(
        MODULE,
        `State too large for gist (${Math.round(json.length / 1024)}KB). Consider clearing old results with 'oss-scout results clear'.`,
      );
      return false;
    }

    try {
      await this.octokit.gists.update({
        gist_id: this.gistId,
        files: {
          [GIST_FILENAME]: { content: json },
        },
      });
      debug(MODULE, "State pushed to gist");
      return true;
    } catch (err) {
      // Both auth and rate-limit propagate per documented strategy.
      // Local cache write already happened above, so the user's work isn't
      // lost — but they need clear feedback that the sync failed.
      rethrowIfFatal(err);
      warn(MODULE, `Failed to push: ${errorMessage(err)}`);
      return false;
    }
  }

  /** Get the current gist ID (if known). */
  getGistId(): string | null {
    return this.gistId;
  }

  // ── API bootstrap flow ───────────────────────────────────────────────

  private async bootstrapFromApi(): Promise<BootstrapResult> {
    // 1. Check local gist-id cache
    const cachedId = this.readCachedGistId();
    if (cachedId) {
      debug(MODULE, `Trying cached gist ID: ${cachedId}`);
      try {
        const fetched = await this.fetchGistState(cachedId);
        if (fetched.kind === "ok") {
          this.gistId = cachedId;
          const state = this.mergeCacheInto(fetched.state);
          this.writeCache(state);
          return { gistId: cachedId, state, created: false };
        }
      } catch (err) {
        // Only "the cached gist was deleted server-side" (404) justifies
        // falling through to search. Auth/rate-limit/network must propagate
        // so the outer bootstrap() catch can apply the documented strategy
        // — otherwise a 401 here silently creates a brand-new empty gist
        // for users with stale cached IDs.
        if (getHttpStatusCode(err) !== 404) throw err;
        debug(MODULE, `Cached gist gone (404): ${errorMessage(err)}`);
      }
      debug(MODULE, "Cached gist ID invalid, searching...");
    }

    // 2. Search user's gists
    const search = await this.searchForGist();
    if (search.id) return this.adoptGist(search.id);
    if (!search.exhaustive) {
      // The account has more gists than we scanned; an existing state gist
      // may sit beyond the scan window, and creating a new one would fork
      // state across machines.
      warn(
        MODULE,
        `Scanned the first ${SEARCH_MAX_PAGES * 100} gists without finding an oss-scout state gist, but the account has more. Creating a new state gist; if one already exists, copy its id into the gist-id file in the oss-scout data directory to avoid a duplicate.`,
      );
    }

    // 3. Create new gist
    debug(MODULE, "No existing gist found, creating new one");
    // Not necessarily a first run: the gist may have been deleted, and then
    // the cache is the last good copy (#410). It names the deleted gist.
    const cached = this.readCache();
    const state: ScoutState = cached
      ? { ...cached, gistId: undefined }
      : ScoutStateSchema.parse({ version: 1 });
    let newId: string;
    try {
      newId = await this.createGist(state);
    } catch (err) {
      // The gist may exist even though the reply never arrived; use it rather
      // than leave it behind and create another one next time (#450).
      rethrowIfFatal(err);
      const retry = await this.searchForGist();
      if (!retry.id) throw err;
      return this.adoptGist(retry.id);
    }
    this.saveGistId(newId);
    this.gistId = newId;
    this.writeCache(state);
    return { gistId: newId, state, created: true };
  }

  /** Use an existing state gist found by search. */
  private async adoptGist(gistId: string): Promise<BootstrapResult> {
    debug(MODULE, `Found gist via search: ${gistId}`);
    this.saveGistId(gistId);
    this.gistId = gistId;
    const fetched = await this.fetchGistState(gistId);
    if (fetched.kind === "ok") {
      const state = this.mergeCacheInto(fetched.state);
      this.writeCache(state);
      return { gistId, state, created: false };
    }
    // Gist exists but content failed validation — fall back to cache
    // to avoid overwriting the user's data by creating a new gist.
    warn(
      MODULE,
      `Found existing gist ${gistId} but content failed validation. Using local cache to avoid data loss.`,
    );
    return this.bootstrapFromCache("unknown");
  }

  private bootstrapFromCache(reason: DegradedReason): BootstrapResult {
    const cached = this.readCache();
    if (cached) {
      debug(MODULE, "Bootstrapped from local cache (degraded mode)");
      const cachedId = this.readCachedGistId();
      if (cachedId) this.gistId = cachedId;
      return {
        gistId: cachedId ?? "",
        state: cached,
        created: false,
        degraded: true,
        degradedReason: reason,
      };
    }

    debug(MODULE, "No cache available, using fresh state (degraded mode)");
    const fresh = ScoutStateSchema.parse({ version: 1 });
    return {
      gistId: "",
      state: fresh,
      created: false,
      degraded: true,
      degradedReason: reason,
    };
  }

  // ── Gist API operations ──────────────────────────────────────────────

  /**
   * "missing" (no file/content) and "invalid" (content that fails parse or
   * schema validation) are distinct outcomes: an invalid remote may be a
   * corrupted-but-recoverable state or a newer state version written by a
   * newer binary, so callers must not treat it as "nothing there" and
   * overwrite it (#286).
   */
  private async fetchGistState(
    gistId: string,
  ): Promise<
    | { kind: "ok"; state: ScoutState }
    | { kind: "missing" }
    | { kind: "invalid" }
  > {
    const { data } = await this.octokit.gists.get({ gist_id: gistId });
    const file = data.files?.[GIST_FILENAME];
    if (!file?.content) return { kind: "missing" };

    try {
      const parsed = JSON.parse(file.content);
      return { kind: "ok", state: parseScoutState(parsed) };
    } catch (err) {
      warn(MODULE, `Gist content failed validation: ${errorMessage(err)}`);
      return { kind: "invalid" };
    }
  }

  /**
   * Scan the user's gists for the state gist. `exhaustive: false` means the
   * page cap was hit while pages were still full, so the account may hold
   * the state gist beyond the scan window.
   */
  private async searchForGist(): Promise<{
    id: string | null;
    exhaustive: boolean;
  }> {
    for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
      const { data: gists } = await this.octokit.gists.list({
        per_page: 100,
        page,
      });

      if (gists.length === 0) return { id: null, exhaustive: true };

      const match = gists.find((g) => g.description === GIST_DESCRIPTION);
      if (match) return { id: match.id, exhaustive: true };

      // A short page means we have seen every gist
      if (gists.length < 100) return { id: null, exhaustive: true };
    }
    return { id: null, exhaustive: false };
  }

  private async createGist(state: ScoutState): Promise<string> {
    const { data } = await this.octokit.gists.create({
      description: GIST_DESCRIPTION,
      public: false,
      files: {
        [GIST_FILENAME]: { content: JSON.stringify(state, null, 2) },
      },
    });
    return data.id;
  }

  // ── Local file helpers ───────────────────────────────────────────────

  private readCachedGistId(): string | null {
    try {
      const id = fs.readFileSync(getGistIdPath(), "utf-8").trim();
      return id || null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        warn(MODULE, `Failed to read cached gist ID: ${errorMessage(err)}`);
      }
      return null;
    }
  }

  private saveGistId(id: string): void {
    writeFileAtomic(getGistIdPath(), id + "\n");
  }

  /**
   * Merge the local state-cache into a freshly fetched gist state before it
   * overwrites the cache (#117). Without this, a prior failed push left its
   * only copy of the user's changes in state-cache.json, which the next
   * successful bootstrap silently clobbered. Tombstone-aware merging
   * keeps both sides' real changes.
   */
  private mergeCacheInto(fetched: ScoutState): ScoutState {
    const cached = this.readCache();
    return cached ? mergeGistState(cached, fetched) : fetched;
  }

  private readCache(): ScoutState | null {
    try {
      return readStateFile(getCachePath());
    } catch (err) {
      this.cacheUnreadable = true;
      warn(MODULE, `Continuing without the state cache: ${errorMessage(err)}`);
      return null;
    }
  }

  /**
   * Merges with what is there: after another process's failed push, the cache
   * holds the only copy of its changes. `gistId` is this state's, because the
   * cached one may name a deleted gist (#410).
   */
  private writeCache(state: ScoutState): void {
    if (this.cacheUnreadable) return;
    try {
      const cachePath = getCachePath();
      withFileLock(cachePath, () => {
        const cached = readStateFile(cachePath);
        const toWrite = cached
          ? { ...mergeGistState(state, cached), gistId: state.gistId }
          : state;
        writeFileAtomic(cachePath, JSON.stringify(toWrite, null, 2) + "\n");
      });
    } catch (err) {
      warn(MODULE, `Failed to write cache: ${errorMessage(err)}`);
    }
  }
}
