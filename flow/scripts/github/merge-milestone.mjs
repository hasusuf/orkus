#!/usr/bin/env node
// merge-milestone: takes the moved base into a slice branch without an engineer. Slices built in parallel all
// change the same generated files and the same ledger, so a plain merge conflicts on them every time. This script merges
// origin/<base> into the current slice branch and settles the conflicts that have one right answer:
//   - the generated files (server-deps/mcp/route-schemas.json, server-deps/mcp/catalog.json) are made again by their
//     generate commands, never merged by hand. Then both --check commands run (they must say "current");
//   - the E2E ledger (.claude/data/e2e-diet-verdicts*.tsv) is merged row by row, three way, by the key file + line, for every file both sides changed (also when git merged the text clean): rows
//     only one side added or changed are taken, the header stays once, new rows of the slice go after the rows of the base
//     (the files are append only). A row both sides changed in different ways is a real conflict.
// Any other conflicted file stops the script. The merge stays open in the working tree for a person or an engineer.
// The script never pushes. It refuses a dirty tree, a detached head, a merge already open, and the base branch itself.
//
// Usage: node scripts/github/merge-milestone.mjs <base branch> [--dry-run] [--no-fetch] [--config <file.json>]
//   <base branch>  the branch the slice was cut from, for example milestone/billing-m3 (or main). "origin/" in front is allowed.
//   --dry-run      changes nothing: asks git what the merge would conflict on and sorts the files into generated, ledger and other.
//   --no-fetch     does not run `git fetch origin <base>` first.
//   --continue     finishes a merge that an earlier run left open because a source file conflicted. The engineer settles only the
//                  files named in otherConflicts and stages them (git add), then runs this. It runs only while MERGE_HEAD is the head
//                  of origin/<base> (it does not fetch), and only when nothing is unmerged except the generated files and the ledger
//                  files, and no changed file holds a conflict marker. Then it merges the ledger rows, regenerates, checks, and commits.
//                  With --dry-run it changes nothing and says what it would do.
//   --config       replaces the default config (DEFAULT_CONFIG below) whole. Used by the tests.
//
// Output: progress lines on stderr, then ONE JSON line as the last line of stdout:
//   {"merged":bool,"dryRun":bool,"upToDate":bool,"base":"origin/<base>","branch":"...","commit":"<sha>"|null,
//    "regenerated":["file",...],"ledgerFiles":["file",...],"ledgerRowsAdded":N|null,"otherConflicts":["file",...],
//    "notes":["..."],"checks":[{"name","ok","detail"?}]}
// Exit 0: merged and committed, already up to date, or a dry run with no other conflict. Exit 1: other conflicts, a check failed, a stray
// file, or an error after the merge started (the merge stays open, otherConflicts names the files). Exit 2: a refusal before the merge.
//
// Test: scripts/github/merge-milestone.test.ts.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findConflicts } from "./conflict-markers.mjs";
import { pathToFileURL } from "node:url";

/**
 * The generated files and the ledger of this repo. The order of "generated" matters: the catalog reads route-schemas.json,
 * so route-schemas.json is made first. npx --no-install: only the project's own tsx runs, nothing is downloaded.
 */
export const DEFAULT_CONFIG = {
  generated: [
    {
      name: "route-schemas",
      files: ["server-deps/mcp/route-schemas.json"],
      write: ["npx", "--no-install", "tsx", "scripts/mcp/export-route-schemas.ts"],
      check: ["npx", "--no-install", "tsx", "scripts/mcp/export-route-schemas.ts", "--check"],
    },
    {
      name: "catalog",
      files: ["server-deps/mcp/catalog.json"],
      write: ["node", "scripts/mcp/generate-catalog.mjs"],
      check: ["node", "scripts/mcp/generate-catalog.mjs", "--check"],
    },
  ],
  ledger: {
    dir: ".claude/data",
    pattern: "^e2e-diet-verdicts(-[\\w.-]+)?\\.tsv$",
    // the key of a row: the columns "file" and "line" (0 based)
    keyColumns: [1, 2],
  },
};

export const USAGE = "Usage: node scripts/github/merge-milestone.mjs <base branch> [--dry-run] [--no-fetch] [--continue] [--config <file.json>]";

