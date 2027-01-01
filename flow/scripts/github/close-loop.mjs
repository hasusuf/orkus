#!/usr/bin/env node
// Closes the loop of one issue: it ticks the boxes that the orchestrator confirmed in the issue and in its PRs, posts
// the closing comment and closes the issue. The delivery flow (section 6) asks for this before an issue closes.
//
// Usage: node scripts/github/close-loop.mjs --issue <number> --done <file.json> [--dry-run]
// Run it with NODE_OPTIONS unset. It runs gh as `env -u NODE_OPTIONS gh ... -R OWNER/REPO`, so it uses the login of gh.
//
// The done file is JSON. A box is named by its text, the words after "- [ ] ":
//   {
//     "boxes": ["Both scripts have tests that do not need Garden or GitHub."],
//     "prs": [{ "number": 181, "boxes": ["`GC-1`: the steps run in order (`scripts/github/garden-cycle.test.ts`)"] }],
//     "comment": "closing-comment.md"
//   }
//   boxes     The boxes of the issue to tick. The list may be empty.
//   prs       The PRs whose bodies get boxes ticked. Each one names its own boxes. The list may be empty.
//   comment   The closing comment, a file. A relative path is relative to the done file.
//
// What it does, in this order:
//   1. It reads the done file and the comment. The comment must start with "Orchestrator:", must have no em dash and no en dash, and
//      must have no closing keyword with a number (closes #N, fixes #N and the like).
//   2. It reads the issue and every PR with gh (reads only).
//   3. It looks for every named box. A box is a task list item: "- [ ] text", also with * or + or a number. An item inside a fenced code
//      block or an HTML comment is not a box. The text must match one box exactly (spaces are compared as one space, letter case and
//      punctuation are not changed). A box that is not found, or that matches two boxes, refuses the whole run. Nothing is written.
//      An error lists the open boxes, so that one retry is enough. A box that is ticked already is fine and stays as it is.
//   4. It writes, in this order: the body of each PR, the body of the issue, the comment, and then it closes the issue as completed.
//      Only the space inside "[ ]" becomes an x. Every other character of a body stays as it was.
//   --dry-run does 1 to 3, prints each change and writes nothing.
//
// It is safe to run again after a failure. It skips a body with nothing to tick, a comment that the issue has already (the same
// text) and an issue that is closed already. It does not lock the bodies: an edit that someone else makes between its read and its
// write is lost. It prints a note for each body that keeps boxes open, so that a dry run shows what the issue still lacks.
// It never writes "closes #N" or "fixes #N": the only text that it adds is the x of a box and the comment, and a comment with a
// closing keyword is refused.
//
// Exit code: 0 when done, 1 when a gh call failed (a write may be done, the message says which), 2 for a usage error, 3 for a
// refusal: a done file or a comment that is wrong or cannot be read, a box that is not found or is ambiguous, or an issue number that
// is a PR (nothing was written).

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ghRunner, verifyPass as verifyScrumPass } from "./ork-scrum.mjs";
import { projectRepo, REPO } from "./flow-gh.mjs";

export const USAGE = [
  "Usage: node scripts/github/close-loop.mjs --issue <number> --done <file.json> [--dry-run]",
  "  --issue <number>   the issue to close",
  '  --done <file>      JSON: { "boxes": ["box text"], "prs": [{ "number": 12, "boxes": ["box text"] }], "comment": "comment.md" }',
  "  --dry-run          read GitHub, print each change and write nothing",
].join("\n");
export { projectRepo, REPO };
export const COMMENT_PREFIX = "Orchestrator:";

/**
 * GitHub closes an issue for these words and a reference: close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved.
 * The reference is, owner/repo#12 or the address of the issue.
 */
