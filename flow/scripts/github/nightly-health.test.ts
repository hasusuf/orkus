import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ENV_TOOLS, MAIN_TREE, UNIT_RUNS, USAGE, activeBuilds, checkEnv, describeBuilds, main, parseArgs, realProcessList, runNight, satisfiesRange, unparsableRangeParts, setupArgv, setupCommands } from "./nightly-health.mjs";

/**
 * scripts/github/nightly-health.mjs (NH2): the runner of the nightly health check, its date pin preload and its
 * LaunchAgent file. No test calls GitHub, Docker, git remotes, launchctl, pmset or sudo: gh, spawn, exec, the process list, the slots
 * and the clock are fakes. The only real children are the short node runs of NH-16 and plutil of NH-18. Each of them ends on its own.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "nightly-health.mjs");
const PIN = path.join(HERE, "nightly-health-date-pin.mjs");
const PLIST = path.join(HERE, "launchd", "dev.orkus.nightly-health.plist");

const COMMIT_SECONDS = 1795341600; // 2026-11-22T10:00:00Z
const START = Date.parse("2026-11-23T01:17:00Z");
const SHA = "0123456789abcdef".repeat(3).slice(0, 40);

type UnitTest = { file: string; title: string; status: "passed" | "failed" };
type Kind = "setup" | "unit" | "gate";
type SpawnCall = { argv: string[]; cwd: string; env: Record<string, string>; kind: Kind; slug: string };
type KillCall = { pid: number; signal: string };

type World = ReturnType<typeof makeWorld>;

type Script = {
  refs?: string[];
  dockerUp?: boolean;
  containers?: string[];
  slots?: () => { garden: boolean; db: number };
  gardenLock?: () => { pid?: number } | null;
  alive?: (pid: number) => boolean;
  envCheck?: { lines: string[]; problems: string[]; warnings?: string[]; dockerMissing?: boolean };
  processes?: (root: string) => { pid: number; command: string; cwd: string }[];
  /** the unit tests of one run: slug, the number of the run of this kind, the kind and the env of the child */
  unit?: (ctx: { slug: string; n: number; label: string; files: string[]; env: Record<string, string> }) => UnitTest[];
  /** the db log of one gate run: slug, the number of the gate run of this branch, with --list or not */
  db?: (ctx: { slug: string; n: number; list: boolean }) => { lines: string[]; code: number };
  /** the raw result of a unit run: the JSON text written (null: no file) and the exit code. Undefined: the normal fake. */
  unitRaw?: (ctx: { slug: string; label: string; n: number }) => { json: string | null; code: number } | undefined;
  /** the name of the branch that the main tree has checked out */
  mainBranch?: string;
  worktreeRemoveFails?: boolean;
  /** the gh api call (the list of open issues) fails */
  ghApiFails?: boolean;
  /** how long a child takes on the fake clock, in ms */
  spawnMs?: (call: SpawnCall) => number;
  setupCode?: number;
  worktreeAddFails?: boolean;
  fetchFails?: boolean;
  /** a child of this kind that never ends by itself */
  hang?: (call: SpawnCall) => boolean;
  ignoreTerm?: boolean;
  openIssues?: { number: number; title: string; body: string }[];
  env?: Record<string, string>;
};

const unitJson = (root: string, tests: UnitTest[]) => {
  const byFile = new Map<string, UnitTest[]>();
  for (const t of tests) byFile.set(t.file, [...(byFile.get(t.file) ?? []), t]);
  return JSON.stringify({
    testResults: [...byFile.entries()].map(([file, list]) => ({
      name: path.join(root, file),
      status: list.some((t) => t.status === "failed") ? "failed" : "passed",
      assertionResults: list.map((t) => ({ ancestorTitles: ["suite"], title: t.title, status: t.status, failureMessages: t.status === "failed" ? ["AssertionError: boom"] : [] })),
    })),
  });
};

const greenDb = () => ({ lines: ["RUN full db suite", "VITEST pid 4242", "START lib/a.db.test.ts", "END lib/a.db.test.ts passed 100ms", "EXIT=0 waited 0 min, ran 1 min"], code: 0 });

function makeWorld(script: Script = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nh2-"));
  const root = path.join(dir, "main");
  const out = path.join(dir, "out");
  mkdirSync(path.join(root, ".claude", "worktrees"), { recursive: true });
  let clock = START;
  const calls = {
    exec: [] as string[][],
    spawn: [] as SpawnCall[],
    kills: [] as KillCall[],
    gh: [] as { args: string[]; input?: string }[],
    lines: [] as string[],
    errs: [] as string[],
    signalsOn: [] as string[],
    signalsOff: [] as string[],
    exits: [] as number[],
    removed: [] as string[],
  };
  const handlers = new Map<string, () => void>();
  const counters = new Map<string, number>();
  const bump = (key: string) => {
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    return n;
  };
  const refs = script.refs ?? ["refs/remotes/origin/main", "refs/remotes/origin/milestone/shop-m2"];
  let nextPid = 7000;
  const slugOf = (cwd: string) => /nightly-(.+)-\d{8}T\d{6}Z$/.exec(cwd)?.[1] ?? "";

  const exec = (argv: string[], opts: { cwd?: string } = {}) => {
    calls.exec.push(argv);
    const [cmd, sub] = argv;
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    const no = (stderr: string) => ({ status: 1, stdout: "", stderr });
    if (cmd === "git") {
      if (sub === "fetch") return script.fetchFails ? no("cannot reach origin") : ok();
      if (sub === "for-each-ref") return ok(refs.join("\n") + "\n");
      if (sub === "rev-parse" && argv.includes("--abbrev-ref")) return ok(`${script.mainBranch ?? "main"}\n`);
      if (sub === "rev-parse" && argv.includes("--short")) return ok("89abcde\n");
      if (sub === "rev-parse") return ok(`${SHA}\n`);
      if (sub === "worktree" && argv[2] === "prune") return ok();
      if (sub === "log") return ok(`2026-11-22T10:00:00+00:00 ${COMMIT_SECONDS}\n`);
      if (sub === "worktree" && argv[2] === "add") {
        if (script.worktreeAddFails) return no("worktree add failed");
        mkdirSync(argv[4], { recursive: true });
        return ok();
      }
      if (sub === "worktree" && argv[2] === "remove") {
        calls.removed.push(argv[4]);
        if (script.worktreeRemoveFails) return no("fatal: cannot remove, the folder is busy");
        rmSync(argv[4], { recursive: true, force: true });
        return ok();
      }
      return no(`unexpected git ${sub}`);
    }
    if (cmd === "docker") {
      if (sub === "info") return script.dockerUp === false ? no("Cannot connect to the Docker daemon") : ok();
      if (sub === "ps") return ok((script.containers ?? []).join("\n") + "\n");
      if (sub === "rm") return ok();
    }
    void opts;
    return no(`unexpected command ${cmd}`);
  };

  const spawn = (argv: string[], opts: { cwd: string; env: Record<string, string>; logFile: string }) => {
    const slug = slugOf(opts.cwd);
    const kind: Kind = argv[0] === "sh" ? "setup" : argv[0] === "npx" ? "unit" : "gate";
    const call: SpawnCall = { argv, cwd: opts.cwd, env: opts.env, kind, slug };
    calls.spawn.push(call);
    clock += script.spawnMs?.(call) ?? 0;
    const pid = nextPid++;
    let finish: (r: { code: number | null; signal?: string | null }) => void = () => {};
    const done = new Promise<{ code: number | null; signal?: string | null }>((resolve) => {
      finish = resolve;
    });
    mkdirSync(path.dirname(opts.logFile), { recursive: true });
    let code = 0;
    if (kind === "setup") code = script.setupCode ?? 0;
    if (kind === "unit") {
      const outFile = argv[argv.indexOf("--outputFile") + 1];
      const files = argv.slice(argv.indexOf("--outputFile") + 2);
      const label = path.basename(outFile, ".json");
      const n = bump(`${slug}:${label}`);
      const all = script.unit ? script.unit({ slug, n, label, files, env: opts.env }) : [{ file: "lib/a.test.ts", title: "ok", status: "passed" as const }];
      const tests = files.length > 0 ? all.filter((t) => files.includes(t.file)) : all;
      const raw = script.unitRaw?.({ slug, label, n });
      if (raw) {
        if (raw.json !== null) writeFileSync(outFile, raw.json);
        code = raw.code;
      } else {
        writeFileSync(outFile, unitJson(opts.cwd, tests));
        code = tests.some((t) => t.status === "failed") ? 1 : 0;
      }
    }
    if (kind === "gate") {
      const logFile = argv[argv.indexOf("--log") + 1];
      const list = argv.includes("--list");
      const n = bump(`${slug}:gate`);
      const made = script.db ? script.db({ slug, n, list }) : greenDb();
      writeFileSync(logFile, made.lines.join("\n") + "\n");
      code = made.code;
    }
    if (script.hang?.(call)) {
      return {
        pid,
        wait: () => done,
        kill: (signal: string) => {
          calls.kills.push({ pid, signal });
          if (signal === "SIGKILL" || !script.ignoreTerm) finish({ code: null, signal });
        },
      };
    }
    finish({ code });
    return { pid, wait: () => done, kill: (signal: string) => void calls.kills.push({ pid, signal }) };
  };

  const gh = (args: string[], options: { input?: string } = {}) => {
    calls.gh.push({ args, input: options.input });
    if (args[0] === "api" && script.ghApiFails) throw new Error("gh api failed");
    if (args[0] === "api") return (script.openIssues ?? []).map((issue) => JSON.stringify(issue)).join("\n");
    if (args[0] === "issue" && args[1] === "create") return "https://github.com/OWNER/REPO/issues/501\n";
    return "";
  };

  const deps = {
    now: () => clock,
    env: { PATH: "/usr/bin", NODE_OPTIONS: "--require /x/preload.cjs", ...(script.env ?? {}) },
    home: dir,
    selfPid: 1,
    pinPath: PIN,
    timer: (ms: number) => {
      let cancelled = false;
      const promise = new Promise<void>((resolve) => {
        setImmediate(() => {
          if (cancelled) return;
          clock += ms;
          resolve();
        });
      });
      return { promise, cancel: () => void (cancelled = true) };
    },
    exec,
    spawn,
    readFile: (file: string) => readFileSync(file, "utf8"),
    writeFile: (file: string, text: string) => writeFileSync(file, text),
    mkdir: (d: string) => void mkdirSync(d, { recursive: true }),
    exists: (file: string) => existsSync(file),
    removeDir: (d: string) => rmSync(d, { recursive: true, force: true }),
    gh,
    slots: script.slots ?? (() => ({ garden: false, db: 0 })),
    gardenLock: script.gardenLock ?? (() => null),
    isAlive: script.alive ?? (() => false),
    processes: () => script.processes?.(root) ?? [],
    checkEnv: () => script.envCheck ?? { lines: [], problems: [] as string[] },
    signals: {
      on: (name: string, fn: () => void) => {
        calls.signalsOn.push(name);
        handlers.set(name, fn);
      },
      off: (name: string) => {
        calls.signalsOff.push(name);
        handlers.delete(name);
      },
    },
    exit: (code: number) => void calls.exits.push(code),
    out: (line: string) => void calls.lines.push(line),
    err: (line: string) => void calls.errs.push(line),
  };

  const options = (extra: Record<string, unknown> = {}) => ({ ...parseArgs([], { now: START, home: dir }), root, out, summaryIssue: 365, ...extra });
  const run = (extra: Record<string, unknown> = {}) => runNight(options(extra) as never, deps as never);
  const comments = () => calls.gh.filter((c) => c.args[0] === "issue" && c.args[1] === "comment").map((c) => c.input ?? "");
  const creates = () => calls.gh.filter((c) => c.args[0] === "issue" && c.args[1] === "create");
  const night = () => JSON.parse(readFileSync(path.join(out, "night.json"), "utf8")).night;
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, root, out, deps, calls, handlers, options, run, comments, creates, night, cleanup, advanced: () => clock - START };
}

