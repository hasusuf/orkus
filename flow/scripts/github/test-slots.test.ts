import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENV_DIR,
  MAX_DB_SUITES,
  MAX_HOLD_MINUTES,
  POLL_MS,
  WAIT_LINE_MS,
  decide,
  describeHolder,
  formatList,
  isHolderAlive,
  isProcessAlive,
  main,
  newId,
  parseArgs,
  processStart,
  releaseHolds,
  releaseWhenProcessEnds,
  slotsDir,
  snapshot,
  sweep,
  takeSlot,
  takeSlotSync,
  tryTake,
} from "./test-slots.mjs";

/**
 * scripts/github/test-slots.mjs: at most 2 db suites at once on the Mac, at most 1 while a Garden run is active, and a
 * Garden run waits while 2 db suites run. No test here needs Docker, vitest or Garden. The slots live in a temporary folder, the
 * processes and the clock are fakes, and a wait is a fake sleep that frees a holder (the real default sleeps are not used).
 * A few tests use the real thing: real threads race for the last slot (SL-15) and write and read slot files (SL-27), and the command
 * runs in a real process (SL-34). The db gate and the Garden cycle have their own tests with real processes in run-db-gate.test.ts
 * (SL-50 to SL-54) and garden-cycle.test.ts (GC-130 to GC-132).
 */

type Entry = import("./test-slots.mjs").Entry;
type Taken = {
  ok: boolean;
  id: string;
  freed: Entry[];
  entry?: Entry;
  reason?: string;
  message?: string;
  overridden?: string | null;
  waitedMs?: number;
  cancelled?: boolean;
  release?: () => void;
};
const taken = (value: unknown) => value as Taken;
/** The answer of decide(), for a test that reads the reason and the message of a refusal. */
const refusal = (value: unknown) => value as { ok: boolean; reason: string; message: string; blockers: Entry[] };

let tmp = "";
let dir = "";

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "test-slots-test-"));
  dir = path.join(tmp, "slots");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// The fake world: a clock, and the processes that are alive (pid to start time)

const T0 = Date.parse("2026-11-21T20:00:00.000Z");

function makeWorld() {
  let now = T0;
  const alive = new Map<number, string>();
  const procs = {
    isAlive: (pid: number, start: string | null) => alive.has(pid) && (start === null || alive.get(pid) === start),
    startOf: (pid: number) => alive.get(pid) ?? null,
  };
  const world = {
    procs,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    /** A process that runs. */
    live: (...pids: number[]) => {
      for (const pid of pids) alive.set(pid, `start of ${pid}`);
    },
    /** A process that is gone. */
    die: (pid: number) => {
      alive.delete(pid);
    },
    /** The pid now belongs to another process that started later. */
    reuse: (pid: number) => {
      alive.set(pid, `another start of ${pid}`);
    },
    /** One try of a run. A run keeps its id between its looks, as takeSlot does, so a second try of the same run is not a new run. */
    take: (kind: "db" | "garden", pid: number, extra: Record<string, unknown> = {}) =>
      taken(tryTake({ dir, kind, id: `run${pid}`, owner: { pid, root: `/wt/${pid}`, log: `/tmp/gate-${pid}.log` }, now, procs, ...extra })),
    /** A wait for a slot, as an async script does it. The sleep moves the clock, and runs `onSleep` with the number of the sleep. */
    wait: (kind: "db" | "garden", pid: number, onSleep: (sleeps: number) => void = () => {}, extra: Record<string, unknown> = {}) => {
      let sleeps = 0;
      const lines: string[] = [];
      const result = takeSlot({
        dir,
        kind,
        id: `run${pid}`,
        owner: { pid, root: `/wt/${pid}`, log: `/tmp/gate-${pid}.log` },
        now: () => now,
        procs,
        sleep: async (ms: number) => {
          now += ms;
          sleeps += 1;
          onSleep(sleeps);
        },
        onWait: (text: string) => lines.push(text),
        ...extra,
      });
      return { result: result.then(taken), lines, sleeps: () => sleeps };
    },
    waitSync: (kind: "db" | "garden", pid: number, onSleep: (sleeps: number) => void = () => {}, extra: Record<string, unknown> = {}) => {
      let sleeps = 0;
      const lines: string[] = [];
      const result = taken(
        takeSlotSync({
          dir,
          kind,
          id: `run${pid}`,
          owner: { pid, root: `/wt/${pid}`, log: `/tmp/gate-${pid}.log` },
          now: () => now,
          procs,
          sleepSync: (ms: number) => {
            now += ms;
            sleeps += 1;
            onSleep(sleeps);
          },
          onWait: (text: string) => lines.push(text),
          ...extra,
        })
      );
      return { result, lines, sleeps };
    },
  };
  return world;
}

const files = (folder = dir) => (existsSync(folder) ? readdirSync(folder).filter((name) => /^(db|garden)-.*\.json$/.test(name)) : []);
const kinds = (folder = dir) => files(folder).map((name) => name.split("-")[0]).sort();
const entryOf = (partial: Partial<Entry> & Pick<Entry, "id" | "kind">): Entry => ({
  state: "hold",
  pid: 100,
  procStart: null,
  startedAt: "2026-11-21T20:00:00.000Z",
  expiresAt: null,
  root: "/wt/a",
  log: null,
  label: null,
  ...partial,
});

// ---------------------------------------------------------------------------------------------------------------------
// The rule

