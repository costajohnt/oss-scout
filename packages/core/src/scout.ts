/**
 * OssScout — the public API for oss-scout.
 *
 * Provides personalized issue discovery, vetting, and scoring.
 * Implements ScoutStateReader to bridge state with the search engine.
 */

import { IssueDiscovery } from "./core/issue-discovery.js";
import { IssueVetter } from "./core/issue-vetting.js";
import type {
  ScoutStateReader,
  ScoutStateWriter,
  SLMConfig,
} from "./core/issue-vetting.js";
import {
  discoverFeatures,
  discoverFeaturesBroad,
  type FeatureSearchResult,
} from "./core/feature-discovery.js";
import type {
  ScoutState,
  ScoutPreferences,
  RepoScore,
  SavedCandidate,
  SkippedIssue,
  Horizon,
  SearchRotation,
} from "./core/schemas.js";
import type {
  ScoutConfig,
  SearchOptions,
  SearchResult,
  IssueCandidate,
  MergedPRRecord,
  ClosedPRRecord,
  OpenPRRecord,
  RepoScoreUpdate,
  ProjectCategory,
  ProjectHealth,
  SyncResult,
  VetListOptions,
  VetListResult,
  VetListEntry,
} from "./core/types.js";
import { CONCRETE_STRATEGIES } from "./core/schemas.js";
import { GistStateStore } from "./core/gist-state-store.js";
import {
  applyPreferences,
  isManualSkip,
  stampAfter,
  withoutExpired,
  mergeGistState,
  mergeStates,
  tombstoneKey,
  type TombstoneList,
} from "./core/state-merge.js";
import type {
  DegradedReason,
  GistOctokitLike,
} from "./core/gist-state-store.js";
import { getOctokit } from "./core/github.js";
import type { Octokit } from "@octokit/rest";
import {
  loadLocalState,
  readLocalState,
  saveLocalState,
  withStateLock,
} from "./core/local-state.js";
import { warn, setLogLevel } from "./core/logger.js";
import { extractRepoFromUrl, parseGitHubUrl } from "./core/utils.js";
import {
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
  rethrowIfFatal,
  ValidationError,
} from "./core/errors.js";
import { getHttpCache } from "./core/http-cache.js";
import { calculateRepoScore } from "./core/issue-scoring.js";
import { isSkipRemembered, rememberSkip } from "./core/warm-repos.js";

/** Vetter skip reasons that come from the existing-PR check. */
const LINKED_PR_SKIP_REASON =
  /Linked PR already merged|Linked PR closed without merge|Has existing PR/;

/** Cause-specific user-facing message for degraded (offline) mode. */
function offlineModeMessage(reason: DegradedReason | undefined): string {
  const tail = "Changes will only be saved locally.";
  switch (reason) {
    case "rate_limit":
      return `Gist sync unavailable — GitHub API rate limit exceeded. ${tail} Try again after the rate limit resets.`;
    case "network":
      return `Gist sync unavailable — could not reach GitHub. ${tail} Check your network connection.`;
    case "server":
      return `Gist sync unavailable — GitHub returned a server error. ${tail} Try again later.`;
    case "unknown":
    case undefined:
      return `Gist sync unavailable — running in offline mode. ${tail}`;
  }
}

/**
 * Wrap a real Octokit instance as GistOctokitLike without unsafe double casts.
 * Exported (not via the package index) so the response-narrowing logic — the
 * "no id" guards and the files/list mapping — is unit-testable (#162).
 */
export function toGistOctokit(octokit: Octokit): GistOctokitLike {
  return {
    gists: {
      async get(params) {
        const { data } = await octokit.gists.get(params);
        if (!data.id) throw new Error("Gist get returned no id");
        const files: Record<string, { content?: string } | undefined> | null =
          data.files
            ? Object.fromEntries(
                Object.entries(data.files).map(([k, v]) => [
                  k,
                  v ? { content: v.content } : undefined,
                ]),
              )
            : null;
        return { data: { id: data.id, files } };
      },
      async create(params) {
        // A lost reply does not mean nothing was created, so the client must
        // not send this again (#450).
        const { data } = await octokit.gists.create({
          ...params,
          request: { retries: 0 },
        });
        if (!data.id) throw new Error("Gist create returned no id");
        return { data: { id: data.id } };
      },
      async update(params) {
        const { data } = await octokit.gists.update(params);
        if (!data.id) throw new Error("Gist update returned no id");
        return { data: { id: data.id } };
      },
      async list(params) {
        const { data } = await octokit.gists.list(params);
        return {
          data: data
            .filter((g) => g.id)
            .map((g) => ({
              id: g.id,
              description: g.description ?? null,
            })),
        };
      },
    },
  };
}

/**
 * Create an OssScout instance.
 *
 * @param config - Configuration including GitHub token and persistence mode
 * @returns A ready-to-use OssScout instance
 *
 * @example
 * ```typescript
 * import { createScout } from '@oss-scout/core';
 *
 * // Standalone with gist persistence
 * const scout = await createScout({ githubToken: 'ghp_...', persistence: 'gist' });
 *
 * // As a library (host application provides state)
 * const scout = await createScout({
 *   githubToken: 'ghp_...',
 *   persistence: 'provided',
 *   initialState: myState,
 * });
 * ```
 */
export async function createScout(config: ScoutConfig): Promise<OssScout> {
  // Apply the host's log-level preference before any bootstrap chatter (#156).
  if (config.logLevel !== undefined) {
    setLogLevel(config.logLevel);
  }

  let state: ScoutState;
  let gistStore: GistStateStore | null = null;

  let persistLocal = false;

  if (config.persistence === "provided") {
    state = config.initialState;
  } else if (config.persistence === "gist") {
    gistStore = new GistStateStore(
      toGistOctokit(getOctokit(config.githubToken)),
    );
    const result = await gistStore.bootstrap();
    if (result.degraded) {
      warn("scout", offlineModeMessage(result.degradedReason));
    }
    const localState = loadLocalState();
    state = mergeGistState(localState, result.state);
    if (config.gistId) {
      state.gistId = config.gistId;
    } else if (result.gistId) {
      state.gistId = result.gistId;
    }
  } else {
    // Default: local-file persistence. The previous else-branch silently
    // created throwaway in-memory state, so a documented standalone scout
    // (and the MCP server) read no preferences and persisted nothing while
    // checkpoint() reported success (#116). Load the real state and save it
    // on checkpoint.
    state = loadLocalState();
    persistLocal = true;
  }

  return new OssScout(config.githubToken, state, gistStore, { persistLocal });
}

