#!/usr/bin/env node
// conflict-markers: refuses text that holds a git conflict marker. A marker is a line that starts with seven "<" and a
// space (or ends there), or with seven ">" and a space (or ends there). Each such line is flagged, also one alone: an engineer
// who half resolves a conflict leaves one. A line of seven "=" alone is not flagged: Markdown uses it as an underline.
//
// Usage: node scripts/github/conflict-markers.mjs --staged          the staged files (pre-commit hook)
//        node scripts/github/conflict-markers.mjs <file> [<file>]   files on disk
// Exit 0: clean. Exit 1: one or more files hold a conflict (path and line numbers on stderr). Exit 2: a bad call or a git error.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const OPEN = /^<{7}(?: |$)/;
const CLOSE = /^>{7}(?: |$)/;

/**
 * The conflicts in a text as [{ start, end }] (1 based line numbers). A pair of an opening and a closing marker line is one entry
 * (start < end). A marker line with no partner (a half resolved conflict) is an entry with start = end. Binary text (a NUL byte)
 * has none. A line of seven "=" alone is never flagged: Markdown uses it as an underline.
 */
export function findConflicts(text) {
  if (text.includes("\0")) return [];
  const found = [];
  let start = 0;
  text.split("\n").forEach((line, i) => {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (OPEN.test(clean)) {
      if (start) found.push({ start, end: start });
      start = i + 1;
    } else if (CLOSE.test(clean)) {
      found.push({ start: start || i + 1, end: i + 1 });
      start = 0;
    }
  });
  if (start) found.push({ start, end: start });
  return found;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** Checks the staged version of every added, copied or modified file. Returns [{ file, conflicts }] for the files that hold one. */
export function checkStaged() {
  const files = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]).split("\0").filter(Boolean);
  const bad = [];
  for (const file of files) {
    const conflicts = findConflicts(git(["show", `:${file}`]));
    if (conflicts.length) bad.push({ file, conflicts });
  }
  return bad;
}

export function main(argv) {
  try {
    let bad;
    if (argv.length === 1 && argv[0] === "--staged") bad = checkStaged();
    else if (argv.length > 0 && !argv.some((a) => a.startsWith("-"))) {
      bad = argv.map((file) => ({ file, conflicts: findConflicts(readFileSync(file, "utf8")) })).filter((b) => b.conflicts.length);
    } else {
      console.error("Usage: node scripts/github/conflict-markers.mjs --staged | <file> [<file>]");
      return 2;
    }
    for (const { file, conflicts } of bad) {
      console.error(`conflict-markers: ${file} holds a merge conflict marker at line ${conflicts.map((c) => (c.start === c.end ? `${c.start}` : `${c.start}-${c.end}`)).join(", ")}`);
    }
    return bad.length ? 1 : 0;
  } catch (error) {
    console.error(`conflict-markers: ${String(error?.message || error).split("\n")[0]}`);
    return 2;
  }
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return false;
  }
})();
if (isMain) process.exitCode = main(process.argv.slice(2));
