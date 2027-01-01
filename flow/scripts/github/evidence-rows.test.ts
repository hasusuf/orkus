import { afterAll, describe, expect, it } from "vitest";
import { passComment, releaseHeadProblems, scrumIssue, verifyPass } from "./ork-scrum.mjs";
import { hasSecondReviewer } from "./flow-gh.mjs";
import { R, cmt, fakeGh, line, mainRef, makeProject, makeRepo, ok, prAnswers, type PrSpec } from "./evidence-fixtures";

/**
 * The rows of docs/process/evidence-rules.md at READY and PASS (the issue level: rows g, h, i and i2), and the simulations of the judge (sim.mjs to sim4.mjs).
 * A real git repo holds the commits: base (origin/main), the slice heads XA and XB, the squash commits S1 and S2 in the milestone m1 (its head is M), and
 * the milestone PR 50 (head M, into main). GitHub is a fake that answers from a map.
 */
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
const base = repo.commit({ "lib/a.ts": "a", "docs/x.md": "x", "docs/adr/0001-a.md": "adr", "lib/a.test.ts": "t", version: "1" }, "base");
repo.setOriginMain(base);
mainRef.sha = base;
repo.branch("slice-a", base);
const XA = repo.commit({ "lib/slice-a.ts": "a" }, "slice a");
repo.branch("milestone/m1", base);
const S1 = repo.commit({ "lib/slice-a.ts": "a" }, "squash of PR 710");
repo.branch("slice-b", S1);
const XB = repo.commit({ "lib/slice-b.ts": "b" }, "slice b");
repo.branch("milestone/m1", S1);
const S2 = repo.commit({ "lib/slice-b.ts": "b" }, "squash of PR 711");
const M = S2;
const git = repo.realGit();
const MS = { title: "M1" };

type StorySpec = { number: number; prs: PrSpec[]; lines?: string[]; state?: string; body?: string; comments?: string[] };
type Opts = { stories?: StorySpec[]; epicLines?: string[]; milestonePrFiles?: string[]; epicBody?: string; labels?: boolean; extra?: Record<string, unknown>; storyLines?: (s: StorySpec) => string[] };

const sliceFiles: Record<number, string[]> = { 710: ["lib/slice-a.ts"], 711: ["lib/slice-b.ts"] };
const defaultStories = (): StorySpec[] => [
  { number: 701, prs: [{ number: 710, head: XA, base: "milestone/m1", headRef: "slice-a", merged: true, merge: S1, body: "Refs #701", files: sliceFiles[710] }] },
  { number: 702, prs: [{ number: 711, head: XB, base: "milestone/m1", headRef: "slice-b", merged: true, merge: S2, body: "Refs #702", files: sliceFiles[711] }] },
];
/** The lines of a story with its own PRs merged into the milestone: each PR its own Judge, Security, Gates; QA, Gates and Second on the milestone head */
const storyLinesFor = (s: StorySpec) => [...s.prs.flatMap((p) => [line.judge(p.number, p.head), line.security(p.number, p.head), line.gates(p.number, p.head)]), line.qa(50, M), line.gates(50, M), line.second(50, M)];

