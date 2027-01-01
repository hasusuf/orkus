import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listHash } from "./diff-paths.mjs";
import { findingLines } from "./triage-severities.mjs";

// Every run gets the arg main, the main tree of the project, unless the test gives its own
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);

/**
 * The light fix path of .claude/workflows/ork-build.js. Same harness as ork-build-args.test.ts: the workflow
 * is built as an async function and run with a fake agent that records every call.
 */

const source = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8").replace(/^export const meta/m, "const meta");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
const workflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", source));

type Call = { prompt: string; options: Record<string, unknown> };
type GateRow = { number: number; result: string; note?: string; tail?: string; scopeLine?: string; scopeResult?: string };
type Gate = { allPass: boolean; head?: string; treeStatus?: string; gates: GateRow[]; report?: string };
type Answer = Record<string, unknown> | null;

const MAIN = "/work/project";
const HEAD0 = "1234567890abcdef".repeat(3).slice(0, 40);
const JUDGED = "9c5f2d2";
const baseArgs = { slice: "M1-S1 schema", spec: "spec.md", testPlan: "plan.md" };
const githubArgs = { base: "origin/milestone/shop-m1", branch: "slice/12-m1-s1-schema", issue: 12 };
const fixOf = (change: Record<string, unknown> = {}) => ({
  worktree: `${MAIN}/.claude/worktrees/wf_ab12-1`,
  findingsFile: "/private/tmp/scratch/m1-s1-findings.json",
  judgedHead: JUDGED,
  ...change,
});
const fixArgs = { ...githubArgs, fix: fixOf() };
const lightArgs = { ...githubArgs, fix: fixOf({ light: true }) };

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

/** The nine gates, all PASS, with the given changes by number */
function gatesOf(change: Record<number, Partial<GateRow>> = {}, allPass = true): Gate {
  return { allPass, head: HEAD0, treeStatus: "", gates: [1, 2, 3, 4, 5, 6, 7, 8].map((number) => ({ number, result: "PASS", ...change[number] })) };
}
const pass = gatesOf();
const fail: Gate = { allPass: false, head: HEAD0, treeStatus: "", gates: [{ number: 4, result: "FAIL" }] };

const SHA256 = "a".repeat(64);
/** The raw line of triage-severities.mjs for the fix list, as the Haiku node returns it. change replaces fields of the line. */
const rawTriage = (ids: [string, string][], change: Record<string, unknown> = {}) => {
  const findings = ids.map(([id, severity]) => ({ id, severity }));
  return { output: JSON.stringify({ file: "/private/tmp/scratch/m1-s1-findings.json", sha256: SHA256, count: findings.length, hash: listHash(findingLines(findings)), findings, ...change }), report: "/tmp/orkus/triage.md" };
};
const allLow = rawTriage([["F1", "LOW"], ["F2", "LOW"]]);

function diffPathsLine(range: string, files: string[], head: string | null = HEAD0) {
  return JSON.stringify({ range, ...(head === null ? {} : { head }), count: files.length, hash: listHash(files), files });
}
function scopeJsonLine(range: string) {
  return JSON.stringify({ range, pass: true, failures: [], warnings: [], planCount: null, planHash: null });
}

type RunOptions = {
  gates?: Gate[];
  /** The answer of the triage node: an object, or null for a failed agent */
  triage?: Answer;
  /** The files since the judged head (the light paths node): a list, or an answer object, or null */
  lightFiles?: string[] | Answer;
  /** The head that the light paths line names (null: the line has none) */
  lightHead?: string | null;
  /** The labels of the issue (the label node) */
  labels?: string[];
  /** The files of the normal risk paths node (base...HEAD) */
  riskFiles?: string[];
  /** The whole answer of the normal risk paths node, or null for a failed agent */
  riskAnswer?: Answer;
  /** Files that a later light paths node (after a gate fix round) answers, in order */
  laterFiles?: string[][];
  judge?: Answer;
  judgeFix?: Record<string, unknown> | null;
  recheck?: Answer;
};

async function run(args: Record<string, unknown>, options: RunOptions = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const gateAnswers = [...(options.gates ?? [pass])];
  const later = [...(options.laterFiles ?? [])];
  const withGate9 = (answer: Gate): Gate => {
    if (!answer || !Array.isArray(answer.gates) || answer.gates.some((g) => g.number === 9)) return answer;
    const range = `${(args.fix as { judgedHead: string } | undefined)?.judgedHead ?? args.base ?? "origin/main"}...HEAD`;
    return { ...answer, gates: [...answer.gates, { number: 9, result: "PASS", note: `ork-scope: PASS, range ${range}, 7 rules checked, 3 files`, scopeLine: scopeJsonLine(range) }] };
  };
  const agent = async (prompt: string, agentOptions: Record<string, unknown>) => {
    calls.push({ prompt, options: agentOptions });
    const label = String(agentOptions.label);
    if (agentOptions.agentType === "ork-engineer" && label.startsWith("plan")) {
      return { packages: [{ id: "P1", title: "the slice", kind: "logic", critical: false, files: ["lib/x.ts"], read: ["spec"], brief: "Build it." }], report: "/tmp/orkus/plan.md" };
    }
    if (agentOptions.agentType === "ork-engineer" && label.startsWith("build")) return { worktree: "/work/tree", branch: String(args.branch), notes: "n", report: "/tmp/orkus/b.md" };
    if (agentOptions.agentType === "ork-engineer" && label.startsWith("judge fix")) {
      if (options.judgeFix === null) return null;
      return options.judgeFix ?? { worktree: "/somewhere/else", branch: String(args.branch), findingsDone: [{ id: "F1", action: "fixed" }], report: "/tmp/orkus/judge-fix.md" };
    }
    if (label === "pre-work check") return { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "/tmp/orkus/pre-work-check.md" };
    if (label === "orphan check") return { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };
    if (label === "issue labels") return { output: JSON.stringify({ labels: (options.labels ?? []).map((name) => ({ name })), number: Number(args.issue) }), report: "/tmp/orkus/issue-labels.md" };
    if (label === "triage severities") return options.triage === undefined ? allLow : options.triage;
    if (label.startsWith("light paths")) {
      const range = `${(args.fix as { judgedHead: string }).judgedHead}..HEAD`;
      const given = label === "light paths" || later.length === 0 ? options.lightFiles : later.shift();
      if (given === null) return null;
      if (given && !Array.isArray(given)) return given;
      return { output: diffPathsLine(range, given ?? ["docs/process/delivery-flow.md"], options.lightHead), report: "/tmp/orkus/light-paths.md" };
    }
    if (label === "risk paths" && options.riskAnswer !== undefined) return options.riskAnswer;
    if (label === "risk paths") return { output: diffPathsLine(`${args.base}...HEAD`, options.riskFiles ?? []), report: "/tmp/orkus/risk-paths.md" };
    if (agentOptions.agentType === "gate-runner") return withGate9(gateAnswers.shift() ?? pass);
    if (agentOptions.agentType === "ork-security") return { verdict: "APPROVED", findings: [], report: "/tmp/orkus/security.md" };
    if (agentOptions.agentType === "ork-judge") {
      const check = label.startsWith("gate fix check");
      const answer = check ? options.recheck : options.judge;
      return answer === undefined ? { verdict: "APPROVED", findings: [], report: "/tmp/orkus/judge.md" } : answer;
    }
    return {};
  };
  const result = await workflow({ ...baseArgs, ...args }, agent, parallel, () => {}, (line: string) => logs.push(line));
  return { result, calls, logs };
}

