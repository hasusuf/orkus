// The report logic of the nightly health check (work package NH1). Pure logic: no process work, no clock, no file access.
// The runner (nightly-health.mjs, NH2) runs the suites and fills the data shapes below. This module reads their output, sorts the
// failures into classes, writes the texts and files the GitHub issues. The owner decided that the check runs on the
// Mac at night.
//
// Nothing here runs by itself. A test imports the functions. gh is injected into fileIssues, so a test needs no GitHub.
//
// Data shapes (JSDoc below): TestResult, BranchResult, NightResult. The runner fills them, this module reads them.
//
// What it does:
//   parseUnitJson(text, { root })   the JSON reporter output of vitest (testResults[].assertionResults) into one entry per test:
//                                   { file, name, status: "passed" | "failed" | "skipped", excerpt }. The name joins the
//                                   describe titles and the test title with " > ". A test file that fails to load is one failed
//                                   entry named "(file did not load)".
//   parseDbLog(text)                the log of run-db-gate.mjs. It reuses parseDbLog of garden-cycle.mjs for the files that failed
//                                   or hung, and it reads the vitest FAIL lines "FAIL <file> > <test name>" for the test names.
//                                   ANSI codes are removed first.
//   mergeRuns({ suite, runs, rerun, pinnedRerun })
//                                   the entries of 3 unit runs (or 1 db run) plus the rerun and the pinned rerun into the
//                                   TestResult list. Only tests that failed at least once are kept.
//   classify(result)                { class: "date dependent" | "flaky" | "broken", note }. Rules:
//                                     a hung db file is broken, note "hung";
//                                     fails in some runs and passes in others, or passes on the plain rerun: flaky;
//                                     fails in every run and passes on the pinned rerun (the clock pinned to the commit date):
//                                       date dependent;
//                                     fails every time, also pinned: broken.
//   issueMarker, issueTitle, issueBody, issueComment, summaryText   the texts. The marker is the same for one test on every night and
//                                   every branch, so one issue holds one test.
//   fileIssues({ night, gh, dryRun, summaryIssue, log })
//                                   one issue per failing test (found by the marker among the open issues, else created with the
//                                   labels type:bug and area:testing), a comment on an open match, and then the summary as a comment
//                                   on the tracking issue. A closed issue is never reopened. A gh error on one issue is recorded in
//                                   errors and the rest still runs. It returns { written, errors, summary, dryRun }. With dryRun it
//                                   calls no write command and written holds the planned writes.
//
// Every text it writes: short sentences, no em dash, no en dash, an excerpt of at most 20 lines and 2000 characters, and no value of
// the environment that looks like a secret or a path (see scrubEnv).

import { REPO, makeGh } from "./close-loop.mjs";
import { parseDbLog as parseGateLog, stripAnsi } from "./garden-cycle.mjs";

/**
 * @typedef {"passed" | "failed"} RunState
 * @typedef {{ suite: "unit" | "db", file: string, name: string, runs: RunState[], rerun: RunState | null, pinnedRerun: RunState | null, hung: boolean, excerpt: string }} TestResult
 * @typedef {{ branch: string, sha: string, committedAt: string, dockerUp: boolean, unit: { runs: number, failed: TestResult[] }, db: { ran: boolean, exitCode: number | null, failed: TestResult[] } | null, setupError: string | null }} BranchResult
 * @typedef {{ startedAt: string, branches: BranchResult[], skipped: string | null, mainTree?: { branch: string, sha: string } | null, timeLimit?: { minutes: number, skipped: string[] } }} NightResult
 * @typedef {{ file: string, name: string, status: "passed" | "failed" | "skipped", excerpt?: string, hung?: boolean }} Entry
 * @typedef {{ class: "date dependent" | "flaky" | "broken", note: string }} Classification
 * @typedef {{ key: string, file: string, name: string, suite: string, entries: { branch: string, sha: string, result: TestResult, classification: Classification }[] }} Finding
 */

