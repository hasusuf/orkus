import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import DbGateReporter from "./db-gate-reporter.mjs";
import {
  DEFAULT_HANG_MINUTES,
  NO_FILE,
  STOP_GRACE_MS,
  cleanupLine,
  defaultDeps,
  endLine,
  exitCodeOf,
  exitLine,
  forkWorkers,
  hungLine,
  isHung,
  killLine,
  main,
  openFile,
  parseArgs,
  parseList,
  parseProcessList,
  launchVitest,
  signalLine,
  slotLine,
  staleLine,
  startLine,
  TIME_EVERY_MS,
  timeLine,
  vitestLine,
  waitLine,
} from "./run-db-gate.mjs";
import { ENV_DIR, processStart, slotsDir, tryTake } from "./test-slots.mjs";

/**
 * scripts/github/run-db-gate.mjs: gate 3 runs the db suite with a progress log and a hang watchdog.
 * These are the pure parts: the lines of the log, the file that hung, the hang rule, the exit code, the command line, the
 * list of paths and the choice of the worker to stop. The real run, with a file that blocks its worker, was done by hand
 * (see the issue): it needs Docker, so it is not part of npm test.
 *
 * The slots are tested further down, with a fake vitest and a fake signal source (no Docker), and in two real
 * processes whose vitest is a fake (a thrown error, or a node process that sleeps).
 */

const A = "lib/procurement/spend.server.db.test.ts";
const B = "app/api/v1/domains/[domainId]/assign/route.db.test.ts";
const C = "server-ban-sync.db.test.ts";

const args = (...argv: string[]) => parseArgs(argv) as Record<string, unknown>;
/** The last line of a run: the exit code, then the minutes of the wait and of the run */
const exitOf = (code: number) => new RegExp(`^EXIT=${code} waited \\d+ min, ran \\d+ min$`);

describe("run-db-gate log lines", () => {
  it("every line has a fixed shape that the brief and the poll rely on", () => {
    expect(startLine(A)).toBe(`START ${A}`);
    expect(endLine(A, "passed", 1790)).toBe(`END ${A} passed 1790ms`);
    expect(hungLine(B)).toBe(`HUNG ${B}`);
    expect(hungLine(null)).toBe(`HUNG ${NO_FILE}`);
    expect(exitLine(0)).toBe("EXIT=0");
    // the end of a run gives the minutes of the wait for a slot and of the run; the code stays right after EXIT=
    expect(exitLine(0, 180_000, 1_320_000)).toBe("EXIT=0 waited 3 min, ran 22 min");
    expect(exitLine(143, 59_999, 0)).toBe("EXIT=143 waited 0 min, ran 0 min");
    // The poll of the gate runner is grep "^EXIT=", so no other line may start with it
    for (const line of [startLine(A), endLine(A, "failed", 5), hungLine(B), hungLine(null)]) expect(line.startsWith("EXIT=")).toBe(false);
  });
});

describe("run-db-gate openFile: the file that started and did not end", () => {
  it("an empty log, or a log with only the lines of vitest, has no open file", () => {
    expect(openFile("")).toBeNull();
    expect(openFile("RUN 4 listed db test files, hang limit 15 min\n RUN  v5.0.3 /repo\n")).toBeNull();
  });

  it("a START without an END is the open file", () => {
    expect(openFile(`${startLine(A)}\n`)).toBe(A);
    expect(openFile(`${startLine(A)}\n${endLine(A, "passed", 10)}\n${startLine(B)}\n`)).toBe(B);
  });

  it("an END closes the file it names", () => {
    expect(openFile(`${startLine(A)}\n${endLine(A, "passed", 10)}\n`)).toBeNull();
    expect(openFile(`${startLine(A)}\n${endLine(A, "failed", 10)}\n${startLine(B)}\n${endLine(B, "passed", 20)}\n`)).toBeNull();
  });

  it("an END of another file does not close the open file", () => {
    expect(openFile(`${startLine(A)}\n${endLine(B, "passed", 10)}\n`)).toBe(A);
  });

  it("a new START replaces an older open file: vitest may not report the end of a file whose worker was stopped", () => {
    expect(openFile(`${startLine(A)}\nHUNG ${A}\n${startLine(B)}\n`)).toBe(B);
    expect(openFile(`${startLine(A)}\nHUNG ${A}\n${startLine(B)}\n${endLine(B, "passed", 9)}\n`)).toBeNull();
  });

  it("the other lines of the log do not matter: vitest output, HUNG, WATCHDOG, ERROR and EXIT", () => {
    const text = [
      "RUN all db test files, hang limit 15 min, 2026-11-20T10:00:00.000Z",
      `${startLine(A)}`,
      ` ✓ ${A} (3 tests) 1649ms`,
      "stdout | " + A + " > M5-15 loadSpendInvoices",
      "WATCHDOG no line for 15 min. SIGTERM sent to the worker (pid 4242).",
      "Error: Worker exited unexpectedly with signal SIGTERM during running state while running test file " + A,
      "EXIT=1",
    ].join("\n");
    expect(openFile(text)).toBe(A);
  });

  it("a line that only starts like START or END, without a space and a name, is not a file line", () => {
    expect(openFile("STARTED up\nSTART\nEND\nSTART \n")).toBeNull();
  });

  it("reads what the reporter writes", () => {
    const lines: string[] = [];
    const reporter = new DbGateReporter({ write: (line: string) => lines.push(line) });
    const fakeModule = (file: string) => ({ moduleId: `/repo/${file}`, relativeModuleId: file, state: () => "passed" });
    reporter.onTestModuleQueued(fakeModule(C));
    expect(openFile(lines.join("\n"))).toBe(C);
    reporter.onTestModuleEnd(fakeModule(C));
    expect(openFile(lines.join("\n"))).toBeNull();
  });
});

