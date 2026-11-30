#!/usr/bin/env node
// The nightly health check. It runs the unit suite 3 times and the full db suite once on origin/main
// and on every origin/milestone/* head, sorts each failure (date dependent, flaky, broken), files or updates one GitHub issue per
// failing test and posts a short summary. It changes no code and never merges.
//
// It runs on the Mac at night, not on GitHub Actions and not in a cloud Routine.
//
// Usage: node scripts/github/nightly-health.mjs [--root <dir>] [--out <dir>] [--branches <a,b>] [--max-wait-minutes <n>]
//                                              [--max-run-minutes <n>] [--summary-issue <n>] [--dry-run]
//   --root <dir>            the main tree (default: the main tree of the current directory)
//   --out <dir>             where the logs and night.json go (default: ~/Library/Logs/orkus-nightly-health/<UTC date>)
//   --branches <a,b>        test these branches instead of main and the milestone heads, for example main,milestone/shop-m2
//   --max-wait-minutes <n>  how long to wait for a quiet Mac before it skips the night (default 120)
//   --max-run-minutes <n>   the longest run, counted from the start (default 240). It is checked before each branch and each suite.
//                           A branch or suite it skips is named in the summary.
//   --summary-issue <n>     the tracking issue that gets the summary comment (default: the open issue with the summary marker)
//   --dry-run               runs everything but writes nothing to GitHub: the planned writes are only printed
//   --check-env             prints the path and version of node, npx, git, gh, docker, lsof, ps and psql, checks node against the
//                           engines range of vite, and exits 1 when a tool is missing or node is too old. It runs nothing else.
//
// The steps:
//   1. Preflight. It waits while a Garden mark or a db test slot is held (test-slots.mjs), while the garden-cycle lock names a live
//      process, or while a build is active: a live node, npm, npx, vitest, tsc, eslint, next or playwright process whose working
//      directory is under <root>/.claude/worktrees/ (not under its own nightly worktree, not a service, not claude). It looks once a
//      minute. After --max-wait-minutes it skips the night and posts the skip summary with the reason.
//   2. Docker check (docker info, bounded). Docker down: the unit suite only, and the summary says so. It never starts Docker.
//   3. git fetch --prune origin, then the heads of origin/main and every origin/milestone/*.
//   4. For each branch: a fresh detached worktree under <root>/.claude/worktrees/nightly-<slug>-<stamp>, the setup copies of a gate
//      worktree (cp -cR, never ln -s, as in ork-build.js), the unit suite 3 times (npx --no-install vitest run --reporter=json --outputFile: it never downloads a tool),
//      the full db suite once through run-db-gate.mjs --log (so it takes a test slot), one rerun of the failed db files through
//      run-db-gate.mjs --list, and for the unit tests that failed in every run one plain rerun and one pinned rerun. The pinned
//      rerun child gets NODE_OPTIONS=--import <nightly-health-date-pin.mjs> and ORKUS_NIGHTLY_PIN_MS (the committer date of the
//      branch head, epoch ms).
//   5. nightly-health-report.mjs (NH1) sorts the failures, files the issues and posts the summary.
//   6. Cleanup on every path (a normal end, an error, SIGINT, SIGTERM, SIGHUP): every child gets SIGTERM and then SIGKILL after a
//      bound (the whole process group), only its own leftover container orkus-db-tests-<vitest pid>-* is removed with
//      docker rm -f -v (the pid is in the VITEST pid line of the db log), and every worktree is removed. A second signal exits at once.
//
// The main tree is never changed: it uses only git fetch, worktree add, worktree remove, worktree prune, rev-parse, log and for-each-ref there.
// It never commits, pushes, merges or checks out. Load is never a busy loop: it waits with timers and an end time.
//
// Exit code: 0 done (also when it found failures), 1 an error (the run stopped, or a GitHub write failed), 2 usage error, 128 plus
// the number of the signal when it was stopped by one.
//
// The Mac setup. NOTHING here installs or runs it: these are the owner's steps, as text only.
//   - First step: check the environment that launchd gives, with the PATH of the plist:
//         env -i HOME="$HOME" USER="$USER" PATH=/opt/homebrew/bin:/opt/homebrew/opt/libpq/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin node scripts/github/nightly-health.mjs --check-env
//     It prints each tool and exits 1 when a tool is missing or node is too old for vite. Every night runs the same check first and
//     skips the night, with the reason in the summary, when it fails.
//   - The LaunchAgent file is scripts/github/launchd/dev.orkus.nightly-health.plist. It starts this script at 03:17 every day, with
//     caffeinate -i and env -u NODE_OPTIONS. It has no RunAtLoad and no KeepAlive. The owner approves it when it is ready, then:
//         mkdir -p ~/Library/Logs/orkus-nightly-health
//         cp scripts/github/launchd/dev.orkus.nightly-health.plist ~/Library/LaunchAgents/
//         launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.orkus.nightly-health.plist
//     To remove it: launchctl bootout gui/$(id -u)/dev.orkus.nightly-health
//   - One command that the owner runs with sudo, so the Mac wakes before 03:17:
//         sudo pmset repeat wakeorpoweron MTWRFSU 03:10:00
//   - Docker Desktop stays open overnight. Without Docker the check runs the unit suite only.
//   - launchd runs the script of the branch that the main tree has checked out (not always main). The summary names that branch and
//     its short commit, so a night that ran an odd version of this script shows it.

