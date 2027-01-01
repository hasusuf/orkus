import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listHash } from "./diff-paths.mjs";

// Every run gets the arg main, the main tree of the project, unless the test gives its own
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);

/**
 * The GitHub flow args of the workflow .claude/workflows/ork-build.js: base, branch and issue, and the fix
 * mode for triaged judge findings with the worktree setup by clones. The workflow
 * runs in an async function with the runtime's args, agent, parallel, phase and log, so this test builds that function
 * from the file (which also checks the syntax) and runs it with a fake agent that records every prompt. The fake parallel
 * runs every thunk at once and gives null for a thunk that throws, like the runtime does.
 */

const source = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8").replace(/^export const meta/m, "const meta");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
const workflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", source));

type Call = { prompt: string; options: Record<string, unknown> };
type Gate = { allPass: boolean; head?: string; treeStatus?: string; gates: { number: number; result: string; note?: string; tail?: string; scopeLine?: string; scopeResult?: string }[]; report?: string };
type Answer = Record<string, unknown> | null;

// The commit that the gate runner reports before the first gate
const HEAD0 = "1234567890abcdef".repeat(3).slice(0, 40);
const pass: Gate = { allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }] };
const fail: Gate = { allPass: false, head: HEAD0, gates: [{ number: 4, result: "FAIL" }] };

const MAIN = "/work/project";
const baseArgs = { slice: "M1-S1 schema", spec: "spec.md", testPlan: "plan.md" };
const githubArgs = { base: "origin/milestone/shop-m1", branch: "slice/12-m1-s1-schema", issue: 12 };
const fixOf = (change: Record<string, unknown> = {}) => ({
  worktree: `${MAIN}/.claude/worktrees/wf_ab12-1`,
  findingsFile: "/private/tmp/scratch/m1-s1-findings.json",
  judgedHead: "9c5f2d2",
  ...change,
});
const fixArgs = { ...githubArgs, fix: fixOf() };

const onePackage = {
  packages: [{ id: "P1", title: "the slice", kind: "logic", critical: false, files: ["lib/x.ts"], read: ["spec section 3", "case S1-01", "lib/y.ts"], brief: "Build it." }],
};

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

type RunOptions = {
  gates?: Gate[];
  /** Answers every gate runner call itself: to hold a gate run back, or to make it fail */
  gateAgent?: (call: Call) => Promise<unknown> | unknown;
  /** The answer of every package engineer (null: the agent failed) */
  build?: Record<string, unknown> | null;
  builds?: Record<string, unknown>[];
  /** The answer of the judge fix engineer (null: the agent failed) */
  judgeFix?: Record<string, unknown> | null;
  plan?: Record<string, unknown> | null;
  /** The answer of the judge (null: the agent failed) */
  judge?: Answer;
  /** The answer of the gate fix check (null: the agent failed) */
  recheck?: Answer;
  /** Called when the judge of the first review (or the re-check of the findings) is asked */
  onJudge?: () => void;
  /** The answer of the final orphan check (; null: the agent failed) */
  orphan?: Answer;
  /** The labels of the issue that the label node reads: the names become the raw gh line; an answer object or null replaces the whole answer */
  labels?: string[] | Answer;
  /** The answer of the risk paths node: { output: the raw line of diff-paths, report }; null: the agent failed */
  paths?: Answer;
  /** The answer of the security review (null: the agent failed). Default: APPROVED with no finding */
  security?: Answer;
  /** Called when the security review is asked */
  onSecurity?: () => void;
  /** The answer of the pre-work check node: a text for its output and exit code; null: the agent failed. Default: a pass */
  preWork?: { output: string; exitCode: number } | null;
  /** Gate answers are given as they are, with no gate 9 added */
  noGate9Fill?: boolean;
};

/** The raw JSON line of `gh issue view N --json number,labels`: keys in the order of gh (sorted), labels as objects */
function ghLabelLine(issueNumber: number, names: string[]) {
  return JSON.stringify({ labels: names.map((name, i) => ({ color: "ededed", description: `the label ${name}`, id: `LA_kwDOA${i}`, name })), number: issueNumber });
}

/** The raw JSON line of diff-paths.mjs for a list of files */
function diffPathsLine(files: string[]) {
  return JSON.stringify({ range: "origin/milestone/shop-m1...HEAD", count: files.length, hash: listHash(files), files });
}

/** The raw JSON line that ork-scope.mjs prints; files null means a run with no plan */
function scopeJsonLine(range: string, files: string[] | null, change: Record<string, unknown> = {}) {
  return JSON.stringify({ range, pass: true, failures: [], warnings: [], planCount: files ? files.length : null, planHash: files ? listHash(files) : null, ...change });
}

