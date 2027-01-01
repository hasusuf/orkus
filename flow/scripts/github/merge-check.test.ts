import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { checkPr, issuesOf, main } from "./merge-check.mjs";
import { R, cmt, fakeGh, line, mainRef, makeProject, makeRepo, prAnswers, type PrSpec } from "./evidence-fixtures";

/**
 * scripts/github/merge-check.mjs: the step before gh pr merge, by the table of docs/process/evidence-rules.md. One test for each kind of the table, then the
 * invariants. The fit relations run on a real git repo (evidence-fixtures.ts); GitHub is a fake that answers from a map.
 */
// The cases are sync bodies on a real git repo (several git processes each). Alone MC-A5 takes about 2 s; under the load of a
// full npm test next to the db suite it passed the 5 s default. Same rule as db-tests-by-impact.test.ts.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const repo = makeRepo();
// These cases are for a project that has a second reviewer. The cases of a project without one turn the setting off.
const withSecond = makeProject({ secondReviewer: true });
const withoutSecond = makeProject({ secondReviewer: false });
const restoreProject = withSecond.use();
afterAll(() => {
  restoreProject();
  withSecond.cleanup();
  withoutSecond.cleanup();
  repo.cleanup();
});
const base = repo.commit({ "lib/a.ts": "a", "lib/a.test.ts": "t", "docs/x.md": "x", "docs/adr/0001-a.md": "adr", "e2e/a.spec.ts": "e", "components/ui-a.tsx": "u", "scripts/github/tool.mjs": "t", version: "1" }, "base");
repo.setOriginMain(base);
mainRef.sha = base;
const git = repo.realGit();

/** A head commit on a branch from `from` with the given file changes */
const headOf = (files: Record<string, string | null>, from = base) => (repo.branch("pr", from), repo.commit(files, "head"));

type World = { spec: Partial<PrSpec> & { head: string }; lines?: string[]; extra?: Record<string, unknown>; number?: number };
function check(w: World) {
  const number = w.number ?? 900;
  const answers: Record<string, unknown> = {
    ...prAnswers({ number, ...w.spec }),
    [`${R}issues/${number}/comments`]: (w.lines ?? []).map((l) => cmt(l)),
    ...w.extra,
  };
  const { run } = fakeGh(answers);
  const out: string[] = [];
  const code = main([String(number)], { run, git, log: (l: string) => out.push(l), error: () => {} });
  return { code, out, text: out.join("\n") };
}

