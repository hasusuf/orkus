#!/usr/bin/env node
// Runs the db test suite of gate 3 with a progress log and a hang watchdog.
//
// Usage: node scripts/github/run-db-gate.mjs --log <file> [--list <file>] [--hang-minutes <n>] [<db test path> ...]
// It finds the repo root from its own place, so the folder you start it in does not matter.
//
// What it runs: vitest with vitest.db.config.ts. With no path that is the whole db suite. With paths (the output of
// db-tests-by-impact.mjs) it runs only those files. A list of paths goes in a file (--list, one path per line), so no
// shell has to quote names like [invoiceId]. An empty list is an error: it never runs the whole suite by mistake.
//
// The log is cut at the start, before anything else, so an old EXIT= line is never left in it. This script is its only writer.
// It adds one line at a time:
//   RUN ...            the first line: what runs and the hang limit
//   WAIT <reason> (waited <m> min)
//                      no db slot is free. The reason names the holders. At most one line a minute. The minutes
//                      count from the start of the run, so a gate runner can apply its limit for the wait.
//   SLOT db <id> taken after waiting <m> min (<s> s)
//                      the db slot is taken. Vitest starts after this line.
//   VITEST pid <pid>   vitest has started. Its global setup names the Postgres container of this run
//                      orkus-db-tests-<pid>-<time> (lib/test-support/db-test/global-setup.ts), so a gate runner calls only
//                      that container a leftover of its own run, and never the live container of another run.
//   TIME waited <w> min, ran <r> min
//                      at a fixed interval (a minute) from the start to the end, so a gate runner measures its
//                      60 minute limits from the log, with no count of its polls. A TIME line is no output for the watchdog.
//   STALE ...          the slot of a run that is gone was freed
//   START <file>       a test file starts (db-gate-reporter.mjs, before the file loads)
//   END <file> <state> <ms>ms
//   ...                everything else that vitest prints
//   WATCHDOG ...       the watchdog stopped a worker
//   HUNG <file>        the file that started and did not end
//   SIGNAL <name> ...  the script got a signal and stopped
//   KILL vitest pid <pid> did not stop in <s> s, SIGKILL sent
//                      vitest did not close within STOP_GRACE_MS (30 s) of the first signal
//   CLEANUP removed <name>[, <name>]
//   CLEANUP no container of this run left
//   CLEANUP failed: <message>
//                      one line after vitest has closed: the script removes the Postgres container of its own run
//                      (orkus-db-tests-<vitest pid>-<time>) with its volume, because a stopped vitest dies without its teardown.
//                      Only the containers of that pid, never those of another run. Not written when vitest did not start, and
//                      not when TEST_PG_URL is set (no container is made then). A failure here never changes the exit code.
//   EXIT=<code> waited <w> min, ran <r> min
//                      always the last line, also after an error. A caller that polls the log waits for it. The code comes
//                      right after EXIT=. The minutes: the wait for a slot, and the run from the slot to the end.
//                      A usage error, which comes before any wait or run, writes EXIT=<code> alone.
//
// The slots (test-slots.mjs): at most 2 db suites run at once on the Mac, and at most 1 while a Garden run is active.
// The script takes a db slot before it starts vitest, and so before the Postgres container of vitest. When none is free it waits
// and writes the WAIT lines. A wait is not a hang: the watchdog starts with vitest. It frees the slot when vitest has ended, on
// every exit: a normal end, an error, and the signals SIGINT, SIGTERM and SIGHUP. A signal is sent on to vitest, and the exit code
// is 128 plus the signal number. The stop rule: vitest gets SIGKILL when it has not closed STOP_GRACE_MS after the first
// signal (a KILL line). A second signal sends SIGKILL at once. In both cases the script removes the container of its own run before
// it frees the slot and writes EXIT (a CLEANUP line), then exits. The cleanup removes, waits up to LATE_WAIT_MS (15 s) until no docker
// run of this vitest is alive, then removes once more, so a container that docker starts late is caught. Remaining limit: a
// container created later than that wait stays. A slot whose process is gone is stale: the next
// caller frees it, so a run that was killed with SIGKILL never blocks the Mac. To see who holds a slot:
// node scripts/github/test-slots.mjs
//
// The watchdog: when no line reached the log for --hang-minutes (15 by default), it sends SIGTERM to the vitest fork worker,
// and only to the worker. Vitest itself must run on: it reports the dead worker, runs the other files, prints its summary
// and removes its Postgres container. The watchdog writes HUNG <file> and goes on waiting. After a hang the exit code is
// never 0.
//
// Exit code: the one of vitest (1 when vitest says 0 after a hang), 2 for a usage error or a bad list, 128 plus the number of a
// signal when the script was stopped by one.

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realDocker, removeRunContainersLate } from "./db-test-containers.mjs";
import { projectRoot } from "./project-root.mjs";
import { describeHolder, releaseWhenProcessEnds, slotsDir, takeSlot } from "./test-slots.mjs";

