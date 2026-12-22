/**
 * Merging two copies of ScoutState: this process against state.json, or this
 * machine against the shared gist.
 */

import { ScoutStateSchema } from "./schemas.js";
import type {
  ScoutState,
  RepoScore,
  SavedCandidate,
  SkippedIssue,
} from "./schemas.js";

/** Retain tombstones this long so a slow-to-sync machine still honors them. */
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

type Tombstone = { url: string; removedAt: string };

/**
 * Merge tombstones from both sides (newest removedAt per URL wins) and drop
 * any older than the TTL so the list cannot grow without bound (#117).
 */
function mergeTombstones(local: ScoutState, remote: ScoutState): Tombstone[] {
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  const byUrl = new Map<string, Tombstone>();
  for (const t of [...(local.tombstones ?? []), ...(remote.tombstones ?? [])]) {
    const existing = byUrl.get(t.url);
    if (!existing || t.removedAt > existing.removedAt) byUrl.set(t.url, t);
  }
  return [...byUrl.values()].filter((t) => {
    // An unparseable removedAt is dropped: keeping it (the old behavior)
    // made it immortal — it never aged past the TTL and, compared lexically
    // in applyTombstones, suppressed its URL on every merge forever (#292).
    const ts = new Date(t.removedAt).getTime();
    return Number.isFinite(ts) && ts >= cutoff;
  });
}

/**
 * Drop merged items that a tombstone deleted, unless the item was re-added
 * after the deletion (item timestamp newer than the tombstone) (#117).
 */
function applyTombstones<T>(
  items: T[],
  tombstones: Tombstone[],
  urlOf: (item: T) => string,
  touchedAtOf: (item: T) => string,
): T[] {
  if (tombstones.length === 0) return items;
  const byUrl = new Map(tombstones.map((t) => [t.url, t.removedAt]));
  return items.filter((item) => {
    const removedAt = byUrl.get(urlOf(item));
    if (removedAt === undefined) return true;
    // Keep only if re-added strictly after the deletion
    return touchedAtOf(item) > removedAt;
  });
}

/** Pick one state field's value from two copies of the state. */
type MergeRule<K extends keyof ScoutState> = (
  local: ScoutState,
  remote: ScoutState,
) => ScoutState[K];

/**
 * One rule per field of ScoutStateSchema. The mapped type makes a new field
 * without a rule fail to compile: under the old spread such a field silently
 * took the remote value, which froze the starred sweep cursors (#408).
 */
const MERGE_RULES: {
  [K in keyof typeof ScoutStateSchema.shape]: MergeRule<K>;
} = {
  version: () => 1,
  stateRevision: (local, remote) =>
    Math.max(local.stateRevision, remote.stateRevision),
  // Preferences: keep the side with the fresher preferencesUpdatedAt instead
  // of always taking remote, which silently reverted a local edit (#117).
  preferences: (local, remote) => {
    const localTs = local.preferencesUpdatedAt;
    const remoteTs = remote.preferencesUpdatedAt;
    const localWins =
      localTs !== undefined && (remoteTs === undefined || localTs > remoteTs);
    return localWins ? local.preferences : remote.preferences;
  },
  preferencesUpdatedAt: (local, remote) =>
    pickFresherTimestamp(
      local.preferencesUpdatedAt,
      remote.preferencesUpdatedAt,
    ),
  repoScores: (local, remote) =>
    mergeRepoScores(local.repoScores, remote.repoScores),
  starredRepos: mergeStarredRepos,
  starredReposLastFetched: (local, remote) =>
    pickFresherTimestamp(
      local.starredReposLastFetched,
      remote.starredReposLastFetched,
    ),
  mergedPRs: (local, remote) => unionByUrl(local.mergedPRs, remote.mergedPRs),
  closedPRs: (local, remote) => unionByUrl(local.closedPRs, remote.closedPRs),
  // A resolved PR must never reappear as open. openPRs removals carry no
  // tombstone, so the plain union resurrected PRs that sync had just
  // recorded as merged/closed — in local mode this meant openPRs could
  // never shrink and every sync re-checked every resolved PR forever
  // (#303). Presence in either side's mergedPRs/closedPRs is authoritative
  // removal; this also self-heals states corrupted before the fix.
  openPRs: (local, remote) => {
    const resolvedUrls = new Set(
      [local, remote].flatMap((s) =>
        [...s.mergedPRs, ...s.closedPRs].map((p) => p.url),
      ),
    );
    return unionByUrl(local.openPRs ?? [], remote.openPRs ?? []).filter(
      (p) => !resolvedUrls.has(p.url),
    );
  },
  savedResults: (local, remote) => {
    // A skipped URL must never linger in saved results (skipIssue's own
    // invariant). Enforce it after the merge so a remote copy can't resurrect
    // a now-skipped result into the saved list (#117).
    const skippedUrls = new Set(
      mergeSkippedIssues(local, remote).map((s) => s.url),
    );
    return applyTombstones(
      mergeSavedResults(local.savedResults ?? [], remote.savedResults ?? []),
      mergeTombstones(local, remote),
      (r) => r.issueUrl,
      (r) => r.lastSeenAt,
    ).filter((r) => !skippedUrls.has(r.issueUrl));
  },
  skippedIssues: mergeSkippedIssues,
  tombstones: mergeTombstones,
  lastSearchAt: (local, remote) =>
    pickFresherTimestamp(local.lastSearchAt, remote.lastSearchAt),
  lastRunAt: (local, remote) =>
    pickFresherTimestamp(local.lastRunAt, remote.lastRunAt) ??
    new Date().toISOString(),
  gistId: (local, remote) => remote.gistId ?? local.gistId,
  searchRotation: (local, remote) =>
    mergeSearchRotation(local.searchRotation, remote.searchRotation),
  starredSweepCursors: (local, remote) =>
    mergeSweepCursors(local.starredSweepCursors, remote.starredSweepCursors),
};

