/**
 * Warm-repo watch — list and rank the open issues of every repo the user has
 * a relationship with (merged or open PRs).
 *
 * Replaces the per-repo REST walk the merged phase used to do over a rotating
 * window of 10 repos. One aliased GraphQL query covers a batch of repos and
 * returns the fields needed to decide which issues deserve a vet (assignee,
 * closing PR, author association, comment count), so every warm repo is read
 * on every run and the vet budget goes to the issues most likely to be
 * takeable instead of to whichever four happen to be newest. The maintained
 * phase lists its seed and starred repos through the same query.
 */

import type { Octokit } from "@octokit/rest";
import { errorMessage, getHttpStatusCode, isRateLimitError } from "./errors.js";
import { getHttpCache, versionedCacheKey } from "./http-cache.js";
import { info, warn } from "./logger.js";
import {
  applyPerRepoCap,
  isViable,
  viableFirst,
  MAINTAINER_ASSOCIATIONS,
  type GitHubSearchItem,
} from "./issue-filtering.js";
import type { IssueVetter } from "./issue-vetting.js";
import {
  interleaveArrays,
  KNOWN_REPO_PER_REPO_CAP,
  MAINTAINED_PUSHED_DAYS,
} from "./search-phases.js";
import type { IssueCandidate } from "./types.js";
import { sleep } from "./utils.js";

const MODULE = "warm-repos";

/**
 * Repos per query. A busy repo's 30 issues with labels can trip GitHub's
 * per-query resource limit and null out its batch neighbours; 8 keeps that
 * rare, and `listWarmRepoIssues` retries the casualties one at a time.
 */
const BATCH_SIZE = 8;

/** Newest open issues read per repo. */
const ISSUES_PER_REPO = 30;

/** Pause between batches; GraphQL bills the points bucket, so a light pace is enough. */
const INTER_BATCH_DELAY_MS = 500;

/**
 * Batches in a row that yielded nothing, even retried repo by repo, before the
 * walk gives up. Two means the API is down, not that one repo is heavy.
 */
const MAX_DEAD_BATCHES = 2;

/** Same segment rule GitHub applies to owner and repo names. */
const GH_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/**
 * Issues vetted per repo: one more than the per-repo result cap, so a single
 * vetter reject does not cost the repo a result slot.
 */
const VET_PER_REPO = KNOWN_REPO_PER_REPO_CAP + 1;

/**
 * Ceiling on issues vetted per run. Every vet costs REST calls and none stops
 * early, so without it a large `maxResults` (the CLI count is unbounded) turns
 * into hundreds of vets.
 */
const MAX_VETS = 60;

/**
 * How long a vetter skip is remembered. The ranking is deterministic, so a
 * skipped issue that did not make the returned slice would otherwise be vetted
 * again on every run and crowd out issues further down.
 *
 * ponytail: 24h because that is when the HTTP cache evicts entries, and no
 * command clears it sooner (`skip --remove` does not). A longer or clearable
 * memory needs a field in scout state.
 */
const SKIP_MEMORY_MS = 24 * 60 * 60 * 1000;

/** GraphQL error types that a retry cannot fix. */
const PERMANENT_ERROR_TYPES = new Set(["NOT_FOUND", "FORBIDDEN"]);

/**
 * An open issue nobody has taken (unassigned, no open or merged PR that
 * closes it), plus the ranking signals.
 */
export interface WarmIssue extends GitHubSearchItem {
  /** "owner/repo", as GitHub names the repo today. */
  repo: string;
  /**
   * The name the repo was asked for by. Differs from `repo` after a rename or
   * transfer; exclusion lists and repo scores may be keyed on either.
   */
  listedAs: string;
  createdAt: string;
  /** Filed by an OWNER, MEMBER or COLLABORATOR of the repo other than the user. */
  maintainerFiled: boolean;
  commentCount: number;
}

interface IssueNode {
  url: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  authorAssociation: string;
  viewerDidAuthor: boolean;
  assignees: { totalCount: number };
  comments: { totalCount: number };
  labels: { nodes: { name: string }[] } | null;
  closedByPullRequestsReferences: { totalCount: number } | null;
}