export const USAGE = "Usage: node scripts/github/run-db-gate.mjs --log <file> [--list <file>] [--hang-minutes <n>] [<db test path> ...]";
export const DEFAULT_HANG_MINUTES = 15;
/** How long vitest has to close after the first signal, before it gets SIGKILL. */
export const STOP_GRACE_MS = 30_000;
/** What HUNG names when no test file is open: the hang is in the setup, between two files or in the teardown. */
export const NO_FILE = "outside a test file (setup, between two files or teardown)";

// How often the watchdog looks at the clock
const CHECK_MS = 5_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));
// The tree that the db suite runs in: the project of the current directory (a worktree gives the worktree)
const ROOT = projectRoot();
const REPORTER = path.join(HERE, "db-gate-reporter.mjs");

// A repo path that vitest takes as a file filter. It never starts with a dash, so it is never read as an option.
const DB_TEST_PATH = /^[^\s-]\S*\.db\.test\.ts$/;

/** The lines of the log. The reporter writes START and END, this script writes the others. */
export const startLine = (file) => `START ${file}`;
export const endLine = (file, state, ms) => `END ${file} ${state} ${ms}ms`;
export const hungLine = (file) => `HUNG ${file ?? NO_FILE}`;
/** Whole minutes, and whole seconds, of a time in ms, for the WAIT, SLOT and EXIT lines. */
const minutesOf = (ms) => Math.max(0, Math.floor(ms / 60_000));
const secondsOf = (ms) => Math.max(0, Math.round(ms / 1000));
export const exitLine = (code, waitedMs, ranMs) => (waitedMs === undefined ? `EXIT=${code}` : `EXIT=${code} waited ${minutesOf(waitedMs)} min, ran ${minutesOf(ranMs ?? 0)} min`);
export const waitLine = (text, waitedMs = 0) => `WAIT ${text} (waited ${minutesOf(waitedMs)} min)`;
export const slotLine = (id, waitedMs) => `SLOT db ${id} taken after waiting ${minutesOf(waitedMs)} min (${secondsOf(waitedMs)} s)`;
/** How often a run writes its TIME line. */
export const TIME_EVERY_MS = 60_000;
export const timeLine = (waitedMs, ranMs) => `TIME waited ${minutesOf(waitedMs)} min, ran ${minutesOf(ranMs)} min`;
export const staleLine = (entry) => `STALE freed the slot of a run that is gone: ${describeHolder(entry)}`;
export const signalLine = (name) => `SIGNAL ${name} received, stopping`;
/** The lines of the stop rule. None of them starts with EXIT=, START or END. */
export const killLine = (pid, graceMs) => `KILL vitest pid ${pid} did not stop in ${secondsOf(graceMs)} s, SIGKILL sent`;
export const cleanupLine = ({ removed, error }) => (error ? `CLEANUP failed: ${error}` : removed.length > 0 ? `CLEANUP removed ${removed.join(", ")}` : "CLEANUP no container of this run left");
export const vitestLine = (pid) => `VITEST pid ${pid}: the test database container of this run is orkus-db-tests-${pid}-<time>`;

/** The first bad path of a list, as an error text, or null when every path is a db test path. */
function badPath(paths) {
  const bad = paths.find((file) => !DB_TEST_PATH.test(file));
  return bad === undefined ? null : `not a db test path: ${bad}`;
}

/** The paths of a list file: one per line, blank lines left out. { paths } or { error }. */
export function parseList(text) {
  const paths = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  const error = badPath(paths);
  return error ? { error } : { paths };
}

