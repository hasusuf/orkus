#!/usr/bin/env node
// ork-scope: the scope gate. It checks a commit range against hard rules that must never break, in code,
// not only in a prompt. ork-build runs it as gate 9.
//
// Usage: node scripts/github/ork-scope.mjs <base> <head> [--labels <l1,l2,...>] [--plan <file.json>] [--build-plan <file.json>] [--triage <file.json>] [--rules <file.json>] [--help]
//
// It runs git in the cwd repo on <base>...<head> (merge base). For a fix range give base=judgedHead and head=HEAD.
// Fail rules: skip-only, deleted-test, allowlist-reason, ci-change, flow-file, lockfile, file-size, conflict-markers. Warning rule: outside-plan.
// Every glob, label and limit is data in ork-scope-rules.json (the planned adapter sets them later). --rules replaces that file whole.
// The plan file is {"files":["path or glob", ...]}: the sorted unique union of the package file lists.
// A fix run has no new plan: --build-plan is the plan file of the build run (ignored when it does not exist) and
// --triage is the triage file of the orchestrator. The plan is the union of both, where the files of the triage are the paths
// named in the "where" and "instruction" texts of its "fix" entries. A deletion named there passes, any other deletion fails.
//
// Output, one JSON line on stdout:
//   exit 0 or 1: {"range":"<base>...<head>","pass":bool,"failures":[{"rule","file","detail"}],"warnings":[{"rule":"outside-plan","file"}],
//                 "planCount":N|null,"planHash":"<14 hex>"|null}      exit 1 when at least one failure
//   exit 2:      {"error":"<short text>"}                              a bad argument, an unknown ref, a bad file or a git error
//   exit 0 or 1 only: then ONE more line, the final result line: "ork-scope: PASS, range <base>...<head>, <N> rules checked, <M> files" or
//                 "ork-scope: FAIL, <K> failures, range <base>...<head>, <N> rules checked, <M> files". ork-build treats a gate 9 PASS without it as BLOCKED
//                 so a run that printed nothing can never pass.
// A new flag of this script must land in the base before ork-build passes it: the workflow runs the copy of the BASE commit, which
// parses the flags, so an older base gives exit 2 for a flag it does not know. Unknown flags stay an error.
// --help or -h prints the usage and exits 0.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findConflicts } from "./conflict-markers.mjs";
import { listHash } from "./diff-paths.mjs";

export const USAGE = "Usage: node scripts/github/ork-scope.mjs <base> <head> [--labels <l1,l2,...>] [--plan <file.json>] [--build-plan <file.json>] [--triage <file.json>] [--rules <file.json>]";
export const DEFAULT_RULES_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "ork-scope-rules.json");

/** A plain ref: no leading dash, no space, no range dots. */
function plainRef(text) {
  return typeof text === "string" && /^[^\s-][^\s]*$/.test(text) && !text.includes("..");
}

/** The options of a command line: { base, head, labels, plan, rules }, or { help: true }, or null for a usage error. */
export function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  const refs = [];
  const out = { labels: [], plan: null, buildPlan: null, triage: null, rules: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--labels" || arg === "--plan" || arg === "--build-plan" || arg === "--triage" || arg === "--rules") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return null;
      i += 1;
      if (arg === "--labels") {
        out.labels = value
          .split(",")
          .map((l) => l.trim())
          .filter(Boolean);
      } else out[arg === "--build-plan" ? "buildPlan" : arg.slice(2)] = value;
    } else if (arg.startsWith("-")) {
      return null;
    } else refs.push(arg);
  }
  if (refs.length !== 2 || !refs.every(plainRef)) return null;
  return { base: refs[0], head: refs[1], ...out };
}

/** A glob: ** spans any depth (also none), * stays inside one segment, every other character is literal. Same as globMatch in ork-build.js. */
export function globMatch(glob, file) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i += 1;
      if (glob[i + 1] === "/") {
        i += 1;
        out += "(?:.*/)?";
      } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + out + "$").test(file);
}

const anyMatch = (globs, file) => globs.some((glob) => globMatch(glob, file));

