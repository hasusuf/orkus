import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listHash } from "./diff-paths.mjs";

/**
 * Null-safe merges of the Ork workflows. The runtime's parallel() never rejects: a branch that throws
 * resolves to null, in place. Every parallel() result of ork-build.js, ork-verify.js and ork-design.js must handle a null
 * branch by name: a missing gate, judge, QA or security result makes the outcome of the run BLOCKED and names the dead
 * step. It is never a pass, and no result is read from a shifted or shorter list. Each workflow runs here as in its own
 * test: an async function built from the file, with a fake agent. A case makes one branch throw and reads the outcome.
 */

const root = path.resolve(__dirname, "../..");
const textOf = (name: string) => readFileSync(path.join(root, ".claude/workflows", `${name}.js`), "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);
const load = (name: string) => withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", textOf(name).replace(/^export const meta/m, "const meta")));

type Call = { prompt: string; options: Record<string, unknown> };
type Agent = (call: Call) => unknown;
type Outcome = { state: string; dead: string[] };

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
// A parallel() that drops the dead branches, so the list is shorter and the later results shift: the runtime does not do
// this, and the workflows must not depend on it. A result read by position would then be the result of another step.
const compacting = async (thunks: (() => Promise<unknown>)[]) => (await parallel(thunks)).filter((part) => part !== null);

async function runWorkflow(name: string, args: Record<string, unknown>, answer: Agent, parallelFn: typeof parallel | typeof compacting = parallel) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const agent = async (prompt: string, options: Record<string, unknown>) => {
    const call = { prompt, options };
    calls.push(call);
    return answer(call);
  };
  const result = await load(name)(args, agent, parallelFn, () => {}, (line: string) => logs.push(line));
  return { result, calls, logs: logs.join("\n"), outcome: result.outcome as Outcome };
}
const boom = (): never => {
  throw new Error("the agent died");
};
// A step outside parallel() fails as the scripts expect it: the agent gives null
const none = () => null;
const labelOf = (call: Call) => String(call.options.label);
const callOf = (calls: Call[], start: string) => calls.find((call) => labelOf(call).startsWith(start));

