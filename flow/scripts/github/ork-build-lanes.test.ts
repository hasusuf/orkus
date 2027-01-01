import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listHash } from "./diff-paths.mjs";

/**
 * The review lanes of the workflow .claude/workflows/ork-build.js. In a build run whose effective risk is
 * high, a splitter cuts the changed paths into 2 to 4 lanes by blast radius, each lane has its own judge, and the merge is
 * code. The workflow runs in an async function with the runtime's args, agent, parallel, phase and log, so this test builds
 * that function from the file and runs it with a fake agent that records every prompt. The fake parallel runs every thunk
 * at once and gives null for a thunk that throws, like the runtime does.
 */

const text = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);
const workflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", text.replace(/^export const meta/m, "const meta")));

type Call = { prompt: string; options: Record<string, unknown> };
type Answer = Record<string, unknown> | null;
type Finding = { id?: string; severity: string; where: string; problem: string; title?: string; lane?: string; alsoIn?: string[]; from?: string };
type LaneRow = { name: string; files: number; findings: number; overlap: number; reported: boolean; verdict: string | null; report: string };
type Judge = { verdict: string; reviewedHead?: string; findings: Finding[]; report: string; lanes?: LaneRow[] };

const HEAD0 = "1234567890abcdef".repeat(2) + "12345678"; // built at run time, so that no literal looks like a secret
const MAIN = "/work/project";
const baseArgs = { slice: "M1-S1 schema", spec: "spec.md", testPlan: "plan.md", base: "origin/milestone/shop-m1", branch: "slice/12-m1-s1-schema", issue: 12 };
const fixArgs = { ...baseArgs, fix: { worktree: `${MAIN}/.claude/worktrees/wf_ab12-1`, findingsFile: "/private/tmp/scratch/findings.json", judgedHead: "9c5f2d2" } };
const planFiles = ["lib/x.ts"];

// The changed paths of the slice: two money paths, one auth path, and two paths of no critical class
const MONEY = ["app/api/invoices/route.ts", "lib/billing/charge.ts"];
const AUTH = ["lib/auth/rbac.ts"];
const PLAIN = ["components/manage/invoice-table.tsx", "docs/notes.md"];
const FILES = [...MONEY, ...AUTH, ...PLAIN].sort();

const lane = (name: string, files: string[], change: Record<string, unknown> = {}) => ({
  name,
  question: `Can a caller of the ${name} code reach more than its role allows?`,
  files,
  specSections: [`spec section ${name}`, `case ${name}-01`],
  ...change,
});
const threeLanes = { lanes: [lane("payments", MONEY), lane("roles", AUTH), lane("staff screens", PLAIN)], report: "/tmp/orkus/lane-split.md" };
const approved = (change: Record<string, unknown> = {}) => ({ verdict: "APPROVED", reviewedHead: HEAD0, findings: [], report: "/tmp/orkus/judge-lane.md", ...change });
const finding = (severity: string, where: string, title: string, change: Record<string, unknown> = {}): Finding => ({ id: "F1", severity, where, problem: `${title}: the long text of the problem.`, title, ...change });

// The runtime's parallel(): every thunk at once, null for a thunk that throws
const parallel = (thunks: (() => Promise<unknown>)[]) =>
  Promise.all(
    thunks.map(async (thunk) => {
      try {
        return await thunk();
      } catch {
        return null;
      }
    }),
  );
// A parallel() that drops the dead branches: the runtime does not do this, and the workflow must not depend on it
const compacting = async (thunks: (() => Promise<unknown>)[]) => (await parallel(thunks)).filter((part) => part !== null);

type RunOptions = {
  /** The changed paths that the risk paths node returns; null: the path check fails */
  files?: string[] | null;
  /** The answer of the splitter; a function may throw */
  split?: Answer | (() => Answer);
  /** The answer of each lane judge, by its place; a function may throw */
  lanes?: (Answer | (() => Answer))[];
  /** The answer of the single judge or re-check */
  judge?: Answer;
  gates?: Record<string, unknown>[];
  recheck?: Answer;
  parallelFn?: typeof parallel | typeof compacting;
};

