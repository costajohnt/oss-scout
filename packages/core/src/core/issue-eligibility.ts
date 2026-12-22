/**
 * Issue Eligibility — checks whether an individual issue is claimable:
 * existing PR detection, claim-phrase scanning, user merge history,
 * and requirement clarity analysis.
 *
 * Extracted from issue-vetting.ts to isolate eligibility logic.
 */

import { Octokit } from "@octokit/rest";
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
import { daysBetween, parseGitHubUrl } from "./utils.js";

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
  /**
   * The newest closing PR that was merged before the issue was reopened. Not
   * a block: its fix did not hold.
   */
  mergedBeforeReopen?: number;
};

const MODULE = "issue-eligibility";

/**
 * Claim detection, applied per clause (sentence). Plain substring matching
 * flagged questions ("is anyone working on it?") and negations ("no one is
 * working on this") as claims. Rules for comments:
 *
 * - A clause ending in "?" is never a claim, EXCEPT a request to have the
 *   issue ("can I work on this?", "could you assign this to me?") or stated
 *   intent ("I'd like to work on this, is it free?").
 * - A negation ahead of the claim, or handing the issue back, cancels it.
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

/** What the issue at hand gets called: "this bug", "the task". */
const THING =
  "(?:issue|one|bug|feature|task|ticket|problem|fix|improvement|enhancement|request|typo)";

/** What may follow "this" when it stands for the issue, not "this page". */
const AFTER_THIS = String.raw`(?= ?(?:$|[^\w\s]|(?:${THING}|\w+ly|myself|already|too|also|now|right|today|tonight|tomorrow|this|next|over|soon|asap|atm|later|first|again|and|but|so|or|if|as|since|because|unless|until|after|before|while|when|once|with|for|in|on|at|by|from|via|using|during|please|pls|plz|thanks|thank)\b))`;

/** "it"/"this"/"that" standing for the issue at hand. */
const THIS_ISSUE = String.raw`(?:it\b(?! (?:into|up with|would|will|is|was)\b)|(?:this|that)\b${AFTER_THIS})`;

/**
 * Object of a claim in a comment: THIS_ISSUE, "the [auth] <thing>", "#123",
 * "issue ...". Deliberately excludes "a <thing>" ("can I work on a repro?"
 * introduces new work, it does not claim the issue) and "the" with any other
 * noun ("the screenshots", "the title of this issue"). The numeric branch
 * requires the # prefix: a bare number collides with quantity idioms ("can I
 * take 5 minutes"). Residual misses: gerund objects ("work on fixing the
 * bug") and bare numbers ("work on 126").
 */
const ISSUE_OBJECT = String.raw`(?:${THIS_ISSUE}|the (?:(?!(?:of|in|on|for|to|from|this|that)\b)[\w-]+ ){0,2}(?:${THING}|module|item|part|implementation)\b(?! (?:title|description|templates?|tracker|labels?|list)\b)|#\d+|issue\b)`;

/**
 * Object of a claim in an issue body. A match there is a hard skip, and bug
 * reports say "I'll fix it by pinning lodash" about their own project, so
 * the object has to end the statement.
 */
const BODY_END = String.raw`(?= ?(?:$|[^\w\s]|(?:myself|if|once)\b))`;
const BODY_THIS = String.raw`this\b(?: ${THING}\b)?${BODY_END}`;
const BODY_OBJECT = String.raw`(?:(?:it|that)\b${BODY_END}|${BODY_THIS})`;

const TAKE_ON = "(?:take(?: on| up)?|work on|tackle|pick up)";
const PICK_THIS_UP = String.raw`(?:pick|take) (?:this|it|that)(?: ${THING})? up\b(?! with\b)`;

/** "I'll / I'd like to ... <take|fix|work on> <object>". */
function intentPattern(intent: string, action: string): RegExp {
  return new RegExp(
    String.raw`\bi ?(?:${intent}) (?:(?:also|gladly|definitely|now|just) )?(?:\w+ and )?(?:${action})`,
  );
}

const FIRM_INTENT = "'ll|will|(?:'d|would) (?:like|love) to";