const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[:\s]+(?:(?:[\w.-]+\/[\w.-]+)?#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)/i;
const DASHES = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
/** A gh call that takes longer than this is stopped. */
const GH_TIMEOUT_MS = 120_000;
const ISSUE_FIELDS = "number,state,title,body,comments,url";
const PR_FIELDS = "number,state,title,body,baseRefName";

/** A refusal: the input is wrong, so nothing is written. It holds one text for each problem. */
export class Refusal extends Error {
  constructor(problems) {
    super(problems.join("\n"));
    this.problems = problems;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line and the done file

/** The options of a command line: { issue, done, dryRun }, or { help: true }, or { error }. */
export function parseArgs(argv) {
  const options = { issue: null, done: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    let inline = null;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (equals > 0) {
      inline = arg.slice(equals + 1);
      arg = arg.slice(0, equals);
    }
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--dry-run") {
      if (inline !== null) return { error: "--dry-run takes no value" };
      options.dryRun = true;
    } else if (arg === "--issue" || arg === "--done") {
      const value = inline ?? argv[(i += 1)];
      if (value === undefined || value === "" || (inline === null && value.startsWith("-"))) return { error: `${arg} needs a value` };
      if (arg === "--done") options.done = value;
      else if (/^[1-9][0-9]*$/.test(value)) options.issue = Number(value);
      else return { error: `--issue must be a whole number, got: ${value}` };
    } else return { error: arg.startsWith("-") ? `unknown option ${arg}` : `unexpected argument ${arg}` };
  }
  if (options.issue === null) return { error: "--issue is required" };
  if (options.done === null) return { error: "--done is required" };
  return options;
}

const isTextList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() !== "");

/** The done file as { done } or { error }. See the head of this file for its shape. */
export function parseDone(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { error: `the done file is not valid JSON: ${error.message}` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "the done file must be a JSON object" };
  const unknown = Object.keys(data).filter((key) => !["boxes", "prs", "comment"].includes(key));
  if (unknown.length > 0) return { error: `the done file has unknown keys: ${unknown.join(", ")}. The keys are boxes, prs and comment` };
  const boxes = data.boxes ?? [];
  if (!isTextList(boxes)) return { error: "boxes must be a list of texts, each one the text of a box" };
  const list = data.prs ?? [];
  if (!Array.isArray(list)) return { error: "prs must be a list of { number, boxes }" };
  const prs = [];
  for (const pr of list) {
    if (!pr || typeof pr !== "object" || Array.isArray(pr) || !Number.isInteger(pr.number) || pr.number < 1) {
      return { error: "each entry of prs must be an object with a PR number above 0, as { number, boxes }" };
    }
    const extra = Object.keys(pr).filter((key) => key !== "number" && key !== "boxes");
    if (extra.length > 0) return { error: `PR #${pr.number} has unknown keys: ${extra.join(", ")}. The keys are number and boxes` };
    if (!isTextList(pr.boxes ?? [])) return { error: `the boxes of PR #${pr.number} must be a list of texts` };
    if (prs.some((seen) => seen.number === pr.number)) return { error: `PR #${pr.number} is listed twice` };
    prs.push({ number: pr.number, boxes: pr.boxes ?? [] });
  }
  if (typeof data.comment !== "string" || data.comment.trim() === "") return { error: "comment must be the path of the file with the closing comment" };
  return { done: { boxes, prs, comment: data.comment } };
}

/** The problems of a closing comment (empty: all good). */
export function checkComment(text) {
  const problems = [];
  if (text.trim() === "") return ["the closing comment is empty"];
  if (!text.trimStart().startsWith(COMMENT_PREFIX)) problems.push(`the closing comment must start with "${COMMENT_PREFIX}" (delivery flow, section 6)`);
  if (DASHES.test(text)) problems.push("the closing comment has an em dash or an en dash. Use a normal hyphen, or write the sentence again");
  const keyword = CLOSING_KEYWORD.exec(text);
  if (keyword) problems.push(`the closing comment has a closing keyword with a number ("${keyword[0]}"). Write "Refs #N" or "merged by #N" instead`);
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// The boxes

/** The text of a box as it is compared: runs of white space are one space, and the ends are cut. */
export const normalizeText = (text) => String(text).replace(/\s+/g, " ").trim();

const BOX_LINE = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX])\][ \t]+(\S.*)$/;

/**
 * @typedef {{ text: string, checked: boolean, index: number, line: number }} Box
 */

/**
 * The boxes of a Markdown body, in order: { text, checked, index, line }. `index` is the place of the character between the brackets.
 * A line inside a fenced code block or an HTML comment is no box. A line break of \r\n is kept as it is.
 * @param {string} body
 * @returns {Box[]}
 */
