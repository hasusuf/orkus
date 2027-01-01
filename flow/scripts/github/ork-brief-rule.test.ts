import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listHash } from "./diff-paths.mjs";

/**
 * The brief rule of Ork: a reviewer brief states facts, paths and the question, and it never carries the
 * author's hypothesis or conclusion. The rule is in .claude/workflows/README.md and in .claude/agents/ork-judge.md. Each
 * workflow runs here with a fake agent whose authors (the engineers, the designer and its fixers) answer with marked free
 * text, and no brief of a reviewer (agent type ork-judge or ork-security) may hold a mark. The fake parallel runs every thunk at once and
 * gives null for a thunk that throws, like the runtime does.
 */

const root = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);
const load = (name: string) => withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", read(`.claude/workflows/${name}.js`).replace(/^export const meta/m, "const meta")));

type Call = { prompt: string; options: Record<string, unknown> };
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
async function runWorkflow(name: string, args: Record<string, unknown>, answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const agent = async (prompt: string, options: Record<string, unknown>) => {
    const call = { prompt, options };
    calls.push(call);
    return answer(call);
  };
  const result = await load(name)(args, agent, parallel, () => {}, () => {});
  return { result, calls };
}
const labelOf = (call: Call) => String(call.options.label);
// A reviewer is a judge or the security reviewer: both get facts, paths and the question only
const reviewersOf = (calls: Call[]) => calls.filter((call) => call.options.agentType === "ork-judge" || call.options.agentType === "ork-security");
// The mark of every free text that an author writes
const MARK = "AUTHOR-TEXT";

const RULE = "A reviewer brief states facts, paths and the question. It never carries the author's hypothesis or conclusion.";