import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeGh } from "./close-loop.mjs";
import { MAIN_TREE, isProcessAlive, lockFile, stripAnsi } from "./garden-cycle.mjs";
import { fileIssues, mergeRuns, parseDbLog, parseUnitJson } from "./nightly-health-report.mjs";
import { cwdsOf, isService, parsePs } from "./orphan-check.mjs";
import { slotsDir, snapshot } from "./test-slots.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export { MAIN_TREE };
export const USAGE = [
  "Usage: node scripts/github/nightly-health.mjs [--root <dir>] [--out <dir>] [--branches <a,b>] [--max-wait-minutes <n>] [--max-run-minutes <n>] [--summary-issue <n>] [--dry-run] [--check-env]",
  `  --root <dir>            the main tree (default: ${MAIN_TREE})`,
  "  --out <dir>             logs and night.json (default: ~/Library/Logs/orkus-nightly-health/<UTC date>)",
  "  --branches <a,b>        test these branches instead of main and the milestone heads",
  "  --max-wait-minutes <n>  wait for a quiet Mac up to this long, then skip the night (default 120)",
  "  --max-run-minutes <n>   the longest run from the start, then the rest is skipped and named (default 240)",
  "  --summary-issue <n>     the issue that gets the summary comment (default: the open issue with the summary marker)",
  "  --dry-run               run everything, write nothing to GitHub",
  "  --check-env             print the path and version of node, npx, git, gh, docker, lsof, ps and psql, check node against vite, exit 1 on a problem",
].join("\n");

export const DEFAULT_MAX_WAIT_MINUTES = 120;
export const DEFAULT_MAX_RUN_MINUTES = 240;
export const POLL_MS = 60_000;
export const UNIT_RUNS = 3;
export const UNIT_TIMEOUT_MS = 20 * 60_000;
export const DB_TIMEOUT_MS = 3 * 60 * 60_000;
export const SETUP_TIMEOUT_MS = 15 * 60_000;
export const STOP_WAIT_MS = 20_000;
export const KILL_WAIT_MS = 5_000;
export const GIT_TIMEOUT_MS = 120_000;
export const DOCKER_TIMEOUT_MS = 20_000;
export const BUILD_PROGRAMS = new Set(["node", "npm", "npx", "vitest", "tsc", "eslint", "next", "playwright"]);
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/**
 * @typedef {{ pid: number, wait: () => Promise<{ code: number | null, signal?: string | null, error?: string }>, kill: (signal: string) => void }} Child
 * @typedef {{ pid: number, command: string, cwd: string }} Proc
 * @typedef {{
 *   now: () => number,
 *   env: Record<string, string | undefined>,
 *   home: string,
 *   selfPid: number,
 *   pinPath: string,
 *   timer: (ms: number) => { promise: Promise<void>, cancel: () => void },
 *   exec: (argv: string[], options: { cwd?: string, timeoutMs?: number }) => { status: number | null, stdout: string, stderr: string },
 *   spawn: (argv: string[], options: { cwd: string, env: Record<string, string>, logFile: string }) => Child,
 *   readFile: (file: string) => string,
 *   writeFile: (file: string, text: string) => void,
 *   mkdir: (dir: string) => void,
 *   exists: (file: string) => boolean,
 *   removeDir: (dir: string) => void,
 *   gh: (args: string[], options?: { input?: string }) => string,
 *   slots: () => { garden: boolean, db: number },
 *   gardenLock: (root: string) => { pid?: number } | null,
 *   isAlive: (pid: number) => boolean,
 *   processes: () => Proc[],
 *   checkEnv: (root: string) => { lines: string[], problems: string[], warnings?: string[], dockerMissing?: boolean },
 *   signals: { on: (name: string, fn: () => void) => void, off: (name: string, fn: () => void) => void },
 *   exit: (code: number) => void,
 *   out: (line: string) => void,
 *   err: (line: string) => void,
 * }} Deps
 */

// ---------------------------------------------------------------------------------------------------------------------
// The environment check

export const ENV_TOOLS = ["node", "npx", "git", "gh", "docker", "lsof", "ps", "psql"];
const VERSION_ARGS = { npx: ["--version"], git: ["--version"], gh: ["--version"], docker: ["--version"], psql: ["--version"] };

const parseVersion = (text) => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

const parseRangePart = (text) => {
  const m = /^(\^|>=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text);
  return m ? { op: m[1] ?? "", want: [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)] } : null;
};

const rangeParts = (range) => String(range).split("||").map((part) => part.trim());

/** The parts of an engines range that this check does not understand. */
export function unparsableRangeParts(range) {
  return rangeParts(range).filter((part) => !parseRangePart(part));
}

/** True when the version meets an engines range of the form "^20.19.0 || >=22.12.0" (caret, >=, or an exact version). A missing minor or patch reads as 0. */
export function satisfiesRange(version, range) {
  const have = parseVersion(version);
  if (!have) return false;
  return rangeParts(range).some((text) => {
    const part = parseRangePart(text);
    if (!part) return false;
    if (part.op === "^") return have[0] === part.want[0] && compareVersions(have, part.want) >= 0;
    if (part.op === ">=") return compareVersions(have, part.want) >= 0;
    return compareVersions(have, part.want) === 0;
  });
}

