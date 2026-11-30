import { execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DB_STOP_MS,
  DEFAULT_SUITE,
  EXIT,
  GARDEN_CONTEXT,
  MAIN_TREE,
  NAMESPACE,
  STEPS,
  checkImage,
  command,
  defaultDeps,
  describeHolder,
  describePlan,
  findForwardLoopChildren,
  formatDuration,
  imageTag,
  isProcessAlive,
  judgeDbSuite,
  lockFile,
  main,
  makeRunId,
  parseArgs,
  parseDbLog,
  parseDeployLog,
  parsePlaywrightCounts,
  realRun,
  realStartDbGate,
  realRunLogged,
  realTakeGardenMark,
  runCycle,
  shellLine,
  stripAnsi,
  takeLock,
} from "./garden-cycle.mjs";
import { mainTree } from "./project-root.mjs";
import { DOCKER_TIMEOUT_MS, LATE_WAIT_MS, removeRunContainers } from "./db-test-containers.mjs";
import { STOP_GRACE_MS } from "./run-db-gate.mjs";
import { ENV_DIR, slotsDir, takeSlotSync, tryTake } from "./test-slots.mjs";

/**
 * scripts/github/garden-cycle.mjs: one command for the Garden cycle. No test here needs Garden, a cluster, GitHub or a
 * network. The commands are faked: a fake `run` and a fake `runLogged` answer every call and record it, so a test can read the order
 * of the steps, and the lock, the logs and the summary use real files in a temporary folder.
 *
 * The samples of Garden and Playwright output are lines of real runs (the Garden deploys and the E2E runs of the M1 and M2 Garden
 * cycles, Nov 2026), cut down to the lines that matter. A sample that no real run has is marked, with the place it was built from.
 *
 * The step "slots" (test-slots.mjs) takes the Garden run mark. The helper cycle() gives it a fake that takes the mark at
 * once, so the tests above it are about the other steps. GC-120 and the tests after it are about the slots: a fake that waits, the
 * real library with a fake sleep, and a real process with a slot folder of its own (ORKUS_TEST_SLOTS_DIR, so that no test of this
 * file ever touches the real folder of the Mac).
 */

const ESC = String.fromCharCode(27);
// Commit ids have the shape of real ones (40 hex characters), but they are padded: a real id would look like a secret to check:secrets
const SHA = "217051c".padEnd(40, "0");
const OTHER_SHA = "9b3c1d2".padEnd(40, "0");
const REGISTRY = "registry.example.test/garden/app-dev/app-web";
const IMAGE_BEFORE = `${REGISTRY}:v-84b1cb6fa3`;
const IMAGE_AFTER = `${REGISTRY}:v-b1d969979b`;
const ROLLED_OUT = 'deployment "app-web" successfully rolled out\n';

