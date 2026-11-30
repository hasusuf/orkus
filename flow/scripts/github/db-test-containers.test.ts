import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CONTAINER_PREFIX, DOCKER_TIMEOUT_MS, isRunContainer, isRunOf, PS_TIMEOUT_MS, realDocker, realRunAlive, removeRunContainers, removeRunContainersLate, vitestPidOf } from "./db-test-containers.mjs";
import { vitestLine } from "./run-db-gate.mjs";

/**
 * scripts/github/db-test-containers.mjs: the name rule of the db test containers and their removal.
 * Every docker call here goes to a fake: no test touches a real container or volume.
 */

describe("db test containers", () => {
  it("382-AC1-name: the name rule matches the containerName line of the db test setup of the project", () => {
    // The contract with the db test setup of the project: it names its container <prefix><pid>-<time>. The setup file is
    // app code, so the line is checked only where the file exists.
    const setupFile = path.resolve(__dirname, "../../lib/test-support/db-test/global-setup.ts");
    if (existsSync(setupFile)) expect(readFileSync(setupFile, "utf8")).toContain(`containerName = \`${CONTAINER_PREFIX}\${process.pid}-\${Date.now()}\``);
    expect(CONTAINER_PREFIX).toBe("orkus-db-tests-");
    expect(isRunContainer("orkus-db-tests-4242-1790000000000", 4242)).toBe(true);
    expect(isRunContainer(`${CONTAINER_PREFIX}${process.pid}-${Date.now()}`, process.pid)).toBe(true);
  });

  it("382-AC1-name: only the exact name of one pid matches", () => {
    for (const name of [
      "orkus-db-tests-42420-1",
      "orkus-db-tests-424-1",
      "orkus-db-tests-4242-",
      "orkus-db-tests-4242-1-extra",
      "orkus-db-tests-4242-abc",
      "xorkus-db-tests-4242-1",
      " orkus-db-tests-4242-1",
      "orkus-db-tests-4242-1\n",
      "",
    ]) {
      expect(isRunContainer(name, 4242), name).toBe(false);
    }
    expect(isRunContainer("orkus-db-tests-4242-1", Number.NaN)).toBe(false);
    expect(isRunContainer("orkus-db-tests-4242-1", 0)).toBe(false);
    expect(isRunContainer(undefined as never, 4242)).toBe(false);
  });

  it("382-AC1-pid: vitestPidOf reads the VITEST line that run-db-gate writes, and gives null without it", () => {
    expect(vitestPidOf(`RUN all db test files\nSLOT db x\n${vitestLine(4242)}\nSTART a.db.test.ts\n`)).toBe(4242);
    // The first line wins
    expect(vitestPidOf(`${vitestLine(11)}\n${vitestLine(22)}\n`)).toBe(11);
    expect(vitestPidOf("RUN all\nEXIT=1\n")).toBeNull();
    expect(vitestPidOf("")).toBeNull();
    // Only a line that starts with it
    expect(vitestPidOf(`output ${vitestLine(5)}\n`)).toBeNull();
  });

  it("382-AC1-remove: removeRunContainers lists with the name filter, keeps the exact names and removes them with -f -v", () => {
    const calls: string[][] = [];
    const docker = (args: string[]) => {
      calls.push(args);
      return args[0] === "ps" ? "orkus-db-tests-4242-1\norkus-db-tests-4242-2\norkus-db-tests-42420-3\norkus-db-tests-4242-1-x\n" : "";
    };
    expect(removeRunContainers(4242, docker)).toEqual({ removed: ["orkus-db-tests-4242-1", "orkus-db-tests-4242-2"], error: null });
    expect(calls).toEqual([
      ["ps", "-a", "--filter", "name=orkus-db-tests-4242-", "--format", "{{.Names}}"],
      ["rm", "-f", "-v", "orkus-db-tests-4242-1", "orkus-db-tests-4242-2"],
    ]);
  });

  it("382-AC1-remove: no exact name gives no rm call, and a bad pid gives an error and no docker call", () => {
    const calls: string[][] = [];
    const docker = (args: string[]) => (calls.push(args), "orkus-db-tests-42420-3\n");
    expect(removeRunContainers(4242, docker)).toEqual({ removed: [], error: null });
    expect(calls).toHaveLength(1);
    expect(removeRunContainers(Number.NaN, docker).error).toMatch(/not a pid/);
    expect(removeRunContainers(-1, docker).error).toMatch(/not a pid/);
    expect(calls).toHaveLength(1);
  });

  it("382-AC1-remove: a docker that throws never makes removeRunContainers throw", () => {
    const failing = () => {
      throw new Error("daemon down");
    };
    expect(removeRunContainers(4242, failing)).toEqual({ removed: [], error: "daemon down" });
    expect(
      removeRunContainers(4242, () => {
        throw "plain text";
      })
    ).toEqual({ removed: [], error: "plain text" });
    // The rm fails after a good listing
    const half = (args: string[]) => {
      if (args[0] === "rm") throw new Error("rm failed");
      return "orkus-db-tests-4242-1\n";
    };
    expect(removeRunContainers(4242, half)).toEqual({ removed: [], error: "rm failed" });
  });

  it("382-AC1-real: the real docker is a function (it is never called here), and the module has no dash and only ASCII", () => {
    expect(typeof realDocker).toBe("function");
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    for (const name of ["db-test-containers.mjs", "db-test-containers.test.ts"]) expect(readFileSync(path.join(__dirname, name), "utf8"), name).not.toMatch(dashes);
    expect(readFileSync(path.join(__dirname, "db-test-containers.mjs"), "utf8")).toMatch(/^[\x00-\x7F]*$/);
  });
});