const isExecutable = (file) => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The first executable file with this name in the PATH, or null. */
export function whichTool(name, pathText) {
  for (const dir of String(pathText ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    if (isExecutable(file)) return file;
  }
  return null;
}

/**
 * Checks the environment the night runs in: the resolved path and version of each tool, and node against the engines range of vite.
 * @param {{ env: Record<string, string | undefined>, root: string, nodeVersion: string, which?: (name: string) => string | null, version?: (file: string, args: string[]) => string, readFile?: (file: string) => string }} input
 * @returns {{ lines: string[], problems: string[], warnings: string[], dockerMissing: boolean }}
 */
export function checkEnv({ env, root, nodeVersion, which = (name) => whichTool(name, env.PATH), version = realVersion, readFile = (file) => readFileSync(file, "utf8") }) {
  const lines = [];
  const problems = [];
  const warnings = [];
  let dockerMissing = false;
  for (const name of ENV_TOOLS) {
    const file = which(name);
    if (!file) {
      lines.push(`${name}: MISSING`);
      if (name === "docker") {
        // Like a stopped Docker: the night runs the unit suite only.
        dockerMissing = true;
        warnings.push("docker is not in the PATH: the night runs the unit suite only");
      } else problems.push(`${name} is not in the PATH`);
      continue;
    }
    let text = "";
    if (name === "node") text = nodeVersion;
    else if (VERSION_ARGS[name]) text = version(file, VERSION_ARGS[name]).split("\n")[0].trim();
    lines.push(`${name}: ${file}${text ? ` ${text}` : ""}`);
  }
  try {
    const range = JSON.parse(readFile(path.join(root, "node_modules", "vite", "package.json"))).engines?.node;
    if (range) {
      const ok = satisfiesRange(nodeVersion, range);
      const unknown = unparsableRangeParts(range);
      if (!ok && unknown.length > 0) {
        lines.push(`node ${nodeVersion} against vite engines "${range}": NOT CHECKED`);
        warnings.push(`vite engines "${range}" has a part that is not understood (${unknown.join(", ")}): node is not checked`);
      } else {
        lines.push(`node ${nodeVersion} against vite engines "${range}": ${ok ? "ok" : "TOO OLD"}`);
        if (!ok) problems.push(`node ${nodeVersion} does not satisfy "${range}" of vite`);
      }
    } else lines.push("vite has no engines.node: node is not checked");
  } catch (error) {
    lines.push(`vite package.json cannot be read (${errorText(error)})`);
    problems.push(`${path.join(root, "node_modules", "vite", "package.json")} cannot be read`);
  }
  return { lines, problems, warnings, dockerMissing };
}

function realVersion(file, args) {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  return String(result.stdout || result.stderr || "");
}

// ---------------------------------------------------------------------------------------------------------------------
// Arguments

const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * @param {string[]} argv
 * @param {{ now?: number, home?: string }} [context]
 */
export function parseArgs(argv, { now = Date.now(), home = os.homedir() } = {}) {
  const options = {
    root: MAIN_TREE,
    out: path.join(home, "Library", "Logs", "orkus-nightly-health", utcDate(now)),
    branches: /** @type {string[] | null} */ (null),
    maxWaitMinutes: DEFAULT_MAX_WAIT_MINUTES,
    maxRunMinutes: DEFAULT_MAX_RUN_MINUTES,
    summaryIssue: /** @type {number | null} */ (null),
    dryRun: false,
    checkEnv: false,
    help: false,
    error: /** @type {string | null} */ (null),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        options.error = options.error ?? `${arg} needs a value`;
        return null;
      }
      i += 1;
      return next;
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--check-env") options.checkEnv = true;
    else if (arg === "--root") options.root = value() ?? options.root;
    else if (arg === "--out") options.out = value() ?? options.out;
    else if (arg === "--branches") {
      const text = value();
      if (text !== null) {
        const list = text.split(",").map((part) => part.trim()).filter(Boolean);
        if (list.length === 0) options.error = options.error ?? "--branches needs at least one branch";
        else options.branches = list;
      }
    } else if (arg === "--max-wait-minutes") {
      const text = value();
      if (text !== null) {
        if (!/^\d+$/.test(text) || Number(text) > 1440) options.error = options.error ?? "--max-wait-minutes needs a whole number from 0 to 1440";
        else options.maxWaitMinutes = Number(text);
      }
    } else if (arg === "--max-run-minutes") {
      const text = value();
      if (text !== null) {
        if (!/^[1-9]\d*$/.test(text) || Number(text) > 1440) options.error = options.error ?? "--max-run-minutes needs a whole number from 1 to 1440";
        else options.maxRunMinutes = Number(text);
      }
    } else if (arg === "--summary-issue") {
      const text = value();
      if (text !== null) {
        if (!/^[1-9]\d*$/.test(text)) options.error = options.error ?? "--summary-issue needs an issue number";
        else options.summaryIssue = Number(text);
      }
    } else options.error = options.error ?? `unknown option ${arg}`;
  }
  return options;
}

// ---------------------------------------------------------------------------------------------------------------------
// Build detection

const argv0 = (command) => path.basename(String(command).trim().split(/\s+/)[0] ?? "");

/** True when the program of the command can be part of a build. */
export function isBuildProgram(command) {
  const name = argv0(command);
  return BUILD_PROGRAMS.has(name) || name.startsWith("next-") || name === "next-server";
}

function isClaude(command) {
  return String(command).trim().split(/\s+/).slice(0, 2).some((token) => path.basename(token) === "claude" || token.includes("@anthropic-ai/claude-code"));
}

const under = (file, dir) => file === dir || file.startsWith(dir.replace(/\/+$/, "") + path.sep);