function isStringList(value) {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** Reads a rules file and checks its shape. Throws an Error with a short text. */
export function loadRules(file) {
  let rules;
  try {
    rules = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read rules file ${path.basename(file)}: ${String(error?.message || error).split("\n")[0]}`);
  }
  const bad = (key) => new Error(`rules file: bad or missing key ${key}`);
  if (!rules || typeof rules !== "object") throw bad("(root)");
  if (!isStringList(rules.testGlobs)) throw bad("testGlobs");
  if (typeof rules.skipOnlyPattern !== "string") throw bad("skipOnlyPattern");
  try {
    new RegExp(rules.skipOnlyPattern);
  } catch {
    throw bad("skipOnlyPattern");
  }
  if (!isStringList(rules.ciGlobs)) throw bad("ciGlobs");
  if (rules.flowGlobs !== undefined && !isStringList(rules.flowGlobs)) throw bad("flowGlobs");
  if (!rules.flowLabels || !isStringList(rules.flowLabels.all) || !isStringList(rules.flowLabels.any)) throw bad("flowLabels");
  if (!rules.lockfiles || typeof rules.lockfiles !== "object" || !Object.values(rules.lockfiles).every((v) => typeof v === "string")) throw bad("lockfiles");
  if (typeof rules.allowlistFile !== "string") throw bad("allowlistFile");
  if (!Number.isInteger(rules.allowlistMinFields) || rules.allowlistMinFields < 1) throw bad("allowlistMinFields");
  if (!Number.isInteger(rules.maxFileBytes) || rules.maxFileBytes < 1) throw bad("maxFileBytes");
  return rules;
}

/** The plan file {"files":[...]} as a sorted unique list. Throws an Error with a short text. */
export function loadPlan(file) {
  let plan;
  try {
    plan = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read plan file ${path.basename(file)}: ${String(error?.message || error).split("\n")[0]}`);
  }
  if (!plan || !isStringList(plan.files)) throw new Error('plan file: expected {"files":["..."]}');
  return [...new Set(plan.files)].sort();
}

/** Paths in free text: a token with a slash, or a file name with an extension, without a trailing :line or :line-line. */
const PATH_TOKEN = /[A-Za-z0-9_.@[\]*-]+(?:\/[A-Za-z0-9_.@[\]*-]+)+|[A-Za-z0-9_@[\]-]+(?:\.[A-Za-z0-9_@[\]-]+)*\.(?:tsx?|mjs|cjs|jsx?|json|md|ya?ml|sql|css|sh)\b/g;

