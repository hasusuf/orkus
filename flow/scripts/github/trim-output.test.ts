import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_FAILURES, MAX_FAILURE_LINES, TAIL_LINES, main, parseArgs, trim } from "./trim-output.mjs";

/**
 * scripts/github/trim-output.mjs: the full output goes to a log, a short part is printed, and the exit code is never turned
 * into a pass. The samples are shaped like real vitest and Playwright output.
 */
const tmp = mkdtempSync(path.join(tmpdir(), "trim-output-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const vitestGreen = (files = 33, tests = 1779) =>
  [
    ...Array.from({ length: 60 }, (_, i) => ` ✓ scripts/github/file-${i}.test.ts (${i + 3} tests) ${i}ms`),
    "",
    ` Test Files  ${files} passed (${files})`,
    `      Tests  ${tests} passed (${tests})`,
    "   Start at  21:48:08",
    "   Duration  134s (transform 57%, import 22%, tests 11%, worker 9%)",
  ].join("\n");

const failBlock = (n: number) =>
  [
    ` FAIL  scripts/github/file-${n}.test.ts > the suite > case ${n}`,
    "AssertionError: expected 1 to be 2 // Object.is equality",
    "",
    "- Expected",
    "+ Received",
    "",
    "- 2",
    "+ 1",
    "",
    `  ❯ scripts/github/file-${n}.test.ts:${n + 10}:20`,
    "    10| it('x', () => {",
    "    11|   expect(1).toBe(2);",
    "      |             ^",
    "    12| });",
    "",
  ].join("\n");

const vitestFailing = (count: number) =>
  [...Array.from({ length: 30 }, (_, i) => ` ✓ scripts/github/ok-${i}.test.ts (3 tests) 4ms`), "", `⎯⎯⎯⎯⎯⎯ Failed Tests ${count} ⎯⎯⎯⎯⎯⎯⎯`, ...Array.from({ length: count }, (_, i) => failBlock(i + 1)), ` Test Files  ${count} failed | 3 passed (${count + 3})`, `      Tests  ${count} failed | 100 passed (${count + 100})`, "   Duration  9s"].join("\n");

const playwright = [
  "Running 120 tests using 4 workers",
  ...Array.from({ length: 50 }, (_, i) => `  ok ${i + 1} [chromium] › e2e/a.spec.ts:${i + 3}:1 › case ${i} (1.0s)`),
  "",
  "  1) [chromium] › e2e/billing.spec.ts:44:5 › AU-1 invoice total ─────────────",
  "",
  "    Error: expect(received).toBe(expected)",
  "      Expected: 100",
  "      Received: 99",
  "      at /work/e2e/billing.spec.ts:50:12",
  "      at /work/e2e/helpers.ts:9:3",
  "",
  "  1 failed",
  "    [chromium] › e2e/billing.spec.ts:44:5 › AU-1 invoice total",
  "  2 flaky",
  "  1 did not run",
  "  115 passed (3.2m)",
].join("\n");

describe("trim: the printed part", () => {
  it("TO-1 a green vitest run: the summary, the last 40 lines, no failure block", () => {
    const out = trim(vitestGreen());
    expect(out.failed).toBe(false);
    expect(out.failures).toBe(0);
    expect(out.lines).toContain("summary:");
    expect(out.lines).toContain("  Test Files  33 passed (33)");
    expect(out.lines).toContain("  Tests  1779 passed (1779)");
    expect(out.lines.some((l) => l.startsWith("failures"))).toBe(false);
    expect(out.lines.find((l) => l.startsWith("last "))).toBe(`last ${TAIL_LINES} of 65 lines:`);
    expect(out.lines.length).toBeLessThan(60);
  });

  it("TO-2 a run with failures: each failure with its first 8 lines at most, the summary, and a failed state", () => {
    const out = trim(vitestFailing(3));
    expect(out.failed).toBe(true);
    expect(out.failures).toBe(3);
    const text = out.lines.join("\n");
    expect(text).toContain("failures (3):");
    for (const n of [1, 2, 3]) expect(text).toContain(` FAIL  scripts/github/file-${n}.test.ts > the suite > case ${n}`);
    expect(text).toContain("AssertionError: expected 1 to be 2");
    // 8 lines for a failure: the FAIL line and 7 more, so the 9th line of a block (the frame) is not in the failure block
    const block = out.lines.slice(out.lines.indexOf("failures (3):") + 1, out.lines.indexOf("failures (3):") + 1 + MAX_FAILURE_LINES);
    expect(block).toHaveLength(MAX_FAILURE_LINES);
    expect(block[0]).toContain("file-1.test.ts");
    expect(out.summary).toEqual(expect.arrayContaining(["Test Files  3 failed | 3 passed (6)", "Tests  3 failed | 100 passed (103)"]));
  });

  it("TO-3 more than 10 failures: the first 10 and 'and N more failures'", () => {
    const out = trim(vitestFailing(14));
    expect(out.failures).toBe(14);
    const text = out.lines.join("\n");
    expect(text).toContain("failures (14):");
    expect(text).toContain("case 10");
    expect(text).not.toContain("> the suite > case 11\n");
    expect(out.lines).toContain(`  and ${14 - MAX_FAILURES} more failures (see the log)`);
    const section = out.lines.slice(out.lines.indexOf("failures (14):"), out.lines.indexOf(`  and ${14 - MAX_FAILURES} more failures (see the log)`));
    expect(section.filter((l) => /^ {2} FAIL /.test(l)).length).toBe(MAX_FAILURES);
  });

  it("TO-3b a short output is printed once and whole, with no second copy of the summary or the failures", () => {
    const short = " FAIL  a.test.ts > c\nAssertionError: x\n Test Files  1 failed (1)\n      Tests  1 failed (1)";
    const out = trim(short);
    expect(out.failed).toBe(true);
    expect(out.failures).toBe(1);
    expect(out.lines).toEqual(["all 4 lines:", ...short.split("\n").map((l) => `  ${l}`)]);
    expect(trim("a\nb").lines).toEqual(["all 2 lines:", "  a", "  b"]);
  });

  it("TO-4 an empty output: nothing to print but the tail line, and no failure", () => {
    const out = trim("");
    expect(out.failed).toBe(false);
    expect(out.lines).toEqual(["all 0 lines:"]);
    expect(trim("\n\n").lines).toEqual(["all 0 lines:"]);
  });

  it("TO-5 Playwright: passed, failed, flaky and did not run are in the summary, and the failure shows its first lines", () => {
    const out = trim(playwright);
    expect(out.failed).toBe(true);
    expect(out.summary).toEqual(expect.arrayContaining(["1 failed", "2 flaky", "1 did not run", "115 passed (3.2m)"]));
    const text = out.lines.join("\n");
    expect(text).toContain("failures (1):");
    expect(text).toContain("e2e/billing.spec.ts:44:5 › AU-1 invoice total");
    expect(text).toContain("Expected: 100");
    expect(text).toContain("at /work/e2e/billing.spec.ts:50:12");
  });

  it("TO-6 tsc and eslint: one line for each tsc error, and the totals", () => {
    const tsc = trim("a.ts(1,2): error TS2322: Type 'a' is not assignable.\nb.ts(3,4): error TS2339: Property 'x' does not exist.\nFound 2 errors in 2 files.");
    expect(tsc.failed).toBe(true);
    expect(tsc.failures).toBe(2);
    expect(tsc.summary).toContain("Found 2 errors in 2 files.");
    const eslint = trim("/work/a.ts\n  4:7  error  'x' is defined but never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)");
    expect(eslint.failed).toBe(true);
    expect(eslint.summary).toContain("✖ 1 problem (1 error, 0 warnings)");
    expect(trim("✖ 2 problems (0 errors, 2 warnings)").failed).toBe(false);
  });

  it("TO-7 colour codes are removed before reading", () => {
    const out = trim("\u001b[32m ✓\u001b[39m ok\n\u001b[1m Tests \u001b[22m 3 passed (3)");
    expect(out.lines.join("\n")).not.toContain("\u001b");
    expect(out.summary[0]).toMatch(/^Tests\s+3 passed \(3\)$/);
  });
});

describe("trim-output main", () => {
  const run = (argv: string[], deps: Record<string, unknown> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(argv, { log: (l: string) => out.push(l), error: (l: string) => err.push(l), ...deps });
    return { code, out, err };
  };

  it("TO-10 with a command: the full output is in the log, the printed part has the log path and the exit code, and the exit code is the command's", () => {
    const logFile = path.join(tmp, "a.log");
    const script = "for (let i=0;i<500;i++) console.log('line '+i); console.error(' FAIL  x.test.ts > c'); process.exit(3)";
    const r = run(["--log", logFile, "--", process.execPath, "-e", script]);
    expect(r.code).toBe(3);
    expect(r.out[0]).toBe(`log: ${logFile}`);
    expect(r.out[1]).toBe("exit: 3");
    expect(r.out.length).toBeLessThan(70);
    const full = readFileSync(logFile, "utf8");
    expect(full.split("\n").length).toBeGreaterThan(500);
    expect(full).toContain("line 499");
    expect(r.out.join("\n")).toContain("failures (1):");
  });

  it("TO-11 a command that passes exits 0, a command that cannot start exits 127, a command stopped by a signal exits 1", () => {
    expect(run(["--log", path.join(tmp, "b.log"), "--", process.execPath, "-e", "console.log('ok')"]).code).toBe(0);
    const missing = run(["--log", path.join(tmp, "c.log"), "--", "/nonexistent/command-x"]);
    expect(missing.code).toBe(127);
    expect(missing.out.join("\n")).toContain("exit: 127");
    expect(run(["--log", path.join(tmp, "d.log"), "--", "x"], { run: () => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" }) }).code).toBe(1);
  });

  it("TO-12 it never turns a failure into a pass: the exit code of the command wins even when the output looks green", () => {
    const green = "Test Files  1 passed (1)\nTests  2 passed (2)\n";
    const r = run(["--log", path.join(tmp, "e.log"), "--", "x"], { run: () => ({ status: 1, stdout: green, stderr: "" }) });
    expect(r.code).toBe(1);
    expect(r.out[1]).toBe("exit: 1");
    // With stdin the exit code must be given: the script does not guess it
    const guess = run(["--log", path.join(tmp, "f.log")], { readStdin: () => vitestFailing(2) });
    expect(guess.code).toBe(2);
    expect(guess.out).toEqual([]);
    expect(guess.err.join("\n")).toContain("stdin mode needs --exit-code <n>");
    // The given code is the exit code, whatever the text looks like
    expect(run(["--log", path.join(tmp, "g.log"), "--exit-code", "4"], { readStdin: () => green }).code).toBe(4);
    expect(run(["--log", path.join(tmp, "h.log"), "--exit-code", "0"], { readStdin: () => green }).code).toBe(0);
    expect(run(["--log", path.join(tmp, "i.log"), "--exit-code", "1"], { readStdin: () => green }).code).toBe(1);
    // A crash text and an empty output with a failing code stay failures
    expect(run(["--log", path.join(tmp, "k.log"), "--exit-code", "139"], { readStdin: () => "Segmentation fault\nnpm ERR! code 1\n" }).code).toBe(139);
    expect(run(["--log", path.join(tmp, "l.log"), "--exit-code", "1"], { readStdin: () => "" }).code).toBe(1);
    // A code of 0 with a failure in the text is said, not hidden
    const warn = run(["--log", path.join(tmp, "m.log"), "--exit-code", "0"], { readStdin: () => vitestFailing(2) });
    expect(warn.code).toBe(0);
    expect(warn.out.join("\n")).toContain("warning: the output shows a failure, but the exit code you gave is 0");
  });

  it("TO-13 a log that cannot be written is said, and the exit code of the command still counts", () => {
    const blocked = path.join(tmp, "a.log", "inside.log");
    const r = run(["--log", blocked, "--", "x"], { run: () => ({ status: 2, stdout: "oops", stderr: "" }) });
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("cannot write the log");
    expect(r.out[0]).toBe("log: not written");
    expect(r.out.join("\n")).toContain("oops");
  });

  it("TO-14 an empty output with a command still prints the path and the exit code", () => {
    const r = run(["--log", path.join(tmp, "j.log"), "--", process.execPath, "-e", ""]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([`log: ${path.join(tmp, "j.log")}`, "exit: 0", "all 0 lines:"]);
    expect(readFileSync(path.join(tmp, "j.log"), "utf8")).toBe("");
  });

  it("TO-15 the command line: errors are exit 2, the default log goes under TRIM_LOG_DIR, and the real script runs", () => {
    for (const argv of [["--bogus"], ["--log"], ["--exit-code", "x"], ["--"], ["--exit-code", "1", "--", "x"], [], ["--log", "/tmp/x.log"]]) {
      expect(parseArgs(argv), argv.join(" ")).toHaveProperty("error");
      expect(run(argv).code).toBe(2);
    }
    const dir = path.join(tmp, "default");
    const result = spawnSync(process.execPath, [path.resolve(__dirname, "trim-output.mjs"), "--", process.execPath, "-e", "console.log('hello'); process.exit(5)"], { encoding: "utf8", env: { ...process.env, TRIM_LOG_DIR: dir, NODE_OPTIONS: "" } });
    expect(result.status).toBe(5);
    const logLine = result.stdout.split("\n")[0];
    expect(logLine.startsWith(`log: ${dir}`)).toBe(true);
    expect(existsSync(logLine.slice(5))).toBe(true);
    expect(result.stdout).toContain("exit: 5");
  });

  it("TO-17 the real script reads stdin only with --exit-code: an empty pipe or a crash text without it is exit 2, and with it the code is that code", () => {
    const script = path.resolve(__dirname, "trim-output.mjs");
    const call = (args: string[], input: string) => spawnSync(process.execPath, [script, "--log", path.join(tmp, "stdin.log"), ...args], { encoding: "utf8", input, env: { ...process.env, NODE_OPTIONS: "" } });
    expect(call([], "").status).toBe(2);
    expect(call([], "Segmentation fault\nnpm ERR! code 1\n").status).toBe(2);
    const given = call(["--exit-code", "1"], "Segmentation fault\n");
    expect(given.status).toBe(1);
    expect(given.stdout).toContain("exit: 1");
    expect(readFileSync(path.join(tmp, "stdin.log"), "utf8")).toBe("Segmentation fault\n");
    expect(call(["--exit-code", "0"], "Tests  1 passed (1)\n").status).toBe(0);
  });

  it("TO-18 a long output goes straight to the log file and only the tail is kept: 200000 lines, the printed part is short, the log is whole", () => {
    const logFile = path.join(tmp, "long.log");
    const script = "const lines=[];for(let i=0;i<200000;i++){lines.push('row '+i);if(lines.length===5000){console.log(lines.join('\\n'));lines.length=0}} console.log(lines.join('\\n')); console.error(' FAIL  z.test.ts > c')";
    const r = run(["--log", logFile, "--", process.execPath, "-e", script]);
    expect(r.code).toBe(0);
    expect(r.out.length).toBeLessThan(70);
    expect(r.out.join("\n")).toMatch(/last 40 of 20000[0-9] lines:/);
        expect(r.out.join("\n")).toContain("failures (1):");
    const full = readFileSync(logFile, "utf8");
    expect(full.startsWith("row 0\n")).toBe(true);
    expect(full.split("\n").length).toBeGreaterThan(200000);
  });

  it("TO-19 a killed command names its signal, exits 1, and keeps what it wrote", () => {
    const logFile = path.join(tmp, "killed.log");
    const r = run(["--log", logFile, "--", process.execPath, "-e", "console.log('before'); process.kill(process.pid, 'SIGKILL')"]);
    expect(r.code).toBe(1);
    expect(r.out[1]).toBe("exit: 1");
    expect(r.out[2]).toContain("signal: SIGKILL");
    expect(readFileSync(logFile, "utf8")).toContain("before");
    // With the injected runner too
    const fake = run(["--log", path.join(tmp, "k2.log"), "--", "x"], { run: () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "" }) });
    expect(fake.code).toBe(1);
    expect(fake.out[2]).toContain("signal: SIGTERM");
  });

  it("TO-16 the file has no em dash and no en dash", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    expect(readFileSync(path.resolve(__dirname, "trim-output.mjs"), "utf8")).not.toMatch(dashes);
  });
});