/**
 * The options of a command line: { log, list, hangMinutes, paths }, or { help: true }, or { error }. A path on the command
 * line must be a db test path.
 */
export function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  const options = { log: null, list: null, hangMinutes: DEFAULT_HANG_MINUTES, paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--log" || arg === "--list" || arg === "--hang-minutes") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("-")) return { error: `${arg} needs a value` };
      if (arg === "--log") options.log = value;
      else if (arg === "--list") options.list = value;
      else {
        const minutes = Number(value);
        if (!(Number.isFinite(minutes) && minutes > 0)) return { error: "--hang-minutes must be a number above 0" };
        options.hangMinutes = minutes;
      }
    } else if (arg.startsWith("-")) {
      return { error: `unknown option ${arg}` };
    } else {
      options.paths.push(arg);
    }
  }
  if (!options.log) return { error: "--log is required" };
  const error = badPath(options.paths);
  return error ? { error } : options;
}

/** The file that started and did not end, from the text of the log. null when none is open. One file runs at a time. */
export function openFile(text) {
  let open = null;
  for (const line of text.split("\n")) {
    const match = /^(START|END) (\S+)/.exec(line);
    if (!match) continue;
    // A new START replaces an older open file: vitest may not report the end of a file whose worker died
    if (match[1] === "START") open = match[2];
    else if (match[2] === open) open = null;
  }
  return open;
}

/** The watchdog rule: the log is silent, and so the run is hung, when no line reached it for thresholdMs. */
export function isHung({ now, lastGrowthAt, thresholdMs }) {
  return now - lastGrowthAt >= thresholdMs;
}

/** The exit code of the run. After a hang it is never 0. A signal gives 128 plus its number, as a shell does. */
export function exitCodeOf({ code, signal, hungCount }) {
  if (typeof code === "number") return code === 0 && hungCount > 0 ? 1 : code;
  const number = signal ? os.constants.signals[signal] : undefined;
  return number ? 128 + number : 1;
}

/** The rows { pid, ppid, command } of the output of ps -A -o pid=,ppid=,command= */
export function parseProcessList(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
  }
  return rows;
}

/** The pids of the fork workers of a vitest process: its own children that run vitest's workers/forks.js. */
export function forkWorkers(rows, vitestPid) {
  return rows.filter((row) => row.ppid === vitestPid && /[\\/]workers[\\/]forks\.js/.test(row.command)).map((row) => row.pid);
}

/** SIGTERM to the fork workers of vitest, and to nothing else. Returns their pids. */
function stopWorkers(vitestPid) {
  let pids = [];
  try {
    const listing = execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    pids = forkWorkers(parseProcessList(listing), vitestPid);
  } catch {
    return [];
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // The worker is gone already
    }
  }
  return pids;
}

/** The value after --log in a command line that did not parse, or null. */
function logOf(argv) {
  const value = argv[argv.indexOf("--log") + 1];
  return argv.includes("--log") && value && !value.startsWith("-") ? value : null;
}

/** An error before the run starts: say it in the log (cut) and on stderr, so that a caller that polls the log stops waiting. */
function fail(log, message, code) {
  console.error(message);
  if (log) {
    try {
      mkdirSync(path.dirname(path.resolve(log)), { recursive: true });
      writeFileSync(log, `ERROR ${message}\n${exitLine(code)}\n`);
    } catch {
      // The log cannot be written: stderr is all there is
    }
  }
  return code;
}

