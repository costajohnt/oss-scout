/**
 * Local state persistence — reads/writes ScoutState to ~/.oss-scout/state.json.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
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

/** A save takes milliseconds, so a file this old belongs to no running one. */
const STALE_MS = 60_000;

/** About 10 s in total; a crashed owner is noticed on the first attempt. */
const LOCK_ATTEMPTS = 500;

/** Attempts (about 2 s) before a lock may be judged by its age. */
const ATTEMPTS_BEFORE_AGE_CHECK = 100;

/**
 * Locks this process holds: lock file path to owner line. Global, because a
 * second copy of this package in the process would otherwise wait for a lock
 * that cannot be released while it waits.
 */
const HELD_LOCKS_KEY = Symbol.for("oss-scout.heldLocks");
const globals = globalThis as { [HELD_LOCKS_KEY]?: Map<string, string> };
const heldLocks = (globals[HELD_LOCKS_KEY] ??= new Map());

/** `withFileLock` for `state.json`. */
export function withStateLock<T>(fn: () => T): T {
  return withFileLock(getStatePath(), fn);
}

/**
 * Run a load-change-save of a file while no other process runs one, so that
 * none of them overwrites another's change (#409). `fn` must do its work
 * synchronously; the lock is released when it returns. Nested calls share the
 * outer lock. Throws, without running `fn`, when the lock stays taken.
 */
export function withFileLock<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.lock`;
  if (heldLocks.has(lockPath)) return fn();
  const owner = `${process.pid} ${os.hostname()} ${randomUUID()}`;
  acquireLock(lockPath, owner);
  heldLocks.set(lockPath, owner);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockPath);
    releaseLock(lockPath, owner);
  }
}

/** Not ours any more if this process was suspended and another took over. */
function releaseLock(lockPath: string, owner: string): void {
  if (readLockOwner(lockPath) === owner) fs.rmSync(lockPath, { force: true });
}

/** Throw when another process took over the lock we hold on `filePath`. */
function assertStillLocked(filePath: string): void {
  const lockPath = `${filePath}.lock`;
  const owner = heldLocks.get(lockPath);
  if (owner !== undefined && readLockOwner(lockPath) !== owner) {
    throw new ConfigurationError(
      `Another oss-scout process saved ${filePath} while this one was suspended, so nothing was saved. Try again.`,
    );
  }
}

function acquireLock(lockPath: string, owner: string): void {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    if (tryLock(lockPath, owner)) return;
    clearStaleLock(lockPath, owner, attempt >= ATTEMPTS_BEFORE_AGE_CHECK);
    // Synchronous sleep; random so that waiting processes do not keep step.
    Atomics.wait(
      new Int32Array(new SharedArrayBuffer(4)),
      0,
      0,
      10 + Math.random() * 20,
    );
  }
  throw new ConfigurationError(
    `Another oss-scout process is still saving, so nothing was saved. Try again. If no other oss-scout is running, delete ${lockPath}*`,
  );
}

/** Create the lock file; false when it already exists. */
function tryLock(lockPath: string, owner: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    fs.writeSync(fd, owner);
  } catch (err) {
    fs.rmSync(lockPath, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * Remove a lock whose owner is gone. Two processes may notice that together,
 * and the slower one must not delete the lock the faster one has taken since,
 * so removal needs a lock of its own and checks again while holding it. That
 * second lock can be left behind too, hence the recursion.
 */
function clearStaleLock(
  lockPath: string,
  owner: string,
  checkAge: boolean,
): void {
  if (!isStaleLock(lockPath, checkAge)) return;
  const takeoverPath = `${lockPath}.takeover`;
  if (!tryLock(takeoverPath, owner)) {
    clearStaleLock(takeoverPath, owner, checkAge);
    return;
  }
  try {
    if (isStaleLock(lockPath, checkAge)) fs.rmSync(lockPath, { force: true });
  } finally {
    releaseLock(takeoverPath, owner);
  }
}

/**
 * Whether a lock's owner is gone. Age covers what the process id cannot tell:
 * a reused id, another host or container sharing the folder, an empty file.
 * It counts only after this process has waited, so that after the computer
 * slept the real owner gets to finish first.
 */
function isStaleLock(lockPath: string, checkAge: boolean): boolean {
  const [pid, host] = readLockOwner(lockPath).split(" ");
  if (host === os.hostname() && !isRunning(Number(pid))) return true;
  if (!checkAge) return false;
  const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
  return stat !== undefined && Date.now() - stat.mtimeMs > STALE_MS;
}

/** The lock's content, or "" when it is gone or cannot be read. */
function readLockOwner(lockPath: string): string {
  try {
    return fs.readFileSync(lockPath, "utf-8");
  } catch {
    return "";
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, but belongs to another user.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Monotonic counter so two saves in one process never share a tmp path. */
let tmpCounter = 0;

/**
 * Save state to local file using atomic write (write to a unique tmp file,
 * then rename). A fixed ".tmp" path let two concurrent processes interleave
 * write/rename and crash one of them with ENOENT. This replaces the whole
 * file: load, change and save inside `withStateLock`, and after anything
 * asynchronous go through `OssScout.saveLocal()`, which merges first (#409).
 */
export function saveLocalState(state: Readonly<ScoutState>): void {
  writeFileAtomic(getStatePath(), JSON.stringify(state, null, 2) + "\n");
  debug(MODULE, "State saved");
}

/** Write via a unique tmp file + rename so a crash never leaves a truncated file. */
export function writeFileAtomic(filePath: string, data: string): void {
  removeOldTmpFiles(filePath);
  const tmpPath = `${filePath}.tmp.${process.pid}.${tmpCounter++}`;
  try {
    fs.writeFileSync(tmpPath, data, { mode: 0o600 });
    assertStillLocked(filePath);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Do not leave an orphan tmp file behind on a failure above
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // already gone
    }
    throw err;
  }
}

/** Delete tmp files of killed saves (#453); best effort. */
function removeOldTmpFiles(filePath: string): void {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.tmp.`;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const tmpPath = path.join(dir, name);
      if (Date.now() - fs.lstatSync(tmpPath).mtimeMs > STALE_MS) {
        fs.rmSync(tmpPath, { force: true });
      }
    }
  } catch (err) {
    debug(MODULE, `Old tmp files not removed: ${errorMessage(err)}`);
  }
}