function world(opts: Opts = {}) {
  const stories = opts.stories ?? defaultStories();
  const answers: Record<string, unknown> = {
    [`${R}pulls?state=all&base=main&head=OWNER%3Amilestone%2Fm1`]: [{ number: 50 }],
    ...prAnswers({ number: 50, head: M, base: "main", headRef: "milestone/m1", body: "Closes #700", files: opts.milestonePrFiles ?? ["lib/slice-a.ts", "lib/slice-b.ts"] }),
    [`${R}issues/700`]: { number: 700, state: "open", milestone: MS, labels: opts.labels === false ? [] : [{ name: "type:epic" }], body: opts.epicBody ?? "" },
    [`${R}issues/700/sub_issues`]: stories.map((s) => ({ number: s.number, state: s.state ?? "closed", milestone: MS })),
    [`${R}issues/700/comments`]: (opts.epicLines ?? [line.security(50, M), line.gates(50, M), line.qa(50, M), line.second(50, M)]).map((l) => cmt(l)),
    [`${R}issues/700/timeline`]: [{ event: "cross-referenced", source: { issue: { number: 50, pull_request: {} } } }],
    [`${R}issues/50/comments`]: [],
    [`${R}commits/${S1}/pulls`]: [{ number: 710, merged_at: "2026-12-03T00:00:00Z", merge_commit_sha: S1, base: { ref: "milestone/m1" }, head: { sha: XA } }],
    [`${R}commits/${S2}/pulls`]: [{ number: 711, merged_at: "2026-12-03T00:00:00Z", merge_commit_sha: S2, base: { ref: "milestone/m1" }, head: { sha: XB } }],
    // The slice PRs exist even when no story lists them: the range check reads each squash commit's PR
    ...Object.assign({}, ...Object.values(defaultStories().flatMap((st) => st.prs)).flatMap((p) => [prAnswers(p), { [`${R}issues/${p.number}/comments`]: [] }])),
    [`${R}issues/701/comments`]: [],
    [`${R}issues/702/comments`]: [],
    ...(opts.extra ?? {}),
  };
  for (const s of stories) {
    Object.assign(answers, {
      [`${R}issues/${s.number}`]: { number: s.number, state: s.state ?? "closed", milestone: MS, labels: [], body: s.body ?? "" },
      [`${R}issues/${s.number}/sub_issues`]: [],
      [`${R}issues/${s.number}/parent`]: { number: 700, state: "open", milestone: MS, labels: [{ name: "type:epic" }] },
      [`${R}issues/${s.number}/comments`]: [...(s.lines ?? (opts.storyLines ?? storyLinesFor)(s)), ...(s.comments ?? [])].map((l) => cmt(l)),
      [`${R}issues/${s.number}/timeline`]: s.prs.map((p) => ({ event: "cross-referenced", source: { issue: { number: p.number, pull_request: {} } } })),
    });
    for (const p of s.prs) {
      Object.assign(answers, prAnswers(p));
      answers[`${R}issues/${p.number}/comments`] = [];
    }
  }
  return { answers, stories, run: fakeGh(answers).run };
}