async function run(args: Record<string, unknown>, options: RunOptions = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const phases: string[] = [];
  const batches: number[] = [];
  const all = { ...baseArgs, ...args } as Record<string, unknown>;
  const fixMode = Boolean(all.fix);
  const range = `${fixMode ? "9c5f2d2" : baseArgs.base}...HEAD`;
  const gate9 = {
    number: 9,
    result: "PASS",
    note: `ork-scope: PASS, range ${range}, 7 rules checked, 3 files`,
    scopeLine: JSON.stringify({ range, pass: true, failures: [], warnings: [], planCount: fixMode ? null : planFiles.length, planHash: fixMode ? null : listHash(planFiles) }),
  };
  const gateAnswers = [...(options.gates ?? [{ allPass: true, gates: [{ number: 1, result: "PASS" }] }])];
  const agent = async (prompt: string, agentOptions: Record<string, unknown>) => {
    calls.push({ prompt, options: agentOptions });
    const label = String(agentOptions.label);
    if (label.startsWith("plan ")) return { packages: [{ id: "P1", title: "the slice", kind: "logic", critical: true, files: planFiles, read: ["spec section 3"], brief: "Build it." }], report: "/tmp/orkus/plan.md" };
    // The answer of an engineer holds its own words: no review brief may carry them
    if (label.startsWith("build ")) return { worktree: "/work/tree", branch: baseArgs.branch, notes: "ENGINEER-NOTES made helper h", openRisks: ["ENGINEER-RISK the refund path is safe"], gateResults: "ENGINEER-GATES all green", report: "/tmp/orkus/ENGINEER-REPORT.md" };
    if (label.startsWith("judge fix")) return { worktree: fixArgs.fix.worktree, branch: baseArgs.branch, findingsDone: [{ id: "F1", action: "ENGINEER-ACTION fixed at the cause" }], report: "/tmp/orkus/judge-fix.md" };
    if (label === "risk paths" || label.startsWith("light paths")) {
      if (options.files === null) return null;
      const files = options.files ?? FILES;
      return { output: JSON.stringify({ range, count: files.length, hash: listHash(files), files, head: HEAD0 }), report: "/tmp/orkus/risk-paths.md" };
    }
    if (label === "triage severities") return null;
    if (label === "issue labels") return { output: JSON.stringify({ labels: [], number: all.issue }), report: "/tmp/orkus/issue-labels.md" };
    if (label === "pre-work check") return { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "/tmp/orkus/pre-work-check.md" };
    if (label === "orphan check") return { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };
    if (label.startsWith("gates round")) {
      const answer = gateAnswers.shift() ?? { allPass: true, gates: [{ number: 1, result: "PASS" }] };
      return { head: HEAD0, treeStatus: "", report: "/tmp/orkus/gates.md", ...answer, gates: [...(answer.gates as unknown[]), gate9] };
    }
    if (label.startsWith("fix round")) return { summary: "ENGINEER-SUMMARY the gate was wrong", report: "/tmp/orkus/fix-round.md" };
    if (label.startsWith("lane split")) {
      const split = options.split === undefined ? threeLanes : options.split;
      return typeof split === "function" ? split() : split;
    }
    if (label.startsWith("judge lane ")) {
      const at = Number(label.split(" ")[2]) - 1;
      const answer = options.lanes?.[at];
      if (answer === undefined) return approved();
      return typeof answer === "function" ? answer() : answer;
    }
    if (label.startsWith("gate fix check")) return options.recheck === undefined ? { verdict: "APPROVED", findings: [], report: "/tmp/orkus/gate-fix-check.md" } : options.recheck;
    if (agentOptions.agentType === "ork-security") return { verdict: "APPROVED", findings: [], report: "/tmp/orkus/security.md" };
    if (agentOptions.agentType === "ork-judge") return options.judge === undefined ? { verdict: "APPROVED", findings: [], report: "/tmp/orkus/judge.md" } : options.judge;
    return {};
  };
  const parallelFn = options.parallelFn ?? parallel;
  const counted = (thunks: (() => Promise<unknown>)[]) => (batches.push(thunks.length), parallelFn(thunks));
  const result = await workflow(all, agent, counted, (title: string) => phases.push(title), (line: string) => logs.push(line));
  return { result, calls, logs: logs.join("\n"), phases, batches, judge: result.judge as Judge, outcome: result.outcome as { state: string; dead: string[] } };
}
const high = { risk: "high" };
const boom = (): never => {
  throw new Error("the agent died");
};
const labelsOf = (calls: Call[]) => calls.map((call) => String(call.options.label));
const splitOf = (calls: Call[]) => calls.find((call) => String(call.options.label).startsWith("lane split"));
const laneCalls = (calls: Call[]) => calls.filter((call) => String(call.options.label).startsWith("judge lane "));
const singleJudge = (calls: Call[]) => calls.find((call) => call.options.label === "judge M1-S1 schema" || call.options.label === "re-check M1-S1 schema");