/**
 * Main oss-scout class. Provides search, vetting, and state management.
 *
 * Implements ScoutStateReader so the search engine can read state
 * without knowing about the persistence layer.
 */
export class OssScout implements ScoutStateReader, ScoutStateWriter {
  private state: ScoutState;
  private dirty = false;

  /** When true, checkpoint() also writes ~/.oss-scout/state.json. */
  private persistLocal: boolean;

  constructor(
    private githubToken: string,
    initialState: ScoutState,
    private gistStore: GistStateStore | null = null,
    opts: { persistLocal?: boolean } = {},
  ) {
    this.state = initialState;
    this.persistLocal = opts.persistLocal ?? false;
  }

  // ── Search ──────────────────────────────────────────────────────────

  /**
   * Drop stale disk-cache entries. Called at the top of every cache-burning
   * entry point (search, features, vetList); without it ~/.oss-scout/cache
   * grows without bound. evictStale never throws (fs errors degrade to warn).
   */
  private evictStaleCacheEntries(): void {
    getHttpCache().evictStale();
  }

  /**
   * Stamp the start of a search or features run. Set before the work, so it
   * holds whatever the outcome: `results --new-only` compares firstSeenAt with
   * it, and an empty or failed run must not leave the previous run's results
   * looking new (#419).
   */
  private recordRunStart(): void {
    // Later than any run it was merged with, also on a machine whose clock is
    // behind: a merge keeps the latest start.
    this.state.lastSearchAt = stampAfter(this.state.lastSearchAt);
    this.dirty = true;
  }

  /** URLs on the skip list that a new run must not vet again. */
  private getSkippedUrls(): Set<string> {
    // Under complexIssues "warm", a vetter skip recorded for a linked PR in a
    // contributed repo may have come from a PR that only mentioned the issue,
    // which no longer counts there. Let those be vetted again.
    // ponytail: matched on the reason text, so a real closing-PR skip is
    // re-vetted (and re-recorded) each search. Stamp entries with the rule
    // that produced them if that cost ever shows up.
    const unlockedRepos = new Set(
      this.getComplexIssuesMode() === "warm"
        ? this.getReposWithMergedPRs().map((r) => r.toLowerCase())
        : [],
    );
    return new Set(
      (this.state.skippedIssues ?? [])
        .filter(
          (s) =>
            !(
              !isManualSkip(s) &&
              unlockedRepos.has(s.repo.toLowerCase()) &&
              LINKED_PR_SKIP_REASON.test(s.reason ?? "")
            ),
        )
        .map((s) => s.url),
    );
  }

  /**
   * Multi-strategy issue search. Returns scored, sorted candidates.
   * Skipped issues are excluded; permanent skips never re-surface; transient
   * vetter skips age out after 90 days (#343, #348).
   */
  async search(options?: SearchOptions): Promise<SearchResult> {
    this.recordRunStart();
    this.evictStaleCacheEntries();
    this.cullExpiredSkips();

    const skippedUrls = this.getSkippedUrls();

    // Rotation (#249): also exclude issues surfaced by a recent search so
    // consecutive searches return fresh candidates instead of the same set.
    // Folded into the same exclusion set the issue filter already honors.
    if (options?.excludeRecentlySurfaced ?? true) {
      const ttlDays = options?.recentlySurfacedTtlDays ?? 7;
      const cutoff = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
      for (const r of this.state.savedResults ?? []) {
        const seen = Date.parse(r.lastSeenAt);
        if (!Number.isNaN(seen) && seen >= cutoff) skippedUrls.add(r.issueUrl);
      }
    }

    const discovery = new IssueDiscovery(
      this.githubToken,
      this.state.preferences,
      this,
    );
    // Per-call flags override the persisted personalization defaults (#168).
    // An empty preference array reads as "no boost" just like an absent flag.
    const prefs = this.state.preferences;
    const prefLangs = prefs.preferLanguages ?? [];
    const prefRepos = prefs.preferRepos ?? [];
    const preferLanguages =
      options?.preferLanguages ??
      (prefLangs.length > 0 ? prefLangs : undefined);
    const preferRepos =
      options?.preferRepos ?? (prefRepos.length > 0 ? prefRepos : undefined);
    const prefAvoid = prefs.avoidRepos ?? [];
    const prefBoostTypes = prefs.boostIssueTypes ?? [];
    const avoidRepos =
      options?.avoidRepos ?? (prefAvoid.length > 0 ? prefAvoid : undefined);
    const boostIssueTypes =
      options?.boostIssueTypes ??
      (prefBoostTypes.length > 0 ? prefBoostTypes : undefined);
    const diversityRatio = options?.diversityRatio ?? prefs.diversityRatio ?? 0;

    // Rotation cursors: start Phase 2's broad-search language fan-out at a
    // different variant each run (#249 follow-up), and walk the capped repo
    // lists of the starred/maintained phases window by window (#324, #333).
    // The merged phase reads every repo each run and ignores its cursor.
    const rotation = this.state.searchRotation ?? { languageOffset: 0 };

    let candidates: IssueCandidate[];
    let strategiesUsed: SearchResult["strategiesUsed"];
    try {
      ({ candidates, strategiesUsed } = await discovery.searchIssues({
        maxResults: options?.maxResults,
        strategies: options?.strategies,
        skippedUrls,
        preferLanguages,
        preferRepos,
        avoidRepos,
        boostIssueTypes,
        diversityRatio,
        interPhaseDelayMs: options?.interPhaseDelayMs,
        broadPhaseDelayMs: options?.broadPhaseDelayMs,
        languageRotationOffset: rotation.languageOffset,
        repoRotationOffsets: {
          merged: rotation.phase0Offset ?? 0,
          starred: rotation.starredOffset ?? 0,
          maintained: rotation.maintainedOffset ?? 0,
          seedOrgs: rotation.seedOrgOffset,
        },
        // A full search runs every enabled phase in one run, so it skips the
        // one-strategy round-robin (#336) that the default search uses.
        strategyRotationOffset: options?.full
          ? undefined
          : (rotation.strategyOffset ?? 0),
        // Thread the full flag so the discovery layer can apply per-phase
        // quotas and prevent early phases from starving later ones (#377).
        full: options?.full,
        starredSweep: options?.starredSweep
          ? { cursors: this.state.starredSweepCursors ?? {} }
          : undefined,
      }));
    } catch (err) {
      // A zero-candidate search throws ValidationError (see issue-discovery.ts)
      // instead of returning normally — the exact case rotation exists to fix,
      // since a broad phase that ran and found nothing must not leave the same
      // barren language slice leading the next run. Advance the cursor off the
      // strategiesUsed the error carries, then rethrow unchanged (#249 follow-up).
      if (err instanceof ValidationError) {
        this.advanceRotation(
          rotation,
          err.strategiesUsed ?? [],
          options?.full,
          discovery.maintainedWindowsRead,
        );
        this.saveStarredSweepCursors(discovery);
      }
      throw err;
    }
    this.saveStarredSweepCursors(discovery);

    // Advance each rotation cursor only when its phase actually ran —
    // otherwise a search that skipped it (e.g. sufficient results from
    // cheaper phases) would still shift that phase's next starting point.
    this.advanceRotation(
      rotation,
      strategiesUsed,
      options?.full,
      discovery.maintainedWindowsRead,
    );

    // Feed the freshly observed maintainer-responsiveness signals back into the
    // repo scores so the next search ranks responsive/active repos higher (#167).
    for (const c of candidates) {
      this.updateRepoSignalsFromHealth(c.projectHealth);
    }

    return {
      candidates,
      excludedRepos: this.state.preferences.excludeRepos,
      aiPolicyBlocklist: this.state.preferences.aiPolicyBlocklist,
      rateLimitWarning: discovery.rateLimitWarning ?? undefined,
      strategiesUsed,
    };
  }