const labelsOf = (calls: Call[]) => calls.map((call) => String(call.options.label)).filter((name) => name !== "pre-work check");
const callOf = (calls: Call[], start: string) => calls.find((call) => String(call.options.label).startsWith(start))!;
const gateRunsOf = (calls: Call[]) => calls.filter((call) => String(call.options.label).startsWith("gates round"));
const gateOf = (result: Record<string, unknown>, number: number) => (result.gates as Gate).gates.find((g) => g.number === number)!;

/** What a call is, for the golden list: label, type, model, effort, phase, isolation and a hash of the brief */
const fingerprint = (calls: Call[]) =>
  calls.filter((call) => call.options.label !== "pre-work check" && call.options.agentType !== "ork-security").map((call) => [call.options.label, call.options.agentType, call.options.model, call.options.effort, call.options.phase, call.options.isolation ?? null, createHash("sha1").update(call.prompt).digest("hex").slice(0, 12)]);


// The briefs and the call order of a run without fix.light, recorded from the workflow of this version. A change that is meant to
// alter a brief of the normal fix mode or of the build mode must update this list on purpose.
const GOLDEN = {
  fix: [
    ["issue labels","gate-runner","haiku","low","Risk labels",null,"3e158531194e"],
    ["judge fix M1-S1 schema","ork-engineer","sonnet","medium","Build",null,"c44267f70df1"],
    ["risk paths","gate-runner","haiku","low","Risk paths",null,"39a51f25eff5"],
    ["gates round 0","gate-runner","haiku","low","Gates",null,"3f6c0c448012"],
    ["re-check M1-S1 schema","ork-judge","opus","medium","Judge",null,"cf28fb1c0afc"],
    ["fix round 1","ork-engineer","sonnet","medium","Fix loop",null,"2906e94c9208"],
    ["gates round 1","gate-runner","haiku","low","Gates",null,"58331d9a6c69"],
    ["gate fix check M1-S1 schema","ork-judge","sonnet","medium","Gate fix check",null,"8ae5abfe59a7"],
    ["orphan check","gate-runner","haiku","low","Orphan check",null,"a524e5b6744c"],
  ],
  build: [
    ["issue labels","gate-runner","haiku","low","Risk labels",null,"630c57b5adf7"],
    ["plan M1-S1 schema","ork-engineer","opus","high","Plan",null,"a92f85ad82c4"],
    ["build P1 M1-S1 schema","ork-engineer","sonnet","high","Build","worktree","ca62207bd42e"],
    ["risk paths","gate-runner","haiku","low","Risk paths",null,"b5e442664954"],
    ["gates round 0","gate-runner","haiku","low","Gates",null,"c1033a84bc31"],
    ["judge M1-S1 schema","ork-judge","opus","medium","Judge",null,"d495cf6a974d"],
    ["fix round 1","ork-engineer","sonnet","medium","Fix loop",null,"f672f99b23dc"],
    ["gates round 1","gate-runner","haiku","low","Gates",null,"7bb801664483"],
    ["gate fix check M1-S1 schema","ork-judge","sonnet","medium","Gate fix check",null,"b9af603290e5"],
    ["orphan check","gate-runner","haiku","low","Orphan check",null,"3b258b2afd6f"],
  ],
};

const DOCS_ONLY = ["docs/process/delivery-flow.md", "e2e/ledger.spec.ts"];
const APP_DIFF = ["components/manage/x.tsx", "docs/process/delivery-flow.md"];
const LOCK_DIFF = ["package-lock.json"];
const errorOf = async (args: Record<string, unknown>) => {
  const { result, calls } = await run(args);
  return { error: String(result.error), calls, result };
};

describe("fix.light: the arg check", () => {
  for (const [name, light] of [["a text", "yes"], ["a number", 1], ["null", null], ["the text true", "true"]] as [string, unknown][]) {
    it(`LT-A1 fix.light as ${name} is refused and runs no agent`, async () => {
      const { error, calls, result } = await errorOf({ ...githubArgs, fix: fixOf({ light }) });
      expect(error).toContain("fix.light must be true or false");
      expect(result).toMatchObject({ worktree: null, branch: null, rounds: 0 });
      expect(calls).toHaveLength(0);
    });
  }

  for (const light of [true, false, undefined]) {
    it(`LT-A2 fix.light ${String(light)} passes the arg check`, async () => {
      const { result } = await run({ ...githubArgs, fix: fixOf({ light }) });
      expect(result.error).toBeUndefined();
      expect(result.mode).toBe("fix");
    });
  }

  it("LT-A3 light is valid only as fix.light: a top level light, with or without fix, is refused and runs no agent", async () => {
    for (const args of [{ ...githubArgs, light: true }, { ...fixArgs, light: true }, { issue: 12, light: true }]) {
      const { error, calls } = await errorOf(args);
      expect(error).toContain("args light is not an arg");
      expect(error).toContain("fix.light");
      expect(calls).toHaveLength(0);
    }
  });

  it("LT-A4 a build run (no fix) is not changed by the light arg check", async () => {
    const { result } = await run(githubArgs);
    expect(result.error).toBeUndefined();
    expect(result.mode).toBeUndefined();
    expect(result).not.toHaveProperty("fixPath");
  });
});


const SKIP_ALL = { 1: { result: "SKIPPED" }, 6: { result: "SKIPPED" }, 7: { result: "SKIPPED" } };