describe("review lanes: when they run", () => {
  it("LN-1 a build run with risk high and changed paths asks one splitter, then one judge for each lane, and no single judge", async () => {
    const { calls, phases, batches } = await run(high);
    const split = splitOf(calls)!;
    expect(split.options).toMatchObject({ label: "lane split M1-S1 schema", phase: "Review lanes", agentType: "ork-researcher", model: "opus", effort: "medium" });
    expect(split.options.schema).toMatchObject({ required: ["lanes", "report"], properties: { lanes: { items: { required: ["name", "question", "files", "specSections"] } } } });
    expect(laneCalls(calls).map((call) => call.options.label)).toEqual(["judge lane 1 M1-S1 schema", "judge lane 2 M1-S1 schema", "judge lane 3 M1-S1 schema"]);
    for (const call of laneCalls(calls)) expect(call.options).toMatchObject({ agentType: "ork-judge", model: "opus", effort: "high", phase: "Judge" });
    expect(singleJudge(calls)).toBeUndefined();
    // The split runs before the gates start, and the gates and the lane judges are the branches of one parallel()
    expect(labelsOf(calls).indexOf("lane split M1-S1 schema")).toBeLessThan(labelsOf(calls).indexOf("gates round 0"));
    expect(phases.indexOf("Review lanes")).toBeLessThan(phases.indexOf("Gates"));
    expect(batches).toEqual([5]);
  });

  it("LN-2 the splitter gets the changed paths with their critical path classes, the spec and the test plan, and the rule of the cut", async () => {
    const { calls } = await run(high);
    const prompt = splitOf(calls)!.prompt;
    expect(prompt).toContain(JSON.stringify(FILES.map((file) => ({ path: file, classes: MONEY.includes(file) ? ["money"] : AUTH.includes(file) ? ["auth"] : [] }))));
    expect(prompt).toContain("Spec: spec.md. Test plan: plan.md.");
    expect(prompt).toContain("Cut these paths into 2 to 4 review lanes.");
    expect(prompt).toContain("Cut by blast radius, not by folder: who can reach the code");
    expect(prompt).toContain("what data it reads or writes, and what it can send, charge or delete");
    expect(prompt).toContain("Every path is in at least one lane.");
    expect(prompt).toContain("Do not review the code and return no finding. Read only");
    expect(prompt).toContain("/lane-split.md");
    expect(prompt).not.toContain("ENGINEER-");
  });

  it("LN-3 a run with risk normal runs lanes too when the path check finds a critical class", async () => {
    const { calls, result } = await run({});
    expect(result.risk).toMatchObject({ given: "normal", effective: "high" });
    expect(splitOf(calls)).toBeDefined();
    expect(laneCalls(calls)).toHaveLength(3);
  });

  it("LN-4 a run with risk normal and no critical path keeps the single judge and asks no splitter", async () => {
    const { calls, result, batches, judge } = await run({}, { files: PLAIN });
    expect(result.risk).toMatchObject({ effective: "normal" });
    expect(splitOf(calls)).toBeUndefined();
    expect(laneCalls(calls)).toHaveLength(0);
    expect(singleJudge(calls)).toBeDefined();
    expect(batches).toEqual([3]);
    expect(judge).not.toHaveProperty("lanes");
  });

  it("LN-5 lanes false switches the lanes off: the single judge, with a log line", async () => {
    const { calls, logs, judge } = await run({ ...high, lanes: false });
    expect(splitOf(calls)).toBeUndefined();
    expect(laneCalls(calls)).toHaveLength(0);
    expect(singleJudge(calls)!.options).toMatchObject({ model: "opus", effort: "high" });
    expect(logs).toContain("Review lanes are switched off (args lanes false): the single judge reviews the whole diff.");
    expect(judge).not.toHaveProperty("lanes");
  });

  it("LN-6 lanes must be true or false: another value is an arg error and no agent runs", async () => {
    for (const lanes of ["no", 0, null, "false"]) {
      const { result, calls } = await run({ ...high, lanes });
      expect(result, String(lanes)).toMatchObject({ error: "args lanes must be true or false", worktree: null });
      expect(calls).toHaveLength(0);
    }
    expect(laneCalls((await run({ ...high, lanes: true })).calls)).toHaveLength(3);
  });

  it("LN-7 the fix mode and the light fix mode keep the single re-check, also with risk high and critical paths", async () => {
    for (const args of [{ ...fixArgs, ...high }, { ...fixArgs }, { ...baseArgs, fix: { ...fixArgs.fix, light: true } }]) {
      const { calls, judge, batches } = await run(args);
      expect(splitOf(calls)).toBeUndefined();
      expect(laneCalls(calls)).toHaveLength(0);
      expect(singleJudge(calls)!.options.label).toBe("re-check M1-S1 schema");
      expect(batches).toEqual([3]);
      expect(judge).not.toHaveProperty("lanes");
    }
  });

  it("LN-8 a failed path check gives no list to split, and fewer than 2 paths need no split: the single judge, with the reason in the log", async () => {
    const failed = await run(high, { files: null });
    expect(splitOf(failed.calls)).toBeUndefined();
    expect(singleJudge(failed.calls)).toBeDefined();
    expect(failed.logs).toContain("Review lanes need the list of changed paths, and the path check failed: the single judge reviews the whole diff.");
    const one = await run(high, { files: ["lib/billing/charge.ts"] });
    expect(splitOf(one.calls)).toBeUndefined();
    expect(singleJudge(one.calls)).toBeDefined();
    expect(one.logs).toContain("Review lanes need at least 2 changed paths, and the diff has 1");
  });
});