  /**
   * Advance the rotation cursor of each phase that actually ran: the language
   * cursor for broad (#249 follow-up), the repo-window cursors for
   * merged/starred/maintained (#324, #333). Called on both the success path
   * and the zero-candidate ValidationError path — a phase that ran and found
   * nothing must still rotate, or the same barren slice would lead every
   * subsequent run. Skipped/gated phases don't burn a rotation slot. The
   * round-robin strategy cursor (#336) moves to just after the strategy that
   * led (the first one used), so the next search starts with the next one. A
   * full search ran every strategy, so it leaves that cursor where it was.
   */
  /** Persist the starred sweep cursors (#378) when the sweep ran. */
  private saveStarredSweepCursors(discovery: IssueDiscovery): void {
    if (!discovery.starredSweepCursors) return;
    this.state.starredSweepCursors = discovery.starredSweepCursors;
    this.dirty = true;
  }

  private advanceRotation(
    rotation: SearchRotation,
    strategiesUsed: readonly string[],
    full = false,
    maintainedWindowsRead: IssueDiscovery["maintainedWindowsRead"] = null,
  ): void {
    const ran = (strategy: string): number =>
      strategiesUsed.includes(strategy) ? 1 : 0;
    if (strategiesUsed.length === 0) return;
    this.state.searchRotation = {
      ...rotation,
      languageOffset: rotation.languageOffset + ran("broad"),
      phase0Offset: (rotation.phase0Offset ?? 0) + ran("merged"),
      starredOffset: (rotation.starredOffset ?? 0) + ran("starred"),
      // A window the maintained phase could not read is offered again (#414).
      maintainedOffset:
        (rotation.maintainedOffset ?? 0) +
        (maintainedWindowsRead?.starred === false ? 0 : ran("maintained")),
      seedOrgOffset:
        (rotation.seedOrgOffset ?? 0) +
        (maintainedWindowsRead?.seedOrgs === false ? 0 : ran("maintained")),
      strategyOffset: full
        ? rotation.strategyOffset
        : CONCRETE_STRATEGIES.indexOf(
            strategiesUsed[0] as (typeof CONCRETE_STRATEGIES)[number],
          ) + 1,
      lastRotatedAt: new Date().toISOString(),
    };
    this.dirty = true;
  }

  /**
   * Populate the `hasActiveMaintainers` repo-score signal from a freshly
   * computed projectHealth (#167). It was initialized false and never set, so
   * calculateScore's +1 active-maintainers weight was inert; `isActive`
   * (recent commit activity) is a real, already-computed proxy.
   *
   * `isResponsive` and `avgResponseDays` are deliberately NOT set here, and
   * `isResponsive` no longer carries a score weight at all (#167): real
   * responsiveness needs an actual response-time measurement (extra API calls)
   * that is out of scope, and `hasActiveMaintainers` already covers the
   * activity proxy. `hasHostileComments` stays a host-settable capability (it
   * needs comment sentiment, out of scope). A failed health check is skipped so
   * its neutral-default fields don't pollute the score.
   */
  private updateRepoSignalsFromHealth(health: ProjectHealth): void {
    if (health.checkFailed) return;
    this.updateRepoScore(health.repo, {
      signals: { hasActiveMaintainers: health.isActive },
    });
  }

  /**
   * Vet a single issue URL for claimability.
   */
  async vetIssue(issueUrl: string): Promise<IssueCandidate> {
    const discovery = new IssueDiscovery(
      this.githubToken,
      this.state.preferences,
      this,
    );
    return discovery.vetIssue(issueUrl);
  }