export function parseArgs(argv) {
  const out = { base: null, dryRun: false, fetch: true, continue: false, config: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--no-fetch") out.fetch = false;
    else if (arg === "--continue") out.continue = true;
    else if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return null;
      out.config = value;
      i += 1;
    } else if (arg.startsWith("-") || out.base !== null) return null;
    else out.base = arg.replace(/^origin\//, "");
  }
  if (!out.base || !/^[^\s-][^\s]*$/.test(out.base) || out.base.includes("..")) return null;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The ledger: a three way merge by row key
// ---------------------------------------------------------------------------------------------------------------------

/** A ledger text as { header, rows: Map(key -> line), order: [key], duplicates: [key] }. A missing text (null) is an empty ledger. */
export function parseLedger(text, keyColumns) {
  const out = { header: null, rows: new Map(), order: [], duplicates: [] };
  if (text === null) return out;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  out.header = lines.length ? lines[0] : null;
  for (const line of lines.slice(1)) {
    if (line === "") continue;
    const cells = line.split("\t");
    const key = keyColumns.map((c) => cells[c] ?? "").join("\t");
    if (out.rows.has(key)) out.duplicates.push(key);
    else out.order.push(key);
    out.rows.set(key, line);
  }
  return out;
}

const showKey = (key) => key.split("\t").join(" line ");

/**
 * The three way merge of a ledger file. base is the text at the merge base (null when both sides added the file), ours the
 * slice, theirs the moved base branch. Returns { text, added, conflicts: [text] }. The rows of theirs keep their order, the rows
 * only the slice added follow them in the order of the slice. added is the number of such rows.
 */
export function mergeLedger(base, ours, theirs, keyColumns) {
  const b = parseLedger(base, keyColumns);
  const o = parseLedger(ours, keyColumns);
  const t = parseLedger(theirs, keyColumns);
  const conflicts = [];
  for (const [side, parsed] of [["the slice", o], ["the base branch", t]]) {
    for (const key of new Set(parsed.duplicates)) conflicts.push(`${side} has the key ${showKey(key)} twice`);
  }
  let header = o.header;
  if (o.header !== t.header) {
    if (o.header === b.header) header = t.header;
    else if (t.header === b.header) header = o.header;
    else conflicts.push("the two headers differ");
  }
  const lines = [];
  let added = 0;
  const keys = [...t.order, ...o.order.filter((k) => !t.rows.has(k))];
  for (const key of keys) {
    const bv = b.rows.get(key);
    const ov = o.rows.get(key);
    const tv = t.rows.get(key);
    let value;
    if (ov === tv) value = ov;
    else if (ov === bv) value = tv;
    else if (tv === bv) value = ov;
    else {
      conflicts.push(`both sides changed the row ${showKey(key)} in different ways`);
      continue;
    }
    if (value === undefined) continue;
    lines.push(value);
    if (bv === undefined && tv === undefined) added += 1;
  }
  return { text: `${[header ?? "", ...lines].join("\n")}\n`, added, conflicts };
}

/** Problems of one ledger text: a header twice (a line equal to the header) or a key twice. Returns [text]. */
export function ledgerProblems(text, keyColumns) {
  const parsed = parseLedger(text, keyColumns);
  const problems = [];
  const headerCount = text.split("\n").filter((line) => line === parsed.header).length;
  if (headerCount > 1) problems.push(`the header line is there ${headerCount} times`);
  for (const key of new Set(parsed.duplicates)) problems.push(`the key ${showKey(key)} is there twice`);
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// git and commands
// ---------------------------------------------------------------------------------------------------------------------

function childEnv() {
  const env = { ...process.env, GIT_MERGE_AUTOEDIT: "no", GIT_EDITOR: "true" };
  delete env.NODE_OPTIONS;
  return env;
}

function run(cwd, cmd, args) {
  const result = spawnSync(cmd, args, { cwd, env: childEnv(), encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error ? String(result.error.message) : "") };
}

const git = (cwd, ...args) => run(cwd, "git", args);

/** git that must work: returns stdout, throws an Error with the first line of stderr. */
function gitOk(cwd, ...args) {
  const r = git(cwd, ...args);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split("\n")[0]}`);
  return r.stdout;
}

/** The text of a file at a commit, or null when the commit has none. */
function stageOrTree(cwd, commit, file) {
  const r = git(cwd, "show", `${commit}:${file}`);
  return r.status === 0 ? r.stdout : null;
}

function ledgerFilesOf(config, cwd) {
  const dir = path.join(cwd, config.ledger.dir);
  if (!existsSync(dir)) return [];
  const re = new RegExp(config.ledger.pattern);
  return readdirSync(dir)
    .filter((name) => re.test(name))
    .sort()
    .map((name) => `${config.ledger.dir}/${name}`);
}

const isLedger = (config, file) => path.posix.dirname(file) === config.ledger.dir && new RegExp(config.ledger.pattern).test(path.posix.basename(file));
const isGenerated = (config, file) => config.generated.some((g) => g.files.includes(file));

/** Runs the check command of every generated step. Returns [{ name, ok, detail? }]. */
function runChecks(config, cwd) {
  return config.generated.map((step) => {
    const r = run(cwd, step.check[0], step.check.slice(1));
    return r.status === 0 ? { name: step.name, ok: true } : { name: step.name, ok: false, files: step.files, detail: `${step.check.join(" ")} exited ${r.status}: ${(r.stdout + r.stderr).trim().split("\n").slice(-3).join(" | ").slice(0, 300)}` };
  });
}

/** Runs the write command of every generated step, in order. Throws an Error when one fails. */
function regenerate(config, cwd, log) {
  for (const step of config.generated) {
    log(`regenerating ${step.name}: ${step.write.join(" ")}`);
    const r = run(cwd, step.write[0], step.write.slice(1));
    if (r.status !== 0) throw new Error(`${step.write.join(" ")} exited ${r.status}: ${(r.stdout + r.stderr).trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
  }
}

const readText = (cwd, file) => (existsSync(path.join(cwd, file)) ? readFileSync(path.join(cwd, file), "utf8") : null);

// ---------------------------------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------------------------------

function loadConfig(file) {
  if (!file) return DEFAULT_CONFIG;
  let config;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read config file ${path.basename(file)}: ${String(error?.message || error).split("\n")[0]}`);
  }
  const ok =
    config &&
    Array.isArray(config.generated) &&
    config.generated.every((g) => g && typeof g.name === "string" && Array.isArray(g.files) && Array.isArray(g.write) && Array.isArray(g.check)) &&
    config.ledger &&
    typeof config.ledger.dir === "string" &&
    typeof config.ledger.pattern === "string" &&
    Array.isArray(config.ledger.keyColumns);
  if (!ok) throw new Error("config file: bad shape, see DEFAULT_CONFIG in merge-milestone.mjs");
  return config;
}

/** Runs the merge in cwd. Returns { code, result }. Throws an Error for a refusal or a git error (the caller prints it and exits 2). */
export function mergeMilestone({ base, dryRun, fetch, config, cwd, log = () => {}, continueMode = false }) {
  const ref = `origin/${base}`;
  const result = { merged: false, dryRun, upToDate: false, base: ref, branch: null, commit: null, regenerated: [], ledgerFiles: [], ledgerRowsAdded: dryRun ? null : 0, otherConflicts: [], notes: [], checks: [] };

  // refusals
  if (/[:+^~*?[\\]|@\{/.test(base) || git(cwd, "check-ref-format", "--branch", base).status !== 0) throw new Error(`refused: ${base} is not a plain branch name`);
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (branch.status !== 0) throw new Error("refused: HEAD is detached, check out the slice branch first");
  result.branch = branch.stdout.trim();
  if (result.branch === base) throw new Error(`refused: the current branch is the base branch ${base}`);
  if (/^(main|milestone\/.*)$/.test(result.branch)) throw new Error(`refused: ${result.branch} is not a slice branch`);
  const sort = (files) => {
    const generated = files.filter((f) => isGenerated(config, f));
    const ledger = files.filter((f) => isLedger(config, f));
    const other = files.filter((f) => !generated.includes(f) && !ledger.includes(f));
    return { generated, ledger, other };
  };
  if (continueMode) return continueMerge({ base, dryRun, config, cwd, log, result, ref, sort });
  if (git(cwd, "rev-parse", "--quiet", "--verify", "MERGE_HEAD").status === 0) throw new Error("refused: a merge is already open, finish it with --continue or abort it first");
  const dirty = gitOk(cwd, "status", "--porcelain").trim();
  if (dirty) throw new Error(`refused: the working tree is not clean (${dirty.split("\n").length} paths), commit or remove them first`);

  if (fetch) {
    log(`git fetch origin ${base}`);
    gitOk(cwd, "fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`);
  }
  if (git(cwd, "rev-parse", "--quiet", "--verify", `${ref}^{commit}`).status !== 0) throw new Error(`refused: ${ref} does not exist`);

  if (git(cwd, "merge-base", "--is-ancestor", ref, "HEAD").status === 0) {
    result.merged = true;
    result.upToDate = true;
    result.commit = gitOk(cwd, "rev-parse", "HEAD").trim();
    result.notes.push(`${ref} is already in ${result.branch}`);
    return { code: 0, result };
  }

  if (dryRun) {
    const r = git(cwd, "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", ref);
    if (r.status > 1) throw new Error(`git merge-tree failed: ${(r.stderr || r.stdout).trim().split("\n")[0]}`);
    const files = r.status === 0 ? [] : r.stdout.split("\n").slice(1).filter(Boolean);
    const { generated, ledger, other } = sort(files);
    result.regenerated = generated;
    result.ledgerFiles = ledger;
    result.otherConflicts = other;
    result.notes.push(`dry run: ${files.length} conflicted files, nothing was changed`);
    return { code: other.length ? 1 : 0, result };
  }

  // The ledger files both sides changed since the merge base. Their rows are merged here, three way, whatever git did to the text:
  // a textual merge can keep two versions of one row, or bring back a row that one side removed.
  const { mergeBase, bothTouched } = ledgerTouch(cwd, config, ref);

  log(`git merge --no-commit --no-ff ${ref}`);
  const merge = git(cwd, "merge", "--no-commit", "--no-ff", ref);
  if (merge.status > 1) throw new Error(`git merge failed: ${(merge.stderr || merge.stdout).trim().split("\n")[0]}`);
  return finishMerge({ config, cwd, log, result, ref, mergeBase, bothTouched, merge, sort, base });
}