describe("MC-A the kinds of the table at merge-check", () => {
  it("MC-A1 (a) a no-app-code PR needs a Tests line on its head: accepted with it, refused when missing, stale after a change, or for another PR", () => {
    const head = headOf({ "docs/x.md": "y" });
    const spec = { head, files: ["docs/x.md"] };
    expect(check({ spec, lines: [line.tests(900, head)] }).code).toBe(0);
    expect(check({ spec, lines: [] }).text).toContain('no line "Tests: PASS #900 <commit> <source>" for PR #900');
    expect(check({ spec, lines: [line.tests(900, base)] }).text).toContain("stale");
    expect(check({ spec, lines: [line.tests(899, head)] }).code).toBe(1);
    expect(check({ spec, lines: [line.gates(900, head)] }).code).toBe(0);
    expect(check({ spec, lines: [line.tests(900, head, "FAIL")] }).text).toContain("says FAIL");
  });

  it("MC-A2 (a2) an enforcement PR needs Judge and Tests; Judge may be an N-only change behind the head", () => {
    const head = headOf({ "scripts/github/tool.mjs": "t2" });
    const spec = { head, files: ["scripts/github/tool.mjs", "docs/x.md"] };
    expect(check({ spec, lines: [line.judge(900, head), line.tests(900, head)] }).code).toBe(0);
    expect(check({ spec, lines: [line.tests(900, head)] }).text).toContain("no line \"Judge: APPROVED #900");
    expect(check({ spec, lines: [line.judge(900, head)] }).text).toContain("no line \"Tests: PASS #900");
    const docsAfter = headOf({ "docs/x.md": "z" }, head);
    expect(check({ spec: { head: docsAfter, files: spec.files }, lines: [line.judge(900, head), line.tests(900, docsAfter)] }).code).toBe(0);
    const appAfter = headOf({ "scripts/github/tool.mjs": "t3" }, head);
    expect(check({ spec: { head: appAfter, files: spec.files }, lines: [line.judge(900, head), line.tests(900, appAfter)] }).text).toContain('the "Judge" line of PR #900');
  });

  it("MC_A3 (b) a test-only PR needs Judge and Gates", () => {
    const head = headOf({ "lib/a.test.ts": "t2" });
    const spec = { head, files: ["lib/a.test.ts", "e2e/a.spec.ts"] };
    expect(check({ spec, lines: [line.judge(900, head), line.gates(900, head)] }).code).toBe(0);
    expect(check({ spec, lines: [line.judge(900, head), line.tests(900, head)] }).text).toContain('no line "Gates: 9 of 9 PASS #900');
    expect(check({ spec, lines: [line.gates(900, head)] }).text).toContain('no line "Judge');
  });

  it("MC-A4 (c) a design PR needs Judge and Tests, with the Judge line N-only behind the head", () => {
    const head = headOf({ "docs/adr/0001-a.md": "adr2" });
    const spec = { head, files: ["docs/adr/0001-a.md"] };
    expect(check({ spec, lines: [line.judge(900, head), line.tests(900, head)] }).code).toBe(0);
    expect(check({ spec, lines: [line.tests(900, head)] }).code).toBe(1);
    // After the Judge line a D change is not N-only? D is not N: a design change after the Judge line makes it stale
    const later = headOf({ "docs/adr/0001-a.md": "adr3" }, head);
    expect(check({ spec: { head: later, files: spec.files }, lines: [line.judge(900, head), line.tests(900, later)] }).text).toContain("stale");
  });

  it("MC-A5 (d) an app PR into main needs Judge, Security, Gates on the head and QA and Second on B, and must contain origin/main", () => {
    const head = headOf({ "lib/a.ts": "b" });
    const spec = { head, files: ["lib/a.ts"] };
    const all = [line.judge(900, head), line.security(900, head), line.gates(900, head), line.qa(900, head), line.second(900, head)];
    expect(check({ spec, lines: all }).code).toBe(0);
    for (const [i, name] of [[0, "Judge"], [1, "Security"], [2, "Gates"], [3, "QA"], [4, "Second reviewer"]] as const) {
      const r = check({ spec, lines: all.filter((_, at) => at !== i) });
      expect(r.code, name).toBe(1);
      expect(r.text, name).toContain(`no line "${name}:`);
    }
    // No designer line is needed without U
    expect(check({ spec, lines: all }).text).not.toContain("Designer");
  });

  it("MC-A5b (d) with no second reviewer in the project: the same PR passes without the Second line, every other line is still needed, and QA names the build", () => {
    const restore = withoutSecond.use();
    try {
      const head = headOf({ "lib/a.ts": "b" });
      const spec = { head, files: ["lib/a.ts"] };
      const all = [line.judge(900, head), line.security(900, head), line.gates(900, head), line.qa(900, head)];
      expect(check({ spec, lines: all }).text).not.toContain("Second reviewer");
      expect(check({ spec, lines: all }).code).toBe(0);
      for (const [i, name] of [[0, "Judge"], [1, "Security"], [2, "Gates"], [3, "QA"]] as const) {
        const r = check({ spec, lines: all.filter((_, at) => at !== i) });
        expect(r.code, name).toBe(1);
        expect(r.text, name).toContain(`no line "${name}:`);
      }
      // An app change after the QA build is stale
      const later = headOf({ "lib/a.ts": "c" }, head);
      const stale = check({ spec: { head: later, files: ["lib/a.ts"] }, lines: [line.judge(900, later), line.security(900, later), line.gates(900, later), line.qa(900, head)] });
      expect(stale.code).toBe(1);
      expect(stale.text).toContain(`is not the build ${head.slice(0, 12)}`);
    } finally {
      restore();
    }
  });

  it("MC-A5c a project.json with a wrong secondReviewer value is exit 2, never a pass", () => {
    const wrong = makeProject({ secondReviewer: "yes" });
    const restore = wrong.use();
    try {
      const head = headOf({ "lib/a.ts": "b" });
      const lines = [line.judge(900, head), line.security(900, head), line.gates(900, head), line.qa(900, head), line.second(900, head)];
      expect(check({ spec: { head, files: ["lib/a.ts"] }, lines }).code).toBe(2);
    } finally {
      restore();
      wrong.cleanup();
    }
  });

  it("MC-A6 (e) a UI PR into main also needs the Designer line on B, or an earlier commit that only T and N separate from B", () => {
    const head = headOf({ "components/ui-a.tsx": "u2" });
    const spec = { head, files: ["components/ui-a.tsx", "lib/a.ts"] };
    const all = [line.judge(900, head), line.security(900, head), line.gates(900, head), line.qa(900, head), line.second(900, head)];
    expect(check({ spec, lines: all }).text).toContain('no line "Designer: APPROVED #900');
    expect(check({ spec, lines: [...all, line.designer(900, head)] }).code).toBe(0);
    expect(check({ spec, lines: [...all, line.designer(900, base)] }).text).toContain('the "Designer" line of PR #900');
  });

  it("MC-A7 (f) a slice PR into a milestone needs the lines of its classes naming THIS PR, and no QA, Designer or Second", () => {
    const spec = (head: string, files: string[]) => ({ head, base: "milestone/m1", files });
    const app = headOf({ "lib/a.ts": "c" });
    const three = [line.judge(900, app), line.security(900, app), line.gates(900, app)];
    expect(check({ spec: spec(app, ["lib/a.ts"]), lines: three }).code).toBe(0);
    for (const [i, n] of [[0, "Judge"], [1, "Security"], [2, "Gates"]] as const) expect(check({ spec: spec(app, ["lib/a.ts"]), lines: three.filter((_, at) => at !== i) }).text, n).toContain(`no line "${n}:`);
    // UI slices need no designer line, test slices need Judge and Gates, enforcement and design slices Judge and Tests, N slices Tests
    expect(check({ spec: spec(app, ["components/ui-a.tsx"]), lines: three }).code).toBe(0);
    expect(check({ spec: spec(app, ["lib/a.test.ts"]), lines: [line.judge(900, app), line.gates(900, app)] }).code).toBe(0);
    expect(check({ spec: spec(app, ["scripts/github/tool.mjs"]), lines: [line.judge(900, app), line.tests(900, app)] }).code).toBe(0);
    expect(check({ spec: spec(app, ["docs/adr/0001-a.md"]), lines: [line.judge(900, app), line.tests(900, app)] }).code).toBe(0);
    expect(check({ spec: spec(app, ["docs/x.md"]), lines: [line.tests(900, app)] }).code).toBe(0);
    expect(check({ spec: spec(app, ["docs/x.md"]), lines: [] }).code).toBe(1);
    // I6: no carry: a line of an earlier PR, or of another PR, does not count
    expect(check({ spec: spec(app, ["lib/a.ts"]), lines: [line.judge(899, app), line.security(899, app), line.gates(900, app)] }).code).toBe(1);
  });

  it("MC-A8 (f2) a PR into another branch (a stacked PR) needs no line: its code is checked when its base reaches a milestone or main", () => {
    const head = headOf({ "lib/a.ts": "d" });
    const r = check({ spec: { head, base: "slice/12-x", files: ["lib/a.ts"] }, lines: [] });
    expect(r.code).toBe(0);
  });
});