const worlds: World[] = [];
const world = (script: Script = {}) => {
  const w = makeWorld(script);
  worlds.push(w);
  return w;
};
afterAll(() => {
  for (const w of worlds) w.cleanup();
});

describe("NH-10: the arguments", () => {
  it("NH-10: parseArgs reads the flags", () => {
    const o = parseArgs(["--root", "/r", "--out", "/o", "--branches", "main, milestone/x", "--max-wait-minutes", "5", "--summary-issue", "12", "--dry-run"], { now: START, home: "/h" });
    expect(o).toMatchObject({ root: "/r", out: "/o", branches: ["main", "milestone/x"], maxWaitMinutes: 5, summaryIssue: 12, dryRun: true, error: null, help: false });
  });

  it("NH-10: the defaults are the main tree, 120 minutes and a log folder of the UTC date", () => {
    const o = parseArgs([], { now: START, home: "/h" });
    expect(o).toMatchObject({ root: MAIN_TREE, maxWaitMinutes: 120, summaryIssue: null, dryRun: false, branches: null });
    expect(o.out).toBe("/h/Library/Logs/orkus-nightly-health/2026-11-23");
  });

  it("NH-10: it refuses an unknown flag, a missing value and a bad number with the usage and exit 2", async () => {
    for (const argv of [["--bogus"], ["--root"], ["--max-wait-minutes", "x"], ["--summary-issue", "0"], ["--branches", ","]]) {
      const w = world();
      expect(parseArgs(argv, { now: START, home: "/h" }).error, argv.join(" ")).toBeTruthy();
      const code = await main(argv, w.deps as never);
      expect(code, argv.join(" ")).toBe(2);
      expect(w.calls.errs.join("\n")).toContain(USAGE);
      expect(w.calls.spawn).toHaveLength(0);
      expect(w.calls.exec).toHaveLength(0);
    }
  });

  it("NH-10: --help prints the usage and exits 0", async () => {
    const w = world();
    expect(await main(["--help"], w.deps as never)).toBe(0);
    expect(w.calls.lines.join("\n")).toContain("Usage:");
  });
});

describe("NH-11: the preflight", () => {
  const busy: [string, Script][] = [
    ["a Garden mark", { slots: () => ({ garden: true, db: 0 }) }],
    ["a db slot", { slots: () => ({ garden: false, db: 1 }) }],
    ["a live garden-cycle lock", { gardenLock: () => ({ pid: 4321 }), alive: (pid) => pid === 4321 }],
    ["an active build", { processes: (root) => [{ pid: 5000, command: "node /x/node_modules/.bin/vitest run", cwd: path.join(root, ".claude/worktrees/slice-1") }] }],
  ];

  for (const [name, base] of busy) {
    it(`NH-11: with ${name} it waits, and after --max-wait-minutes it skips the night and posts the reason`, async () => {
      const w = world(base);
      const code = await w.run({ maxWaitMinutes: 120 });
      expect(code).toBe(0);
      expect(w.advanced()).toBeGreaterThanOrEqual(120 * 60_000);
      expect(w.calls.lines.filter((l) => l.startsWith("WAIT ")).length).toBeGreaterThan(100);
      expect(w.calls.spawn).toHaveLength(0);
      // Only the two reads of the main tree branch: no Docker, no fetch, no worktree
      expect(w.calls.exec.filter((a) => !(a[0] === "git" && a[1] === "rev-parse"))).toHaveLength(0);
      const [summary] = w.comments();
      expect(summary).toContain("skipped");
      expect(summary).toContain("Waited 120 minutes");
      expect(w.night().skipped).toContain("Waited 120 minutes");
    });
  }

  it("NH-11: it names the reason in the skip summary", async () => {
    const w = world({ slots: () => ({ garden: true, db: 2 }) });
    await w.run({ maxWaitMinutes: 3 });
    const [summary] = w.comments();
    expect(summary).toContain("a Garden run holds the Garden mark");
    expect(summary).toContain("2 db test suites hold a slot");
  });

  it("NH-11: it starts when the Mac gets quiet inside the bound", async () => {
    let polls = 0;
    const w = world({ slots: () => ({ garden: ++polls <= 3, db: 0 }) });
    await w.run({ maxWaitMinutes: 120 });
    expect(w.advanced()).toBe(3 * 60_000);
    expect(w.calls.lines.filter((l) => l.startsWith("WAIT ")).length).toBe(3);
    expect(w.calls.spawn.length).toBeGreaterThan(0);
    expect(w.night().skipped).toBeNull();
  });

  it("NH-11: --max-wait-minutes 0 skips at once when the Mac is busy", async () => {
    const w = world({ slots: () => ({ garden: true, db: 0 }) });
    await w.run({ maxWaitMinutes: 0 });
    expect(w.advanced()).toBe(0);
    expect(w.comments()[0]).toContain("skipped");
  });

  it("NH-11: activeBuilds ignores its own worktree, services, claude, other places and itself", () => {
    const root = "/main";
    const own = "/main/.claude/worktrees/nightly-main-1";
    const procs = [
      { pid: 1, command: "node /x/vitest.mjs run", cwd: "/main/.claude/worktrees/slice-a" },
      { pid: 2, command: "npx vitest run", cwd: `${own}/sub` },
      { pid: 3, command: "node /x/next dev", cwd: "/elsewhere/project" },
      { pid: 4, command: "claude --resume", cwd: "/main/.claude/worktrees/slice-b" },
      { pid: 5, command: "kubectl port-forward svc/x 3000:80", cwd: "/main/.claude/worktrees/slice-c" },
      { pid: 6, command: "vim notes.md", cwd: "/main/.claude/worktrees/slice-d" },
      { pid: 7, command: "tsc --noEmit", cwd: "/main/.claude/worktrees/slice-e" },
      { pid: 8, command: "node self.mjs", cwd: "/main/.claude/worktrees/slice-f" },
      { pid: 9, command: "node /x/vitest.mjs", cwd: "/main" },
    ];
    expect(activeBuilds(procs, { root, ownRoots: [own], selfPid: 8 }).map((p) => p.pid)).toEqual([1, 7]);
  });
});

