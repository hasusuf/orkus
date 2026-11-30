#!/usr/bin/env node
// Runs one Garden cycle: it deploys the main tree to Garden, checks the image and the rollout, waits for health,
// runs one suite and writes one summary file. The orchestrator ran these steps by hand. A fixed step is code, not a model call.
//
// Usage: node scripts/github/garden-cycle.mjs [--sha <commit>] [--suite <npm script>] [--skip-deploy] [--skip-db] [--no-wait-for-slots] [--dry-run] [--out <dir>] [--root <dir>]
// Run it with NODE_OPTIONS unset. It starts garden and npm with `env -u NODE_OPTIONS`, as the delivery flow says.
//
//   --sha <commit>   The commit that Garden must run. The main tree must be on it. Default: the HEAD of the main tree.
//   --suite <name>   The npm script of the suite. Default: test:e2e. Another one works too, for example test:e2e:backlog.
//   --skip-deploy    Suite only: no deploy, no image check, no rollout check and no health check. The tree checks, the lock and the
//                    slots stay. The PASS line then says "deploy skipped": it is no evidence of the build that Garden runs.
//   --skip-db        No full db suite. By default the cycle runs the full db suite through run-db-gate.mjs, at the same time as the
//                    deploy and the E2E suite. Use the option for a short re-run that changed no db code. The PASS line then says "db suite skipped".
//   --wait-for-slots  The default: the run waits for a free slot (the step slots, below). --no-wait-for-slots takes the Garden mark at once,
//                    also when 2 db suites run: use it only when the wait is not worth it. The mark is still taken.
//   --dry-run        Prints the steps with their commands and runs nothing: no command, no file, no lock.
//   --out <dir>      Where deploy.log, suite.log and summary.json go. Default: a new folder under the temp folder of the OS.
//   --root <dir>     The main tree. Default: the main tree of the repository of the current directory
//
// The steps, in this order. The first step that fails stops the run. The steps after it are "not-run" in the summary.
//   checks      E2E_BASE_URL and BASE_URL are not set to another address than the port forward, and package.json has the suite.
//   tree        The main tree is clean (git status shows nothing, untracked files too) and its HEAD is --sha.
//   lock        <main tree>/.garden/garden-cycle.lock is taken, so that two Garden runs never overlap. It is released at the end.
//   slots       The Garden run mark of test-slots.mjs is taken, and held to the end of the suite. At most 2 db suites run at
//               once on the Mac, and at most 1 while a Garden run is active: a Garden run waits while 2 db suites run, until at most 1 is
//               left. The wait is the duration of this step (and waitedMs in the summary). The reasons go to <out>/slots.log, one WAIT
//               line a minute at most. After a wait the tree checks run again (the tree may change in a long wait). To see who
//               holds what: node scripts/github/test-slots.mjs
//   deploy      Reads the image of the deployment, then runs `env -u NODE_OPTIONS garden deploy --root <main tree>`. Output: deploy.log.
//   image       Reads the image again and checks it against the deploy log (the rule is below).
//   rollout     kubectl rollout status of the deployment, with a timeout of 300 s.
//   health      curl to http://localhost:3000/api/health, with retries. The answer must be {"status":"ok"}. When curl fails and the deployment is
//               Ready, a forward that hangs on the old pod is stopped and the check runs once more (see the port forward rules below).
//   suite       `env -u NODE_OPTIONS npm run <suite>` in the main tree. Output: suite.log. It reads the Playwright counts from it.
//   db          The full db suite: `node scripts/github/run-db-gate.mjs --log <out>/db-suite.log`, with no list, in the main tree. It
//               starts in the background right after the slots step, so it runs at the same time as the deploy and the E2E suite. It takes
//               the one db slot that a Garden run allows (the Garden mark is already held, so it never waits for it). This step waits for it
//               after the E2E suite. The cycle passes only when the db suite exits 0 and the E2E suite passes. A failed or hung db suite makes
//               the cycle FAIL with exit 12, and the message names the failing files and the log. --skip-db skips it. When an earlier step
//               fails, or the db suite hits its limit, the db suite is stopped (SIGTERM, so that it removes its container) and the step
//               says so. Then the cycle reads the VITEST pid line of the gate log and removes any container of that pid that is still
//               there (a gate that did not finish its cleanup in time), and the step detail names what it removed.
//   tree-after  The main tree is still clean and still on the commit. The suite reads its files from the main tree, so a tree that
//               changed during the run means that the results do not describe the commit. It runs after a failed suite too.
//
// What it needs and does not do:
//   - A full cycle takes 8 to 12 minutes (the build, then the suite). Start it in the background and read the last line.
//   - kubectl always uses --context dev-cluster and the namespace app-dev. No other context is ever used.
//   - The port forward is the orchestrator's: svc/app-web on localhost:3000. This script never opens one. A deploy replaces the pod,
//     and a forward that does not run in a loop dies with the old pod. In a loop it is back within seconds, inside the retries of the
//     health step:
//       while true; do kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80; sleep 2; done
//     A forward can also hang on the replaced pod: it stays up, logs "error creating error stream" and never exits, so the loop never
//     restarts it. When the health step fails and the deployment is Ready (readyReplicas), the cycle lists the processes
//     (ps) and stops, with kill -TERM through deps.run, each kubectl port-forward of this context, namespace, service and port whose
//     parent is a forward loop (a shell started with -c, whose script holds while and port-forward): the loop then reattaches at once. It stops no other process. Then it runs the health check
//     once more. With no such forward under a shell loop it stops nothing and fails with exit 8, asking for the loop.
//     When the health step fails for another reason, start the forward and run again with --skip-deploy.
//   - It never prints a secret: it prints no environment value and none of the output of garden or the suite (that goes to the logs).
//   - It waits for each command and has no signal handler. When you kill it, kill the garden or npm process that it started too. The lock
//     and the Garden mark then stay, and the next run removes them because the pid is gone. A garden that still runs does not hold them.
//   - The lock is the file of the --root, so use the same --root for every run.
//   - Garden also reads the files that git ignores (test reports, e2e/.auth, coverage), because garden.yaml does not exclude them. After a
//     suite ran in the main tree, the next deploy of the same commit builds a new image (3 to 4 minutes) and replaces the pod.
//
// The image rule. A Garden deploy runs the image <registry>/<name>:<version of the Build action> (garden.yaml). The deploy log names
// that version in the lines "Getting status for Build app-web (type container) at version v-xxxxxxxxxx" and "Building ...".
// After the deploy, the image of the deployment passes in one of these cases, checked in this order:
//   1. The log names a Build version, and the tag of the image is that version. (rule log-version)
//   2. The log has no Build version but says "Already deployed" (nothing to deploy), and the image is the one read before the deploy.
//      (rule already-deployed)
//   3. The log names no version and does not say "Already deployed", and the image is not the one read before the deploy. (rule changed)
// Every other case fails with exit 6, and the message names both images.
//
// The lock. The file holds the run id, the pid, the start time, the commit, the suite and the log folder of the run that has it.
// A second run that finds it refuses with exit 4 and says which run holds it. A lock whose pid is gone is stale: the next run says
// so, removes it and goes on. So is a lock that cannot be read and is older than a minute.
//
// Exit codes:
//   0  every step passed
//   1  the suite failed: a test failed, was flaky, was interrupted or did not run, or the suite command did not end with 0
//   2  usage error
//   3  refused before the lock: a setting is wrong, the suite script is missing, or the tree is not clean or not on the commit.
//      The same code when the tree changed while the run waited for a slot.
//   4  another run holds the lock
//   5  the deploy failed
//   6  the image check failed
//   7  the rollout failed
//   8  the health check failed
//   9  the main tree changed during the run
//   10 an unexpected error: a bug in this script, or a summary file that cannot be written
//   11 the slots cannot be used: the folder or its lock (refused before the deploy)
//   12 the full db suite failed or hung (and the E2E suite passed: when both fail, the code of the E2E suite wins)
// A run (not a dry run) prints one short line on stdout and nothing else: PASS, FAIL or REFUSED, the failed step with its exit code, and the
// path of summary.json. A usage error goes to stderr.

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DOCKER_TIMEOUT_MS, LATE_WAIT_MS, realDocker, removeRunContainersLate, vitestPidOf } from "./db-test-containers.mjs";
import { mainTree } from "./project-root.mjs";
import { STOP_GRACE_MS } from "./run-db-gate.mjs";
import { describeHolder as describeSlotHolder, releaseWhenProcessEnds, sleepSync, slotsDir, takeSlotSync } from "./test-slots.mjs";

