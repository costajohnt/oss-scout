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
  getFieldConfig,
  PREFERENCE_KEYS,
} from "../core/preference-fields.js";
import { applyPreferences } from "../core/state-merge.js";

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
    return `${value}ms (${value / 1000}s)`;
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

/** Display one preference, formatted as in the full list (#475). */
export function runConfigShowKey(key: string): void {
  const value = getConfigValue(key)[key];
  console.log(formatPreference(key, value ?? undefined));
}

/**
 * Get current preferences for JSON output.
 */
export function getConfigData(): ScoutPreferences {
  const state = loadLocalState();
  return state.preferences;
}

/**
 * Get one preference for JSON output, null when it is not set. Throws
 * ValidationError on an unknown key, as `config set` does.
 */
export function getConfigValue(key: string): Record<string, unknown> {
  getFieldConfig(key);
  const prefs = getConfigData() as Record<string, unknown>;
  return { [key]: prefs[key] ?? null };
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
