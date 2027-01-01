// The evidence rules of the definition of done as DATA. The source of truth in words is docs/process/evidence-rules.md; this module is
// the table that ork-scrum.mjs, merge-check.mjs and close-loop.mjs read. It holds: the path classes (ordered G, D, T, N, U, A: the first match wins),
// classify (the strictest class wins, a rename counts under both names), kindOf (from the diff and the branches, never from a label), the rows (the lines
// that each class needs at merge-check, at READY and at PASS), the evidence line format (the line names its PR), the fit relations that compare trees
// through a local git, and the range check R. Nothing here calls GitHub: the callers give it the facts.

import { execFileSync } from "node:child_process";

// ---------------------------------------------------------------------------------------------------------------------
// Path classes (section 1 of the table)

export const CLASS_ORDER = ["G", "D", "T", "N", "U", "A"];
/** How strict a class is, for the one word that names a diff (the strictest wins). */
export const STRICTNESS = ["A", "U", "G", "D", "T", "N"];

const G_PATHS = [/^scripts\/github\//, /^\.claude\/hooks\//, /^\.claude\/agents\//, /^\.claude\/workflows\//, /^\.githooks\//, /^\.github\//, /^scripts\/check-secrets[^/]*$/, /^\.secrets-allowlist$/, /^\.claude\/products\//, /^CLAUDE\.md$/, /^docs\/process\/evidence-rules\.md$/];
const D_PATHS = [/^docs\/(adr|planning|wireframes)\//, /^\.claude\/data\/(?:.*\/)?[^/]*-(?:spec|plan|design)\.md$/];
const N_PATHS = [/^\.claude\//, /^docs\//, /^\.gitignore$/, /^[^/]+\.md$/, /^version$/];
const TEST_FILE = /\.(test\.tsx?|db\.test\.ts)$/;
const U_PATHS = [
  /^components\//, /^app\/(?!api\/|actions\/)/, /^(styles|public|assets|hooks)\//, /^(tailwind\.config\.ts|postcss\.config\.mjs)$/,
  /^lib\/(?:.*\/)?content\//, /^lib\/i18n\/messages\//, /^lib\/(?:.*\/)?texts\.ts$/, /^lib\/(?:.*\/)?[^/]*-texts\.ts$/,
];

/** The class of one path: the FIRST class in the order G, D, T, N, U, A that matches, so the path wins over the test suffix. */
export function classOf(file) {
  if (G_PATHS.some((re) => re.test(file))) return "G";
  if (D_PATHS.some((re) => re.test(file))) return "D";
  const isN = N_PATHS.some((re) => re.test(file));
  if (/^e2e\//.test(file) || /^\.claude\/data\/e2e-diet-verdicts[^/]*\.tsv$/.test(file) || (!isN && (TEST_FILE.test(file) || /(^|\/)fixtures\//.test(file)))) return "T";
  if (isN) return "N";
  if (U_PATHS.some((re) => re.test(file))) return "U";
  return "A";
}

/** The classes of a list of paths (the old name of a rename counts: the caller lists both names). { classes: Set, strictest, app, ui }. */
export function classify(names) {
  // A PR that lists no path is read as N (no app code): it still needs its Tests line
  const classes = new Set(names.length === 0 ? ["N"] : names.map(classOf));
  const strictest = STRICTNESS.find((c) => classes.has(c)) ?? "N";
  return { classes, strictest, app: classes.has("A") || classes.has("U"), ui: classes.has("U") };
}

// ---------------------------------------------------------------------------------------------------------------------
// Targets and kinds

/** The target of a PR from its base branch: main, milestone or other. */
export const targetOf = (base) => (base === "main" ? "main" : /^milestone\/[^/]+/.test(base) ? "milestone" : "other");
/** A milestone PR: the head branch is milestone/<slug> and the base is main. */
export const isMilestonePr = (headRef, base) => base === "main" && /^milestone\/[^/]+/.test(headRef ?? "");

/**
 * The kind of a PR (section 3), from the diff and the branches. Never from a label. `epicPath` says that the milestone PR takes the epic path (row i).
 * Returns { id, classes, target }.
 */
export function kindOf({ names, base, headRef, epicPath = false }) {
  const c = classify(names);
  const target = targetOf(base);
  if (target === "other") return { id: "f2", classes: c.classes, target };
  if (target === "milestone") return { id: "f", classes: c.classes, target };
  if (isMilestonePr(headRef, base)) return { id: epicPath ? "i" : "i2", classes: c.classes, target };
  if (c.ui) return { id: "e", classes: c.classes, target };
  if (c.classes.has("A")) return { id: "d", classes: c.classes, target };
  if (c.classes.has("G")) return { id: "a2", classes: c.classes, target };
  if (c.classes.has("T")) return { id: "b", classes: c.classes, target };
  if (c.classes.has("D")) return { id: "c", classes: c.classes, target };
  return { id: "a", classes: c.classes, target };
}

// ---------------------------------------------------------------------------------------------------------------------
// The rows: the lines each class needs, at each stage (section 3)

/** The lines of each class. `second` says that the class needs the second reviewer, in a project that has one. `pr` are the lines that name the PR and fit its head; `garden` are the lines that name the build PR and fit the build B. */
const APP_PR = ["judge", "security", "gates"];
export const ROWS = {
  N: { pr: ["tests"], garden: [], second: false },
  G: { pr: ["judge", "tests"], garden: [], second: false },
  D: { pr: ["judge", "tests"], garden: [], second: false },
  T: { pr: ["judge", "gates"], garden: [], second: false },
  A: { pr: APP_PR, garden: ["qa"], second: true },
  U: { pr: APP_PR, garden: ["qa", "designer"], second: true },
};

/**
 * The lines that a PR needs at a stage. stage is "merge" (merge-check), "ready" or "pass". The union of the classes is taken (a mixed PR needs the
 * lines of each of its classes) and a Gates line covers a Tests line. `hasSecond` says if the project has a second reviewer (hasSecondReviewer in
 * flow-gh.mjs reads the setting). Without one no stage needs a Second line. Returns { pr: [names], garden: [names], second: bool, applicable: bool }.
 */
export function requiredLines(classes, target, stage, hasSecond = false) {
  const none = { pr: [], garden: [], second: false, applicable: false };
  if (target === "other") return none;
  const pr = new Set();
  const garden = new Set();
  let app = false;
  let second = false;
  for (const c of classes) {
    const row = ROWS[c];
    if (!row) continue;
    row.pr.forEach((n) => pr.add(n));
    if (c === "A" || c === "U") {
      app = true;
      second = second || row.second;
      row.garden.forEach((n) => garden.add(n));
    }
  }
  if (pr.has("gates")) pr.delete("tests");
  // A PR into a milestone has only its own lines, at every stage: QA, the designer and the second reviewer come with the milestone build, once for
  // the issue (rows g and i), which the caller adds
  if (target === "milestone") return { pr: [...pr], garden: [], second: false, applicable: true };
  // A kind without app code has no second review: READY does not apply, and merge-check and PASS need its own lines
  if (!app) return stage === "ready" ? none : { pr: [...pr], garden: [], second: false, applicable: true };
  // An app PR into main: merge-check needs all the PASS lines (the lines are checked directly for Refs, through the record for Closes)
  return { pr: [...pr], garden: [...garden], second: hasSecond && second && stage !== "ready", applicable: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// Evidence lines: "<Name>: <verdict> #<pr> <commit> [<Garden tag>] <source>"

const COMMIT = "([0-9a-f]{7,40})";
const SOURCE = "((?:/|https?://)\\S+|channel:\\d+)";
const PR = "#(\\d+)";
const re = (head, verdict, tagged) => new RegExp(`^${head}: (${verdict}) ${PR} ${COMMIT}${tagged ? " (\\S+)" : ""} ${SOURCE}[ \\t]*$`, "gm");
/** The kinds of lines. `ok` is the verdict that counts. `tagged` lines carry the Garden tag before the source. */
export const LINES = {
  judge: { label: "Judge", ok: "APPROVED", line: "Judge: APPROVED #<pr> <commit> <source>", pattern: re("Judge", "APPROVED|NEEDS FIXES", false) },
  security: { label: "Security", ok: "APPROVED", line: "Security: APPROVED #<pr> <commit> <source>", pattern: re("Security", "APPROVED|NEEDS FIXES", false) },
  gates: { label: "Gates", ok: "9 of 9 PASS", line: "Gates: 9 of 9 PASS #<pr> <commit> <source>", pattern: re("Gates", "\\d of 9 PASS", false) },
  tests: { label: "Tests", ok: "PASS", line: "Tests: PASS #<pr> <commit> <source>", pattern: re("Tests", "PASS|FAIL", false) },
  qa: { label: "QA", ok: "PASS", line: "QA: PASS #<pr> <commit> <source>", pattern: re("QA", "PASS|FAIL|NEEDS FIXES", false) },
  designer: { label: "Designer", ok: "APPROVED", tagged: true, line: "Designer: APPROVED #<pr> <commit> <Garden tag> <source>", pattern: re("Designer", "APPROVED|NEEDS FIXES", true) },
  second: { label: "Second reviewer", ok: "APPROVED", tagged: true, line: "Second reviewer: APPROVED #<pr> <commit> <Garden tag> <source>", pattern: re("Second reviewer", "APPROVED|NEEDS FIXES", true) },
};
export const LINE_NAMES = Object.keys(LINES);
/** Only these authors count (O3). */
export const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

/**
 * Reads the lines of a list of comments: { body, createdAt, updatedAt, association, order }. A comment that was edited (updated_at is not created_at)
 * or that a non-collaborator wrote does not count. Returns the lines, oldest first: { name, verdict, pr, commit, tag, source }.
 */
export function parseLines(comments) {
  const sorted = [...comments].sort((a, b) => (a.createdAt && b.createdAt && a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1) : a.order - b.order));
  const out = [];
  for (const comment of sorted) {
    if (comment.updatedAt && comment.createdAt && comment.updatedAt !== comment.createdAt) continue;
    if (!TRUSTED_ASSOCIATIONS.includes(comment.association)) continue;
    for (const [name, kind] of Object.entries(LINES)) {
      for (const m of comment.body.matchAll(new RegExp(kind.pattern.source, kind.pattern.flags))) {
        out.push({ name, verdict: m[1], pr: Number(m[2]), commit: m[3], tag: kind.tagged ? m[4] : null, source: m[m.length - 1] });
      }
    }
  }
  return out;
}

/** The newest line of a kind for a PR, or null. A newer NEEDS FIXES or FAIL voids an older pass. */
export function newest(lines, name, pr) {
  const mine = lines.filter((l) => l.name === name && l.pr === pr);
  return mine.length === 0 ? null : mine[mine.length - 1];
}

// ---------------------------------------------------------------------------------------------------------------------
// Fit relations: they compare trees through a local git, and are used for staleness only (which PR a line belongs to comes from its #<pr>)

/** The paths that differ between two commits, with the old name of a rename: [{ path }]. Throws ReadError-like errors from the git object. */
export function diffClasses(git, from, to) {
  const names = git.diffNames(from, to);
  return classify(names);
}

/** drift: how much may have changed after a line: "exact" (nothing), "N" (only N paths) or "TN" (only T and N paths). */
export function driftOk(git, from, to, drift) {
  if (git.tree(from) === git.tree(to)) return true;
  if (drift === "exact") return false;
  const allowed = drift === "N" ? ["N"] : ["T", "N"];
  const { classes } = diffClasses(git, from, to);
  return [...classes].every((c) => allowed.includes(c));
}

/** How much drift each line allows between its commit and the head it must cover (section 2). */
export const HEAD_DRIFT = { judge: "N", security: "TN", gates: "exact", tests: "exact", qa: "TN", second: "TN" };

/**
 * The problems of the lines that name one PR and fit its head, for the names in `names`. A Gates line on the exact tree also counts as a Tests line.
 * Returns a list of texts.
 */
export function prLineProblems({ lines, pr, head, names, git }) {
  const problems = [];
  for (const name of names) {
    const kind = LINES[name];
    let line = newest(lines, name, pr);
    if (name === "tests" && (!line || line.verdict !== kind.ok)) {
      const gates = newest(lines, "gates", pr);
      if (gates && gates.verdict === LINES.gates.ok && driftOk(git, gates.commit, head, "exact")) continue;
    }
    if (!line) problems.push(`no line "${kind.line.replace("<pr>", String(pr))}" for PR #${pr}`);
    else if (line.verdict !== kind.ok) problems.push(`the newest "${kind.label}" line of PR #${pr} says ${line.verdict}, not ${kind.ok}`);
    else if (!driftOk(git, line.commit, head, HEAD_DRIFT[name])) problems.push(`the "${kind.label}" line of PR #${pr} (${line.commit.slice(0, 12)}) is stale: ${HEAD_DRIFT[name] === "exact" ? "the tree of the head changed after it" : HEAD_DRIFT[name] === "N" ? "a path that is not N changed after it" : "a path that is not T or N changed after it"} (head ${head.slice(0, 12)})`);
  }
  return problems;
}

/**
 * The problems of the Garden lines, once for a build PR: QA (and the designer, and the second reviewer at PASS) on the build B. B is the commit of the
 * newest Second line at PASS, and of the newest QA line before, or at every stage in a project with no second reviewer (`second` is false). `heads` are the heads that merge (a PR into main: its head must be TN-only after B).
 * Returns { problems, build }.
 * @param {{ lines: any[], buildPr: number, names: string[], second: boolean, git: any, heads?: string[] }} args
 */
export function gardenProblems({ lines, buildPr, names, second, git, heads = [] }) {
  const problems = [];
  const secondLine = second ? newest(lines, "second", buildPr) : null;
  const qaLine = newest(lines, "qa", buildPr);
  let build = null;
  if (second) {
    if (!secondLine) problems.push(`no line "${LINES.second.line.replace("<pr>", String(buildPr))}" for the build PR #${buildPr}`);
    else if (secondLine.verdict !== LINES.second.ok) problems.push(`the newest "Second reviewer" line of PR #${buildPr} says ${secondLine.verdict}, not APPROVED`);
    else build = secondLine.commit;
  } else if (qaLine && qaLine.verdict === LINES.qa.ok) build = qaLine.commit;
  for (const name of names) {
    if (name === "second") continue;
    const line = newest(lines, name, buildPr);
    const kind = LINES[name];
    if (!line) problems.push(`no line "${kind.line.replace("<pr>", String(buildPr))}" for the build PR #${buildPr}`);
    else if (line.verdict !== kind.ok) problems.push(`the newest "${kind.label}" line of PR #${buildPr} says ${line.verdict}, not ${kind.ok}`);
    else if (build !== null && name === "gates") {
      // The Gates line of a Garden build is on the exact tree of B (O6)
      if (!driftOk(git, line.commit, build, "exact")) problems.push(`the "Gates" line of PR #${buildPr} (${line.commit.slice(0, 12)}) is not on the exact tree of the build ${build.slice(0, 12)}`);
    } else if (build !== null) {
      // QA and the designer name B, or an earlier commit that only T and N paths separate from B, and never a commit after B
      const sameBuild = line.commit === build || build.startsWith(line.commit) || line.commit.startsWith(build) || (git.isAncestor(line.commit, build) && driftOk(git, line.commit, build, "TN"));
      if (!sameBuild) problems.push(`the "${kind.label}" line of PR #${buildPr} (${line.commit.slice(0, 12)}) is not for the build ${build.slice(0, 12)}: it is after it or a G, D, U or A path lies between`);
    }
  }
  if (build !== null) {
    for (const head of heads) {
      if (!driftOk(git, build, head, "TN")) problems.push(`the head ${head.slice(0, 12)} that merges is not the build ${build.slice(0, 12)}: a G, D, U or A path changed after the build, which voids QA, the designer and the second reviewer`);
    }
  }
  return { problems, build };
}

// ---------------------------------------------------------------------------------------------------------------------
// The local git (section 1, "Local git") and the range check R

/** The real local git: a clone with origin/main, the milestone branch and the parents of each merge. A missing commit is a failure, never a pass. */
/** `exec` is for a test (the runner of git commands). */
export function realGit(dir = process.cwd(), exec = execFileSync) {
  const run = (args, { allowFail = false } = {}) => {
    try {
      return exec("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      if (allowFail) return null;
      throw error;
    }
  };
  const has = (c) => run(["cat-file", "-e", `${c}^{commit}`], { allowFail: true }) !== null;
  const need = (c) => {
    if (has(c)) return;
    // The tool fetches first, and a commit that is still missing is an error: exit 2, never a pass
    run(["fetch", "--quiet", "origin", c], { allowFail: true });
    if (!has(c)) throw new Error(`the commit ${c} is not in the local clone (git fetch origin did not bring it)`);
  };
  // The head of a PR whose branch was deleted is still at refs/pull/<n>/head: fetch it there, and a commit that is still missing is an error
  const ensurePrHead = (number, sha) => {
    if (has(sha)) return;
    run(["fetch", "--quiet", "origin", `pull/${number}/head`], { allowFail: true });
    if (!has(sha)) need(sha);
  };
  return {
    has,
    need,
    ensurePrHead,
    tree: (c) => (need(c), run(["rev-parse", `${c}^{tree}`]).trim()),
    diffNames: (a, b) => {
      need(a);
      need(b);
      const names = [];
      for (const line of run(["diff", "--name-status", "-M", a, b]).split("\n").filter(Boolean)) {
        const parts = line.split("\t");
        names.push(...parts.slice(1));
      }
      return names;
    },
    isAncestor: (a, b) => (need(a), need(b), run(["merge-base", "--is-ancestor", a, b], { allowFail: true }) !== null),
    parents: (c) => (need(c), run(["rev-list", "--parents", "-n", "1", c]).trim().split(" ").slice(1)),
    firstParentChain: (base, head) => run(["rev-list", "--first-parent", "--reverse", `${base}..${head}`]).split("\n").filter(Boolean),
    mergeBase: (a, b) => (need(a), need(b), run(["merge-base", a, b]).trim()),
    // The mechanical merge with fixed options, so that one git version gives one answer (git 2.38 or later)
    mergeTree: (p1, p2) => {
      const out = run(["-c", "merge.renames=true", "-c", "merge.directoryRenames=false", "merge-tree", "--write-tree", p1, p2], { allowFail: true });
      return out === null ? null : out.split("\n")[0].trim();
    },
  };
}

/**
 * The range check R (rows i and i2): each commit on the first-parent chain from M back to the merge base with origin/main is one of
 * (1) the squash commit of a merged PR into the milestone that has its own valid lines of row f (`squashProblems(commit)` returns the problems, or null
 * when no merged PR into the milestone has this squash commit), (2) a clean merge of main, (3) an N-only commit, or (4) anything else, which needs a
 * Judge and a Security line that name the milestone PR and that commit (`milestoneLines(commit)` says if both exist). Returns a list of texts.
 */
export function rangeCheck({ git, head, main = "origin/main", squashProblems, milestoneLines }) {
  const problems = [];
  const base = git.mergeBase(main, head);
  for (const commit of git.firstParentChain(base, head)) {
    const parents = git.parents(commit);
    const short = commit.slice(0, 12);
    if (parents.length === 2) {
      const [p1, p2] = parents;
      const clean = git.isAncestor(p2, main) && git.mergeTree(p1, p2) !== null && git.mergeTree(p1, p2) === git.tree(commit);
      if (clean) continue;
    } else if (parents.length === 1 && classify(git.diffNames(parents[0], commit)).classes.size > 0 && [...classify(git.diffNames(parents[0], commit)).classes].every((c) => c === "N")) {
      continue;
    }
    const squash = squashProblems(commit);
    if (squash !== null) {
      if (squash.length > 0) problems.push(`the commit ${short} is the squash commit of a PR whose lines are not valid: ${squash.join("; ")}`);
      continue;
    }
    if (!milestoneLines(commit)) problems.push(`the commit ${short} in the milestone is no squash commit of a merged PR, no clean merge of main and no N-only commit: it is app code with no Judge and Security line that name the milestone PR and this commit`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// I11: no file outside class T imports a T path (O7). A file of class T is only read by tests, so a change to it needs no Security line and no Garden run.

const IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+|@\/[^"']+)["']/g;

/** The files (not of class T, not tests) that import a path of class T. `entries` are { path, text }. Returns [{ path, imports }]. */
export function findTestImports(entries) {
  const found = [];
  for (const entry of entries) {
    // A test file may import anything (a test of a test path is still a test); only app and tool code must not read a T path
    if (classOf(entry.path) === "T" || TEST_FILE.test(entry.path) || !/\.(mjs|js|ts|tsx)$/.test(entry.path)) continue;
    const dir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
    for (const m of entry.text.matchAll(IMPORT)) {
      const spec = m[1];
      const parts = (spec.startsWith("@/") ? spec.slice(2) : `${dir}/${spec}`).split("/");
      const stack = [];
      for (const part of parts) {
        if (part === "" || part === ".") continue;
        if (part === "..") stack.pop();
        else stack.push(part);
      }
      const resolved = stack.join("/");
      if (["", ".ts", ".tsx", ".mjs", "/index.ts"].some((ext) => classOf(`${resolved}${ext}`) === "T" && (/(^|\/)fixtures(\/|$)/.test(resolved) || /^e2e\//.test(resolved) || TEST_FILE.test(`${resolved}${ext}`)))) found.push({ path: entry.path, imports: spec });
    }
  }
  return found;
}
