import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Contract between the docs an agent or user follows and the CLI: every
// documented command and flag must exist (#420).
const root = fileURLToPath(new URL("../../..", import.meta.url));
const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
const tsxBin = fileURLToPath(
  new URL("../node_modules/.bin/tsx", import.meta.url),
);

const FILES = [
  "README.md",
  "agents/issue-scout.md",
  "agents/repo-evaluator.md",
  "commands/scout.md",
  "commands/scout-setup.md",
  "skills/oss-search/SKILL.md",
  "action.yml",
];

function read(file: string): string {
  return readFileSync(path.join(root, file), "utf-8");
}

/** Arguments of every CLI call in a file, e.g. `search 10 --json`. */
function cliCalls(text: string): string[] {
  const args = "[ ]+([a-z][^\\n`#|>)]*)";
  const anywhere = new RegExp(
    `(?:cli\\.bundle\\.cjs"|npx (?:-y )?(?:@oss-scout/core|"\\$PKG")|\`oss-scout)${args}`,
    "g",
  );
  // A line starting with "oss-scout" is a command only inside a code block.
  const inFence = new RegExp(`^\\s*(?:\\$ )?oss-scout${args}`, "gm");
  // Command tables: a first cell such as | `skip add <issue-url> --json` |
  const row = /^\|\s*`([a-z][a-z-]* [^`]*--json[^`]*)`/gm;

  const source = text.replace(/\$\([^()]*\)/g, "X"); // $(...) is not our CLI
  const fences = source.split(/^\s*```.*$/m).filter((_, i) => i % 2 === 1);
  return [
    ...source.matchAll(anywhere),
    ...fences.flatMap((block) => [...block.matchAll(inFence)]),
    ...source.matchAll(row),
  ].map((m) => m[1]!);
}

const helpCache = new Map<string, string>();
function help(command: string[]): string {
  const key = command.join(" ");
  let text = helpCache.get(key);
  if (text === undefined) {
    text = spawnSync(tsxBin, [cliPath, ...command, "--help"], {
      encoding: "utf-8",
    }).stdout;
    helpCache.set(key, text);
  }
  return text;
}

/** Undocumented-in-the-CLI parts of one call, or [] when it is valid. */
function problems(call: string): string[] {
  const words = call.trim().split(/\s+/);
  const command = [words[0]!];
  if (!new RegExp(`^  ${command[0]}\\b`, "m").test(help([]))) {
    return [`unknown command: ${command[0]}`];
  }
  if (
    words[1] &&
    new RegExp(`^  ${words[1].replace(/\W/g, "\\$&")}\\b`, "m").test(
      help(command).split("Commands:")[1] ?? "",
    )
  ) {
    command.push(words[1]);
  }
  // `results` alone runs its default subcommand, which holds the flags.
  if (command.join(" ") === "results") command.push("show");
  const end = words.indexOf("--");
  return (end === -1 ? words : words.slice(0, end))
    .filter((w) => /^--[a-z]/.test(w))
    .map((w) => w.split("=")[0]!)
    .filter((flag) => !new RegExp(`${flag}\\b(?!-)`).test(help(command)))
    .map((flag) => `${command.join(" ")}: unknown flag ${flag}`);
}

describe("documented CLI commands", () => {
  it("recognises a bad command and a bad flag", () => {
    expect(problems("frobnicate 1")).toHaveLength(1);
    expect(problems("search 10 --sweep --json")).toEqual([
      "search: unknown flag --sweep",
    ]);
  }, 30000);

  it.each(FILES)(
    "%s only uses commands and flags the CLI has",
    (file) => {
      const calls = cliCalls(read(file));
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.flatMap(problems)).toEqual([]);
    },
    60000,
  );

  it("README's CLI reference lists every search flag", () => {
    const reference = read("README.md").split("## CLI Reference")[1]!;
    const flags = [...help(["search"]).matchAll(/^\s+(--[a-z-]+)/gm)]
      .map((m) => m[1]!)
      .filter((f) => f !== "--json");
    expect(flags).toContain("--starred-sweep");
    for (const flag of flags) expect(reference).toContain(flag);
  }, 30000);
});

describe("documented gh commands", () => {
  it.each(FILES)("%s avoids forms that gh rejects", (file) => {
    const text = read(file);
    // `gh issue view OWNER/REPO#1` is an "invalid issue format".
    expect(text).not.toMatch(/gh (issue|pr) view \S+\/\S+#/);
    expect(text).not.toMatch(/--json \S*\bopenIssues\b/);
    expect(text).not.toMatch(/--search "issue:/);
  });
});
