#!/usr/bin/env node
// triage-severities: the ids and severities of the "fix" list of a triage file, as one JSON line. The light fix
// round of ork-build allows itself only when every severity is LOW. A workflow cannot read a file, so a Haiku node runs this
// script and returns its line, and the workflow parses and checks the line in code (as for diff-paths.mjs).
//
// Usage: node scripts/github/triage-severities.mjs <file.json>
//
// Output, one JSON line on stdout:
//   exit 0: {"file":"<path>","sha256":"<hex of the file bytes>","count":2,"hash":"<hash>","findings":[{"id":"F1","severity":"LOW"}]}
//           severity is the string of the file, with no change. count is the length of findings and hash is listHash of the
//           lines "<id>\t<severity>". The caller recomputes both, so a list that a node copied by hand and changed fails.
//   exit 2: {"error":"<short text>"}   a bad argument, a file that cannot be read, not JSON, no "fix" list, or an entry with no id or severity
// --help or -h prints the usage and exits 0.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { listHash } from "./diff-paths.mjs";

export const USAGE = "Usage: node scripts/github/triage-severities.mjs <file.json>";

/** The lines that the hash covers, in order */
export const findingLines = (findings) => findings.map((finding) => finding.id + "\t" + finding.severity);

/** The result of reading a triage file text: { findings, sha256 } or { error } */
export function readTriage(bytes) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { error: "the file is not JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.fix)) return { error: 'the file has no "fix" list' };
  const findings = [];
  for (const [i, entry] of parsed.fix.entries()) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || entry.id.trim() === "" || typeof entry.severity !== "string") {
      return { error: 'entry ' + (i + 1) + ' of the "fix" list has no id or no severity' };
    }
    findings.push({ id: entry.id, severity: entry.severity });
  }
  return { findings, sha256 };
}

/** Runs the script. Returns the exit code. */
export function main(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return 0;
  }
  if (argv.length !== 1 || argv[0].startsWith("-")) {
    console.log(JSON.stringify({ error: "bad arguments: expected <file.json>" }));
    return 2;
  }
  let bytes;
  try {
    bytes = readFileSync(argv[0]);
  } catch (error) {
    console.log(JSON.stringify({ error: "the file cannot be read: " + String(error?.code || "error") }));
    return 2;
  }
  const read = readTriage(bytes);
  if (read.error) {
    console.log(JSON.stringify({ error: read.error }));
    return 2;
  }
  console.log(JSON.stringify({ file: argv[0], sha256: read.sha256, count: read.findings.length, hash: listHash(findingLines(read.findings)), findings: read.findings }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) process.exitCode = main(process.argv.slice(2));
