/**
 * Config command — view and update oss-scout preferences.
 */

import {
  loadLocalState,
  saveLocalState,
  withStateLock,
} from "../core/local-state.js";
import { ScoutPreferencesSchema } from "../core/schemas.js";
import type { ScoutPreferences } from "../core/schemas.js";
import {
  applyPreferenceField,
  PREFERENCE_KEYS,
} from "../core/preference-fields.js";
import { applyPreferences } from "../core/state-merge.js";

function formatArray(arr: string[]): string {
  return arr.length > 0 ? arr.join(", ") : "(none)";
}

/**
 * Display current preferences in human-readable format.
 */
export function runConfigShow(): void {
  const state = loadLocalState();
  const prefs = state.preferences;

  console.log("\n⚙️  oss-scout preferences\n");
  console.log(
    `  githubUsername:        ${prefs.githubUsername || "(not set)"}`,
  );
  console.log(`  languages:            ${formatArray(prefs.languages)}`);
  console.log(`  labels:               ${formatArray(prefs.labels)}`);
  console.log(
    `  scope:                ${prefs.scope ? formatArray(prefs.scope) : "(all)"}`,
  );
  console.log(`  minStars:             ${prefs.minStars}`);
  console.log(`  maxIssueAgeDays:      ${prefs.maxIssueAgeDays}`);
  console.log(`  minRepoScoreThreshold: ${prefs.minRepoScoreThreshold}`);
  console.log(
    `  interPhaseDelayMs:    ${prefs.interPhaseDelayMs}ms (${(prefs.interPhaseDelayMs / 1000).toFixed(0)}s)`,
  );
  console.log(`  includeDocIssues:     ${prefs.includeDocIssues}`);
  console.log(
    `  projectCategories:    ${formatArray(prefs.projectCategories)}`,
  );
  console.log(`  excludeRepos:         ${formatArray(prefs.excludeRepos)}`);
  console.log(`  excludeOrgs:          ${formatArray(prefs.excludeOrgs)}`);
  console.log(`  preferredOrgs:        ${formatArray(prefs.preferredOrgs)}`);
  console.log(
    `  aiPolicyBlocklist:    ${formatArray(prefs.aiPolicyBlocklist)}`,
  );
  console.log(
    `  defaultStrategy:      ${prefs.defaultStrategy ? formatArray(prefs.defaultStrategy) : "(all)"}`,
  );
  console.log(`  persistence:          ${prefs.persistence}`);
  console.log(`  preferLanguages:      ${formatArray(prefs.preferLanguages)}`);
  console.log(`  preferRepos:          ${formatArray(prefs.preferRepos)}`);
  console.log(`  diversityRatio:       ${prefs.diversityRatio}`);
  console.log(
    `  broadPhaseDelayMs:    ${prefs.broadPhaseDelayMs}ms (${(prefs.broadPhaseDelayMs / 1000).toFixed(0)}s)`,
  );
  console.log(
    `  skipBroadWhenSufficientResults: ${prefs.skipBroadWhenSufficientResults}`,
  );
  console.log(
    `  slmTriageModel:       ${prefs.slmTriageModel || "(disabled)"}`,
  );
  console.log(
    `  slmTriageHost:        ${prefs.slmTriageHost || "(default 127.0.0.1:11434)"}`,
  );
  console.log(`  featuresAnchorThreshold: ${prefs.featuresAnchorThreshold}`);
  console.log(`  featuresSplitRatio:    ${prefs.featuresSplitRatio}`);
  console.log();
}

/**
 * Get current preferences for JSON output.
 */
export function getConfigData(): ScoutPreferences {
  const state = loadLocalState();
  return state.preferences;
}

/**
 * Update a single preference by key.
 */
export function runConfigSet(key: string, value: string): ScoutPreferences {
  return withStateLock(() => {
    const state = loadLocalState();
    const validated = applyPreferenceField(state.preferences, key, value);
    applyPreferences(state, { [key]: validated[key] });
    saveLocalState(state);
    return validated;
  });
}

/**
 * Reset preferences to defaults. A deliberate choice for every key, so it
 * also wins over the gist if sync is turned on again.
 */
export function runConfigReset(): ScoutPreferences {
  return withStateLock(() => {
    const state = loadLocalState();
    const defaults = ScoutPreferencesSchema.parse({});
    // Also clear keys without a default (scope) or unknown to this binary.
    const cleared = Object.fromEntries(
      [...PREFERENCE_KEYS, ...Object.keys(state.preferences)].map((key) => [
        key,
        undefined,
      ]),
    );
    applyPreferences(state, { ...cleared, ...defaults });
    saveLocalState(state);
    return defaults;
  });
}