export const USAGE = [
  "Usage: node scripts/github/garden-cycle.mjs [--sha <commit>] [--suite <npm script>] [--skip-deploy] [--skip-db] [--no-wait-for-slots] [--dry-run] [--out <dir>] [--root <dir>]",
  "  --sha <commit>   the commit that Garden must run (default: the HEAD of the main tree)",
  "  --suite <name>   the npm script of the suite (default: test:e2e)",
  "  --skip-deploy    suite only: no deploy, image, rollout or health step",
  "  --skip-db        no full db suite (for a short re-run that changed no db code)",
  "  --wait-for-slots  wait for a free slot before the deploy (the default); --no-wait-for-slots takes the Garden mark at once",
  "  --dry-run        print the steps and run nothing",
  "  --out <dir>      where deploy.log, suite.log and summary.json go (default: a new folder in the temp folder)",
  "  --root <dir>     the main tree (default: the main tree of the current directory)",
].join("\n");

// The main tree of the project of the current directory (project-root.mjs)
export const MAIN_TREE = mainTree();
/** The only kubectl context, namespace and deployment that this script uses. They are never options. */
export const GARDEN_CONTEXT = "dev-cluster";
/** Signal 0 only checks that the process exists. */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export const NAMESPACE = "app-dev";
export const DEPLOYMENT = "app-web";
/** The name of the Build action in garden.yaml. Its version is the tag of the image. */
export const BUILD_ACTION = "app-web";
/** The port forward of the orchestrator. The suite tests it by default (e2e/base-url.ts). */
export const PORT_FORWARD_URL = "http://localhost:3000";
export const HEALTH_URL = `${PORT_FORWARD_URL}/api/health`;
export const DEFAULT_SUITE = "test:e2e";
export const ROLLOUT_TIMEOUT = "300s";

// A step that runs longer than this is stopped. A closed lid does not count: the clock of a timeout does not run while the Mac sleeps.
const READ_TIMEOUT_MS = 60_000;
const DEPLOY_TIMEOUT_MS = 30 * 60_000;
const ROLLOUT_TIMEOUT_MS = 6 * 60_000;
const HEALTH_TIMEOUT_MS = 3 * 60_000;
const SUITE_TIMEOUT_MS = 60 * 60_000;
/** The full db suite takes about 22 minutes. The limit counts from the start of the db gate, a wait for a slot included. */
const DB_TIMEOUT_MS = 90 * 60_000;
/**
 * How long a stop waits for the EXIT= line. The worst case of the gate: its grace, then two rounds of cleanup (a list and a remove,
 * each with the docker limit), with the late wait between them, plus a margin.
 */
export const DB_STOP_MS = STOP_GRACE_MS + 4 * DOCKER_TIMEOUT_MS + LATE_WAIT_MS + 15_000;
const DB_POLL_MS = 1_000;

/**
 * @typedef {{ sha: string | null, suite: string, skipDeploy: boolean, skipDb: boolean, waitForSlots: boolean, dryRun: boolean, out: string | null, root: string }} Options
 * @typedef {{ status: number | null, signal?: string | null, stdout: string, stderr: string, error: string | null }} RunResult
 * @typedef {{ status: number | null, signal?: string | null, error: string | null }} LoggedResult
 * @typedef {{ code: number | null, timedOut: boolean, log: string }} DbResult  code is null when the gate ended with no EXIT line.
 * @typedef {object} Deps What the cycle needs from the outside. A test replaces all of it with fakes.
 * @property {(argv: string[], options?: { timeoutMs?: number }) => RunResult} run  Runs a command and keeps its output.
 * @property {(argv: string[], options: { cwd?: string, logFile: string, timeoutMs?: number }) => LoggedResult} runLogged  Runs a command and writes its output to a file.
 * @property {() => number} now  The time in milliseconds.
 * @property {number} pid  The pid that goes into the lock.
 * @property {(request: { owner: { pid: number, root: string, log: string, label: string }, wait: boolean, onWait: (text: string) => void }) => { id: string, waitedMs: number, overridden: string | null, freed: object[], release: () => void }} takeGardenMark  Takes the Garden run mark (test-slots.mjs). It waits for a free slot, and it throws when the folder of the slots cannot be used.
 * @property {(argv: string[], options: { cwd?: string, logFile: string }) => { pid: number, wait: (timeoutMs: number) => DbResult, stop: (timeoutMs: number) => void }} startDbGate  Starts the full db suite in the background and returns at once. wait blocks until the EXIT= line of the log (or the limit). stop sends SIGTERM and waits for the EXIT= line.
 * @property {(pid: number) => boolean} [pidAlive]  True while the process is alive (default: kill with signal 0). A test replaces it.
 * @property {(pid: number) => { removed: string[], error: string | null }} [removeDbContainers]  Removes the db test containers of the vitest run with this pid, and never throws (default: removeRunContainersLate with the real docker). A test replaces it.
 * @property {(pid: number) => boolean} isAlive  True when a process with this pid exists.
 * @property {Record<string, string | undefined>} env
 * @property {string} tmpdir  The folder of the logs when --out is not given.
 * @property {(line: string) => void} log
 * @property {(line: string) => void} error
 */

export const EXIT = { pass: 0, suite: 1, usage: 2, checks: 3, tree: 3, lock: 4, deploy: 5, image: 6, rollout: 7, health: 8, "tree-after": 9, error: 10, slots: 11, db: 12 };
/** The steps in the order they run. The summary lists them all. */
export const STEPS = ["checks", "tree", "lock", "slots", "deploy", "image", "rollout", "health", "suite", "db", "tree-after"];
/** A step that fails here is a refusal: nothing was deployed or run. */
const REFUSAL_STEPS = new Set(["checks", "tree", "lock", "slots"]);
const DEPLOY_STEPS = ["deploy", "image", "rollout", "health"];

const kubectl = (...args) => ["kubectl", "--context", GARDEN_CONTEXT, "-n", NAMESPACE, ...args];