interface RepoNode {
  nameWithOwner: string;
  isArchived: boolean;
  pushedAt?: string | null;
  stargazerCount?: number;
  issues: { nodes: (IssueNode | null)[] | null } | null;
}

type BatchResponse<N> = Record<string, N | null | undefined>;

/** Fields the warm-repo listing reads from each repository. */
const WARM_REPO_FIELDS = `nameWithOwner
        isArchived
        pushedAt
        stargazerCount
        issues(first: ${ISSUES_PER_REPO}, states: OPEN, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes {
            url
            title
            createdAt
            updatedAt
            authorAssociation
            viewerDidAuthor
            assignees { totalCount }
            comments { totalCount }
            labels(first: 10) { nodes { name } }
            closedByPullRequestsReferences(first: 1, includeClosedPrs: false) { totalCount }
          }
        }`;

/**
 * Query `fields` of one batch of repositories, aliased r0, r1 and so on.
 * Returns whatever aliases resolved plus the error type GitHub reported for
 * the others (a retry cannot fix PERMANENT_ERROR_TYPES). Throws when
 * nothing resolved or the points bucket is exhausted.
 *
 * `noRetry` turns off octokit's own retries (three, with 1s, 4s and 9s of
 * backoff) for this query.
 */
export async function queryRepos<N>(
  octokit: Octokit,
  repos: string[],
  fields: string,
  noRetry = false,
): Promise<{ data: BatchResponse<N>; errorTypes: Map<string, string> }> {
  const varDefs: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string> = {};
  repos.forEach((fullName, i) => {
    const [owner, name] = fullName.split("/") as [string, string];
    varDefs.push(`$o${i}: String!, $n${i}: String!`);
    variables[`o${i}`] = owner;
    variables[`n${i}`] = name;
    selections.push(
      `r${i}: repository(owner: $o${i}, name: $n${i}) {
        ${fields}
      }`,
    );
  });
  const query = `query warmRepoIssues(${varDefs.join(", ")}) {\n${selections.join("\n")}\n}`;

  try {
    return {
      data: await octokit.graphql<BatchResponse<N>>(query, {
        ...variables,
        ...(noRetry ? { request: { retries: 0 } } : {}),
      }),
      errorTypes: new Map(),
    };
  } catch (err) {
    // octokit attaches the aliases that did resolve to `.data` when only part
    // of the batch errored.
    const partial = (err as { data?: BatchResponse<N> | null }).data;
    if (!partial || isRateLimitError(err)) throw err;
    const gqlErrors =
      (err as { errors?: Array<{ type?: string; path?: unknown[] }> }).errors ??
      [];
    return {
      data: partial,
      errorTypes: new Map(
        gqlErrors.map((e) => [String(e.path?.[0]), e.type ?? ""]),
      ),
    };
  }
}

/** Takeable issues from one resolved repo node, or null when the node did not resolve. */
function takeableIssues(
  listedAs: string,
  node: RepoNode | null | undefined,
  minStars: number,
  pushedSince?: number,
): WarmIssue[] | null {
  const nodes = node?.issues?.nodes;
  if (!node || !nodes) return null;
  if (node.isArchived) return [];
  if ((node.stargazerCount ?? 0) < minStars) return [];
  if (
    pushedSince !== undefined &&
    !(Date.parse(node.pushedAt ?? "") >= pushedSince)
  ) {
    return [];
  }
  // GraphQL follows renames, so name the repo as GitHub does now: the issue
  // URLs use that name, and so will the vetted candidates.
  const repo = node.nameWithOwner;
  return nodes.flatMap((n) => {
    if (!n) return [];
    if (n.assignees.totalCount > 0) return [];
    if ((n.closedByPullRequestsReferences?.totalCount ?? 0) > 0) return [];
    return [
      {
        html_url: n.url,
        repository_url: `https://api.github.com/repos/${repo}`,
        updated_at: n.updatedAt,
        title: n.title,
        labels: (n.labels?.nodes ?? []).map((l) => ({ name: l.name })),
        repo,
        listedAs,
        createdAt: n.createdAt,
        maintainerFiled:
          MAINTAINER_ASSOCIATIONS.has(n.authorAssociation) &&
          !n.viewerDidAuthor,
        commentCount: n.comments.totalCount,
      },
    ];
  });
}

