/**
 * Local state persistence — reads/writes ScoutState to ~/.oss-scout/state.json.
 */

import * as fs from "fs";
import * as path from "path";
import { ScoutStateSchema, parseScoutState } from "./schemas.js";
import type { ScoutState } from "./schemas.js";
import { getDataDir } from "./utils.js";
import { debug, warn } from "./logger.js";
import { ConfigurationError, errorMessage } from "./errors.js";

const MODULE = "local-state";

function getStatePath(): string {
  return path.join(getDataDir(), "state.json");
}

/**
 * Check if a local state file exists.
 */
export function hasLocalState(): boolean {
  return fs.existsSync(getStatePath());
}

/**
 * Read a state file, or null when there is nothing to lose by writing a new
 * one: it does not exist, or it is damaged and was backed up. Throws
 * otherwise. Saving replaces the file by rename, which needs no access to the
 * file itself, so returning defaults for an unreadable one let the next save
 * destroy it (#438).
 */
export function readStateFile(filePath: string): ScoutState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new ConfigurationError(
      `Cannot read ${filePath}: ${errorMessage(err)}. Nothing was changed. Fix the file's permissions or move it away, then try again.`,
    );
  }
  try {
    return parseScoutState(JSON.parse(raw));
  } catch (err) {
    warn(MODULE, `Failed to load ${filePath}: ${errorMessage(err)}`);
    try {
      // Named by modification time, so loading the same damaged file again
      // does not add another backup.
      const { mtimeMs } = fs.statSync(filePath);
      const backupPath = `${filePath}.corrupt.${Math.trunc(mtimeMs)}`;
      fs.copyFileSync(filePath, backupPath);
      warn(MODULE, `Damaged file backed up to ${backupPath}`);
    } catch (backupErr) {
      throw new ConfigurationError(
        `${filePath} is damaged (${errorMessage(err)}) and could not be backed up: ${errorMessage(backupErr)}. Nothing was changed. Move the file away, then try again.`,
      );
    }
    return null;
  }
}

/** `state.json`, or null when it is missing or damaged. See readStateFile. */
export function readLocalState(): ScoutState | null {
  return readStateFile(getStatePath());
}

/** Load `state.json`, or defaults when readLocalState finds none. */
export function loadLocalState(): ScoutState {
  return readLocalState() ?? ScoutStateSchema.parse({ version: 1 });
}

/** Monotonic counter so two saves in one process never share a tmp path. */
let tmpCounter = 0;

/**
 * Save state to local file using atomic write (write to a unique tmp file,
 * then rename). A fixed ".tmp" path let two concurrent processes interleave
 * write/rename and crash one of them with ENOENT. This replaces the whole
 * file: after anything slower than a synchronous load-change-save, go through
 * `OssScout.saveLocal()`, which merges first (#409).
 */
export function saveLocalState(state: Readonly<ScoutState>): void {
  writeFileAtomic(getStatePath(), JSON.stringify(state, null, 2) + "\n");
  debug(MODULE, "State saved");
}

/** Write via a unique tmp file + rename so a crash never leaves a truncated file. */
export function writeFileAtomic(filePath: string, data: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${tmpCounter++}`;
  fs.writeFileSync(tmpPath, data, { mode: 0o600 });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Do not leave an orphan tmp file behind on a failed rename
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // already gone
    }
    throw err;
  }
}