describe("MC-B the invariants at merge-check", () => {
  const head = (() => headOf({ "lib/a.ts": "e" }))();
  const spec = { head, files: ["lib/a.ts"] };
  const all = [line.judge(900, head), line.security(900, head), line.gates(900, head), line.qa(900, head), line.second(900, head)];

  it("MC-B1 an app PR into main that is behind the REAL main is refused: the commit of main comes from GitHub, so a stale local origin/main cannot hide it", () => {
    // The local origin/main stays at base (stale); GitHub says that main moved to a commit that the clone holds
    const moved = repo.commit({ "docs/x.md": "main moved" });
    expect(repo.sha("refs/remotes/origin/main")).toBe(base);
    mainRef.sha = moved;
    const r = check({ spec, lines: all });
    expect(r.code).toBe(1);
    expect(r.text).toContain("is behind main");
    expect(r.text).toContain(`the current main (${moved.slice(0, 12)})`);
    mainRef.sha = base;
    expect(check({ spec, lines: all }).code).toBe(0);
    // A no-app-code PR may be behind main: the rule is for app code
    const docs = headOf({ "docs/x.md": "q" });
    mainRef.sha = repo.commit({ "docs/x.md": "main moved 2" });
    const behind = check({ spec: { head: docs, files: ["docs/x.md"] }, lines: [line.tests(900, docs)] });
    mainRef.sha = base;
    expect(behind.code).toBe(0);
  });

  it("MC-B1b the commit of main that the clone cannot get is exit 2, never a pass, and so is an answer of GitHub that has no sha", () => {
    mainRef.sha = "8".repeat(40);
    const r = check({ spec, lines: all });
    mainRef.sha = base;
    expect(r.code).toBe(2);
    expect(r.text).toBe("");
    const { run } = fakeGh({ ...prAnswers({ number: 900, ...spec }), [`${R}issues/900/comments`]: all.map((l) => cmt(l)), [`${R}git/ref/heads/main`]: { object: {} } });
    expect(main(["900"], { run, git, log: () => {}, error: () => {} })).toBe(2);
  });

  it("MC-B2 a line of an earlier merged PR of the story does not judge the new code of this PR: the judge's simulation", () => {
    const x = headOf({ "lib/a.ts": "first pr" });
    const g = headOf({ "lib/a.ts": "second pr" }, x);
    const slice = { head: g, base: "milestone/m1", files: ["lib/a.ts"] };
    // The Judge and Security lines name PR 10 at X (it merged), and only the gates line names PR 20
    const stale = check({ spec: slice, number: 20, lines: [line.judge(10, x), line.security(10, x), line.gates(20, g)] });
    expect(stale.code).toBe(1);
    expect(stale.text).toContain('no line "Judge: APPROVED #20 <commit> <source>" for PR #20');
    expect(stale.text).toContain('no line "Security: APPROVED #20');
    expect(check({ spec: slice, number: 20, lines: [line.judge(20, g), line.security(20, g), line.gates(20, g)] }).code).toBe(0);
    // Two PRs with different N-only heads: each needs its own line
    const n1 = headOf({ "docs/x.md": "n1" });
    const n2 = headOf({ "docs/x.md": "n2" }, n1);
    expect(check({ spec: { head: n2, base: "milestone/m1", files: ["docs/x.md"] }, number: 21, lines: [line.tests(20, n1)] }).code).toBe(1);
  });

  it("MC-B3 a line without a source, in an edited comment, or by a non-collaborator does not count; the output says claimed", () => {
    const h = headOf({ "docs/x.md": "i7" });
    const spec7 = { head: h, files: ["docs/x.md"] };
    const withComment = (comment: Record<string, unknown>) => {
      const { run } = fakeGh({ ...prAnswers({ number: 900, ...spec7 }), [`${R}issues/900/comments`]: [comment] });
      const out: string[] = [];
      return { code: main(["900"], { run, git, log: (l: string) => out.push(l), error: () => {} }), text: out.join("\n") };
    };
    expect(withComment(cmt(line.tests(900, h))).code).toBe(0);
    expect(withComment(cmt(line.tests(900, h))).text).toContain("claimed verdicts with their source, which the tool does not open");
    expect(withComment(cmt(`Tests: PASS #900 ${h}`)).code).toBe(1);
    expect(withComment(cmt(line.tests(900, h), { updated_at: "2026-12-05T00:00:00Z" })).code).toBe(1);
    expect(withComment(cmt(line.tests(900, h), { author_association: "NONE" })).code).toBe(1);
    expect(withComment(cmt(line.tests(900, h), { author_association: "CONTRIBUTOR" })).code).toBe(1);
  });

  it("MC-B4 a label cannot weaken a rule: the answer is the same with and without type:epic and other labels, because no label is read", () => {
    const bare = check({ spec, lines: [] });
    const labelled = check({ spec, lines: [], extra: { [`${R}pulls/900`]: { ...(prAnswers({ number: 900, ...spec })[`${R}pulls/900`] as object), labels: [{ name: "type:epic" }, { name: "type:chore" }] } } });
    expect(labelled.text).toBe(bare.text);
    expect(labelled.code).toBe(1);
    expect(readFileSync(path.resolve(__dirname, "evidence-rules.mjs"), "utf8")).not.toMatch(/labels?\b.*type:epic|\.labels/);
  });

  it("MC-B5 READY text and a hand typed PASS are no lines: a comment that holds the READY output gives no line", () => {
    const h = headOf({ "docs/x.md": "i8" });
    const readyText = "Ork Scrum: READY FOR REVIEW for #782. Nothing is recorded.\nOK evidence: the lines of the table";
    const r = check({ spec: { head: h, files: ["docs/x.md"] }, lines: [readyText, "Ork Scrum: PASS"] });
    expect(r.code).toBe(1);
  });

  it("MC-B6 an app commit pushed to the milestone, a fix PR that closes an epic: each needs its own Judge and Security line for its head", () => {
    const fix = headOf({ "lib/a.ts": "fix closing an epic" });
    const r = check({ spec: { head: fix, files: ["lib/a.ts"], body: "Closes #700" }, lines: [line.security(900, fix), line.gates(900, fix), line.qa(900, fix), line.second(900, fix)] });
    // The PR closes an issue into main: the record is needed, and without an issue answer the check cannot read it: exit 2, never a pass
    expect([1, 2]).toContain(r.code);
    expect(r.code).not.toBe(0);
  });
});

