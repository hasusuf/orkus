#!/usr/bin/env node
// Test slots: a limit on the heavy test runs of the Mac. The Garden VM (a local Kubernetes VM) runs on the same
// Mac as every local gate run. Three db suites in Docker at once took the load of the Mac so high that the Garden VM
// starved and the app pod restarted. One db suite next to a Garden cycle caused no problem.
//
// The rule:
//   - At most 2 db suites run at once.
//   - While a Garden run is active, at most 1 db suite runs. A second one waits until the Garden run ends.
//   - A Garden run waits while 2 db suites run, until at most 1 is left.
//   A Garden run that waits goes first: a db suite that arrives in that time lets it pass. Garden marks do not wait for each
//   other (a hold by hand for a designer pass can overlap a Garden cycle, which has its own lock).
//
// Who takes a slot:
//   scripts/github/run-db-gate.mjs    a db slot, before it starts vitest, and so before its Postgres container
//   scripts/github/garden-cycle.mjs   the Garden mark, from before the deploy to the end of the suite (its step "slots")
//   this command                      --hold-garden <minutes> holds the Garden mark by hand
// A vitest run that does not go through run-db-gate.mjs takes no slot. To run a few db files with a slot, give their paths to
// run-db-gate.mjs.
//
// Usage:
//   node scripts/github/test-slots.mjs [--list] [--json]
//   node scripts/github/test-slots.mjs --hold-garden <minutes> [--label <text>] [--no-wait-for-slots]
//   node scripts/github/test-slots.mjs --release [<id>]
//
//   --list           Lists the holders (kind, pid, start time, worktree or root, the log path) and says what a new db suite and a
//                    new Garden run would do now. It is the default. --json prints the same as JSON.
//   --hold-garden    Holds the Garden mark for a designer pass or a layout run, 1 to 240 minutes. It waits like a Garden run (it
//                    prints WAIT lines, so start it in the background when 2 db suites run). The hold ends by itself when the time
//                    is over. --no-wait-for-slots takes it at once.
//   --release        Frees every hold by hand. With an id it frees that one holder, of any kind: use it for a run that hangs and
//                    holds a slot (the id is in the list).
//
// How it works. The folder is one for every worktree and every session: /tmp/orkus-test-slots-<uid> (os.tmpdir() follows
// TMPDIR, and a sandboxed shell can have another one). ORKUS_TEST_SLOTS_DIR changes it (the tests use that). Each holder is one
// small JSON file, written whole and moved into place with a rename, so a reader never sees half a file. The check and the write
// of a slot run under one lock file (created with the flag wx, so only one run can create it), so two runs that start at the same
// moment can never both take the last slot. A run that cannot take a slot writes a "waiting" file, which is how a waiting Garden
// run goes first.
//
// A holder is stale, and the next caller frees it, when its process is gone, when its pid now belongs to another process (the
// start time of the pid is stored too), when its hold by hand is over, or when its file is garbage. A killed run never blocks the
// Mac. A lock file is stale when its pid is gone or when it is older than 30 seconds (the work under it takes a few milliseconds).
//
// Exit codes: 0 done, 1 the slots could not be used (the folder, the lock) or the id is unknown, 2 usage error.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleepPromise } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const USAGE = [
  "Usage: node scripts/github/test-slots.mjs [--list] [--json]",
  "       node scripts/github/test-slots.mjs --hold-garden <minutes> [--label <text>] [--no-wait-for-slots]",
  "       node scripts/github/test-slots.mjs --release [<id>]",
  "  --list           list the holders and what a new run would do (the default); --json prints JSON",
  "  --hold-garden    hold the Garden run mark by hand for a designer pass or a layout run (1 to 240 minutes)",
  "  --label <text>   a name for the hold, shown in the list",
  "  --no-wait-for-slots   take the hold at once, also when 2 db suites run",
  "  --release        free every hold by hand; with an id, free that one holder of any kind",
].join("\n");

export const MAX_DB_SUITES = 2;
export const MAX_DB_SUITES_WITH_GARDEN = 1;
export const MAX_HOLD_MINUTES = 240;
/** How often a run that waits looks at the slots again. */
export const POLL_MS = 5_000;
/** A run that waits writes at most one WAIT line in this time. */
export const WAIT_LINE_MS = 60_000;
/** The environment variable that moves the folder of the slots. */
export const ENV_DIR = "ORKUS_TEST_SLOTS_DIR";

