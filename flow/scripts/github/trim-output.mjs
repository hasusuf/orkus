#!/usr/bin/env node
// Trims the output of a long command: the full output goes to a log file, and only the part that matters is printed,
// so that a test run, a build or a lint run costs a few dozen lines of context, not thousands.
//
// Usage: node scripts/github/trim-output.mjs [--log <file>] -- <command> [args...]    run the command (the exit code is the command's)
//        <command> > out.txt 2>&1; node scripts/github/trim-output.mjs --exit-code $? [--log <file>] < out.txt   read stdin
// The `-- <command>` form is the way to use it: the command writes straight to the log file, so no output is held in memory and the exit code
// is the command's own. A pipe (`cmd | trim-output`) loses the exit code of cmd, so stdin mode REFUSES to run without `--exit-code <n>`
// (exit 2): it cannot guess, and an empty output or a crash text must never read as a pass.
// Run with NODE_OPTIONS unset. The log goes to the --log path, else to $TRIM_LOG_DIR, else to <tmp folder>/orkus-trim/.
//
// It prints, in this order:
//   1. the log path and the exit code (always), and the signal when the command was killed (for example "signal: SIGKILL"),
//   2. the summary lines: vitest "Test Files" and "Tests", Playwright "N passed", "N failed", "N flaky", "N skipped", "N did not run",
//      the tsc total ("Found N errors" or the count of "error TS" lines) and the eslint total ("N problems"),
//   3. each failure with its first lines (at most 8 lines for each, at most 10 failures, then "and N more failures"),
//   4. the last 40 lines.
// An output of 40 lines or fewer is printed once, whole. The log is read line by line, so only the summary, the first failures and the last 40
// lines are in memory, however long the output is. It never turns a failure into a pass: with a command it exits with the command's code
// (1 when the command was stopped by a signal, 127 when it cannot start); with stdin it exits with --exit-code.

import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, realpathSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_FAILURES = 10;
export const MAX_FAILURE_LINES = 8;
export const TAIL_LINES = 40;
const MAX_SUMMARY_LINES = 40;
const CHUNK = 1024 * 1024;
export const USAGE = [
  "Usage: node scripts/github/trim-output.mjs [--log <file>] -- <command> [args...]",
  "       <command> > out.txt 2>&1; node scripts/github/trim-output.mjs --exit-code $? [--log <file>] < out.txt",
].join("\n");

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (text) => text.replace(ANSI, "");

const SUMMARY = [
  /^\s*Test Files\s/,
  /^\s*Tests\s+\d/,
  /^\s*Duration\s/,
  /^\s*\d+\s+(passed|failed|flaky|skipped|did not run|interrupted)\b/,
  /\bFound \d+ errors?\b/,
  /^[\u2716x]\s*\d+ problems?\b/i,
  /^\s*\d+ errors?, \d+ warnings?\b/,
];
/** The start of a failure: a vitest FAIL line, a Playwright "  1) file > name" line, a tsc error, an eslint error line. */
const FAILURE_START = [/^\s*FAIL\s/, /^\s+\d+\)\s.+(\u203a|\.spec\.|\.test\.)/, /\berror TS\d+:/, /^\s+\d+:\d+\s+error\s/];
const isFailureStart = (line) => FAILURE_START.some((pattern) => pattern.test(line));
const isOneLineFailure = (line) => /\berror TS\d+:/.test(line) || /^\s+\d+:\d+\s+error\s/.test(line);

/** Reads an output line by line and keeps only what is printed: the summary lines, the first failures and the last lines. */
export class Trimmer {
  constructor() {
    this.total = 0;
    this.blank = 0;
    this.tail = [];
    this.summary = [];
    this.blocks = [];
    this.failureCount = 0;
    this.seen = new Set();
    this.open = null;
  }

  /** One line of the output (without its line break). Trailing empty lines are not counted, as in the old whole text reader. */
  push(raw) {
    const line = stripAnsi(raw);
    if (line === "") {
      this.blank += 1;
      return;
    }
    for (; this.blank > 0; this.blank -= 1) this.take("");
    this.take(line);
  }

  take(line) {
    this.total += 1;
    this.tail.push(line);
    if (this.tail.length > TAIL_LINES) this.tail.shift();
    if (this.summary.length < MAX_SUMMARY_LINES && SUMMARY.some((pattern) => pattern.test(line))) this.summary.push(line.trim());
    if (this.open) {
      if (this.open.length < MAX_FAILURE_LINES && !isFailureStart(line)) {
        this.open.push(line);
        return;
      }
      this.open = null;
    }
    if (!isFailureStart(line)) return;
    // A vitest FAIL line is printed twice (the list and the detail): the same first line is one failure
    const key = line.trim();
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.failureCount += 1;
    const block = [line];
    if (this.blocks.length < MAX_FAILURES) this.blocks.push(block);
    this.open = isOneLineFailure(line) ? null : block;
  }

  /** The printed part: { lines, failed, failures, summary }. */
  finish() {
    const failed = this.failureCount > 0 || this.summary.some((line) => /\b[1-9]\d* (failed|errors?)\b/.test(line) || /\bFound [1-9]\d* errors?\b/.test(line));
    const base = { failed, failures: this.failureCount, summary: this.summary };
    // A short output is printed once, whole: the summary and the failures are in it already
    if (this.total <= TAIL_LINES) return { ...base, lines: [`all ${this.total} lines:`, ...this.tail.map((line) => `  ${line}`)] };
    const lines = [];
    if (this.summary.length > 0) lines.push("summary:", ...this.summary.map((line) => `  ${line}`));
    if (this.failureCount > 0) {
      lines.push(`failures (${this.failureCount}):`);
      for (const block of this.blocks) lines.push(...block.map((line) => `  ${line.trimEnd()}`));
      if (this.failureCount > MAX_FAILURES) lines.push(`  and ${this.failureCount - MAX_FAILURES} more failures (see the log)`);
    }
    lines.push(`last ${TAIL_LINES} of ${this.total} lines:`, ...this.tail.map((line) => `  ${line}`));
    return { ...base, lines };
  }
}