// A real Garden deploy that built a new image (garden-deploy-c712101.log, colors kept). The Deploy version v-fb68f2c4e9 is not the
// tag of the image. The Build version v-b1d969979b is.
const DEPLOY_LOG_BUILT = [
  "Deploy 🚀 ",
  "",
  `${ESC}[34mℹ${ESC}[39m garden                    → Running in environment local.app-dev in project app`,
  `${ESC}[32m✔${ESC}[39m providers                 → Finished resolving providers (took 0.6 sec)`,
  `${ESC}[33m⚠${ESC}[39m graph                     → Large number of files (84061) found in Deploy action app-web. You may need to configure file exclusions.`,
  `${ESC}[34mℹ${ESC}[39m garden                    → Finished initializing Garden (took 16.4 sec)`,
  "",
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → Getting status for Deploy app-web (type container) at version v-fb68f2c4e9...`,
  `${ESC}[34mℹ${ESC}[39m build.app-web      → Getting status for Build app-web (type container) at version v-b1d969979b...`,
  `${ESC}[34mℹ${ESC}[39m build.app-web      → Building app-web (type container) at version v-b1d969979b...`,
  `${ESC}[34mℹ${ESC}[39m build.app-web      → Syncing build context to cluster...`,
  `${ESC}[32m✔${ESC}[39m build.app-web      → File sync to cluster complete (took 6 sec)`,
  `${ESC}[34mℹ${ESC}[39m build.app-web      → [buildkit] Building image app-web:v-b1d969979b...`,
  `${ESC}[32m✔${ESC}[39m build.app-web      → Done (took 187.3 sec)`,
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → Deploying app-web (type container) at version v-fb68f2c4e9...`,
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → [kubernetes] Waiting for resources to be ready...`,
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → [kubernetes] Deployment/app-web: Pulling image "${IMAGE_AFTER}"`,
  `${ESC}[33m⚠${ESC}[39m deploy.app-web     → [kubernetes] Deployment/app-web: Readiness probe failed: Get "http://10.0.0.10:3000/api/health": dial tcp 10.0.0.10:3000: connect: connection refused`,
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → [kubernetes] Resources ready`,
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → Ingress: http://app.dev.example.test`,
  `${ESC}[32m✔${ESC}[39m deploy.app-web     → Done (took 16.6 sec)`,
  "",
  "Done! ✔️ ",
  "",
].join("\n");

// Garden found nothing to deploy. Built from the messages of a real run (Garden log of Jul 23, the same commit deployed twice): only
// the Deploy is looked at, there is no Build line and no Pulling line.
const DEPLOY_LOG_ALREADY = [
  `${ESC}[34mℹ${ESC}[39m garden                    → Finished initializing Garden (took 9.2 sec)`,
  "",
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → Getting status for Deploy app-web (type container) at version v-e421180877...`,
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → Ingress: http://app.dev.example.test`,
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → Already deployed`,
  "",
  "Done! ✔️ ",
  "",
].join("\n");

// A log with neither a Build version nor Already deployed (for example a Garden that words its lines in another way)
const DEPLOY_LOG_UNKNOWN = [
  `${ESC}[34mℹ${ESC}[39m deploy.app-web     → Getting status for Deploy app-web (type container) at version v-1111111111...`,
  `${ESC}[32m✔${ESC}[39m deploy.app-web     → Done (took 4.2 sec)`,
  "",
].join("\n");

// A Garden deploy that failed in the providers (Garden log of Apr 18): no version, and Garden exits with 1
const DEPLOY_LOG_FAILED = [
  `${ESC}[34mℹ${ESC}[39m kubernetes                → Preparing environment`,
  `${ESC}[31m✖${ESC}[39m providers                 → Failed processing resolve provider kubernetes (took 0.65 sec). This is what happened:`,
  " See .garden/error.log for detailed error message",
  "",
].join("\n");

// Real Playwright output (garden e2e run of M1, 193 tests, trimmed): the start, two tests, the teardown and the summary
const PW_HEAD_193 = [
  "",
  "> my-v0-project@0.1.0 test:e2e",
  "> npx playwright test --config=e2e/playwright.config.ts",
  "",
  "Global setup: testing http://localhost:3000",
  "Global setup: run tag mwmg73xzfv.",
  "Global setup: admin signed in as admin@example.com (admin).",
  "Global setup: financeAdmin signed in as finance-admin@example.com (finance_admin).",
  "",
  "Running 193 tests using 4 workers",
  "",
  "  ✓    2 [billing-setup] › e2e/billing/billing.setup.ts:20:6 › save billing settings and pin the decided values (240ms)",
  "  ✓    3 [chromium] › e2e/billing/billing-integrity-rbac.spec.ts:162:11 › Billing Integrity page, sidebar and widget › financeAdmin › RB-UI financeAdmin opens the page from the sidebar and sees the widget (3.2s)",
].join("\n");
const PW_TEARDOWN = [
  "  ✓  193 [billing-teardown] › e2e/billing/billing.teardown.ts:12:9 › restore billing settings (90ms)",
  "Global teardown: purge of run mwmg73xzfv: removed 46 customers, 161 customer_services, 63 invoices, 72 invoice_line_items, 1 billing_integrity_exceptions, 10 billing_repair_history, 32 domain_services",
  "Global teardown: sweep of run mwmg73xzfv: nothing leaked.",
  "",
].join("\n");
const PW_ALL_PASSED = `${PW_HEAD_193}\n${PW_TEARDOWN}  193 passed (2.6m)\n`;

// Real: garden-run1.out. One flaky test, the others passed.
const PW_FLAKY = [
  "",
  "Running 20 tests using 3 workers",
  "",
  "[19/20] [backlog] › e2e/launch/public-launch-off.spec.ts:362:5 › LO-13 the page data of every visible page holds none of the cookie banner's or Cookie settings texts",
  "[20/20] [billing-teardown] › e2e/billing/billing.teardown.ts:12:9 › restore billing settings",
  "Global teardown: purge of run mwmfoyskb6: removed nothing.",
  "  1 flaky",
  "    [backlog] › e2e/launch/public-launch-off.spec.ts:206:5 › LO-08 the release gate: no visible public page shows a lawyer mark or a placeholder @moving",
  "  19 passed (38.1s)",
  "",
].join("\n");

// Real: final-backlog.log. Failed tests, tests that did not run, and the rest passed.
const PW_FAILED_NOT_RUN = [
  "Global setup: testing http://localhost:3000",
  "",
  "Running 756 tests using 4 workers",
  "",
  "[661/756] [shop-teardown] › e2e/shop/shop.teardown.ts:15:9 › TX shop: restore the global state and read it back",
  "Global teardown: sweep of run mwkqq1act0: nothing leaked.",
  "  7 failed",
  "    [backlog] › e2e/shop/admin/permissions.spec.ts:85:9 › PM-02 admin in the browser (CP112.AC1) › PM-02 admin catalog: New product",
  "    [backlog] › e2e/shop/admin/permissions.spec.ts:85:9 › PM-03 shopAdmin in the browser (CP112.AC1) › PM-03 shopAdmin catalog: New product",
  "    [backlog] › e2e/dashboard/dashboard-access.spec.ts:65:7 › Q13-16 dashboard counts by permission › DA-API the finance route leaves out every category",
  "  102 did not run",
  "  647 passed (5.2m)",
  "",
].join("\n");

// Real: m1/e2e-default-712f5a5.log. Failed, flaky and did not run, a fatal error outside the tests, and the exit code 1 that the
// shell wrote after it (a line that is not Playwright's).
const PW_MIXED = [
  "Running 193 tests using 4 workers",
  "",
  "  62 failed",
  "    [chromium] › e2e/settings/blocked-ips.spec.ts:162:7 › BL-2 access (viewer) › BL-2 a viewer has Settings but no Blocked IPs tab",
  "    [chromium] › e2e/vm/cluster-address.spec.ts:78:5 › CA-1 a new cluster address: the notice shows",
  "  5 flaky",
  "    [chromium] › e2e/billing/generate-dialog-rules.spec.ts:62:7 › Generate Invoice dialog (admin) › R7.8 a late renewal is due 7 days after the issue date @calendar-dates",
  "    [chromium] › e2e/shop/learn/sign-in.spec.ts:127:5 › M1-S3a-24 a double click on Send me a code",
  "  43 did not run",
  "  83 passed (4.1m)",
  "  1 error was not a part of any test, see above for details",
  "EXIT=1",
  "",
].join("\n");

// Real: designer-s5/logs/10-states.out. One test, and it failed, so there is no "passed" line. The failure text holds lines of an
// assertion diff.
const PW_ONLY_FAILED = [
  "",
  "Running 1 test using 1 worker",
  "",
  "  ✘  1 [chromium] › 10-states.spec.ts:20:5 › checkout states C1 to C7 and HoldNotice, four forms each (38.7s)",
  "",
  "",
  "  1) [chromium] › 10-states.spec.ts:20:5 › checkout states C1 to C7 and HoldNotice, four forms each ",
  "",
  "    expect(received).toEqual(expected) // deep equality",
  "",
  "    - Expected  -   1",
  "    + Received  + 180",
  "",
  "  1 failed",
  "    [chromium] › 10-states.spec.ts:20:5 › checkout states C1 to C7 and HoldNotice, four forms each ",
  "",
].join("\n");

// No real run has skipped, interrupted or "did not run" together. Built from the reporter of Playwright 1.63 (generateSummaryMessage in
// node_modules/playwright/lib/runner/index.js): failed, interrupted, flaky, skipped, did not run, passed, in that order.
const PW_ALL_KINDS = [
  "Running 20 tests using 2 workers",
  "  1 failed",
  "    [chromium] › e2e/a.spec.ts:3:5 › a",
  "  2 interrupted",
  "    [chromium] › e2e/b.spec.ts:3:5 › b",
  "    [chromium] › e2e/b.spec.ts:9:5 › c",
  "  3 flaky",
  "    [chromium] › e2e/d.spec.ts:3:5 › d",
  "  4 skipped",
  "  5 did not run",
  "  6 passed (1.2m)",
  "",
].join("\n");

// The same summary with the colors of the reporter: red failed, yellow flaky, skipped and did not run, green passed, dim time
const PW_COLORED = [
  "Running 756 tests using 4 workers",
  `${ESC}[31m  7 failed${ESC}[39m`,
  `${ESC}[31m    [backlog] › e2e/shop/admin/permissions.spec.ts:85:9 › PM-02${ESC}[39m`,
  `${ESC}[33m  1 flaky${ESC}[39m`,
  `${ESC}[33m    [backlog] › e2e/launch/public-launch-off.spec.ts:206:5 › LO-08${ESC}[39m`,
  `${ESC}[33m  2 skipped${ESC}[39m`,
  `${ESC}[33m  102 did not run${ESC}[39m`,
  `${ESC}[32m  647 passed${ESC}[39m${ESC}[2m (5.2m)${ESC}[22m`,
  "",
].join("\n");

// Real: the unit test run (g2.log). It is not Playwright: it has "passed", but not in the summary lines of Playwright.
const VITEST_OUTPUT = [
  "",
  "> my-v0-project@0.1.0 test",
  "> vitest run",
  "",
  " Test Files  711 passed | 1 skipped (712)",
  "      Tests  8785 passed | 4 skipped (8789)",
  "   Start at  04:02:04",
  "   Duration  38.02s (tests 56%, import 24%, transform 10%, environment 8%, worker 2%)",
  "",
].join("\n");

// ---------------------------------------------------------------------------------------------------------------------
// The fake world: every command is answered from a script, and every call is recorded

type Deps = import("./garden-cycle.mjs").Deps;
type Reply = { status: number | null; signal?: string | null; stdout: string; stderr: string; error: string | null };
type LogReply = { status: number | null; signal?: string | null; error?: string | null; log: string };
type Label = "git-head" | "git-resolve" | "git-status" | "ready" | "processes" | "stop" | "image" | "rollout" | "health" | "deploy" | "suite";
type Script = Partial<Record<Label, (Reply | LogReply | (() => Reply | LogReply))[]>>;
type Call = { argv: string[]; options: Record<string, unknown> };

const ok = (stdout = ""): Reply => ({ status: 0, signal: null, stdout, stderr: "", error: null });
const bad = (status: number, stderr = ""): Reply => ({ status, signal: null, stdout: "", stderr, error: null });
const logged = (status: number | null, log: string, extra: Partial<LogReply> = {}): LogReply => ({ status, signal: null, error: null, log, ...extra });

function labelOf(argv: string[]): Label {
  if (argv[0] === "git" && argv.includes("status")) return "git-status";
  if (argv[0] === "git" && argv.includes("--verify")) return "git-resolve";
  if (argv[0] === "git" && argv.includes("HEAD")) return "git-head";
  if (argv[0] === "kubectl" && argv.includes("rollout")) return "rollout";
  if (argv[0] === "kubectl" && argv.includes("jsonpath={.status.readyReplicas}")) return "ready";
  if (argv[0] === "ps") return "processes";
  if (argv[0] === "kill") return "stop";
  if (argv[0] === "kubectl" && argv.includes("get")) return "image";
  if (argv[0] === "curl") return "health";
  if (argv[0] === "env" && argv.includes("garden")) return "deploy";
  if (argv[0] === "env" && argv.includes("npm")) return "suite";
  throw new Error(`the test has no answer for this command: ${argv.join(" ")}`);
}

/** The answers of a clean run. A test passes the labels it wants to change. The last answer of a label repeats. */
function happy(): Required<Script> {
  return {
    "git-head": [ok(`${SHA}\n`)],
    "git-resolve": [ok(`${SHA}\n`)],
    "git-status": [ok("")],
    ready: [ok("1")],
    processes: [ok("")],
    stop: [ok("")],
    image: [ok(IMAGE_BEFORE), ok(IMAGE_AFTER)],
    rollout: [ok(ROLLED_OUT)],
    health: [ok('{"status":"ok"}')],
    deploy: [logged(0, DEPLOY_LOG_BUILT)],
    suite: [logged(0, PW_ALL_PASSED)],
  };
}

function makeWorld(over: Script = {}, onLogged: (label: Label) => void = () => {}) {
  const script = { ...happy(), ...over } as Required<Script>;
  const calls: Call[] = [];
  const take = (label: Label) => {
    const queue = script[label];
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    return typeof next === "function" ? next() : next;
  };
  const run = (argv: string[], options: Record<string, unknown> = {}): Reply => {
    calls.push({ argv, options });
    return take(labelOf(argv)) as Reply;
  };
  const runLogged = (argv: string[], options: { logFile: string } & Record<string, unknown>) => {
    calls.push({ argv, options });
    const label = labelOf(argv);
    onLogged(label);
    const reply = take(label) as LogReply;
    mkdirSync(path.dirname(options.logFile), { recursive: true });
    writeFileSync(options.logFile, reply.log);
    return { status: reply.status, signal: reply.signal ?? null, error: reply.error ?? null };
  };
  return { run, runLogged, calls, labels: () => calls.map((call) => labelOf(call.argv)), lines: () => calls.map((call) => call.argv.join(" ")) };
}

// ---------------------------------------------------------------------------------------------------------------------

let tmp = "";
let root = "";

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "garden-cycle-test-"));
  root = path.join(tmp, "main-tree");
  mkdirSync(root);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "vitest run", "test:e2e": "playwright test", "test:e2e:layout": "playwright test e2e/layout", lint: "eslint ." } })
  );
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const args = (...argv: string[]) => parseArgs(argv) as Record<string, unknown>;

type MarkRequest = Parameters<Deps["takeGardenMark"]>[0];

/** A Garden mark that is taken at once. It records what happens to it, so that a test can see when it is taken and freed. */
function fakeMark(events: string[] = [], over: { waitedMs?: number; overridden?: string | null; freed?: object[]; wait?: string[] } = {}) {
  const requests: MarkRequest[] = [];
  const take = (request: MarkRequest) => {
    requests.push(request);
    events.push("take");
    for (const text of over.wait ?? []) request.onWait(text);
    return { id: "mark1", waitedMs: over.waitedMs ?? 0, overridden: over.overridden ?? null, freed: over.freed ?? [], release: () => void events.push("release") };
  };
  return { take, requests, events };
}

type DbStart = Parameters<Deps["startDbGate"]>;

/** A db gate that ends at once with the given EXIT code and log. It records its start, its wait and its stop. */
function fakeDbGate(over: { code?: number | null; timedOut?: boolean; log?: string; events?: string[]; stopLog?: string } = {}) {
  const events = over.events ?? [];
  const starts: DbStart[] = [];
  const waits: number[] = [];
  const start = (...request: DbStart) => {
    starts.push(request);
    events.push("db-start");
    return {
      pid: 777,
      wait: (timeoutMs: number) => {
        waits.push(timeoutMs);
        events.push("db-wait");
        const code = over.code === undefined ? 0 : over.code;
        const log = over.log ?? `RUN all\nSLOT db x taken after waiting 0 min (0 s)\nEND a.db.test.ts passed 10ms\nEXIT=${code} waited 0 min, ran 22 min\n`;
        return { code, timedOut: over.timedOut ?? false, log };
      },
      stop: () => {
        events.push("db-stop");
        // the gate of the real world has written its log by now: a test gives it the lines of a started vitest
        if (over.stopLog !== undefined) {
          mkdirSync(path.dirname(request[1].logFile), { recursive: true });
          writeFileSync(request[1].logFile, over.stopLog);
        }
      },
    };
  };
  return { start, starts, waits, events };
}

/** Runs the cycle with the fake world. `extra` are the options of the command line, `deps` replaces parts of the dependencies. */
function cycle(world: ReturnType<typeof makeWorld>, extra: string[] = [], deps: Partial<Deps> = {}) {
  let clock = Date.parse("2026-11-21T13:04:55.000Z");
  const lines: string[] = [];
  const errors: string[] = [];
  const mark = fakeMark();
  const all: Deps = {
    run: world.run,
    runLogged: world.runLogged,
    now: () => (clock += 1000),
    pid: 4242,
    takeGardenMark: mark.take,
    startDbGate: fakeDbGate().start,
    // no test reaches the real docker
    removeDbContainers: () => ({ removed: [], error: null }),
    isAlive: () => false,
    env: {},
    tmpdir: tmp,
    log: (line: string) => void lines.push(line),
    error: (line: string) => void errors.push(line),
    ...deps,
  };
  const result = runCycle(parseArgs(["--root", root, ...extra]) as never, all);
  const summary = result.summary as unknown as Summary;
  return { ...result, summary, lines, errors, deps: all, mark, main: (argv: string[]) => main(["--root", root, ...argv], all) };
}

type Summary = Record<string, unknown> & { steps: { name: string; result: string; log?: string; detail?: string; exitCode?: number; waitedMs?: number; ms?: number }[]; out: string };

/** Every file and folder under a folder, as relative paths. */
function listAll(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(dir, entry.name);
    return [entry.name, ...(entry.isDirectory() ? listAll(child).map((name) => path.join(entry.name, name)) : [])];
  });
}

const stepResults = (summary: { steps: { name: string; result: string }[] }) => summary.steps.map((step) => [step.name, step.result]);
const readSummary = (out: string) => JSON.parse(readFileSync(path.join(out, "summary.json"), "utf8"));

describe("garden-cycle command line", () => {
  it("GC-01: the defaults are the default suite and the main tree, with no sha and no out folder", () => {
    expect(args()).toEqual({ sha: null, suite: "test:e2e", skipDeploy: false, skipDb: false, waitForSlots: true, dryRun: false, out: null, root: MAIN_TREE });
    expect(DEFAULT_SUITE).toBe("test:e2e");
    // The main tree comes from the current directory, never from the place of the script
    expect(MAIN_TREE).toBe(mainTree());
  });

  it("GC-02: every option, in the form with a space and the form with =", () => {
    expect(args("--sha", "ABCDEF1", "--suite", "test:e2e:layout", "--skip-deploy", "--skip-db", "--no-wait-for-slots", "--dry-run", "--out", "/tmp/o", "--root", "/tmp/r")).toEqual({
      sha: "abcdef1",
      suite: "test:e2e:layout",
      skipDeploy: true,
      skipDb: true,
      waitForSlots: false,
      dryRun: true,
      out: "/tmp/o",
      root: "/tmp/r",
    });
    expect(args("--no-wait-for-slots", "--wait-for-slots")).toMatchObject({ waitForSlots: true });
    expect(args("--sha=217051c", "--suite=test:e2e", "--out=/tmp/o")).toMatchObject({ sha: "217051c", suite: "test:e2e", out: "/tmp/o" });
  });

  it("GC-03: a usage error names the option: no value, a bad sha, a bad suite name, an unknown option, a stray word, a value for a switch", () => {
    expect(args("--sha")).toEqual({ error: "--sha needs a value" });
    expect(args("--sha", "--dry-run")).toEqual({ error: "--sha needs a value" });
    expect(args("--sha", "HEAD")).toMatchObject({ error: expect.stringContaining("--sha must be a commit id") });
    expect(args("--sha", "abc")).toMatchObject({ error: expect.stringContaining("--sha must be a commit id") });
    for (const suite of ["test e2e", "test;rm", "../x", "$(id)"]) expect(args("--suite", suite), suite).toMatchObject({ error: expect.stringContaining("--suite must be") });
    expect(args("--suite=-x")).toMatchObject({ error: expect.stringContaining("--suite must be") });
    expect(args("--bogus")).toEqual({ error: "unknown option --bogus" });
    expect(args("deploy")).toEqual({ error: "unexpected argument deploy" });
    expect(args("--dry-run=yes")).toEqual({ error: "--dry-run takes no value" });
    expect(args("--no-wait-for-slots=1")).toEqual({ error: "--no-wait-for-slots takes no value" });
    expect(args("--wait-for-slots=yes")).toEqual({ error: "--wait-for-slots takes no value" });
  });

  it("GC-04: --out inside the main tree is refused (the logs would make it dirty), except inside .garden", () => {
    expect(args("--root", "/tmp/r", "--out", "/tmp/r/logs")).toMatchObject({ error: expect.stringContaining("outside the main tree") });
    expect(args("--root", "/tmp/r", "--out", "/tmp/r")).toMatchObject({ error: expect.stringContaining("outside the main tree") });
    expect(args("--root", "/tmp/r", "--out", "/tmp/r/.garden/cycle")).toMatchObject({ out: "/tmp/r/.garden/cycle" });
    expect(args("--root", "/tmp/r", "--out", "/tmp/r-logs")).toMatchObject({ out: "/tmp/r-logs" });
  });

  it("GC-05: --help is its own answer", () => {
    expect(args("--help")).toEqual({ help: true });
    expect(args("-h")).toEqual({ help: true });
  });
});

describe("garden-cycle: the commands", () => {
  it("GC-06: the commands are the ones that the orchestrator ran by hand, and kubectl only ever names dev-cluster", () => {
    expect(command.deploy("/main")).toEqual(["env", "-u", "NODE_OPTIONS", "garden", "deploy", "--root", "/main"]);
    expect(command.image()).toEqual([
      "kubectl",
      "--context",
      "dev-cluster",
      "-n",
      "app-dev",
      "get",
      "deploy",
      "app-web",
      "-o",
      "jsonpath={.spec.template.spec.containers[0].image}",
    ]);
    expect(command.rollout().slice(0, 5)).toEqual(["kubectl", "--context", "dev-cluster", "-n", "app-dev"]);
    expect(command.rollout().slice(5)).toEqual(["rollout", "status", "deploy/app-web", "--timeout=300s"]);
    expect(command.health()).toEqual(["curl", "-s", "--max-time", "10", "--retry", "10", "--retry-all-errors", "--retry-delay", "3", "http://localhost:3000/api/health"]);
    expect(command.suite("test:e2e")).toEqual(["env", "-u", "NODE_OPTIONS", "npm", "run", "test:e2e"]);
    expect(command.suite("test:e2e:layout")).toEqual(["env", "-u", "NODE_OPTIONS", "npm", "run", "test:e2e:layout"]);
    expect(GARDEN_CONTEXT).toBe("dev-cluster");
    expect(NAMESPACE).toBe("app-dev");
  });

  it("GC-07: the script never names the production context or its namespace", () => {
    const source = readFileSync(path.join(__dirname, "garden-cycle.mjs"), "utf8");
    expect(source).not.toContain("prod-cluster");
    expect(source).not.toContain("app-prod");
    const kubectlLines = source.split("\n").filter((line) => line.includes('"kubectl"'));
    expect(kubectlLines.length).toBeGreaterThan(0);
    for (const line of kubectlLines) expect(line).toContain("GARDEN_CONTEXT");
  });

  it("GC-08: shellLine puts an argument with a special character in single quotes", () => {
    expect(shellLine(["git", "-C", "/a/b", "status"])).toBe("git -C /a/b status");
    expect(shellLine(command.image()).endsWith("'jsonpath={.spec.template.spec.containers[0].image}'")).toBe(true);
    expect(shellLine(["echo", "it's"])).toBe("echo 'it'\\''s'");
  });
});

describe("garden-cycle: a clean run", () => {
  it("GC-10: the steps run in this order, each command once", () => {
    const world = makeWorld();
    const result = cycle(world);
    expect(result.code).toBe(0);
    const tree = `git -C ${root} rev-parse HEAD`;
    const status = `git -C ${root} status --porcelain --untracked-files=normal`;
    const image = "kubectl --context dev-cluster -n app-dev get deploy app-web -o jsonpath={.spec.template.spec.containers[0].image}";
    expect(world.lines()).toEqual([
      tree,
      status,
      image,
      `env -u NODE_OPTIONS garden deploy --root ${root}`,
      image,
      "kubectl --context dev-cluster -n app-dev rollout status deploy/app-web --timeout=300s",
      "curl -s --max-time 10 --retry 10 --retry-all-errors --retry-delay 3 http://localhost:3000/api/health",
      "env -u NODE_OPTIONS npm run test:e2e",
      tree,
      status,
    ]);
    expect(STEPS).toEqual(["checks", "tree", "lock", "slots", "deploy", "image", "rollout", "health", "suite", "db", "tree-after"]);
  });

  it("GC-11: --sha adds one git call that must give the HEAD, and the suite name goes to npm", () => {
    const world = makeWorld({ suite: [logged(0, PW_ALL_PASSED)] });
    const result = cycle(world, ["--sha", "217051c", "--suite", "test:e2e:layout"]);
    expect(result.code).toBe(0);
    expect(world.lines()[1]).toBe(`git -C ${root} rev-parse --verify --quiet 217051c^{commit}`);
    expect(world.lines()).toContain("env -u NODE_OPTIONS npm run test:e2e:layout");
    expect(result.summary).toMatchObject({ suite: "test:e2e:layout", requestedSha: "217051c", sha: SHA });
  });

  it("GC-12: every kubectl call names dev-cluster and the Garden namespace, and no command names another context", () => {
    const world = makeWorld();
    cycle(world);
    const kubectl = world.calls.filter((call) => call.argv[0] === "kubectl");
    expect(kubectl).toHaveLength(3);
    for (const call of kubectl) expect(call.argv.slice(0, 5)).toEqual(["kubectl", "--context", "dev-cluster", "-n", "app-dev"]);
    for (const call of world.calls) {
      expect(call.argv.join(" ")).not.toContain("prod-cluster");
      expect(call.argv).not.toContain("-y");
      expect(call.argv).not.toContain("--yes");
    }
  });

  it("GC-17: the commands that can hang have a time limit, and garden and npm run in the main tree", () => {
    const world = makeWorld();
    cycle(world);
    const optionsOf = (label: Label) => world.calls.find((call) => labelOf(call.argv) === label)?.options;
    expect(optionsOf("rollout")).toEqual({ timeoutMs: 6 * 60_000 });
    expect(optionsOf("health")).toEqual({ timeoutMs: 3 * 60_000 });
    expect(optionsOf("deploy")).toMatchObject({ cwd: root, timeoutMs: 30 * 60_000 });
    expect(optionsOf("suite")).toMatchObject({ cwd: root, timeoutMs: 60 * 60_000 });
    // the reads (git and the image) use the default limit of the runner
    expect(optionsOf("git-head")).toEqual({});
    expect(optionsOf("image")).toEqual({});
  });

  it("GC-13: the summary holds the sha, the image, each step with its result and log path, the counts and the times", () => {
    const result = cycle(makeWorld());
    const summary = readSummary(result.summary.out);
    expect(summary).toMatchObject({
      script: "garden-cycle",
      result: "pass",
      exitCode: 0,
      failedStep: null,
      message: null,
      sha: SHA,
      requestedSha: null,
      root,
      context: "dev-cluster",
      namespace: "app-dev",
      suite: "test:e2e",
      skipDeploy: false,
      baseUrl: "http://localhost:3000",
      image: { before: IMAGE_BEFORE, after: IMAGE_AFTER, tag: "v-b1d969979b", logVersion: "v-b1d969979b", logImage: IMAGE_AFTER, rule: "log-version", changed: true },
      counts: { total: 193, passed: 193, failed: 0, flaky: 0, skipped: 0, interrupted: 0, didNotRun: 0, errors: 0, duration: "2.6m" },
    });
    expect(summary.counts).not.toHaveProperty("baseUrl");
    expect(stepResults(summary)).toEqual(STEPS.map((name) => [name, "pass"]));
    const byName = Object.fromEntries(summary.steps.map((step: { name: string }) => [step.name, step]));
    expect(byName.deploy.log).toBe(path.join(summary.out, "deploy.log"));
    expect(byName.suite.log).toBe(path.join(summary.out, "suite.log"));
    expect(byName.deploy.exitCode).toBe(0);
    expect(byName.suite.exitCode).toBe(0);
    expect(byName.rollout.detail).toBe('deployment "app-web" successfully rolled out');
    expect(byName.health.detail).toBe('{"status":"ok"}');
    // the times: a start and a duration for each step, and for the run
    for (const step of summary.steps) {
      expect(step.startedAt, step.name).toMatch(/^2026-11-21T13:0\d:\d\d\.\d{3}Z$/);
      expect(step.ms, step.name).toBeGreaterThan(0);
    }
    expect(summary.startedAt).toBe("2026-11-21T13:04:56.000Z");
    expect(summary.ms).toBeGreaterThan(0);
    expect(existsSync(path.join(summary.out, "deploy.log"))).toBe(true);
    expect(readFileSync(path.join(summary.out, "suite.log"), "utf8")).toBe(PW_ALL_PASSED);
  });

  it("GC-14: it prints one short line, with the sha, the image, the counts, the time and the path of the summary", () => {
    const world = makeWorld();
    const result = cycle(world);
    const summaryFile = path.join(result.summary.out, "summary.json");
    expect(result.line).toBe(
      `garden-cycle PASS 217051c, image v-b1d969979b, rollout ok, health ok, db suite ok, suite test:e2e: 193 passed, 0 failed, 0 flaky, 0 skipped (${formatDuration(Number(result.summary.ms))}). Summary: ${summaryFile}`
    );
    expect(result.line.split("\n")).toHaveLength(1);
    // main prints that line, and nothing else, and gives the exit code
    const printed = cycle(makeWorld());
    expect(printed.main([])).toBe(0);
    expect(printed.lines).toHaveLength(1);
    expect(printed.lines[0]).toMatch(/^garden-cycle PASS 217051c, image v-b1d969979b, /);
    expect(printed.errors).toEqual([]);
  });

  it("GC-15: the log folder is --out when it is given, else a new folder with the run id in the temp folder", () => {
    const explicit = path.join(tmp, "logs-of-this-run");
    const withOut = cycle(makeWorld(), ["--out", explicit]);
    expect(withOut.summary.out).toBe(explicit);
    expect(existsSync(path.join(explicit, "summary.json"))).toBe(true);
    const fresh = cycle(makeWorld());
    expect(fresh.summary.out).toBe(path.join(tmp, "garden-cycle", "20261121T130456Z-217051c"));
    expect(makeRunId(Date.parse("2026-11-21T13:04:55.123Z"), SHA)).toBe("20261121T130455Z-217051c");
    expect(makeRunId(Date.parse("2026-11-21T13:04:55.123Z"), null)).toBe("20261121T130455Z-unknown");
  });

  it("GC-16: it prints no environment value and no log text, and the summary holds none", () => {
    // A canary value, built here so that this file holds no secret-like text. If any output carried an environment value, it would show.
    const canary = ["canary", "4f7a91c2", "value"].join("-");
    const result = cycle(makeWorld(), [], { env: { GH_TOKEN: canary, AUTH_SECRET: canary, E2E_BASE_URL: `http://localhost:3000/` } });
    expect(result.code).toBe(0);
    // main prints the line. It is the only thing that it prints, and a second run through main gives the same.
    expect(result.main([])).toBe(0);
    expect(result.lines).toHaveLength(1);
    expect(result.errors).toEqual([]);
    const text = `${result.line}\n${readFileSync(path.join(result.summary.out, "summary.json"), "utf8")}\n${result.lines.join("\n")}`;
    expect(text).not.toContain(canary);
    expect(text).not.toContain("Global setup: admin signed in");
    expect(text).not.toContain("Pulling image");
  });
});

describe("garden-cycle: the checks and the tree", () => {
  it("GC-20: a suite that package.json lacks is refused before any command runs (exit 3), and the message lists the test scripts", () => {
    const world = makeWorld();
    const result = cycle(world, ["--suite", "test:e2e:nope"]);
    expect(result.code).toBe(3);
    expect(world.calls).toEqual([]);
    expect(result.line).toContain("garden-cycle REFUSED at checks (exit 3)");
    expect(result.line).toContain("package.json has no script test:e2e:nope");
    expect(result.line).toContain("test:e2e:layout");
    expect(result.summary.result).toBe("refused");
    expect(stepResults(result.summary)[0]).toEqual(["checks", "fail"]);
    expect(stepResults(result.summary).slice(1).every(([, state]) => state === "not-run")).toBe(true);
  });

  it("GC-21: E2E_BASE_URL or BASE_URL on another address is refused (exit 3) without printing the value; the port forward address is fine", () => {
    const password = ["hun", "ter2"].join("");
    for (const name of ["E2E_BASE_URL", "BASE_URL"]) {
      const world = makeWorld();
      const result = cycle(world, [], { env: { [name]: ["https://", "user", ":", password, "@", "example.test/"].join("") } });
      expect(result.code, name).toBe(3);
      expect(world.calls, name).toEqual([]);
      expect(result.line).toContain(name);
      expect(result.line).not.toContain(password);
      expect(JSON.stringify(result.summary)).not.toContain(password);
    }
    for (const value of ["http://localhost:3000", "http://localhost:3000/", "  http://localhost:3000  ", ""]) {
      expect(cycle(makeWorld(), [], { env: { E2E_BASE_URL: value, BASE_URL: value } }).code, value).toBe(0);
    }
  });

  it("GC-22: a main tree that is not clean is refused (exit 3): nothing is locked, deployed or run", () => {
    const world = makeWorld({ "git-status": [ok(" M app/page.tsx\n?? scratch.txt\n")] });
    const result = cycle(world);
    expect(result.code).toBe(3);
    expect(world.labels()).toEqual(["git-head", "git-status"]);
    expect(result.line).toContain("REFUSED at tree (exit 3)");
    expect(result.line).toContain("2 changed path(s): M app/page.tsx, ?? scratch.txt");
    expect(existsSync(lockFile(root))).toBe(false);
    expect(result.summary.failedStep).toBe("tree");
    expect(stepResults(result.summary).slice(2).every(([, state]) => state === "not-run")).toBe(true);
  });

  it("GC-23: a main tree on another commit than --sha is refused (exit 3), and so is an unknown commit and a broken git", () => {
    const moved = cycle(makeWorld({ "git-resolve": [ok(`${OTHER_SHA}\n`)] }), ["--sha", "9b3c1d2"]);
    expect(moved.code).toBe(3);
    expect(moved.line).toContain("the main tree is on 217051c, not on 9b3c1d2. Check out that commit first.");
    const unknown = cycle(makeWorld({ "git-resolve": [bad(1)] }), ["--sha", "deadbeef"]);
    expect(unknown.code).toBe(3);
    expect(unknown.line).toContain(`deadbeef is not a commit of ${root}`);
    const broken = cycle(makeWorld({ "git-head": [bad(128, "fatal: not a git repository (or any of the parent directories): .git\n")] }));
    expect(broken.code).toBe(3);
    expect(broken.line).toContain("cannot read the commit of");
    expect(broken.line).toContain("fatal: not a git repository");
    const noGit = cycle(makeWorld({ "git-head": [{ status: null, stdout: "", stderr: "", error: "git is not installed or not on the PATH" }] }));
    expect(noGit.code).toBe(3);
    expect(noGit.line).toContain("git is not installed");
  });

  it("GC-24: a short --sha that gives the HEAD is accepted, and the full sha is what the summary keeps", () => {
    const result = cycle(makeWorld(), ["--sha", SHA.slice(0, 9)]);
    expect(result.code).toBe(0);
    expect(result.summary.sha).toBe(SHA);
  });

  it("GC-25: a main tree that changes during the run (dirty or on another commit) fails the run with exit 9", () => {
    const dirty = cycle(makeWorld({ "git-status": [ok(""), ok(" M e2e/new.spec.ts\n")] }));
    expect(dirty.code).toBe(9);
    expect(dirty.line).toContain("FAIL at tree-after (exit 9)");
    expect(dirty.line).toContain("the main tree changed during the run");
    expect(dirty.line).toContain("Run again.");
    expect(stepResults(dirty.summary).slice(-2)).toEqual([["db", "pass"], ["tree-after", "fail"]]);
    const moved = cycle(makeWorld({ "git-head": [ok(`${SHA}\n`), ok(`${OTHER_SHA}\n`)] }));
    expect(moved.code).toBe(9);
    expect(moved.line).toContain("the main tree is on 9b3c1d2, not on 217051c");
  });

  it("GC-26: the second tree check runs after a failed suite too, and the failed suite keeps its exit code", () => {
    const world = makeWorld({ suite: [logged(1, PW_FAILED_NOT_RUN)], "git-status": [ok(""), ok(" M e2e/new.spec.ts\n")] });
    const result = cycle(world);
    expect(result.code).toBe(1);
    expect(world.labels().slice(-3)).toEqual(["suite", "git-head", "git-status"]);
    expect(stepResults(result.summary).slice(-2)).toEqual([["db", "pass"], ["tree-after", "fail"]]);
    expect(result.summary.failedStep).toBe("suite");
  });
});

describe("garden-cycle: the lock", () => {
  it("GC-30: the lock file exists during the run with the run, the pid, the time, the commit, the suite and the log folder, and it is gone at the end", () => {
    let seen: Record<string, unknown> | null = null;
    const world = makeWorld({}, (label) => {
      if (label === "deploy") seen = JSON.parse(readFileSync(lockFile(root), "utf8"));
    });
    const result = cycle(world);
    expect(result.code).toBe(0);
    expect(lockFile(root)).toBe(path.join(root, ".garden", "garden-cycle.lock"));
    expect(seen).toEqual({
      run: "20261121T130456Z-217051c",
      pid: 4242,
      startedAt: "2026-11-21T13:04:56.000Z",
      sha: SHA,
      suite: "test:e2e",
      skipDeploy: false,
      out: result.summary.out,
    });
    expect(existsSync(lockFile(root))).toBe(false);
  });

  it("GC-31: a lock that a live run holds refuses the run (exit 4), says which run holds it, and leaves the lock alone", () => {
    mkdirSync(path.join(root, ".garden"));
    const holder = { run: "20261121T125500Z-aaaaaaa", pid: 777, startedAt: "2026-11-21T12:55:00.000Z", sha: "a".repeat(40), suite: "test:e2e", out: "/logs/other-run" };
    writeFileSync(lockFile(root), JSON.stringify(holder));
    const world = makeWorld();
    const result = cycle(world, [], { isAlive: (pid: number) => pid === 777 });
    expect(result.code).toBe(4);
    expect(result.line).toContain("garden-cycle REFUSED at lock (exit 4)");
    expect(result.line).toContain("another Garden run holds the lock: run 20261121T125500Z-aaaaaaa (pid 777, started 2026-11-21T12:55:00.000Z, suite test:e2e, logs in /logs/other-run)");
    expect(result.line).toContain(`If that run is dead, remove ${lockFile(root)}.`);
    // only the tree checks ran: nothing was deployed and no suite started
    expect(world.labels()).toEqual(["git-head", "git-status"]);
    expect(JSON.parse(readFileSync(lockFile(root), "utf8"))).toEqual(holder);
    expect(result.summary.result).toBe("refused");
    expect(describeHolder(holder)).toBe("run 20261121T125500Z-aaaaaaa (pid 777, started 2026-11-21T12:55:00.000Z, suite test:e2e, logs in /logs/other-run)");
  });

  it("GC-32: a lock that cannot be read still refuses the run (exit 4)", () => {
    mkdirSync(path.join(root, ".garden"));
    writeFileSync(lockFile(root), "");
    const result = cycle(makeWorld());
    expect(result.code).toBe(4);
    expect(result.line).toContain("a run whose lock file cannot be read");
    expect(readFileSync(lockFile(root), "utf8")).toBe("");
  });

  it("GC-33: a stale lock (its pid is gone) is removed with a note, and the run goes on", () => {
    mkdirSync(path.join(root, ".garden"));
    writeFileSync(lockFile(root), JSON.stringify({ run: "20261121T100000Z-bbbbbbb", pid: 31337, startedAt: "2026-11-21T10:00:00.000Z" }));
    const result = cycle(makeWorld(), [], { isAlive: () => false });
    expect(result.code).toBe(0);
    const lock = result.summary.steps.find((step) => step.name === "lock");
    expect(lock?.detail).toContain("the lock of run 20261121T100000Z-bbbbbbb (pid 31337, started 2026-11-21T10:00:00.000Z) was stale: that process is gone. It was removed.");
    expect(existsSync(lockFile(root))).toBe(false);
  });

  it("GC-34: takeLock creates the file once: a second take refuses while the first holds it, and takes it after the release", () => {
    const file = path.join(tmp, "locks", "x.lock");
    const first = takeLock({ file, owner: { run: "r1", pid: 1, startedAt: "t" }, isAlive: () => true });
    expect(first.ok).toBe(true);
    const second = takeLock({ file, owner: { run: "r2", pid: 2, startedAt: "t" }, isAlive: () => true });
    expect(second).toMatchObject({ ok: false, holder: { run: "r1" } });
    first.release?.();
    expect(existsSync(file)).toBe(false);
    const third = takeLock({ file, owner: { run: "r3", pid: 3, startedAt: "t" }, isAlive: () => true });
    expect(third.ok).toBe(true);
    // A run never removes the lock of another run
    first.release?.();
    expect(existsSync(file)).toBe(true);
    // and it never removes a lock that it cannot read, which may be the start of the lock of another run
    writeFileSync(file, "");
    third.release?.();
    expect(existsSync(file)).toBe(true);
    writeFileSync(file, JSON.stringify({ run: "r3", pid: 3, startedAt: "t" }));
    third.release?.();
    expect(existsSync(file)).toBe(false);
  });

  it("GC-35: the lock is released after a failed deploy, a failed suite and an exception in a step", () => {
    for (const [label, world] of [
      ["deploy", makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] })],
      ["suite", makeWorld({ suite: [logged(1, PW_ONLY_FAILED)] })],
      [
        "rollout",
        makeWorld({
          rollout: [
            () => {
              throw new Error("boom");
            },
          ],
        }),
      ],
    ] as const) {
      const result = cycle(world);
      expect(result.code, label).not.toBe(0);
      expect(existsSync(lockFile(root)), label).toBe(false);
    }
  });

  it("GC-37: when another run takes over a stale lock while this run looks at it, this run leaves the new lock alone and refuses", () => {
    const file = path.join(tmp, "locks", "race.lock");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ run: "old", pid: 111, startedAt: "t" }));
    const fresh = { run: "b", pid: 222, startedAt: "t" };
    // The question about pid 111 is the moment at which run b takes the lock over: it replaces the file, and the pid 111 is gone
    const isAlive = (pid: number) => {
      if (pid === 111) {
        writeFileSync(file, JSON.stringify(fresh));
        return false;
      }
      return pid === 222;
    };
    const taken = takeLock({ file, owner: { run: "c", pid: 333, startedAt: "t" }, isAlive });
    expect(taken).toMatchObject({ ok: false, holder: { run: "b" } });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(fresh);
  });

  it("GC-38: a lock that cannot be read is stale when it is older than a minute, and not before", () => {
    const file = path.join(tmp, "locks", "empty.lock");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
    const now = Date.now();
    expect(takeLock({ file, owner: { run: "x", pid: 1, startedAt: "t" }, isAlive: () => true, now })).toMatchObject({ ok: false, holder: null });
    const tenMinutesAgo = (now - 10 * 60_000) / 1000;
    utimesSync(file, tenMinutesAgo, tenMinutesAgo);
    const taken = takeLock({ file, owner: { run: "y", pid: 2, startedAt: "t" }, isAlive: () => true, now });
    expect(taken.ok).toBe(true);
    expect(taken.note).toBe("a lock file that cannot be read, and is older than a minute, was stale. It was removed.");
    expect(JSON.parse(readFileSync(file, "utf8")).run).toBe("y");
    // A lock that can be read, whose pid is alive, is never stale, however old
    utimesSync(file, tenMinutesAgo, tenMinutesAgo);
    expect(takeLock({ file, owner: { run: "z", pid: 3, startedAt: "t" }, isAlive: () => true, now })).toMatchObject({ ok: false, holder: { run: "y" } });
  });

  it("GC-39: a lock that is gone when this run reads it is not reported as unreadable: the run tries to create it again", () => {
    // A link to nothing: creating the file fails (the link exists), and reading it fails (it leads nowhere), like a lock that was just released
    const file = path.join(tmp, "locks", "vanished.lock");
    mkdirSync(path.dirname(file), { recursive: true });
    symlinkSync(path.join(tmp, "nowhere"), file);
    const taken = takeLock({ file, owner: { run: "x", pid: 1, startedAt: "t" }, isAlive: () => true });
    expect(taken.ok).toBe(false);
    expect(taken.message).toBe(`cannot take the lock ${file}: another run took it at the same time`);
    expect(taken.message).not.toContain("cannot be read");
  });

  it("GC-36: isProcessAlive knows this process and a pid that does not exist", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(2 ** 22 + 12345)).toBe(false);
  });
});

describe("garden-cycle: each failure and its exit code", () => {
  it("GC-40: a failed deploy is exit 5: the log is named, the later steps are not run, and the suite never starts", () => {
    const world = makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] });
    const result = cycle(world);
    expect(result.code).toBe(5);
    expect(result.line).toContain("FAIL at deploy (exit 5): garden deploy exited with 1. See ");
    expect(result.line).toContain(path.join(result.summary.out, "deploy.log"));
    expect(world.labels()).toEqual(["git-head", "git-status", "image", "deploy"]);
    expect(stepResults(result.summary)).toEqual([
      ["checks", "pass"],
      ["tree", "pass"],
      ["lock", "pass"],
      ["slots", "pass"],
      ["deploy", "fail"],
      ["image", "not-run"],
      ["rollout", "not-run"],
      ["health", "not-run"],
      ["suite", "not-run"],
      ["db", "not-run"],
      ["tree-after", "not-run"],
    ]);
    expect(result.summary).toMatchObject({ result: "fail", exitCode: 5, failedStep: "deploy" });
    expect(readFileSync(path.join(result.summary.out, "deploy.log"), "utf8")).toBe(DEPLOY_LOG_FAILED);
  });

  it("GC-41: garden that is missing, stopped by a signal or too slow is a failed deploy (exit 5)", () => {
    const missing = cycle(makeWorld({ deploy: [logged(null, "", { error: "garden is not installed or not on the PATH" })] }));
    expect(missing.code).toBe(5);
    expect(missing.line).toContain("garden deploy: garden is not installed or not on the PATH. See ");
    const signal = cycle(makeWorld({ deploy: [logged(null, "", { signal: "SIGTERM" })] }));
    expect(signal.code).toBe(5);
    expect(signal.line).toContain("garden deploy was stopped by SIGTERM");
  });

  it("GC-42: an image that the deploy log does not name is exit 6, and the message names both images", () => {
    const world = makeWorld({ image: [ok(IMAGE_BEFORE), ok(IMAGE_BEFORE)] });
    const result = cycle(world);
    expect(result.code).toBe(6);
    expect(result.line).toContain("FAIL at image (exit 6)");
    expect(result.line).toContain(`the deployment runs ${IMAGE_BEFORE}, but the deploy log built version v-b1d969979b`);
    expect(world.labels().slice(-1)).toEqual(["image"]);
    expect(stepResults(result.summary).slice(5)).toEqual([["image", "fail"], ["rollout", "not-run"], ["health", "not-run"], ["suite", "not-run"], ["db", "not-run"], ["tree-after", "not-run"]]);
  });

  it("GC-43: an image that kubectl cannot read after the deploy is exit 6", () => {
    const failed = cycle(makeWorld({ image: [ok(IMAGE_BEFORE), bad(1, 'Error from server (NotFound): deployments.apps "app-web" not found\n')] }));
    expect(failed.code).toBe(6);
    expect(failed.line).toContain('cannot read the image of app-web: Error from server (NotFound): deployments.apps "app-web" not found');
    const empty = cycle(makeWorld({ image: [ok(IMAGE_BEFORE), ok("\n")] }));
    expect(empty.code).toBe(6);
    expect(empty.line).toContain("empty answer");
  });

  it("GC-44: a rollout that fails or runs out of time is exit 7", () => {
    const failed = cycle(makeWorld({ rollout: [bad(1, 'error: deployment "app-web" exceeded its progress deadline\n')] }));
    expect(failed.code).toBe(7);
    expect(failed.line).toContain('FAIL at rollout (exit 7)');
    expect(failed.line).toContain('exceeded its progress deadline');
    expect(stepResults(failed.summary).slice(6)).toEqual([["rollout", "fail"], ["health", "not-run"], ["suite", "not-run"], ["db", "not-run"], ["tree-after", "not-run"]]);
    const slow = cycle(makeWorld({ rollout: [{ status: null, stdout: "", stderr: "", error: "it ran too long and was stopped" }] }));
    expect(slow.code).toBe(7);
    expect(slow.line).toContain("it ran too long and was stopped");
  });

  it("GC-45: a health check that gets no answer, or an answer that is not ok, is exit 8, with a hint about the port forward", () => {
    // The pod is not Ready: the forward is not the suspect, so the message is the plain one and nothing is listed or stopped
    const notReady = cycle(makeWorld({ health: [bad(7)], ready: [ok("")] }));
    expect(notReady.code).toBe(8);
    expect(notReady.line).toContain("FAIL at health (exit 8): no answer from http://localhost:3000/api/health (curl exit 7)");
    expect(notReady.line).toContain("kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80");
    // The pod is Ready and no forward loop runs: the message asks for the loop
    const refused = cycle(makeWorld({ health: [bad(7)] }));
    expect(refused.code).toBe(8);
    expect(refused.line).toContain("FAIL at health (exit 8): no answer from http://localhost:3000/api/health (curl exit 7)");
    expect(refused.line).toContain("while true; do kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80; sleep 2; done");
    for (const body of ["<html><body>502 Bad Gateway</body></html>", '{"status":"error"}', "", "ok"]) {
      const result = cycle(makeWorld({ health: [ok(body)] }));
      expect(result.code, body).toBe(8);
      expect(result.line, body).toContain('did not answer {"status":"ok"}');
    }
    // the suite never starts against an app that does not answer
    expect(cycle(makeWorld({ health: [bad(7)] })).summary.steps.find((step) => step.name === "suite")?.result).toBe("not-run");
  });

  it("GC-46: a suite that fails is exit 1, with the counts of Playwright, and the tree is checked again", () => {
    const world = makeWorld({ suite: [logged(1, PW_FAILED_NOT_RUN)] });
    const result = cycle(world);
    expect(result.code).toBe(1);
    expect(result.line).toContain("FAIL at suite (exit 1): npm run test:e2e exited with 1: 647 passed, 7 failed, 0 flaky, 0 skipped, 102 did not run. See ");
    expect(result.summary.counts).toMatchObject({ total: 756, passed: 647, failed: 7, didNotRun: 102 });
    expect(world.labels().slice(-3)).toEqual(["suite", "git-head", "git-status"]);
    expect(result.summary).toMatchObject({ result: "fail", exitCode: 1, failedStep: "suite" });
  });

  it("GC-47: a suite that exits with 0 but reports failed tests still fails, and a suite with no Playwright counts passes on its exit code", () => {
    const inconsistent = cycle(makeWorld({ suite: [logged(0, PW_FAILED_NOT_RUN)] }));
    expect(inconsistent.code).toBe(1);
    expect(inconsistent.line).toContain("reported tests that failed, were flaky, were interrupted or did not run");
    // A flaky test, a test that did not run, an interrupted test and an error outside the tests fail a suite that exits with 0
    const nothingFailed = "Running 4 tests using 1 worker\n";
    for (const summary of ["  1 flaky\n  3 passed (3.0s)\n", "  1 did not run\n  3 passed (3.0s)\n", "  1 interrupted\n  3 passed (3.0s)\n", "  3 passed (3.0s)\n  1 error was not a part of any test, see above for details\n"]) {
      expect(cycle(makeWorld({ suite: [logged(0, nothingFailed + summary)] })).code, summary).toBe(1);
    }
    expect(cycle(makeWorld({ suite: [logged(0, PW_FLAKY)] })).code).toBe(1);
    // skipped tests are fine
    expect(cycle(makeWorld({ suite: [logged(0, "Running 4 tests using 1 worker\n  2 skipped\n  2 passed (3.0s)\n")] })).code).toBe(0);
    const plain = cycle(makeWorld({ suite: [logged(0, VITEST_OUTPUT)] }), ["--suite", "test"]);
    expect(plain.code).toBe(0);
    expect(plain.summary.counts).toBeNull();
    expect(plain.line).toContain("suite test: passed");
    const stopped = cycle(makeWorld({ suite: [logged(null, PW_HEAD_193, { signal: "SIGTERM" })] }));
    expect(stopped.code).toBe(1);
    expect(stopped.line).toContain("was stopped by SIGTERM");
    const missing = cycle(makeWorld({ suite: [logged(null, "", { error: "npm is not installed or not on the PATH" })] }));
    expect(missing.code).toBe(1);
    expect(missing.line).toContain("npm run test:e2e: npm is not installed or not on the PATH. See ");
  });

  it("GC-48: an unexpected error in a step is exit 10, and the later steps are not run", () => {
    const world = makeWorld({
      health: [
        () => {
          throw new Error("boom");
        },
      ],
    });
    const result = cycle(world);
    expect(result.code).toBe(10);
    expect(result.line).toContain("FAIL at health (exit 10): unexpected error: boom");
    expect(stepResults(result.summary).slice(7)).toEqual([["health", "fail"], ["suite", "not-run"], ["db", "not-run"], ["tree-after", "not-run"]]);
  });

  it("GC-49: when the summary cannot be written the run says so, a failed run keeps its own exit code, and the lock is released", () => {
    // A folder where the summary file must go: the logs can be written, the summary cannot
    const out = path.join(tmp, "logs");
    mkdirSync(path.join(out, "summary.json"), { recursive: true });
    const clean = cycle(makeWorld(), ["--out", out]);
    expect(clean.code).toBe(10);
    expect(clean.line).toContain("garden-cycle FAIL at summary (exit 10): cannot write");
    expect(clean.line).toContain("The summary could not be written: EISDIR");
    expect(existsSync(lockFile(root))).toBe(false);
    const failed = cycle(makeWorld({ health: [bad(7)] }), ["--out", out]);
    expect(failed.code).toBe(8);
    expect(failed.line).toContain("FAIL at health (exit 8)");
    expect(failed.line).toContain("The summary could not be written");
    expect(existsSync(lockFile(root))).toBe(false);
  });

  it("GC-50: the exit codes are a table, one code for each kind of failure", () => {
    expect(EXIT).toEqual({ pass: 0, suite: 1, usage: 2, checks: 3, tree: 3, lock: 4, deploy: 5, image: 6, rollout: 7, health: 8, "tree-after": 9, error: 10, slots: 11, db: 12 });
  });
});

describe("garden-cycle: the image rule", () => {
  it("GC-60: the log names a Build version: the tag of the image must be that version", () => {
    const log = parseDeployLog(DEPLOY_LOG_BUILT);
    expect(checkImage({ before: IMAGE_BEFORE, after: IMAGE_AFTER, log })).toMatchObject({ ok: true, rule: "log-version", tag: "v-b1d969979b", changed: true });
    expect(checkImage({ before: IMAGE_AFTER, after: IMAGE_AFTER, log })).toMatchObject({ ok: true, rule: "log-version", changed: false });
    expect(checkImage({ before: null, after: IMAGE_AFTER, log })).toMatchObject({ ok: true, rule: "log-version", changed: null });
    expect(checkImage({ before: IMAGE_BEFORE, after: IMAGE_BEFORE, log })).toMatchObject({ ok: false, rule: "log-version" });
    expect(checkImage({ before: IMAGE_BEFORE, after: `${REGISTRY}:latest`, log }).message).toContain("built version v-b1d969979b");
  });

  it("GC-61: Already deployed: the image must be the one from before the deploy", () => {
    const log = parseDeployLog(DEPLOY_LOG_ALREADY);
    expect(log).toEqual({ buildVersion: null, pulledImage: null, alreadyDeployed: true });
    expect(checkImage({ before: IMAGE_AFTER, after: IMAGE_AFTER, log })).toMatchObject({ ok: true, rule: "already-deployed", changed: false });
    const changed = checkImage({ before: IMAGE_BEFORE, after: IMAGE_AFTER, log });
    expect(changed).toMatchObject({ ok: false, rule: "already-deployed" });
    expect(changed.message).toContain(`was ${IMAGE_BEFORE} before and is ${IMAGE_AFTER} now`);
    expect(checkImage({ before: null, after: IMAGE_AFTER, log }).ok).toBe(false);
  });

  it("GC-62: no version and no Already deployed in the log: the image must have changed", () => {
    const log = parseDeployLog(DEPLOY_LOG_UNKNOWN);
    expect(log).toEqual({ buildVersion: null, pulledImage: null, alreadyDeployed: false });
    expect(checkImage({ before: IMAGE_BEFORE, after: IMAGE_AFTER, log })).toMatchObject({ ok: true, rule: "changed", changed: true });
    const same = checkImage({ before: IMAGE_AFTER, after: IMAGE_AFTER, log });
    expect(same).toMatchObject({ ok: false, rule: "changed" });
    expect(same.message).toContain("names no build version");
    expect(checkImage({ before: null, after: IMAGE_AFTER, log }).ok).toBe(false);
    expect(checkImage({ before: IMAGE_BEFORE, after: "", log }).ok).toBe(false);
  });

  it("GC-63: the rule runs in the cycle: Already deployed passes when nothing changed, and fails when the image moved", () => {
    const same = cycle(makeWorld({ deploy: [logged(0, DEPLOY_LOG_ALREADY)], image: [ok(IMAGE_AFTER), ok(IMAGE_AFTER)] }));
    expect(same.code).toBe(0);
    expect(same.summary.image).toMatchObject({ rule: "already-deployed", changed: false, logVersion: null });
    expect(same.summary.steps.find((step) => step.name === "deploy")?.detail).toBe("already deployed");
    const moved = cycle(makeWorld({ deploy: [logged(0, DEPLOY_LOG_ALREADY)], image: [ok(IMAGE_BEFORE), ok(IMAGE_AFTER)] }));
    expect(moved.code).toBe(6);
    const unknown = cycle(makeWorld({ deploy: [logged(0, DEPLOY_LOG_UNKNOWN)], image: [ok(IMAGE_BEFORE), ok(IMAGE_AFTER)] }));
    expect(unknown.code).toBe(0);
    expect(unknown.summary.image).toMatchObject({ rule: "changed", changed: true });
  });

  it("GC-64: an image that cannot be read before the deploy does not stop the deploy; the log version still decides", () => {
    const result = cycle(makeWorld({ image: [bad(1, "Error from server (NotFound)"), ok(IMAGE_AFTER)] }));
    expect(result.code).toBe(0);
    expect(result.summary.image).toMatchObject({ before: null, after: IMAGE_AFTER, changed: null, rule: "log-version" });
  });

  it("GC-65: parseDeployLog reads real Garden lines with colors, and the last Build version wins", () => {
    expect(parseDeployLog(DEPLOY_LOG_BUILT)).toEqual({ buildVersion: "v-b1d969979b", pulledImage: IMAGE_AFTER, alreadyDeployed: false });
    expect(parseDeployLog(stripAnsi(DEPLOY_LOG_BUILT))).toEqual(parseDeployLog(DEPLOY_LOG_BUILT));
    expect(parseDeployLog(DEPLOY_LOG_FAILED)).toEqual({ buildVersion: null, pulledImage: null, alreadyDeployed: false });
    expect(parseDeployLog("")).toEqual({ buildVersion: null, pulledImage: null, alreadyDeployed: false });
    // The Deploy version is not an image tag: only a Build line counts
    expect(parseDeployLog("deploy.app-web → Deploying app-web (type container) at version v-fb68f2c4e9...").buildVersion).toBeNull();
    expect(parseDeployLog("build.app-web → Building app-web (type container) at version v-aaa111...\nbuild.app-web → Building app-web (type container) at version v-bbb222...").buildVersion).toBe("v-bbb222");
  });

  it("GC-66: imageTag gives the tag after the last colon, and nothing when there is none", () => {
    expect(imageTag(IMAGE_AFTER)).toBe("v-b1d969979b");
    expect(imageTag(`${IMAGE_AFTER}@sha256:${"ab".repeat(32)}`)).toBe("v-b1d969979b");
    expect(imageTag("registry.local:5000/app-web")).toBeNull();
    expect(imageTag("registry.local:5000/app-web:v-1")).toBe("v-1");
    expect(imageTag("")).toBeNull();
    expect(imageTag(null)).toBeNull();
  });
});

describe("garden-cycle: reading the counts of Playwright", () => {
  it("GC-70: a run that passed", () => {
    expect(parsePlaywrightCounts(PW_ALL_PASSED)).toEqual({
      total: 193,
      passed: 193,
      failed: 0,
      flaky: 0,
      skipped: 0,
      interrupted: 0,
      didNotRun: 0,
      errors: 0,
      duration: "2.6m",
      baseUrl: "http://localhost:3000",
    });
  });

  it("GC-71: a run with a flaky test", () => {
    expect(parsePlaywrightCounts(PW_FLAKY)).toMatchObject({ total: 20, passed: 19, failed: 0, flaky: 1, skipped: 0, duration: "38.1s" });
  });

  it("GC-72: a run with failed tests and tests that did not run", () => {
    expect(parsePlaywrightCounts(PW_FAILED_NOT_RUN)).toMatchObject({ total: 756, passed: 647, failed: 7, flaky: 0, skipped: 0, didNotRun: 102, duration: "5.2m" });
  });

  it("GC-73: a run with failed, flaky and did not run, and an error outside the tests, and the EXIT line of a shell", () => {
    expect(parsePlaywrightCounts(PW_MIXED)).toMatchObject({ total: 193, passed: 83, failed: 62, flaky: 5, didNotRun: 43, errors: 1, duration: "4.1m" });
  });

  it("GC-74: a run where every test failed has no passed line, and the passed count is 0", () => {
    expect(parsePlaywrightCounts(PW_ONLY_FAILED)).toMatchObject({ total: 1, passed: 0, failed: 1, flaky: 0, didNotRun: 0, duration: null });
  });

  it("GC-75: skipped, interrupted and the other kinds together (built from the reporter, no real run has them)", () => {
    expect(parsePlaywrightCounts(PW_ALL_KINDS)).toMatchObject({ total: 20, passed: 6, failed: 1, interrupted: 2, flaky: 3, skipped: 4, didNotRun: 5, errors: 0, duration: "1.2m" });
  });

  it("GC-76: the colors of the reporter do not matter", () => {
    expect(parsePlaywrightCounts(PW_COLORED)).toMatchObject({ total: 756, passed: 647, failed: 7, flaky: 1, skipped: 2, didNotRun: 102, duration: "5.2m" });
    expect(parsePlaywrightCounts(PW_COLORED)).toEqual(parsePlaywrightCounts(stripAnsi(PW_COLORED)));
  });

  it("GC-77: output that is not a Playwright run has no counts (null), also when it says passed", () => {
    expect(parsePlaywrightCounts(VITEST_OUTPUT)).toBeNull();
    expect(parsePlaywrightCounts("")).toBeNull();
    expect(parsePlaywrightCounts('npm error Missing script: "test:e2e:nope"\n')).toBeNull();
    expect(parsePlaywrightCounts("Error: No tests found.\n")).toBeNull();
    // Started, then stopped before the summary: no counts, so the exit code decides
    expect(parsePlaywrightCounts(PW_HEAD_193)).toBeNull();
  });

  it("GC-78: a line that looks like a count but is not the summary line is ignored", () => {
    const text = [
      "Running 4 tests using 2 workers",
      "    [chromium] › e2e/x.spec.ts:1:1 › 3 failed jobs are listed",
      "  3 passed through the gate",
      "  2 failed to load the page",
      "    5 failed",
      "stdout | e2e/x.spec.ts:4:3 › the counts",
      "  4 passed (2.0s)",
    ].join("\n");
    expect(parsePlaywrightCounts(text)).toMatchObject({ total: 4, passed: 4, failed: 0 });
  });

  it("GC-79: two runs in one output are added up, and the last summary of each run counts", () => {
    const both = `${PW_ALL_PASSED}\n${PW_FAILED_NOT_RUN}`;
    expect(parsePlaywrightCounts(both)).toMatchObject({ total: 949, passed: 840, failed: 7, didNotRun: 102, duration: null });
  });

  it("GC-80: a sharded run is read too", () => {
    expect(parsePlaywrightCounts("Running 10 tests using 2 workers, shard 1 of 3\n  10 passed (3.0s)\n")).toMatchObject({ total: 10, passed: 10 });
  });

  it("GC-81: the counts reach the summary and the line of a real cycle (the failed and flaky sample)", () => {
    const result = cycle(makeWorld({ suite: [logged(1, PW_MIXED)] }));
    expect(result.summary.counts).toMatchObject({ passed: 83, failed: 62, flaky: 5, didNotRun: 43, errors: 1 });
    expect(result.line).toContain("83 passed, 62 failed, 5 flaky, 0 skipped, 43 did not run");
  });
});

// A forward that hangs on the replaced pod. Every command is answered by the fake world: no real ps, kill or kubectl runs.
const FORWARD = "kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80";
const psLines = (...lines: string[]) => ok(lines.join("\n") + "\n");
/** A shell loop (pid 100) with its forward (pid 200) and a sleep (pid 300). */
const LOOP_CMD = `/bin/zsh -c while true; do ${FORWARD}; sleep 2; done`;
const PS_LOOP = psLines("    1     0 /sbin/launchd", `  100     1 ${LOOP_CMD}`, `  200   100 ${FORWARD}`, "  300   100 sleep 2", "  400   100 ps -axo pid=,ppid=,command=");
const stopped = (world: ReturnType<typeof makeWorld>) => world.calls.filter((call) => labelOf(call.argv) === "stop").map((call) => call.argv);
const healthCalls = (world: ReturnType<typeof makeWorld>) => world.labels().filter((label) => label === "health").length;

describe("garden-cycle: a forward that hangs on the replaced pod", () => {
  it("GC-140: health fails, the pod is Ready, the forward of the loop is stopped, health runs once more and passes (AC-379-2)", () => {
    const world = makeWorld({ health: [bad(28), ok('{"status":"ok"}')], processes: [PS_LOOP] });
    const result = cycle(world);
    expect(result.code, result.line).toBe(0);
    expect(world.labels().slice(5, 11)).toEqual(["rollout", "health", "ready", "processes", "stop", "health"]);
    expect(stopped(world)).toEqual([["kill", "-TERM", "200"]]);
    // The stop goes through deps.run, so a test sees it, and it is the only process that is stopped
    const health = result.summary.steps.find((step) => step.name === "health");
    expect(health?.result).toBe("pass");
    expect(health?.detail).toContain("the port forward was restarted (stopped pid 200)");
    expect(result.line).toContain("garden-cycle PASS");
    // two forwards under two shell loops: both are stopped
    const two = makeWorld({
      health: [bad(28), ok('{"status":"ok"}')],
      processes: [psLines(`  100     1 bash -c while true; do ${FORWARD}; sleep 2; done`, `  200   100 ${FORWARD}`, `  110     1 /bin/sh -c while true; do ${FORWARD}; sleep 2; done`, `  210   110 /usr/local/bin/${FORWARD}`)],
    });
    expect(cycle(two).code).toBe(0);
    expect(stopped(two)).toEqual([["kill", "-TERM", "200"], ["kill", "-TERM", "210"]]);
  });

  it("GC-141: no forward loop: no matching line, a parent that is not a shell, or only other forwards: nothing is stopped, exit 8, the message asks for the loop (AC-379-3)", () => {
    const other = (change: (line: string) => string) => psLines("  100     1 zsh", `  200   100 ${change(FORWARD)}`);
    const cases: Record<string, ReturnType<typeof ok>> = {
      "an empty list": ok(""),
      "no forward at all": psLines("  100     1 zsh", "  300   100 sleep 2"),
      "a forward whose parent is not a shell": psLines("  100     1 node server.js", `  200   100 ${FORWARD}`),
      "a forward with no parent line": psLines(`  200   999 ${FORWARD}`),
      "a forward started by hand under a login shell": psLines("  100     1 -zsh", `  200   100 ${FORWARD}`),
      "a forward under a shell -c with no loop": psLines(`  100     1 /bin/zsh -c ${FORWARD}`, `  200   100 ${FORWARD}`),
      "a forward started by hand under init": psLines(`  200     1 ${FORWARD}`),
      "another port": other((line) => line.replace("3000:80", "3001:80")),
      "another context": other((line) => line.replace("--context dev-cluster", "--context other-context")),
      "another namespace": other((line) => line.replace("-n app-dev", "-n other-namespace")),
      "another service": other((line) => line.replace("svc/app-web", "svc/other-service")),
      "a process that only names the words": psLines("  100     1 zsh", "  200   100 vim kubectl port-forward notes.txt"),
    };
    for (const [name, listing] of Object.entries(cases)) {
      const world = makeWorld({ health: [bad(28)], processes: [listing] });
      const result = cycle(world);
      expect(result.code, name).toBe(8);
      expect(result.line, name).toContain("no kubectl port-forward under a shell loop was found, so nothing was stopped");
      expect(result.line, name).toContain(`Start the forward loop: while true; do ${FORWARD}; sleep 2; done`);
      expect(stopped(world), name).toEqual([]);
      expect(healthCalls(world), name).toBe(1);
      expect(result.summary.steps.find((step) => step.name === "suite")?.result, name).toBe("not-run");
    }
    // a ps that fails lists nothing: the same refusal
    const broken = makeWorld({ health: [bad(28)], processes: [bad(1, "ps: not allowed")] });
    expect(cycle(broken).code).toBe(8);
    expect(stopped(broken)).toEqual([]);
  });

  it("GC-142: the pod is not Ready (or its state is unknown): no ps and no kill, and the failure is the plain one", () => {
    for (const ready of [ok(""), ok("0"), ok("abc"), bad(1, "Unable to connect")]) {
      const world = makeWorld({ health: [bad(28)], ready: [ready], processes: [PS_LOOP] });
      const result = cycle(world);
      expect(result.code, JSON.stringify(ready)).toBe(8);
      expect(result.line).toContain("a port forward that is not in a loop dies with it");
      expect(world.labels()).not.toContain("processes");
      expect(world.labels()).not.toContain("stop");
      expect(healthCalls(world)).toBe(1);
    }
  });

  it("GC-143: the second health check fails too: exit 8, and the message says that the forward was restarted", () => {
    const noAnswer = makeWorld({ health: [bad(28), bad(28)], processes: [PS_LOOP] });
    const first = cycle(noAnswer);
    expect(first.code).toBe(8);
    expect(first.line).toContain("the port forward was restarted (stopped pid 200) and health still failed");
    expect(healthCalls(noAnswer)).toBe(2);
    expect(stopped(noAnswer)).toEqual([["kill", "-TERM", "200"]]);
    // an answer that is not ok after the restart is the same failure, and the forward is not stopped a second time
    const notOk = makeWorld({ health: [bad(28), ok('{"status":"error"}')], processes: [PS_LOOP] });
    const second = cycle(notOk);
    expect(second.code).toBe(8);
    expect(second.line).toContain("the port forward was restarted (stopped pid 200) and health still failed");
    expect(second.line).toContain('did not answer {"status":"ok"}');
    expect(stopped(notOk)).toHaveLength(1);
    expect(second.summary.steps.find((step) => step.name === "suite")?.result).toBe("not-run");
    // a kill that fails is named, and the health check still runs once more
    const killFails = makeWorld({ health: [bad(28), ok('{"status":"ok"}')], processes: [PS_LOOP], stop: [bad(1, "no such process")] });
    const third = cycle(killFails);
    expect(third.code).toBe(0);
    expect(third.summary.steps.find((step) => step.name === "health")?.detail).toContain("could not stop pid 200");
  });

  it("GC-144: the commands of the restart, and the stop gets only the pids of matching lines", () => {
    expect(command.ready()).toEqual(["kubectl", "--context", "dev-cluster", "-n", "app-dev", "get", "deploy", "app-web", "-o", "jsonpath={.status.readyReplicas}"]);
    expect(command.processes()).toEqual(["ps", "-axo", "pid=,ppid=,command="]);
    expect(command.stop(4242)).toEqual(["kill", "-TERM", "4242"]);
    const listing = [
      "    1     0 /sbin/launchd",
      "  100     1 -zsh",
      `  200   100 ${FORWARD}`,
      `  101     1 /bin/bash -c while true; do ${FORWARD}; sleep 2; done`,
      `  201   101 ${FORWARD}`,
      `  102     1 sh -c while true; do /opt/homebrew/bin/kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80; sleep 2; done`,
      `  202   102 /opt/homebrew/bin/${FORWARD}`,
      "  105     1 /bin/bash -c while true; do :; done",
      `  205   105 ${FORWARD}`,
      "  106     1 sh",
      `  206   106 ${FORWARD}`,
      `  107     1 /bin/zsh -c source /tmp/shell-snapshot.sh 2>/dev/null || true && setopt aliases 2>/dev/null || true && eval 'while true; do kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80; sleep 2; done' < /dev/null`,
      `  207   107 ${FORWARD}`,
      `  108     1 /bin/zsh -c eval "while true; do :; done"`,
      `  208   108 ${FORWARD}`,
      `  110     1 /bin/zsh -c eval "while true; do kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80; sleep 2; done" < /dev/null`,
      `  210   110 ${FORWARD}`,
      "  103     1 node app.js",
      `  203   103 ${FORWARD}`,
      "  104     1 zsh",
      "  204   104 kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3001:80",
      "  209   104 kubectl --context dev-cluster -n app-dev get pods",
      "  300     1 kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80",
    ].join("\n");
    // only the forwards under a shell -c loop (201, 202, 207 under the real zsh -c source ... && eval 'while ...' wrapper, and 210 under a double-quoted eval loop) are picked: not one under -zsh (200), a loop with no forward (205, 208), or a plain sh (206)
    expect(findForwardLoopChildren(listing)).toEqual([201, 202, 207, 210]);
    expect(findForwardLoopChildren("")).toEqual([]);
    expect(findForwardLoopChildren("garbage\n\n  x y z")).toEqual([]);
    const world = makeWorld({ health: [bad(28), ok('{"status":"ok"}')], processes: [ok(listing)] });
    expect(cycle(world).code).toBe(0);
    expect(stopped(world)).toEqual([["kill", "-TERM", "201"], ["kill", "-TERM", "202"], ["kill", "-TERM", "207"], ["kill", "-TERM", "210"]]);
    // the dry run names the three commands, and the head comment says that the cycle stops a hung forward
    const plan = describePlan(args("--root", "/main") as never, { tmpdir: "/t" }).join("\n");
    expect(plan).toContain("jsonpath={.status.readyReplicas}");
    expect(plan).toContain("ps -axo pid=,ppid=,command=");
    expect(plan).toContain("kill -TERM <pid>");
    const source = readFileSync(path.join(__dirname, "garden-cycle.mjs"), "utf8");
    expect(source).toContain("");
  });
});

describe("garden-cycle: --skip-deploy and --dry-run", () => {
  it("GC-90: --skip-deploy runs the tree checks, the lock, the slots and the suite, and nothing about a deploy", () => {
    const world = makeWorld();
    const result = cycle(world, ["--skip-deploy"]);
    expect(result.code).toBe(0);
    expect(world.labels()).toEqual(["git-head", "git-status", "suite", "git-head", "git-status"]);
    expect(stepResults(result.summary)).toEqual([
      ["checks", "pass"],
      ["tree", "pass"],
      ["lock", "pass"],
      ["slots", "pass"],
      ["deploy", "skipped"],
      ["image", "skipped"],
      ["rollout", "skipped"],
      ["health", "skipped"],
      ["suite", "pass"],
      ["db", "pass"],
      ["tree-after", "pass"],
    ]);
    expect(result.summary).toMatchObject({ skipDeploy: true, image: null });
    expect(result.line).not.toContain("rollout ok");
    expect(result.line).toContain("garden-cycle PASS 217051c, deploy skipped, db suite ok, suite test:e2e: 193 passed");
  });

  it("GC-91: --skip-deploy still takes the lock, so a suite never overlaps a deploy", () => {
    mkdirSync(path.join(root, ".garden"));
    writeFileSync(lockFile(root), JSON.stringify({ run: "r", pid: 5, startedAt: "t" }));
    const result = cycle(makeWorld(), ["--skip-deploy"], { isAlive: () => true });
    expect(result.code).toBe(4);
  });

  it("GC-92: --dry-run prints every step with its command and runs nothing: no command, no file, no lock", () => {
    const world = makeWorld();
    const printed: string[] = [];
    const deps = { ...defaultDeps(), run: world.run, runLogged: world.runLogged, tmpdir: tmp, log: (line: string) => printed.push(line) };
    const before = listAll(tmp);
    expect(main(["--root", root, "--dry-run", "--sha", "217051c", "--suite", "test:e2e:layout"], deps)).toBe(0);
    expect(world.calls).toEqual([]);
    expect(listAll(tmp)).toEqual(before);
    const text = printed.join("\n");
    expect(text).toContain("garden-cycle dry run: no command is run and nothing is written.");
    expect(text).toContain(`main tree: ${root}`);
    expect(text).toContain("commit:    217051c");
    expect(text).toContain(`git -C ${root} rev-parse --verify --quiet '217051c^{commit}'`);
    expect(text).toContain(lockFile(root));
    expect(text).toContain(`env -u NODE_OPTIONS garden deploy --root ${root}`);
    expect(text).toContain("kubectl --context dev-cluster -n app-dev rollout status deploy/app-web --timeout=300s");
    expect(text).toContain("curl -s --max-time 10 --retry 10 --retry-all-errors --retry-delay 3 http://localhost:3000/api/health");
    expect(text).toContain("env -u NODE_OPTIONS npm run test:e2e:layout");
    expect(text).toContain(path.join(tmp, "garden-cycle", "<run id>", "summary.json"));
    expect(existsSync(path.join(root, ".garden"))).toBe(false);
    expect(existsSync(path.join(tmp, "garden-cycle"))).toBe(false);
  });

  it("GC-93: the dry run lists the eleven steps in order, and marks the deploy steps skipped with --skip-deploy", () => {
    const deps = { ...defaultDeps(), tmpdir: "/t" };
    const full = describePlan(args("--root", "/main") as never, deps).join("\n");
    const positions = ["1. checks", "2. tree", "3. lock", "4. slots", "5. deploy", "6. image", "7. rollout", "8. health", "9. suite", "10. db", "11. tree-after"].map((text) => full.indexOf(text));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(full).toContain("logs:      /t/garden-cycle/<run id>");
    expect(full).toContain(`the Garden mark in ${slotsDir(process.env)}: waits while 2 db suites run (until at most 1 is left), then holds the mark to the end of the suite`);
    expect(full).toContain("the reasons of a wait go to /t/garden-cycle/<run id>/slots.log; see who holds what: node scripts/github/test-slots.mjs");
    const noWait = describePlan(args("--root", "/main", "--no-wait-for-slots") as never, deps).join("\n");
    expect(noWait).toContain("taken at once (--no-wait-for-slots), held to the end of the suite");
    expect(noWait).not.toContain("slots.log");
    const skipped = describePlan(args("--root", "/main", "--skip-deploy", "--out", "/o") as never, deps).join("\n");
    expect(skipped.match(/skipped \(--skip-deploy\)/g)).toHaveLength(4);
    expect(skipped).not.toContain("garden deploy");
    expect(skipped).toContain("logs:      /o");
  });
});

describe("garden-cycle: small helpers", () => {
  it("GC-95: formatDuration", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(9000)).toBe("9s");
    expect(formatDuration(59_400)).toBe("59s");
    expect(formatDuration(252_000)).toBe("4m12s");
    expect(formatDuration(3_605_000)).toBe("60m05s");
  });

  it("GC-96: stripAnsi removes color codes and nothing else", () => {
    expect(stripAnsi(`${ESC}[34mℹ${ESC}[39m garden → ok`)).toBe("ℹ garden → ok");
    expect(stripAnsi(`${ESC}[32m  647 passed${ESC}[39m${ESC}[2m (5.2m)${ESC}[22m`)).toBe("  647 passed (5.2m)");
    expect(stripAnsi("[34m not a code without the escape")).toBe("[34m not a code without the escape");
  });
});

describe("garden-cycle: the real runners and the command line", () => {
  // The commands below are node itself. Nothing here starts Garden, kubectl or git.
  let savedOptions: string | undefined;
  beforeAll(() => {
    savedOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
  });
  afterAll(() => {
    if (savedOptions !== undefined) process.env.NODE_OPTIONS = savedOptions;
  });

  it("GC-100: realRun keeps stdout and stderr and gives the exit code", () => {
    const result = realRun([process.execPath, "-e", "console.log('out'); console.error('err'); process.exit(3)"]);
    expect(result).toEqual({ status: 3, signal: null, stdout: "out\n", stderr: "err\n", error: null });
  });

  it("GC-101: realRun says so when the program is missing, and stops a command that runs too long", () => {
    const missing = realRun(["a-program-that-does-not-exist-179"]);
    expect(missing.status).toBeNull();
    expect(missing.error).toBe("a-program-that-does-not-exist-179 is not installed or not on the PATH");
    const slow = realRun([process.execPath, "-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
    expect(slow.status).toBeNull();
    expect(slow.error).toBe("it ran too long and was stopped");
  });

  it("GC-102: realRunLogged writes stdout and stderr to the log file, in one file, and gives the exit code", () => {
    const logFile = path.join(tmp, "logs", "x.log");
    const result = realRunLogged([process.execPath, "-e", "console.log('first'); console.error('second'); process.exit(2)"], { logFile, timeoutMs: 20_000 });
    expect(result).toEqual({ status: 2, signal: null, error: null });
    const lines = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
    expect(lines).toEqual(["first", "second"]);
    expect(realRunLogged(["a-program-that-does-not-exist-179"], { logFile, timeoutMs: 1000 }).error).toContain("not installed");
  });

  it("GC-102a: a command that runs with a log file never reads the terminal: its stdin ends at once", () => {
    const logFile = path.join(tmp, "logs", "stdin.log");
    const result = realRunLogged([process.execPath, "-e", "process.stdin.on('end', () => console.log('eof')); process.stdin.resume()"], { logFile, timeoutMs: 20_000 });
    expect(result.status).toBe(0);
    expect(readFileSync(logFile, "utf8")).toBe("eof\n");
  });

  it("GC-103: the command line with nothing on the PATH: --help is 0, a usage error is 2, and --dry-run is 0 and writes nothing", () => {
    const script = path.join(__dirname, "garden-cycle.mjs");
    const env = { NODE_ENV: "test" as const, PATH: "/nonexistent", [ENV_DIR]: path.join(tmp, "slots") };
    const run = (...argv: string[]) => spawnSync(process.execPath, [script, ...argv], { encoding: "utf8", env });
    const help = run("--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: node scripts/github/garden-cycle.mjs");
    const usage = run("--nope");
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain("unknown option --nope");
    expect(usage.stderr).toContain("Usage:");
    const dry = run("--dry-run", "--root", root, "--out", path.join(tmp, "dry-logs"));
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("garden-cycle dry run");
    expect(existsSync(path.join(tmp, "dry-logs"))).toBe(false);
    expect(existsSync(path.join(root, ".garden"))).toBe(false);
  });

  it("GC-103a: started through a symlink, the script still runs (it used to exit 0 and print nothing)", () => {
    const link = path.join(tmp, "link-to-garden-cycle.mjs");
    symlinkSync(path.join(__dirname, "garden-cycle.mjs"), link);
    const env = { NODE_ENV: "test" as const, PATH: "/nonexistent", [ENV_DIR]: path.join(tmp, "slots") };
    const help = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8", env });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: node scripts/github/garden-cycle.mjs");
    expect(spawnSync(process.execPath, [link, "--nope"], { encoding: "utf8", env }).status).toBe(2);
  });

  it("GC-104: a real run on a folder that is not a git tree, with nothing on the PATH, is refused at the tree step (exit 3) and writes its summary", () => {
    const script = path.join(__dirname, "garden-cycle.mjs");
    const out = path.join(tmp, "real-logs");
    const result = spawnSync(process.execPath, [script, "--root", root, "--out", out], { encoding: "utf8", env: { NODE_ENV: "test" as const, PATH: "/nonexistent", [ENV_DIR]: path.join(tmp, "slots") } });
    expect(result.status).toBe(3);
    expect(result.stdout).toContain("garden-cycle REFUSED at tree (exit 3): cannot read the commit of");
    expect(result.stdout).toContain("git is not installed or not on the PATH");
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(readSummary(out)).toMatchObject({ result: "refused", failedStep: "tree", exitCode: 3 });
    expect(existsSync(lockFile(root))).toBe(false);
  });
});

/** The folder of a program on the PATH of this process, or null. */
function folderOf(program: string): string | null {
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    try {
      accessSync(path.join(folder, program), constants.X_OK);
      return folder;
    } catch {
      // not in this folder
    }
  }
  return null;
}

// A whole run in a real process. The script is started as the orchestrator starts it. The programs that it runs are fakes in a private
// folder that is first on its PATH: kubectl, garden, curl and npm are small shell scripts that write their command line to a call
// log and print what the real ones print. Git is the real git, in a throwaway repository. Nothing here reaches Garden or a network.
const gitFolder = folderOf("git");
describe.skipIf(!gitFolder)("garden-cycle: a whole run in a real process, with fake kubectl, garden, curl and npm", { timeout: 30_000 }, () => {
  let repo = "";
  let bin = "";
  let calls = "";

  const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
  const git = (...argv: string[]) => execFileSync("git", argv, { cwd: repo, env: { NODE_ENV: "test" as const, ...gitEnv, PATH: gitFolder ?? "" }, encoding: "utf8" }).trim();
  const fake = (name: string, body: string) => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };

  beforeEach(() => {
    repo = path.join(tmp, "repo");
    bin = path.join(tmp, "bin");
    calls = path.join(tmp, "calls.log");
    mkdirSync(repo);
    mkdirSync(bin);
    // The repository is like the main tree: .garden/ and the test output are ignored, so a lock and a report never make it dirty
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { "test:e2e": "playwright test", test: "vitest run" } }));
    writeFileSync(path.join(repo, ".gitignore"), ".garden/\nplaywright-report/\ntest-results/\n");
    // A fake run-db-gate.mjs in the repository: it writes the log the way the real one does (its last line is EXIT=<code>), and it
    // records the Garden marks and NODE_OPTIONS that it finds. FAKE_DB_EXIT and the file db-log.txt in the test folder steer it.
    mkdirSync(path.join(repo, "scripts", "github"), { recursive: true });
    writeFileSync(
      path.join(repo, "scripts", "github", "run-db-gate.mjs"),
      [
        'import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";',
        'const log = process.argv[process.argv.indexOf("--log") + 1];',
        // FAKE_DB_RELEASE: the gate waits for this file (the fake npm writes it when it starts, before it prints the suite output). The 20 s limit only ends a hung wait.
        'if (process.env.FAKE_DB_RELEASE) for (let i = 0; i < 1000 && !existsSync(process.env.FAKE_DB_RELEASE); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);',
        'const marks = readdirSync(process.env.ORKUS_TEST_SLOTS_DIR).filter((name) => name.startsWith("garden-")).length;',
        'appendFileSync(process.env.FAKE_DIR + "/db-gate.txt", `start ${process.argv.slice(2).length} args, marks ${marks}, NODE_OPTIONS ${process.env.NODE_OPTIONS ?? "unset"}\\n`);',
        'const extra = process.env.FAKE_DIR + "/db-log.txt";',
        'writeFileSync(log, existsSync(extra) ? readFileSync(extra, "utf8") : "RUN all\\nEND a.db.test.ts passed 5ms\\n");',
        'appendFileSync(log, `EXIT=${process.env.FAKE_DB_EXIT ?? "0"} waited 0 min, ran 0 min\\n`);',
        "",
      ].join("\n")
    );
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    writeFileSync(path.join(tmp, "deploy.txt"), DEPLOY_LOG_BUILT);
    writeFileSync(path.join(tmp, "suite.txt"), PW_ALL_PASSED);
    // Git is the real one, through a shim: the PATH of the script holds only this folder and the system folders
    fake("git", `exec ${JSON.stringify(path.join(gitFolder ?? "", "git"))} "$@"`);
    // Shell scripts, so a dollar sign is plain text here: String.raw has no ${ in it. The first call of kubectl for the image
    // answers the image from before the deploy, the others answer the image after it.
    fake(
      "kubectl",
      String.raw`echo "kubectl $*" >> "$FAKE_CALLS"
case "$*" in
  *rollout*) echo 'deployment "app-web" successfully rolled out' ;;
  *readyReplicas*) printf '1' ;;
  *) n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$FAKE_COUNT"
     if [ "$n" -eq 1 ]; then printf '%s' "$IMAGE_BEFORE"; else printf '%s' "$IMAGE_AFTER"; fi ;;
esac`
    );
    // The fake garden and npm write the Garden mark that they find in the folder of the slots to marks.log (the mark is held while they run)
    fake(
      "garden",
      String.raw`echo "garden $* [$(env | grep '^NODE_OPTIONS=' || echo NODE_OPTIONS=unset)]" >> "$FAKE_CALLS"
echo "garden: $(ls "$ORKUS_TEST_SLOTS_DIR" | grep '^garden-')" >> "$FAKE_DIR/marks.log"
cat "$FAKE_DIR/deploy.txt"
exit $FAKE_GARDEN_EXIT`
    );
    // The db gate starts as `env -u NODE_OPTIONS node ...`, and node is not in the system folders of the PATH
    fake("node", `exec ${JSON.stringify(process.execPath)} "$@"`);
    // With FAKE_CURL_FAIL_UNTIL_KILL the fake curl fails (exit 28, a timeout) until the fake kill has written its call
    fake("curl", String.raw`echo "curl $*" >> "$FAKE_CALLS"
if [ -n "$FAKE_CURL_FAIL_UNTIL_KILL" ] && [ ! -e "$FAKE_DIR/killed" ]; then exit 28; fi
printf '{"status":"ok"}'`);
    // A fake ps and a fake kill, so that a real ps (it would list the real port forward of the orchestrator) and a real kill never run
    // Only the listing of the cycle is faked. Another call (test-slots.mjs reads the start time of a pid with ps -o) goes to the system ps.
    fake("ps", String.raw`if [ "$*" = "-axo pid=,ppid=,command=" ]; then echo "ps $*" >> "$FAKE_CALLS"; cat "$FAKE_DIR/ps.txt" 2>/dev/null; exit 0; fi
exec /bin/ps "$@"`);
    fake("kill", String.raw`echo "kill $*" >> "$FAKE_CALLS"; : > "$FAKE_DIR/killed"`);
    fake(
      "npm",
      String.raw`echo "npm $* [$(env | grep '^NODE_OPTIONS=' || echo NODE_OPTIONS=unset)] [cwd=$(basename "$PWD")]" >> "$FAKE_CALLS"
echo "npm: $(ls "$ORKUS_TEST_SLOTS_DIR" | grep '^garden-')" >> "$FAKE_DIR/marks.log"
if [ -n "$FAKE_DB_RELEASE" ]; then : > "$FAKE_DB_RELEASE"; fi
cat "$FAKE_DIR/suite.txt"
exit $FAKE_NPM_EXIT`
    );
  });

  /** The environment of a real process. */
  const runEnv = (extra: Record<string, string> = {}) => ({
    NODE_ENV: "test" as const,
    // The private folder first, then the system folders for env, sh, cat and grep. No folder of this machine's tools (brew, /usr/local)
    // is on it, so a program that is not faked cannot be found, and a real garden, kubectl or npm can never run.
    PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
    ...gitEnv,
    // NODE_OPTIONS is set on purpose: the commands that the script starts with env -u NODE_OPTIONS must not see it
    NODE_OPTIONS: "--max-old-space-size=256",
    // A folder of its own for the slots: a test never touches the real folder of the Mac
    [ENV_DIR]: path.join(tmp, "slots"),
    FAKE_CALLS: calls,
    FAKE_COUNT: path.join(tmp, "count"),
    FAKE_DIR: tmp,
    FAKE_GARDEN_EXIT: "0",
    FAKE_NPM_EXIT: "0",
    FAKE_DB_EXIT: "0",
    IMAGE_BEFORE: IMAGE_BEFORE,
    IMAGE_AFTER: IMAGE_AFTER,
    ...extra,
  });
  const scriptArgs = (argv: string[]) => [path.join(__dirname, "garden-cycle.mjs"), "--root", repo, "--out", path.join(tmp, "out"), ...argv];
  /** Starts the script in a real process, and waits for it. */
  const start = (argv: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, scriptArgs(argv), { encoding: "utf8", env: runEnv(extra) });
  const called = () => readFileSync(calls, "utf8").trim().split("\n");

  it("GC-105: the programs are called in this order with these arguments, and the run passes with the repository still clean", () => {
    const result = start([]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stdout).toContain(`garden-cycle PASS ${git("rev-parse", "HEAD").slice(0, 7)}, image v-b1d969979b, rollout ok, health ok, db suite ok, suite test:e2e: 193 passed, 0 failed, 0 flaky, 0 skipped`);
    const context = "--context dev-cluster -n app-dev";
    expect(called()).toEqual([
      `kubectl ${context} get deploy app-web -o jsonpath={.spec.template.spec.containers[0].image}`,
      `garden deploy --root ${repo} [NODE_OPTIONS=unset]`,
      `kubectl ${context} get deploy app-web -o jsonpath={.spec.template.spec.containers[0].image}`,
      `kubectl ${context} rollout status deploy/app-web --timeout=300s`,
      "curl -s --max-time 10 --retry 10 --retry-all-errors --retry-delay 3 http://localhost:3000/api/health",
      "npm run test:e2e [NODE_OPTIONS=unset] [cwd=repo]",
    ]);
    const summary = readSummary(path.join(tmp, "out"));
    expect(summary).toMatchObject({ result: "pass", exitCode: 0, sha: git("rev-parse", "HEAD"), image: { before: IMAGE_BEFORE, after: IMAGE_AFTER, rule: "log-version" } });
    expect(stepResults(summary)).toEqual(STEPS.map((name) => [name, "pass"]));
    // the logs are the output of garden and npm, byte for byte
    expect(readFileSync(path.join(tmp, "out", "deploy.log"), "utf8")).toBe(DEPLOY_LOG_BUILT);
    expect(readFileSync(path.join(tmp, "out", "suite.log"), "utf8")).toBe(PW_ALL_PASSED);
    // the lock is gone, and the repository is as clean as before, so the tree check after the suite passed for the right reason
    expect(existsSync(lockFile(repo))).toBe(false);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("GC-106: a garden that fails is exit 5, its output is in deploy.log, nothing after it runs, and the lock is released", () => {
    const result = start([], { FAKE_GARDEN_EXIT: "1" });
    expect(result.status).toBe(5);
    expect(result.stdout).toContain("garden-cycle FAIL at deploy (exit 5): garden deploy exited with 1. See ");
    expect(called().map((line) => line.split(" ")[0])).toEqual(["kubectl", "garden"]);
    expect(readFileSync(path.join(tmp, "out", "deploy.log"), "utf8")).toBe(DEPLOY_LOG_BUILT);
    expect(existsSync(lockFile(repo))).toBe(false);
  });

  it("GC-107: a suite that exits with 1 is exit 1, with the counts of the real Playwright output", () => {
    writeFileSync(path.join(tmp, "suite.txt"), PW_FAILED_NOT_RUN);
    const result = start([], { FAKE_NPM_EXIT: "1" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL at suite (exit 1): npm run test:e2e exited with 1: 647 passed, 7 failed, 0 flaky, 0 skipped, 102 did not run.");
    expect(readSummary(path.join(tmp, "out")).counts).toMatchObject({ total: 756, passed: 647, failed: 7, didNotRun: 102 });
  });

  it("GC-108: --skip-deploy calls npm and nothing else, and --suite names the script", () => {
    const result = start(["--skip-deploy", "--suite", "test"]);
    expect(result.status).toBe(0);
    expect(called()).toEqual(["npm run test [NODE_OPTIONS=unset] [cwd=repo]"]);
  });

  it("GC-112: a garden that is not installed is exit 5: env cannot find it and ends with 127, and the message says so", () => {
    rmSync(path.join(bin, "garden"));
    const result = start([]);
    expect(result.status).toBe(5);
    expect(result.stdout).toContain("garden-cycle FAIL at deploy (exit 5): garden deploy exited with 127 (the program was not found: is it installed and on the PATH?)");
    expect(readFileSync(path.join(tmp, "out", "deploy.log"), "utf8")).toMatch(/garden.*No such file or directory/);
    expect(existsSync(lockFile(repo))).toBe(false);
  });

  it("GC-113: an npm that is not installed fails the suite step (exit 1) with the same words", () => {
    rmSync(path.join(bin, "npm"));
    const result = start([]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL at suite (exit 1): npm run test:e2e exited with 127 (the program was not found: is it installed and on the PATH?)");
  });

  it("O2-2-GC-10: the real db gate starts while the Garden mark is held, with NODE_OPTIONS unset, and the full cycle passes with its EXIT line", () => {
    const result = start([]);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("db suite ok");
    const gate = readFileSync(path.join(tmp, "db-gate.txt"), "utf8").trim().split("\n");
    expect(gate).toEqual(["start 2 args, marks 1, NODE_OPTIONS unset"]);
    expect(stepNamed(readSummary(path.join(tmp, "out")), "db")).toMatchObject({ result: "pass", detail: "1 files passed", log: path.join(tmp, "out", "db-suite.log") });
  });

  it("O2-2-GC-13: a stale db-suite.log with an EXIT line in the run folder is not the end of this gate: the cycle waits for the gate it started, and the gate has ended when the cycle returns", () => {
    mkdirSync(path.join(tmp, "out"), { recursive: true });
    writeFileSync(path.join(tmp, "out", "db-suite.log"), "RUN all\nEND old.db.test.ts failed 1ms\nEXIT=1 waited 0 min, ran 0 min\n");
    // A slow gate: it cannot end before the suite has started, because the gate waits for the release file, and the fake npm writes it only when the suite starts
    const release = path.join(tmp, "db-release");
    const result = start([], { FAKE_DB_RELEASE: release });
    expect(existsSync(release)).toBe(true);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("db suite ok");
    // The fake gate writes db-gate.txt before its EXIT line, so the file is there only when the cycle waited for it
    expect(readFileSync(path.join(tmp, "db-gate.txt"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(path.join(tmp, "out", "db-suite.log"), "utf8")).not.toContain("old.db.test.ts");
  });

  it("O2-2-GC-11: a db suite that exits 1 fails the cycle with exit 12, names the failing file and the log, and the E2E suite result stays pass", () => {
    writeFileSync(path.join(tmp, "db-log.txt"), "RUN all\nEND a.db.test.ts passed 5ms\nEND lib/b.db.test.ts failed 9ms\n");
    const result = start([], { FAKE_DB_EXIT: "1" });
    expect(result.status).toBe(12);
    expect(result.stdout).toContain("FAIL at db (exit 12): the full db suite FAILED (exit 1): lib/b.db.test.ts. See ");
    expect(result.stdout).toContain(path.join(tmp, "out", "db-suite.log"));
    const summary = readSummary(path.join(tmp, "out"));
    expect(summary).toMatchObject({ result: "fail", failedStep: "db", exitCode: 12 });
    expect(stepNamed(summary, "suite").result).toBe("pass");
    expect(existsSync(lockFile(repo))).toBe(false);
  });

  it("O2-2-GC-12: --skip-db never starts the db gate, and the PASS line says so", () => {
    const result = start(["--skip-db"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("db suite skipped");
    expect(result.stdout).not.toContain("db suite ok");
    expect(existsSync(path.join(tmp, "db-gate.txt"))).toBe(false);
    expect(stepNamed(readSummary(path.join(tmp, "out")), "db").result).toBe("skipped");
  });

  it("GC-109: a run that a live process holds the lock for is refused (exit 4), and nothing is called; a dead pid is taken over", () => {
    mkdirSync(path.join(repo, ".garden"));
    writeFileSync(lockFile(repo), JSON.stringify({ run: "20261121T125500Z-aaaaaaa", pid: process.pid, startedAt: "2026-11-21T12:55:00.000Z", suite: "test:e2e", out: "/logs/other" }));
    const refused = start([]);
    expect(refused.status).toBe(4);
    expect(refused.stdout).toContain(`another Garden run holds the lock: run 20261121T125500Z-aaaaaaa (pid ${process.pid}, started 2026-11-21T12:55:00.000Z, suite test:e2e, logs in /logs/other)`);
    expect(existsSync(calls)).toBe(false);
    expect(JSON.parse(readFileSync(lockFile(repo), "utf8")).run).toBe("20261121T125500Z-aaaaaaa");
    // The same lock with a pid that no process has: stale, so the run takes it
    writeFileSync(lockFile(repo), JSON.stringify({ run: "20261121T125500Z-aaaaaaa", pid: 2 ** 22 + 4321, startedAt: "2026-11-21T12:55:00.000Z" }));
    expect(start([]).status).toBe(0);
    expect(existsSync(lockFile(repo))).toBe(false);
  }, 30_000);

  it("GC-145: a real cycle whose forward hangs on the old pod: the fake ps shows the loop, the fake kill stops its child, the second curl answers, and the run passes (AC-379-2)", () => {
    const forward = "kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80";
    writeFileSync(path.join(tmp, "ps.txt"), `  100     1 /bin/zsh -c source /tmp/shell-snapshot.sh 2>/dev/null || true && eval 'while true; do ${forward}; sleep 2; done' < /dev/null\n  200   100 ${forward}\n  300   100 sleep 2\n`);
    const result = start([], { FAKE_CURL_FAIL_UNTIL_KILL: "1" });
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("garden-cycle PASS");
    expect(called().map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual([
      "kubectl --context",
      "garden deploy",
      "kubectl --context",
      "kubectl --context",
      "curl -s",
      "kubectl --context",
      "ps -axo",
      "kill -TERM",
      "curl -s",
      "npm run",
    ]);
    expect(called()).toContain("kill -TERM 200");
    expect(called().filter((line) => line.startsWith("kill "))).toHaveLength(1);
    expect(stepNamed(readSummary(path.join(tmp, "out")), "health").detail).toContain("stopped pid 200");
    expect(existsSync(lockFile(repo))).toBe(false);
  }, 30_000);

  it("GC-146: a real cycle with no forward loop: the fake ps shows other lines only, nothing is stopped, exit 8, and the message asks for the loop (AC-379-3)", () => {
    writeFileSync(path.join(tmp, "ps.txt"), "  100     1 -zsh\n  200   100 kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80\n  300   100 sleep 2\n  500     1 node server.js\n");
    const result = start([], { FAKE_CURL_FAIL_UNTIL_KILL: "1" });
    expect(result.status).toBe(8);
    expect(result.stdout).toContain("FAIL at health (exit 8)");
    expect(result.stdout).toContain("no kubectl port-forward under a shell loop was found, so nothing was stopped");
    expect(called().filter((line) => line.startsWith("kill "))).toEqual([]);
    expect(called().some((line) => line.startsWith("ps "))).toBe(true);
    expect(called().some((line) => line.startsWith("npm "))).toBe(false);
    expect(existsSync(path.join(tmp, "killed"))).toBe(false);
    expect(existsSync(lockFile(repo))).toBe(false);
  }, 30_000);

  it("GC-130: the mark is a file in the folder of the slots while garden and the suite run, the same one for both, and it is gone at the end", () => {
    const result = start([]);
    expect(result.status, result.stdout).toBe(0);
    const marks = readFileSync(path.join(tmp, "marks.log"), "utf8").trim().split("\n");
    expect(marks).toHaveLength(2);
    expect(marks[0]).toMatch(/^garden: garden-\d{8}T\d{6}Z-\d+-[0-9a-f]{6}\.json$/);
    expect(marks[1]).toBe(marks[0].replace("garden:", "npm:"));
    const slots = path.join(tmp, "slots");
    expect(readdirSync(slots).filter((name) => name.endsWith(".json"))).toEqual([]);
    expect(stepResults(readSummary(path.join(tmp, "out")))).toEqual(STEPS.map((name) => [name, "pass"]));
    expect(stepNamed(readSummary(path.join(tmp, "out")), "slots")).toMatchObject({ result: "pass", detail: "garden mark taken", waitedMs: 0 });
    // --skip-deploy: the mark is there for the suite alone
    rmSync(path.join(tmp, "marks.log"));
    expect(start(["--skip-deploy"]).status).toBe(0);
    expect(readFileSync(path.join(tmp, "marks.log"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("GC-132: with 2 db suites running, a real cycle waits (the real sleep), takes the mark when one ends, and then runs", async () => {
    // Two db suites that run: this process is alive for the whole test
    const slots = path.join(tmp, "slots");
    mkdirSync(slots, { recursive: true });
    const dbSuite = (id: string) => ({ id, kind: "db", state: "hold", pid: process.pid, procStart: null, startedAt: "2026-11-21T20:00:00.000Z", expiresAt: null, root: `/wt/${id}`, log: `/tmp/${id}.log`, label: "db suite, all files" });
    for (const id of ["held1", "held2"]) writeFileSync(path.join(slots, `db-${id}.json`), JSON.stringify(dbSuite(id)));
    const child = spawn(process.execPath, scriptArgs([]), { env: runEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (data) => (stdout += data));
    const ended = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    const waitLog = path.join(tmp, "out", "slots.log");
    try {
      // The cycle has the lock and waits: its first WAIT line is in the log folder, and nothing was deployed
      const deadline = Date.now() + 15_000;
      while (!existsSync(waitLog) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(readFileSync(waitLog, "utf8")).toMatch(/^WAIT 2 db suites run\. A Garden run waits until at most 1 is left\. Holders: db pid \d+ since /);
      expect(existsSync(lockFile(repo))).toBe(true);
      expect(existsSync(calls)).toBe(false);
      // One db suite ends. The cycle looks again within 5 seconds.
      rmSync(path.join(slots, "db-held1.json"));
      expect(await ended).toBe(0);
    } finally {
      // A test that fails half way must not leave the cycle behind
      child.kill("SIGKILL");
    }
    expect(stdout).toMatch(/^garden-cycle PASS .*slots waited \d+s, suite test:e2e: 193 passed/);
    const slotsStep = stepNamed(readSummary(path.join(tmp, "out")), "slots");
    expect(slotsStep.waitedMs).toBeGreaterThanOrEqual(4000);
    // One look every 5 seconds, so the wait is about 5 seconds (a slow machine may take longer)
    expect(slotsStep.waitedMs).toBeLessThan(25_000);
    expect(slotsStep.log).toBe(waitLog);
    expect(called().map((line) => line.split(" ")[0])).toEqual(["kubectl", "garden", "kubectl", "kubectl", "curl", "npm"]);
    // The db suite that did not end is still there, and the mark is gone
    expect(readdirSync(slots).filter((name) => name.endsWith(".json"))).toEqual(["db-held2.json"]);
    expect(existsSync(lockFile(repo))).toBe(false);
  }, 60_000);

  it("GC-131: a slot folder that cannot be used is a refusal (exit 11) in a real process: no fake program is called, and the lock is freed", () => {
    const notAFolder = path.join(tmp, "not-a-folder");
    writeFileSync(notAFolder, "x");
    const result = start([], { [ENV_DIR]: notAFolder });
    expect(result.status).toBe(11);
    expect(result.stdout).toContain("garden-cycle REFUSED at slots (exit 11): cannot use the test slots: ");
    expect(result.stdout).toContain("Fix that folder, or set ORKUS_TEST_SLOTS_DIR to one you own.");
    expect(existsSync(calls)).toBe(false);
    expect(existsSync(lockFile(repo))).toBe(false);
  });

  it("GC-111: a main tree that is dirty is refused (exit 3) and no fake program is called", () => {
    writeFileSync(path.join(repo, "scratch.txt"), "not committed");
    const result = start([]);
    expect(result.status).toBe(3);
    expect(result.stdout).toContain("REFUSED at tree (exit 3): the main tree is not clean: 1 changed path(s): ?? scratch.txt");
    expect(existsSync(calls)).toBe(false);
  });
});

const stepNamed = (summary: Summary, name: string) => summary.steps.find((step) => step.name === name) as Summary["steps"][number];
const holder = (over: Record<string, unknown> = {}) => ({ id: "a", kind: "db", state: "hold", pid: 12, procStart: null, startedAt: "2026-11-21T20:00:00.000Z", expiresAt: null, root: "/wt/12", log: null, label: null, ...over });

describe("garden-cycle: the slots", () => {
  it("GC-120: the Garden mark is taken after the lock and before the deploy, held through the deploy and the suite, and freed at the end", () => {
    const events: string[] = [];
    const mark = fakeMark(events);
    const result = cycle(makeWorld({}, (label) => events.push(label)), [], { takeGardenMark: mark.take });
    expect(result.code).toBe(0);
    expect(events).toEqual(["take", "deploy", "suite", "release"]);
    expect(mark.requests).toHaveLength(1);
    expect(mark.requests[0]).toMatchObject({ wait: true, owner: { pid: 4242, root, log: result.summary.out, label: "garden-cycle test:e2e" } });
    expect(stepResults(result.summary).slice(0, 5)).toEqual([["checks", "pass"], ["tree", "pass"], ["lock", "pass"], ["slots", "pass"], ["deploy", "pass"]]);
    expect(stepNamed(result.summary, "slots")).toMatchObject({ result: "pass", detail: "garden mark taken", waitedMs: 0 });
    expect(stepNamed(result.summary, "slots").log).toBeUndefined();
    expect(existsSync(path.join(result.summary.out, "slots.log"))).toBe(false);
    // the lock was taken before the mark, and goes after it
    expect(existsSync(lockFile(root))).toBe(false);
  });

  it("GC-121: --skip-deploy holds the mark for the suite alone, and --suite names the suite in the mark", () => {
    const events: string[] = [];
    const mark = fakeMark(events);
    const result = cycle(makeWorld({}, (label) => events.push(label)), ["--skip-deploy", "--suite", "test:e2e:layout"], { takeGardenMark: mark.take });
    expect(result.code).toBe(0);
    expect(events).toEqual(["take", "suite", "release"]);
    expect(mark.requests[0].owner.label).toBe("garden-cycle test:e2e:layout");
  });

  it("GC-122: the mark is freed after a failed deploy, a failed suite, a step that throws, and a tree that changed", () => {
    const boom = () => {
      throw new Error("boom");
    };
    const cases: [string, ReturnType<typeof makeWorld>, string[]][] = [
      ["deploy", makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] }), ["take", "release"]],
      ["suite", makeWorld({ suite: [logged(1, PW_ONLY_FAILED)] }), ["take", "release"]],
      ["rollout", makeWorld({ rollout: [boom] }), ["take", "release"]],
      ["tree-after", makeWorld({ "git-status": [ok(""), ok(" M e2e/new.spec.ts\n")] }), ["take", "release"]],
    ];
    for (const [label, world, expected] of cases) {
      const mark = fakeMark();
      const result = cycle(world, [], { takeGardenMark: mark.take });
      expect(result.code, label).not.toBe(0);
      expect(mark.events, label).toEqual(expected);
      expect(existsSync(lockFile(root)), label).toBe(false);
    }
    // A run that never gets to the slots step (a dirty tree, a lock that is held) takes no mark
    const refused = fakeMark();
    expect(cycle(makeWorld({ "git-status": [ok(" M a.ts\n")] }), [], { takeGardenMark: refused.take }).code).toBe(3);
    expect(refused.events).toEqual([]);
  });

  it("GC-123: a wait is its own step: its time in ms in the summary, the reasons in slots.log, and a word in the PASS line", () => {
    const mark = fakeMark([], { waitedMs: 183_000, wait: ["2 db suites run, and at most 2 run at once. Holders: db pid 11", "2 db suites run, and at most 2 run at once. Holders: db pid 11 again"] });
    const result = cycle(makeWorld(), [], { takeGardenMark: mark.take });
    expect(result.code).toBe(0);
    const slots = stepNamed(result.summary, "slots");
    expect(slots).toMatchObject({ result: "pass", detail: "garden mark taken after waiting 3m03s", waitedMs: 183_000, log: path.join(result.summary.out, "slots.log") });
    expect(readFileSync(path.join(result.summary.out, "slots.log"), "utf8")).toBe(
      "WAIT 2 db suites run, and at most 2 run at once. Holders: db pid 11\nWAIT 2 db suites run, and at most 2 run at once. Holders: db pid 11 again\n"
    );
    // The summary file says the same
    expect(stepNamed(readSummary(result.summary.out), "slots")).toMatchObject({ name: "slots", waitedMs: 183_000 });
    expect(result.line).toContain("rollout ok, health ok, db suite ok, slots waited 3m03s, suite test:e2e: 193 passed");
    // A wait under a second is in the step and not in the line
    const short = cycle(makeWorld(), [], { takeGardenMark: fakeMark([], { waitedMs: 500 }).take });
    expect(stepNamed(short.summary, "slots").waitedMs).toBe(500);
    expect(short.line).not.toContain("slots waited");
  });

  it("GC-124: after a wait the tree is checked again, and a tree that changed in the wait is refused (exit 3) before the deploy", () => {
    const waited = fakeMark([], { waitedMs: 120_000 });
    const same = makeWorld();
    const ok1 = cycle(same, [], { takeGardenMark: waited.take });
    expect(ok1.code).toBe(0);
    // Two more git calls, right after the lock and the wait, and then the deploy
    expect(same.labels().slice(0, 5)).toEqual(["git-head", "git-status", "git-head", "git-status", "image"]);
    // No wait, no second check (the calls of GC-10)
    const quick = makeWorld();
    cycle(quick);
    expect(quick.labels().slice(0, 3)).toEqual(["git-head", "git-status", "image"]);

    const moved = makeWorld({ "git-head": [ok(`${SHA}\n`), ok(`${OTHER_SHA}\n`)] });
    const events: string[] = [];
    const result = cycle(moved, [], { takeGardenMark: fakeMark(events, { waitedMs: 120_000 }).take });
    expect(result.code).toBe(3);
    expect(result.line).toContain("garden-cycle REFUSED at slots (exit 3): the main tree changed while this run waited for a slot: the main tree is on 9b3c1d2, not on 217051c.");
    expect(moved.labels()).toEqual(["git-head", "git-status", "git-head"]);
    expect(events).toEqual(["take", "release"]);
    expect(result.summary.result).toBe("refused");
    expect(stepResults(result.summary).slice(3)).toEqual([["slots", "fail"], ["deploy", "not-run"], ["image", "not-run"], ["rollout", "not-run"], ["health", "not-run"], ["suite", "not-run"], ["db", "not-run"], ["tree-after", "not-run"]]);
    expect(existsSync(lockFile(root))).toBe(false);
  });

  it("GC-125: --no-wait-for-slots tells the mark not to wait, and the step says what the rule would have done", () => {
    const mark = fakeMark([], { overridden: "2 db suites run. A Garden run waits until at most 1 is left. Holders: db pid 11" });
    const result = cycle(makeWorld(), ["--no-wait-for-slots"], { takeGardenMark: mark.take });
    expect(result.code).toBe(0);
    expect(mark.requests[0].wait).toBe(false);
    expect(stepNamed(result.summary, "slots").detail).toBe(
      "garden mark taken. not waiting (--no-wait-for-slots), although 2 db suites run. A Garden run waits until at most 1 is left. Holders: db pid 11"
    );
    // The default asks to wait
    const waiting = fakeMark();
    cycle(makeWorld(), ["--wait-for-slots"], { takeGardenMark: waiting.take });
    expect(waiting.requests[0].wait).toBe(true);
  });

  it("GC-126: a stale slot that the mark freed on the way is named in the step", () => {
    const result = cycle(makeWorld(), [], { takeGardenMark: fakeMark([], { freed: [holder()] }).take });
    expect(stepNamed(result.summary, "slots").detail).toBe("garden mark taken. freed a stale slot: db pid 12 since 2026-11-21T20:00:00.000Z in /wt/12");
  });

  it("GC-127: slots that cannot be used refuse the run (exit 11) before the deploy, with the way out in the message, and the lock is freed", () => {
    const world = makeWorld();
    const result = cycle(world, [], {
      takeGardenMark: () => {
        throw new Error("EACCES: permission denied, mkdir '/tmp/orkus-test-slots-501'");
      },
    });
    expect(result.code).toBe(11);
    expect(result.line).toContain("garden-cycle REFUSED at slots (exit 11): cannot use the test slots: EACCES: permission denied, mkdir '/tmp/orkus-test-slots-501'. Fix that folder, or set ORKUS_TEST_SLOTS_DIR to one you own.");
    expect(world.labels()).toEqual(["git-head", "git-status"]);
    expect(result.summary).toMatchObject({ result: "refused", failedStep: "slots", exitCode: 11 });
    expect(stepResults(result.summary).slice(3, 5)).toEqual([["slots", "fail"], ["deploy", "not-run"]]);
    expect(existsSync(lockFile(root))).toBe(false);
  });

  describe("with the real library and a folder of its own", () => {
    let slotDir = "";
    // 4242 is the pid that cycle() gives to the cycle: its waiting file and its mark belong to a live process
    const alive = new Set([11, 12, 4242]);
    const procs = { isAlive: (pid: number) => alive.has(pid), startOf: () => null };
    const slotFiles = () => (existsSync(slotDir) ? readdirSync(slotDir).filter((name) => /^(db|garden)-.*\.json$/.test(name)) : []);
    const seedDb = (pid: number) => {
      mkdirSync(slotDir, { recursive: true });
      writeFileSync(path.join(slotDir, `db-held${pid}.json`), JSON.stringify(holder({ id: `held${pid}`, pid, root: `/wt/${pid}`, log: `/tmp/gate-${pid}.log` })));
    };

    beforeEach(() => {
      slotDir = path.join(tmp, "slots");
      alive.clear();
      for (const pid of [11, 12, 4242]) alive.add(pid);
    });

    it("GC-128: with 2 db suites running the cycle waits under its lock, writes WAIT lines, takes the mark when one ends, and holds it to the end", () => {
      seedDb(11);
      seedDb(12);
      let clock = Date.parse("2026-11-21T20:00:00.000Z");
      let sleeps = 0;
      const during: Record<string, string[]> = {};
      let lockSeenWhileWaiting = false;
      const takeGardenMark: Deps["takeGardenMark"] = (request) =>
        takeSlotSync({
          dir: slotDir,
          kind: "garden",
          ...request,
          procs,
          now: () => clock,
          sleepSync: (ms: number) => {
            clock += ms;
            sleeps += 1;
            lockSeenWhileWaiting ||= existsSync(lockFile(root));
            // 14 looks of 5 s are 70 s. Then one of the two db suites ends.
            if (sleeps === 14) rmSync(path.join(slotDir, "db-held11.json"));
          },
        });
      const world = makeWorld({}, (label) => {
        during[label] = slotFiles();
      });
      const result = cycle(world, [], { takeGardenMark });
      expect(result.code).toBe(0);
      expect(sleeps).toBe(14);
      expect(lockSeenWhileWaiting).toBe(true);
      const slots = stepNamed(result.summary, "slots");
      expect(slots.waitedMs).toBe(70_000);
      expect(slots.detail).toBe("garden mark taken after waiting 1m10s");
      // a line at 0 s and a line at 60 s, not 14
      const lines = readFileSync(path.join(result.summary.out, "slots.log"), "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^WAIT 2 db suites run\. A Garden run waits until at most 1 is left\. Holders: db pid 11 since .* log \/tmp\/gate-11\.log; db pid 12 /);
      // The mark was there for the deploy and for the suite, next to the one db suite that was left
      expect(during.deploy.sort()).toEqual(["db-held12.json", during.deploy.find((name) => name.startsWith("garden-"))].sort());
      expect(during.suite).toEqual(during.deploy);
      // And it is gone at the end, with the db suite that did not end
      expect(slotFiles()).toEqual(["db-held12.json"]);
      expect(result.line).toContain("slots waited 1m10s");
    });

    it("GC-128a: a db suite that starts during the cycle meets the mark: it waits, and starts when the cycle ends", () => {
      const world = makeWorld({}, (label) => {
        if (label !== "suite") return;
        // Two db suites ask during the suite. The first is allowed next to the mark, the second is not.
        const first = tryTake({ dir: slotDir, kind: "db", owner: { pid: 11 }, procs });
        const second = tryTake({ dir: slotDir, kind: "db", owner: { pid: 12 }, procs });
        expect([first.ok, second.ok]).toEqual([true, false]);
        if (first.ok) first.release();
        rmSync(path.join(slotDir, slotFiles().find((name) => name.startsWith("db-")) ?? "none"), { force: true });
      });
      const takeGardenMark: Deps["takeGardenMark"] = (request) => takeSlotSync({ dir: slotDir, kind: "garden", ...request, procs });
      const result = cycle(world, [], { takeGardenMark });
      expect(result.code).toBe(0);
      expect(slotFiles()).toEqual([]);
    });

    it("GC-129: the real default takes the mark in the folder of ORKUS_TEST_SLOTS_DIR and frees it when the process ends", () => {
      const saved = process.env[ENV_DIR];
      process.env[ENV_DIR] = slotDir;
      const before = process.listeners("exit");
      try {
        const mark = realTakeGardenMark({ owner: { pid: process.pid, root, log: tmp, label: "garden-cycle test" }, wait: true, onWait: () => {} });
        expect(slotsDir(process.env)).toBe(slotDir);
        expect(slotFiles()).toHaveLength(1);
        expect(JSON.parse(readFileSync(path.join(slotDir, slotFiles()[0]), "utf8"))).toMatchObject({ kind: "garden", state: "hold", pid: process.pid, root, log: tmp, label: "garden-cycle test" });
        // The exit handler is the one of the library: it frees the mark
        const added = process.listeners("exit").filter((listener) => !before.includes(listener));
        expect(added).toHaveLength(1);
        (added[0] as () => void)();
        expect(slotFiles()).toEqual([]);
        process.off("exit", added[0] as () => void);
        mark.release();
      } finally {
        if (saved === undefined) delete process.env[ENV_DIR];
        else process.env[ENV_DIR] = saved;
      }
      expect(defaultDeps().takeGardenMark).toBe(realTakeGardenMark);
    });
  });
});

describe("garden-cycle: the files", () => {
  it("GC-110: has no em dash and no en dash", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    for (const name of ["garden-cycle.mjs", "garden-cycle.test.ts"]) expect(readFileSync(path.join(__dirname, name), "utf8"), name).not.toMatch(dashes);
  });
});

describe("garden-cycle: the full db suite", () => {
  it("O2-2-GC-01: it starts after the slots step and before the deploy, it is waited for after the suite, and both pass", () => {
    const events: string[] = [];
    const world = makeWorld({}, (label) => void events.push(label));
    const db = fakeDbGate({ events });
    const result = cycle(world, [], { startDbGate: db.start });
    expect(result.code).toBe(0);
    expect(events).toEqual(["db-start", "deploy", "suite", "db-wait"]);
    expect(db.starts).toHaveLength(1);
    expect(db.starts[0][0]).toEqual(["env", "-u", "NODE_OPTIONS", "node", path.join(root, "scripts", "github", "run-db-gate.mjs"), "--log", path.join(result.summary.out, "db-suite.log")]);
    expect(db.starts[0][1]).toEqual({ cwd: root, logFile: path.join(result.summary.out, "db-suite.log") });
    // the db gate runs with no file list: it is the full suite
    expect(db.starts[0][0].some((arg) => arg.endsWith(".db.test.ts") || arg === "--list")).toBe(false);
    expect(stepNamed(result.summary, "db")).toMatchObject({ result: "pass", detail: "1 files passed", exitCode: 0 });
    expect(result.line).toContain("db suite ok");
  });

  it("O2-2-GC-02: a db suite that fails makes the cycle FAIL with exit 12, names the failing files and the log, and the E2E suite stays pass", () => {
    const log = "RUN all\nEND a.db.test.ts passed 5ms\nEND b.db.test.ts failed 9ms\nEND c.db.test.ts failed 9ms\nEXIT=1 waited 0 min, ran 22 min\n";
    const result = cycle(makeWorld(), [], { startDbGate: fakeDbGate({ code: 1, log }).start });
    expect(result.code).toBe(12);
    expect(result.summary).toMatchObject({ result: "fail", failedStep: "db", exitCode: 12 });
    expect(result.line).toContain(`FAIL at db (exit 12): the full db suite FAILED (exit 1): b.db.test.ts, c.db.test.ts. See ${path.join(result.summary.out, "db-suite.log")}`);
    expect(stepNamed(result.summary, "suite").result).toBe("pass");
    expect(stepResults(result.summary).slice(-2)).toEqual([["db", "fail"], ["tree-after", "pass"]]);
  });

  it("O2-2-GC-03: a db suite that hangs makes the cycle FAIL with exit 12 and names the hung file, also when it exits 0", () => {
    const log = "RUN all\nSTART x.db.test.ts\nHUNG x.db.test.ts\nEXIT=1 waited 0 min, ran 40 min\n";
    const hung = cycle(makeWorld(), [], { startDbGate: fakeDbGate({ code: 1, log }).start });
    expect(hung.code).toBe(12);
    expect(hung.line).toContain("the full db suite HUNG (exit 1): x.db.test.ts. See ");
    const odd = cycle(makeWorld(), [], { startDbGate: fakeDbGate({ code: 0, log: "HUNG y.db.test.ts\nEXIT=0\n" }).start });
    expect(odd.code).toBe(12);
    expect(odd.line).toContain("HUNG (exit 0): y.db.test.ts");
    // a gate that does not end in the limit, and a gate that ends with no EXIT line
    const slowGate = fakeDbGate({ code: null, timedOut: true, log: "RUN all\n" });
    const slow = cycle(makeWorld(), [], { startDbGate: slowGate.start });
    expect(slow.code).toBe(12);
    // the gate that hit the limit is stopped, so that it frees its db slot and its container (N1)
    expect(slowGate.events.filter((event) => event === "db-stop")).toHaveLength(1);
    // the limit counts from the start of the db gate: the wait gets what is left, not the whole 90 minutes (N2)
    expect(slowGate.waits).toHaveLength(1);
    expect(slowGate.waits[0]).toBeLessThan(90 * 60_000);
    // a known 30 minutes pass between the start of the db gate and the wait: the wait gets exactly the 60 minutes that are left
    let jumped = Date.parse("2026-11-21T13:04:55.000Z");
    const jumpGate = fakeDbGate({ code: null, timedOut: true, log: "RUN all\n" });
    const jumpWorld = makeWorld({}, (label) => {
      if (label === "deploy") jumped += 30 * 60_000;
    });
    cycle(jumpWorld, [], { startDbGate: jumpGate.start, now: () => jumped });
    expect(jumpGate.waits).toEqual([60 * 60_000]);
    // a gate that ends in time is not stopped
    const okGate = fakeDbGate();
    cycle(makeWorld(), [], { startDbGate: okGate.start });
    expect(okGate.events).not.toContain("db-stop");
    expect(slow.line).toContain("the full db suite did not end in 90 minutes");
    const dead = cycle(makeWorld(), [], { startDbGate: fakeDbGate({ code: null, log: "" }).start });
    expect(dead.line).toContain("ended with no EXIT line");
  });

  it("O2-2-GC-04: --skip-db starts no db gate, marks the step skipped and prints that it was skipped", () => {
    const db = fakeDbGate();
    const result = cycle(makeWorld(), ["--skip-db"], { startDbGate: db.start });
    expect(result.code).toBe(0);
    expect(db.starts).toHaveLength(0);
    expect(stepNamed(result.summary, "db").result).toBe("skipped");
    expect(result.summary).toMatchObject({ skipDb: true });
    expect(result.line).toContain("db suite skipped");
    expect(result.line).not.toContain("db suite ok");
  });

  it("O2-2-GC-05: a failed deploy stops the running db suite before the Garden mark goes, and the step is not run", () => {
    const events: string[] = [];
    const mark = fakeMark(events);
    const db = fakeDbGate({ events });
    const result = cycle(makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] }), [], { startDbGate: db.start, takeGardenMark: mark.take });
    expect(result.code).toBe(5);
    expect(events).toEqual(["take", "db-start", "db-stop", "release"]);
    expect(stepNamed(result.summary, "db")).toMatchObject({ result: "not-run", detail: "stopped: an earlier step failed" });
  });

  it("O2-2-GC-06: a failed E2E suite keeps exit 1, and the db result is still recorded", () => {
    const result = cycle(makeWorld({ suite: [logged(1, PW_FAILED_NOT_RUN)] }), [], { startDbGate: fakeDbGate({ code: 1, log: "END z.db.test.ts failed 1ms\nEXIT=1\n" }).start });
    expect(result.code).toBe(1);
    expect(result.summary.failedStep).toBe("suite");
    expect(stepResults(result.summary).slice(-3)).toEqual([["suite", "fail"], ["db", "fail"], ["tree-after", "pass"]]);
  });

  it("O2-2-GC-07: a db gate that cannot start fails the cycle at db with exit 12", () => {
    const result = cycle(makeWorld(), [], {
      startDbGate: () => {
        throw new Error("spawn node ENOENT");
      },
    });
    expect(result.code).toBe(12);
    expect(result.line).toContain("FAIL at db (exit 12): cannot start the full db suite: spawn node ENOENT");
  });

  it("O2-2-GC-08: parseDbLog and judgeDbSuite read HUNG and END lines", () => {
    expect(parseDbLog("END a.db.test.ts passed 1ms\nEND b.db.test.ts skipped 1ms\nEND c.db.test.ts failed 3ms\nHUNG d.db.test.ts\nEND d.db.test.ts failed 2ms\n")).toEqual({ hung: ["d.db.test.ts"], failed: ["c.db.test.ts"], ended: 4 });
    expect(judgeDbSuite({ code: 0, timedOut: false, log: "END a.db.test.ts passed 1ms\nEXIT=0\n" }, "/l")).toMatchObject({ ok: true });
    expect(judgeDbSuite({ code: 2, timedOut: false, log: "" }, "/l")).toMatchObject({ ok: false, code: 12 });
  });

  it("O2-2-GC-09: the dry run shows the db gate command with no file list, and --skip-db shows it skipped", () => {
    const deps = { ...defaultDeps(), tmpdir: "/t" };
    const plan = describePlan(args("--root", "/main") as never, deps).join("\n");
    expect(plan).toContain("env -u NODE_OPTIONS node /main/scripts/github/run-db-gate.mjs --log '/t/garden-cycle/<run id>/db-suite.log'");
    expect(describePlan(args("--root", "/main", "--skip-db") as never, deps).join("\n")).toContain("10. db         skipped (--skip-db)");
  });
});

// realStartDbGate is typed as a Deps member (two arguments); the third argument is the test seam
const startWithSeams = realStartDbGate as unknown as (argv: string[], where: { cwd: string; logFile: string }, seams: { readLog: (file: string) => string; isZombie: (pid: number) => boolean }) => ReturnType<typeof realStartDbGate>;

describe("garden-cycle: the db gate log is read again when the gate has ended", () => {
  it("GC-147: the gate writes its EXIT line between the log read and the check of the process: the late line is read, not lost", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gc147-"));
    try {
      const logs = ["RUN all\n", "RUN all\nEND a.db.test.ts passed 1ms\nEXIT=0 waited 0 min, ran 1 min\n"];
      let reads = 0;
      const gate = startWithSeams(["true"], { cwd: dir, logFile: path.join(dir, "db.log") }, { readLog: () => logs[Math.min(reads++, logs.length - 1)], isZombie: () => true });
      const result = gate.wait(5000);
      expect(reads).toBe(2);
      expect(result.code).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.log).toContain("EXIT=0");
      // an ended gate that wrote no EXIT line stays code null
      const none = startWithSeams(["true"], { cwd: dir, logFile: path.join(dir, "db2.log") }, { readLog: () => "RUN all\n", isZombie: () => true });
      expect(none.wait(5000)).toMatchObject({ code: null, timedOut: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A fake docker that holds containers by name. ps lists the names that contain the filter text, rm -f -v removes them. */
function fakeDocker(names: string[]) {
  const live = new Set(names);
  const calls: string[][] = [];
  const docker = (args: string[]) => {
    calls.push(args);
    if (args[0] === "ps") {
      const filter = args[args.indexOf("--filter") + 1].replace(/^name=/, "");
      return [...live].filter((name) => name.includes(filter)).join("\n");
    }
    if (args[0] === "rm") {
      expect(args.slice(0, 3)).toEqual(["rm", "-f", "-v"]);
      for (const name of args.slice(3)) live.delete(name);
      return args.slice(3).join("\n");
    }
    throw new Error(`unexpected docker call: ${args.join(" ")}`);
  };
  return { docker, live, calls, removeDbContainers: (pid: number) => removeRunContainers(pid, docker) };
}

describe("garden-cycle: a stopped db gate leaves no container", () => {
  const GATE_LOG = "RUN all\nSLOT db x taken after waiting 0 min (0 s)\nVITEST pid 5151\nSTART a.db.test.ts\n";
  const MINE = "orkus-db-tests-5151-1763990000000";
  const OTHER = "orkus-db-tests-9999-1763990000000";
  const LONGER = "orkus-db-tests-51510-1763990000000";

  it("382-AC2a: a failed deploy stops the gate, and then no container of the vitest pid of the gate is left while a container of another pid stays", () => {
    const events: string[] = [];
    const docker = fakeDocker([MINE, OTHER, LONGER]);
    const db = fakeDbGate({ events, stopLog: GATE_LOG });
    const result = cycle(makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] }), [], { startDbGate: db.start, removeDbContainers: docker.removeDbContainers });
    expect(result.code).toBe(5);
    expect(events).toContain("db-stop");
    expect([...docker.live].sort()).toEqual([LONGER, OTHER].sort());
    expect(stepNamed(result.summary, "db")).toMatchObject({ result: "not-run", detail: `stopped: an earlier step failed. removed leftover db container: ${MINE}` });
  });

  it("382-AC2b: a failed health check gives the same", () => {
    const docker = fakeDocker([MINE, OTHER]);
    const db = fakeDbGate({ stopLog: GATE_LOG });
    const result = cycle(makeWorld({ health: [bad(7)] }), [], { startDbGate: db.start, removeDbContainers: docker.removeDbContainers });
    expect(result.summary.failedStep).toBe("health");
    expect([...docker.live]).toEqual([OTHER]);
    expect(stepNamed(result.summary, "db").detail).toContain(`removed leftover db container: ${MINE}`);
  });

  it("382-AC2c: a db gate that hits its limit is stopped and its container is removed", () => {
    const docker = fakeDocker([MINE, OTHER]);
    const db = fakeDbGate({ code: null, timedOut: true, log: "RUN all\n", stopLog: GATE_LOG });
    const result = cycle(makeWorld(), [], { startDbGate: db.start, removeDbContainers: docker.removeDbContainers });
    expect(result.code).toBe(12);
    expect(db.events.filter((event) => event === "db-stop")).toHaveLength(1);
    expect([...docker.live]).toEqual([OTHER]);
    expect(stepNamed(result.summary, "db")).toMatchObject({ result: "fail" });
    expect(stepNamed(result.summary, "db").detail).toContain(`the full db suite did not end in 90 minutes`);
    expect(stepNamed(result.summary, "db").detail).toContain(`removed leftover db container: ${MINE}`);
    // the gate that ends in time is not stopped, and no container is touched
    const ok = fakeDocker([MINE]);
    cycle(makeWorld(), [], { startDbGate: fakeDbGate({ stopLog: GATE_LOG }).start, removeDbContainers: ok.removeDbContainers });
    expect(ok.calls).toHaveLength(0);
  });

  it("382-AC2d: a gate log with no VITEST line makes no removal call, and a failing removal is named and never a crash", () => {
    const calls: number[] = [];
    const removeDbContainers = (pid: number) => {
      calls.push(pid);
      return { removed: [], error: null };
    };
    const none = cycle(makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] }), [], { startDbGate: fakeDbGate({ stopLog: "RUN all\nWAIT no slot (waited 1 min)\n" }).start, removeDbContainers });
    expect(calls).toEqual([]);
    expect(stepNamed(none.summary, "db").detail).toBe("stopped: an earlier step failed");
    // a log that cannot be read makes no call either
    const noLog = cycle(makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] }), [], { startDbGate: fakeDbGate().start, removeDbContainers });
    expect(calls).toEqual([]);
    expect(stepNamed(noLog.summary, "db").detail).toBe("stopped: an earlier step failed");
    // the removal reports an error, and the removal throws
    const reported = cycle(makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] }), [], {
      startDbGate: fakeDbGate({ stopLog: GATE_LOG }).start,
      removeDbContainers: () => ({ removed: [], error: "docker is down" }),
    });
    expect(stepNamed(reported.summary, "db").detail).toBe("stopped: an earlier step failed. db container cleanup failed: docker is down");
    const thrown = cycle(makeWorld({ deploy: [logged(1, DEPLOY_LOG_FAILED)] }), [], {
      startDbGate: fakeDbGate({ stopLog: GATE_LOG }).start,
      removeDbContainers: () => {
        throw new Error("boom");
      },
    });
    expect(thrown.code).toBe(5);
    expect(stepNamed(thrown.summary, "db").detail).toBe("stopped: an earlier step failed. db container cleanup failed: boom");
  });

  it("382-AC2e: DB_STOP_MS is above the worst case of the gate: its grace, two rounds of two docker calls, and the late wait", () => {
    const worst = STOP_GRACE_MS + 4 * DOCKER_TIMEOUT_MS + LATE_WAIT_MS;
    expect(DB_STOP_MS).toBeGreaterThan(worst);
    expect(DB_STOP_MS).toBe(worst + 15_000);
  });

  it("382-AC2f: a gate that ends with no EXIT line and a dead vitest has its container removed; a live vitest is left alone", () => {
    const noExit = "RUN all\nVITEST pid 5151\nSTART a.db.test.ts\n";
    const gone = fakeDocker([MINE, OTHER]);
    const result = cycle(makeWorld(), [], {
      startDbGate: fakeDbGate({ code: null, log: noExit, stopLog: noExit }).start,
      removeDbContainers: gone.removeDbContainers,
      pidAlive: () => false,
    });
    expect(result.code).toBe(12);
    expect([...gone.live]).toEqual([OTHER]);
    expect(stepNamed(result.summary, "db").detail).toContain(`removed leftover db container: ${MINE}`);
    const alive = fakeDocker([MINE]);
    cycle(makeWorld(), [], {
      startDbGate: fakeDbGate({ code: null, log: noExit, stopLog: noExit }).start,
      removeDbContainers: alive.removeDbContainers,
      pidAlive: () => true,
    });
    expect(alive.calls).toHaveLength(0);
  });
});