const LOCK_FILE = "lock";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 60_000;
const TMP_STALE_MS = 60_000;
const ENTRY_FILE = /^(db|garden)-[A-Za-z0-9-]+\.json$/;

/**
 * @typedef {object} Entry One holder, or one run that waits. This is the content of a slot file.
 * @property {string} id
 * @property {"db" | "garden"} kind
 * @property {"hold" | "wait"} state
 * @property {number | null} pid  The process that holds it. null for a hold by hand, which ends by time.
 * @property {string | null} procStart  The start time of that pid (ps), so that a reused pid is not taken for the holder.
 * @property {string} startedAt  When the entry took its state (ISO).
 * @property {string | null} expiresAt  When a hold by hand ends (ISO).
 * @property {string | null} root  The worktree or the main tree of the run.
 * @property {string | null} log  The log of the run.
 * @property {string | null} label
 *
 * @typedef {object} Procs What the slots need to know about processes. A test replaces it.
 * @property {(pid: number, start: string | null) => boolean} isAlive
 * @property {(pid: number) => string | null} startOf
 *
 * @typedef {object} Owner Who asks for a slot.
 * @property {number} [pid]  The process that holds the slot (default: this process).
 * @property {string | null} [root]
 * @property {string | null} [log]
 * @property {string | null} [label]
 * @property {number} [holdMs]  A hold by hand: it has no process and ends after this time.
 *
 * @typedef {object} TakenSlot A slot that a run holds.
 * @property {true} ok
 * @property {string} id
 * @property {Entry} entry
 * @property {Entry[]} freed  The stale holders that were freed on the way.
 * @property {string | null} overridden  What the rule said, when the slot was taken with wait: false although the rule said wait.
 * @property {number} waitedMs  How long the run waited. 0 for a run that found a free slot.
 * @property {() => void} release  Frees the slot. It can be called more than once.
 *
 * @typedef {object} RefusedTry A try that the rule refused. The run has a waiting file now.
 * @property {false} ok
 * @property {string} id
 * @property {Entry[]} freed
 * @property {string} reason
 * @property {Entry[]} blockers
 * @property {string} message  The text of a WAIT line.
 *
 * @typedef {object} TakeOptions
 * @property {string} dir  The folder of the slots.
 * @property {"db" | "garden"} kind
 * @property {Owner} [owner]
 * @property {boolean} [wait]  false takes the slot at once, also when the rule says wait. Default: true.
 * @property {(text: string, attempt: object) => void} [onWait]  Called with the text of a WAIT line, at most once a minute.
 * @property {number} [pollMs]
 * @property {() => number} [now]
 * @property {(ms: number, signal?: AbortSignal) => Promise<void>} [sleep]  For takeSlot.
 * @property {(ms: number) => void} [sleepSync]  For takeSlotSync.
 * @property {AbortSignal} [signal]  For takeSlot: aborts the wait.
 * @property {Procs} [procs]
 * @property {string} [id]
 * @property {number} [lockWaitMs]
 */

// ---------------------------------------------------------------------------------------------------------------------
// Where the slots are, and who is alive

/**
 * The folder of the slots. A fixed place that does not depend on TMPDIR, because every worktree and session must see one folder.
 * @param {Record<string, string | undefined>} [env]
 */
export function slotsDir(env = process.env) {
  const own = String(env[ENV_DIR] ?? "").trim();
  if (own) return path.resolve(own);
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join("/tmp", `orkus-test-slots-${uid}`);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw new Error(`${dir} is not a folder (a link is not accepted)`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
}

/** The start time of a process as ps says it, in UTC so that every caller reads the same text. null when ps has no answer. */
export function processStart(pid) {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
  });
  const text = String(result.stdout ?? "").trim();
  return result.status === 0 && text !== "" ? text : null;
}

/**
 * True when a process with this pid exists and, when `start` is given, it is the process that started at that time. A pid that
 * another process has taken over is not the holder. When ps gives no answer, the holder stays: that is the safe side for a limit.
 * @param {number} pid
 * @param {string | null} [start]
 */
export function isProcessAlive(pid, start = null) {
  // A pid is a positive 32 bit integer: pid 0 and a negative pid name a group of processes
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: the process exists and belongs to another user
    if (error.code !== "EPERM") return false;
  }
  if (!start) return true;
  const now = processStart(pid);
  return now === null || now === start;
}