describe("NH-12: Docker down", () => {
  it("NH-12: it runs the unit suite only, never calls the db gate, says so, and starts no Docker", async () => {
    const w = world({ dockerUp: false });
    expect(await w.run()).toBe(0);
    const units = w.calls.spawn.filter((c) => c.kind === "unit");
    expect(units).toHaveLength(2 * UNIT_RUNS);
    expect(w.calls.spawn.filter((c) => c.kind === "gate")).toHaveLength(0);
    expect(w.calls.spawn.some((c) => c.argv.join(" ").includes("run-db-gate"))).toBe(false);
    const dockerCommands = w.calls.exec.filter((a) => a[0] === "docker");
    expect(dockerCommands).toEqual([["docker", "info"]]);
    const everything = [...w.calls.exec, ...w.calls.spawn.map((c) => c.argv)].map((a) => a.join(" ")).join("\n");
    expect(everything).not.toMatch(/open -a|colima|dockerd|docker (start|run|desktop)|systemctl/);
    const [summary] = w.comments();
    expect(summary).toContain("Docker was not running");
    expect(summary).toContain("only the unit suite");
    expect(w.night().branches.every((b: { dockerUp: boolean; db: unknown }) => b.dockerUp === false && b.db === null)).toBe(true);
  });
});

describe("NH-13: branches and worktrees", () => {
  it("NH-13: it lists origin/main and each origin/milestone/* head and makes one worktree per branch", async () => {
    const w = world({ refs: ["refs/remotes/origin/main", "refs/remotes/origin/milestone/shop-m2", "refs/remotes/origin/milestone/site-m1"] });
    await w.run();
    const list = w.calls.exec.find((a) => a[1] === "for-each-ref");
    expect(list).toEqual(["git", "for-each-ref", "--format=%(refname)", "refs/remotes/origin/main", "refs/remotes/origin/milestone"]);
    expect(w.calls.exec.some((a) => a[1] === "fetch" && a.includes("origin"))).toBe(true);
    const adds = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "add");
    expect(adds).toHaveLength(3);
    expect(adds.map((a) => path.basename(a[4]).replace(/-\d{8}T\d{6}Z$/, ""))).toEqual(["nightly-main", "nightly-milestone-shop-m2", "nightly-milestone-site-m1"]);
    for (const a of adds) {
      expect(a[3]).toBe("--detach");
      expect(path.dirname(a[4])).toBe(path.join(w.root, ".claude", "worktrees"));
      expect(a[5]).toBe(SHA);
    }
    expect(w.night().branches.map((b: { branch: string }) => b.branch)).toEqual(["main", "milestone/shop-m2", "milestone/site-m1"]);
    const removes = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "remove");
    expect(removes.map((a) => a[4]).sort()).toEqual(adds.map((a) => a[4]).sort());
    for (const a of adds) expect(existsSync(a[4])).toBe(false);
  });

  it("NH-13: the setup copies are cp -cR clones and never ln -s", async () => {
    const w = world();
    await w.run();
    const setups = w.calls.spawn.filter((c) => c.kind === "setup");
    expect(setups).toHaveLength(2);
    for (const s of setups) {
      const text = s.argv[2];
      expect(s.argv).toEqual(setupArgv(w.root));
      expect(s.argv.slice(0, 2)).toEqual(["sh", "-c"]);
      expect(text).toBe(setupCommands());
      expect(text).toContain(`cp -cR "$1"/node_modules node_modules`);
      expect(text).toContain(`cp -cR "$1"/server-deps/node_modules server-deps/node_modules`);
      expect(text).toContain(`cp -R "$1"/drizzle drizzle`);
      expect(text).not.toContain("ln -s");
      expect(path.basename(s.cwd)).toMatch(/^nightly-/);
    }
  });

  it("NH-13: --branches replaces the list and each name is resolved as origin/<name>", async () => {
    const w = world();
    await w.run({ branches: ["milestone/shop-m2"] });
    expect(w.calls.exec.some((a) => a[1] === "for-each-ref")).toBe(false);
    const revs = w.calls.exec.filter((a) => a[1] === "rev-parse" && a.includes("--verify"));
    expect(revs).toHaveLength(1);
    expect(revs[0].join(" ")).toContain("origin/milestone/shop-m2^{commit}");
  });

  it("NH-13: every worktree is removed also after a failed setup, a failed worktree add and a failed suite", async () => {
    for (const script of [{ setupCode: 1 }, { worktreeAddFails: true }, { unit: () => [{ file: "lib/a.test.ts", title: "t", status: "failed" as const }] }]) {
      const w = world(script as Script);
      await w.run();
      const adds = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "add").map((a) => a[4]);
      const removes = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "remove").map((a) => a[4]);
      expect(adds).toHaveLength(2);
      expect(removes.sort()).toEqual(adds.sort());
      for (const dirPath of adds) expect(existsSync(dirPath)).toBe(false);
      if ("setupCode" in script || "worktreeAddFails" in script) {
        expect(w.night().branches.every((b: { setupError: string | null }) => b.setupError)).toBe(true);
        expect(w.calls.spawn.filter((c) => c.kind === "unit")).toHaveLength(0);
        expect(w.comments()[0]).toContain("setup failed");
      }
    }
  });

  it("NH-13: when git fetch fails it posts a skip summary with the error and makes no worktree", async () => {
    const w = world({ fetchFails: true });
    expect(await w.run()).toBe(1);
    expect(w.calls.exec.some((a) => a[1] === "worktree")).toBe(false);
    expect(w.comments()[0]).toContain("skipped");
    expect(w.comments()[0]).toContain("git fetch origin failed");
  });
});

