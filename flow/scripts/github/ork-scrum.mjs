#!/usr/bin/env node
// Ork Scrum: the required gate at done time. No story is closed, no epic is closed and no release is signed off
// until Ork Scrum has checked that the GitHub structure matches the decision, and has recorded a pass on the issue. It is the partner of
// the pre-work check at the start (scripts/github/pre-work-check.mjs). It runs on demand, at done time only. It has no schedule, no hook
// and no background run: the orchestrator calls it by hand. scripts/github/close-loop.mjs refuses to close an issue without a pass
// that this script recorded (it re-runs the checks, read only, and compares the checksum).
//
// Three forms. Run with NODE_OPTIONS unset:
//   node scripts/github/ork-scrum.mjs <issue>                                 check only, writes nothing
//   node scripts/github/ork-scrum.mjs <issue> --ready                         the run BEFORE the second reviewer's Garden review (below)
//   node scripts/github/ork-scrum.mjs <issue> --pr <n> --record --ref <ref>   the PR that is about to merge is the closing PR
//   node scripts/github/ork-scrum.mjs --release <tag, commit or base..head> [--record]   the sign-off of a release (every PR in the range)
// The checks only read GitHub (`gh api` GET calls). With --record and a pass it posts ONE comment per issue, with the fixed line
//   Scrum-Record: issue=<n> ref=<ref> pr=<n or none> checksum=<sha256>
// (see passComment). That comment is the only write. There is no option that skips a check.
//
// AN EPIC closed by its milestone PR: the stories first, then the epic. The epic needs no Judge line on the milestone head (nothing judges it); it
// needs the recorded pass of each story (a ref that is the head or an ancestor of it) and, on the head, Security, QA, Gates, the designer for UI paths,
// and the second reviewer's line. See epicProblems.
//
// THE SECOND REVIEWER is optional: the field secondReviewer of .github/project.json (true or false, false when it is missing). Without one no line
// "Second reviewer: ..." is needed, and the newest QA line names the build, for a PR, a milestone and a release. What is said below about the second
// reviewer holds only for a project that has one. Without one the final run follows the READY run at once.
//
// TWO RUNS. Ork Scrum runs twice:
//   1. --ready, before the Garden review: the structure and the Judge, Security, QA and Gates lines (9 of 9), on one build. The build is the commit of the
//      QA run on Garden (for a slice story, the lines of the slice name the slice head and the squash merge of its PR carries them into that build). The second
//      reviewer's line is not needed yet. It is read only and records NOTHING: it prints "Ork Scrum: READY FOR REVIEW", never PASS, and
//      with --record it exits 2 and posts nothing. The review-request cites this output, and the review starts only from a READY state.
//   2. the final run, after "Second reviewer: APPROVED <commit> <Garden tag> <source>" and before the merge: the full definition of done,
//      all five lines, and --record posts "Ork Scrum: PASS". A fix after the review that changes app code voids the approval: a new
//      Garden build, a new review and a new final run (only a test-only successor of the approved build skips that, as P2-H2 checks).
//
// ORDER AT CLOSING (docs/process/delivery-flow.md, section 6): run Ork Scrum and record the pass FIRST, then merge or close. A PR with
// "Closes #N" closes the issue at the merge, so the pass must be on the issue before the merge. --pr <n> names that closing PR: it
// must name the issue, be a PR that is merged, or an open one that is not a draft, has no review that asks for changes and is
// mergeable (mergeable_state clean). Without --pr, an open PR that names the issue refuses.
//
// The 5 checks, one output line each, "OK <check>: ..." or "REFUSED <check>: <reason>":
//   milestone     the issue has a milestone
//   breakdown     the issue is a sub-issue of an epic (the parent has the label type:epic) in the SAME milestone (or the marker line
//                 "Moved #<issue>: <reason>" is on the epic or on the issue), or it has sub-issues of its own
//   children      for each sub-issue: it is in the milestone of the issue, or the marker line "Moved #<sub>: <reason>" is on the issue
//                 or on the sub-issue; and it is closed, or the marker line "Carried over #<sub>: <reason>" is on the issue or on the
//                 sub-issue. The marker lines start the line and have this exact format. Words in a sentence count for nothing.
//   parent        the parent, if any, is not closed while this issue is open
//   pull-request  at least one merged PR names the issue (a cross reference whose title or body has #<issue>), or the named --pr is
//                 ok, or the issue is an epic (it has sub-issues), or the issue has the marker line "No code: <reason>" in a comment or
//                 in its body. A PR that was closed with no merge does not count. An open PR other than --pr refuses.
//
//   evidence      the work has the lines of its kind: the table of docs/process/evidence-rules.md, read as data from evidence-rules.mjs. Each PR of the issue
//                 takes the lines of its classes and its target, naming THAT PR: "<Name>: <verdict> #<pr> <commit> [<Garden tag>] <source>" for Judge,
//                 Security, Gates, Tests, QA, Designer and Second reviewer, on its own head; the Garden lines name the build PR once for the issue. A line in an
//                 edited comment, or by a non-collaborator, does not count; a line is a claimed verdict with its source, and the source is never opened.
//                 The fit of a line to a commit compares trees through a local git (it fetches a missing commit, and a commit still missing is exit 2).
//                 A milestone PR takes the range check R, and with the epic path (a story has its pass in the head) it needs no Judge line on the head.
//
// Exit code: 0 when every check is OK, 1 when a check refused, 2 when gh fails, an answer cannot be read or the usage is wrong. Exit 2
// is never a pass, and a pass needs an OK line for every check.

import { createHash } from "node:crypto";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { projectRoot } from "./project-root.mjs";
import { LINES, classify, driftOk, gardenProblems, isMilestonePr, kindOf, parseLines, prLineProblems, rangeCheck, realGit, requiredLines } from "./evidence-rules.mjs";
import { EPIC_LABEL, REPO, ReadError, firstLine, ghRunner, hasMarker, hasSecondReviewer, milestoneTitle, readCommentBodies, readComments, readIssue, readList, readObject, readParent } from "./flow-gh.mjs";

