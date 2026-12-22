/**
 * Issue Eligibility — checks whether an individual issue is claimable:
 * existing PR detection, claim-phrase scanning, user merge history,
 * and requirement clarity analysis.
 *
 * Extracted from issue-vetting.ts to isolate eligibility logic.
 */

import { Octokit } from "@octokit/rest";
import { paginateAll } from "./pagination.js";
import { errorMessage, rethrowIfFatal } from "./errors.js";
import { warn } from "./logger.js";
import {
  getHttpCache,
  withInflightDedup,
  versionedCacheKey,
} from "./http-cache.js";
import {
  getSearchBudgetTracker,
  type SearchBudgetTracker,
} from "./search-budget.js";
import type { CheckResult, LinkedPR } from "./types.js";
import { isLinkedPRStalled } from "./linked-pr.js";

/**
 * Result of the existing-PR check, including metadata for the first linked PR
 * (if any). An intersection (not `extends`) because CheckResult is now a
 * discriminated union (#158); the `& { linkedPR }` distributes over both arms.
 */
export type ExistingPRCheckResult = CheckResult & {
  linkedPR: LinkedPR | null;
  /**
   * Closing-reference mode only: open, recently active PRs by other people
   * that mention the issue without closing it. Not a block, but someone may
   * be fixing it in pieces ("Part of #N").
   */
  openMentions?: LinkedPR[];
};

/** Shape of a cross-referenced PR event from the GitHub issue timeline API. */
type CrossRefEvent = {
  event?: string;
  source?: {
    issue?: {
      number?: number;
      state?: string;
      html_url?: string;
      updated_at?: string;
      user?: { login?: string };
      pull_request?: { merged_at?: string | null };
    };
  };
};

function isLinkedPREvent(e: CrossRefEvent): boolean {
  return e.event === "cross-referenced" && !!e.source?.issue?.pull_request;
}

/**
 * Build a LinkedPR from a cross-referenced timeline event's source.issue.
 * Returns null if required fields are missing — and warns, because callers
 * only invoke this after asserting the event is a linked-PR event, so a
 * null return signals API shape drift, not absent data.
 */
function buildLinkedPRFromTimelineEvent(
  e: CrossRefEvent,
  context: { owner: string; repo: string; issueNumber: number },
): LinkedPR | null {
  const issue = e.source?.issue;
  const ctx = `${context.owner}/${context.repo}#${context.issueNumber}`;
  if (!issue || typeof issue.number !== "number") {
    warn(
      MODULE,
      `Cross-referenced timeline event for ${ctx} missing source.issue.number — possible API shape drift`,
    );
    return null;
  }
  const author = issue.user?.login;
  if (!author) {
    warn(
      MODULE,
      `Cross-referenced PR #${issue.number} for ${ctx} has no user.login (deleted user?) — skipping linkedPR metadata`,
    );
    return null;
  }
  const url = issue.html_url;
  if (!url) {
    warn(
      MODULE,
      `Cross-referenced PR #${issue.number} for ${ctx} missing html_url — skipping linkedPR metadata`,
    );
    return null;
  }
  // updatedAt is read directly from the timeline event's source.issue
  // (issue.updated_at is exposed on the cross-reference payload), so no
  // extra pulls.get round-trip is needed. Left undefined when absent —
  // isLinkedPRStalled treats missing data as not-stalled.
  return {
    number: issue.number,
    author,
    state: issue.state === "closed" ? "closed" : "open",
    merged: !!issue.pull_request?.merged_at,
    url,
    updatedAt: issue.updated_at,
  };
}

const MODULE = "issue-eligibility";

/**
 * Claim detection, applied per clause (sentence). Plain substring matching
 * flagged questions ("is anyone working on it?") and negations ("no one is
 * working on this") as claims. Rules for comments:
 *
 * - A clause ending in "?" is never a claim, EXCEPT a request to have the
 *   issue ("can I work on this?", "could you assign this to me?").
 * - "working on this" needs a subject. First person counts, and so does a
 *   third person ("Bob is working on it" means the issue is taken), unless
 *   that subject is indefinite, negated or hypothetical.
 *
 * An issue body gets a narrower set (see bodyClaimsIssue): there "working on
 * this" usually means "functioning".
 *
 * All input is attacker-controlled. Clauses have their whitespace collapsed
 * first, and no pattern puts an unbounded run at an unanchored start, so
 * matching stays linear in the text length.
 */

