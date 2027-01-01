import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CLASS_ORDER, HEAD_DRIFT, LINES, ROWS, classOf, classify, driftOk, findTestImports, gardenProblems, kindOf, parseLines, prLineProblems, rangeCheck, realGit, requiredLines } from "./evidence-rules.mjs";
import { cmt, line, makeRepo } from "./evidence-fixtures";

/**
 * The table of docs/process/evidence-rules.md as tests: the path classes (section 1), the kinds and the rows (section 3), the lines and their fit
 * (sections 1 and 2), the range check R, and the invariants of section 6 that do not need GitHub. The fit relations run on a real git repo.
 */
const ROOT = path.resolve(__dirname, "../..");

describe("TB-1 the path classes (section 1): ordered G, D, T, N, U, A, the first match wins", () => {
  const table: [string, string][] = [
    // G enforcement: the path wins over the test suffix
    ["scripts/github/ork-scrum.mjs", "G"], ["scripts/github/ork-scrum.test.ts", "G"], [".claude/hooks/read-only-checkers.mjs", "G"], [".claude/hooks/read-only-checkers.test.ts", "G"],
    [".claude/agents/ork-qa.md", "G"], [".claude/workflows/ork-build.js", "G"], [".githooks/pre-push", "G"], [".github/release.yml", "G"], ["scripts/check-secrets.mjs", "G"], ["scripts/check-secrets.test.ts", "G"], [".secrets-allowlist", "G"],
    [".claude/products/billing.md", "G"], // O9: class G
    // D design
    ["docs/adr/0001-x.md", "D"], ["docs/planning/x.md", "D"], ["docs/wireframes/a.md", "D"], [".claude/data/shop-v2/m1/m1-spec.md", "D"], [".claude/data/foo-plan.md", "D"], [".claude/data/site-m1/m1-test-plan.md", "D"], [".claude/data/x-design.md", "D"], [".claude/data/service-triangle-redesign.md", "N"],
    // T tests of app code
    ["e2e/a/b.spec.ts", "T"], [".claude/data/e2e-diet-verdicts.tsv", "T"], [".claude/data/e2e-diet-verdicts-billing.tsv", "T"], ["lib/a.test.ts", "T"], ["components/a.test.tsx", "T"], ["lib/db/x.db.test.ts", "T"], ["lib/shop/fixtures/a.ts", "T"], ["scripts/fixtures/a.json", "T"],
    // N no app code: a test file under an N path is N
    [".claude/data/escapes.md", "N"], ["docs/process/delivery-flow.md", "N"], ["docs/process/x.test.ts", "N"], [".gitignore", "N"], ["README.md", "N"], ["CLAUDE.md", "G"], ["docs/process/evidence-rules.md", "G"], ["docs/process/back-office-conventions.md", "N"], ["version", "N"],
    // U UI app code
    ["components/manage/a.tsx", "U"], ["app/(site)/page.tsx", "U"], ["app/globals.css", "U"], ["styles/a.css", "U"], ["public/a.png", "U"], ["assets/a.svg", "U"], ["hooks/use-x.ts", "U"], ["tailwind.config.ts", "U"], ["postcss.config.mjs", "U"],
    ["lib/site/content/home.ts", "U"], ["lib/i18n/messages/en.json", "U"], ["lib/shop/content/a.ts", "U"], ["lib/shop/texts.ts", "U"], ["lib/shop/refund-texts.ts", "U"],
    // A other app code
    ["app/api/v1/x/route.ts", "A"], ["app/actions/contact.ts", "A"], ["lib/billing/pay.ts", "A"], ["package.json", "A"], ["package-lock.json", "A"], ["k8s/deployment.yaml", "A"], ["garden.yaml", "A"], ["deploy-all.sh", "A"], ["drizzle/0001.sql", "A"], ["scripts/sql/a.sql", "A"], ["server-deps/package.json", "A"], ["server.js", "A"], ["middleware.ts", "A"], ["lib/test-support/helper.ts", "A"], ["Dockerfile", "A"], ["next.config.mjs", "A"],
  ];
  it.each(table)("%s is class %s", (file, expected) => expect(classOf(file)).toBe(expected));

  it("TB-1b the order is G, D, T, N, U, A and the classes are total and disjoint over every tracked file", () => {
    expect(CLASS_ORDER).toEqual(["G", "D", "T", "N", "U", "A"]);
    const files = execFileSync("git", ["-C", ROOT, "ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) expect(CLASS_ORDER, file).toContain(classOf(file));
    // Disjoint: one class for one path, and the same answer twice
    for (const file of files.slice(0, 400)) expect(classOf(file)).toBe(classOf(file));
  });

  it("TB-1c classify: the strictest class wins, a rename counts under both names, an empty list is N", () => {
    expect(classify(["docs/a.md", "lib/a.test.ts"]).strictest).toBe("T");
    expect(classify(["docs/a.md", "lib/billing/pay.ts"]).strictest).toBe("A");
    expect(classify(["lib/billing/pay.ts", "components/a.tsx"]).strictest).toBe("A");
    expect(classify(["components/a.tsx", "scripts/github/x.mjs"])).toMatchObject({ strictest: "U", ui: true, app: true });
    expect(classify(["scripts/github/x.mjs", "docs/a.md"]).strictest).toBe("G");
    // A rename lists both names: an app file renamed into docs/ is app code
    expect(classify(["docs/x.ts", "lib/billing/x.ts"]).app).toBe(true);
    expect(classify([]).classes).toEqual(new Set(["N"]));
  });
});

describe("TB-2 kindOf (section 3): from the diff and the branches, never from a label", () => {
  const kind = (names: string[], base = "main", headRef = "feat", epicPath = false) => kindOf({ names, base, headRef, epicPath }).id;
  it("TB-2a rows a, a2, b, c, d, e by the classes into main", () => {
    expect(kind(["docs/a.md"])).toBe("a");
    expect(kind(["version"])).toBe("a");
    expect(kind(["scripts/github/x.mjs", "docs/a.md"])).toBe("a2");
    expect(kind(["lib/a.test.ts", "docs/a.md"])).toBe("b");
    expect(kind(["e2e/a.spec.ts"])).toBe("b");
    expect(kind(["docs/adr/0001.md"])).toBe("c");
    expect(kind([".claude/data/x-spec.md", "docs/a.md"])).toBe("c");
    expect(kind(["lib/billing/pay.ts"])).toBe("d");
    expect(kind(["lib/billing/pay.ts", "components/a.tsx"])).toBe("e");
    expect(kind([])).toBe("a");
  });
  it("TB-2b a mixed PR takes the strictest kind: U or A into main is d or e whatever else it holds", () => {
    expect(kind(["lib/billing/pay.ts", "scripts/github/x.mjs", "lib/a.test.ts", "docs/a.md"])).toBe("d");
    expect(kind(["components/a.tsx", "docs/adr/0001.md"])).toBe("e");
    expect(kind(["scripts/github/x.mjs", "lib/a.test.ts"])).toBe("a2");
  });
  it("TB-2c rows f and f2 by the target; the milestone PR is i or i2 by the epic path", () => {
    expect(kind(["lib/billing/pay.ts"], "milestone/shop-m1")).toBe("f");
    expect(kind(["docs/a.md"], "milestone/shop-m1")).toBe("f");
    expect(kind(["lib/billing/pay.ts"], "slice/12-x")).toBe("f2");
    expect(kind(["lib/billing/pay.ts"], "main", "milestone/shop-m1", true)).toBe("i");
    expect(kind(["lib/billing/pay.ts"], "main", "milestone/shop-m1", false)).toBe("i2");
    expect(kind(["docs/a.md"], "main", "milestone/x", true)).toBe("i");
    expect(kind(["lib/billing/pay.ts"], "main", "fix/3-x", true)).toBe("d");
  });
  it("TB-2d kindOf takes no label: the same diff and branches give the same kind", () => {
    expect(kindOf.length).toBe(1);
    const a = kindOf({ names: ["lib/billing/pay.ts"], base: "main", headRef: "fix/1" });
    const b = kindOf({ names: ["lib/billing/pay.ts"], base: "main", headRef: "fix/1", labels: ["type:epic", "type:chore"] } as never);
    expect(b).toEqual(a);
  });
});

describe("TB-3 the rows: the lines of each kind at merge-check, READY and PASS", () => {
  const req = (c: string[], target: string, stage: string) => requiredLines(new Set(c), target, stage, true);
  it("TB-3h with no second reviewer (the default) no class, target and stage needs a Second line, and every other line stays", () => {
    for (const c of [["N"], ["G"], ["D"], ["T"], ["A"], ["U"], ["A", "U", "G"]]) {
      for (const target of ["main", "milestone", "other"]) {
        for (const stage of ["merge", "ready", "pass"]) {
          expect(requiredLines(new Set(c), target, stage), `${c} ${target} ${stage}`).toEqual({ ...req(c, target, stage), second: false });
        }
      }
    }
  });
  it("TB-3a (a) no-app-code: Tests at merge and at PASS, no READY", () => {
    expect(req(["N"], "main", "merge")).toMatchObject({ pr: ["tests"], garden: [], second: false, applicable: true });
    expect(req(["N"], "main", "pass")).toMatchObject({ pr: ["tests"], applicable: true });
    expect(req(["N"], "main", "ready").applicable).toBe(false);
  });
  it("TB-3b (a2) enforcement and (c) design: Judge and Tests; (b) test-only: Judge and Gates", () => {
    expect(req(["G"], "main", "merge").pr).toEqual(["judge", "tests"]);
    expect(req(["G", "N"], "main", "pass").pr).toEqual(["judge", "tests"]);
    expect(req(["D"], "main", "merge").pr).toEqual(["judge", "tests"]);
    expect(req(["T"], "main", "merge").pr).toEqual(["judge", "gates"]);
    expect(req(["T", "N", "D"], "main", "pass").pr.sort()).toEqual(["gates", "judge"]);
    for (const c of ["G", "D", "T"]) expect(req([c], "main", "ready").applicable).toBe(false);
  });
  it("TB-3c (d) app into main: Judge, Security, Gates on the head, QA on B, Second at merge and PASS; READY has no Second", () => {
    expect(req(["A"], "main", "merge")).toMatchObject({ pr: ["judge", "security", "gates"], garden: ["qa"], second: true });
    expect(req(["A"], "main", "ready")).toMatchObject({ pr: ["judge", "security", "gates"], garden: ["qa"], second: false, applicable: true });
    expect(req(["A"], "main", "pass")).toMatchObject({ garden: ["qa"], second: true });
  });
  it("TB-3d (e) UI into main: as (d) plus Designer", () => {
    expect(req(["U"], "main", "merge").garden).toEqual(["qa", "designer"]);
    expect(req(["U", "A"], "main", "ready").garden).toEqual(["qa", "designer"]);
    expect(req(["U"], "main", "pass").second).toBe(true);
  });
  it("TB-3e (f) slice PR into a milestone: the lines of its classes, naming this PR; (f2) another branch: none", () => {
    expect(req(["U"], "milestone", "merge")).toMatchObject({ pr: ["judge", "security", "gates"], garden: [], second: false });
    expect(req(["A"], "milestone", "merge").pr).toEqual(["judge", "security", "gates"]);
    expect(req(["T"], "milestone", "merge").pr).toEqual(["judge", "gates"]);
    expect(req(["G"], "milestone", "merge").pr).toEqual(["judge", "tests"]);
    expect(req(["N"], "milestone", "merge").pr).toEqual(["tests"]);
    // At READY and PASS a milestone PR keeps its own lines (row g); the Garden lines are added once for the issue by the caller
    expect(req(["A"], "milestone", "ready")).toMatchObject({ pr: ["judge", "security", "gates"], garden: [], second: false, applicable: true });
    expect(req(["A"], "milestone", "pass").pr).toEqual(["judge", "security", "gates"]);
    expect(req(["A"], "other", "merge")).toMatchObject({ pr: [], applicable: false });
  });
  it("TB-3f a mixed PR takes the union, and a Gates line covers a Tests line", () => {
    expect(req(["G", "T"], "main", "merge").pr).toEqual(["judge", "gates"]);
    expect(req(["N", "T"], "main", "merge").pr).toEqual(["gates", "judge"].sort().reverse().sort((a) => (a === "judge" ? -1 : 1)));
    expect(ROWS.A.pr).toEqual(["judge", "security", "gates"]);
  });
  it("TB-3g monotone: adding a path class never removes a line, over every class set, target and stage", () => {
    const sets: string[][] = [];
    const classes = ["N", "G", "D", "T", "U", "A"];
    for (let mask = 1; mask < 64; mask++) sets.push(classes.filter((_, i) => mask & (1 << i)));
    for (const target of ["main", "milestone", "other"]) {
      for (const stage of ["merge", "ready", "pass"]) {
        for (const base of sets) {
          const a = req(base, target, stage);
          for (const extra of classes) {
            const b = req([...new Set([...base, extra])], target, stage);
            // A Gates line covers a Tests line, so compare after that rule
            const cover = (r: ReturnType<typeof requiredLines>) => new Set(r.pr.flatMap((n) => (n === "tests" && r.pr.includes("gates") ? [] : [n])));
            for (const n of cover(a)) expect(cover(b).has(n) || (n === "tests" && b.pr.includes("gates")), `${target} ${stage} ${base}+${extra} ${n}`).toBe(true);
            for (const n of a.garden) expect(b.garden).toContain(n);
            if (a.second) expect(b.second).toBe(true);
            if (a.applicable && target !== "other") expect(b.applicable || stage === "ready").toBe(true);
          }
        }
      }
    }
  });
});

describe("TB-4 evidence lines: the format with #<pr>, the author, the edit rule, the newest line", () => {
  const c = (body: string, extra: Record<string, unknown> = {}) => ({ ...cmt(body, extra), createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", association: "OWNER", order: 0, ...("created_at" in extra ? {} : {}) });
  const fromBody = (body: string, extra: Record<string, unknown> = {}) => parseLines([{ body, createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", association: "OWNER", order: 0, ...extra }]);
  it("TB-4a every kind parses with its PR number, its commit, its tag and its source", () => {
    const all = fromBody(Object.values(line).map((f, i) => (f as (pr: number, c: string) => string)(12 + i, "abc1234def")).join("\n"));
    expect(all.map((l) => l.name)).toEqual(["judge", "security", "gates", "tests", "qa", "designer", "second"]);
    expect(all.map((l) => l.pr)).toEqual([12, 13, 14, 15, 16, 17, 18]);
    expect(all.find((l) => l.name === "designer")).toMatchObject({ tag: "v-tag", source: "/tmp/d-17.md" });
    expect(all.find((l) => l.name === "second")).toMatchObject({ tag: "v-tag", source: "channel:900" });
    expect(Object.keys(LINES)).toEqual(["judge", "security", "gates", "tests", "qa", "designer", "second"]);
  });
  it("TB-4b a line without #<pr>, without a source, with a short commit or in a sentence is no line", () => {
    for (const body of ["Judge: APPROVED abc1234def /tmp/j.md", "Judge: APPROVED #12 abc1234def", "Judge: APPROVED #12 abc12 /tmp/j.md", "I say Judge: APPROVED #12 abc1234def /tmp/j.md", "Tests: PASS 12 abc1234def /tmp/t.log", "Designer: APPROVED #12 abc1234def /tmp/d.md", "judge: approved #12 abc1234def /tmp/j.md", "Gates: 8 of 9 PASS #12 abc1234def /tmp/g.md".replace("8 of 9", "x of 9")]) expect(fromBody(body), body).toEqual([]);
  });
  it("TB-4c a comment that was edited (updated_at is not created_at) or written by a non-collaborator does not count", () => {
    const body = line.judge(12, "abc1234def");
    expect(fromBody(body)).toHaveLength(1);
    expect(fromBody(body, { updatedAt: "2026-12-05T00:00:00Z" })).toEqual([]);
    for (const association of ["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN", null]) expect(fromBody(body, { association }), String(association)).toEqual([]);
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) expect(fromBody(body, { association })).toHaveLength(1);
  });
  it("TB-4d the newest line of a kind for a PR counts, and a newer NEEDS FIXES voids an older pass, per PR", async () => {
    const { newest } = await import("./evidence-rules.mjs");
    const lines = parseLines([
      { body: line.judge(12, "aaaaaaa"), createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", association: "OWNER", order: 0 },
      { body: line.judge(13, "bbbbbbb"), createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", association: "OWNER", order: 1 },
      { body: line.judge(12, "ccccccc", "NEEDS FIXES"), createdAt: "2026-12-03T00:00:00Z", updatedAt: "2026-12-03T00:00:00Z", association: "OWNER", order: 2 },
    ]);
    expect(newest(lines, "judge", 12)).toMatchObject({ verdict: "NEEDS FIXES", commit: "ccccccc" });
    expect(newest(lines, "judge", 13)).toMatchObject({ verdict: "APPROVED" });
    expect(newest(lines, "judge", 14)).toBeNull();
    void c;
  });
});

describe("TB-5 fit relations and the lines on a real git repo (section 2)", () => {
  const repo = makeRepo();
  afterAll(() => repo.cleanup());
  const base = repo.commit({ "lib/a.ts": "a", "lib/a.test.ts": "t", "docs/x.md": "x", "e2e/a.spec.ts": "e", version: "1" }, "base");
  repo.setOriginMain(base);
  const git = repo.realGit();
  const after = (files: Record<string, string | null>) => (repo.branch("scratch", base), repo.commit(files));

  it("TB-5a driftOk: exact, N-only and TN-only compare trees, so an empty commit is exact", () => {
    const empty = after({});
    expect(driftOk(git, base, empty, "exact")).toBe(true);
    const docs = after({ "docs/x.md": "y" });
    expect(driftOk(git, base, docs, "exact")).toBe(false);
    expect(driftOk(git, base, docs, "N")).toBe(true);
    expect(driftOk(git, base, docs, "TN")).toBe(true);
    const test = after({ "lib/a.test.ts": "t2" });
    expect(driftOk(git, base, test, "N")).toBe(false);
    expect(driftOk(git, base, test, "TN")).toBe(true);
    const app = after({ "lib/a.ts": "b" });
    expect(driftOk(git, base, app, "TN")).toBe(false);
    // A rename counts under both names: an app file renamed into docs/ is not N-only
    const renamed = (repo.branch("scratch", base), repo.git("mv", "lib/a.ts", "docs/a.ts"), repo.commit({}));
    expect(driftOk(git, base, renamed, "N")).toBe(false);
    expect(driftOk(git, base, renamed, "TN")).toBe(false);
  });

  it("TB-5b Judge stays good after an N-only change, goes stale after a T, U or A change; Security stays good after T and N", () => {
    const head = after({ "docs/x.md": "z" });
    const lines = (names: [string, string][]) => parseLines(names.map(([body], order) => ({ body, createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", association: "OWNER", order })));
    const judgeAtBase = lines([[line.judge(12, base), ""]]);
    expect(prLineProblems({ lines: judgeAtBase, pr: 12, head, names: ["judge"], git })).toEqual([]);
    const test = after({ "lib/a.test.ts": "t3" });
    expect(prLineProblems({ lines: judgeAtBase, pr: 12, head: test, names: ["judge"], git })[0]).toContain("stale");
    expect(prLineProblems({ lines: lines([[line.security(12, base), ""]]), pr: 12, head: test, names: ["security"], git })).toEqual([]);
    const app = after({ "lib/a.ts": "c" });
    expect(prLineProblems({ lines: lines([[line.security(12, base), ""]]), pr: 12, head: app, names: ["security"], git })[0]).toContain("stale");
    expect(HEAD_DRIFT).toEqual({ judge: "N", security: "TN", gates: "exact", tests: "exact", qa: "TN", second: "TN" });
  });

  it("TB-5c Gates and Tests need the exact tree, a Gates line on the exact tree also counts as a Tests line, and a missing line says which", () => {
    const head = after({ "docs/x.md": "q" });
    const mk = (b: string) => parseLines([{ body: b, createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", association: "OWNER", order: 0 }]);
    expect(prLineProblems({ lines: mk(line.gates(12, head)), pr: 12, head, names: ["gates"], git })).toEqual([]);
    expect(prLineProblems({ lines: mk(line.gates(12, base)), pr: 12, head, names: ["gates"], git })[0]).toContain("stale");
    expect(prLineProblems({ lines: mk(line.gates(12, head)), pr: 12, head, names: ["tests"], git })).toEqual([]);
    expect(prLineProblems({ lines: mk(line.tests(12, head)), pr: 12, head, names: ["tests"], git })).toEqual([]);
    expect(prLineProblems({ lines: mk(line.tests(12, base)), pr: 12, head, names: ["tests"], git })[0]).toContain("stale");
    expect(prLineProblems({ lines: mk(line.tests(12, head, "FAIL")), pr: 12, head, names: ["tests"], git })[0]).toContain("says FAIL");
    expect(prLineProblems({ lines: [], pr: 12, head, names: ["judge", "security"], git })).toEqual([
      'no line "Judge: APPROVED #12 <commit> <source>" for PR #12',
      'no line "Security: APPROVED #12 <commit> <source>" for PR #12',
    ]);
    // I6: a line names its PR: the line of PR 13 does not count for PR 12
    expect(prLineProblems({ lines: mk(line.judge(13, head)), pr: 12, head, names: ["judge"], git })[0]).toContain("no line");
  });

  it("TB-5d a G, D, U or A change after B voids QA, Designer and Second; a T or N change does not", () => {
    const B = after({ "docs/x.md": "build" });
    const lines = parseLines([line.qa(12, B), line.designer(12, B), line.second(12, B)].map((body, order) => ({ body, createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", association: "OWNER", order })));
    const names = ["qa", "designer", "second"];
    const garden = (head: string) => gardenProblems({ lines, buildPr: 12, names, second: true, git, heads: [head] }).problems;
    expect(garden(B)).toEqual([]);
    const tnHead = (repo.branch("scratch", B), repo.commit({ "e2e/a.spec.ts": "e2", "docs/x.md": "n" }));
    expect(garden(tnHead)).toEqual([]);
    const appHead = (repo.branch("scratch", B), repo.commit({ "lib/a.ts": "fix" }));
    expect(garden(appHead)[0]).toContain("voids QA, the designer and the second reviewer");
    const uiHead = (repo.branch("scratch", B), repo.commit({ "components/a.tsx": "u" }));
    expect(garden(uiHead)[0]).toContain("voids");
  });

  it("TB-5e the designer's line names B or an earlier commit that only T and N separate from B, never a later commit; Gates on B is exact", () => {
    const early = after({ "docs/x.md": "early" });
    const B = (repo.branch("scratch", early), repo.commit({ "lib/a.test.ts": "t4" }));
    const later = (repo.branch("scratch", B), repo.commit({ "docs/x.md": "later" }));
    const mk = (bodies: string[]) => parseLines(bodies.map((body, order) => ({ body, createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", association: "OWNER", order })));
    const run = (bodies: string[], names: string[]) => gardenProblems({ lines: mk(bodies), buildPr: 12, names, second: true, git, heads: [] }).problems;
    expect(run([line.second(12, B), line.designer(12, early), line.qa(12, B)], ["qa", "designer"])).toEqual([]);
    expect(run([line.second(12, B), line.designer(12, later), line.qa(12, B)], ["qa", "designer"])[0]).toContain('the "Designer" line of PR #12');
    expect(run([line.second(12, B), line.qa(12, B), line.gates(12, B)], ["qa", "gates"])).toEqual([]);
    expect(run([line.second(12, B), line.qa(12, B), line.gates(12, early)], ["qa", "gates"])[0]).toContain("exact tree");
    expect(run([line.qa(12, B)], ["qa"])[0]).toContain("no line \"Second reviewer");
  });
});

describe("TB-6 the range check R (rows i and i2) on a real git repo", () => {
  const repo = makeRepo();
  afterAll(() => repo.cleanup());
  const base = repo.commit({ "lib/a.ts": "a", "docs/x.md": "x", version: "1" }, "base");
  repo.setOriginMain(base);
  const git = repo.realGit();
  const start = () => repo.branch("milestone/m1", base);
  const run = (head: string, squash: (c: string) => string[] | null = () => null, lines: (c: string) => boolean = () => false) => rangeCheck({ git, head, squashProblems: squash, milestoneLines: lines });

  it("TB-6a a milestone of squash commits whose PRs have valid lines passes; one whose lines are not valid is refused with the reason", () => {
    start();
    const s1 = repo.commit({ "lib/b.ts": "b" }, "squash 1");
    const s2 = repo.commit({ "lib/c.ts": "c" }, "squash 2");
    expect(run(s2, () => [])).toEqual([]);
    const refused = run(s2, (c) => (c === s2 ? ["no line Judge for PR #20"] : []));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(s2.slice(0, 12));
    expect(refused[0]).toContain("no line Judge for PR #20");
    void s1;
  });

  it("TB-6b a direct push of app code is refused unless a Judge and a Security line name the milestone PR and that commit", () => {
    start();
    const direct = repo.commit({ "lib/a.ts": "hand" }, "direct push");
    const refused = run(direct);
    expect(refused[0]).toContain("app code with no Judge and Security line that name the milestone PR");
    expect(run(direct, () => null, (c) => c === direct)).toEqual([]);
  });

  it("TB-6c an N-only commit (the version bump) passes R with no lines", () => {
    start();
    const bump = repo.commit({ version: "2", "docs/x.md": "y" }, "bump");
    expect(run(bump)).toEqual([]);
  });

  it("TB-6d a clean merge of main passes: the second parent is reachable from origin/main and the tree is the mechanical merge", () => {
    start();
    const own = repo.commit({ "lib/own.ts": "own" }, "own");
    repo.checkout("main");
    repo.branch("main2", base);
    const onMain = repo.commit({ "lib/main-only.ts": "m" }, "main moves");
    repo.setOriginMain(onMain);
    repo.checkout("milestone/m1");
    repo.git("merge", "--no-ff", "-q", "-m", "merge main", onMain);
    const merged = repo.sha();
    expect(run(merged, (c) => (c === own ? [] : null))).toEqual([]);
    repo.setOriginMain(base);
  });

  it("TB-6e a merge of a branch that is not main is refused, also when it merges clean", () => {
    start();
    repo.branch("other", base);
    const side = repo.commit({ "lib/side.ts": "s" }, "side");
    repo.checkout("milestone/m1");
    repo.commit({ "lib/own2.ts": "o" }, "own2");
    repo.git("merge", "--no-ff", "-q", "-m", "merge other", side);
    const merged = repo.sha();
    // The stub says that every other commit is a valid squash commit; the merge is no squash commit (no merged PR has it)
    const problems = run(merged, (c) => (c === merged ? null : []));
    expect(problems.some((p) => p.includes(merged.slice(0, 12)))).toBe(true);
  });

  it("TB-6f a hand resolved merge of main is refused: its tree is not the mechanical merge", () => {
    start();
    repo.commit({ "lib/a.ts": "milestone side" }, "milestone edits a");
    repo.checkout("main");
    const onMain = repo.commit({ "lib/a.ts": "main side" }, "main edits a");
    repo.setOriginMain(onMain);
    repo.checkout("milestone/m1");
    try {
      repo.git("merge", "--no-ff", "-q", "-m", "merge", onMain);
    } catch {
      /* the conflict is the point */
    }
    repo.commit({ "lib/a.ts": "hand resolved with extra", "lib/extra.ts": "sneaked in" }, "hand resolved");
    // The merge commit was made by the commit above (MERGE_HEAD is set): its tree holds a file that no side has
    const merged = repo.sha();
    expect(repo.git("rev-list", "--parents", "-n", "1", merged).split(" ")).toHaveLength(3);
    const problems = run(merged, (c) => (c === merged ? null : []));
    expect(problems.some((p) => p.includes(merged.slice(0, 12)))).toBe(true);
    repo.setOriginMain(base);
  });

  it("TB-6g (exit 2) a missing commit is an error, never a pass", () => {
    expect(() => git.parents("0".repeat(40))).toThrow(/not in the local clone/);
    expect(() => git.diffNames(base, "1".repeat(40))).toThrow();
    expect(() => rangeCheck({ git, head: "2".repeat(40), squashProblems: () => null, milestoneLines: () => false })).toThrow();
  });
});

describe("TB-7 I11: no file outside class T imports a T path", () => {
  it("TB-7a a fixture where lib/x.ts imports lib/shop/fixtures/ is found", () => {
    const found = findTestImports([
      { path: "lib/x.ts", text: 'import { seed } from "./shop/fixtures/seed";\n' },
      { path: "lib/y.ts", text: 'import { a } from "./z";\n' },
      { path: "lib/z.test.ts", text: 'import { seed } from "./shop/fixtures/seed";\n' },
      { path: "lib/shop/fixtures/seed.ts", text: "export const seed = 1;\n" },
      { path: "app/page.tsx", text: 'import { t } from "@/e2e/helpers/x";\n' },
    ]);
    expect(found.map((f) => f.path)).toEqual(["lib/x.ts", "app/page.tsx"]);
  });
  it("TB-7b the repo has none today", () => {
    const files = execFileSync("git", ["-C", ROOT, "ls-files"], { encoding: "utf8" }).split("\n").filter((f) => /\.(mjs|js|ts|tsx)$/.test(f));
    expect(findTestImports(files.map((p) => ({ path: p, text: readFileSync(path.join(ROOT, p), "utf8") })))).toEqual([]);
  });
});

describe("TB-8 the local git fetches what it lacks: a commit by its SHA, the head of a PR by refs/pull/<n>/head, and a failure is an error", () => {
  /** A runner of git commands: `holds` is the set of commits that the clone has, `fetchable` says what a fetch brings */
  function fake(holds: Set<string>, fetchable: (args: string[]) => string | null) {
    const calls: string[][] = [];
    const exec = ((cmd: string, args: string[]) => {
      const sub = args.slice(2);
      calls.push(sub);
      if (sub[0] === "cat-file") {
        const sha = sub[2].replace("^{commit}", "");
        if (holds.has(sha)) return "";
        throw new Error("missing");
      }
      if (sub[0] === "fetch") {
        const got = fetchable(sub);
        if (got === null) throw new Error("fetch failed");
        holds.add(got);
        return "";
      }
      throw new Error(`unexpected git call ${sub.join(" ")}`);
    }) as never;
    return { git: realGit("/repo", exec), calls };
  }
  const SHA = "a".repeat(40);

  it("TB-8a need() fetches a missing commit by its SHA, and a commit that the fetch does not bring is an error that names it (exit 2, never a pass)", () => {
    const ok = fake(new Set(), (a) => (a.includes(SHA) ? SHA : null));
    ok.git.need(SHA);
    expect(ok.calls.some((c) => c[0] === "fetch" && c.includes(SHA))).toBe(true);
    const bad = fake(new Set(), () => null);
    expect(() => bad.git.need(SHA)).toThrow(`the commit ${SHA} is not in the local clone`);
  });

  it("TB-8b the head of a PR whose branch was deleted is fetched through refs/pull/<n>/head", () => {
    // A fetch by SHA fails (the branch is gone), a fetch of pull/5/head brings the commit
    const f = fake(new Set(), (a) => (a.includes("pull/5/head") ? SHA : null));
    f.git.ensurePrHead(5, SHA);
    expect(f.calls.some((c) => c[0] === "fetch" && c.includes("pull/5/head"))).toBe(true);
    // A commit that the clone already holds is not fetched
    const held = fake(new Set([SHA]), () => null);
    held.git.ensurePrHead(5, SHA);
    expect(held.calls.every((c) => c[0] !== "fetch")).toBe(true);
    // Neither way works: an error, never a pass
    const none = fake(new Set(), () => null);
    expect(() => none.git.ensurePrHead(5, SHA)).toThrow("is not in the local clone");
  });
});
