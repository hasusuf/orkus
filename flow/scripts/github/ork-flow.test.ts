import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHECKERS } from "../../.claude/hooks/read-only-checkers.mjs";
import { listHash } from "./diff-paths.mjs";

// Every run gets the arg main, the main tree of the project, unless the test gives its own
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);

/**
 * The Ork flow files as one set: the workflows, the agents, the product context files and the flow docs.
 * The agents are generic, and what is product specific lives in .claude/products/<product>.md.
 */

const root = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const WORKFLOWS = ["ork-build", "ork-verify", "ork-design"];
const ORK_AGENTS = ["ork-engineer", "ork-judge", "ork-qa", "ork-designer", "ork-researcher"];
const productFiles = readdirSync(path.join(root, ".claude/products")).filter((name) => name.endsWith(".md"));

/** The PRODUCTS table of a workflow file, evaluated. */
type Row = { ready?: boolean; design?: Record<string, unknown> } & Record<string, unknown>;
function productsOf(workflow: string): Record<string, Row> {
  const text = read(`.claude/workflows/${workflow}.js`);
  const start = text.indexOf("const PRODUCTS = {");
  expect(start, workflow).toBeGreaterThan(-1);
  const end = text.indexOf("\n}\n", start);
  // ork-build holds one shared CRITICAL constant that its rows reference
  const shared = text.indexOf("const CRITICAL = {");
  const constant = shared === -1 ? "" : text.slice(shared, text.indexOf("\n}\n", shared) + 3);
  return new Function("W", `${constant}\nreturn ${text.slice(start + "const PRODUCTS = ".length, end + 2)}`)((p: string) => p) as Record<string, Row>;
}

describe("the Ork agents and workflows", () => {
  it("FL-1: every agentType of the workflows is an agent file of that name", () => {
    const types = new Set<string>();
    for (const workflow of WORKFLOWS) for (const match of read(`.claude/workflows/${workflow}.js`).matchAll(/agentType: '([^']+)'/g)) types.add(match[1]);
    expect([...types].sort()).toEqual([...ORK_AGENTS, "doc-scribe", "gate-runner", "ork-security"].sort());
    for (const type of types) expect(read(`.claude/agents/${type}.md`), type).toMatch(new RegExp(`^---\\nname: ${type}\\n`));
  });

  it("FL-2: the five Ork agents carry the same Product context section, with the path of the context files in the main tree", () => {
    // The heading and its one paragraph
    const sectionOf = (text: string) => {
      const start = text.indexOf("## Product context\n\n");
      return start < 0 ? "" : text.slice(start, text.indexOf("\n\n", start + "## Product context\n\n".length));
    };
    const first = sectionOf(read(".claude/agents/ork-engineer.md"));
    expect(first).toContain("The brief names the product: shop, site or billing. When it names none, the product is shop.");
    expect(first).toContain("`<main tree>/.claude/products/<product>.md`");
    for (const agent of ORK_AGENTS) expect(sectionOf(read(`.claude/agents/${agent}.md`)), agent).toBe(first);
  });

  it("FL-8: every agent of the workflows has a Report section: full report to a file, a summary under 5,000 characters (compact reports)", () => {
    const reportOf = (text: string) => {
      const start = text.indexOf("## Report\n\n");
      return start < 0 ? "" : text.slice(start, text.indexOf("\n\n", start + "## Report\n\n".length));
    };
    const shared = reportOf(read(".claude/agents/ork-engineer.md"));
    expect(shared).toContain("Write your full report to the report file that the brief names");
    expect(shared).toContain("Your answer is only a short summary, under 5,000 characters in all");
    for (const agent of ["ork-judge", "ork-qa", "ork-designer", "gate-runner", "doc-scribe"]) expect(reportOf(read(`.claude/agents/${agent}.md`)), agent).toBe(shared);
    const researcher = reportOf(read(".claude/agents/ork-researcher.md"));
    expect(researcher).toContain("Your one output file is your full report.");
    expect(researcher).toContain("under 5,000 characters in all");
  });

  it("FL-9: no agent file names a db run that takes no slot; the engineer files run db tests through the gate script", () => {
    // A line that names a db run must name the gate script too, or say that the direct way takes no slot
    const dbRun = /npm run test:db|vitest[^\n`]*--config[^\n`]*vitest\.db\.config|vitest run[^\n`]*vitest\.db\.config/;
    const viaGate = /run-db-gate\.mjs|takes? no(ne| slot)/;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (entry.isDirectory()) walk(`${dir}/${entry.name}`);
        else if (entry.name.endsWith(".md")) files.push(`${dir}/${entry.name}`);
      }
    };
    walk(".claude/agents");
    const found: string[] = [];
    for (const file of files) {
      read(file).split("\n").forEach((line, i) => {
        if (dbRun.test(line) && !viaGate.test(line)) found.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
      expect(read(file), file).not.toMatch(/vitest run[^\n`]*vitest\.db\.config(?![^\n]*(takes? no|run-db-gate))/);
    }
    expect(found).toEqual([]);
    for (const agent of ["ork-engineer"]) expect(read(`.claude/agents/${agent}.md`), agent).toContain("node scripts/github/run-db-gate.mjs --log <log>");
  });

  it("FL-9: ork-engineer, gate-runner and ork-qa hold the load generator rule and the stop your processes rule", () => {
    // Standing rules are the last section of each file: the two rules must sit inside it, not in Report or Product context
    for (const agent of ["ork-engineer", "gate-runner", "ork-qa"]) {
      const text = read(`.claude/agents/${agent}.md`);
      const standing = text.slice(text.indexOf("## Standing rules\n"));
      expect(standing.startsWith("## Standing rules\n"), agent).toBe(true);
      expect(standing, agent).toContain("`const end = Date.now() + ms; while (Date.now() < end) {}`");
      expect(standing, agent).toContain("Stop every process you start before you hand back, and say so in your report");
      expect(standing, agent).toContain("A busy loop blocks the event loop, so a setTimeout exit never fires.");
      expect(standing, agent).toContain("The orphan check at the end of each ork-build and ork-verify run stops known load generators and names the rest.");
    }
  });

  it("FL-11: every checker agent has disallowedTools NotebookEdit in its frontmatter, the set equals CHECKERS of the read-only hook, and no other agent has a disallowedTools line", () => {
    expect([...CHECKERS].sort()).toEqual(["gate-runner", "ork-judge", "ork-ops", "ork-qa", "ork-release", "ork-researcher", "ork-security"]);
    for (const agent of readdirSync(path.join(root, ".claude/agents")).filter((name) => name.endsWith(".md")).map((name) => name.replace(/\.md$/, ""))) {
      const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(read(`.claude/agents/${agent}.md`))?.[1] ?? "";
      if (CHECKERS.includes(agent)) expect(frontmatter, agent).toMatch(/^disallowedTools: NotebookEdit$/m);
      else expect(frontmatter, agent).not.toMatch(/^disallowedTools:/m);
    }
  });

  it("FL-12: settings.json has a PreToolUse group that runs read-only-checkers.mjs for Edit, Write, MultiEdit, NotebookEdit and Bash, and the Bash group of block-uninstalled-runners.mjs is still there", () => {
    const settings = JSON.parse(read(".claude/settings.json")) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    const groups = settings.hooks.PreToolUse;
    const group = groups.find((entry) => entry.hooks.some((hook) => hook.command.includes("read-only-checkers.mjs")));
    expect(group).toBeDefined();
    expect(group?.matcher.split("|").sort()).toEqual(["Bash", "Edit", "MultiEdit", "NotebookEdit", "Write"]);
    const runners = groups.find((entry) => entry.hooks.some((hook) => hook.command.includes("block-uninstalled-runners.mjs")));
    expect(runners?.matcher).toBe("Bash");
  });
});