/** Every command that the script runs, as an argument list. The dry run prints these, and the run executes these. */
export const command = {
  gitHead: (root) => ["git", "-C", root, "rev-parse", "HEAD"],
  gitResolve: (root, sha) => ["git", "-C", root, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
  gitStatus: (root) => ["git", "-C", root, "status", "--porcelain", "--untracked-files=normal"],
  image: () => kubectl("get", "deploy", DEPLOYMENT, "-o", "jsonpath={.spec.template.spec.containers[0].image}"),
  deploy: (root) => ["env", "-u", "NODE_OPTIONS", "garden", "deploy", "--root", root],
  rollout: () => kubectl("rollout", "status", `deploy/${DEPLOYMENT}`, `--timeout=${ROLLOUT_TIMEOUT}`),
  ready: () => kubectl("get", "deploy", DEPLOYMENT, "-o", "jsonpath={.status.readyReplicas}"),
  processes: () => ["ps", "-axo", "pid=,ppid=,command="],
  stop: (pid) => ["kill", "-TERM", String(pid)],
  health: () => ["curl", "-s", "--max-time", "10", "--retry", "10", "--retry-all-errors", "--retry-delay", "3", HEALTH_URL],
  suite: (suite) => ["env", "-u", "NODE_OPTIONS", "npm", "run", suite],
  dbGate: (root, logFile) => ["env", "-u", "NODE_OPTIONS", "node", path.join(root, "scripts", "github", "run-db-gate.mjs"), "--log", logFile],
};

/**
 * Finds the port forward processes of the forward loop in the output of `ps -axo pid=,ppid=,command=`. A line is picked
 * only when it is a kubectl port-forward with --context dev-cluster, -n <namespace>, svc/<deployment> and 3000:80, and its parent line is
 * a forward loop: a shell (sh, bash or zsh, with or without a path) started with -c whose script holds while and port-forward. Every other line is left alone. Returns the pids.
 * @param {string} psOutput
 * @returns {number[]}
 */
export function findForwardLoopChildren(psOutput) {
  const lines = new Map();
  for (const text of String(psOutput).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(text);
    if (match) lines.set(Number(match[1]), { ppid: Number(match[2]), argv: match[3].split(/\s+/) });
  }
  // A forward loop is a shell started with -c whose script holds while and the port-forward command. An interactive shell (-zsh) or
  // any other parent is not a loop: a forward under it is never stopped, because nothing would start it again.
  const isLoop = (argv) =>
    /^(?:.*\/)?(?:sh|bash|zsh)$/.test(argv[0]) && /^-[a-z]*c[a-z]*$/.test(argv[1] ?? "") && /(?:^|[\s;&|('"])while\s/.test(argv.slice(2).join(" ")) && argv.slice(2).includes("port-forward");
  const after = (argv, flag) => argv[argv.indexOf(flag) + 1];
  const pids = [];
  for (const [pid, line] of lines) {
    const argv = line.argv;
    if (!/^(?:.*\/)?kubectl$/.test(argv[0]) || !argv.includes("port-forward")) continue;
    if (after(argv, "--context") !== GARDEN_CONTEXT || after(argv, "-n") !== NAMESPACE) continue;
    if (!argv.includes(`svc/${DEPLOYMENT}`) || !argv.includes("3000:80")) continue;
    const parent = lines.get(line.ppid);
    if (parent && isLoop(parent.argv)) pids.push(pid);
  }
  return pids;
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line

const isInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/**
 * The options of a command line: the options, or { help: true }, or { error }.
 * @param {string[]} argv
 * @returns {Options | { help: true } | { error: string }}
 */
export function parseArgs(argv) {
  const options = { sha: null, suite: DEFAULT_SUITE, skipDeploy: false, skipDb: false, waitForSlots: true, dryRun: false, out: null, root: MAIN_TREE };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    let inline = null;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (equals > 0) {
      inline = arg.slice(equals + 1);
      arg = arg.slice(0, equals);
    }
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--dry-run" || arg === "--skip-deploy" || arg === "--skip-db" || arg === "--wait-for-slots" || arg === "--no-wait-for-slots") {
      if (inline !== null) return { error: `${arg} takes no value` };
      if (arg === "--dry-run") options.dryRun = true;
      else if (arg === "--skip-deploy") options.skipDeploy = true;
      else if (arg === "--skip-db") options.skipDb = true;
      else options.waitForSlots = arg === "--wait-for-slots";
      continue;
    }
    if (arg === "--sha" || arg === "--suite" || arg === "--out" || arg === "--root") {
      const value = inline ?? argv[(i += 1)];
      if (value === undefined || value === "" || (inline === null && value.startsWith("-"))) return { error: `${arg} needs a value` };
      if (arg === "--sha") {
        if (!/^[0-9a-f]{7,40}$/i.test(value)) return { error: "--sha must be a commit id of 7 to 40 hexadecimal characters" };
        options.sha = value.toLowerCase();
      } else if (arg === "--suite") {
        if (!/^[A-Za-z0-9][A-Za-z0-9:_.-]*$/.test(value)) return { error: "--suite must be the name of an npm script, for example test:e2e" };
        options.suite = value;
      } else if (arg === "--out") options.out = path.resolve(value);
      else options.root = path.resolve(value);
      continue;
    }
    return { error: arg.startsWith("-") ? `unknown option ${arg}` : `unexpected argument ${arg}` };
  }
  // A log folder inside the main tree would make the tree dirty. Only .garden/ is ignored by git.
  if (options.out && isInside(options.root, options.out) && !isInside(path.join(options.root, ".garden"), options.out)) {
    return { error: "--out must be a folder outside the main tree (or inside its .garden folder), so that the logs do not make the tree dirty" };
  }
  return options;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading the logs

/** The text without the ANSI color codes. Garden and Playwright write them when a color is forced. */
export function stripAnsi(text) {
  return text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g"), "");
}

/**
 * What the log of `garden deploy` says about the image: the version of the Build action (the tag of the image), the image that the
 * pod pulled, and whether Garden found nothing to deploy. A Garden log looks like this (colors left out):
 *   deploy.app-web  -> Getting status for Deploy app-web (type container) at version v-fb68f2c4e9...
 *   build.app-web   -> Getting status for Build app-web (type container) at version v-b1d969979b...
 *   deploy.app-web  -> [kubernetes] Deployment/app-web: Pulling image "registry.example.test/garden/app-dev/app-web:v-b1d969979b"
 * and, when nothing changed, only the Deploy line and "deploy.app-web -> Already deployed". Note that the Deploy version
 * (v-fb68f2c4e9) is not the tag of the image. Only the Build version is.
 * @returns {{ buildVersion: string | null, pulledImage: string | null, alreadyDeployed: boolean }}
 */
export function parseDeployLog(text) {
  const result = { buildVersion: null, pulledImage: null, alreadyDeployed: false };
  const build = new RegExp(`\\b(?:Build|Building) ${BUILD_ACTION} \\(type container\\) at version (v-[0-9A-Za-z]+)`);
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const version = build.exec(line);
    if (version) result.buildVersion = version[1];
    const pulled = /\bPulling image "([^"\s]+)"/.exec(line);
    if (pulled) result.pulledImage = pulled[1];
    if (/\bdeploy\.\S+\s.*\bAlready deployed\b/i.test(line)) result.alreadyDeployed = true;
  }
  return result;
}

/** The tag of an image name, or null: registry.example/name:v-123 gives v-123. A digest after @ is left out. */
export function imageTag(image) {
  const reference = String(image ?? "").split("@")[0];
  const colon = reference.lastIndexOf(":");
  return colon > reference.lastIndexOf("/") ? reference.slice(colon + 1) : null;
}

/**
 * The image rule (see the head of this file). `before` is the image read before the deploy, or null. `after` is the one read after
 * it. `log` is what parseDeployLog gives. Returns { ok, rule, tag, changed, message }.
 */
export function checkImage({ before, after, log }) {
  const tag = imageTag(after);
  const changed = before === null || before === undefined ? null : before !== after;
  const result = (ok, rule, message) => ({ ok, rule, tag, changed, message });
  if (!after) return result(false, null, "the image of the deployment is empty");
  if (log.buildVersion) {
    return tag === log.buildVersion
      ? result(true, "log-version", null)
      : result(false, "log-version", `the deployment runs ${after}, but the deploy log built version ${log.buildVersion}`);
  }
  if (log.alreadyDeployed) {
    return before && after === before
      ? result(true, "already-deployed", null)
      : result(false, "already-deployed", `the deploy log says Already deployed, but the image was ${before ?? "unknown"} before and is ${after} now`);
  }
  if (before && after !== before) return result(true, "changed", null);
  return result(false, "changed", `the deploy log names no build version and does not say Already deployed, and the image did not change (${after})`);
}

const COUNT_LINE = /^ {2}(\d+) (failed|interrupted|flaky|skipped|did not run|passed)(?: \(([^)]*)\))?\s*$/;
const ERRORS_LINE = /^ {2}(\d+) errors? (?:was|were) not a part of any test, see above for details\s*$/;
const RUNNING_LINE = /^\s*Running (\d+) tests? using \d+ workers?/;
const COUNT_KEY = { failed: "failed", interrupted: "interrupted", flaky: "flaky", skipped: "skipped", "did not run": "didNotRun", passed: "passed" };

