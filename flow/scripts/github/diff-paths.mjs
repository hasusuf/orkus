#!/usr/bin/env node
// diff-paths: the repo-relative paths that a commit range touches, as one JSON line. ork-build maps them to
// the critical path classes of the product (money, auth, email, schema, flow). The classes are matched in the workflow,
// not here.
//
// Usage: node scripts/github/diff-paths.mjs <from>...<to>   (two dots are accepted too)
//
// Output, one JSON line on stdout:
//   exit 0: {"range":"<range>","head":"<sha of HEAD>","count":2,"hash":"<hash>","files":["a","b"]}   unique and sorted; an empty diff gives []
//           head is git rev-parse HEAD at the time of the read: the light fix round compares it with the head of the gates.
//           count is the length of files and hash is listHash(files). The caller recomputes both from the files it got, so a
//           list that was cut or changed on the way (a node copies it by hand) fails the check .
//   exit 2: {"error":"<short text>"}                a bad argument, an unknown ref or a git error
// --help or -h prints the usage and exits 0. A rename lists both the old and the new path (--no-renames).

import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseRange } from "./db-tests-by-impact.mjs";

export const USAGE = "Usage: node scripts/github/diff-paths.mjs <from>...<to>";

/** The options of a command line: { range }, or { help: true }, or null for a usage error. */
export function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  const range = argv.length === 1 ? parseRange(argv[0]) : null;
  return range ? { range } : null;
}

/** The unique, sorted paths that git diff reports for the range, in the repo at cwd. Throws on a git error. */
export function listPaths(range, cwd) {
  const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", range, "--"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return [...new Set(out.split("\0").filter(Boolean))].sort();
}

/** A 53 bit hash (cyrb53, 14 hex digits) of the sorted list, one path per line. The workflow of ork-build holds a copy of this function: a test keeps them equal. */
export function listHash(files) {
  const text = files.join("\n");
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

/** Runs the script. Returns the exit code. */
export function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.log(JSON.stringify({ error: "bad arguments: expected <from>...<to>" }));
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const files = listPaths(args.range, process.cwd());
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    console.log(JSON.stringify({ range: args.range, head, count: files.length, hash: listHash(files), files }));
    return 0;
  } catch (error) {
    const text = String(error?.stderr || error?.message || error).trim();
    console.log(JSON.stringify({ error: text.split("\n")[0].slice(0, 200) }));
    return 2;
  }
}

// exitCode, not process.exit: a long list on a pipe must be written out before the process ends
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) process.exitCode = main(process.argv.slice(2));