  /**
   * `scout features` — surfaces feature-scoped contribution opportunities
   * in repos where the user has 3+ merged PRs (configurable via
   * `featuresAnchorThreshold`), ranked into separate "quick wins" and
   * "bigger bets" buckets (split via `featuresSplitRatio`).
   *
   * Per-call `anchorThreshold` and `splitRatio` overrides take precedence
   * over the persisted preferences.
   *
   * When `broad` is true (#100), bypasses anchor resolution and runs a
   * cross-repo GitHub Search query for first-touch contributors who
   * haven't yet built repo relationships. Filters by user language
   * preferences and excluded repos/orgs.
   */
  async features(options?: {
    count?: number;
    anchorThreshold?: number;
    splitRatio?: number;
    broad?: boolean;
  }): Promise<FeatureSearchResult> {
    this.recordRunStart();
    this.evictStaleCacheEntries();
    this.cullExpiredSkips();
    const count = options?.count ?? 10;
    const skippedUrls = this.getSkippedUrls();
    // The vets are capped, so of the skips that complexIssues "warm" lets
    // through, only a transient one is tried again, and once a day at most.
    for (const s of this.getSkippedIssues()) {
      if (s.permanent !== false || isSkipRemembered(s.url)) {
        skippedUrls.add(s.url);
      }
    }
    const octokit = getOctokit(this.githubToken);
    const vetter = new IssueVetter(octokit, this);
    // Not returned, but saveResults moves a skip to the skip list, so the next
    // run spends its vets on other issues.
    const onSkipped = (c: IssueCandidate): void => {
      rememberSkip(c.issue.url);
      this.saveResults([c]);
    };
    const result = options?.broad
      ? await discoverFeaturesBroad({
          octokit,
          vetter,
          count,
          languages: this.state.preferences.languages,
          excludeRepos: this.state.preferences.excludeRepos,
          excludeOrgs: this.state.preferences.excludeOrgs,
          aiPolicyBlocklist: this.state.preferences.aiPolicyBlocklist,
          minStars: this.state.preferences.minStars,
          splitRatio:
            options?.splitRatio ?? this.state.preferences.featuresSplitRatio,
          skippedUrls,
          onSkipped,
        })
      : await discoverFeatures({
          octokit,
          vetter,
          repoScores: this.state.repoScores ?? {},
          count,
          excludeRepos: this.state.preferences.excludeRepos,
          excludeOrgs: this.state.preferences.excludeOrgs,
          aiPolicyBlocklist: this.state.preferences.aiPolicyBlocklist,
          minStars: this.state.preferences.minStars,
          anchorThreshold:
            options?.anchorThreshold ??
            this.state.preferences.featuresAnchorThreshold,
          splitRatio:
            options?.splitRatio ?? this.state.preferences.featuresSplitRatio,
          skippedUrls,
          onSkipped,
        });

    this.saveResults([...result.quickWins, ...result.biggerBets]);

    return result;
  }

  // ── Batch Vetting ───────────────────────────────────────────────────

  /**
   * Re-vet all saved results with bounded concurrency.
   * Classifies each as still_available, claimed, has_pr, closed, or error.
   * Optionally prunes unavailable issues from saved results.
   */
  async vetList(options?: VetListOptions): Promise<VetListResult> {
    this.evictStaleCacheEntries();
    const saved = this.getSavedResults();
    const concurrency = options?.concurrency ?? 5;
    const results: VetListEntry[] = [];
    const pending = new Map<string, Promise<void>>();
    // First 401 OR rate-limit short-circuits the whole batch. Unlike
    // vetIssuesParallel (which has a batch-level rateLimitHit flag the
    // search orchestrator surfaces via rateLimitWarning), vetList is the
    // user-facing CLI entry point — N rows of "rate limit exceeded" is the
    // exact silent-failure mode the documented strategy aims to prevent.
    let firstHardError: unknown = null;

    // One batched GraphQL lookup instead of a Search API call per repo, which
    // is capped at 30 a minute (#436). Same prefetch vetIssuesParallel uses.
    await new IssueVetter(
      getOctokit(this.githubToken),
      this,
    ).prefetchMergedPRCounts(
      saved.flatMap(({ issueUrl }) => {
        const p = parseGitHubUrl(issueUrl);
        return p ? [{ owner: p.owner, repo: p.repo }] : [];
      }),
    );

    for (const item of saved) {
      if (firstHardError) break;
      const task = this.vetIssue(item.issueUrl)
        .then((candidate) => {
          const status = this.classifyVetResult(candidate);
          // A failed check reports a pass, so "available" would be a guess.
          // As an error it leaves the recorded status alone (#450).
          if (
            status === "still_available" &&
            candidate.availabilityUnknown !== undefined
          ) {
            results.push({
              issueUrl: item.issueUrl,
              repo: item.repo,
              number: item.number,
              title: item.title,
              status: "error",
              ok: false,
              errorMessage: `Could not check availability: ${candidate.availabilityUnknown}`,
            });
            return;
          }
          results.push({
            issueUrl: item.issueUrl,
            repo: item.repo,
            number: item.number,
            title: item.title,
            status,
            ok: true,
            recommendation: candidate.recommendation,
            viabilityScore: candidate.viabilityScore,
          });
        })
        .catch((error) => {
          if (getHttpStatusCode(error) === 401 || isRateLimitError(error)) {
            firstHardError ??= error;
            return;
          }
          const status = getHttpStatusCode(error);
          const isGone = status === 404 || status === 410;
          results.push({
            issueUrl: item.issueUrl,
            repo: item.repo,
            number: item.number,
            title: item.title,
            status: isGone ? "closed" : "error",
            ok: false,
            errorMessage: errorMessage(error),
          });
        })
        .finally(() => {
          pending.delete(item.issueUrl);
        });

      pending.set(item.issueUrl, task);
      if (pending.size >= concurrency) {
        await Promise.race(pending.values());
      }
    }
    await Promise.allSettled(pending.values());

    if (firstHardError) {
      if (results.length > 0) {
        warn(
          "scout",
          `vetList aborted mid-batch after ${results.length} result(s) — discarding partial results due to auth/rate-limit failure`,
        );
      }
      throw firstHardError;
    }

    const summary = {
      total: results.length,
      stillAvailable: results.filter((r) => r.status === "still_available")
        .length,
      claimed: results.filter((r) => r.status === "claimed").length,
      closed: results.filter((r) => r.status === "closed").length,
      hasPR: results.filter((r) => r.status === "has_pr").length,
      errors: results.filter((r) => r.status === "error").length,
    };

    // Claim-watch (#165): compare each result's current status to the status
    // recorded on the saved result last time, then persist the new status so
    // the next run can diff again. "error" is transient — never a transition
    // target and never stored.
    const prevStatus = new Map(
      (this.state.savedResults ?? []).map((r) => [r.issueUrl, r.lastStatus]),
    );
    const transitions = results
      .filter((r) => r.status !== "error")
      .filter((r) => {
        const prev = prevStatus.get(r.issueUrl);
        return prev !== undefined && prev !== r.status;
      })
      .map((r) => ({
        issueUrl: r.issueUrl,
        repo: r.repo,
        number: r.number,
        from: prevStatus.get(r.issueUrl)!,
        to: r.status,
      }));

    const currentStatus = new Map(results.map((r) => [r.issueUrl, r.status]));
    for (const saved of this.state.savedResults ?? []) {
      const status = currentStatus.get(saved.issueUrl);
      if (status !== undefined && status !== "error") {
        saved.lastStatus = status;
        saved.lastStatusAt = stampAfter(saved.lastStatusAt);
      }
    }
    if (results.length > 0) this.dirty = true;

    let prunedCount: number | undefined;
    if (options?.prune) {
      // "error" says nothing about the issue, so an outage must not empty the
      // list (#450).
      const unavailableUrls = new Set(
        results
          .filter((r) => r.status !== "still_available" && r.status !== "error")
          .map((r) => r.issueUrl),
      );
      const saved = this.state.savedResults ?? [];
      const pruned = saved.filter((r) => unavailableUrls.has(r.issueUrl));
      this.state.savedResults = saved.filter(
        (r) => !unavailableUrls.has(r.issueUrl),
      );
      prunedCount = pruned.length;
      this.addTombstones(
        "saved",
        pruned.map((r) => ({ url: r.issueUrl, at: r.lastSeenAt })),
      );
      this.dirty = true;
    }

    return { results, summary, prunedCount, transitions };
  }