describe("fix.light: the decision before the engineer", () => {
  it("LT-B1 every finding LOW: the triage read runs the script of the main tree, and the engineer is Sonnet with medium effort and the light line", async () => {
    const { calls, result } = await run(lightArgs, { triage: rawTriage([["F1", "LOW"], ["F2", " low "]]) });
    const triage = callOf(calls, "triage severities");
    expect(triage.options).toMatchObject({ agentType: "gate-runner", model: "haiku", effort: "low", phase: "Light fix round" });
    expect(triage.prompt).toContain(`unset NODE_OPTIONS; node ${MAIN}/scripts/github/triage-severities.mjs /private/tmp/scratch/m1-s1-findings.json`);
    expect(triage.prompt).toContain("as the one string field output");
    const engineer = callOf(calls, "judge fix");
    expect(engineer.options).toMatchObject({ agentType: "ork-engineer", model: "sonnet", effort: "medium" });
    expect(engineer.prompt).toContain("Light round: this is a light round for LOW findings.");
    expect(engineer.prompt).toContain("do not let the round grow");
    expect(result).toMatchObject({ mode: "fix", fixPath: "light", lightRefused: null });
    expect(labelsOf(calls).slice(0, 5)).toEqual(["issue labels", "triage severities", "judge fix M1-S1 schema", "light paths", "risk paths"]);
  });

  it("LT-B2 the light engineer brief is the brief of today plus the one light line", async () => {
    const light = callOf((await run(lightArgs)).calls, "judge fix").prompt;
    const normal = callOf((await run(fixArgs)).calls, "judge fix").prompt;
    const line = "Light round: this is a light round for LOW findings. Fix only the findings of the \"fix\" list, each with the smallest change that fixes it at its cause, and do not let the round grow: no refactor, no new feature and no change in a file that no finding needs.\n";
    expect(light.replace(line, "")).toBe(normal);
    expect(light).not.toBe(normal);
  });

  it("LT-B3 one MEDIUM finding refuses the light path before the engineer: the full path runs, with the reason", async () => {
    const { calls, result } = await run(lightArgs, { triage: rawTriage([["F1", "LOW"], ["F2", "MEDIUM"]]) });
    expect(result).toMatchObject({ mode: "fix", fixPath: "full", engineerPath: "full", recheckPath: "full" });
    expect(String(result.lightRefused)).toContain("F2");
    expect(String(result.lightRefused)).toContain("MEDIUM");
    expect(String(result.lightRefused)).toContain("not LOW");
    const engineer = callOf(calls, "judge fix");
    expect(engineer.prompt).not.toContain("Light round");
    expect(engineer.options).toMatchObject({ model: "sonnet", effort: "medium" });
    expect(labelsOf(calls)).not.toContain("light paths");
    expect(labelsOf(calls)).toContain("risk paths");
    expect(callOf(calls, "re-check").options).toMatchObject({ agentType: "ork-judge", model: "opus", effort: "medium" });
    expect(gateRunsOf(calls)[0].prompt).not.toContain("LIGHT fix round");
  });

  const unreadable: [string, Answer, string][] = [
    ["a failed agent", null, "could not be read"],
    ["an empty answer", { output: "", report: "r" }, "could not be read"],
    ["an error line of the script", { output: '{"error":"the file is not JSON"}', report: "r" }, "the file is not JSON"],
    ["a line that is cut", { output: '{"file":"x","count":2,"findings":[{"id":"F1"', report: "r" }, "did not parse"],
    ["a line that is not an object", { output: "[1]", report: "r" }, "is not an object"],
    ["no list", rawTriage([["F1", "LOW"]], { findings: undefined }), "no list of severities"],
    ["an empty list", rawTriage([]), "empty"],
    ["a count that does not match the list", rawTriage([["F1", "LOW"]], { count: 3 }), "the count is 3"],
    ["a hash that does not match the list (a severity changed by hand)", rawTriage([["F1", "LOW"]], { findings: [{ id: "F1", severity: "LOW " }] }), "hash of the severities"],
    ["a list that lost an entry", rawTriage([["F1", "LOW"], ["F2", "MEDIUM"]], { count: 1, findings: [{ id: "F1", severity: "LOW" }] }), "hash of the severities"],
    ["another file", rawTriage([["F1", "LOW"]], { file: "/tmp/other.json" }), "another file"],
    ["no sha256", rawTriage([["F1", "LOW"]], { sha256: undefined }), "no sha256"],
    ["a short sha256", rawTriage([["F1", "LOW"]], { sha256: "abc" }), "no sha256"],
    ["an entry with no severity", rawTriage([["F1", "LOW"]], { findings: [{ id: "F1" }] }), "no id or no severity"],
    ["an entry with no id", rawTriage([["F1", "LOW"]], { findings: [{ id: "", severity: "LOW" }] }), "no id or no severity"],
    ["a severity with more text than LOW", rawTriage([["F1", "LOW (polish)"]]), "not LOW"],
    ["a NIT", rawTriage([["F1", "NIT"]]), "not LOW"],
    ["a HIGH among LOW", rawTriage([["F1", "LOW"], ["F2", "HIGH"]]), "not LOW"],
  ];
  for (const [name, triage, reason] of unreadable) {
    it(`LT-B4 ${name}: the full path, with the reason`, async () => {
      const { calls, result } = await run(lightArgs, { triage });
      expect(result).toMatchObject({ fixPath: "full", engineerPath: "full" });
      expect(String(result.lightRefused)).toContain(reason);
      expect(callOf(calls, "judge fix").prompt).not.toContain("Light round");
      expect(labelsOf(calls)).toContain("risk paths");
    });
  }

  it("LT-B5 a thrown triage read is the full path too", async () => {
    const logs: string[] = [];
    const agent = async (prompt: string, options: Record<string, unknown>) => {
      if (options.label === "triage severities") throw new Error("boom");
      if (options.label === "issue labels") return { output: JSON.stringify({ labels: [], number: 12 }), report: "/tmp/r.md" };
      if (options.label === "pre-work check") return { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "/tmp/orkus/pre-work-check.md" };
      if (options.label === "orphan check") return { stopped: [], left: [], errors: [], report: "/tmp/o.md" };
      if (options.label === "risk paths") return { output: diffPathsLine("origin/milestone/shop-m1...HEAD", []), report: "/tmp/p.md" };
      if (options.agentType === "ork-engineer") return { worktree: "/w", branch: "slice/12-m1-s1-schema", findingsDone: [], report: "/tmp/e.md" };
      if (options.agentType === "ork-judge") return { verdict: "APPROVED", findings: [], report: "/tmp/j.md" };
      return { allPass: true, head: HEAD0, treeStatus: "", gates: [] };
    };
    const result = await workflow({ ...baseArgs, ...lightArgs }, agent, parallel, () => {}, (line: string) => logs.push(line));
    expect(result).toMatchObject({ fixPath: "full" });
    expect(String(result.lightRefused)).toContain("could not be read");
    expect(logs.join("\n")).toContain("The triage read agent threw: boom");
  });

  it("LT-B6 without fix.light, or with fix.light false, no triage node runs and the result says the full path", async () => {
    for (const args of [fixArgs, { ...githubArgs, fix: fixOf({ light: false }) }]) {
      const { calls, result } = await run(args);
      expect(labelsOf(calls)).not.toContain("triage severities");
      expect(result).toMatchObject({ mode: "fix", fixPath: "full", engineerPath: "full", recheckPath: "full", lightRefused: null });
    }
  });
});

describe("fix.light is refused for risk high (M3)", () => {
  it("LT-M3a a run given risk high is refused before the triage read: no triage node, the engineer keeps Opus with high effort, the re-check keeps Opus", async () => {
    const { calls, result } = await run({ ...lightArgs, risk: "high" });
    expect(labelsOf(calls)).not.toContain("triage severities");
    expect(labelsOf(calls)).not.toContain("light paths");
    expect(callOf(calls, "judge fix").options).toMatchObject({ model: "opus", effort: "high" });
    expect(callOf(calls, "judge fix").prompt).not.toContain("Light round");
    expect(callOf(calls, "re-check").options.model).toBe("opus");
    expect(result).toMatchObject({ fixPath: "full", engineerPath: "full", recheckPath: "full" });
    expect(String(result.lightRefused)).toBe("the run has risk high");
  });

  it("LT-M3b a run that carries the label risk:high on its issue is refused too, and the reason names the label", async () => {
    const { calls, result } = await run({ ...lightArgs, risk: "high" }, { labels: ["risk:high"] });
    expect(labelsOf(calls)).not.toContain("triage severities");
    expect(String(result.lightRefused)).toContain("risk:high");
    expect(result).toMatchObject({ fixPath: "full" });
  });

  it("LT-M3c a run with risk normal whose slice touches a critical class (the normal base...HEAD read) is refused after the engineer, though the round itself touched only docs", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY, riskFiles: ["lib/billing/x.ts", "docs/a.md"] });
    expect(result).toMatchObject({ fixPath: "light-then-full", engineerPath: "light", recheckPath: "full" });
    expect(String(result.lightRefused)).toContain("the effective risk of the slice is high");
    expect(String(result.lightRefused)).toContain("money");
    expect(callOf(calls, "re-check").options.model).toBe("opus");
    expect(callOf(calls, "re-check").prompt).not.toContain("LIGHT judge fix round");
    expect(gateRunsOf(calls)[0].prompt).not.toContain("LIGHT fix round");
  });

  it("LT-M3d a failed read of the whole slice paths is an effective risk high too: the full path, with the reason", async () => {
    const { result } = await run(lightArgs, { lightFiles: DOCS_ONLY, riskAnswer: null });
    expect(result).toMatchObject({ fixPath: "light-then-full", engineerPath: "light", recheckPath: "full" });
    expect(String(result.lightRefused)).toContain("the effective risk of the slice is high (the path check failed");
    expect(result.risk).toMatchObject({ effective: "high" });
  });
});