/**
 * Text beyond this is not matched. A backstop for the linear-time rule above:
 * GitHub allows 65,536 characters, and anyone can write them (#444).
 */
const MAX_MATCH_CHARS = 20_000;

/** What may follow "this" when it stands for the issue, not "this page". */
const AFTER_THIS = String.raw`(?= ?(?:$|[^\w\s]|(?:issue|one|bug|feature|task|ticket|problem|fix|improvement|enhancement|request|myself|too|also|already|now|right|today|tonight|tomorrow|this|next|over|soon|asap|atm|later|first|again|actively|currently|and|but|so|or|if|as|since|because|unless|until|after|before|while|when|once|with|for|in|on|at|by|from|via|using|during|please|pls|plz|thanks|thank)\b))`;

/** "it"/"this"/"that" standing for the issue at hand. */
const THIS_ISSUE = String.raw`(?:it\b(?! (?:into|up with|would|will|is|was)\b)|(?:this|that)\b${AFTER_THIS})`;

/**
 * Object of a claim in a comment: THIS_ISSUE, "the <thing>", "#123",
 * "issue ...". Deliberately excludes "a <thing>" ("can I work on a repro?"
 * introduces new work, it does not claim the issue). The numeric branch
 * requires the # prefix: a bare number collides with quantity idioms ("can I
 * take 5 minutes"). Residual misses: gerund objects ("work on fixing the
 * bug") and bare numbers ("work on 126").
 */
const ISSUE_OBJECT = String.raw`(?:${THIS_ISSUE}|the\b|#\d+|issue\b)`;

const TAKE_ON = "(?:take(?: on| up)?|work on|tackle|pick up)";
const PICK_THIS_UP = String.raw`pick (?:this|it|that)(?: (?:issue|one|bug|task|ticket))? up\b`;

/** "I'll / I'd like to ... <take|fix|work on> <object>". */
function intentPattern(intent: string, object: string): RegExp {
  return new RegExp(
    String.raw`\bi ?(?:${intent}) (?:(?:also|gladly|definitely|now|just) )?(?:\w+ and )?(?:(?:${TAKE_ON}|fix|implement|handle) ${object}|${PICK_THIS_UP})`,
  );
}

const FIRM_INTENT = "'ll|will|(?:'d|would) (?:like|love) to";