describe("review lanes: the split is checked in code", () => {
  it("LN-10 a splitter that fails, throws or returns an invalid split falls back to the single judge exactly as without lanes, and the log says why", async () => {
    const plain = await run({ ...high, lanes: false });
    const cases: [string, RunOptions["split"], string][] = [
      ["null", null, "no list of lanes came back"],
      ["throws", boom, "no list of lanes came back"],
      ["no lanes field", { report: "r" }, "no list of lanes came back"],
      ["one lane", { lanes: [lane("all", FILES)] }, "the split has 1 lane(s) with changed paths, and it must have 2 to 4"],
      ["five lanes", { lanes: FILES.map((file, at) => lane(`lane ${at}`, [file])) }, "the split has 5 lane(s) with changed paths, and it must have 2 to 4"],
      ["no question", { lanes: [lane("payments", MONEY, { question: " " }), lane("roles", AUTH)] }, "a lane has no name, no question or no list of files"],
      ["no name", { lanes: [lane("", MONEY), lane("roles", AUTH)] }, "a lane has no name, no question or no list of files"],
      ["files not a list", { lanes: [lane("payments", MONEY, { files: "all" }), lane("roles", AUTH)] }, "a lane has no name, no question or no list of files"],
      ["two lanes with one name", { lanes: [lane("payments", MONEY), lane("Payments", AUTH)] }, "two lanes have the name Payments"],
      ["only paths that the diff does not hold", { lanes: [lane("payments", ["lib/other.ts"]), lane("roles", AUTH)] }, "the split has 1 lane(s) with changed paths, and it must have 2 to 4"],
    ];
    for (const [name, split, reason] of cases) {
      const { calls, logs, judge, outcome } = await run(high, { split });
      expect(laneCalls(calls), name).toHaveLength(0);
      expect(singleJudge(calls)!.prompt, name).toBe(singleJudge(plain.calls)!.prompt);
      expect(singleJudge(calls)!.options, name).toEqual(singleJudge(plain.calls)!.options);
      expect(logs, name).toContain(`The lane split failed (${reason}): the single judge reviews the whole diff, as without lanes.`);
      expect(judge, name).toMatchObject({ verdict: "APPROVED" });
      expect(judge, name).not.toHaveProperty("lanes");
      expect(outcome, name).toEqual({ state: "COMPLETE", dead: [] });
    }
    expect((await run(high, { split: boom })).logs).toContain("The lane splitter threw: the agent died");
  });

  it("LN-11 every changed path is in at least one lane: the paths that no lane holds go into a lane named rest", async () => {
    const { calls, logs, judge } = await run(high, { split: { lanes: [lane("payments", MONEY), lane("roles", AUTH)] } });
    const briefs = laneCalls(calls);
    expect(briefs).toHaveLength(3);
    expect(briefs[2].prompt).toContain('Your lane is "rest". It holds these files of the diff, and only these: components/manage/invoice-table.tsx, docs/notes.md.');
    expect(briefs[2].prompt).toContain("No other reviewer holds these files.");
    expect(logs).toContain("The split left 2 changed path(s) in no lane: they go into the lane rest.");
    expect(judge.lanes!.map((row) => [row.name, row.files])).toEqual([["payments", 2], ["roles", 1], ["rest", 2]]);
    for (const file of FILES) expect(briefs.filter((call) => call.prompt.includes(file)).length, file).toBeGreaterThan(0);
  });

  it("LN-12 a lane that the splitter named rest takes the leftover paths, and a full split adds no rest lane", async () => {
    const own = await run(high, { split: { lanes: [lane("payments", MONEY), lane("roles", AUTH), lane("rest", ["docs/notes.md"])] } });
    expect(own.judge.lanes!.map((row) => [row.name, row.files])).toEqual([["payments", 2], ["roles", 1], ["rest", 2]]);
    const full = await run(high);
    expect(full.judge.lanes!.map((row) => row.name)).toEqual(["payments", "roles", "staff screens"]);
  });

  it("LN-13 a path that the diff does not hold is dropped from its lane, a lane with no changed path is dropped, and a path may be in two lanes", async () => {
    const { calls, logs, judge } = await run(high, {
      split: { lanes: [lane("payments", [...MONEY, "lib/not-in-the-diff.ts", ...AUTH]), lane("roles", AUTH), lane("ghost", ["lib/other.ts"]), lane("staff screens", PLAIN)] },
    });
    expect(judge.lanes!.map((row) => [row.name, row.files])).toEqual([["payments", 3], ["roles", 1], ["staff screens", 2]]);
    expect(laneCalls(calls)[0].prompt).not.toContain("lib/not-in-the-diff.ts");
    expect(logs).toContain("The lane payments names 1 path(s) that the diff does not hold: they are dropped.");
    expect(logs).toContain("The lane ghost holds no changed path: it is dropped.");
  });
});