describe("db-test-containers: the late round", () => {
  it("382-AC1j: the wait is bounded by maxWaitMs, a docker run that never ends does not hang the cleanup, and a bad pid makes no call", () => {
    const calls: string[][] = [];
    const docker = (args: string[]) => (calls.push(args), "");
    const sleeps: number[] = [];
    let clock = 0;
    const result = removeRunContainersLate(4242, { docker, runAlive: () => true, maxWaitMs: 1500, sleep: (ms: number) => ((clock += ms), void sleeps.push(ms)), now: () => clock });
    expect(result).toEqual({ removed: [], error: null });
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(1500);
    expect(calls.map((call) => call[0])).toEqual(["ps", "ps"]);
    const none: string[][] = [];
    expect(removeRunContainersLate(Number.NaN, { docker: (args: string[]) => (none.push(args), ""), runAlive: () => false }).error).toMatch(/not a pid/);
    expect(none).toHaveLength(0);
  });

  it("382-AC2g: realDocker passes the docker call timeout to its spawn", () => {
    expect(DOCKER_TIMEOUT_MS).toBe(60_000);
    const seen: unknown[][] = [];
    const out = realDocker(["ps"], ((...args: unknown[]) => (seen.push(args), "ok")) as never);
    expect(out).toBe("ok");
    expect(seen[0][0]).toBe("docker");
    expect(seen[0][1]).toEqual(["ps"]);
    expect(seen[0][2]).toMatchObject({ timeout: DOCKER_TIMEOUT_MS });
  });

  it("382-N1: isRunOf matches a real docker run line of the pid and nothing else", () => {
    const line = "docker run -d --rm --name orkus-db-tests-123-1790000000000 -p 0:5432 postgres:16";
    expect(isRunOf(line, 123)).toBe(true);
    expect(isRunOf(line, 1234)).toBe(false);
    expect(isRunOf(line.replace("-123-", "-1234-"), 123)).toBe(false);
    expect(isRunOf(line.replace("-123-", "-1234-"), 1234)).toBe(true);
    expect(isRunOf("docker ps -a --filter name=orkus-db-tests-123-", 123)).toBe(false);
    expect(isRunOf("docker rm -f -v orkus-db-tests-123-1790000000000", 123)).toBe(false);
    expect(isRunOf(line, Number.NaN)).toBe(false);
    expect(isRunOf(undefined as never, 123)).toBe(false);
  });

  it("382-N1: realRunAlive reads the ps lines through isRunOf, with the ps timeout, and never throws", () => {
    const seen: unknown[][] = [];
    const listing = ["/sbin/launchd", "docker run -d --rm --name orkus-db-tests-123-9 postgres", "docker run -d --rm --name orkus-db-tests-1234-9 postgres"].join("\n");
    const exec = ((...args: unknown[]) => (seen.push(args), listing)) as never;
    expect(realRunAlive(123, exec)).toBe(true);
    expect(realRunAlive(12, exec)).toBe(false);
    expect(seen[0][0]).toBe("ps");
    expect(seen[0][2]).toMatchObject({ timeout: PS_TIMEOUT_MS });
    expect(realRunAlive(123, (() => { throw new Error("boom"); }) as never)).toBe(false);
  });

  it("382-N2: a slow ps does not push the late wait past maxWaitMs plus one ps timeout", () => {
    let clock = 0;
    const psMs = PS_TIMEOUT_MS;
    const runAlive = () => ((clock += psMs), true);
    const sleep = (ms: number) => void (clock += ms);
    removeRunContainersLate(4242, { docker: () => "", runAlive, maxWaitMs: 15_000, sleep, now: () => clock });
    expect(clock).toBeLessThanOrEqual(15_000 + psMs + 500);
  });
});