describe("the product context files", () => {
  it("FL-4: one file per product; ork-build and ork-verify mark a row ready exactly when its file says Status: ready, and a ready row has every key of the shop row; ork-design is ready only with a full design entry, for a ready product", () => {
    const products = productFiles.map((name) => name.replace(/\.md$/, "")).sort();
    expect(products).toEqual(["billing", "shop", "site"]);
    const statusOf = (product: string) => /^Status: (ready|stub)\./m.exec(read(`.claude/products/${product}.md`))?.[1];
    for (const workflow of ["ork-build", "ork-verify"]) {
      const table = productsOf(workflow);
      expect(Object.keys(table).sort(), workflow).toEqual(products);
      for (const product of products) {
        expect(statusOf(product), product).toBeDefined();
        expect(table[product].ready, `${workflow} ${product}`).toBe(statusOf(product) === "ready");
        if (!table[product].ready) continue;
        for (const key of Object.keys(table.shop)) expect(table[product][key], `${workflow} ${product} ${key}`).toBeTruthy();
      }
    }
    const design = productsOf("ork-design");
    expect(Object.keys(design).sort()).toEqual(products);
    expect(Object.keys(design.shop.design ?? {}).sort()).toEqual(["adrDir", "adrs", "brief", "decisionsFile", "draftsDir", "fixTags", "goal", "inputs", "judgeTags", "memFile", "newFrom", "questions", "questionsFile", "research", "returnLine", "reviseTags", "scribeTags", "tags", "topics"]);
    for (const product of products) {
      if (!design[product].design) continue;
      expect(statusOf(product), `ork-design ${product}`).toBe("ready");
      for (const key of Object.keys(design.shop.design ?? {})) expect(design[product].design?.[key], `ork-design ${product} ${key}`).toBeTruthy();
    }
  });

  it("FL-5: every product context file has the Status line, the sections that the briefs name, and no dash character", () => {
    for (const file of productFiles) {
      const text = read(`.claude/products/${file}`);
      expect(text, file).toMatch(/^Status: (ready|stub)\.$/m);
      // The next-ready tool reads "writes this file" as a stub that an issue writes
      if (/^Status: ready\.$/m.test(text)) expect(text, file).not.toContain("writes this file");
      for (const heading of ["The product", "Decisions and specs to read", "Money rules", "Email rules", "Security focus", "Test data rules", "Garden facts"]) {
        expect(text, `${file}: ${heading}`).toMatch(new RegExp(`^## ${heading}$`, "m"));
      }
      expect(text, file).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
    }
  });
});

