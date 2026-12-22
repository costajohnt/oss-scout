/**
 * Sync command — reconcile tracked open PRs against their current GitHub state
 * (#164). Records merges/closures, prunes resolved entries, and recomputes repo
 * scores. Cheaper than a full bootstrap; meant for periodic / daily runs.
 */

import { errorMessage } from "../core/errors.js";
import { warn } from "../core/logger.js";
import { persistScout, withScout } from "./with-scout.js";
import type { ScoutState } from "../core/schemas.js";
import type { SyncResult } from "../core/types.js";

export async function runSync(options?: {
  state?: ScoutState;
}): Promise<SyncResult> {
  // syncOpenPRs checkpoints itself, but in the CLI's non-gist mode the scout
  // is built with `persistence: "provided"`, where checkpoint() is a no-op —
  // only persistScout writes ~/.oss-scout/state.json. Without it, sync
  // reported success while discarding every update (#275).
  return withScout(options?.state, async (scout) => {
    let result: SyncResult;
    try {
      result = await scout.syncOpenPRs();
    } catch (err) {
      // An auth or rate-limit error can land after PR changes were recorded.
      try {
        scout.saveLocal();
      } catch (saveErr) {
        warn("sync", `State was not saved: ${errorMessage(saveErr)}`);
      }
      throw err;
    }
    // persistScout retries a failed gist push and prints a warning, so its
    // outcome is the one to report (#439).
    const persisted = await persistScout(scout);
    return { ...result, persistFailed: persisted ? undefined : true };
  });
}