/** The output of pre-work-check.mjs when the issue has a breakdown */
const PRE_WORK_PASS = { output: ["OK open: #12 is open", 'OK milestone: milestone "M"', "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0 };

/** What the final orphan check gives when nothing was left behind */
const noOrphans = { stopped: [], left: [], errors: [], report: "/tmp/orkus/orphan-check.md" };

async function run(argsIn: Record<string, unknown>, options: RunOptions = {}) {
  // Every run needs an issue: a test that does not name one gets issue 12
  const args: Record<string, unknown> = { issue: 12, ...argsIn };
  const calls: Call[] = [];
  const logs: string[] = [];
  const gateAnswers = [...(options.gates ?? [pass])];
  const buildAnswers = [...(options.builds ?? [])];
  // A gate runner always reports gate 9 (a run with none is BLOCKED, O2-3 judge F1): the fixtures add a PASS with the plan hash
  // of the run, unless the case wants no gate 9
  const planFilesOf = (plan: Record<string, unknown> | null | undefined) => {
    const packages = ((plan === undefined ? onePackage : plan)?.packages ?? []) as { files?: string[] }[];
    return [...new Set(packages.flatMap((p) => p.files ?? []))].sort();
  };
  const withGate9 = (answer: Gate): Gate => {
    if (options.noGate9Fill || !answer || !Array.isArray(answer.gates) || answer.gates.some((g) => g.number === 9)) return answer;
    const files = args.fix ? null : planFilesOf(options.plan);
    const range = `${(args.fix as { judgedHead: string } | undefined)?.judgedHead ?? args.base ?? "origin/main"}...HEAD`;
    return { ...answer, gates: [...answer.gates, { number: 9, result: "PASS", note: `ork-scope: PASS, range ${range}, 7 rules checked, 3 files`, scopeLine: scopeJsonLine(range, files) } as Gate["gates"][number]] };
  };
  const agent = async (prompt: string, agentOptions: Record<string, unknown>) => {
    calls.push({ prompt, options: agentOptions });
    if (agentOptions.agentType === "ork-engineer" && String(agentOptions.label).startsWith("plan")) {
      return options.plan === undefined ? onePackage : options.plan;
    }
    if (agentOptions.agentType === "ork-engineer" && String(agentOptions.label).startsWith("build")) {
      if (options.build === null) return null;
      return buildAnswers.shift() ?? options.build ?? { worktree: "/work/tree", branch: String(args.branch ?? "worktree-agent-x"), notes: "made helper h" };
    }
    if (agentOptions.agentType === "ork-engineer" && String(agentOptions.label).startsWith("judge fix")) {
      if (options.judgeFix === null) return null;
      return options.judgeFix ?? { worktree: "/somewhere/else", branch: String(args.branch), findingsDone: [{ id: "F1", action: "fixed" }] };
    }
    if (agentOptions.label === "orphan check") {
      return options.orphan === undefined ? noOrphans : options.orphan;
    }
    if (agentOptions.label === "pre-work check") {
      if (options.preWork === null) return null;
      return { ...(options.preWork ?? PRE_WORK_PASS), report: "/tmp/orkus/pre-work-check.md" };
    }
    if (agentOptions.label === "issue labels") {
      if (options.labels === null || (options.labels && !Array.isArray(options.labels))) return options.labels as Answer;
      return { output: ghLabelLine(Number(args.issue), options.labels ?? []), report: "/tmp/orkus/issue-labels.md" };
    }
    if (agentOptions.label === "risk paths") {
      return options.paths === undefined ? { output: diffPathsLine([]), report: "/tmp/orkus/risk-paths.md" } : options.paths;
    }
    if (agentOptions.agentType === "gate-runner") {
      if (options.gateAgent) return withGate9((await options.gateAgent({ prompt, options: agentOptions })) as Gate);
      return withGate9(gateAnswers.shift() ?? pass);
    }
    if (agentOptions.agentType === "ork-security") {
      if (options.onSecurity) options.onSecurity();
      return options.security === undefined ? { verdict: "APPROVED", findings: [], report: "/tmp/orkus/security.md" } : options.security;
    }
    if (agentOptions.agentType === "ork-judge") {
      const check = String(agentOptions.label).startsWith("gate fix check");
      if (!check) options.onJudge?.();
      const answer = check ? options.recheck : options.judge;
      return answer === undefined ? { verdict: "APPROVED", findings: [] } : answer;
    }
    return {};
  };
  const result = await workflow({ ...baseArgs, ...args }, agent, parallel, () => {}, (line: string) => logs.push(line));
  return { result, calls, logs };
}

const buildsOf = (calls: Call[]) => calls.filter((call) => String(call.options.label).startsWith("build"));
const firstBuild = (calls: Call[]) => buildsOf(calls)[0];
/** The gate runs: the final orphan check is a gate runner call too, but it is no gate run */
const NOT_GATES = ["orphan check", "issue labels", "risk paths", "pre-work check"];
const gateRunsOf = (calls: Call[]) => calls.filter((call) => call.options.agentType === "gate-runner" && !NOT_GATES.includes(String(call.options.label)));
/** The planner and the judge fix engineer by label: with an issue, the label node is the first call */
const plannerOf = (calls: Call[]) => calls.find((call) => String(call.options.label).startsWith("plan "))!;
const judgeFixOf = (calls: Call[]) => calls.find((call) => String(call.options.label).startsWith("judge fix"))!;
const orphanChecksOf = (calls: Call[]) => calls.filter((call) => call.options.label === "orphan check");
const rechecksOf = (calls: Call[]) => calls.filter((call) => String(call.options.label).startsWith("gate fix check"));
/** The judge of the first review (build mode) or the re-check of the findings (fix mode), never the gate fix check */
const judgeOf = (calls: Call[]) => calls.find((call) => call.options.agentType === "ork-judge" && !String(call.options.label).startsWith("gate fix check"));

describe("ork-build with base, branch and issue", () => {
  it("the engineer first fetches and checks out the slice branch from the base, commits with Refs, and never pushes", async () => {
    const { calls, result } = await run(githubArgs);
    const build = firstBuild(calls);
    expect(build.options).toMatchObject({ agentType: "ork-engineer", model: "sonnet", isolation: "worktree" });
    expect(build.prompt).toContain("git fetch origin");
    expect(build.prompt).toContain("git checkout -B slice/12-m1-s1-schema origin/milestone/shop-m1");
    expect(build.prompt.indexOf("git fetch origin")).toBeLessThan(build.prompt.indexOf("Work in your own git worktree"));
    expect(build.prompt).toContain('End every commit message with the line "Refs #12".');
    expect(build.prompt).toContain("Commit your work on the branch before you hand back");
    expect(build.prompt).toContain("Never commit on main or on a milestone/* branch. Never push");
    expect(build.prompt).toContain("commit only on your slice branch (slice/12-m1-s1-schema)");
    expect(build.prompt).not.toContain("shop-phase-1");
    expect(result).toMatchObject({ worktree: "/work/tree", branch: "slice/12-m1-s1-schema", rounds: 0 });
  });

  it("keeps the other rules of the engineer", async () => {
    const { calls } = await run(githubArgs);
    for (const rule of [
      "kubectl only with --context dev-cluster",
      "No production, no gcloud",
      "never the Playwright MCP browser",
      "no deploys",
      "Unset NODE_OPTIONS before node",
      "No customer email capability",
      "npm install never with --legacy-peer-deps",
      "x-e2e-text-fixture",
      "Never use the em dash or en dash",
    ]) {
      expect(firstBuild(calls).prompt, rule).toContain(rule);
    }
  });

  it("a fix round commits on the same branch with the same rules, and the judge reviews against the base", async () => {
    const { calls, result } = await run(githubArgs, { gates: [fail, pass] });
    const fix = calls.find((call) => String(call.options.label).startsWith("fix round"));
    expect(fix?.prompt).toContain("Commit the fix on that branch");
    expect(fix?.prompt).toContain('End every commit message with the line "Refs #12".');
    expect(fix?.prompt).toContain("Never push");
    const judge = judgeOf(calls);
    expect(judge?.prompt).toContain("git diff origin/milestone/shop-m1...HEAD");
    expect(judge?.prompt).toContain('every commit message ends with "Refs #12"');
    expect(result.rounds).toBe(1);
  });

  it("warns when the engineer returns a different branch", async () => {
    const { logs } = await run(githubArgs, { build: { worktree: "/work/tree", branch: "worktree-agent-x" } });
    expect(logs.join("\n")).toContain("not the requested slice/12-m1-s1-schema");
  });

  it("risk high runs a critical package on Opus and a package that is not critical on Sonnet, both at high effort", async () => {
    const critical = { packages: [{ ...onePackage.packages[0], critical: true }] };
    const high = await run({ ...githubArgs, risk: "high" }, { plan: critical });
    expect(firstBuild(high.calls).options).toMatchObject({ model: "opus", effort: "high" });
    const other = await run({ ...githubArgs, risk: "high" });
    expect(firstBuild(other.calls).options).toMatchObject({ model: "sonnet", effort: "high" });
  });

  it("accepts the issue as a numeric string, and a fix branch off main", async () => {
    const { calls } = await run({ base: "origin/main", branch: "fix/15-guessed-addresses", issue: "15" });
    expect(firstBuild(calls).prompt).toContain("git checkout -B fix/15-guessed-addresses origin/main");
    expect(firstBuild(calls).prompt).toContain('"Refs #15"');
  });
});

describe("ork-build without the GitHub args", () => {
  it("is the same build as before: no checkout, no Refs line, and the git rules still say never push", async () => {
    const { calls, result } = await run({});
    expect(firstBuild(calls).prompt).not.toContain("git checkout -B");
    // The issue is required, so the Refs line is there even with no base and branch
    expect(firstBuild(calls).prompt).toContain('"Refs #12"');
    expect(firstBuild(calls).prompt).toContain("commit only on your slice branch (the branch of your worktree)");
    expect(firstBuild(calls).prompt).toContain("Never commit on main or on a milestone/* branch. Never push");
    expect(firstBuild(calls).prompt).not.toContain("shop-phase-1");
    expect(result).toMatchObject({ worktree: "/work/tree", branch: "worktree-agent-x", rounds: 0 });
    const judge = judgeOf(calls);
    expect(judge?.prompt).toContain("against its base");
  });

  it("still returns escalate when a Sonnet engineer asks for Opus", async () => {
    const { result, calls } = await run({}, { build: { worktree: "/work/tree", branch: "b", escalate: true, escalateReason: "touches money" } });
    expect(result).toMatchObject({ escalate: true, escalateReason: "touches money" });
    // The pre-work check and the label read, the plan, the build, and the final orphan check
    expect(calls).toHaveLength(5);
    expect(calls[2].options.label).toBe("plan M1-S1 schema");
    expect(calls[4].options.label).toBe("orphan check");
  });
});

describe("ork-build worktree setup", () => {
  it("the engineer and the gate runner clone the packages into the worktree and never link them", async () => {
    const { calls } = await run(githubArgs, { gates: [fail, pass] });
    const setup = [
      `[ -L node_modules ] && rm node_modules; [ -e node_modules/.package-lock.json ] || { rm -rf node_modules && cp -cR ${MAIN}/node_modules node_modules; }`,
      `[ -L server-deps/node_modules ] && rm server-deps/node_modules; [ -e server-deps/node_modules/.package-lock.json ] || { rm -rf server-deps/node_modules && cp -cR ${MAIN}/server-deps/node_modules server-deps/node_modules; }`,
      `[ -e drizzle ] || { cp -R ${MAIN}/drizzle drizzle && chmod -R u+w drizzle; }`,
      "Never use ln -s for node_modules or drizzle",
      // The flow scripts: a project that links them has none in a fresh worktree, so the setup links each missing one
      `mkdir -p scripts/github; for f in ${MAIN}/scripts/github/* ${MAIN}/scripts/check-secrets.mjs; do t="\${f#${MAIN}/}"; [ -e "$f" ] || continue; [ -e "$t" ] || [ -L "$t" ] || ln -s "$f" "$t"; done`,
      // The generated files of the project (for a Next.js project the route types, which the type check needs), after the links
      `ln -s "$f" "$t"; done; NODE_OPTIONS= npm run --if-present setup:worktree. The last command makes the generated files`,
      `Never write anything into the main tree ${MAIN}`,
    ];
    const build = firstBuild(calls);
    const gates = gateRunsOf(calls);
    const gateFix = calls.find((call) => String(call.options.label).startsWith("fix round"));
    expect(gates.length).toBe(2);
    for (const call of [build, ...gates, gateFix]) {
      for (const line of setup) expect(call?.prompt, line).toContain(line);
      expect(call?.prompt).not.toContain("link node_modules");
    }
    expect(gateFix?.prompt).toContain("Work only in that directory: cd into it first.");
  });
});

describe("ork-build project setup of a fresh worktree (npm script setup:worktree)", () => {
  /** Runs the exact setup command of the brief in a fresh folder, with a small main tree in place of MAIN */
  const setupIn = async (scripts: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ork-setup-"));
    try {
      const main = path.join(dir, "main");
      const tree = path.join(dir, "tree");
      for (const d of ["node_modules", "server-deps/node_modules", "drizzle", "scripts/github"]) mkdirSync(path.join(main, d), { recursive: true });
      for (const d of ["node_modules", "server-deps/node_modules"]) writeFileSync(path.join(main, d, ".package-lock.json"), "{}");
      writeFileSync(path.join(main, "scripts/github/tool.mjs"), "");
      mkdirSync(tree);
      writeFileSync(path.join(tree, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", scripts }));
      const prompt = firstBuild((await run(githubArgs)).calls).prompt;
      // cp -c is macOS only: the copy itself is not what this test is about
      const command = /In the worktree root, run exactly: (.*?)\. The last command makes/.exec(prompt)![1].replaceAll(MAIN, main).replaceAll("cp -cR", "cp -R");
      const result = spawnSync("sh", ["-c", command], { cwd: tree, encoding: "utf8" });
      return { status: result.status, made: existsSync(path.join(tree, "generated.d.ts")), linked: existsSync(path.join(tree, "scripts/github/tool.mjs")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("WS-1 runs the script of the project, after the copies and the links", async () => {
    expect(await setupIn({ "setup:worktree": "test -e node_modules/.package-lock.json && test -e scripts/github/tool.mjs && touch generated.d.ts" })).toEqual({ status: 0, made: true, linked: true });
  });

  it("WS-2 a project with no such script passes the setup", async () => {
    expect(await setupIn({ test: "true" })).toEqual({ status: 0, made: false, linked: true });
  });

  it("WS-3 a script that fails makes the setup fail", async () => {
    expect((await setupIn({ "setup:worktree": "exit 3" })).status).not.toBe(0);
  });
});

describe("ork-build secret scan and short tool output", () => {
  it("the engineer runs the secret scan on its commits and allowlists only safe pattern hits, never a value", async () => {
    const { calls } = await run(githubArgs, { gates: [fail, pass] });
    const build = firstBuild(calls);
    const gateFix = calls.find((call) => String(call.options.label).startsWith("fix round"));
    for (const call of [build, gateFix]) {
      expect(call?.prompt).toContain("run node scripts/check-secrets.mjs --range origin/milestone/shop-m1..HEAD");
      expect(call?.prompt).toContain("an exact match is always a real secret");
      expect(call?.prompt).toContain('add a line "<path> <rule> <reason>" to .secrets-allowlist, never a value');
    }
  });

  it("without a base the scan range starts at origin/main", async () => {
    const { calls } = await run({});
    expect(firstBuild(calls).prompt).toContain("--range origin/main..HEAD");
  });

  it("the judge checks every new allowlist line, in the first review and in the re-check", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const { calls } = await run(args);
      const judge = judgeOf(calls);
      expect(judge?.prompt).toContain("Check every new line in .secrets-allowlist: the hit it allows must be safe, and its reason must be true.");
    }
  });

  it("every brief asks for short tool output", async () => {
    const { calls } = await run(fixArgs, { gates: [fail, pass] });
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) {
      if (call.options.agentType === "gate-runner") continue;
      expect(call.prompt, String(call.options.label)).toContain("Keep tool output short");
    }
  });
});

describe("ork-build gate runner brief", () => {
  // The wait call of a brief holds the exact log path. The agent file holds the same call with <log>.
  const pollOf = (log: string) => `for i in $(seq 1 54); do grep -q "^EXIT=" ${log} && break; sleep 10; done; tail -5 ${log}; grep "^TIME " ${log} | tail -1`;
  // The fake build answer puts the worktree at /work/tree, so the name of the worktree is tree
  const logOf = (round: number) => `/tmp/orkus-gate3-tree-round${round}.log`;
  const agentFile = () => readFileSync(path.resolve(__dirname, "../../.claude/agents/gate-runner.md"), "utf8");
  /** The log paths that the gate runner briefs of a run name with --log, one per gate round */
  const logPathsOf = (calls: Call[]) => gateRunsOf(calls).map((call) => /--log (\S+?)\. /.exec(call.prompt)?.[1]);

  it("tells the gate runner to run gate 3 with the gate script and the exact log path of its round", async () => {
    const { calls } = await run(githubArgs, { gates: [fail, pass] });
    const gates = gateRunsOf(calls);
    expect(gates.length).toBe(2);
    gates.forEach((call, round) => {
      expect(call.prompt).toContain(`Run it with the gate script and this exact log path, which is fixed for this run: node scripts/github/run-db-gate.mjs --log ${logOf(round)}. Choose no other log path.`);
      // An old log of the same path is removed first, so that its EXIT line is never read as the result of this run
      expect(call.prompt).toContain(`Before you start it, remove an old log of that path: rm -f ${logOf(round)}. Start it in the background, with NODE_OPTIONS unset.`);
      expect(call.prompt).toContain("its last line is EXIT=<code>");
    });
  });

  it("tells the gate runner to wait for the long database gate with a foreground poll and never to end its turn while it runs", async () => {
    const { calls } = await run(githubArgs, { gates: [fail, pass] });
    gateRunsOf(calls).forEach((call, round) => {
      expect(call.prompt).toContain("It takes about 22 minutes, and one shell call waits at most 10 minutes.");
      expect(call.prompt).toContain(`Then wait with this foreground shell call, with the timeout 600000: ${pollOf(logOf(round))}.`);
      expect(call.prompt).toContain("Repeat that same call until the log holds the EXIT= line.");
      expect(call.prompt).toContain("Do not wait with the Monitor tool or a long sleep");
      expect(call.prompt).toContain("Allow up to 60 minutes for the run: a hang adds up to 15 minutes before the script stops it. A wait for a test slot does not count in these 60 minutes: while the log shows WAIT lines and no SLOT line yet, allow up to 60 more minutes for the wait. Stop and kill nothing yourself: the script ends a hung file. Never end your turn while it runs");
      expect(call.prompt).toContain("docker ps --filter name=orkus-db-tests");
    });
  });

  it("no longer says that gate 3 prints nothing until it ends, or that it is never stopped early", async () => {
    const { calls } = await run(githubArgs, { gates: [fail, pass] });
    for (const call of gateRunsOf(calls)) {
      expect(call.prompt).not.toContain("prints nothing until it ends");
      expect(call.prompt).not.toContain("Never stop it early");
      expect(call.prompt).not.toContain("Allow up to 40 minutes");
    }
  });

  it("a HUNG line is FAIL with the note hung in the file, and a log with no EXIT line after 60 minutes is FAIL", async () => {
    const { calls } = await run(githubArgs);
    const prompt = gateRunsOf(calls)[0].prompt;
    expect(prompt).toContain(`When the log holds the EXIT= line, run grep "^HUNG " ${logOf(0)}.`);
    expect(prompt).toContain('A line HUNG <file> means gate 3 is FAIL, with the note "hung in <file>": the script stopped the worker of that file, and vitest ran the other files.');
    expect(prompt).toContain("With no HUNG line, the code right after EXIT= decides: 0 is PASS and any other code is FAIL.");
    expect(prompt).toContain('report gate 3 as FAIL with the note "no EXIT line after 60 minutes", and stop nothing.');
  });

  it("an older worktree without the gate script runs the old command with the same log path, and notes that no watchdog ran", async () => {
    const { calls } = await run(githubArgs);
    const prompt = gateRunsOf(calls)[0].prompt;
    expect(prompt).toContain(`If the directory has no scripts/github/run-db-gate.mjs (a worktree made before the script existed), start (npm run test:db > ${logOf(0)} 2>&1; echo "EXIT=$?" >> ${logOf(0)}) instead and wait the same way`);
    expect(prompt).toContain('add "no hang watchdog" to the note.');
  });

  it("the log path is outside the repo tree, holds the worktree name and the round, and two runs never share it", async () => {
    const one = await run(githubArgs, { gates: [fail, fail, pass], build: { worktree: "/repo/.claude/worktrees/wf_one-1", branch: "slice/12-m1-s1-schema" } });
    const two = await run(githubArgs, { gates: [fail, pass], build: { worktree: "/repo/.claude/worktrees/wf_two-1", branch: "slice/12-m1-s1-schema" } });
    expect(logPathsOf(one.calls)).toEqual(["/tmp/orkus-gate3-wf_one-1-round0.log", "/tmp/orkus-gate3-wf_one-1-round1.log", "/tmp/orkus-gate3-wf_one-1-round2.log"]);
    expect(logPathsOf(two.calls)).toEqual(["/tmp/orkus-gate3-wf_two-1-round0.log", "/tmp/orkus-gate3-wf_two-1-round1.log"]);
    const all = [...logPathsOf(one.calls), ...logPathsOf(two.calls)];
    expect(new Set(all).size).toBe(all.length);
  });

  it("a worktree name with characters that a shell reads is made safe in the log path", async () => {
    const { calls } = await run(githubArgs, { build: { worktree: "/repo/.claude/worktrees/we ird;name$(x)", branch: "slice/12-m1-s1-schema" } });
    const [log] = logPathsOf(calls);
    expect(log).toBe("/tmp/orkus-gate3-we-ird-name--x--round0.log");
    expect(log).toMatch(/^\/tmp\/[A-Za-z0-9._-]+$/);
  });

  it("the gate runner agent file holds the same wait call as the brief, the same log rule and the same hang rule", () => {
    expect(agentFile()).toContain("`" + pollOf("<log>") + "`");
    expect(agentFile()).toContain("Do not wait with the Monitor tool or a long sleep");
    expect(agentFile()).toContain("`node scripts/github/run-db-gate.mjs --log <log>`");
    expect(agentFile()).toContain("The brief gives the exact `<log>` path. Use it as given and never choose another path");
    expect(agentFile()).toContain("If a brief gives none, use `/tmp/orkus-gate3-<name of the directory>.log`.");
    expect(agentFile()).toContain("Before you start the script, run `rm -f <log>`, so that an old `EXIT=` line is never read as the result of this run.");
    expect(agentFile()).toContain("Allow up to 60 minutes");
    expect(agentFile()).toContain("You stop and kill nothing.");
    expect(agentFile()).toContain('run `grep "^HUNG " <log>`');
    expect(agentFile()).toContain('A line `HUNG <file>` means gate 3 is FAIL, with the note "hung in <file>".');
    expect(agentFile()).toContain('gate 3 is FAIL with the note "no EXIT line after 60 minutes"');
    expect(agentFile()).not.toContain("prints nothing until it ends");
    expect(agentFile()).not.toContain("Never stop it early");
    expect(agentFile()).not.toContain("Allow up to 40 minutes");
  });

  it("tells every engineer to run only the db test files it needs and to wait for every run it starts", async () => {
    const built = await run(githubArgs, { gates: [fail, pass] });
    const gateFix = built.calls.find((call) => String(call.options.label).startsWith("fix round"));
    const judgeFix = (await run(fixArgs)).calls.find((call) => String(call.options.label).startsWith("judge fix"));
    for (const call of [firstBuild(built.calls), gateFix, judgeFix]) {
      expect(call?.prompt).toContain("run only the db test files you add or change");
      expect(call?.prompt).toContain("node scripts/github/run-db-gate.mjs --log /tmp/orkus-dbtest-slice-12-m1-s1-schema.log <files>");
      expect(call?.prompt).not.toContain("npx vitest run --config vitest.db.config.ts");
      expect(call?.prompt).toContain("Do not run the whole db suite");
      expect(call?.prompt).toContain("Wait for every test run you start to end before you hand back");
    }
    for (const call of built.calls.filter((c) => c.options.agentType === "gate-runner")) {
      expect(call.prompt).not.toContain("Do not run the whole db suite");
    }
  });
});

describe("ork-build planner and work packages", () => {
  const threePackages = {
    packages: [
      { id: "P1", title: "schema and helpers", kind: "logic", critical: true, files: ["lib/db/schema.ts"], read: ["spec 2.1", "case S1-01", "lib/db/schema.ts"], brief: "Shared parts." },
      { id: "P2", title: "retire old tests", kind: "simple", critical: false, files: ["e2e/old/**"], read: ["e2e/old"], brief: "Delete." },
      { id: "P3", title: "routes", kind: "logic", critical: true, files: ["app/api/v1/x/route.ts"], read: ["spec 4", "case S1-07"], brief: "Rules." },
    ],
    sharedNotes: "Call the helper slugOf.",
  };
  const criticalText = "money calculations, payment application, refunds or credit notes, access checks, auth or RBAC, the audit chain, or data and release scripts";
  const sameBranch = (notes: string) => ({ worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes });

  it("an Opus planner runs first, read only, with no worktree, and reads the code at the base", async () => {
    const { calls } = await run({ ...githubArgs, risk: "high" }, { plan: threePackages });
    const plan = plannerOf(calls);
    expect(plan.options).toMatchObject({ agentType: "ork-engineer", model: "opus", effort: "high", label: "plan M1-S1 schema" });
    expect(plan.options.isolation).toBeUndefined();
    expect(plan.prompt).toContain("PLAN ONLY.");
    expect(plan.prompt).toContain("Do not edit, write or commit anything in the repo, and do not create a worktree: the one file you write is your report.");
    expect(plan.prompt).toContain("git show origin/milestone/shop-m1:<path>");
    expect(plan.prompt).toContain("When in doubt, mark it logic.");
  });

  it("asks for 1 to 4 packages, prefers 2 or 3, merges small ones, and asks for a reading list and the critical flag", async () => {
    const { calls } = await run({ ...githubArgs, risk: "high" }, { plan: threePackages });
    const prompt = plannerOf(calls).prompt;
    expect(prompt).toContain("Make 1 to 4 packages in build order");
    expect(prompt).not.toContain("1 to 6 packages");
    expect(prompt).toContain("Prefer 2 or 3 packages.");
    expect(prompt).toContain("Merge small packages that share files or ideas");
    expect(prompt).toContain(`Set "critical" to true only for a package that holds ${criticalText}; set it to false for every other package.`);
    expect(prompt).toContain("a critical package runs on Opus and every other package runs on Sonnet");
    expect(prompt).toContain('Give each package a "read" list: the headings or line ranges of the spec that it needs, the ids of its test plan cases, and the code files it must read');
    expect(prompt).toContain("Its engineer reads only that list and the files it changes, and never the whole spec");
  });

  it("reads the open escape kinds of the ledger, and names the kinds the plan covers in sharedNotes", async () => {
    const { calls } = await run(githubArgs, { plan: threePackages });
    const prompt = plannerOf(calls).prompt;
    expect(prompt).toContain("read the table Ledger of .claude/data/escapes.md the same way, if the file exists.");
    expect(prompt).toContain("A row that names a check and has no Check PR is open, and its Gate is an open escape kind.");
    expect(prompt).toContain("put that check in the brief of the package that owns the files");
    expect(prompt).toContain('In sharedNotes, add one line "Escape kinds covered: " with each kind you covered, its package id and its check, or "Escape kinds covered: none" when no open kind applies.');
    expect(plannerOf(calls).options.schema).toMatchObject({ properties: { sharedNotes: { type: "string" } } });
  });

  it("the plan schema gives every package a reading list of strings and a critical flag, and keeps the kind", async () => {
    const { calls } = await run(githubArgs);
    const schema = plannerOf(calls).options.schema as { properties: { packages: { items: { properties: Record<string, unknown>; required: string[] } } } };
    const item = schema.properties.packages.items;
    expect(item.properties.read).toEqual({ type: "array", items: { type: "string" } });
    expect(item.properties.critical).toEqual({ type: "boolean" });
    expect(item.properties.kind).toMatchObject({ enum: ["logic", "simple"] });
    expect(item.required).toEqual(expect.arrayContaining(["kind", "critical", "read", "files"]));
  });

  it("builds each package in turn: the first makes the worktree, the later ones work in it with the notes of the earlier ones", async () => {
    const { calls, result } = await run({ ...githubArgs, risk: "high" }, {
      plan: threePackages,
      builds: [sameBranch("P1 made slugOf in lib/slug.ts"), sameBranch("P2 deleted 12 tests"), sameBranch("P3 done")],
    });
    const builds = buildsOf(calls);
    expect(builds.map((call) => call.options.label)).toEqual(["build P1 M1-S1 schema", "build P2 M1-S1 schema", "build P3 M1-S1 schema"]);
    expect(builds[0].options.isolation).toBe("worktree");
    expect(builds[0].prompt).toContain("git checkout -B slice/12-m1-s1-schema origin/milestone/shop-m1");
    for (const later of builds.slice(1)) {
      expect(later.options.isolation).toBeUndefined();
      expect(later.prompt).toContain("Work only in the existing worktree /work/tree on the branch slice/12-m1-s1-schema: cd into it first.");
      expect(later.prompt).not.toContain("git checkout -B");
    }
    expect(builds[2].prompt).toContain("P1: P1 made slugOf in lib/slug.ts");
    expect(builds[2].prompt).toContain("P2: P2 deleted 12 tests");
    expect(builds[1].prompt).toContain("Shared notes from the planner: Call the helper slugOf.");
    expect(builds[1].prompt).toContain("- P2 (simple): retire old tests. Files: e2e/old/**");
    expect(builds[1].prompt).toContain("- P3 (logic, critical): routes. Files: app/api/v1/x/route.ts");
    for (const call of builds) expect(call.prompt).toContain('End every commit message with the line "Refs #12".');
    expect(result).toMatchObject({ worktree: "/work/tree", branch: "slice/12-m1-s1-schema" });
    expect((result.build as { packages: unknown[] }).packages).toHaveLength(3);
  });

  it("on a high-risk slice, a critical package runs on Opus and the others on Sonnet, all at high effort", async () => {
    const { calls, logs } = await run({ ...githubArgs, risk: "high" }, { plan: threePackages });
    const builds = buildsOf(calls);
    expect(builds[0].options).toMatchObject({ model: "opus", effort: "high" });
    expect(builds[0].prompt).toContain(`the planner marked your package critical (${criticalText}). You run on Opus.`);
    expect(builds[1].options).toMatchObject({ model: "sonnet", effort: "high" });
    expect(builds[1].prompt).toContain("the planner did not mark your package critical. You run on Sonnet.");
    expect(builds[1].prompt).toContain("the package then runs again on Opus");
    expect(builds[2].options).toMatchObject({ model: "opus", effort: "high" });
    expect(logs.join("\n")).toContain("Plan: P1 logic critical, P2 simple, P3 logic critical");
  });

  it("the kind does not choose the model: a logic package that is not critical runs on Sonnet, a simple one that is critical on Opus", async () => {
    const mixed = {
      packages: [
        { id: "P1", title: "rules without risk", kind: "logic", critical: false, files: ["lib/a.ts"], read: [], brief: "A." },
        { id: "P2", title: "a copy change that holds a money text", kind: "simple", critical: true, files: ["lib/b.ts"], read: [], brief: "B." },
      ],
    };
    const { calls } = await run({ ...githubArgs, risk: "high" }, { plan: mixed });
    expect(buildsOf(calls).map((call) => call.options.model)).toEqual(["sonnet", "opus"]);
  });

  it("on a normal-risk slice, every package runs on Sonnet at high effort, even one marked critical, and is told to escalate critical logic", async () => {
    const { calls } = await run(githubArgs, { plan: threePackages });
    for (const call of buildsOf(calls)) {
      expect(call.options).toMatchObject({ model: "sonnet", effort: "high" });
      expect(call.prompt).toContain(`If your package touches critical logic (${criticalText}), set escalate true with the reason, and stop without writing code.`);
    }
  });

  it("a Sonnet package that finds critical logic runs again on Opus", async () => {
    const { calls, logs } = await run({ ...githubArgs, risk: "high" }, {
      plan: threePackages,
      builds: [sameBranch("n1"), { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", escalate: true, escalateReason: "found an access rule" }, sameBranch("n2"), sameBranch("n3")],
    });
    const builds = buildsOf(calls);
    expect(builds.map((call) => [call.options.label, call.options.model, call.options.effort])).toEqual([
      ["build P1 M1-S1 schema", "opus", "high"],
      ["build P2 M1-S1 schema", "sonnet", "high"],
      ["build P2 M1-S1 schema on Opus", "opus", "high"],
      ["build P3 M1-S1 schema", "opus", "high"],
    ]);
    expect(builds[2].prompt).toContain("the planner marked your package critical");
    expect(logs.join("\n")).toContain("Package P2 asked for Opus: found an access rule. It runs again on Opus.");
  });

  it("when the first package is not critical and finds critical logic, it runs again on Opus in the same worktree", async () => {
    const simpleFirst = {
      packages: [
        { id: "P1", title: "cleanup", kind: "simple", critical: false, files: ["e2e/**"], read: [], brief: "Delete." },
        { id: "P2", title: "rules", kind: "logic", critical: true, files: ["lib/r.ts"], read: [], brief: "Rules." },
      ],
    };
    const { calls } = await run({ ...githubArgs, risk: "high" }, {
      plan: simpleFirst,
      builds: [{ worktree: "/work/tree", branch: "slice/12-m1-s1-schema", escalate: true, escalateReason: "found a rule" }, sameBranch("n1"), sameBranch("n2")],
    });
    const builds = buildsOf(calls);
    expect(builds[0].options).toMatchObject({ model: "sonnet", isolation: "worktree" });
    expect(builds[1].options).toMatchObject({ model: "opus", label: "build P1 M1-S1 schema on Opus" });
    expect(builds[1].options.isolation).toBeUndefined();
    expect(builds[1].prompt).toContain("Work only in the existing worktree /work/tree on the branch slice/12-m1-s1-schema");
    expect(builds[2].options.isolation).toBeUndefined();
  });

  it("a normal-risk slice does not run a package again on Opus: it returns escalate", async () => {
    const { calls, result } = await run(githubArgs, { plan: threePackages, build: { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", escalate: true, escalateReason: "refund logic" } });
    expect(result).toMatchObject({ escalate: true, escalateReason: "refund logic" });
    expect(buildsOf(calls)).toHaveLength(1);
    expect(buildsOf(calls)[0].options.model).toBe("sonnet");
  });

  it("each package engineer gets its reading list, and is told not to read the whole spec", async () => {
    const { calls } = await run({ ...githubArgs, risk: "high" }, { plan: threePackages });
    const builds = buildsOf(calls);
    expect(builds[0].prompt).toContain("Reading list: read only these items and the files you change: spec 2.1; case S1-01; lib/db/schema.ts. Do not read the whole spec or the whole test plan.");
    expect(builds[2].prompt).toContain("Reading list: read only these items and the files you change: spec 4; case S1-07. Do not read the whole spec or the whole test plan.");
    expect(builds[2].prompt).not.toContain("spec 2.1; case S1-01");
    for (const call of builds) expect(call.prompt).toContain("If the list lacks something you truly need, read only that part and name it in your notes.");
  });

  it("the last line of a package engineer's rules matches its reading list, and the other engineers keep the section of the spec", async () => {
    const withList = firstBuild((await run(githubArgs, { plan: threePackages })).calls);
    expect(withList.prompt).toContain("Token discipline: read only your reading list and the files you change. Open an ADR item only when the spec cites it");
    expect(withList.prompt).not.toContain("Token discipline: read only the section of the spec for this slice");
    const noList = firstBuild((await run(githubArgs, { plan: { packages: [{ id: "P1", title: "t", kind: "logic", critical: false, files: ["f"], brief: "b" }] } })).calls);
    expect(noList.prompt).toContain("Token discipline: read only the section of the spec for this slice and its test plan cases. Open an ADR item only when the spec cites it");
    const gateFix = (await run(githubArgs, { gates: [fail, pass] })).calls.find((call) => String(call.options.label).startsWith("fix round"));
    const judgeFix = (await run(fixArgs)).calls.find((call) => String(call.options.label).startsWith("judge fix"));
    for (const call of [gateFix, judgeFix]) expect(call?.prompt).toContain("Token discipline: read only the section of the spec for this slice and its test plan cases. Open an ADR item only when the spec cites it");
  });

  it("a package with no reading list is told to read only its own section, never the whole spec", async () => {
    const { calls } = await run(githubArgs, { plan: { packages: [{ id: "P1", title: "t", kind: "logic", critical: false, files: ["lib/x.ts"], brief: "b" }] } });
    expect(firstBuild(calls).prompt).toContain("Your package has no reading list: read only the section of the spec that holds your acceptance criteria");
    expect(firstBuild(calls).prompt).toContain("Do not read the whole spec or the whole test plan.");
  });

  it("accepts 4 packages, and stops before any build when the plan is empty, too long or missing", async () => {
    const many = (count: number) => ({ packages: Array.from({ length: count }, (_, i) => ({ id: "P" + (i + 1), title: "t", kind: "logic", critical: false, files: ["f"], read: [], brief: "b" })) });
    const four = await run(githubArgs, { plan: many(4) });
    expect(buildsOf(four.calls)).toHaveLength(4);
    for (const [plan, message] of [
      [{ packages: [] }, "plan has 0 packages"],
      [many(5), "plan has 5 packages"],
      [many(7), "plan has 7 packages"],
      [null, "plan failed"],
    ] as const) {
      const { calls, result } = await run({ ...githubArgs, risk: "high" }, { plan: plan as Record<string, unknown> | null });
      expect(String(result.error)).toContain(message);
      expect(buildsOf(calls)).toHaveLength(0);
    }
  });

  it("returns escalate when the planner of a normal-risk slice finds critical work, and is told which", async () => {
    const { calls, result } = await run(githubArgs, { plan: { packages: [], escalate: true, escalateReason: "touches RBAC" } });
    expect(result).toMatchObject({ escalate: true, escalateReason: "touches RBAC" });
    expect(buildsOf(calls)).toHaveLength(0);
    expect(plannerOf(calls).prompt).toContain(`If the slice touches ${criticalText}, set escalate true with the reason and return no packages.`);
  });

  it("fix mode skips the planner", async () => {
    const { calls } = await run(fixArgs);
    expect(calls.some((call) => String(call.options.label).startsWith("plan"))).toBe(false);
  });
});

describe("ork-build fix mode for triaged judge findings", () => {
  it("skips the build: the engineer fixes the triaged findings in the same worktree and opens no new one", async () => {
    const { calls } = await run({ ...fixArgs, risk: "high" });
    const judgeFix = judgeFixOf(calls);
    expect(judgeFix.options).toMatchObject({ agentType: "ork-engineer", model: "opus", effort: "high", label: "judge fix M1-S1 schema" });
    expect(judgeFix.options.isolation).toBeUndefined();
    expect(calls.some((call) => call.options.isolation === "worktree")).toBe(false);
    expect(calls.some((call) => String(call.options.label).startsWith("build"))).toBe(false);
    expect(judgeFix.prompt).toContain(`Work only in the existing worktree ${MAIN}/.claude/worktrees/wf_ab12-1 on the branch slice/12-m1-s1-schema: cd into it first.`);
    expect(judgeFix.prompt).toContain("git merge-base --is-ancestor 9c5f2d2 HEAD");
    expect(judgeFix.prompt).toContain("/private/tmp/scratch/m1-s1-findings.json");
    expect(judgeFix.prompt).toContain('The field "noChange" lists the findings the orchestrator decided not to fix');
    expect(judgeFix.prompt).toContain("change no code for them");
    expect(judgeFix.prompt).toContain('End every commit message with the line "Refs #12".');
    expect(judgeFix.prompt).toContain("Never commit on main or on a milestone/* branch. Never push");
    expect(judgeFix.prompt).not.toContain("git checkout -B");
  });

  it("runs the gates in the old worktree, and the judge re-checks the findings and the diff since the judged commit", async () => {
    const { calls, result } = await run(fixArgs);
    const gates = gateRunsOf(calls)[0];
    expect(gates?.prompt).toContain(`Run the 9 gates in the directory ${MAIN}/.claude/worktrees/wf_ab12-1 in order`);
    const judge = judgeOf(calls);
    expect(judge?.options).toMatchObject({ model: "opus", effort: "medium", label: "re-check M1-S1 schema" });
    expect(judge?.prompt).toContain("git diff 9c5f2d2..HEAD");
    expect(judge?.prompt).toContain("/private/tmp/scratch/m1-s1-findings.json");
    expect(judge?.prompt).toContain('every commit message after 9c5f2d2 ends with "Refs #12"');
    expect(judge?.prompt).toContain("Verdict APPROVED only if no HIGH or MEDIUM finding remains");
    expect(judge?.prompt).not.toContain("git diff origin/milestone/shop-m1...HEAD");
    expect(result).toMatchObject({ mode: "fix", worktree: `${MAIN}/.claude/worktrees/wf_ab12-1`, branch: "slice/12-m1-s1-schema", rounds: 0 });
    expect(result.judgeFix).toMatchObject({ findingsDone: [{ id: "F1", action: "fixed" }] });
  });

  it("keeps the gate fix loop on the same branch", async () => {
    const { calls, result } = await run(fixArgs, { gates: [fail, pass] });
    const gateFix = calls.find((call) => String(call.options.label).startsWith("fix round"));
    expect(gateFix?.prompt).toContain(`in your worktree ${MAIN}/.claude/worktrees/wf_ab12-1 (branch slice/12-m1-s1-schema)`);
    expect(result.rounds).toBe(1);
  });

  it("warns on a different branch and on an escalated finding, and still runs the gates and the judge", async () => {
    const { logs, calls } = await run(fixArgs, { judgeFix: { worktree: "x", branch: "slice/other", findingsDone: [], escalate: true, escalateReason: "needs the owner" } });
    expect(logs.join("\n")).toContain("not the requested slice/12-m1-s1-schema");
    expect(logs.join("\n")).toContain("ESCALATE a finding: needs the owner");
    expect(calls.some((call) => call.options.agentType === "ork-judge")).toBe(true);
  });

  it("the first run without fix still reviews the whole slice against the base", async () => {
    const { calls, result } = await run(githubArgs);
    const judge = judgeOf(calls);
    expect(judge?.options.label).toBe("judge M1-S1 schema");
    expect(judge?.prompt).toContain("each with a concrete fix");
    expect(result.mode).toBeUndefined();
  });
});

describe("ork-build gates and judge run at the same time", () => {
  it.each([
    ["the build mode", githubArgs],
    ["the fix mode", fixArgs],
  ])("%s: the judge starts while the first gate run is still going", async (_name, args) => {
    let judgeAsked: () => void = () => {};
    const asked = new Promise<boolean>((resolve) => {
      judgeAsked = () => resolve(true);
    });
    let seenByTheGates: boolean | null = null;
    const { calls, result } = await run(args, {
      onJudge: judgeAsked,
      gateAgent: async () => {
        // A script that asks for the judge only after the gates would never ask before this run ends: the timer ends the wait
        seenByTheGates = await Promise.race([asked, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300))]);
        return pass;
      },
    });
    expect(seenByTheGates).toBe(true);
    // Both are asked before anything else follows them, except the final orphan check
    const order = calls.map((call) => String(call.options.label));
    expect(order.slice(-4)).toEqual(["gates round 0", String(judgeOf(calls)?.options.label), String(calls.find((call) => call.options.agentType === "ork-security")?.options.label), "orphan check"]);
    expect(result.judge).toMatchObject({ verdict: "APPROVED" });
    expect(result.gates).toMatchObject({ allPass: true });
  });

  it("the judge prompt has no gate state, says that the gates run at the same time, and reads one pinned commit, in both modes", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const { calls } = await run(args, { gates: [fail, pass] });
      const judge = judgeOf(calls);
      expect(judge?.prompt).not.toContain("Gate state");
      expect(judge?.prompt).not.toContain("allPass");
      expect(judge?.prompt).toContain("The gate runner runs the 9 gates in this directory at the same time as your review, and a gate fix round may commit on the branch while you work.");
      expect(judge?.prompt).toContain("You do not get the gate state: judge by reading.");
      expect(judge?.prompt).toContain("Do not run npm, npx, vitest, playwright, docker or a build, because they would clash with the gate runner.");
      expect(judge?.prompt).toContain("Never run git status, git add, git checkout or git stash.");
      expect(judge?.prompt).toContain("FIRST run git rev-parse HEAD and call that sha REVIEWED. Use REVIEWED in place of HEAD in every command");
      expect(judge?.prompt).toContain("return REVIEWED as reviewedHead");
      expect(judge?.options.schema).toMatchObject({ properties: { reviewedHead: { type: "string" } } });
    }
  });

  it("the judge effort: Opus, high for a high-risk build and medium for other risks, and medium in the fix mode", async () => {
    for (const [args, effort] of [
      [{ ...githubArgs, risk: "high" }, "high"],
      [githubArgs, "medium"],
      [{ ...fixArgs, risk: "high" }, "medium"],
      [fixArgs, "medium"],
    ] as const) {
      const { calls } = await run(args);
      expect(judgeOf(calls)?.options, JSON.stringify(args)).toMatchObject({ agentType: "ork-judge", model: "opus", effort, phase: "Judge" });
    }
  });

  it("the gate runner reports the head before the first gate, and the workflow returns it", async () => {
    const { calls, result } = await run(githubArgs, { gates: [fail, pass] });
    const first = gateRunsOf(calls)[0];
    expect(first.prompt).toContain("FIRST, before any gate, run git rev-parse HEAD in that directory and return its output as head");
    expect(first.options.schema).toMatchObject({ properties: { head: { type: "string" } }, required: expect.arrayContaining(["allPass", "head", "gates"]) });
    expect(result.headBeforeFix).toBe(HEAD0);
  });

  it("returns both results, and a failed judge or failed gates do not hide the other", async () => {
    const noJudge = await run(githubArgs, { judge: null });
    expect(noJudge.result).toMatchObject({ judge: null, gates: { allPass: true }, recheck: null });
    const noGates = await run(githubArgs, { gateAgent: () => null });
    expect(noGates.result).toMatchObject({ gates: null, judge: { verdict: "APPROVED" }, rounds: 0 });
  });

  it("an error inside the gate task does not lose the judge or the rounds that ran", async () => {
    const malformed = { allPass: false, head: HEAD0 } as unknown as Gate;
    const { result, logs, calls } = await run(githubArgs, { gates: [fail, malformed] });
    expect(logs.join("\n")).toContain("the gates and the fix loop stopped on an error");
    expect(result).toMatchObject({ rounds: 1, judge: { verdict: "APPROVED" } });
    expect(rechecksOf(calls)).toHaveLength(1);
  });
});

describe("ork-build gate fix check after the gate fix rounds", () => {
  const finding = (severity: string, where = "lib/x.ts:1") => ({ severity, where, problem: `a ${severity} problem`, fix: "do this" });
  type Merged = { verdict: string; findings: { severity: string; where: string; from?: string }[] };

  it("runs no check when no gate fix round ran, in both modes", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const { calls, result } = await run(args, { gates: [pass] });
      expect(rechecksOf(calls)).toHaveLength(0);
      expect(result.recheck).toBeNull();
      expect(result.rounds).toBe(0);
    }
  });

  it("a BLOCKED or SKIPPED gate starts no fix round and so no check", async () => {
    const blocked: Gate = { allPass: false, head: HEAD0, gates: [{ number: 3, result: "BLOCKED" }, { number: 7, result: "SKIPPED" }] };
    const { calls, result, logs } = await run(githubArgs, { gates: [blocked] });
    expect(result.rounds).toBe(0);
    expect(rechecksOf(calls)).toHaveLength(0);
    expect(logs.join("\n")).toContain("Only BLOCKED or SKIPPED gates remain");
  });

  it("runs one short Sonnet check of the gate fix commits only, from the head before the fix loop, after the gates and the judge", async () => {
    const { calls, result } = await run(githubArgs, { gates: [fail, fail, pass] });
    const checks = rechecksOf(calls);
    expect(checks).toHaveLength(1);
    expect(checks[0].options).toMatchObject({ agentType: "ork-judge", model: "sonnet", effort: "medium", label: "gate fix check M1-S1 schema", phase: "Gate fix check" });
    expect(checks[0].prompt).toContain(`Review only git diff ${HEAD0}..HEAD and git log ${HEAD0}..HEAD inside that directory.`);
    expect(checks[0].prompt).toContain("2 gate fix rounds committed fixes");
    expect(checks[0].prompt).toContain("do not review the rest of the slice");
    expect(checks[0].prompt).toContain('every commit message in that range ends with "Refs #12"');
    expect(checks[0].prompt).toContain("Check every new line in .secrets-allowlist");
    expect(checks[0].prompt).toContain("Keep tool output short");
    expect(checks[0].prompt).toContain("Read only: do not run npm, npx, vitest, playwright, docker or a build");
    expect(checks[0].prompt).toContain("Verdict APPROVED only if no HIGH or MEDIUM finding remains");
    // The gate fix check is the last step before the final orphan check
    expect(String(calls[calls.length - 2].options.label)).toBe("gate fix check M1-S1 schema");
    expect(String(calls[calls.length - 1].options.label)).toBe("orphan check");
    expect(result).toMatchObject({ rounds: 2, headBeforeFix: HEAD0, recheck: { verdict: "APPROVED" }, judge: { verdict: "APPROVED" } });
  });

  it("says round, not rounds, for one round", async () => {
    const { calls } = await run(githubArgs, { gates: [fail, pass] });
    expect(rechecksOf(calls)[0].prompt).toContain("and 1 gate fix round committed fixes.");
  });

  it("is a gate fix check at most once, also after 3 rounds that still fail", async () => {
    const { calls, result } = await run(githubArgs, { gates: [fail, fail, fail, fail] });
    expect(result.rounds).toBe(3);
    expect(gateRunsOf(calls)).toHaveLength(4);
    expect(rechecksOf(calls)).toHaveLength(1);
    expect(result.gates).toMatchObject({ allPass: false });
  });

  it("in the fix mode it starts at the head after the judge fix, not at the judged commit", async () => {
    const { calls } = await run(fixArgs, { gates: [fail, pass] });
    const check = rechecksOf(calls)[0];
    expect(check.prompt).toContain(`git diff ${HEAD0}..HEAD`);
    expect(check.prompt).not.toContain("git diff 9c5f2d2..HEAD");
    expect(check.prompt).toContain('every commit message in that range ends with "Refs #12"');
  });

  it("without a known head it starts further back and never later: the base, the judged commit, or the newest commits", async () => {
    const noHead = { allPass: false, head: "not a sha", gates: [{ number: 4, result: "FAIL" }] } as Gate;
    const built = await run(githubArgs, { gates: [noHead, pass] });
    expect(rechecksOf(built.calls)[0].prompt).toContain("git diff origin/milestone/shop-m1..HEAD");
    expect(built.logs.join("\n")).toContain("The head before the gate fix rounds is not known");
    const fixed = await run(fixArgs, { gates: [noHead, pass] });
    expect(rechecksOf(fixed.calls)[0].prompt).toContain("git diff 9c5f2d2..HEAD");
    const bare = await run({}, { gates: [noHead, pass] });
    expect(rechecksOf(bare.calls)[0].prompt).toContain("The commit before the gate fix rounds was not recorded");
  });

  describe("the verdict", () => {
    it.each(["HIGH", "MEDIUM", "CRITICAL", "high", "Medium", "HIGH (security)"])("a %s finding of the check turns APPROVED into NEEDS FIXES and joins the findings, ranked", async (severity) => {
      const { result } = await run(githubArgs, {
        gates: [fail, pass],
        judge: { verdict: "APPROVED", findings: [finding("LOW", "lib/judge.ts:1")] },
        recheck: { verdict: "NEEDS FIXES", findings: [finding(severity, "lib/fix.ts:2")] },
      });
      const judge = result.judge as Merged;
      expect(judge.verdict).toBe("NEEDS FIXES");
      expect(judge.findings.map((f) => f.where)).toEqual(["lib/fix.ts:2", "lib/judge.ts:1"]);
      expect(judge.findings[0]).toMatchObject({ severity, from: "gate fix check" });
      expect(result.recheck).toMatchObject({ verdict: "NEEDS FIXES" });
    });

    it("a LOW finding joins the findings but keeps APPROVED, even when the check itself says NEEDS FIXES", async () => {
      const { result } = await run(githubArgs, { gates: [fail, pass], recheck: { verdict: "NEEDS FIXES", findings: [finding("LOW", "lib/fix.ts:2")] } });
      const judge = result.judge as Merged;
      expect(judge.verdict).toBe("APPROVED");
      expect(judge.findings).toEqual([{ ...finding("LOW", "lib/fix.ts:2"), from: "gate fix check" }]);
    });

    it("a check that finds nothing changes nothing", async () => {
      const { result } = await run(githubArgs, { gates: [fail, pass], judge: { verdict: "APPROVED", findings: [finding("LOW")] } });
      expect(result.judge).toEqual({ verdict: "APPROVED", findings: [finding("LOW")] });
    });

    it("a judge that already said NEEDS FIXES stays so, and the joined findings are ranked", async () => {
      const { result } = await run(githubArgs, {
        gates: [fail, pass],
        judge: { verdict: "NEEDS FIXES", findings: [finding("MEDIUM", "a"), finding("LOW", "b")] },
        recheck: { verdict: "NEEDS FIXES", findings: [finding("LOW", "c"), finding("HIGH", "d")] },
      });
      const judge = result.judge as Merged;
      expect(judge.verdict).toBe("NEEDS FIXES");
      expect(judge.findings.map((f) => f.where)).toEqual(["d", "a", "b", "c"]);
    });

    it("the order of the judge findings does not change when the check adds none", async () => {
      const { result } = await run(githubArgs, { gates: [fail, pass], judge: { verdict: "NEEDS FIXES", findings: [finding("LOW", "a"), finding("HIGH", "b")] } });
      expect((result.judge as Merged).findings.map((f) => f.where)).toEqual(["a", "b"]);
    });

    it("keeps the other fields of the judge result, such as the commit it reviewed", async () => {
      const { result } = await run(githubArgs, { gates: [fail, pass], judge: { verdict: "APPROVED", reviewedHead: HEAD0, findings: [] }, recheck: { verdict: "NEEDS FIXES", findings: [finding("HIGH")] } });
      expect(result.judge).toMatchObject({ verdict: "NEEDS FIXES", reviewedHead: HEAD0 });
    });

    it("a check that fails turns APPROVED into NEEDS FIXES, because the gate fix commits are not reviewed", async () => {
      const { result, logs } = await run(githubArgs, { gates: [fail, pass], recheck: null });
      const judge = result.judge as Merged;
      expect(judge.verdict).toBe("NEEDS FIXES");
      expect(judge.findings).toHaveLength(1);
      expect(judge.findings[0]).toMatchObject({ severity: "MEDIUM", where: "the gate fix commits", from: "workflow" });
      expect(judge.findings[0]).toMatchObject({ fix: expect.stringContaining(`git diff ${HEAD0}..HEAD`) });
      expect(result.recheck).toBeNull();
      expect(logs.join("\n")).toContain("The gate fix check failed: the gate fix commits are not reviewed");
    });

    it("a judge that failed stays null, and the check result is still returned", async () => {
      const { result } = await run(githubArgs, { gates: [fail, pass], judge: null, recheck: { verdict: "NEEDS FIXES", findings: [finding("HIGH")] } });
      expect(result.judge).toBeNull();
      expect(result.recheck).toMatchObject({ verdict: "NEEDS FIXES" });
    });

    it("works the same in the fix mode", async () => {
      const { result } = await run(fixArgs, { gates: [fail, pass], recheck: { verdict: "NEEDS FIXES", findings: [finding("MEDIUM")] } });
      expect(result).toMatchObject({ mode: "fix", rounds: 1, judge: { verdict: "NEEDS FIXES" }, recheck: { verdict: "NEEDS FIXES" } });
    });
  });
});

describe("ork-build gate 3 by impact in the fix mode and in a build run", () => {
  // The fix worktree is wf_ab12-1, so the log of the first gate round is this one
  const log = "/tmp/orkus-gate3-wf_ab12-1-round0.log";
  const poll = `for i in $(seq 1 54); do grep -q "^EXIT=" ${log} && break; sleep 10; done; tail -5 ${log}; grep "^TIME " ${log} | tail -1`;
  const impact = "node scripts/github/db-tests-by-impact.mjs 9c5f2d2..HEAD";

  it("the gate runner runs the impact script on the range since the judged commit first, in the worktree, and acts on its answer", async () => {
    const { calls } = await run(fixArgs);
    const prompt = gateRunsOf(calls)[0].prompt;
    expect(prompt).toContain(`Run the 9 gates in the directory ${MAIN}/.claude/worktrees/wf_ab12-1 in order`);
    expect(prompt).toContain("Gate 3 runs by impact in this run.");
    expect(prompt).toContain(`Before gate 3, run in that directory, with NODE_OPTIONS unset: ${impact}. Add no flag.`);
    // The default mode of the script is the transitive one: the brief never asks for --direct
    expect(prompt).not.toContain("--direct");
    expect(prompt).toContain("On success it prints ALL, or NONE, or one db test path per line, and nothing else.");
    // ALL: the full suite, through the gate script with the exact log path, and the same poll rule as before
    expect(prompt).toContain("(1) ALL: the full suite is needed (a database foundation changed, or more than half of the db tests are affected), so gate 3 is the full suite. Gate 3 is the database suite (npm run test:db). It takes about 22 minutes");
    expect(prompt).toContain(`node scripts/github/run-db-gate.mjs --log ${log}. Choose no other log path. Before you start it, remove an old log of that path: rm -f ${log}.`);
    expect(prompt).toContain(`Then wait with this foreground shell call, with the timeout 600000: ${poll}.`);
    expect(prompt).toContain("Allow up to 60 minutes for the run: a hang adds up to 15 minutes before the script stops it. A wait for a test slot does not count in these 60 minutes: while the log shows WAIT lines and no SLOT line yet, allow up to 60 more minutes for the wait. Stop and kill nothing yourself: the script ends a hung file. Never end your turn while it runs");
    expect(prompt).not.toContain("prints nothing until it ends");
    expect(prompt).not.toContain("Never stop it early");
    // NONE: skipped, with the reason
    expect(prompt).toContain('(2) NONE: no db test is affected. Do not run gate 3. Report it as SKIPPED, with the note "no db test is affected by the changes since 9c5f2d2".');
    // A list: only those files, in a list file next to the log, read by the gate script, with the same log path, the same wait rule, the same result rule and the same container check
    expect(prompt).toContain(`(3) A list of paths: gate 3 is only those files. Write the printed paths, one per line and exactly as printed, to the list file ${log}.list (use a quoted heredoc or the Write tool, so that the shell does not change names like [invoiceId]).`);
    expect(prompt).toContain(`Then run node scripts/github/run-db-gate.mjs --log ${log} --list ${log}.list.`);
    expect(prompt).toContain("The script reads the list file itself, and it refuses an empty list, so it never runs the whole suite by mistake.");
    expect(prompt).toContain("Do not type the paths into the command.");
    // The old way of a list is gone: no xargs, no tr, no mapfile, no vitest command of the runner
    expect(prompt).not.toContain("xargs");
    expect(prompt).not.toContain("mapfile");
    expect(prompt).not.toContain("npx vitest");
    expect(prompt).toContain('Use the same log path, the same background and wait rule, and the same result rule as for the full suite: a HUNG line is FAIL with the note "hung in <file>", the code 0 right after EXIT= is PASS, and any other code is FAIL.');
    expect(prompt).toContain("When the log holds the EXIT= line, run grep \"^HUNG \" " + log + ".");
    expect(prompt).toContain(`run grep "^VITEST " ${log}. The line VITEST pid <pid> gives the pid of your vitest`);
    expect(prompt).toContain("Never call another db test container a leftover: it belongs to another run");
    expect(prompt).toContain("if vitest ran more than 10 files above the number of paths in the list, the list did not reach vitest. The gate still counts, because it ran more tests than needed, but add the note \"the path list did not reach vitest: it ran <n> files\".");
    expect(prompt).toContain("Report the command as node scripts/github/run-db-gate.mjs --list with the number of files, not the paths");
    expect(prompt).toContain("If the impact script fails, is missing or prints anything else, or if scripts/github/run-db-gate.mjs is missing, run the full suite as in (1).");
    expect(prompt).toContain("Set allPass to true only when all 9 gates are PASS: a SKIPPED gate 3 is not a PASS.");
    expect(prompt).toContain("This brief allows these commands besides the 9 gates: git rev-parse HEAD, git status --porcelain and the impact script.");
    expect(prompt.indexOf("(1) ALL")).toBeLessThan(prompt.indexOf("(2) NONE"));
    expect(prompt.indexOf("(2) NONE")).toBeLessThan(prompt.indexOf("(3) A list"));
    expect(prompt.indexOf(impact)).toBeLessThan(prompt.indexOf("(1) ALL"));
  });

  it("every gate round of the fix mode uses the same rule on the same range, so the range grows with the gate fix commits", async () => {
    const { calls } = await run(fixArgs, { gates: [fail, fail, pass] });
    const runs = gateRunsOf(calls);
    expect(runs).toHaveLength(3);
    for (const call of runs) expect(call.prompt).toContain(`${impact}.`);
  });

  it("every gate round has its own log path and its own list file, so a later round never reads the EXIT line of an earlier one", async () => {
    const { calls } = await run(fixArgs, { gates: [fail, fail, pass] });
    gateRunsOf(calls).forEach((call, round) => {
      const roundLog = `/tmp/orkus-gate3-wf_ab12-1-round${round}.log`;
      expect(call.prompt).toContain(`node scripts/github/run-db-gate.mjs --log ${roundLog}. Choose no other log path.`);
      expect(call.prompt).toContain(`node scripts/github/run-db-gate.mjs --log ${roundLog} --list ${roundLog}.list.`);
      for (const other of [0, 1, 2].filter((n) => n !== round)) expect(call.prompt).not.toContain(`round${other}.log`);
    });
  });

  describe("a build run with a base", () => {
    // The build worktree is /work/tree (the answer of the build agent), so the log of the first round is this one
    const buildLog = "/tmp/orkus-gate3-tree-round0.log";
    const buildImpact = "node scripts/github/db-tests-by-impact.mjs origin/milestone/shop-m1...HEAD";

    it("O2-2-AC1 a build run with base runs the impact script on <base>...HEAD before gate 3 and acts on ALL, NONE and a list", async () => {
      const { calls } = await run(githubArgs);
      const prompt = gateRunsOf(calls)[0].prompt;
      expect(prompt).toContain("Run the 9 gates in the directory /work/tree in order");
      expect(prompt).toContain("Gate 3 runs by impact in this run.");
      // Three dots: from the merge base, so a moved base ref adds no file of another slice
      expect(prompt).toContain(`Before gate 3, run in that directory, with NODE_OPTIONS unset: ${buildImpact}. Add no flag.`);
      expect(prompt).not.toContain("--direct");
      expect(prompt).not.toContain("shop-m1..HEAD");
      expect(prompt).toContain("(1) ALL: the full suite is needed (a database foundation changed, or more than half of the db tests are affected), so gate 3 is the full suite. Gate 3 is the database suite (npm run test:db).");
      expect(prompt).toContain(`node scripts/github/run-db-gate.mjs --log ${buildLog}. Choose no other log path.`);
      expect(prompt).toContain('(2) NONE: no db test is affected. Do not run gate 3. Report it as SKIPPED, with the note "no db test is affected by the changes since origin/milestone/shop-m1".');
      expect(prompt).toContain(`(3) A list of paths: gate 3 is only those files. Write the printed paths, one per line and exactly as printed, to the list file ${buildLog}.list`);
      expect(prompt).toContain(`Then run node scripts/github/run-db-gate.mjs --log ${buildLog} --list ${buildLog}.list.`);
      expect(prompt).toContain("If the impact script fails, is missing or prints anything else, or if scripts/github/run-db-gate.mjs is missing, run the full suite as in (1).");
      expect(prompt).toContain("Set allPass to true only when all 9 gates are PASS: a SKIPPED gate 3 is not a PASS.");
      expect(prompt).toContain("This brief allows these commands besides the 9 gates: git rev-parse HEAD, git status --porcelain and the impact script.");
      expect(prompt.indexOf(buildImpact)).toBeLessThan(prompt.indexOf("(1) ALL"));
      expect(prompt.indexOf("(1) ALL")).toBeLessThan(prompt.indexOf("(2) NONE"));
      expect(prompt.indexOf("(2) NONE")).toBeLessThan(prompt.indexOf("(3) A list"));
    });

    it("O2-2-AC1 a flow-only build: NONE skips gate 3 with the note no db test is affected by the changes since origin/milestone/shop-m1, and starts no fix round", async () => {
      const skipped: Gate = {
        allPass: false,
        head: HEAD0,
        gates: [{ number: 1, result: "PASS" }, { number: 3, result: "SKIPPED", note: "no db test is affected by the changes since origin/milestone/shop-m1" }, { number: 9, result: "PASS", note: "ork-scope: PASS, range origin/milestone/shop-m1...HEAD, 7 rules checked, 3 files", scopeLine: scopeJsonLine("origin/milestone/shop-m1...HEAD", ["lib/x.ts"]) }],
      };
      const { calls, result } = await run(githubArgs, { gates: [skipped] });
      expect(gateRunsOf(calls)[0].prompt).toContain('Report it as SKIPPED, with the note "no db test is affected by the changes since origin/milestone/shop-m1".');
      expect(result).toMatchObject({ rounds: 0, gates: skipped });
      expect(calls.some((call) => String(call.options.label).startsWith("fix round"))).toBe(false);
    });

    it("O2-2-AC1 every gate round of a build uses the same range and its own log and list file", async () => {
      const { calls } = await run(githubArgs, { gates: [fail, fail, pass] });
      const runs = gateRunsOf(calls);
      expect(runs).toHaveLength(3);
      runs.forEach((call, round) => {
        const roundLog = `/tmp/orkus-gate3-tree-round${round}.log`;
        expect(call.prompt).toContain(`${buildImpact}.`);
        expect(call.prompt).toContain(`node scripts/github/run-db-gate.mjs --log ${roundLog}. Choose no other log path.`);
        expect(call.prompt).toContain(`node scripts/github/run-db-gate.mjs --log ${roundLog} --list ${roundLog}.list.`);
        for (const other of [0, 1, 2].filter((n) => n !== round)) expect(call.prompt).not.toContain(`round${other}.log`);
      });
    });
  });

  it("O2-2-AC1 a build run without base keeps the full suite and never mentions the impact script", async () => {
    const { calls } = await run({}, { gates: [fail, pass] });
    expect(gateRunsOf(calls)).toHaveLength(2);
    for (const call of gateRunsOf(calls)) {
      expect(call.prompt).not.toContain("db-tests-by-impact");
      expect(call.prompt).not.toContain("by impact");
      expect(call.prompt).toContain("Gate 3 is the database suite (npm run test:db). It takes about 22 minutes");
      expect(call.prompt).not.toContain("--list");
    }
  });

  it("the gate result holds a note for each gate, and a SKIPPED gate 3 starts no fix round", async () => {
    const skipped: Gate = {
      allPass: false,
      head: HEAD0,
      gates: [{ number: 1, result: "PASS" }, { number: 3, result: "SKIPPED", note: "no db test is affected by the changes since 9c5f2d2" }, { number: 9, result: "PASS", note: "ork-scope: PASS, range 9c5f2d2...HEAD, 7 rules checked, 3 files", scopeLine: scopeJsonLine("9c5f2d2...HEAD", null) }],
    };
    const { calls, result } = await run(fixArgs, { gates: [skipped] });
    expect(result).toMatchObject({ rounds: 0, gates: skipped });
    expect(calls.some((call) => String(call.options.label).startsWith("fix round"))).toBe(false);
    expect(gateRunsOf(calls)[0].options.schema).toMatchObject({ properties: { gates: { items: { properties: { note: { type: "string" } } } } } });
  });
});

describe("ork-build gate 3 range in a gate fix round", () => {
  const H0 = "aaaaaaa1111111111111111111111111111111aa";
  const H1 = "bbbbbbb2222222222222222222222222222222bb";
  const H2 = "ccccccc3333333333333333333333333333333cc";
  const g3 = (head: string, result: string, treeStatus: string | null = ""): Gate => ({ allPass: false, head, ...(treeStatus === null ? {} : { treeStatus }), gates: [{ number: 3, result }, { number: 4, result: "FAIL" }] });
  const rangeOf = (prompt: string) => /db-tests-by-impact\.mjs (\S+?)\. Add no flag/.exec(prompt)![1];
  const promptsOf = async (args: Record<string, unknown>, gates: Gate[]) => gateRunsOf((await run(args, { gates })).calls).map((call) => call.prompt);
  const BUILD_RANGE = "origin/milestone/shop-m1...HEAD";

  it("ORK1-A1 gate 3 passed in round 0: round 1 starts at that head, and NONE is SKIPPED with the earlier PASS named", async () => {
    const prompts = await promptsOf(githubArgs, [g3(H0, "PASS"), pass]);
    expect(rangeOf(prompts[0])).toBe(BUILD_RANGE);
    expect(rangeOf(prompts[1])).toBe(`${H0}..HEAD`);
    expect(prompts[1]).toContain(`with the note "no db test is affected by the changes since ${H0} (gate 3 passed on ${H0} in round 0)"`);
    expect(prompts[0]).not.toContain("gate 3 passed on");
  });

  it("ORK1-A1 the same rule in fix mode: the start moves from the judged commit to the passing head", async () => {
    const prompts = await promptsOf(fixArgs, [g3(H0, "PASS"), pass]);
    expect(rangeOf(prompts[0])).toBe("9c5f2d2..HEAD");
    expect(rangeOf(prompts[1])).toBe(`${H0}..HEAD`);
  });

  it("ORK1-A3 gate 3 FAILED in the last round keeps the old start, in build mode and in fix mode", async () => {
    for (const [args, first] of [[githubArgs, BUILD_RANGE], [fixArgs, "9c5f2d2..HEAD"]] as const) {
      const prompts = await promptsOf(args, [g3(H0, "FAIL"), g3(H1, "FAIL"), pass]);
      expect(prompts.map(rangeOf)).toEqual([first, first, first]);
      expect(prompts[2]).not.toContain("gate 3 passed on");
    }
  });

  it("ORK1-A3 a PASS then a FAIL keeps the head of the PASS; a later PASS moves it; SKIPPED and BLOCKED never move it", async () => {
    const prompts = await promptsOf(githubArgs, [g3(H0, "PASS"), g3(H1, "FAIL"), g3(H1, "PASS"), pass]);
    expect(prompts.map(rangeOf)).toEqual([BUILD_RANGE, `${H0}..HEAD`, `${H0}..HEAD`, `${H1}..HEAD`]);
    const other = await promptsOf(githubArgs, [g3(H0, "SKIPPED"), g3(H1, "BLOCKED"), g3(H2, "FAIL"), pass]);
    expect(other.map(rangeOf)).toEqual(Array(4).fill(BUILD_RANGE));
  });

  it("ORK1-A3 a PASS answer with a head that is not a commit id does not move the start", async () => {
    const prompts = await promptsOf(githubArgs, [g3("not a sha", "PASS"), pass]);
    expect(prompts.map(rangeOf)).toEqual(Array(2).fill(BUILD_RANGE));
  });

  it("ORK1-F3 a PASS on a dirty tree, or with no tree status, does not move the start", async () => {
    const dirty = await promptsOf(githubArgs, [g3(H0, "PASS", " M lib/x.ts"), pass]);
    expect(dirty.map(rangeOf)).toEqual(Array(2).fill(BUILD_RANGE));
    const none = await promptsOf(githubArgs, [g3(H0, "PASS", null), pass]);
    expect(none.map(rangeOf)).toEqual(Array(2).fill(BUILD_RANGE));
    const clean = await promptsOf(githubArgs, [g3(H0, "PASS", ""), pass]);
    expect(clean.map(rangeOf)).toEqual([BUILD_RANGE, `${H0}..HEAD`]);
    expect(clean[0]).toContain("run git status --porcelain there and return its output, cut to 300 characters, as treeStatus");
  });

  it("ORK1-F3 a later dirty PASS keeps the earlier clean PASS as the start", async () => {
    const prompts = await promptsOf(githubArgs, [g3(H0, "PASS"), g3(H1, "PASS", "?? lib/new.ts"), pass]);
    expect(prompts.map(rangeOf)).toEqual([BUILD_RANGE, `${H0}..HEAD`, `${H0}..HEAD`]);
  });

  it("ORK1-A4 a build run with no base keeps the full suite in every round", async () => {
    const prompts = await promptsOf({}, [g3(H0, "PASS"), pass]);
    for (const prompt of prompts) expect(prompt).not.toContain("db-tests-by-impact");
  });
});

describe("ork-build gate 9 reads the raw JSON line in code", () => {
  const range = "origin/milestone/shop-m1...HEAD";
  const files = ["lib/x.ts"];
  const result9 = async (gate: Record<string, unknown>, args: Record<string, unknown> = githubArgs) => {
    const answer: Gate = { allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, { number: 9, result: "PASS", note: `ork-scope: PASS, range ${range}, 7 rules checked, 3 files`, ...gate } as Gate["gates"][number]] };
    const { result } = await run(args, { gates: [answer] });
    return { gate: (result.gates as Gate).gates.find((g) => g.number === 9)!, allPass: (result.gates as Gate).allPass };
  };

  it("ORK8-B1 plan fields only in the raw line (the note carries none) pass, also inside a code fence", async () => {
    const { gate, allPass } = await result9({ scopeLine: "Here is the line:\n```\n" + scopeJsonLine(range, files) + "\n```" });
    expect(gate.result).toBe("PASS");
    expect(allPass).toBe(true);
  });

  it("ORK8-B1 the final result line may come in scopeResult instead of the note", async () => {
    const { gate } = await result9({ note: "all fine", scopeResult: `ork-scope: PASS, range ${range}, 7 rules checked, 3 files`, scopeLine: scopeJsonLine(range, files) });
    expect(gate.result).toBe("PASS");
  });

  it("ORK8-B2 a missing line, a cut line and text with no JSON are BLOCKED, and allPass is false", async () => {
    const full = scopeJsonLine(range, files);
    for (const scopeLine of [undefined, "", "no json here", full.slice(0, full.length - 20), full.slice(0, full.length - 1)]) {
      const { gate, allPass } = await result9({ scopeLine });
      expect(gate.result, String(scopeLine)).toBe("BLOCKED");
      expect(gate.note).toContain("scope line check");
      expect(allPass).toBe(false);
    }
  });

  it("ORK8-B3 a line of another range is BLOCKED, in build mode and in fix mode", async () => {
    const other = await result9({ scopeLine: scopeJsonLine("origin/main...HEAD", files) });
    expect(other.gate.result).toBe("BLOCKED");
    expect(other.gate.note).toContain("the range of the JSON line");
    const fixNote = { note: "ork-scope: PASS, range 9c5f2d2...HEAD, 7 rules checked, 3 files" };
    const fixed = await result9({ ...fixNote, scopeLine: scopeJsonLine(range, null) }, fixArgs);
    expect(fixed.gate.result).toBe("BLOCKED");
    const ok = await result9({ ...fixNote, scopeLine: scopeJsonLine("9c5f2d2...HEAD", null) }, fixArgs);
    expect(ok.gate.result).toBe("PASS");
  });

  it("ORK8-B4 a plan hash or count of another plan in the raw line is BLOCKED; pass false with a PASS result is BLOCKED", async () => {
    for (const change of [{ planHash: listHash(["other.ts"]) }, { planCount: 2 }, { planHash: null, planCount: null }]) {
      expect((await result9({ scopeLine: scopeJsonLine(range, files, change) })).gate.result).toBe("BLOCKED");
    }
    expect((await result9({ scopeLine: scopeJsonLine(range, files, { pass: false }) })).gate.result).toBe("BLOCKED");
  });

  it("ORK8-F2 a gate 9 FAIL with a missing or cut line stays FAIL and starts the fix round, in build mode and in fix mode; a parsed line of another range still blocks it", async () => {
    const full = scopeJsonLine(range, files, { pass: false });
    for (const scopeLine of [undefined, "", full.slice(0, full.length - 10)]) {
      for (const [args, fixes] of [[githubArgs, 1], [fixArgs, 1]] as const) {
        const answer: Gate = { allPass: false, head: HEAD0, gates: [{ number: 1, result: "PASS" }, { number: 9, result: "FAIL", note: "ci-change: .github/x.yml", scopeLine } as Gate["gates"][number]] };
        const { result, calls } = await run(args, { gates: [answer, pass] });
        const first = (result.gates as Gate).gates.find((g) => g.number === 9)!;
        expect(first.result).toBe("PASS");
        expect(calls_fixRounds(calls), String(scopeLine)).toBe(fixes);
      }
    }
    const wrong = await result9({ result: "FAIL", note: "x", scopeLine: scopeJsonLine("origin/main...HEAD", files, { pass: false }) });
    expect(wrong.gate.result).toBe("BLOCKED");
  });

  it("ORK8-B5 the brief asks for scopeLine and scopeResult, and gate-runner.md says the same", async () => {
    const prompt = gateRunsOf((await run(githubArgs)).calls)[0].prompt;
    expect(prompt).toContain("in the field scopeLine of gate 9");
    expect(prompt).toContain("in the field scopeResult");
    const agent = readFileSync(path.resolve(__dirname, "../../.claude/agents/gate-runner.md"), "utf8");
    expect(agent).toContain("in the field `scopeLine` of gate 9");
    expect(agent).toContain("`scopeResult`");
    expect(agent).not.toContain("Copy `planHash`");
  });
});

describe("ork-build as a workflow script", () => {
  const text = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8");
  const metaText = text.slice(text.indexOf("export const meta = ") + "export const meta = ".length, text.indexOf("\n}\n") + 2);

  it("keeps meta a pure literal: strings, braces, brackets, commas and keys only", () => {
    const withoutStrings = metaText.replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
    expect(withoutStrings).toMatch(/^[\s{}[\],:'A-Za-z]*$/);
  });

  it("lists every phase that the script starts in meta, by the exact title, each with a detail", () => {
    const meta = new Function(`return ${metaText}`)() as { name: string; phases: { title: string; detail: string }[] };
    const used = [...text.matchAll(/\bphase\('([^']+)'\)/g), ...text.matchAll(/phase: '([^']+)'/g)].map((match) => match[1]);
    expect(meta.name).toBe("ork-build");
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

describe("ork-build product", () => {
  const line = (product: string) =>
    `Product: ${product}. Read the product context ${MAIN}/.claude/products/${product}.md first: it names the ADRs and specs to read, the money and email rules, the test data rules and the Garden facts of the product.\n`;

  it("PR-1: without the arg the product is shop: every brief but the gate runner's starts with the product line, and the result names it", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const { calls, result } = await run(args, { gates: [fail, pass] });
      expect(calls.length).toBeGreaterThanOrEqual(5);
      for (const call of calls) {
        if (call.options.agentType === "gate-runner") expect(call.prompt, String(call.options.label)).not.toContain("Product: ");
        else expect(call.prompt.startsWith(line("shop")), String(call.options.label)).toBe(true);
      }
      expect(result.product).toBe("shop");
    }
  });

  it("PR-2: product shop by name is the same run as no product", async () => {
    const named = await run({ ...githubArgs, product: "shop" }, { gates: [fail, pass] });
    const none = await run(githubArgs, { gates: [fail, pass] });
    expect(named.calls.map((call) => call.prompt)).toEqual(none.calls.map((call) => call.prompt));
  });

  it("PR-3: the shop briefs carry the money text of the shop row: the money review of the judge, the money rule of every engineer and the context file", async () => {
    const context = `${MAIN}/.claude/products/shop.md`;
    const built = await run({ ...githubArgs, risk: "high" }, { gates: [fail, pass], plan: { packages: [{ ...onePackage.packages[0], critical: true }] } });
    expect(judgeOf(built.calls)?.prompt).toContain(
      "Check correctness, security, RBAC, money rules (invoices stay the source of truth, no rounding drift, no double charge or double refund, idempotency of payment callbacks), consistency with ADRs and app patterns",
    );
    expect(judgeOf(built.calls)?.prompt).toContain(`Read the product context ${context} once: it names the ADR range and the money rules to check.`);
    expect(firstBuild(built.calls).prompt).toContain("Be extra careful: idempotency, access checks on every route, audit entries, the payment rules, refunds by credit note.");
    const gateFix = built.calls.find((call) => String(call.options.label).startsWith("fix round"));
    const judgeFix = judgeFixOf((await run(fixArgs)).calls);
    for (const call of [firstBuild(built.calls), gateFix, judgeFix]) {
      expect(call?.prompt).toContain("Money rules: follow the money rules of the product context. Refunds use credit notes. Keep the ledger rules of the existing invoice code.");
      expect(call?.prompt).toContain(`Besides, read the product context ${context} once: it names the ADR range and the money rules of the product.`);
    }
    // The gate fix check is a review too
    expect(rechecksOf(built.calls)[0].prompt).toContain(`Read the product context ${context} once: it names the ADR range and the money rules to check.`);
  });

  it("PR-6: product billing: every brief but the gate runner's starts with the billing product line, no brief contains undefined, and the judge and engineer briefs carry the billing money text", async () => {
    const context = `${MAIN}/.claude/products/billing.md`;
    const moneyReview = "Check correctness, security, RBAC, money rules (invoices stay the source of truth; no rounding drift,";
    const moneyBuild = "Money rules: invoices are the source of truth. Keep the ledger rules of the existing invoice code.";
    for (const args of [githubArgs, fixArgs]) {
      const { calls, result } = await run({ ...args, product: "billing", risk: "high" }, { gates: [fail, pass], plan: { packages: [{ ...onePackage.packages[0], critical: true }] } });
      expect(calls.length).toBeGreaterThanOrEqual(5);
      for (const call of calls) {
        expect(call.prompt, String(call.options.label)).not.toContain("undefined");
        if (call.options.agentType === "gate-runner") expect(call.prompt, String(call.options.label)).not.toContain("Product: ");
        else expect(call.prompt.startsWith(line("billing")), String(call.options.label)).toBe(true);
      }
      expect(result.product).toBe("billing");
      // The judge brief of a fix run is a re-check of the fixes, with no money review line
      if (args === githubArgs) expect(judgeOf(calls)?.prompt).toContain(moneyReview);
      if (args === githubArgs) expect(judgeOf(calls)?.prompt).toContain("no double charge or double refund, idempotency of payment recording and of repair or reconciliation runs;");
      if (args === githubArgs) expect(judgeOf(calls)?.prompt).not.toContain("payment callbacks");
      expect(judgeOf(calls)?.prompt).toContain(`Read the product context ${context} once: it names the ADR range and the money rules to check.`);
      const engineers = calls.filter((call) => /^(build|fix round|judge fix)/.test(String(call.options.label)));
      expect(engineers.length).toBeGreaterThanOrEqual(1);
      for (const call of engineers) expect(call.prompt, String(call.options.label)).toContain(moneyBuild);
    }
    const built = await run({ ...githubArgs, product: "billing", risk: "high" }, { gates: [fail, pass], plan: { packages: [{ ...onePackage.packages[0], critical: true }] } });
    expect(firstBuild(built.calls).prompt).toContain("Be extra careful: idempotency, access checks on every route, audit entries, invoices as the source of truth, no hand UPDATE on production data.");
    expect(firstBuild(built.calls).prompt).toContain(moneyBuild);
    // The shop money text stays out of a billing run
    for (const call of built.calls) expect(call.prompt, String(call.options.label)).not.toContain("Refunds use credit notes");
  });

  it.each([
    ["store", "args product must be one of shop, site, billing"],
    ["Shop", "args product must be one of shop, site, billing"],
    [7, "args product must be one of shop, site, billing"],
  ])("PR-4: refuses the product %s and runs no agent", async (product, message) => {
    const { result, calls } = await run({ ...githubArgs, product });
    expect(String(result.error)).toContain(message);
    expect(calls).toHaveLength(0);
  });

  it("PR-5: a product row that is ready but lacks a key of the shop row is refused, so no brief reads undefined (the real site row, with one key deleted)", async () => {
    // The key careful is renamed, so it is gone and the rest of the row stays
    const changed = source.replace("    careful: 'the price rules of the spec", "    carefulGone: 'the price rules of the spec");
    expect(changed).not.toBe(source);
    const flipped = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", changed));
    const calls: string[] = [];
    const result = await flipped({ ...baseArgs, ...githubArgs, product: "site" }, async (prompt: string) => (calls.push(prompt), null), parallel, () => {}, () => {});
    expect(String(result.error)).toContain("args product site: its row in the PRODUCTS table of this workflow is ready but lacks careful, so a brief would read undefined");
    expect(calls).toHaveLength(0);
  });

  // The shop row strings of the PRODUCTS table, as PR-3 has them: no site brief may carry one
  const SHOP_ROW = [
    "the payment rules, refunds by credit note",
    "money rules (invoices stay the source of truth, no rounding drift, no double charge or double refund, idempotency of payment callbacks)",
    "Money rules: follow the money rules of the product context. Refunds use credit notes. Keep the ledger rules of the existing invoice code.",
  ];
  const websiteArgs = { base: "origin/milestone/site-m1", branch: "slice/260-root-layouts", issue: 260, product: "site" };
  const WEBSITE_MONEY = "Money rules: the site shows prices and takes no payment. Every price comes from the catalog, never from page text.";
  const WEBSITE_JUDGE_MONEY = "Check correctness, security, RBAC, price rules (every price comes from the catalog, never from page text;";

  it("PR-6: a site run: every brief but the gate runner's starts with the site product line, the judge and engineer briefs carry the site money text and none of the shop row strings, and the result names site", async () => {
    const context = `${MAIN}/.claude/products/site.md`;
    const built = await run({ ...websiteArgs, risk: "high" }, { gates: [fail, pass], plan: { packages: [{ ...onePackage.packages[0], critical: true }] } });
    expect(built.calls.length).toBeGreaterThanOrEqual(5);
    expect(built.logs.join("\n")).not.toContain("Bad args");
    for (const call of built.calls) {
      if (call.options.agentType === "gate-runner") expect(call.prompt, String(call.options.label)).not.toContain("Product: ");
      else expect(call.prompt.startsWith(line("site")), String(call.options.label)).toBe(true);
      for (const text of SHOP_ROW) expect(call.prompt, `${String(call.options.label)}: ${text}`).not.toContain(text);
    }
    expect(built.result.product).toBe("site");
    expect(judgeOf(built.calls)?.prompt).toContain(WEBSITE_JUDGE_MONEY);
    expect(judgeOf(built.calls)?.prompt).toContain(`Read the product context ${context} once: it names the ADR range and the money rules to check.`);
    // The gate fix check is a review too: it names the site context, as in PR-3
    expect(rechecksOf(built.calls)[0].prompt).toContain(`Read the product context ${context} once: it names the ADR range and the money rules to check.`);
    expect(firstBuild(built.calls).prompt).toContain("Be extra careful: idempotency, access checks on every route, audit entries, the price rules of the spec, no invoice or payment change.");
    const gateFix = built.calls.find((call) => String(call.options.label).startsWith("fix round"));
    const fixed = await run({ ...websiteArgs, fix: fixOf() });
    for (const call of [firstBuild(built.calls), gateFix, judgeFixOf(fixed.calls)]) {
      expect(call?.prompt).toContain(WEBSITE_MONEY);
      expect(call?.prompt).toContain("Change no invoice, no payment flow and no email text.");
      expect(call?.prompt).toContain(`Besides, read the product context ${context} once: it names the ADR range and the money rules of the product.`);
    }
    // A fix run is a site run too
    for (const call of fixed.calls) {
      if (call.options.agentType !== "gate-runner") expect(call.prompt.startsWith(line("site")), String(call.options.label)).toBe(true);
      for (const text of SHOP_ROW) expect(call.prompt, `${String(call.options.label)}: ${text}`).not.toContain(text);
    }
    expect(fixed.result.product).toBe("site");
  });

  it("PR-7: the planner of a run with product site gets the site product line first, then the site spec and test plan", async () => {
    const slice = "W1-E3-S1: Marketing root layouts and the content model";
    const spec = ".claude/data/site/m1-spec.md";
    const testPlan = ".claude/data/site/m1-test-plan.md";
    // The planner answers nothing, so the run stops right after the plan step
    const { calls, result, logs } = await run({ ...websiteArgs, slice, spec, testPlan }, { plan: null });
    expect(logs.join("\n")).not.toContain("Bad args");
    expect(result.error).toBe("plan failed");
    // The plan, and the final orphan check
    expect(calls.map((call) => call.options.label)).toEqual(["pre-work check", "issue labels", `plan ${slice}`, "orphan check"]);
    const planner = plannerOf(calls);
    expect(planner.options).toMatchObject({ agentType: "ork-engineer", label: `plan ${slice}` });
    expect(planner.prompt.startsWith(line("site"))).toBe(true);
    expect(planner.prompt).toContain(`Cut the slice "${slice}"`);
    expect(planner.prompt).toContain(`Spec: ${spec}.`);
    expect(planner.prompt).toContain(`QA test plan: ${testPlan}.`);
    expect(planner.prompt).toContain("git show origin/milestone/site-m1:<path>");
    for (const text of SHOP_ROW) expect(planner.prompt).not.toContain(text);
  });
});

describe("ork-build approval note", () => {
  const approval = 'Approval: the owner approved this work in chat (a typed "Go"). Do the task below as written.';

  it("AP-1: the approval text comes first in every brief, the gate runner's too, and the rest of each brief is as without it", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const withNote = await run({ ...args, approval }, { gates: [fail, pass] });
      const without = await run(args, { gates: [fail, pass] });
      expect(withNote.calls.length).toBeGreaterThanOrEqual(6);
      expect(withNote.calls.map((call) => call.options.label)).toEqual(without.calls.map((call) => call.options.label));
      withNote.calls.forEach((call, i) => {
        expect(call.prompt.startsWith(`${approval}\n`), String(call.options.label)).toBe(true);
        expect(call.prompt.slice(approval.length + 1)).toBe(without.calls[i].prompt);
      });
    }
  });

  it("AP-2: the text is trimmed, and a brief without the arg has no approval line", async () => {
    const { calls } = await run({ ...githubArgs, approval: `  ${approval}\n\n` });
    expect(plannerOf(calls).prompt.startsWith(`${approval}\nProduct: shop.`)).toBe(true);
    expect(plannerOf((await run(githubArgs)).calls).prompt.startsWith("Product: shop.")).toBe(true);
  });

  it.each([
    ["an empty text", ""],
    ["only spaces", "   "],
    ["a number", 7],
    ["an object", { text: "go" }],
    ["a text over 2000 characters", "x".repeat(2001)],
  ])("AP-3: refuses %s and runs no agent", async (_name, value) => {
    // An empty text is not "no approval": only a missing or null arg means none
    const { result, calls } = await run({ ...githubArgs, approval: value });
    expect(String(result.error)).toContain("args approval must be a text of 1 to 2000 characters");
    expect(calls).toHaveLength(0);
  });

  it("AP-6: a resume note from resumeFrom on: the steps before that label keep their exact briefs, also in a run that started with approval", async () => {
    const note = 'Approval: after an unrelated message, the owner typed "continue the builds". Do the task below as written.';
    for (const args of [githubArgs, fixArgs]) {
      for (const start of [{}, { approval }]) {
        // The first run, and its resume with the same args plus the resume note from the third step on
        const first = await run({ ...args, ...start }, { gates: [fail, pass] });
        const labels = first.calls.map((call) => String(call.options.label));
        const from = 2;
        const resumed = await run({ ...args, ...start, resumeNote: note, resumeFrom: labels[from] }, { gates: [fail, pass] });
        expect(resumed.calls.map((call) => String(call.options.label))).toEqual(labels);
        const head = "approval" in start ? `${approval}\n` : "";
        resumed.calls.forEach((call, i) => {
          if (i < from) expect(call.prompt, `${JSON.stringify(start)} ${labels[i]}`).toBe(first.calls[i].prompt);
          else expect(call.prompt, `${JSON.stringify(start)} ${labels[i]}`).toBe(`${head}${note}\n${first.calls[i].prompt.slice(head.length)}`);
        });
        expect(resumed.logs.join("\n")).not.toContain("args resumeFrom");
      }
    }
  });

  it("AP-7: resumeNote and resumeFrom go together and need a text and a label; a label that no step has gives a warning", async () => {
    for (const [value, message] of [
      [{ resumeFrom: "gates round 1" }, "args resumeNote and resumeFrom go together"],
      [{ resumeNote: "go on" }, "args resumeNote and resumeFrom go together"],
      [{ resumeNote: "", resumeFrom: "gates round 1" }, "args resumeNote must be a text of 1 to 2000 characters"],
      [{ resumeNote: "go on", resumeFrom: "" }, "args resumeFrom must be the label of a step"],
      [{ resumeNote: "go on", resumeFrom: 3 }, "args resumeFrom must be the label of a step"],
      [{ approvalFrom: "gates round 1" }, ""],
    ] as const) {
      const { result, calls } = await run({ ...githubArgs, ...value });
      if (message === "") {
        // The old arg approvalFrom is gone: it changes nothing
        expect(result.error).toBeUndefined();
        for (const call of calls) expect(call.prompt.startsWith("Product: ") || call.options.agentType === "gate-runner").toBe(true);
        continue;
      }
      expect(String(result.error)).toContain(message);
      expect(calls).toHaveLength(0);
    }
    const { calls, logs } = await run({ ...githubArgs, resumeNote: "go on", resumeFrom: "no such step" });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.prompt).not.toContain("go on");
    expect(logs.join("\n")).toContain("Warning: no step has the label no such step (args resumeFrom), so no brief got the resume note.");
  });
});

describe("ork-build test slots", () => {
  const dbLog = "/tmp/orkus-dbtest-slice-12-m1-s1-schema.log";

  it("TS-1: every engineer runs its db tests through the gate script, which takes a slot, never with vitest and the db config", async () => {
    const built = await run(githubArgs, { gates: [fail, pass] });
    const engineers = [...buildsOf(built.calls), built.calls.find((call) => String(call.options.label).startsWith("fix round")), judgeFixOf((await run(fixArgs)).calls)];
    expect(engineers).toHaveLength(3);
    for (const call of engineers) {
      expect(call?.prompt).toContain(`through the gate script, which takes a test slot first: node scripts/github/run-db-gate.mjs --log ${dbLog} <files>.`);
      expect(call?.prompt).toContain("Never run vitest with vitest.db.config.ts yourself, and never npm run test:db: they take no slot");
      expect(call?.prompt).toContain(`then wait with this foreground shell call, with the timeout 600000: for i in $(seq 1 54); do grep -q "^EXIT=" ${dbLog} && break; sleep 10; done; tail -30 ${dbLog}.`);
      expect(call?.prompt).not.toMatch(/vitest run --config vitest\.db\.config/);
      // F8: an old EXIT= line of an earlier run is never read
      expect(call?.prompt).toContain(`Before each start, remove the old log: rm -f ${dbLog}. Start it in the background`);
    }
    // Without a branch the log path holds the slice
    expect(firstBuild((await run({})).calls).prompt).toContain("--log /tmp/orkus-dbtest-M1-S1-schema.log <files>");
  });

  it("TS-2: the 60 minutes of gate 3 count the run, not the wait for a slot, in the build mode and in the fix mode", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const prompt = gateRunsOf((await run(args)).calls)[0].prompt;
      expect(prompt).toContain("its last line is EXIT=<code> waited <w> min, ran <r> min.");
      expect(prompt).toContain("Before vitest starts, the script takes a test slot (at most 2 db suites at once on the Mac, and 1 while a Garden run is active): while it waits it writes WAIT lines, each ending with the minutes waited so far as (waited <m> min), and the line SLOT ... taken after waiting <m> min when it has one.");
      expect(prompt).toContain('Put the minutes of the EXIT line in the note of gate 3, for example "waited 3 min, ran 22 min".');
      expect(prompt).toContain("A wait for a test slot does not count in these 60 minutes: while the log shows WAIT lines and no SLOT line yet, allow up to 60 more minutes for the wait.");
      // F19: the limits come from the TIME line of the log, with no count of the polls
      expect(prompt).toContain('The script writes a line TIME waited <w> min, ran <r> min every minute, and the last line of each wait call shows the newest one.');
      expect(prompt).toContain('If the newest TIME line says waited 60 min or more and the log has no SLOT line, report gate 3 as BLOCKED with the note "no test slot after 60 minutes" and the last WAIT line, and stop nothing.');
      expect(prompt).toContain('If the newest TIME line says ran 60 min or more and the log still has no EXIT= line, report gate 3 as FAIL with the note "no EXIT line after 60 minutes", and stop nothing.');
      expect(prompt).toContain('When the log has no TIME line (an older gate script), count your wait calls instead: each one waits up to 9 minutes');
      expect(prompt).toContain('done; tail -5 ' + /--log (\S+?)\. /.exec(prompt)![1] + '; grep "^TIME " ');
    }
  });

  it("TS-3: the gate runner calls a db test container a leftover only when its pid is the pid of the VITEST line of its own log", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const call = gateRunsOf((await run(args)).calls)[0];
      const log = /--log (\S+?)\. /.exec(call.prompt)![1];
      expect(call.prompt).toContain(`find the test database container of your own run: run grep "^VITEST " ${log}. The line VITEST pid <pid> gives the pid of your vitest, and your container is named orkus-db-tests-<pid>-<time>.`);
      expect(call.prompt).toContain('List only that one: docker ps --filter name=orkus-db-tests-<pid>- --format "{{.Names}}". A name in that list is a leftover of your run: report it in the note of gate 3.');
      expect(call.prompt).toContain("Never call another db test container a leftover: it belongs to another run, often a live one in another worktree. Remove none.");
      expect(call.prompt).toContain('With no VITEST line (vitest never started, or the worktree has an older gate script), report no leftover, and add the note "own container not known" when the log has START lines.');
      // The old rule listed every db test container as a leftover
      expect(call.prompt).not.toContain("list leftover containers with docker ps --filter name=orkus-db-tests and report their names");
    }
  });

  it("TS-4: the gate runner and the engineer agent files hold the same rules", () => {
    const gateRunner = readFileSync(path.resolve(__dirname, "../../.claude/agents/gate-runner.md"), "utf8");
    expect(gateRunner).toContain("A wait for a test slot does not count in these 60 minutes: while the log shows `WAIT` lines and no `SLOT` line yet, allow up to 60 more minutes for the wait.");
    expect(gateRunner).toContain('gate 3 is BLOCKED with the note "no test slot after 60 minutes"');
    expect(gateRunner).toContain("If the newest `TIME` line says waited 60 min or more and the log has no `SLOT` line");
    expect(gateRunner).toContain("If the newest `TIME` line says ran 60 min or more and the log has no `EXIT=` line, gate 3 is FAIL");
    expect(gateRunner).toContain("a `TIME` line is no output of vitest");
    expect(gateRunner).toContain("the code right after `EXIT=` decides: 0 is PASS and any other code is FAIL.");
    expect(gateRunner).toContain('`docker ps --filter name=orkus-db-tests-<pid>- --format "{{.Names}}"`');
    expect(gateRunner).toContain("Never call another db test container a leftover");
    expect(gateRunner).not.toContain("list leftover containers with `docker ps --filter name=orkus-db-tests` and report their names");
    const engineer = readFileSync(path.resolve(__dirname, "../../.claude/agents/ork-engineer.md"), "utf8");
    expect(engineer).toContain("through the gate script: `node scripts/github/run-db-gate.mjs --log <log> <files>`");
    expect(engineer).toContain("Never run vitest with `vitest.db.config.ts` yourself, and never `npm run test:db`: they take no slot.");
  });
});

describe("ork-build compact reports", () => {
  const BUILD_DIR = "/tmp/orkus/shop/slice-12-m1-s1-schema/build";
  const FIX_DIR = "/tmp/orkus/shop/slice-12-m1-s1-schema/fix-9c5f2d2";
  const threePackages = {
    packages: [
      { id: "P1", title: "schema", kind: "logic", critical: true, files: ["lib/db/schema.ts"], read: ["spec 2.1"], acceptance: ["AC-1"], tests: ["S1-01"], brief: "Shared parts." },
      { id: "P2", title: "routes", kind: "logic", critical: false, files: ["app/api/x/route.ts"], read: ["spec 4"], brief: "Rules." },
    ],
    sharedNotes: "Call the helper slugOf.",
    report: `${BUILD_DIR}/plan.md`,
  };
  /** The report files that the briefs of a run name, in call order */
  const filesOf = (calls: Call[]) => calls.map((call) => /write (?:your full report|the plan with your reasons \([^)]*\)) to (\S+?\.md)/.exec(call.prompt)?.[1] ?? null);
  const long = (n: number) => "x".repeat(n);

  it("CR-1: every brief names its own report file in the folder of the run, outside the repo, and every schema requires report", async () => {
    const built = await run({ ...githubArgs, risk: "high" }, { gates: [fail, pass], plan: threePackages });
    expect(filesOf(built.calls)).toEqual([
      `${BUILD_DIR}/pre-work-check.md`,
      `${BUILD_DIR}/issue-labels.md`,
      `${BUILD_DIR}/plan.md`,
      `${BUILD_DIR}/build-1-P1-opus.md`,
      `${BUILD_DIR}/build-2-P2-sonnet.md`,
      `${BUILD_DIR}/risk-paths.md`,
      `${BUILD_DIR}/gates-round0.md`,
      `${BUILD_DIR}/judge.md`,
      `${BUILD_DIR}/security.md`,
      `${BUILD_DIR}/fix-round1.md`,
      `${BUILD_DIR}/gates-round1.md`,
      `${BUILD_DIR}/gate-fix-check.md`,
      `${BUILD_DIR}/orphan-check.md`,
    ]);
    const fixed = await run(fixArgs, { gates: [fail, pass] });
    expect(filesOf(fixed.calls)).toEqual([`${FIX_DIR}/pre-work-check.md`, `${FIX_DIR}/issue-labels.md`, `${FIX_DIR}/judge-fix.md`, `${FIX_DIR}/risk-paths.md`, `${FIX_DIR}/gates-round0.md`, `${FIX_DIR}/re-check.md`, `${FIX_DIR}/security-re-check.md`, `${FIX_DIR}/fix-round1.md`, `${FIX_DIR}/gates-round1.md`, `${FIX_DIR}/gate-fix-check.md`, `${FIX_DIR}/orphan-check.md`]);
    for (const call of [...built.calls, ...fixed.calls]) {
      const schema = call.options.schema as { required: string[] };
      expect(schema.required, String(call.options.label)).toContain("report");
      expect(call.prompt, String(call.options.label)).toMatch(/mkdir -p \/tmp\/orkus\/shop\/slice-12-m1-s1-schema\/(build|fix-9c5f2d2)\b/);
    }
    for (const call of built.calls.filter((c) => c.options.agentType !== "gate-runner" && !String(c.options.label).startsWith("plan"))) {
      expect(call.prompt, String(call.options.label)).toContain("Your answer is only a short summary, under 5000 characters in all");
    }
  });

  it("CR-2: the planner writes only its report and returns the full plan, and the engineers still get their full package", async () => {
    const { calls } = await run(githubArgs, { plan: threePackages });
    expect(plannerOf(calls).prompt).toContain("Return the plan in the schema in full, as before, because the workflow builds the briefs of the engineers from it");
    expect(buildsOf(calls)[0].prompt).toContain(`Your package: ${JSON.stringify(threePackages.packages[0])}`);
    expect(buildsOf(calls)[1].prompt).toContain("Shared notes from the planner: Call the helper slugOf.");
  });

  it("CR-3: the result holds only summaries and paths: the plan without briefs, and each package without its notes", async () => {
    const { result } = await run(githubArgs, {
      plan: threePackages,
      builds: [
        { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes: "P1 made slugOf", testsAdded: ["S1-01"], gateResults: "all pass", openRisks: ["r1"], report: `${BUILD_DIR}/build-1-P1-sonnet.md` },
        { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes: "P2 done", report: `${BUILD_DIR}/build-2-P2-sonnet.md` },
      ],
    });
    expect(result.reports).toBe(BUILD_DIR);
    expect(result.build).toEqual({
      worktree: "/work/tree",
      branch: "slice/12-m1-s1-schema",
      plan: {
        report: `${BUILD_DIR}/plan.md`,
        packages: [
          { id: "P1", title: "schema", kind: "logic", critical: true },
          { id: "P2", title: "routes", kind: "logic", critical: false },
        ],
      },
      packages: [
        { id: "P1", report: `${BUILD_DIR}/build-1-P1-sonnet.md`, testsAdded: ["S1-01"], gateResults: "all pass", openRisks: ["r1"] },
        { id: "P2", report: `${BUILD_DIR}/build-2-P2-sonnet.md`, testsAdded: undefined, gateResults: undefined, openRisks: undefined },
      ],
    });
    // An escalation keeps the compact plan too
    const escalated = await run(githubArgs, { plan: { packages: [], escalate: true, escalateReason: "touches RBAC", report: "/r/plan.md" } });
    expect(escalated.result.plan).toEqual({ report: "/r/plan.md", packages: [] });
  });

  it("CR-4: the gate fix engineer gets the path of the report of the gate runner", async () => {
    const withReport = { ...fail, report: `${BUILD_DIR}/gates-round0.md` };
    const { calls } = await run(githubArgs, { gates: [withReport, pass] });
    const gateFix = calls.find((call) => String(call.options.label).startsWith("fix round"))!;
    expect(gateFix.prompt).toContain(`The full output of each failed gate is in the report of the gate runner, ${BUILD_DIR}/gates-round0.md. If that file is missing, or it holds no output of a failed gate, run that gate again in the worktree to see its output. For gate 3, run only the failing db test files that its tail names, through the gate script as the rule "Database tests" below says, never the whole db suite. Failures:`);
    // F17: the rule that the sentence names comes after it, in the same brief
    const rule = gateFix.prompt.indexOf("Database tests: run only the db test files you add or change");
    expect(rule).toBeGreaterThan(gateFix.prompt.indexOf("For gate 3, run only the failing db test files"));
    expect(gateFix.prompt.slice(rule)).toContain("node scripts/github/run-db-gate.mjs --log /tmp/orkus-dbtest-");
    expect(gateFix.options.schema).toMatchObject({ required: ["summary", "report"] });
  });


  it("CR-5: a result copy over 5000 characters is cut at word ends, the fix first and the problem last, with where and evidence whole", async () => {
    const words = (n: number, seed: string) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n).trim();
    const where = "app/api/v1/manage/shop/orders/[orderId]/items/[itemId]/route.ts:142 and lib/shop/orders.ts:88";
    const finding = (id: string) => ({ id, severity: "HIGH", where, problem: words(230, "the route reads the round without the staff check"), evidence: words(120, "git show REVIEWED:lib/shop/x.ts line 40"), fix: words(900, "add requirePermission before the read") });
    const judge = { verdict: "NEEDS FIXES", reviewedHead: HEAD0, findings: ["F1", "F2", "F3", "F4", "F5", "F6", "F7"].map(finding), report: `${BUILD_DIR}/judge.md` };
    const { result, logs } = await run(githubArgs, { judge });
    const fitted = result.judge as typeof judge;
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(5000);
    expect(fitted).toMatchObject({ verdict: "NEEDS FIXES", reviewedHead: HEAD0, report: `${BUILD_DIR}/judge.md` });
    // Every finding stays, with its id, where and evidence whole, and cutting the fix was enough: every problem is whole
    expect(fitted.findings.map((f) => [f.id, f.severity, f.where, f.evidence, f.problem])).toEqual(judge.findings.map((f) => [f.id, f.severity, f.where, f.evidence, f.problem]));
    // The fix is cut at the end of a word
    expect(fitted.findings[0].fix).toMatch(/^(add requirePermission before the read )*add( requirePermission( before( the( read)?)?)?)? \[cut: see the report file\]$/);
    expect(logs.join("\n")).toMatch(/The result copy of the judge had \d+ characters, above the limit of 5000: texts were cut at a word or a line end, the fix and the tail first and the problem last, and it now has \d+\. The full report is in \/tmp\/orkus\/shop\/slice-12-m1-s1-schema\/build\/judge\.md\./);
    // A result copy under the limit is left as it is
    const small = { verdict: "APPROVED", findings: [{ severity: "LOW", where: "a", problem: long(800) }], report: `${BUILD_DIR}/judge.md` };
    expect((await run(githubArgs, { judge: small })).result.judge).toEqual(small);
  });

  it("CR-7: when cutting the fix is not enough the problem is cut too, last, and a tail keeps its end from the start of a line", async () => {
    const words = (n: number, seed: string) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n).trim();
    const judge = { verdict: "NEEDS FIXES", findings: Array.from({ length: 10 }, (_, i) => ({ id: `F${i + 1}`, severity: "MEDIUM", where: `lib/x${i}.ts:1`, problem: words(1200, "a long problem text"), fix: words(600, "a long fix text") })), report: `${BUILD_DIR}/judge.md` };
    const tail = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the failing test output, with some words`).join("\n");
    const gateFail: Gate = { allPass: false, head: HEAD0, gates: [{ number: 2, result: "FAIL", tail: `${tail}\n${tail}\n${tail}` }], report: `${BUILD_DIR}/gates-round0.md` };
    const { result } = await run(githubArgs, { judge, gates: [gateFail, { ...pass, report: `${BUILD_DIR}/gates-round1.md` }] });
    const fitted = result.judge as typeof judge;
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(5000);
    expect(fitted.findings[0].fix).toMatch(/ \[cut: see the report file\]$/);
    // The problem is cut at the end of a whole word of the text
    const kept = fitted.findings[0].problem.replace(/ \[cut: see the report file\]$/, "");
    expect(kept).not.toBe(fitted.findings[0].problem);
    expect(judge.findings[0].problem.startsWith(kept)).toBe(true);
    expect(judge.findings[0].problem[kept.length]).toBe(" ");
    // The gates of the last round passed, so the result copy of the gates is small; the tail rule is checked on the guard of a
    // failing round in CR-8
    expect(result.gates).toMatchObject({ allPass: true });
  });

  it("CR-6: with long answers from every agent, no summary in the result is over 5000 characters", async () => {
    const huge = long(20000);
    const { result } = await run({ ...githubArgs }, {
      gates: [{ ...fail, gates: [{ number: 4, result: "FAIL", tail: huge, note: huge }], report: "/r/g0.md" }, { ...pass, report: "/r/g1.md" }],
      plan: threePackages,
      builds: [0, 1].map(() => ({ worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes: huge, gateResults: huge, testsAdded: ["S1-01"], openRisks: [huge, huge], report: "/r/b.md" })),
      judge: { verdict: "APPROVED", findings: [{ severity: "LOW", where: "a", problem: huge, fix: huge }], report: "/r/j.md" },
      recheck: { verdict: "APPROVED", findings: [{ severity: "LOW", where: "b", problem: huge }], report: "/r/c.md" },
    });
    const build = result.build as { plan: unknown; packages: unknown[] };
    for (const [name, part] of [["gates", result.gates], ["judge", result.judge], ["recheck", result.recheck], ["plan", build.plan], ...build.packages.map((p, i) => [`package ${i + 1}`, p])] as [string, unknown][]) {
      expect(JSON.stringify(part).length, name).toBeLessThanOrEqual(5000);
    }
  });

  it("CR-8: a tail in the result copy keeps its end, from the start of a line, also with three failed gates", async () => {
    const lines = Array.from({ length: 180 }, (_, i) => `line ${i + 1} of the failing test output, with some words`);
    const failing: Gate = { allPass: false, head: HEAD0, gates: [{ number: 2, result: "FAIL", tail: lines.join("\n") }], report: `${BUILD_DIR}/gates-round3.md` };
    const { result } = await run(githubArgs, { gates: [failing, failing, failing, failing] });
    const tail = (result.gates as Gate).gates[0].tail as string;
    expect(JSON.stringify(result.gates).length).toBeLessThanOrEqual(5000);
    expect(tail.startsWith("[cut: see the report file] line ")).toBe(true);
    expect(tail.endsWith(lines[lines.length - 1])).toBe(true);
    // The cut falls between two lines, never inside one
    const firstKept = tail.slice("[cut: see the report file] ".length).split("\n")[0];
    expect(lines).toContain(firstKept);
    // Three failed gates with long tails in the last round, as in a run that never passes: each tail keeps its end
    const probeTail = `${Array.from({ length: 60 }, (_, i) => `lib/shop/x${i}.test.ts > case ${i}: expected 200 to be 403 at line ${i + 10}`).join("\n")}\nTests  3 failed | 9744 passed (9747)\nEXIT CODE 1`;
    const three: Gate = { allPass: false, head: HEAD0, gates: [2, 4, 5].map((number) => ({ number, result: "FAIL", tail: probeTail })), report: `${BUILD_DIR}/gates-round3.md` };
    const gates = (await run(githubArgs, { gates: [three, three, three, three] })).result.gates as Gate;
    expect(JSON.stringify(gates).length).toBeLessThanOrEqual(5000);
    // gate 9 (a PASS the fixture adds) is no failed gate
    const failed = gates.gates.filter((gate) => gate.number !== 9);
    expect(failed).toHaveLength(3);
    for (const gate of failed) {
      expect(String(gate.tail)).toMatch(/^\[cut: see the report file\] lib\/shop\/x\d+\.test\.ts > case \d+: /);
      expect(String(gate.tail).endsWith("\nTests  3 failed | 9744 passed (9747)\nEXIT CODE 1")).toBe(true);
    }
  });

  it("CR-9: the next package reads the whole notes of the one before it and the path of its report, even when its result copy is cut", async () => {
    const words = (n: number, seed: string) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n).trim();
    const notes = `P1 made the helper roundSeatsLeft(roundId, tx) in lib/shop/seats.ts; P2 must call it inside the same transaction. ${words(700, "more names")}`;
    const risks = Array.from({ length: 12 }, () => words(500, "an open risk about the seat count under load"));
    const twoPackages = { packages: [onePackage.packages[0], { ...onePackage.packages[0], id: "P2", title: "the second" }], report: `${BUILD_DIR}/plan.md` };
    const { calls, result, logs } = await run(githubArgs, {
      plan: twoPackages,
      builds: [
        { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes, openRisks: risks, report: `${BUILD_DIR}/build-1-P1-sonnet.md` },
        { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes: "done", report: `${BUILD_DIR}/build-2-P2-sonnet.md` },
      ],
    });
    const second = buildsOf(calls)[1].prompt;
    expect(second).toContain(`Notes from the earlier packages:\nP1: ${notes}\nThe full reports of the earlier packages: P1 ${BUILD_DIR}/build-1-P1-sonnet.md.\n`);
    // Only the result copy of the package is cut
    const entry = (result.build as { packages: { openRisks: string[] }[] }).packages[0];
    expect(JSON.stringify(entry).length).toBeLessThanOrEqual(5000);
    expect(entry.openRisks).toHaveLength(12);
    expect(logs.join("\n")).toContain("The result copy of package P1 had");
  });

  it("CR-10: the gate fix engineer gets the whole failed gates, even when the result copy of the gates is cut", async () => {
    const tail = Array.from({ length: 200 }, (_, i) => `error ${i + 1}: lib/x.ts(${i}, 4): Type 'string' is not assignable`).join("\n");
    const failing: Gate = { allPass: false, head: HEAD0, gates: [{ number: 5, result: "FAIL", tail }], report: `${BUILD_DIR}/gates-round0.md` };
    const { calls } = await run(githubArgs, { gates: [failing, failing, failing, failing] });
    const fixes = calls.filter((call) => String(call.options.label).startsWith("fix round"));
    expect(fixes).toHaveLength(3);
    for (const call of fixes) expect(call.prompt).toContain(`Failures:\n${JSON.stringify(failing.gates)}\n`);
  });

  it("CR-11: a summary that names another report file, or none, gives a warning", async () => {
    const { logs } = await run(githubArgs, { build: { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes: "n", report: "/elsewhere/p1.md" } });
    expect(logs.join("\n")).toContain(`Warning: package P1 named the report file /elsewhere/p1.md, not ${BUILD_DIR}/build-1-P1-sonnet.md as the brief said.`);
    expect(logs.join("\n")).toContain(`Warning: the judge named no report file. The brief named ${BUILD_DIR}/judge.md.`);
    const right = await run(githubArgs, { build: { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes: "n", report: `${BUILD_DIR}/build-1-P1-sonnet.md` } });
    expect(right.logs.join("\n")).not.toContain("Warning: package P1 named");
  });

  it("CR-12: the problems stay whole when cutting them cannot bring the result copy under the limit, and a cut problem keeps 200 characters", async () => {
    const words = (n: number, seed: string) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n).trim();
    const usual = (count: number) => ({
      verdict: "NEEDS FIXES",
      reviewedHead: HEAD0,
      report: `${BUILD_DIR}/judge.md`,
      findings: Array.from({ length: count }, (_, i) => ({ id: `F${i + 1}`, severity: "MEDIUM", where: `lib/shop/rounds/seat-count-${i}.ts:${100 + i}`, problem: words(230, "the route reads the round without the staff check"), evidence: words(120, "git show REVIEWED:lib/shop/x.ts line 40"), fix: words(150, "add requirePermission before the read") })),
    });
    for (const count of [10, 14, 20]) {
      const judge = usual(count);
      const { result, logs } = await run(githubArgs, { judge });
      const fitted = result.judge as typeof judge;
      expect(fitted.findings.map((f) => f.problem), String(count)).toEqual(judge.findings.map((f) => f.problem));
      expect(logs.join("\n")).toContain("and every problem stays whole because cutting them could not bring it under the limit");
    }
    // When the cut helps, a cut problem keeps at least 200 characters before the mark, also when a long word comes before
    // the 200th character: then the cut is at the cap, inside the word
    const longWord = `${words(150, "the route")} ${"lib/shop/rounds/".repeat(20)} ${words(900, "a long problem text")}`;
    for (const problem of [words(1200, "a long problem text"), longWord]) {
      const judge = { verdict: "NEEDS FIXES", findings: Array.from({ length: 10 }, (_, i) => ({ id: `F${i + 1}`, severity: "MEDIUM", where: `lib/x${i}.ts:1`, problem, fix: words(600, "a long fix text") })), report: `${BUILD_DIR}/judge.md` };
      const cut = (await run(githubArgs, { judge })).result.judge as typeof judge;
      expect(JSON.stringify(cut).length).toBeLessThanOrEqual(5000);
      for (const f of cut.findings) {
        const kept = f.problem.replace(/ \[cut: see the report file\]$/, "");
        expect(kept).not.toBe(f.problem);
        expect(kept.length).toBeGreaterThanOrEqual(200);
        expect(problem.startsWith(kept)).toBe(true);
      }
    }
  });

  it("CR-13: two spellings of the same report file give no warning: /private/tmp for /tmp, and . or .. parts", async () => {
    for (const report of [`/private${BUILD_DIR}/build-1-P1-sonnet.md`, `${BUILD_DIR}/../build/./build-1-P1-sonnet.md`]) {
      const { logs } = await run(githubArgs, { build: { worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes: "n", report } });
      expect(logs.join("\n"), report).not.toContain("Warning: package P1 named");
    }
  });
});

describe("ork-build refuses bad args and runs no agent", () => {
  const bad: [string, Record<string, unknown>, string][] = [
    ["base without branch", { base: "origin/milestone/shop-m1" }, "base and branch go together"],
    ["branch without base", { branch: "slice/12-x" }, "base and branch go together"],
    ["the branch main", { base: "origin/main", branch: "main" }, "must not be main or a milestone branch"],
    ["a milestone branch", { base: "origin/main", branch: "milestone/shop-m2" }, "must not be main or a milestone branch"],
    ["a branch with a space", { base: "origin/main", branch: "slice/x y" }, "branch is not a plain branch name"],
    ["a branch with a shell character", { base: "origin/main", branch: "slice/x;rm" }, "branch is not a plain branch name"],
    ["a branch that starts with a dash", { base: "origin/main", branch: "--force" }, "branch is not a plain branch name"],
    ["a base with two dots", { base: "origin/main..x", branch: "slice/12-x" }, "base is not a plain branch name"],
    ["an issue of zero", { ...githubArgs, issue: 0 }, "issue must be a positive whole number"],
    ["an issue that is text", { ...githubArgs, issue: "abc" }, "issue must be a positive whole number"],
    ["a negative issue", { ...githubArgs, issue: -3 }, "issue must be a positive whole number"],
    ["a fractional issue", { ...githubArgs, issue: 1.5 }, "issue must be a positive whole number"],
    ["fix without base and branch", { fix: fixOf() }, "fix needs base and branch"],
    ["fix as text", { ...githubArgs, fix: "wf_ab12-1" }, "fix must be an object"],
    ["fix as a list", { ...githubArgs, fix: [] }, "fix must be an object"],
    ["a fix worktree that is the main tree", { ...githubArgs, fix: fixOf({ worktree: MAIN }) }, "fix.worktree must be a worktree under"],
    ["a fix worktree that climbs out", { ...githubArgs, fix: fixOf({ worktree: `${MAIN}/.claude/worktrees/../..` }) }, "fix.worktree must be a worktree under"],
    ["a fix worktree with a shell character", { ...githubArgs, fix: fixOf({ worktree: `${MAIN}/.claude/worktrees/x;rm` }) }, "fix.worktree must be a worktree under"],
    ["a findings file that is not JSON", { ...githubArgs, fix: fixOf({ findingsFile: "/private/tmp/f.md" }) }, "fix.findingsFile must be the absolute path"],
    ["a relative findings file", { ...githubArgs, fix: fixOf({ findingsFile: "f.json" }) }, "fix.findingsFile must be the absolute path"],
    ["a judged head that is not a sha", { ...githubArgs, fix: fixOf({ judgedHead: "HEAD~1" }) }, "fix.judgedHead must be a commit sha"],
    ["no judged head", { ...githubArgs, fix: fixOf({ judgedHead: undefined }) }, "fix.judgedHead must be a commit sha"],
  ];
  for (const [name, args, message] of bad) {
    it(name, async () => {
      const { result, calls } = await run(args);
      expect(String(result.error)).toContain(message);
      expect(result).toMatchObject({ worktree: null, branch: null, rounds: 0 });
      expect(calls).toHaveLength(0);
    });
  }
});

describe("ork-build step labels", () => {
  it("LB-1: every step label of a run is unique, so resumeFrom names one step: build mode with an Opus rerun and three gate fix rounds, and fix mode", async () => {
    const twoPackages = {
      packages: [
        { id: "P1", title: "schema", kind: "logic", critical: false, files: ["lib/db/schema.ts"], read: [], brief: "Shared parts." },
        { id: "P2", title: "routes", kind: "logic", critical: true, files: ["app/api/v1/x/route.ts"], read: [], brief: "Rules." },
      ],
    };
    const done = (notes: string) => ({ worktree: "/work/tree", branch: "slice/12-m1-s1-schema", notes });
    const build = await run(
      { ...githubArgs, risk: "high" },
      {
        plan: twoPackages,
        builds: [{ ...done("n1"), escalate: true, escalateReason: "found an access rule" }, done("n1"), done("n2")],
        gates: [fail, fail, fail, fail],
        judge: { verdict: "NEEDS FIXES", findings: [{ id: "F1", severity: "MEDIUM", where: "lib/x.ts:1", problem: "p", fix: "f" }] },
      },
    );
    const fixed = await run(fixArgs, { gates: [fail, fail, pass] });
    const runs: [string, Call[], string[]][] = [
      ["build", build.calls, ["plan M1-S1 schema", "build P1 M1-S1 schema", "build P1 M1-S1 schema on Opus", "build P2 M1-S1 schema", "gates round 0", "judge M1-S1 schema", "fix round 3", "gates round 3", "gate fix check M1-S1 schema"]],
      ["fix", fixed.calls, ["judge fix M1-S1 schema", "gates round 0", "fix round 2", "gates round 2", "re-check M1-S1 schema", "gate fix check M1-S1 schema"]],
    ];
    for (const [name, calls, must] of runs) {
      const labels = calls.map((call) => String(call.options.label));
      expect(labels.filter((label, i) => labels.indexOf(label) !== i), name).toEqual([]);
      for (const label of must) expect(labels, name).toContain(label);
    }
    // The rerun on Opus is the package of the first label, on Opus
    const rerun = build.calls.find((call) => call.options.label === "build P1 M1-S1 schema on Opus")!;
    expect(rerun.options.model).toBe("opus");
    expect(build.calls.find((call) => call.options.label === "build P1 M1-S1 schema")!.options.model).toBe("sonnet");
  });
});

describe("a stub product is refused", () => {
  it("PR-S1: a copy of the workflow with the billing row set to ready: false refuses billing with the stub message before any agent runs, and the real file stays ready", async () => {
    const real = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8");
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

describe("ork-build final orphan check", () => {
  const BUILD_DIR = "/tmp/orkus/shop/slice-12-m1-s1-schema/build";
  const FIX_DIR = "/tmp/orkus/shop/slice-12-m1-s1-schema/fix-9c5f2d2";
  const COMMAND = `node ${MAIN}/scripts/github/orphan-check.mjs --root ${MAIN}`;
  const many = (count: number) => ({ packages: Array.from({ length: count }, (_, i) => ({ id: "P" + (i + 1), title: "t", kind: "logic", critical: false, files: ["f"], read: [], brief: "b" })) });

  it("OW-1: a build run ends with exactly one orphan check: gate runner, haiku, low, phase Orphan check, the script of the main tree over the main tree", async () => {
    const { calls, result } = await run(githubArgs);
    const checks = orphanChecksOf(calls);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toBe(calls[calls.length - 1]);
    expect(checks[0].options).toMatchObject({ agentType: "gate-runner", model: "haiku", effort: "low", phase: "Orphan check", label: "orphan check" });
    expect(checks[0].prompt).toContain(`unset NODE_OPTIONS; ${COMMAND}`);
    expect(checks[0].prompt).toContain(`write your full report to ${BUILD_DIR}/orphan-check.md`);
    expect(checks[0].prompt).toContain("do not stop, kill or fix anything yourself");
    expect((checks[0].options.schema as { required: string[] }).required).toEqual(["stopped", "left", "errors", "report"]);
    expect(result.orphans).toEqual(noOrphans);
    expect(result).toMatchObject({ gates: { allPass: true }, judge: { verdict: "APPROVED" } });
  });

  it("OW-2: the fix mode and every early return after an agent ran end with the orphan check, and an arg error runs none", async () => {
    const cases: [string, Record<string, unknown>, RunOptions, Record<string, unknown>, string][] = [
      ["fix mode", fixArgs, {}, { mode: "fix" }, FIX_DIR],
      ["judge fix failed", fixArgs, { judgeFix: null }, { error: "judge fix failed" }, FIX_DIR],
      ["plan failed", githubArgs, { plan: null }, { error: "plan failed" }, BUILD_DIR],
      ["escalate", githubArgs, { plan: { packages: [], escalate: true, escalateReason: "touches RBAC" } }, { escalate: true }, BUILD_DIR],
      ["too many packages", githubArgs, { plan: many(5) }, { error: "plan has 5 packages" }, BUILD_DIR],
      ["package failed", githubArgs, { build: null }, { error: "package P1 failed" }, BUILD_DIR],
      ["package escalates", githubArgs, { build: { worktree: "/work/tree", branch: "b", escalate: true, escalateReason: "touches money" } }, { escalate: true, escalateReason: "touches money" }, BUILD_DIR],
    ];
    for (const [name, args, options, expected, dir] of cases) {
      const { calls, result } = await run(args, options);
      expect(result, name).toMatchObject(expected);
      expect(orphanChecksOf(calls), name).toHaveLength(1);
      expect(calls[calls.length - 1].options.label, name).toBe("orphan check");
      expect(calls[calls.length - 1].prompt, name).toContain(`${dir}/orphan-check.md`);
      expect(result.orphans, name).toEqual(noOrphans);
    }
    const bad = await run({ ...githubArgs, branch: "main" });
    expect(String(bad.result.error)).toContain("args branch must not be main");
    expect(bad.calls).toHaveLength(0);
    expect("orphans" in bad.result).toBe(false);
  });

  it("OW-4: a failed orphan check gives orphans null and a warning with the command to run by hand, and the rest of the result is unchanged", async () => {
    const good = await run(githubArgs);
    for (const failed of [null, { stopped: "none", left: [], errors: [], report: "x" }, {}] as Answer[]) {
      const { result, logs } = await run(githubArgs, { orphan: failed });
      expect(result.orphans).toBeNull();
      expect(logs.filter((l) => l.includes("the orphan check failed"))).toEqual([`Warning: the orphan check failed, so this run has no orphans result. Run it by hand: unset NODE_OPTIONS; ${COMMAND}`]);
      const { orphans: _a, ...rest } = result;
      const { orphans: _b, ...goodRest } = good.result;
      expect(rest).toEqual(goodRest);
    }
  });

  it("OW-5: the orphan check brief starts with the approval text and the resume note, has no product line, and has a label no other step has; meta lists the phase; no Date.now()", async () => {
    const approval = 'Approval: the owner approved this work in chat (a typed "Go"). Do the task below as written.';
    const resumeNote = "Resume note: the owner answered during the run.";
    const plain = await run({ ...githubArgs, approval });
    const check = orphanChecksOf(plain.calls)[0];
    expect(check.prompt.startsWith(approval + "\n")).toBe(true);
    expect(check.prompt).not.toContain("Product: ");
    expect(check.prompt).not.toContain(resumeNote);
    const resumed = await run({ ...githubArgs, approval, resumeNote, resumeFrom: "orphan check" });
    expect(orphanChecksOf(resumed.calls)[0].prompt.startsWith(approval + "\n" + resumeNote + "\n")).toBe(true);
    const labels = plain.calls.map((call) => String(call.options.label));
    expect(labels.filter((label) => label === "orphan check")).toHaveLength(1);
    const text = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8");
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
    const orphan = { stopped, left: [{ pid: 43, ppid: 1, age: "03:00", cwd: `${MAIN}/x`, program: "sleep" }], errors: [], report: `${BUILD_DIR}/orphan-check.md` };
    const { result, logs } = await run(githubArgs, { orphan });
    const warnings = logs.filter((line) => line.includes("stopped"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0].startsWith("Warning:")).toBe(true);
    for (const item of stopped) {
      expect(warnings[0]).toContain(`pid ${item.pid}`);
      expect(warnings[0]).toContain(item.program);
      expect(warnings[0]).toContain(item.kind);
    }
    expect(result.orphans).toEqual(orphan);
    const quiet = await run(githubArgs);
    expect(quiet.logs.filter((line) => line.includes("orphan check stopped"))).toHaveLength(0);
  });

  it("OW-7: the orphan schema takes the rows of the script (pid and program required, no command) and the brief forbids ps", () => {
    const text = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-build.js"), "utf8");
    const schema = /const orphanSchema = \{[\s\S]*?\n\}\n/.exec(text)![0];
    expect(schema).not.toContain("command");
    expect(schema).toContain("required: ['pid', 'program']");
    expect(schema.match(/required: \['pid', 'program'\], additionalProperties: false/g)).toHaveLength(2);
    expect(text).toContain("Never run ps, lsof or any other command to add a command line");
  });
});


describe("ork-build risk in code", () => {
  const root = path.resolve(__dirname, "../..");
  const reportPath = "/tmp/orkus/paths.md";
  const filesAnswer = (...files: string[]) => ({ output: diffPathsLine(files), report: reportPath });
  const labelsOf = (calls: Call[]) => calls.map((call) => String(call.options.label)).filter((name) => name !== "pre-work check");
  const riskOf = (result: Record<string, unknown>) => result.risk as { given: string; issueLabels: string[] | null; issueHigh: boolean; paths: Record<string, string[]> | null; effective: string; reasons: string[] };
  const pathsNodeOf = (calls: Call[]) => calls.find((call) => call.options.label === "risk paths")!;
  const labelNodeOf = (calls: Call[]) => calls.find((call) => call.options.label === "issue labels")!;
  /** The glob function of the workflow, cut out of its source */
  const globMatch = (() => {
    const start = source.indexOf("function globMatch(");
    expect(start).toBeGreaterThan(-1);
    return new Function(`${source.slice(start, source.indexOf("\n}\n", start) + 2)}\nreturn globMatch`)() as (glob: string, file: string) => boolean;
  })();

  it("O2-1-AC1-1: an issue with the label risk:high run at risk normal is refused in build mode and in fix mode, with only the label node and the orphan check run", async () => {
    for (const [name, args] of [["build", githubArgs], ["fix", fixArgs]] as const) {
      const { result, calls } = await run(args, { labels: ["type:chore", "risk:high"] });
      expect(result.error, name).toBe("issue #12 has the label risk:high, but the run has risk normal: run it again with risk high");
      expect(labelsOf(calls), name).toEqual(["issue labels", "orphan check"]);
      expect(result, name).toMatchObject({ worktree: null, branch: null, gates: null, judge: null, rounds: 0 });
      expect(riskOf(result), name).toMatchObject({ given: "normal", issueLabels: ["type:chore", "risk:high"], issueHigh: true });
    }
  });

  it("O2-1-AC1-2: the same issue run with risk high goes on, and an issue without the label goes on at normal", async () => {
    const high = await run({ ...githubArgs, risk: "high" }, { labels: ["risk:high"] });
    expect(high.result.error).toBeUndefined();
    expect(labelsOf(high.calls)).toContain(`plan ${baseArgs.slice}`);
    expect(riskOf(high.result)).toMatchObject({ given: "high", issueLabels: ["risk:high"], issueHigh: true, effective: "high" });
    const fixHigh = await run({ ...fixArgs, risk: "high" }, { labels: ["risk:high"] });
    expect(fixHigh.result.error).toBeUndefined();
    expect(gateRunsOf(fixHigh.calls)).toHaveLength(1);
    const normal = await run(githubArgs, { labels: ["area:testing", "priority:p1"] });
    expect(normal.result.error).toBeUndefined();
    expect(labelsOf(normal.calls)).toContain(`plan ${baseArgs.slice}`);
    expect(riskOf(normal.result)).toMatchObject({ given: "normal", issueHigh: false, effective: "normal", paths: {} });
    expect(judgeOf(normal.calls)?.options).toMatchObject({ effort: "medium" });
  });

  it("O2-1-AC1-3: a failed label read, labels that are not a list of strings, or the number of another issue refuse the run before the planner", async () => {
    const bad: Record<string, Answer> = {
      "a failed read": null,
      "labels as a text": { output: JSON.stringify({ number: 12, labels: "risk:high" }), report: "r" },
      "labels with a number": { output: JSON.stringify({ number: 12, labels: [{ name: "a" }, 1] }), report: "r" },
      "labels as plain strings": { output: JSON.stringify({ number: 12, labels: ["a"] }), report: "r" },
      "no labels": { output: JSON.stringify({ number: 12 }), report: "r" },
      "another issue": { output: ghLabelLine(13, []), report: "r" },
    };
    for (const [name, answer] of Object.entries(bad)) {
      for (const args of [githubArgs, fixArgs]) {
        const { result, calls } = await run(args, { labels: answer });
        expect(result.error, name).toBe("the label read of issue #12 failed, so the run cannot check its risk");
        expect(labelsOf(calls), name).toEqual(["issue labels", "orphan check"]);
        expect(riskOf(result).issueLabels, name).toBeNull();
      }
    }
  });

  it("O2-1-AC1-4: the label node is the first call with an issue: a Haiku gate runner with the gh command and its own report file; a run without an issue has none", async () => {
    const { calls } = await run(githubArgs);
    const node = calls[1];
    expect(calls[0].options.label).toBe("pre-work check");
    expect(node.options).toMatchObject({ agentType: "gate-runner", model: "haiku", effort: "low", phase: "Risk labels", label: "issue labels" });
    expect(node.prompt).toContain("gh issue view 12 --json number,labels");
    expect(node.prompt).not.toContain("--jq");
    // F4 and: the node returns the line as it was printed, and the code takes the number from that line
    expect(node.prompt).toContain("Return that JSON line exactly as the command printed it, as the one string field output");
    expect(node.prompt).toContain("write your full report to /tmp/orkus/shop/slice-12-m1-s1-schema/build/issue-labels.md");
    expect(node.prompt).not.toContain("Product: ");
    expect(node.options.schema).toMatchObject({ required: ["output", "report"] });
    expect(labelNodeOf(calls)).toBe(node);
    // A run with no issue is refused before any agent runs
    const none = await run({ issue: undefined });
    expect(none.calls).toEqual([]);
    expect(none.result.error).toContain("args issue is required");
  });

  it("O2-1-AC2-1: a diff that touches lib/billing at risk normal runs the judge at high effort, and the result names money and the path", async () => {
    const { result, calls, logs } = await run(githubArgs, { paths: filesAnswer("lib/billing/x.ts", "README.md") });
    const judge = judgeOf(calls)!;
    expect(judge.options).toMatchObject({ model: "opus", effort: "high" });
    expect(judge.prompt).toContain("Risk: high (the diff touches money paths (lib/billing/x.ts)).");
    const risk = riskOf(result);
    expect(risk).toMatchObject({ given: "normal", effective: "high", paths: { money: ["lib/billing/x.ts"] } });
    expect(risk.reasons.join(" ")).toContain("money");
    expect(risk.reasons.join(" ")).toContain("lib/billing/x.ts");
    expect(logs.some((line) => line.startsWith("Risk raised to high:") && line.includes("money"))).toBe(true);
    // The planner and the engineers keep the risk they were given
    expect(plannerOf(calls).prompt).toContain("Risk: normal.");
    expect(firstBuild(calls).options).toMatchObject({ model: "sonnet" });
  });

  it("O2-1-AC2-2: with a critical path and a gate fix round the gate fix check runs at high effort on Sonnet, and without one it stays at medium", async () => {
    const raised = await run(githubArgs, { gates: [fail, pass], paths: filesAnswer("lib/auth/session.ts") });
    expect(rechecksOf(raised.calls)).toHaveLength(1);
    expect(rechecksOf(raised.calls)[0].options).toMatchObject({ model: "sonnet", effort: "high" });
    // F3: the brief names the effective risk and its reason, as the judge brief does
    expect(rechecksOf(raised.calls)[0].prompt).toContain("Risk: high (the diff touches auth paths (lib/auth/session.ts)).");
    expect(rechecksOf(raised.calls)[0].prompt).not.toContain("Risk: normal");
    const plain = await run(githubArgs, { gates: [fail, pass], paths: filesAnswer("app/page.tsx") });
    expect(rechecksOf(plain.calls)[0].options).toMatchObject({ model: "sonnet", effort: "medium" });
    expect(rechecksOf(plain.calls)[0].prompt).toContain("Risk: normal.");
    // The gate fix engineer keeps the risk the run was given
    expect(raised.calls.find((call) => String(call.options.label).startsWith("fix round"))?.options).toMatchObject({ model: "sonnet", effort: "medium" });
  });

  it("O2-1-AC2-3: a diff with no critical path keeps the judge at medium, and the result says normal with no raise log", async () => {
    const { result, calls, logs } = await run(githubArgs, { paths: filesAnswer("app/page.tsx", "lib/billingx/a.ts") });
    expect(judgeOf(calls)?.options).toMatchObject({ effort: "medium" });
    expect(judgeOf(calls)?.prompt).toContain("Risk: normal.");
    expect(riskOf(result)).toMatchObject({ effective: "normal", paths: {}, reasons: [] });
    expect(logs.some((line) => line.includes("Risk raised to high"))).toBe(false);
    // A given risk high is no raise
    const high = await run({ ...githubArgs, risk: "high" }, { paths: filesAnswer("app/page.tsx") });
    expect(riskOf(high.result)).toMatchObject({ given: "high", effective: "high" });
    expect(high.logs.some((line) => line.includes("Risk raised to high"))).toBe(false);
    expect(judgeOf(high.calls)?.options).toMatchObject({ effort: "high" });
  });

  it("O2-1-AC2-4: a failed paths node raises the risk to high with the reason that the path check failed", async () => {
    const line = (value: Record<string, unknown>) => ({ output: JSON.stringify(value), report: reportPath });
    const failures: Record<string, Answer> = {
      "a failed node": null,
      "an error answer": line({ error: "unknown revision" }),
      "no list": line({ range: "r" }),
      "a short list": line({ files: ["lib/billing/x.ts"], count: 2, hash: listHash(["app/page.tsx", "lib/billing/x.ts"]) }),
      "a short list with its own count": line({ files: ["app/page.tsx"], count: 1, hash: listHash(["app/page.tsx", "lib/billing/x.ts"]) }),
      "a wrong hash": line({ files: ["app/page.tsx"], count: 1, hash: "00000000000000" }),
      "no count and no hash": line({ files: ["app/page.tsx"] }),
      "files with a number": line({ files: ["app/page.tsx", 1], count: 2, hash: listHash(["app/page.tsx"]) }),
    };
    for (const [name, answer] of Object.entries(failures)) {
      const { result, calls } = await run(githubArgs, { paths: answer });
      expect(judgeOf(calls)?.options, name).toMatchObject({ effort: "high" });
      expect(riskOf(result), name).toMatchObject({ effective: "high", paths: null });
      expect(riskOf(result).reasons.join(" "), name).toContain("the path check failed");
    }
    const short = await run(githubArgs, { paths: line({ files: ["app/page.tsx"], count: 2, hash: listHash(["app/page.tsx"]) }) });
    expect(riskOf(short.result).reasons.join(" ")).toContain("does not match");
  });

  it("O2-1-AC2-8: the hash function of the workflow gives the hash of diff-paths, and the paths brief shows the count and the hash of the line", async () => {
    const start = source.indexOf("function listHash(");
    expect(start).toBeGreaterThan(-1);
    const copy = new Function(`${source.slice(start, source.indexOf("\n}\n", start) + 2)}\nreturn listHash`)() as (files: string[]) => string;
    for (const list of [[], ["a.ts"], ["a b.txt", "lib/auth/x.ts", "[invoiceId]/route.ts", "ü.ts"], Array.from({ length: 300 }, (_, i) => `lib/f${i}.ts`)]) {
      expect(copy(list)).toBe(listHash(list));
    }
    const { calls } = await run(githubArgs);
    expect(pathsNodeOf(calls).prompt).toContain('"count":<n>,"hash":"..."');
    expect(pathsNodeOf(calls).prompt).toContain("do not count the files, do not shorten the list");
  });

  it("O2-1-AC2-5: the glob match: ** spans any depth, * stays in one segment, parens are literal, and each class raises the risk", async () => {
    expect(globMatch("lib/billing/**", "lib/billing/x.ts")).toBe(true);
    expect(globMatch("lib/billing/**", "lib/billing/a/b/x.ts")).toBe(true);
    expect(globMatch("lib/billing/**", "lib/billingx/a.ts")).toBe(false);
    expect(globMatch("lib/billing/**", "lib/billing")).toBe(false);
    expect(globMatch("lib/**/x.ts", "lib/x.ts")).toBe(true);
    expect(globMatch("lib/**/x.ts", "lib/a/b/x.ts")).toBe(true);
    expect(globMatch("lib/*.ts", "lib/a.ts")).toBe(true);
    expect(globMatch("lib/*.ts", "lib/a/b.ts")).toBe(false);
    expect(globMatch("app/(site)/**", "app/(site)/page.tsx")).toBe(true);
    expect(globMatch("app/(site)/**", "app/site/page.tsx")).toBe(false);
    expect(globMatch("middleware.ts", "middleware.ts")).toBe(true);
    expect(globMatch("middleware.ts", "middlewarexts")).toBe(false);
    expect(globMatch(".github/**", "xgithub/a.yml")).toBe(false);
    const byClass: Record<string, string> = { money: "lib/invoicing/a.ts", auth: "lib/auth/session.ts", email: "lib/email/send.ts", schema: "lib/db/schema.ts", flow: ".claude/workflows/ork-build.js" };
    for (const [name, file] of Object.entries(byClass)) {
      const { result, calls } = await run(githubArgs, { paths: filesAnswer("app/page.tsx", file) });
      expect(riskOf(result), name).toMatchObject({ effective: "high", paths: { [name]: [file] } });
      expect(judgeOf(calls)?.options, name).toMatchObject({ effort: "high" });
    }
    const near = await run(githubArgs, { paths: filesAnswer("lib/billingx/a.ts") });
    expect(riskOf(near.result)).toMatchObject({ effective: "normal", paths: {} });
  });

  it("O2-1-AC2-9: a sample path of each class raises the risk, in the class that names it, for every product row", async () => {
    // The lists of the workflow file are samples, and so are these paths: one or two for each glob group of each class
    const samples: Record<string, string[]> = {
      money: ["lib/billing/renewal.ts", "lib/invoicing/credit-notes.ts", "lib/payments/apply.ts", "lib/pricing/tiers.ts", "lib/money.ts", "app/api/payments/notify/route.ts", "app/api/invoices/[id]/route.ts", "app/api/orders/refund/route.ts"],
      auth: ["lib/auth/session.ts", "lib/security/bans.ts", "middleware.ts", "app/api/auth/callback/route.ts", "app/api/session/sign-out/route.ts"],
      email: ["lib/email/send.ts", "app/api/webhooks/mail/route.ts"],
      schema: ["lib/db/schema.ts", "scripts/sql/0001-first.sql", "migrations/0001_x.sql"],
      flow: [".claude/workflows/ork-build.js", ".claude/agents/ork-judge.md", ".claude/hooks/read-only-checkers.mjs", ".claude/settings.json", ".github/ISSUE_TEMPLATE/bug.yml", ".githooks/pre-push", "scripts/github/ork-scope.mjs", "Dockerfile", "k8s/deployment.yaml", "garden.yaml"],
    };
    for (const product of ["shop", "site", "billing"]) {
      for (const [name, files] of Object.entries(samples)) {
        for (const file of files) {
          const { result, calls } = await run({ ...githubArgs, product }, { paths: filesAnswer("README.md", file) });
          expect(riskOf(result), `${product} ${name} ${file}`).toMatchObject({ effective: "high" });
          expect(Object.keys(riskOf(result).paths ?? {}), `${product} ${file}`).toContain(name);
          expect(judgeOf(calls)?.options, `${product} ${file}`).toMatchObject({ effort: "high" });
        }
      }
    }
    // A page and a plain component stay at normal
    const plain = await run(githubArgs, { paths: filesAnswer("app/page.tsx", "components/shop/card.test.ts", "lib/shop/brand.ts") });
    expect(riskOf(plain.result)).toMatchObject({ effective: "normal", paths: {} });
  });

  it("O2-1-AC2-10: one shared list per class serves every product row", async () => {
    expect(source.match(/critical: CRITICAL,/g)).toHaveLength(3);
    expect(source.match(/^const CRITICAL = \{/gm)).toHaveLength(1);
  });

  it("O2-1-AC2-11 (R2): the fix mode re-check brief names the effective risk and its reason, and the plain risk when nothing raised it", async () => {
    const raised = await run(fixArgs, { paths: filesAnswer("lib/auth/session.ts") });
    const recheck = judgeOf(raised.calls)!;
    expect(recheck.prompt).toContain("Risk: high (the diff touches auth paths (lib/auth/session.ts)).");
    expect(recheck.prompt).not.toContain("Risk: normal");
    const plain = await run(fixArgs, { paths: filesAnswer("app/page.tsx") });
    expect(judgeOf(plain.calls)!.prompt).toContain("Risk: normal.");
  });

  it("O2-1-GR-1 (R1): the gate runner agent file allows the two read-only commands of the risk nodes, names the brief rule, and forbids every other command", () => {
    const agent = readFileSync(path.resolve(__dirname, "../../.claude/agents/gate-runner.md"), "utf8");
    const rule = agent.split("\n").find((line) => line.startsWith("- Run no other commands"))!;
    expect(rule).toBeTruthy();
    expect(rule).toContain("`gh issue view <number> --json number,labels`");
    expect(rule).toContain("`node scripts/github/diff-paths.mjs <from>...<to>`");
    expect(rule).toContain("Every other command is forbidden");
    expect(rule).toContain("every other `gh` subcommand and flag");
    expect(rule).toContain("only when the brief names it");
    expect(rule).toContain("mkdir -p");
    expect(rule).toContain("orphan-check.mjs");
    // The two commands of the workflow are the two the agent file names, and the workflow runs no other gh command
    expect(source).toContain('"gh issue view " + issue + " --json number,labels"');
    expect(source).toContain("'node scripts/github/diff-paths.mjs ' + range");
    expect(source.match(/["'`]gh [a-z]+ [a-z]+/g)).toEqual(['"gh issue view']);
  });

  it("O2-1-AC2-6: the paths node runs diff-paths in the worktree after the last package, and before the gates and the judge", async () => {
    const { calls } = await run(githubArgs);
    const node = pathsNodeOf(calls);
    expect(node.options).toMatchObject({ agentType: "gate-runner", model: "haiku", effort: "low", phase: "Risk paths" });
    expect(node.prompt).toContain("in the directory /work/tree");
    expect(node.prompt).toContain("unset NODE_OPTIONS; node scripts/github/diff-paths.mjs origin/milestone/shop-m1...HEAD");
    expect(node.prompt).toContain("write your full report to /tmp/orkus/shop/slice-12-m1-s1-schema/build/risk-paths.md");
    expect(node.options.schema).toMatchObject({ required: ["output", "report"] });
    const order = labelsOf(calls);
    expect(order.indexOf("risk paths")).toBeGreaterThan(order.findIndex((label) => label.startsWith("build")));
    expect(order.indexOf("risk paths")).toBeLessThan(order.indexOf("gates round 0"));
    expect(order.indexOf("risk paths")).toBeLessThan(order.findIndex((label) => label.startsWith("judge ")));
    expect(order.filter((label) => label === "risk paths")).toHaveLength(1);
    // No base: the range starts at origin/main
    const nobase = await run({});
    expect(pathsNodeOf(nobase.calls).prompt).toContain("node scripts/github/diff-paths.mjs origin/main...HEAD");
    // Fix mode: after the judge fix, in the old worktree
    const fixed = await run(fixArgs);
    const fixOrder = labelsOf(fixed.calls);
    expect(fixOrder.indexOf("risk paths")).toBeGreaterThan(fixOrder.findIndex((label) => label.startsWith("judge fix")));
    expect(fixOrder.indexOf("risk paths")).toBeLessThan(fixOrder.indexOf("gates round 0"));
    expect(pathsNodeOf(fixed.calls).prompt).toContain(`in the directory ${fixArgs.fix.worktree}`);
    expect(pathsNodeOf(fixed.calls).prompt).toContain("node scripts/github/diff-paths.mjs origin/milestone/shop-m1...HEAD");
    // In fix mode the re-check keeps medium effort, also on a critical path
    const critical = await run(fixArgs, { paths: filesAnswer("lib/billing/x.ts") });
    expect(riskOf(critical.result)).toMatchObject({ effective: "high" });
    expect(judgeOf(critical.calls)?.options).toMatchObject({ effort: "medium" });
  });

  it("O2-1-AC2-7: every product row has the classes money, auth, email, schema and flow, each a non-empty list of globs with a fixed prefix", () => {
    const constant = source.slice(source.indexOf("const CRITICAL = {"), source.indexOf("\n}\n", source.indexOf("const CRITICAL = {")) + 3);
    const start = source.indexOf("const PRODUCTS = {");
    const table = new Function(`${constant}\nreturn ${source.slice(start + "const PRODUCTS = ".length, source.indexOf("\n}\n", start) + 2)}`)() as Record<string, { critical: Record<string, string[]> }>;
    expect(Object.keys(table).sort()).toEqual(["billing", "shop", "site"]);
    for (const [product, row] of Object.entries(table)) {
      expect(Object.keys(row.critical).sort(), product).toEqual(["auth", "email", "flow", "money", "schema"]);
      for (const [name, globs] of Object.entries(row.critical)) {
        expect(Array.isArray(globs) && globs.length > 0, `${product} ${name}`).toBe(true);
        for (const glob of globs) {
          // The folders and the file name before the first segment with a star
          const segments = glob.split("/");
          const star = segments.findIndex((segment) => segment.includes("*"));
          const fixed = (star === -1 ? segments : segments.slice(0, star)).join("/");
          expect(fixed, `${product} ${name} ${glob}`).not.toBe("");
        }
      }
    }
  });
});