describe("run-db-gate reporter", () => {
  const fakeModule = (file: string, state = "passed") => ({ moduleId: `/repo/${file}`, relativeModuleId: file, state: () => state });

  it("writes a START line when the worker starts on a file and an END line with its state when the file ends", () => {
    const lines: string[] = [];
    const reporter = new DbGateReporter({ write: (line: string) => lines.push(line) });
    reporter.onTestModuleQueued(fakeModule(A));
    reporter.onTestModuleEnd(fakeModule(A, "failed"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`START ${A}`);
    expect(lines[1]).toMatch(new RegExp(`^END ${A.replace(/[.]/g, "\\.")} failed \\d+ms$`));
  });

  it("vitest builds it with no options, so it writes to stdout by default", () => {
    const reporter = new DbGateReporter(undefined);
    expect(typeof reporter.write).toBe("function");
  });
});

describe("run-db-gate isHung: the watchdog rule", () => {
  const limit = 15 * 60_000;

  it("is not hung while the last line is younger than the limit", () => {
    expect(isHung({ now: 1_000, lastGrowthAt: 1_000, thresholdMs: limit })).toBe(false);
    expect(isHung({ now: 1_000 + limit - 1, lastGrowthAt: 1_000, thresholdMs: limit })).toBe(false);
  });

  it("is hung when no line reached the log for the limit, and after it", () => {
    expect(isHung({ now: 1_000 + limit, lastGrowthAt: 1_000, thresholdMs: limit })).toBe(true);
    expect(isHung({ now: 1_000 + limit * 4, lastGrowthAt: 1_000, thresholdMs: limit })).toBe(true);
  });

  it("a short limit, as in a test run, works the same way", () => {
    expect(isHung({ now: 61_000, lastGrowthAt: 0, thresholdMs: 60_000 })).toBe(true);
    expect(isHung({ now: 59_999, lastGrowthAt: 0, thresholdMs: 60_000 })).toBe(false);
  });

  it("the default limit is 15 minutes", () => {
    expect(DEFAULT_HANG_MINUTES).toBe(15);
  });
});

describe("run-db-gate exitCodeOf", () => {
  it("passes the code of vitest on", () => {
    expect(exitCodeOf({ code: 0, signal: null, hungCount: 0 })).toBe(0);
    expect(exitCodeOf({ code: 1, signal: null, hungCount: 0 })).toBe(1);
    expect(exitCodeOf({ code: 7, signal: null, hungCount: 2 })).toBe(7);
  });

  it("after a hang the code is never 0", () => {
    expect(exitCodeOf({ code: 0, signal: null, hungCount: 1 })).toBe(1);
    expect(exitCodeOf({ code: 0, signal: null, hungCount: 3 })).toBe(1);
  });

  it("a signal gives 128 plus its number, as a shell does, and an unknown end gives 1", () => {
    expect(exitCodeOf({ code: null, signal: "SIGTERM", hungCount: 0 })).toBe(143);
    expect(exitCodeOf({ code: null, signal: "SIGKILL", hungCount: 0 })).toBe(137);
    expect(exitCodeOf({ code: null, signal: null, hungCount: 0 })).toBe(1);
    expect(exitCodeOf({ code: null, signal: "SIGNOPE", hungCount: 0 })).toBe(1);
  });
});

describe("run-db-gate parseArgs", () => {
  it("--log is required", () => {
    expect(args()).toMatchObject({ error: "--log is required" });
    expect(args(A)).toMatchObject({ error: "--log is required" });
  });

  it("the whole suite: only the log, with the default hang limit", () => {
    expect(args("--log", "/tmp/gate3.log")).toEqual({ log: "/tmp/gate3.log", list: null, hangMinutes: 15, paths: [] });
  });

  it("a list file and paths on the command line, in any order", () => {
    expect(args("--list", "/tmp/a.list", "--log", "/tmp/gate3.log", A, B)).toEqual({ log: "/tmp/gate3.log", list: "/tmp/a.list", hangMinutes: 15, paths: [A, B] });
    expect(args(A, "--log", "/tmp/gate3.log")).toMatchObject({ paths: [A] });
  });

  it("--hang-minutes takes a number above 0, a part of a minute too", () => {
    expect(args("--log", "/tmp/g.log", "--hang-minutes", "1")).toMatchObject({ hangMinutes: 1 });
    expect(args("--log", "/tmp/g.log", "--hang-minutes", "0.5")).toMatchObject({ hangMinutes: 0.5 });
    for (const bad of ["0", "-1", "soon", ""]) {
      expect(args("--log", "/tmp/g.log", "--hang-minutes", bad), bad).toMatchObject({ error: expect.stringContaining("--hang-minutes") });
    }
  });

  it("an option without a value, an unknown option and a path that is not a db test are errors", () => {
    expect(args("--log")).toMatchObject({ error: "--log needs a value" });
    expect(args("--log", "/tmp/g.log", "--list")).toMatchObject({ error: "--list needs a value" });
    expect(args("--log", "--list", "/tmp/a.list")).toMatchObject({ error: "--log needs a value" });
    expect(args("--log", "/tmp/g.log", "--watch")).toMatchObject({ error: "unknown option --watch" });
    expect(args("--log", "/tmp/g.log", "ALL")).toMatchObject({ error: "not a db test path: ALL" });
    expect(args("--log", "/tmp/g.log", "lib/foo.test.ts")).toMatchObject({ error: "not a db test path: lib/foo.test.ts" });
  });

  it("--help is its own answer", () => {
    expect(args("--help")).toEqual({ help: true });
    expect(args("-h")).toEqual({ help: true });
  });
});

describe("run-db-gate parseList: the output of db-tests-by-impact.mjs in a file", () => {
  it("one path per line, blank lines and spaces at the ends left out, brackets kept", () => {
    expect(parseList(`${A}\n\n  ${B}  \r\n${C}\n`)).toEqual({ paths: [A, B, C] });
  });

  it("an empty list has no paths (the caller refuses it, so a mistake never runs the whole suite)", () => {
    expect(parseList("")).toEqual({ paths: [] });
    expect(parseList("\n\n")).toEqual({ paths: [] });
  });

  it("a line that is not a db test path is an error: the answers ALL and NONE, an option, a path with a space", () => {
    expect(parseList("ALL\n")).toEqual({ error: "not a db test path: ALL" });
    expect(parseList(`${A}\nNONE\n`)).toEqual({ error: "not a db test path: NONE" });
    expect(parseList("--config evil.ts\n")).toEqual({ error: "not a db test path: --config evil.ts" });
    expect(parseList("lib/a b.db.test.ts\n")).toEqual({ error: "not a db test path: lib/a b.db.test.ts" });
  });
});

describe("run-db-gate: the worker that the watchdog stops", () => {
  const vitest = "/usr/local/bin/node /wt/node_modules/vitest/vitest.mjs run --config vitest.db.config.ts";
  const worker = "/usr/local/bin/node --require /wt/node_modules/vitest/suppress-warnings.cjs /wt/node_modules/vitest/dist/workers/forks.js";
  const listing = [
    "    1     0 /sbin/launchd",
    `  200   100 ${vitest}`,
    `  300   200 ${worker}`,
    "  301   200 docker run -d --rm --name orkus-db-tests-200-1 postgres:16-alpine",
    "  500   300 sleep 617",
    `  400   999 ${worker}`,
    "",
  ].join("\n");

  it("reads the rows of ps -A -o pid=,ppid=,command=", () => {
    const rows = parseProcessList(listing);
    expect(rows).toHaveLength(6);
    expect(rows[1]).toEqual({ pid: 200, ppid: 100, command: vitest });
    expect(rows[4]).toEqual({ pid: 500, ppid: 300, command: "sleep 617" });
  });

  it("the fork worker is a child of this vitest that runs workers/forks.js, and nothing else", () => {
    // Not vitest itself (200), not the docker client (301), not the child of the worker (500), not the worker of another vitest (400)
    expect(forkWorkers(parseProcessList(listing), 200)).toEqual([300]);
  });

  it("no worker, no pid: a vitest with no child gives an empty list", () => {
    expect(forkWorkers(parseProcessList(listing), 300)).toEqual([]);
    expect(forkWorkers([], 200)).toEqual([]);
  });

  it("a Windows style path of the worker is found too", () => {
    expect(forkWorkers([{ pid: 9, ppid: 8, command: "node C:\\wt\\node_modules\\vitest\\dist\\workers\\forks.js" }], 8)).toEqual([9]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The slots: a db slot before vitest, a wait with WAIT lines, and the slot freed on every exit

type Fake = EventEmitter & { pid: number; stdout: PassThrough; stderr: PassThrough; signals: string[]; kill: (signal: string) => boolean; finish: (code: number, lines?: string[]) => void };

/** A vitest that does not exist: it runs until the test tells it to end, or until it is killed (when it obeys the signal). */
function fakeVitest({ obeys = true }: { obeys?: boolean } = {}): Fake {
  const child = new EventEmitter() as Fake;
  child.pid = 4242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.signals = [];
  const end = (code: number | null, signal: string | null) => {
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit("close", code, signal));
  };
  child.finish = (code, lines = []) => {
    for (const line of lines) child.stdout.write(`${line}\n`);
    end(code, null);
  };
  child.kill = (signal) => {
    child.signals.push(signal);
    // SIGKILL cannot be ignored
    if (obeys || signal === "SIGKILL") end(null, signal);
    return true;
  };
  return child;
}

/**
 * A docker that does not exist: it holds containers and volumes in memory and records its calls. ps -a filters like
 * docker does, by a part of the name, so the exact-name rule of the script is tested too. rm removes the volume only with -v.
 */
function fakeDocker({ containers = [] as string[], fail = null as Error | null } = {}) {
  const live = new Set(containers);
  const volumes = new Set(containers);
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (fail) throw fail;
    if (args[0] === "ps") {
      const part = args[args.indexOf("--filter") + 1].replace(/^name=/, "");
      return [...live].filter((name) => name.includes(part)).map((name) => `${name}\n`).join("");
    }
    if (args[0] === "rm") {
      const names = args.filter((arg) => !arg.startsWith("-") && arg !== "rm");
      for (const name of names) {
        live.delete(name);
        if (args.includes("-v")) volumes.delete(name);
      }
      return names.join("\n");
    }
    throw new Error(`fake docker: unexpected ${args.join(" ")}`);
  };
  return { run, calls, live, volumes, add: (name: string) => (live.add(name), volumes.add(name)) };
}

const hand = (kind: "db" | "garden", pid: number, extra: Record<string, unknown> = {}) => ({
  id: `held${pid}`,
  kind,
  state: "hold",
  pid,
  procStart: null,
  startedAt: "2026-11-21T20:00:00.000Z",
  expiresAt: null,
  root: `/wt/${pid}`,
  log: `/tmp/gate-${pid}.log`,
  label: "db suite, all files",
  ...extra,
});

describe("run-db-gate slots", () => {
  let tmp = "";
  let slotDir = "";
  let log = "";
  const alive = new Set<number>([11, 12]);
  const procs = { isAlive: (pid: number) => alive.has(pid), startOf: () => null };

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "run-db-gate-slots-"));
    slotDir = path.join(tmp, "slots");
    log = path.join(tmp, "logs", "gate3.log");
    alive.clear();
    alive.add(11);
    alive.add(12);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const seed = (...holders: ReturnType<typeof hand>[]) => {
    mkdirSync(slotDir, { recursive: true });
    for (const holder of holders) writeFileSync(path.join(slotDir, `${holder.kind}-${holder.id}.json`), JSON.stringify(holder));
  };
  const slotFiles = () => (existsSync(slotDir) ? readdirSync(slotDir).filter((name) => /^(db|garden)-.*\.json$/.test(name)) : []);
  const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "") : []);
  const until = async (done: () => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!done()) {
      if (Date.now() > deadline) throw new Error(`gave up waiting. The log so far:\n${logLines().join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  /** The dependencies of a run: a fake vitest, a fake signal source, and a slot folder in the temp folder. */
  function world(options: { obeys?: boolean; slots?: Record<string, unknown>; onLaunch?: (child: Fake) => void; extra?: Record<string, unknown>; docker?: ReturnType<typeof fakeDocker> } = {}) {
    const docker = options.docker ?? fakeDocker();
    const signals = new EventEmitter();
    const launched: string[][] = [];
    const children: Fake[] = [];
    const exits: number[] = [];
    // The slot files as they are when vitest starts
    const duringLaunch: Record<string, unknown>[][] = [];
    const deps = {
      slots: { dir: slotDir, pollMs: 10, procs, ...options.slots },
      launch: (paths: string[]) => {
        launched.push(paths);
        duringLaunch.push(slotFiles().map((name) => JSON.parse(readFileSync(path.join(slotDir, name), "utf8"))));
        const child = fakeVitest({ obeys: options.obeys });
        children.push(child);
        options.onLaunch?.(child);
        return child;
      },
      signals,
      exit: (code: number) => void exits.push(code),
      docker: docker.run,
      // No real ps in a test: no docker run is alive, so the late wait ends at once
      runAlive: () => false,
      ...options.extra,
    };
    return { deps, signals, launched, children, exits, duringLaunch, docker, run: (argv: string[] = []) => main(["--log", log, ...argv], deps as never) };
  }

  it("SL-40: the log lines of the slots have a fixed shape, and none starts with EXIT=", () => {
    expect(waitLine("2 db suites run")).toBe("WAIT 2 db suites run (waited 0 min)");
    expect(waitLine("2 db suites run", 3_720_000)).toBe("WAIT 2 db suites run (waited 62 min)");
    expect(slotLine("20261121T200000Z-4242-abcdef", 0)).toBe("SLOT db 20261121T200000Z-4242-abcdef taken after waiting 0 min (0 s)");
    expect(slotLine("x", 999)).toBe("SLOT db x taken after waiting 0 min (1 s)");
    expect(slotLine("x", 183_400)).toBe("SLOT db x taken after waiting 3 min (183 s)");
    expect(signalLine("SIGTERM")).toBe("SIGNAL SIGTERM received, stopping");
    expect(vitestLine(4242)).toBe("VITEST pid 4242: the test database container of this run is orkus-db-tests-4242-<time>");
    expect(staleLine({ id: "a", kind: "db", state: "hold", pid: 12, procStart: null, startedAt: "t", expiresAt: null, root: "/wt/12", log: null, label: null })).toBe(
      "STALE freed the slot of a run that is gone: db pid 12 since t in /wt/12"
    );
    // The poll of the gate runner is grep "^EXIT=": no other line may start with it
    for (const line of [waitLine("x"), slotLine("x", 0), signalLine("SIGINT"), vitestLine(1), staleLine({ id: "a", kind: "db", state: "hold", pid: 1, procStart: null, startedAt: "t", expiresAt: null, root: null, log: null, label: null })]) {
      expect(line.startsWith("EXIT=")).toBe(false);
    }
  });

  it("SL-41: a run takes a db slot before vitest starts, holds it while vitest runs, and frees it before the EXIT line", async () => {
    const w = world({
      onLaunch: (child) => setImmediate(() => child.finish(0, ["START lib/a.db.test.ts", "END lib/a.db.test.ts passed 12ms"])),
    });
    expect(await w.run()).toBe(0);
    const lines = logLines();
    expect(lines[0]).toMatch(/^RUN all db test files, hang limit 15 min, \d{4}-/);
    expect(lines[1]).toMatch(/^SLOT db \S+ taken after waiting 0 min \(0 s\)$/);
    // The CLEANUP line comes after the output of vitest and before EXIT
    expect(lines.slice(2, -1)).toEqual([vitestLine(4242), "START lib/a.db.test.ts", "END lib/a.db.test.ts passed 12ms", "CLEANUP no container of this run left"]);
    expect(lines.at(-1)).toMatch(exitOf(0));
    // When vitest was started, the slot file was there: one db slot of this process, for this worktree and this log
    expect(w.launched).toEqual([[]]);
    expect(w.duringLaunch[0]).toHaveLength(1);
    expect(w.duringLaunch[0][0]).toMatchObject({
      kind: "db",
      state: "hold",
      pid: process.pid,
      root: path.resolve(__dirname, "../.."),
      log,
      label: "db suite, all files",
    });
    // And it was freed
    expect(slotFiles()).toEqual([]);
    expect(w.signals.listenerCount("SIGTERM")).toBe(0);
    expect(w.signals.listenerCount("exit")).toBe(0);
  });

  it("SL-55: the line VITEST pid comes right after the SLOT line, before any output of vitest, and a vitest that cannot start writes none", async () => {
    const w = world({ onLaunch: (child) => setImmediate(() => child.finish(0, ["vitest output"])) });
    expect(await w.run()).toBe(0);
    const lines = logLines();
    const slotAt = lines.findIndex((line) => line.startsWith("SLOT "));
    expect(lines[slotAt + 1]).toBe("VITEST pid 4242: the test database container of this run is orkus-db-tests-4242-<time>");
    expect(lines[slotAt + 2]).toBe("vitest output");
    expect(lines.filter((line) => line.startsWith("VITEST "))).toHaveLength(1);
    // No vitest, no pid: the gate runner then calls no container its own
    const broken = world();
    broken.deps.launch = () => {
      throw new Error("Cannot find package 'vitest'");
    };
    await broken.run();
    expect(logLines().some((line) => line.startsWith("VITEST "))).toBe(false);
  });

  it("SL-56: the global setup names its Postgres container with the pid of the vitest process, which is the pid that the VITEST line gives", () => {
    const setupFile = path.resolve(__dirname, "../../lib/test-support/db-test/global-setup.ts");
    // The setup file is app code of the project: the line is checked only where the file exists
    if (existsSync(setupFile)) expect(readFileSync(setupFile, "utf8")).toContain(`containerName = \`orkus-db-tests-\${process.pid}-\${Date.now()}\``);
    // The script starts vitest as its own child process, and vitest runs the global setup in that process
    expect(readFileSync(path.resolve(__dirname, "run-db-gate.mjs"), "utf8")).toContain("spawnFn(process.execPath, [vitest, \"run\", \"--config\", \"vitest.db.config.ts\"");
  });

  it("SL-57: the TIME line gives the minutes waited and run at a fixed interval, from the start to the end", async () => {
    expect(TIME_EVERY_MS).toBe(60_000);
    expect(timeLine(3 * 60_000, 22 * 60_000 + 59_000)).toBe("TIME waited 3 min, ran 22 min");
    expect(timeLine(0, 0).startsWith("EXIT=")).toBe(false);
    const w = world({ extra: { timeEveryMs: 10 }, onLaunch: (child) => setTimeout(() => child.finish(0, ["START lib/a.db.test.ts", "END lib/a.db.test.ts passed 12ms"]), 120) });
    expect(await w.run()).toBe(0);
    const lines = logLines();
    const times = lines.filter((line) => line.startsWith("TIME "));
    expect(times.length).toBeGreaterThanOrEqual(3);
    for (const line of times) expect(line).toMatch(/^TIME waited \d+ min, ran \d+ min$/);
    // The last line is still the EXIT line: no TIME line comes after it
    expect(lines.at(-1)).toMatch(exitOf(0));
    const exitAt = lines.findIndex((line) => line.startsWith("EXIT="));
    expect(exitAt).toBe(lines.length - 1);
  });

  it("SL-58: the TIME lines do not hold off the hang watchdog: a silent vitest is still found", async () => {
    const held: { child: Fake | null } = { child: null };
    const w = world({
      extra: { timeEveryMs: 5, checkMs: 10 },
      onLaunch: (child) => {
        held.child = child;
        child.stdout.write("START lib/slow.db.test.ts\n");
      },
    });
    // 0.004 min is 240 ms of no output from vitest
    const running = w.run(["--hang-minutes", "0.004"]);
    await until(() => logLines().some((line) => line.startsWith("HUNG ")), 5000);
    expect(logLines().filter((line) => line.startsWith("TIME ")).length).toBeGreaterThan(5);
    expect(logLines()).toContain("HUNG lib/slow.db.test.ts");
    held.child?.finish(0);
    // After a hang the exit code is never 0
    expect(await running).toBe(1);
    expect(logLines().at(-1)).toMatch(exitOf(1));
  });

  it("SL-41a: the paths of a list go to vitest, and the slot says how many files the run has", async () => {
    const w = world({ onLaunch: (child) => setImmediate(() => child.finish(0)) });
    const list = path.join(tmp, "impact.list");
    writeFileSync(list, "lib/a.db.test.ts\nlib/b.db.test.ts\n");
    expect(await w.run(["--list", list])).toBe(0);
    expect(w.launched).toEqual([["lib/a.db.test.ts", "lib/b.db.test.ts"]]);
    expect(logLines()[0]).toContain("RUN 2 listed db test files");
    expect(w.duringLaunch[0]).toHaveLength(1);
    expect(w.duringLaunch[0][0]).toMatchObject({ kind: "db", label: "db suite, 2 listed files" });
  });

  it("SL-42: with no free slot the run waits: the log is cut first (an old EXIT= line is gone), it writes WAIT lines, and vitest starts after the SLOT line", async () => {
    seed(hand("db", 11), hand("db", 12, { id: "held12", startedAt: "2026-11-21T20:05:00.000Z" }));
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "RUN old run\nEXIT=0\n");
    // The clock of the slots moves 3 s at every look, so that the waited time is not 0
    let clock = Date.parse("2026-11-21T20:10:00.000Z");
    const w = world({
      slots: {
        now: () => clock,
        sleep: async () => {
          clock += 3000;
          await new Promise((resolve) => setTimeout(resolve, 15));
        },
      },
      onLaunch: (child) => setImmediate(() => child.finish(0)),
    });
    const running = w.run();
    await until(() => logLines().some((line) => line.startsWith("WAIT ")));
    // Waiting: the log is this run's own, it has no EXIT= line, and vitest has not started
    const waiting = logLines();
    expect(waiting[0]).toMatch(/^RUN all db test files/);
    expect(waiting.some((line) => line.startsWith("EXIT="))).toBe(false);
    expect(waiting[1]).toBe(
      "WAIT 2 db suites run, and at most 2 run at once. Holders: " +
        "db pid 11 since 2026-11-21T20:00:00.000Z in /wt/11 log /tmp/gate-11.log (db suite, all files); " +
        "db pid 12 since 2026-11-21T20:05:00.000Z in /wt/12 log /tmp/gate-12.log (db suite, all files) (waited 0 min)"
    );
    expect(w.launched).toEqual([]);
    // One of the two ends: the run takes the slot and starts vitest
    rmSync(path.join(slotDir, "db-held11.json"));
    expect(await running).toBe(0);
    const lines = logLines();
    const slotIndex = lines.findIndex((line) => line.startsWith("SLOT "));
    expect(slotIndex).toBeGreaterThan(1);
    expect(lines[slotIndex]).toMatch(/^SLOT db \S+ taken after waiting \d+ min \(\d+ s\)$/);
    expect(lines.at(-1)).toMatch(exitOf(0));
    expect(w.launched).toHaveLength(1);
    expect(slotFiles()).toEqual(["db-held12.json"]);
  });

  it("SL-43: a holder whose process is gone is freed, the log says so, and the run goes on at once", async () => {
    seed(hand("db", 11), hand("db", 12));
    alive.delete(12);
    const w = world({ onLaunch: (child) => setImmediate(() => child.finish(0)) });
    expect(await w.run()).toBe(0);
    const lines = logLines();
    expect(lines[1]).toBe("STALE freed the slot of a run that is gone: db pid 12 since 2026-11-21T20:00:00.000Z in /wt/12 log /tmp/gate-12.log (db suite, all files)");
    expect(lines[2]).toMatch(/^SLOT db \S+ taken after waiting 0 min \(0 s\)$/);
    expect(lines.some((line) => line.startsWith("WAIT "))).toBe(false);
  });

  it("SL-44: a failed vitest gives its code, and a vitest that cannot start gives ERROR and 1: the slot is freed in both", async () => {
    const failed = world({ onLaunch: (child) => setImmediate(() => child.finish(1, ["FAIL lib/a.db.test.ts"])) });
    expect(await failed.run()).toBe(1);
    expect(logLines().at(-1)).toMatch(exitOf(1));
    expect(slotFiles()).toEqual([]);

    const broken = world();
    broken.deps.launch = () => {
      throw new Error("Cannot find package 'vitest'");
    };
    expect(await broken.run()).toBe(1);
    expect(logLines().at(-2)).toBe("ERROR Cannot find package 'vitest'");
    expect(logLines().at(-1)).toMatch(exitOf(1));
    expect(slotFiles()).toEqual([]);
    expect(broken.signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("SL-44a: a slot folder that cannot be used gives ERROR and EXIT=1 at once, with no wait and no vitest", async () => {
    const notAFolder = path.join(tmp, "file");
    writeFileSync(notAFolder, "x");
    const w = world({ slots: { dir: notAFolder } });
    expect(await w.run()).toBe(1);
    const lines = logLines();
    expect(lines[1]).toMatch(/^ERROR test slots: /);
    expect(lines.at(-1)).toMatch(exitOf(1));
    expect(w.launched).toEqual([]);
  });

  it("SL-45: SIGTERM while vitest runs goes on to vitest, the exit code is 143, EXIT=143 is the last line, and the slot is freed", async () => {
    const w = world();
    const running = w.run();
    await until(() => w.children.length === 1);
    expect(slotFiles()).toHaveLength(1);
    w.signals.emit("SIGTERM");
    expect(await running).toBe(143);
    expect(w.children[0].signals).toEqual(["SIGTERM"]);
    const lines = logLines();
    expect(lines).toContain("SIGNAL SIGTERM received, stopping");
    expect(lines.at(-1)).toMatch(exitOf(143));
    expect(slotFiles()).toEqual([]);
    expect(w.signals.listenerCount("SIGTERM")).toBe(0);
    expect(w.signals.listenerCount("SIGINT")).toBe(0);
    expect(w.signals.listenerCount("SIGHUP")).toBe(0);
  });

  it("SL-45a: SIGINT gives 130 and SIGHUP gives 129, as a shell does", async () => {
    for (const [signal, code] of [["SIGINT", 130], ["SIGHUP", 129]] as const) {
      const w = world();
      const running = w.run();
      await until(() => w.children.length === 1);
      w.signals.emit(signal);
      expect(await running, signal).toBe(code);
      expect(w.children[0].signals).toEqual([signal]);
      expect(logLines().at(-1)).toMatch(exitOf(code));
      expect(slotFiles()).toEqual([]);
    }
  });

  it("SL-46: SIGTERM while the run waits for a slot: no vitest, no slot of its own, the other holders stay, EXIT=143", async () => {
    seed(hand("db", 11), hand("db", 12));
    const w = world();
    const running = w.run();
    await until(() => logLines().some((line) => line.startsWith("WAIT ")));
    // It has registered as a waiting run
    expect(slotFiles()).toHaveLength(3);
    w.signals.emit("SIGTERM");
    expect(await running).toBe(143);
    expect(w.launched).toEqual([]);
    expect(slotFiles().sort()).toEqual(["db-held11.json", "db-held12.json"]);
    const lines = logLines();
    expect(lines).toContain("SIGNAL SIGTERM received, stopping");
    expect(lines.some((line) => line.startsWith("SLOT "))).toBe(false);
    expect(lines.at(-1)).toMatch(exitOf(143));
  });

  it("SL-47: a second signal does not wait for vitest: the slot is freed, EXIT is written and the process ends", async () => {
    // A vitest that does not stop on the signal
    const w = world({ obeys: false });
    const running = w.run();
    await until(() => w.children.length === 1);
    w.signals.emit("SIGTERM");
    expect(w.children[0].signals).toEqual(["SIGTERM"]);
    expect(w.exits).toEqual([]);
    expect(slotFiles()).toHaveLength(1);
    w.signals.emit("SIGTERM");
    expect(w.exits).toEqual([143]);
    expect(slotFiles()).toEqual([]);
    expect(logLines().at(-1)).toMatch(exitOf(143));
    // (the fake process.exit does not end the test: let the run finish)
    w.children[0].finish(1);
    expect(await running).toBe(143);
  });

  // a stopped vitest dies without its teardown, so the script removes the container of its own run. Fake vitest and
  // fake docker only: no real container or volume is ever touched.
  describe("the container of the run", () => {
    const OWN = "orkus-db-tests-4242-1790000000000";
    const cleanupAt = (lines: string[]) => lines.findIndex((line) => line.startsWith("CLEANUP "));

    it("382-AC1a: SIGTERM with a vitest that dies without its teardown leaves no container and no volume, CLEANUP comes before EXIT=143, the slot is freed after the cleanup", async () => {
      const docker = fakeDocker();
      // The slot files that exist at each docker call: the slot is still held while the container goes
      const heldAtCall: number[] = [];
      const w = world({ docker, onLaunch: () => docker.add(OWN), extra: { stopGraceMs: 50, docker: (args: string[]) => (heldAtCall.push(slotFiles().length), docker.run(args)) } });
      const running = w.run();
      await until(() => w.children.length === 1);
      expect(docker.live.has(OWN)).toBe(true);
      w.signals.emit("SIGTERM");
      expect(await running).toBe(143);
      expect([...docker.live]).toEqual([]);
      expect([...docker.volumes]).toEqual([]);
      expect(docker.calls[0]).toEqual(["ps", "-a", "--filter", "name=orkus-db-tests-4242-", "--format", "{{.Names}}"]);
      // -f removes a running container, -v removes its anonymous volume
      expect(docker.calls[1]).toEqual(["rm", "-f", "-v", OWN]);
      const lines = logLines();
      expect(lines).toContain(`CLEANUP removed ${OWN}`);
      expect(cleanupAt(lines)).toBe(lines.length - 2);
      expect(lines.at(-1)).toMatch(exitOf(143));
      expect(heldAtCall.length).toBeGreaterThan(0);
      expect(heldAtCall.every((count) => count === 1)).toBe(true);
      expect(slotFiles()).toEqual([]);
      // Vitest closed within the grace: no SIGKILL, no KILL line
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(w.children[0].signals).toEqual(["SIGTERM"]);
      expect(lines.some((line) => line.startsWith("KILL "))).toBe(false);
    });

    it("382-AC1b: SIGINT gives the same, with the exit code 130", async () => {
      const docker = fakeDocker();
      const w = world({ docker, onLaunch: () => docker.add(OWN) });
      const running = w.run();
      await until(() => w.children.length === 1);
      w.signals.emit("SIGINT");
      expect(await running).toBe(130);
      expect(w.children[0].signals).toEqual(["SIGINT"]);
      expect([...docker.live]).toEqual([]);
      expect([...docker.volumes]).toEqual([]);
      expect(docker.calls).toContainEqual(["rm", "-f", "-v", OWN]);
      const lines = logLines();
      expect(cleanupAt(lines)).toBe(lines.length - 2);
      expect(lines.at(-1)).toMatch(exitOf(130));
      expect(slotFiles()).toEqual([]);
    });

    it("382-AC1c: a vitest that ignores SIGTERM gets SIGKILL after the grace, a KILL line is written, and the container still goes", async () => {
      const docker = fakeDocker();
      const w = world({ obeys: false, docker, onLaunch: () => docker.add(OWN), extra: { stopGraceMs: 60 } });
      const running = w.run();
      await until(() => w.children.length === 1);
      w.signals.emit("SIGTERM");
      expect(w.children[0].signals).toEqual(["SIGTERM"]);
      expect(await running).toBe(143);
      expect(w.children[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect([...docker.live]).toEqual([]);
      expect([...docker.volumes]).toEqual([]);
      const lines = logLines();
      const signalAt = lines.indexOf("SIGNAL SIGTERM received, stopping");
      const killAt = lines.findIndex((line) => line.startsWith("KILL "));
      expect(lines[killAt]).toBe(killLine(4242, 60));
      expect(lines[killAt]).toMatch(/^KILL vitest pid 4242 did not stop in \d+ s, SIGKILL sent$/);
      expect(signalAt).toBeGreaterThanOrEqual(0);
      expect(killAt).toBeGreaterThan(signalAt);
      expect(cleanupAt(lines)).toBeGreaterThan(killAt);
      expect(cleanupAt(lines)).toBe(lines.length - 2);
      expect(lines.at(-1)).toMatch(exitOf(143));
      expect(slotFiles()).toEqual([]);
    });

    it("382-AC1d: only the containers of the pid of this run go: other pids, and names that only contain the filter, stay", async () => {
      const others = [
        "orkus-db-tests-42420-1790000000000",
        "orkus-db-tests-424-1790000000000",
        "orkus-db-tests-4242-1790000000000-extra",
        "orkus-db-tests-4242-abc",
        "xorkus-db-tests-4242-1790000000000",
        "other-container",
      ];
      const docker = fakeDocker({ containers: others });
      const w = world({ docker, onLaunch: () => docker.add(OWN) });
      const running = w.run();
      await until(() => w.children.length === 1);
      w.signals.emit("SIGTERM");
      expect(await running).toBe(143);
      expect([...docker.live].sort()).toEqual([...others].sort());
      expect([...docker.volumes].sort()).toEqual([...others].sort());
      const removes = docker.calls.filter((args) => args[0] === "rm");
      expect(removes).toEqual([["rm", "-f", "-v", OWN]]);
      expect(logLines()).toContain(`CLEANUP removed ${OWN}`);
    });

    it("382-AC1e: the second signal sends SIGKILL, removes the container, frees the slot, writes EXIT and exits at once", async () => {
      const docker = fakeDocker();
      const w = world({ obeys: false, docker, onLaunch: () => docker.add(OWN) });
      const running = w.run();
      await until(() => w.children.length === 1);
      w.signals.emit("SIGTERM");
      expect([...docker.live]).toEqual([OWN]);
      w.signals.emit("SIGTERM");
      expect(w.exits).toEqual([143]);
      expect(w.children[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect([...docker.live]).toEqual([]);
      expect([...docker.volumes]).toEqual([]);
      expect(slotFiles()).toEqual([]);
      const lines = logLines();
      expect(lines).toContain(`CLEANUP removed ${OWN}`);
      expect(cleanupAt(lines)).toBe(lines.length - 2);
      expect(lines.at(-1)).toMatch(exitOf(143));
      // (the fake exit does not end the process: the run ends by itself, and cleans up once only)
      expect(await running).toBe(143);
      expect(logLines().filter((line) => line.startsWith("CLEANUP "))).toHaveLength(1);
      expect(docker.calls.filter((args) => args[0] === "rm")).toHaveLength(1);
    });

    it("382-AC1i: a container that docker creates after the first listing is caught by the second round, after the wait for the docker run child", async () => {
      const docker = fakeDocker();
      let alive = true;
      const sleeps: number[] = [];
      const extra = {
        stopGraceMs: 50,
        runAlive: () => alive,
        sleep: (ms: number) => {
          sleeps.push(ms);
          // the docker run call of the global setup ends: the container appears only now
          docker.add(OWN);
          alive = false;
        },
      };
      const w = world({ docker, extra });
      const running = w.run();
      await until(() => w.children.length === 1);
      w.signals.emit("SIGTERM");
      expect(await running).toBe(143);
      expect(sleeps).toHaveLength(1);
      expect([...docker.live]).toEqual([]);
      expect([...docker.volumes]).toEqual([]);
      expect(docker.calls.map((call) => call[0])).toEqual(["ps", "ps", "rm"]);
      const lines = logLines();
      expect(lines).toContain(`CLEANUP removed ${OWN}`);
      expect(lines.at(-1)).toMatch(exitOf(143));
    });

    it("382-AC1j: a fake sleep, a fake now and runAlive true end the late wait at the fake deadline", async () => {
      const docker = fakeDocker();
      let clock = 0;
      const sleeps: number[] = [];
      const extra = {
        stopGraceMs: 50,
        runAlive: () => true,
        lateWaitMs: 1500,
        now: () => clock,
        sleep: (ms: number) => {
          sleeps.push(ms);
          clock += ms;
        },
      };
      const w = world({ docker, extra });
      const running = w.run();
      await until(() => w.children.length === 1);
      w.signals.emit("SIGTERM");
      expect(await running).toBe(143);
      expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(1500);
      expect(logLines().at(-1)).toMatch(exitOf(143));
    });

    it("382-AC1f: a docker that throws gives a CLEANUP failed line, EXIT stays the last line and the exit code does not change", async () => {
      const broken = fakeDocker({ fail: new Error("Cannot connect to the Docker daemon") });
      const w = world({ docker: broken, onLaunch: (child) => setImmediate(() => child.finish(3, ["some output"])) });
      expect(await w.run()).toBe(3);
      let lines = logLines();
      expect(lines).toContain("CLEANUP failed: Cannot connect to the Docker daemon");
      expect(cleanupAt(lines)).toBe(lines.length - 2);
      expect(lines.at(-1)).toMatch(exitOf(3));
      expect(slotFiles()).toEqual([]);
      // A stop by a signal keeps its code too
      const again = world({ docker: broken });
      const running = again.run();
      await until(() => again.children.length === 1);
      again.signals.emit("SIGTERM");
      expect(await running).toBe(143);
      lines = logLines();
      expect(lines).toContain("CLEANUP failed: Cannot connect to the Docker daemon");
      expect(lines.at(-1)).toMatch(exitOf(143));
      expect(slotFiles()).toEqual([]);
    });

    it("382-AC1g: with TEST_PG_URL set no container was made, so no docker call is made; a vitest that did not start gets none either", async () => {
      const before = process.env.TEST_PG_URL;
      process.env.TEST_PG_URL = "postgres://postgres:x@127.0.0.1:5432/postgres";
      try {
        const docker = fakeDocker({ containers: [OWN] });
        const w = world({ docker });
        const running = w.run();
        await until(() => w.children.length === 1);
        w.signals.emit("SIGTERM");
        expect(await running).toBe(143);
        expect(docker.calls).toEqual([]);
        expect([...docker.live]).toEqual([OWN]);
        expect(logLines().some((line) => line.startsWith("CLEANUP "))).toBe(false);
        expect(logLines().at(-1)).toMatch(exitOf(143));
      } finally {
        if (before === undefined) delete process.env.TEST_PG_URL;
        else process.env.TEST_PG_URL = before;
      }
      // No vitest, no pid: nothing to remove
      const docker = fakeDocker({ containers: [OWN] });
      const broken = world({ docker });
      broken.deps.launch = () => {
        throw new Error("Cannot find package 'vitest'");
      };
      await broken.run();
      expect(docker.calls).toEqual([]);
      expect(logLines().some((line) => line.startsWith("CLEANUP "))).toBe(false);
      expect(logLines().at(-1)).toMatch(exitOf(1));
    });

    it("382-AC1h: a normal end writes one CLEANUP line before EXIT, and none of the new lines starts with EXIT=", async () => {
      const w = world({ onLaunch: (child) => setImmediate(() => child.finish(0)) });
      expect(await w.run()).toBe(0);
      const lines = logLines();
      expect(lines.filter((line) => line.startsWith("CLEANUP "))).toEqual(["CLEANUP no container of this run left"]);
      expect(cleanupAt(lines)).toBe(lines.length - 2);
      expect(lines.at(-1)).toMatch(exitOf(0));
      expect(cleanupLine({ removed: [], error: null })).toBe("CLEANUP no container of this run left");
      expect(cleanupLine({ removed: ["a", "b"], error: null })).toBe("CLEANUP removed a, b");
      expect(cleanupLine({ removed: [], error: "x" })).toBe("CLEANUP failed: x");
      expect(killLine(7, 30_000)).toBe("KILL vitest pid 7 did not stop in 30 s, SIGKILL sent");
      for (const line of [killLine(1, 1000), cleanupLine({ removed: [], error: null }), cleanupLine({ removed: ["a"], error: null }), cleanupLine({ removed: [], error: "x" })]) {
        expect(line).not.toMatch(/^(EXIT=|START|END)/);
      }
    });
  });

  it("SL-48: the exit event frees the slot, as process.exit() in the middle of a run would", async () => {
    const w = world();
    const running = w.run();
    await until(() => w.children.length === 1);
    expect(slotFiles()).toHaveLength(1);
    w.signals.emit("exit", 1);
    expect(slotFiles()).toEqual([]);
    w.children[0].finish(0);
    expect(await running).toBe(0);
  });

  it("SL-49a: the vitest command is the one that gate 3 always ran: the db config, the progress reporter, the paths, in the worktree", () => {
    const calls: unknown[][] = [];
    const fakeSpawn = (...call: unknown[]) => {
      calls.push(call);
      return fakeVitest();
    };
    launchVitest(["lib/a.db.test.ts", "app/api/v1/[id]/x.db.test.ts"], fakeSpawn as never);
    expect(calls).toHaveLength(1);
    const [file, args, options] = calls[0] as [string, string[], { cwd: string; stdio: string[] }];
    const root = path.resolve(__dirname, "../..");
    expect(file).toBe(process.execPath);
    // The package is found from the worktree. In a worktree whose node_modules is a link, the path is the real one.
    expect(args[0].endsWith(path.join("vitest", "vitest.mjs"))).toBe(true);
    expect(existsSync(args[0])).toBe(true);
    expect(args.slice(1)).toEqual([
      "run",
      "--config",
      "vitest.db.config.ts",
      "--reporter=default",
      `--reporter=${path.join(__dirname, "db-gate-reporter.mjs")}`,
      "lib/a.db.test.ts",
      "app/api/v1/[id]/x.db.test.ts",
    ]);
    expect(existsSync(path.join(__dirname, "db-gate-reporter.mjs"))).toBe(true);
    expect(options).toEqual({ cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  });

  it("SL-49: the defaults use the real folder of the slots (or the one of the environment), the real signals and the real vitest launch", () => {
    const deps = defaultDeps();
    expect(deps.slots).toEqual({ dir: slotsDir(process.env) });
    expect(deps.signals).toBe(process);
    expect(typeof deps.launch).toBe("function");
    expect(typeof deps.exit).toBe("function");
    // the real docker, and the grace of 30 seconds
    expect(typeof deps.docker).toBe("function");
    expect(deps.stopGraceMs).toBe(STOP_GRACE_MS);
    expect(STOP_GRACE_MS).toBe(30_000);
  });

  // The next two tests run the real script code in a real process. The vitest of that process is a fake (an error, or a node process
  // that sleeps), so nothing here starts Docker. The fixture is a small file that calls main() of run-db-gate.mjs.
  describe("in a real process", () => {
    const here = pathToFileURL(path.join(__dirname, "run-db-gate.mjs")).href;
    const fixture = (launch: string) =>
      [
        `import { spawn } from "node:child_process";`,
        `import { writeFileSync } from "node:fs";`,
        `import { main, defaultDeps } from ${JSON.stringify(here)};`,
        `const deps = { ...defaultDeps(), slots: { dir: process.env.${ENV_DIR}, pollMs: 50 }, docker: () => "", launch: ${launch} };`,
        `process.exitCode = await main(process.argv.slice(2), deps);`,
        "",
      ].join("\n");
    const env = () => ({ NODE_ENV: "test" as const, PATH: process.env.PATH ?? "/usr/bin:/bin", [ENV_DIR]: slotDir, CHILD_PID_FILE: path.join(tmp, "child.pid") });
    // A test that fails half way must not leave a process behind: every fixture, and the fake vitest that it wrote to child.pid, ends here
    const started: ReturnType<typeof spawn>[] = [];
    afterEach(() => {
      for (const child of started.splice(0)) child.kill("SIGKILL");
      try {
        process.kill(Number(readFileSync(path.join(tmp, "child.pid"), "utf8")), "SIGKILL");
      } catch {
        // No file, or the process is gone
      }
    });
    const start = (code: string) => {
      const file = path.join(tmp, "fixture.mjs");
      writeFileSync(file, fixture(code));
      const child = spawn(process.execPath, [file, "--log", log], { cwd: tmp, env: env(), stdio: ["ignore", "pipe", "pipe"] });
      started.push(child);
      let output = "";
      child.stdout.on("data", (data) => (output += data));
      child.stderr.on("data", (data) => (output += data));
      const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
      return { child, ended, output: () => output };
    };
    const alivePid = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it("SL-50: SIGTERM to a run that waits for a slot: exit code 143, EXIT=143 is the last line, and the slots of the others are not touched", async () => {
      // Two db suites that run (this process is alive for the whole test), so the fixture has to wait
      seed(hand("db", process.pid, { id: "heldA", procStart: processStart(process.pid) }), hand("db", process.pid, { id: "heldB", procStart: processStart(process.pid) }));
      const run = start(`() => { throw new Error("vitest must not start in this test"); }`);
      await until(() => logLines().some((line) => line.startsWith("WAIT ")), 15_000);
      expect(logLines().some((line) => line.startsWith("EXIT="))).toBe(false);
      run.child.kill("SIGTERM");
      const result = await run.ended;
      expect(result, run.output()).toEqual({ code: 143, signal: null });
      expect(logLines().at(-1)).toMatch(exitOf(143));
      expect(slotFiles().sort()).toEqual(["db-heldA.json", "db-heldB.json"]);
    }, 30_000);

    it("SL-51: SIGTERM to a run that holds a slot: the signal goes on to vitest, the slot is freed, EXIT=143 is the last line", async () => {
      const run = start(`() => { const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "pipe"] }); writeFileSync(process.env.CHILD_PID_FILE, String(child.pid)); return child; }`);
      await until(() => existsSync(env().CHILD_PID_FILE) && slotFiles().length === 1, 15_000);
      const sleeper = Number(readFileSync(env().CHILD_PID_FILE, "utf8"));
      const holder = JSON.parse(readFileSync(path.join(slotDir, slotFiles()[0]), "utf8"));
      expect(holder).toMatchObject({ kind: "db", state: "hold", pid: run.child.pid });
      expect(holder.procStart).toBe(processStart(run.child.pid as number));
      expect(alivePid(sleeper)).toBe(true);
      run.child.kill("SIGTERM");
      const result = await run.ended;
      expect(result, run.output()).toEqual({ code: 143, signal: null });
      expect(slotFiles()).toEqual([]);
      expect(logLines().at(-1)).toMatch(exitOf(143));
      expect(logLines()).toContain("SIGNAL SIGTERM received, stopping");
      // The fake vitest got the signal and is gone
      expect(alivePid(sleeper)).toBe(false);
    }, 30_000);

    it("SL-52: SIGKILL cannot be handled: the slot file stays with a dead pid, and the next caller frees it, so a killed run never blocks the Mac", async () => {
      const run = start(`() => { const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "pipe"] }); writeFileSync(process.env.CHILD_PID_FILE, String(child.pid)); return child; }`);
      await until(() => existsSync(env().CHILD_PID_FILE) && slotFiles().length === 1, 15_000);
      const sleeper = Number(readFileSync(env().CHILD_PID_FILE, "utf8"));
      const killedPid = run.child.pid as number;
      run.child.kill("SIGKILL");
      await run.ended;
      // The orphan of the fake vitest is not part of this test: end it
      process.kill(sleeper, "SIGKILL");
      expect(slotFiles()).toHaveLength(1);
      // Two db suites are the limit. This run is gone, so a new db suite and another one both start.
      const first = tryTake({ dir: slotDir, kind: "db", owner: { pid: process.pid } });
      expect(first.ok).toBe(true);
      expect(first.freed.map((entry: { pid: number | null }) => entry.pid)).toEqual([killedPid]);
      const second = tryTake({ dir: slotDir, kind: "db", owner: { pid: process.pid } });
      expect(second.ok).toBe(true);
      if (first.ok) first.release();
      if (second.ok) second.release();
      expect(slotFiles()).toEqual([]);
    }, 30_000);

    it("SL-54: four real runs start at once: never more than 2 hold a slot, the others wait and then run, and every log ends with EXIT=0", async () => {
      const file = path.join(tmp, "fixture-four.mjs");
      // The fake vitest is a node process that sleeps for 2 seconds: long enough that the third and the fourth run, which start a few
      // hundred milliseconds after the first, find the two slots taken
      writeFileSync(file, fixture(`() => spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: ["ignore", "pipe", "pipe"] })`));
      const logs = [1, 2, 3, 4].map((n) => path.join(tmp, "logs", `four-${n}.log`));
      const runs = logs.map((logFile) => {
        const child = spawn(process.execPath, [file, "--log", logFile], { cwd: tmp, env: env(), stdio: ["ignore", "pipe", "pipe"] });
        started.push(child);
        let output = "";
        child.stdout.on("data", (data) => (output += data));
        child.stderr.on("data", (data) => (output += data));
        return { ended: new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code))), output: () => output };
      });
      // Look at the slot folder all the time, and record the most that held a slot at once
      let most = 0;
      let samples = 0;
      let finished = false;
      const sampler = (async () => {
        while (!finished) {
          const holding = slotFiles().filter((name) => {
            try {
              return JSON.parse(readFileSync(path.join(slotDir, name), "utf8")).state === "hold";
            } catch {
              return false;
            }
          }).length;
          most = Math.max(most, holding);
          samples += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })();
      const codes = await Promise.all(runs.map((run) => run.ended));
      finished = true;
      await sampler;
      expect(codes, runs.map((run) => run.output()).join("\n")).toEqual([0, 0, 0, 0]);
      expect(samples).toBeGreaterThan(50);
      // Never more than 2 at once, which the folder says at every look
      expect(most).toBeLessThanOrEqual(2);
      const lines = logs.map((logFile) => readFileSync(logFile, "utf8").split("\n").filter((line) => line !== ""));
      for (const run of lines) {
        expect(run[0]).toMatch(/^RUN all db test files/);
        expect(run.at(-1)).toMatch(exitOf(0));
        expect(run.some((line) => line.startsWith("SLOT db "))).toBe(true);
      }
      // At least one of the four had to wait (it needs 2 that hold at once), and said why
      const waiting = lines.filter((run) => run.some((line) => line.startsWith("WAIT 2 db suites run, and at most 2 run at once. Holders: db pid ")));
      expect(waiting.length).toBeGreaterThanOrEqual(1);
      expect(most).toBe(2);
      expect(slotFiles()).toEqual([]);
    }, 60_000);

    it("SL-53: the script and its test have no em dash and no en dash, the script has only ASCII characters, and --help still works", () => {
      const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
      for (const name of ["run-db-gate.mjs", "run-db-gate.test.ts"]) expect(readFileSync(path.join(__dirname, name), "utf8"), name).not.toMatch(dashes);
      expect(readFileSync(path.join(__dirname, "run-db-gate.mjs"), "utf8")).toMatch(/^[\x00-\x7F]*$/);
      expect(spawnSync(process.execPath, [path.join(__dirname, "run-db-gate.mjs"), "--help"], { encoding: "utf8", env: { NODE_ENV: "test" as const, PATH: process.env.PATH ?? "" } }).stdout).toContain("Usage: node scripts/github/run-db-gate.mjs");
    });
  });
});