describe("fix.light keeps the normal risk read in every run (M4)", () => {
  it("LT-M4a the light path runs the base...HEAD read after the light read, and risk.paths says what the slice touches", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY, riskFiles: ["docs/x.md"] });
    const labels = labelsOf(calls);
    expect(labels.indexOf("risk paths")).toBeGreaterThan(labels.indexOf("light paths"));
    expect(callOf(calls, "risk paths").prompt).toContain("node scripts/github/diff-paths.mjs origin/milestone/shop-m1...HEAD");
    expect(callOf(calls, "light paths").prompt).toContain("node scripts/github/diff-paths.mjs 9c5f2d2..HEAD");
    expect(result).toMatchObject({ fixPath: "light", risk: { effective: "normal", paths: {} } });
  });

  it("LT-M4b when the slice touches a critical class the result says so, also when the light round is refused", async () => {
    const { result } = await run(lightArgs, { lightFiles: DOCS_ONLY, riskFiles: ["lib/auth/rbac.ts"] });
    expect((result.risk as { paths: Record<string, string[]>; effective: string }).paths).toEqual({ auth: ["lib/auth/rbac.ts"] });
    expect((result.risk as { effective: string }).effective).toBe("high");
  });
});

describe("fix.light: the decision after the engineer, from the paths since the judged commit", () => {
  it("LT-C1 the node reads git diff since the judged commit, and a diff with no critical class keeps the light path", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY });
    const paths = callOf(calls, "light paths");
    expect(paths.options).toMatchObject({ agentType: "gate-runner", model: "haiku", effort: "low", phase: "Light fix round" });
    expect(paths.prompt).toContain("node scripts/github/diff-paths.mjs 9c5f2d2..HEAD");
    expect(paths.prompt).toContain(`in the directory ${MAIN}/.claude/worktrees/wf_ab12-1`);
    expect(result).toMatchObject({ fixPath: "light", engineerPath: "light", recheckPath: "light", lightRefused: null });
    expect(result.risk).toMatchObject({ effective: "normal", paths: {} });
  });

  for (const [name, files, klass] of [
    ["a money path", ["lib/billing/x.ts"], "money"],
    ["an auth path", ["lib/auth/rbac.ts", "docs/x.md"], "auth"],
    ["an email path", ["lib/email/send.ts"], "email"],
    ["a schema path", ["lib/db/schema.ts"], "schema"],
    ["a flow path", [".claude/workflows/ork-build.js"], "flow"],
  ] as [string, string[], string][]) {
    it(`LT-C2 ${name} in the diff refuses the light path: the full path runs from there, with the reason and the risk raised`, async () => {
      const { calls, result, logs } = await run(lightArgs, { lightFiles: files, riskFiles: files });
      expect(result).toMatchObject({ mode: "fix", fixPath: "light-then-full", engineerPath: "light", recheckPath: "full" });
      expect(String(result.lightRefused)).toContain("since 9c5f2d2 touches critical paths");
      expect(String(result.lightRefused)).toContain(klass);
      expect(labelsOf(calls)).toContain("risk paths");
      expect(result.risk).toMatchObject({ effective: "high" });
      expect(gateRunsOf(calls)[0].prompt).not.toContain("LIGHT fix round");
      expect(callOf(calls, "re-check").options).toMatchObject({ model: "opus", effort: "medium" });
      expect(callOf(calls, "re-check").prompt).not.toContain("LIGHT judge fix round");
      expect(logs.join("\n")).toContain("The light path ends");
    });
  }

  const failedChecks: [string, Answer, string][] = [
    ["a failed agent", null, "path check since 9c5f2d2 failed"],
    ["an empty answer", { output: "", report: "r" }, "no line of paths came back"],
    ["a line that is cut", { output: '{"range":"x","count":2,"hash":"h","files":["a"', report: "r" }, "did not parse"],
    ["a wrong hash", { output: JSON.stringify({ range: "x", head: HEAD0, count: 1, hash: "00000000000000", files: ["docs/a.md"] }), report: "r" }, "hash of the paths"],
    ["a wrong count", { output: JSON.stringify({ range: "x", head: HEAD0, count: 3, hash: listHash(["docs/a.md"]), files: ["docs/a.md"] }), report: "r" }, "does not match"],
    ["an error line", { output: '{"error":"unknown revision"}', report: "r" }, "unknown revision"],
    ["a line with no head", { output: diffPathsLine("9c5f2d2..HEAD", ["docs/a.md"], null), report: "r" }, "gave no head commit"],
    ["a head that is no commit", { output: diffPathsLine("9c5f2d2..HEAD", ["docs/a.md"], "not-a-sha"), report: "r" }, "gave no head commit"],
  ];
  for (const [name, answer, reason] of failedChecks) {
    it(`LT-C3 ${name} in the path check: the full path`, async () => {
      const { calls, result } = await run(lightArgs, { lightFiles: answer });
      expect(result).toMatchObject({ fixPath: "light-then-full" });
      expect(String(result.lightRefused)).toContain(reason);
      expect(labelsOf(calls)).toContain("risk paths");
      expect(gateRunsOf(calls)[0].prompt).not.toContain("LIGHT fix round");
    });
  }
});