describe("raw node answers", () => {
  const reportPath = "/tmp/orkus/raw.md";
  const labelsOf = (calls: Call[]) => calls.map((call) => String(call.options.label)).filter((name) => name !== "pre-work check");
  const riskOf = (result: Record<string, unknown>) => result.risk as { issueLabels: string[] | null; issueHigh: boolean; paths: Record<string, string[]> | null; effective: string; reasons: string[] };
  const raw = (output: string) => ({ output, report: reportPath });
  const refusal = "the label read of issue #12 failed, so the run cannot check its risk";

  it("408-T1: a path line that was cut fails the path check and raises the risk to high", async () => {
    const line = diffPathsLine(["app/page.tsx", "lib/x.ts"]);
    for (const cut of [line.slice(0, line.length - 1), line.slice(0, 40), line.slice(0, line.indexOf('"files"'))]) {
      const { result, calls } = await run(githubArgs, { paths: raw(cut) });
      expect(riskOf(result), cut).toMatchObject({ effective: "high", paths: null });
      expect(riskOf(result).reasons.join(" "), cut).toContain("the path check failed (the line of diff-paths did not parse)");
      expect(calls.find((call) => String(call.options.label).startsWith("judge "))?.options).toMatchObject({ effort: "high" });
    }
  });

  it("408-T2: an answer that splits the files into fields, or has no output, fails the path check", async () => {
    const files = ["app/page.tsx", "lib/x.ts"];
    const answers: Record<string, Answer> = {
      "the old shape": { files, count: files.length, hash: listHash(files), report: reportPath },
      "no output": { report: reportPath },
      "an empty output": raw(""),
      "an output that is no object": raw("[1,2]"),
    };
    for (const [name, answer] of Object.entries(answers)) {
      const { result } = await run(githubArgs, { paths: answer });
      expect(riskOf(result), name).toMatchObject({ effective: "high", paths: null });
      expect(riskOf(result).reasons.join(" "), name).toContain("the path check failed");
    }
  });

  it("408-T3: the right raw line passes, a critical path in it raises the class, and a raw error line fails with its text", async () => {
    const ok = await run(githubArgs, { paths: raw(diffPathsLine(["app/page.tsx", "README.md"])) });
    expect(riskOf(ok.result)).toMatchObject({ effective: "normal", paths: {}, reasons: [] });
    const money = await run(githubArgs, { paths: raw(diffPathsLine(["README.md", "lib/billing/x.ts"])) });
    expect(riskOf(money.result)).toMatchObject({ effective: "high", paths: { money: ["lib/billing/x.ts"] } });
    expect(riskOf(money.result).reasons.join(" ")).toContain("the diff touches money paths (lib/billing/x.ts)");
    const failed = await run(githubArgs, { paths: raw(JSON.stringify({ error: "unknown revision origin/nowhere" })) });
    expect(riskOf(failed.result)).toMatchObject({ effective: "high", paths: null });
    expect(riskOf(failed.result).reasons.join(" ")).toContain("the path check failed (unknown revision origin/nowhere)");
  });

  it("408-T4: a realistic raw gh line, with labels as objects, parses, and risk:high is found", async () => {
    const line = ghLabelLine(12, ["type:chore", "risk:high"]);
    expect(JSON.parse(line).labels[0]).toEqual({ color: "ededed", description: "the label type:chore", id: "LA_kwDOA0", name: "type:chore" });
    expect(Object.keys(JSON.parse(line))).toEqual(["labels", "number"]);
    const high = await run(githubArgs, { labels: raw(line) });
    expect(high.result.error).toBe("issue #12 has the label risk:high, but the run has risk normal: run it again with risk high");
    expect(riskOf(high.result)).toMatchObject({ issueLabels: ["type:chore", "risk:high"], issueHigh: true });
    const goes = await run({ ...githubArgs, risk: "high" }, { labels: raw(line) });
    expect(goes.result.error).toBeUndefined();
    expect(riskOf(goes.result)).toMatchObject({ issueLabels: ["type:chore", "risk:high"], issueHigh: true, effective: "high" });
    const plain = await run(githubArgs, { labels: raw(ghLabelLine(12, ["area:testing"])) });
    expect(plain.result.error).toBeUndefined();
    expect(riskOf(plain.result)).toMatchObject({ issueLabels: ["area:testing"], issueHigh: false });
    // A line with no label at all is a read that worked
    const none = await run(githubArgs, { labels: raw('{"labels":[],"number":12}') });
    expect(none.result.error).toBeUndefined();
    expect(riskOf(none.result).issueLabels).toEqual([]);
  });

  it("408-T5: a label line that was cut, is no JSON, has the old shape, names another issue or has a label with no name refuses the run before the planner", async () => {
    const line = ghLabelLine(12, ["type:chore", "risk:high"]);
    const bad: Record<string, Answer> = {
      "a cut line": raw(line.slice(0, line.length - 10)),
      "no JSON": raw("GraphQL: Could not resolve to an issue"),
      "an empty output": raw(""),
      "the old shape": { number: 12, labels: ["type:chore"], report: reportPath },
      "another issue": raw(ghLabelLine(13, ["type:chore"])),
      "a label with no name": raw(JSON.stringify({ labels: [{ color: "ededed", id: "LA_1" }], number: 12 })),
      "a label with a number as name": raw(JSON.stringify({ labels: [{ name: 5 }], number: 12 })),
      "a text as number": raw(JSON.stringify({ labels: [], number: "12" })),
      "null": raw("null"),
    };
    for (const [name, answer] of Object.entries(bad)) {
      for (const args of [githubArgs, fixArgs]) {
        const { result, calls } = await run(args, { labels: answer });
        expect(result.error, name).toBe(refusal);
        expect(labelsOf(calls), name).toEqual(["issue labels", "orphan check"]);
        expect(riskOf(result).issueLabels, name).toBeNull();
      }
    }
  });

  it("408-T7: a fenced line or a line with a sentence around it passes, a fenced cut line and two objects fail, for labels and for paths", async () => {
    const labelLine = ghLabelLine(12, ["type:chore", "risk:high"]);
    const pathLine = diffPathsLine(["README.md", "lib/billing/x.ts"]);
    const fenced = (line: string) => "```json\n" + line + "\n```";
    const sentence = (line: string) => "Here is the line:\n" + line + "\nDone.";
    for (const wrap of [fenced, sentence, (line: string) => "```\n" + line + "\n```"]) {
      const labels = await run(githubArgs, { labels: raw(wrap(labelLine)) });
      expect(riskOf(labels.result)).toMatchObject({ issueLabels: ["type:chore", "risk:high"], issueHigh: true });
      const paths = await run(githubArgs, { paths: raw(wrap(pathLine)) });
      expect(riskOf(paths.result)).toMatchObject({ effective: "high", paths: { money: ["lib/billing/x.ts"] } });
    }
    // A wrapped line still goes through the number, name, count and hash checks
    const other = await run(githubArgs, { labels: raw(fenced(ghLabelLine(13, ["type:chore"]))) });
    expect(other.result.error).toBe(refusal);
    const badHash = await run(githubArgs, { paths: raw(fenced(JSON.stringify({ range: "r", count: 1, hash: "x", files: ["a.ts"] }))) });
    expect(riskOf(badHash.result).reasons.join(" ")).toContain("the hash of the paths");
    const cutLabels = ghLabelLine(12, ["type:chore"]);
    const cutPaths = diffPathsLine(["app/page.tsx", "lib/x.ts"]);
    for (const cut of [fenced(cutLabels.slice(0, cutLabels.length - 10)), fenced(cutLabels.slice(0, cutLabels.length - 1)), "```json\n" + cutLabels.slice(0, 30)]) {
      const { result } = await run(githubArgs, { labels: raw(cut) });
      expect(result.error, cut).toBe(refusal);
    }
    for (const cut of [fenced(cutPaths.slice(0, cutPaths.length - 1)), fenced(cutPaths.slice(0, cutPaths.indexOf('"files"'))), "```json\n" + cutPaths.slice(0, 40)]) {
      const { result } = await run(githubArgs, { paths: raw(cut) });
      expect(riskOf(result).reasons.join(" "), cut).toContain("the path check failed (the line of diff-paths did not parse)");
    }
    const twoLabels = await run(githubArgs, { labels: raw(labelLine + "\n" + labelLine) });
    expect(twoLabels.result.error).toBe(refusal);
    const twoPaths = await run(githubArgs, { paths: raw(pathLine + "\n" + pathLine) });
    expect(riskOf(twoPaths.result).reasons.join(" ")).toContain("the path check failed (the line of diff-paths did not parse)");
  });

  it("408-T6: both briefs ask for the raw line in output, and both schemas require output and report", async () => {
    const { calls } = await run(githubArgs);
    const labelNode = calls.find((call) => call.options.label === "issue labels")!;
    const pathsNode = calls.find((call) => call.options.label === "risk paths")!;
    for (const node of [labelNode, pathsNode]) {
      expect(node.prompt).toContain("exactly as the command printed it, as the one string field output");
      expect(node.prompt).toContain("do not parse it");
      expect(node.prompt).toContain("return an empty string as output");
      expect(node.options.schema).toMatchObject({ type: "object", required: ["output", "report"], properties: { output: { type: "string" }, report: { type: "string" } } });
    }
    // The commands, the labels and the models are the same as before (O2-1-GR-1)
    expect(labelNode.prompt).toContain("gh issue view 12 --json number,labels");
    expect(pathsNode.prompt).toContain("node scripts/github/diff-paths.mjs origin/milestone/shop-m1...HEAD");
    expect(labelNode.options).toMatchObject({ agentType: "gate-runner", model: "haiku" });
    expect(pathsNode.options).toMatchObject({ agentType: "gate-runner", model: "haiku" });
    // The workflow no longer asks a node to copy a list or a number by hand
    expect(source).not.toContain("Return files as the list of that line");
    expect(source).not.toContain("labels as the list of the names");
  });
});