// The start time of this process does not change: ask ps once
let ownStart;
const startOfProcess = (pid) => {
  if (pid !== process.pid) return processStart(pid);
  ownStart ??= processStart(pid);
  return ownStart;
};

/** @type {Procs} */
export const realProcesses = { isAlive: isProcessAlive, startOf: startOfProcess };

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
/** Sleeps and blocks the process: for a script that runs its steps one after the other (garden-cycle). */
export function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

const iso = (ms) => new Date(ms).toISOString();

/** A new id: the time, the pid and 6 random hexadecimal characters. It is in the name of the file, so it is unique. */
export function newId(ms = Date.now(), pid = process.pid) {
  return `${iso(ms).replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${pid}-${randomBytes(3).toString("hex")}`;
}

const fileName = (entry) => `${entry.kind}-${entry.id}.json`;
const isHold = (entry) => entry.state === "hold";
const isWait = (entry) => entry.state === "wait";

function unlinkQuietly(file) {
  try {
    unlinkSync(file);
  } catch {
    // Gone already
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The rule

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** One holder in words, for a WAIT line and for the list. */
export function describeHolder(entry) {
  const parts = [`${isWait(entry) ? "waiting " : ""}${entry.kind}`, entry.expiresAt ? `hold until ${entry.expiresAt}` : `pid ${entry.pid}`, `since ${entry.startedAt}`];
  if (entry.root) parts.push(`in ${entry.root}`);
  if (entry.log) parts.push(`log ${entry.log}`);
  if (entry.label) parts.push(`(${entry.label})`);
  return parts.join(" ");
}

const byStart = (a, b) => (a.startedAt === b.startedAt ? (a.id < b.id ? -1 : 1) : a.startedAt < b.startedAt ? -1 : 1);

function blocked(reason, entries) {
  const holders = [...entries].sort(byStart).map(describeHolder);
  return { ok: false, reason, blockers: entries, message: `${reason}. Holders: ${holders.join("; ")}` };
}

/**
 * The rule, as a pure function. `holds` are the live holders and `waits` the live runs that wait. Returns { ok: true } or
 * { ok: false, reason, blockers, message }. The message is what a WAIT line says.
 * @param {"db" | "garden"} kind
 * @param {Entry[]} holds
 * @param {Entry[]} [waits]
 * @returns {{ ok: true } | { ok: false, reason: string, blockers: Entry[], message: string }}
 */
export function decide(kind, holds, waits = []) {
  const db = holds.filter((entry) => entry.kind === "db");
  const garden = holds.filter((entry) => entry.kind === "garden");
  if (kind === "garden") {
    if (db.length >= MAX_DB_SUITES) {
      return blocked(`${plural(db.length, "db suite")} run. A Garden run waits until at most ${MAX_DB_SUITES_WITH_GARDEN} is left`, db);
    }
    return { ok: true };
  }
  if (db.length >= MAX_DB_SUITES) {
    return blocked(`${plural(db.length, "db suite")} run, and at most ${MAX_DB_SUITES} run at once`, db);
  }
  if (garden.length > 0 && db.length >= MAX_DB_SUITES_WITH_GARDEN) {
    return blocked(`a Garden run is active, so at most ${MAX_DB_SUITES_WITH_GARDEN} db suite runs (${db.length} runs now)`, [...garden, ...db]);
  }
  const queued = waits.filter((entry) => entry.kind === "garden");
  if (queued.length > 0) return blocked("a Garden run waits for its turn, and a db suite lets it go first", queued);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// The files

function parseEntry(text) {
  try {
    const entry = JSON.parse(text);
    const good = entry && typeof entry === "object" && typeof entry.id === "string" && (entry.kind === "db" || entry.kind === "garden") && (entry.state === "hold" || entry.state === "wait");
    return good ? entry : null;
  } catch {
    return null;
  }
}

/** True when the holder is still there: its process, or its time. */
export function isHolderAlive(entry, { now, procs = realProcesses }) {
  if (entry.expiresAt) {
    const end = Date.parse(entry.expiresAt);
    return Number.isFinite(end) && now < end;
  }
  return Number.isInteger(entry.pid) && procs.isAlive(entry.pid, entry.procStart ?? null);
}

function ageOf(file, now) {
  try {
    return now - statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Reads every slot file and frees the stale ones. Returns { live, freed }. Removing a stale file is safe without the lock: the name
 * holds the id, so only that one holder is removed, and a holder that is gone does not come back.
 * @param {{ dir: string, now: number, procs?: Procs }} options
 * @returns {{ live: Entry[], freed: Entry[] }}
 */
export function sweep({ dir, now, procs = realProcesses }) {
  const live = [];
  const freed = [];
  let names = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    if (name.endsWith(".tmp")) {
      // A run that died between the write and the rename
      if (ageOf(file, now) > TMP_STALE_MS) unlinkQuietly(file);
      continue;
    }
    if (!ENTRY_FILE.test(name)) continue;
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const entry = parseEntry(text);
    if (entry === null) {
      unlinkQuietly(file);
      freed.push({ id: name, kind: name.startsWith("db-") ? "db" : "garden", state: "hold", pid: null, procStart: null, startedAt: "unknown", expiresAt: null, root: null, log: null, label: "a file that cannot be read" });
    } else if (isHolderAlive(entry, { now, procs })) {
      live.push(entry);
    } else {
      unlinkQuietly(file);
      freed.push(entry);
    }
  }
  live.sort(byStart);
  return { live, freed };
}

function writeEntry(dir, entry) {
  const file = path.join(dir, fileName(entry));
  const tmp = `${file}.${process.pid}.${randomBytes(2).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function makeEntry({ id, kind, state, owner, now, procs }) {
  // A hold by hand has no process: its time ends it. A run that waits is always a process.
  const timed = state === "hold" && Number(owner.holdMs) > 0;
  const pid = timed ? null : Number.isInteger(owner.pid) ? owner.pid : process.pid;
  return {
    id,
    kind,
    state,
    pid,
    procStart: pid === null ? null : procs.startOf(pid),
    startedAt: iso(now),
    expiresAt: timed ? iso(now + owner.holdMs) : null,
    root: owner.root ?? null,
    log: owner.log ?? null,
    label: owner.label ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The lock: only one run at a time looks at the slots and writes its own

function breakStaleLock(file) {
  let before;
  try {
    before = statSync(file);
  } catch {
    // Gone: the caller tries again at once
    return;
  }
  let holder = null;
  try {
    holder = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // Being written, or garbage: only its age decides
  }
  const processGone = holder !== null && typeof holder === "object" && Number.isInteger(holder.pid) && !isProcessAlive(holder.pid);
  if (!processGone && Date.now() - before.mtimeMs <= LOCK_STALE_MS) return;
  // Look again, and remove only the file that was judged stale: never the new lock of another run
  try {
    const after = statSync(file);
    if (after.ino === before.ino && after.mtimeMs === before.mtimeMs) unlinkSync(file);
  } catch {
    // Gone
  }
}

function takeLock(dir, lockWaitMs) {
  const file = path.join(dir, LOCK_FILE);
  const token = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    let fd = null;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (fd !== null) {
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, token }));
      } catch (error) {
        // A lock with no content would hold every other run for 30 seconds
        closeSync(fd);
        unlinkQuietly(file);
        throw error;
      }
      closeSync(fd);
      return { file, token };
    }
    breakStaleLock(file);
    if (Date.now() > deadline) throw new Error(`cannot take the lock ${file} in ${lockWaitMs} ms: another run holds it`);
    sleepSync(1 + Math.floor(Math.random() * 5));
  }
}

/** Removes the lock, but only when it is still this run's own. */
function unlock(lock) {
  try {
    if (JSON.parse(readFileSync(lock.file, "utf8")).token === lock.token) unlinkSync(lock.file);
  } catch {
    // The lock was broken as stale: it is not ours any more
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Taking a slot

/**
 * One try. Under the lock: it frees the stale holders, applies the rule and, when the rule allows it, writes the holder file.
 * Returns { ok: true, id, entry, freed, overridden, release } or { ok: false, id, freed, reason, blockers, message }. When the rule
 * says wait, the run writes a "waiting" file (once), so that a Garden run that waits goes first. `force` takes the slot anyway:
 * `overridden` then holds the message that would have made it wait.
 * @param {{ dir: string, kind: "db" | "garden", owner?: Owner, id?: string, now?: number, procs?: Procs, force?: boolean, lockWaitMs?: number }} options
 * @returns {Omit<TakenSlot, "waitedMs"> | RefusedTry}
 */
export function tryTake({ dir, kind, owner = {}, id = newId(), now = Date.now(), procs = realProcesses, force = false, lockWaitMs = LOCK_WAIT_MS }) {
  ensureDir(dir);
  const lock = takeLock(dir, lockWaitMs);
  try {
    const { live, freed } = sweep({ dir, now, procs });
    const mine = live.find((entry) => entry.id === id);
    const others = live.filter((entry) => entry.id !== id);
    const verdict = decide(kind, others.filter(isHold), others.filter(isWait));
    if (!verdict.ok && !force) {
      if (!mine) writeEntry(dir, makeEntry({ id, kind, state: "wait", owner, now, procs }));
      return { ...verdict, ok: false, id, freed };
    }
    const entry = makeEntry({ id, kind, state: "hold", owner, now, procs });
    writeEntry(dir, entry);
    return { ok: true, id, entry, freed, overridden: verdict.ok ? null : verdict.message, release: () => unlinkQuietly(path.join(dir, fileName(entry))) };
  } finally {
    unlock(lock);
  }
}

/** Removes the "waiting" file of a run that gives up. */
function dropWaiting({ dir, kind }, id) {
  unlinkQuietly(path.join(dir, fileName({ kind, id })));
}

function settle(options) {
  return {
    ...options,
    owner: options.owner ?? {},
    now: options.now ?? Date.now,
    pollMs: options.pollMs ?? POLL_MS,
    sleep: options.sleep ?? ((ms, signal) => sleepPromise(ms, undefined, { signal })),
    sleepSync: options.sleepSync ?? sleepSync,
  };
}

/** One look at the slots, and the WAIT line when it is due. Returns the taken slot, or null when the run must wait. */
function look(settled, state) {
  const now = settled.now();
  const taken = tryTake({ dir: settled.dir, kind: settled.kind, owner: settled.owner, id: state.id, now, procs: settled.procs, force: settled.wait === false, lockWaitMs: settled.lockWaitMs });
  // The time of the first look is not a wait: waitedMs is 0 for a run that found a free slot
  if (taken.ok) return { ...taken, waitedMs: state.waited ? Math.max(0, settled.now() - state.startedAt) : 0 };
  state.waited = true;
  if (state.lastLineAt === null || now - state.lastLineAt >= WAIT_LINE_MS) {
    state.lastLineAt = now;
    settled.onWait?.(taken.message, taken);
  }
  return null;
}

/**
 * Takes a slot and waits for it (async: for a script that has a log and signal handlers). Returns the taken slot
 * { ok: true, id, entry, waitedMs, freed, overridden, release }, or { ok: false, cancelled: true, id } when the signal in the
 * options aborted the wait. It throws when the folder or the lock cannot be used; the waiting file is removed first.
 * @param {TakeOptions} options
 * @returns {Promise<TakenSlot | { ok: false, cancelled: true, id: string }>}
 */
export async function takeSlot(options) {
  const settled = settle(options);
  const state = { id: options.id ?? newId(settled.now()), startedAt: settled.now(), lastLineAt: null, waited: false };
  const cancel = () => {
    dropWaiting(settled, state.id);
    return { ok: false, cancelled: true, id: state.id };
  };
  try {
    for (;;) {
      if (settled.signal?.aborted) return cancel();
      const taken = look(settled, state);
      if (taken) return taken;
      try {
        await settled.sleep(settled.pollMs, settled.signal);
      } catch (error) {
        if (error?.name === "AbortError") return cancel();
        throw error;
      }
    }
  } catch (error) {
    dropWaiting(settled, state.id);
    throw error;
  }
}

/**
 * The same, for a script that runs its steps one after the other and has no event loop to wait on (garden-cycle): it blocks. It
 * returns the taken slot, or throws when the folder or the lock cannot be used.
 * @param {TakeOptions} options
 * @returns {TakenSlot}
 */
export function takeSlotSync(options) {
  const settled = settle(options);
  const state = { id: options.id ?? newId(settled.now()), startedAt: settled.now(), lastLineAt: null, waited: false };
  try {
    for (;;) {
      const taken = look(settled, state);
      if (taken) return taken;
      settled.sleepSync(settled.pollMs);
    }
  } catch (error) {
    dropWaiting(settled, state.id);
    throw error;
  }
}

/**
 * Frees the slot when the process ends, also after process.exit() and an uncaught error. A signal is not an exit: a script that wants
 * to free its slot on a signal handles the signal itself. Returns a function that removes this handler.
 * @param {{ release: () => void }} taken
 * @param {{ on: Function, off: Function }} [proc]
 */
export function releaseWhenProcessEnds(taken, proc = process) {
  const onExit = () => taken.release();
  proc.on("exit", onExit);
  return () => proc.off("exit", onExit);
}

// ---------------------------------------------------------------------------------------------------------------------
// Looking at the slots and freeing a hold

/**
 * What the slots hold now, and what a new db suite and a new Garden run would do. It frees the stale holders on the way.
 * @param {{ dir: string, now?: number, procs?: Procs }} options
 */
export function snapshot({ dir, now = Date.now(), procs = realProcesses }) {
  ensureDir(dir);
  const { live, freed } = sweep({ dir, now, procs });
  const holds = live.filter(isHold);
  const waits = live.filter(isWait);
  return {
    dir,
    holds,
    waits,
    freed,
    db: holds.filter((entry) => entry.kind === "db").length,
    garden: holds.some((entry) => entry.kind === "garden"),
    dbVerdict: decide("db", holds, waits),
    gardenVerdict: decide("garden", holds, waits),
  };
}

/**
 * Frees holders. With no id: every hold by hand (a Garden hold that has no process). With an id: that one entry, of any kind and
 * state. Returns the entries that were removed.
 * @param {{ dir: string, id?: string | null }} options
 * @returns {Entry[]}
 */
export function releaseHolds({ dir, id = null }) {
  const removed = [];
  let names = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const name of names) {
    if (!ENTRY_FILE.test(name)) continue;
    const file = path.join(dir, name);
    let entry = null;
    try {
      entry = parseEntry(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (entry === null) continue;
    const wanted = id === null ? entry.kind === "garden" && isHold(entry) && entry.pid === null && Boolean(entry.expiresAt) : entry.id === id;
    if (!wanted) continue;
    unlinkQuietly(file);
    removed.push(entry);
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line

/**
 * The options of a command line: { action: "list" | "hold" | "release", json, minutes, label, wait, id }, or { help: true }, or
 * { error }.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = { action: null, json: false, minutes: null, label: null, wait: true, id: null };
  let sawWaitFlag = false;
  const ONE = "use one of --list, --hold-garden and --release";
  const choose = (action) => {
    if (options.action !== null && options.action !== action) return false;
    options.action = action;
    return true;
  };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    let inline = null;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (equals > 0) {
      inline = arg.slice(equals + 1);
      arg = arg.slice(0, equals);
    }
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--list" || arg === "--json" || arg === "--wait-for-slots" || arg === "--no-wait-for-slots") {
      if (inline !== null) return { error: `${arg} takes no value` };
      if (arg === "--list" && !choose("list")) return { error: ONE };
      if (arg === "--json") options.json = true;
      if (arg === "--wait-for-slots" || arg === "--no-wait-for-slots") {
        options.wait = arg === "--wait-for-slots";
        sawWaitFlag = true;
      }
      continue;
    }
    if (arg === "--hold-garden" || arg === "--label") {
      const value = inline ?? argv[(i += 1)];
      if (value === undefined || value === "" || (inline === null && value.startsWith("-"))) return { error: `${arg} needs a value` };
      if (arg === "--label") {
        options.label = value;
        continue;
      }
      const minutes = Number(value);
      if (!(Number.isFinite(minutes) && minutes > 0 && minutes <= MAX_HOLD_MINUTES)) {
        return { error: `--hold-garden takes a number of minutes above 0 and up to ${MAX_HOLD_MINUTES}` };
      }
      if (!choose("hold")) return { error: ONE };
      options.minutes = minutes;
      continue;
    }
    if (arg === "--release") {
      if (!choose("release")) return { error: ONE };
      // The id is optional
      if (inline !== null) options.id = inline;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) options.id = argv[(i += 1)];
      if (options.id === "") return { error: "--release needs an id or nothing" };
      continue;
    }
    return { error: arg.startsWith("-") ? `unknown option ${arg}` : `unexpected argument ${arg}` };
  }
  options.action ??= "list";
  if (options.action !== "hold" && (options.label !== null || sawWaitFlag)) return { error: "--label, --wait-for-slots and --no-wait-for-slots go with --hold-garden" };
  if (options.action !== "list" && options.json) return { error: "--json goes with --list" };
  return options;
}

/** The lines of the list. */
export function formatList(state) {
  const lines = [
    `Test slots in ${state.dir}`,
    `Rule: at most ${MAX_DB_SUITES} db suites at once. While a Garden run is active, at most ${MAX_DB_SUITES_WITH_GARDEN}. A Garden run waits while ${MAX_DB_SUITES} db suites run.`,
    `Now: ${plural(state.db, "db suite")} of ${MAX_DB_SUITES}, the Garden mark: ${state.garden ? "held" : "free"}.`,
    `A new db suite ${state.dbVerdict.ok ? "starts now." : `waits: ${state.dbVerdict.reason}.`}`,
    `A new Garden run ${state.gardenVerdict.ok ? "starts now." : `waits: ${state.gardenVerdict.reason}.`}`,
  ];
  if (state.holds.length === 0) lines.push("No holder.");
  else {
    lines.push("Holders:");
    for (const entry of state.holds) lines.push(`  ${describeHolder(entry)}  [id ${entry.id}]`);
  }
  if (state.waits.length > 0) {
    lines.push("Waiting:");
    for (const entry of state.waits) lines.push(`  ${describeHolder(entry)}  [id ${entry.id}]`);
  }
  if (state.freed.length > 0) {
    lines.push(`Freed ${plural(state.freed.length, "stale holder")} (the process is gone, or the hold is over):`);
    for (const entry of state.freed) lines.push(`  ${describeHolder(entry)}`);
  }
  return lines;
}

/**
 * @typedef {object} CliDeps
 * @property {string} dir
 * @property {() => number} now
 * @property {Procs} procs
 * @property {number} [pollMs]
 * @property {(ms: number, signal?: AbortSignal) => Promise<void>} [sleep]
 * @property {string} cwd
 * @property {(line: string) => void} out
 * @property {(line: string) => void} err
 */

/** @returns {CliDeps} */
export function defaultDeps() {
  return {
    dir: slotsDir(process.env),
    now: () => Date.now(),
    procs: realProcesses,
    cwd: process.cwd(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

/**
 * Parses the command line, does what it says and returns the exit code.
 * @param {string[]} argv
 * @param {CliDeps} [deps]
 */
export async function main(argv, deps = defaultDeps()) {
  const options = parseArgs(argv);
  if (options.help) {
    deps.out(USAGE);
    return 0;
  }
  if (options.error) {
    deps.err(`${options.error}\n${USAGE}`);
    return 2;
  }
  try {
    if (options.action === "release") {
      const removed = releaseHolds({ dir: deps.dir, id: options.id });
      if (options.id !== null && removed.length === 0) {
        deps.err(`no holder has the id ${options.id}. Run the command with no option to see the ids.`);
        return 1;
      }
      if (removed.length === 0) deps.out("No hold by hand to free.");
      for (const entry of removed) deps.out(`Freed ${describeHolder(entry)} [id ${entry.id}]`);
      return 0;
    }
    if (options.action === "hold") {
      const taken = await takeSlot({
        dir: deps.dir,
        kind: "garden",
        owner: { root: deps.cwd, label: options.label ?? "hold by hand", holdMs: options.minutes * 60_000 },
        wait: options.wait,
        onWait: (text) => deps.out(`WAIT ${text}`),
        pollMs: deps.pollMs,
        now: deps.now,
        sleep: deps.sleep,
        procs: deps.procs,
      });
      if (!taken.ok) return 1;
      deps.out(`Garden mark held for ${options.minutes} minutes, until ${taken.entry.expiresAt} [id ${taken.id}].`);
      if (taken.overridden) deps.out(`Taken at once (--no-wait-for-slots), although: ${taken.overridden}`);
      deps.out("Free it early with: node scripts/github/test-slots.mjs --release");
      return 0;
    }
    const state = snapshot({ dir: deps.dir, now: deps.now(), procs: deps.procs });
    if (options.json) {
      deps.out(JSON.stringify({ dir: state.dir, db: state.db, garden: state.garden, holders: state.holds, waiting: state.waits, freed: state.freed, dbStarts: state.dbVerdict.ok, gardenStarts: state.gardenVerdict.ok }, null, 2));
    } else {
      for (const line of formatList(state)) deps.out(line);
    }
    return 0;
  } catch (error) {
    deps.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** True when node started this file as the program, also through a symlink. */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