describe("fix.light: which gates run", () => {
  it("LT-D1 a docs and tests only diff: gates 1, 6 and 7 are SKIPPED with the reason, and the others run", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [gatesOf(SKIP_ALL, false)] });
    const brief = gateRunsOf(calls)[0].prompt;
    expect(brief).toContain("LIGHT fix round");
    expect(brief).toContain("Do NOT run gates 1, 6, 7");
    expect(brief).toContain("Run gates 2, 4, 5, 8 and 9 as always, and gate 3 by impact");
    expect(brief).toContain("node scripts/github/db-tests-by-impact.mjs 9c5f2d2..HEAD");
    expect(brief).toContain("This changes the allPass rule above");
    expect(brief).toContain("exactly one row for each gate");
    for (const n of [1, 6, 7]) expect(gateOf(result, n).result).toBe("SKIPPED");
    expect(gateOf(result, 1).note).toContain("no path changed since 9c5f2d2 is package.json, a lockfile");
    expect(gateOf(result, 6).note).toContain("every path changed since 9c5f2d2 is a known non-build path");
    expect(gateOf(result, 7).note).toContain("known non-build path");
    for (const n of [2, 3, 4, 5, 8, 9]) expect(gateOf(result, n).result).toBe("PASS");
    // The runner said false (it counts a SKIPPED gate as no pass), the code says true: every skip is allowed by the paths
    expect((result.gates as Gate).allPass).toBe(true);
  });

  it("LT-D1b every known non-build path alone allows the skip of gates 6 and 7", async () => {
    for (const file of ["docs/process/x.md", "README.md", "CLAUDE.md", ".claude/data/e2e-diet-verdicts.tsv", ".claude/data/escapes.md", ".github/workflows/x.yml", ".githooks/pre-push", "e2e/a.spec.ts", "specs/x.md", "scripts/github/x.mjs", "lib/foo.test.ts", "lib/foo.db.test.ts", "app/x/page.test.tsx", "server.test.ts", "e2e/y.spec.ts"]) {
      const { calls } = await run(lightArgs, { lightFiles: [file], riskFiles: [] });
      const brief = gateRunsOf(calls)[0].prompt;
      // Some of these are critical (.github, .githooks, scripts/github): the full path then runs every gate
      if (/^(\.github|\.githooks|scripts\/github)\//.test(file)) expect(brief, file).not.toContain("LIGHT");
      else expect(brief, file).toContain("Do NOT run gates 1, 6, 7");
    }
  });

  it("LT-D2 an app code diff with no package change: gates 6 and 7 run, gate 1 is SKIPPED", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: APP_DIFF, gates: [gatesOf({ 1: { result: "SKIPPED" } })] });
    const brief = gateRunsOf(calls)[0].prompt;
    expect(brief).toContain("Do NOT run gate 1: report it as SKIPPED");
    expect(brief).not.toContain("Do NOT run gates");
    expect(gateOf(result, 1).result).toBe("SKIPPED");
    expect(gateOf(result, 6).result).toBe("PASS");
    expect((result.gates as Gate).allPass).toBe(true);
  });

  // H1: a path that is on no list of known non-build paths makes the build gates run. Each build input of the judge's review is a case.
  for (const file of [
    "app/api/x/route.ts", "components/x.tsx", "lib/util.ts", "hooks/use-x.ts", "server-deps/x/y.mjs",
    "tsconfig.build.json", "tsconfig.json", "tailwind.config.ts", "postcss.config.mjs", "instrumentation.ts", "instrumentation-client.ts",
    "sentry.server.config.ts", "sentry.edge.config.ts", "next-env.d.ts", "types/x.d.ts", "public/images/a.png", "scripts/check-client-bundles.mjs",
    "server-deps/package.json", "server-deps/package-lock.json", "components.json", "eslint.config.mjs", "data/x.json", "some/unknown/file.xyz", "pnpm-lock.yaml", "Makefile",
  ]) {
    it(`LT-H1a the file ${file} makes gates 6 and 7 run on the light path`, async () => {
      const { calls } = await run(lightArgs, { lightFiles: [file] });
      const brief = gateRunsOf(calls)[0].prompt;
      expect(brief).toContain("LIGHT fix round");
      expect(brief).not.toContain("Do NOT run gates");
      expect(brief).not.toMatch(/Gate [67]: "/);
    });
  }

  it("LT-H1b one build file among many docs files makes gates 6 and 7 run", async () => {
    const { calls } = await run(lightArgs, { lightFiles: [...DOCS_ONLY, "docs/a.md", "tailwind.config.ts"] });
    expect(gateRunsOf(calls)[0].prompt).not.toMatch(/Gate [67]: "/);
  });

  for (const file of ["package.json", "package-lock.json", "pnpm-lock.yaml", "server-deps/package.json", "server-deps/package-lock.json", "scripts/check-advisories.mjs", "scripts/advisory-exceptions.json"]) {
    it(`LT-H1c the file ${file} makes gate 1 run, and the build gates too`, async () => {
      const { calls, result } = await run(lightArgs, { lightFiles: [file], gates: [gatesOf({ 1: { result: "SKIPPED" } }, true)] });
      const brief = gateRunsOf(calls)[0].prompt;
      expect(brief).toContain("LIGHT fix round");
      expect(brief).not.toContain("Do NOT run");
      // a runner that skipped gate 1 anyway is BLOCKED
      expect(gateOf(result, 1).result).toBe("BLOCKED");
      expect((result.gates as Gate).allPass).toBe(false);
    });
  }

  for (const file of ["middleware.ts", "Dockerfile", "garden.yaml"]) {
    it(`LT-D2c the file ${file} is a critical path: the full path runs, with every gate`, async () => {
      const { calls, result } = await run(lightArgs, { lightFiles: [file], riskFiles: [file] });
      expect(result).toMatchObject({ fixPath: "light-then-full" });
      expect(gateRunsOf(calls)[0].prompt).not.toContain("LIGHT fix round");
    });
  }

  it("LT-D3 a lockfile diff: gates 1, 6 and 7 all run", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [gatesOf()] });
    const brief = gateRunsOf(calls)[0].prompt;
    expect(brief).toContain("LIGHT fix round");
    expect(brief).not.toContain("Do NOT run");
    for (const n of [1, 6, 7]) expect(gateOf(result, n).result).toBe("PASS");
    expect((result.gates as Gate).allPass).toBe(true);
  });

  it("LT-D4 gate 3 runs by impact since the judged commit as in every fix round, and a SKIPPED gate 3 is still no pass", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [gatesOf({ ...SKIP_ALL, 3: { result: "SKIPPED", note: "no db test is affected by the changes since 9c5f2d2" } }, false)] });
    expect(gateRunsOf(calls)[0].prompt).toContain('Report it as SKIPPED, with the note "no db test is affected by the changes since 9c5f2d2".');
    expect((result.gates as Gate).allPass).toBe(false);
    expect(gateOf(result, 3).result).toBe("SKIPPED");
    expect(result.rounds).toBe(0);
  });

  it("LT-D5 a runner that did not report an allowed gate gets a SKIPPED row with the reason, and allPass is true", async () => {
    const answer: Gate = { allPass: false, head: HEAD0, treeStatus: "", gates: [2, 3, 4, 5, 8].map((number) => ({ number, result: "PASS" })) };
    const { result } = await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [answer] });
    for (const n of [1, 6, 7]) expect(gateOf(result, n)).toMatchObject({ result: "SKIPPED" });
    expect(gateOf(result, 6).note).toContain("light round");
    expect((result.gates as Gate).allPass).toBe(true);
  });

  it("LT-D6 a skip that the paths do not allow is not a pass: gate 6 SKIPPED on an app diff is BLOCKED and allPass is false", async () => {
    const { result, calls } = await run(lightArgs, { lightFiles: APP_DIFF, gates: [gatesOf(SKIP_ALL, true)] });
    expect(gateOf(result, 6).result).toBe("BLOCKED");
    expect(gateOf(result, 6).note).toContain("the changed paths need it");
    expect(gateOf(result, 7).result).toBe("BLOCKED");
    expect(gateOf(result, 1).result).toBe("SKIPPED");
    expect((result.gates as Gate).allPass).toBe(false);
    expect(calls.some((call) => String(call.options.label).startsWith("fix round"))).toBe(false);
  });

  it("LT-D6b gate 7 SKIPPED after a gate 6 FAIL stays SKIPPED", async () => {
    const six = await run(lightArgs, { lightFiles: APP_DIFF, gates: Array(4).fill(gatesOf({ 1: { result: "SKIPPED" }, 6: { result: "FAIL" }, 7: { result: "SKIPPED" } }, false)) });
    expect(gateOf(six.result, 7).result).toBe("SKIPPED");
    expect(gateOf(six.result, 6).result).toBe("FAIL");
    expect(six.result.rounds).toBe(3);
  });

  it("LT-D7 allPass is the code's: a FAIL makes it false whatever the runner says, and an all PASS makes it true whatever the runner says", async () => {
    const first = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [gatesOf({ 4: { result: "FAIL" } }, true), gatesOf()] });
    expect(first.result.rounds).toBe(1);
    const modest = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [gatesOf({}, false)] });
    expect((modest.result.gates as Gate).allPass).toBe(true);
  });

  it("LT-D8 gate 9 BLOCKED keeps allPass false on the light path too", async () => {
    const blocked = gatesOf();
    blocked.gates.push({ number: 9, result: "PASS", note: "no line", scopeLine: "" });
    const { result } = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [blocked] });
    expect(gateOf(result, 9).result).toBe("BLOCKED");
    expect((result.gates as Gate).allPass).toBe(false);
  });

  it("LT-D9 a full round (no light) keeps the gate runner's own allPass and no light text", async () => {
    const { calls, result } = await run(fixArgs, { gates: [gatesOf({ 1: { result: "SKIPPED" } }, false)] });
    expect(gateRunsOf(calls)[0].prompt).not.toContain("LIGHT");
    expect((result.gates as Gate).allPass).toBe(false);
  });
});

