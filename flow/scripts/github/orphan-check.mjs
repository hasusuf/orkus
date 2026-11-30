#!/usr/bin/env node
// Orphan check: no process an agent starts outlives its run. Garden went down: 120 orphaned
// `node -e "setTimeout(()=>process.exit(),N);while(1);"` processes, left by agents' load tests, took about 12 of the 14 cores of
// the Mac for 3h40m. A busy loop blocks the event loop, so the setTimeout exit never fires. Each ork-build and ork-verify run
// ends with this check.
//
// What it does:
//   - It lists the processes of the user (ps -axo pid=,ppid=,uid=,command=) that are orphans: the parent is pid 1 or an
//     init-like process (launchd, systemd, init, tini). The script itself and its own parents are never listed.
//   - It stops every orphaned load generator, wherever its working directory is: node -e/--eval/-p with while(1), while(true) or
//     for(;;); yes; stress; stress-ng; sh or bash -c with a busy while true or while : (a loop that holds sleep, kubectl, port-forward, ssh, garden or docker is not one). Stop: SIGTERM, wait up to 2 s, SIGKILL the
//     survivors, check again.
//   - It lists (left) the other orphans whose working directory is under a --root. It stops none of them.
//   - It never stops or lists services: kubectl port-forward, garden, docker.
//
// Usage:
//   node scripts/github/orphan-check.mjs --root <dir> [--root <dir> ...]
//
// It prints one JSON line and nothing else on stdout:
//   {"stopped":[{"pid":n,"ppid":n,"age":"..","cwd":"..","program":"node","kind":"node busy loop"}],"left":[{"pid":n,"ppid":n,"age":"..","cwd":"..","program":"sleep"}],"errors":["..."]}
// It never prints an argument of a process, masked or not: a regex mask always misses one more form of a secret. A process is
// named by its pid, parent pid, age (ps etime), working folder and program (the basename of the executable file, never the command text or a title). A stopped generator also has
// its kind. The generators are matched on the full command line in memory only.
// Exit 0 when the check ran (also with left items). Exit 1 on a usage error (no --root). Exit 2 when a generator could not be
// stopped, or ps failed: the reason is in errors.

import { spawnSync } from "node:child_process";
import { readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const INIT_LIKE = new Set(["launchd", "systemd", "init", "tini"]);
const SIGTERM_WAIT_MS = 2000;
const SIGKILL_WAIT_MS = 1000;
const POLL_MS = 100;

/** Parses `ps -axo pid=,ppid=,uid=,etime=,command=` into rows. */
export function parsePs(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:-]+)\s+(.+?)\s*$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), age: match[4], command: match[5] });
  }
  return rows;
}

const argv0 = (command) => path.basename(command.trim().split(/\s+/)[0] ?? "");

/** The kind of a load generator (a process that burns a core until something stops it), or null. */
export function generatorKind(command) {
  const name = argv0(command);
  if (name === "yes") return "yes busy loop";
  if (name === "stress" || name === "stress-ng") return `${name} load`;
  if (name === "node" || name === "nodejs") {
    const busy = /\s(-e|--eval|-p|--print)(\s|=|$)/.test(command) && /while\s*\(\s*(1|true)\s*\)|for\s*\(\s*;\s*;\s*\)/.test(command);
    return busy ? "node busy loop" : null;
  }
  if (name === "sh" || name === "bash" || name === "zsh" || name === "dash") {
    // Only a busy loop: a loop that sleeps, or that runs a service command (the port forward keep-alive loop), is not a generator
    if (!/\s-c\s/.test(command) || !/while\s+(true|:)(\s|;|$)/.test(command)) return null;
    return /\b(sleep|kubectl|port-forward|ssh|garden|docker)\b/.test(command) ? null : "shell busy loop";
  }
  return null;
}

/** A load generator: a process that burns a core until something stops it. */
export const isGenerator = (command) => generatorKind(command) !== null;

/** A service that must keep running: never stopped, never listed. */
export function isService(command) {
  const name = argv0(command);
  if (name === "garden" || name === "docker" || name.startsWith("docker-") || name.startsWith("com.docker.")) return true;
  return name === "kubectl" && /\sport-forward(\s|$)/.test(command);
}