/** "node pid 5000, npx pid 5001": the program name and pid of up to 3 processes, never the arguments. */
export function describeBuilds(builds, limit = 3) {
  const names = builds.slice(0, limit).map((proc) => `${argv0(proc.command) || "process"} pid ${proc.pid}`);
  return builds.length > limit ? `${names.join(", ")} and ${builds.length - limit} more` : names.join(", ");
}

/**
 * The build processes that are active now: a live node, npm, npx, vitest, tsc, eslint, next or playwright process whose working
 * directory is under <root>/.claude/worktrees/, not under one of the own worktrees, not a service, not claude.
 * @param {Proc[]} procs
 * @param {{ root: string, ownRoots?: string[], selfPid?: number }} options
 */
export function activeBuilds(procs, { root, ownRoots = [], selfPid = process.pid }) {
  const base = path.join(root, ".claude", "worktrees");
  return procs.filter((proc) => {
    if (proc.pid === selfPid) return false;
    if (!isBuildProgram(proc.command) || isService(proc.command) || isClaude(proc.command)) return false;
    if (!proc.cwd || proc.cwd === base || !under(proc.cwd, base)) return false;
    return !ownRoots.some((own) => under(proc.cwd, own));
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The setup copies of a gate worktree (ork-build.js): clones, never links

/** The script for sh -c. The main tree is the positional argument $1, so a space or a shell character in its path is safe. */
export function setupCommands() {
  return (
    ["node_modules", "server-deps/node_modules"].map((d) => `[ -L ${d} ] && rm ${d}; [ -e ${d}/.package-lock.json ] || { rm -rf ${d} && cp -cR "$1"/${d} ${d}; }`).join("; ") +
    `; [ -e drizzle ] || { cp -R "$1"/drizzle drizzle && chmod -R u+w drizzle; }`
  );
}

/** The argv of the setup child: sh -c <script> sh <main tree>. @param {string} main the main tree */
export function setupArgv(main) {
  return ["sh", "-c", setupCommands(), "sh", main];
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

class Aborted extends Error {
  constructor(signal) {
    super(`stopped by ${signal}`);
    this.signal = signal;
  }
}

const errorText = (error) => (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0].slice(0, 300);
const slugOf = (branch) => branch.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "branch";
const sameFile = (a, b) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
const keyOf = (entry) => `${entry.file}::${entry.name}`;

/** The unit tests that failed in every run. */
function failedEveryRun(runs) {
  if (runs.length === 0) return [];
  const failed = (run) => new Map(run.filter((entry) => entry.status === "failed").map((entry) => [keyOf(entry), entry]));
  const [first, ...others] = runs.map(failed);
  return [...first.values()].filter((entry) => others.every((map) => map.has(keyOf(entry))));
}

/**
 * The rerun of the db files as entries: the tests that fail again, and a passed entry for each first failure with no FAIL line in
 * the rerun of its file. The rerun state is per test: when the log has the END line of the file (any state), the log names every
 * test that failed in it, so a test with no FAIL line passed. A file that failed with no FAIL line, or hung, proves nothing.
 */
function dbRerunEntries(firstTests, rerunText) {
  const parsed = parseDbLog(rerunText);
  const ended = new Set();
  for (const m of stripAnsi(rerunText).matchAll(/^END (\S+) (\S+)/gm)) ended.add(m[1]);
  const out = [...parsed.tests];
  for (const test of firstTests) {
    if (test.hung || out.some((entry) => keyOf(entry) === keyOf(test))) continue;
    const unclear = parsed.tests.some((entry) => sameFile(entry.file, test.file) && (entry.hung || entry.name === "(file failed)"));
    if (unclear) continue;
    if ([...ended].some((file) => sameFile(file, test.file))) out.push({ file: test.file, name: test.name, status: "passed" });
  }
  return out;
}

/**
 * Runs the check and returns the exit code.
 * @param {ReturnType<typeof parseArgs>} options
 * @param {Deps} deps
 */
export async function runNight(options, deps) {
  const log = (line) => deps.out(line);
  const startedAt = new Date(deps.now()).toISOString();
  const stamp = startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  /** @type {import("./nightly-health-report.mjs").NightResult} */
  const night = { startedAt, branches: [], skipped: null, mainTree: null, timeLimit: { minutes: options.maxRunMinutes, skipped: [] } };
  const deadline = deps.now() + options.maxRunMinutes * 60_000;
  const worktreeBase = path.join(options.root, ".claude", "worktrees");

  /** @type {Set<Child>} */
  const children = new Set();
  const worktrees = new Set();
  const gateLogs = new Set();
  const reaped = new Set();
  let aborted = /** @type {string | null} */ (null);
  let wake = () => {};
  const abortPromise = new Promise((resolve) => {
    wake = resolve;
  });
  let stopping = /** @type {Promise<void> | null} */ (null);
  let code = 0;

  const checkAbort = () => {
    if (aborted) throw new Aborted(aborted);
  };

  const baseEnv = () => {
    const env = {};
    for (const [name, value] of Object.entries(deps.env)) if (typeof value === "string" && name !== "NODE_OPTIONS") env[name] = value;
    return env;
  };

  /** Waits, and wakes early when a signal came. */
  const waitMs = async (ms) => {
    const timer = deps.timer(ms);
    await Promise.race([timer.promise, abortPromise]);
    timer.cancel();
    checkAbort();
  };

  /** SIGTERM, then SIGKILL after a bound. Never throws. */
  const stopChild = async (child) => {
    try {
      child.kill("SIGTERM");
      const t1 = deps.timer(STOP_WAIT_MS);
      const first = await Promise.race([child.wait().then(() => "ended"), t1.promise.then(() => "late")]);
      t1.cancel();
      if (first === "late") {
        child.kill("SIGKILL");
        const t2 = deps.timer(KILL_WAIT_MS);
        await Promise.race([child.wait(), t2.promise]);
        t2.cancel();
      }
    } catch (error) {
      log(`warning: could not stop pid ${child.pid}: ${errorText(error)}`);
    }
  };
  const stopAll = () => {
    stopping = stopping ?? Promise.all([...children].map((child) => stopChild(child))).then(() => {});
    return stopping;
  };

  /**
   * Runs one child and waits for it. A child that outlives timeoutMs is stopped.
   * @returns {Promise<{ code: number | null, timedOut: boolean, error?: string }>}
   */
  const runChild = async (argv, { cwd, env = baseEnv(), logFile, timeoutMs }) => {
    checkAbort();
    deps.mkdir(path.dirname(logFile));
    const child = deps.spawn(argv, { cwd, env, logFile });
    children.add(child);
    const timer = deps.timer(timeoutMs);
    try {
      const first = await Promise.race([child.wait().then((result) => ({ result })), timer.promise.then(() => ({ result: null }))]);
      if (first.result === null) {
        await stopChild(child);
        checkAbort();
        return { code: null, timedOut: true };
      }
      checkAbort();
      return { code: first.result.code, timedOut: false, error: first.result.error };
    } finally {
      timer.cancel();
      children.delete(child);
    }
  };

  const readText = (file) => {
    try {
      return deps.readFile(file);
    } catch {
      return "";
    }
  };

  /** Removes only the leftover test container of a vitest process of this run (name orkus-db-tests-<pid>-<time>). */
  const reapContainers = (logFile) => {
    for (const match of readText(logFile).matchAll(/^VITEST pid (\d+)/gm)) {
      const pid = match[1];
      if (reaped.has(pid)) continue;
      reaped.add(pid);
      try {
        if (deps.isAlive(Number(pid))) continue;
        const prefix = `orkus-db-tests-${pid}-`;
        const listed = deps.exec(["docker", "ps", "-a", "--filter", `name=${prefix}`, "--format", "{{.Names}}"], { timeoutMs: DOCKER_TIMEOUT_MS });
        for (const name of String(listed.stdout ?? "").split(/\r?\n/).map((line) => line.trim())) {
          if (!name.startsWith(prefix)) continue;
          deps.exec(["docker", "rm", "-f", "-v", name], { timeoutMs: DOCKER_TIMEOUT_MS });
          log(`removed the leftover container ${name}`);
        }
      } catch (error) {
        log(`warning: container cleanup for vitest pid ${pid} failed: ${errorText(error)}`);
      }
    }
  };

  /** True (and the name is noted for the summary) when the maximum run time is over. */
  const overtime = (what) => {
    if (deps.now() < deadline) return false;
    night.timeLimit.skipped.push(what);
    return true;
  };

  const removeWorktree = (dir) => {
    worktrees.delete(dir);
    try {
      deps.exec(["git", "worktree", "remove", "--force", dir], { cwd: options.root, timeoutMs: GIT_TIMEOUT_MS });
    } catch (error) {
      log(`warning: git worktree remove failed: ${errorText(error)}`);
    }
    // Only a folder of its own, made by this script, is ever removed by hand.
    if (deps.exists(dir) && path.dirname(dir) === worktreeBase && path.basename(dir).startsWith("nightly-")) {
      try {
        deps.removeDir(dir);
      } catch (error) {
        log(`warning: cannot remove ${dir}: ${errorText(error)}`);
      }
      // The admin entry of git stays after a folder removed by hand, so prune it
      try {
        deps.exec(["git", "worktree", "prune"], { cwd: options.root, timeoutMs: GIT_TIMEOUT_MS });
      } catch (error) {
        log(`warning: git worktree prune failed: ${errorText(error)}`);
      }
    }
  };

  const cleanup = async () => {
    await stopAll();
    for (const logFile of gateLogs) reapContainers(logFile);
    for (const dir of [...worktrees]) removeWorktree(dir);
  };

  const onSignal = (name) => {
    if (aborted) {
      deps.exit(128 + (SIGNAL_NUMBERS[name] ?? 0));
      return;
    }
    aborted = name;
    log(`${name}: stopping every child and cleaning up`);
    void stopAll();
    wake();
  };
  const handlers = Object.keys(SIGNAL_NUMBERS).map((name) => [name, () => onSignal(name)]);

  // -------------------------------------------------------------------------------------------------------------------
  // Steps

  const busyReasons = (ownRoots) => {
    const reasons = [];
    try {
      const slots = deps.slots();
      if (slots.garden) reasons.push("a Garden run holds the Garden mark");
      if (slots.db > 0) reasons.push(`${slots.db} db test suite${slots.db === 1 ? "" : "s"} hold a slot`);
    } catch (error) {
      reasons.push(`the test slots cannot be read (${errorText(error)})`);
    }
    try {
      const holder = deps.gardenLock(options.root);
      if (holder && Number.isInteger(holder.pid) && deps.isAlive(holder.pid)) reasons.push(`the garden-cycle lock names the live process ${holder.pid}`);
    } catch {
      // A lock that cannot be read is no reason to wait
    }
    try {
      const builds = activeBuilds(deps.processes(), { root: options.root, ownRoots, selfPid: deps.selfPid });
      if (builds.length > 0) reasons.push(`a build is active (${builds.length} process${builds.length === 1 ? "" : "es"} in a worktree: ${describeBuilds(builds)})`);
    } catch (error) {
      reasons.push(`the process list cannot be read (${errorText(error)})`);
    }
    return reasons;
  };

  /** @returns {Promise<string | null>} null when the Mac is quiet, else the reason to skip the night */
  const preflight = async () => {
    const end = deps.now() + options.maxWaitMinutes * 60_000;
    for (;;) {
      checkAbort();
      const reasons = busyReasons([...worktrees]);
      if (reasons.length === 0) return null;
      const left = end - deps.now();
      if (left <= 0) return `Waited ${options.maxWaitMinutes} minutes for a quiet Mac and it did not come: ${reasons.join("; ")}.`;
      log(`WAIT ${reasons.join("; ")} (${Math.ceil(left / 60_000)} min left)`);
      await waitMs(Math.min(POLL_MS, left));
    }
  };

  /** The branch and short commit of the main tree: launchd runs the script that it has checked out. null when git cannot say. */
  const mainTreeInfo = () => {
    try {
      const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], "git rev-parse HEAD");
      const sha = git(["rev-parse", "--short", "HEAD"], "git rev-parse --short");
      return { branch, sha };
    } catch (error) {
      log(`warning: cannot read the branch of the main tree: ${errorText(error)}`);
      return null;
    }
  };

  const checkDocker = () => {
    try {
      return deps.exec(["docker", "info"], { timeoutMs: DOCKER_TIMEOUT_MS }).status === 0;
    } catch {
      return false;
    }
  };

  const git = (argv, what, timeoutMs = GIT_TIMEOUT_MS) => {
    const result = deps.exec(["git", ...argv], { cwd: options.root, timeoutMs });
    if (result.status !== 0) throw new Error(`${what} failed: ${String(result.stderr ?? "").trim().split(/\r?\n/)[0] || `exit ${result.status}`}`);
    return String(result.stdout ?? "").trim();
  };

  const listBranches = () => {
    git(["fetch", "--prune", "origin"], "git fetch origin");
    if (options.branches) return options.branches.map((name) => (name.startsWith("origin/") ? name : `origin/${name}`));
    const text = git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/main", "refs/remotes/origin/milestone"], "git for-each-ref");
    const refs = text.split(/\r?\n/).map((line) => line.trim().replace(/^refs\/remotes\//, "")).filter((ref) => ref === "origin/main" || ref.startsWith("origin/milestone/"));
    if (refs.length === 0) throw new Error("no origin/main or origin/milestone/* branch found");
    return refs.sort((a, b) => (a === "origin/main" ? -1 : b === "origin/main" ? 1 : a.localeCompare(b)));
  };

  /** One vitest run of the unit suite (or of some files). Returns the entries of the JSON report. */
  const runVitest = async ({ wt, dir, label, files = [], env = baseEnv() }) => {
    const outFile = path.join(dir, `${label}.json`);
    // A file of an earlier run must never be read as the result of this run
    try {
      deps.removeDir(outFile);
    } catch {
      // A file that is not there is fine
    }
    const result = await runChild(["npx", "--no-install", "vitest", "run", "--reporter=json", "--outputFile", outFile, ...files], { cwd: wt, env, logFile: path.join(dir, `${label}.log`), timeoutMs: UNIT_TIMEOUT_MS });
    if (result.timedOut) throw new Error(`the unit run ${label} did not end in ${UNIT_TIMEOUT_MS / 60_000} minutes`);
    const entries = parseUnitJson(readText(outFile), { root: wt });
    // An exit code other than 0 with no failed test in the JSON is a crash (an unhandled or teardown error), never a green run
    if (result.code !== 0 && !entries.some((entry) => entry.status === "failed")) {
      throw new Error(`the unit run ${label} exited with code ${result.code ?? result.error ?? "none"} and its JSON names no failed test`);
    }
    return entries;
  };

  /** A rerun that cannot be read is no rerun: the class then says "not rerun". */
  const tryVitest = async (input) => {
    try {
      return await runVitest(input);
    } catch (error) {
      if (error instanceof Aborted) throw error;
      log(`warning: ${input.label}: ${errorText(error)}`);
      return null;
    }
  };

  /** One run of run-db-gate.mjs. It reaps the container of its vitest, also after an error or a signal. */
  const runGate = async (wt, dir, name, extra) => {
    const logFile = path.join(dir, `${name}.log`);
    gateLogs.add(logFile);
    try {
      const gate = path.join(wt, "scripts", "github", "run-db-gate.mjs");
      const result = await runChild(["node", gate, "--log", logFile, ...extra], { cwd: wt, logFile: path.join(dir, `${name}.out`), timeoutMs: DB_TIMEOUT_MS });
      const text = readText(logFile);
      const exit = /^EXIT=(\d+)/m.exec(text);
      const exitCode = exit ? Number(exit[1]) : (result.code ?? (result.timedOut ? 124 : 1));
      return { text, exitCode };
    } finally {
      reapContainers(logFile);
    }
  };

  /** @param {string} ref for example origin/milestone/shop-m2 */
  const runBranch = async (ref, dockerUp) => {
    const branch = ref.replace(/^origin\//, "");
    const slug = slugOf(branch);
    const dir = path.join(options.out, slug);
    /** @type {import("./nightly-health-report.mjs").BranchResult} */
    const result = { branch, sha: "", committedAt: "", dockerUp, unit: { runs: 0, failed: [] }, db: null, setupError: null };
    const wt = path.join(worktreeBase, `nightly-${slug}-${stamp}`);
    try {
      result.sha = git(["rev-parse", "--verify", `${ref}^{commit}`], `git rev-parse ${ref}`);
      const [committedAt, committedSeconds] = git(["log", "-1", "--format=%cI %ct", result.sha], "git log").split(/\s+/);
      result.committedAt = committedAt;
      const pinMs = Number(committedSeconds) * 1000;
      log(`${branch}: ${result.sha.slice(0, 7)}, worktree ${path.basename(wt)}`);
      worktrees.add(wt);
      git(["worktree", "add", "--detach", wt, result.sha], "git worktree add");
      const setup = await runChild(setupArgv(options.root), { cwd: wt, logFile: path.join(dir, "setup.log"), timeoutMs: SETUP_TIMEOUT_MS });
      if (setup.code !== 0) throw new Error(setup.timedOut ? "the setup copies did not end in time" : `the setup copies failed (exit ${setup.code})`);

      const runs = [];
      const unitTime = !overtime(`${branch}: unit suite`);
      for (let i = 1; unitTime && i <= UNIT_RUNS; i += 1) {
        log(`${branch}: unit run ${i} of ${UNIT_RUNS}`);
        runs.push(await runVitest({ wt, dir, label: `unit-${i}` }));
      }
      result.unit.runs = runs.length;
      const every = failedEveryRun(runs);
      let rerun = null;
      let pinnedRerun = null;
      if (every.length > 0 && !overtime(`${branch}: rerun of the unit tests`)) {
        const files = [...new Set(every.map((entry) => entry.file))];
        log(`${branch}: ${every.length} unit test${every.length === 1 ? "" : "s"} failed in every run, rerun plain and pinned`);
        rerun = await tryVitest({ wt, dir, label: "unit-rerun", files });
        if (Number.isFinite(pinMs)) {
          const env = { ...baseEnv(), NODE_OPTIONS: `--import ${pathToFileURL(deps.pinPath).href}`, ORKUS_NIGHTLY_PIN_MS: String(pinMs) };
          pinnedRerun = await tryVitest({ wt, dir, label: "unit-pinned", files, env });
        }
      }
      result.unit.failed = mergeRuns({ suite: "unit", runs, rerun, pinnedRerun });

      if (dockerUp && !overtime(`${branch}: db suite`)) {
        log(`${branch}: db suite`);
        const first = await runGate(wt, dir, "db", []);
        const parsed = parseDbLog(first.text);
        const files = [...new Set(parsed.tests.filter((test) => !test.hung).map((test) => test.file))];
        let dbRerun = null;
        if (first.exitCode !== 0 && files.length > 0 && !overtime(`${branch}: rerun of the db files`)) {
          log(`${branch}: rerun of ${files.length} db file${files.length === 1 ? "" : "s"}`);
          const list = path.join(dir, "db-rerun.list");
          deps.writeFile(list, `${files.join("\n")}\n`);
          const second = await runGate(wt, dir, "db-rerun", ["--list", list]);
          dbRerun = dbRerunEntries(parsed.tests, second.text);
        }
        result.db = { ran: true, exitCode: first.exitCode, failed: mergeRuns({ suite: "db", runs: [parsed.tests], rerun: dbRerun }) };
      }
    } catch (error) {
      if (error instanceof Aborted) throw error;
      result.setupError = errorText(error);
      log(`${branch}: ${result.setupError}`);
    } finally {
      removeWorktree(wt);
    }
    return result;
  };

  // -------------------------------------------------------------------------------------------------------------------
  // The flow

  for (const [name, fn] of handlers) deps.signals.on(name, fn);
  try {
    try {
      deps.mkdir(options.out);
      night.mainTree = mainTreeInfo();
      // The environment first: a wrong PATH under launchd skips the night with a reason, it is not a failed night.
      const env = deps.checkEnv(options.root);
      for (const line of env.lines) log(`env: ${line}`);
      for (const warning of env.warnings ?? []) log(`warning: ${warning}`);
      const skip = env.problems.length > 0 ? `The environment check failed: ${env.problems.join("; ")}.` : await preflight();
      if (skip) {
        night.skipped = skip;
        log(skip);
      } else {
        const dockerUp = env.dockerMissing ? false : checkDocker();
        log(dockerUp ? "Docker is up." : env.dockerMissing ? "Docker is not installed: the unit suite only." : "Docker is not running: the unit suite only. Docker is never started by this script.");
        const refs = listBranches();
        for (const ref of refs) {
          if (overtime(`${ref.replace(/^origin\//, "")}: the whole branch`)) {
            log(`${ref}: skipped, the maximum run time of ${options.maxRunMinutes} minutes is over`);
            continue;
          }
          night.branches.push(await runBranch(ref, dockerUp));
        }
      }
    } catch (error) {
      if (error instanceof Aborted) {
        night.skipped = `The run was stopped by ${error.signal}.`;
        code = 128 + (SIGNAL_NUMBERS[error.signal] ?? 0);
      } else {
        night.skipped = `The run stopped with an error: ${errorText(error)}`;
        code = 1;
      }
      night.branches = [];
      log(night.skipped);
    }
  } finally {
    try {
      await cleanup();
    } catch (error) {
      log(`warning: cleanup failed: ${errorText(error)}`);
    }
    for (const [name, fn] of handlers) deps.signals.off(name, fn);
  }

  try {
    const filed = fileIssues({ night, gh: deps.gh, dryRun: options.dryRun, summaryIssue: options.summaryIssue, log });
    if (filed.errors.length > 0 && code === 0) code = 1;
    for (const item of filed.errors) log(`GitHub write failed: ${item.target}: ${item.message}`);
    log(filed.summary.split("\n")[0]);
    // The summary always stays in the out folder too. A manual run with no summary issue and no list leaves it only there.
    deps.writeFile(path.join(options.out, "summary.md"), `${filed.summary}\n`);
    if (!filed.posted && !options.dryRun) log(`the summary was not posted. It is in ${path.join(options.out, "summary.md")}`);
    deps.writeFile(path.join(options.out, "night.json"), `${JSON.stringify({ night, written: filed.written, errors: filed.errors, dryRun: filed.dryRun }, null, 2)}\n`);
  } catch (error) {
    log(`could not post the summary: ${errorText(error)}`);
    if (code === 0) code = 1;
  }
  return code;
}

// ---------------------------------------------------------------------------------------------------------------------
// Real dependencies

function plainEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) if (typeof value === "string" && name !== "NODE_OPTIONS") env[name] = value;
  return env;
}

/** @type {Deps["timer"]} */
export function realTimer(ms) {
  let handle;
  const promise = new Promise((resolve) => {
    handle = setTimeout(resolve, ms);
  });
  return { promise, cancel: () => clearTimeout(handle) };
}

/** @type {Deps["exec"]} */
export function realExec(argv, { cwd, timeoutMs = 60_000 } = {}) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd, env: plainEnv(), encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.error ? result.error.message : (result.stderr ?? "")) };
}