describe("NH-14: the runs per branch", () => {
  const A = "lib/dates.test.ts";
  const B = "lib/flaky.test.ts";
  const C = "lib/broken.test.ts";
  const unit = ({ slug, label, env }: { slug: string; label: string; env: Record<string, string> }): UnitTest[] => {
    const tests: UnitTest[] = [{ file: "lib/ok.test.ts", title: "fine", status: "passed" }];
    if (slug !== "main") return tests;
    const pinned = label === "unit-pinned" && env.ORKUS_NIGHTLY_PIN_MS !== undefined;
    tests.push({ file: A, title: "date test", status: pinned ? "passed" : "failed" });
    tests.push({ file: B, title: "flaky test", status: label === "unit-2" ? "failed" : "passed" });
    tests.push({ file: C, title: "broken test", status: "failed" });
    return tests;
  };
  const db = ({ slug, list }: { slug: string; n: number; list: boolean }) => {
    if (slug !== "main") return greenDb();
    if (list) return { lines: ["VITEST pid 4243", "START lib/x.db.test.ts", "END lib/x.db.test.ts passed 90ms", "EXIT=0 waited 0 min, ran 1 min"], code: 0 };
    return { lines: ["VITEST pid 4242", "START lib/x.db.test.ts", " FAIL  lib/x.db.test.ts > suite > one", "AssertionError: boom", "END lib/x.db.test.ts failed 100ms", "EXIT=1 waited 0 min, ran 1 min"], code: 1 };
  };

  it("NH-14: the unit suite runs 3 times with the JSON reporter, and tests that failed every run get a plain and a pinned rerun", async () => {
    const w = world({ unit, db });
    await w.run();
    const main = w.calls.spawn.filter((c) => c.kind === "unit" && c.slug === "main");
    const labels = main.map((c) => path.basename(c.argv[c.argv.indexOf("--outputFile") + 1], ".json"));
    expect(labels).toEqual(["unit-1", "unit-2", "unit-3", "unit-rerun", "unit-pinned"]);
    for (const c of main) {
      expect(c.argv.slice(0, 6)).toEqual(["npx", "--no-install", "vitest", "run", "--reporter=json", "--outputFile"]);
      expect(c.cwd).toContain(path.join(w.root, ".claude", "worktrees", "nightly-main-"));
    }
    const [, , , rerun, pinned] = main;
    // The reruns are for the files of the tests that failed in every run: A and C, not the flaky B
    expect(rerun.argv.slice(7).sort()).toEqual([A, C].sort());
    expect(pinned.argv.slice(7).sort()).toEqual([A, C].sort());
    // Plain runs: the NODE_OPTIONS of the parent is dropped. Pinned: the preload and the pin of the committer date.
    for (const c of main.slice(0, 4)) {
      expect(c.env.NODE_OPTIONS).toBeUndefined();
      expect(c.env.ORKUS_NIGHTLY_PIN_MS).toBeUndefined();
    }
    expect(pinned.env.NODE_OPTIONS).toBe(`--import ${pathToFileURL(PIN).href}`);
    expect(pinned.env.NODE_OPTIONS).toContain("nightly-health-date-pin.mjs");
    expect(pinned.env.ORKUS_NIGHTLY_PIN_MS).toBe(String(COMMIT_SECONDS * 1000));
    // The branch with no failure gets 3 runs and no rerun
    expect(w.calls.spawn.filter((c) => c.kind === "unit" && c.slug === "milestone-shop-m2")).toHaveLength(3);
    const failed = w.night().branches[0].unit.failed;
    const by = (file: string) => failed.find((t: { file: string }) => t.file === file);
    expect(by(A)).toMatchObject({ runs: ["failed", "failed", "failed"], rerun: "failed", pinnedRerun: "passed" });
    expect(by(B)).toMatchObject({ runs: ["passed", "failed", "passed"], rerun: null, pinnedRerun: null });
    expect(by(C)).toMatchObject({ runs: ["failed", "failed", "failed"], rerun: "failed", pinnedRerun: "failed" });
  });

  it("NH-14: the db suite runs once through run-db-gate.mjs, and the failed db files rerun once with --list", async () => {
    const w = world({ unit, db });
    await w.run();
    const gates = w.calls.spawn.filter((c) => c.kind === "gate");
    const main = gates.filter((c) => c.slug === "main");
    expect(main).toHaveLength(2);
    expect(main[0].argv[0]).toBe("node");
    expect(main[0].argv[1]).toBe(path.join(main[0].cwd, "scripts", "github", "run-db-gate.mjs"));
    expect(main[0].argv.slice(2)).toEqual(["--log", path.join(w.out, "main", "db.log")]);
    expect(main[0].argv).not.toContain("--list");
    expect(main[1].argv.slice(2, 4)).toEqual(["--log", path.join(w.out, "main", "db-rerun.log")]);
    const listFile = main[1].argv[main[1].argv.indexOf("--list") + 1];
    expect(readFileSync(listFile, "utf8")).toBe("lib/x.db.test.ts\n");
    // A green branch: one db run, no rerun
    expect(gates.filter((c) => c.slug === "milestone-shop-m2")).toHaveLength(1);
    // No other way runs the db suite
    expect(w.calls.spawn.some((c) => c.argv.join(" ").includes("vitest.db.config") || c.argv.join(" ").includes("test:db"))).toBe(false);
    const dbFailed = w.night().branches[0].db;
    expect(dbFailed.exitCode).toBe(1);
    expect(dbFailed.failed[0]).toMatchObject({ suite: "db", file: "lib/x.db.test.ts", name: "suite > one", runs: ["failed"], rerun: "passed" });
  });

  it("NH-14: a hung db file is not rerun", async () => {
    const w = world({
      db: ({ slug }) => (slug === "main" ? { lines: ["VITEST pid 4242", "START lib/h.db.test.ts", "HUNG lib/h.db.test.ts", "EXIT=1 waited 0 min, ran 20 min"], code: 1 } : greenDb()),
    });
    await w.run();
    expect(w.calls.spawn.filter((c) => c.kind === "gate" && c.slug === "main")).toHaveLength(1);
    expect(w.night().branches[0].db.failed[0]).toMatchObject({ file: "lib/h.db.test.ts", hung: true });
  });
});

