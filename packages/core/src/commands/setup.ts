/**
 * Setup command — interactive first-run configuration for oss-scout.
 */

import { isDeepStrictEqual } from "util";
import * as readline from "readline";
import { execFile } from "child_process";
import type {
  ScoutPreferences,
  ProjectCategory,
  IssueScope,
} from "../core/schemas.js";
import {
  ScoutPreferencesSchema,
  ProjectCategorySchema,
  IssueScopeSchema,
} from "../core/schemas.js";
import { ConfigurationError, ValidationError } from "../core/errors.js";
import {
  hasLocalState,
  loadLocalState,
  saveLocalState,
  withStateLock,
} from "../core/local-state.js";
import { assertRepoNames } from "../core/preference-fields.js";
import { applyPreferences } from "../core/state-merge.js";

const ALL_CATEGORIES =
  ProjectCategorySchema.options as readonly ProjectCategory[];
const ALL_SCOPES = IssueScopeSchema.options as readonly IssueScope[];

interface ReadlineInterface {
  question(query: string, callback: (answer: string) => void): void;
  close(): void;
  on?(event: "close", listener: () => void): unknown;
  off?(event: "close", listener: () => void): unknown;
}

function createReadlineInterface(): ReadlineInterface {
  // Prompts echo on stderr so stdout stays pure for --json output (#131)
  return readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
}

function ask(rl: ReadlineInterface, query: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // Piped stdin that ends early used to leave the pending question
    // unresolved: the event loop drained and the process exited 0 without
    // saving anything (#131). Reject on close instead.
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      reject(
        new ConfigurationError(
          "Input ended before setup finished; preferences were not saved",
        ),
      );
    };
    rl.on?.("close", onClose);
    rl.question(query, (answer) => {
      if (settled) return;
      settled = true;
      rl.off?.("close", onClose);
      resolve(answer.trim());
    });
  });
}

function detectGitHubUsername(): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      ["api", "user", "--jq", ".login"],
      { timeout: 5000 },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve("");
        } else {
          resolve(stdout.trim());
        }
      },
    );
  });
}