describe("review lanes: the brief of a lane judge holds facts, paths and its question only", () => {
  it("LN-20 each lane judge gets its own files, spec sections, question and classes, the pin of the commit and its own report file", async () => {
    const { calls } = await run(high);
    const [payments, roles, screens] = laneCalls(calls).map((call) => call.prompt);
    expect(payments).toContain("Review one lane of the diff of the branch slice/12-m1-s1-schema in /work/tree against origin/milestone/shop-m1 (read only).");
    expect(payments).toContain('Your lane is "payments". It holds these files of the diff, and only these: app/api/invoices/route.ts, lib/billing/charge.ts.');
    expect(payments).toContain("git diff origin/milestone/shop-m1...REVIEWED -- 'app/api/invoices/route.ts' 'lib/billing/charge.ts'");
    expect(payments).toContain("Critical path classes of your files: money (app/api/invoices/route.ts, lib/billing/charge.ts).");
    expect(payments).toContain("The parts of the spec and the test plan for your lane: spec section payments; case payments-01.");
    expect(payments).toContain("The question that you must answer: Can a caller of the payments code reach more than its role allows?");
    expect(payments).toContain("FIRST run git rev-parse HEAD and call that sha REVIEWED.");
    expect(payments).toContain("/judge-lane-1.md");
    // The risk line has no reason: the reasons of the run name the paths of the whole diff
    expect(payments).toContain("Test plan: plan.md. Risk: high. The gate runner runs the 9 gates");
    for (const prompt of [payments, roles, screens]) expect(prompt).not.toContain("the diff touches");
    expect(roles).toContain("Critical path classes of your files: auth (lib/auth/rbac.ts).");
    expect(roles).toContain("/judge-lane-2.md");
    expect(screens).toContain("None of your files matches a critical path class.");
    expect(screens).toContain("/judge-lane-3.md");
    for (const prompt of [payments, roles, screens]) {
      expect(prompt.startsWith("Product: shop. Read the product context")).toBe(true);
      expect(prompt).toContain("Give each finding a title of at most 8 plain words that names the defect.");
      expect(prompt).toContain("Other reviewers hold the other files of the diff: do not review them");
    }
  });

  it("LN-21 no lane brief holds the name, a file, a spec section or the question of another lane", async () => {
    const { calls } = await run(high);
    const briefs = laneCalls(calls).map((call) => call.prompt);
    threeLanes.lanes.forEach((own, at) => {
      for (const other of threeLanes.lanes.filter((one) => one !== own)) {
        expect(briefs[at], `${own.name} names ${other.name}`).not.toContain(`"${other.name}"`);
        expect(briefs[at]).not.toContain(other.question);
        for (const file of other.files) expect(briefs[at], `${own.name} holds ${file}`).not.toContain(file);
        for (const section of other.specSections) expect(briefs[at]).not.toContain(section);
      }
    });
  });

  it("LN-22 no lane brief and no splitter brief holds the words of an engineer: notes, risks, gate lines, summaries or report paths", async () => {
    const { calls } = await run(high, { gates: [{ allPass: false, gates: [{ number: 4, result: "FAIL" }] }, { allPass: true, gates: [{ number: 4, result: "PASS" }] }] });
    expect(calls.some((call) => String(call.options.label).startsWith("fix round"))).toBe(true);
    for (const call of [splitOf(calls)!, ...laneCalls(calls)]) expect(call.prompt, String(call.options.label)).not.toContain("ENGINEER-");
  });

  it("LN-23 the commit message check goes to the first lane only, and the allowlist check to the lane that holds .secrets-allowlist", async () => {
    const files = [...FILES, ".secrets-allowlist"].sort();
    const { calls } = await run({ ...high, issue: 12 }, { files, split: { lanes: [lane("payments", MONEY), lane("roles", [...AUTH, ".secrets-allowlist"]), lane("staff screens", PLAIN)] } });
    const briefs = laneCalls(calls).map((call) => call.prompt);
    expect(briefs.map((prompt) => prompt.includes("Check every new line in .secrets-allowlist"))).toEqual([false, true, false]);
    expect(briefs.map((prompt) => prompt.includes('Also check that every commit message ends with "Refs #12" and has no attribution line.'))).toEqual([true, false, false]);
  });
});