  private classifyVetResult(candidate: IssueCandidate): VetListEntry["status"] {
    // Closed wins over everything: GitHub returns 200 for closed issues, so
    // the 404/410 catch path alone never saw them (#120). Candidates cached
    // by older versions lack issueState and read as open.
    if (candidate.issueState === "closed") return "closed";
    const checks = candidate.vettingResult.checks;
    if (!checks.noExistingPR) return "has_pr";
    if (!checks.notClaimed) return "claimed";
    return "still_available";
  }

  // ── State Reads (ScoutStateReader implementation) ───────────────────

  getReposWithMergedPRs(): string[] {
    const repoCounts = new Map<string, number>();
    for (const pr of this.state.mergedPRs ?? []) {
      const repo = extractRepoFromUrl(pr.url);
      if (repo) {
        repoCounts.set(repo, (repoCounts.get(repo) ?? 0) + 1);
      }
    }
    // Sort by count descending
    return [...repoCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([repo]) => repo);
  }

  getReposWithOpenPRs(): string[] {
    const repoCounts = new Map<string, number>();
    for (const pr of this.state.openPRs ?? []) {
      const repo = extractRepoFromUrl(pr.url);
      if (repo) {
        repoCounts.set(repo, (repoCounts.get(repo) ?? 0) + 1);
      }
    }
    return [...repoCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([repo]) => repo);
  }

  getReposWithClosedPRs(): string[] {
    const repos = (this.state.closedPRs ?? []).map((pr) =>
      extractRepoFromUrl(pr.url),
    );
    return [...new Set(repos.filter((r) => r !== null))];
  }

  getStarredRepos(): string[] {
    return this.state.starredRepos;
  }

  getProjectCategories(): ProjectCategory[] {
    return this.state.preferences.projectCategories;
  }

  /** Configured GitHub username (used to classify own vs competing PRs, #166). */
  getGitHubUsername(): string {
    return this.state.preferences.githubUsername;
  }

  getRepoScore(repo: string): number | null {
    const score = this.state.repoScores[repo];
    return score ? score.score : null;
  }

  /**
   * Number of the user's PRs closed without merge in this repo (#125).
   * Prefers the tracked repo score; falls back to counting closedPRs so the
   * scoring penalty works even before a score record exists.
   */
  getClosedWithoutMergeCount(repo: string): number {
    const score = this.state.repoScores[repo];
    if (score) return score.closedWithoutMergeCount;
    return (this.state.closedPRs ?? []).filter(
      (p) => extractRepoFromUrl(p.url) === repo,
    ).length;
  }

  /**
   * SLM pre-triage config read from preferences (oss-autopilot#1122). Returns
   * `null` when no `slmTriageModel` is configured — the vetter skips the SLM
   * call entirely (#158).
   */
  getSLMTriageConfig(): SLMConfig | null {
    const model = this.state.preferences.slmTriageModel ?? "";
    if (!model) return null;
    return { model, host: this.state.preferences.slmTriageHost ?? "" };
  }

  getComplexIssuesMode(): "off" | "warm" {
    return this.state.preferences.complexIssues ?? "off";
  }

  /** Get current preferences (read-only). */
  getPreferences(): Readonly<ScoutPreferences> {
    return this.state.preferences;
  }

  /** Get repo score record for a specific repository. */
  getRepoScoreRecord(repo: string): Readonly<RepoScore> | undefined {
    return this.state.repoScores[repo];
  }

  // ── State Mutations ─────────────────────────────────────────────────

  /**
   * Record that a PR was merged in this repo.
   * Updates the merged PRs list and recalculates the repo score. The PR may
   * have been closed and reopened before, so earlier records of it are
   * dropped, or it would count as both merged and closed (#440).
   */
  recordMergedPR(pr: MergedPRRecord): void {
    const existing = this.state.mergedPRs ?? [];
    const closed = this.state.closedPRs ?? [];
    const open = this.state.openPRs ?? [];
    const isOther = (p: { url: string }) => p.url !== pr.url;
    // Deduplicate by URL
    const isNew = existing.every(isOther);
    if (!isNew && closed.every(isOther) && open.every(isOther)) return;

    if (isNew) {
      this.state.mergedPRs = [
        ...existing,
        { url: pr.url, title: pr.title, mergedAt: pr.mergedAt },
      ];
    }
    this.state.closedPRs = closed.filter(isOther);
    this.state.openPRs = open.filter(isOther);
    this.updateRepoScoreFromPRs(pr.repo);
    this.dirty = true;
  }