export function findBoxes(body) {
  const boxes = [];
  let fence = null;
  let comment = false;
  let offset = 0;
  body.split("\n").forEach((raw, number) => {
    const start = offset;
    offset += raw.length + 1;
    const line = raw.replace(/\r$/, "");
    // A backtick fence has no backtick in its info string: a line like ```x``` text is inline code, no fence
    const mark = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence.char && mark[1].length >= fence.length && mark[2].trim() === "") fence = null;
      return;
    }
    if (comment) {
      if (line.includes("-->")) comment = false;
      return;
    }
    if (mark) {
      fence = { char: mark[1][0], length: mark[1].length };
      return;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->", 4)) comment = true;
      return;
    }
    const box = BOX_LINE.exec(line);
    if (box) boxes.push({ text: normalizeText(box[3]), checked: box[2] !== " ", index: start + box[1].length + 1, line: number + 1 });
  });
  return boxes;
}

/**
 * The body with the given boxes ticked. Each change is one character for one character, so the other places stay right.
 * @param {string} body
 * @param {Box[]} boxes
 */
export function tickBoxes(body, boxes) {
  let result = body;
  for (const box of boxes) result = `${result.slice(0, box.index)}x${result.slice(box.index + 1)}`;
  return result;
}

/**
 * Finds the named boxes in a body. Returns { toTick, already, missing, ambiguous, open }: the boxes to tick, the ones that are
 * ticked already, the names that no box has, the names that more than one box has ({ name, count }), and the open boxes.
 * @param {string} body
 * @param {string[]} names
 * @returns {{ toTick: Box[], already: Box[], missing: string[], ambiguous: { name: string, count: number }[], open: Box[] }}
 */
export function planBoxes(body, names) {
  const items = findBoxes(body);
  const plan = { toTick: [], already: [], missing: [], ambiguous: [], open: items.filter((item) => !item.checked) };
  const seen = new Set();
  for (const name of names) {
    const wanted = normalizeText(name);
    if (seen.has(wanted)) continue;
    seen.add(wanted);
    const matches = items.filter((item) => item.text === wanted);
    if (matches.length === 0) plan.missing.push(name);
    else if (matches.length > 1) plan.ambiguous.push({ name, count: matches.length });
    else (matches[0].checked ? plan.already : plan.toTick).push(matches[0]);
  }
  return plan;
}

const truncate = (text, length = 110) => (text.length > length ? `${text.slice(0, length)}...` : text);