/** The merge base of HEAD and the ref, and the ledger files that both sides changed since it. */
function ledgerTouch(cwd, config, ref) {
  const mergeBase = gitOk(cwd, "merge-base", "HEAD", ref).trim();
  const changedSince = (tip) => gitOk(cwd, "diff", "--name-only", "-z", mergeBase, tip).split("\0").filter((f) => isLedger(config, f));
  const theirChanged = new Set(changedSince(ref));
  return { mergeBase, bothTouched: changedSince("HEAD").filter((f) => theirChanged.has(f)) };
}

const unmergedFiles = (cwd) => gitOk(cwd, "diff", "--name-only", "--diff-filter=U", "-z").split("\0").filter(Boolean);

/** The changed files of an open merge (not the unmerged generated and ledger ones, which get rewritten) that hold a conflict marker: [{ file, line }]. */
function markerFiles(cwd, skip) {
  const files = gitOk(cwd, "diff", "--name-only", "--diff-filter=ACMR", "-z", "HEAD").split("\0").filter((f) => f && !skip.includes(f));
  const bad = [];
  for (const file of files) {
    const text = readText(cwd, file);
    const found = text === null ? [] : findConflicts(text);
    if (found.length) bad.push({ file, line: found[0].start });
  }
  return bad;
}

/** --continue: see the header. The open merge must be the merge of origin/<base>. */
function continueMerge({ base, dryRun, config, cwd, log, result, ref, sort }) {
  const head = git(cwd, "rev-parse", "--quiet", "--verify", "MERGE_HEAD");
  if (head.status !== 0) throw new Error("refused: no merge is open, so there is nothing to continue");
  const baseHead = git(cwd, "rev-parse", "--quiet", "--verify", `${ref}^{commit}`);
  if (baseHead.status !== 0) throw new Error(`refused: ${ref} does not exist`);
  if (head.stdout.trim() !== baseHead.stdout.trim()) throw new Error(`refused: the open merge is not a merge of the head of ${ref} (the base moved?). Save the settled source files first (git diff --cached > a patch file, or copy them), run git merge --abort, run merge-milestone again, then apply the saved files`);
  const { generated, ledger, other } = sort(unmergedFiles(cwd));
  const blockers = [...other];
  for (const f of other) result.notes.push(`${f}: still unmerged, settle it and git add it`);
  for (const { file, line } of markerFiles(cwd, [...config.generated.flatMap((g) => g.files), ...ledgerFilesOf(config, cwd), ...ledger])) {
    blockers.push(file);
    result.notes.push(`${file}: still holds a conflict marker at line ${line}`);
  }
  if (blockers.length) {
    result.otherConflicts = [...new Set(blockers)].sort();
    result.notes.push("the merge is left open: settle these files, git add them, then run --continue again");
    return { code: 1, result };
  }
  if (dryRun) {
    result.regenerated = generated;
    result.ledgerFiles = ledger;
    result.notes.push(`dry run: would merge the ledger rows of every ledger file both sides changed, regenerate ${config.generated.map((g) => g.name).join(" and ")}, run the checks and commit; nothing was changed`);
    return { code: 0, result };
  }
  const { mergeBase, bothTouched } = ledgerTouch(cwd, config, ref);
  return finishMerge({ config, cwd, log, result, ref, mergeBase, bothTouched, merge: null, sort, base });
}

