/**
 * Merging two copies of ScoutState: this process against state.json, or this
 * machine against the shared gist.
 */

import { isDeepStrictEqual } from "util";
import { calculateRepoScore } from "./issue-scoring.js";
import { extractRepoFromUrl } from "./utils.js";
import { ScoutPreferencesSchema, ScoutStateSchema } from "./schemas.js";
import type {
  ScoutPreferences,
  ScoutState,
  RepoScore,
  SavedCandidate,
  SkippedIssue,
} from "./schemas.js";

/** Retain tombstones this long so a slow-to-sync machine still honors them. */
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

type Tombstone = ScoutState["tombstones"][number];

/** The lists a deletion can be for. See `tombstones` in ScoutStateSchema. */
export type TombstoneList =
  | "closed"
  | "saved"
  | "skipped"
  | "expired-skips"
  | "vetter-skips";

/**
 * One deletion is kept per list and URL. GitHub ignores case in owner and repo
 * names, so skips and deletions compare URLs in lower case (#440).
 */
export function tombstoneKey(list: string | undefined, url: string): string {
  return `${list ?? "saved"} ${url.toLowerCase()}`;
}

/**
 * The current time, or just after the latest of `earlier` when a machine with
 * a fast clock wrote that: the change being stamped is the later one, and a
 * merge must see it that way.
 */
export function stampAfter(...earlier: (string | undefined)[]): string {
  const times = earlier
    .map((t) => Date.parse(t ?? ""))
    .filter((t) => Number.isFinite(t));
  return new Date(
    Math.max(Date.now(), ...times.map((t) => t + 1)),
  ).toISOString();
}

/**
 * Drop tombstones older than the TTL so the list cannot grow without bound
 * (#117).
 */
export function withoutExpired(tombstones: Tombstone[]): Tombstone[] {
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  return tombstones.filter((t) => {
    // An unparseable removedAt is dropped: keeping it (the old behavior)
    // made it immortal — it never aged past the TTL and, compared lexically
    // in deletionCheck, suppressed its URL on every merge forever (#292).
    const ts = new Date(t.removedAt).getTime();
    return Number.isFinite(ts) && ts >= cutoff;
  });
}

/** Merge tombstones from both sides: newest removedAt per list and URL wins. */
function mergeTombstones(local: ScoutState, remote: ScoutState): Tombstone[] {
  const byKey = new Map<string, Tombstone>();
  for (const t of [...(local.tombstones ?? []), ...(remote.tombstones ?? [])]) {
    const key = tombstoneKey(t.list, t.url);
    const existing = byKey.get(key);
    if (!existing || t.removedAt > existing.removedAt) byKey.set(key, t);
  }
  return withoutExpired([...byKey.values()]);
}

/**
 * Whether either side deleted an item from `list`, unless the item was
 * re-added after the deletion (touched later than the tombstone) (#117).
 */
function deletionCheck(
  local: ScoutState,
  remote: ScoutState,
): (list: TombstoneList, url: string, touchedAt: string) => boolean {
  const removedAt = new Map(
    mergeTombstones(local, remote).map((t) => [
      tombstoneKey(t.list, t.url),
      t.removedAt,
    ]),
  );
  return (list, url, touchedAt) => {
    const at = removedAt.get(tombstoneKey(list, url));
    return at !== undefined && touchedAt <= at;
  };
}

// ── Preferences ──────────────────────────────────────────────────────

const DEFAULT_PREFERENCES: Record<string, unknown> =
  ScoutPreferencesSchema.parse({});

/** True when an older binary changed preferences after the last key stamp. */
function hasUnstampedEdit(state: ScoutState): boolean {
  return (
    state.preferencesUpdatedAt !== undefined &&
    state.preferencesUpdatedAt > (state.preferenceTimestamps?.asOf ?? "")
  );
}

/**
 * When this state last set a preference, as far as it can tell. State from an
 * older binary carries one timestamp for the whole object; only values that
 * differ from the default can be credited to it, otherwise a fresh machine
 * that set a single key would claim a default for every other one (#405).
 *
 * `undefined`: never set. `""`: set, but there is no record of when, which
 * beats never set and loses to any timestamp.
 */
