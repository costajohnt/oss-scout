/**
 * Config command — view and update oss-scout preferences.
 */

import { loadLocalState, saveLocalState } from "../core/local-state.js";
import { ScoutPreferencesSchema } from "../core/schemas.js";
import type { ScoutPreferences } from "../core/schemas.js";
import {
  applyPreferenceField,
  PREFERENCE_KEYS,
} from "../core/preference-fields.js";

/** What an unset value means, where "(none)" / "(not set)" would mislead. */
const UNSET_LABELS: Record<string, string> = {
  languages: "(any)",
  scope: "(all)",
  defaultStrategy: "(all)",
  slmTriageModel: "(disabled)",
  slmTriageHost: "(default 127.0.0.1:11434)",
};

function formatPreference(key: string, value: unknown): string {
  if (Array.isArray(value)) {
    return value.length > 0
      ? value.join(", ")
      : (UNSET_LABELS[key] ?? "(none)");
  }
  if (value === undefined || value === "") {
    return UNSET_LABELS[key] ?? "(not set)";
  }
  if (key.endsWith("Ms") && typeof value === "number") {
    return `${value}ms (${(value / 1000).toFixed(0)}s)`;
  }
  return String(value);
}

/**
 * Display current preferences in human-readable format. Driven by
 * PREFERENCE_KEYS so a new preference shows up by itself (#422).
 */
export function runConfigShow(): void {
  const prefs = loadLocalState().preferences as Record<string, unknown>;
  const width = Math.max(...PREFERENCE_KEYS.map((k) => k.length)) + 2;

  console.log("\n⚙️  oss-scout preferences\n");
  for (const key of PREFERENCE_KEYS) {
    console.log(
      `  ${`${key}:`.padEnd(width)}${formatPreference(key, prefs[key])}`,
    );
  }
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
  const state = loadLocalState();
  const validated = applyPreferenceField(state.preferences, key, value);
  state.preferences = validated;
  state.preferencesUpdatedAt = new Date().toISOString(); // #117 merge recency
  saveLocalState(state);

  return validated;
}

/**
 * Reset preferences to defaults.
 */
export function runConfigReset(): ScoutPreferences {
  const state = loadLocalState();
  const defaults = ScoutPreferencesSchema.parse({});
  state.preferences = defaults;
  state.preferencesUpdatedAt = new Date().toISOString(); // #117 merge recency
  saveLocalState(state);
  return defaults;
}