describe("ork-build scope gate 9", () => {
  const root = path.resolve(__dirname, "../..");
  const planPath = "/tmp/orkus/shop/slice-12-m1-s1-schema/build/scope-plan.json";
  const buildPlanPath = "/tmp/orkus/shop/slice-12-m1-s1-schema/build/scope-plan.json";
  // A fix run has no plan file of its own: the script builds the plan from the build plan file and the triage file
  const fixScopeArgs = `--build-plan ${buildPlanPath} --triage /private/tmp/scratch/m1-s1-findings.json`;
  /** The gate 9 command of the brief (judge F1, round 2): the gate runs from a copy of the base commit, the slice copy only for a base with no gate */
  const compactJs = 'const t=require("fs").readFileSync(process.argv[1],"utf8");const l=t.split(String.fromCharCode(10)).find(x=>x.startsWith("{"));if(l){const j=JSON.parse(l);console.log("ork-scope-line: "+JSON.stringify({range:j.range,pass:j.pass,planCount:j.planCount,planHash:j.planHash,failures:(j.failures||[]).length,warnings:(j.warnings||[]).length,error:j.error}))}';
  const scopeCmd = (baseRef: string, from: string, tail: string) =>
    `d=$(mktemp -d) && if ! git rev-parse --verify --quiet "${baseRef}^{commit}" >/dev/null 2>&1; then echo '{"error":"gate 9 blocked: the base ref ${baseRef} does not resolve"}' > "$d/out"; rc=2; elif git cat-file -e ${baseRef}:scripts/github/ork-scope.mjs 2>/dev/null; then git archive ${baseRef} scripts/github | tar -x -C "$d" && node "$d/scripts/github/ork-scope.mjs" ${from} HEAD${tail} > "$d/out"; rc=$?; else echo "bootstrap: the base has no scope gate" >&2; set --; case "$(git ls-tree ${baseRef} scripts/github/ork-scope-rules.json)" in 100*) git show ${baseRef}:scripts/github/ork-scope-rules.json > "$d/rules.json"; set -- --rules "$d/rules.json";; esac; node scripts/github/ork-scope.mjs ${from} HEAD${tail} "$@" > "$d/out"; rc=$?; fi; cat "$d/out"; node -e '${compactJs}' "$d/out"; rm -rf "\${d:?}"; exit $rc`;
  const planOf = (...lists: string[][]) => ({ packages: lists.map((files, i) => ({ id: `P${i + 1}`, title: "t", kind: "logic", critical: false, files, read: ["x"], brief: "b" })) });
  /** What the gate runner gives for gate 9: the JSON line copied into the gate */
  const gate9 = (files: string[], change: Record<string, unknown> = {}) => ({ number: 9, command: "node scripts/github/ork-scope.mjs", result: "PASS", note: "ork-scope: PASS, range origin/milestone/shop-m1...HEAD, 7 rules checked, 3 files", scopeLine: scopeJsonLine("origin/milestone/shop-m1...HEAD", files), ...change });
  const gatesOf = (files: string[], result: string, allPass: boolean, note?: string): Gate => ({ allPass, head: HEAD0, gates: [{ number: 1, result: "PASS" }, gate9(files, { result, ...(note ? { note } : {}) })] });
  const gate9Of = (result: Record<string, unknown>) => (result.gates as Gate).gates.find((g) => g.number === 9)!;
  const promptOf = async (args: Record<string, unknown>, options: RunOptions = {}) => gateRunsOf((await run(args, options)).calls)[0].prompt;


  describe("the base copy run (judge F1, round 2)", () => {
    const scopeDirs: string[] = [];
    afterAll(() => {
      for (const dir of scopeDirs) rmSync(dir, { recursive: true, force: true });
    });
    const gitEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
    let shellName = "bash";
    const sh = (cwd: string, command: string) => spawnSync(shellName, ["-c", command], { cwd, env: gitEnv, encoding: "utf8" });
    /** A small repo: the base commit (with or without the gate), then one slice commit. Runs the gate command of the brief in it. */
    const planted = async (withGate: boolean, change: (dir: string) => void, labels: string[], baseRef = "base0") => {
      const dir = mkdtempSync(path.join(tmpdir(), "ork-scope-base-"));
      scopeDirs.push(dir);
      sh(dir, "git init -q -b main");
      mkdirSync(path.join(dir, "scripts/github"), { recursive: true });
      if (withGate) for (const f of ["ork-scope.mjs", "ork-scope-rules.json", "diff-paths.mjs", "conflict-markers.mjs", "db-tests-by-impact.mjs"]) cpSync(path.join(root, "scripts/github", f), path.join(dir, "scripts/github", f));
      writeFileSync(path.join(dir, "README.md"), "a\n");
      expect(sh(dir, 'git add -A && git commit -q -m base && git tag base0').status).toBe(0);
      if (!withGate) for (const f of ["ork-scope.mjs", "ork-scope-rules.json", "diff-paths.mjs", "conflict-markers.mjs", "db-tests-by-impact.mjs"]) cpSync(path.join(root, "scripts/github", f), path.join(dir, "scripts/github", f));
      change(dir);
      expect(sh(dir, "git add -A && git commit -q -m slice").status).toBe(0);
      const prompt = await promptOf({ base: baseRef, branch: "slice/12-m1-s1-schema", issue: 12 }, { labels });
      const planFile = path.join(dir, "..", `${path.basename(dir)}-plan.json`);
      writeFileSync(planFile, JSON.stringify({ files: [] }));
      scopeDirs.push(planFile);
      const command = /this exact command and no other: (.*?)\. It prints one JSON line/.exec(prompt.replaceAll("\n", " "))![1];
      const result = sh(dir, command.replaceAll(planPath, planFile));
      return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
    };

    it("O2-3-AC2-6 a slice that empties flowLabels in the rules file and touches a CI file still fails, the base rules decide", async () => {
      const result = await planted(true, (dir) => {
        const file = path.join(dir, "scripts/github/ork-scope-rules.json");
        const rules = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify({ ...rules, flowLabels: { all: [], any: [] } }));
        mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
        writeFileSync(path.join(dir, ".github/workflows/x.yml"), "on: push\n");
      }, ["type:feature"]);
      expect(result.status).toBe(1);
      const line = JSON.parse(result.stdout.split("\n")[0]);
      expect(line.failures.map((f: { rule: string }) => f.rule)).toContain("ci-change");
      expect(result.stderr).not.toContain("bootstrap");
    });

    it("O2-3-AC2-6 a slice that edits ork-scope.mjs to pass everything still fails, the base script runs", async () => {
      const result = await planted(true, (dir) => {
        writeFileSync(path.join(dir, "scripts/github/ork-scope.mjs"), 'console.log(JSON.stringify({ range: "x", pass: true, failures: [], warnings: [], planCount: null, planHash: null }));\n');
        mkdirSync(path.join(dir, ".github"), { recursive: true });
        writeFileSync(path.join(dir, ".github/CODEOWNERS"), "* @x\n");
      }, []);
      expect(result.status).toBe(1);
      const rules = JSON.parse(result.stdout.split("\n")[0]).failures.map((f: { rule: string }) => f.rule);
      expect(rules).toContain("ci-change");
      expect(rules).toContain("flow-file");
    });

    it("O2-3-AC2-6 bootstrap: a base with no scope gate runs the copy of the slice and says so on stderr", async () => {
      const result = await planted(false, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), ["type:chore", "area:infra"]);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("bootstrap: the base has no scope gate");
      expect(JSON.parse(result.stdout.split("\n")[0]).pass).toBe(true);
    });

    describe("a project that links the scripts and tracks its own rules file (PORTING.md, item 14)", () => {
      const SCRIPTS = ["ork-scope.mjs", "diff-paths.mjs", "conflict-markers.mjs", "db-tests-by-impact.mjs"];
      const defaults = JSON.parse(readFileSync(path.join(root, "scripts/github/ork-scope-rules.json"), "utf8"));
      const RULES = "scripts/github/ork-scope-rules.json";
      /** The base tracks `baseRules` (a text, or a link to the clone when null), the scripts are untracked links into the clone, and the slice adds a file of 2000 bytes */
      const linked = async (baseRules: string | null, sliceRules?: string) => {
        const dir = mkdtempSync(path.join(tmpdir(), "ork-scope-linked-"));
        scopeDirs.push(dir);
        sh(dir, "git init -q -b main");
        mkdirSync(path.join(dir, "scripts/github"), { recursive: true });
        for (const f of SCRIPTS) symlinkSync(path.join(root, "scripts/github", f), path.join(dir, "scripts/github", f));
        writeFileSync(path.join(dir, ".git/info/exclude"), SCRIPTS.map((f) => `/scripts/github/${f}\n`).join(""));
        if (baseRules === null) symlinkSync(path.join(root, RULES), path.join(dir, RULES));
        else writeFileSync(path.join(dir, RULES), baseRules);
        expect(sh(dir, "git add -A && git commit -q -m base && git tag base0").status).toBe(0);
        if (sliceRules !== undefined) writeFileSync(path.join(dir, RULES), sliceRules);
        writeFileSync(path.join(dir, "big.txt"), "x".repeat(2000));
        expect(sh(dir, "git add -A && git commit -q -m slice").status).toBe(0);
        const prompt = await promptOf({ base: "base0", branch: "slice/12-m1-s1-schema", issue: 12 }, { labels: ["area:infra"] });
        const planFile = path.join(dir, "..", `${path.basename(dir)}-plan.json`);
        writeFileSync(planFile, JSON.stringify({ files: [] }));
        scopeDirs.push(planFile);
        const command = /this exact command and no other: (.*?)\. It prints one JSON line/.exec(prompt.replaceAll("\n", " "))![1];
        const result = sh(dir, command.replaceAll(planPath, planFile));
        return { status: result.status, out: JSON.parse(result.stdout.split("\n")[0]), stderr: result.stderr };
      };
      const strict = JSON.stringify({ ...defaults, maxFileBytes: 1000 });

      for (const shell of ["bash", "zsh"]) {
        const has = spawnSync(shell, ["-c", "true"]).status === 0;
        it.skipIf(!has)(`SR-1 the rules file of the base decides, not the one of the clone (${shell})`, async () => {
          shellName = shell;
          try {
            const result = await linked(strict);
            expect(result.status).toBe(1);
            expect(result.out.failures).toEqual([{ rule: "file-size", file: "big.txt", detail: "2000 bytes, the limit is 1000" }]);
            expect(result.stderr).toContain("bootstrap: the base has no scope gate");
          } finally {
            shellName = "bash";
          }
        });
      }

      it("SR-2 a slice that relaxes the rules file is still judged by the rules of the base", async () => {
        const result = await linked(strict, JSON.stringify(defaults));
        expect(result.status).toBe(1);
        expect(result.out.failures.map((f: { rule: string }) => f.rule)).toEqual(["file-size"]);
      });

      it("SR-3 a rules file of the base that cannot be read is exit 2, never the rules of the clone", async () => {
        const result = await linked("{}");
        expect(result.status).toBe(2);
        expect(result.out.error).toContain("rules file");
      });

      it("SR-4 a tracked link to the rules of the clone is no project file: the rules of the clone hold", async () => {
        const result = await linked(null);
        expect(result.status).toBe(0);
        expect(result.out.pass).toBe(true);
      });
    });

    it("O2-3-N1 a base ref that does not resolve is BLOCKED with exit 2 and a note that names the ref, never the bootstrap", async () => {
      const result = await planted(true, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), [], "no-such-base");
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout.split("\n")[0])).toEqual({ error: "gate 9 blocked: the base ref no-such-base does not resolve" });
      expect(result.stderr).not.toContain("bootstrap");
    });

    it("O2-3-N1 a base that resolves but has no ork-scope.mjs is still the bootstrap", async () => {
      const result = await planted(false, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), ["type:chore", "area:infra"]);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("bootstrap: the base has no scope gate");
    });

    it("O2-3-R1 the script prints the final result line after the JSON line on a pass", async () => {
      const result = await planted(true, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), []);
      expect(result.status).toBe(0);
      const lines = result.stdout.split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[1]).toMatch(/^ork-scope: PASS, range \S+\.\.\.HEAD, \d+ rules checked, 1 files$/);
      expect(lines[2]).toMatch(/^ork-scope-line: \{"range":"[^"]+\.\.\.HEAD","pass":true,"planCount":0,"planHash":"[0-9a-f]+","failures":0,"warnings":1\}$/);
    });

    /** Feeds the real output of the command of the brief into the gate 9 check of a build run with the empty plan that planted() wrote */
    const gate9With = async (stdout: string, change: Record<string, unknown> = {}) => {
      const lines = stdout.split("\n");
      const compact = lines.find((l) => l.startsWith("ork-scope-line: "))!;
      const final = lines.find((l) => l.startsWith("ork-scope: "))!;
      const answer: Gate = { allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, { number: 9, result: "PASS", scopeLine: compact, scopeResult: final, ...change } as Gate["gates"][number]] };
      const { result } = await run({ base: "base0", branch: "slice/12-m1-s1-schema", issue: 12 }, { plan: planOf([]), gates: change.result === "FAIL" ? [answer, answer, answer, answer] : [answer] });
      return { gate: gate9Of(result), compact, lines };
    };

    it("ORK8-F5 the real output of ork-scope.mjs passes the gate 9 check: the short line and the final result line, built by the command", async () => {
      const result = await planted(true, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), []);
      expect(result.status).toBe(0);
      const { gate } = await gate9With(result.stdout);
      expect(gate.result).toBe("PASS");
    });

    it("ORK8-F5 the same real command under zsh gives the same short line and passes (skipped only when zsh is absent)", async () => {
      if (spawnSync("zsh", ["-c", "true"]).status !== 0) return;
      shellName = "zsh";
      try {
        const result = await planted(true, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), []);
        expect(result.status).toBe(0);
        expect(result.stdout.split("\n")).toHaveLength(3);
        expect((await gate9With(result.stdout)).gate.result).toBe("PASS");
      } finally {
        shellName = "bash";
      }
    });

    it("ORK8-R1 the whole three line output pasted into scopeLine passes; a pasted output whose short line says pass false is never a pass", async () => {
      const result = await planted(true, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), []);
      expect((await gate9With(result.stdout, { scopeLine: result.stdout })).gate.result).toBe("PASS");
      const bad = result.stdout.replaceAll('"pass":true', '"pass":false');
      expect(bad).not.toBe(result.stdout);
      expect((await gate9With(bad, { scopeLine: bad })).gate.result).toBe("BLOCKED");
      // the first line says pass true but the short line, the last, says false: the short line decides
      const mixed = result.stdout.split("\n");
      mixed[2] = mixed[2].replace('"pass":true', '"pass":false');
      expect((await gate9With(mixed.join("\n"), { scopeLine: mixed.join("\n") })).gate.result).toBe("BLOCKED");
    });

    it("ORK8-F5 the full JSON line of the script also passes, as the first { to the last } of scopeLine", async () => {
      const result = await planted(true, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), []);
      const { gate } = await gate9With(result.stdout, { scopeLine: result.stdout.split("\n")[0] });
      expect(gate.result).toBe("PASS");
    });

    it("ORK8-F1 with 150 outside-plan warnings the full line is far over 5000 characters, and the short line stays under 400 and passes", async () => {
      const result = await planted(true, (dir) => {
        for (let i = 0; i < 150; i++) writeFileSync(path.join(dir, `a-long-file-name-for-the-warning-number-${i}-of-this-run.md`), "x\n");
      }, []);
      expect(result.status).toBe(0);
      const full = result.stdout.split("\n")[0];
      expect(full.length).toBeGreaterThan(5000);
      const { gate, compact } = await gate9With(result.stdout);
      expect(compact.length).toBeLessThan(400);
      expect(JSON.parse(compact.slice("ork-scope-line: ".length))).toMatchObject({ pass: true, failures: 0, warnings: 150 });
      expect(gate.result).toBe("PASS");
      // The real script runs on 150 files in a git repo: about 2 s alone, about 6 s in the full npm test run.
    }, 30_000);

    it("ORK8-F1 a real FAIL prints the short line with the counts, and a short line of another plan is BLOCKED", async () => {
      const result = await planted(true, (dir) => {
        mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
        writeFileSync(path.join(dir, ".github/workflows/x.yml"), "on: push\n");
      }, []);
      expect(result.status).toBe(1);
      const { compact, gate } = await gate9With(result.stdout, { result: "FAIL" });
      expect(gate.result).toBe("FAIL");
      expect(JSON.parse(compact.slice("ork-scope-line: ".length))).toMatchObject({ pass: false });
      const ok = await planted(true, (dir) => writeFileSync(path.join(dir, "README.md"), "b\n"), []);
      const other = await gate9With(ok.stdout, { scopeLine: ok.stdout.split("\n").find((l) => l.startsWith("ork-scope-line: "))!.replace(/"planHash":"[0-9a-f]+"/, '"planHash":"0"') });
      expect(other.gate.result).toBe("BLOCKED");
    });

    it("O2-3-N2 the script header and gate-runner.md say that a new gate 9 flag lands in the base first, and unknown flags stay an error", () => {
      expect(readFileSync(path.join(root, "scripts/github/ork-scope.mjs"), "utf8")).toContain("A new flag of this script must land in the base before ork-build passes it");
      expect(readFileSync(path.join(root, ".claude/agents/gate-runner.md"), "utf8")).toContain("A new gate 9 flag must land in the base before the workflow passes it");
      const r = spawnSync("node", [path.join(root, "scripts/github/ork-scope.mjs"), "a", "b", "--future-flag", "x"], { encoding: "utf8", env: gitEnv });
      expect(r.status).toBe(2);
      expect(JSON.parse(r.stdout.split("\n")[0])).toEqual({ error: expect.any(String) });
    });

    it("O2-3-R1 gate 9 PASS with exit 0 and empty output (no result line) is BLOCKED in code, and allPass is false", async () => {
      for (const change of [{ note: "" }, { note: undefined }, { note: "all fine" }]) {
        const { result } = await run(githubArgs, { gateAgent: async () => ({ allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, gate9(["lib/x.ts"], change)] }) });
        const g = gate9Of(result);
        expect(g.result).toBe("BLOCKED");
        expect(g.note).toContain("no final result line");
        expect((result.gates as Gate).allPass).toBe(false);
      }
    });

    it("O2-3-R1 gate 9 PASS with the result line in the note or in the tail is a PASS", async () => {
      for (const change of [{ note: "bootstrap: the base has no scope gate; ork-scope: PASS, range origin/milestone/shop-m1...HEAD, 7 rules checked, 12 files" }, { note: "ok", tail: "{}\nork-scope: PASS, range origin/milestone/shop-m1...HEAD, 7 rules checked, 0 files" }]) {
        const { result } = await run(githubArgs, { gateAgent: async () => ({ allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, gate9(["lib/x.ts"], change)] }) });
        expect(gate9Of(result).result).toBe("PASS");
        expect((result.gates as Gate).allPass).toBe(true);
      }
    });

    it("O2-3-R4-F2 a gate 9 PASS line of another range is BLOCKED, in build mode and in fix mode, and the brief names the range", async () => {
      const wrong = "ork-scope: PASS, range origin/main...HEAD, 7 rules checked, 3 files";
      const old = "ork-scope: PASS, 7 rules checked, 3 files";
      for (const [a, note] of [[githubArgs, wrong], [githubArgs, old], [fixArgs, "ork-scope: PASS, range origin/milestone/shop-m1...HEAD, 7 rules checked, 3 files"], [githubArgs, "ork-scope: PASS, range origin/milestone/shop-m1...HEAD-x, 7 rules checked, 3 files"]] as const) {
        const { result } = await run(a, { gateAgent: async () => ({ allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, gate9(["lib/x.ts"], { note, scopeLine: scopeJsonLine(a === fixArgs ? "9c5f2d2...HEAD" : "origin/milestone/shop-m1...HEAD", a === fixArgs ? null : ["lib/x.ts"]) })] }) });
        const g = gate9Of(result);
        expect(g.result).toBe("BLOCKED");
        expect(g.note).toContain("no final result line");
        expect((result.gates as Gate).allPass).toBe(false);
      }
      expect(await promptOf(githubArgs)).toContain('"ork-scope: PASS, range origin/milestone/shop-m1...HEAD, "');
      expect(await promptOf(fixArgs)).toContain('"ork-scope: PASS, range 9c5f2d2...HEAD, "');
    });

    it("O2-3-R1 the brief tells the runner to copy the result line into the note and to report BLOCKED when it is missing", async () => {
      const prompt = await promptOf(githubArgs);
      expect(prompt).toContain('Copy the final result line of a PASS into the note of gate 9, as it is. Exit 0 with no such line is not a PASS: report BLOCKED.');
    });

    it("O2-3-AC2-6 the brief tells the runner to start the note with the bootstrap text", async () => {
      const prompt = await promptOf(githubArgs);
      expect(prompt).toContain('When it prints the line "bootstrap: the base has no scope gate" on stderr, the base had no gate: start the note of gate 9 with that text.');
    });
  });

  it("O2-3-AC2-1 the brief names 9 gates and the gate 9 command of each mode: build with a base, fix mode and a build with no base", async () => {
    const withBase = await promptOf(githubArgs);
    expect(withBase).toContain("Run the 9 gates in the directory /work/tree in order");
    expect(withBase).toContain("Gate 9 is the scope gate. It needs no Docker. Run it last, after gate 8, in every round, also when another gate failed.");
    expect(withBase).toContain(`this exact command and no other: ${scopeCmd("origin/milestone/shop-m1", "origin/milestone/shop-m1", ` --plan ${planPath}`)}. It prints one JSON line`);
    const fixed = await promptOf(fixArgs);
    expect(fixed).toContain(`this exact command and no other: ${scopeCmd("origin/milestone/shop-m1", "9c5f2d2", ` ${fixScopeArgs}`)}. It prints one JSON line`);
    const noBase = await promptOf({});
    expect(noBase).toContain(`this exact command and no other: ${scopeCmd("origin/main", "origin/main", " --plan /tmp/orkus/shop/M1-S1-schema/build/scope-plan.json")}. It prints one JSON line`);
    for (const prompt of [withBase, fixed, noBase]) {
      // The one --rules is the rules file of the base commit, for a project that tracks only that file
      expect(prompt.split("--rules")).toHaveLength(2);
      expect(prompt).toContain('> "$d/rules.json"; set -- --rules "$d/rules.json";;');
      expect(prompt).not.toContain("--labels");
      // gate 9 comes after the gate 3 text and before the report rule
      expect(prompt.indexOf("Gate 9 is the scope gate")).toBeGreaterThan(prompt.indexOf("Gate 3 is the database suite"));
      expect(prompt.indexOf("Gate 9 is the scope gate")).toBeLessThan(prompt.indexOf("write your full report to"));
      expect(prompt).toContain("Exit 0 is PASS, exit 1 is FAIL and exit 2 is BLOCKED, with the error text as the note.");
      expect(prompt).toContain("In the note of gate 9 list every failure as rule: file (detail) and give only the number of warnings, never the warnings themselves.");
      expect(prompt).toContain("A gate 9 that is FAIL or BLOCKED means allPass is false.");
    }
    expect(withBase).toContain("Set allPass to true only when all 9 gates are PASS: a SKIPPED gate 3 is not a PASS.");
  });

  it("O2-3-AC2-1 --labels comes only from the label node, keeps only labels of a safe shape, and the run still works with no label", async () => {
    const labels = ["type:chore", "area:testing", "bad label", "x,y", "$(rm -rf x)", "a;b", "risk.v2_x-1"];
    const build = await promptOf(githubArgs, { labels });
    expect(build).toContain(`${scopeCmd("origin/milestone/shop-m1", "origin/milestone/shop-m1", ` --labels type:chore,area:testing,risk.v2_x-1 --plan ${planPath}`)}. It prints`);
    for (const bad of ["bad label", "x,y", "$(rm", "a;b"]) expect(build).not.toContain(bad);
    const fixed = await promptOf(fixArgs, { labels: ["type:chore", "area:testing"] });
    expect(fixed).toContain(`${scopeCmd("origin/milestone/shop-m1", "9c5f2d2", ` --labels type:chore,area:testing ${fixScopeArgs}`)}. It prints`);
    // every label unsafe: no --labels at all; no issue: no label node and no --labels
    expect(await promptOf(githubArgs, { labels: ["bad label"] })).not.toContain("--labels");
    expect(await promptOf({ base: githubArgs.base, branch: githubArgs.branch })).not.toContain("--labels");
  });

  it("O2-3-AC2-1 --plan is for build mode only, and its file holds the sorted unique union of the package file lists, written before gate 9", async () => {
    const plan = planOf(["lib/b.ts", "a.ts", "docs/[id]/x.md"], ["a.ts", "c/*.ts"]);
    const files = ["a.ts", "c/*.ts", "docs/[id]/x.md", "lib/b.ts"];
    const build = await promptOf(githubArgs, { plan });
    const line = JSON.stringify({ files });
    expect(build).toContain(`Before gate 9, write exactly this one line of JSON, and nothing else, to the file ${planPath} (use the Write tool, or a quoted heredoc so that the shell does not change names like [invoiceId]; mkdir -p /tmp/orkus/shop/slice-12-m1-s1-schema/build first): ${line} Never change that line.`);
    expect(build.indexOf(line)).toBeLessThan(build.indexOf("this exact command and no other: d=$(mktemp -d)"));
    expect(build).toContain("Put that short line, exactly as printed, in the field scopeLine of gate 9");
    const fixed = await promptOf(fixArgs, { plan });
    expect(fixed).not.toContain("Before gate 9, write exactly this one line");
    expect(fixed).not.toMatch(/ --plan /);
    expect(fixed).toContain(fixScopeArgs);
    expect(fixed).toContain("The script builds the plan of this fix run itself");
  });

  it("O2-3-AC2-1 the gate schema takes scopeLine and scopeResult on a gate and no retyped plan fields, and gate 9 is part of every gate round", async () => {
    const { calls } = await run(githubArgs, { gates: [fail, pass] });
    const runs = gateRunsOf(calls);
    expect(runs).toHaveLength(2);
    for (const call of runs) {
      expect(call.prompt).toContain("Gate 9 is the scope gate");
      const item = (call.options.schema as { properties: { gates: { items: { properties: Record<string, unknown>; required: string[] } } } }).properties.gates.items;
      expect(item.properties.scopeLine).toEqual({ type: "string" });
      expect(item.properties.scopeResult).toEqual({ type: "string" });
      expect(item.properties.planHash).toBeUndefined();
      expect(item.properties.planCount).toBeUndefined();
      expect(item.required).toEqual(["number", "result"]);
    }
  });

  it("O2-3-AC2-2 a gate 9 FAIL starts a fix round that gets its note, and the next round with a PASS ends the loop", async () => {
    const files = ["lib/x.ts"];
    const note = "deleted-test: lib/x.test.ts (a deleted test file that the plan does not list)";
    const { calls, result } = await run(githubArgs, { gates: [gatesOf(files, "FAIL", false, note), gatesOf(files, "PASS", true)] });
    const fixRound = calls.find((call) => String(call.options.label).startsWith("fix round"));
    expect(fixRound).toBeTruthy();
    expect(fixRound!.prompt).toContain('"number":9');
    expect(fixRound!.prompt).toContain("deleted-test: lib/x.test.ts");
    expect(gateRunsOf(calls)).toHaveLength(2);
    expect(result.rounds).toBe(1);
    expect(result.gates).toMatchObject({ allPass: true });
    expect(gate9Of(result).result).toBe("PASS");
  });

  it("O2-3-AC2-2 a gate 9 PASS with warnings keeps allPass true and starts no fix round, in build mode and in fix mode", async () => {
    const files = ["lib/x.ts"];
    const note = "ork-scope: PASS, range origin/milestone/shop-m1...HEAD, 7 rules checked, 3 files; outside-plan: lib/other.ts";
    const build = await run(githubArgs, { gates: [gatesOf(files, "PASS", true, note)] });
    expect(build.result.rounds).toBe(0);
    expect(build.result.gates).toMatchObject({ allPass: true });
    expect(gate9Of(build.result)).toMatchObject({ result: "PASS", note });
    expect(calls_fixRounds(build.calls)).toBe(0);
    // fix mode has no plan: a gate 9 without planHash is no mismatch
    const fix = await run(fixArgs, { gates: [{ allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, { number: 9, result: "PASS", note: note.replace("origin/milestone/shop-m1", "9c5f2d2"), scopeLine: scopeJsonLine("9c5f2d2...HEAD", null) }] }] });
    expect(fix.result.gates).toMatchObject({ allPass: true });
    expect(gate9Of(fix.result).result).toBe("PASS");
    expect(calls_fixRounds(fix.calls)).toBe(0);
  });

  it("O2-3-AC2-2 a gate 9 that is not PASS keeps allPass false even when the runner said true", async () => {
    const files = ["lib/x.ts"];
    const fix = await run(fixArgs, { gates: [{ allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, { number: 9, result: "FAIL", note: "ci-change: .github/x.yml", scopeLine: scopeJsonLine("9c5f2d2...HEAD", null, { pass: false }) }] }, pass] });
    expect(calls_fixRounds(fix.calls)).toBe(1);
    const build = await run(githubArgs, { gates: [gatesOf(files, "FAIL", true, "lockfile: package-lock.json"), pass] });
    expect(calls_fixRounds(build.calls)).toBe(1);
  });

  it("O2-3-AC2-3 a planHash that differs from the workflow's own hash turns gate 9 to BLOCKED and allPass false, and no fix round starts", async () => {
    const files = ["lib/x.ts"];
    const wrong: Gate = { allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, gate9(files, { scopeLine: scopeJsonLine("origin/milestone/shop-m1...HEAD", files, { planHash: listHash(["other.ts"]) }), note: "from the script" })] };
    const { calls, result, logs } = await run(githubArgs, { gates: [wrong, pass] });
    expect(result.gates).toMatchObject({ allPass: false });
    const gate = gate9Of(result);
    expect(gate.result).toBe("BLOCKED");
    expect(gate.note).toContain("plan check: the plan hash or count of gate 9 does not match the plan of this run");
    expect(gate.note).toContain(`hash ${listHash(files)}`);
    expect(gate.note).toContain("from the script");
    expect(logs.some((line) => line.startsWith("Gate 9 is BLOCKED"))).toBe(true);
    // Only a BLOCKED gate remains: the loop stops and no engineer is asked
    expect(calls_fixRounds(calls)).toBe(0);
    expect(gateRunsOf(calls)).toHaveLength(1);
    // the answer of the agent is not changed in place
    expect(wrong.allPass).toBe(true);
    expect(wrong.gates[1].result).toBe("PASS");
  });

  it("O2-3-AC2-4 a gate runner answer with no gate 9 is BLOCKED and allPass false, in build mode and in fix mode, and no fix round starts", async () => {
    for (const args of [githubArgs, fixArgs]) {
      const given: Gate = { allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, { number: 8, result: "PASS" }] };
      const { calls, result, logs } = await run(args, { gates: [given], noGate9Fill: true });
      expect(result.gates).toMatchObject({ allPass: false });
      const gate = gate9Of(result);
      expect(gate.result).toBe("BLOCKED");
      expect(gate.note).toContain("no result for gate 9");
      expect(logs.some((line) => line.startsWith("Gate 9 is BLOCKED"))).toBe(true);
      // BLOCKED starts no fix round, and the other gates are kept
      expect(calls_fixRounds(calls)).toBe(0);
      expect((result.gates as Gate).gates.map((g) => g.number)).toEqual([1, 8, 9]);
      // the answer of the agent is not changed in place
      expect(given.allPass).toBe(true);
      expect(given.gates).toHaveLength(2);
    }
  });

  it("O2-3-AC2-5 a fix run brief hands the script the build plan file and the triage file, a build run keeps its own plan", async () => {
    const fixed = await promptOf(fixArgs);
    expect(fixed).toContain(`${scopeCmd("origin/milestone/shop-m1", "9c5f2d2", ` ${fixScopeArgs}`)}. It prints`);
    expect(fixed).toContain("The script builds the plan of this fix run itself");
    const build = await promptOf(githubArgs);
    expect(build).not.toContain("--triage");
    expect(build).not.toContain("--build-plan");
  });

  it("O2-3-AC2-3 a planCount that differs, or a gate 9 with no planHash and no planCount, is BLOCKED in build mode; a matching pair is not", async () => {
    const files = ["a.ts", "b.ts"];
    const plan = planOf(files);
    const count: Gate = { allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, gate9(files, { scopeLine: scopeJsonLine("origin/milestone/shop-m1...HEAD", files, { planCount: 1 }) })] };
    const none: Gate = { allPass: true, head: HEAD0, gates: [{ number: 1, result: "PASS" }, { number: 9, result: "PASS" }] };
    for (const [name, answer] of [["count", count], ["none", none]] as const) {
      const { result } = await run(githubArgs, { plan, gates: [answer] });
      expect(result.gates, name).toMatchObject({ allPass: false });
      expect(gate9Of(result).result, name).toBe("BLOCKED");
    }
    const ok = await run(githubArgs, { plan, gates: [gatesOf(files, "PASS", true)] });
    expect(ok.result.gates).toMatchObject({ allPass: true });
    expect(gate9Of(ok.result).result).toBe("PASS");
    // gates that fail at the same time still go through the loop
    const both: Gate = { allPass: false, head: HEAD0, gates: [{ number: 4, result: "FAIL" }, gate9(files, { scopeLine: scopeJsonLine("origin/milestone/shop-m1...HEAD", files, { planHash: "0".repeat(14) }) })] };
    const mixed = await run(githubArgs, { plan, gates: [both, gatesOf(files, "PASS", true)] });
    expect(calls_fixRounds(mixed.calls)).toBe(1);
  });

  it("O2-3-AC2-4 gate-runner.md lists 9 gates with the gate 9 command, its last line says of 9, the PR template names it and the README says 9 gates", () => {
    const agent = readFileSync(path.join(root, ".claude/agents/gate-runner.md"), "utf8");
    const gates = [...agent.matchAll(/^(\d)\. `([^`]+)`/gm)];
    expect(gates).toHaveLength(9);
    expect(gates[8][1]).toBe("9");
    expect(gates[8][2]).toBe("node scripts/github/ork-scope.mjs <from> <to> [--labels ...] [--plan ...] [--build-plan ...] [--triage ...]");
    expect(agent).toContain("## The 9 gates, in this order");
    expect(agent).toContain("Run all 9, even when one fails");
    expect(agent).toContain("`GATES: FAILED n of 9`");
    expect(agent).toContain("The brief gives the exact command with the real `<from>`, `<to>`, `--labels` and `--plan` values (a fix run gives `--build-plan` and `--triage` instead of `--plan`): run it as given");
    expect(agent).toContain("It needs no Docker and it runs last, after gate 8");
    expect(agent).toContain("`scope-plan.json` in your report folder");
    expect(agent).not.toMatch(/\b8 (release )?gates\b|of 8`/);
    expect(readFileSync(path.join(root, ".github/pull_request_template.md"), "utf8")).toContain("`node scripts/github/ork-scope.mjs <from> <to> [--labels ...] [--plan ...] [--build-plan ...] [--triage ...]`");
    const readme = readFileSync(path.join(root, ".claude/workflows/README.md"), "utf8");
    expect(readme).toContain("Runs the 9 gates, reports.");
    expect(readme).toContain("the 9 gates");
    expect(source).not.toContain("8 gates");
  });

  it("O2-3-AC3-1 the command of the brief is the real CLI: ork-scope.mjs answers --help and one JSON line on the range of the brief", () => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    expect(execFileSync("node", ["scripts/github/ork-scope.mjs", "--help"], { cwd: root, env, encoding: "utf8" })).toContain("Usage: node scripts/github/ork-scope.mjs");
    const line = JSON.parse(execFileSync("node", ["scripts/github/ork-scope.mjs", "HEAD", "HEAD"], { cwd: root, env, encoding: "utf8" }).split("\n")[0]);
    expect(Object.keys(line)).toEqual(["range", "pass", "failures", "warnings", "planCount", "planHash"]);
    expect(line).toMatchObject({ range: "HEAD...HEAD", pass: true, failures: [], warnings: [], planCount: null, planHash: null });
  });
});