const failing = (r: { checks: { ok: boolean; check: string; text: string }[] }) => r.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.text}`).join(" | ");
const evidence = (r: { checks: { check: string; text: string }[] }) => r.checks.find((c) => c.check === "evidence")!.text;

describe("ER-G row g: a story with its PRs merged into a milestone", () => {
  it("ER-G1 PASS: each PR has its own Judge, Security and Gates naming it, QA, Gates and Second name the milestone PR on B, and each merge commit is in B", () => {
    const w = world();
    const r = scrumIssue(701, w.run, { pr: null, git });
    expect(failing(r)).toBe("");
    expect(evidence(r)).toContain("claimed verdicts with their source, which the tool does not open");
    expect(scrumIssue(702, w.run, { pr: null, git }).pass).toBe(true);
  });

  it("ER-G2 READY needs the same lines without Second, and PASS refuses without it", () => {
    const noSecond = (s: StorySpec) => storyLinesFor(s).filter((l) => !l.startsWith("Second reviewer"));
    const w = world({ storyLines: noSecond });
    expect(scrumIssue(701, w.run, { pr: null, ready: true, git }).pass).toBe(true);
    const pass = scrumIssue(701, w.run, { pr: null, git });
    expect(pass.pass).toBe(false);
    expect(evidence(pass)).toContain('no line "Second reviewer: APPROVED #50 <commit> <Garden tag> <source>" for the build PR #50');
  });

  it("ER-G3 a PR without its own lines refuses, a line that names another PR does not count", () => {
    const wrong = (s: StorySpec) => storyLinesFor(s).map((l) => l.replace(/^(Judge|Security): APPROVED #\d+/, "$1: APPROVED #999"));
    const r = scrumIssue(701, world({ storyLines: wrong }).run, { pr: null, git });
    expect(r.pass).toBe(false);
    expect(evidence(r)).toContain('no line "Judge: APPROVED #710 <commit> <source>" for PR #710');
    expect(evidence(r)).toContain('no line "Security: APPROVED #710');
  });

  it("ER-G4 a merged app PR whose merge commit is not in the build refuses: the build is older than the squash commit", () => {
    const old = (s: StorySpec) => [...s.prs.flatMap((p) => [line.judge(p.number, p.head), line.security(p.number, p.head), line.gates(p.number, p.head)]), line.qa(50, base), line.gates(50, base), line.second(50, base)];
    const r = scrumIssue(701, world({ storyLines: old }).run, { pr: null, git });
    expect(r.pass).toBe(false);
    expect(evidence(r)).toContain("is not part of the approved build");
  });

  it("ER-G5 (g) a story with two PRs: the second PR without its own lines refuses, with them it passes", () => {
    const extra: StorySpec = { number: 701, prs: [defaultStories()[0].prs[0], { number: 712, head: XB, base: "milestone/m1", headRef: "slice-c", merged: true, merge: S2, body: "Refs #701", files: ["lib/slice-b.ts"] }] };
    const lacking = world({ stories: [extra, defaultStories()[1]], storyLines: (s) => (s.number === 701 ? [line.judge(710, XA), line.security(710, XA), line.gates(710, XA), line.qa(50, M), line.gates(50, M), line.second(50, M)] : storyLinesFor(s)) });
    const refused = scrumIssue(701, lacking.run, { pr: null, git });
    expect(refused.pass).toBe(false);
    expect(evidence(refused)).toContain('no line "Judge: APPROVED #712 <commit> <source>" for PR #712');
    const complete = world({ stories: [extra, defaultStories()[1]], storyLines: (s) => (s.number === 701 ? [...storyLinesFor(extra)] : storyLinesFor(s)) });
    expect(scrumIssue(701, complete.run, { pr: null, git }).pass).toBe(true);
  });

  it("ER-G6 (g) a story whose PRs are of different kinds takes the lines of each: a test-only PR needs Judge and Gates, a docs PR only Tests", () => {
    const testPr: PrSpec = { number: 713, head: XA, base: "milestone/m1", headRef: "slice-t", merged: true, merge: S1, body: "Refs #701", files: ["lib/a.test.ts"] };
    const docsPr: PrSpec = { number: 714, head: XA, base: "milestone/m1", headRef: "slice-d", merged: true, merge: S1, body: "Refs #701", files: ["docs/x.md"] };
    const story: StorySpec = { number: 701, prs: [defaultStories()[0].prs[0], testPr, docsPr] };
    const full = [...storyLinesFor(defaultStories()[0]), line.judge(713, XA), line.gates(713, XA), line.tests(714, XA)];
    expect(scrumIssue(701, world({ stories: [story, defaultStories()[1]], storyLines: (s) => (s.number === 701 ? full : storyLinesFor(s)) }).run, { pr: null, git }).pass).toBe(true);
    const lacking = full.filter((l) => !l.startsWith("Tests: PASS #714"));
    const r = scrumIssue(701, world({ stories: [story, defaultStories()[1]], storyLines: (s) => (s.number === 701 ? lacking : storyLinesFor(s)) }).run, { pr: null, git });
    expect(evidence(r)).toContain('no line "Tests: PASS #714 <commit> <source>" for PR #714');
  });
});

describe("ER-H row h: closed by hand, no PR", () => {
  it("ER-H1 an issue that no PR names passes with the line No code: reason, and not without it", () => {
    const story: StorySpec = { number: 701, prs: [], body: "No code: a decision" };
    const w = world({ stories: [story, defaultStories()[1]] });
    expect(scrumIssue(701, w.run, { pr: null, git }).pass).toBe(true);
    const bare = world({ stories: [{ number: 701, prs: [] }, defaultStories()[1]] });
    expect(failing(scrumIssue(701, bare.run, { pr: null, git }))).toContain("no merged PR names #701");
  });

  it("ER-H2 No code: counts only when no PR names the issue: an issue with a merged app PR and the marker still needs its lines", () => {
    const [first] = defaultStories();
    const marked: StorySpec = { ...first, body: "No code: but a PR names it", lines: [] };
    const r = scrumIssue(701, world({ stories: [marked, defaultStories()[1]] }).run, { pr: null, git });
    expect(r.pass).toBe(false);
    expect(evidence(r)).toContain('no line "Judge: APPROVED #710');
  });
});

describe("ER-I rows i and i2: an epic with its milestone PR", { timeout: 60000 }, () => {
  /** The records of the stories: the pass of each, recorded on M, made from the checks on the world without them */
  function withRecords(opts: Opts = {}, skip: number[] = [], ref = M) {
    const w = world(opts);
    for (const s of w.stories) {
      if (skip.includes(s.number)) continue;
      const checks = scrumIssue(s.number, w.run, { pr: null, git }).checks;
      (w.answers[`${R}issues/${s.number}/comments`] as unknown[]).push(cmt(passComment({ number: s.number, ref, pr: null, date: "2026-12-05", checks })));
    }
    return w;
  }
  const epicOf = (w: ReturnType<typeof world>, extra: { ready?: boolean } = {}) => scrumIssue(700, w.run, { pr: 50 as unknown as null, ready: extra.ready, git });

  it("ER-I1 (i) the epic passes with the pass of each story and Security, Gates, QA and Second on M naming the milestone PR, with no Judge line on M, and R passes", () => {
    const r = epicOf(withRecords());
    expect(failing(r)).toBe("");
    expect(evidence(r)).toContain("every story has its own pass");
  });

  it("ER-I2 refused when a story has no pass, or when Security, Gates, QA or Second on M is missing", () => {
    const noRecord = epicOf(withRecords({}, [702]));
    expect(evidence(noRecord)).toContain("story #702 has no valid recorded pass");
    const lines = [line.security(50, M), line.gates(50, M), line.qa(50, M), line.second(50, M)];
    for (const [i, name] of [[0, "Security"], [1, "Gates"], [2, "QA"], [3, "Second reviewer"]] as const) {
      const r = epicOf(withRecords({ epicLines: lines.filter((_, at) => at !== i) }));
      expect(r.pass, name).toBe(false);
      expect(evidence(r), name).toContain(`no line "${name}:`);
    }
    // A Judge line on M is not needed and does no harm
    expect(epicOf(withRecords({ epicLines: [...lines, line.judge(50, M)] })).pass).toBe(true);
  });

  it("ER-I3 the READY run of the epic: no Second, and a story may be open when its READY lines are complete", () => {
    const noSecond = (s: StorySpec) => storyLinesFor(s).filter((l) => !l.startsWith("Second reviewer"));
    const w = world({ stories: defaultStories().map((s) => ({ ...s, state: "open" })), storyLines: noSecond, epicLines: [line.security(50, M), line.gates(50, M), line.qa(50, M)] });
    const r = epicOf(w, { ready: true });
    expect(failing(r)).toBe("");
    expect(epicOf(w).pass).toBe(false);
  });

  it("ER-I4 R: an app commit pushed straight to the milestone refuses the epic and the milestone PR, with the commit named", () => {
    const direct = (repo.branch("milestone/m1-direct", S2), repo.commit({ "lib/a.ts": "pushed by hand" }, "direct push"));
    const answers = { [`${R}commits/${direct}/pulls`]: [], [`${R}pulls?state=all&base=main&head=OWNER%3Amilestone%2Fm1`]: [{ number: 50 }], ...prAnswers({ number: 50, head: direct, base: "main", headRef: "milestone/m1", body: "Closes #700", files: ["lib/slice-a.ts", "lib/slice-b.ts", "lib/a.ts"] }) };
    const w = withRecords({ extra: answers, epicLines: [line.security(50, direct), line.gates(50, direct), line.qa(50, direct), line.second(50, direct)] }, [], direct);
    const r = epicOf(w);
    expect(r.pass).toBe(false);
    expect(evidence(r)).toContain(direct.slice(0, 12));
    expect(evidence(r)).toContain("app code with no Judge and Security line that name the milestone PR");
    // With Judge and Security lines that name the milestone PR and that commit, it passes R
    const fixed = withRecords({ extra: answers, epicLines: [line.security(50, direct), line.judge(50, direct), line.gates(50, direct), line.qa(50, direct), line.second(50, direct)] }, [], direct);
    expect(evidence(epicOf(fixed))).not.toContain("app code with no Judge");
  });

  it("ER-I5 a Moved line on a story whose app PR merged into M does not remove that PR's lines from R", () => {
    const stories = defaultStories();
    const noJudge = (s: StorySpec) => storyLinesFor(s).filter((l) => !(s.number === 702 && l.startsWith("Judge:")));
    // Story 702 is marked Moved on the epic, and its PR 711 has no Judge line: R still refuses the squash commit S2
    const w = withRecords({ stories, storyLines: noJudge, epicLines: [line.security(50, M), line.gates(50, M), line.qa(50, M), line.second(50, M), "Moved #702: waits for the bank."] }, [702]);
    const r = epicOf(w);
    expect(r.pass).toBe(false);
    expect(evidence(r)).toContain(S2.slice(0, 12));
    expect(evidence(r)).toContain('no line "Judge: APPROVED #711');
  });

  it("ER-I6 (i2) an epic whose stories are only markers, and the judge's simulation sim3 (a label and a dummy story with a No code marker), need a Judge line on M from a judge run on main...M", () => {
    const dummy: StorySpec = { number: 901, prs: [], body: "No code: placeholder" };
    const lines = [line.security(50, M), line.gates(50, M), line.qa(50, M), line.second(50, M)];
    const mk = (epicLines: string[]) => {
      // The stories 701 and 702 merged their slices but have no recorded pass; 901 is a marker: no story has a pass in M
      const w = world({ stories: [...defaultStories(), dummy], epicLines });
      w.answers[`${R}issues/901/parent`] = { number: 700, state: "open", milestone: MS, labels: [{ name: "type:epic" }] };
      return w;
    };
    // No story has a pass in M, so the epic path does not apply: the milestone PR is a whole diff for the judge
    const noJudge = epicOf(mk(lines));
    expect(noJudge.pass).toBe(false);
    expect(evidence(noJudge)).toContain('no line "Judge: APPROVED #50 <commit> <source>" for PR #50');
    // With the Judge line on M it passes, and the state can close
    expect(failing(epicOf(mk([line.judge(50, M), ...lines])))).toBe("");
  });

  it("ER-I7 the label type:epic is ignored: without it the same lines are needed", () => {
    const labelled = epicOf(withRecords());
    const bare = epicOf(withRecords({ labels: false }));
    expect(evidence(bare)).toBe(evidence(labelled));
  });

  it("ER-I8 an app change after B voids QA and Second: the head of the milestone PR must be TN-only after B", () => {
    const later = (repo.branch("milestone/m1-late", M), repo.commit({ "lib/slice-b.ts": "app fix after the review" }, "fix after B"));
    const answers = { ...prAnswers({ number: 50, head: later, base: "main", headRef: "milestone/m1", body: "Closes #700", files: ["lib/slice-a.ts", "lib/slice-b.ts"] }), [`${R}commits/${later}/pulls`]: [] };
    const r = epicOf(withRecords({ extra: answers }));
    expect(r.pass).toBe(false);
    expect(evidence(r)).toContain("voids QA, the designer and the second reviewer");
    // An e2e change after B passes the voiding rule (its own lines are still needed)
    const e2e = (repo.branch("milestone/m1-e2e", M), repo.commit({ "e2e/a.spec.ts": "late test" }, "test after B"));
    const ok2 = epicOf(withRecords({ extra: { ...prAnswers({ number: 50, head: e2e, base: "main", headRef: "milestone/m1", body: "Closes #700", files: ["lib/slice-a.ts", "lib/slice-b.ts", "e2e/a.spec.ts"] }), [`${R}commits/${e2e}/pulls`]: [] } }));
    expect(evidence(ok2)).not.toContain("voids QA");
  });

  it("ER-I9 no cycle: the stories pass first, then the epic, then the merge check accepts the milestone PR", async () => {
    const w = withRecords();
    const checks = epicOf(w).checks;
    const record = passComment({ number: 700, ref: M.slice(0, 12), pr: 50, date: "2026-12-05", checks });
    (w.answers[`${R}issues/700/comments`] as unknown[]).push(cmt(record));
    expect(verifyPass(700, w.run, { pr: 50, git })).toMatchObject({ ok: true });
  });
});