function finishMerge({ config, cwd, log, result, ref, mergeBase, bothTouched, merge, sort, base }) {
  // From here the merge is open. An error leaves it open and says so (the result is returned with exit 1, never a bare error).
  // When git did not even start the merge, there is no MERGE_HEAD: that is a refusal (exit 2), not an open merge.
  try {
    return settleMerge({ config, cwd, log, result, ref, mergeBase, bothTouched, merge, sort, base });
  } catch (error) {
    if (git(cwd, "rev-parse", "--quiet", "--verify", "MERGE_HEAD").status !== 0) throw error;
    result.notes.push(`error: ${String(error?.message || error).split("\n")[0].slice(0, 300)}`);
    result.notes.push("the merge is left open (MERGE_HEAD): finish it by hand, run --continue, or run git merge --abort");
    return { code: 1, result };
  }
}

function settleMerge({ config, cwd, log, result, ref, mergeBase, bothTouched, merge, sort, base }) {
  const unmerged = unmergedFiles(cwd);
  if (merge && merge.status === 1 && !unmerged.length) throw new Error(`git merge refused: ${(merge.stderr || merge.stdout).trim().split("\n")[0]}`);
  const { generated, ledger, other } = sort(unmerged);
  const keyColumns = config.ledger.keyColumns;

  // The ledger merge is pure: compute it first, so that a real conflict stops the script before any file is touched.
  const ledgerResolved = new Map();
  for (const file of new Set([...ledger, ...bothTouched])) {
    const [b, o, t] = [stageOrTree(cwd, mergeBase, file), stageOrTree(cwd, "HEAD", file), stageOrTree(cwd, ref, file)];
    if (o === null || t === null) {
      other.push(file);
      result.notes.push(`${file}: one side deleted the file`);
      continue;
    }
    const merged = mergeLedger(b, o, t, keyColumns);
    if (merged.conflicts.length) {
      other.push(file);
      for (const text of merged.conflicts) result.notes.push(`${file}: ${text}`);
    } else ledgerResolved.set(file, { merged, known: new Set([...parseLedger(b, keyColumns).rows.keys(), ...parseLedger(t, keyColumns).rows.keys()]) });
  }
  if (other.length) {
    result.otherConflicts = [...new Set(other)].sort();
    result.notes.push(
      `the merge is left open. Settle only the source files named in otherConflicts, git add them, then run: node scripts/github/merge-milestone.mjs ${base} --continue (it merges the ledger rows, regenerates, checks and commits). A ledger row that both sides changed differently cannot be settled that way: save the settled source files first (git diff --cached > a patch file, or copy them), then git merge --abort, make the row the same on one side, run again and apply the saved files`,
    );
    return { code: 1, result };
  }

  for (const [file, { merged, known }] of ledgerResolved) {
    writeFileSync(path.join(cwd, file), merged.text);
    gitOk(cwd, "add", "--", file);
    result.ledgerFiles.push(file);
    result.ledgerRowsAdded += parseLedger(merged.text, keyColumns).order.filter((k) => !known.has(k)).length;
  }

  const generatedFiles = config.generated.flatMap((g) => g.files);
  const stageGenerated = () => {
    for (const file of generatedFiles) if (existsSync(path.join(cwd, file))) gitOk(cwd, "add", "--", file);
  };
  const textOf = () => generatedFiles.map((f) => readText(cwd, f));
  let needRegenerate = false;
  if (generated.length) {
    // the conflicted copy holds markers: put the slice copy back, so the generators read a file they can parse
    for (const file of generated) gitOk(cwd, "checkout", "--ours", "--", file);
  }
  // a generated file that an engineer staged with markers in it (git add settles an unmerged path, whatever it holds): the generators
  // must read a file they can parse, so the slice copy is put back. It is regenerated next.
  for (const file of generatedFiles) {
    if (generated.includes(file)) continue;
    const text = readText(cwd, file);
    if (text !== null && findConflicts(text).length) {
      gitOk(cwd, "checkout", "HEAD", "--", file);
      result.notes.push(`${file} held a conflict marker: the slice copy was put back and the file is made again`);
      result.regenerated.push(file);
      needRegenerate = true;
    }
  }
  if (generated.length || needRegenerate) {
    regenerate(config, cwd, log);
    result.regenerated.push(...generated);
  }
  result.checks = runChecks(config, cwd);
  if (result.checks.some((c) => !c.ok) && !generated.length && config.generated.length) {
    // a clean merge of two sides can still leave a generated file stale (a new route on one side, a changed registry on the other)
    log("a check failed after a clean merge of the generated files: regenerating once");
    const before = textOf();
    regenerate(config, cwd, log);
    generatedFiles.forEach((file, i) => {
      if (readText(cwd, file) !== before[i]) result.regenerated.push(file);
    });
    result.checks = runChecks(config, cwd);
  }
  // every generated file goes into the index, not only the conflicted ones: the commit takes the index
  stageGenerated();

  for (const file of ledgerFilesOf(config, cwd)) {
    const problems = ledgerProblems(readText(cwd, file) ?? "", keyColumns);
    result.checks.push(problems.length ? { name: `ledger ${file}`, ok: false, files: [file], detail: problems.join("; ") } : { name: `ledger ${file}`, ok: true });
  }
  // nothing may be left outside the index (a generator that writes a stray file, a file the merge did not stage)
  const strays = gitOk(cwd, "status", "--porcelain", "--no-renames", "-z")
    .split("\0")
    .filter((line) => line && (line.startsWith("??") || (line[1] !== " " && line[1] !== undefined)))
    .map((line) => line.slice(3));
  if (strays.length) {
    result.unstaged = strays.sort();
    result.checks.push({ name: "clean index", ok: false, files: result.unstaged, detail: `${strays.length} paths are changed or new and not staged` });
  }
  const failed = result.checks.filter((c) => !c.ok);
  if (failed.length) {
    result.otherConflicts = [...new Set(failed.flatMap((c) => c.files ?? []))].sort();
    result.notes.push("a check failed: the merge is left open and not committed; otherConflicts names the files, checks says why");
    return { code: 1, result };
  }

  gitOk(cwd, "commit", "--quiet", "--no-edit", "-m", `Merge ${ref} into ${result.branch}`);
  result.merged = true;
  result.commit = gitOk(cwd, "rev-parse", "HEAD").trim();
  return { code: 0, result };
}

export function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.log(JSON.stringify({ error: `bad arguments. ${USAGE}` }));
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const { code, result } = mergeMilestone({ continueMode: args.continue, base: args.base, dryRun: args.dryRun, fetch: args.fetch, config: loadConfig(args.config), cwd: process.cwd(), log: (line) => console.error(`merge-milestone: ${line}`) });
    console.log(JSON.stringify(result));
    return code;
  } catch (error) {
    console.log(JSON.stringify({ error: String(error?.message || error).split("\n")[0].slice(0, 300) }));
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
