/**
 * Shared command scaffolding (#154).
 *
 * Every command repeated the same prologue (require token, load state, build
 * the scout) and most repeated the same epilogue (write local state, gist
 * checkpoint, warn on gist failure). The warning text was byte-identical in
 * three files and inconsistently omitted in skip.ts. `withScout` owns the
 * prologue plus an optional persist epilogue; `persistScout` is the epilogue
 * on its own for commands that persist only on some code paths.
 */

import { buildCommandScout } from "./command-scout.js";
import { requireGitHubToken, getGitHubToken } from "../core/utils.js";
import { loadLocalState } from "../core/local-state.js";
import { errorMessage } from "../core/errors.js";
import { warn } from "../core/logger.js";
import type { OssScout } from "../scout.js";
import type { ScoutState } from "../core/schemas.js";

const GIST_SYNC_WARNING =
  "Warning: changes saved locally but gist sync failed.";

/**
 * Merge the scout's state into the local file and push the gist checkpoint, warning to
 * stderr if the gist push failed (local save still succeeded).
 * @returns false when the gist push failed.
 */
export async function persistScout(scout: OssScout): Promise<boolean> {
  scout.saveLocal();
  const persisted = await scout.checkpoint();
  if (!persisted) {
    console.error(GIST_SYNC_WARNING);
  }
  return persisted;
}

export interface WithScoutOptions {
  /** Persist via persistScout after fn, also when it throws. Default false. */
  persist?: boolean;
  /**
   * Require a GitHub token (throws if absent). Default true. Skip-list
   * operations are local-only and pass false so they work without auth.
   */
  requireToken?: boolean;
}

/**
 * Build a scout for the given (or loaded) state, run fn against it, and
 * optionally persist afterward. Centralizes the create/persist/warn boilerplate
 * shared by the search, vet, vet-list, features, and skip commands.
 */
export async function withScout<T>(
  state: ScoutState | undefined,
  fn: (scout: OssScout) => Promise<T> | T,
  options: WithScoutOptions = {},
): Promise<T> {
  const { persist = false, requireToken = true } = options;
  const token = requireToken ? requireGitHubToken() : (getGitHubToken() ?? "");
  const resolvedState = state ?? loadLocalState();
  const scout = await buildCommandScout(resolvedState, token);

  let result: T;
  try {
    result = await fn(scout);
  } catch (err) {
    // A failed run still changed state worth keeping: its start time (#419)
    // and the rotation cursors, which advance even when a phase found nothing
    // (#249 follow-up). A save problem must not hide the original error.
    if (persist && scout.isDirty()) {
      await persistScout(scout).catch((saveErr: unknown) =>
        warn(
          "with-scout",
          `Could not save state after a failed run: ${errorMessage(saveErr)}`,
        ),
      );
    }
    throw err;
  }

  if (persist) {
    await persistScout(scout);
  }

  return result;
}