  /**
   * Record that a PR was closed without merge.
   */
  recordClosedPR(pr: ClosedPRRecord): void {
    const existing = this.state.closedPRs ?? [];
    if (existing.some((p) => p.url === pr.url)) return;

    // Closed again after we saw it reopened, so it must not look like the
    // closure that the reopening cancelled.
    const reopenedAt = this.state.tombstones?.find(
      (t) => tombstoneKey(t.list, t.url) === tombstoneKey("closed", pr.url),
    )?.removedAt;
    const closedAt =
      reopenedAt !== undefined && pr.closedAt <= reopenedAt
        ? stampAfter(reopenedAt)
        : pr.closedAt;
    this.state.closedPRs = [
      ...existing,
      { url: pr.url, title: pr.title, closedAt },
    ];
    this.updateRepoScoreFromPRs(pr.repo);
    this.dirty = true;
  }

  /**
   * Record that a PR is currently open in this repo.
   * Open PRs signal active engagement even when nothing is merged yet. A PR
   * recorded as closed has been reopened, so that record is dropped; otherwise
   * the next merge would take the PR for resolved.
   */
  recordOpenPR(pr: OpenPRRecord): void {
    const existing = this.state.openPRs ?? [];
    const closures = (this.state.closedPRs ?? []).filter(
      (p) => p.url === pr.url,
    );
    const isNew = existing.every((p) => p.url !== pr.url);
    if (!isNew && closures.length === 0) return;

    if (isNew) {
      this.state.openPRs = [
        ...existing,
        { url: pr.url, title: pr.title, openedAt: pr.openedAt },
      ];
    }
    if (closures.length > 0) {
      this.state.closedPRs = this.state.closedPRs.filter(
        (p) => p.url !== pr.url,
      );
      this.addTombstones(
        "closed",
        closures.map((p) => ({ url: p.url, at: p.closedAt })),
      );
      this.updateRepoScoreFromPRs(pr.repo);
    }
    this.dirty = true;
  }

  /**
   * Reconcile tracked open PRs against their current GitHub state (#164).
   *
   * `state.openPRs` was append-only — nothing transitioned an open PR to
   * merged/closed, so getReposWithOpenPRs() over-reported forever once a PR
   * merged. This checks each open PR, records merges/closures (which updates
   * the repo score), prunes resolved entries, and checkpoints. Cheaper than a
   * full bootstrap, so a host can call it on daily startup. Transient errors
   * leave the entry in place; auth/rate-limit failures propagate.
   */
  async syncOpenPRs(): Promise<SyncResult> {
    const octokit = getOctokit(this.githubToken);
    const open = this.state.openPRs ?? [];
    const result: SyncResult = {
      checked: open.length,
      merged: 0,
      closed: 0,
      stillOpen: 0,
      errors: 0,
    };
    const remaining: typeof open = [];

    for (const pr of open) {
      const parsed = parseGitHubUrl(pr.url);
      if (!parsed || parsed.type !== "pull") {
        remaining.push(pr);
        result.errors++;
        continue;
      }
      const repoFullName = `${parsed.owner}/${parsed.repo}`;
      try {
        const { data } = await octokit.pulls.get({
          owner: parsed.owner,
          repo: parsed.repo,
          pull_number: parsed.number,
        });
        if (data.merged) {
          this.recordMergedPR({
            url: pr.url,
            title: pr.title,
            mergedAt: data.merged_at ?? new Date().toISOString(),
            repo: repoFullName,
          });
          result.merged++;
        } else if (data.state === "closed") {
          this.recordClosedPR({
            url: pr.url,
            title: pr.title,
            closedAt: data.closed_at ?? new Date().toISOString(),
            repo: repoFullName,
          });
          result.closed++;
        } else {
          remaining.push(pr);
          result.stillOpen++;
        }
      } catch (err) {
        // Auth/rate-limit aborts the whole sync; a transient/404 leaves the
        // entry untouched so a later sync can retry rather than losing it.
        rethrowIfFatal(err);
        warn("scout", `sync: could not check ${pr.url}: ${errorMessage(err)}`);
        remaining.push(pr);
        result.errors++;
      }
    }

    this.state.openPRs = remaining;
    this.dirty = true;
    const persisted = await this.checkpoint();
    return persisted ? result : { ...result, persistFailed: true };
  }

  /**
   * Update repo score with observed signals.
   */
  updateRepoScore(repo: string, update: Partial<RepoScoreUpdate>): void {
    const existing = this.state.repoScores[repo];
    const base: RepoScore = existing ?? {
      repo,
      score: 5,
      mergedPRCount: 0,
      closedWithoutMergeCount: 0,
      avgResponseDays: null,
      lastEvaluatedAt: new Date().toISOString(),
      signals: {
        hasActiveMaintainers: false,
        isResponsive: false,
        hasHostileComments: false,
      },
    };

    const updated: RepoScore = {
      ...base,
      ...update,
      repo,
      lastEvaluatedAt: new Date().toISOString(),
      signals: { ...base.signals, ...(update.signals ?? {}) },
    };

    // Recalculate score
    updated.score = calculateRepoScore(updated);
    this.state.repoScores[repo] = updated;
    this.dirty = true;
  }

  /**
   * Update user preferences. Pass only the keys being set: each one is
   * recorded as set now and wins the next merge (#405).
   */
  updatePreferences(updates: Partial<ScoutPreferences>): void {
    applyPreferences(this.state, updates);
    this.dirty = true;
  }

  /**
   * Update starred repos cache.
   */
  setStarredRepos(repos: string[]): void {
    this.state.starredRepos = repos;
    this.state.starredReposLastFetched = new Date().toISOString();
    this.dirty = true;
  }

  // ── Saved Results ───────────────────────────────────────────────────