describe("fix.light: allPass refuses what is not clean (M1)", () => {
  const rowsOf = (result: Record<string, unknown>, n: number) => (result.gates as Gate).gates.filter((g) => g.number === n);

  it("LT-M1a a duplicate row, PASS then FAIL: the FAIL stays, allPass is false and the fix loop starts", async () => {
    const dup = gatesOf({}, true);
    dup.gates.push({ number: 4, result: "FAIL", note: "again" });
    const { result } = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [dup, gatesOf()] });
    expect(result.rounds).toBe(1);
    const stuck = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: Array(4).fill(dup) });
    expect(rowsOf(stuck.result, 4)).toHaveLength(1);
    expect(rowsOf(stuck.result, 4)[0]).toMatchObject({ result: "FAIL" });
    expect(rowsOf(stuck.result, 4)[0].note).toContain("2 rows for gate 4");
    expect((stuck.result.gates as Gate).allPass).toBe(false);
  });

  it("LT-M1b two PASS rows for one gate are BLOCKED, and allPass is false", async () => {
    const dup = gatesOf({}, true);
    dup.gates.push({ number: 5, result: "PASS" });
    const { result, calls } = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [dup] });
    expect(rowsOf(result, 5)).toHaveLength(1);
    expect(rowsOf(result, 5)[0].result).toBe("BLOCKED");
    expect((result.gates as Gate).allPass).toBe(false);
    expect(calls.some((call) => String(call.options.label).startsWith("fix round"))).toBe(false);
  });

  it("LT-M1c a needed gate with no row is BLOCKED", async () => {
    const answer = gatesOf({}, true);
    answer.gates = answer.gates.filter((g) => g.number !== 5);
    const { result } = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [answer] });
    expect(rowsOf(result, 5)[0]).toMatchObject({ result: "BLOCKED" });
    expect(rowsOf(result, 5)[0].note).toContain("no result for gate 5");
    expect((result.gates as Gate).allPass).toBe(false);
  });

  it("LT-M1d a gate number as text counts as no result: the row stays, the needed gate is BLOCKED and allPass is false", async () => {
    const answer = gatesOf({}, true);
    answer.gates = answer.gates.map((g) => (g.number === 4 ? ({ ...g, number: "4" } as never) : g));
    const { result } = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [answer] });
    expect(rowsOf(result, 4)[0]).toMatchObject({ result: "BLOCKED" });
    expect((result.gates as Gate).gates.some((g) => (g.number as unknown) === "4")).toBe(true);
    expect((result.gates as Gate).allPass).toBe(false);
    // a number out of range is no result either
    const odd = gatesOf({}, true);
    odd.gates.push({ number: 12, result: "PASS" });
    expect(((await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [odd] })).result.gates as Gate).allPass).toBe(false);
  });

  it("LT-M1e a row with a result that is neither PASS nor an allowed SKIPPED keeps allPass false: BLOCKED, an unknown word", async () => {
    for (const word of ["BLOCKED", "pass", "OK", "", "SKIPPED"]) {
      const answer = gatesOf({ 4: { result: word } }, true);
      const { result } = await run(lightArgs, { lightFiles: LOCK_DIFF, gates: [answer] });
      expect((result.gates as Gate).allPass, word).toBe(false);
    }
  });
});

describe("fix.light: the gates ran on the commit of the path read, on a clean tree (L1 and N2)", () => {
  const OTHER = "fedcba9876543210".repeat(3).slice(0, 40);

  it("LT-L1a another head: the light skips are not trusted, and the gates run once more in full, so gates 1, 6 and 7 get a real result", async () => {
    const { result, logs, calls } = await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [{ ...gatesOf(SKIP_ALL, true), head: OTHER }, gatesOf()] });
    const runs = gateRunsOf(calls);
    expect(runs).toHaveLength(2);
    expect(runs[0].prompt).toContain("LIGHT fix round");
    expect(String(runs[1].options.label)).toBe("gates round 0 full");
    expect(runs[1].prompt).not.toContain("LIGHT fix round");
    expect(runs[1].prompt).not.toContain("Do NOT run");
    for (const n of [1, 6, 7]) expect(gateOf(result, n).result).toBe("PASS");
    expect((result.gates as Gate).allPass).toBe(true);
    expect(result).toMatchObject({ fixPath: "light-then-full", recheckPath: "light" });
    expect(String(result.lightRefused)).toContain("not on " + HEAD0);
    expect(logs.join("\n")).toContain("The gates run again in full");
  });

  it("LT-L1a2 the full rerun is a real run: a FAIL in it starts the gate fix loop, and the labels stay unique", async () => {
    const { result, calls } = await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [{ ...gatesOf(SKIP_ALL, true), head: OTHER }, gatesOf({ 6: { result: "FAIL" } }, false), pass] });
    expect(result.rounds).toBe(1);
    const labels = labelsOf(calls);
    expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
    expect(labels).toContain("gates round 0 full");
    expect(labels).toContain("fix round 1");
  });

  it("LT-L1b a dirty tree: the same", async () => {
    const { result, calls } = await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [{ ...gatesOf(SKIP_ALL, true), treeStatus: " M lib/x.ts" }, gatesOf()] });
    expect(gateRunsOf(calls)).toHaveLength(2);
    expect(String(result.lightRefused)).toContain("tree was not clean");
    expect(result).toMatchObject({ fixPath: "light-then-full" });
    expect(gateOf(result, 6).result).toBe("PASS");
  });

  it("LT-L1c no treeStatus or no head from the runner is not trusted either", async () => {
    const noStatus = gatesOf(SKIP_ALL, true);
    delete noStatus.treeStatus;
    expect(gateRunsOf((await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [noStatus, gatesOf()] })).calls)).toHaveLength(2);
    const noHead = { ...gatesOf(SKIP_ALL, true), head: undefined };
    expect(gateRunsOf((await run(lightArgs, { lightFiles: DOCS_ONLY, gates: [noHead, gatesOf()] })).calls)).toHaveLength(2);
  });

  it("LT-L1d the same head, written short or long, on a clean tree is trusted: one gate run, light skips kept", async () => {
    const { result, calls } = await run(lightArgs, { lightFiles: DOCS_ONLY, lightHead: HEAD0.slice(0, 12), gates: [gatesOf(SKIP_ALL, true)] });
    expect(gateRunsOf(calls)).toHaveLength(1);
    expect((result.gates as Gate).allPass).toBe(true);
    expect(result).toMatchObject({ fixPath: "light" });
  });
});