export const CLASSES = ["date dependent", "flaky", "broken"];
export const SUMMARY_MARKER = "<!-- nightly-health:summary -->";
export const ISSUE_LABELS = ["type:bug", "area:testing"];
export const EXCERPT_LINES = 20;
export const EXCERPT_CHARS = 2000;
const MAX_LISTED = 50;
const DASHES = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`, "g");
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|CRED|AUTH|URL|DSN|HOME|USER|HOST|PATH|DIR|PWD/i;

// ---------------------------------------------------------------------------------------------------------------------
// Cleaning

/** The dashes become a normal hyphen and the ANSI codes go. */
function plain(text) {
  return stripAnsi(String(text ?? "")).replace(DASHES, "-");
}

/**
 * Removes the values of the environment that must never reach GitHub: a value of 8 characters or more, of a variable whose name
 * looks like a secret or a place, or whose value looks like a path, an address or a login. Short and plain values stay.
 */
export function scrubEnv(text, env = process.env) {
  const values = Object.entries(env)
    .filter(([name, value]) => typeof value === "string" && value.length >= 8 && (SECRET_NAME.test(name) || /[/@:]/.test(value)))
    .map(([, value]) => value)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of new Set(values)) out = out.split(value).join("[env]");
  return out;
}

/** Text for GitHub: plain, with no environment value. */
function clean(text) {
  return scrubEnv(plain(text));
}

/** At most 20 lines and 2000 characters of a failure text, cleaned. */
export function cutExcerpt(text) {
  const lines = clean(text)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line, index, all) => line !== "" || (index > 0 && all[index - 1] !== ""));
  let out = lines.slice(0, EXCERPT_LINES).join("\n").trim();
  if (out.length > EXCERPT_CHARS) out = `${out.slice(0, EXCERPT_CHARS - 3)}...`;
  return out;
}

/** A path inside a worktree becomes a path inside the repo. */
function relativize(file, root) {
  let out = String(file ?? "");
  if (root && out.startsWith(`${root.replace(/\/+$/, "")}/`)) return out.slice(root.replace(/\/+$/, "").length + 1);
  const m = /\/\.claude\/worktrees\/[^/]+\/(.+)$/.exec(out);
  if (m) out = m[1];
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing

/**
 * The JSON reporter output of vitest into entries. Text before the first "{" is ignored (npm prints a header).
 * @param {string} text
 * @param {{ root?: string }} [options] root: the worktree. A file path under it becomes a path relative to it.
 * @returns {Entry[]}
 */
export function parseUnitJson(text, { root } = {}) {
  const start = String(text ?? "").indexOf("{");
  if (start < 0) throw new Error("the unit run printed no JSON");
  let data;
  try {
    data = JSON.parse(String(text).slice(start));
  } catch {
    throw new Error("the unit run printed JSON that cannot be read");
  }
  const entries = [];
  for (const file of data.testResults ?? []) {
    const name = relativize(file.name, root);
    const assertions = file.assertionResults ?? [];
    if (assertions.length === 0 && file.status === "failed") {
      entries.push({ file: name, name: "(file did not load)", status: "failed", excerpt: cutExcerpt(file.message ?? "") });
      continue;
    }
    for (const test of assertions) {
      const title = Array.isArray(test.ancestorTitles) && test.title ? [...test.ancestorTitles, test.title].join(" > ") : String(test.fullName ?? test.title ?? "");
      const status = test.status === "passed" ? "passed" : test.status === "failed" ? "failed" : "skipped";
      entries.push({ file: name, name: plain(title), status, excerpt: status === "failed" ? cutExcerpt((test.failureMessages ?? []).join("\n")) : "" });
    }
  }
  return entries;
}

/**
 * The log of run-db-gate.mjs. Returns the failed and hung files (garden-cycle parseDbLog) and one entry per failing test: the FAIL
 * lines name the tests. A failed file with no FAIL line is one entry named "(file failed)". A hung file is one entry with hung true.
 * @param {string} text
 * @returns {{ hung: string[], failed: string[], ended: number, tests: Entry[] }}
 */
export function parseDbLog(text) {
  const { hung, failed, ended } = parseGateLog(text);
  const lines = stripAnsi(String(text ?? "")).split(/\r?\n/);
  /** @type {Map<string, Entry>} */
  const found = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*FAIL\s+(\S+)(?:\s+\[[^\]]*\])?\s+>\s+(.+?)\s*$/.exec(lines[i]);
    if (!m) continue;
    const body = [];
    for (let j = i + 1; j < lines.length && body.length < EXCERPT_LINES; j += 1) {
      if (/^\s*(FAIL\s|⎯{3,})/.test(lines[j]) || /^(START|END|HUNG|EXIT=|WAIT|SLOT|TIME) ?/.test(lines[j])) break;
      body.push(lines[j]);
    }
    const file = relativize(m[1], null);
    const name = plain(m[2]);
    const key = `${file}::${name}`;
    const excerpt = cutExcerpt(body.join("\n"));
    const old = found.get(key);
    if (!old || (old.excerpt ?? "").length < excerpt.length) found.set(key, { file, name, status: "failed", excerpt });
  }
  const tests = [...found.values()];
  for (const file of failed) {
    if (!tests.some((t) => t.file === file)) tests.push({ file, name: "(file failed)", status: "failed", excerpt: "" });
  }
  for (const file of hung) {
    for (let i = tests.length - 1; i >= 0; i -= 1) if (tests[i].file === file) tests.splice(i, 1);
    tests.push({ file, name: "(file hung)", status: "failed", hung: true, excerpt: "The file started and did not end. The watchdog stopped it." });
  }
  return { hung, failed, ended, tests };
}

/**
 * The entries of the runs of one suite into the TestResult list of the tests that failed at least once.
 * @param {{ suite: "unit" | "db", runs: Entry[][], rerun?: Entry[] | null, pinnedRerun?: Entry[] | null }} input
 * @returns {TestResult[]}
 */
export function mergeRuns({ suite, runs, rerun = null, pinnedRerun = null }) {
  const key = (entry) => `${entry.file}::${entry.name}`;
  const stateIn = (list, k) => {
    if (!list) return null;
    const hit = list.find((entry) => key(entry) === k);
    return hit && hit.status !== "skipped" ? hit.status : null;
  };
  const keys = new Set();
  for (const run of runs) for (const entry of run) if (entry.status === "failed") keys.add(key(entry));
  /** @type {TestResult[]} */
  const out = [];
  for (const k of keys) {
    const states = runs.map((run) => stateIn(run, k)).filter((s) => s !== null);
    const first = runs.flat().find((entry) => key(entry) === k && entry.status === "failed");
    out.push({
      suite,
      file: first.file,
      name: first.name,
      runs: states,
      rerun: stateIn(rerun, k),
      pinnedRerun: stateIn(pinnedRerun, k),
      hung: runs.flat().some((entry) => key(entry) === k && entry.hung === true),
      excerpt: first.excerpt ?? "",
    });
  }
  return out.sort((a, b) => (a.file + a.name).localeCompare(b.file + b.name));
}

// ---------------------------------------------------------------------------------------------------------------------
// Classes

/**
 * @param {TestResult} result
 * @returns {Classification}
 */
export function classify(result) {
  if (result.hung) return { class: "broken", note: "hung" };
  const failed = result.runs.filter((state) => state === "failed").length;
  const total = result.runs.length;
  if (failed < total || result.rerun === "passed") {
    return { class: "flaky", note: result.rerun === "passed" && failed === total ? "passed on the rerun" : "failed in some runs only" };
  }
  if (result.pinnedRerun === "passed") return { class: "date dependent", note: "passes with the clock pinned to the commit date" };
  if (result.rerun === null && result.pinnedRerun === null) return { class: "broken", note: "not rerun" };
  return { class: "broken", note: result.pinnedRerun === null ? "fails on the rerun, not pinned" : "fails every time, also pinned" };
}

// ---------------------------------------------------------------------------------------------------------------------
// Texts

/** The marker that finds the issue of one test. The same on every night and every branch. */
export function issueMarker(file, name) {
  const part = (text) => plain(text).replace(/\s+/g, " ").replace(/--+/g, "-").trim();
  return `<!-- nightly-health:test ${part(file)} :: ${part(name)} -->`;
}

/** @param {Finding} finding */
export function issueTitle(finding) {
  const base = String(finding.file).split("/").pop();
  const name = String(finding.name).split(" > ").pop();
  const title = clean(`Nightly health: ${name} fails (${base})`).replace(/\s+/g, " ");
  return title.length > 120 ? `${title.slice(0, 117)}...` : title;
}

/** "failed 3 of 3 runs, rerun passed, pinned rerun failed" */
export function runCounts(result) {
  const failed = result.runs.filter((state) => state === "failed").length;
  const word = (state) => state ?? "not run";
  return `failed ${failed} of ${result.runs.length} runs, rerun ${word(result.rerun)}, pinned rerun ${word(result.pinnedRerun)}`;
}

function evidence(finding, startedAt) {
  const date = String(startedAt ?? "").slice(0, 10);
  const lines = [`Night of ${date}. Suite: ${finding.suite}. File: \`${clean(finding.file)}\`.`, ""];
  for (const entry of finding.entries) {
    const note = entry.classification.note ? ` (${entry.classification.note})` : "";
    lines.push(`- Branch ${clean(entry.branch)}, commit ${String(entry.sha).slice(0, 12)}: class ${entry.classification.class}${note}. ${runCounts(entry.result)}.`);
  }
  const excerpt = finding.entries.map((entry) => entry.result.excerpt).find((text) => text) ?? "";
  if (excerpt) lines.push("", "Excerpt of the failure:", "", "```", cutExcerpt(excerpt), "```");
  return lines.join("\n");
}