  /**
   * Save search candidates to state, deduplicating by URL.
   * If a candidate already exists, updates score/recommendation/lastSeenAt
   * but preserves firstSeenAt. A manually skipped issue is not saved; an
   * earlier skip by the vetter is dropped, because it has now changed its mind
   * (#407).
   */
  saveResults(
    candidates: Array<
      IssueCandidate | (IssueCandidate & { horizon?: Horizon })
    >,
  ): void {
    // Not before the start of this run, which can be ahead of the clock.
    const now = new Date().toISOString();
    const runStart = this.state.lastSearchAt;
    const firstSeenAt = runStart && runStart > now ? runStart : now;
    const existing = new Map(
      (this.state.savedResults ?? []).map((r) => [r.issueUrl, r]),
    );

    const skips = new Map(
      (this.state.skippedIssues ?? []).map((s) => [s.url.toLowerCase(), s]),
    );
    const overturned = new Set<string>();

    for (const c of candidates) {
      // A vetter "skip" is a decision, not a result: route it to the skip list
      // (#343). Terminal reasons (issue closed, PR merged) are permanent; transient
      // reasons (closed competing PR, own in-flight PR, soft-skip accumulation) use
      // a TTL so a stale claim or dead PR attempt doesn't hide the issue forever (#348).
      if (c.recommendation === "skip") {
        existing.delete(c.issue.url);
        const TERMINAL_REASONS = new Set([
          "Issue is closed",
          "Linked PR already merged",
        ]);
        const permanent = c.reasonsToSkip.some((r) => TERMINAL_REASONS.has(r));
        this.skipIssue(c.issue.url, {
          repo: c.issue.repo,
          number: c.issue.number,
          title: c.issue.title,
          reason: c.reasonsToSkip.join("; ") || "vetter: skip",
          permanent,
          source: "vetter",
        });
        continue;
      }
      const skip = skips.get(c.issue.url.toLowerCase());
      if (skip && isManualSkip(skip)) continue;
      if (skip) {
        overturned.add(c.issue.url.toLowerCase());
        this.addTombstones("vetter-skips", [
          { url: skip.url, at: skip.skippedAt },
        ]);
      }
      const prev = existing.get(c.issue.url);
      existing.set(c.issue.url, {
        // Keeps lastStatus, which only vet-list sets, and unknown keys (#440).
        ...prev,
        issueUrl: c.issue.url,
        repo: c.issue.repo,
        number: c.issue.number,
        title: c.issue.title,
        labels: c.issue.labels,
        recommendation: c.recommendation,
        viabilityScore: c.viabilityScore,
        searchPriority: c.searchPriority,
        firstSeenAt: prev?.firstSeenAt ?? firstSeenAt,
        lastSeenAt: this.stampFor(c.issue.url, prev?.lastSeenAt),
        lastScore: c.viabilityScore,
        horizon: ("horizon" in c ? c.horizon : undefined) ?? prev?.horizon,
      });
    }

    this.state.savedResults = [...existing.values()];
    if (overturned.size > 0) {
      this.state.skippedIssues = this.getSkippedIssues().filter(
        (s) => !overturned.has(s.url.toLowerCase()),
      );
    }
    this.dirty = true;
  }

  /**
   * Get all saved results.
   */
  getSavedResults(): SavedCandidate[] {
    return this.state.savedResults ?? [];
  }

  /**
   * Clear all saved results.
   */
  clearResults(): void {
    this.addTombstones(
      "saved",
      (this.state.savedResults ?? []).map((r) => ({
        url: r.issueUrl,
        at: r.lastSeenAt,
      })),
    );
    this.state.savedResults = [];
    this.dirty = true;
  }

  /**
   * Record deletion tombstones (#117) so a later gist merge does not
   * resurrect these URLs from another machine's copy. A re-add with a newer
   * timestamp overrides the tombstone in mergeStates. A tombstone covers only
   * the list it names (#445). `at` is the removed entry's own timestamp.
   */
  private addTombstones(
    list: TombstoneList,
    removed: { url: string; at: string }[],
  ): void {
    if (removed.length === 0) return;
    const byKey = new Map(
      withoutExpired(this.state.tombstones ?? []).map((t) => [
        tombstoneKey(t.list, t.url),
        t,
      ]),
    );
    for (const { url, at } of removed) {
      const key = tombstoneKey(list, url);
      const removedAt = stampAfter(at, byKey.get(key)?.removedAt);
      byKey.set(key, { url, removedAt, list });
    }
    this.state.tombstones = [...byKey.values()];
  }

  /**
   * Timestamp for adding `url` to a list: later than `earlier` and than every
   * deletion of it, whatever its list, because older binaries apply a
   * tombstone to all lists.
   */
  private stampFor(url: string, ...earlier: (string | undefined)[]): string {
    const key = url.toLowerCase();
    return stampAfter(
      ...earlier,
      ...(this.state.tombstones ?? [])
        .filter((t) => t.url.toLowerCase() === key)
        .map((t) => t.removedAt),
    );
  }

  // ── Skip List ───────────────────────────────────────────────────────

  /**
   * Skip an issue. Pass `permanent: false` for vetter-derived transient skips
   * so they expire via cullExpiredSkips (#348); manual skips default to permanent.
   * A skip counts as the user's own, which the vetter never overrides, unless
   * `source` is "vetter".
   * @returns false when the issue was already skipped. Skipping by hand again
   * still renews the date, so save the state in that case too.
   */
  skipIssue(
    url: string,
    metadata?: {
      repo?: string;
      number?: number;
      title?: string;
      reason?: string;
      permanent?: boolean;
      source?: "vetter";
    },
  ): boolean {
    const existing = this.state.skippedIssues ?? [];
    const permanent = metadata?.permanent ?? true;
    const reason = metadata?.reason;
    const manual = metadata?.source !== "vetter";
    const key = url.toLowerCase();
    const hit = existing.find((s) => s.url.toLowerCase() === key);
    const skippedAt = this.stampFor(
      url,
      hit?.skippedAt,
      ...(this.state.savedResults ?? [])
        .filter((r) => r.issueUrl.toLowerCase() === key)
        .map((r) => r.lastSeenAt),
    );
    if (hit) {
      // Upgrade a transient entry to permanent if a terminal reason is seen
      // later (e.g., issue gets closed after a closed-competing-PR skip was
      // recorded), and any vetter entry to a manual one: search() lets some
      // vetter skips through by their reason, so a manual skip must not keep
      // it (#407).
      const wasManual = isManualSkip(hit);
      const upgrade =
        (permanent && hit.permanent === false) || (manual && !wasManual);
      if (!upgrade) {
        if (manual) {
          // Deciding again must outlive an unskip made elsewhere in between.
          hit.skippedAt = skippedAt;
          this.dirty = true;
        }
        return false;
      }
      hit.permanent = permanent || hit.permanent !== false;
      hit.source = manual || wasManual ? "user" : "vetter";
      if (reason) hit.reason = reason;
      else delete hit.reason;
      // Bump skippedAt so the upgraded entry wins the gist merge over the
      // stale transient copy, and outlives a cull tombstone another
      // machine recorded for that copy.
      hit.skippedAt = skippedAt;
    } else {
      this.state.skippedIssues = [
        ...existing,
        {
          url,
          repo: metadata?.repo ?? "",
          number: metadata?.number ?? 0,
          title: metadata?.title ?? "",
          skippedAt,
          permanent,
          source: manual ? "user" : "vetter",
          ...(reason ? { reason } : {}),
        },
      ];
    }
    // Also remove from saved results if present. No tombstone needed: the
    // skip entry itself is the durable record, and mergeStates reconciles
    // saved results against the skip list so a merge can't resurrect a
    // skipped URL into the saved list (#117).
    if (this.state.savedResults) {
      this.state.savedResults = this.state.savedResults.filter(
        (r) => r.issueUrl.toLowerCase() !== key,
      );
    }
    this.dirty = true;
    return true;
  }