export { EPIC_LABEL, REPO, ReadError, ghRunner };
export const CHECKS = ["milestone", "breakdown", "children", "parent", "pull-request", "evidence"];
export const PASS_TITLE = "Ork Scrum: PASS";
export const USAGE = [
  "Usage: node scripts/github/ork-scrum.mjs <issue number> [--pr <number>] [--record --ref <commit or release>]",
  "       node scripts/github/ork-scrum.mjs <issue number> --ready   (before the second reviewer's review: reads only, records nothing)",
  "       node scripts/github/ork-scrum.mjs --release <tag, commit or base..head> [--record]",
].join("\n");

const mentions = (text, number) => new RegExp(`#${number}(?!\\d)`).test(text);

// ---------------------------------------------------------------------------------------------------------------------
// The pull requests of an issue

function readPull(run, number) {
  const pr = readObject(run, `repos/${REPO}/pulls/${number}`, `PR #${number}`);
  if (pr.number !== number || typeof pr.state !== "string" || (pr.merged_at !== null && typeof pr.merged_at !== "string")) throw new ReadError(`the answer for PR #${number} cannot be read`);
  return pr;
}

/** The PRs that name the issue: cross references whose title or body holds #<issue>. Returns [{ number, state, merged }]. */
function readNamingPulls(run, number) {
  const events = readList(run, `repos/${REPO}/issues/${number}/timeline`, `the timeline of #${number}`);
  const seen = new Set();
  const prs = [];
  for (const event of events) {
    const source = event && event.event === "cross-referenced" && event.source && event.source.issue;
    if (!source || !source.pull_request || !Number.isInteger(source.number) || seen.has(source.number)) continue;
    seen.add(source.number);
    const pr = readPull(run, source.number);
    if (!mentions(`${pr.title ?? ""}\n${pr.body ?? ""}`, number)) continue;
    prs.push({ number: pr.number, state: pr.state, merged: pr.merged_at !== null, head: pr.head && typeof pr.head.sha === "string" ? pr.head.sha : null, merge: typeof pr.merge_commit_sha === "string" ? pr.merge_commit_sha : null, base: pr.base && typeof pr.base.ref === "string" ? pr.base.ref : null, headRef: pr.head && typeof pr.head.ref === "string" ? pr.head.ref : null });
  }
  return prs;
}

/** The latest review of each person: true when none of them asks for changes. Returns { blocked, approved }. */
function readReviewState(run, number) {
  const reviews = readList(run, `repos/${REPO}/pulls/${number}/reviews`, `the reviews of PR #${number}`);
  const latest = new Map();
  for (const review of reviews) {
    if (!review || typeof review.state !== "string" || !review.user || typeof review.user.login !== "string") throw new ReadError(`a review of PR #${number} cannot be read`);
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    latest.set(review.user.login, review.state);
  }
  const states = [...latest.values()];
  return { blocked: states.includes("CHANGES_REQUESTED"), approved: states.filter((s) => s === "APPROVED").length };
}

/** The closing PR of --pr: { ok, text }. It must name the issue, and be merged or ready to merge. */
function judgeClosingPull(run, issueNumber, prNumber) {
  const pr = readPull(run, prNumber);
  if (!mentions(`${pr.title ?? ""}\n${pr.body ?? ""}`, issueNumber)) return { ok: false, text: `PR #${prNumber} does not name #${issueNumber} in its title or body` };
  if (pr.merged_at !== null) return { ok: true, text: `the closing PR #${prNumber} is merged` };
  if (pr.state !== "open") return { ok: false, text: `the closing PR #${prNumber} was closed with no merge` };
  if (pr.draft === true) return { ok: false, text: `the closing PR #${prNumber} is a draft` };
  const reviews = readReviewState(run, prNumber);
  if (reviews.blocked) return { ok: false, text: `the closing PR #${prNumber} has a review that asks for changes` };
  if (pr.mergeable === null || pr.mergeable === undefined || typeof pr.mergeable_state !== "string") throw new ReadError(`GitHub has not worked out if PR #${prNumber} can merge: run it again in a moment`);
  if (pr.mergeable !== true || !["clean", "has_hooks"].includes(pr.mergeable_state)) return { ok: false, text: `the closing PR #${prNumber} is not ready to merge (mergeable ${pr.mergeable}, state ${pr.mergeable_state})` };
  return { ok: true, text: `the closing PR #${prNumber} is open and ready to merge (${reviews.approved} approving review${reviews.approved === 1 ? "" : "s"}, none asks for changes)` };
}

// ---------------------------------------------------------------------------------------------------------------------
// The evidence (docs/process/evidence-rules.md; the table is data in evidence-rules.mjs)

const REPO_ROOT = projectRoot();
let defaultGit = null;
/** For a test: the git that the checks use when the caller gives none. */
export function useGit(git) {
  defaultGit = git;
}
const gitOf = (git) => git ?? defaultGit ?? (defaultGit = realGit(REPO_ROOT));

/** The paths that a PR changes, with the old name of each renamed file. */
export function readPullFiles(run, number) {
  const names = [];
  for (const file of readList(run, `repos/${REPO}/pulls/${number}/files`, `the files of PR #${number}`)) {
    if (!file || typeof file.filename !== "string") throw new ReadError(`a file of PR #${number} cannot be read`);
    names.push(file.filename);
    if (typeof file.previous_filename === "string") names.push(file.previous_filename);
  }
  return names;
}

/** A PR as the rules need it: number, state, head, merge commit, base, head branch and the paths it changes. */
function pullFacts(run, number) {
  const pr = readPull(run, number);
  if (!pr.head || typeof pr.head.sha !== "string") throw new ReadError(`the answer for PR #${number} has no head commit`);
  return { number: pr.number, state: pr.state, merged: pr.merged_at !== null, head: pr.head.sha, merge: typeof pr.merge_commit_sha === "string" ? pr.merge_commit_sha : null, base: pr.base && typeof pr.base.ref === "string" ? pr.base.ref : "main", headRef: pr.head.ref ?? null, text: `${pr.title ?? ""}\n${pr.body ?? ""}`, names: readPullFiles(run, number) };
}