/** The refusal texts of one target (empty: all its named boxes are there). */
function problemsOf(label, plan) {
  const problems = [];
  const open = plan.open.length > 0 ? plan.open.slice(0, 12).map((box) => `\n    - ${truncate(box.text)}`).join("") : " none";
  const more = plan.open.length > 12 ? `\n    ... and ${plan.open.length - 12} more` : "";
  for (const name of plan.missing) problems.push(`${label}: no box has the text "${truncate(name)}". The open boxes are:${open}${more}`);
  for (const { name, count } of plan.ambiguous) problems.push(`${label}: ${count} boxes have the text "${truncate(name)}". Tick them by hand, or make the texts different`);
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub

/**
 * A function that calls gh: `env -u NODE_OPTIONS gh <args> -R OWNER/REPO` (no -R for `gh api`). Text for stdin goes in `input`. It returns the
 * text of stdout and throws when gh fails. `exec` is a parameter so that a test needs no gh.
 */
export function makeGh(exec = spawnSync) {
  return (args, { input } = {}) => {
    // gh api has no -R flag: an api call names its endpoint in full, so it gets none.
    const repoFlag = args[0] === "api" ? [] : ["-R", REPO];
    const result = exec("env", ["-u", "NODE_OPTIONS", "gh", ...args, ...repoFlag], {
      encoding: "utf8",
      input,
      maxBuffer: 32 * 1024 * 1024,
      timeout: GH_TIMEOUT_MS,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (result.error) {
      if (result.error.code === "ETIMEDOUT") throw new Error(`gh ${args.slice(0, 2).join(" ")} did not answer in ${GH_TIMEOUT_MS / 1000} seconds`);
      throw new Error(`cannot run gh: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = String(result.stderr ?? "").split(/\r?\n/).find((line) => line.trim() !== "") ?? `exit ${result.status}`;
      throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${detail.trim()}`);
    }
    return String(result.stdout ?? "");
  };
}

function readJson(gh, args) {
  const text = gh(args);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`gh ${args.slice(0, 2).join(" ")} gave an answer that is not JSON`);
  }
}

/** A text with the same line breaks everywhere and no space at the ends, so that two comments can be compared. */
const normalizeLines = (text) => String(text ?? "").replace(/\r\n/g, "\n").trim();
const countBoxes = (count) => `${count} ${count === 1 ? "box" : "boxes"}`;

/** The open boxes of a target that this run leaves open. */
const leftOpen = (target) => target.plan.open.filter((box) => !target.plan.toTick.some((ticked) => ticked.index === box.index));

/**
 * Notes about the boxes that stay open. The flow wants every box that is done to be ticked in the issue, so the issue lists its open
 * boxes. A PR may keep boxes that nobody confirmed, so a PR only gives a count.
 */
function openNotes(issueTarget, prTargets) {
  const notes = [];
  const issueLeft = leftOpen(issueTarget);
  if (issueLeft.length > 0) {
    const shown = issueLeft.slice(0, 8).map((box) => `"${truncate(box.text, 70)}"`);
    notes.push(`note: ${issueTarget.label} keeps ${countBoxes(issueLeft.length)} open: ${shown.join("; ")}${issueLeft.length > shown.length ? "; ..." : ""}`);
  }
  for (const target of prTargets) {
    const left = leftOpen(target);
    if (left.length > 0) notes.push(`note: ${target.label} keeps ${countBoxes(left.length)} open`);
  }
  return notes;
}

/**
 * Does the work. `done` is the parsed done file and `comment` is the text of the closing comment.
 * It throws a Refusal before any write when a named box is missing. A call that fails throws an Error that says what was done.
 */
export function closeLoop({ issue, done, comment, dryRun, gh, log = console.log, verifyPass }) {
  // The recorded Ork Scrum pass is required: a caller that gives no check does not close anything
  if (typeof verifyPass !== "function") throw new Error("closeLoop needs verifyPass: an issue is never closed without a recorded Ork Scrum pass");
  // 1. Read. Nothing is written yet.
  const issueTarget = {
    label: `issue #${issue}`,
    edit: ["issue", "edit", String(issue)],
    data: readJson(gh, ["issue", "view", String(issue), "--json", ISSUE_FIELDS]),
    names: done.boxes,
  };
  const prTargets = done.prs.map((pr) => ({
    label: `PR #${pr.number}`,
    edit: ["pr", "edit", String(pr.number)],
    data: readJson(gh, ["pr", "view", String(pr.number), "--json", PR_FIELDS]),
    names: pr.boxes,
  }));
  // gh issue view also answers for the number of a PR, and gh issue close would close that PR
  const url = String(issueTarget.data.url ?? "");
  if (/\/pull\/\d+/.test(url)) throw new Refusal([`#${issue} is a pull request, not an issue (${url}). Name the issue with --issue, and its PRs in the done file`]);
  // 2. Check every named box in every body, then refuse all the problems at once
  const targets = [issueTarget, ...prTargets];
  for (const target of targets) {
    target.body = typeof target.data.body === "string" ? target.data.body : "";
    target.plan = planBoxes(target.body, target.names);
  }
  const problems = targets.flatMap((target) => problemsOf(target.label, target.plan));
  // 2b. The recorded Ork Scrum pass: a comment in the record format that the checks, run again read only, still give (scripts/github/ork-scrum.mjs).
  // An issue that is closed already is not closed again, so it needs no pass here.
  const alreadyClosed = String(issueTarget.data.state).toUpperCase() === "CLOSED";
  let pass = null;
  if (!alreadyClosed) {
    pass = verifyPass(issue);
    if (!pass.ok) problems.push(...pass.problems);
  }
  if (problems.length > 0) throw new Refusal(problems);

  const sameComment = (issueTarget.data.comments ?? []).some((existing) => normalizeLines(existing.body) === normalizeLines(comment));
  const closed = String(issueTarget.data.state).toUpperCase() === "CLOSED";
  const commentLines = comment.trimEnd().split(/\r?\n/);

  if (dryRun) {
    log(`close-loop dry run for issue #${issue} (${REPO}): nothing is written`);
    for (const target of targets) {
      log(`${target.label} "${truncate(String(target.data.title ?? ""), 80)}" is ${String(target.data.state).toUpperCase()}`);
      const { toTick, already } = target.plan;
      const rest = already.length > 0 ? ` (${already.length} already ticked)` : "";
      if (toTick.length === 0) log(`  nothing to tick${rest}`);
      else {
        log(`  would tick ${countBoxes(toTick.length)}${rest}:`);
        for (const box of toTick) log(`    [x] ${truncate(box.text)}`);
      }
    }
    for (const note of openNotes(issueTarget, prTargets)) log(note);
    if (sameComment) log(`The comment is on issue #${issue} already: it would not be posted again`);
    else log(`Would post a comment on issue #${issue} (${commentLines.length} lines, ${comment.length} characters). It starts: ${truncate(commentLines[0], 100)}`);
    if (pass) log(`Ork Scrum pass of #${issue} is recorded and holds: ref ${pass.record.ref}${pass.record.pr === null ? "" : `, closing PR #${pass.record.pr}`}`);
    log(closed ? `Issue #${issue} is closed already: it would not be closed again` : `Would close issue #${issue} as completed`);
    return { ticked: 0, bodies: 0, commented: false, closed: false };
  }

  // 3. Write. The order is fixed: the body of each PR, the body of the issue, the comment, the close.
  const doneSoFar = [];
  const step = (what, run) => {
    try {
      run();
    } catch (error) {
      const list = doneSoFar.length > 0 ? doneSoFar.join("; ") : "nothing";
      throw new Error(`${what} failed: ${error instanceof Error ? error.message : String(error)}. Done so far: ${list}. Run the same command again: it skips what is done.`);
    }
    doneSoFar.push(what);
    log(`done: ${what}`);
  };
  log(`close-loop for issue #${issue} (${REPO})`);
  for (const note of openNotes(issueTarget, prTargets)) log(note);
  let ticked = 0;
  let bodies = 0;
  for (const target of [...prTargets, issueTarget]) {
    const { toTick } = target.plan;
    if (toTick.length === 0) {
      log(`skip: ${target.label}: nothing to tick`);
      continue;
    }
    step(`${target.label}: ticked ${countBoxes(toTick.length)}`, () => gh([...target.edit, "--body-file", "-"], { input: tickBoxes(target.body, toTick) }));
    ticked += toTick.length;
    bodies += 1;
  }
  if (sameComment) log(`skip: issue #${issue}: the same comment is there already`);
  else step(`issue #${issue}: comment posted`, () => gh(["issue", "comment", String(issue), "--body-file", "-"], { input: comment }));
  if (closed) log(`skip: issue #${issue} is closed already`);
  else step(`issue #${issue}: closed as completed`, () => gh(["issue", "close", String(issue), "--reason", "completed"]));
  log(`close-loop: issue #${issue} is closed. ${countBoxes(ticked)} ticked in ${bodies} ${bodies === 1 ? "body" : "bodies"}.`);
  return { ticked, bodies, commented: !sameComment, closed: !closed };
}

// ---------------------------------------------------------------------------------------------------------------------

/** Reads the done file and the comment. Throws a Refusal when one is wrong. */
export function readInputs(donePath, readFile = (file) => readFileSync(file, "utf8")) {
  let text;
  try {
    text = readFile(donePath);
  } catch (error) {
    throw new Refusal([`cannot read the done file ${donePath}: ${error.message}`]);
  }
  const parsed = parseDone(text);
  if (parsed.error) throw new Refusal([parsed.error]);
  const commentPath = path.resolve(path.dirname(path.resolve(donePath)), parsed.done.comment);
  let comment;
  try {
    comment = readFile(commentPath);
  } catch (error) {
    throw new Refusal([`cannot read the closing comment ${commentPath}: ${error.message}`]);
  }
  const problems = checkComment(comment);
  if (problems.length > 0) throw new Refusal(problems);
  return { done: parsed.done, comment };
}

export function defaultDeps() {
  return { gh: makeGh(), verifyPass: (number) => verifyScrumPass(number, ghRunner()), readFile: (file) => readFileSync(file, "utf8"), log: (line) => console.log(line), error: (line) => console.error(line) };
}

/** Parses the command line, does the work, prints and returns the exit code. */
export function main(argv, deps = defaultDeps()) {
  const options = parseArgs(argv);
  if (options.help) {
    deps.log(USAGE);
    return 0;
  }
  if (options.error) {
    deps.error(`${options.error}\n${USAGE}`);
    return 2;
  }
  try {
    const inputs = readInputs(options.done, deps.readFile);
    closeLoop({ issue: options.issue, ...inputs, dryRun: options.dryRun, gh: deps.gh, log: deps.log, verifyPass: deps.verifyPass });
    return 0;
  } catch (error) {
    if (error instanceof Refusal) {
      for (const problem of error.problems) deps.error(`Refused: ${problem}`);
      deps.error("Nothing was written.");
      return 3;
    }
    deps.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** True when node started this file as the program, also through a symlink. */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exitCode = main(process.argv.slice(2));