describe("NH-15: cleanup", () => {
  const containers = ["orkus-db-tests-4242-1700000000", "orkus-db-tests-9999-1700000000", "something-else"];
  const hangGate = (c: SpawnCall) => c.kind === "gate" && c.slug === "main";
  const removesOf = (w: World) => w.calls.exec.filter((a) => a[0] === "docker" && a[1] === "rm");

  it("NH-15: on a normal end it removes only its own leftover container with docker rm -f -v", async () => {
    const w = world({ containers, refs: ["refs/remotes/origin/main"] });
    expect(await w.run()).toBe(0);
    expect(removesOf(w)).toEqual([["docker", "rm", "-f", "-v", "orkus-db-tests-4242-1700000000"]]);
    const ps = w.calls.exec.find((a) => a[1] === "ps");
    expect(ps).toEqual(["docker", "ps", "-a", "--filter", "name=orkus-db-tests-4242-", "--format", "{{.Names}}"]);
  });

  it("NH-15: it never removes the container of a vitest process that is still alive", async () => {
    const w = world({ containers, refs: ["refs/remotes/origin/main"], alive: (pid) => pid === 4242 });
    await w.run();
    expect(removesOf(w)).toEqual([]);
  });

  it("NH-15: after an error in the db steps the container is still removed and the worktree is gone", async () => {
    const w = world({
      containers,
      refs: ["refs/remotes/origin/main"],
      db: () => ({ lines: ["VITEST pid 4242", "START lib/x.db.test.ts", " FAIL  lib/x.db.test.ts > one", "END lib/x.db.test.ts failed 10ms", "EXIT=1 waited 0 min, ran 1 min"], code: 1 }),
    });
    (w.deps as { writeFile: unknown }).writeFile = (file: string, text: string) => {
      if (file.endsWith("db-rerun.list")) throw new Error("disk full");
      writeFileSync(file, text);
    };
    await w.run();
    expect(w.night().branches[0].setupError).toContain("disk full");
    expect(removesOf(w)).toEqual([["docker", "rm", "-f", "-v", "orkus-db-tests-4242-1700000000"]]);
    expect(w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "remove")).toHaveLength(1);
  });

  it("NH-15: a child that runs past its bound is stopped with SIGTERM, then SIGKILL when it ignores it", async () => {
    const w = world({ containers, refs: ["refs/remotes/origin/main"], hang: hangGate, ignoreTerm: true, db: () => ({ lines: ["RUN full db suite", "VITEST pid 4242", "START lib/a.db.test.ts"], code: 0 }) });
    await w.run();
    const gate = w.calls.spawn.findIndex((c) => c.kind === "gate");
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(w.calls.kills.map((k) => k.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(w.calls.kills[0].pid).toBe(w.calls.kills[1].pid);
    expect(removesOf(w)).toEqual([["docker", "rm", "-f", "-v", "orkus-db-tests-4242-1700000000"]]);
    expect(w.night().branches[0].db.exitCode).toBe(124);
  });

  for (const [name, number] of [["SIGTERM", 15], ["SIGINT", 2], ["SIGHUP", 1]] as const) {
    it(`NH-15: on ${name} every child is stopped, the container and the worktree go, and the exit code is ${128 + number}`, async () => {
      const w: World = world({
        containers,
        refs: ["refs/remotes/origin/main"],
        hang: (c) => {
          if (!hangGate(c)) return false;
          setImmediate(() => w.handlers.get(name)?.());
          return true;
        },
      });
      const code = await w.run();
      expect(code).toBe(128 + number);
      expect(w.calls.kills.map((k) => k.signal)).toEqual(["SIGTERM"]);
      expect(removesOf(w)).toEqual([["docker", "rm", "-f", "-v", "orkus-db-tests-4242-1700000000"]]);
      const adds = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "add").map((a) => a[4]);
      const removes = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "remove").map((a) => a[4]);
      expect(removes).toEqual(adds);
      expect(w.calls.signalsOn.sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
      expect(w.calls.signalsOff.sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
      expect(w.comments()[0]).toContain(`stopped by ${name}`);
      // No second branch started after the signal
      expect(w.calls.spawn.filter((c) => c.kind === "setup")).toHaveLength(1);
    });
  }

  it("NH-15: a second signal exits at once", async () => {
    const w: World = world({
      refs: ["refs/remotes/origin/main"],
      ignoreTerm: true,
      hang: (c) => {
        if (!hangGate(c)) return false;
        setImmediate(() => {
          w.handlers.get("SIGTERM")?.();
          w.handlers.get("SIGTERM")?.();
        });
        return true;
      },
    });
    await w.run();
    expect(w.calls.exits).toEqual([143]);
  });
});

describe("NH-16: the date pin", () => {
  const code = [
    "const first = Date.now();",
    "const a = new Date().toISOString();",
    "const explicit = new Date(0).toISOString();",
    "const parsed = new Date('2020-02-02T00:00:00Z').getTime();",
    "const text = typeof Date();",
    "const inst = new Date() instanceof Date;",
    "setTimeout(() => {",
    "  console.log(JSON.stringify({ first, a, explicit, parsed, text, inst, second: Date.now(), b: new Date().toISOString(), utc: Date.UTC(2020, 0, 1) }));",
    "}, 150);",
  ].join("\n");
  const run = (env: Record<string, string>) => {
    const clean: Record<string, string> = { PATH: process.env.PATH ?? "" };
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(PIN).href, "-e", code], { env: { ...clean, ...env } as NodeJS.ProcessEnv, encoding: "utf8", timeout: 30_000 });
    expect(r.error, "the child ends on its own").toBeUndefined();
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout.trim());
  };

  it("NH-16: Date.now and new Date() start at the pinned time and keep moving, explicit dates stay", () => {
    const pin = Date.parse("2026-01-15T12:00:00Z");
    const o = run({ ORKUS_NIGHTLY_PIN_MS: String(pin) });
    expect(o.first).toBeGreaterThanOrEqual(pin);
    expect(o.first - pin).toBeLessThan(10_000);
    expect(Date.parse(o.a) - pin).toBeLessThan(10_000);
    expect(Date.parse(o.a)).toBeGreaterThanOrEqual(pin);
    // The clock moves: the second reading is later by about the 150 ms of the timer
    expect(o.second - o.first).toBeGreaterThanOrEqual(100);
    expect(Date.parse(o.b)).toBeGreaterThan(Date.parse(o.a));
    // new Date(x), Date.parse and Date.UTC are left alone
    expect(o.explicit).toBe("1970-01-01T00:00:00.000Z");
    expect(o.parsed).toBe(Date.parse("2020-02-02T00:00:00Z"));
    expect(o.utc).toBe(Date.UTC(2020, 0, 1));
    expect(o.text).toBe("string");
    expect(o.inst).toBe(true);
  });

  it("NH-16: without the variable, or with a bad value, it changes nothing", () => {
    const cases: Record<string, string>[] = [{}, { ORKUS_NIGHTLY_PIN_MS: "abc" }, { ORKUS_NIGHTLY_PIN_MS: "-5" }];
    for (const env of cases) {
      const o = run(env);
      expect(Math.abs(o.first - Date.now())).toBeLessThan(60_000);
    }
  });
});

describe("NH-17: the git commands", () => {
  it("NH-17: it uses only fetch, worktree add, remove and prune, rev-parse, log and for-each-ref", async () => {
    const w = world({
      unit: ({ slug }) => (slug === "main" ? [{ file: "lib/a.test.ts", title: "t", status: "failed" }] : [{ file: "lib/a.test.ts", title: "t", status: "passed" }]),
      db: () => ({ lines: ["VITEST pid 1", " FAIL  lib/x.db.test.ts > one", "END lib/x.db.test.ts failed 1ms", "EXIT=1"], code: 1 }),
    });
    await w.run();
    const git = w.calls.exec.filter((a) => a[0] === "git");
    expect(git.length).toBeGreaterThan(5);
    for (const a of git) {
      const sub = a[1] === "worktree" ? `worktree ${a[2]}` : a[1];
      expect(["fetch", "worktree add", "worktree remove", "worktree prune", "rev-parse", "log", "for-each-ref"], a.join(" ")).toContain(sub);
    }
    const text = w.calls.exec.map((a) => a.join(" ")).join("\n");
    expect(text).not.toMatch(/\bgit (commit|push|merge|checkout|stash|reset|rebase|pull|add|branch|switch|restore|clean)\b/);
    // Only the main tree runs the listing commands, and the worktrees are made under it
    for (const a of git) if (a[1] !== "worktree") expect(a.join(" ")).not.toContain("--force");
  });

  it("NH-17: the script has no git command of its own beyond that list", () => {
    const source = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(source).not.toMatch(/"(commit|push|merge|checkout|stash|reset|rebase|pull)"/);
  });
});