/** The milestone PR of a milestone branch: the PR with that head branch into main. The OPEN one wins; else the first one that is listed (merged). Or null. */
function milestonePrOf(run, branch) {
  const list = readList(run, `repos/${REPO}/pulls?state=all&base=main&head=${encodeURIComponent(`${REPO.split("/")[0]}:${branch}`)}`, `the milestone PR of ${branch}`).filter((p) => p && Number.isInteger(p.number));
  const found = list.find((p) => p.state === "open") ?? list[0];
  return found ? found.number : null;
}

/**
 * The commit of main, read from GitHub (a stale local origin/main would let a PR that is behind the real main pass): the local clone must hold it, so
 * it is fetched, and a failure is an error (exit 2), never a pass. The base check C9 and the range check R use this commit, not the local ref.
 */
export function mainShaOf(run, git) {
  const ref = readObject(run, `repos/${REPO}/git/ref/heads/main`, "the commit of main");
  const sha = ref.object && ref.object.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new ReadError("the answer for the commit of main has no sha");
  git.need(sha);
  return sha;
}

const loadLines = (run, numbers) => parseLines([...new Set(numbers)].flatMap((n, at) => readComments(run, n).map((c) => ({ ...c, order: at * 1_000_000 + c.index }))));

/**
 * The evidence of a set of PRs, by the table. stage is "merge" (merge-check), "ready" or "pass". Each PR takes the lines of its classes and its target,
 * naming THIS PR on its own head. The Garden lines (QA, the designer, the second reviewer) are needed once for each build PR: the PR itself into main, or
 * the milestone PR for a slice merged into a milestone. A merged app PR whose merge commit is not in the build is stale. The milestone PR takes the
 * range check R, and with the epic path it needs no Judge line on its head. Returns { ok, text, stable }.
 */
