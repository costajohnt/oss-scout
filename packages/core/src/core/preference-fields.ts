/**
 * Shared preference-field metadata and value parsing.
 *
 * The CLI (`commands/config.ts`) and the MCP `config-set` tool both update a
 * single preference from a raw string. They used to carry separate, drifting
 * copies of the key tables and parse logic — the CLI was missing the SLM
 * triage keys, the MCP side lacked the `scope` special case and the +/- array
 * syntax. This module is the single source of truth both drive (#153).
 */

import {
  ScoutPreferencesSchema,
  IssueScopeSchema,
  ProjectCategorySchema,
  PersistenceModeSchema,
  SearchStrategySchema,
  ComplexIssuesModeSchema,
} from "./schemas.js";
import type { ScoutPreferences } from "./schemas.js";
import { ValidationError } from "./errors.js";
import { assertValidTriageHost } from "./slm-triage.js";

export type FieldConfig =
  | { type: "array" | "number" | "float" | "boolean" | "string" }
  | { type: "enum" | "enum-array"; validValues: readonly string[] };

export const FIELD_CONFIGS: Record<string, FieldConfig> = {
  githubUsername: { type: "string" },
  languages: { type: "array" },
  labels: { type: "array" },
  scope: { type: "enum-array", validValues: IssueScopeSchema.options },
  excludeRepos: { type: "array" },
  excludeOrgs: { type: "array" },
  preferredOrgs: { type: "array" },
  aiPolicyBlocklist: { type: "array" },
  projectCategories: {
    type: "enum-array",
    validValues: ProjectCategorySchema.options,
  },
  minStars: { type: "number" },
  maxIssueAgeDays: { type: "number" },
  includeDocIssues: { type: "boolean" },
  minRepoScoreThreshold: { type: "number" },
  interPhaseDelayMs: { type: "number" },
  persistence: { type: "enum", validValues: PersistenceModeSchema.options },
  defaultStrategy: {
    type: "enum-array",
    validValues: SearchStrategySchema.options,
  },
  broadPhaseDelayMs: { type: "number" },
  skipBroadWhenSufficientResults: { type: "number" },
  preferLanguages: { type: "array" },
  preferRepos: { type: "array" },
  diversityRatio: { type: "float" },
  avoidRepos: { type: "array" },
  boostIssueTypes: { type: "array" },
  slmTriageModel: { type: "string" },
  slmTriageHost: { type: "string" },
  complexIssues: { type: "enum", validValues: ComplexIssuesModeSchema.options },
  featuresAnchorThreshold: { type: "number" },
  featuresSplitRatio: { type: "float" },
};

/** Array preferences whose entries are GitHub repositories. */
const REPO_LIST_KEYS: ReadonlySet<string> = new Set([
  "excludeRepos",
  "avoidRepos",
  "preferRepos",
  "aiPolicyBlocklist",
]);

const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Every configurable preference key, derived from the schema so a new
 * preference can't be silently left unconfigurable. `assertFieldConfigsCover`
 * (exercised by a unit test) fails loudly if FIELD_CONFIGS drifts from this.
 */
export const PREFERENCE_KEYS: readonly string[] = Object.keys(
  ScoutPreferencesSchema.shape,
);

/** Sorted key list for "unknown key" error messages and help text. */
export const SORTED_PREFERENCE_KEYS: readonly string[] = [
  ...PREFERENCE_KEYS,
].sort();

/** The field config of a preference. Throws ValidationError on an unknown key. */
export function getFieldConfig(key: string): FieldConfig {
  // hasOwn: "__proto__" and "toString" are not preferences (#453).
  if (!Object.hasOwn(FIELD_CONFIGS, key)) {
    throw new ValidationError(
      `Unknown config key: "${key}". Valid keys: ${SORTED_PREFERENCE_KEYS.join(", ")}`,
    );
  }
  return FIELD_CONFIGS[key];
}

/**
 * Throw if any schema preference lacks a FIELD_CONFIG entry. Called from a
 * test so adding a preference to the schema without teaching config-set how to
 * parse it is caught in CI rather than at a user's first `config set newKey`.
 */
export function assertFieldConfigsCover(): void {
  const missing = PREFERENCE_KEYS.filter((k) => !(k in FIELD_CONFIGS));
  if (missing.length > 0) {
    throw new Error(
      `FIELD_CONFIGS is missing entries for preference keys: ${missing.join(", ")}`,
    );
  }
  const extra = Object.keys(FIELD_CONFIGS).filter(
    (k) => !PREFERENCE_KEYS.includes(k),
  );
  if (extra.length > 0) {
    throw new Error(
      `FIELD_CONFIGS has entries for unknown preference keys: ${extra.join(", ")}`,
    );
  }
}

function parseBoolean(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "yes") return true;
  if (lower === "false" || lower === "no") return false;
  throw new ValidationError(
    `Invalid boolean value: "${value}". Use true/false or yes/no.`,
  );
}