describe("ER-S the sims of the judge on rows a, b and c", () => {
  const issue950 = (files: string[], head: string, lines: string[], body = "a docs story") => fakeGh({
    [`${R}issues/950`]: { number: 950, state: "open", milestone: MS, labels: [], body },
    [`${R}issues/950/sub_issues`]: [],
    [`${R}issues/950/parent`]: { number: 213, state: "open", milestone: MS, labels: [{ name: "type:epic" }] },
    [`${R}issues/213/comments`]: [],
    [`${R}issues/950/comments`]: lines.map((l) => cmt(l)),
    [`${R}issues/950/timeline`]: [{ event: "cross-referenced", source: { issue: { number: 70, pull_request: {} } } }],
    ...prAnswers({ number: 70, head, base: "main", body: "Closes #950", files }),
    [`${R}issues/70/comments`]: [],
  }).run;

  it("ER-S1 sim4: a docs PR that closes an issue (row a) and a test-only PR (row b) can pass with the lines of their rows, and not without them", () => {
    const docs = (repo.branch("sim-docs", base), repo.commit({ "docs/x.md": "sim4 docs" }));
    expect(scrumIssue(950, issue950(["docs/x.md"], docs, [line.tests(70, docs)]), { pr: 70 as unknown as null, git }).pass).toBe(true);
    expect(failing(scrumIssue(950, issue950(["docs/x.md"], docs, []), { pr: 70 as unknown as null, git }))).toContain('no line "Tests: PASS #70');
    const test = (repo.branch("sim-test", base), repo.commit({ "lib/a.test.ts": "sim4 test" }));
    expect(scrumIssue(950, issue950(["lib/a.test.ts"], test, [line.judge(70, test), line.gates(70, test)]), { pr: 70 as unknown as null, git }).pass).toBe(true);
    expect(failing(scrumIssue(950, issue950(["lib/a.test.ts"], test, [line.tests(70, test)]), { pr: 70 as unknown as null, git }))).toContain("Judge");
    // The old rule asked for QA and a second reviewer for these: the table does not (row a, b)
    expect(scrumIssue(950, issue950(["docs/x.md"], docs, [line.tests(70, docs)]), { pr: 70 as unknown as null, ready: true, git }).pass).toBe(true);
  });

  it("ER-S2 every state has its producer: one fixture for each row with exactly the lines of its row passes", () => {
    // Row a: Tests (the orchestrator). Row a2: Judge and Tests. Row b: Judge and Gates. Row c: Judge and Tests. Rows d and e are in merge-check.test.ts.
    const rows: [string[], string[], (h: string) => string[]][] = [
      [["docs/x.md"], ["docs/x.md"], (h) => [line.tests(70, h)]],
      [["scripts/github/tool.mjs"], ["scripts/github/tool.mjs"], (h) => [line.judge(70, h), line.tests(70, h)]],
      [["lib/a.test.ts"], ["lib/a.test.ts"], (h) => [line.judge(70, h), line.gates(70, h)]],
      [["docs/adr/0001-a.md"], ["docs/adr/0001-a.md"], (h) => [line.judge(70, h), line.tests(70, h)]],
    ];
    rows.forEach(([changed, files, lines], i) => {
      const head = (repo.branch(`row-${i}`, base), repo.commit(Object.fromEntries(changed.map((f) => [f, `row ${i}`])), `row ${i}`));
      expect(failing(scrumIssue(950, issue950(files, head, lines(head)), { pr: 70 as unknown as null, git })), `row ${i}`).toBe("");
    });
    void ok;
  });
});