  /**
   * Get all skipped issues.
   */
  getSkippedIssues(): SkippedIssue[] {
    return this.state.skippedIssues ?? [];
  }

  /**
   * Remove a specific issue from the skip list.
   */
  unskipIssue(url: string): void {
    const key = url.toLowerCase();
    const isHit = (s: SkippedIssue) => s.url.toLowerCase() === key;
    const skips = this.state.skippedIssues ?? [];
    this.state.skippedIssues = skips.filter((s) => !isHit(s));
    this.addTombstones(
      "skipped",
      skips.filter(isHit).map((s) => ({ url, at: s.skippedAt })),
    );
    this.dirty = true;
  }

  /**
   * Clear all skipped issues.
   */
  clearSkippedIssues(): void {
    this.addTombstones(
      "skipped",
      (this.state.skippedIssues ?? []).map((s) => ({
        url: s.url,
        at: s.skippedAt,
      })),
    );
    this.state.skippedIssues = [];
    this.dirty = true;
  }

  /**
   * Remove non-permanent skipped issues older than maxDays (default 90).
   * Called at the start of each search (#348) to re-surface issues whose
   * transient block condition (closed competing PR, own in-flight PR, soft-skip
   * accumulation) has aged out. Permanent entries (manual skips, terminal vetter
   * reasons) are never touched. Culled URLs get deletion tombstones so a gist
   * merge with another machine's older copy does not bring them back.
   * @returns The number of expired entries that were removed.
   */
  cullExpiredSkips(maxDays: number = 90): number {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - maxDays);
    const culled: { url: string; at: string }[] = [];
    this.state.skippedIssues = (this.state.skippedIssues ?? []).filter((s) => {
      // Permanent entries are never culled.
      if (s.permanent !== false) return true;
      const d = new Date(s.skippedAt);
      if (isNaN(d.getTime())) {
        return true; // keep entries with invalid dates rather than silently dropping
      }
      if (d >= cutoff) return true;
      culled.push({ url: s.url, at: s.skippedAt });
      return false;
    });
    if (culled.length > 0) {
      this.addTombstones("expired-skips", culled);
      this.dirty = true;
    }
    return culled.length;
  }

  // ── Persistence ─────────────────────────────────────────────────────

  /**
   * Check if state has uncommitted changes.
   */
  isDirty(): boolean {
    return this.dirty;
  }

  /**
   * Save to ~/.oss-scout/state.json, first merging in what other processes
   * wrote there since this scout loaded it. An MCP server runs for days (#294)
   * and a full CLI search for minutes (#409), so writing the state as loaded
   * would drop their changes. Throws when the file cannot be read or written.
   *
   * checkpoint() calls this in local mode. The CLI calls it directly, because
   * its scouts also save locally in the other modes.
   */
  saveLocal(): void {
    withStateLock(() => {
      this.state = mergeStates(this.state, loadLocalState());
      saveLocalState(this.state);
    });
  }

  /**
   * Run a synchronous reload, change and checkpoint while no other process
   * saves state.json. `fn` may return a promise, but only what it does before
   * its first await is covered. Runs `fn` as is in the other modes, which do
   * not save that file and may have no writable home folder.
   */
  withLocalLock<T>(fn: () => T): T {
    return this.persistLocal ? withStateLock(fn) : fn();
  }

  /**
   * Pick up what other processes saved to ~/.oss-scout/state.json, keeping
   * changes not yet saved here (#440). For a long-lived local-mode scout; does
   * nothing in the other modes. A missing or unreadable file leaves the state
   * as it is.
   */
  reloadLocal(): void {
    if (!this.persistLocal) return;
    try {
      const saved = readLocalState();
      if (!saved) return;
      this.state = this.dirty ? mergeStates(this.state, saved) : saved;
    } catch (err) {
      warn("scout", `State was not reloaded: ${errorMessage(err)}`);
    }
  }

  /**
   * Push pending changes to the persistence layer.
   * Pushes to gist if gist persistence is configured.
   */
  async checkpoint(): Promise<boolean> {
    if (!this.dirty) return true;
    this.state.lastRunAt = new Date().toISOString();

    if (this.gistStore) {
      const ok = await this.gistStore.push(this.state);
      if (!ok) return false;
    }

    if (this.persistLocal) {
      // Honest persistence: in local mode the previous no-op return true
      // claimed success while saving nothing (#116). A failed write keeps
      // the dirty flag and reports failure.
      try {
        this.saveLocal();
      } catch (err) {
        warn("scout", `State was not saved: ${errorMessage(err)}`);
        return false;
      }
    }

    this.dirty = false;
    return true;
  }

  /**
   * Get the full state snapshot for serialization or external consumption.
   */
  getState(): Readonly<ScoutState> {
    return this.state;
  }

  // ── Private helpers ─────────────────────────────────────────────────

  private updateRepoScoreFromPRs(repo: string): void {
    const mergedCount = (this.state.mergedPRs ?? []).filter(
      (p) => extractRepoFromUrl(p.url) === repo,
    ).length;
    const closedCount = (this.state.closedPRs ?? []).filter(
      (p) => extractRepoFromUrl(p.url) === repo,
    ).length;

    this.updateRepoScore(repo, {
      mergedPRCount: mergedCount,
      closedWithoutMergeCount: closedCount,
      lastMergedAt:
        mergedCount > 0
          ? (this.state.mergedPRs ?? [])
              .filter((p) => extractRepoFromUrl(p.url) === repo)
              .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))[0]?.mergedAt
          : undefined,
    });
  }
}
