import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INIT_LIKE, check, cwdOf, cwdsOf, commsOf, lsofPath, defaultDeps, generatorKind, isGenerator, isService, main, parsePs } from "./orphan-check.mjs";

/**
 * The orphan check. The pure parts run on fake lists. OC-1 and OC-2 plant real orphans: `sh -c '<cmd> & echo $!'`
 * ends at once, and the child moves to pid 1. Every planted process ends by itself within 30 s (the loop checks the clock),
 * and afterAll kills each planted pid and waits until it is gone.
 */

const UID = 501;
const SELF = 9000;
const ps = (...rows: [number, number, number, string][]) => rows.map(([pid, ppid, uid, command]) => `${String(pid).padStart(6)} ${String(ppid).padStart(6)} ${String(uid).padStart(5)} 01:02:03 ${command}`).join("\n");

/** Fake dependencies: kill records the signals, and `survives` lists the pids that no signal stops. */
function fakeDeps(list: string, opts: { survives?: number[]; cwds?: Record<number, string>; comms?: Record<number, string> } = {}) {
  const dead = new Set<number>();
  const signals: [number, string][] = [];
  return {
    signals,
    deps: {
      list: () => list,
      uid: UID,
      selfPid: SELF,
      // The executable name, as commsOf gives it: here the basename of the first token of the fake command, or opts.comms
      commsOf: (pids: number[]) =>
        new Map(
          pids.map((pid) => {
            const line = list.split("\n").find((text) => Number(text.trim().split(/\s+/)[0]) === pid) ?? "";
            return [pid, opts.comms?.[pid] ?? path.basename(line.trim().split(/\s+/).slice(4)[0] ?? "")] as [number, string];
          }),
        ),
      cwdsOf: (pids: number[]) => new Map(pids.filter((pid) => opts.cwds?.[pid]).map((pid) => [pid, opts.cwds![pid]] as [number, string])),
      kill: (pid: number, signal: string | number) => {
        signals.push([pid, String(signal)]);
        if (!opts.survives?.includes(pid)) dead.add(pid);
      },
      alive: (pid: number) => !dead.has(pid),
      sleep: async () => {},
    },
  };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test: () => boolean, ms: number) {
  for (let waited = 0; !test() && waited < ms; waited += 100) await wait(100);
  return test();
}