describe("test-slots: the rule", () => {
  // d = db suites that run, g = Garden marks held, w = Garden runs that wait. Then: does a new db suite start, does a new Garden run start.
  const table: [number, number, number, boolean, boolean][] = [
    [0, 0, 0, true, true],
    [1, 0, 0, true, true],
    [2, 0, 0, false, false],
    [3, 0, 0, false, false],
    [0, 1, 0, true, true],
    [1, 1, 0, false, true],
    [2, 1, 0, false, false],
    [0, 2, 0, true, true],
    [1, 2, 0, false, true],
    [0, 0, 1, false, true],
    [1, 0, 1, false, true],
    [2, 0, 1, false, false],
    [0, 1, 1, false, true],
  ];

  it.each(table)("SL-01: %i db suites, %i Garden marks, %i Garden runs that wait: a new db suite starts %s, a new Garden run starts %s", (d, g, w, dbStarts, gardenStarts) => {
    const holds = [
      ...Array.from({ length: d }, (_, n) => entryOf({ id: `d${n}`, kind: "db", pid: 100 + n })),
      ...Array.from({ length: g }, (_, n) => entryOf({ id: `g${n}`, kind: "garden", pid: 200 + n })),
    ];
    const waits = Array.from({ length: w }, (_, n) => entryOf({ id: `w${n}`, kind: "garden", state: "wait", pid: 300 + n }));
    expect(decide("db", holds, waits).ok).toBe(dbStarts);
    expect(decide("garden", holds, waits).ok).toBe(gardenStarts);
  });

  it("SL-02: the reason names the numbers and every holder, so that a WAIT line says why", () => {
    const a = entryOf({ id: "a", kind: "db", pid: 4242, root: "/wt/a", log: "/tmp/gate-a.log", label: "db suite, all files" });
    const b = entryOf({ id: "b", kind: "db", pid: 4343, root: "/wt/b", startedAt: "2026-11-21T20:05:00.000Z" });
    const two = refusal(decide("db", [b, a]));
    expect(two).toMatchObject({ ok: false, blockers: [b, a] });
    expect(two.message).toBe(
      "2 db suites run, and at most 2 run at once. Holders: " +
        "db pid 4242 since 2026-11-21T20:00:00.000Z in /wt/a log /tmp/gate-a.log (db suite, all files); db pid 4343 since 2026-11-21T20:05:00.000Z in /wt/b"
    );
    const garden = entryOf({ id: "g", kind: "garden", pid: 900, root: "/main" });
    expect(refusal(decide("db", [garden, a])).message).toBe(
      "a Garden run is active, so at most 1 db suite runs (1 runs now). Holders: " +
        "db pid 4242 since 2026-11-21T20:00:00.000Z in /wt/a log /tmp/gate-a.log (db suite, all files); garden pid 900 since 2026-11-21T20:00:00.000Z in /main"
    );
    expect(refusal(decide("garden", [a, b])).message).toContain("2 db suites run. A Garden run waits until at most 1 is left. Holders: db pid 4242");
    const waiting = entryOf({ id: "w", kind: "garden", state: "wait", pid: 901 });
    expect(refusal(decide("db", [], [waiting])).message).toBe(
      "a Garden run waits for its turn, and a db suite lets it go first. Holders: waiting garden pid 901 since 2026-11-21T20:00:00.000Z in /wt/a"
    );
    expect(describeHolder(entryOf({ id: "h", kind: "garden", pid: null, expiresAt: "2026-11-21T21:00:00.000Z", label: "designer pass" }))).toBe(
      "garden hold until 2026-11-21T21:00:00.000Z since 2026-11-21T20:00:00.000Z in /wt/a (designer pass)"
    );
    // The numbers of the rule are the ones of the issue
    expect(MAX_DB_SUITES).toBe(2);
  });

  it("SL-03: the folder is one place for every worktree (it does not follow TMPDIR), and ORKUS_TEST_SLOTS_DIR moves it", () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : "user";
    expect(slotsDir({})).toBe(`/tmp/orkus-test-slots-${uid}`);
    expect(slotsDir({ TMPDIR: "/somewhere/else/" })).toBe(`/tmp/orkus-test-slots-${uid}`);
    expect(slotsDir({ [ENV_DIR]: "/x/slots" })).toBe("/x/slots");
    expect(slotsDir({ [ENV_DIR]: "  " })).toBe(`/tmp/orkus-test-slots-${uid}`);
    expect(slotsDir({ [ENV_DIR]: "relative/slots" })).toBe(path.resolve("relative/slots"));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Taking and freeing slots

describe("test-slots: taking and freeing slots", () => {
  it("SL-10: two db suites take slots, the third waits and gets a slot when one frees it", async () => {
    const w = makeWorld();
    w.live(11, 12, 13);
    const first = w.take("db", 11);
    const second = w.take("db", 12);
    expect(first.ok && second.ok).toBe(true);
    expect(kinds()).toEqual(["db", "db"]);
    // The third finds no slot. Its fake sleep moves the clock by the poll interval, and the third sleep frees the first suite.
    const third = w.wait("db", 13, (sleeps) => {
      if (sleeps === 3) first.release?.();
    });
    const result = await third.result;
    expect(result.ok).toBe(true);
    expect(third.sleeps()).toBe(3);
    expect(result.waitedMs).toBe(3 * POLL_MS);
    // 11 is gone, 12 and 13 hold: still 2 db suites, never 3
    expect(kinds()).toEqual(["db", "db"]);
    const holders = files().map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")));
    expect(holders.map((holder) => [holder.pid, holder.state]).sort()).toEqual([[12, "hold"], [13, "hold"]]);
    // It said why it waited, and who held the slots
    expect(third.lines[0]).toContain("2 db suites run, and at most 2 run at once");
    expect(third.lines[0]).toContain("db pid 11 since 2026-11-21T20:00:00.000Z in /wt/11 log /tmp/gate-11.log");
    expect(third.lines[0]).toContain("db pid 12");
  });

  it("SL-10a: a run that finds a free slot has waited 0 ms, and its slot file says who holds it, where and which log", () => {
    const w = makeWorld();
    w.live(11);
    const mine = w.waitSync("db", 11, () => {
      throw new Error("it must not sleep");
    });
    expect(mine.result).toMatchObject({ ok: true, waitedMs: 0, overridden: null, freed: [] });
    expect(mine.lines).toEqual([]);
    const written = JSON.parse(readFileSync(path.join(dir, `db-${mine.result.id}.json`), "utf8"));
    expect(written).toEqual({
      id: mine.result.id,
      kind: "db",
      state: "hold",
      pid: 11,
      procStart: "start of 11",
      startedAt: "2026-11-21T20:00:00.000Z",
      expiresAt: null,
      root: "/wt/11",
      log: "/tmp/gate-11.log",
      label: null,
    });
  });

  it("SL-11: with a Garden mark only one db suite runs, whichever came first", async () => {
    // The mark first: the first db suite starts, the second waits, and it starts when the Garden run ends
    const a = makeWorld();
    a.live(1, 2, 3);
    const mark = a.take("garden", 1);
    expect(mark.ok).toBe(true);
    expect(a.take("db", 2).ok).toBe(true);
    const blockedByMark = a.take("db", 3);
    expect(blockedByMark.ok).toBe(false);
    expect(blockedByMark.reason).toBe("a Garden run is active, so at most 1 db suite runs (1 runs now)");
    expect(files()).toHaveLength(3);
    mark.release?.();
    // The third now sees 1 db suite and no mark: a second db suite is fine again
    expect(a.take("db", 3).ok).toBe(true);
    expect(kinds()).toEqual(["db", "db"]);

    // A db suite first: the mark starts (1 db suite is allowed), and then a second db suite waits
    rmSync(dir, { recursive: true, force: true });
    const b = makeWorld();
    b.live(1, 2, 3);
    expect(b.take("db", 1).ok).toBe(true);
    const garden = b.take("garden", 2);
    expect(garden.ok).toBe(true);
    const second = b.take("db", 3);
    expect(second.ok).toBe(false);
    expect(second.message).toContain("a Garden run is active");
    // The second db suite gets its slot when the Garden run ends
    const waiting = b.wait("db", 3, (sleeps) => {
      if (sleeps === 2) garden.release?.();
    });
    expect((await waiting.result).ok).toBe(true);
    expect(waiting.sleeps()).toBe(2);
    expect(kinds()).toEqual(["db", "db"]);
  });

  it("SL-12: a Garden run waits while 2 db suites run, and takes the mark when one of them ends", () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    const first = w.take("db", 1);
    w.take("db", 2);
    const blocked = w.take("garden", 3);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("2 db suites run. A Garden run waits until at most 1 is left");
    // The blocked run left a waiting file of its own, and no hold
    expect(kinds()).toEqual(["db", "db", "garden"]);
    const gardenFile = () => files().filter((name) => name.startsWith("garden-"));
    expect(JSON.parse(readFileSync(path.join(dir, gardenFile()[0]), "utf8"))).toMatchObject({ kind: "garden", state: "wait", pid: 3 });
    const garden = w.waitSync("garden", 3, (sleeps) => {
      if (sleeps === 2) first.release?.();
    });
    expect(garden.result.ok).toBe(true);
    expect(garden.sleeps).toBe(2);
    expect(garden.result.waitedMs).toBe(2 * POLL_MS);
    expect(garden.lines).toHaveLength(1);
    // The waiting file became the hold: one garden file, in the state hold
    expect(gardenFile()).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir, gardenFile()[0]), "utf8"))).toMatchObject({ state: "hold", pid: 3 });
    expect(kinds()).toEqual(["db", "garden"]);
  });

  it("SL-13: Garden marks do not wait for each other: a hold by hand and a Garden cycle overlap", () => {
    const w = makeWorld();
    w.live(1, 2);
    const hold = w.take("garden", 1, { owner: { holdMs: 20 * 60_000, root: "/main", label: "designer pass" } });
    expect(hold.ok).toBe(true);
    expect(w.take("garden", 2).ok).toBe(true);
    expect(kinds()).toEqual(["garden", "garden"]);
  });

  it("SL-14: a holder whose pid is dead is freed by the next caller, so a killed run never blocks the Mac", () => {
    const w = makeWorld();
    w.live(11, 12, 13);
    w.take("db", 11);
    w.take("db", 12);
    expect(w.take("db", 13).ok).toBe(false);
    // 12 is killed (SIGKILL: no cleanup). Its file stays, with its dead pid
    w.die(12);
    expect(files()).toHaveLength(3);
    const third = w.take("db", 13);
    expect(third.ok).toBe(true);
    expect(third.freed).toHaveLength(1);
    expect(third.freed[0]).toMatchObject({ kind: "db", pid: 12 });
    // The dead holder's file is gone, and the other one is not touched
    expect(files().map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")).pid).sort()).toEqual([11, 13]);
  });

  it("SL-14a: a pid that another process took over is not the holder, a hold by hand ends by time, and a file that cannot be read is garbage", () => {
    const w = makeWorld();
    w.live(11, 12);
    w.take("db", 11);
    w.take("db", 12);
    // The pid 12 now belongs to another process
    w.reuse(12);
    // A file that is not a slot is left alone. A slot file that is garbage is freed.
    writeFileSync(path.join(dir, "notes.txt"), "keep me");
    writeFileSync(path.join(dir, "db-broken.json"), "{ not json");
    writeFileSync(path.join(dir, "garden-wrong-shape.json"), JSON.stringify({ id: "x", kind: "elsewhere", state: "hold" }));
    const first = sweep({ dir, now: w.now(), procs: w.procs });
    expect(first.freed.map((entry) => entry.pid ?? entry.label).sort()).toEqual([12, "a file that cannot be read", "a file that cannot be read"].sort());
    expect(first.live.map((entry) => [entry.kind, entry.pid])).toEqual([["db", 11]]);
    expect(existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(files()).toHaveLength(1);
    // A hold by hand has no process: its time ends it, to the millisecond
    w.take("garden", 1, { owner: { holdMs: 10 * 60_000 } });
    w.advance(10 * 60_000 - 1);
    expect(sweep({ dir, now: w.now(), procs: w.procs }).live).toHaveLength(2);
    w.advance(1);
    const after = sweep({ dir, now: w.now(), procs: w.procs });
    expect(after.live.map((entry) => entry.pid)).toEqual([11]);
    expect(after.freed.map((entry) => entry.kind)).toEqual(["garden"]);
    expect(kinds()).toEqual(["db"]);
  });

  it("SL-14b: isHolderAlive: a hold ends by its time, any other holder by its process and its start time", () => {
    const w = makeWorld();
    w.live(7);
    const base = { now: w.now(), procs: w.procs };
    expect(isHolderAlive(entryOf({ id: "a", kind: "db", pid: 7, procStart: "start of 7" }), base)).toBe(true);
    expect(isHolderAlive(entryOf({ id: "a", kind: "db", pid: 7, procStart: null }), base)).toBe(true);
    expect(isHolderAlive(entryOf({ id: "a", kind: "db", pid: 7, procStart: "another start of 7" }), base)).toBe(false);
    expect(isHolderAlive(entryOf({ id: "a", kind: "db", pid: 8 }), base)).toBe(false);
    expect(isHolderAlive(entryOf({ id: "a", kind: "db", pid: null }), base)).toBe(false);
    expect(isHolderAlive(entryOf({ id: "a", kind: "garden", pid: null, expiresAt: new Date(w.now() + 1).toISOString() }), base)).toBe(true);
    expect(isHolderAlive(entryOf({ id: "a", kind: "garden", pid: null, expiresAt: new Date(w.now()).toISOString() }), base)).toBe(false);
    expect(isHolderAlive(entryOf({ id: "a", kind: "garden", pid: null, expiresAt: "not a date" }), base)).toBe(false);
  });

  it("SL-14c: a leftover temp file of a run that died is removed when it is older than a minute, and not before", () => {
    const w = makeWorld();
    mkdirSync(dir, { recursive: true });
    const old = path.join(dir, "db-x.json.123.abcd.tmp");
    const young = path.join(dir, "db-y.json.123.abcd.tmp");
    writeFileSync(old, "{");
    writeFileSync(young, "{");
    const tenMinutesAgo = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(old, tenMinutesAgo, tenMinutesAgo);
    sweep({ dir, now: Date.now(), procs: w.procs });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });

  it("SL-16: a Garden run that waits goes first: a db suite that arrives in that time lets it pass", () => {
    const w = makeWorld();
    w.live(1, 2, 3, 4);
    const first = w.take("db", 1);
    w.take("db", 2);
    // The Garden run finds 2 db suites and waits
    expect(w.take("garden", 3).ok).toBe(false);
    // One db suite ends. Before the Garden run looks again, a new db suite arrives: it lets the Garden run go first
    first.release?.();
    const newcomer = w.take("db", 4);
    expect(newcomer.ok).toBe(false);
    expect(newcomer.reason).toBe("a Garden run waits for its turn, and a db suite lets it go first");
    // The Garden run looks again and takes the mark. The newcomer then waits for the Garden run: 1 db suite runs
    expect(w.take("garden", 3).ok).toBe(true);
    expect(w.take("db", 4).reason).toContain("a Garden run is active, so at most 1 db suite runs");
  });

  it("SL-16a: a Garden run that waited and was killed blocks nobody: its waiting file is freed with the other stale holders", () => {
    const w = makeWorld();
    w.live(1, 2, 3, 4);
    w.take("db", 1);
    w.take("db", 2);
    expect(w.take("garden", 3).ok).toBe(false);
    // The Garden run and one db suite are killed
    w.die(2);
    w.die(3);
    const newcomer = w.take("db", 4);
    expect(newcomer.ok).toBe(true);
    expect(newcomer.freed.map((entry) => `${entry.kind} ${entry.state} ${entry.pid}`).sort()).toEqual(["db hold 2", "garden wait 3"]);
    expect(kinds()).toEqual(["db", "db"]);
  });

  it("SL-17: release frees one slot only, as often as it is called, and never the slot of another holder", () => {
    const w = makeWorld();
    w.live(1, 2);
    const one = w.take("db", 1);
    const two = w.take("db", 2);
    one.release?.();
    one.release?.();
    expect(files()).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir, files()[0]), "utf8")).pid).toBe(2);
    two.release?.();
    expect(files()).toEqual([]);
    // A folder that is gone: release does not throw
    rmSync(dir, { recursive: true, force: true });
    expect(() => two.release?.()).not.toThrow();
  });

  it("SL-18: a run that does not wait takes the slot at once and records what the rule said", () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    w.take("db", 1);
    w.take("db", 2);
    const forced = w.waitSync("garden", 3, () => {
      throw new Error("it must not sleep");
    }, { wait: false });
    expect(forced.result).toMatchObject({ ok: true, waitedMs: 0 });
    expect(forced.result.overridden).toContain("2 db suites run. A Garden run waits until at most 1 is left");
    expect(forced.lines).toEqual([]);
    // The mark is held, so a new db suite finds it, and the rule is as before for everyone else
    expect(kinds()).toEqual(["db", "db", "garden"]);
    w.live(4);
    expect(w.take("db", 4).reason).toBe("2 db suites run, and at most 2 run at once");
  });

  it("SL-19: a run that waits writes one waiting file, whatever the number of looks", () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    w.take("db", 1);
    const second = w.take("db", 2);
    const waitingFiles: number[] = [];
    const run = w.waitSync("db", 3, (sleeps) => {
      // Between two looks: exactly one waiting file, the one of this run
      const states = files().map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")).state);
      waitingFiles.push(states.filter((state) => state === "wait").length);
      if (sleeps === 5) second.release?.();
    });
    expect(run.result.ok).toBe(true);
    expect(waitingFiles).toEqual([1, 1, 1, 1, 1]);
    // After the take, the waiting file is the hold: no waiting file is left
    expect(files().map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")).state)).toEqual(["hold", "hold"]);
  });

  it("SL-19a: a run whose wait is aborted (a signal) removes its waiting file and does not take a slot", async () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    w.take("db", 1);
    w.take("db", 2);
    // Aborted before the first look
    const early = new AbortController();
    early.abort();
    expect(taken(await takeSlot({ dir, kind: "db", id: "run3", owner: { pid: 3 }, now: w.now, procs: w.procs, signal: early.signal }))).toMatchObject({ ok: false, cancelled: true, id: "run3" });
    expect(kinds()).toEqual(["db", "db"]);
    // Aborted in the middle of a sleep (a real timer: the default sleep of the library)
    const late = new AbortController();
    const waiting = takeSlot({ dir, kind: "db", id: "run3", owner: { pid: 3 }, now: w.now, procs: w.procs, pollMs: 60_000, signal: late.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The run is asleep and has its waiting file
    expect(kinds()).toEqual(["db", "db", "db"]);
    late.abort();
    expect(taken(await waiting)).toMatchObject({ ok: false, cancelled: true });
    expect(kinds()).toEqual(["db", "db"]);
  });

  it("SL-19b: an error while a run waits (the lock cannot be taken) is thrown, and the waiting file is removed first", async () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    w.take("db", 1);
    w.take("db", 2);
    const run = takeSlot({
      dir,
      kind: "db",
      id: "run3",
      owner: { pid: 3 },
      now: w.now,
      procs: w.procs,
      lockWaitMs: 100,
      // A live run takes the lock and keeps it: the next look cannot take it
      sleep: async () => {
        writeFileSync(path.join(dir, "lock"), JSON.stringify({ pid: process.pid, token: "other" }));
      },
    });
    await expect(run).rejects.toThrow(/cannot take the lock/);
    expect(kinds()).toEqual(["db", "db"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The WAIT lines

describe("test-slots: the WAIT lines", () => {
  it("SL-20: a wait of 3.5 minutes with a 5 second poll writes a WAIT line at most once a minute", async () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    const a = w.take("db", 1);
    w.take("db", 2);
    const times: number[] = [];
    const lines: string[] = [];
    // 42 sleeps of 5 s are 3.5 minutes: the first suite ends at the end of them
    const waiting = w.wait("db", 3, (sleeps) => {
      if (sleeps === 42) a.release?.();
    }, {
      onWait: (text: string) => {
        lines.push(text);
        times.push(w.now() - T0);
      },
    });
    const result = await waiting.result;
    expect(result.ok).toBe(true);
    expect(result.waitedMs).toBe(42 * POLL_MS);
    // At 0 s, 60 s, 120 s and 180 s, and not at the 38 looks in between
    expect(times).toEqual([0, 60_000, 120_000, 180_000]);
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).toContain("2 db suites run, and at most 2 run at once. Holders: db pid 1");
    expect(WAIT_LINE_MS).toBe(60_000);
  });

  it("SL-21: the first WAIT line comes at once, before the first sleep, so that a caller sees why from the start", () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    w.take("db", 1);
    w.take("db", 2);
    const order: string[] = [];
    const run = w.waitSync("db", 3, (sleeps) => {
      if (sleeps === 1) {
        order.push("sleep");
        w.die(1);
      }
    }, { onWait: (text: string) => order.push(`wait: ${text.slice(0, 20)}`) });
    expect(run.result.ok).toBe(true);
    expect(order).toEqual(["wait: 2 db suites run, and", "sleep"]);
  });

  it("SL-22: a poll slower than a minute writes a line at every look, and never two in one minute", () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    w.take("db", 1);
    w.take("db", 2);
    const times: number[] = [];
    w.waitSync(
      "db",
      3,
      (sleeps) => {
        if (sleeps === 3) w.die(1);
      },
      { pollMs: 90_000, onWait: () => times.push(w.now() - T0) }
    );
    expect(times).toEqual([0, 90_000, 180_000]);
    for (let i = 1; i < times.length; i += 1) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(WAIT_LINE_MS);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Two takers at the same moment

const RACE_WORKER = `
const { workerData } = require("node:worker_threads");
(async () => {
  const slots = await import(workerData.lib);
  const control = new Int32Array(workerData.control); // 0: the gate of the round, 1: takers that are done, 2: takers that are ready
  const results = new Int32Array(workerData.results); // one cell for each round and taker: 1 took a slot, 2 must wait
  const procs = { isAlive: () => true, startOf: () => null };
  Atomics.add(control, 2, 1);
  Atomics.notify(control, 2);
  for (let round = 0; round < workerData.rounds; round += 1) {
    // Sleeps while the gate is still at this round. The main thread opens it for every taker at once.
    Atomics.wait(control, 0, round);
    const result = slots.tryTake({ dir: workerData.dirs[round], kind: workerData.kind, owner: { pid: 1000 + workerData.index }, procs });
    results[round * workerData.takers + workerData.index] = result.ok ? 1 : 2;
    Atomics.add(control, 1, 1);
    Atomics.notify(control, 1);
  }
})();
`;

/** Real threads call tryTake at the same moment, round after round. Returns the number of takers that got a slot in each round. */
async function race(scenario: { before: ("db" | "garden")[]; takers: ("db" | "garden")[]; rounds: number }): Promise<number[]> {
  const { before, takers, rounds } = scenario;
  const procs = { isAlive: () => true, startOf: () => null };
  const dirs: string[] = [];
  for (let round = 0; round < rounds; round += 1) {
    const roundDir = path.join(tmp, `race-${round}`);
    dirs.push(roundDir);
    before.forEach((kind, n) => {
      const first = tryTake({ dir: roundDir, kind, owner: { pid: 900 + n }, procs });
      if (!first.ok) throw new Error("the set up of the round did not get its slot");
    });
  }
  const control = new Int32Array(new SharedArrayBuffer(12));
  const results = new Int32Array(new SharedArrayBuffer(4 * rounds * takers.length));
  const workers = takers.map(
    (kind, index) =>
      new Worker(RACE_WORKER, {
        eval: true,
        workerData: { lib: pathToFileURL(path.join(__dirname, "test-slots.mjs")).href, control: control.buffer, results: results.buffer, dirs, kind, index, takers: takers.length, rounds },
      })
  );
  const errors: Error[] = [];
  for (const worker of workers) worker.on("error", (error) => errors.push(error));
  // Blocking waits: the main thread has nothing else to do, and a worker thread is a real thread
  const until = (cell: number, count: number, ms: number) => {
    const deadline = Date.now() + ms;
    while (Atomics.load(control, cell) < count && Date.now() < deadline) Atomics.wait(control, cell, Atomics.load(control, cell), 50);
    return Atomics.load(control, cell) >= count;
  };
  try {
    if (!until(2, takers.length, 20_000)) throw new Error(`the threads did not start: ${errors.map((error) => error.message).join("; ")}`);
    for (let round = 0; round < rounds; round += 1) {
      Atomics.store(control, 0, round + 1);
      Atomics.notify(control, 0);
      if (!until(1, takers.length * (round + 1), 20_000)) throw new Error(`round ${round} did not end: ${errors.map((error) => error.message).join("; ")}`);
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  return Array.from({ length: rounds }, (_, round) => takers.reduce((total, _kind, index) => total + (results[round * takers.length + index] === 1 ? 1 : 0), 0));
}

describe("test-slots: two takers at the same moment", () => {
  it("SL-15: three db suites start at the same moment with one slot left: exactly one gets it, in every one of 60 rounds", async () => {
    const wins = await race({ before: ["db"], takers: ["db", "db", "db"], rounds: 60 });
    expect(wins).toEqual(Array(60).fill(1));
  }, 60_000);

  it("SL-15a: from an empty folder, four db suites at once: exactly two start", async () => {
    const wins = await race({ before: [], takers: ["db", "db", "db", "db"], rounds: 40 });
    expect(wins).toEqual(Array(40).fill(2));
  }, 60_000);

  it("SL-15b: a db suite and a Garden run start at the same moment next to one db suite: exactly one of them starts", async () => {
    // Both would fit alone. Together they would be 2 db suites and a Garden run, which the rule does not allow.
    const wins = await race({ before: ["db"], takers: ["db", "garden"], rounds: 60 });
    expect(wins).toEqual(Array(60).fill(1));
  }, 60_000);
});

const WRITER_WORKER = `
const { workerData } = require("node:worker_threads");
(async () => {
  const slots = await import(workerData.lib);
  const procs = { isAlive: () => true, startOf: () => null };
  const done = new Int32Array(workerData.done);
  const end = Date.now() + workerData.ms;
  let writes = 0;
  while (Date.now() < end) {
    // The same slot file is written, and removed, again and again
    const slot = slots.tryTake({ dir: workerData.dir, kind: "db", id: "writer", owner: { pid: 1, root: "/wt/a", log: "/tmp/a.log", label: "x".repeat(300) }, procs });
    slot.release();
    writes += 1;
  }
  Atomics.store(done, 0, writes);
})();
`;

describe("test-slots: a reader never sees half a file", () => {
  it("SL-27: a slot file is written whole and moved into place, so a reader that looks at any time reads a whole file or none", async () => {
    mkdirSync(dir, { recursive: true });
    const done = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(WRITER_WORKER, { eval: true, workerData: { lib: pathToFileURL(path.join(__dirname, "test-slots.mjs")).href, dir, ms: 1200, done: done.buffer } });
    const errors: Error[] = [];
    worker.on("error", (error) => errors.push(error));
    let reads = 0;
    let torn = 0;
    const deadline = Date.now() + 20_000;
    // This thread reads as fast as it can, while the other thread writes
    while (Atomics.load(done, 0) === 0 && Date.now() < deadline) {
      for (const name of readdirSync(dir)) {
        if (!/^db-.*\.json$/.test(name)) continue;
        let text: string;
        try {
          text = readFileSync(path.join(dir, name), "utf8");
        } catch {
          // Removed between the listing and the read
          continue;
        }
        reads += 1;
        try {
          JSON.parse(text);
        } catch {
          torn += 1;
        }
      }
    }
    await worker.terminate();
    expect(errors).toEqual([]);
    // The test looked at the files while they were written, and written many times
    expect(Atomics.load(done, 0)).toBeGreaterThan(100);
    expect(reads).toBeGreaterThan(100);
    expect(torn).toBe(0);
  }, 40_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// The lock

describe("test-slots: the lock", () => {
  const lockPath = () => path.join(dir, "lock");

  it("SL-25: the lock is gone after every try, also after a try that is refused", () => {
    const w = makeWorld();
    w.live(1, 2, 3);
    w.take("db", 1);
    expect(existsSync(lockPath())).toBe(false);
    w.take("db", 2);
    expect(w.take("db", 3).ok).toBe(false);
    expect(existsSync(lockPath())).toBe(false);
  });

  it("SL-25a: a lock whose process is gone is broken at once, and so is one that is older than 30 seconds", () => {
    const w = makeWorld();
    w.live(1);
    mkdirSync(dir, { recursive: true });
    const old = (Date.now() - 10 * 60_000) / 1000;
    // A pid that no process has: the run that took the lock is dead
    writeFileSync(lockPath(), JSON.stringify({ pid: 2 ** 22 + 777, token: "dead" }));
    const first = w.take("db", 1);
    expect(first.ok).toBe(true);
    expect(existsSync(lockPath())).toBe(false);
    first.release?.();
    // A lock of a live process (this one) that nothing has touched for 10 minutes
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, token: "old" }));
    utimesSync(lockPath(), old, old);
    const second = w.take("db", 1);
    expect(second.ok).toBe(true);
    second.release?.();
    // A lock with no content that is old: it was never written
    writeFileSync(lockPath(), "");
    utimesSync(lockPath(), old, old);
    expect(w.take("db", 1).ok).toBe(true);
  });

  it("SL-25b: a lock of a live run that is young makes the taker wait, and it gives up with an error that names the lock", () => {
    const w = makeWorld();
    w.live(1);
    mkdirSync(dir, { recursive: true });
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, token: "busy" }));
    const started = Date.now();
    expect(() => w.take("db", 1, { lockWaitMs: 150 })).toThrow(`cannot take the lock ${lockPath()} in 150 ms: another run holds it`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    // The lock of the other run is not touched, and no slot was written
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).token).toBe("busy");
    expect(files()).toEqual([]);
  });

  it("SL-25c: a run never removes the lock of another run, even when its own lock was broken as stale", () => {
    const w = makeWorld();
    w.live(1);
    // The slot work takes the lock and gives it back. A lock that holds another token is not ours: it stays.
    // (Simulate: a sweep step that replaces the lock file while this run holds it, through the process listing of the fake.)
    const procs = {
      ...w.procs,
      startOf: (pid: number) => {
        writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, token: "someone else" }));
        return w.procs.startOf(pid);
      },
    };
    expect(tryTake({ dir, kind: "db", owner: { pid: 1 }, now: w.now(), procs }).ok).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).token).toBe("someone else");
  });

  it("SL-25d: a folder that is a link, or a file, is refused", () => {
    mkdirSync(tmp, { recursive: true });
    const real = path.join(tmp, "real");
    mkdirSync(real);
    const link = path.join(tmp, "link");
    symlinkSync(real, link);
    expect(() => tryTake({ dir: link, kind: "db" })).toThrow(/is not a folder/);
    const file = path.join(tmp, "file");
    writeFileSync(file, "x");
    expect(() => tryTake({ dir: file, kind: "db" })).toThrow();
    expect(() => snapshot({ dir: file })).toThrow();
  });
});