/**
 * The counts of a Playwright run, from its output. The reporter ends the output with a summary like this (a count of 0 is left out):
 *     7 failed
 *       [backlog] > e2e/foo.spec.ts:12:5 > a test that failed
 *     102 did not run
 *     647 passed (5.2m)
 * A line "Running 756 tests using 4 workers" starts each run. The summary lines of a run are the last ones before the next one.
 * Returns null when the output holds no summary line (not a Playwright run, or one that stopped before its summary), else
 * { total, passed, failed, flaky, skipped, interrupted, didNotRun, errors, duration, baseUrl }. Two runs in one output are added up.
 */
export function parsePlaywrightCounts(text) {
  const clean = stripAnsi(text);
  const runs = [];
  let run = null;
  const open = () => {
    run = { total: null, counts: {}, errors: 0, duration: null };
    runs.push(run);
  };
  for (const line of clean.split(/\r?\n/)) {
    const running = RUNNING_LINE.exec(line);
    if (running) {
      open();
      run.total = Number(running[1]);
      continue;
    }
    const count = COUNT_LINE.exec(line);
    const errors = count ? null : ERRORS_LINE.exec(line);
    if (!count && !errors) continue;
    if (!run) open();
    if (count) {
      run.counts[COUNT_KEY[count[2]]] = Number(count[1]);
      if (count[2] === "passed") run.duration = count[3] ?? null;
    } else run.errors = Number(errors[1]);
  }
  const seen = runs.filter((candidate) => Object.keys(candidate.counts).length > 0 || candidate.errors > 0);
  if (seen.length === 0) return null;
  const sum = (key) => seen.reduce((total, candidate) => total + (candidate.counts[key] ?? 0), 0);
  const counts = {
    passed: sum("passed"),
    failed: sum("failed"),
    flaky: sum("flaky"),
    skipped: sum("skipped"),
    interrupted: sum("interrupted"),
    didNotRun: sum("didNotRun"),
  };
  const listed = Object.values(counts).reduce((total, value) => total + value, 0);
  const announced = seen.reduce((total, candidate) => total + (candidate.total ?? 0), 0);
  const base = /^Global setup: testing (\S+)/m.exec(clean);
  return {
    total: announced > 0 ? announced : listed,
    ...counts,
    errors: seen.reduce((total, candidate) => total + candidate.errors, 0),
    duration: seen.length === 1 ? seen[0].duration : null,
    baseUrl: base ? base[1] : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The lock

export const lockFile = (root) => path.join(root, ".garden", "garden-cycle.lock");

function readLock(file) {
  try {
    const holder = JSON.parse(readFileSync(file, "utf8"));
    return holder && typeof holder === "object" ? holder : null;
  } catch {
    return null;
  }
}

/** The run that holds a lock, in words. `holder` is the content of the lock file, or null when it cannot be read. */
export function describeHolder(holder) {
  if (!holder) return "a run whose lock file cannot be read";
  const parts = [`pid ${holder.pid}`, `started ${holder.startedAt}`];
  if (holder.suite) parts.push(`suite ${holder.suite}`);
  if (holder.out) parts.push(`logs in ${holder.out}`);
  return `run ${holder.run} (${parts.join(", ")})`;
}

// A lock that cannot be read is stale when it is older than this. A run writes the lock within a moment.
const UNREADABLE_LOCK_MS = 60_000;

function unlinkQuietly(file) {
  try {
    unlinkSync(file);
  } catch {
    // Gone already
  }
}

/** Creates the file with the flag wx, so that only one run can create it. False when it exists. */
function createExclusive(file, content) {
  let fd;
  try {
    fd = openSync(file, "wx");
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, content);
  } catch (error) {
    // A lock with no content would refuse every later run
    closeSync(fd);
    unlinkQuietly(file);
    throw error;
  }
  closeSync(fd);
  return true;
}

/**
 * Takes the lock. A lock is stale, and it is removed, when its pid is gone, or when it cannot be read and is older than a minute (the
 * note says so). The file is read again before it is removed: when another run took it in between, this run looks again and refuses.
 * Returns { ok: true, note, release } or { ok: false, holder, message }.
 */
export function takeLock({ file, owner, isAlive, now = Date.now() }) {
  mkdirSync(path.dirname(file), { recursive: true });
  let note = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (createExclusive(file, `${JSON.stringify(owner, null, 2)}\n`)) return { ok: true, note, release: () => releaseLock(file, owner.run) };
    const holder = readLock(file);
    // The run that held the lock may have released it just now: then try to create it again
    if (holder === null && !existsSync(file)) continue;
    const stale = holder ? Number.isInteger(holder.pid) && !isAlive(holder.pid) : ageOf(file, now) > UNREADABLE_LOCK_MS;
    if (stale && JSON.stringify(readLock(file)) === JSON.stringify(holder)) {
      note = holder
        ? `the lock of ${describeHolder(holder)} was stale: that process is gone. It was removed.`
        : "a lock file that cannot be read, and is older than a minute, was stale. It was removed.";
      unlinkQuietly(file);
      continue;
    }
    // The lock changed while this run looked at it: look again
    if (stale) continue;
    return {
      ok: false,
      holder,
      message: `another Garden run holds the lock: ${describeHolder(holder)}. Wait until it ends. If that run is dead, remove ${file}.`,
    };
  }
  return { ok: false, holder: null, message: `cannot take the lock ${file}: another run took it at the same time` };
}