/** The body of a new issue. It starts with the marker. @param {Finding} finding */
export function issueBody(finding, startedAt) {
  const rest = [
    `The nightly health check found a failing test: ${finding.name}`,
    "",
    evidence(finding, startedAt),
    "",
    "The check files this issue and comments on it. It changes no code and never closes it.",
  ].join("\n");
  return `${issueMarker(finding.file, finding.name)}\n\n${clean(rest)}`;
}

/** The comment on an open issue of the same test. @param {Finding} finding */
export function issueComment(finding, startedAt) {
  return clean([`The test failed again.`, "", evidence(finding, startedAt)].join("\n"));
}

/** @param {BranchResult} branch */
function branchProblems(branch) {
  const problems = [];
  if (branch.setupError) problems.push(`setup failed: ${plain(branch.setupError).split(/\r?\n/)[0].slice(0, 200)}`);
  if (branch.db?.ran && branch.db.exitCode !== 0 && branch.db.failed.length === 0) problems.push(`the db gate exited with code ${branch.db.exitCode} and named no failing test`);
  return problems;
}

/**
 * The findings of a night: one per failing test, across branches and suites.
 * @param {NightResult} night
 * @returns {Finding[]}
 */
export function buildFindings(night) {
  /** @type {Map<string, Finding>} */
  const map = new Map();
  for (const branch of night.branches ?? []) {
    for (const result of [...(branch.unit?.failed ?? []), ...(branch.db?.failed ?? [])]) {
      const marker = issueMarker(result.file, result.name);
      let finding = map.get(marker);
      if (!finding) {
        finding = { key: marker, file: result.file, name: result.name, suite: result.suite, entries: [] };
        map.set(marker, finding);
      }
      finding.entries.push({ branch: branch.branch, sha: branch.sha, result, classification: classify(result) });
    }
  }
  return [...map.values()];
}