/** The number of gate fix rounds that a run asked for */
function calls_fixRounds(calls: Call[]) {
  return calls.filter((call) => String(call.options.label).startsWith("fix round")).length;
}

describe("ork-build pre-work check", () => {
  const REFUSED_TEXT = ["OK open: #12 is open", "REFUSED milestone: #12 has no milestone: put it in the roadmap milestone it belongs to", "OK breakdown: sub-issue of the epic #1", "Pre-work check REFUSED for #12: do not start the work."];
  const refusedBefore = (calls: Call[]) => expect(calls.map((call) => call.options.label)).toEqual(["pre-work check", "orphan check"]);

  it("PWC-1: the issue arg is required: no issue, an empty issue or a bad one is refused before any agent runs", async () => {
    for (const issue of [undefined, null, ""]) {
      const { result, calls } = await run({ ...githubArgs, issue });
      expect(calls, String(issue)).toEqual([]);
      expect(result.error).toBe("args issue is required: the pre-work check (scripts/github/pre-work-check.mjs) runs for it before the planner, and a run with no issue has no breakdown to check");
    }
    const bad = await run({ ...githubArgs, issue: "abc" });
    expect(bad.calls).toEqual([]);
    expect(bad.result.error).toBe("args issue must be a positive whole number");
  });

  it("PWC-2: the pre-work check is the first call, a Haiku gate runner with the script of the main tree, before the labels and the planner", async () => {
    const { calls, result } = await run(githubArgs);
    expect(calls[0].options).toMatchObject({ agentType: "gate-runner", model: "haiku", effort: "low", phase: "Pre-work check", label: "pre-work check" });
    expect(calls[0].prompt).toContain(`unset NODE_OPTIONS; node ${MAIN}/scripts/github/pre-work-check.mjs 12`);
    expect(calls[0].prompt).toContain("write your full report to /tmp/orkus/shop/slice-12-m1-s1-schema/build/pre-work-check.md");
    expect(calls[0].options.schema).toMatchObject({ required: ["output", "exitCode", "report"] });
    expect(calls[1].options.label).toBe("issue labels");
    expect(calls.findIndex((c) => String(c.options.label).startsWith("plan "))).toBeGreaterThan(0);
    expect(result.error).toBeUndefined();
  });

  it("PWC-3: a refusal of the script refuses the run with its message, before the labels and the planner", async () => {
    const { result, calls } = await run(githubArgs, { preWork: { output: REFUSED_TEXT.join("\n"), exitCode: 1 } });
    expect(String(result.error)).toBe("the pre-work check of issue #12 refused the run, so no work starts: " + REFUSED_TEXT.join(" | "));
    refusedBefore(calls);
    const fixed = await run(fixArgs, { preWork: { output: REFUSED_TEXT.join("\n"), exitCode: 1 } });
    expect(String(fixed.result.error)).toContain("refused the run, so no work starts");
    refusedBefore(fixed.calls);
  });

  it("PWC-4: an exit code that is not 0, an agent that failed, or an answer that cannot be read is a refusal, never a pass", async () => {
    const okLines = PRE_WORK_PASS.output;
    const cases: [string, RunOptions["preWork"]][] = [
      ["exit 2 with OK lines", { output: okLines, exitCode: 2 }],
      ["exit 0 with a REFUSED line", { output: okLines + "\nREFUSED breakdown: x", exitCode: 0 }],
      ["exit 0 with an ERROR line", { output: okLines + "\nERROR something", exitCode: 0 }],
      ["exit 0 with a rule missing", { output: "OK open: #12 is open\nOK milestone: m", exitCode: 0 }],
      ["empty output", { output: "", exitCode: 0 }],
      ["the agent failed", null],
    ];
    for (const [name, preWork] of cases) {
      const { result, calls } = await run(githubArgs, { preWork });
      expect(String(result.error), name).toContain("the pre-work check of issue #12 refused the run");
      refusedBefore(calls);
    }
    const unreadable = await run(githubArgs, { preWork: { output: 5, exitCode: "0" } as never });
    expect(String(unreadable.result.error)).toContain("the answer of the check could not be read");
  });

  it("PWC-5: a passed check lets the run go on to the planner", async () => {
    const { calls } = await run(githubArgs, { preWork: PRE_WORK_PASS });
    expect(calls.some((c) => String(c.options.label).startsWith("build"))).toBe(true);
  });

  it("PWC-6 every brief that has the product line names the issue and says that the check ran: the planner, the packages, the fix engineer, the judge and the checks", async () => {
    const line = "Issue: #12. The workflow ran the pre-work check for it in code before this brief: do not run it again, and do not stop for it.\n";
    for (const args of [githubArgs, fixArgs]) {
      const { calls } = await run(args, { gates: [fail, pass] });
      const briefs = calls.filter((c) => String(c.prompt).startsWith("Product: "));
      expect(briefs.length).toBeGreaterThan(3);
      for (const call of briefs) expect(call.prompt, String(call.options.label)).toContain(line);
      expect(plannerOf((await run(githubArgs)).calls).prompt).toContain(line);
    }
    // The product line comes first and the issue line is the next line
    const planner = plannerOf((await run(githubArgs)).calls).prompt;
    expect(planner.indexOf("Product: shop.")).toBe(0);
    expect(planner.indexOf(line)).toBeGreaterThan(0);
  });
});