describe("fix.light: the gate fix loop and the re-check", () => {
  it("LT-E1 a gate fix round runs as before: the normal engineer, the paths read again, then the gates and the gate fix check", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY, laterFiles: [DOCS_ONLY], gates: [fail, gatesOf(SKIP_ALL)] });
    const labels = labelsOf(calls);
    expect(labels.indexOf("fix round 1")).toBeGreaterThan(labels.indexOf("gates round 0"));
    expect(labels.indexOf("light paths round 1")).toBeGreaterThan(labels.indexOf("fix round 1"));
    expect(labels.indexOf("gates round 1")).toBeGreaterThan(labels.indexOf("light paths round 1"));
    expect(labels).toContain("gate fix check M1-S1 schema");
    expect(callOf(calls, "fix round 1").options).toMatchObject({ agentType: "ork-engineer", model: "sonnet", effort: "medium" });
    expect(callOf(calls, "fix round 1").prompt).not.toContain("Light round");
    expect(result).toMatchObject({ rounds: 1, fixPath: "light", lightRefused: null });
    expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
  });

  it("LT-E2 a gate fix commit that adds app code makes gates 6 and 7 run in the next round", async () => {
    const { calls } = await run(lightArgs, { lightFiles: DOCS_ONLY, laterFiles: [[...DOCS_ONLY, "components/x.tsx"]], gates: [fail, pass] });
    expect(gateRunsOf(calls)[0].prompt).toContain("Do NOT run gates 1, 6, 7");
    expect(gateRunsOf(calls)[1].prompt).toContain("Do NOT run gate 1: report it as SKIPPED");
    expect(gateRunsOf(calls)[1].prompt).not.toContain("Do NOT run gates 1, 6, 7");
  });

  it("LT-E3 a gate fix commit that touches a critical class ends the light path: the later gates run in full, the risk is high and the result says why", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY, laterFiles: [["docs/a.md", "lib/billing/x.ts"]], gates: [fail, pass] });
    expect(gateRunsOf(calls)[1].prompt).not.toContain("LIGHT fix round");
    expect(result).toMatchObject({ fixPath: "light-then-full", engineerPath: "light", recheckPath: "light", rounds: 1 });
    expect(String(result.lightRefused)).toContain("in gate fix round 1");
    expect(String(result.lightRefused)).toContain("money");
    expect(result.risk).toMatchObject({ effective: "high" });
    expect(callOf(calls, "gate fix check").options.effort).toBe("high");
  });

  it("LT-E3b a failed path check in a gate fix round ends the light path too, and raises the risk", async () => {
    const { calls, result } = await run(lightArgs, { lightFiles: DOCS_ONLY, laterFiles: [null as never], gates: [fail, pass] });
    expect(gateRunsOf(calls)[1].prompt).not.toContain("LIGHT fix round");
    expect(result).toMatchObject({ fixPath: "light-then-full", rounds: 1 });
    expect(String(result.lightRefused)).toContain("in gate fix round 1");
    expect(String(result.lightRefused)).toContain("failed");
    expect(result.risk).toMatchObject({ effective: "high" });
    expect(callOf(calls, "gate fix check").options.effort).toBe("high");
  });

  it("LT-E4 the re-check is one ork-judge on Sonnet with medium effort, with the questions of the light round and the checks of the gate fix check", async () => {
    const { calls } = await run(lightArgs, { lightFiles: DOCS_ONLY });
    const judges = calls.filter((call) => call.options.agentType === "ork-judge");
    expect(judges).toHaveLength(1);
    expect(judges[0].options).toMatchObject({ label: "re-check M1-S1 schema", model: "sonnet", effort: "medium", phase: "Judge" });
    const prompt = judges[0].prompt;
    expect(prompt).toContain("after a LIGHT judge fix round");
    expect(prompt).toContain("/private/tmp/scratch/m1-s1-findings.json");
    expect(prompt).toContain("is it fixed at its cause, and does a test or a check prove the fix");
    expect(prompt).toContain("git diff 9c5f2d2..HEAD");
    expect(prompt).toContain("Does the diff hold anything NEW of MEDIUM or higher?");
    expect(prompt).toContain("Read only");
    expect(prompt).toContain('every commit message after 9c5f2d2 ends with "Refs #12"');
    expect(prompt).toContain("each with a concrete fix");
    expect(prompt).toContain("A finding of MEDIUM or higher makes the verdict NEEDS FIXES");
    // M5: the checks of the gate fix check, and a change outside the findings
    for (const check of ["a test or an assertion that was weakened, skipped or deleted", "a type or lint rule that was loosened (any, ts-ignore, eslint-disable)", "an access check, an audit entry or a money rule that was removed or bypassed", "a new secret", "A change in a file that no finding names is a MEDIUM finding"]) {
      expect(prompt, check).toContain(check);
    }
  });

  it("LT-M2 the re-check does not state the severities as a fact: it gets the sha256 of the file and confirms them itself", async () => {
    const { calls } = await run(lightArgs, { lightFiles: DOCS_ONLY });
    const prompt = callOf(calls, "re-check").prompt;
    expect(prompt).not.toContain("Every finding of the field \"fix\" is LOW");
    expect(prompt).toContain("the workflow read that file with the sha256 " + SHA256);
    expect(prompt).toContain("Do not take that as a fact");
    expect(prompt).toContain("run shasum -a 256 on the file");
    expect(prompt).toContain("raise a MEDIUM finding when the sha256 differs or when a finding of the field \"fix\" is not LOW");
  });

  it("LT-E5 a MEDIUM finding makes the verdict NEEDS FIXES, also when the judge says APPROVED", async () => {
    const finding = { id: "N1", severity: "MEDIUM", where: "lib/x.ts:1", problem: "new", fix: "fix" };
    const approved = await run(lightArgs, { lightFiles: DOCS_ONLY, judge: { verdict: "APPROVED", findings: [finding], report: "r" } });
    expect((approved.result.judge as { verdict: string }).verdict).toBe("NEEDS FIXES");
    const needs = await run(lightArgs, { lightFiles: DOCS_ONLY, judge: { verdict: "NEEDS FIXES", findings: [finding], report: "r" } });
    expect((needs.result.judge as { verdict: string }).verdict).toBe("NEEDS FIXES");
    const low = await run(lightArgs, { lightFiles: DOCS_ONLY, judge: { verdict: "APPROVED", findings: [{ ...finding, severity: "LOW" }], report: "r" } });
    expect((low.result.judge as { verdict: string }).verdict).toBe("APPROVED");
  });

  it("LT-E6 the normal re-check keeps Opus, and a full fix round has no such guard", async () => {
    const finding = { id: "N1", severity: "MEDIUM", where: "x", problem: "p", fix: "f" };
    const { result } = await run(fixArgs, { judge: { verdict: "APPROVED", findings: [finding], report: "r" } });
    expect((result.judge as { verdict: string }).verdict).toBe("APPROVED");
  });

  it("LT-E7 the call order of a light round, and the orphan check at the end", async () => {
    const { calls } = await run(lightArgs, { lightFiles: DOCS_ONLY });
    expect(labelsOf(calls)).toEqual(["issue labels", "triage severities", "judge fix M1-S1 schema", "light paths", "risk paths", "gates round 0", "re-check M1-S1 schema", "security re-check M1-S1 schema", "orphan check"]);
  });

  it("LT-E8 a light run that is refused after the engineer still ends with the orphan check", async () => {
    const { calls } = await run(lightArgs, { lightFiles: ["lib/auth/x.ts"], riskFiles: ["lib/auth/x.ts"] });
    expect(labelsOf(calls).at(-1)).toBe("orphan check");
  });
});