/**
 * Merge two ScoutState objects, field by field per MERGE_RULES. Unknown
 * top-level keys (from a newer binary, #137) are carried over from both
 * sides; remote wins on conflict.
 */
export function mergeStates(local: ScoutState, remote: ScoutState): ScoutState {
  const merged: Record<string, unknown> = { ...local, ...remote };
  for (const [key, rule] of Object.entries(MERGE_RULES)) {
    merged[key] = rule(local, remote);
  }
  return merged as ScoutState;
}

/** Keep each repo's later cursor, so a merge never rewinds a sweep (#408). */
function mergeSweepCursors(
  local: ScoutState["starredSweepCursors"],
  remote: ScoutState["starredSweepCursors"],
): ScoutState["starredSweepCursors"] {
  if (!local || !remote) return local ?? remote;
  const merged: Record<string, string> = { ...local };
  for (const [repo, cursor] of Object.entries(remote)) {
    if (!(merged[repo] >= cursor)) merged[repo] = cursor;
  }
  return merged;
}

/**
 * Merge the language-rotation cursor: prefer the side with the fresher
 * `lastRotatedAt`; if neither (or both) have a timestamp, fall back to the
 * larger `languageOffset` so a merge never regresses the rotation cursor.
 */
function mergeSearchRotation(
  local: ScoutState["searchRotation"],
  remote: ScoutState["searchRotation"],
): ScoutState["searchRotation"] {
  const localRotation = local ?? { languageOffset: 0 };
  const remoteRotation = remote ?? { languageOffset: 0 };
  const localTs = localRotation.lastRotatedAt;
  const remoteTs = remoteRotation.lastRotatedAt;

  if (localTs && remoteTs) {
    return localTs >= remoteTs ? localRotation : remoteRotation;
  }
  if (localTs) return localRotation;
  if (remoteTs) return remoteRotation;

  return remoteRotation.languageOffset >= localRotation.languageOffset
    ? remoteRotation
    : localRotation;
}

function mergeRepoScores(
  local: Record<string, RepoScore>,
  remote: Record<string, RepoScore>,
): Record<string, RepoScore> {
  // Null prototype: repo names are parsed record keys, so a "__proto__" key
  // must land as an own property, not a prototype assignment.
  const merged: Record<string, RepoScore> = Object.assign(
    Object.create(null),
    local,
  );
  for (const [repo, remoteScore] of Object.entries(remote)) {
    const localScore = merged[repo];
    if (!localScore) {
      merged[repo] = remoteScore;
    } else {
      const localActivity =
        localScore.mergedPRCount + localScore.closedWithoutMergeCount;
      const remoteActivity =
        remoteScore.mergedPRCount + remoteScore.closedWithoutMergeCount;
      // Search refreshes signals without changing PR counts, so a tie goes to
      // the later evaluation, not to one side (#408).
      const remoteWins =
        remoteActivity === localActivity
          ? remoteScore.lastEvaluatedAt >= localScore.lastEvaluatedAt
          : remoteActivity > localActivity;
      merged[repo] = remoteWins ? remoteScore : localScore;
    }
  }
  return merged;
}

function mergeStarredRepos(local: ScoutState, remote: ScoutState): string[] {
  const localTs = local.starredReposLastFetched;
  const remoteTs = remote.starredReposLastFetched;
  if (!localTs && !remoteTs)
    return remote.starredRepos.length >= local.starredRepos.length
      ? remote.starredRepos
      : local.starredRepos;
  if (!localTs) return remote.starredRepos;
  if (!remoteTs) return local.starredRepos;
  return remoteTs >= localTs ? remote.starredRepos : local.starredRepos;
}

function unionByUrl<T extends { url: string }>(local: T[], remote: T[]): T[] {
  const seen = new Map<string, T>();
  for (const item of local) seen.set(item.url, item);
  for (const item of remote) seen.set(item.url, item);
  return [...seen.values()];
}

function mergeSavedResults(
  local: SavedCandidate[],
  remote: SavedCandidate[],
): SavedCandidate[] {
  const merged = new Map<string, SavedCandidate>();
  for (const item of local) merged.set(item.issueUrl, item);
  for (const item of remote) {
    const existing = merged.get(item.issueUrl);
    if (!existing || item.lastSeenAt > existing.lastSeenAt) {
      merged.set(item.issueUrl, item);
    }
  }
  return [...merged.values()];
}

function mergeSkippedIssues(
  local: ScoutState,
  remote: ScoutState,
): SkippedIssue[] {
  const merged = new Map<string, SkippedIssue>();
  for (const item of local.skippedIssues ?? []) merged.set(item.url, item);
  for (const item of remote.skippedIssues ?? []) {
    const existing = merged.get(item.url);
    if (!existing || item.skippedAt > existing.skippedAt) {
      merged.set(item.url, item);
    }
  }
  return applyTombstones(
    [...merged.values()],
    mergeTombstones(local, remote),
    (s) => s.url,
    (s) => s.skippedAt,
  );
}

function pickFresherTimestamp(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}