function preferenceSetAt(state: ScoutState, key: string): string | undefined {
  const known = state.preferenceTimestamps?.keys[key];
  if (isDeepStrictEqual(state.preferences[key], DEFAULT_PREFERENCES[key])) {
    return known;
  }
  const inferred = hasUnstampedEdit(state) ? state.preferencesUpdatedAt! : "";
  return known !== undefined && known > inferred ? known : inferred;
}

/** Every key with a value or a timestamp (a cleared key has only the latter). */
function preferenceKeys(state: ScoutState): string[] {
  return [
    ...Object.keys(state.preferences),
    ...Object.keys(state.preferenceTimestamps?.keys ?? {}),
  ];
}

/**
 * Set preferences and record when, per key. Every key in `updates` counts as
 * chosen by the user, even when its value does not change, so pass only the
 * keys that were set. A key set to `undefined` is cleared.
 */
export function applyPreferences(
  state: ScoutState,
  updates: Partial<ScoutPreferences>,
): void {
  const known = state.preferenceTimestamps;
  const now = stampAfter(
    state.preferencesUpdatedAt,
    known?.asOf,
    ...Object.keys(updates).map((key) => known?.keys[key]),
  );
  // Write down the inferred timestamps before the newer asOf hides them.
  const keys: Record<string, string> = {};
  for (const key of preferenceKeys(state)) {
    const setAt = preferenceSetAt(state, key);
    if (setAt) keys[key] = setAt;
  }
  for (const key of Object.keys(updates)) keys[key] = now;
  state.preferences = { ...state.preferences, ...updates };
  state.preferencesUpdatedAt = now;
  state.preferenceTimestamps = { asOf: now, keys };
}

/**
 * Which value to keep when both sides carry the same timestamp for a key. That
 * happens when an older binary overwrote the preferences with its own defaults
 * and left the timestamps alone, so a default loses. Otherwise any fixed order
 * will do, as long as every machine picks the same value.
 *
 * Known limitation: an older binary that resets a single key to its default
 * leaves exactly the same traces, so that reset is undone.
 */
function localWinsTie(key: string, local: unknown, remote: unknown): boolean {
  const isDefault = (value: unknown) =>
    isDeepStrictEqual(value, DEFAULT_PREFERENCES[key]);
  if (isDefault(local) !== isDefault(remote)) return isDefault(remote);
  return (JSON.stringify(local) ?? "") > (JSON.stringify(remote) ?? "");
}