describe("ER-J row j: the release head against the approved build", () => {
  const files = (names: string[]) => [{ filename: names[0] }, ...names.slice(1).map((filename) => ({ filename }))];
  const gh = (prFiles: string[], lines: string[]) => fakeGh({ [`${R}pulls/50/files`]: files(prFiles), [`${R}issues/50/comments`]: lines.map((l) => cmt(l)), [`${R}issues/700/comments`]: [] }).run;
  const release = (head: string) => ({ head, prs: [50], targets: [{ number: 700, pr: 50 }], refs: [] as number[] });
  const B = M;
  const second = [line.second(50, B)];

  it("ER-J1 the release head is the approved build B: accepted", () => {
    expect(releaseHeadProblems(gh(["lib/slice-a.ts"], second), git, release(B))).toEqual([]);
  });

  it("ER-J2 the head is B plus a test-only commit and an N commit: accepted", () => {
    const withTest = (repo.branch("rel-tn", B), repo.commit({ "e2e/a.spec.ts": "release test" }, "test after B"));
    const head = repo.commit({ "docs/x.md": "release note", version: "9" }, "docs and version after B");
    expect(releaseHeadProblems(gh(["lib/slice-a.ts"], second), git, release(head))).toEqual([]);
    expect(releaseHeadProblems(gh(["lib/slice-a.ts"], second), git, release(withTest))).toEqual([]);
  });

  it("ER-J3 the head is B plus an app file: refused, so production never ships a main head that no Garden build held", () => {
    const head = (repo.branch("rel-app", B), repo.commit({ "lib/a.ts": "app change after the approved build" }, "app after B"));
    const problems = releaseHeadProblems(gh(["lib/slice-a.ts"], second), git, release(head));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`the release head ${head.slice(0, 12)} is not the approved build ${B.slice(0, 12)}`);
    // A UI file after B is refused too, and an A file in a rename is judged under both names
    const ui = (repo.branch("rel-ui", B), repo.commit({ "components/late.tsx": "u" }, "ui after B"));
    expect(releaseHeadProblems(gh(["lib/slice-a.ts"], second), git, release(ui))).toHaveLength(1);
  });

  it("ER-J4 a range with only G, N, D and T PRs needs no Garden build: accepted without a Second reviewer line", () => {
    expect(releaseHeadProblems(gh(["scripts/github/tool.mjs", "docs/x.md", "docs/adr/0001-a.md", "lib/a.test.ts"], []), git, release(M))).toEqual([]);
  });

  it("ER-J5 a range with app code and no Second reviewer line, or a NEEDS FIXES line, is refused; a line of another PR does not count", () => {
    const none = releaseHeadProblems(gh(["lib/slice-a.ts"], []), git, release(B));
    expect(none[0]).toContain("no Garden build is approved for the release head");
    const bad = releaseHeadProblems(gh(["lib/slice-a.ts"], [`Second reviewer: NEEDS FIXES #50 ${B} v-tag channel:9`]), git, release(B));
    expect(bad[0]).toContain("says NEEDS FIXES, not APPROVED");
    expect(releaseHeadProblems(gh(["lib/slice-a.ts"], [line.second(77, B)]), git, release(B))[0]).toContain("no Garden build is approved");
    // The newest line counts: a later NEEDS FIXES voids an older APPROVED
    expect(releaseHeadProblems(gh(["lib/slice-a.ts"], [line.second(50, B), `Second reviewer: NEEDS FIXES #50 ${B} v-tag channel:9`]), git, release(B))[0]).toContain("says NEEDS FIXES");
  });
});