/**
 * Starts a child in its own process group, so one signal reaches the children of it too. Its output goes to a log file.
 * @type {Deps["spawn"]}
 */
export function realSpawn(argv, { cwd, env, logFile }) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  const child = nodeSpawn(argv[0], argv.slice(1), { cwd, env, stdio: ["ignore", fd, fd], detached: true });
  closeSync(fd);
  const done = new Promise((resolve) => {
    child.on("error", (error) => resolve({ code: null, signal: null, error: error.message }));
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    pid: child.pid ?? 0,
    wait: () => done,
    kill: (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // The process is gone
        }
      }
    },
  };
}

function readGardenLock(root) {
  try {
    const holder = JSON.parse(readFileSync(lockFile(root), "utf8"));
    return holder && typeof holder === "object" ? holder : null;
  } catch {
    return null;
  }
}

/** The build programs of the user, with their working directories. */
export function realProcessList({ spawn = spawnSync, platform = process.platform } = {}) {
  const result = spawn("ps", ["-axo", "pid=,ppid=,uid=,etime=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`ps cannot start (${result.error.message})`);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const rows = parsePs(result.stdout ?? "").filter((row) => (uid === null || row.uid === uid) && isBuildProgram(row.command));
  // strict: when lsof cannot tell, this throws, and the preflight waits and then skips the night. It never reads "cannot tell" as "no build".
  const cwds = rows.length > 0 ? cwdsOf(rows.map((row) => row.pid), platform, { spawn, strict: true }) : new Map();
  return rows.map((row) => ({ pid: row.pid, command: row.command, cwd: cwds.get(row.pid) ?? "" }));
}

/** @returns {Deps} */
export function defaultDeps() {
  return {
    now: () => Date.now(),
    env: process.env,
    home: os.homedir(),
    selfPid: process.pid,
    pinPath: path.join(HERE, "nightly-health-date-pin.mjs"),
    timer: realTimer,
    exec: realExec,
    spawn: realSpawn,
    readFile: (file) => readFileSync(file, "utf8"),
    writeFile: (file, text) => writeFileSync(file, text),
    mkdir: (dir) => mkdirSync(dir, { recursive: true }),
    exists: (file) => existsSync(file),
    removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
    gh: makeGh(),
    slots: () => snapshot({ dir: slotsDir(process.env) }),
    gardenLock: readGardenLock,
    isAlive: isProcessAlive,
    processes: () => realProcessList(),
    checkEnv: (root) => checkEnv({ env: process.env, root, nodeVersion: process.version }),
    signals: { on: (name, fn) => process.on(name, fn), off: (name, fn) => process.off(name, fn) },
    exit: (code) => process.exit(code),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

/**
 * @param {string[]} argv
 * @param {Deps} [deps]
 */
export async function main(argv, deps = defaultDeps()) {
  const options = parseArgs(argv, { now: deps.now(), home: deps.home });
  if (options.help) {
    deps.out(USAGE);
    return 0;
  }
  if (options.error) {
    deps.err(`${options.error}\n${USAGE}`);
    return 2;
  }
  if (options.checkEnv) {
    const result = deps.checkEnv(options.root);
    for (const line of result.lines) deps.out(line);
    for (const warning of result.warnings ?? []) deps.err(`WARNING: ${warning}`);
    for (const problem of result.problems) deps.err(`PROBLEM: ${problem}`);
    return result.problems.length > 0 ? 1 : 0;
  }
  return runNight(options, deps);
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
  process.exitCode = await main(process.argv.slice(2));
}