/** Explicit first-person claims; not subject to the subject guard. */
const FIRST_PERSON_CLAIM_PATTERNS: readonly RegExp[] = [
  /\bi ?(?:'m|am) on it\b/,
  /\bi ?(?:'ll|will) submit a pr\b/,
];

/** "assign me", "assign this issue to me". */
const ASSIGN_ME = String.raw`assign (?:(?:this|it|that|the|#\d+)(?: (?:issue|one|bug|task|ticket))? to )?me\b`;

/** Asking to take the issue counts as a claim even phrased as a question. */
function requestPatterns(object: string): RegExp[] {
  return [
    new RegExp(
      String.raw`\b(?:can|may|could) i (?:please )?(?:${TAKE_ON} ${object}|${PICK_THIS_UP})`,
    ),
    new RegExp(
      String.raw`\b(?:please|pls|plz|kindly|feel free to|(?:can|could|would|will) (?:you|someone|anyone|we)(?: please| kindly)?) ${ASSIGN_ME}`,
    ),
    new RegExp(String.raw`\b${ASSIGN_ME}\W{1,3}(?:please|pls|plz)\b`),
    /\b(?:can|could|may) i (?:please )?(?:be|get) assigned\b/,
    /\bi ?(?:'d|would) (?:like|love) to be assigned\b/,
    /\b(?:can|could|may) (?:this|it)(?: issue)? (?:please )?be assigned to me\b/,
  ];
}

const COMMENT_REQUEST_PATTERNS: readonly RegExp[] = [
  ...requestPatterns(ISSUE_OBJECT),
  new RegExp(String.raw`^\W*${ASSIGN_ME}${AFTER_THIS}`),
  // Prow-style bot command.
  /^\/assign\b/,
];

const COMMENT_CLAIM_PATTERNS: readonly RegExp[] = [
  ...FIRST_PERSON_CLAIM_PATTERNS,
  intentPattern(
    `${FIRM_INTENT}|(?:'m|am) (?:going|planning) to|want to|wanna|plan to`,
    ISSUE_OBJECT,
  ),
  new RegExp(
    String.raw`\bi can (?:${TAKE_ON} ${ISSUE_OBJECT}|${PICK_THIS_UP})`,
  ),
  new RegExp(String.raw`(?:^\W*|\bi ?(?:'m|am) )claiming ${THIS_ISSUE}`),
  /\b(?:this|it|issue|#\d+) (?:(?:is|was|has been|should be|got) )?(?:(?:already|now|currently) )?assigned to me\b/,
];

const BODY_REQUEST_PATTERNS: readonly RegExp[] = requestPatterns(THIS_ISSUE);

const BODY_CLAIM_PATTERNS: readonly RegExp[] = [
  ...FIRST_PERSON_CLAIM_PATTERNS,
  intentPattern(FIRM_INTENT, THIS_ISSUE),
];

/**
 * Offers to send the fix, mostly from the reporter in the issue body. The
 * subject must be the writer ("I'm happy to...", or a clause opening with
 * "Happy to...") so "anyone willing to submit a PR" stays an invitation, and
 * the verb list excludes "accept"/"review"/"test" for the same reason.
 */
const OFFER_SUBJECT = String.raw`(?:^|\b(?:i ?(?:'m|am|'d be|would be|'ll be|will be)|we ?(?:'re|are|'d be|would be|'ll be|will be)) (?:(?:really|very|more than|absolutely|also) )?)`;
const OFFER_PATTERNS: readonly RegExp[] = [
  new RegExp(
    String.raw`${OFFER_SUBJECT}(?:happy|glad|willing|keen) to (?:open|send|submit|make|put up|raise|contribute|write) (?:a |the |an )?(?:[\w-]+ ){0,2}(?:pr|pull request|patch|fix)\b`,
  ),
  new RegExp(
    String.raw`${OFFER_SUBJECT}(?:happy|glad|willing|keen) to (?:have a go|take a stab)\b`,
  ),
  /\bi can (?:send|open|submit|put up) (?:this |it )?(?:as )?(?:a |the )?(?:pr|pull request|patch|fix)\b/,
  /\bi ?(?:'ll|will) (?:open|send|put up|raise) a (?:pr|pull request)\b/,
  /\bi ?(?:'d|would) love to contribute (?:this|it|a fix|the fix)\b/,
  /\bi plan to (?:make|send|submit|open) (?:a |the )?(?:[\w-]+ ){0,2}(?:pr|pull request|fix|change)\b/,
];

/** Negations and hedges that turn an offer into a non-offer. */
const OFFER_VETO = /\bnot\b|n't\b|\bbut\b|\bunless\b/;

const WORKING_ADVERBS =
  "(?:(?:currently|already|also|actively|still|now|just|started|begun|began) ){0,3}";
const WORKING_ON = String.raw`working on (?:${THIS_ISSUE}|#\d+|(?:a|the) (?:[\w-]+ )?(?:fix|pr|patch|pull request)\b)`;

/**
 * "I'm working on this", or the same with the subject dropped ("Working on
 * it now", "Hi all, started working on a fix"). The auxiliary and adverb
 * lists leave out "not", "stopped" and "no longer", so those never match.
 */
const FIRST_PERSON_WORKING = new RegExp(
  String.raw`(?:\b(?:i|we)(?: ?(?:'m|'re|'ve|am|are|was|were|have))?(?: been)? |^\W*|[,:;(] ?)${WORKING_ADVERBS}${WORKING_ON}`,
);
const FIRST_PERSON_VETO =
  /\b(?:if|before|when|whenever|while|whether|until|unless)\b/;

/** "Bob is working on it". */
const THIRD_PERSON_WORKING = new RegExp(
  String.raw`\w(?: (?:is|are|was|has been|have been)|'s|'re) ${WORKING_ADVERBS}${WORKING_ON}`,
);
/** Indefinite, negated or hypothetical lead-ins, and "it is working on ...". */
const THIRD_PERSON_VETO =
  /\b(?:anyone|anybody|someone|somebody|who|whoever|nobody|no[- ]?one|no other|not|if|whether|before|stopped|no longer)\b|n't\b|\b(?:it|this|that|which|what|everything|nothing)$/;

/** Text up to and including the first character of the match. */
function leadIn(clause: string, match: RegExpExecArray): string {
  return clause.slice(0, match.index + 1);
}

function saysWorkingOnIssue(clause: string): boolean {
  const first = FIRST_PERSON_WORKING.exec(clause);
  if (first && !FIRST_PERSON_VETO.test(leadIn(clause, first))) return true;
  const third = THIRD_PERSON_WORKING.exec(clause);
  return !!third && !THIRD_PERSON_VETO.test(leadIn(clause, third));
}

function offersFix(clause: string): boolean {
  return !OFFER_VETO.test(clause) && OFFER_PATTERNS.some((p) => p.test(clause));
}

/**
 * Split text into normalized clauses, dropping what the writer did not author
 * as a statement: unchecked issue-form checkboxes ("- [ ] I'm willing to
 * submit a PR"), HTML comments left from templates, blockquotes and fenced
 * code.
 */
function statementClauses(text: string): string[] {
  return text
    .slice(0, MAX_MATCH_CHARS)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^[ \t]*[-*] \[ \].*$/gm, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/[‘’ʼ]/g, "'")
    .toLowerCase()
    .split(/(?<=[.!?])|\n+/)
    .map((clause) => clause.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** True when a single comment claims the issue. */
export function commentClaimsIssue(comment: string): boolean {
  return statementClauses(comment).some((clause) => {
    if (COMMENT_REQUEST_PATTERNS.some((p) => p.test(clause))) return true;
    if (clause.endsWith("?")) return false;
    return (
      COMMENT_CLAIM_PATTERNS.some((p) => p.test(clause)) ||
      offersFix(clause) ||
      saysWorkingOnIssue(clause)
    );
  });
}

/**
 * True when the reporter claims the issue, or offers the fix, in its body.
 * Stricter than commentClaimsIssue because a match is a hard skip: only
 * first-person statements about "this" count, and a hedge ("..., but I don't
 * know Rust") cancels them.
 */
export function bodyClaimsIssue(body: string): boolean {
  return statementClauses(body).some((clause) => {
    if (BODY_REQUEST_PATTERNS.some((p) => p.test(clause))) return true;
    if (clause.endsWith("?")) return false;
    return (
      offersFix(clause) ||
      (!OFFER_VETO.test(clause) &&
        BODY_CLAIM_PATTERNS.some((p) => p.test(clause)))
    );
  });
}

/** A PR that will close the issue on merge, from GraphQL. */
type ClosingPRNode = {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  url: string;
  updatedAt?: string;
  author?: { login?: string } | null;
};

type ClosingPRsResponse = {
  repository?: {
    issue?: {
      closedByPullRequestsReferences?: { nodes?: (ClosingPRNode | null)[] };
      // `source` is `{}` when the cross-reference came from an issue.
      timelineItems?: {
        nodes?: ({ source?: Partial<ClosingPRNode> | null } | null)[];
      };
    } | null;
  } | null;
};

function toLinkedPR(pr: ClosingPRNode): LinkedPR {
  return {
    number: pr.number,
    // A deleted account has no login; the PR still counts.
    author: pr.author?.login ?? "ghost",
    state: pr.state === "OPEN" ? "open" : "closed",
    merged: pr.state === "MERGED",
    url: pr.url,
    updatedAt: pr.updatedAt,
  };
}

/** Which closing PR decides the verdict: merged, then open, then closed. */
const CLOSING_PR_RANK = { MERGED: 0, OPEN: 1, CLOSED: 2 } as const;

/**
 * Existing-PR check that counts only PRs that close the issue ("Fixes #N" or
 * a manual link), not every PR that mentions it. One GraphQL call.
 *
 * Open PRs that only mention the issue are not a block, with one exception:
 * the user's own ("Part of #N" on a branch already in flight) is. Other
 * people's recent ones come back as `openMentions`.
 */
async function checkNoClosingPR(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
  username: string,
): Promise<ExistingPRCheckResult> {
  const data = await octokit.graphql<ClosingPRsResponse>(
    `query closingPRs($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) {
          closedByPullRequestsReferences(first: 20, includeClosedPrs: true) {
            nodes { number state url updatedAt author { login } }
          }
          timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 30) {
            nodes {
              ... on CrossReferencedEvent {
                source {
                  ... on PullRequest { number state url updatedAt author { login } }
                }
              }
            }
          }
        }
      }
    }`,
    { owner, repo, number: issueNumber },
  );
  const issue = data.repository?.issue;
  if (!issue) {
    // No issue and no error: nothing was checked, so do not report a pass.
    return {
      passed: true,
      inconclusive: true,
      reason: "issue not returned by GraphQL",
      linkedPR: null,
    };
  }
  const nodes = (issue.closedByPullRequestsReferences?.nodes ?? []).filter(
    (n): n is ClosingPRNode => n != null,
  );
  if (nodes.length > 0) {
    const pr = [...nodes].sort(
      (a, b) => CLOSING_PR_RANK[a.state] - CLOSING_PR_RANK[b.state],
    )[0] as ClosingPRNode;
    return { passed: false, linkedPR: toLinkedPR(pr) };
  }

  const openMentions = (issue.timelineItems?.nodes ?? [])
    .map((n) => n?.source)
    .filter(
      (s): s is ClosingPRNode =>
        s?.state === "OPEN" &&
        typeof s.number === "number" &&
        typeof s.url === "string",
    )
    .map(toLinkedPR);
  const own = openMentions.find(
    (pr) =>
      username !== "" && pr.author.toLowerCase() === username.toLowerCase(),
  );
  if (own) return { passed: false, linkedPR: own };
  const active = openMentions.filter((pr) => !isLinkedPRStalled(pr));
  return {
    passed: true,
    linkedPR: null,
    ...(active.length > 0 ? { openMentions: active } : {}),
  };
}

/**
 * Check whether an open PR already exists for the given issue.
 * Uses the timeline API (REST) to detect cross-referenced PRs, avoiding
 * the Search API's strict 30 req/min rate limit.
 *
 * `closingOnly` switches to closing references: a PR that only mentions the
 * issue no longer counts. Long-lived issues collect mentions, and under the
 * default rule the oldest one decides the verdict.
 */
export async function checkNoExistingPR(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
  opts: { closingOnly?: boolean; username?: string } = {},
): Promise<ExistingPRCheckResult> {
  try {
    if (opts.closingOnly) {
      return await checkNoClosingPR(
        octokit,
        owner,
        repo,
        issueNumber,
        opts.username ?? "",
      );
    }
    // Use the timeline API (REST, not Search) to detect linked PRs.
    // This avoids consuming GitHub Search API quota (30 req/min limit).
    // Timeline captures formally linked PRs via cross-referenced events
    // but may miss PRs that only mention the issue number without a formal
    // link — an acceptable trade-off since most PRs use "Fixes #N" syntax.
    const timeline = await paginateAll((page) =>
      octokit.issues.listEventsForTimeline({
        owner,
        repo,
        issue_number: issueNumber,
        per_page: 100,
        page,
      }),
    );

    // Single pass: count linked-PR events and capture metadata for the
    // first valid one, so consumers can classify (own vs. competing,
    // open vs. closed-unmerged) without a separate fetch.
    let linkedPRCount = 0;
    let linkedPR: LinkedPR | null = null;
    for (const event of timeline) {
      const e = event as CrossRefEvent;
      if (!isLinkedPREvent(e)) continue;
      linkedPRCount++;
      linkedPR ??= buildLinkedPRFromTimelineEvent(e, {
        owner,
        repo,
        issueNumber,
      });
    }

    return { passed: linkedPRCount === 0, linkedPR };
  } catch (error) {
    rethrowIfFatal(error);
    const errMsg = errorMessage(error);
    warn(
      MODULE,
      `Failed to check for existing PRs on ${owner}/${repo}#${issueNumber}: ${errMsg}. Assuming no existing PR.`,
    );
    return { passed: true, inconclusive: true, reason: errMsg, linkedPR: null };
  }
}

/** TTL for cached merged-PR counts per repo (15 minutes). */
export const MERGED_PR_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * Cache key for a repo's merged-PR count. Exported so the batched GraphQL
 * prefetch (issue-graphql.ts) writes to the exact same key this per-call path
 * reads — the prefetch simply pre-populates the cache and every later
 * per-repo call short-circuits on the cache hit below (#182).
 */
export function mergedPRsCacheKey(owner: string, repo: string): string {
  return versionedCacheKey(`merged-prs:${owner}/${repo}`);
}

/**
 * Check how many merged PRs the authenticated user has in a repo.
 * Uses GitHub Search API. Returns 0 on error (non-fatal).
 * Results are cached per-repo for 15 minutes to avoid redundant Search API
 * calls when multiple issues from the same repo are vetted. The batched
 * GraphQL prefetch populates this same cache, so a warmed repo never reaches
 * the Search API here at all (#182).
 */
export async function checkUserMergedPRsInRepo(
  octokit: Octokit,
  owner: string,
  repo: string,
  // Optional injected budget tracker. Defaults to the shared singleton so
  // existing callers keep the same global budget accounting; a host wanting
  // per-search isolation threads its own tracker down from IssueVetter.
  tracker: SearchBudgetTracker = getSearchBudgetTracker(),
): Promise<number | null> {
  const cache = getHttpCache();
  const cacheKey = mergedPRsCacheKey(owner, repo);

  // In-flight dedup: parallel vetting frequently hits several issues from
  // one repo at once, and each used to pay a separate Search API call
  // before the first populated the cache (#124).
  return withInflightDedup(cache, cacheKey, async () => {
    // Manual cache check — do not use cachedTimeBased because we must NOT
    // cache error-path fallback values (a transient failure returning 0
    // would poison the cache for 15 minutes, hiding that the user has
    // merged PRs in the repo).
    const cached = cache.getIfFresh(cacheKey, MERGED_PR_CACHE_TTL_MS);
    if (cached != null && typeof cached === "number") {
      return cached;
    }

    try {
      await tracker.waitForBudget();
      try {
        // Use @me to search as the authenticated user
        const { data } = await octokit.search.issuesAndPullRequests({
          q: `repo:${owner}/${repo} is:pr is:merged author:@me`,
          per_page: 1, // We only need total_count
        });
        // Only cache successful results
        cache.set(cacheKey, "", data.total_count);
        return data.total_count;
      } finally {
        // Always record the call — failed requests still consume GitHub rate limit points
        tracker.recordCall();
      }
    } catch (error) {
      rethrowIfFatal(error);
      const errMsg = errorMessage(error);
      warn(
        MODULE,
        `Could not check merged PRs in ${owner}/${repo}: ${errMsg}. Treating as unknown.`,
      );
      // null (not 0) so callers can tell a transient failure from a real zero
      // and avoid caching verdicts built on it. Not cached — next call retries.
      return null;
    }
  });
}

/**
 * Check whether an issue has been claimed by another contributor
 * by scanning recent comments for claim phrases. Comments by `username` are
 * skipped (the user's own claim is not competition), and so are bots, whose
 * boilerplate talks about claiming.
 */
export async function checkNotClaimed(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
  commentCount: number,
  username = "",
): Promise<CheckResult> {
  if (commentCount === 0) return { passed: true };

  try {
    // Fetch only the newest comments. Walking every page cost a
    // 2,000-comment issue 20 list calls per vet, then discarded all but the
    // tail anyway. Claims live in recent activity, so fetch the last page
    // (plus its predecessor so a short last page still yields ~100+
    // comments): at most 2 calls.
    const PER_PAGE = 100;
    const lastPage = Math.max(1, Math.ceil(commentCount / PER_PAGE));
    const pagesToFetch = lastPage > 1 ? [lastPage - 1, lastPage] : [1];

    const recentComments: Array<{
      body?: string | null;
      user?: { login?: string; type?: string } | null;
    }> = [];
    for (const page of pagesToFetch) {
      const response = await octokit.issues.listComments({
        owner,
        repo,
        issue_number: issueNumber,
        per_page: PER_PAGE,
        page,
      });
      recentComments.push(...response.data);
    }

    // commentCount comes from a prefetch that may be minutes old. If the
    // computed last page came back full, comments may have crossed a page
    // boundary since — exactly the busy issues where fresh claims land — so
    // fetch one more page for the true tail (#293).
    const lastFetched = recentComments.length % PER_PAGE;
    if (recentComments.length > 0 && lastFetched === 0) {
      const response = await octokit.issues.listComments({
        owner,
        repo,
        issue_number: issueNumber,
        per_page: PER_PAGE,
        page: lastPage + 1,
      });
      recentComments.push(...response.data);
    }

    const me = username.toLowerCase();
    for (const comment of recentComments) {
      const login = comment.user?.login?.toLowerCase() ?? "";
      if (login !== "" && login === me) continue;
      if (comment.user?.type === "Bot" || login.endsWith("[bot]")) continue;
      if (commentClaimsIssue(comment.body || "")) {
        return { passed: false };
      }
    }

    return { passed: true };
  } catch (error) {
    rethrowIfFatal(error);
    const errMsg = errorMessage(error);
    warn(
      MODULE,
      `Failed to check claim status on ${owner}/${repo}#${issueNumber}: ${errMsg}. Assuming not claimed.`,
    );
    return { passed: true, inconclusive: true, reason: errMsg };
  }
}

/**
 * Analyze whether an issue body has clear, actionable requirements.
 * Returns true for a code reference (fenced/inline code, a source file path,
 * or a stack frame), or for reproduction steps paired with an
 * expected-vs-actual statement. Body length on its own counts for nothing:
 * the old "> 200 chars plus one of should/must/want" rule passed nearly
 * every issue (#332). Calibrated on 30 live good-first-issues: 26/30 passed
 * the old rule, 19/30 pass this one, and every drop was a vague ask with no
 * code in it.
 */
export function analyzeRequirements(body: string): boolean {
  if (!body || body.length < 50) return false;
  body = body.slice(0, MAX_MATCH_CHARS);

  const hasSteps =
    /^[ \t]*\d+[.)]\s/m.test(body) ||
    /steps?\s+to\s+reproduce|\brepro(duction)?\b/i.test(body);
  const hasExpectedVsActual =
    /\b(expected|should)\b/i.test(body) &&
    /\b(actual(ly)?|instead|but|currently|observed|got)\b/i.test(body);
  const hasCodeRef =
    /```|`[^`\n]+`/.test(body) ||
    /\w\.(ts|tsx|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|vue|svelte)\b/.test(
      body,
    ) ||
    // "Node.js" and "Vue.js/Nuxt.js" are products, "src/index.js" is a file.
    /(?<!\.js)\/[\w.-]{1,100}\.js\b/.test(body) ||
    /^[ \t]+at[ \t]+\S+[ \t]+\(/m.test(body);

  return hasCodeRef || (hasSteps && hasExpectedVsActual);
}