describe("NH-18: the LaunchAgent file", () => {
  const text = readFileSync(PLIST, "utf8");

  it("NH-18: the plist is valid", () => {
    if (process.platform === "darwin") {
      const r = spawnSync("plutil", ["-lint", PLIST], { encoding: "utf8", timeout: 20_000 });
      expect(r.stdout + r.stderr).toContain("OK");
      expect(r.status).toBe(0);
    } else {
      expect(text).toMatch(/^<\?xml[^>]*\?>/);
      expect(text.match(/<(dict|array)>/g)?.length).toBe(text.match(/<\/(dict|array)>/g)?.length);
    }
  });

  it("NH-18: it has the label, the schedule, caffeinate -i, env -u NODE_OPTIONS, the script and the log paths", () => {
    const strings = [...text.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
    expect(text).toMatch(/<key>Label<\/key>\s*<string>dev\.orkus\.nightly-health<\/string>/);
    expect(text).toMatch(/<key>Hour<\/key>\s*<integer>3<\/integer>/);
    expect(text).toMatch(/<key>Minute<\/key>\s*<integer>17<\/integer>/);
    expect(text).toContain("<key>StartCalendarInterval</key>");
    const i = strings.indexOf("/usr/bin/caffeinate");
    expect(strings.slice(i, i + 5)).toEqual(["/usr/bin/caffeinate", "-i", "/usr/bin/env", "-u", "NODE_OPTIONS"]);
    expect(strings[i + 5]).toBe("PATH=/opt/homebrew/bin:/opt/homebrew/opt/libpq/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    expect(strings[i + 6]).toBe("node");
    expect(strings[i + 7]).toBe("/ABSOLUTE/PATH/TO/PROJECT/scripts/github/nightly-health.mjs");
    expect(text).toMatch(/<key>StandardOutPath<\/key>\s*<string>[^<]*\/Library\/Logs\/orkus-nightly-health\/[^<]+<\/string>/);
    expect(text).toMatch(/<key>StandardErrorPath<\/key>\s*<string>[^<]*\/Library\/Logs\/orkus-nightly-health\/[^<]+<\/string>/);
  });

  it("NH-26: it passes --summary-issue with the placeholder of the issue number after the script", () => {
    const strings = [...text.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
    const i = strings.indexOf("/ABSOLUTE/PATH/TO/PROJECT/scripts/github/nightly-health.mjs");
    expect(strings.slice(i + 1, i + 3)).toEqual(["--summary-issue", "ISSUE_NUMBER"]);
  });

  it("NH-18: it has no RunAtLoad and no KeepAlive", () => {
    const keys = [...text.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<key>([^<]*)<\/key>/g)].map((m) => m[1]);
    expect(keys).not.toContain("RunAtLoad");
    expect(keys).not.toContain("KeepAlive");
  });
});

describe("AC-1: the install steps are text only", () => {
  it("AC-1: the plist is a template, and the script header holds the install steps", () => {
    const header = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l.startsWith("//")).join("\n");
    expect(header).toContain("launchctl bootstrap gui/$(id -u)");
    expect(header).toContain("sudo pmset repeat wakeorpoweron");
    expect(header).toContain("Docker Desktop");
    expect(readFileSync(PLIST, "utf8")).toContain("This file is a TEMPLATE");
  });

  it("AC-1: nothing in the script runs launchctl, pmset, sudo or starts Docker", () => {
    const source = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(source).not.toMatch(/launchctl|pmset|sudo|"open"|colima/);
    expect(source).not.toMatch(/"docker",\s*"(start|run|desktop|compose)"/);
  });
});

describe("AC-2b: one night end to end with fakes", () => {
  it("AC-2b: it runs the unit suite 3 times and the db suite once per branch, and posts the all-green line on a quiet night", async () => {
    const w = world();
    expect(await w.run()).toBe(0);
    for (const slug of ["main", "milestone-shop-m2"]) {
      expect(w.calls.spawn.filter((c) => c.kind === "unit" && c.slug === slug)).toHaveLength(3);
      expect(w.calls.spawn.filter((c) => c.kind === "gate" && c.slug === slug)).toHaveLength(1);
    }
    expect(w.creates()).toHaveLength(0);
    const [summary] = w.comments();
    expect(summary).toContain("all green");
    expect(summary).toContain("main (0123456)");
    expect(summary).toContain("milestone/shop-m2");
    expect(w.calls.gh.filter((c) => c.args[1] === "comment")[0].args).toEqual(["issue", "comment", "365", "--body-file", "-"]);
    expect(w.calls.spawn.length).toBe(2 * (1 + 3 + 1));
  });

  it("AC-2b: it files an issue for a failing test, comments on an open one, and posts the summary", async () => {
    const marker = "<!-- nightly-health:test lib/old.test.ts :: suite > old -->";
    const w = world({
      refs: ["refs/remotes/origin/main"],
      openIssues: [{ number: 77, title: "old", body: `${marker}\n\nbody` }],
      unit: () => [
        { file: "lib/new.test.ts", title: "new", status: "failed" },
        { file: "lib/old.test.ts", title: "old", status: "failed" },
      ],
    });
    expect(await w.run()).toBe(0);
    const creates = w.creates();
    expect(creates).toHaveLength(1);
    expect(creates[0].args).toEqual(expect.arrayContaining(["--label", "type:bug", "area:testing"]));
    expect(creates[0].input).toContain("<!-- nightly-health:test lib/new.test.ts :: suite > new -->");
    const comments = w.calls.gh.filter((c) => c.args[1] === "comment");
    expect(comments.some((c) => c.args[2] === "77")).toBe(true);
    const summary = comments.find((c) => c.args[2] === "365")?.input ?? "";
    expect(summary).toContain("2 failing tests");
    expect(summary).toContain("broken");
    expect(w.night().branches[0].unit.failed).toHaveLength(2);
  });

  it("AC-2b: --dry-run runs the suites and writes nothing to GitHub", async () => {
    const w = world({ refs: ["refs/remotes/origin/main"], unit: () => [{ file: "lib/new.test.ts", title: "new", status: "failed" }] });
    await w.run({ dryRun: true });
    expect(w.calls.gh.filter((c) => c.args[0] !== "api")).toEqual([]);
    expect(w.calls.spawn.some((c) => c.kind === "unit")).toBe(true);
  });

  it("AC-2b: the texts it writes have no em dash and no en dash, and no value of the environment", async () => {
    const secret = ["sk", "live", "0123456789abcdef"].join("-");
    const w = world({ refs: ["refs/remotes/origin/main"], env: { API_TOKEN: secret }, unit: () => [{ file: "lib/new.test.ts", title: "new", status: "failed" }] });
    await w.run();
    const all = w.calls.gh.map((c) => `${c.args.join(" ")}\n${c.input ?? ""}`).join("\n");
    expect(all).not.toContain(String.fromCharCode(0x2014));
    expect(all).not.toContain(String.fromCharCode(0x2013));
    expect(all).not.toContain(secret);
  });
});

describe("NH-19 to NH-26: the fixes of the judge findings", () => {
  const MAIN_ONLY = ["refs/remotes/origin/main"];
  const dbFail = (lines: string[]) => ({ lines: ["VITEST pid 4242", "START lib/x.db.test.ts", ...lines, "EXIT=1 waited 0 min, ran 1 min"], code: 1 });

  it("NH-19: a db test that failed first and passed on the rerun is flaky, also when another test of the same file fails on both runs", async () => {
    const w = world({
      refs: MAIN_ONLY,
      db: ({ list }) =>
        list
          ? dbFail([" FAIL  lib/x.db.test.ts > suite > B", "AssertionError: still broken", "END lib/x.db.test.ts failed 90ms"])
          : dbFail([" FAIL  lib/x.db.test.ts > suite > A", "AssertionError: once", " FAIL  lib/x.db.test.ts > suite > B", "AssertionError: broken", "END lib/x.db.test.ts failed 100ms"]),
    });
    await w.run();
    const failed = w.night().branches[0].db.failed as { name: string; rerun: string }[];
    expect(failed.find((t) => t.name === "suite > A")).toMatchObject({ runs: ["failed"], rerun: "passed" });
    expect(failed.find((t) => t.name === "suite > B")).toMatchObject({ runs: ["failed"], rerun: "failed" });
    const summary = w.comments().find((c) => c.includes("Nightly health")) ?? "";
    expect(summary).toMatch(/flaky: suite > A/);
    expect(summary).toMatch(/broken: suite > B/);
  });

  it("NH-19: a file that fails in the rerun with no FAIL line proves nothing, so the test is not marked passed", async () => {
    const w = world({
      refs: MAIN_ONLY,
      db: ({ list }) => (list ? dbFail(["END lib/x.db.test.ts failed 90ms"]) : dbFail([" FAIL  lib/x.db.test.ts > suite > A", "boom", "END lib/x.db.test.ts failed 100ms"])),
    });
    await w.run();
    const failed = w.night().branches[0].db.failed as { name: string; rerun: string | null }[];
    expect(failed.find((t) => t.name === "suite > A")?.rerun).not.toBe("passed");
  });

  const passedJson = unitJson("/x", [{ file: "lib/a.test.ts", title: "ok", status: "passed" }]);

  it("NH-20: a unit run that exits 1 while its JSON says every test passed is a branch problem, never an all-green night", async () => {
    const w = world({ refs: MAIN_ONLY, unitRaw: () => ({ json: passedJson, code: 1 }) });
    await w.run();
    const branch = w.night().branches[0];
    expect(branch.setupError).toContain("exited with code 1");
    expect(branch.setupError).toContain("names no failed test");
    const summary = w.comments()[0];
    expect(summary).not.toContain("all green");
    expect(summary).toContain("exited with code 1");
  });

  it("NH-20: a missing JSON file is a branch problem with the exit code", async () => {
    const w = world({ refs: MAIN_ONLY, unitRaw: () => ({ json: null, code: 137 }) });
    await w.run();
    expect(w.night().branches[0].setupError).toContain("no JSON");
    expect(w.comments()[0]).not.toContain("all green");
  });

  it("NH-20: a JSON file left by an earlier run is deleted before the run and never read", async () => {
    const w = world({ refs: MAIN_ONLY, unitRaw: () => ({ json: null, code: 1 }) });
    const stale = path.join(w.out, "main", "unit-1.json");
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, passedJson);
    await w.run();
    expect(existsSync(stale)).toBe(false);
    expect(w.night().branches[0].setupError).toContain("no JSON");
    expect(w.comments()[0]).not.toContain("all green");
  });

  it("NH-20: a JSON that cannot be parsed is a branch problem", async () => {
    const w = world({ refs: MAIN_ONLY, unitRaw: () => ({ json: "{ broken", code: 0 }) });
    await w.run();
    expect(w.night().branches[0].setupError).toContain("cannot be read");
  });

  it("NH-21: the maximum run time is 240 minutes by default and a flag sets it", () => {
    expect(parseArgs([], { now: START, home: "/h" }).maxRunMinutes).toBe(240);
    expect(parseArgs(["--max-run-minutes", "90"], { now: START, home: "/h" }).maxRunMinutes).toBe(90);
    for (const bad of ["0", "x", "1441"]) expect(parseArgs(["--max-run-minutes", bad], { now: START, home: "/h" }).error, bad).toBeTruthy();
  });

  it("NH-21: with a fake clock past the maximum run time it skips the db suite and the next branch, and names both in the summary", async () => {
    const w = world({ spawnMs: (call) => (call.kind === "unit" ? 4 * 60_000 : 0) });
    expect(await w.run({ maxRunMinutes: 10 })).toBe(0);
    expect(w.night().timeLimit.skipped).toEqual(["main: db suite", "milestone/shop-m2: the whole branch"]);
    expect(w.calls.spawn.filter((c) => c.kind === "gate")).toHaveLength(0);
    expect(w.calls.spawn.filter((c) => c.slug === "milestone-shop-m2")).toHaveLength(0);
    const summary = w.comments()[0];
    expect(summary).not.toContain("all green");
    expect(summary).toContain("maximum run time of 10 minutes");
    expect(summary).toContain("main: db suite");
    expect(summary).toContain("milestone/shop-m2: the whole branch");
    // Every worktree made is gone
    expect(w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "add")).toHaveLength(1);
  });

  it("NH-21: a night inside the bound skips nothing", async () => {
    const w = world({ spawnMs: () => 60_000 });
    await w.run();
    expect(w.night().timeLimit.skipped).toEqual([]);
    expect(w.comments()[0]).toContain("all green");
  });

  it("NH-21: the time is checked before the rerun of the db files", async () => {
    const w = world({
      refs: MAIN_ONLY,
      spawnMs: (call) => (call.kind === "gate" ? 30 * 60_000 : 0),
      db: () => dbFail([" FAIL  lib/x.db.test.ts > suite > one", "boom", "END lib/x.db.test.ts failed 1ms"]),
    });
    await w.run({ maxRunMinutes: 20 });
    expect(w.calls.spawn.filter((c) => c.kind === "gate")).toHaveLength(1);
    expect(w.night().timeLimit.skipped).toEqual(["main: rerun of the db files"]);
  });

  const builds = [5000, 5001, 5002, 5003, 5004].map((pid) => ({ pid, command: `node /x/vitest.mjs run --flag=hidden${pid}`, cwd: "/main/.claude/worktrees/slice-1" }));

  it("NH-22: describeBuilds names the pid and the program of up to 3 processes and never the arguments", () => {
    const text = describeBuilds(builds);
    expect(text).toBe("node pid 5000, node pid 5001, node pid 5002 and 2 more");
    expect(text).not.toContain("hidden");
    expect(describeBuilds(builds.slice(0, 1))).toBe("node pid 5000");
  });

  it("NH-22: the WAIT line and the skip summary name the build processes", async () => {
    const w = world({ processes: (root) => builds.map((b) => ({ ...b, cwd: path.join(root, ".claude/worktrees/slice-1") })) });
    await w.run({ maxWaitMinutes: 2 });
    const wait = w.calls.lines.find((l) => l.startsWith("WAIT ")) ?? "";
    expect(wait).toContain("5 processes in a worktree: node pid 5000, node pid 5001, node pid 5002 and 2 more");
    expect(w.comments()[0]).toContain("node pid 5000");
    expect(w.comments().join("\n")).not.toContain("hidden");
  });

  it("NH-23: the summary names the branch and the short commit that the main tree has checked out", async () => {
    const w = world({ refs: MAIN_ONLY, mainBranch: "feature/odd-script" });
    await w.run();
    expect(w.comments()[0]).toContain("Script from the main tree: branch feature/odd-script, commit 89abcde.");
    const skipped = world({ mainBranch: "feature/odd-script", slots: () => ({ garden: true, db: 0 }) });
    await skipped.run({ maxWaitMinutes: 0 });
    expect(skipped.comments()[0]).toContain("branch feature/odd-script");
  });

  it("NH-23: the header and the plist say that launchd runs the branch the main tree has checked out", () => {
    for (const file of [SCRIPT, PLIST]) expect(readFileSync(file, "utf8").replace(/\s+/g, " ")).toContain("the branch that the main tree has checked out");
  });

  it("NH-24: the root path is a positional argument of sh -c, never inside the command string", () => {
    const root = "/Users/a b/main; touch pwned";
    const argv = setupArgv(root);
    expect(argv).toEqual(["sh", "-c", setupCommands(), "sh", root]);
    expect(argv[2]).not.toContain("a b");
    expect(argv[2]).not.toContain("pwned");
  });

  it.runIf(process.platform === "darwin")("NH-24: a real copy works with a root path that holds a space and a shell character", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "nh24-"));
    try {
      const root = path.join(base, "main tree; touch pwned");
      for (const d of ["node_modules", "server-deps/node_modules"]) {
        mkdirSync(path.join(root, d), { recursive: true });
        writeFileSync(path.join(root, d, ".package-lock.json"), "{}");
      }
      mkdirSync(path.join(root, "drizzle"), { recursive: true });
      writeFileSync(path.join(root, "drizzle", "0000.sql"), "select 1;");
      const wt = path.join(base, "wt");
      mkdirSync(path.join(wt, "server-deps"), { recursive: true });
      const argv = setupArgv(root);
      const r = spawnSync(argv[0], argv.slice(1), { cwd: wt, encoding: "utf8", timeout: 30_000 });
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(path.join(wt, "node_modules", ".package-lock.json"))).toBe(true);
      expect(existsSync(path.join(wt, "server-deps", "node_modules", ".package-lock.json"))).toBe(true);
      expect(existsSync(path.join(wt, "drizzle", "0000.sql"))).toBe(true);
      expect(existsSync(path.join(wt, "pwned"))).toBe(false);
      expect(existsSync(path.join(base, "pwned"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("NH-26: after a failed git worktree remove the folder is deleted by hand and git worktree prune runs", async () => {
    const w = world({ worktreeRemoveFails: true });
    await w.run();
    const adds = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "add").map((a) => a[4]);
    expect(adds).toHaveLength(2);
    for (const dirPath of adds) expect(existsSync(dirPath)).toBe(false);
    const prunes = w.calls.exec.filter((a) => a[1] === "worktree" && a[2] === "prune");
    expect(prunes).toHaveLength(2);
    // Each prune comes after the remove of its folder
    const order = w.calls.exec.map((a) => a.slice(0, 3).join(" "));
    expect(order.lastIndexOf("git worktree prune")).toBeGreaterThan(order.lastIndexOf("git worktree remove"));
  });

  it("NH-26: a normal remove needs no prune", async () => {
    const w = world();
    await w.run();
    expect(w.calls.exec.some((a) => a[1] === "worktree" && a[2] === "prune")).toBe(false);
  });
});