function evidenceCheck({ run, git, prs, stage, extraSources = [], epicPath = false }) {
  const problems = [];
  const hasSecond = hasSecondReviewer();
  const milestoneBuilds = new Map();
  const infos = prs.map((p) => ({ ...p, kind: kindOf({ names: p.names, base: p.base, headRef: p.headRef, epicPath }) }));
  // The Garden lines of a slice come with the milestone build, so the milestone PR is looked up for READY and PASS, not at the merge of the slice
  if (stage !== "merge") for (const p of infos) if (p.kind.target === "milestone" && classify(p.names).app) milestoneBuilds.set(p.base, milestonePrOf(run, p.base));
  const sources = [...prs.map((p) => p.number), ...[...milestoneBuilds.values()].filter((n) => n !== null), ...extraSources];
  const lines = loadLines(run, sources);
  for (const p of infos) git.ensurePrHead?.(p.number, p.head);
  let mainSha = null;
  const mainOf = () => (mainSha ??= mainShaOf(run, git));
  const groups = new Map();
  let applicable = false;
  for (const p of infos) {
    const req = requiredLines(p.kind.classes, p.kind.target, stage, hasSecond);
    if (!req.applicable) continue;
    applicable = true;
    const names = p.kind.id === "i" ? req.pr.filter((n) => n !== "judge") : req.pr;
    problems.push(...prLineProblems({ lines, pr: p.number, head: p.head, names, git }));
    if (p.kind.target === "main" && (p.kind.classes.has("A") || p.kind.classes.has("U"))) {
      if (p.kind.target === "main" && !git.isAncestor(mainOf(), p.head)) problems.push(`PR #${p.number} is behind main: its head does not contain the current main (${mainOf().slice(0, 12)}), so what was reviewed is not what will merge`);
      const g = groups.get(p.number) ?? { buildPr: p.number, ui: false, heads: [], merged: [], second: req.second, gates: false };
      g.ui = g.ui || p.kind.classes.has("U");
      g.heads.push(p.head);
      groups.set(p.number, g);
    } else if (p.kind.target === "milestone" && classify(p.names).app) {
      const buildPr = milestoneBuilds.get(p.base);
      if (stage !== "merge") {
        const g = groups.get(`m:${p.base}`) ?? { buildPr, ui: false, heads: [], merged: [], second: hasSecond, gates: true };
        g.ui = g.ui || p.kind.classes.has("U");
        if (p.merged) g.merged.push(p);
        groups.set(`m:${p.base}`, g);
      }
    }
    if (p.kind.id === "i" || p.kind.id === "i2") {
      problems.push(...rangeProblems({ run, git, milestonePr: p, lines, main: mainOf() }));
    }
  }
  if (!applicable) return { ok: true, text: "no second review for this kind: it needs no Garden lines", stable: `evidence:none` };
  let build = null;
  for (const g of groups.values()) {
    if (g.buildPr === null) {
      problems.push("the slice PRs of this issue went into a milestone branch that has no milestone PR into main yet: open it, so that the Garden lines have a PR to name");
      continue;
    }
    const names = ["qa", ...(g.ui ? ["designer"] : []), ...(g.gates ? ["gates"] : [])];
    const result = gardenProblems({ lines, buildPr: g.buildPr, names, second: stage !== "ready" && g.second, git, heads: g.heads });
    problems.push(...result.problems);
    build = build ?? result.build;
    if (result.build !== null) {
      for (const m of g.merged) {
        if (!m.merge) problems.push(`PR #${m.number} is merged and has app code, but its merge commit is not known`);
        else if (!(m.merge === result.build || git.isAncestor(m.merge, result.build))) problems.push(`PR #${m.number} (merge commit ${m.merge.slice(0, 12)}) is not part of the ${stage === "ready" ? "reviewed" : "approved"} build ${result.build.slice(0, 12)}`);
      }
    }
  }
  const stable = `evidence:${build === null ? "none" : build.slice(0, 12)}`;
  if (problems.length > 0) return { ok: false, text: problems.join("; "), stable };
  return { ok: true, text: `the lines of the table are recorded for ${infos.filter((p) => requiredLines(p.kind.classes, p.kind.target, stage).applicable).map((p) => `PR #${p.number} (${p.kind.id})`).join(", ")}${build ? `, build ${build.slice(0, 12)}` : ""}: claimed verdicts with their source, which the tool does not open`, stable };
}

/** The range check R for a milestone PR (rows i and i2), with the lines read from GitHub. */
function rangeProblems({ run, git, milestonePr, lines, main }) {
  const branch = milestonePr.headRef;
  const squashProblems = (commit) => {
    const list = readList(run, `repos/${REPO}/commits/${commit}/pulls`, `the PRs of the commit ${commit}`);
    const q = list.find((x) => x && typeof x.merged_at === "string" && x.merge_commit_sha === commit && x.base && x.base.ref === branch);
    if (!q) return null;
    const facts = pullFacts(run, q.number);
    const names = requiredLines(kindOf({ names: facts.names, base: facts.base, headRef: facts.headRef }).classes, "milestone", "merge").pr;
    // The lines of a PR are on the PR or on the issue that it names
    const named = [...facts.text.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
    return prLineProblems({ lines: loadLines(run, [q.number, ...named]), pr: q.number, head: facts.head, names, git });
  };
  const milestoneLines = (commit) => ["judge", "security"].every((name) => lines.some((l) => l.name === name && l.pr === milestonePr.number && l.verdict === LINES[name].ok && (commit.startsWith(l.commit) || l.commit.startsWith(commit))));
  return rangeCheck({ git, head: milestonePr.head, main, squashProblems, milestoneLines });
}

/** The evidence of one PR at merge-check, for the issue it names: stage "merge", with no squash carry. Used by merge-check.mjs. */
export function mergeEvidence(run, number, { git } = {}) {
  const g = gitOf(git);
  const facts = pullFacts(run, number);
  return evidenceCheck({ run, git: g, prs: [facts], stage: "merge", extraSources: [] });
}

// ---------------------------------------------------------------------------------------------------------------------
// The checks

/**
 * The sub-issues of an epic that is closed by its milestone PR, in the order stories first, then the epic. Each story is closed with a valid
 * recorded Ork Scrum pass whose ref is a commit that is the milestone head or an ancestor of it, or it is out of the epic's delivery (a "Moved" line
 * on the epic or the story, an open story with a "Carried over" line, or a "No code:" line). In the READY run a story may also be open or closed
 * with its own READY lines complete: its pass comes after the second reviewer's approval, so before the epic's own pass.
 */
function epicProblems(run, git, number, subs, build, ready, epicComments, epicIssue) {
  const problems = [];
  for (const sub of subs) {
    const texts = [...epicComments, ...readCommentBodies(run, sub.number)];
    const moved = milestoneTitle(sub) !== milestoneTitle(epicIssue) && hasMarker(texts, "moved", sub.number);
    if (moved) continue;
    if (sub.state !== "closed" && hasMarker(texts, "carried", sub.number)) continue;
    if (ready && scrumIssue(sub.number, run, { ready: true, git }).pass) continue;
    if (sub.state !== "closed") {
      problems.push(`story #${sub.number} is open: close it with its own pass first (stories first, then the epic), or write "Carried over #${sub.number}: <reason>"`);
      continue;
    }
    const subIssue = readIssue(run, sub.number);
    if (hasMarker([subIssue.body ?? "", ...texts], "nocode", sub.number)) continue;
    const verdict = verifyPass(sub.number, run, { git });
    if (!verdict.ok) {
      problems.push(`story #${sub.number} has no valid recorded pass: ${verdict.problems[0]}`);
      continue;
    }
    const ref = verdict.record.ref;
    if (!/^[0-9a-f]{7,40}$/.test(ref)) {
      problems.push(`the recorded pass of story #${sub.number} has the ref "${ref}", which is not a commit: the epic needs a commit in the milestone head`);
      continue;
    }
    if (!(build.startsWith(ref) || ref.startsWith(build) || git.isAncestor(ref, build))) problems.push(`the recorded pass of story #${sub.number} names the commit ${ref.slice(0, 12)}, which is not part of the milestone head ${build.slice(0, 12)}`);
  }
  return problems;
}

/**
 * True when the epic path applies (section 5): some story has a recorded pass whose ref is M or an ancestor of M. In the READY run no story has its pass
 * yet (the passes come after the second reviewer's approval), so a story whose own READY lines are complete counts (a point where this code reads the
 * table for READY: section 5 names only the recorded pass).
 */
function hasStoryPassInHead(run, git, subs, head, ready) {
  return subs.some((sub) => {
    if (ready && scrumIssue(sub.number, run, { ready: true, git }).pass) return true;
    if (sub.state !== "closed") return false;
    const verdict = verifyPass(sub.number, run, { git });
    if (!verdict.ok) return false;
    const ref = verdict.record.ref;
    return /^[0-9a-f]{7,40}$/.test(ref) && (head.startsWith(ref) || ref.startsWith(head) || git.isAncestor(ref, head));
  });
}

/**
 * Checks one issue. Returns { pass, checks: [{ check, ok, text, stable }] } with one entry for each of CHECKS, in order. `stable` is the
 * part of a check that does not change when a PR merges or an issue closes: the checksum of a pass is made from it.
 * Throws ReadError when gh fails or an answer cannot be read.
 * @param {number} number
 * @param {Function} [run]
 * @param {{ pr?: number | null, ready?: boolean, git?: any }} [options]
 */
export function scrumIssue(number, run = ghRunner(), { pr = null, ready = false, git: gitIn } = {}) {
  const git = gitOf(gitIn);
  const issue = readIssue(run, number);
  const checks = [];
  const add = (check, ok, text, stable) => checks.push({ check, ok, text, stable });
  const mine = milestoneTitle(issue);

  if (issue.milestone) add("milestone", true, `milestone "${mine}"`, `milestone:${mine}`);
  else add("milestone", false, `#${number} has no milestone`, "milestone:none");

  const parent = readParent(run, number);
  const subs = readList(run, `repos/${REPO}/issues/${number}/sub_issues`, `the sub-issues of #${number}`);
  for (const sub of subs) {
    if (!Number.isInteger(sub.number) || typeof sub.state !== "string" || sub.milestone === undefined) throw new ReadError(`a sub-issue of #${number} cannot be read`);
  }
  const ownComments = () => readCommentBodies(run, number);
  const epicParent = parent && parent.labels.some((l) => l.name === EPIC_LABEL);
  if (epicParent) {
    const theirs = milestoneTitle(parent);
    if (mine !== null && mine !== theirs && !hasMarker([...readCommentBodies(run, parent.number), ...ownComments()], "moved", number)) {
      add("breakdown", false, `the milestone "${mine}" is not the milestone of the epic #${parent.number} (${theirs === null ? "none" : `"${theirs}"`}): put it in the milestone of the epic, or write the line "Moved #${number}: <reason>" on the epic or on the issue`, `epic:${parent.number}`);
    } else add("breakdown", true, `sub-issue of the epic #${parent.number}`, `epic:${parent.number}`);
  } else if (subs.length > 0) add("breakdown", true, `has ${subs.length} linked sub-issue${subs.length === 1 ? "" : "s"}`, `subs:${subs.map((s) => s.number).sort((a, b) => a - b).join(",")}`);
  else if (parent) add("breakdown", false, `the parent #${parent.number} has no label ${EPIC_LABEL} and #${number} has no sub-issues`, `parent:${parent.number}`);
  else add("breakdown", false, `#${number} has no parent epic and no sub-issues`, "breakdown:none");

  if (subs.length === 0) add("children", true, "no sub-issues to check", "children:none");
  else {
    const parentComments = ownComments();
    const problems = [];
    for (const sub of subs) {
      const own = milestoneTitle(sub);
      const needsMove = own !== mine;
      const needsCarry = sub.state !== "closed";
      if (!needsMove && !needsCarry) continue;
      const texts = [...parentComments, ...readCommentBodies(run, sub.number)];
      if (needsMove && !hasMarker(texts, "moved", sub.number)) {
        problems.push(`#${sub.number} is in ${own ? `milestone "${own}"` : "no milestone"} and the line "Moved #${sub.number}: <reason>" is on neither #${number} nor #${sub.number}`);
      }
      // In the READY run an open story is fine when its own READY lines are complete: its PASS comes after the second reviewer's approval, in the final run
      if (needsCarry && !hasMarker(texts, "carried", sub.number) && !(ready && scrumIssue(sub.number, run, { ready: true, git }).pass)) {
        problems.push(`#${sub.number} is ${sub.state} and the line "Carried over #${sub.number}: <reason>" is on neither #${number} nor #${sub.number}`);
      }
    }
    const stable = `children:${subs.map((s) => `${s.number}@${milestoneTitle(s)}`).sort().join(",")}`;
    if (problems.length > 0) add("children", false, problems.join("; "), stable);
    else add("children", true, `${subs.length} sub-issue${subs.length === 1 ? "" : "s"} in order`, stable);
  }

  if (!parent) add("parent", true, "no parent", "parent:none");
  else if (parent.state === "closed" && issue.state === "open") add("parent", false, `the parent #${parent.number} is closed but #${number} is open`, `parent:${parent.number}`);
  else add("parent", true, `the parent #${parent.number} is ${parent.state}, #${number} is ${issue.state}`, `parent:${parent.number}`);

  const naming = readNamingPulls(run, number);
  const open = naming.filter((p) => p.state === "open" && p.number !== pr);
  const merged = naming.filter((p) => p.merged);
  const counted = [...new Set([...merged.map((p) => p.number), ...(pr === null ? [] : [pr])])].sort((a, b) => a - b);
  const stable = `pr:${counted.join(",") || "none"}`;
  let pullKind = "pr";
  if (open.length > 0) add("pull-request", false, `PR #${open.map((p) => p.number).join(", #")} names #${number} and is not merged${pr === null ? ": name the closing PR with --pr <number>" : ""}`, stable);
  else if (pr !== null) {
    const judged = judgeClosingPull(run, number, pr);
    add("pull-request", judged.ok, judged.text, stable);
  } else if (merged.length > 0) add("pull-request", true, `merged PR ${merged.map((p) => `#${p.number}`).join(", ")}`, stable);
  else if (subs.length > 0) {
    pullKind = counted.length > 0 ? "pr" : "epic";
    add("pull-request", true, "an epic: its sub-issues carry the PRs", stable);
  }
  else if (hasMarker([issue.body ?? "", ...ownComments()], "nocode", number)) {
    pullKind = "nocode";
    add("pull-request", true, 'no code: the line "No code: <reason>" is on the issue', stable);
  }
  else {
    const closedOnly = naming.filter((p) => p.state === "closed" && !p.merged);
    add("pull-request", false, `no merged PR names #${number}${closedOnly.length > 0 ? ` (PR #${closedOnly.map((p) => p.number).join(", #")} was closed with no merge)` : ""}: merge the PR, or write the line "No code: <reason>" on the issue`, stable);
  }

  // The evidence by the table (docs/process/evidence-rules.md). A "No code" issue (no PR names it) and an issue with sub-issues and no PR of its own need none.
  if (pullKind === "nocode") add("evidence", true, "no code: no review evidence is needed", "evidence:nocode");
  else if (pullKind === "epic") add("evidence", true, "an issue with no PR of its own: its sub-issues carry the evidence", "evidence:epic");
  else {
    const stage = ready ? "ready" : "pass";
    const prs = counted.map((n) => {
      const known = naming.find((p) => p.number === n);
      return pullFacts(run, known ? known.number : n);
    });
    // A milestone PR takes the epic path (row i) when some story has a recorded pass in its head; otherwise it is a whole diff for the judge (row i2).
    // The label type:epic never selects a row.
    const milestonePr = prs.find((p) => isMilestonePr(p.headRef, p.base));
    const epicPath = Boolean(milestonePr) && subs.length > 0 && hasStoryPassInHead(run, git, subs, milestonePr.head, ready);
    const judged = evidenceCheck({ run, git, prs, stage, extraSources: [number], epicPath });
    if (epicPath && judged.ok) {
      const stories = epicProblems(run, git, number, subs, milestonePr.head, ready, ownComments(), issue);
      add("evidence", stories.length === 0, stories.length === 0 ? `${judged.text}; every story has its own pass` : stories.join("; "), judged.stable);
    } else if (epicPath) {
      const stories = epicProblems(run, git, number, subs, milestonePr.head, ready, ownComments(), issue);
      add("evidence", false, [judged.text, ...stories].join("; "), judged.stable);
    } else add("evidence", judged.ok, judged.text, judged.stable);
  }

  return { pass: checks.every((c) => c.ok), checks };
}

// ---------------------------------------------------------------------------------------------------------------------
// The record

/** The checksum of a pass: the issue, the ref and the stable part of each check. close-loop recomputes it. */
export function fingerprint(number, ref, checks) {
  return createHash("sha256").update(["ork-scrum-v1", `issue=${number}`, `ref=${ref}`, ...checks.map((c) => `${c.check}|${c.stable}`)].join("\n")).digest("hex");
}

/** The text of the recorded pass. The second line is the fixed record line. */
export function passComment({ number, ref, pr, date, checks }) {
  return [
    PASS_TITLE,
    `Scrum-Record: issue=${number} ref=${ref} pr=${pr === null ? "none" : pr} checksum=${fingerprint(number, ref, checks)}`,
    `Date: ${date} (UTC)`,
    `Ref (commit or release): ${ref}`,
    `Closing PR: ${pr === null ? "none" : `#${pr}`}`,
    "Checks (read only):",
    ...checks.map((c) => `- ${c.check}: ${c.text}`),
  ].join("\n");
}

const RECORD_LINE = /^Ork Scrum: PASS\nScrum-Record: issue=(\d+) ref=(\S+) pr=(\d+|none) checksum=([0-9a-f]{64})(?:\n|$)/;

/** The record of a comment body: { issue, ref, pr, checksum }, or null when the body is not a record of this format. */
export function parseRecord(body) {
  const match = RECORD_LINE.exec(String(body ?? ""));
  return match ? { issue: Number(match[1]), ref: match[2], pr: match[3] === "none" ? null : Number(match[3]), checksum: match[4] } : null;
}

/**
 * Looks for a valid recorded pass on an issue, for close-loop: a comment in the record format, for this issue, whose checksum
 * is the one that the checks give now. Returns { ok: true, record } or { ok: false, problems }. Reads only. Throws ReadError when
 * gh fails.
 */
/** @param {number} number @param {Function} [run] @param {{ pr?: number | null | undefined, git?: any }} [options] */
export function verifyPass(number, run = ghRunner(), { pr = undefined, git } = {}) {
  // With pr, only a record that names that PR counts (merge-check: a newer record for another PR does not hide the one for this PR)
  const records = readCommentBodies(run, number).map(parseRecord).filter((r) => r !== null && r.issue === number && (pr === undefined || r.pr === pr));
  if (records.length === 0) return { ok: false, problems: [`#${number} has no recorded pass${pr === undefined ? "" : ` for PR #${pr}`}: run node scripts/github/ork-scrum.mjs ${number}${pr === undefined ? "" : ` --pr ${pr}`} --record --ref <commit or release> (docs/process/delivery-flow.md, section 6)`] };
  const problems = [];
  for (const record of records.reverse()) {
    const now = scrumIssue(number, run, { pr: record.pr, git });
    if (!now.pass) {
      problems.push(`the recorded pass of #${number} (ref ${record.ref}) does not hold now: ${now.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.text}`).join("; ")}`);
      continue;
    }
    if (fingerprint(number, record.ref, now.checks) === record.checksum) return { ok: true, record };
    problems.push(`the recorded pass of #${number} (ref ${record.ref}) has a checksum that the checks do not give now`);
  }
  return { ok: false, problems };
}

// ---------------------------------------------------------------------------------------------------------------------
// The release

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[:\s]+#(\d+)/gi;
const REFS = /\bRefs?:?\s+#(\d+)/gi;
/** The most commits that a release range may hold. A longer range is an error, never a cut list. */
const MAX_RANGE_COMMITS = 500;

/** The sha of a tag, a branch or a commit (the commits endpoint peels an annotated tag). */
function resolveCommit(run, ref) {
  const commit = readObject(run, `repos/${REPO}/commits/${encodeURIComponent(ref)}`, `the commit ${ref}`);
  if (typeof commit.sha !== "string" || !/^[0-9a-f]{40}$/.test(commit.sha)) throw new ReadError(`the answer for ${ref} has no commit sha`);
  return commit.sha;
}

/** The shas of the commits after `base` up to `head`, oldest first. */
function readRangeCommits(run, base, head) {
  const all = [];
  for (let page = 1; page <= MAX_RANGE_COMMITS / 100; page += 1) {
    const diff = readObject(run, `repos/${REPO}/compare/${base}...${head}?per_page=100&page=${page}`, `the commits from ${base} to ${head}`);
    if (!Array.isArray(diff.commits) || !Number.isInteger(diff.total_commits)) throw new ReadError(`the comparison of ${base} and ${head} cannot be read`);
    for (const c of diff.commits) {
      if (!c || typeof c.sha !== "string") throw new ReadError(`a commit of the range ${base}..${head} cannot be read`);
      all.push(c.sha);
    }
    if (all.length >= diff.total_commits) return all;
  }
  throw new ReadError(`the range ${base}..${head} has more than ${MAX_RANGE_COMMITS} commits, which this check does not read in full`);
}

/**
 * Row j (the release head): when any PR of the range has U or A paths, the release head must be the approved build B (the commit of the newest
 * "Second reviewer: APPROVED" line among the PRs of the range, or of the newest "QA: PASS" line in a project with no second reviewer) or differ from B only by T and N paths, so that production never ships a main head that no
 * Garden build held. A range with only N, G, D and T PRs needs no Garden build. Returns a list of problems. `release` is { head, prs, targets, refs }.
 */
export function releaseHeadProblems(run, git, release) {
  const paths = release.prs.map((n) => ({ number: n, names: readPullFiles(run, n) }));
  if (!paths.some((p) => classify(p.names).app)) return [];
  const numbers = new Set(release.prs);
  const lines = loadLines(run, [...release.prs, ...release.targets.map((t) => t.number), ...release.refs]);
  const name = hasSecondReviewer() ? "second" : "qa";
  const kind = LINES[name];
  const builds = lines.filter((l) => l.name === name && numbers.has(l.pr));
  const line = builds[builds.length - 1];
  if (!line) return [`the range holds app code (${paths.filter((p) => classify(p.names).app).map((p) => `#${p.number}`).join(", ")}) and no line "${kind.line.replace("<pr>", "<pr of the range>")}" names a PR of the range: no Garden build is approved for the release head`];
  if (line.verdict !== kind.ok) return [`the newest "${kind.label}" line of the range (PR #${line.pr}) says ${line.verdict}, not ${kind.ok}`];
  const B = line.commit;
  const same = B === release.head || release.head.startsWith(B) || B.startsWith(release.head);
  if (!same && !driftOk(git, B, release.head, "TN")) return [`the release head ${release.head.slice(0, 12)} is not the approved build ${B.slice(0, 12)} (PR #${line.pr}): a G, D, U or A path changed after it, so no Garden build held this head`];
  return [];
}

/**
 * The target of a release sign-off. `ref` is a tag or a commit (the PR of that commit), or a range <base>..<head> (every PR merged in it:
 * a release holds one or several PRs, and the tag exists only after the production check, so the range may end at a commit that is not
 * tagged yet). The targets are the issues that these PRs close ("Closes #N"), the issues that they only name ("Refs #N"), and the
 * sub-issues of the closing issues. A PR that names no issue, and a commit that no merged PR holds, are problems: the release is refused.
 * Returns { prs, targets, refs, subs, problems }.
 */
export function releaseTargets(ref, run = ghRunner()) {
  const parts = ref.split("..");
  const headSha = resolveCommit(run, parts.length === 2 ? parts[1] : ref);
  const commits = parts.length === 2 ? readRangeCommits(run, resolveCommit(run, parts[0]), headSha) : [headSha];
  const problems = [];
  const byNumber = new Map();
  for (const sha of commits) {
    const list = readList(run, `repos/${REPO}/commits/${sha}/pulls`, `the PRs of the commit ${sha}`).filter((p) => p && typeof p.merged_at === "string");
    for (const p of list) if (!Number.isInteger(p.number)) throw new ReadError(`a PR of the commit ${sha} cannot be read`);
    if (list.length === 0) problems.push(`the commit ${sha.slice(0, 7)} is held by no merged PR: a release holds only merged PRs`);
    for (const p of list) if (!byNumber.has(p.number)) byNumber.set(p.number, p);
  }
  if (byNumber.size === 0 && problems.length === 0) problems.push(`no merged PR holds ${ref}, so the release has no issue to check`);
  const targets = new Map();
  const refs = new Map();
  for (const p of byNumber.values()) {
    const text = `${p.title ?? ""}\n${p.body ?? ""}`;
    let named = false;
    for (const match of text.matchAll(CLOSING)) {
      named = true;
      if (!targets.has(Number(match[1]))) targets.set(Number(match[1]), p.number);
    }
    for (const match of text.matchAll(REFS)) {
      named = true;
      if (!refs.has(Number(match[1]))) refs.set(Number(match[1]), p.number);
    }
    if (!named) problems.push(`PR #${p.number} names no issue: write "Closes #<issue>" (or "Refs #<issue>") in its body, so the release has an issue to check`);
  }
  for (const number of targets.keys()) refs.delete(number);
  const subs = new Map();
  for (const number of targets.keys()) {
    for (const sub of readList(run, `repos/${REPO}/issues/${number}/sub_issues`, `the sub-issues of #${number}`)) {
      if (!Number.isInteger(sub.number)) throw new ReadError(`a sub-issue of #${number} cannot be read`);
      if (!targets.has(sub.number) && !refs.has(sub.number)) subs.set(sub.number, null);
    }
  }
  return { head: headSha, prs: [...byNumber.keys()], targets: [...targets].map(([number, pr]) => ({ number, pr })), refs: [...refs.keys()], subs: [...subs.keys()], problems };
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line

/** Parses the command line: { number, pr, record, ref } or { release, record } or { error }. */
export function parseArgs(argv) {
  let number = null;
  let pr = null;
  let record = false;
  let ref = null;
  let release = null;
  let ready = false;
  const value = (i) => (argv[i] === undefined || argv[i].startsWith("-") ? null : argv[i]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--record") record = true;
    else if (arg === "--ready") ready = true;
    else if (arg === "--ref") {
      ref = value((i += 1));
      if (ref === null) return { error: "--ref needs a value" };
    } else if (arg === "--release") {
      release = value((i += 1));
      if (release === null) return { error: "--release needs a tag" };
    } else if (arg === "--pr") {
      const text = value((i += 1));
      if (text === null || !/^[1-9][0-9]*$/.test(text)) return { error: "--pr needs the number of a PR" };
      pr = Number(text);
    } else if (arg.startsWith("-")) return { error: `unknown option ${arg}` };
    else if (number !== null) return { error: "give exactly one issue number" };
    else if (!/^[1-9][0-9]*$/.test(arg)) return { error: `the issue must be a whole number, got: ${arg}` };
    else number = Number(arg);
  }
  const plain = (text) => /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,79}$/.test(text);
  if (release !== null) {
    if (ready) return { error: "--ready is for one issue, before the second reviewer's review: it does not go with --release" };
    if (number !== null || pr !== null || ref !== null) return { error: "--release takes only a tag and --record: the tag is the ref" };
    const sides = release.split("..");
    if (release.includes("...") || sides.length > 2 || !sides.every(plain)) return { error: "--release must be a plain tag or commit, or a range <base>..<head>" };
    return { release, record };
  }
  if (number === null) return { error: "give exactly one issue number, or --release <tag>" };
  if (ready && (record || ref !== null)) return { error: "--ready records nothing: it prints READY FOR REVIEW and never a PASS (the PASS comes after the second reviewer's APPROVED)" };
  if (record && ref === null) return { error: "--record needs --ref <commit or release>" };
  if (!record && ref !== null) return { error: "--ref goes with --record" };
  if (ref !== null && !plain(ref)) return { error: "--ref must be a plain commit or release name" };
  return { number, pr, record, ref, ready };
}

const dateOf = (now) => now().toISOString().slice(0, 10);

/** Posts the pass on one issue, unless a pass with the same ref is there. Returns "posted", "already" or throws ReadError. */
function recordPass({ run, number, ref, pr, checks, now }) {
  const known = readCommentBodies(run, number).map(parseRecord).filter((r) => r !== null && r.issue === number && r.ref === ref);
  if (known.length > 0) return "already";
  const posted = run(`repos/${REPO}/issues/${number}/comments`, { body: passComment({ number, ref, pr, date: dateOf(now), checks }) });
  if (posted.status !== 0) throw new ReadError(`could not record the pass on #${number}: ${firstLine(posted.stderr) || `exit ${posted.status}`}. The pass is not recorded`);
  return "posted";
}

/** Checks every unit first and prints after: a read that fails in the middle prints no line at all. */
function checkAll(units, run, log, header = null) {
  let allPass = true;
  const results = [];
  const lines = header === null ? [] : [header];
  for (const unit of units) {
    const result = scrumIssue(unit.number, run, { pr: unit.pr, ready: unit.ready === true });
    if (result.checks.length !== CHECKS.length || !CHECKS.every((check, i) => result.checks[i].check === check)) throw new ReadError(`the check of #${unit.number} did not judge every rule`);
    results.push({ ...unit, ...result });
    for (const c of result.checks) lines.push(`${c.ok ? "OK" : "REFUSED"} ${unit.prefix ? `#${unit.number} ` : ""}${c.check}: ${c.text}`);
    if (!result.pass) allPass = false;
  }
  for (const line of lines) log(line);
  return { allPass, results };
}

/** Runs the gate and prints it. Returns the exit code. */
export function main(argv, { run = ghRunner(), log = (line) => console.log(line), error = (line) => console.error(line), now = () => new Date() } = {}) {
  const options = parseArgs(argv);
  if (options.error) {
    error(`${options.error}\n${USAGE}`);
    return 2;
  }
  const what = options.release ? `release ${options.release}` : `#${options.number}`;
  try {
    let units;
    let ref;
    let header = null;
    let releaseFound = null;
    if (options.release) {
      const found = releaseTargets(options.release, run);
      if (found.problems.length > 0) {
        for (const problem of found.problems) log(`REFUSED release: ${problem}`);
        log(`Ork Scrum REFUSED for ${what}: do not sign it off.`);
        return 1;
      }
      ref = options.release;
      releaseFound = found;
      header = `OK release: ${options.release} holds PR ${found.prs.map((n) => `#${n}`).join(", ")} and closes ${found.targets.map((t) => `#${t.number}`).join(", ") || "no issue"}${found.refs.length > 0 ? `; it names ${found.refs.map((n) => `#${n}`).join(", ")}` : ""}${found.subs.length > 0 ? `; sub-issues ${found.subs.map((n) => `#${n}`).join(", ")} are checked too` : ""}`;
      units = [...found.targets.map((t) => ({ number: t.number, pr: t.pr, prefix: true, record: true })), ...[...found.refs, ...found.subs].map((n) => ({ number: n, pr: null, prefix: true, record: false }))];
    } else {
      ref = options.ref;
      units = [{ number: options.number, pr: options.pr, prefix: false, record: !options.ready, ready: options.ready }];
    }
    // Row j: the release head against the approved build (read before anything is printed, so a read that fails prints no line)
    const headProblems = releaseFound ? releaseHeadProblems(run, gitOf(), releaseFound) : [];
    const checked = checkAll(units, run, log, header);
    for (const problem of headProblems) log(`REFUSED release: ${problem}`);
    const results = checked.results;
    const allPass = checked.allPass && headProblems.length === 0;
    if (options.ready) {
      // The READY run never records and never says PASS: a READY output is no record (parseRecord needs the line "Ork Scrum: PASS" first)
      if (!hasSecondReviewer()) log(allPass ? `Ork Scrum: READY FOR REVIEW for ${what}. Nothing is recorded. This project has no second reviewer: run again with --record --ref <commit> for the PASS.` : `Ork Scrum: NOT READY FOR REVIEW for ${what}. Fix the structure or the evidence lines, then run --ready again.`);
      else log(allPass ? `Ork Scrum: READY FOR REVIEW for ${what}. Nothing is recorded. The review-request of the second reviewer cites this output; the PASS comes after its APPROVED (run again with --record --ref <commit>).` : `Ork Scrum: NOT READY FOR REVIEW for ${what}: do not ask the second reviewer yet. Fix the structure or the evidence lines, then run --ready again.`);
      return allPass ? 0 : 1;
    }
    if (!allPass) {
      log(`Ork Scrum REFUSED for ${what}: do not close it, do not sign it off. Fix the structure, then run it again.`);
      return 1;
    }
    if (!options.record) {
      log(`Ork Scrum checks passed for ${what}. Nothing is recorded: run it again with --record${options.release ? "" : " --ref <commit or release>"} to record the pass.`);
      return 0;
    }
    for (const result of results.filter((r) => r.record)) {
      const outcome = recordPass({ run, number: result.number, ref, pr: result.pr, checks: result.checks, now });
      log(outcome === "posted" ? `Ork Scrum: PASS recorded on #${result.number}.` : `Ork Scrum: PASS for ref ${ref} is already recorded on #${result.number}. Nothing was posted.`);
    }
    return 0;
  } catch (caught) {
    error(`ERROR Ork Scrum check of ${what}: ${caught instanceof Error ? caught.message : String(caught)}. This is not a pass.`);
    return 2;
  }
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