describe("MC-C naming, state and exit codes", () => {
  const h = headOf({ "docs/x.md": "mcc" });
  it("MC-C1 a PR that names no issue, and a PR that is merged or closed, is refused", () => {
    const none = check({ spec: { head: h, files: ["docs/x.md"], body: "no issue here" }, lines: [line.tests(900, h)] });
    expect(none.code).toBe(1);
    expect(none.text).toContain('names no issue: write "Closes #<issue>" or "Refs #<issue>"');
    const merged = check({ spec: { head: h, files: ["docs/x.md"], merged: true }, lines: [] });
    expect(merged.text).toContain("is not open (merged)");
    expect(merged.code).toBe(1);
  });

  it("MC-C2 exits 2 when gh fails, an answer cannot be read or a commit is missing, never a pass; and the script never writes", () => {
    const missing = "9".repeat(40);
    const absent = check({ spec: { head: missing, files: ["docs/x.md"] }, lines: [line.tests(900, missing)] });
    expect(absent.code).toBe(2);
    const out: string[] = [];
    const err: string[] = [];
    const bad = main(["900"], { run: () => ({ status: 1, stdout: "", stderr: "gh: HTTP 502" }), git, log: (l: string) => out.push(l), error: (l: string) => err.push(l) });
    expect(bad).toBe(2);
    expect(err.join("\n")).toContain("This is not a pass");
    expect(main([], { run: fakeGh({}).run, git, log: () => {}, error: () => {} })).toBe(2);
    expect(main(["x"], { run: fakeGh({}).run, git, log: () => {}, error: () => {} })).toBe(2);
    expect(readFileSync(path.resolve(__dirname, "merge-check.mjs"), "utf8")).not.toMatch(/--method|POST|issue comment|pr merge --/);
    void checkPr;
  });

  it("MC-C3 issuesOf reads Closes, Fixes and Resolves as closing and Refs as naming, once for each issue", () => {
    expect(issuesOf("Closes #3, fixes #4\nResolved: #5\nRefs #6 and Refs #3\nclosed #3")).toEqual({ closes: [3, 4, 5], refs: [6] });
    expect(issuesOf("no issue")).toEqual({ closes: [], refs: [] });
  });

  it("MC-C4 the merge recipe of the delivery flow runs the check before gh pr merge and says what the record proves", () => {
    const flow = readFileSync(path.resolve(__dirname, "../../docs/process/delivery-flow.md"), "utf8");
    expect(flow).toContain("node scripts/github/merge-check.mjs <pr>");
    expect(flow.indexOf("node scripts/github/merge-check.mjs <pr>")).toBeLessThan(flow.indexOf("gh pr merge <pr> --squash"));
    expect(flow).toContain("a claimed pass for that ref");
  });
});
