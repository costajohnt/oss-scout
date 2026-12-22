/**
 * Vet command — vets a specific issue for claimability.
 */

import { withScout } from "./with-scout.js";
import type { IssueCandidate, ProjectHealth } from "../core/types.js";
import type { IssueVettingResult, ScoutState } from "../core/schemas.js";
import {
  ISSUE_URL_PATTERN,
  validateGitHubUrl,
  validateUrl,
} from "./validation.js";

export interface VetOutput {
  issue: {
    repo: string;
    number: number;
    title: string;
    url: string;
    labels: string[];
  };
  recommendation: "approve" | "skip" | "needs_review";
  reasonsToApprove: string[];
  reasonsToSkip: string[];
  complexityUnlocked?: true;
  /** 0-100, the same score search results carry. */
  viabilityScore: number;
  antiLLMPolicy: IssueCandidate["antiLLMPolicy"];
  /** Null when SLM triage is off or failed. */
  slmTriage: IssueCandidate["slmTriage"];
  projectHealth: ProjectHealth;
  vettingResult: IssueVettingResult;
}

interface VetCommandOptions {
  issueUrl: string;
  state?: ScoutState;
}

export async function runVet(options: VetCommandOptions): Promise<VetOutput> {
  validateUrl(options.issueUrl);
  validateGitHubUrl(options.issueUrl, ISSUE_URL_PATTERN, "issue");

  return withScout(options.state, async (scout) => {
    const candidate = await scout.vetIssue(options.issueUrl);
    return {
      issue: {
        repo: candidate.issue.repo,
        number: candidate.issue.number,
        title: candidate.issue.title,
        url: candidate.issue.url,
        labels: candidate.issue.labels,
      },
      recommendation: candidate.recommendation,
      reasonsToApprove: candidate.reasonsToApprove,
      reasonsToSkip: candidate.reasonsToSkip,
      complexityUnlocked: candidate.complexityUnlocked,
      viabilityScore: candidate.viabilityScore,
      antiLLMPolicy: candidate.antiLLMPolicy,
      slmTriage: candidate.slmTriage,
      projectHealth: candidate.projectHealth,
      vettingResult: candidate.vettingResult,
    };
  });
}