describe("the audit of the parallel() and pipeline() call sites", () => {
  // A new call site must be audited for null handling, and then counted here
  const audited: Record<string, number> = { "ork-build": 1, "ork-verify": 1, "ork-design": 2 };

  for (const name of Object.keys(audited)) {
    it(`NS-A1 ${name} has ${audited[name]} parallel() call site(s) and no pipeline()`, () => {
      const code = textOf(name).split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
      expect(code.match(/\bparallel\(/g) ?? []).toHaveLength(audited[name]);
      expect(code).not.toMatch(/\bpipeline\(/);
    });
  }

  it("NS-A2 no parallel() result is read by destructuring or by a bare index", () => {
    for (const name of Object.keys(audited)) {
      const code = textOf(name);
      expect(code, name).not.toMatch(/const \[[^\]]*\] = await parallel\(/);
      expect(code, name).not.toMatch(/\bparts\[\d\]/);
    }
  });
});

describe("ork-build: a dead gate, judge or gate fix check is BLOCKED by name", () => {
  const HEAD0 = "1234567890abcdef".repeat(2) + "12345678"; // built at run time, so that no literal looks like a secret
  const githubArgs = { slice: "M1-S1 schema", spec: "spec.md", testPlan: "plan.md", base: "origin/milestone/shop-m1", branch: "slice/12-m1-s1-schema", issue: 12 };
  const fixArgs = { ...githubArgs, fix: { worktree: "/work/project/.claude/worktrees/wf_ab12-1", findingsFile: "/private/tmp/scratch/findings.json", judgedHead: "9c5f2d2" } };
  const planFiles = ["lib/x.ts"];
  const gate9 = (range: string, files: string[] | null) => ({
    number: 9,
    result: "PASS",
    note: `ork-scope: PASS, range ${range}, 7 rules checked, 3 files`,
    scopeLine: JSON.stringify({ range, pass: true, failures: [], warnings: [], planCount: files ? files.length : null, planHash: files ? listHash(files) : null }),
  });
  const gatesOf = (results: string[], fixMode = false) => ({
    allPass: results.every((result) => result === "PASS"),
    head: HEAD0,
    treeStatus: "",
    gates: [...results.map((result, at) => ({ number: at + 1, result })), gate9(fixMode ? "9c5f2d2...HEAD" : "origin/milestone/shop-m1...HEAD", fixMode ? null : planFiles)],
    report: "/tmp/orkus/gates.md",
  });
  const approved = { verdict: "APPROVED", findings: [], report: "/tmp/orkus/judge.md" };

  /** The answers of a healthy run. change replaces the answer of the steps whose label starts with a key. */
  const agentOf = (change: Record<string, Agent> = {}, fixMode = false): Agent => {
    let gateRuns = 0;
    return (call) => {
      const label = labelOf(call);
      const own = Object.keys(change).find((start) => label.startsWith(start));
      if (own) return change[own](call);
      if (label.startsWith("plan ")) return { packages: [{ id: "P1", title: "the slice", kind: "logic", critical: false, files: planFiles, read: ["spec section 3"], brief: "Build it." }], report: "/tmp/orkus/plan.md" };
      if (label.startsWith("build ")) return { worktree: "/work/tree", branch: githubArgs.branch, notes: "n", report: "/tmp/orkus/build.md" };
      if (label.startsWith("judge fix")) return { worktree: fixArgs.fix.worktree, branch: githubArgs.branch, findingsDone: [], report: "/tmp/orkus/judge-fix.md" };
      if (label === "risk paths") return { output: JSON.stringify({ range: "r", count: 0, hash: listHash([]), files: [] }), report: "/tmp/orkus/risk-paths.md" };
      if (label === "pre-work check") return { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "/tmp/orkus/pre-work-check.md" };
      if (label === "issue labels") return { output: JSON.stringify({ labels: [], number: 12 }), report: "/tmp/orkus/issue-labels.md" };
      if (label === "orphan check") return { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };
      if (label.startsWith("gates round")) return (gateRuns += 1) && gatesOf(["PASS"], fixMode);
      if (label.startsWith("fix round")) return { summary: "fixed", report: "/tmp/orkus/fix-round.md" };
      return approved;
    };
  };

  it("NS-B1 a healthy run is COMPLETE with no dead step", async () => {
    const { outcome, result } = await runWorkflow("ork-build", githubArgs, agentOf());
    expect(outcome).toEqual({ state: "COMPLETE", dead: [] });
    expect(result).toMatchObject({ gates: { allPass: true }, judge: { verdict: "APPROVED" } });
  });

  it("NS-B2 a judge that throws: BLOCKED, the outcome names the judge, and the gates keep their result", async () => {
    const { outcome, result, logs } = await runWorkflow("ork-build", githubArgs, agentOf({ "judge ": boom }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the judge did not report"] });
    expect(result).toMatchObject({ judge: null, gates: { allPass: true } });
    expect(logs).toContain("The run is BLOCKED: the judge did not report.");
  });

  it("NS-B3 a re-check that throws in fix mode: BLOCKED, the outcome names the re-check", async () => {
    const { outcome, result } = await runWorkflow("ork-build", fixArgs, agentOf({ "re-check ": boom }, true));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the re-check did not report"] });
    expect(result).toMatchObject({ judge: null, mode: "fix" });
  });

  it("NS-B4 a gate runner that throws: BLOCKED, the outcome names the gates, and the verdict of the judge is not a pass of the run", async () => {
    const { outcome, result, logs } = await runWorkflow("ork-build", githubArgs, agentOf({ "gates round": boom }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the gates did not report"] });
    expect(result).toMatchObject({ gates: null, judge: { verdict: "APPROVED" }, rounds: 0 });
    expect(logs).toContain("the gates and the fix loop stopped on an error");
  });

  it("NS-B5 a gate runner that gives no answer (null, no throw): BLOCKED by the same name", async () => {
    const { outcome, result } = await runWorkflow("ork-build", githubArgs, agentOf({ "gates round": () => null }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the gates did not report"] });
    expect(result.gates).toBeNull();
  });

  it("NS-B6 a gate runner that throws in a fix round: BLOCKED, the outcome names the round, and the old gate result stays a fail", async () => {
    let runs = 0;
    const { outcome, result } = await runWorkflow("ork-build", githubArgs, agentOf({ "gates round": () => ((runs += 1) === 1 ? gatesOf(["PASS", "FAIL"]) : boom()) }));
    expect(outcome.state).toBe("BLOCKED");
    expect(outcome.dead).toContain("the gates and the fix loop stopped on an error after 1 fix round: the gate result is the last one before the error");
    expect(result).toMatchObject({ rounds: 1, gates: { allPass: false } });
  });

  it("NS-B7 a gate fix check that gives no answer: BLOCKED by name, and the verdict turns to NEEDS FIXES", async () => {
    let runs = 0;
    const { outcome, result } = await runWorkflow("ork-build", githubArgs, agentOf({ "gates round": () => gatesOf((runs += 1) === 1 ? ["PASS", "FAIL"] : ["PASS", "PASS"]), "gate fix check": none }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the gate fix check did not report"] });
    expect(result).toMatchObject({ recheck: null, judge: { verdict: "NEEDS FIXES" } });
  });

  it("NS-B8 a judge that throws and a gate fix check that gives no answer: both are named", async () => {
    let runs = 0;
    const { outcome } = await runWorkflow("ork-build", githubArgs, agentOf({ "gates round": () => gatesOf((runs += 1) === 1 ? ["PASS", "FAIL"] : ["PASS", "PASS"]), "gate fix check": none, "judge ": boom }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the judge did not report", "the gate fix check did not report"] });
  });

  it("NS-B9 a shorter list is never read by position: with the gates dropped, the verdict of the judge is not taken as a result of the run", async () => {
    const { outcome, result } = await runWorkflow("ork-build", githubArgs, agentOf({ "gates round": boom }), compacting);
    expect(outcome.state).toBe("BLOCKED");
    expect(outcome.dead).toEqual(["the gates did not report", "the judge did not report", "the security review did not report"]);
    expect(result).toMatchObject({ gates: null, judge: null });
  });
});

describe("ork-verify: a dead QA, security pass or designer is BLOCKED by name", () => {
  const args = { buildSha: "c712101", spec: "spec.md", testPlan: "plan.md" };
  const qaPass = { verdict: "PASS", passed: 212, failed: 0, failures: [], report: "/tmp/orkus/qa.md" };
  const secClean = { verdict: "APPROVED", findings: [], report: "/tmp/orkus/sec.md" };
  const agentOf = (change: Record<string, Agent> = {}): Agent => (call) => {
    const label = labelOf(call);
    if (change[label]) return change[label](call);
    if (label === "QA verify") return qaPass;
    if (label === "security pass") return secClean;
    if (label === "designer verdict") return { verdict: "APPROVED", items: [], report: "/tmp/orkus/designer.md" };
    if (label === "orphan check") return { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };
    return { escapes: [], report: "/tmp/orkus/escape.md" };
  };

  it("NS-V1 a healthy run is COMPLETE with no dead step", async () => {
    const { outcome, result } = await runWorkflow("ork-verify", args, agentOf());
    expect(outcome).toEqual({ state: "COMPLETE", dead: [] });
    expect(result).toMatchObject({ qa: qaPass, security: secClean, designer: { verdict: "APPROVED" } });
  });

  it("NS-V2 a QA that throws: BLOCKED also when the designer says APPROVED, and the designer is told that the result is missing", async () => {
    const { outcome, result, calls, logs } = await runWorkflow("ork-verify", args, agentOf({ "QA verify": boom }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["QA did not report"] });
    expect(result).toMatchObject({ qa: null, security: secClean, designer: { verdict: "APPROVED" } });
    const designer = callOf(calls, "designer verdict")!.prompt;
    expect(designer).toContain("QA result: missing. The QA step did not report, so this build has no suite result: do not read that as a pass.");
    expect(designer).not.toContain("QA result: null");
    expect(designer).toContain(`Security result: ${JSON.stringify(secClean)}.`);
    expect(logs).toContain("The run is BLOCKED: QA did not report.");
  });

  it("NS-V3 a security pass that throws: BLOCKED by name, and the designer is told that the review is missing", async () => {
    const { outcome, result, calls } = await runWorkflow("ork-verify", args, agentOf({ "security pass": boom }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the security pass did not report"] });
    expect(result).toMatchObject({ qa: qaPass, security: null });
    const designer = callOf(calls, "designer verdict")!.prompt;
    expect(designer).toContain("Security result: missing. The security pass did not report, so this build has no security review: do not read that as a pass.");
    expect(designer).not.toContain("Security result: null");
  });

  it("NS-V4 a designer that gives no answer: BLOCKED by name, next to a dead QA", async () => {
    const { outcome, result } = await runWorkflow("ork-verify", args, agentOf({ "QA verify": boom, "designer verdict": none }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["QA did not report", "the designer verdict did not report"] });
    expect(result).toMatchObject({ qa: null, designer: null, escapes: null });
  });

  it("NS-V5 a shorter list is never read by position: with QA dropped, the security result is not taken as the QA result", async () => {
    const { outcome, result, calls } = await runWorkflow("ork-verify", args, agentOf({ "QA verify": boom }), compacting);
    expect(outcome.state).toBe("BLOCKED");
    expect(outcome.dead).toEqual(["QA did not report", "the security pass did not report"]);
    expect(result).toMatchObject({ qa: null, security: null });
    expect(callOf(calls, "designer verdict")!.prompt).not.toContain(JSON.stringify(secClean));
  });
});

describe("ork-design: a dead researcher, fixer, judge or scribe is BLOCKED by name", () => {
  const drafts = { drafts: ["d/0032-a.md", "d/0033-b.md"], changeNotes: ["d/change-0002.md"], openQuestions: "d/../open-questions.md", pendingResearch: [], report: "/tmp/orkus/designer.md" };
  const highFinding = { draft: "d/0032-a.md", severity: "HIGH", problem: "a conflict with ADR 0009", ownerDecision: false };
  /** The first judge finds one HIGH finding, so one fix round and one re-check run */
  const agentOf = (change: Record<string, Agent> = {}): Agent => {
    let judged = 0;
    return (call) => {
      const label = labelOf(call);
      const own = Object.keys(change).find((start) => label.startsWith(start));
      if (own) return change[own](call);
      if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
      if (label.startsWith("designer drafts")) return drafts;
      if (label.startsWith("judge")) return (judged += 1) === 1 ? { verdict: "NEEDS FIXES", findings: [highFinding], report: "/tmp/orkus/judge.md" } : { verdict: "APPROVED", findings: [], report: "/tmp/orkus/judge-2.md" };
      if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true, report: "/tmp/orkus/scribe.md" };
      return { summary: "fixed", report: "/tmp/orkus/fix.md" };
    };
  };

  it("NS-D1 a healthy run is COMPLETE with no dead step and no missing research", async () => {
    const { outcome, result } = await runWorkflow("ork-design", {}, agentOf());
    expect(outcome).toEqual({ state: "COMPLETE", dead: [] });
    expect(result).toMatchObject({ missingResearch: [], finalVerdict: "APPROVED" });
  });

  it("NS-D2 a researcher that throws: its topic is named in the outcome, in the result and in the brief of the designer, and no other map takes its place", async () => {
    const healthy = await runWorkflow("ork-design", {}, agentOf());
    const research = healthy.calls.filter((call) => labelOf(call).startsWith("research"));
    expect(research.length).toBeGreaterThan(1);
    const deadLabel = labelOf(research[0]);
    const key = deadLabel.slice("research ".length);
    const { outcome, result, calls, logs } = await runWorkflow("ork-design", {}, agentOf({ [deadLabel]: boom }));
    expect(outcome.state).toBe("BLOCKED");
    expect(outcome.dead).toEqual([`research ${key} did not report`]);
    expect(result.missingResearch).toEqual([key]);
    const designer = callOf(calls, "designer drafts")!.prompt;
    expect(designer).toContain(`these research maps did not come back, so their files are missing or old: ${key};`);
    expect(designer).not.toContain(`/r/${deadLabel}.md`);
    for (const call of research.slice(1)) expect(designer).toContain(`/r/${labelOf(call)}.md`);
    expect(logs).toContain(`no research map came back for ${key}`);
  });

  it("NS-D3 a designer fixer that throws: the outcome names its round and drafts, and the re-check is told which drafts had no fixer report", async () => {
    const { outcome, calls, logs } = await runWorkflow("ork-design", {}, agentOf({ "designer fix r1": boom }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["designer fix round 1 for 0032-a.md did not report"] });
    expect(callOf(calls, "judge re-check")!.prompt).toContain("The fixer of these drafts did not report, so check every earlier HIGH and MEDIUM finding of these drafts again: d/0032-a.md.");
    expect(logs).toContain("the designer fixer of round 1 for d/0032-a.md did not report");
  });

  it("NS-D4 a healthy fix round tells the re-check nothing about a dead fixer", async () => {
    const { calls } = await runWorkflow("ork-design", {}, agentOf());
    expect(callOf(calls, "judge re-check")!.prompt).not.toContain("did not report");
  });

  it("NS-D5 a judge that gives no answer: JUDGE FAILED and BLOCKED by name, never APPROVED", async () => {
    const { outcome, result } = await runWorkflow("ork-design", {}, agentOf({ judge: none }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the judge did not report"] });
    expect(result.finalVerdict).toBe("JUDGE FAILED");
  });

  it("NS-D6 a scribe that gives no answer: BLOCKED by name", async () => {
    const { outcome, result } = await runWorkflow("ork-design", {}, agentOf({ scribe: none }));
    expect(outcome).toEqual({ state: "BLOCKED", dead: ["the scribe did not report"] });
    expect(result.scribe).toBeNull();
  });

  it("NS-D7 a shorter list is never read by position: with one map dropped, every research counts as missing and no file is paired with the wrong topic", async () => {
    const healthy = await runWorkflow("ork-design", {}, agentOf());
    const research = healthy.calls.filter((call) => labelOf(call).startsWith("research")).map(labelOf);
    const { result, calls } = await runWorkflow("ork-design", {}, agentOf({ [research[0]]: boom }), compacting);
    expect(result).toMatchObject({ error: "research failed", drafts: [] });
    expect(callOf(calls, "designer drafts")).toBeUndefined();
  });
});