/** Take each preference from the side that set it last (#405). */
function mergePreferences(
  local: ScoutState,
  remote: ScoutState,
): Pick<ScoutState, "preferences" | "preferenceTimestamps"> {
  const preferences: Record<string, unknown> = {};
  const keys: Record<string, string> = {};
  for (const key of new Set([
    ...preferenceKeys(local),
    ...preferenceKeys(remote),
  ])) {
    const localAt = preferenceSetAt(local, key);
    const remoteAt = preferenceSetAt(remote, key);
    const localWins =
      localAt === remoteAt
        ? localWinsTie(key, local.preferences[key], remote.preferences[key])
        : remoteAt === undefined ||
          (localAt !== undefined && localAt > remoteAt);
    const value = (localWins ? local : remote).preferences[key];
    if (value !== undefined) preferences[key] = value;
    const setAt = localWins ? localAt : remoteAt;
    if (setAt) keys[key] = setAt;
  }
  const asOf = pickFresherTimestamp(
    local.preferencesUpdatedAt,
    remote.preferencesUpdatedAt,
  );
  return {
    preferences: preferences as ScoutPreferences,
    preferenceTimestamps: asOf ? { asOf, keys } : undefined,
  };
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
  preferences: (local, remote) => mergePreferences(local, remote).preferences,
  preferenceTimestamps: (local, remote) =>
    mergePreferences(local, remote).preferenceTimestamps,
  preferencesUpdatedAt: (local, remote) =>
    pickFresherTimestamp(
      local.preferencesUpdatedAt,
      remote.preferencesUpdatedAt,
    ),
  repoScores: mergeRepoScores,
  starredRepos: mergeStarredRepos,
  starredReposLastFetched: (local, remote) =>
    pickFresherTimestamp(
      local.starredReposLastFetched,
      remote.starredReposLastFetched,
    ),
  mergedPRs: (local, remote) => unionByUrl(local.mergedPRs, remote.mergedPRs),
  closedPRs: mergeClosedPRs,
  // A resolved PR must never reappear as open. openPRs removals carry no
  // tombstone, so the plain union resurrected PRs that sync had just
  // recorded as merged/closed — in local mode this meant openPRs could
  // never shrink and every sync re-checked every resolved PR forever
  // (#303). Presence in either side's mergedPRs, or in closedPRs without a
  // later reopening, is authoritative removal; this also self-heals states
  // corrupted before the fix.
  openPRs: (local, remote) => {
    const resolvedUrls = new Set(
      [
        ...local.mergedPRs,
        ...remote.mergedPRs,
        ...mergeClosedPRs(local, remote),
      ].map((p) => p.url),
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
      mergeSkippedIssues(local, remote).map((s) => s.url.toLowerCase()),
    );
    const isDeleted = deletionCheck(local, remote);
    return mergeSavedResults(
      local.savedResults ?? [],
      remote.savedResults ?? [],
    ).filter(
      (r) =>
        !skippedUrls.has(r.issueUrl.toLowerCase()) &&
        !isDeleted("saved", r.issueUrl, r.lastSeenAt),
    );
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

/**
 * Merge this machine's state with the shared gist. `persistence` says how
 * this machine stores its state, so it is never taken from another one: a
 * gist written by a host whose preference says "local" must not switch sync
 * off here (#405).
 */
export function mergeGistState(
  local: ScoutState,
  gist: ScoutState,
): ScoutState {
  const { persistence } = local.preferences;
  return mergeStates(local, {
    ...gist,
    preferences: { ...gist.preferences, persistence },
  });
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

/**
 * Union, without PRs that were reopened since ("closed" tombstone) or merged,
 * also when the other side still has the earlier closure (#440).
 */
function mergeClosedPRs(
  local: ScoutState,
  remote: ScoutState,
): ScoutState["closedPRs"] {
  const mergedUrls = new Set(
    [...local.mergedPRs, ...remote.mergedPRs].map((p) => p.url),
  );
  const isDeleted = deletionCheck(local, remote);
  return unionByUrl(local.closedPRs, remote.closedPRs).filter(
    (p) => !mergedUrls.has(p.url) && !isDeleted("closed", p.url, p.closedAt),
  );
}

function rescored(score: RepoScore, changes: Partial<RepoScore>): RepoScore {
  const updated = { ...score, ...changes };
  return { ...updated, score: calculateRepoScore(updated) };
}

function groupByRepo<T extends { url: string }>(prs: T[]): Map<string, T[]> {
  const byRepo = new Map<string, T[]>();
  for (const pr of prs) {
    const repo = extractRepoFromUrl(pr.url);
    if (repo) byRepo.set(repo, [...(byRepo.get(repo) ?? []), pr]);
  }
  return byRepo;
}

/**
 * One side's scores without the closures it counted that the merge drops.
 * Subtracted rather than recounted, because a host can report PRs that it did
 * not record one by one.
 */
function withoutDroppedClosures(
  state: ScoutState,
  closedUrls: Set<string>,
): Record<string, RepoScore> {
  // Null prototype: repo names are parsed record keys, so a "__proto__" key
  // must land as an own property, not a prototype assignment.
  const scores: Record<string, RepoScore> = Object.assign(
    Object.create(null),
    state.repoScores,
  );
  const dropped = groupByRepo(
    state.closedPRs.filter((p) => !closedUrls.has(p.url)),
  );
  for (const [repo, prs] of dropped) {
    if (!scores[repo]) continue;
    scores[repo] = rescored(scores[repo], {
      closedWithoutMergeCount: Math.max(
        0,
        scores[repo].closedWithoutMergeCount - prs.length,
      ),
    });
  }
  return scores;
}

function mergeRepoScores(
  local: ScoutState,
  remote: ScoutState,
): Record<string, RepoScore> {
  const closedPRs = mergeClosedPRs(local, remote);
  const closedUrls = new Set(closedPRs.map((p) => p.url));
  const merged = withoutDroppedClosures(local, closedUrls);
  for (const [repo, remoteScore] of Object.entries(
    withoutDroppedClosures(remote, closedUrls),
  )) {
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

  // Each side counted only its own PRs, so the winner can be short of PRs
  // that the other side recorded.
  const mergedByRepo = groupByRepo(
    unionByUrl(local.mergedPRs, remote.mergedPRs),
  );
  const closedByRepo = groupByRepo(closedPRs);
  for (const [repo, score] of Object.entries(merged)) {
    const mergedPRs = mergedByRepo.get(repo) ?? [];
    const closedCount = closedByRepo.get(repo)?.length ?? 0;
    if (
      mergedPRs.length <= score.mergedPRCount &&
      closedCount <= score.closedWithoutMergeCount
    ) {
      continue;
    }
    merged[repo] = rescored(score, {
      mergedPRCount: Math.max(score.mergedPRCount, mergedPRs.length),
      closedWithoutMergeCount: Math.max(
        score.closedWithoutMergeCount,
        closedCount,
      ),
      lastMergedAt: mergedPRs
        .map((p) => p.mergedAt)
        .reduce(pickFresherTimestamp, score.lastMergedAt),
    });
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
    if (!existing) {
      merged.set(item.issueUrl, item);
      continue;
    }
    const [newer, older] =
      item.lastSeenAt > existing.lastSeenAt
        ? [item, existing]
        : [existing, item];
    merged.set(
      item.issueUrl,
      hasLaterStatus(older, newer)
        ? {
            ...newer,
            lastStatus: older.lastStatus,
            lastStatusAt: older.lastStatusAt,
          }
        : newer,
    );
  }
  return [...merged.values()];
}

/**
 * Whether the `older` copy of a result has the later vet-list status. Only
 * vet-list records one, without touching lastSeenAt, so it is dated
 * separately. Undated ones go by lastSeenAt, then by a fixed order, so that
 * all machines settle on the same status.
 */
function hasLaterStatus(older: SavedCandidate, newer: SavedCandidate): boolean {
  if (!older.lastStatus || !newer.lastStatus) return !!older.lastStatus;
  const olderAt = older.lastStatusAt ?? "";
  const newerAt = newer.lastStatusAt ?? "";
  if (olderAt !== newerAt) return olderAt > newerAt;
  return (
    older.lastSeenAt === newer.lastSeenAt && older.lastStatus > newer.lastStatus
  );
}

function isTemporarySkip(skip: SkippedIssue): boolean {
  // Absent means permanent: entries from before the field existed (#348).
  return skip.permanent === false;
}

/**
 * True for a skip that the user or a host asked for. Entries from before
 * `source` existed go by the reason, which the vetter always records (#343).
 */
export function isManualSkip(skip: SkippedIssue): boolean {
  if (skip.source) return skip.source !== "vetter";
  return !isTemporarySkip(skip) && !skip.reason;
}

function skipRank(skip: SkippedIssue): number {
  if (isTemporarySkip(skip)) return 0;
  return isManualSkip(skip) ? 2 : 1;
}

/**
 * Union by URL. A permanent skip is never replaced by a temporary one (#445),
 * nor a manual one by the vetter's; otherwise the newer entry wins. A vetter
 * skip also loses to a result the vetter saved later. Deletions
 * are applied to each copy first, so removing a permanent skip still removes
 * it, and a newer temporary copy is judged on its own.
 */
function mergeSkippedIssues(
  local: ScoutState,
  remote: ScoutState,
): SkippedIssue[] {
  const isDeleted = deletionCheck(local, remote);
  const lastSeen = new Map<string, string>();
  for (const r of [
    ...(local.savedResults ?? []),
    ...(remote.savedResults ?? []),
  ]) {
    const key = r.issueUrl.toLowerCase();
    if (!(lastSeen.get(key)! >= r.lastSeenAt)) lastSeen.set(key, r.lastSeenAt);
  }
  const merged = new Map<string, SkippedIssue>();
  for (const item of [
    ...(local.skippedIssues ?? []),
    ...(remote.skippedIssues ?? []),
  ]) {
    if (isDeleted("skipped", item.url, item.skippedAt)) continue;
    if (
      isTemporarySkip(item) &&
      isDeleted("expired-skips", item.url, item.skippedAt)
    ) {
      continue;
    }
    if (
      !isManualSkip(item) &&
      (isDeleted("vetter-skips", item.url, item.skippedAt) ||
        lastSeen.get(item.url.toLowerCase())! > item.skippedAt)
    ) {
      continue;
    }
    const key = item.url.toLowerCase();
    const existing = merged.get(key);
    const rankGain = existing ? skipRank(item) - skipRank(existing) : 1;
    if (
      rankGain > 0 ||
      (rankGain === 0 && item.skippedAt > existing!.skippedAt)
    ) {
      merged.set(key, item);
    }
  }
  return [...merged.values()];
}

function pickFresherTimestamp(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}