/** How old a file is, in milliseconds. 0 when it cannot be read. */
function ageOf(file, now) {
  try {
    return now - statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Removes the lock file, but only when it can be read and this run owns it. */
function releaseLock(file, run) {
  const holder = readLock(file);
  if (!holder || holder.run !== run) return;
  unlinkQuietly(file);
}

// ---------------------------------------------------------------------------------------------------------------------
// Running commands. A test replaces these two with fakes (see runCycle), so no test needs Garden, a cluster or a network.

function describeError(error, program) {
  if (!error) return null;
  if (error.code === "ENOENT") return `${program} is not installed or not on the PATH`;
  if (error.code === "ETIMEDOUT") return "it ran too long and was stopped";
  return error.message;
}

/**
 * Runs a command and keeps its output. Returns { status, signal, stdout, stderr, error }. status is null when the command did not run
 * to its end.
 * @param {string[]} argv
 * @param {{ timeoutMs?: number }} [options]
 * @returns {RunResult}
 */
export function realRun(argv, { timeoutMs = READ_TIMEOUT_MS } = {}) {
  const result = spawnSync(argv[0], argv.slice(1), {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, signal: result.signal, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: describeError(result.error, argv[0]) };
}

/**
 * Runs a command and writes its output, stdout and stderr together, to a file. Returns { status, signal, error }.
 * @param {string[]} argv
 * @param {{ cwd?: string, logFile: string, timeoutMs?: number }} options
 * @returns {LoggedResult}
 */
export function realRunLogged(argv, { cwd, logFile, timeoutMs }) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "w");
  try {
    const result = spawnSync(argv[0], argv.slice(1), { cwd, timeout: timeoutMs, stdio: ["ignore", fd, fd] });
    return { status: result.status, signal: result.signal, error: describeError(result.error, argv[0]) };
  } finally {
    closeSync(fd);
  }
}

/** True when a process with this pid exists. A process of another user (EPERM) exists too. */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Takes the Garden run mark in the folder of the slots (test-slots.mjs). It waits for a free slot: this script runs its steps one after
 * the other, so the wait blocks. The mark is freed when the process ends, and by runCycle at the end of the run.
 * @type {Deps["takeGardenMark"]}
 */
export function realTakeGardenMark({ owner, wait, onWait }) {
  const mark = takeSlotSync({ dir: slotsDir(process.env), kind: "garden", owner, wait, onWait });
  releaseWhenProcessEnds(mark);
  return mark;
}

/** True when the process is a zombie (ended, and not yet collected by its parent). This script blocks, so it cannot collect it. */
function isZombie(pid) {
  const answer = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return answer.status !== 0 || /^Z/.test(answer.stdout.trim());
}

const EXIT_LINE = /^EXIT=(\d+)/m;

/**
 * Starts the full db suite in the background (run-db-gate.mjs writes its own log, and its last line is EXIT=<code>).
 * @type {Deps["startDbGate"]}
 */
export function realStartDbGate(argv, { cwd, logFile }, seams = {}) {
  const gone = seams.isZombie ?? isZombie;
  mkdirSync(path.dirname(logFile), { recursive: true });
  // The log of an earlier run in the same folder holds an EXIT= line. Without this, waitFor would read it as the end of this gate
  // and the cycle would end while the new gate still runs and writes into the run folder.
  rmSync(logFile, { force: true });
  const child = spawn(argv[0], argv.slice(1), { cwd, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  const readLog = seams.readLog ?? ((file) => readFileSync(file, "utf8"));
  const read = () => {
    try {
      return readLog(logFile);
    } catch {
      return "";
    }
  };
  const waitFor = (timeoutMs) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const log = read();
      const exit = EXIT_LINE.exec(log);
      if (exit) return { code: Number(exit[1]), timedOut: false, log };
      if (child.pid === undefined || gone(child.pid)) {
        // The gate may have written its EXIT line and ended between the read above and the check: read the log once more
        const last = read();
        const late = EXIT_LINE.exec(last);
        return { code: late ? Number(late[1]) : null, timedOut: false, log: last };
      }
      if (Date.now() >= end) return { code: null, timedOut: true, log };
      sleepSync(DB_POLL_MS);
    }
  };
  return {
    pid: child.pid ?? 0,
    wait: waitFor,
    stop: (timeoutMs) => {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        return;
      }
      waitFor(timeoutMs);
    },
  };
}

/**
 * What the log of the db gate says (run-db-gate.mjs): the files that hung, and the files that ended in another state than passed or
 * skipped. Lines: "HUNG <file>" and "END <file> <state> <ms>ms".
 * @returns {{ hung: string[], failed: string[], ended: number }}
 */
export function parseDbLog(text) {
  const hung = [];
  const failed = [];
  let ended = 0;
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const h = /^HUNG (\S.*)$/.exec(line);
    if (h) hung.push(h[1]);
    const e = /^END (\S+) (\S+) \d+ms$/.exec(line);
    if (e) {
      ended += 1;
      if (e[2] !== "passed" && e[2] !== "skipped" && !hung.includes(e[1])) failed.push(e[1]);
    }
  }
  return { hung, failed, ended };
}

/**
 * The verdict of the db suite: PASS only when the gate exited 0 and no file hung. A FAIL or HUNG names the files and the log.
 * @param {DbResult} result
 * @param {string} logFile
 */
export function judgeDbSuite(result, logFile) {
  const { hung, failed, ended } = parseDbLog(result.log);
  const names = (list) => `${list.slice(0, 5).join(", ")}${list.length > 5 ? `, ... (${list.length} files)` : ""}`;
  if (result.timedOut) return fail(`the full db suite did not end in ${Math.round(DB_TIMEOUT_MS / 60_000)} minutes${hung.length ? `. Hung: ${names(hung)}` : ""}. See ${logFile}`, EXIT.db);
  if (result.code === null) return fail(`the full db suite ended with no EXIT line. See ${logFile}`, EXIT.db);
  if (hung.length > 0) return fail(`the full db suite HUNG (exit ${result.code}): ${names(hung)}${failed.length ? `. Failed: ${names(failed)}` : ""}. See ${logFile}`, EXIT.db);
  if (result.code !== 0) return fail(`the full db suite FAILED (exit ${result.code})${failed.length ? `: ${names(failed)}` : ""}. See ${logFile}`, EXIT.db);
  return pass(`${ended} files passed`);
}

