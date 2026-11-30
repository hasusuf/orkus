// The Postgres container of a db test run.
//
// The global setup of the db tests (lib/test-support/db-test/global-setup.ts) starts one container per vitest process, named
// orkus-db-tests-<vitest pid>-<ms>, and removes it in its teardown. A vitest that is stopped by a signal dies without its
// teardown and leaves the container with its anonymous data volume. run-db-gate.mjs removes the container of its own run with
// this module. It only ever touches names of the exact shape of one pid: the containers of other runs are never in its list.

import { execFileSync } from "node:child_process";
import { sleepSync } from "./test-slots.mjs";

/** The start of every container name of the db tests (global-setup.ts). */
export const CONTAINER_PREFIX = "orkus-db-tests-";

/** True only for orkus-db-tests-<pid>-<digits>. A name of pid 42420 or 424 is not a name of pid 4242. */
export function isRunContainer(name, pid) {
  return Number.isInteger(pid) && pid > 0 && typeof name === "string" && new RegExp(`^${CONTAINER_PREFIX}${pid}-\\d+$`).test(name);
}

/** The pid of the first VITEST pid line (the vitestLine of run-db-gate.mjs) in the text of a log, or null. */
export function vitestPidOf(logText) {
  for (const line of String(logText).split("\n")) {
    const match = /^VITEST pid (\d+)\b/.exec(line);
    if (match) return Number(match[1]);
  }
  return null;
}

/** The time limit of one docker call. A cleanup makes at most two calls (list, remove) per round, and it has two rounds. */
export const DOCKER_TIMEOUT_MS = 60_000;

/** How long the cleanup waits for a docker run child of the vitest run to end. */
export const LATE_WAIT_MS = 15_000;
const LATE_POLL_MS = 500;

/** Runs docker with the arguments and returns its stdout. It throws when docker fails. A test passes a fake. */
export function realDocker(args, exec = execFileSync) {
  return exec("docker", args, { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS });
}

/** The time limit of the ps call of realRunAlive. */
export const PS_TIMEOUT_MS = 10_000;

/** True when a line of ps output is a docker run command that names a container of this pid. Pid 123 does not match pid 1234. */
export function isRunOf(line, pid) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof line !== "string") return false;
  return /\brun\b/.test(line) && line.includes("docker") && new RegExp(`${CONTAINER_PREFIX}${pid}-\\d`).test(line);
}

/**
 * True while a docker run process that names a container of this pid is alive. After vitest is killed, its docker run child is
 * adopted by init, so the match is on the container name in the command line, not on the parent pid. It never throws.
 * @param {number} pid
 */
export function realRunAlive(pid, exec = execFileSync) {
  try {
    const listing = exec("ps", ["-axo", "command="], { encoding: "utf8", timeout: PS_TIMEOUT_MS });
    return String(listing).split("\n").some((line) => isRunOf(line, pid));
  } catch {
    return false;
  }
}

/**
 * Removes the containers of the vitest run with this pid, with their anonymous volumes (-v, as dockerRemoveArgs in
 * lib/test-support/db-test/container.ts). Never throws. Returns { removed, error }.
 * @param {number} pid
 * @param {(args: string[]) => string} [docker]
 */
export function removeRunContainers(pid, docker = realDocker) {
  try {
    if (!Number.isInteger(pid) || pid <= 0) return { removed: [], error: `not a pid: ${pid}` };
    // The docker name filter is a pattern match: keep only the exact names of this run
    const listing = docker(["ps", "-a", "--filter", `name=${CONTAINER_PREFIX}${pid}-`, "--format", "{{.Names}}"]);
    const names = String(listing ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((name) => isRunContainer(name, pid));
    if (names.length === 0) return { removed: [], error: null };
    docker(["rm", "-f", "-v", ...names]);
    return { removed: names, error: null };
  } catch (error) {
    return { removed: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The cleanup of a stopped run. A signal during the docker run call of the global setup can start the container after
 * the first listing. So: remove, wait (up to maxWaitMs) until no docker run of this pid is alive, then list and remove once more.
 * Remaining limit: a container that docker creates later than maxWaitMs after the first removal stays.
 * @param {number} pid
 * @param {{ docker?: (args: string[]) => string, runAlive?: (pid: number) => boolean, maxWaitMs?: number, sleep?: (ms: number) => void, now?: () => number }} [options]
 */
export function removeRunContainersLate(pid, { docker = realDocker, runAlive = realRunAlive, maxWaitMs = LATE_WAIT_MS, sleep = sleepSync, now = () => performance.now() } = {}) {
  const first = removeRunContainers(pid, docker);
  if (first.error && /not a pid/.test(first.error)) return first;
  try {
    // A clock deadline: the time of the ps calls counts too. The wait ends at most one ps timeout after maxWaitMs.
    const deadline = now() + maxWaitMs;
    while (now() < deadline && runAlive(pid)) sleep(Math.max(0, Math.min(LATE_POLL_MS, deadline - now())));
  } catch {
    // the wait is best effort
  }
  const second = removeRunContainers(pid, docker);
  return { removed: [...first.removed, ...second.removed], error: second.error ?? first.error };
}