describe("the ADR ranges of the Ork briefs", () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
  const load = (workflow: string) => withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", read(`.claude/workflows/${workflow}.js`).replace(/^export const meta/m, "const meta")));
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
  const MEM = ".claude/data/shop/model-notes.md";

  it("FL-10: the shop design briefs compare with the ADR range of the design entry and start new drafts at its first number; the build judge names no range and reads the product context", async () => {
    // The range sentences of the sample design entry of shop: the base is 0001 to 0009 and the first new draft is 0010
    const before: Record<string, string[]> = {
      "research adr-impact": [`ADR impact map. Read docs/adr/0001 to 0009 and ${MEM}. For EACH ADR from 0001 to 0009, give verdict KEEP, CHANGE or SUPERSEDE against the new model, with the reason and the sections affected.`],
      "research external-research": ["Check every factual claim about the project against docs/adr/0001 to 0009 and the code. Correct wrong facts with evidence."],
      "designer drafts": ["NEW mode: write ADR drafts from 0010 onward, one file per ADR, named NNNN-short-name.md. Check docs/adr for the highest existing number first."],
      judge: [`Compare with docs/adr/0001 to 0009, the memory file ${MEM}, `],
    };
    const high = { id: "F1", draft: "d/0032-a.md", severity: "HIGH", problem: "p", evidence: "e" };
    for (const args of [{}, { revise: true, research: "/r/research.md", decisions: "/r/decisions.md" }]) {
      const calls: { label: string; prompt: string }[] = [];
      let judged = 0;
      const agent = async (prompt: string, options: Record<string, unknown>) => {
        const label = String(options.label);
        calls.push({ label, prompt });
        if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
        if (label.startsWith("designer drafts") || label.startsWith("designer revise")) return { drafts: ["d/0032-a.md"], changeNotes: [], openQuestions: "d/q.md", pendingResearch: [] };
        if (label.startsWith("judge")) return (judged += 1) <= 2 ? { verdict: "NEEDS FIXES", findings: [high] } : { verdict: "APPROVED", findings: [] };
        if (label.startsWith("designer merge")) return { newOwnerItems: 0 };
        if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true };
        return {};
      };
      const result = await load("ork-design")(args, agent, parallel, () => {}, () => {});
      expect(result.error, JSON.stringify(args)).toBeUndefined();
      // Every step with a range sentence ran: the impact map or the research check, the designer of a NEW run, three judges
      const labels = calls.map((call) => call.label);
      expect(labels).toContain(args.revise ? "research external-research" : "research adr-impact");
      if (!args.revise) expect(labels).toContain("designer drafts");
      expect(labels.filter((label) => label.startsWith("judge"))).toEqual(["judge all drafts", "judge re-check", "judge re-check 2"]);
      for (const call of calls) {
        expect(call.prompt, call.label).not.toMatch(/0001 to 00[1-9]\d/);
        for (const sentence of before[call.label.startsWith("judge") ? "judge" : call.label] ?? []) expect(call.prompt, call.label).toContain(sentence);
      }
    }
    // The build judge names no range in its brief: it reads the product context first
    const buildCalls: { label: string; prompt: string }[] = [];
    const buildAgent = async (prompt: string, options: Record<string, unknown>) => {
      const label = String(options.label);
      buildCalls.push({ label, prompt });
      if (label.startsWith("plan")) return { packages: [{ id: "P1", title: "a", kind: "logic", critical: false, files: ["a.ts"], read: [], brief: "b" }] };
      if (label.startsWith("build")) return { worktree: "/w/t", branch: "slice/12-x", notes: "n" };
      if (label === "pre-work check") return { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "r" };
      if (label === "issue labels") return { output: JSON.stringify({ labels: [], number: 12 }), report: "r" };
      if (label === "risk paths") return { output: JSON.stringify({ range: "r", count: 0, hash: listHash([]), files: [] }), report: "r" };
      if (options.agentType === "gate-runner") return { allPass: true, head: "1234567", gates: [{ number: 1, result: "PASS" }] };
      return { verdict: "APPROVED", findings: [] };
    };
    await load("ork-build")({ slice: "S", spec: "s.md", testPlan: "p.md", base: "origin/milestone/shop-m2", branch: "slice/12-x", issue: 12 }, buildAgent, parallel, () => {}, () => {});
    const judge = buildCalls.find((call) => call.label === "judge S");
    expect(judge?.prompt).toContain("Read the product context /work/project/.claude/products/shop.md first: it names the ADRs and specs to read");
    for (const call of buildCalls) expect(call.prompt, call.label).not.toMatch(/0001 to 0009|0001` to `0009/);
  });
});
