#!/usr/bin/env node
// The pre-work check: no build starts on an issue that has no breakdown. The issue must be open, must have a
// milestone, and must be either a sub-issue of an OPEN epic (the parent has the label type:epic) in the same milestone as the epic, or
// itself an issue with at least one linked sub-issue. A story in another milestone than its epic needs the marker line
// "Moved #<issue>: <reason>" on the epic or on the story (flow-gh.mjs).
//
// Usage: node scripts/github/pre-work-check.mjs <issue number>
// Run it with NODE_OPTIONS unset. It reads GitHub through `gh api` (reads only) and writes nothing.
//
// It prints one line for each of the 3 rules, "OK <rule>: ..." or "REFUSED <rule>: <reason>", and one last line with the verdict.
// There is no escape option: a refusal is solved by making the breakdown (docs/process/delivery-flow.md, section 6).
//
// Exit code: 0 when all 3 rules are OK (and every rule printed OK), 1 when a rule refused, 2 when gh failed, the answer cannot be
// read or the usage is wrong. Exit 2 never counts as a pass.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EPIC_LABEL, REPO, ReadError, firstLine, ghRunner, hasMarker, milestoneTitle, parseJson, readCommentBodies, readIssue, readParent } from "./flow-gh.mjs";

export { EPIC_LABEL, REPO, ReadError, ghRunner };
export const RULES = ["open", "milestone", "breakdown"];
export const USAGE = "Usage: node scripts/github/pre-work-check.mjs <issue number>";
const SECTION = "docs/process/delivery-flow.md, section 6";

function readSubIssueCount(run, number) {
  const answer = run(`repos/${REPO}/issues/${number}/sub_issues`);
  if (answer.status !== 0) throw new ReadError(`gh could not read the sub-issues of #${number}: ${firstLine(answer.stderr) || `exit ${answer.status}`}`);
  const list = parseJson(answer.stdout, `the sub-issues of #${number}`);
  if (!Array.isArray(list)) throw new ReadError(`the sub-issues answer for #${number} is not a list`);
  return list.length;
}

/**
 * Checks one issue. Returns { pass, rules: [{ rule, ok, text }] } with one entry for each of RULES, in order.
 * Throws ReadError when gh fails or an answer cannot be read.
 */
export function checkIssue(number, run = ghRunner()) {
  const issue = readIssue(run, number);
  const rules = [];
  if (issue.pull_request) rules.push({ rule: "open", ok: false, text: `#${number} is a pull request, not an issue` });
  else if (issue.state === "open") rules.push({ rule: "open", ok: true, text: `#${number} is open` });
  else rules.push({ rule: "open", ok: false, text: `#${number} is ${issue.state}, not open` });

  if (issue.milestone) rules.push({ rule: "milestone", ok: true, text: `milestone "${issue.milestone.title}"` });
  else rules.push({ rule: "milestone", ok: false, text: `#${number} has no milestone: every issue has one (flow work goes to "Platform: tooling and tests")` });

  const parent = readParent(run, number);
  const epicParent = parent && parent.labels.some((label) => label.name === EPIC_LABEL);
  if (epicParent && parent.state !== "open") {
    rules.push({ rule: "breakdown", ok: false, text: `the epic #${parent.number} is ${parent.state}: a story needs an open epic` });
  } else if (epicParent) {
    const own = milestoneTitle(issue);
    const theirs = milestoneTitle(parent);
    if (own !== null && own !== theirs && !hasMarker([...readCommentBodies(run, parent.number), ...readCommentBodies(run, number)], "moved", number)) {
      rules.push({ rule: "breakdown", ok: false, text: `the milestone "${own}" is not the milestone of the epic #${parent.number} (${theirs === null ? "none" : `"${theirs}"`}): put it in the milestone of the epic, or write the line "Moved #${number}: <reason>" on the epic or on the issue` });
    } else rules.push({ rule: "breakdown", ok: true, text: `sub-issue of the epic #${parent.number}` });
  } else {
    const subCount = readSubIssueCount(run, number);
    if (subCount > 0) rules.push({ rule: "breakdown", ok: true, text: `has ${subCount} linked sub-issue${subCount === 1 ? "" : "s"}` });
    else if (parent) rules.push({ rule: "breakdown", ok: false, text: `the parent #${parent.number} has no label ${EPIC_LABEL} and #${number} has no sub-issues: make the parent an epic or break #${number} down into sub-issues` });
    else rules.push({ rule: "breakdown", ok: false, text: `#${number} has no parent epic and no sub-issues: make the breakdown (an epic with sub-issues) before the work` });
  }
  return { pass: rules.every((r) => r.ok), rules };
}

/** Parses the command line: { number } or { error }. */
export function parseArgs(argv) {
  if (argv.length !== 1) return { error: "give exactly one issue number" };
  if (!/^[1-9][0-9]*$/.test(argv[0])) return { error: `the issue must be a whole number, got: ${argv[0]}` };
  return { number: Number(argv[0]) };
}

/** Runs the check and prints it. Returns the exit code. */
export function main(argv, { run = ghRunner(), log = (line) => console.log(line), error = (line) => console.error(line) } = {}) {
  const options = parseArgs(argv);
  if (options.error) {
    error(`${options.error}\n${USAGE}`);
    return 2;
  }
  let result;
  try {
    result = checkIssue(options.number, run);
  } catch (caught) {
    error(`ERROR pre-work check of #${options.number}: ${caught instanceof Error ? caught.message : String(caught)}. This is not a pass.`);
    return 2;
  }
  // Never a silent pass: every rule prints a line, and a pass needs an OK line for every rule
  if (result.rules.length !== RULES.length || !RULES.every((rule, i) => result.rules[i].rule === rule)) {
    error(`ERROR pre-work check of #${options.number}: the check did not judge every rule. This is not a pass.`);
    return 2;
  }
  for (const r of result.rules) log(`${r.ok ? "OK" : "REFUSED"} ${r.rule}: ${r.text}`);
  if (result.pass) {
    log(`Pre-work check passed for #${options.number}.`);
    return 0;
  }
  log(`Pre-work check REFUSED for #${options.number}: do not start the work. Make the breakdown first (${SECTION}).`);
  return 1;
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