describe("isGenerator, generatorKind, isService and parsePs", () => {
  it("OC-3: isGenerator is true for node -e with while(1), while(true), for(;;), yes, stress, stress-ng, sh -c while true and while :, and false for next dev, vitest, run-db-gate and a clockless normal script", () => {
    for (const command of [
      `node -e setTimeout(()=>process.exit(),60000);while(1);`,
      `/usr/local/bin/node -e const a=1;while(true){}`,
      `node --eval while (true) { x++ }`,
      `node -p for(;;){}`,
      `node -e for ( ; ; ) {}`,
      "yes",
      "/usr/bin/yes y",
      "stress --cpu 4",
      "/opt/homebrew/bin/stress-ng --cpu 2",
      `sh -c while true; do :; done`,
      `/bin/bash -c while : ; do x=1; done`,
    ])
      expect(isGenerator(command), command).toBe(true);
    for (const command of [
      "node /repo/node_modules/.bin/next dev",
      "next-server (v15.5.9)",
      "node /repo/node_modules/vitest/vitest.mjs run scripts/github",
      "node scripts/github/run-db-gate.mjs --log /tmp/x.log a.test.ts",
      "node scripts/build.mjs --while-true-flag",
      `node -e const end=Date.now()+5000;while(Date.now()<end){}`,
      "node server.js while(1)",
      "sleep 30",
      `/bin/bash -c while : ; do sleep 1; done`,
      `sh -c while true; do sleep 2; done`,
      `bash -c while true; do kubectl --context dev-cluster -n app-dev port-forward svc/app-web 3000:80; sleep 2; done`,
      `zsh -c while true; do ssh -N host; done`,
      `sh -c while read line; do echo $line; done`,
    ])
      expect(isGenerator(command), command).toBe(false);
  });

  it("OC-3: isService is true for kubectl port-forward, garden and docker, and false for other kubectl calls and node", () => {
    for (const command of ["kubectl --context dev-cluster port-forward -n ns svc/web 3000:80", "/opt/homebrew/bin/garden deploy", "docker run --rm postgres", "/Applications/Docker.app/Contents/MacOS/com.docker.backend run"])
      expect(isService(command), command).toBe(true);
    for (const command of ["kubectl --context dev-cluster get pods", "node garden.js", "sleep 30"]) expect(isService(command), command).toBe(false);
  });

  it("OC-5: generatorKind names the kind of each generator and is null for a normal process", () => {
    expect(generatorKind("node -e while(1);")).toBe("node busy loop");
    expect(generatorKind("bash -c while true; do :; done")).toBe("shell busy loop");
    expect(generatorKind("yes")).toBe("yes busy loop");
    expect(generatorKind("/usr/bin/stress-ng --cpu 4")).toBe("stress-ng load");
    expect(generatorKind("sleep 30")).toBeNull();
  });

  it("OC-3: the port forward keep-alive loop is never a generator and never stopped", async () => {
    const loop = "sh -c while true; do kubectl --context dev-cluster port-forward -n app-dev svc/app-web 3000:80; sleep 2; done";
    expect(isGenerator(loop)).toBe(false);
    const { deps, signals } = fakeDeps(ps([50, 1, UID, loop], [51, 1, UID, "yes"]));
    const result = await check([root0()], deps);
    expect(result.stopped.map((item) => item.pid)).toEqual([51]);
    expect(signals.map(([pid]) => pid)).toEqual([51]);
  });

  it("OC-5: parsePs reads pid, ppid, uid, age and the command with spaces", () => {
    expect(parsePs("  12     1   501 3-01:02:03 node -e while(1);\n\nbad line\n 7 3 0 05:06 /sbin/launchd")).toEqual([
      { pid: 12, ppid: 1, uid: 501, age: "3-01:02:03", command: "node -e while(1);" },
      { pid: 7, ppid: 3, uid: 0, age: "05:06", command: "/sbin/launchd" },
    ]);
  });
});