describe("the brief rule", () => {
  it("BR-1 the README of the workflows and the agent file of the judge hold the rule, word for word", () => {
    expect(read(".claude/workflows/README.md")).toContain(RULE);
    expect(read(".claude/agents/ork-judge.md")).toContain(RULE);
  });

  const HEAD0 = "1234567890abcdef".repeat(2) + "12345678"; // built at run time, so that no literal looks like a secret
  const buildArgs = { slice: "M1-S1 schema", spec: "spec.md", testPlan: "plan.md", base: "origin/milestone/shop-m1", branch: "slice/12-m1-s1-schema", risk: "high", issue: 12 };
  const fixArgs = { ...buildArgs, fix: { worktree: "/work/project/.claude/worktrees/wf_ab12-1", findingsFile: "/private/tmp/scratch/findings.json", judgedHead: "9c5f2d2" } };
  const FILES = ["app/api/invoices/route.ts", "components/manage/invoice-table.tsx", "lib/auth/rbac.ts", "lib/billing/charge.ts"];
  const planFiles = ["lib/x.ts"];
  /** A build or fix run with one gate fix round, so the judge (or the lane judges, or the re-check) and the gate fix check all run */
  const buildAgent = (fixMode: boolean) => {
    let gateRuns = 0;
    const range = `${fixMode ? "9c5f2d2" : buildArgs.base}...HEAD`;
    const gate9 = { number: 9, result: "PASS", note: `ork-scope: PASS, range ${range}, 7 rules checked, 3 files`, scopeLine: JSON.stringify({ range, pass: true, failures: [], warnings: [], planCount: fixMode ? null : 1, planHash: fixMode ? null : listHash(planFiles) }) };
    return (call: Call) => {
      const label = labelOf(call);
      if (label.startsWith("plan ")) return { packages: [{ id: "P1", title: "the slice", kind: "logic", critical: true, files: planFiles, read: ["spec section 3"], brief: "Build it." }], sharedNotes: `${MARK} planner notes`, report: "/tmp/orkus/plan.md" };
      if (label.startsWith("build ")) return { worktree: "/work/tree", branch: buildArgs.branch, notes: `${MARK} notes`, openRisks: [`${MARK} risk`], gateResults: `${MARK} gates`, testsAdded: [`${MARK} test`], report: `/tmp/orkus/${MARK}-build.md` };
      if (label.startsWith("judge fix")) return { worktree: fixArgs.fix.worktree, branch: buildArgs.branch, findingsDone: [{ id: "F1", action: `${MARK} action` }], openRisks: [`${MARK} risk`], gateResults: `${MARK} gates`, report: `/tmp/orkus/${MARK}-judge-fix.md` };
      if (label.startsWith("fix round")) return { summary: `${MARK} summary`, gateResults: `${MARK} gates`, report: `/tmp/orkus/${MARK}-fix-round.md` };
      if (label === "risk paths") return { output: JSON.stringify({ range, count: FILES.length, hash: listHash(FILES), files: FILES, head: HEAD0 }), report: "/tmp/orkus/risk-paths.md" };
      if (label === "pre-work check") return { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "/tmp/orkus/pre-work-check.md" };
      if (label === "issue labels") return { output: JSON.stringify({ labels: [], number: 12 }), report: "/tmp/orkus/issue-labels.md" };
      if (label === "orphan check") return { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };
      if (label.startsWith("gates round")) return { allPass: (gateRuns += 1) > 1, head: HEAD0, treeStatus: "", gates: [{ number: 4, result: gateRuns > 1 ? "PASS" : "FAIL", tail: "lint failed" }, gate9], report: "/tmp/orkus/gates.md" };
      if (label.startsWith("lane split")) {
        return { lanes: [{ name: "payments", question: "Can a caller charge twice?", files: FILES.slice(0, 2), specSections: ["section 3"] }, { name: "roles", question: "Can a role read more than it may?", files: FILES.slice(2), specSections: ["section 4"] }], report: "/tmp/orkus/lane-split.md" };
      }
      return { verdict: "APPROVED", findings: [], report: "/tmp/orkus/judge.md" };
    };
  };

  it("BR-2 ork-build, build run with lanes: the splitter, the lane judges and the gate fix check get no text of an engineer", async () => {
    const { calls, result } = await runWorkflow("ork-build", buildArgs, buildAgent(false));
    expect(result.rounds).toBe(1);
    const reviewers = reviewersOf(calls).map(labelOf);
    expect(reviewers).toEqual(["judge lane 1 M1-S1 schema", "judge lane 2 M1-S1 schema", "security M1-S1 schema", "gate fix check M1-S1 schema"]);
    for (const call of [...reviewersOf(calls), calls.find((one) => labelOf(one).startsWith("lane split"))!]) expect(call.prompt, labelOf(call)).not.toContain(MARK);
    // The marks do reach an engineer brief and the result, so this test would see a leak into a reviewer brief
    expect(calls.filter((call) => call.prompt.includes(MARK)).map((call) => call.options.agentType)).toEqual(["ork-engineer"]);
    expect(JSON.stringify(result)).toContain(MARK);
  });

  it("BR-3 ork-build, build run with the single judge: the judge and the gate fix check get no text of an engineer", async () => {
    const { calls } = await runWorkflow("ork-build", { ...buildArgs, lanes: false }, buildAgent(false));
    expect(reviewersOf(calls).map(labelOf)).toEqual(["judge M1-S1 schema", "security M1-S1 schema", "gate fix check M1-S1 schema"]);
    for (const call of reviewersOf(calls)) expect(call.prompt, labelOf(call)).not.toContain(MARK);
  });

  it("BR-4 ork-build, fix run: the re-check and the gate fix check get the triage file of the orchestrator, and no text of the fix engineer", async () => {
    const { calls } = await runWorkflow("ork-build", fixArgs, buildAgent(true));
    expect(reviewersOf(calls).map(labelOf)).toEqual(["re-check M1-S1 schema", "security re-check M1-S1 schema", "gate fix check M1-S1 schema"]);
    for (const call of reviewersOf(calls)) expect(call.prompt, labelOf(call)).not.toContain(MARK);
    expect(reviewersOf(calls)[0].prompt).toContain("The findings and the orchestrator's triage are in /private/tmp/scratch/findings.json.");
  });

  it("BR-5 ork-design: the judge and its re-check get the paths of the drafts and the earlier findings, and no summary of the designer or of a fixer", async () => {
    let judged = 0;
    const { calls } = await runWorkflow("ork-design", {}, (call) => {
      const label = labelOf(call);
      if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: `${MARK} research` };
      if (label.startsWith("designer drafts")) return { drafts: ["d/0032-a.md"], changeNotes: ["d/change-0002.md"], openQuestions: "d/open-questions.md", pendingResearch: [], report: `/tmp/orkus/${MARK}-designer.md` };
      if (label.startsWith("judge")) return (judged += 1) === 1 ? { verdict: "NEEDS FIXES", findings: [{ draft: "d/0032-a.md", severity: "HIGH", problem: "a conflict with ADR 0009", ownerDecision: false }], report: "/tmp/orkus/judge.md" } : { verdict: "APPROVED", findings: [], report: "/tmp/orkus/judge-2.md" };
      if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true, report: "/tmp/orkus/scribe.md" };
      return { summary: `${MARK} fixed it`, files: ["d/0032-a.md"], report: `/tmp/orkus/${MARK}-fix.md` };
    });
    expect(reviewersOf(calls).map(labelOf)).toEqual(["judge all drafts", "judge re-check"]);
    for (const call of reviewersOf(calls)) expect(call.prompt, labelOf(call)).not.toContain(MARK);
  });

  it("BR-6 ork-verify: the security pass gets the build, the spec and its check list, and no result of another step", async () => {
    const { calls } = await runWorkflow("ork-verify", { buildSha: "c712101", spec: "spec.md", testPlan: "plan.md" }, (call) => {
      const label = labelOf(call);
      if (label === "QA verify") return { verdict: "PASS", passed: 1, failed: 0, failures: [], report: `/tmp/orkus/${MARK}-qa.md` };
      if (label === "designer verdict") return { verdict: "APPROVED", items: [], report: "/tmp/orkus/designer.md" };
      if (label === "orphan check") return { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };
      return { verdict: "APPROVED", findings: [], escapes: [], report: "/tmp/orkus/x.md" };
    });
    expect(reviewersOf(calls).map(labelOf)).toEqual(["security pass"]);
    expect(reviewersOf(calls)[0].prompt).not.toContain(MARK);
  });
});