/** Explicit first-person claims; not subject to the subject guard. */
const FIRST_PERSON_CLAIM_PATTERNS: readonly RegExp[] = [
  /\bi ?(?:'m|am) on it\b/,
  /\bi ?(?:'ll|will) submit a pr\b/,
];

/**
 * Asking to take the issue counts as a claim even phrased as a question.
 * `end` is what may follow "assign me": not "assign me the correct role";
 * `endToMe` the same for "assign this to me".
 */
function requestPatterns(object: string, end: string, endToMe = ""): RegExp[] {
  const assigned = `(?:${end}| (?:(?:to|for|on) )?${object})`;
  const assignMe = String.raw`assign (?:(?:(?:this|it|that|the|#\d+)(?: ${THING})?|issue #?\d+) to me\b${endToMe}|me\b${assigned})`;
  return [
    new RegExp(
      String.raw`\b(?:can|may|could) i (?:please )?${TAKE_ON} ${object}`,
    ),
    new RegExp(
      String.raw`\b(?:please|pls|plz|kindly|feel free to|(?:can|could|would|will) (?:you|someone|anyone|we)(?: please| kindly)?) ${assignMe}`,
    ),
    new RegExp(String.raw`\b${assignMe}\W{1,3}(?:please|pls|plz)\b`),
    new RegExp(
      String.raw`\b(?:can|could|may) i (?:please )?(?:be|get) assigned\b${assigned}`,
    ),
    new RegExp(
      String.raw`\bi ?(?:'d|would) (?:like|love) to be assigned\b${assigned}`,
    ),
    new RegExp(
      String.raw`\b(?:can|could|may) (?:this|it)(?: issue)? (?:please )?be assigned to me\b${endToMe}`,
    ),
    new RegExp(String.raw`^\W*${assignMe}`),
  ];
}

const COMMENT_REQUEST_PATTERNS: readonly RegExp[] = [
  ...requestPatterns(ISSUE_OBJECT, AFTER_THIS),
  new RegExp(String.raw`\b(?:can|may|could) i (?:please )?${PICK_THIS_UP}`),
  // Bot commands: the "take" action and zulipbot. For Prow see claimantsIn.
  /^\/take\b/,
  /^@zulipbot claim\b/,
];

/**
 * Stated intent, a claim even when the sentence goes on to ask something:
 * "I'd like to work on this, is it available?"
 */
const COMMENT_INTENT_PATTERNS: readonly RegExp[] = [
  intentPattern(
    `${FIRM_INTENT}|(?:'m|am) (?:going|planning) to|want to|wanna|plan to`,
    `(?:${TAKE_ON}|fix|implement|handle) ${ISSUE_OBJECT}|${PICK_THIS_UP}`,
  ),
  new RegExp(
    String.raw`\bi ?(?:'m|am|'d be|would be) (?:(?:also|very|really) )?interested in (?:working on|fixing|taking) ${ISSUE_OBJECT}`,
  ),
];

const COMMENT_CLAIM_PATTERNS: readonly RegExp[] = [
  ...FIRST_PERSON_CLAIM_PATTERNS,
  new RegExp(
    String.raw`\bi can (?:${TAKE_ON} ${ISSUE_OBJECT}|${PICK_THIS_UP})`,
  ),
  new RegExp(String.raw`(?:^\W*|\bi ?(?:'m|am) )claiming ${THIS_ISSUE}`),
  /\b(?:this|it|issue|#\d+) (?:(?:is|was|has been|should be|got) )?(?:(?:already|now|currently) )?assigned to me\b/,
];

const BODY_REQUEST_PATTERNS: readonly RegExp[] = requestPatterns(
  BODY_OBJECT,
  BODY_END,
  `(?:${BODY_END}|(?= so\\b))`,
);

const BODY_INTENT_PATTERNS: readonly RegExp[] = [
  intentPattern(FIRM_INTENT, `(?:${TAKE_ON}|fix|implement) ${BODY_OBJECT}`),
];

const BODY_CLAIM_PATTERNS: readonly RegExp[] = [
  ...FIRST_PERSON_CLAIM_PATTERNS,
  new RegExp(
    String.raw`(?:^|[^\w ] ?|\b(?:and|so|hi) )i ?(?:'m|am|'ll be|will be) (?:(?:currently|already|actively|now) ){0,2}working on (?:${BODY_THIS}|(?:a|the) (?:pr|fix|patch|pull request) for (?:it\b${BODY_END}|${BODY_THIS}))`,
  ),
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
  // Not "I can open a PR in the UI and the page 404s".
  /\bi can (?:send|open|submit|put up) (?:this |it )?(?:as )?(?:a |the )?(?:pr|pull request|patch|fix)\b(?= ?(?:$|[^\w\s]|(?:if|once|when|for|with|that|soon|later|today|tomorrow|to (?:fix|add|address|implement))\b))/,
  /\bi ?(?:'ll|will) (?:open|send|put up|raise) a (?:pr|pull request)\b/,
  /\bi ?(?:'d|would) love to contribute (?:this|it|a fix|the fix)\b/,
  /\bi plan to (?:make|send|submit|open) (?:a |the )?(?:[\w-]+ ){0,2}(?:pr|pull request|fix|change)\b/,
];

/**
 * Negations and hedges that turn an offer into a non-offer, and the form
 * field answered "I am willing to submit a PR: No".
 */
const OFFER_VETO = /\bnot\b|n't\b|\bbut\b|\bunless\b|:\W{0,5}no\b/;

const WORKING_ADVERBS =
  "(?:(?:currently|already|also|actively|still|now|just|started|begun|began) ){0,3}";
const WORKING_ON = String.raw`working on (?:${THIS_ISSUE}|#\d+|(?:a|the) (?:[\w-]+ )?(?:fix|pr|patch|pull request)\b)`;

/**
 * "I'm working on this", "I'll start working on it", or the same with the
 * subject dropped ("Working on it now", "Hi all, started working on a fix").
 * The auxiliary and adverb lists leave out "not", "stopped" and "no longer",
 * so those never match.
 */
const FIRST_PERSON_WORKING = new RegExp(
  String.raw`(?:\b(?:i|we)(?: ?(?:'m|'re|'ve|'ll|'d|am|are|was|were|have|will|would|want to|plan to))?(?: (?:like to|love to|going to|planning to|planning on))?(?: (?:be|been|start))? |^\W*|[,:;(] ?)${WORKING_ADVERBS}${WORKING_ON}`,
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

/**
 * "I don't think I will work on this": the negation has to stand right before
 * the claim. One further off is about something else ("since this isn't
 * assigned I'd like to work on this").
 */
const NEGATED_LEAD_IN =
  /(?:\b(?:do not|don't|doesn't) (?:think|believe|want|plan)|\bnot sure|\bnot going to|\bnever said|\bdoubt|\bcannot|\bcan't)(?: (?:that|if|whether))? ?\S?$/;

/** The writer hands the issue itself back, not "feel free to take a look". */
const GIVES_UP = new RegExp(
  [
    String.raw`(?<!\bnot )\b(?:gave|giving) up(?= on ${THIS_ISSUE}|[^\w ]|$)`,
    String.raw`\bfeel free to (?:take|grab|pick(?: up)?|work on) (?:${THIS_ISSUE}|over\b)`,
    String.raw`\b(?:this|it)(?: ${THING})?(?: is|'s) (?:\w+ )?up for grabs\b`,
    String.raw`(?:^\W*|\b(?:i|we) ?(?:'m|am|'re|are) )(?:no longer working on ${THIS_ISSUE}|not working on (?:this|it) any ?more\b)`,
    String.raw`\bdon't have (?:the )?time (?:for|to) .{0,40}\bany ?more\b`,
    String.raw`\b(?:someone|somebody|anyone)(?: else)? can take (?:${THIS_ISSUE}|over\b)`,
    String.raw`\bwon't get to (?:it|this)\W*$`,
  ].join("|"),
);
/** The same as a bot command. With a name, it is about that person. */
const UNASSIGN_ME = /^(?:\/unassign\b(?!.*@)|@zulipbot (?:abandon|unclaim)\b)/;

/** Said to a claimant by someone else: the issue is theirs, or no longer. */
const RESERVES = /\b(?:reserved for|assigned to|is working on)\b/;
const RELEASES =
  /(?<!not |n't )\bunassign|\bup for grabs\b|\b(?:anyone|someone else) can take\b|\binactivity\b|\bno updates?\b/;
/** "If I go quiet, feel free to take it", "you will be unassigned in 4 days". */
const CONDITIONAL = /\b(?:if|unless|before|will|would|may|might)\b|'ll\b/;

/** Text up to and including the first character of the match. */
function leadIn(clause: string, match: RegExpExecArray): string {
  return clause.slice(0, match.index + 1);
}

/** A pattern matches and nothing ahead of it negates it. */
function asserts(clause: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((p) => {
    const match = p.exec(clause);
    return !!match && !NEGATED_LEAD_IN.test(leadIn(clause, match));
  });
}

function saysTheyWorkOnIssue(clause: string): boolean {
  const first = FIRST_PERSON_WORKING.exec(clause);
  if (first) {
    const lead = leadIn(clause, first);
    if (!FIRST_PERSON_VETO.test(lead) && !NEGATED_LEAD_IN.test(lead))
      return true;
  }
  return false;
}

/** "@bob is working on it": bob. Without a handle, whoever wrote it. */
function someoneElseWorking(clause: string): string | undefined {
  const match = THIRD_PERSON_WORKING.exec(clause);
  if (!match) return undefined;
  const lead = leadIn(clause, match);
  if (THIRD_PERSON_VETO.test(lead)) return undefined;
  return /@([\w-]+)$/.exec(lead)?.[1] ?? AUTHOR;
}

function offersFix(clause: string): boolean {
  return !OFFER_VETO.test(clause) && OFFER_PATTERNS.some((p) => p.test(clause));
}

/**
 * Split text into normalized clauses, dropping what the writer did not author
 * as a statement: unchecked issue-form checkboxes ("- [ ] I'm willing to
 * submit a PR"), HTML comments left from templates, code, blockquotes and
 * quoted phrases ("please don't write \"I'll take this\"").
 */
function statementClauses(text: string): string[] {
  return text
    .slice(0, MAX_MATCH_CHARS)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ \t]?\].*$/gm, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/["“][^"“”\n]*["”]/g, " ")
    .replace(/[‘’ʼ]/g, "'")
    .toLowerCase()
    .split(/(?<=[.!?])(?![.!?])|\n+/)
    .map((clause) => clause.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function isQuestion(clause: string): boolean {
  return /\?[.!?]*$/.test(clause);
}

/** Stands for the comment's writer among the claimants it names. */
const AUTHOR = "";

function mentionsIn(clause: string): string[] {
  return (clause.match(/@[\w-]+/g) ?? []).map((name) => name.slice(1));
}

/** Who a clause says has, or asks to have, the issue. */
function claimantsIn(clause: string): string[] {
  if (/^\/assign\b/.test(clause)) {
    const names = mentionsIn(clause).filter((name) => name !== "me");
    return names.length > 0 ? names : [AUTHOR];
  }
  if (COMMENT_REQUEST_PATTERNS.some((p) => p.test(clause))) return [AUTHOR];
  if (GIVES_UP.test(clause)) return [];
  if (asserts(clause, COMMENT_INTENT_PATTERNS)) return [AUTHOR];
  if (isQuestion(clause)) return [];
  if (
    asserts(clause, COMMENT_CLAIM_PATTERNS) ||
    offersFix(clause) ||
    saysTheyWorkOnIssue(clause)
  )
    return [AUTHOR];
  const other = someoneElseWorking(clause);
  return other === undefined ? [] : [other];
}

/** Lowercase logins, or AUTHOR, by what a comment does to their claim. */
interface ClaimChanges {
  claimed: Set<string>;
  renewed: Set<string>;
  released: Set<string>;
}

function readClaimChanges(comment: string): ClaimChanges {
  const claimed = new Set<string>();
  const renewed = new Set<string>();
  const released = new Set<string>();
  // Whom the text speaks to: "Hi @bob!" covers the sentences below it.
  let addressed: string[] = [];
  for (const clause of statementClauses(comment)) {
    const mentions = mentionsIn(clause);
    if (mentions.length > 0) addressed = mentions;
    // The last word counts: "I was on this. Feel free to take it."
    for (const name of claimantsIn(clause)) {
      claimed.add(name);
      released.delete(name);
    }
    if (isQuestion(clause) || CONDITIONAL.test(clause)) continue;
    const ended = RELEASES.test(clause) ? [...addressed] : [];
    if (UNASSIGN_ME.test(clause) || GIVES_UP.test(clause)) ended.push(AUTHOR);
    for (const name of ended) {
      claimed.delete(name);
      released.add(name);
    }
    if (RESERVES.test(clause)) addressed.forEach((name) => renewed.add(name));
  }
  return { claimed, renewed, released };
}

/** True when a single comment claims the issue. */
export function commentClaimsIssue(comment: string): boolean {
  return readClaimChanges(comment).claimed.size > 0;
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
    if (OFFER_VETO.test(clause)) return false;
    if (BODY_INTENT_PATTERNS.some((p) => p.test(clause))) return true;
    if (isQuestion(clause)) return false;
    return offersFix(clause) || BODY_CLAIM_PATTERNS.some((p) => p.test(clause));
  });
}

/** A PR that will close the issue on merge, from GraphQL. */
type ClosingPRNode = {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  url: string;
  updatedAt?: string;
  /** Set for merged PRs too. */
  closedAt?: string | null;
  author?: { login?: string } | null;
};

type LinkedPRsResponse = {
  repository?: {
    /** Canonical name; differs from the queried one after a rename. */
    nameWithOwner?: string;
    issue?: {
      // Null when GraphQL could read only part of the issue.
      closedByPullRequestsReferences?: {
        nodes?: (ClosingPRNode | null)[] | null;
      } | null;
      // `source` is `{}` when the cross-reference came from an issue.
      timelineItems?: {
        nodes?: ({ source?: Partial<ClosingPRNode> | null } | null)[] | null;
      } | null;
      reopened?: { nodes?: ({ createdAt?: string } | null)[] | null } | null;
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

/** The open PR worth naming: the user's own, then an active one. */
function pickOpenPR(prs: LinkedPR[], username: string): LinkedPR | undefined {
  return (
    prs.find((pr) => isBy(pr, username)) ??
    prs.find((pr) => !isLinkedPRStalled(pr)) ??
    prs[0]
  );
}

function isBy(pr: LinkedPR, username: string): boolean {
  return username !== "" && pr.author.toLowerCase() === username.toLowerCase();
}

/** One GraphQL call: the PRs that close the issue, and those that mention it. */
async function fetchLinkedPRs(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<LinkedPRsResponse> {
  try {
    return await octokit.graphql<LinkedPRsResponse>(
      `query linkedPRs($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          nameWithOwner
          issue(number: $number) {
            closedByPullRequestsReferences(first: 20, includeClosedPrs: true) {
              nodes { number state url updatedAt closedAt author { login } }
            }
            reopened: timelineItems(itemTypes: [REOPENED_EVENT], last: 1) {
              nodes { ... on ReopenedEvent { createdAt } }
            }
            timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 100) {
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
  } catch (error) {
    rethrowIfFatal(error);
    // One unreadable source (a private repo, say) fails the call but keeps
    // the rest in `.data`.
    const partial = (error as { data?: LinkedPRsResponse | null }).data;
    if (partial?.repository?.issue) return partial;
    throw error;
  }
}

/**
 * Check whether a PR already covers the issue. In order:
 *
 * 1. A PR that closes it ("Fixes #N" or a manual link): open, then merged,
 *    then closed. Merged and closed ones are hard skips for the caller, so a
 *    PR that only mentions the issue never gets there (#417), and neither
 *    does one from before a reopen that followed a merge: that fix did not
 *    hold.
 * 2. An open PR that only mentions it.
 *
 * Of several open PRs the user's own is named first, then an active one.
 *
 * Mentions from other repos are ignored: "works around upstream#N" in a
 * downstream project says nothing about this issue. Closing PRs may come
 * from a sibling repo of the same owner.
 *
 * With `closingOnly`, only the user's own mention ("Part of #N" on a branch
 * already in flight) blocks; other people's recent ones come back as
 * `openMentions`.
 */
export async function checkNoExistingPR(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
  opts: { closingOnly?: boolean; username?: string } = {},
): Promise<ExistingPRCheckResult> {
  try {
    const { repository } = await fetchLinkedPRs(
      octokit,
      owner,
      repo,
      issueNumber,
    );
    const issue = repository?.issue;
    if (!issue) {
      // No issue and no error: nothing was checked, so do not report a pass.
      return {
        passed: true,
        inconclusive: true,
        reason: "issue not returned by GraphQL",
        linkedPR: null,
      };
    }
    const issueRepo = (
      repository.nameWithOwner ?? `${owner}/${repo}`
    ).toLowerCase();
    const issueOwner = issueRepo.split("/")[0];

    const username = opts.username ?? "";

    const closingNodes = issue.closedByPullRequestsReferences?.nodes;
    const closing = (closingNodes ?? [])
      .filter((n): n is ClosingPRNode => n != null)
      .filter((n) => parseGitHubUrl(n.url)?.owner.toLowerCase() === issueOwner);
    const openClosing = pickOpenPR(
      closing.filter((n) => n.state === "OPEN").map(toLinkedPR),
      username,
    );
    if (openClosing) return { passed: false, linkedPR: openClosing };

    const reopenedAt = Date.parse(issue.reopened?.nodes?.[0]?.createdAt ?? "");
    const beforeReopen = (n: ClosingPRNode): boolean =>
      Date.parse(n.closedAt ?? "") < reopenedAt;
    const mergedBeforeReopen = closing
      .filter((n) => n.state === "MERGED" && beforeReopen(n))
      .at(-1)?.number;
    const settled =
      mergedBeforeReopen === undefined
        ? closing
        : closing.filter((n) => !beforeReopen(n));
    const settledBy = settled.find((n) => n.state === "MERGED") ?? settled[0];
    if (settledBy) return { passed: false, linkedPR: toLinkedPR(settledBy) };

    const openMentions = (issue.timelineItems?.nodes ?? [])
      .map((n) => n?.source)
      .filter(
        (s): s is ClosingPRNode =>
          s?.state === "OPEN" &&
          typeof s.number === "number" &&
          typeof s.url === "string",
      )
      .filter((s) => {
        const pr = parseGitHubUrl(s.url);
        return pr && `${pr.owner}/${pr.repo}`.toLowerCase() === issueRepo;
      })
      .map(toLinkedPR);
    const blocking = opts.closingOnly
      ? openMentions.find((pr) => isBy(pr, username))
      : pickOpenPR(openMentions, username);
    if (blocking) return { passed: false, linkedPR: blocking };
    const active = openMentions.filter((pr) => !isLinkedPRStalled(pr));
    // A partial answer: what GraphQL held back may be the PR that blocks.
    const partial =
      !closingNodes ||
      closingNodes.includes(null) ||
      !issue.timelineItems?.nodes;
    const pass = {
      passed: true as const,
      linkedPR: null,
      ...(mergedBeforeReopen === undefined ? {} : { mergedBeforeReopen }),
      ...(opts.closingOnly && active.length > 0
        ? { openMentions: active }
        : {}),
    };
    return partial
      ? {
          ...pass,
          inconclusive: true,
          reason: "GitHub returned only some linked PRs",
        }
      : pass;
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

/** A claim without news for this long, no assignee and no open PR has lapsed. */
const STALE_CLAIM_DAYS = 90;
/** And so has any claim made this long ago, whatever was said since. */
const MAX_CLAIM_DAYS = 180;

export type ClaimCheckResult = CheckResult & {
  /**
   * Days since the newest claim was made, when every claim has lapsed. The
   * check passes: the caller decides, since it knows about assignees and PRs.
   */
  staleClaimDays?: number;
};

/**
 * Check whether an issue has been claimed by another contributor
 * by scanning recent comments for claim phrases. Claims by `username` are
 * skipped (the user's own claim is not competition), and so are comments by
 * bots, whose boilerplate talks about claiming.
 *
 * The claimant's later comments keep a claim alive, as does someone saying the
 * issue is reserved for them, up to MAX_CLAIM_DAYS. It ends when they hand the
 * issue back or are told they lost it.
 */
export async function checkNotClaimed(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
  commentCount: number,
  username = "",
): Promise<ClaimCheckResult> {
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
      created_at?: string;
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
    // By claimant, in ms. Comments come oldest first.
    const claims = new Map<string, { madeAt: number; seenAt: number }>();
    for (const comment of recentComments) {
      const login = comment.user?.login?.toLowerCase() ?? "";
      if (comment.user?.type === "Bot" || login.endsWith("[bot]")) continue;
      // An undated comment counts as fresh.
      const at = comment.created_at
        ? Date.parse(comment.created_at)
        : Date.now();
      const changes = readClaimChanges(comment.body || "");
      const loginOf = (name: string) => (name === AUTHOR ? login : name);

      // Without a login there is no telling whose comment it is.
      if (login !== "") changes.renewed.add(AUTHOR);
      for (const name of changes.renewed) {
        const claim = claims.get(loginOf(name));
        if (claim) claim.seenAt = at;
      }
      for (const name of changes.released) claims.delete(loginOf(name));
      for (const name of changes.claimed) {
        const claimant = loginOf(name);
        if (claimant === "" || claimant !== me)
          claims.set(claimant, { madeAt: at, seenAt: at });
      }
    }
    if (claims.size === 0) return { passed: true };

    const daysSince = (at: number) => daysBetween(new Date(at));
    const all = [...claims.values()];
    const stands = all.some(
      (claim) =>
        daysSince(claim.seenAt) <= STALE_CLAIM_DAYS &&
        daysSince(claim.madeAt) <= MAX_CLAIM_DAYS,
    );
    return stands
      ? { passed: false }
      : {
          passed: true,
          staleClaimDays: Math.min(...all.map((c) => daysSince(c.madeAt))),
        };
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