describe("ork-build security review", () => {
  const securityOf = (calls: Call[]) => calls.find((call) => call.options.agentType === "ork-security")!;
  const judgeResult = (result: Record<string, unknown>) => result.judge as { verdict: string; findings: { severity: string; from?: string; problem?: string }[] };
  const medium = { id: "S1", severity: "MEDIUM", where: "app/api/x/route.ts:10", problem: "No role check on the route", evidence: "e", fix: "Check the role" };

  it("SEC-1 a build run and a fix run each ask ork-security once, Opus, phase Security, with the diff, the scope, the pin of the judge and the issue", async () => {
    for (const [args, label, file] of [[githubArgs, "security M1-S1 schema", "security"], [fixArgs, "security re-check M1-S1 schema", "security-re-check"]] as const) {
      const { calls } = await run(args);
      expect(calls.filter((c) => c.options.agentType === "ork-security")).toHaveLength(1);
      const call = securityOf(calls);
      expect(call.options).toMatchObject({ label, phase: "Security", agentType: "ork-security", model: "opus", effort: "medium" });
      expect(call.options.schema).toMatchObject({ properties: { verdict: { enum: ["APPROVED", "NEEDS FIXES"] } } });
      expect(call.prompt.startsWith("Product: shop.")).toBe(true);
      expect(call.prompt).toContain("Issue: #12.");
      expect(call.prompt).toContain("a required review next to the judge and before QA");
      expect(call.prompt).toContain("access checks on every route, page and server action");
      expect(call.prompt).toContain("FIRST run git rev-parse HEAD and call that sha REVIEWED");
      expect(call.prompt).toContain(`${file}.md`);
      expect(call.prompt).toContain("Keep tool output short");
      expect(call.prompt).not.toContain("npm run");
    }
    const diff = securityOf((await run(githubArgs)).calls).prompt;
    expect(diff).toContain("git diff origin/milestone/shop-m1...HEAD");
    expect(securityOf((await run(fixArgs)).calls).prompt).toContain("git diff 9c5f2d2..HEAD");
    expect(securityOf((await run({ ...githubArgs, risk: "high" })).calls).options.effort).toBe("high");
  });

  it("SEC-2 it is asked at the same time as the judge and the gates, and the result names it", async () => {
    let securityAsked: () => void = () => {};
    const asked = new Promise<boolean>((resolve) => {
      securityAsked = () => resolve(true);
    });
    let seen: boolean | null = null;
    const { result } = await run(githubArgs, {
      onSecurity: securityAsked,
      gateAgent: async () => {
        seen = await Promise.race([asked, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300))]);
        return pass;
      },
    });
    expect(seen).toBe(true);
    expect(result.security).toMatchObject({ verdict: "APPROVED" });
    expect(judgeResult(result).verdict).toBe("APPROVED");
  });

  it("SEC-3 a verdict that is not APPROVED, or a finding of MEDIUM or above, turns the judge verdict to NEEDS FIXES, with the finding marked from security", async () => {
    const needs = await run(githubArgs, { security: { verdict: "NEEDS FIXES", findings: [medium] } });
    expect(judgeResult(needs.result).verdict).toBe("NEEDS FIXES");
    expect(judgeResult(needs.result).findings.find((f) => f.problem === medium.problem)?.from).toBe("security");
    const approvedWithMedium = await run(githubArgs, { security: { verdict: "APPROVED", findings: [medium] } });
    expect(judgeResult(approvedWithMedium.result).verdict).toBe("NEEDS FIXES");
    const low = await run(githubArgs, { security: { verdict: "APPROVED", findings: [{ ...medium, severity: "LOW" }] } });
    expect(judgeResult(low.result).verdict).toBe("APPROVED");
    expect(judgeResult(low.result).findings).toHaveLength(1);
    // A judge that already said NEEDS FIXES stays so, and findings of both are kept in rank order
    const both = await run(githubArgs, { judge: { verdict: "NEEDS FIXES", findings: [{ id: "J1", severity: "LOW", problem: "judge low" }] }, security: { verdict: "NEEDS FIXES", findings: [medium] } });
    expect(judgeResult(both.result).findings.map((f) => f.severity)).toEqual(["MEDIUM", "LOW"]);
    const fixed = await run(fixArgs, { security: { verdict: "NEEDS FIXES", findings: [medium] } });
    expect(judgeResult(fixed.result).verdict).toBe("NEEDS FIXES");
  });

  it("SEC-4 a security review that did not report blocks as a missing judge does: a dead step, outcome BLOCKED, and the verdict is NEEDS FIXES", async () => {
    for (const security of [null, {} as Answer]) {
      const { result } = await run(githubArgs, { security });
      expect((result.outcome as { state: string; dead: string[] }).state).toBe("BLOCKED");
      expect((result.outcome as { dead: string[] }).dead).toContain("the security review did not report");
      expect(judgeResult(result).verdict).toBe("NEEDS FIXES");
      expect(judgeResult(result).findings.some((f) => f.from === "security" && f.severity === "MEDIUM")).toBe(true);
      expect(result.security).toBeNull();
    }
  });

  it("SEC-5 a security review that throws is the same dead step, and the gates and the judge keep their results", async () => {
    const { result } = await run(githubArgs, { security: null, gates: [pass] });
    expect(result.gates).toMatchObject({ allPass: true });
    expect(judgeResult(result)).toBeTruthy();
  });

  it("SEC-6 the agent file exists, is Opus and a checker, and ork-verify uses it for its security pass", () => {
    const text = readFileSync(path.resolve(__dirname, "../../.claude/agents/ork-security.md"), "utf8");
    expect(text).toMatch(/^name: ork-security$/m);
    expect(text).toMatch(/^model: opus$/m);
    expect(text).toMatch(/^disallowedTools: NotebookEdit$/m);
    expect(text).toContain("**When called:** at the same moment as `ork-judge`");
    const verify = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-verify.js"), "utf8");
    expect(verify).toContain("label: 'security pass', phase: 'QA and security', agentType: 'ork-security'");
  });
});
