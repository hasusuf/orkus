#!/usr/bin/env node
// The merge check: the step before `gh pr merge`. A PR with "Closes #N" closes the issue at the merge, and close-loop.mjs never sees an
// issue that is closed already, so the lines have to be checked BEFORE the merge. The repo has no CI, so this script is the enforcement, and the
// orchestrator runs it before every `gh pr merge` (docs/process/delivery-flow.md, section 8). The rules are the table of docs/process/evidence-rules.md,
// read as data from evidence-rules.mjs: the class of each changed path (a rename counts under both names), the target of the PR, and the lines of its row.
//
// Usage: node scripts/github/merge-check.mjs <pr number>
// Run it with NODE_OPTIONS unset, in a clone that has origin/main (it fetches a missing commit, and a commit that is still missing is exit 2). It reads
// GitHub through `gh api` and git locally, and writes nothing.
//
// The PR must be open and must name an issue in its title or body ("Closes #N", also fixes and resolves, or "Refs #N"). Then:
//   - A PR into main that closes an issue (the merge closes it): the Ork Scrum record of that issue must be valid for this PR, and the checks are run again.
//   - Any other PR: the lines of its row (Tests, Judge, Security, Gates, QA, Designer, Second reviewer, by its classes and its target), each naming THIS PR
//     with `#<pr>`, on its own head, with no squash carry. A PR into a milestone branch has only its own lines. An app code PR into main must contain origin/main.
//   - The milestone PR (head branch milestone/<slug> into main) also takes the range check R.
//
// It prints one line for each issue, "OK #N: ..." or "REFUSED #N: ...", and one last line. Exit code: 0 when every issue is OK, 1 when one refused, 2 when
// gh or git fails, an answer cannot be read, a commit is missing or the usage is wrong. Exit 2 is never a pass.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { REPO, ReadError, ghRunner, readObject } from "./flow-gh.mjs";
import { mergeEvidence, verifyPass } from "./ork-scrum.mjs";

export { ghRunner };
export const USAGE = "Usage: node scripts/github/merge-check.mjs <pr number>";
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[:\s]+#(\d+)/gi;
const REFS = /\bRefs?:?\s+#(\d+)/gi;

/** The issues that a PR text closes and the ones it only names. */
export function issuesOf(text) {
  const closes = new Set([...text.matchAll(CLOSING)].map((m) => Number(m[1])));
  const refs = new Set([...text.matchAll(REFS)].map((m) => Number(m[1])).filter((n) => !closes.has(n)));
  return { closes: [...closes].sort((a, b) => a - b), refs: [...refs].sort((a, b) => a - b) };
}

/** Checks a PR. Returns { pass, lines }. Throws ReadError when gh or git fails or an answer cannot be read. `git` is for a test. */
export function checkPr(number, run = ghRunner(), git) {
  const pr = readObject(run, `repos/${REPO}/pulls/${number}`, `PR #${number}`);
  if (pr.number !== number || typeof pr.state !== "string" || (pr.merged_at !== null && typeof pr.merged_at !== "string") || !pr.base || typeof pr.base.ref !== "string") throw new ReadError(`the answer for PR #${number} cannot be read`);
  if (pr.state !== "open" || pr.merged_at !== null) return { pass: false, lines: [`REFUSED pr: PR #${number} is not open (${pr.merged_at !== null ? "merged" : pr.state}): there is nothing to merge`] };
  const { closes, refs } = issuesOf(`${pr.title ?? ""}\n${pr.body ?? ""}`);
  if (closes.length === 0 && refs.length === 0) return { pass: false, lines: [`REFUSED pr: PR #${number} names no issue: write "Closes #<issue>" or "Refs #<issue>" in its body, so that the issue it belongs to can be checked`] };
  const intoMain = pr.base.ref === "main";
  const lines = [];
  let pass = true;
  const refuse = (issue, text) => {
    pass = false;
    lines.push(`REFUSED #${issue}: ${text}`);
  };
  let evidence = null;
  for (const issue of [...closes, ...refs]) {
    if (closes.includes(issue) && intoMain) {
      // The merge closes the issue: the record is needed, and its re-run checks the lines of every PR of the issue
      const result = verifyPass(issue, run, { pr: number, git });
      if (!result.ok) result.problems.forEach((problem) => refuse(issue, problem));
      else lines.push(`OK #${issue}: the Ork Scrum pass is recorded for PR #${number} (ref ${result.record.ref}) and the checks still give it`);
      continue;
    }
    evidence = evidence ?? mergeEvidence(run, number, { git });
    if (evidence.ok) lines.push(`OK #${issue}: the lines of the table for PR #${number}: ${evidence.text}`);
    else refuse(issue, `the lines of the table for PR #${number} are not complete: ${evidence.text}`);
  }
  return { pass, lines };
}

/** @param {string[]} argv @param {{ run?: Function, log?: (line: string) => void, error?: (line: string) => void, git?: any }} [deps] */
export function main(argv, { run = ghRunner(), log = (line) => console.log(line), error = (line) => console.error(line), git } = {}) {
  if (argv.length !== 1 || !/^[1-9][0-9]*$/.test(argv[0])) {
    error(`give exactly one PR number\n${USAGE}`);
    return 2;
  }
  const number = Number(argv[0]);
  let result;
  try {
    result = checkPr(number, run, git);
  } catch (caught) {
    error(`ERROR merge check of PR #${number}: ${caught instanceof Error ? caught.message : String(caught)}. This is not a pass.`);
    return 2;
  }
  for (const line of result.lines) log(line);
  log(result.pass ? `Merge check passed for PR #${number}. You may run gh pr merge.` : `Merge check REFUSED for PR #${number}: do not merge. Record the Ork Scrum pass first (docs/process/delivery-flow.md, section 6, the order at closing).`);
  return result.pass ? 0 : 1;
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