/** Trims the text of an output (a short output or a test). Returns { lines, failed, failures, summary }. */
export function trim(text) {
  const trimmer = new Trimmer();
  for (const line of text.split(/\r?\n/)) trimmer.push(line);
  return trimmer.finish();
}

/** Reads a file in chunks and gives each line to the trimmer: the file is never held whole in memory. */
export function scanFile(file, trimmer) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(CHUNK);
    let carry = "";
    for (;;) {
      const read = readSync(fd, buffer, 0, CHUNK, null);
      if (read === 0) break;
      const parts = (carry + buffer.toString("utf8", 0, read)).split(/\r?\n/);
      carry = parts.pop();
      for (const line of parts) trimmer.push(line);
    }
    if (carry !== "") trimmer.push(carry);
  } finally {
    closeSync(fd);
  }
}

/** Parses the command line: { log, exitCode, command } or { error }. */
export function parseArgs(argv) {
  const options = { log: null, exitCode: null, command: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      options.command = argv.slice(i + 1);
      if (options.command.length === 0) return { error: "give the command after --" };
      break;
    }
    if (arg === "--log") {
      options.log = argv[(i += 1)];
      if (!options.log) return { error: "--log needs a path" };
    } else if (arg === "--exit-code") {
      const value = argv[(i += 1)];
      if (!/^\d+$/.test(value ?? "")) return { error: "--exit-code needs a whole number" };
      options.exitCode = Number(value);
    } else return { error: `unknown option ${arg}` };
  }
  if (options.command !== null && options.exitCode !== null) return { error: "--exit-code goes with stdin, not with a command" };
  if (options.command === null && options.exitCode === null) return { error: "stdin mode needs --exit-code <n>: a pipe loses the exit code of the command, and the script will not guess it. Use -- <command>, or run the command into a file and give $?" };
  return options;
}

function defaultLogPath() {
  const dir = process.env.TRIM_LOG_DIR || path.join(tmpdir(), "orkus-trim");
  return path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}.log`);
}

/** Copies stdin into the open log file chunk by chunk. */
function copyStdin(logFd) {
  const buffer = Buffer.alloc(CHUNK);
  for (;;) {
    let read;
    try {
      read = readSync(0, buffer, 0, CHUNK, null);
    } catch (error) {
      if (error && error.code === "EAGAIN") continue;
      if (error && error.code === "EOF") break;
      throw error;
    }
    if (read === 0) break;
    writeSync(logFd, buffer, 0, read);
  }
}

/**
 * Does the work. `deps` is for tests: { readStdin, run, log, error }. A test that gives `run` or `readStdin` gets the text path (the text is written to the log).
 * Returns the exit code.
 */
export function main(argv, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const error = deps.error ?? ((line) => console.error(line));
  const options = parseArgs(argv);
  if (options.error) {
    error(`${options.error}\n${USAGE}`);
    return 2;
  }
  const logPath = path.resolve(options.log ?? defaultLogPath());
  const trimmer = new Trimmer();
  let code;
  let signal = null;
  let logged = true;
  let fd = null;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    fd = openSync(logPath, "w");
  } catch (caught) {
    logged = false;
    error(`cannot write the log ${logPath}: ${caught instanceof Error ? caught.message : String(caught)}`);
  }
  let text = null;
  if (options.command) {
    const [file, ...args] = options.command;
    if (deps.run || fd === null) {
      // The text path: a test, or no log file. The output is held in memory, up to a limit.
      const result = (deps.run ?? spawnSync)(file, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      if (result.error) {
        text = `cannot run ${file}: ${result.error.code === "ENOBUFS" ? "the output is too large for memory and no log file could be opened" : result.error.message}\n`;
        code = 127;
      } else {
        text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
        code = typeof result.status === "number" ? result.status : 1;
        signal = result.signal ?? null;
      }
    } else {
      // The command writes straight to the log file: stdout and stderr share one file, in order, and nothing is held in memory
      const result = spawnSync(file, args, { stdio: ["ignore", fd, fd] });
      if (result.error) {
        writeSync(fd, `cannot run ${file}: ${result.error.message}\n`);
        code = 127;
      } else {
        code = typeof result.status === "number" ? result.status : 1;
        signal = result.signal ?? null;
      }
    }
  } else {
    code = options.exitCode;
    if (deps.readStdin || fd === null) text = (deps.readStdin ?? (() => ""))();
    else copyStdin(fd);
  }
  if (fd !== null) {
    if (text !== null) writeSync(fd, text);
    closeSync(fd);
    scanFile(logPath, trimmer);
  } else if (text !== null) {
    for (const line of text.split(/\r?\n/)) trimmer.push(line);
  }
  const trimmed = trimmer.finish();
  log(logged ? `log: ${logPath}` : "log: not written");
  log(`exit: ${code}`);
  if (signal) log(`signal: ${signal} (the command was killed, so the exit code is ${code})`);
  if (!options.command && code === 0 && trimmed.failed) log("warning: the output shows a failure, but the exit code you gave is 0");
  for (const line of trimmed.lines) log(line);
  return code;
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exitCode = main(process.argv.slice(2));