/**
 * List the newest open issues of every repo in `repos` that nobody has taken:
 * unassigned and without an open or merged PR that closes them. Archived repos
 * and repos below `minStars` yield nothing: a past merge does not exempt a
 * repo from the user's star floor. Each issue appears once even when two names in `repos` point
 * at the same (renamed) repo.
 *
 * A 401 propagates. A rate limit stops the walk and returns what was read,
 * flagged, so the caller can report an incomplete search. Any other failure
 * costs only the repos involved, unless batch after batch yields nothing, in
 * which case the walk stops (`stoppedEarly`) and the rest count as failed.
 *
 * With `pushedSince` (epoch ms), repos not pushed since then yield nothing.
 */
export async function listWarmRepoIssues(
  octokit: Octokit,
  repos: string[],
  minStars = 0,
  pushedSince?: number,
): Promise<{
  items: WarmIssue[];
  failedRepos: number;
  rateLimitHit: boolean;
  stoppedEarly?: true;
}> {
  const valid = repos.filter((r) => {
    const parts = r.split("/");
    return parts.length === 2 && parts.every((p) => GH_NAME_PATTERN.test(p));
  });
  const byUrl = new Map<string, WarmIssue>();
  let failedRepos = repos.length - valid.length;
  let rateLimitHit = false;

  /**
   * Read one batch. Returns the repos worth retrying on their own, or null
   * when the query itself failed.
   */
  const read = async (
    batch: string[],
    noRetry = false,
  ): Promise<string[] | null> => {
    try {
      const { data, errorTypes } = await queryRepos<RepoNode>(
        octokit,
        batch,
        WARM_REPO_FIELDS,
        noRetry,
      );
      const retry: string[] = [];
      batch.forEach((repo, j) => {
        const found = takeableIssues(
          repo,
          data[`r${j}`],
          minStars,
          pushedSince,
        );
        if (found) for (const issue of found) byUrl.set(issue.html_url, issue);
        // A repo that did not resolve next to others most likely lost out to
        // the per-query resource limit; alone it fits.
        else if (
          batch.length > 1 &&
          !PERMANENT_ERROR_TYPES.has(errorTypes.get(`r${j}`) ?? "")
        )
          retry.push(repo);
        else failedRepos++;
      });
      return retry;
    } catch (err) {
      if (getHttpStatusCode(err) === 401) throw err;
      if (isRateLimitError(err)) {
        warn(MODULE, `Rate limit hit listing warm repos: ${errorMessage(err)}`);
        rateLimitHit = true;
        return [];
      }
      warn(
        MODULE,
        `Failed to list issues for ${batch.join(", ")}: ${errorMessage(err)}`,
      );
      return null;
    }
  };

  let stoppedEarly: true | undefined;
  let deadBatches = 0;
  for (let i = 0; i < valid.length && !rateLimitHit; i += BATCH_SIZE) {
    if (i > 0) await sleep(INTER_BATCH_DELAY_MS);
    const batch = valid.slice(i, i + BATCH_SIZE);
    const first = await read(batch);
    let alive = first !== null;
    if (first === null && batch.length === 1) failedRepos++;
    // A batch that failed outright is retried repo by repo as well: batches
    // are cut the same way every run, so one repo that breaks its query would
    // otherwise hide the same seven neighbours forever. Octokit already
    // retried the failed batch with backoff, so its repos get one attempt
    // each: eight more rounds of backoff would turn an outage into minutes.
    for (const repo of first ?? (batch.length > 1 ? batch : [])) {
      if (rateLimitHit) break;
      if ((await read([repo], first === null)) === null) failedRepos++;
      else alive = true;
    }
    deadBatches = alive ? 0 : deadBatches + 1;
    if (deadBatches >= MAX_DEAD_BATCHES) {
      warn(
        MODULE,
        `${deadBatches} batches in a row returned nothing; stopping the warm-repo walk`,
      );
      failedRepos += Math.max(0, valid.length - (i + batch.length));
      stoppedEarly = true;
      break;
    }
  }

  return {
    items: [...byUrl.values()],
    failedRepos,
    rateLimitHit,
    stoppedEarly,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Order warm issues by how likely they are to be worth a vet, best first.
 *
 * Weights follow the user-history pattern this phase exists to exploit: most
 * merged PRs were opened within two days of the issue being filed, on issues
 * nobody had commented on yet, and maintainer-filed issues arrive already
 * scoped. `repoScore` (1-10, null when the repo has no record) carries the
 * relationship: merges raise it, PRs closed without merge lower it. A renamed
 * repo is looked up under its current name, then the name it was listed by.
 *
 * ponytail: hand-set additive weights. Fit them to merge outcomes once the
 * caller records which surfaced issues turned into merged PRs.
 */
export function rankWarmIssues(
  items: WarmIssue[],
  repoScore: (repo: string) => number | null,
  now: Date = new Date(),
): WarmIssue[] {
  const score = (issue: WarmIssue): number => {
    const ageDays = (now.getTime() - Date.parse(issue.createdAt)) / DAY_MS;
    const freshness =
      ageDays <= 2 ? 3 : ageDays <= 14 ? 2 : ageDays <= 30 ? 1 : 0;
    return (
      freshness +
      (issue.maintainerFiled ? 3 : 0) +
      (issue.commentCount === 0 ? 2 : 0) +
      (repoScore(issue.repo) ?? repoScore(issue.listedAs) ?? 5) / 2
    );
  };
  return items
    .map((issue) => ({ issue, score: score(issue) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        Date.parse(b.issue.createdAt) - Date.parse(a.issue.createdAt),
    )
    .map((entry) => entry.issue);
}

/**
 * The issues the caller's filter keeps. The filter is keyed on repo names from
 * config and state, which after a rename may be the old name or the new one,
 * so an issue must pass under both.
 */
function applyRepoFilter(
  items: WarmIssue[],
  filterFn: (items: GitHubSearchItem[]) => GitHubSearchItem[],
): WarmIssue[] {
  const passing = (candidates: GitHubSearchItem[]): Set<string> =>
    new Set(filterFn(candidates).map((i) => i.html_url));
  const kept = passing(items);
  const keptAsListed = passing(
    items.map((i) => ({
      ...i,
      repository_url: `https://api.github.com/repos/${i.listedAs}`,
    })),
  );
  return items.filter(
    (i) => kept.has(i.html_url) && keptAsListed.has(i.html_url),
  );
}

/** The top {@link VET_PER_REPO} issues of each repo, in the order given. */
function capVetsPerRepo(ranked: WarmIssue[]): WarmIssue[] {
  return applyPerRepoCap(
    ranked.map((item) => ({ item, issue: { repo: item.repo } })),
    VET_PER_REPO,
  ).map((i) => i.item);
}

/** Repos the maintained phase reads, by where they came from. */
export interface RepoSource {
  name: string;
  repos: string[];
}

/**
 * Untaken issues of recently pushed repos from several sources, ready to vet:
 * filtered, best issues first within each source, and the sources taking turns
 * so none of them can use up the vet budget alone (#414).
 *
 * Every repo is read, eight per query, instead of stopping at a number of
 * issues. `complete` is false when a rate limit or outage cut the walk short,
 * so the caller can offer the same repos again.
 */
export async function listMaintainedRepoIssues(
  octokit: Octokit,
  sources: RepoSource[],
  minStars: number,
  filterFn: (items: GitHubSearchItem[]) => GitHubSearchItem[],
): Promise<{ items: WarmIssue[]; complete: boolean; rateLimitHit: boolean }> {
  const seen = new Set<string>();
  const unique = sources.map(({ name, repos }) => ({
    name,
    repos: new Set(repos.filter((r) => !seen.has(r) && seen.add(r))),
  }));
  const { items, failedRepos, rateLimitHit, stoppedEarly } =
    await listWarmRepoIssues(
      octokit,
      [...seen],
      minStars,
      Date.now() - MAINTAINED_PUSHED_DAYS * DAY_MS,
    );
  if (failedRepos > 0) {
    info(MODULE, `Maintained: ${failedRepos} repo(s) could not be read`);
  }
  const eligible = applyRepoFilter(items, filterFn);
  const perSource = unique.map(({ name, repos }) => {
    const own = (i: WarmIssue): boolean => repos.has(i.listedAs);
    const kept = eligible.filter(own);
    info(
      MODULE,
      `Maintained: ${name}: ${repos.size} repos, ` +
        `${items.filter(own).length} issues listed, ${kept.length} kept`,
    );
    return capVetsPerRepo(rankWarmIssues(kept, () => null));
  });
  return {
    items: interleaveArrays(perSource),
    complete: !rateLimitHit && !stoppedEarly,
    rateLimitHit,
  };
}

const skipMemoryKey = (url: string): string =>
  versionedCacheKey(`warm-skip:${url}`);

/** Keep a vetter skip out of the vets for SKIP_MEMORY_MS. */
export function rememberSkip(url: string): void {
  getHttpCache().set(skipMemoryKey(url), "", true);
}

/** True when rememberSkip was called for the issue within SKIP_MEMORY_MS. */
export function isSkipRemembered(url: string): boolean {
  return (
    getHttpCache().getEntryIfFresh(skipMemoryKey(url), SKIP_MEMORY_MS) !== null
  );
}

/**
 * List the untaken open issues of every warm repo, rank them on the listing
 * payload, and vet only the top of that ranking. Returns up to `maxResults`
 * candidates, at most two per repo, in rank order with viable ones first.
 *
 * The ranking decides which issues are vetted and which two a repo keeps. The
 * search's final sort then orders candidates by recommendation and viability
 * score, with this order breaking ties.
 *
 * A vetting failure other than a 401 costs this phase its candidates, not the
 * whole search; `vetError` carries its message.
 */
export async function fetchWarmRepoCandidates(
  octokit: Octokit,
  vetter: IssueVetter,
  repos: string[],
  maxResults: number,
  filterFn: (items: GitHubSearchItem[]) => GitHubSearchItem[],
  repoScore: (repo: string) => number | null,
  minStars = 0,
): Promise<{
  candidates: IssueCandidate[];
  allReposFailed: boolean;
  rateLimitHit: boolean;
  vetError: string | null;
}> {
  const listed = await listWarmRepoIssues(octokit, repos, minStars);
  const ranked = rankWarmIssues(
    applyRepoFilter(listed.items, filterFn).filter(
      (i) => !isSkipRemembered(i.html_url),
    ),
    repoScore,
  );
  // Over-fetch 2x for the vetter's rejects, spread across repos so one busy
  // repo cannot use the whole vet budget.
  const toVet = capVetsPerRepo(ranked)
    .slice(0, Math.min(maxResults * 2, MAX_VETS))
    .map((i) => i.html_url);

  let candidates: IssueCandidate[] = [];
  let rateLimitHit = listed.rateLimitHit;
  let vetError: string | null = null;
  // A listing cut short by a rate limit is reported as incomplete; vetting
  // what was read would most likely hit the same limit.
  if (toVet.length > 0 && !listed.rateLimitHit) {
    try {
      // Ask for every URL back, so the best two of each repo are picked from
      // the whole ranking and every skip is remembered.
      const vetted = await vetter.vetIssuesParallel(
        toVet,
        toVet.length,
        "merged_pr",
      );
      rateLimitHit ||= vetted.rateLimitHit;
      for (const c of vetted.candidates) {
        if (!isViable(c)) rememberSkip(c.issue.url);
      }
      // Vets finish in any order; restore the ranking, viable candidates
      // first, then keep the best two of each repo.
      const rank = new Map(toVet.map((url, i) => [url, i]));
      const byRank = [...vetted.candidates].sort(
        (a, b) => (rank.get(a.issue.url) ?? 0) - (rank.get(b.issue.url) ?? 0),
      );
      candidates = applyPerRepoCap(
        viableFirst(byRank),
        KNOWN_REPO_PER_REPO_CAP,
      ).slice(0, maxResults);
    } catch (err) {
      if (getHttpStatusCode(err) === 401) throw err;
      rateLimitHit ||= isRateLimitError(err);
      vetError = errorMessage(err);
      warn(MODULE, `Vetting warm-repo issues failed: ${vetError}`);
    }
  }

  return {
    candidates,
    allReposFailed: repos.length > 0 && listed.failedRepos >= repos.length,
    rateLimitHit,
    vetError,
  };
}