/** The sentence about the main tree: launchd runs the script of the branch that it has checked out. */
function treeNote(night) {
  const tree = night.mainTree;
  return tree?.branch ? `Script from the main tree: branch ${tree.branch}, commit ${String(tree.sha ?? "").slice(0, 7)}.` : "";
}

/** The sentence about what the maximum run time skipped, or "". */
function timeLimitNote(night) {
  const skipped = night.timeLimit?.skipped ?? [];
  return skipped.length === 0 ? "" : `The maximum run time of ${night.timeLimit.minutes} minutes was over. Skipped: ${skipped.join("; ")}.`;
}

/**
 * The summary of a night. A quiet night is one line. `links` maps the marker of a finding to "#12" (or a text) for the issue.
 * `notes` are extra lines, for example that no issue was filed.
 * @param {NightResult} night
 * @param {Record<string, string>} [links]
 * @param {string[]} [notes]
 */
export function summaryText(night, links = {}, notes = []) {
  const date = String(night.startedAt ?? "").slice(0, 10);
  const tree = treeNote(night);
  if (night.skipped) return clean([`Nightly health ${date}: skipped. ${night.skipped}`, ...notes, tree].filter(Boolean).join("\n"));
  const branches = night.branches ?? [];
  const findings = buildFindings(night);
  const problems = branches.flatMap((branch) => branchProblems(branch).map((text) => `${branch.branch}: ${text}`));
  const noDocker = branches.filter((branch) => !branch.db?.ran).map((branch) => branch.branch);
  const noDockerNote = noDocker.length === 0 ? "" : branches.some((branch) => branch.dockerUp === false) ? `Docker was not running, so only the unit suite ran on ${noDocker.join(", ")}.` : `The db suite did not run on ${noDocker.join(", ")}.`;
  const limit = timeLimitNote(night);
  if (findings.length === 0 && problems.length === 0 && !limit && notes.length === 0) {
    const parts = branches.map((branch) => `${branch.branch} (${String(branch.sha).slice(0, 7)}): unit suite ${branch.unit.runs} runs${branch.db?.ran ? " and db suite" : ""}`);
    return clean([`Nightly health ${date}: all green.`, `${parts.join(". ")}.`, noDockerNote, tree].filter(Boolean).join(" "));
  }
  const count = (cls) => findings.filter((finding) => finding.entries.some((entry) => entry.classification.class === cls)).length;
  const lines = [`Nightly health ${date}: ${findings.length} failing ${findings.length === 1 ? "test" : "tests"} (${CLASSES.map((cls) => `${count(cls)} ${cls}`).join(", ")}).`];
  for (const finding of findings.slice(0, MAX_LISTED)) {
    const cls = [...new Set(finding.entries.map((entry) => entry.classification.class))].join(" or ");
    const where = finding.entries.map((entry) => entry.branch).join(", ");
    lines.push(`- ${cls}: ${finding.name} (${finding.file}) on ${where}. ${links[finding.key] ?? "Issue not filed."}`);
  }
  if (findings.length > MAX_LISTED) lines.push(`- and ${findings.length - MAX_LISTED} more.`);
  for (const problem of problems) lines.push(`- ${problem}.`);
  if (noDockerNote) lines.push(noDockerNote);
  if (limit) lines.push(limit);
  lines.push(...notes);
  if (tree) lines.push(tree);
  return clean(lines.join("\n"));
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub

const errorText = (error) => clean(error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0].slice(0, 300);

/**
 * Files the issues of a night and posts the summary.
 * @param {{ night: NightResult, gh?: (args: string[], options?: { input?: string }) => string, dryRun?: boolean, summaryIssue?: number | null, log?: (line: string) => void }} input
 * @returns {{ written: { kind: string, issue: number | null, title: string }[], errors: { target: string, message: string }[], summary: string, dryRun: boolean, posted: boolean }}
 */
export function fileIssues({ night, gh = makeGh(), dryRun = false, summaryIssue = null, log = () => {} }) {
  const written = [];
  const errors = [];
  const links = {};
  let findings = night.skipped ? [] : buildFindings(night);
  /** @type {string[]} */
  const notes = [];

  /** @type {{ number: number, title: string, body: string }[] | null} */
  let open = null;
  const openIssues = () => {
    if (open) return open;
    // Page through every open issue: a cut list could hide the marker issue. The endpoint also lists pull requests, so drop those.
    const out = gh(["api", "--paginate", `repos/${REPO}/issues?state=open&per_page=100`, "--jq", ".[] | select(.pull_request | not) | {number, title, body}"]);
    open = String(out ?? "").split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    return open;
  };
  const write = (kind, issue, title, args, input) => {
    if (dryRun) {
      written.push({ kind, issue, title });
      log(`dry run: ${kind} ${issue ?? "new"} ${title}`);
      return null;
    }
    const out = gh(args, { input });
    written.push({ kind, issue: issue ?? (Number(/\/issues\/(\d+)/.exec(out)?.[1] ?? 0) || null), title });
    log(`${kind} ${issue ?? "new"} ${title}`);
    return out;
  };

  if (findings.length > 0) {
    try {
      openIssues();
    } catch (error) {
      notes.push("No issue was filed: the list of open issues could not be read, so a duplicate could not be ruled out.");
      errors.push({ target: "issues", message: errorText(error) });
      log(`error: issues: ${errorText(error)}`);
      findings = [];
    }
  }

  for (const finding of findings) {
    const title = issueTitle(finding);
    try {
      const marker = issueMarker(finding.file, finding.name);
      const match = openIssues().find((issue) => String(issue.body ?? "").includes(marker));
      if (match) {
        write("comment", match.number, title, ["issue", "comment", String(match.number), "--body-file", "-"], issueComment(finding, night.startedAt));
        links[finding.key] = `#${match.number}`;
      } else {
        const out = write("create", null, title, ["issue", "create", "--title", title, "--body-file", "-", ...ISSUE_LABELS.flatMap((label) => ["--label", label])], issueBody(finding, night.startedAt));
        const number = /\/issues\/(\d+)/.exec(out ?? "")?.[1];
        links[finding.key] = number ? `#${number}` : "Issue planned.";
      }
    } catch (error) {
      errors.push({ target: title, message: errorText(error) });
      log(`error: ${title}: ${errorText(error)}`);
    }
  }

  const summary = summaryText(night, links, notes);
  let posted = false;
  try {
    let target = summaryIssue;
    if (!target) {
      let found = null;
      try {
        found = openIssues().find((issue) => String(issue.body ?? "").includes(SUMMARY_MARKER))?.number ?? null;
      } catch (error) {
        // No given issue and no list: never guess a target. The caller keeps the summary in the out folder.
        errors.push({ target: "summary", message: `the summary was not posted: no summary issue was given and the list of open issues could not be read (${errorText(error)})` });
        log("error: summary: not posted, the list of open issues could not be read");
        return { written, errors, summary, dryRun, posted };
      }
      target = found;
      if (!target) {
        const title = "Nightly health: summaries";
        const body = clean([SUMMARY_MARKER, "", "The nightly health check posts one comment here each night. It files one issue for each failing test."].join("\n"));
        const out = write("create", null, title, ["issue", "create", "--title", title, "--body-file", "-", "--label", "area:testing", "--label", "type:chore"], body);
        target = Number(/\/issues\/(\d+)/.exec(out ?? "")?.[1] ?? 0) || null;
        if (!target && !dryRun) throw new Error("the tracking issue was created but its number is unknown");
      }
    }
    write("summary", target, "summary", ["issue", "comment", String(target), "--body-file", "-"], summary);
    posted = true;
  } catch (error) {
    errors.push({ target: "summary", message: errorText(error) });
    log(`error: summary: ${errorText(error)}`);
  }
  return { written, errors, summary, dryRun, posted };
}