/** What is printed about a process: no argument of it, only these fields. The program is the basename of the executable file. */
const describe = (row, cwd, comms) => ({ pid: row.pid, ppid: row.ppid, age: row.age, cwd: cwd ?? "", program: comms.get(row.pid) ?? "unknown" });

/**
 * The program of some pids: the basename of the executable file (Linux /proc/<pid>/exe, macOS the first txt entry of lsof). It is
 * not the command text, and not ps -o comm= either: a process sets both with exec -a or a title. A pid that cannot be read is missing.
 */
export function commsOf(pids, platform = process.platform, spawn = spawnSync) {
  const out = new Map();
  if (pids.length === 0) return out;
  if (platform === "linux") {
    for (const pid of pids) {
      try {
        out.set(pid, path.basename(readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "")));
      } catch {
        // The process is gone, or not readable
      }
    }
    return out;
  }
  const result = spawn(lsofPath(platform), ["-a", "-d", "txt", "-p", pids.join(","), "-Fpn"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let pid = null;
  for (const line of (result.stdout ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null && !out.has(pid)) out.set(pid, path.basename(line.slice(1)));
  }
  return out;
}

/**
 * lsof by its absolute path on macOS: launchd gives a short PATH with no /usr/sbin, and a bare name then fails to start.
 */
export function lsofPath(platform = process.platform) {
  return platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
}

/**
 * The working directories of some pids, as real paths. A pid that cannot be read is missing from the map.
 * With strict, a lsof that cannot start, or that prints nothing while pids were asked, throws: the caller cannot tell, and must not read it
 * as "no process". Without strict (the ork-build orphan check) it gives the empty map as before.
 */
export function cwdsOf(pids, platform = process.platform, { spawn = spawnSync, strict = false } = {}) {
  const out = new Map();
  if (pids.length === 0) return out;
  if (platform === "linux") {
    for (const pid of pids) {
      try {
        out.set(pid, realpathSync(readlinkSync(`/proc/${pid}/cwd`)));
      } catch {
        // The process is gone, or not readable
      }
    }
    return out;
  }
  // lsof exits 1 when some pid is gone, and still prints the others
  const result = spawn(lsofPath(platform), ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (strict) {
    if (result.error) throw new Error(`lsof cannot start (${result.error.message})`);
    if (!(result.stdout ?? "").trim()) throw new Error(`lsof printed nothing for ${pids.length} pid${pids.length === 1 ? "" : "s"} (exit ${result.status})`);
  }
  let pid = null;
  for (const line of (result.stdout ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null) {
      try {
        out.set(pid, realpathSync(line.slice(1)));
      } catch {
        out.set(pid, line.slice(1));
      }
    }
  }
  return out;
}

/** The working directory of one pid, as a real path, or null. */
export function cwdOf(pid, platform = process.platform) {
  return cwdsOf([pid], platform).get(pid) ?? null;
}

const underRoot = (cwd, roots) => roots.some((root) => cwd === root || cwd.startsWith(root + path.sep));

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const killPid = (pid, signal) => {
  try {
    process.kill(pid, signal);
  } catch {
    // ESRCH: it ended already
  }
};

/** The default dependencies of check(): the real ps, signals, clock and working directories. */
export function defaultDeps() {
  return {
    list: () => {
      const result = spawnSync("ps", ["-axo", "pid=,ppid=,uid=,etime=,command=", "-ww"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      if (result.status !== 0) throw new Error(`ps failed: ${(result.stderr || "no output").slice(0, 200)}`);
      return result.stdout;
    },
    uid: process.getuid?.() ?? -1,
    selfPid: process.pid,
    cwdsOf: (pids) => cwdsOf(pids),
    commsOf: (pids) => commsOf(pids),
    kill: killPid,
    alive: isAlive,
    sleep: sleepMs,
  };
}

/** Waits until every pid is gone, or the time is over. Returns the pids that still run. */
async function waitGone(pids, ms, deps) {
  let left = pids.filter((pid) => deps.alive(pid));
  for (let waited = 0; left.length > 0 && waited < ms; waited += POLL_MS) {
    await deps.sleep(POLL_MS);
    left = left.filter((pid) => deps.alive(pid));
  }
  return left;
}

/**
 * The check. `roots` are real paths. `deps` is defaultDeps() or a fake: list() gives ps text, uid, selfPid, cwdsOf(pids) gives
 * a Map, kill(pid, signal), alive(pid) and sleep(ms).
 * Returns { stopped, left, errors }.
 */
export async function check(roots, deps = defaultDeps()) {
  /** @type {{ stopped: { pid: number, ppid: number, age: string, cwd: string, program: string, kind: string | null }[], left: { pid: number, ppid: number, age: string, cwd: string, program: string }[], errors: string[] }} */
  const result = { stopped: [], left: [], errors: [] };
  let rows;
  try {
    rows = parsePs(await deps.list());
  } catch (error) {
    result.errors.push(String(error?.message ?? error).slice(0, 200));
    return result;
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  // The script and its parents are never stopped: a parent that was orphaned itself runs this check
  const skip = new Set();
  for (let pid = deps.selfPid; pid && !skip.has(pid); pid = byPid.get(pid)?.ppid) skip.add(pid);
  const initLike = (row) => {
    if (row.ppid === 1) return true;
    const parent = byPid.get(row.ppid);
    return parent !== undefined && INIT_LIKE.has(argv0(parent.command).replace(/^-/, ""));
  };
  const orphans = rows.filter((row) => row.uid === deps.uid && !skip.has(row.pid) && initLike(row) && !isService(row.command));

  const generators = orphans.filter((row) => isGenerator(row.command));
  const others = orphans.filter((row) => !isGenerator(row.command));

  // Read the working folders before the kill: a stopped process has none
  const genCwds = generators.length > 0 ? deps.cwdsOf(generators.map((row) => row.pid)) : new Map();
  const genComms = generators.length > 0 ? deps.commsOf(generators.map((row) => row.pid)) : new Map();
  for (const row of generators) deps.kill(row.pid, "SIGTERM");
  let alive = await waitGone(generators.map((row) => row.pid), SIGTERM_WAIT_MS, deps);
  for (const pid of alive) deps.kill(pid, "SIGKILL");
  if (alive.length > 0) alive = await waitGone(alive, SIGKILL_WAIT_MS, deps);
  for (const row of generators) {
    if (alive.includes(row.pid)) result.errors.push(`pid ${row.pid} could not be stopped (${generatorKind(row.command)})`);
    else result.stopped.push({ ...describe(row, genCwds.get(row.pid), genComms), kind: generatorKind(row.command) });
  }

  if (roots.length > 0 && others.length > 0) {
    const cwds = deps.cwdsOf(others.map((row) => row.pid));
    const listed = [];
    for (const row of others) {
      const cwd = cwds.get(row.pid);
      if (cwd && underRoot(cwd, roots)) listed.push([row, cwd]);
    }
    const comms = listed.length > 0 ? deps.commsOf(listed.map(([row]) => row.pid)) : new Map();
    for (const [row, cwd] of listed) result.left.push(describe(row, cwd, comms));
  }
  return result;
}

/**
 * The CLI. Returns the exit code. `out` and `err` take a line of text.
 * @param {string[]} args
 * @param {ReturnType<typeof defaultDeps>} [deps]
 * @param {(text: string) => unknown} [out]
 * @param {(text: string) => unknown} [err]
 */
export async function main(args, deps = defaultDeps(), out = (text) => process.stdout.write(`${text}\n`), err = (text) => process.stderr.write(`${text}\n`)) {
  const roots = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) roots.push(args[++i]);
    else {
      err("Usage: node scripts/github/orphan-check.mjs --root <dir> [--root <dir> ...]");
      return 1;
    }
  }
  if (roots.length === 0) {
    err("Usage: node scripts/github/orphan-check.mjs --root <dir> [--root <dir> ...]");
    return 1;
  }
  const real = roots.map((root) => {
    try {
      return realpathSync(root);
    } catch {
      return path.resolve(root);
    }
  });
  const result = await check(real, deps);
  out(JSON.stringify({ stopped: result.stopped, left: result.left, errors: result.errors }));
  return result.errors.length > 0 ? 2 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