describe("fix.light: the result fields", () => {
  it("LT-F1 a light round: fixPath, engineerPath and recheckPath light, lightRefused null", async () => {
    const { result } = await run(lightArgs, { lightFiles: DOCS_ONLY });
    expect(result).toMatchObject({ mode: "fix", fixPath: "light", engineerPath: "light", recheckPath: "light", lightRefused: null });
  });

  it("LT-F2 a refused round names what ran, for each place of the decision", async () => {
    const before = await run(lightArgs, { triage: rawTriage([["F1", "MEDIUM"]]) });
    const after = await run(lightArgs, { lightFiles: ["lib/money.ts"], riskFiles: ["lib/money.ts"] });
    const loop = await run(lightArgs, { lightFiles: DOCS_ONLY, laterFiles: [["lib/money.ts"]], gates: [fail, pass] });
    const high = await run({ ...lightArgs, risk: "high" });
    const expected: [typeof before, string, string, string, string][] = [
      [before, "not LOW", "full", "full", "full"],
      [after, "touches critical paths", "light-then-full", "light", "full"],
      [loop, "in gate fix round 1", "light-then-full", "light", "light"],
      [high, "risk high", "full", "full", "full"],
    ];
    for (const [one, text, fixPath, engineerPath, recheckPath] of expected) {
      expect(one.result).toMatchObject({ mode: "fix", fixPath, engineerPath, recheckPath });
      expect(String(one.result.lightRefused)).toContain(text);
    }
  });

  it("LT-F3 a failed engineer on the light path says so in the result, with no re-check", async () => {
    const { result } = await run(lightArgs, { judgeFix: null });
    expect(result).toMatchObject({ mode: "fix", error: "judge fix failed", fixPath: "light", engineerPath: "light", recheckPath: null, lightRefused: null });
  });

  it("LT-F4 a build run has none of the fields", async () => {
    const { result } = await run(githubArgs);
    for (const key of ["fixPath", "engineerPath", "recheckPath", "lightRefused"]) expect(result).not.toHaveProperty(key);
  });
});

const GOLDEN2 = {
  fixHigh: [
    ["issue labels","gate-runner","haiku","low","Risk labels",null,"3e158531194e"],
    ["judge fix M1-S1 schema","ork-engineer","opus","high","Build",null,"86323f5c0367"],
    ["risk paths","gate-runner","haiku","low","Risk paths",null,"39a51f25eff5"],
    ["gates round 0","gate-runner","haiku","low","Gates",null,"3f6c0c448012"],
    ["re-check M1-S1 schema","ork-judge","opus","medium","Judge",null,"4ecb1e8ebda5"],
    ["fix round 1","ork-engineer","opus","high","Fix loop",null,"2906e94c9208"],
    ["gates round 1","gate-runner","haiku","low","Gates",null,"58331d9a6c69"],
    ["gate fix check M1-S1 schema","ork-judge","sonnet","high","Gate fix check",null,"65db0ec362b2"],
    ["orphan check","gate-runner","haiku","low","Orphan check",null,"a524e5b6744c"],
  ],
  results: {"fix":"45d432ec9b23","build":"5b010fa37362","fixHigh":"50fcbe118d95","fixFailed":"1d31734f737f"},
  failedKeys: ["product","reports","risk","worktree","branch","gates","judge","rounds","mode","error","orphans"],
  fixKeys: ["product","reports","worktree","branch","risk","gates","judge","recheck","rounds","headBeforeFix","mode","judgeFix","orphans"],
  buildKeys: ["product","reports","worktree","branch","risk","gates","judge","recheck","rounds","headBeforeFix","build","orphans"],
};

const sha = (value: unknown) => createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12);
// outcome is the field of the null-safe merges: the old objects stay pinned without it, and LT-G4 checks its value
const NEW_FIELDS = ["fixPath", "engineerPath", "recheckPath", "lightRefused", "outcome", "security"];
const withoutNew = (result: Record<string, unknown>) => Object.fromEntries(Object.entries(result).filter(([key]) => !NEW_FIELDS.includes(key)));
const failHigh: Gate = { allPass: false, head: HEAD0, gates: [{ number: 4, result: "FAIL" }] };

describe("fix.light: nothing changes without it", () => {
  it("LT-G1 a normal fix run keeps its calls and briefs, also with fix.light false", async () => {
    const plain = await run(fixArgs, { gates: [fail, pass] });
    expect(fingerprint(plain.calls)).toEqual(GOLDEN.fix);
    const off = await run({ ...githubArgs, fix: fixOf({ light: false }) }, { gates: [fail, pass] });
    expect(fingerprint(off.calls)).toEqual(GOLDEN.fix);
  });

  it("LT-G2 a build run keeps its calls and briefs", async () => {
    const build = await run(githubArgs, { gates: [fail, pass] });
    expect(fingerprint(build.calls)).toEqual(GOLDEN.build);
  });

  it("LT-G3 a risk high fix run keeps its calls and briefs (an Opus engineer with high effort, the gate fix loop)", async () => {
    const { calls } = await run({ ...fixArgs, risk: "high" }, { gates: [failHigh, pass] });
    expect(fingerprint(calls)).toEqual(GOLDEN2.fixHigh);
  });

  it("LT-G4 the result objects: a normal fix run, a build run and a risk high fix run are the old objects, and the fix runs add only the four new fields", async () => {
    const fixRun = await run(fixArgs, { gates: [fail, pass] });
    const buildRun = await run(githubArgs, { gates: [fail, pass] });
    const highRun = await run({ ...fixArgs, risk: "high" }, { gates: [failHigh, pass] });
    expect(Object.keys(withoutNew(fixRun.result))).toEqual(GOLDEN2.fixKeys);
    expect(sha(withoutNew(fixRun.result))).toBe(GOLDEN2.results.fix);
    expect(sha(withoutNew(buildRun.result))).toBe(GOLDEN2.results.build);
    expect(Object.keys(withoutNew(buildRun.result))).toEqual(GOLDEN2.buildKeys);
    expect(Object.keys(buildRun.result).filter((key) => !GOLDEN2.buildKeys.includes(key))).toEqual(["outcome", "security"]);
    expect(sha(withoutNew(highRun.result))).toBe(GOLDEN2.results.fixHigh);
    for (const one of [fixRun, highRun]) expect(one.result).toMatchObject({ fixPath: "full", engineerPath: "full", recheckPath: "full", lightRefused: null });
    for (const one of [fixRun, buildRun, highRun]) expect(one.result.outcome).toEqual({ state: "COMPLETE", dead: [] });
  });

  it("LT-G5 the return of a failed judge fix engineer is the old object plus the new fields", async () => {
    const { result } = await run(fixArgs, { judgeFix: null });
    expect(Object.keys(withoutNew(result))).toEqual(GOLDEN2.failedKeys);
    expect(sha(withoutNew(result))).toBe(GOLDEN2.results.fixFailed);
    expect(result).toMatchObject({ fixPath: "full", engineerPath: "full", recheckPath: null, lightRefused: null });
  });

  it("LT-G6 the findingLines copy of the workflow is the one of the script", () => {
    const text = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8");
    expect(text).toContain("const triageLines = (findings) => findings.map((finding) => finding.id + '\\t' + finding.severity)");
    expect(findingLines([{ id: "F1", severity: "LOW" }])).toEqual(["F1\tLOW"]);
  });
});