describe("ER-S a project with no second reviewer (secondReviewer is not true in .github/project.json)", () => {
  const noSecond = (s: StorySpec) => storyLinesFor(s).filter((l) => !l.startsWith("Second reviewer"));
  const inProject = <T>(body: () => T): T => {
    const restore = withoutSecond.use();
    try {
      return body();
    } finally {
      restore();
    }
  };

  it("ER-S1 a story passes without the Second line, and refuses without QA", () => {
    inProject(() => {
      const w = world({ storyLines: noSecond });
      expect(failing(scrumIssue(701, w.run, { git }))).toBe("");
      const noQa = world({ storyLines: (s) => noSecond(s).filter((l) => !l.startsWith("QA")) });
      expect(evidence(scrumIssue(701, noQa.run, { git }))).toContain('no line "QA: PASS #50');
    });
  });

  it("ER-S2 a release head: the newest QA line names the build, and an app change after it is refused", () => {
    const files = [{ filename: "lib/slice-a.ts" }];
    const gh = (lines: string[]) => fakeGh({ [`${R}pulls/50/files`]: files, [`${R}issues/50/comments`]: lines.map((l) => cmt(l)), [`${R}issues/700/comments`]: [] }).run;
    const release = (head: string) => ({ head, prs: [50], targets: [{ number: 700, pr: 50 }], refs: [] as number[] });
    const later = (repo.branch("rel-no-second", M), repo.commit({ "lib/a.ts": "app change after the QA build" }, "app after QA"));
    inProject(() => {
      expect(releaseHeadProblems(gh([line.qa(50, M)]), git, release(M))).toEqual([]);
      expect(releaseHeadProblems(gh([line.qa(50, M)]), git, release(later))[0]).toContain("is not the approved build");
      expect(releaseHeadProblems(gh([]), git, release(M))[0]).toContain('no line "QA: PASS #<pr of the range>');
      expect(releaseHeadProblems(gh([line.qa(50, M), line.qa(50, M, "FAIL")]), git, release(M))[0]).toContain('the newest "QA" line of the range (PR #50) says FAIL, not PASS');
    });
  });

  it("ER-S3 the setting: a missing file or field is no, true is yes, and a broken file or another value is an error", () => {
    const read = (settings: Record<string, unknown> | string | null) => {
      const project = makeProject(settings);
      try {
        return hasSecondReviewer(project.dir);
      } finally {
        project.cleanup();
      }
    };
    expect(read(null)).toBe(false);
    expect(read({ repo: "OWNER/REPO" })).toBe(false);
    expect(read({ secondReviewer: false })).toBe(false);
    expect(read({ secondReviewer: true })).toBe(true);
    for (const wrong of ["true", 1, null]) expect(() => read({ secondReviewer: wrong })).toThrow("must be true or false");
    expect(() => read("{")).toThrow("not JSON");
  });
});

describe("ER-M the milestone PR lookup: the open PR of the branch wins", () => {
  it("ER-M1 with an open and a merged PR for the same branch, the Garden lines name the open one", () => {
    const stories = defaultStories();
    const answers = { [`${R}pulls?state=all&base=main&head=OWNER%3Amilestone%2Fm1`]: [{ number: 40, state: "closed" }, { number: 50, state: "open" }] };
    const w = world({ extra: { ...answers, [`${R}issues/40/comments`]: [] } });
    expect(failing(scrumIssue(701, w.run, { pr: null, git }))).toBe("");
    // With the merged PR 40 first and no open PR, the first listed one is used: the lines name 50, so the story is refused
    const onlyMerged = world({ extra: { [`${R}pulls?state=all&base=main&head=OWNER%3Amilestone%2Fm1`]: [{ number: 40, state: "closed" }], [`${R}issues/40/comments`]: [] } });
    expect(evidence(scrumIssue(701, onlyMerged.run, { pr: null, git }))).toContain("for the build PR #40");
    void stories;
  });
});