describe("check with a fake list", () => {
  const root = "/work/root";

  it("OC-4: stops no process with a live parent, no process of another uid, not the script itself, no parent of the script, no service, and lists no non-generator orphan outside every root", async () => {
    const gen = "node -e while(1);";
    const list = ps(
      [100, 1, UID, "/bin/bash"],
      [101, 100, UID, gen], // a live parent: not an orphan
      [102, 1, 0, gen], // another uid
      [8000, 1, UID, "sh -c while true; do :; done"], // an orphaned parent of the script: never stopped
      [SELF, 8000, UID, `node orphan-check.mjs --root ${root} ${gen}`], // the script itself
      [103, 1, UID, "kubectl --context dev-cluster port-forward svc/x 3000:80"],
      [104, 1, UID, "/opt/homebrew/bin/garden deploy"],
      [105, 1, UID, "docker run --rm postgres"],
      [106, 1, UID, "sleep 30"], // not a generator, cwd outside the root
      [107, 1, UID, gen], // a real generator, as the control
    );
    const { deps, signals } = fakeDeps(list, { cwds: { 106: "/elsewhere", 8000: root } });
    const result = await check([root], deps);
    expect(result.stopped.map((item) => item.pid)).toEqual([107]);
    expect(result.left).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(signals.map(([pid]) => pid)).toEqual([107]);
  });

  it("OC-4: a parent that is init-like (launchd, systemd, tini) makes an orphan, and the parent of another name does not", async () => {
    const gen = "yes";
    const list = ps([2, 1, 0, "/sbin/launchd"], [3, 2, UID, gen], [4, 1, UID, "tini -- run"], [5, 4, UID, gen], [6, 1, UID, "bash"], [7, 6, UID, gen]);
    const { deps } = fakeDeps(list);
    const result = await check([root0()], deps);
    expect(result.stopped.map((item) => item.pid).sort()).toEqual([3, 5]);
  });

  it("OC-1: a generator is stopped with SIGTERM, wherever its cwd is, and named in stopped with its program, kind and no argument", async () => {
    const { deps, signals } = fakeDeps(ps([20, 1, UID, "node -e while(1); token=abc"]), { cwds: { 20: "/anywhere" } });
    const result = await check([root0()], deps);
    expect(result.stopped).toEqual([{ pid: 20, ppid: 1, age: "01:02:03", cwd: "/anywhere", program: "node", kind: "node busy loop" }]);
    expect(signals).toEqual([[20, "SIGTERM"]]);
  });

  it("OC-5: a generator that survives SIGKILL goes to errors, and main exits 2 with one JSON line", async () => {
    const { deps, signals } = fakeDeps(ps([30, 1, UID, "yes"], [31, 1, UID, "yes"]), { survives: [30] });
    const lines: string[] = [];
    const code = await main(["--root", os.tmpdir()], deps as never, (text) => lines.push(text));
    expect(code).toBe(2);
    expect(lines).toHaveLength(1);
    const json = JSON.parse(lines[0]);
    expect(json.stopped).toEqual([{ pid: 31, ppid: 1, age: "01:02:03", cwd: "", program: "yes", kind: "yes busy loop" }]);
    expect(json.errors).toEqual(["pid 30 could not be stopped (yes busy loop)"]);
    expect(json.left).toEqual([]);
    expect(signals.filter(([pid]) => pid === 30).map(([, signal]) => signal)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("OC-5: main with no --root exits 1, prints no JSON and does not scan", async () => {
    const lines: string[] = [];
    const errs: string[] = [];
    const { deps, signals } = fakeDeps(ps([40, 1, UID, "yes"]));
    expect(await main([], deps as never, (text) => lines.push(text), (text) => errs.push(text))).toBe(1);
    expect(await main(["--bogus"], deps as never, (text) => lines.push(text), (text) => errs.push(text))).toBe(1);
    expect(lines).toEqual([]);
    expect(errs[0]).toContain("--root");
    expect(signals).toEqual([]);
  });

  it("OC-5: main prints left with the cwd and the program, and exits 0", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oc-main-"));
    try {
      const real = realpathSync(dir);
      const long = `sleep 30 ${"x".repeat(300)} password=hunter2`;
      const { deps } = fakeDeps(ps([50, 1, UID, long], [51, 1, UID, "sleep 31"]), { cwds: { 50: real, 51: "/somewhere/else" } });
      const lines: string[] = [];
      expect(await main(["--root", dir], deps as never, (text) => lines.push(text))).toBe(0);
      expect(lines).toHaveLength(1);
      const json = JSON.parse(lines[0]);
      expect(Object.keys(json)).toEqual(["stopped", "left", "errors"]);
      expect(json.left).toHaveLength(1);
      expect(json.left[0].pid).toBe(50);
      expect(json.left[0].cwd).toBe(real);
      expect(json.left[0]).toEqual({ pid: 50, ppid: 1, age: "01:02:03", cwd: real, program: "sleep" });
      expect(lines[0]).not.toContain("hunter2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("OC-5: the program is the executable name, not the first token of the command text, so a fake credential in that token is never printed", async () => {
    // A made-up URL with a password part, built from parts
    const fake = `https://user:${["pw0", "rd9"].join("")}@host.example/x`;
    const dir = mkdtempSync(path.join(os.tmpdir(), "oc-title-"));
    try {
      const real = realpathSync(dir);
      const list = ps([70, 1, UID, `${fake} 60`], [71, 1, UID, `${fake} 30`]);
      const { deps } = fakeDeps(list, { cwds: { 70: real, 71: real }, comms: { 70: "node", 71: "sleep" } });
      deps.kill = () => {};
      deps.alive = () => false;
      const lines: string[] = [];
      expect(await main(["--root", dir], deps as never, (text) => lines.push(text))).toBe(0);
      expect(lines[0]).not.toContain("pw0rd9");
      expect(lines[0]).not.toContain("user:");
      const json = JSON.parse(lines[0]);
      expect(json.left.map((item: { program: string }) => item.program)).toEqual(["node", "sleep"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("OC-5: a planted process with a secret in its arguments prints no part of it, in any form, and the output names the program and the kind", async () => {
    const secrets = ["hunter2", "dXNlcjpwdw", "abc123tok", "k3yval", "s3cretval"];
    const args = `--password hunter2 -H "Authorization: Basic dXNlcjpwdw==" {"Authorization":"abc123tok"} api_key=k3yval -H Authorization:s3cretval`;
    const dir = mkdtempSync(path.join(os.tmpdir(), "oc-secret-"));
    try {
      const real = realpathSync(dir);
      const list = ps([60, 1, UID, `node -e while(1); ${args}`], [61, 1, UID, `sleep 30 ${args}`], [62, 1, UID, `bash -c while true; do :; done ${args}`]);
      const { deps } = fakeDeps(list, { cwds: { 60: real, 61: real, 62: real } });
      deps.kill = () => {};
      deps.alive = () => false;
      const lines: string[] = [];
      expect(await main(["--root", dir], deps as never, (text) => lines.push(text))).toBe(0);
      const json = JSON.parse(lines[0]);
      for (const secret of secrets) expect(lines[0], secret).not.toContain(secret);
      expect(json.stopped.map((item: { program: string; kind: string }) => [item.program, item.kind])).toEqual([["node", "node busy loop"], ["bash", "shell busy loop"]]);
      expect(json.left.map((item: { program: string }) => item.program)).toEqual(["sleep"]);
      // The error text for a generator that survives names no argument either
      const survivor = fakeDeps(ps([63, 1, UID, `node -e while(1); ${args}`]), { survives: [63] });
      const errs: string[] = [];
      expect(await main(["--root", dir], survivor.deps as never, (text) => errs.push(text))).toBe(2);
      for (const secret of secrets) expect(errs[0], secret).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("OC-5: a ps failure is named in errors and exits 2", async () => {
    const lines: string[] = [];
    const { deps } = fakeDeps("");
    deps.list = () => {
      throw new Error("ps failed: no ps");
    };
    expect(await main(["--root", os.tmpdir()], deps as never, (text) => lines.push(text))).toBe(2);
    expect(JSON.parse(lines[0]).errors).toEqual(["ps failed: no ps"]);
  });
});

function root0() {
  return "/nowhere/root";
}

describe("check with planted processes", () => {
  const planted: number[] = [];
  let tmp = "";

  /** Starts `<cmd> &` in a shell that ends at once (the child has no pipe of the shell, or spawnSync would wait for it). The child moves to pid 1. Returns its pid, when ps shows it as an orphan. */
  async function plant(command: string, cwd: string) {
    const run = spawnSync("sh", ["-c", `${command} </dev/null >/dev/null 2>&1 & echo $!`], { cwd, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
    const pid = Number(run.stdout.trim());
    expect(Number.isInteger(pid) && pid > 1, run.stderr).toBe(true);
    planted.push(pid);
    const parentOf = () => Number(spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
    const initLike = () => {
      const parent = parentOf();
      if (parent === 1) return true;
      const name = path.basename(spawnSync("ps", ["-o", "comm=", "-p", String(parent)], { encoding: "utf8" }).stdout.trim()).replace(/^-/, "");
      return INIT_LIKE.has(name);
    };
    expect(await until(initLike, 5000), "the planted process is an orphan").toBe(true);
    return pid;
  }

  /** The real ps, cut to the planted pids: the test must not stop the processes of other runs. */
  const plantedOnly = () => {
    const rows = parsePs(defaultDeps().list()).filter((row) => planted.includes(row.pid));
    return rows.map((row) => `${row.pid} ${row.ppid} ${row.uid} ${row.age} ${row.command}`).join("\n");
  };
  const realDeps = () => ({ ...defaultDeps(), list: plantedOnly });

  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "oc-plant-")));
  });

  afterAll(async () => {
    for (const pid of planted) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ESRCH: it ended already
      }
    }
    for (const pid of planted) await until(() => !alive(pid), 5000);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("OC-1: a planted orphaned busy loop (it ends by the clock within 30 s) is stopped and named in stopped", async () => {
    const script = "const end = Date.now() + 25000; while (true) { if (Date.now() > end) process.exit(0); }";
    const pid = await plant(`node -e '${script}'`, tmp);
    expect(alive(pid)).toBe(true);
    const result = await check([tmp], realDeps());
    expect(result.errors).toEqual([]);
    expect(result.stopped.map((item) => item.pid)).toEqual([pid]);
    expect(result.stopped[0]).toMatchObject({ program: "node", kind: "node busy loop", cwd: tmp });
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  }, 40_000);

  it("OC-2: a planted orphaned non-generator (sleep 30) under the root is named in left and still runs after the check", async () => {
    const pid = await plant("sleep 30", tmp);
    expect(cwdOf(pid)).toBe(tmp);
    const result = await check([tmp], realDeps());
    expect(result.stopped).toEqual([]);
    expect(result.left).toEqual([expect.objectContaining({ pid, program: "sleep", cwd: tmp })]);
    expect(Object.keys(result.left[0]).sort()).toEqual(["age", "cwd", "pid", "ppid", "program"]);
    expect(alive(pid)).toBe(true);
    // A root that does not hold it lists nothing
    expect((await check([path.join(tmp, "other")], realDeps())).left).toEqual([]);
  }, 40_000);

  it("OC-5: a planted orphan that sets its own argv0 to a fake credential is listed by its executable name, with no part of the credential", async () => {
    const fake = `https://user:${["pw0", "rd9"].join("")}@host.example/x`;
    const pid = await plant(`bash -c 'exec -a ${fake} sleep 30'`, tmp);
    expect(await until(() => plantedOnly().includes("pw0rd9"), 3000), "the command text holds the fake credential").toBe(true);
    const result = await check([tmp], realDeps());
    expect(result.left.filter((item) => item.pid === pid)).toEqual([expect.objectContaining({ pid, program: "sleep" })]);
    expect(JSON.stringify(result)).not.toContain("pw0rd9");
  }, 40_000);
});

describe("OC-lsof: lsof by absolute path, strict mode", () => {
  const enoent = () => ({ error: new Error("spawn lsof ENOENT"), stdout: "", status: null });
  it("OC-lsof: darwin uses /usr/sbin/lsof, linux the bare name", () => {
    expect(lsofPath("darwin")).toBe("/usr/sbin/lsof");
    expect(lsofPath("linux")).toBe("lsof");
    const seen: string[] = [];
    cwdsOf([1], "darwin", { spawn: ((f: string) => (seen.push(f), enoent())) as never });
    commsOf([1], "darwin", ((f: string) => (seen.push(f), enoent())) as never);
    expect(seen).toEqual(["/usr/sbin/lsof", "/usr/sbin/lsof"]);
  });
  it("OC-lsof: not strict (ork-build), a lsof that cannot start gives the empty map as before", () => {
    expect(cwdsOf([1], "darwin", { spawn: enoent as never }).size).toBe(0);
  });
  it("OC-lsof: strict throws when lsof cannot start or prints nothing, and passes on real output", () => {
    expect(() => cwdsOf([1], "darwin", { spawn: enoent as never, strict: true })).toThrow(/cannot start/);
    expect(() => cwdsOf([1], "darwin", { spawn: (() => ({ stdout: "", status: 1 })) as never, strict: true })).toThrow(/printed nothing/);
    const ok = cwdsOf([7], "darwin", { spawn: (() => ({ stdout: "p7\nn/nonexistent-dir-x\n", status: 0 })) as never, strict: true });
    expect(ok.get(7)).toBe("/nonexistent-dir-x");
  });
});