describe("review lanes: the merge in code", () => {
  it("LN-30 every lane APPROVED with no finding: APPROVED, in the shape of the judge result plus the lanes summary", async () => {
    const { judge, outcome, result, logs } = await run(high);
    expect(Object.keys(judge)).toEqual(["verdict", "reviewedHead", "findings", "report", "lanes"]);
    expect(judge).toMatchObject({ verdict: "APPROVED", reviewedHead: HEAD0, findings: [] });
    expect(judge.report).toBe("/tmp/orkus/shop/slice-12-m1-s1-schema/build");
    expect(judge.lanes).toEqual([
      { name: "payments", files: 2, findings: 0, overlap: 0, reported: true, verdict: "APPROVED", report: "/tmp/orkus/judge-lane.md" },
      { name: "roles", files: 1, findings: 0, overlap: 0, reported: true, verdict: "APPROVED", report: "/tmp/orkus/judge-lane.md" },
      { name: "staff screens", files: 2, findings: 0, overlap: 0, reported: true, verdict: "APPROVED", report: "/tmp/orkus/judge-lane.md" },
    ]);
    expect(outcome).toEqual({ state: "COMPLETE", dead: [] });
    expect(result).toMatchObject({ gates: { allPass: true }, recheck: null });
    expect(logs).toContain("Review lanes merged: payments (2 files, 0 findings, 0 also in another lane)");
  });

  it("LN-31 a lane that throws: NEEDS FIXES with the finding 'lane <name> did not report', BLOCKED by name, and the other lanes keep their findings", async () => {
    const low = finding("LOW", "lib/billing/charge.ts:10", "A comment names the old helper");
    const { judge, outcome, logs } = await run(high, { lanes: [approved({ findings: [low] }), boom, approved()] });
    expect(judge.verdict).toBe("NEEDS FIXES");
    expect(judge.findings.map((one) => [one.id, one.severity, one.problem, one.lane])).toEqual([
      ["L2-DEAD", "HIGH", "lane roles did not report", "roles"],
      ["L1-F1", "LOW", low.problem, "payments"],
    ]);
    expect(judge.findings[0]).toMatchObject({ where: "lane roles", from: "workflow" });
    expect(judge.lanes!.map((row) => [row.name, row.reported, row.verdict, row.findings])).toEqual([["payments", true, "APPROVED", 1], ["roles", false, null, 0], ["staff screens", true, "APPROVED", 0]]);
    expect(judge.lanes![1].report).toContain("/judge-lane-2.md");
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["lane roles did not report"] });
    expect(logs).toContain("BLOCKED: the judge of the lane roles did not report, so 1 file(s) of the diff have no review.");
  });

  it("LN-32 a lane that gives no answer or an answer with no verdict or no findings counts as not reported", async () => {
    for (const bad of [null, {}, { verdict: "APPROVED" }, { findings: [] }, { verdict: "MAYBE", findings: [] }]) {
      const { judge, outcome } = await run(high, { lanes: [bad] });
      expect(judge.verdict, JSON.stringify(bad)).toBe("NEEDS FIXES");
      expect(outcome.dead).toEqual(["lane payments did not report"]);
    }
  });

  it("LN-33 every lane dead: still a judge result with NEEDS FIXES and one finding for each lane, never null and never APPROVED", async () => {
    const { judge, outcome } = await run(high, { lanes: [boom, boom, boom] });
    expect(judge.verdict).toBe("NEEDS FIXES");
    expect(judge.findings.map((one) => one.problem)).toEqual(["lane payments did not report", "lane roles did not report", "lane staff screens did not report"]);
    expect(judge).not.toHaveProperty("reviewedHead");
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["lane payments did not report", "lane roles did not report", "lane staff screens did not report"] });
  });

  it("LN-34 a shorter list is never read by position: with one lane dropped, no answer is paired with another lane", async () => {
    const marked = finding("LOW", "docs/notes.md:1", "A typo in the notes");
    const { judge, outcome } = await run(high, { lanes: [boom, approved(), approved({ findings: [marked] })], parallelFn: compacting });
    expect(judge.verdict).toBe("NEEDS FIXES");
    // The security review is the last branch: a shorter list is not read by position for it either
    expect(judge.findings.every((one) => one.from === "workflow" || one.from === "security")).toBe(true);
    expect(outcome.state).toBe("BLOCKED");
    expect(outcome.dead[0]).toContain("the gates and the fix loop stopped on an error");
    expect(outcome.dead.slice(1)).toEqual(["lane payments did not report", "lane roles did not report", "lane staff screens did not report", "the security review did not report"]);
  });

  it("LN-35 two lanes with the same file, line and title give one finding: the higher severity stays, both lanes are named, and each lane counts one overlap", async () => {
    const shared = "lib/auth/rbac.ts";
    const split = { lanes: [lane("payments", [...MONEY, shared]), lane("roles", [shared]), lane("staff screens", PLAIN)] };
    const first = finding("MEDIUM", `${shared}:42`, "Role check missing on refund", { id: "F2" });
    const again = finding("HIGH", `./${shared}:42 (the refund branch)`, "  role check MISSING on refund!", { id: "F1", problem: "Other words for the same defect." });
    const otherLine = finding("LOW", `${shared}:77`, "Role check missing on refund", { id: "F2" });
    const { judge } = await run(high, { split, lanes: [approved({ verdict: "NEEDS FIXES", findings: [first] }), approved({ verdict: "NEEDS FIXES", findings: [again, otherLine] }), approved()] });
    expect(judge.findings.map((one) => [one.id, one.severity, one.lane, one.alsoIn])).toEqual([
      ["L2-F1", "HIGH", "roles", ["payments"]],
      ["L2-F2", "LOW", "roles", undefined],
    ]);
    expect(judge.lanes!.map((row) => [row.name, row.findings, row.overlap])).toEqual([["payments", 1, 1], ["roles", 2, 1], ["staff screens", 0, 0]]);
    expect(judge.verdict).toBe("NEEDS FIXES");
  });

  it("LN-36 the same title on another file, and another title on the same line, stay two findings with no overlap", async () => {
    const a = finding("LOW", "lib/billing/charge.ts:5", "Unused import");
    const b = finding("LOW", "lib/auth/rbac.ts:5", "Unused import");
    const c = finding("LOW", "lib/auth/rbac.ts:5", "Wrong log level");
    const { judge } = await run(high, { lanes: [approved({ findings: [a] }), approved({ findings: [b, { ...c, id: "F2" }] })] });
    expect(judge.findings.map((one) => one.id)).toEqual(["L1-F1", "L2-F1", "L2-F2"]);
    expect(judge.lanes!.map((row) => row.overlap)).toEqual([0, 0, 0]);
    expect(judge.verdict).toBe("APPROVED");
  });

  it("LN-37 the ids of the lanes never collide, a finding with no id gets one, and the findings are ranked by severity", async () => {
    const { judge } = await run(high, {
      lanes: [
        approved({ findings: [finding("LOW", "lib/billing/charge.ts:1", "One"), { severity: "LOW", where: "lib/billing/charge.ts:2", problem: "Two has no id and no title." }] }),
        approved({ verdict: "NEEDS FIXES", findings: [finding("CRITICAL", "lib/auth/rbac.ts:9", "Any user is admin")] }),
      ],
    });
    expect(judge.findings.map((one) => [one.id, one.severity])).toEqual([["L2-F1", "CRITICAL"], ["L1-F1", "LOW"], ["L1-F2", "LOW"]]);
    expect(new Set(judge.findings.map((one) => one.id)).size).toBe(3);
  });

  it("LN-38 the verdict rule: APPROVED only when every lane reported, every lane said APPROVED and no finding is CRITICAL, HIGH or MEDIUM", async () => {
    const at = (severity: string) => finding(severity, "lib/billing/charge.ts:3", `A ${severity} item`);
    for (const severity of ["CRITICAL", "HIGH", "MEDIUM", "medium (borderline)"]) {
      // A lane that says APPROVED with a blocking finding does not pass: the code decides
      const { judge } = await run(high, { lanes: [approved({ findings: [at(severity)] })] });
      expect(judge.verdict, severity).toBe("NEEDS FIXES");
    }
    expect((await run(high, { lanes: [approved({ findings: [at("LOW")] })] })).judge.verdict).toBe("APPROVED");
    // A lane that says NEEDS FIXES keeps its verdict, also with LOW findings only
    expect((await run(high, { lanes: [approved(), approved({ verdict: "NEEDS FIXES", findings: [at("LOW")] })] })).judge.verdict).toBe("NEEDS FIXES");
  });

  it("LN-39 the gate fix check joins the merged result as it joins the single judge, and the lanes summary stays", async () => {
    const gates = [{ allPass: false, gates: [{ number: 4, result: "FAIL" }] }, { allPass: true, gates: [{ number: 4, result: "PASS" }] }];
    const medium = { id: "G1", severity: "MEDIUM", where: "lib/x.ts:1", problem: "The fix loosened a type." };
    const { judge, result, outcome } = await run(high, { gates, recheck: { verdict: "NEEDS FIXES", findings: [medium], report: "/tmp/orkus/gate-fix-check.md" } });
    expect(result.rounds).toBe(1);
    expect(judge.verdict).toBe("NEEDS FIXES");
    expect(judge.findings).toEqual([{ ...medium, from: "gate fix check" }]);
    expect(judge.lanes).toHaveLength(3);
    expect(outcome).toEqual({ state: "COMPLETE", dead: [] });
  });

  it("LN-40 lane judges that read different commits are named in the log, and the result keeps the first", async () => {
    const { judge, logs } = await run(high, { lanes: [approved(), approved({ reviewedHead: "abcdef1" })] });
    expect(judge.reviewedHead).toBe(HEAD0);
    expect(logs).toContain(`Warning: the lane judges read different commits: ${HEAD0}, abcdef1.`);
  });
});

describe("review lanes: the script", () => {
  it("LN-50 meta has the phase Review lanes, and the lane steps name the phases Review lanes and Judge", () => {
    const metaText = text.slice(text.indexOf("export const meta = ") + "export const meta = ".length, text.indexOf("\n}\n") + 2);
    const meta = new Function(`return ${metaText}`)() as { phases: { title: string; detail: string }[] };
    const titles = meta.phases.map((phase) => phase.title);
    expect(titles).toContain("Review lanes");
    expect(titles.indexOf("Review lanes")).toBeLessThan(titles.indexOf("Gates"));
    expect(text).toContain("phase('Review lanes')");
    expect(text).toContain("phase: 'Review lanes'");
  });
});