/** @returns {Deps} */
export function defaultDeps() {
  return {
    run: realRun,
    runLogged: realRunLogged,
    startDbGate: realStartDbGate,
    removeDbContainers: (pid) => removeRunContainersLate(pid, { docker: realDocker }),
    now: () => Date.now(),
    pid: process.pid,
    takeGardenMark: realTakeGardenMark,
    isAlive: isProcessAlive,
    env: process.env,
    tmpdir: os.tmpdir(),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers

const short = (sha) => (sha ? String(sha).slice(0, 7) : "unknown");
const firstLine = (text) => String(text ?? "").split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "";
const truncate = (text, length = 120) => (text.length > length ? `${text.slice(0, length)}...` : text);
const iso = (ms) => new Date(ms).toISOString();

/** An exit status in words. 127 is what env gives when it cannot find the program. */
const exitWords = (status) => (status === 127 ? "127 (the program was not found: is it installed and on the PATH?)" : String(status));

/** 252000 gives 4m12s. */
export function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

/** 2026-11-21T13:04:55.123Z at the commit 217051c gives 20261121T130455Z-217051c. */
export function makeRunId(ms, sha) {
  return `${iso(ms).replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${short(sha)}`;
}

/** A command as one line of text, for the dry run. An argument with a special character is put in single quotes. */
export function shellLine(argv) {
  return argv.map((arg) => (/^[A-Za-z0-9_@%+=:,./^-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`)).join(" ");
}

// ---------------------------------------------------------------------------------------------------------------------
// The dry run

/**
 * The lines of the dry run. It runs nothing.
 * @param {Options} options
 * @param {Pick<Deps, "tmpdir">} [deps]
 * @returns {string[]}
 */
export function describePlan(options, deps = defaultDeps()) {
  const root = options.root;
  const out = options.out ?? path.join(deps.tmpdir, "garden-cycle", "<run id>");
  const lines = [
    "garden-cycle dry run: no command is run and nothing is written.",
    `main tree: ${root}`,
    `commit:    ${options.sha ?? "the HEAD of the main tree"}`,
    `suite:     npm run ${options.suite}`,
    `logs:      ${out}`,
    `kubectl:   --context ${GARDEN_CONTEXT} -n ${NAMESPACE} (no other context is ever used)`,
    "The first step that fails stops the run.",
  ];
  const step = (number, name, text) => lines.push(`${String(number).padStart(2)}. ${name.padEnd(10)} ${text}`);
  const more = (text) => lines.push(`${" ".repeat(15)}${text}`);
  const skip = options.skipDeploy;
  step(1, "checks", `E2E_BASE_URL and BASE_URL are not set to another address than ${PORT_FORWARD_URL}; package.json has the script ${options.suite}`);
  step(2, "tree", `${shellLine(command.gitHead(root))}`);
  if (options.sha) more(`${shellLine(command.gitResolve(root, options.sha))}   (must be the HEAD)`);
  more(`${shellLine(command.gitStatus(root))}   (must print nothing)`);
  step(3, "lock", `${lockFile(root)}   (refused when another run holds it)`);
  step(
    4,
    "slots",
    options.waitForSlots
      ? `the Garden mark in ${slotsDir(process.env)}: waits while 2 db suites run (until at most 1 is left), then holds the mark to the end of the suite`
      : `the Garden mark in ${slotsDir(process.env)}: taken at once (--no-wait-for-slots), held to the end of the suite`
  );
  if (options.waitForSlots) more(`the reasons of a wait go to ${path.join(out, "slots.log")}; see who holds what: node scripts/github/test-slots.mjs`);
  step(5, "deploy", skip ? "skipped (--skip-deploy)" : `${shellLine(command.image())}   (the image before)`);
  if (!skip) more(`${shellLine(command.deploy(root))}   (output: ${path.join(out, "deploy.log")})`);
  step(6, "image", skip ? "skipped (--skip-deploy)" : `${shellLine(command.image())}   (the tag must be the Build version of the deploy log)`);
  step(7, "rollout", skip ? "skipped (--skip-deploy)" : shellLine(command.rollout()));
  step(8, "health", skip ? "skipped (--skip-deploy)" : shellLine(command.health()));
  if (!skip) {
    more("when it fails and the deployment is Ready (a forward that hangs on the old pod):");
    more(`${shellLine(command.ready())}   (readyReplicas)`);
    more(`${shellLine(command.processes())}   (find the kubectl port-forward children of a shell loop)`);
    more("kill -TERM <pid>   (each one, then the health check runs once more)");
  }
  step(9, "suite", `${shellLine(command.suite(options.suite))}   (output: ${path.join(out, "suite.log")})`);
  step(10, "db", options.skipDb ? "skipped (--skip-db)" : `${shellLine(command.dbGate(root, path.join(out, "db-suite.log")))}   (starts after the slots step, runs next to the deploy and the suite)`);
  step(11, "tree-after", "the same tree checks again: the tree must not change during the run");
  lines.push(`summary:   ${path.join(out, "summary.json")}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------
// The tree

/**
 * Checks the main tree: it is on the commit `want` (when given) and it is clean. Returns { ok, head, message }. head is the full
 * commit id of the HEAD, or null when git could not tell.
 */
export function checkTree({ run, root, want }) {
  const head = run(command.gitHead(root));
  if (head.status !== 0 || head.stdout.trim() === "") {
    return { ok: false, head: null, message: `cannot read the commit of ${root}: ${firstLine(head.error || head.stderr) || "no answer"}` };
  }
  const sha = head.stdout.trim();
  if (want) {
    // A full commit id needs no lookup. A short one is resolved by git.
    let wanted = want;
    if (!/^[0-9a-f]{40}$/.test(want)) {
      const resolved = run(command.gitResolve(root, want));
      if (resolved.status !== 0 || resolved.stdout.trim() === "") return { ok: false, head: sha, message: `${want} is not a commit of ${root}` };
      wanted = resolved.stdout.trim();
    }
    if (wanted !== sha) return { ok: false, head: sha, message: `the main tree is on ${short(sha)}, not on ${short(wanted)}. Check out that commit first.` };
  }
  const status = run(command.gitStatus(root));
  if (status.status !== 0) return { ok: false, head: sha, message: `cannot read the git status of ${root}: ${firstLine(status.error || status.stderr) || "no answer"}` };
  const changed = status.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (changed.length > 0) {
    const shown = changed.slice(0, 5).map((line) => line.trim());
    return { ok: false, head: sha, message: `the main tree is not clean: ${changed.length} changed path(s): ${shown.join(", ")}${changed.length > shown.length ? ", ..." : ""}` };
  }
  return { ok: true, head: sha, message: null };
}

// ---------------------------------------------------------------------------------------------------------------------
// The cycle

const pass = (detail, extra = {}) => ({ ok: true, detail, ...extra });
const fail = (detail, code) => ({ ok: false, detail, code });

/**
 * Runs the cycle. It runs every command through deps.run and deps.runLogged, so that a test can replace them.
 * Returns { code, line, summary }. It never throws: an unexpected error is a failed step with exit 10.
 * @param {Options} options
 * @param {Deps} deps
 */
export function runCycle(options, deps) {
  const { run, runLogged, now, env } = deps;
  const root = options.root;
  const startedMs = now();
  const steps = STEPS.map((name) => ({ name, result: "not-run" }));
  const stepOf = (name) => steps.find((candidate) => candidate.name === name);
  const state = { db: null, dbLog: null, head: null, runId: null, out: null, imageBefore: null, deployLog: null, image: null, counts: null, baseUrl: null, lock: null, mark: null };
  let failure = null;

  // After a stop: the containers of the gate's own vitest pid that its cleanup left. Returns text for the step detail, or "".
  const removeLeftoverContainers = (fallbackLog = "") => {
    try {
      let log = fallbackLog;
      try {
        log = readFileSync(state.dbLog, "utf8");
      } catch {
        // the log is gone: the log of the result is all there is
      }
      const pid = vitestPidOf(log);
      if (pid === null) return "";
      const outcome = (deps.removeDbContainers ?? ((target) => removeRunContainersLate(target, { docker: realDocker })))(pid);
      if (outcome.removed.length > 0) return `removed leftover db container: ${outcome.removed.join(", ")}`;
      return outcome.error ? `db container cleanup failed: ${outcome.error}` : "";
    } catch (error) {
      return `db container cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  /** True when the log names a vitest pid and that process is dead. A live vitest is still the gate's own run. */
  const gateVitestIsGone = (fallbackLog) => {
    try {
      let log = fallbackLog;
      try {
        log = readFileSync(state.dbLog, "utf8");
      } catch {
        // the log of the result is all there is
      }
      const pid = vitestPidOf(log);
      return pid !== null && !(deps.pidAlive ?? isPidAlive)(pid);
    } catch {
      return false;
    }
  };

  /** Runs one step. A step after a failure stays not-run, except one that asks to run anyway. */
  const attempt = (name, body, { anyway = false } = {}) => {
    if (failure && !anyway) return false;
    const step = stepOf(name);
    const t0 = now();
    let outcome;
    try {
      outcome = body(step);
    } catch (error) {
      outcome = fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`, EXIT.error);
    }
    step.startedAt = iso(t0);
    step.ms = now() - t0;
    step.result = outcome.ok ? "pass" : "fail";
    step.detail = outcome.detail;
    if (!outcome.ok && !failure) failure = { step: name, code: outcome.code ?? EXIT[name], message: outcome.detail };
    return outcome.ok;
  };

  try {
    attempt("checks", () => {
      const wrong = ["E2E_BASE_URL", "BASE_URL"].filter((name) => {
        const value = String(env[name] ?? "").trim().replace(/\/+$/, "");
        return value !== "" && value !== PORT_FORWARD_URL;
      });
      // The value is not printed: a URL may hold a password
      if (wrong.length > 0) return fail(`${wrong.join(" and ")} is set to another address than ${PORT_FORWARD_URL}. This run tests the port forward of Garden. Unset it and run again.`);
      let scripts;
      try {
        scripts = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
      } catch (error) {
        return fail(`cannot read package.json in ${root}: ${error.message}`);
      }
      if (typeof scripts[options.suite] !== "string") {
        const known = Object.keys(scripts).filter((name) => name.startsWith("test"));
        return fail(`package.json has no script ${options.suite}. Test scripts: ${known.join(", ") || "none"}`);
      }
      return pass("settings are right");
    });

    attempt("tree", () => {
      const tree = checkTree({ run, root, want: options.sha });
      state.head = tree.head;
      return tree.ok ? pass(`clean, on ${short(tree.head)}`) : fail(tree.message);
    });

    // The run id names the log folder, so it exists for a refused run too
    state.runId = makeRunId(startedMs, state.head);
    state.out = options.out ?? path.join(deps.tmpdir, "garden-cycle", state.runId);

    attempt("lock", () => {
      const taken = takeLock({
        file: lockFile(root),
        owner: { run: state.runId, pid: deps.pid, startedAt: iso(startedMs), sha: state.head, suite: options.suite, skipDeploy: options.skipDeploy, out: state.out },
        isAlive: deps.isAlive,
        now: now(),
      });
      if (!taken.ok) return fail(taken.message);
      state.lock = taken;
      return pass(taken.note ?? "taken");
    });

    // The Garden mark is held from here to the end of the suite. The wait for a free slot is the time of this step.
    attempt("slots", (step) => {
      const waitLog = path.join(state.out, "slots.log");
      let mark;
      try {
        mark = deps.takeGardenMark({
          owner: { pid: deps.pid, root, log: state.out, label: `garden-cycle ${options.suite}` },
          wait: options.waitForSlots,
          onWait: (text) => {
            mkdirSync(state.out, { recursive: true });
            appendFileSync(waitLog, `WAIT ${text}\n`);
          },
        });
      } catch (error) {
        return fail(`cannot use the test slots: ${error instanceof Error ? error.message : String(error)}. Fix that folder, or set ORKUS_TEST_SLOTS_DIR to one you own.`);
      }
      state.mark = mark;
      step.waitedMs = mark.waitedMs;
      if (existsSync(waitLog)) step.log = waitLog;
      // The tree may have changed while this run waited, and garden deploys the tree as it is when the wait ends
      if (mark.waitedMs > 0) {
        const again = checkTree({ run, root, want: state.head });
        if (!again.ok) return fail(`the main tree changed while this run waited for a slot: ${again.message}`, EXIT.tree);
      }
      const notes = [mark.waitedMs > 0 ? `taken after waiting ${formatDuration(mark.waitedMs)}` : "taken"];
      if (mark.overridden) notes.push(`not waiting (--no-wait-for-slots), although ${mark.overridden}`);
      if (mark.freed.length > 0) notes.push(`freed a stale slot: ${mark.freed.map(describeSlotHolder).join("; ")}`);
      return pass(`garden mark ${notes.join(". ")}`);
    });

    if (options.skipDeploy) for (const name of DEPLOY_STEPS) stepOf(name).result = "skipped";

    // The full db suite starts now, so that it runs next to the deploy and the E2E suite. The Garden mark is already held, so it
    // takes the one db slot that a Garden run allows, and it never waits for the mark.
    if (options.skipDb) stepOf("db").result = "skipped";
    else if (!failure) {
      state.dbLog = path.join(state.out, "db-suite.log");
      try {
        state.dbStartMs = now();
        state.db = deps.startDbGate(command.dbGate(root, state.dbLog), { cwd: root, logFile: state.dbLog });
      } catch (error) {
        state.dbStartError = `cannot start the full db suite: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    if (!options.skipDeploy) {
      attempt("deploy", (step) => {
        const before = run(command.image());
        state.imageBefore = before.status === 0 && before.stdout.trim() !== "" ? before.stdout.trim() : null;
        step.log = path.join(state.out, "deploy.log");
        const result = runLogged(command.deploy(root), { cwd: root, logFile: step.log, timeoutMs: DEPLOY_TIMEOUT_MS });
        step.exitCode = result.status;
        if (result.error) return fail(`garden deploy: ${result.error}. See ${step.log}`);
        if (result.status !== 0) {
          return fail(`garden deploy ${result.signal ? `was stopped by ${result.signal}` : `exited with ${exitWords(result.status)}`}. See ${step.log}`);
        }
        state.deployLog = parseDeployLog(readFileSync(step.log, "utf8"));
        return pass(state.deployLog.buildVersion ? `build version ${state.deployLog.buildVersion}` : state.deployLog.alreadyDeployed ? "already deployed" : "done");
      });

      attempt("image", () => {
        const answer = run(command.image());
        const after = answer.stdout.trim();
        if (answer.status !== 0 || after === "") return fail(`cannot read the image of ${DEPLOYMENT}: ${firstLine(answer.error || answer.stderr) || "empty answer"}`);
        const verdict = checkImage({ before: state.imageBefore, after, log: state.deployLog });
        state.image = { before: state.imageBefore, after, tag: verdict.tag, logVersion: state.deployLog.buildVersion, logImage: state.deployLog.pulledImage, rule: verdict.rule, changed: verdict.changed };
        return verdict.ok ? pass(`${verdict.tag} (rule ${verdict.rule})`) : fail(verdict.message);
      });

      attempt("rollout", () => {
        const answer = run(command.rollout(), { timeoutMs: ROLLOUT_TIMEOUT_MS });
        if (answer.status !== 0) return fail(`rollout status failed (${answer.error ?? `exit ${answer.status}`}): ${firstLine(answer.stderr || answer.stdout)}`);
        return pass(firstLine(answer.stdout));
      });

      attempt("health", () => {
        const check = () => {
          const answer = run(command.health(), { timeoutMs: HEALTH_TIMEOUT_MS });
          return { answer, failed: answer.status !== 0 };
        };
        const verdict = (answer, suffix = "") => {
          const body = answer.stdout.trim();
          let healthy = false;
          try {
            healthy = JSON.parse(body)?.status === "ok";
          } catch {
            healthy = false;
          }
          return healthy ? pass(`${body}${suffix}`) : fail(`${HEALTH_URL} did not answer {"status":"ok"}: ${truncate(body.replace(/\s+/g, " "))}`);
        };
        const first = check();
        if (!first.failed) return verdict(first.answer);
        const why = `no answer from ${HEALTH_URL} (${first.answer.error ?? `curl exit ${first.answer.status}`})`;
        const forwardLine = `while true; do kubectl --context ${GARDEN_CONTEXT} -n ${NAMESPACE} port-forward svc/${DEPLOYMENT} 3000:80; sleep 2; done`;
        const plain =
          `${why}. A deploy replaces the pod, and a port forward that is not in a loop dies with it. ` +
          `Run it again, in a loop: kubectl --context ${GARDEN_CONTEXT} -n ${NAMESPACE} port-forward svc/${DEPLOYMENT} 3000:80`;
        // A forward that hangs on the replaced pod: only when the new pod is Ready is the forward the suspect
        const ready = run(command.ready());
        if (ready.status !== 0 || !(Number.parseInt(ready.stdout.trim(), 10) >= 1)) return fail(plain);
        const listing = run(command.processes());
        const pids = listing.status === 0 ? findForwardLoopChildren(listing.stdout) : [];
        if (pids.length === 0) {
          return fail(
            `${why}. The pod is Ready, so the forward hangs on the replaced pod or does not run, and no kubectl port-forward under a shell loop was found, so nothing was stopped. ` +
              `Start the forward loop: ${forwardLine}`
          );
        }
        const stopped = [];
        const notStopped = [];
        for (const pid of pids) (run(command.stop(pid)).status === 0 ? stopped : notStopped).push(pid);
        const notes = notStopped.length > 0 ? ` (could not stop pid ${notStopped.join(", ")})` : "";
        const second = check();
        const restarted = `the port forward was restarted (stopped pid ${stopped.join(", ") || "none"}${notes})`;
        if (second.failed) {
          return fail(
            `${restarted} and health still failed: no answer from ${HEALTH_URL} (${second.answer.error ?? `curl exit ${second.answer.status}`}). ` +
              `Check that the loop is still running: ${forwardLine}`
          );
        }
        const again = verdict(second.answer, `; ${restarted}`);
        return again.ok ? again : fail(`${restarted} and health still failed: ${again.detail}`);
      });
    }

    attempt("suite", (step) => {
      step.log = path.join(state.out, "suite.log");
      const result = runLogged(command.suite(options.suite), { cwd: root, logFile: step.log, timeoutMs: SUITE_TIMEOUT_MS });
      if (result.error) return fail(`npm run ${options.suite}: ${result.error}. See ${step.log}`, EXIT.suite);
      const parsed = parsePlaywrightCounts(readFileSync(step.log, "utf8"));
      // The address that the suite tested is evidence of its own, so it is not part of the counts
      const { baseUrl = null, ...numbers } = parsed ?? {};
      const counts = parsed ? numbers : null;
      state.counts = counts;
      state.baseUrl = baseUrl;
      step.exitCode = result.status;
      const words = counts
        ? `${counts.passed} passed, ${counts.failed} failed, ${counts.flaky} flaky, ${counts.skipped} skipped${counts.didNotRun ? `, ${counts.didNotRun} did not run` : ""}${counts.interrupted ? `, ${counts.interrupted} interrupted` : ""}`
        : "no Playwright counts in the output";
      // A flaky test fails the run in this repo (failOnFlakyTests), so the exit code says it. The counts say it too, for a suite that does not.
      const bad = result.status !== 0 || (counts !== null && (counts.failed > 0 || counts.flaky > 0 || counts.interrupted > 0 || counts.didNotRun > 0 || counts.errors > 0));
      if (bad) {
        const how = result.signal
          ? `was stopped by ${result.signal}`
          : result.status !== 0
            ? `exited with ${exitWords(result.status)}`
            : "reported tests that failed, were flaky, were interrupted or did not run";
        return fail(`npm run ${options.suite} ${how}: ${words}. See ${step.log}`, EXIT.suite);
      }
      return pass(`${words}${counts?.duration ? ` (${counts.duration})` : ""}`);
    });

    if (stepOf("suite").result === "pass" || stepOf("suite").result === "fail") {
      // The db suite is judged after the E2E suite, also when that failed: the report then holds both results
      if (!options.skipDb) {
        attempt(
          "db",
          (step) => {
            step.log = state.dbLog;
            if (state.dbStartError) return fail(state.dbStartError, EXIT.db);
            // The limit counts from the start of the db gate, not from this call, which comes after the deploy and the E2E suite
            const result = state.db.wait(Math.max(0, state.dbStartMs + DB_TIMEOUT_MS - now()));
            state.dbDone = true;
            // A gate that hit the limit still holds its db slot and its Postgres container, so it is stopped before the mark goes
            let cleanup = "";
            if (result.timedOut) {
              state.db.stop(DB_STOP_MS);
              cleanup = removeLeftoverContainers(result.log);
            } else if (result.code === null && gateVitestIsGone(result.log)) {
              // A gate that ended with no EXIT line (for example after a SIGKILL) never ran its own cleanup
              cleanup = removeLeftoverContainers(result.log);
            }
            const verdict = judgeDbSuite(result, state.dbLog);
            step.exitCode = result.code;
            return cleanup ? { ...verdict, detail: `${verdict.detail}. ${cleanup}` } : verdict;
          },
          { anyway: true }
        );
      }
      attempt(
        "tree-after",
        () => {
          const tree = checkTree({ run, root, want: state.head });
          return tree.ok
            ? pass("unchanged")
            : fail(`the main tree changed during the run: ${tree.message}. The results do not describe ${short(state.head)}. Run again.`);
        },
        { anyway: true }
      );
    }
  } catch (error) {
    // Only the code outside a step can reach this (a step catches its own errors)
    failure ??= { step: STEPS.find((name) => stepOf(name).result === "not-run") ?? "tree-after", code: EXIT.error, message: `unexpected error: ${error instanceof Error ? error.message : String(error)}` };
  }

  // A db suite that no step has waited for is stopped, so that it removes its Postgres container before the mark goes
  if (state.db && !state.dbDone) {
    try {
      state.db.stop(DB_STOP_MS);
      const step = stepOf("db");
      const cleanup = removeLeftoverContainers();
      step.detail = cleanup ? `stopped: an earlier step failed. ${cleanup}` : "stopped: an earlier step failed";
      step.log = state.dbLog;
    } catch {
      // nothing more to do
    }
  }
  const finishedMs = now();
  const result = failure ? (REFUSAL_STEPS.has(failure.step) ? "refused" : "fail") : "pass";
  const summary = {
    script: "garden-cycle",
    run: state.runId,
    result,
    exitCode: failure ? failure.code : EXIT.pass,
    failedStep: failure ? failure.step : null,
    message: failure ? failure.message : null,
    sha: state.head,
    requestedSha: options.sha,
    root,
    context: GARDEN_CONTEXT,
    namespace: NAMESPACE,
    deployment: DEPLOYMENT,
    suite: options.suite,
    skipDeploy: options.skipDeploy,
    skipDb: options.skipDb,
    image: state.image,
    counts: state.counts,
    baseUrl: state.baseUrl,
    steps,
    startedAt: iso(startedMs),
    finishedAt: iso(finishedMs),
    ms: finishedMs - startedMs,
    out: state.out,
  };
  const summaryFile = path.join(state.out, "summary.json");
  let note = "";
  try {
    mkdirSync(state.out, { recursive: true });
    writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    note = ` The summary could not be written: ${error.message}`;
    if (!failure) Object.assign(summary, { result: "fail", exitCode: EXIT.error, failedStep: "summary", message: `cannot write ${summaryFile}` });
  } finally {
    // The summary is written before the lock goes, so that the next run never starts while a summary is missing
    state.mark?.release();
    state.lock?.release();
  }
  return { code: summary.exitCode, line: formatLine(summary, summaryFile) + note, summary };
}

/** The one short line that the script prints at the end. */
export function formatLine(summary, summaryFile) {
  const tail = `Summary: ${summaryFile}`;
  if (summary.result !== "pass") {
    const word = summary.result === "refused" ? "REFUSED" : "FAIL";
    return `garden-cycle ${word} at ${summary.failedStep} (exit ${summary.exitCode}): ${summary.message} ${tail}`;
  }
  const parts = [`garden-cycle PASS ${short(summary.sha)}`];
  if (summary.image) parts.push(`image ${summary.image.tag}`);
  // A run without a deploy says so: its PASS is no evidence of the build that Garden runs
  parts.push(...(summary.skipDeploy ? ["deploy skipped"] : ["rollout ok", "health ok"]));
  // A wait for a slot explains a long run
  parts.push(summary.skipDb ? "db suite skipped" : "db suite ok");
  const waited = summary.steps.find((step) => step.name === "slots")?.waitedMs ?? 0;
  if (waited >= 1000) parts.push(`slots waited ${formatDuration(waited)}`);
  const counts = summary.counts;
  const suite = counts
    ? `suite ${summary.suite}: ${counts.passed} passed, ${counts.failed} failed, ${counts.flaky} flaky, ${counts.skipped} skipped`
    : `suite ${summary.suite}: passed`;
  return `${parts.join(", ")}, ${suite} (${formatDuration(summary.ms)}). ${tail}`;
}

/**
 * Parses the command line, runs, prints and returns the exit code.
 * @param {string[]} argv
 * @param {Deps} [deps]
 */
export function main(argv, deps = defaultDeps()) {
  const options = parseArgs(argv);
  if (options.help) {
    deps.log(USAGE);
    return 0;
  }
  if (options.error) {
    deps.error(`${options.error}\n${USAGE}`);
    return EXIT.usage;
  }
  if (options.dryRun) {
    for (const line of describePlan(options, deps)) deps.log(line);
    return 0;
  }
  try {
    const result = runCycle(options, deps);
    deps.log(result.line);
    return result.code;
  } catch (error) {
    deps.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT.error;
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

if (isEntryPoint()) process.exitCode = main(process.argv.slice(2));