/** Starts vitest with the db config. The pipes are read by run(). A test passes a fake spawn. */
export function launchVitest(paths, spawnFn = spawn) {
  const vitest = path.join(path.dirname(createRequire(path.join(ROOT, "package.json")).resolve("vitest/package.json")), "vitest.mjs");
  return spawnFn(process.execPath, [vitest, "run", "--config", "vitest.db.config.ts", "--reporter=default", `--reporter=${REPORTER}`, ...paths], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * What run() needs from the outside. A test replaces it with fakes (no vitest, no Docker, no real signal).
 * @typedef {object} Deps
 * @property {object} slots  Options for takeSlot (test-slots.mjs): the folder, and in a test the clock and the sleep.
 * @property {(paths: string[]) => import("node:child_process").ChildProcess} launch  Starts vitest.
 * @property {{ on: Function, off: Function }} signals  Where the signals and the exit event come from (the process).
 * @property {(code: number) => void} exit  Ends the process at once (the second signal).
 * @property {number} [timeEveryMs]  How often the TIME line is written (TIME_EVERY_MS). A test makes it short.
 * @property {number} [checkMs]  How often the watchdog looks at the clock (CHECK_MS). A test makes it short.
 * @property {(args: string[]) => string} [docker]  Runs docker, in sync (realDocker). A test passes a fake.
 * @property {(pid: number) => boolean} [runAlive]  True while a docker run of this vitest pid is alive (realRunAlive). A test passes a fake.
 * @property {number} [lateWaitMs]  How long the cleanup waits for that docker run (LATE_WAIT_MS). A test makes it short.
 * @property {(ms: number) => void} [sleep]  The sync sleep of that wait. A test passes a fake.
 * @property {() => number} [now]  The clock of that wait (performance.now). A test passes a fake.
 * @property {number} [stopGraceMs]  How long vitest has to close after the first signal (STOP_GRACE_MS). A test makes it short.
 */

/** @returns {Deps} */
export function defaultDeps() {
  return { slots: { dir: slotsDir(process.env) }, launch: launchVitest, signals: process, exit: (code) => process.exit(code), timeEveryMs: TIME_EVERY_MS, checkMs: CHECK_MS, docker: realDocker, stopGraceMs: STOP_GRACE_MS };
}

/** @param {{ log: string, paths: string[], hangMinutes: number }} options @param {Deps} deps */
async function run({ log, paths, hangMinutes }, deps) {
  mkdirSync(path.dirname(path.resolve(log)), { recursive: true });
  // The log is cut here, before the wait for a slot: while this run waits, the log is its own, and an old EXIT= line is gone
  const fd = openSync(log, "w");
  // A monotonic clock that does not run while the machine sleeps, so a closed lid is no hang
  let lastGrowthAt = performance.now();
  // The minutes of the WAIT, SLOT and EXIT lines: the wait counts from the start, the run from the slot
  const startedAt = performance.now();
  let slotAt = null;
  const times = () => {
    const end = performance.now();
    return [(slotAt ?? end) - startedAt, slotAt === null ? 0 : end - slotAt];
  };
  const write = (line) => {
    writeSync(fd, `${line}\n`);
    lastGrowthAt = performance.now();
  };
  write(`RUN ${paths.length > 0 ? `${paths.length} listed db test files` : "all db test files"}, hang limit ${hangMinutes} min, ${new Date().toISOString()}`);
  // The TIME line: written without a move of lastGrowthAt, so the watchdog still sees a silent vitest
  const quiet = (line) => writeSync(fd, `${line}\n`);
  const clock = setInterval(() => quiet(timeLine(...times())), deps.timeEveryMs ?? TIME_EVERY_MS);

  let hungCount = 0;
  let timer = null;
  let code = 1;
  let signal = null;
  let slot = null;
  let child = null;
  let stopped = null;
  let closed = false;
  let cleaned = false;
  let graceTimer = null;
  const abort = new AbortController();
  // a stopped vitest dies without its teardown, so the container of this run (and only this run) is removed here.
  // It runs once, after vitest is gone, and it never throws: a failure is a line in the log and does not change the exit code.
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (!child || !Number.isInteger(child.pid) || process.env.TEST_PG_URL) return;
    write(cleanupLine(removeRunContainersLate(child.pid, { docker: deps.docker ?? realDocker, ...(deps.runAlive ? { runAlive: deps.runAlive } : {}), ...(deps.lateWaitMs !== undefined ? { maxWaitMs: deps.lateWaitMs } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.now ? { now: deps.now } : {}) })));
  };
  const onSignal = (name) => {
    if (stopped !== null) {
      // The second signal: do not wait for vitest any more. SIGKILL, then the cleanup of its container
      if (graceTimer) clearTimeout(graceTimer);
      child?.kill("SIGKILL");
      cleanup();
      if (slot?.ok) slot.release();
      clearInterval(clock);
      write(exitLine(128 + os.constants.signals[name], ...times()));
      deps.exit(128 + os.constants.signals[name]);
      return;
    }
    stopped = name;
    write(signalLine(name));
    // A wait for a slot ends, and vitest gets the signal too, so that it stops and its load goes
    abort.abort();
    if (!child) return;
    child.kill(name);
    // Vitest has the grace time to run its teardown. After it, SIGKILL
    const stopGraceMs = deps.stopGraceMs ?? STOP_GRACE_MS;
    graceTimer = setTimeout(() => {
      if (closed) return;
      write(killLine(child.pid, stopGraceMs));
      child.kill("SIGKILL");
    }, stopGraceMs);
  };
  const handlers = STOP_SIGNALS.map((name) => [name, () => onSignal(name)]);
  for (const [name, handler] of handlers) deps.signals.on(name, handler);
  let forgetExit = () => {};
  try {
    try {
      slot = await takeSlot({
        ...deps.slots,
        kind: "db",
        owner: { pid: process.pid, root: ROOT, log: path.resolve(log), label: paths.length > 0 ? `db suite, ${paths.length} listed files` : "db suite, all files" },
        onWait: (text) => write(waitLine(text, performance.now() - startedAt)),
        signal: abort.signal,
      });
    } catch (error) {
      throw new Error(`test slots: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (slot.ok) {
      forgetExit = releaseWhenProcessEnds(slot, deps.signals);
      for (const entry of slot.freed) write(staleLine(entry));
      write(slotLine(slot.id, slot.waitedMs));
      slotAt = performance.now();
    }
    // A signal during the wait: there is no vitest to start
    if (slot.ok && stopped === null) {
      child = deps.launch(paths);
      if (Number.isInteger(child.pid)) write(vitestLine(child.pid));
      const drained = [child.stdout, child.stderr].map((stream) => {
        const lines = createInterface({ input: stream });
        lines.on("line", write);
        return once(lines, "close");
      });
      timer = setInterval(() => {
        if (!isHung({ now: performance.now(), lastGrowthAt, thresholdMs: hangMinutes * 60_000 })) return;
        const file = openFile(readFileSync(log, "utf8"));
        // With no open file there is no worker to stop. Vitest itself is never stopped: it would leave its Postgres container.
        const workers = file ? stopWorkers(child.pid) : [];
        hungCount += 1;
        write(`WATCHDOG no line for ${hangMinutes} min. ${workers.length > 0 ? `SIGTERM sent to the worker (pid ${workers.join(", ")}).` : "No worker was stopped."}`);
        write(hungLine(file));
      }, deps.checkMs ?? CHECK_MS);
      [code, signal] = await once(child, "close");
      closed = true;
      await Promise.all(drained);
    }
  } catch (error) {
    write(`ERROR ${error instanceof Error ? error.message : String(error)}`);
    code = 1;
    signal = null;
  } finally {
    if (timer) clearInterval(timer);
    if (graceTimer) clearTimeout(graceTimer);
    clearInterval(clock);
    for (const [name, handler] of handlers) deps.signals.off(name, handler);
    // Vitest is gone: remove the container of this run, then free the slot, then EXIT. A caller that sees EXIT=
    // may start the next run at once
    cleanup();
    if (slot?.ok) slot.release();
    forgetExit();
  }
  const exit = stopped !== null ? 128 + os.constants.signals[stopped] : exitCodeOf({ code, signal, hungCount });
  write(exitLine(exit, ...times()));
  closeSync(fd);
  return exit;
}

/** @param {string[]} argv @param {Deps} [deps] */
export async function main(argv, deps = defaultDeps()) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  // A usage error goes into the log too when --log is there, so that a caller that polls the log stops waiting
  if (options.error) return fail(logOf(argv), `${options.error}\n${USAGE}`, 2);
  let paths = options.paths;
  if (options.list) {
    let listed;
    try {
      listed = parseList(readFileSync(options.list, "utf8"));
    } catch (error) {
      return fail(options.log, `cannot read the list ${options.list}: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    if (listed.error) return fail(options.log, `the list ${options.list}: ${listed.error}`, 2);
    if (listed.paths.length === 0) return fail(options.log, `the list ${options.list} holds no db test path`, 2);
    paths = [...paths, ...listed.paths];
  }
  try {
    return await run({ log: options.log, paths, hangMinutes: options.hangMinutes }, deps);
  } catch (error) {
    return fail(options.log, error instanceof Error ? error.message : String(error), 1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) {
  process.exitCode = await main(process.argv.slice(2));
}