describe("NH-28: the summary stays in the out folder when it cannot be posted", () => {
  it("NH-28: with a failing gh api call and no summary issue, summary.md exists and the log says it was not posted", async () => {
    const w = world({ ghApiFails: true });
    const code = await w.run({ summaryIssue: null });
    expect(code).toBe(1);
    expect(existsSync(path.join(w.out, "summary.md"))).toBe(true);
    expect(readFileSync(path.join(w.out, "summary.md"), "utf8").length).toBeGreaterThan(0);
    expect(w.calls.lines.some((l) => l.includes("the summary was not posted") && l.includes(path.join(w.out, "summary.md")))).toBe(true);
    expect(w.comments()).toHaveLength(0);
  });
});

describe("NH-29: the plist PATH", () => {
  it("NH-29: the PATH holds /usr/sbin and the folder of psql", () => {
    const text = readFileSync(PLIST, "utf8").replace(/<!--[\s\S]*?-->/g, "");
    const value = /<string>PATH=([^<]*)<\/string>/.exec(text)?.[1] ?? "";
    const dirs = value.split(":");
    expect(dirs).toContain("/usr/sbin");
    expect(dirs).toContain("/opt/homebrew/opt/libpq/bin");
  });
});

describe("NH-30: lsof cannot start, the preflight cannot tell", () => {
  const ps = ` 500 1 ${process.getuid?.() ?? 501} 01:00 node /x/y.js\n`;
  const fakeSpawn = (lsof: { error?: Error; stdout?: string; status?: number }) => {
    const calls: string[] = [];
    const spawn = (file: string) => {
      calls.push(file);
      if (file === "ps") return { stdout: ps, status: 0 };
      return { stdout: "", status: 1, ...lsof };
    };
    return { spawn: spawn as never, calls };
  };

  it("NH-30: on darwin lsof is called by its absolute path", () => {
    const f = fakeSpawn({ stdout: "p500\nn/tmp\n" });
    const rows = realProcessList({ spawn: f.spawn, platform: "darwin" });
    expect(f.calls).toContain("/usr/sbin/lsof");
    expect(f.calls).not.toContain("lsof");
    expect(rows).toHaveLength(1);
  });

  it("NH-30: a lsof that fails with ENOENT throws, it is not read as no build", () => {
    const f = fakeSpawn({ error: new Error("spawn /usr/sbin/lsof ENOENT") });
    expect(() => realProcessList({ spawn: f.spawn, platform: "darwin" })).toThrow(/lsof cannot start/);
  });

  it("NH-30: a lsof with no output while pids were asked throws", () => {
    const f = fakeSpawn({ stdout: "" });
    expect(() => realProcessList({ spawn: f.spawn, platform: "darwin" })).toThrow(/printed nothing/);
  });

  it("NH-30: the preflight then waits and skips the night with the reason", async () => {
    const w = world({ processes: () => { throw new Error("lsof cannot start (spawn ENOENT)"); } });
    const code = await w.run({ maxWaitMinutes: 3 });
    expect(code).toBe(0);
    expect(w.night().skipped).toMatch(/process list cannot be read \(lsof cannot start/);
    expect(w.calls.lines.some((l) => l.startsWith("WAIT"))).toBe(true);
    expect(w.calls.spawn).toHaveLength(0);
  });
});

describe("NH-31: --check-env", () => {
  const all = (skip: string[] = []) => (name: string) => (skip.includes(name) ? null : `/fake/bin/${name}`);
  const vite = (range: string) => () => JSON.stringify({ engines: { node: range } });
  const base = { env: { PATH: "/fake/bin" }, root: "/r", version: () => "tool 1.2.3\nmore" };

  it("NH-31: all tools present and node new enough: no problem, every tool is printed", () => {
    const r = checkEnv({ ...base, nodeVersion: "v22.12.0", which: all(), readFile: vite("^20.19.0 || >=22.12.0") });
    expect(r.problems).toEqual([]);
    for (const name of ENV_TOOLS) expect(r.lines.some((l) => l.startsWith(`${name}: /fake/bin/${name}`))).toBe(true);
    expect(r.lines.some((l) => l.includes("node: /fake/bin/node v22.12.0"))).toBe(true);
    expect(r.lines.some((l) => l.endsWith(": ok"))).toBe(true);
  });

  it("NH-31: a tool missing is a problem", () => {
    const r = checkEnv({ ...base, nodeVersion: "v22.12.0", which: all(["lsof"]), readFile: vite(">=22.12.0") });
    expect(r.problems).toEqual(["lsof is not in the PATH"]);
    expect(r.lines).toContain("lsof: MISSING");
  });

  it("NH-31: node too old is a problem", () => {
    const r = checkEnv({ ...base, nodeVersion: "v20.15.1", which: all(), readFile: vite("^20.19.0 || >=22.12.0") });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/v20\.15\.1 does not satisfy/);
  });

  it("NH-31: the range check", () => {
    const range = "^20.19.0 || >=22.12.0";
    expect(satisfiesRange("v20.19.0", range)).toBe(true);
    expect(satisfiesRange("v20.15.1", range)).toBe(false);
    expect(satisfiesRange("v21.0.0", range)).toBe(false);
    expect(satisfiesRange("v22.12.0", range)).toBe(true);
    expect(satisfiesRange("v24.1.0", range)).toBe(true);
  });

  it("NH-32: a range part without minor or patch reads the missing numbers as 0", () => {
    expect(satisfiesRange("v22.0.0", ">=22")).toBe(true);
    expect(satisfiesRange("v24.1.0", ">=22")).toBe(true);
    expect(satisfiesRange("v21.9.0", ">=22")).toBe(false);
    expect(satisfiesRange("v20.19.0", "^20.19")).toBe(true);
    expect(satisfiesRange("v20.18.9", "^20.19")).toBe(false);
    expect(satisfiesRange("v21.0.0", "^20.19")).toBe(false);
  });

  it("NH-32: an unparsable part is a warning, never too old", () => {
    expect(unparsableRangeParts("^20.19.0 || weird")).toEqual(["weird"]);
    const r = checkEnv({ ...base, nodeVersion: "v18.0.0", which: all(), readFile: vite("weird") });
    expect(r.problems).toEqual([]);
    expect(r.warnings.join(" ")).toMatch(/not understood/);
    expect(r.lines.some((l) => l.includes("NOT CHECKED"))).toBe(true);
    const ok = checkEnv({ ...base, nodeVersion: "v22.1.0", which: all(), readFile: vite(">=22") });
    expect(ok.problems).toEqual([]);
    expect(ok.warnings).toEqual([]);
  });

  it("NH-33: a missing docker is a warning, not a problem", () => {
    const r = checkEnv({ ...base, nodeVersion: "v22.12.0", which: all(["docker"]), readFile: vite(">=22.12.0") });
    expect(r.problems).toEqual([]);
    expect(r.dockerMissing).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/docker is not in the PATH/);
    expect(r.lines).toContain("docker: MISSING");
  });

  it("NH-33: --check-env exits 0 with a warning only", async () => {
    const w = world({ envCheck: { lines: ["docker: MISSING"], problems: [], warnings: ["docker is not in the PATH"], dockerMissing: true } });
    expect(await main(["--check-env"], w.deps as never)).toBe(0);
    expect(w.calls.errs).toContain("WARNING: docker is not in the PATH");
  });

  it("NH-33: a missing docker runs the unit suite only and the summary says so", async () => {
    const w = world({ envCheck: { lines: [], problems: [], warnings: ["docker is not in the PATH"], dockerMissing: true } });
    expect(await w.run()).toBe(0);
    expect(w.calls.exec.filter((a) => a[0] === "docker")).toEqual([]);
    expect(w.calls.spawn.filter((c) => c.kind === "gate")).toHaveLength(0);
    expect(w.calls.spawn.filter((c) => c.kind === "unit").length).toBeGreaterThan(0);
    const [summary] = w.comments();
    expect(summary).toContain("Docker was not running");
    expect(summary).toContain("only the unit suite");
  });

  it("NH-31: --check-env prints and exits 1 on a problem, 0 when fine", async () => {
    const w = world({ envCheck: { lines: ["node: /x v20.15.1"], problems: ["node too old"] } });
    expect(await main(["--check-env"], w.deps as never)).toBe(1);
    expect(w.calls.lines).toContain("node: /x v20.15.1");
    expect(w.calls.errs).toContain("PROBLEM: node too old");
    expect(w.calls.spawn).toHaveLength(0);
    const ok = world({ envCheck: { lines: ["node: /x v22.12.0"], problems: [] } });
    expect(await main(["--check-env"], ok.deps as never)).toBe(0);
  });

  it("NH-31: a failing check skips the night and the summary names it", async () => {
    const w = world({ envCheck: { lines: [], problems: ["npx is not in the PATH"] } });
    const code = await w.run();
    expect(code).toBe(0);
    expect(w.night().skipped).toBe("The environment check failed: npx is not in the PATH.");
    expect(w.calls.spawn).toHaveLength(0);
    expect(w.comments().join("\n")).toContain("npx is not in the PATH");
  });

  it("NH-31: the Mac setup text names the check in the plist environment", () => {
    const text = readFileSync(path.join(path.dirname(PLIST), "..", "nightly-health.mjs"), "utf8");
    expect(text).toMatch(/env -i HOME="\$HOME" USER="\$USER" PATH=[^\n]*\/usr\/sbin[^\n]* node scripts\/github\/nightly-health\.mjs --check-env/);
  });
});