function parseCSV(input: string): string[] {
  return input
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Parse a choice from fixed options; keep `current` when none is valid. */
function pickFrom<T extends string, C extends T[] | undefined>(
  input: string,
  options: readonly T[],
  current: C,
): T[] | C {
  const selected = parseCSV(input);
  // Say which tokens were dropped instead of silently ignoring a typo —
  // "smal" quietly meaning "all scopes" was indistinguishable from
  // success (#314).
  const unrecognized = selected.filter(
    (s) => !(options as readonly string[]).includes(s),
  );
  if (unrecognized.length > 0) {
    console.error(
      `  (ignoring unrecognized value(s): ${unrecognized.join(", ")} — valid: ${options.join(", ")})`,
    );
  }
  const valid = options.filter((o) => selected.includes(o));
  return valid.length > 0 ? valid : current;
}

/** Answer that empties a list or text preference; Enter keeps it (#406). */
const CLEAR_WORD = "none";

/** Parse a whole-number minimum-stars answer; keep `current` on empty or invalid input. */
function parseMinStars(input: string, current: number): number {
  const trimmed = input.trim();
  if (!trimmed) return current;
  if (!/^-?\d+$/.test(trimmed)) {
    console.error(
      `  (ignoring invalid minimum stars "${trimmed}" — expected a whole number)`,
    );
    return current;
  }
  return Math.max(0, Number(trimmed));
}

/** Ask for the repos to exclude, again while an entry isn't `owner/repo` (#473). */
async function askExcludeRepos(
  rl: ReadlineInterface,
  current: string[],
): Promise<string[]> {
  for (;;) {
    const input = await ask(
      rl,
      `Repos to exclude (owner/repo, comma-separated, or "${CLEAR_WORD}") [${current.join(", ") || CLEAR_WORD}]: `,
    );
    if (!input) return current;
    if (input.toLowerCase() === CLEAR_WORD) return [];
    const repos = parseCSV(input);
    try {
      assertRepoNames("excludeRepos", repos);
      return repos;
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      console.error(`  (${err.message})`);
    }
  }
}

/** What the prompts offer when nothing is configured yet. */
function firstRunPreferences(): ScoutPreferences {
  return ScoutPreferencesSchema.parse({ scope: [...ALL_SCOPES] });
}

export interface SetupOptions {
  /** Preferences to start from: shown as prompt defaults, kept on Enter. */
  current?: ScoutPreferences;
  rl?: ReadlineInterface;
  detectUsername?: () => Promise<string>;
}

/**
 * Run setup against the local state file: start from the stored preferences
 * and save only what the user changed.
 */
export async function runSetupAndSave(
  options?: Omit<SetupOptions, "current">,
): Promise<ScoutPreferences> {
  const current = hasLocalState()
    ? loadLocalState().preferences
    : firstRunPreferences();
  const answers = await runSetup({ ...options, current });

  // Load again: another command may have saved while the prompts were open.
  // Only changed keys count as set by the user, so pressing Enter through
  // setup on a new machine does not override synced preferences (#405).
  return withStateLock(() => {
    const firstRun = !hasLocalState();
    const state = loadLocalState();
    if (firstRun) state.preferences = current;
    applyPreferences(
      state,
      Object.fromEntries(
        Object.entries(answers).filter(
          ([key, value]) => !isDeepStrictEqual(value, current[key]),
        ),
      ),
    );
    saveLocalState(state);
    return state.preferences;
  });
}

/**
 * Run the interactive setup flow and return the configured preferences:
 * `options.current` (or the defaults) with the answers applied.
 */
export async function runSetup(
  options?: SetupOptions,
): Promise<ScoutPreferences> {
  // Fail fast in non-interactive contexts (CI, piped stdin): prompting
  // would hang or silently save defaults (#131). Injected rl (tests, hosts)
  // opts out of the guard.
  if (!options?.rl && !process.stdin.isTTY) {
    throw new ConfigurationError(
      "setup is interactive and requires a terminal. Use `oss-scout config set <key> <value>` for non-interactive configuration.",
    );
  }
  const rl = options?.rl ?? createReadlineInterface();
  const detect = options?.detectUsername ?? detectGitHubUsername;
  const current = options?.current ?? firstRunPreferences();

  try {
    // Interactive chrome goes to stderr; stdout stays pure for --json (#131)
    console.error("\n🔧 oss-scout setup\n");

    // Detect GitHub username
    let usernameDefault = current.githubUsername;
    if (!usernameDefault) {
      console.error("Detecting GitHub username...");
      usernameDefault = await detect();
    }
    const usernamePrompt = usernameDefault
      ? `GitHub username [${usernameDefault}]: `
      : "GitHub username: ";
    const usernameInput = await ask(rl, usernamePrompt);
    const githubUsername = usernameInput || usernameDefault;
    if (!githubUsername) {
      // Saving an empty username used to dead-end the very next bootstrap
      // with "Run `oss-scout setup` first" — a confusing loop (#314).
      console.error(
        "  ⚠ No GitHub username set — `oss-scout bootstrap` and personalized search won't work until you run `oss-scout config set githubUsername <login>`.",
      );
    }

    // Languages
    const langsInput = await ask(
      rl,
      `Preferred languages (comma-separated, or "any" for all) [${current.languages.join(", ")}]: `,
    );
    const languages = langsInput ? parseCSV(langsInput) : current.languages;

    // Issue labels
    const labelsInput = await ask(
      rl,
      `Issue labels to search for [${current.labels.join(", ")}]: `,
    );
    const labels = labelsInput ? parseCSV(labelsInput) : current.labels;

    // Difficulty scope
    const scopeDefault =
      !current.scope || current.scope.length === ALL_SCOPES.length
        ? "all"
        : current.scope.join(", ");
    const scopeInput = await ask(
      rl,
      `Difficulty scope (${ALL_SCOPES.join(", ")}, or "all") [${scopeDefault}]: `,
    );
    const scope =
      scopeInput.toLowerCase() === "all"
        ? [...ALL_SCOPES]
        : pickFrom(scopeInput, ALL_SCOPES, current.scope);

    // Minimum stars — floor at 0 so a typo like "-5" can't persist (#314).
    const minStarsInput = await ask(
      rl,
      `Minimum repo stars [${current.minStars}]: `,
    );
    const minStars = parseMinStars(minStarsInput, current.minStars);

    // Project categories
    const categoriesInput = await ask(
      rl,
      `Project categories (${ALL_CATEGORIES.join(", ")}, or "${CLEAR_WORD}") [${current.projectCategories.join(", ") || CLEAR_WORD}]: `,
    );
    const projectCategories =
      categoriesInput.toLowerCase() === CLEAR_WORD
        ? []
        : pickFrom(categoriesInput, ALL_CATEGORIES, current.projectCategories);

    // Repos to exclude
    const excludeRepos = await askExcludeRepos(rl, current.excludeRepos);

    // Optional local SLM pre-triage (Ollama). Empty leaves it disabled.
    const slmInput = await ask(
      rl,
      `Local SLM triage model for faster pre-filtering (Ollama model id, e.g. gemma4:e4b, or "${CLEAR_WORD}") [${current.slmTriageModel || CLEAR_WORD}]: `,
    );
    const slmTriageModel =
      slmInput.toLowerCase() === CLEAR_WORD
        ? ""
        : slmInput || current.slmTriageModel;

    const prefs = ScoutPreferencesSchema.parse({
      ...current,
      githubUsername,
      languages,
      labels,
      scope,
      excludeRepos,
      projectCategories,
      minStars,
      slmTriageModel,
    });

    console.error("\n✅ Setup complete! Preferences saved.\n");
    return prefs;
  } finally {
    if (!options?.rl) {
      rl.close();
    }
  }
}
