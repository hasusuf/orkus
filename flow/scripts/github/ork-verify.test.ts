import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Every run gets the arg main, the main tree of the project, unless the test gives its own
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);

/**
 * The workflow .claude/workflows/ork-verify.js: QA and the security pass, the designer verdict, and the escape review
 * that names the gate that should have caught each Garden item. The workflow runs in an async function with
 * the runtime's args, agent, parallel, phase and log, so this test builds that function from the file (which also checks
 * the syntax) and runs it with a fake agent that records every prompt. The fake parallel runs every thunk at once and
 * gives null for a thunk that throws, like the runtime does. The ledger file .claude/data/escapes.md must keep the
 * columns and the gates that the workflow and the flow name. the designer marks each item measurable or
 * judgment and leaves a check for each measurable item, and the recheck mode (the short path) runs only those checks.
 */

const root = path.resolve(__dirname, "../..");
const text = readFileSync(path.join(root, ".claude/workflows/ork-verify.js"), "utf8");
const source = text.replace(/^export const meta/m, "const meta");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
const workflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", source));

type Call = { prompt: string; options: Record<string, unknown> };
type Answer = Record<string, unknown> | null;

const baseArgs = { buildSha: "c712101", spec: ".claude/data/shop-v2/m2/m2-spec.md", testPlan: ".claude/data/shop-v2/m2/m2-test-plan.md" };
const qaPass = { verdict: "PASS", passed: 212, failed: 0, failures: [] };
const qaFail = { verdict: "NEEDS FIXES", passed: 211, failed: 1, failures: [{ caseId: "M2-S10-07", kind: "product", actual: "Confirm answers 500" }] };
const secClean = { verdict: "APPROVED", findings: [] };
const secLow = { verdict: "APPROVED", findings: [{ severity: "LOW", where: "app/api/v1/shop/requests/route.ts", problem: "no rate limit on withdraw" }] };
const approved = { verdict: "APPROVED", items: [] };
const tableItem = { id: "L1", severity: "LOW", page: "/manage/shop/requests", steps: "open at 1280 px with the sidebar expanded", expected: "the Handled table fits its card" };
const needsFixes = { verdict: "NEEDS FIXES", items: [tableItem] };
const row = (change: Record<string, unknown> = {}) => ({
  slice: "M2-S10 (#102)",
  source: "designer",
  id: "L1",
  item: "The Handled table is 15 px too wide at 1280 px.",
  severity: "LOW",
  gate: "E2E layout",
  check: { file: "e2e/shop/admin/requests-layout.spec.ts", test: "M2-S10-33 the Requests tables fit from 1280 px", asserts: "scrollWidth is not more than clientWidth" },
  ...change,
});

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

/** What the final orphan check gives when nothing was left behind */
const noOrphans = { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };

/** orphan: the answer of the final orphan check (null: the agent failed) */
type RunOptions = { qa?: Answer; security?: Answer; designer?: Answer; escapes?: Answer; checks?: Answer; orphan?: Answer };

async function run(args: Record<string, unknown>, options: RunOptions = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const phases: string[] = [];
  const agent = async (prompt: string, agentOptions: Record<string, unknown>) => {
    calls.push({ prompt, options: agentOptions });
    const label = String(agentOptions.label);
    if (label === "QA verify") return options.qa === undefined ? qaPass : options.qa;
    if (label === "security pass") return options.security === undefined ? secClean : options.security;
    if (label === "designer verdict") return options.designer === undefined ? approved : options.designer;
    if (label === "escape review") return options.escapes === undefined ? { escapes: [] } : options.escapes;
    if (label === "orphan check") return options.orphan === undefined ? noOrphans : options.orphan;
    if (label === "check scripts") return options.checks === undefined ? { results: [] } : options.checks;
    return {};
  };
  const result = await workflow({ ...baseArgs, ...args }, agent, parallel, (title: string) => phases.push(title), (line: string) => logs.push(line));
  return { result, calls, logs, phases };
}
const labelsOf = (calls: Call[]) => calls.map((call) => call.options.label);
const callOf = (calls: Call[], label: string) => calls.find((call) => call.options.label === label);
/** The briefs that start with the product line: the orphan check has none, like the check runner */
const withProductLine = (calls: Call[]) => calls.filter((call) => call.options.label !== "orphan check");

// The gates of the workflow, read from the file
const gatesMatch = text.match(/const GATES = (\[[^\]]*\])/);
const GATES = gatesMatch ? (new Function(`return ${gatesMatch[1]}`)() as string[]) : [];