function parseIntValue(value: string, key: string): number {
  // Reject anything that isn't a plain non-negative integer: no trailing chars
  // (50O), no scientific notation (1e3), no decimals, no negatives. All
  // preference integer fields have a natural minimum of 0, and negative values
  // are rejected here rather than relying on schema coercion.
  if (!/^\d+$/.test(value.trim())) {
    throw new ValidationError(`Invalid number for "${key}": "${value}"`);
  }
  return Number(value.trim());
}

function parseFloatValue(value: string, key: string): number {
  // Number() is stricter than parseFloat: "0,5" and "0.5x" both return NaN
  // rather than 0 or 0.5 respectively. An empty string also becomes NaN.
  const num = Number(value.trim());
  if (isNaN(num) || value.trim() === "") {
    throw new ValidationError(`Invalid number for "${key}": "${value}"`);
  }
  return num;
}

function parseArrayValue(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Apply an array update: plain set, +append, or -remove.
 *
 * The -remove form starts with a dash, which commander rejects as an unknown
 * option unless escaped: `config set excludeRepos -- "-spam/repo"`. The MCP
 * tool has no commander layer so it can pass `-spam/repo` directly. Documented
 * in the CLI help and README (#132).
 */
export function updateArray(current: string[], value: string): string[] {
  if (value.startsWith("+")) {
    const toAdd = parseArrayValue(value.slice(1));
    const merged = [...current];
    const seen = new Set(merged.map((item) => item.toLowerCase()));
    for (const item of toAdd) {
      const key = item.toLowerCase();
      if (!seen.has(key)) {
        merged.push(item);
        seen.add(key);
      }
    }
    return merged;
  }
  if (value.startsWith("-")) {
    const toRemove = new Set(
      parseArrayValue(value.slice(1)).map((item) => item.toLowerCase()),
    );
    return current.filter((item) => !toRemove.has(item.toLowerCase()));
  }
  return parseArrayValue(value);
}

/**
 * Reject repo-list entries that aren't `owner/repo`, since they would never
 * match a repo (#473).
 */
export function assertRepoNames(key: string, entries: string[]): void {
  const invalid = entries.filter((entry) => !REPO_NAME_PATTERN.test(entry));
  if (invalid.length > 0) {
    throw new ValidationError(
      `Invalid value(s) for "${key}": ${invalid.map((entry) => `"${entry}"`).join(", ")}. Expected format: owner/repo (e.g. facebook/react)`,
    );
  }
}

/**
 * Apply a single key/value update to a preferences object and return the
 * fully validated result. The raw string `value` is the form both the CLI and
 * the MCP tool receive; arrays accept comma-separated values and the +add /
 * -remove syntax. Throws ValidationError on an unknown key or a bad value.
 */
export function applyPreferenceField(
  preferences: ScoutPreferences,
  key: string,
  value: string,
): ScoutPreferences {
  const field = getFieldConfig(key);
  const prefs = { ...preferences } as Record<string, unknown>;

  switch (field.type) {
    case "string":
      // Issue text is POSTed to slmTriageHost during vetting, so it must
      // stay a local/private address (#300). Validated here (not in the
      // schema) so states persisted before this rule still parse.
      if (key === "slmTriageHost") assertValidTriageHost(value);
      prefs[key] = value;
      break;

    case "boolean":
      prefs[key] = parseBoolean(value);
      break;

    case "number":
      prefs[key] = parseIntValue(value, key);
      break;

    case "float":
      prefs[key] = parseFloatValue(value, key);
      break;

    case "array": {
      // Removals are not checked, so a bad entry saved earlier can be taken out.
      if (REPO_LIST_KEYS.has(key) && !value.startsWith("-")) {
        assertRepoNames(key, parseArrayValue(value.replace(/^\+/, "")));
      }
      const current = (prefs[key] as string[] | undefined) ?? [];
      prefs[key] = updateArray(current, value);
      break;
    }

    case "enum": {
      const validValues = field.validValues;
      if (!validValues.includes(value)) {
        throw new ValidationError(
          `Invalid value for "${key}": "${value}". Valid: ${validValues.join(", ")}`,
        );
      }
      prefs[key] = value;
      break;
    }

    case "enum-array": {
      const current = (prefs[key] as string[] | undefined) ?? [];
      const updated = updateArray(current, value);
      const validValues = field.validValues;
      const invalid = updated.filter((s) => !validValues.includes(s));
      if (invalid.length > 0) {
        throw new ValidationError(
          `Invalid value(s) for "${key}": ${invalid.join(", ")}. Valid: ${validValues.join(", ")}`,
        );
      }
      // For 'scope', an empty array means undefined (all scopes).
      if (key === "scope") {
        prefs[key] = updated.length > 0 ? updated : undefined;
      } else {
        prefs[key] = updated;
      }
      break;
    }
  }

  const parsed = ScoutPreferencesSchema.safeParse(prefs);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ValidationError(
      `Invalid value for "${key}": "${value}"${first ? ` (${first.message})` : ""}`,
    );
  }
  return parsed.data;
}