describe("test-slots: processes", () => {
  const hasPs = processStart(process.pid) !== null;

  it("SL-26: a pid that is not a positive 32 bit number is never alive: 0 and a negative pid name a group of processes", () => {
    for (const pid of [0, -1, 1.5, Number.NaN, 2 ** 40, null, undefined, "12"]) expect(isProcessAlive(pid as number), String(pid)).toBe(false);
  });

  it("SL-26a: this process is alive, and a pid that no process has is not", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(2 ** 22 + 12345)).toBe(false);
  });

  it.skipIf(!hasPs)("SL-26b: the start time tells this process from a process that took over its pid, and it is the same text in every time zone", () => {
    const start = processStart(process.pid) as string;
    expect(start).toMatch(/^\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/);
    expect(isProcessAlive(process.pid, start)).toBe(true);
    expect(isProcessAlive(process.pid, "Mon Jan  1 00:00:00 2001")).toBe(false);
    const other = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { NODE_ENV: "test" as const, TZ: "America/New_York", LC_ALL: "C", PATH: "/bin:/usr/bin" } });
    // Without the pinned zone the text can differ: the function always asks in UTC, so that a caller in another zone gets the same text
    expect(typeof other.stdout).toBe("string");
    const asked = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(pathToFileURL(path.join(__dirname, "test-slots.mjs")).href)}).then((m) => console.log(m.processStart(${process.pid})))`], {
      encoding: "utf8",
      env: { NODE_ENV: "test", TZ: "Asia/Tokyo", PATH: process.env.PATH ?? "/bin:/usr/bin" },
    });
    expect(asked.stdout.trim()).toBe(start);
  });

  it("SL-26c: newId has the time, the pid and a random part, and two ids are never the same", () => {
    expect(newId(T0, 4242)).toMatch(/^20261121T200000Z-4242-[0-9a-f]{6}$/);
    expect(new Set(Array.from({ length: 50 }, () => newId(T0, 1))).size).toBe(50);
  });

  it("SL-35: releaseWhenProcessEnds frees the slot on the exit event, and its remover takes the handler away", () => {
    const w = makeWorld();
    w.live(1);
    const slot = w.take("db", 1);
    const proc = new EventEmitter();
    const forget = releaseWhenProcessEnds({ release: () => slot.release?.() }, proc);
    expect(proc.listenerCount("exit")).toBe(1);
    proc.emit("exit", 0);
    expect(files()).toEqual([]);
    forget();
    expect(proc.listenerCount("exit")).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The command

type CliResult = { code: number; out: string[]; err: string[] };

async function cli(argv: string[], world = makeWorld(), extra: Record<string, unknown> = {}): Promise<CliResult & { world: ReturnType<typeof makeWorld> }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    dir,
    now: world.now,
    procs: world.procs,
    cwd: "/main-tree",
    out: (line: string) => void out.push(line),
    err: (line: string) => void err.push(line),
    pollMs: POLL_MS,
    sleep: async (ms: number) => {
      world.advance(ms);
    },
    ...extra,
  });
  return { code, out, err, world };
}

describe("test-slots command line", () => {
  const args = (...argv: string[]) => parseArgs(argv) as Record<string, unknown>;

  it("SL-30: no option lists the holders; every option has its own form", () => {
    expect(args()).toEqual({ action: "list", json: false, minutes: null, label: null, wait: true, id: null });
    expect(args("--list", "--json")).toMatchObject({ action: "list", json: true });
    expect(args("--hold-garden", "20", "--label", "designer pass")).toEqual({ action: "hold", json: false, minutes: 20, label: "designer pass", wait: true, id: null });
    expect(args("--hold-garden=0.5", "--no-wait-for-slots")).toMatchObject({ action: "hold", minutes: 0.5, wait: false });
    expect(args("--hold-garden", "5", "--wait-for-slots")).toMatchObject({ wait: true });
    expect(args("--release")).toMatchObject({ action: "release", id: null });
    expect(args("--release", "20261121T200000Z-4242-abcdef")).toMatchObject({ action: "release", id: "20261121T200000Z-4242-abcdef" });
    expect(args("--release=abc")).toMatchObject({ id: "abc" });
    expect(args("--help")).toEqual({ help: true });
    expect(args("-h")).toEqual({ help: true });
  });

  it("SL-30a: a usage error names the problem: the minutes, a missing value, two actions, an option that does not fit, an unknown word", () => {
    for (const minutes of ["0", "-5", "soon", "", String(MAX_HOLD_MINUTES + 1), "NaN", "Infinity"]) {
      expect(args("--hold-garden", minutes), minutes).toMatchObject({ error: expect.stringMatching(/--hold-garden (takes a number of minutes above 0 and up to 240|needs a value)/) });
    }
    expect(args("--hold-garden", "240")).toMatchObject({ minutes: 240 });
    expect(args("--hold-garden")).toEqual({ error: "--hold-garden needs a value" });
    expect(args("--hold-garden", "--release")).toEqual({ error: "--hold-garden needs a value" });
    expect(args("--label")).toEqual({ error: "--label needs a value" });
    expect(args("--release", "--hold-garden", "5")).toMatchObject({ error: "use one of --list, --hold-garden and --release" });
    expect(args("--hold-garden", "5", "--release")).toMatchObject({ error: "use one of --list, --hold-garden and --release" });
    expect(args("--list", "--release")).toMatchObject({ error: "use one of --list, --hold-garden and --release" });
    expect(args("--label", "x")).toMatchObject({ error: expect.stringContaining("go with --hold-garden") });
    expect(args("--no-wait-for-slots")).toMatchObject({ error: expect.stringContaining("go with --hold-garden") });
    expect(args("--release", "--json")).toEqual({ error: "--json goes with --list" });
    expect(args("--json=yes")).toEqual({ error: "--json takes no value" });
    expect(args("--release=")).toEqual({ error: "--release needs an id or nothing" });
    expect(args("--bogus")).toEqual({ error: "unknown option --bogus" });
    expect(args("hold")).toEqual({ error: "unexpected argument hold" });
  });

  it("SL-31: the list shows each holder with its kind, pid, start time, worktree or main tree and log, and what a new run would do", async () => {
    const w = makeWorld();
    w.live(11, 12, 90);
    w.take("db", 11);
    w.take("garden", 90, { owner: { pid: 90, root: "/main", log: "/tmp/cycle-logs", label: "garden-cycle test:e2e" } });
    const second = w.take("db", 12);
    expect(second.ok).toBe(false);
    const result = await cli([], w);
    expect(result.code).toBe(0);
    const text = result.out.join("\n");
    expect(text).toContain(`Test slots in ${dir}`);
    expect(text).toContain("Rule: at most 2 db suites at once. While a Garden run is active, at most 1. A Garden run waits while 2 db suites run.");
    expect(text).toContain("Now: 1 db suite of 2, the Garden mark: held.");
    expect(text).toContain("A new db suite waits: a Garden run is active, so at most 1 db suite runs (1 runs now).");
    expect(text).toContain("A new Garden run starts now.");
    expect(text).toMatch(/Holders:\n {2}db pid 11 since 2026-11-21T20:00:00.000Z in \/wt\/11 log \/tmp\/gate-11.log {2}\[id [^\]]+\]\n {2}garden pid 90 since 2026-11-21T20:00:00.000Z in \/main log \/tmp\/cycle-logs \(garden-cycle test:e2e\) {2}\[id [^\]]+\]/);
    expect(text).toMatch(/Waiting:\n {2}waiting db pid 12 since /);
    // an empty folder
    rmSync(dir, { recursive: true, force: true });
    const empty = await cli([]);
    expect(empty.out.join("\n")).toContain("No holder.");
    expect(empty.out.join("\n")).toContain("A new db suite starts now.");
  });

  it("SL-31a: the list frees the holders whose process is gone, and says so", async () => {
    const w = makeWorld();
    w.live(11, 12);
    w.take("db", 11);
    w.take("db", 12);
    w.die(12);
    const result = await cli([], w);
    expect(result.out.join("\n")).toContain("Freed 1 stale holder (the process is gone, or the hold is over):\n  db pid 12 since");
    expect(result.out.join("\n")).toContain("Now: 1 db suite of 2");
    expect(files()).toHaveLength(1);
  });

  it("SL-31b: --json has the same facts as data", async () => {
    const w = makeWorld();
    w.live(11, 12, 13);
    w.take("db", 11);
    w.take("db", 12);
    w.take("garden", 13);
    const result = await cli(["--json"], w);
    const data = JSON.parse(result.out.join("\n"));
    expect(data).toMatchObject({ dir, db: 2, garden: false, dbStarts: false, gardenStarts: false });
    expect(data.holders.map((holder: Entry) => holder.pid)).toEqual([11, 12]);
    expect(data.waiting.map((holder: Entry) => holder.pid)).toEqual([13]);
    expect(data.freed).toEqual([]);
    expect(formatList(snapshot({ dir, now: w.now(), procs: w.procs })).length).toBeGreaterThan(5);
  });

  it("SL-32: --hold-garden holds the Garden mark for the minutes, with no process; --release frees it; a db suite meets the mark in between", async () => {
    const w = makeWorld();
    w.live(11, 12);
    const held = await cli(["--hold-garden", "20", "--label", "designer pass"], w);
    expect(held.code).toBe(0);
    expect(held.out[0]).toMatch(/^Garden mark held for 20 minutes, until 2026-11-21T20:20:00.000Z \[id 20261121T200000Z-\d+-[0-9a-f]{6}\]\.$/);
    expect(held.out).toContain("Free it early with: node scripts/github/test-slots.mjs --release");
    const [file] = files();
    expect(JSON.parse(readFileSync(path.join(dir, file), "utf8"))).toMatchObject({ kind: "garden", state: "hold", pid: null, procStart: null, expiresAt: "2026-11-21T20:20:00.000Z", root: "/main-tree", label: "designer pass" });
    // The first db suite starts next to it, the second waits
    expect(w.take("db", 11).ok).toBe(true);
    expect(w.take("db", 12).ok).toBe(false);
    // The hold is a mark: --release frees it, and nothing else
    const released = await cli(["--release"], w);
    expect(released.code).toBe(0);
    expect(released.out).toHaveLength(1);
    expect(released.out[0]).toMatch(/^Freed garden hold until 2026-11-21T20:20:00.000Z since 2026-11-21T20:00:00.000Z in \/main-tree \(designer pass\) \[id /);
    expect(kinds()).toEqual(["db", "db"]);
    expect(JSON.parse(readFileSync(path.join(dir, files().find((name) => name.startsWith("db-") && JSON.parse(readFileSync(path.join(dir, name), "utf8")).state === "wait") as string), "utf8")).pid).toBe(12);
    // Nothing left to free
    const none = await cli(["--release"], w);
    expect(none.out).toEqual(["No hold by hand to free."]);
    expect(none.code).toBe(0);
  });

  it("SL-32a: --release does not free the mark of a Garden cycle, and --release <id> frees any holder, also a db suite that hangs", async () => {
    const w = makeWorld();
    w.live(11, 90);
    const dbSuite = w.take("db", 11);
    const cycle = w.take("garden", 90);
    const noId = await cli(["--release"], w);
    expect(noId.out).toEqual(["No hold by hand to free."]);
    expect(files()).toHaveLength(2);
    const unknown = await cli(["--release", "no-such-id"], w);
    expect(unknown.code).toBe(1);
    expect(unknown.err[0]).toBe("no holder has the id no-such-id. Run the command with no option to see the ids.");
    const byId = await cli(["--release", dbSuite.id], w);
    expect(byId.code).toBe(0);
    expect(byId.out[0]).toContain("Freed db pid 11");
    expect(kinds()).toEqual(["garden"]);
    const cycleById = await cli(["--release", cycle.id], w);
    expect(cycleById.code).toBe(0);
    expect(files()).toEqual([]);
  });

  it("SL-33: --hold-garden waits while 2 db suites run, writes WAIT lines, and holds the mark from the moment it gets it", async () => {
    const w = makeWorld();
    w.live(11, 12);
    const a = w.take("db", 11);
    w.take("db", 12);
    let sleeps = 0;
    const result = await cli(["--hold-garden", "10"], w, {
      sleep: async (ms: number) => {
        w.advance(ms);
        sleeps += 1;
        if (sleeps === 13) a.release?.();
      },
    });
    expect(result.code).toBe(0);
    const waitLines = result.out.filter((line) => line.startsWith("WAIT "));
    // 13 looks of 5 s are 65 s: a line at 0 s and a line at 60 s
    expect(waitLines).toHaveLength(2);
    expect(waitLines[0]).toContain("2 db suites run. A Garden run waits until at most 1 is left. Holders: db pid 11");
    // The hold starts when it is taken, not when the command started
    expect(result.out.find((line) => line.startsWith("Garden mark held"))).toContain("until 2026-11-21T20:11:05.000Z");
  });

  it("SL-33a: --no-wait-for-slots holds the mark at once, also next to 2 db suites, and says what it overrode", async () => {
    const w = makeWorld();
    w.live(11, 12);
    w.take("db", 11);
    w.take("db", 12);
    const result = await cli(["--hold-garden", "10", "--no-wait-for-slots"], w, {
      sleep: async () => {
        throw new Error("it must not sleep");
      },
    });
    expect(result.code).toBe(0);
    expect(result.out.find((line) => line.startsWith("Taken at once (--no-wait-for-slots), although: 2 db suites run"))).toBeDefined();
    expect(kinds()).toEqual(["db", "db", "garden"]);
  });

  it("SL-33b: a folder that cannot be used is exit 1 with the reason, and a usage error is exit 2 with the usage", async () => {
    const file = path.join(tmp, "not-a-folder");
    writeFileSync(file, "x");
    const broken = await cli([], makeWorld(), { dir: file });
    expect(broken.code).toBe(1);
    expect(broken.err[0]).toMatch(/^Error: /);
    const usage = await cli(["--bogus"]);
    expect(usage.code).toBe(2);
    expect(usage.err[0]).toContain("unknown option --bogus");
    expect(usage.err[0]).toContain("Usage: node scripts/github/test-slots.mjs");
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out[0]).toContain("Usage: node scripts/github/test-slots.mjs");
  });

  it("SL-34: the real command in a real process: list, hold, list, release, with the folder from the environment", () => {
    const script = path.join(__dirname, "test-slots.mjs");
    const env = { NODE_ENV: "test" as const, PATH: process.env.PATH ?? "/usr/bin:/bin", [ENV_DIR]: dir };
    const run = (...argv: string[]) => spawnSync(process.execPath, [script, ...argv], { encoding: "utf8", env });
    const empty = run();
    expect(empty.status).toBe(0);
    expect(empty.stdout).toContain(`Test slots in ${dir}`);
    expect(empty.stdout).toContain("No holder.");
    const hold = run("--hold-garden", "5", "--label", "layout run");
    expect(hold.status).toBe(0);
    expect(hold.stdout).toContain("Garden mark held for 5 minutes");
    const listed = run();
    expect(listed.stdout).toContain("the Garden mark: held");
    expect(listed.stdout).toContain("(layout run)");
    const bad = run("--hold-garden", "0");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("--hold-garden takes a number of minutes");
    const release = run("--release");
    expect(release.status).toBe(0);
    expect(release.stdout).toContain("Freed garden hold until");
    expect(files()).toEqual([]);
    // Started through a link, it still runs (the entry point check follows links)
    const link = path.join(tmp, "link-to-test-slots.mjs");
    symlinkSync(script, link);
    expect(spawnSync(process.execPath, [link, "--help"], { encoding: "utf8", env }).stdout).toContain("Usage: node scripts/github/test-slots.mjs");
  });

  it("SL-36: releaseHolds with no folder frees nothing and does not throw", () => {
    expect(releaseHolds({ dir: path.join(tmp, "never-made") })).toEqual([]);
    expect(releaseHolds({ dir: path.join(tmp, "never-made"), id: "x" })).toEqual([]);
  });
});

describe("test-slots: the files", () => {
  it("SL-90: has no em dash and no en dash, and only ASCII characters", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    for (const name of ["test-slots.mjs", "test-slots.test.ts"]) {
      const text = readFileSync(path.join(__dirname, name), "utf8");
      expect(text, name).not.toMatch(dashes);
      expect(text, name).toMatch(/^[\x00-\x7F]*$/);
    }
  });
});