/** The files that the "fix" entries of a triage file name in their "where" and "instruction" texts. Throws an Error with a short text. */
export function loadTriageFiles(file) {
  let triage;
  try {
    triage = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read triage file ${path.basename(file)}: ${String(error?.message || error).split("\n")[0]}`);
  }
  if (!triage || !Array.isArray(triage.fix)) throw new Error('triage file: expected {"fix":[...]}');
  const files = new Set();
  for (const entry of triage.fix) {
    for (const key of ["where", "instruction"]) {
      const text = entry && typeof entry[key] === "string" ? entry[key] : "";
      // a token with a glob star is dropped: a plan entry names one file, never a pattern
      for (const token of text.match(PATH_TOKEN) ?? []) if (!token.includes("*")) files.add(token.replace(/^\.\//, ""));
    }
  }
  return [...files].sort();
}

/** The plan of a fix run: the build plan (when its file exists) and the files of the triage file, as a sorted unique list. */
export function loadFixPlan(buildPlanFile, triageFile) {
  const files = new Set(loadTriageFiles(triageFile));
  if (buildPlanFile && existsSync(buildPlanFile)) for (const file of loadPlan(buildPlanFile)) files.add(file);
  return [...files].sort();
}

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"], input });
}

/** The changed files of the range as [{ status, file }] with status A, M or D (T and others count as M). Renames are split (--no-renames). */
export function listChanges(range, cwd) {
  const parts = git(cwd, ["diff", "--name-status", "--no-renames", "-z", range, "--"]).split("\0").filter(Boolean);
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const letter = parts[i][0];
    changes.push({ status: letter === "A" || letter === "D" ? letter : "M", file: parts[i + 1] });
  }
  return changes;
}

/** The added lines of one file in the range, without the plus sign. */
export function addedLines(range, file, cwd) {
  const text = git(cwd, ["diff", "-U0", "--no-renames", "--no-color", range, "--", file]);
  const lines = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) lines.push(line.slice(1));
  }
  return lines;
}

/** True when the labels hold every flowLabels.all label (none by default) and at least one flowLabels.any label. Flow work is decided by area, not by type. No labels is not flow work. */
export function isFlowWork(labels, flowLabels) {
  if (!labels.length) return false;
  const hasAll = flowLabels.all.every((label) => labels.includes(label));
  const hasAny = flowLabels.any.length === 0 || flowLabels.any.some((label) => labels.includes(label));
  return hasAll && hasAny;
}

/** Rule skip-only: a .skip or .only added to a test in a test file. */
export function checkSkipOnly(changes, rules, addedOf) {
  const pattern = new RegExp(rules.skipOnlyPattern);
  const failures = [];
  for (const { status, file } of changes) {
    if (status === "D" || !anyMatch(rules.testGlobs, file)) continue;
    if (addedOf(file).some((line) => pattern.test(line))) failures.push({ rule: "skip-only", file, detail: "an added line skips or isolates a test" });
  }
  return failures;
}

/** Rule deleted-test: a deleted test file that no plan entry names. Without a plan, every deleted test file fails. */
export function checkDeletedTest(changes, rules, planFiles) {
  const failures = [];
  for (const { status, file } of changes) {
    if (status !== "D" || !anyMatch(rules.testGlobs, file)) continue;
    if (planFiles && anyMatch(planFiles, file)) continue;
    failures.push({ rule: "deleted-test", file, detail: planFiles ? "a test file the plan did not name was deleted" : "a test file was deleted and there is no plan" });
  }
  return failures;
}

/** Rule allowlist-reason: an added allowlist line (not blank, not a comment) with fewer fields than <path> <rule> <reason>. */
export function checkAllowlistReason(changes, rules, addedOf) {
  const failures = [];
  const change = changes.find((c) => c.file === rules.allowlistFile && c.status !== "D");
  if (!change) return failures;
  for (const line of addedOf(change.file)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const fields = text.split(/\s+/).length;
    if (fields < rules.allowlistMinFields) {
      failures.push({ rule: "allowlist-reason", file: change.file, detail: `an added line has ${fields} of ${rules.allowlistMinFields} fields: <path> <rule> <reason>` });
    }
  }
  return failures;
}

/** Rule ci-change: a CI or hook file changed in a slice that is not flow work. */
export function checkCiChange(changes, rules, flowWork) {
  if (flowWork) return [];
  return changes
    .filter(({ file }) => anyMatch(rules.ciGlobs, file))
    .map(({ file }) => ({ rule: "ci-change", file, detail: "a CI or hook file changed in a slice that is not flow work" }));
}

/**
 * Files that only flow work may change: the gate's own files (fixed here, so a rules file that is edited in the
 * same diff cannot relax them) and the flowGlobs of the rules file.
 */
export const SELF_GLOBS = ["scripts/github/ork-scope*", "scripts/github/diff-paths.mjs", "scripts/github/conflict-markers.mjs"];

/** Rule flow-file: a change to the scope gate or to a workflow, agent or hook file in a slice that is not flow work. */
export function checkFlowFiles(changes, rules, flowWork) {
  if (flowWork) return [];
  const globs = [...SELF_GLOBS, ...(rules.flowGlobs ?? [])];
  return changes
    .filter(({ file }) => anyMatch(globs, file))
    .map(({ file }) => ({ rule: "flow-file", file, detail: "a scope gate, workflow, agent or hook file changed in a slice that is not flow work" }));
}

/** Rule lockfile: a changed lockfile without the package.json of the same folder in the diff. */
export function checkLockfile(changes, rules) {
  const changed = new Set(changes.map((c) => c.file));
  const failures = [];
  for (const { file } of changes) {
    const companion = Object.hasOwn(rules.lockfiles, path.posix.basename(file)) ? rules.lockfiles[path.posix.basename(file)] : null;
    if (!companion) continue;
    const dir = path.posix.dirname(file);
    const wanted = dir === "." ? companion : `${dir}/${companion}`;
    if (!changed.has(wanted)) failures.push({ rule: "lockfile", file, detail: `the lockfile changed and ${wanted} did not` });
  }
  return failures;
}

/** The sizes in bytes of the files at the ref, from one git cat-file call. A path that is not a blob (a submodule) is left out. */
export function fileSizes(ref, files, cwd) {
  const sizes = new Map();
  if (!files.length) return sizes;
  const out = git(cwd, ["cat-file", "--batch-check"], files.map((f) => `${ref}:${f}\n`).join(""));
  out
    .split("\n")
    .filter(Boolean)
    .forEach((line, i) => {
      const match = /^[0-9a-f]+ blob (\d+)$/.exec(line);
      if (match) sizes.set(files[i], Number(match[1]));
    });
  return sizes;
}

/** Rule file-size: an added or modified file over the byte limit at the head. */
export function checkFileSize(changes, rules, head, cwd) {
  const files = changes.filter((c) => c.status !== "D" && !c.file.includes("\n")).map((c) => c.file);
  const sizes = fileSizes(head, files, cwd);
  const failures = [];
  for (const file of files) {
    const size = sizes.get(file);
    if (size !== undefined && size > rules.maxFileBytes) failures.push({ rule: "file-size", file, detail: `${size} bytes, the limit is ${rules.maxFileBytes}` });
  }
  return failures;
}

/** Rule conflict-markers: an added or modified text file that holds a "<<<<<<< " line and a later ">>>>>>> " line at the head. A file over the byte limit is left to rule file-size. */
export function checkConflictMarkers(changes, rules, head, cwd) {
  const files = changes.filter((c) => c.status !== "D" && !c.file.includes("\n")).map((c) => c.file);
  const sizes = fileSizes(head, files, cwd);
  const failures = [];
  for (const file of files) {
    const size = sizes.get(file);
    if (size === undefined || size > rules.maxFileBytes) continue;
    const conflicts = findConflicts(git(cwd, ["show", `${head}:${file}`]));
    if (conflicts.length) failures.push({ rule: "conflict-markers", file, detail: `a merge conflict is left in the file at line ${conflicts.map((c) => c.start).join(", ")}` });
  }
  return failures;
}

/** Warning outside-plan: a changed file that no plan entry names. */
export function checkOutsidePlan(changes, planFiles) {
  if (!planFiles) return [];
  return changes.filter(({ file }) => !anyMatch(planFiles, file)).map(({ file }) => ({ rule: "outside-plan", file }));
}

/** The fail checks that runRules runs. Their number is the rule count in the final result line. */
export const FAIL_CHECKS = [
  ({ changes, rules, addedOf }) => checkSkipOnly(changes, rules, addedOf),
  ({ changes, rules, planFiles }) => checkDeletedTest(changes, rules, planFiles),
  ({ changes, rules, addedOf }) => checkAllowlistReason(changes, rules, addedOf),
  ({ changes, rules, flowWork }) => checkCiChange(changes, rules, flowWork),
  ({ changes, rules, flowWork }) => checkFlowFiles(changes, rules, flowWork),
  ({ changes, rules }) => checkLockfile(changes, rules),
  ({ changes, rules, head, cwd }) => checkFileSize(changes, rules, head, cwd),
  ({ changes, rules, head, cwd }) => checkConflictMarkers(changes, rules, head, cwd),
];
export const FAIL_RULE_COUNT = FAIL_CHECKS.length;

/** Runs every rule. Returns the result object. Throws an Error on an unknown ref or a git error. */
export function runRules({ base, head, labels, planFiles, rules, cwd }) {
  for (const ref of [base, head]) {
    try {
      git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    } catch (error) {
      throw new Error(String(error?.stderr || "").trim() || `unknown ref ${ref}`);
    }
  }
  const range = `${base}...${head}`;
  const changes = listChanges(range, cwd);
  const cache = new Map();
  const addedOf = (file) => {
    if (!cache.has(file)) cache.set(file, addedLines(range, file, cwd));
    return cache.get(file);
  };
  const flowWork = isFlowWork(labels, rules.flowLabels);
  const failures = FAIL_CHECKS.flatMap((check) => check({ changes, rules, addedOf, flowWork, planFiles, head, cwd }));
  const result = {
    range,
    pass: failures.length === 0,
    failures,
    warnings: checkOutsidePlan(changes, planFiles),
    planCount: planFiles ? planFiles.length : null,
    planHash: planFiles ? listHash(planFiles) : null,
  };
  // not enumerable: it stays out of the JSON line, main reads it for the final result line
  Object.defineProperty(result, "filesChecked", { value: changes.length, enumerable: false });
  return result;
}

/** The final result line of a run */
export function resultLine(result) {
  // the range ties the line to this run: ork-build checks it
  const tail = `range ${result.range}, ${FAIL_RULE_COUNT} rules checked, ${result.filesChecked ?? 0} files`;
  return result.pass ? `ork-scope: PASS, ${tail}` : `ork-scope: FAIL, ${result.failures.length} failures, ${tail}`;
}

/** Runs the script. Returns the exit code. */
export function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.log(JSON.stringify({ error: "bad arguments: expected <base> <head> [--labels a,b] [--plan file] [--build-plan file] [--triage file] [--rules file]" }));
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const rules = loadRules(args.rules ?? DEFAULT_RULES_PATH);
    const planFiles = args.plan ? loadPlan(args.plan) : args.triage ? loadFixPlan(args.buildPlan, args.triage) : null;
    const result = runRules({ base: args.base, head: args.head, labels: args.labels, planFiles, rules, cwd: process.cwd() });
    console.log(JSON.stringify(result));
    console.log(resultLine(result));
    return result.pass ? 0 : 1;
  } catch (error) {
    const text = String(error?.stderr || error?.message || error).trim();
    console.log(JSON.stringify({ error: text.split("\n")[0].slice(0, 200) }));
    return 2;
  }
}

// exitCode, not process.exit: a long list on a pipe must be written out before the process ends
// realpath: a copy in a temporary folder (macOS /var is a link to /private/var) must still run, never exit 0 with no output
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return false;
  }
})();
if (isMain) process.exitCode = main(process.argv.slice(2));