describe("ork-verify as a workflow script", () => {
  const metaText = text.slice(text.indexOf("export const meta = ") + "export const meta = ".length, text.indexOf("\n}\n") + 2);

  it("keeps meta a pure literal: strings, braces, brackets, commas and keys only", () => {
    const withoutStrings = metaText.replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
    expect(withoutStrings).toMatch(/^[\s{}[\],:'A-Za-z]*$/);
  });

  it("lists every phase that the script starts in meta, by the exact title, each with a detail", () => {
    const meta = new Function(`return ${metaText}`)() as { name: string; phases: { title: string; detail: string }[] };
    const used = [...text.matchAll(/\bphase\('([^']+)'\)/g), ...text.matchAll(/phase: '([^']+)'/g)].map((match) => match[1]);
    expect(meta.name).toBe("ork-verify");
    expect([...new Set(used)].sort()).toEqual(meta.phases.map((phase) => phase.title).sort());
    for (const phase of meta.phases) expect(phase.detail.length, phase.title).toBeGreaterThan(40);
  });

  it("uses nothing that the workflow runtime refuses, and no em dash or en dash", () => {
    expect(text).not.toMatch(/Date\.now\(|Math\.random\(|new Date\(\)/);
    // The en dash is U+2013 and the em dash is U+2014. The pattern is built from the codes, so this file holds neither.
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    expect(text).not.toMatch(dashes);
  });
});

describe("ork-verify escape review after the designer verdict", () => {
  it("runs QA and the security pass, then the designer, then one escape review on the items of all three", async () => {
    const { result, calls, phases } = await run({}, { qa: qaFail, security: secLow, designer: needsFixes, escapes: { escapes: [row()] } });
    expect(labelsOf(calls)).toEqual(["QA verify", "security pass", "designer verdict", "escape review", "orphan check"]);
    expect(phases).toEqual(["QA and security", "Designer verdict", "Escape review", "Orphan check"]);
    const review = callOf(calls, "escape review")!;
    expect(review.options).toMatchObject({ phase: "Escape review", agentType: "ork-qa", model: "sonnet", effort: "medium" });
    expect(review.options.isolation).toBeUndefined();
    expect(review.prompt).toContain("ESCAPE REVIEW for build c712101.");
    expect(review.prompt).toContain("Read only: write no file except your report file, change nothing, and run no test, build or browser.");
    expect(review.prompt).toContain(`Items: ${JSON.stringify({ designer: needsFixes.items, qa: qaFail.failures, security: secLow.findings })}`);
    expect(result).toMatchObject({ qa: qaFail, security: secLow, designer: needsFixes, escapes: [row()] });
  });

  it("asks for the slice, the item, the severity, the gate and the check to add, or judgment", async () => {
    const { calls } = await run({}, { designer: needsFixes });
    const prompt = callOf(calls, "escape review")!.prompt;
    expect(prompt).toContain("so the gates missed it. Return one row for each item, in the order given");
    expect(prompt).toContain("the check to add: the test file (an existing file when one fits, or a new file next to the code it tests), the test name (it starts with the test plan case id when there is one), and what it asserts");
    expect(prompt).toContain("For an item that only a person can judge, the gate is judgment: give no check");
    for (const gate of GATES) expect(prompt, gate).toContain(`${gate}: `);
    expect(prompt).toContain("A layout target (a table wider than its card, a text that wraps at a width) is E2E layout");
    expect(prompt).toContain('say "same check as <row>"');
    expect(prompt).toContain("Read only that table of the file");
  });

  it("returns the rows through a schema that names the gates of the ledger file", async () => {
    const { calls } = await run({}, { designer: needsFixes });
    const schema = callOf(calls, "escape review")!.options.schema as {
      required: string[];
      properties: { escapes: { items: { required: string[]; properties: Record<string, { enum?: string[]; required?: string[] }> } } };
    };
    expect(schema.required).toEqual(["escapes", "report"]);
    const item = schema.properties.escapes.items;
    expect(item.required).toEqual(["slice", "source", "item", "severity", "gate"]);
    expect(item.properties.gate.enum).toEqual(GATES);
    expect(item.properties.source.enum).toEqual(["designer", "qa", "security"]);
    expect(item.properties.check.required).toEqual(["file", "test", "asserts"]);
    expect(GATES).toEqual(["unit", "route", "db", "api", "E2E default", "E2E layout", "seed parity", "lint", "spec text", "judgment"]);
  });

  it("runs no escape review when no report has an item, and returns no rows", async () => {
    const { result, calls, logs } = await run({});
    expect(labelsOf(calls)).toEqual(["QA verify", "security pass", "designer verdict", "orphan check"]);
    expect(result).toMatchObject({ escapes: [] });
    expect(logs.join("\n")).toContain("No item for the escape review: it does not run.");
  });

  it("reviews the QA and security items of an APPROVED verdict too", async () => {
    const { calls } = await run({}, { qa: qaFail, designer: approved });
    expect(callOf(calls, "escape review")!.prompt).toContain(`Items: ${JSON.stringify({ designer: [], qa: qaFail.failures, security: [] })}`);
  });

  it("runs no escape review when the designer verdict failed, and says to run again", async () => {
    const { result, calls, logs } = await run({}, { qa: qaFail, designer: null });
    expect(labelsOf(calls)).not.toContain("escape review");
    expect(result).toMatchObject({ qa: qaFail, designer: null, escapes: null });
    expect(logs.join("\n")).toContain("The designer verdict failed, so the escape review does not run.");
  });

  it("a failed escape review gives escapes null and says how to run it again", async () => {
    const { result, logs } = await run({}, { designer: needsFixes, escapes: null });
    expect(result).toMatchObject({ designer: needsFixes, escapes: null });
    expect(logs.join("\n")).toContain("Run ork-verify again with escapeReview and the same items.");
  });

  it("warns when rows are missing, or when a row names a gate and no complete check", async () => {
    const half = row({ id: "L2", check: { file: "e2e/x.spec.ts" } });
    const { result, logs } = await run({}, { qa: qaFail, designer: needsFixes, escapes: { escapes: [half] } });
    expect(result.escapes).toEqual([half]);
    expect(logs.join("\n")).toContain("Warning: the escape review returned 1 rows for 2 items.");
    expect(logs.join("\n")).toContain("Warning: 1 row(s) name a gate but no complete check: L2");
    const judged = row({ gate: "judgment", check: undefined, judgment: "wording" });
    const clean = await run({}, { designer: needsFixes, escapes: { escapes: [judged] } });
    // Only the warnings about the rows: the fake review names no report file, which is its own warning
    expect(clean.logs.join("\n")).not.toMatch(/Warning: (the escape review returned|\d+ row\(s\) name a gate)/);
  });

  it("gives the slice to the designer and to the escape review, and leaves the briefs as before without it", async () => {
    const withSlice = await run({ slice: "M2-S10 (#102)" }, { designer: needsFixes });
    expect(callOf(withSlice.calls, "designer verdict")!.prompt).toContain("Final verdict mode. Build sha: c712101. Slice: M2-S10 (#102). Spec: ");
    expect(callOf(withSlice.calls, "escape review")!.prompt).toContain("Slice: M2-S10 (#102).");
    expect(callOf(withSlice.calls, "escape review")!.prompt).toContain("the slice (M2-S10 (#102), unless the spec puts the item in another slice)");
    const without = await run({}, { designer: needsFixes });
    expect(callOf(without.calls, "designer verdict")!.prompt).toContain("Final verdict mode. Build sha: c712101. Spec: ");
    expect(callOf(without.calls, "escape review")!.prompt).toContain("the slice (from the spec section of the item)");
  });
});

describe("ork-verify with escapeReview: only the escape review runs", () => {
  it("reviews the items given, with no QA, security pass or designer", async () => {
    const items = { designer: [tableItem] };
    const { result, calls, phases } = await run({ escapeReview: items }, { escapes: { escapes: [row()] } });
    expect(labelsOf(calls)).toEqual(["escape review", "orphan check"]);
    expect(phases).toEqual(["Escape review", "Orphan check"]);
    expect(calls[0].prompt).toContain(`Items: ${JSON.stringify({ designer: [tableItem], qa: [], security: [] })}`);
    expect(result).toEqual({ product: "shop", reports: "/tmp/orkus/shop/verify-c712101/escape-review", mode: "escapeReview", escapes: [row()], orphans: noOrphans });
  });

  const bad: [string, unknown, string][] = [
    ["a list", [tableItem], "must be an object"],
    ["text", "L1", "must be an object"],
    ["designer as text", { designer: "L1" }, "must be lists"],
    ["no list", {}, "must hold at least one item"],
    ["empty lists", { designer: [], qa: [], security: [] }, "must hold at least one item"],
  ];
  for (const [name, escapeReview, message] of bad) {
    it(`refuses ${name} and runs no agent`, async () => {
      const { result, calls } = await run({ escapeReview });
      expect(String(result.error)).toContain(message);
      expect(result).toMatchObject({ qa: null, security: null, designer: null, escapes: null });
      expect(calls).toHaveLength(0);
    });
  }
});

const EVIDENCE = "/private/tmp/scratch/m2/designer-s10-recheck3";
const checkOf = (spec: string) => ({ script: `${EVIDENCE}/specs/${spec}`, command: `cd ${EVIDENCE} && npx playwright test --config pw.config.ts specs/${spec}`, pass: "exit code 0 and the line 1 passed" });
const marked = (id: string, severity: string, kind: string, withCheck = true) => ({
  id,
  severity,
  kind,
  page: "/manage/shop/requests",
  steps: "open at 1280 px with the sidebar expanded",
  ...(withCheck ? { check: checkOf(`${id.toLowerCase()}.spec.ts`) } : {}),
});

describe("ork-verify designer items: measurable or judgment, with a check for each measurable item", () => {
  it("asks the designer for an id and a kind for every item, and a check script with its command and pass rule", async () => {
    const { calls } = await run({});
    const prompt = callOf(calls, "designer verdict")!.prompt;
    expect(prompt).toContain("Give each item an id, and mark it measurable (a script can decide it with a fixed rule: a width at a named layout, a text, a focus target, a status code) or judgment (only a person can judge it: wording, a look).");
    expect(prompt).toContain("leave a check in your evidence folder: a headless Playwright script or a command, with the path of the script, the exact command (it starts with cd to an absolute folder, so it runs from any directory) and the pass rule. Run it once: it must fail on this build.");
    expect(prompt).toContain("the orchestrator runs your check with the default suite (the short path), and you see the result at your next check.");
    const schema = callOf(calls, "designer verdict")!.options.schema as { properties: { items: { items: { required: string[]; properties: Record<string, { enum?: string[]; required?: string[] }> } } } };
    const item = schema.properties.items.items;
    expect(item.required).toEqual(["id", "severity", "kind", "page", "steps"]);
    expect(item.properties.kind.enum).toEqual(["measurable", "judgment"]);
    expect(item.properties.check.required).toEqual(["script", "command", "pass"]);
  });

  it("returns the checks of the measurable LOW and NIT items as shortPath, in the shape of recheck.checks", async () => {
    const items = [marked("H1", "HIGH", "measurable"), marked("M1", "MEDIUM", "measurable"), marked("L1", "LOW", "measurable"), marked("N1", "NIT", "measurable"), marked("N2", "NIT", "judgment", false), marked("L2", "LOW", "measurable", false)];
    const { result, logs } = await run({}, { designer: { verdict: "NEEDS FIXES", items } });
    expect(result.shortPath).toEqual([
      { item: "L1", ...checkOf("l1.spec.ts") },
      { item: "N1", ...checkOf("n1.spec.ts") },
    ]);
    expect(logs.join("\n")).toContain("Warning: 1 measurable item(s) have no complete check, so they cannot take the short path: L2");
    expect(logs.join("\n")).toContain("Short path candidates (measurable LOW and NIT items with a check): L1, N1.");
  });

  it("gives an empty shortPath for an APPROVED verdict with no item, and for a failed designer", async () => {
    expect((await run({})).result.shortPath).toEqual([]);
    expect((await run({}, { designer: null })).result.shortPath).toEqual([]);
  });

  it("tells the escape review to keep a judgment item judgment, and to base a check on the script of the designer", async () => {
    const { calls } = await run({}, { designer: { verdict: "NEEDS FIXES", items: [marked("L1", "LOW", "measurable")] } });
    const prompt = callOf(calls, "escape review")!.prompt;
    expect(prompt).toContain("An item that the designer marked judgment stays judgment, unless a check can decide it with no person.");
    expect(prompt).toContain("For a measurable designer item, the check script of the designer shows the measure: base the check on it.");
  });
});

describe("ork-verify with recheck: the short path runs only the check scripts", () => {
  const suite = { passed: 212, failed: 0, flaky: 0, skipped: 0, log: "/private/tmp/scratch/m2/e2e-default-c712101.log" };
  const checks = [
    { item: "L1", ...checkOf("l1.spec.ts") },
    { item: "N1", ...checkOf("n1.spec.ts") },
  ];
  const ranAll = (result: string) => ({ results: checks.map((check) => ({ item: check.item, command: check.command, exitCode: result === "PASS" ? 0 : 1, result, tail: "1 passed" })) });

  it("runs one Haiku gate runner with the commands, and no QA, security pass, designer or escape review", async () => {
    const { result, calls, phases } = await run({ recheck: { checks, suite } }, { checks: ranAll("PASS") });
    expect(labelsOf(calls)).toEqual(["check scripts", "orphan check"]);
    expect(phases).toEqual(["Check scripts", "Orphan check"]);
    expect(calls[0].options).toMatchObject({ phase: "Check scripts", agentType: "gate-runner", model: "haiku", effort: "low" });
    expect(calls[0].options.isolation).toBeUndefined();
    const prompt = calls[0].prompt;
    expect(prompt).toContain("Run the check scripts of the designer for build c712101 on Garden.");
    expect(prompt).toContain("do not run the 9 gates and do not run the default suite (the orchestrator already ran it on this build)");
    expect(prompt).toContain("This brief allows only the commands of the checks below. Run them one at a time, in the order given.");
    expect(prompt).toContain("as: unset NODE_OPTIONS; <the command exactly as written>. Do not change, fix or retry a command");
    expect(prompt).toContain(`Checks: ${JSON.stringify(checks)}`);
    expect(result).toMatchObject({ mode: "recheck", buildSha: "c712101", verdict: "PASS", suite });
    expect((result.checks as { item: string; result: string; exitCode: number }[]).map((check) => [check.item, check.result, check.exitCode])).toEqual([["L1", "PASS", 0], ["N1", "PASS", 0]]);
  });

  it("the verdict: NEEDS FIXES for a failed check or suite, BLOCKED for a check that did not run, PASS when all pass", async () => {
    const one = (l1: string, n1: string) => ({ results: [{ item: "L1", result: l1 }, { item: "N1", result: n1 }] });
    const cases: [string, Record<string, unknown>, Answer, string][] = [
      ["every check and the suite pass", suite, one("PASS", "PASS"), "PASS"],
      ["a check fails", suite, one("PASS", "FAIL"), "NEEDS FIXES"],
      ["the suite failed", { ...suite, failed: 2 }, one("PASS", "PASS"), "NEEDS FIXES"],
      ["a check fails and another is blocked", suite, one("FAIL", "BLOCKED"), "NEEDS FIXES"],
      ["a check is blocked", suite, one("PASS", "BLOCKED"), "BLOCKED"],
      ["a check has no result", suite, { results: [{ item: "L1", result: "PASS" }] }, "BLOCKED"],
      ["the runner failed", suite, null, "BLOCKED"],
      ["the suite failed and the runner failed", { ...suite, failed: 1 }, null, "NEEDS FIXES"],
    ];
    for (const [name, suiteResult, ran, verdict] of cases) {
      const { result } = await run({ recheck: { checks, suite: suiteResult } }, { checks: ran });
      expect(result.verdict, name).toBe(verdict);
    }
    const missing = await run({ recheck: { checks, suite } }, { checks: { results: [{ item: "L1", result: "PASS" }] } });
    expect((missing.result.checks as { item: string; note?: string }[])[1]).toMatchObject({ item: "N1", result: "BLOCKED", note: "The check runner gave no result for this check." });
    expect(missing.logs.join("\n")).toContain("Short path: BLOCKED. BLOCKED: N1.");
    const failedSuite = await run({ recheck: { checks, suite: { ...suite, failed: 2 } } }, { checks: ranAll("PASS") });
    expect(failedSuite.logs.join("\n")).toContain("The default suite has 2 failure(s), so the short path is NEEDS FIXES.");
  });

  const hostRun = (command: string) => run({ recheck: { checks: [{ item: "L3", command, pass: "exit code 0" }], suite } }, { checks: { results: [{ item: "L3", result: "PASS" }] } });

  it.each([
    "curl -s https://app.example.com/api/health",
    "curl -s http://app.example.com",
    "curl -s app.example.com/api/health",
    "curl -s app.example.com:443/api/health",
    "curl -s https://app.example.com:8443/",
    "curl -s www.app.example.com",
    "curl -s APP.EXAMPLE.COM/api/health",
    "curl -s HTTPS://App.Example.Com",
    "BASE_URL=app.example.com npx playwright test",
    "curl --url='app.example.com'",
    "curl -H 'Host: app.example.com' localhost:3000",
    "ssh ops@app.example.com uptime",
    "curl -s app.example.com.",
    "kubectl --context dev-cluster -n APP-PROD get pods",
  ])("PH-1 refuses a check that names production: %s", async (command) => {
    const { result, calls } = await hostRun(command);
    expect(String(result.error)).toContain("a command names production");
    expect(calls).toHaveLength(0);
  });

  it.each(["curl -s localhost:3000/api/health", "curl -s https://app.dev.example.test/", "curl -s dev.app.example.com", "curl -s staging-app.example.com", "curl -s https://myapp.example.com"])("PH-2 accepts a check on another host: %s", async (command) => {
    const { result } = await hostRun(command);
    expect(result).toMatchObject({ mode: "recheck", verdict: "PASS" });
  });

  it("accepts a kubectl call with --context dev-cluster on every call", async () => {
    const pods = { item: "L3", command: "kubectl --context dev-cluster -n app-dev get pods && kubectl --context=dev-cluster -n app-dev logs deploy/app-web --tail=5", pass: "exit code 0" };
    const { result, calls } = await run({ recheck: { checks: [pods], suite } }, { checks: { results: [{ item: "L3", result: "PASS" }] } });
    expect(result).toMatchObject({ mode: "recheck", verdict: "PASS" });
    // The check scripts, and the final orphan check
    expect(labelsOf(calls)).toEqual(["check scripts", "orphan check"]);
  });

  const check = checks[0];
  const bad: [string, Record<string, unknown>, string][] = [
    ["recheck as a list", { recheck: checks }, "args recheck must be an object with checks and suite"],
    ["recheck as text", { recheck: "L1" }, "args recheck must be an object with checks and suite"],
    ["no buildSha", { buildSha: undefined, recheck: { checks, suite } }, "args recheck needs buildSha"],
    ["no checks", { recheck: { suite } }, "args recheck.checks must list at least one check"],
    ["an empty list of checks", { recheck: { checks: [], suite } }, "args recheck.checks must list at least one check"],
    ["a check with no item", { recheck: { checks: [{ ...check, item: " " }], suite } }, "every check needs an item, a command and a pass rule"],
    ["a check with no command", { recheck: { checks: [{ ...check, command: undefined }], suite } }, "every check needs an item, a command and a pass rule"],
    ["a check with no pass rule", { recheck: { checks: [{ ...check, pass: "" }], suite } }, "every check needs an item, a command and a pass rule"],
    ["a check that names the production context", { recheck: { checks: [{ ...check, command: "kubectl --context prod-cluster get pods" }], suite } }, "a command names production"],
    ["a check that names the production namespace", { recheck: { checks: [{ ...check, command: "kubectl --context dev-cluster -n app-prod get pods" }], suite } }, "a command names production"],
    ["a check that calls the production site", { recheck: { checks: [{ ...check, command: "curl -s https://app.example.com/api/health" }], suite } }, "a command names production"],
    ["a kubectl call with no context", { recheck: { checks: [{ ...check, command: "kubectl get pods" }], suite } }, "kubectl without --context dev-cluster"],
    ["a second kubectl call with no context", { recheck: { checks: [{ ...check, command: "kubectl --context dev-cluster get pods; kubectl delete pod x" }], suite } }, "kubectl without --context dev-cluster"],
    ["no suite", { recheck: { checks } }, "args recheck.suite must give the default suite result"],
    ["a suite with text counts", { recheck: { checks, suite: { passed: "212", failed: "0" } } }, "args recheck.suite must give the default suite result"],
    ["a suite with a negative count", { recheck: { checks, suite: { passed: 212, failed: -1 } } }, "args recheck.suite must give the default suite result"],
    ["recheck with escapeReview", { recheck: { checks, suite }, escapeReview: { designer: [tableItem] } }, "args recheck and escapeReview do not go together"],
  ];
  for (const [name, args, message] of bad) {
    it(`refuses ${name} and runs no agent`, async () => {
      const { result, calls } = await run(args);
      expect(String(result.error)).toContain(message);
      expect(calls).toHaveLength(0);
    });
  }
});

describe("ork-verify product", () => {
  // The product context is read in the main tree, also when the run works in a worktree
  const line = `Product: shop. Read the product context /work/project/.claude/products/shop.md first: it names the ADRs and specs to read, the money and email rules, the test data rules and the Garden facts of the product.\n`;
  const suite = { passed: 212, failed: 0 };
  const checks = [{ item: "L1", ...checkOf("l1.spec.ts") }];

  it("PV-1: without the arg the product is shop: every brief but the check runner's starts with the product line", async () => {
    const full = await run({}, { qa: qaFail, designer: needsFixes });
    expect(labelsOf(full.calls)).toEqual(["QA verify", "security pass", "designer verdict", "escape review", "orphan check"]);
    for (const call of withProductLine(full.calls)) expect(call.prompt.startsWith(line), String(call.options.label)).toBe(true);
    expect(callOf(full.calls, "orphan check")!.prompt).not.toContain("Product: ");
    expect(full.result.product).toBe("shop");
    const short = await run({ recheck: { checks, suite } }, { checks: { results: [{ item: "L1", result: "PASS" }] } });
    expect(short.calls[0].prompt).not.toContain("Product: ");
    expect(short.result).toMatchObject({ product: "shop", mode: "recheck" });
  });

  it("SEC-V1: the security pass is a call of ork-security (Opus, high effort), and a missing answer is a dead step that blocks the run as before", async () => {
    const { calls, result } = await run({}, {});
    expect(callOf(calls, "security pass")!.options).toMatchObject({ agentType: "ork-security", model: "opus", effort: "high", phase: "QA and security" });
    const missing = await run({}, { security: null });
    expect((missing.result.outcome as { state: string; dead: string[] }).state).toBe("BLOCKED");
    expect((missing.result.outcome as { dead: string[] }).dead).toContain("the security pass did not report");
    expect(result).toBeTruthy();
  });

  it("PV-2: the shop briefs carry the security pass and the personas of the shop row", async () => {
    const { calls } = await run({ product: "shop" });
    expect(callOf(calls, "security pass")!.prompt).toContain(
      "Review the code of the shop feature (read the repo diff against the last release tag, and the routes, server actions and queries it adds). Check: access control per role and per customer (can customer A read the data, the files or the orders of customer B), signed URL lifetime, XSS in user text, upload limits, rate limits, idempotency of money paths, the audit trail, secrets in client bundles. Read only.",
    );
    expect(callOf(calls, "designer verdict")!.prompt).toContain("test as each persona (visitor, signed in customer, staff roles).");
  });

  it.each([
    ["store", "args product must be one of shop, site, billing"],
  ])("PV-3: refuses the product %s and runs no agent", async (product, message) => {
    const { result, calls } = await run({ product });
    expect(String(result.error)).toContain(message);
    expect(calls).toHaveLength(0);
  });

  it("PV-5: product billing: every brief but the check runner's starts with the billing product line, no brief contains undefined, and the security pass and the personas are the billing ones", async () => {
    const billingLine = line.replaceAll("shop", "billing");
    const full = await run({ product: "billing" }, { qa: qaFail, designer: needsFixes });
    expect(labelsOf(full.calls)).toEqual(["QA verify", "security pass", "designer verdict", "escape review", "orphan check"]);
    for (const call of withProductLine(full.calls)) {
      expect(call.prompt.startsWith(billingLine), String(call.options.label)).toBe(true);
      expect(call.prompt, String(call.options.label)).not.toContain("undefined");
    }
    expect(full.result.product).toBe("billing");
    expect(callOf(full.calls, "security pass")!.prompt).toContain(
      "Review the code of the billing feature (read the repo diff against the last release tag, and the routes, server actions and queries it adds). Check: role access for each staff role, the audit trail, idempotency of payment and automation routes, no customer data in error reports or logs, no customer email capability, XSS in invoice text, secrets in client bundles. Read only.",
    );
    expect(callOf(full.calls, "designer verdict")!.prompt).toContain("test as each persona (Admin, finance staff, Viewer).");
    const short = await run({ product: "billing", recheck: { checks, suite } }, { checks: { results: [{ item: "L1", result: "PASS" }] } });
    expect(short.calls[0].prompt).not.toContain("Product: ");
    expect(short.calls[0].prompt).not.toContain("undefined");
    expect(short.result).toMatchObject({ product: "billing", mode: "recheck" });
  });

  it("PV-4: a product row that is ready but lacks a key of the shop row is refused, so no brief reads undefined (the real site row, with one key deleted)", async () => {
    // The key personas is renamed, so it is gone and the rest of the row stays
    const changed = source.replace("    personas: 'a visitor on a computer,", "    personasGone: 'a visitor on a computer,");
    expect(changed).not.toBe(source);
    const flipped = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", changed));
    const calls: string[] = [];
    const result = await flipped({ ...baseArgs, product: "site" }, async (prompt: string) => (calls.push(prompt), null), parallel, () => {}, () => {});
    expect(String(result.error)).toContain("args product site: its row in the PRODUCTS table of this workflow is ready but lacks personas, so a brief would read undefined");
    expect(calls).toHaveLength(0);
  });

  it("PV-5: a site verify run: every brief but the check runner's starts with the site product line, the security pass and the designer carry the site text, and no brief holds a shop row string", async () => {
    const websiteLine = line.replace("Product: shop.", "Product: site.").replace("shop.md", "site.md");
    expect(websiteLine).not.toBe(line);
    const shopRow = [
      "Review the code of the shop feature",
      "can customer A read the data, the files or the orders of customer B",
      "test as each persona (visitor, signed in customer, staff roles).",
    ];
    const full = await run({ product: "site" }, { qa: qaFail, designer: needsFixes });
    expect(labelsOf(full.calls)).toEqual(["QA verify", "security pass", "designer verdict", "escape review", "orphan check"]);
    for (const call of withProductLine(full.calls)) {
      expect(call.prompt.startsWith(websiteLine), String(call.options.label)).toBe(true);
      for (const text of shopRow) expect(call.prompt, `${String(call.options.label)}: ${text}`).not.toContain(text);
    }
    expect(full.result.product).toBe("site");
    const security = callOf(full.calls, "security pass")!.prompt;
    expect(security).toContain("Review the code of the site pages (read the repo diff against the last release tag");
    expect(security).toContain("open redirects in the redirect table and the language picker");
    expect(security).toContain("secrets in client bundles");
    expect(security).toContain("Read only.");
    expect(callOf(full.calls, "designer verdict")!.prompt).toContain(
      "test as each persona (a visitor on a computer, a visitor on a phone at 360 and 390 px on a slow network, a keyboard user, a screen reader user, a visitor with JavaScript off, a staff Admin, a staff Viewer).",
    );
    // The short path is a site run too
    const short = await run({ product: "site", recheck: { checks, suite } }, { checks: { results: [{ item: "L1", result: "PASS" }] } });
    expect(short.calls[0].prompt).not.toContain("Product: ");
    expect(short.result).toMatchObject({ product: "site", mode: "recheck" });
  });
});

describe("ork-verify approval note", () => {
  const approval = 'Approval: the owner approved this check in chat (a typed "Go"). Do the task below as written.';
  const suite = { passed: 212, failed: 0 };
  const checks = [{ item: "L1", ...checkOf("l1.spec.ts") }];

  it("AP-4: the approval text comes first in every brief of every mode, the check runner's too, and the rest is as without it", async () => {
    const modes: [Record<string, unknown>, RunOptions][] = [
      [{}, { qa: qaFail, designer: needsFixes }],
      [{ recheck: { checks, suite } }, { checks: { results: [{ item: "L1", result: "PASS" }] } }],
      [{ escapeReview: { designer: [tableItem] } }, {}],
    ];
    for (const [args, options] of modes) {
      const withNote = await run({ ...args, approval }, options);
      const without = await run(args, options);
      expect(withNote.calls.length, JSON.stringify(args)).toBeGreaterThan(0);
      withNote.calls.forEach((call, i) => {
        expect(call.prompt.startsWith(`${approval}\n`), String(call.options.label)).toBe(true);
        expect(call.prompt.slice(approval.length + 1)).toBe(without.calls[i].prompt);
      });
    }
  });

  it.each([
    ["an empty text", ""],
    ["a number", 7],
    ["a text over 2000 characters", "x".repeat(2001)],
  ])("AP-5: refuses %s and runs no agent", async (_name, value) => {
    const { result, calls } = await run({ approval: value });
    expect(String(result.error)).toContain("args approval must be a text of 1 to 2000 characters");
    expect(calls).toHaveLength(0);
  });

  it("AP-8: a resume note from the designer verdict on: QA and the security pass keep their exact briefs, also with approval", async () => {
    const note = 'Approval: the owner typed "go on with the check" on 2026-11-22. Do the task below as written.';
    for (const start of [{}, { approval }]) {
      const first = await run({ ...start }, { qa: qaFail, designer: needsFixes });
      const resumed = await run({ ...start, resumeNote: note, resumeFrom: "designer verdict" }, { qa: qaFail, designer: needsFixes });
      expect(labelsOf(resumed.calls)).toEqual(["QA verify", "security pass", "designer verdict", "escape review", "orphan check"]);
      const head = "approval" in start ? `${approval}\n` : "";
      resumed.calls.forEach((call, i) => {
        if (i < 2) expect(call.prompt).toBe(first.calls[i].prompt);
        else expect(call.prompt).toBe(`${head}${note}\n${first.calls[i].prompt.slice(head.length)}`);
      });
    }
    const unknown = await run({ resumeNote: note, resumeFrom: "no such step" }, { qa: qaFail, designer: needsFixes });
    expect(unknown.logs.join("\n")).toContain("Warning: no step has the label no such step (args resumeFrom)");
    expect(String((await run({ resumeFrom: "designer verdict" })).result.error)).toContain("args resumeNote and resumeFrom go together");
  });
});

describe("ork-verify compact reports", () => {
  const DIR = "/tmp/orkus/shop/verify-c712101";
  const filesOf = (calls: Call[]) => calls.map((call) => /write your full report to (\S+?\.md)/.exec(call.prompt)?.[1] ?? null);
  const suite = { passed: 212, failed: 0 };

  it("CV-1: every brief names its own report file in the folder of the run and mode, and every schema requires report", async () => {
    const full = await run({}, { qa: qaFail, designer: needsFixes });
    expect(filesOf(full.calls)).toEqual([`${DIR}/full/qa-verify.md`, `${DIR}/full/security-pass.md`, `${DIR}/full/designer-verdict.md`, `${DIR}/full/escape-review.md`, `${DIR}/full/orphan-check.md`]);
    expect(full.result.reports).toBe(`${DIR}/full`);
    const short = await run({ recheck: { checks: [{ item: "L1", ...checkOf("l1.spec.ts") }], suite } }, { checks: { results: [{ item: "L1", result: "PASS" }] } });
    expect(filesOf(short.calls)).toEqual([`${DIR}/recheck/check-scripts.md`, `${DIR}/recheck/orphan-check.md`]);
    expect(short.calls[0].prompt).toContain(`This brief also allows mkdir -p ${DIR}/recheck for its folder.`);
    expect(short.calls[0].prompt).toContain("the last 10 lines of its output as tail");
    const escape = await run({ escapeReview: { designer: [tableItem] } });
    expect(filesOf(escape.calls)).toEqual([`${DIR}/escape-review/escape-review.md`, `${DIR}/escape-review/orphan-check.md`]);
    for (const call of [...full.calls, ...short.calls, ...escape.calls]) {
      expect((call.options.schema as { required: string[] }).required, String(call.options.label)).toContain("report");
    }
  });

  it("CV-2: a designer verdict over 5000 characters is cut, but each check stays whole, so the short path runs the same commands", async () => {
    const long = "x".repeat(3000);
    const items = ["L1", "N1", "L2"].map((id) => ({ ...marked(id, id.startsWith("N") ? "NIT" : "LOW", "measurable"), steps: long, expected: long }));
    const { result, logs } = await run({}, { designer: { verdict: "NEEDS FIXES", items, report: `${DIR}/full/designer-verdict.md` } });
    const designer = result.designer as { items: { steps: string; check: unknown }[] };
    expect(JSON.stringify(designer).length).toBeLessThanOrEqual(5000);
    expect(designer.items.map((item) => item.check)).toEqual(items.map((item) => item.check));
    expect(designer.items[0].steps).toMatch(/\[cut: see the report file\]$/);
    expect(result.shortPath).toEqual(items.map((item) => ({ item: item.id, ...item.check })));
    expect(logs.join("\n")).toContain("The result copy of the designer verdict had");
  });

  it("CV-3: the designer reads the uncut QA and security results, with their report paths; only the result copies are cut", async () => {
    const failures = Array.from({ length: 8 }, (_, i) => ({ caseId: `M2-S10-0${i}`, kind: "product", actual: "y".repeat(2000) }));
    const qa = { verdict: "NEEDS FIXES", passed: 200, failed: 8, failures, report: `${DIR}/full/qa-verify.md` };
    const { calls, result } = await run({}, { qa });
    const prompt = callOf(calls, "designer verdict")!.prompt;
    expect(prompt).toContain(`QA result: ${JSON.stringify(qa)}. Security result: `);
    expect(JSON.stringify(result.qa).length).toBeLessThanOrEqual(5000);
    expect((result.qa as typeof qa).failures.map((f) => f.caseId)).toEqual(failures.map((f) => f.caseId));
  });

  it("CV-4: the escape review reads the uncut designer, QA and security items and the paths of their three reports", async () => {
    const words = (n: number, seed: string) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n).trim();
    const evidence = (i: number) => `/work/project/.claude/data/shop-v2/m2/evidence/m2-s12/round-2/item-D${i}-staff-1280.png`;
    const items = Array.from({ length: 15 }, (_, i) => ({
      id: `D${i + 1}`,
      severity: i < 3 ? "MEDIUM" : "LOW",
      kind: "measurable",
      page: "/manage/shop/orders/[orderId]/items",
      steps: words(160, "sign in as staff, open the round, resize to 1280"),
      expected: words(140, "the table fits its card"),
      evidence: evidence(i + 1),
      check: { script: `/private/tmp/designer/m2-s12/check-D${i + 1}.mjs`, command: `cd /private/tmp/designer/m2-s12 && node check-D${i + 1}.mjs`, pass: "exit 0 and the line OK" },
    }));
    const designer = { verdict: "NEEDS FIXES", items, evidencePaths: items.map((item) => item.evidence), report: `${DIR}/full/designer-verdict.md` };
    const qa = { ...qaFail, report: `${DIR}/full/qa-verify.md` };
    const security = { ...secLow, report: `${DIR}/full/security-pass.md` };
    const { calls, result } = await run({}, { qa, security, designer });
    const brief = callOf(calls, "escape review")!.prompt;
    expect(brief).toContain(`Items: ${JSON.stringify({ designer: items, qa: qa.failures, security: security.findings })}`);
    expect(brief).not.toContain("[cut: see the report file]");
    expect(brief).toContain(`The full reports of these items, with their evidence: designer ${DIR}/full/designer-verdict.md, qa ${DIR}/full/qa-verify.md, security ${DIR}/full/security-pass.md.`);
    // The result copy of the designer keeps every path, page and check whole
    const fitted = result.designer as typeof designer;
    expect(fitted.items.map((item) => [item.evidence, item.page, item.check])).toEqual(items.map((item) => [item.evidence, item.page, item.check]));
    expect(fitted.evidencePaths).toEqual(designer.evidencePaths);
  });

  it("CV-5: the ledger rows are never cut: the check file, test and asserts and the judgment stay whole, also over the limit", async () => {
    const words = (n: number, seed: string) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n).trim();
    const rows = Array.from({ length: 20 }, (_, i) =>
      row({
        id: `D${i + 1}`,
        check: { file: "e2e/shop/manage/m2-s12-order-items-layout.spec.ts", test: `CRS-STF-0${i + 10}: the items table fits its card at 1280 px with the sidebar open and long names`, asserts: words(160, "scrollWidth is at most clientWidth for the table card") },
        ...(i === 0 ? { gate: "judgment", check: undefined, judgment: words(300, "only a person can judge this wording") } : {}),
      }),
    );
    const { result } = await run({}, { designer: needsFixes, escapes: { escapes: rows, report: `${DIR}/full/escape-review.md` } });
    expect(JSON.stringify({ escapes: rows }).length).toBeGreaterThan(5000);
    expect(result.escapes).toEqual(rows);
  });
});

describe("the ledger file .claude/data/escapes.md", () => {
  const ledger = readFileSync(path.join(root, ".claude/data/escapes.md"), "utf8");
  const tableAfter = (heading: string) => {
    const start = ledger.indexOf(`\n## ${heading}\n`);
    expect(start, heading).toBeGreaterThan(-1);
    const lines = ledger.slice(start).split("\n").slice(2);
    const first = lines.findIndex((line) => line.startsWith("|"));
    const rows: string[][] = [];
    for (const line of lines.slice(first)) {
      if (!line.startsWith("|")) break;
      rows.push(line.slice(1, -1).split(" | ").map((cell) => cell.trim()));
    }
    return { header: rows[0], rows: rows.slice(2) };
  };

  it("has the ledger and the scorecard with the columns of the flow", () => {
    expect(tableAfter("Ledger").header).toEqual(["Row", "Slice", "Build", "Severity", "Item", "Gate", "Check", "Check PR"]);
    expect(tableAfter("Scorecard").header).toEqual(["Slice", "Build start (UTC)", "Garden APPROVED (UTC)", "Lead time", "Garden rounds", "Escapes", "Cost (API-equivalent USD)"]);
  });

  it("lists the gates of the workflow in its table of gates", () => {
    const gates = [...ledger.matchAll(/^\| `([^`]+)` \| /gm)].map((match) => match[1]);
    expect(gates).toEqual(GATES);
  });

  it("gives every ledger row the next id, a gate of the list, and a check; a judgment row has no link", () => {
    const { rows } = tableAfter("Ledger");
    // A new project starts with an empty ledger
    expect(rows.length).toBeGreaterThanOrEqual(0);
    rows.forEach((cells, index) => {
      expect(cells, cells[0]).toHaveLength(8);
      expect(cells[0]).toBe(`E${index + 1}`);
      const gate = cells[5].replace(/`/g, "");
      expect(GATES, cells[0]).toContain(gate);
      expect(cells[6].length, cells[0]).toBeGreaterThan(0);
      if (gate === "judgment") {
        expect(cells[6], cells[0]).toMatch(/^judgment: only a person can judge this/);
        expect(cells[7], cells[0]).toBe("");
      }
      for (const link of cells[7] ? cells[7].split(", ") : []) expect(link, cells[0]).toMatch(/^\[#(\d+)\]\(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\1\)$/);
    });
  });

  it("has no em dash and no en dash", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    expect(ledger).not.toMatch(dashes);
  });
});

describe("ork-verify step labels", () => {
  it("LB-2: every step label of a run is unique, so resumeFrom names one step: full, recheck and escapeReview mode", async () => {
    const check = { item: "L1", ...checkOf("l1.spec.ts") };
    const runs = [
      await run({}, { qa: qaFail, designer: needsFixes }),
      await run({ recheck: { checks: [check], suite: { passed: 212, failed: 0 } } }, { checks: { results: [{ item: "L1", command: check.command, exitCode: 1, result: "FAIL", tail: "1 failed" }] } }),
      await run({ escapeReview: { designer: [tableItem] } }, { escapes: { escapes: [row()] } }),
    ];
    expect(runs.map(({ calls }) => labelsOf(calls))).toEqual([["QA verify", "security pass", "designer verdict", "escape review", "orphan check"], ["check scripts", "orphan check"], ["escape review", "orphan check"]]);
    for (const { calls } of runs) {
      const labels = labelsOf(calls).map(String);
      expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
    }
  });
});

describe("a stub product is refused", () => {
  it("PV-S1: a copy of the workflow with the billing row set to ready: false refuses billing with the stub message before any agent runs, and the real file stays ready", async () => {
    const real = text;
    expect(real).toMatch(/billing: \{\s*ready: true/);
    const stubSource = real.replace(/(billing: \{\s*)ready: true/, "$1ready: false").replace(/^export const meta/m, "const meta");
    expect(stubSource).not.toBe(real);
    const stubWorkflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", stubSource));
    const calls: string[] = [];
    const agent = async (prompt: string) => {
      calls.push(prompt);
      return {};
    };
    const result = await stubWorkflow({ ...baseArgs, product: "billing" }, agent, (thunks: (() => Promise<unknown>)[]) => Promise.all(thunks.map((thunk) => thunk())), () => {}, () => {});
    expect(String(result.error)).toContain("args product billing has only a stub context file");
    expect(String(result.error)).toContain("/.claude/products/billing.md");
    expect(calls).toHaveLength(0);
  });
});

describe("ork-verify final orphan check", () => {
  const COMMAND = "node /work/project/scripts/github/orphan-check.mjs --root /work/project";
  const orphanChecks = (calls: Call[]) => calls.filter((call) => call.options.label === "orphan check");
  const suite = { passed: 212, failed: 0 };
  const oneRecheck = { recheck: { checks: [{ item: "L1", ...checkOf("l1.spec.ts") }], suite } };

  it("OW-3: the full, designer failed, recheck and escapeReview modes each end with exactly one orphan check, and orphans is in the result", async () => {
    const modes: [string, Record<string, unknown>, RunOptions][] = [
      ["full", {}, { qa: qaFail, designer: needsFixes, escapes: { escapes: [row()] } }],
      ["designer failed", {}, { designer: null }],
      ["recheck", oneRecheck, { checks: { results: [{ item: "L1", result: "PASS" }] } }],
      ["escapeReview", { escapeReview: { designer: [tableItem] } }, { escapes: { escapes: [row()] } }],
    ];
    for (const [name, args, options] of modes) {
      const { calls, result } = await run(args, options);
      const checks = orphanChecks(calls);
      expect(checks, name).toHaveLength(1);
      expect(checks[0], name).toBe(calls[calls.length - 1]);
      expect(checks[0].options, name).toMatchObject({ agentType: "gate-runner", model: "haiku", effort: "low", phase: "Orphan check", label: "orphan check" });
      expect(checks[0].prompt, name).toContain(`unset NODE_OPTIONS; ${COMMAND}`);
      expect(result.orphans, name).toEqual(noOrphans);
    }
    const designerFailed = await run({}, { designer: null });
    expect(designerFailed.result).toMatchObject({ designer: null, escapes: null });
    expect(designerFailed.calls.some((call) => call.options.label === "escape review")).toBe(false);
    const dir = (mode: string) => `/tmp/orkus/shop/verify-c712101/${mode}/orphan-check.md`;
    expect(orphanChecks((await run({})).calls)[0].prompt).toContain(`write your full report to ${dir("full")}`);
    expect(orphanChecks((await run(oneRecheck)).calls)[0].prompt).toContain(`write your full report to ${dir("recheck")}`);
    // An arg error runs no agent and no check
    const bad = await run({ recheck: { checks: [], suite } });
    expect(bad.calls).toHaveLength(0);
    expect("orphans" in bad.result).toBe(false);
  });

  it("OW-4: a failed orphan check gives orphans null and a warning with the command to run by hand, and the rest of the result is unchanged", async () => {
    const good = await run({ escapeReview: { designer: [tableItem] } }, { escapes: { escapes: [row()] } });
    for (const failed of [null, { stopped: [], left: "x", errors: [], report: "x" }, {}] as Answer[]) {
      const { result, logs } = await run({ escapeReview: { designer: [tableItem] } }, { escapes: { escapes: [row()] }, orphan: failed });
      expect(result.orphans).toBeNull();
      expect(logs.filter((line) => line.includes("the orphan check failed"))).toEqual([`Warning: the orphan check failed, so this run has no orphans result. Run it by hand: unset NODE_OPTIONS; ${COMMAND}`]);
      const { orphans: _a, ...rest } = result;
      const { orphans: _b, ...goodRest } = good.result;
      expect(rest).toEqual(goodRest);
    }
  });

  it("OW-5: the orphan check brief starts with the approval text and the resume note, has no product line, and has a unique label; meta lists the phase with a detail", async () => {
    const approvalText = 'Approval: the owner approved this work in chat (a typed "Go"). Do the task below as written.';
    const resumeNote = "Resume note: the owner answered during the run.";
    const plain = await run({ approval: approvalText });
    const check = orphanChecks(plain.calls)[0];
    expect(check.prompt.startsWith(`${approvalText}\n`)).toBe(true);
    expect(check.prompt).not.toContain("Product: ");
    expect(check.prompt).not.toContain(resumeNote);
    const resumed = await run({ approval: approvalText, resumeNote, resumeFrom: "orphan check" });
    expect(orphanChecks(resumed.calls)[0].prompt.startsWith(`${approvalText}\n${resumeNote}\n`)).toBe(true);
    const labels = labelsOf(plain.calls).map(String);
    expect(labels.filter((label) => label === "orphan check")).toHaveLength(1);
    const phase = /\{ title: 'Orphan check', detail: '([^']*)' \}/.exec(text);
    expect(phase).not.toBeNull();
    expect(phase![1].length).toBeGreaterThan(40);
    expect(text).not.toMatch(/Date\.now|new Date|Math\.random/);
  });

  it("OW-6: a check that stopped processes logs one warning that names each stopped process by pid, program and kind", async () => {
    const stopped = [
      { pid: 41, ppid: 1, age: "01:00", cwd: "/x", program: "node", kind: "node busy loop" },
      { pid: 42, ppid: 1, age: "02:00", cwd: "", program: "yes", kind: "yes busy loop" },
    ];
    const orphan = { stopped, left: [], errors: [], report: "/tmp/orkus/shop/verify-c712101/full/orphan-check.md" };
    const { result, logs } = await run({}, { orphan });
    const warnings = logs.filter((line) => line.includes("stopped"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0].startsWith("Warning:")).toBe(true);
    for (const item of stopped) {
      expect(warnings[0]).toContain(`pid ${item.pid}`);
      expect(warnings[0]).toContain(item.program);
      expect(warnings[0]).toContain(item.kind);
    }
    expect(result.orphans).toEqual(orphan);
  });

  it("OW-7: the orphan schema takes the rows of the script (pid and program required, no command) and the brief forbids ps", () => {
    const text = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-verify.js"), "utf8");
    const schema = /const orphanSchema = \{[\s\S]*?\n\}\n/.exec(text)![0];
    expect(schema).not.toContain("command");
    expect(schema).toContain("required: ['pid', 'program']");
    expect(schema.match(/required: \['pid', 'program'\], additionalProperties: false/g)).toHaveLength(2);
    expect(text).toContain("Never run ps, lsof or any other command to add a command line");
  });
});

describe("ork-verify: the security pass and the designer get different slices of the surface", () => {
  const securityList = "Your slice of the surface: the routes, the data and the permissions. Work from the routes, the server actions and the queries that the diff adds or changes. For each one: who may call it, what data it reads and writes, and what each role gets back.";
  const designerList = "Your slice of the surface: the screens, by persona. For each persona: the pages it can open, every state of each page (loading, empty, error, success), the wording and the layout.";
  // The product rows of the workflow, read from the file: the security text and the personas of each product
  const rowsMatch = text.match(/const PRODUCTS = (\{[\s\S]*?\n\})\n/);
  const PRODUCTS = rowsMatch ? (new Function(`return ${rowsMatch[1]}`)() as Record<string, { security: string; personas: string }>) : {};

  it("SL-1 the security pass gets the routes, the data and the permissions, and is told that the screens are not its slice", async () => {
    const { calls } = await run({});
    const prompt = callOf(calls, "security pass")!.prompt;
    expect(prompt).toContain(securityList);
    expect(prompt).toContain("The screens belong to another reviewer: do not review them.");
  });

  it("SL-2 the designer gets the screens by persona, and is told that the routes, the data and the permissions are not its slice", async () => {
    const { calls } = await run({});
    const prompt = callOf(calls, "designer verdict")!.prompt;
    expect(prompt).toContain(designerList);
    expect(prompt).toContain("The routes, the data and the permissions belong to the security pass: do not review them again, and report an access problem only when a screen shows it to a persona.");
  });

  it("SL-3 neither brief repeats the list of the other, for every product", async () => {
    expect(Object.keys(PRODUCTS).sort()).toEqual(["billing", "shop", "site"]);
    for (const product of Object.keys(PRODUCTS)) {
      const { calls } = await run({ product });
      const security = callOf(calls, "security pass")!.prompt;
      const designer = callOf(calls, "designer verdict")!.prompt;
      // The security pass holds no persona list and no screen list
      expect(security, product).not.toContain(PRODUCTS[product].personas);
      expect(security, product).not.toContain(designerList);
      expect(security, product).not.toContain("every state of each page");
      expect(security, product).not.toContain("the wording and the layout");
      // The designer holds no route, data or permission list
      expect(designer, product).not.toContain(PRODUCTS[product].security);
      expect(designer, product).not.toContain(securityList);
      expect(designer, product).not.toContain("who may call it");
      // Each brief keeps its own list
      expect(security, product).toContain(PRODUCTS[product].security);
      expect(designer, product).toContain(`test as each persona (${PRODUCTS[product].personas}).`);
    }
  });

  it("SL-4 the slices change no output: the schemas of the two steps and the keys of the result stay", async () => {
    const { calls, result } = await run({}, { qa: qaFail, security: secLow, designer: needsFixes, escapes: { escapes: [row()] } });
    expect(callOf(calls, "security pass")!.options.schema).toMatchObject({ required: ["verdict", "findings", "report"] });
    expect(callOf(calls, "designer verdict")!.options.schema).toMatchObject({ required: ["verdict", "items", "report"] });
    expect(Object.keys(result).sort()).toEqual(["designer", "escapes", "orphans", "outcome", "product", "qa", "reports", "security", "shortPath"]);
    expect(result).toMatchObject({ qa: qaFail, security: secLow, designer: needsFixes });
  });
});
