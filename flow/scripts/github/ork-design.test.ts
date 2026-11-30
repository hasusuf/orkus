import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Every run gets the arg main, the main tree of the project, unless the test gives its own
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);

/**
 * The workflow .claude/workflows/ork-design.js: researchers map the ADRs and the code, the designer writes ADR drafts and
 * open questions, one judge reviews all drafts with a bounded fix loop, and the scribe checks the format. Issue gave it
 * the product argument: shop and site have design inputs (billing has none yet), and every brief except the scribe's names the
 * product context. The workflow runs in an async function with the runtime's args, agent, parallel, phase and log, so this test
 * builds that function from the file (which also checks the syntax) and runs it with a fake agent that records every
 * prompt. The fake parallel runs every thunk at once and gives null for a thunk that throws, like the runtime does.
 */

const MAIN = "/work/project";
const ROOT = `${MAIN}/.claude/worktrees/site-m1`;
const text = readFileSync(path.resolve(__dirname, "../../.claude/workflows/ork-design.js"), "utf8");
const source = text.replace(/^export const meta/m, "const meta");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
const workflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", source));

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

const drafts = { drafts: ["d/0032-a.md", "d/0033-b.md"], changeNotes: ["d/change-0002.md"], openQuestions: "d/../open-questions.md", pendingResearch: [] };
const highFinding = { draft: "d/0032-a.md", severity: "HIGH", problem: "a conflict with ADR 0009", ownerDecision: true };

/** Runs the workflow. The first judge finds one HIGH finding that needs the owner, so a fix round, a re-check and the merge run. */
async function run(args: Record<string, unknown>) {
  const calls: Call[] = [];
  const logs: string[] = [];
  let judged = 0;
  const agent = async (prompt: string, options: Record<string, unknown>) => {
    calls.push({ prompt, options });
    const label = String(options.label);
    if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
    if (label.startsWith("designer drafts") || label.startsWith("designer revise")) return drafts;
    if (label.startsWith("judge")) {
      judged += 1;
      return judged === 1 ? { verdict: "NEEDS FIXES", findings: [highFinding] } : { verdict: "APPROVED", findings: [] };
    }
    if (label.startsWith("designer merge")) return { newOwnerItems: 1 };
    if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true };
    return {};
  };
  const result = await workflow(args, agent, parallel, () => {}, (line: string) => logs.push(line));
  return { result, calls, logs };
}

describe("ork-design as a workflow script", () => {
  const metaText = text.slice(text.indexOf("export const meta = ") + "export const meta = ".length, text.indexOf("\n}\n") + 2);

  it("DS-1: keeps meta a pure literal: strings, braces, brackets, commas and keys only", () => {
    const withoutStrings = metaText.replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
    expect(withoutStrings).toMatch(/^[\s{}[\],:'A-Za-z]*$/);
  });

  it("DS-2: lists every phase that the script starts in meta, by the exact title, each with a detail", () => {
    const meta = new Function(`return ${metaText}`)() as { name: string; phases: { title: string; detail: string }[] };
    const used = [...text.matchAll(/\bphase\('([^']+)'\)/g), ...text.matchAll(/phase: '([^']+)'/g)].map((match) => match[1]);
    expect(meta.name).toBe("ork-design");
    expect([...new Set(used)].sort()).toEqual(meta.phases.map((phase) => phase.title).sort());
    for (const phase of meta.phases) expect(phase.detail.length, phase.title).toBeGreaterThan(40);
  });

  it("DS-3: uses nothing that the workflow runtime refuses, and no em dash or en dash", () => {
    expect(text).not.toMatch(/Date\.now\(|Math\.random\(|new Date\(\)/);
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    expect(text).not.toMatch(dashes);
  });
});

describe("ork-design product", () => {
  const line = `Product: shop. Read the product context ${MAIN}/.claude/products/shop.md first: it names the ADRs and specs to read, the money and email rules, the test data rules and the Garden facts of the product.\n`;

  it("DS-4: without the arg the product is shop: every brief but the scribe's starts with the product line", async () => {
    const { calls, result } = await run({ goal: "G" });
    expect(calls.map((call) => String(call.options.label))).toEqual([
      "research adr-impact",
      "research product-code",
      "research platform-modules",
      "designer drafts",
      "judge all drafts",
      "designer fix r1 g1",
      "judge re-check",
      "designer merge the owner items",
      "scribe all files",
    ]);
    for (const call of calls) {
      if (call.options.agentType === "doc-scribe") expect(call.prompt).not.toContain("Product: ");
      else expect(call.prompt.startsWith(line), String(call.options.label)).toBe(true);
    }
    expect(result).toMatchObject({ product: "shop", rounds: 1, newOwnerItems: 1, finalVerdict: "APPROVED" });
  });

  it("DS-5: the shop design inputs are the ones of the shop workflow: the goal, the drafts folder and the files", async () => {
    const { calls } = await run({ product: "shop" });
    const research = calls[0].prompt;
    expect(research).toContain("Goal: Design the shop product model (see the model notes of the product).");
    expect(research).toContain("Write the full report to .claude/data/shop/adr-drafts/../research/adr-impact.md");
    expect(research).toContain(`Read docs/adr/0001 to 0009 and .claude/data/shop/model-notes.md. For EACH ADR from 0001 to 0009, give verdict KEEP, CHANGE or SUPERSEDE against the new model`);
    const design = calls.find((call) => call.options.label === "designer drafts")!.prompt;
    expect(design).toContain("the research questions .claude/data/shop/research-questions.md");
    expect(design).toContain("Write into .claude/data/shop/adr-drafts:");
    const judge = calls.find((call) => call.options.label === "judge all drafts")!.prompt;
    expect(judge).toContain("and .claude/data/shop/decisions-for-owner.md.");
    expect(judge).toContain("PENDING-RESEARCH tags that are missing or wrong (see .claude/data/shop/research-questions.md)");
  });

  it("DS-6: the args goal and draftsDir still win over the defaults of the product", async () => {
    const { calls } = await run({ goal: "Other goal", draftsDir: "x/drafts" });
    expect(calls[0].prompt).toContain("Goal: Other goal");
    expect(calls[0].prompt).toContain("Write the full report to x/drafts/../research/adr-impact.md");
  });

  it("DS-8: every agent writes its full report to a file: a researcher in the research folder, the others in the folder of the run", async () => {
    const { calls, result } = await run({ goal: "G" });
    const DIR = "/tmp/orkus/shop/design/new";
    const files = calls.map((call) => /Write the full report to (\S+?\.md)|write your full report to (\S+?\.md)/.exec(call.prompt)?.slice(1).find(Boolean) ?? null);
    expect(files).toEqual([
      ".claude/data/shop/adr-drafts/../research/adr-impact.md",
      ".claude/data/shop/adr-drafts/../research/product-code.md",
      ".claude/data/shop/adr-drafts/../research/platform-modules.md",
      `${DIR}/designer-drafts.md`,
      `${DIR}/judge-all-drafts.md`,
      `${DIR}/designer-fix-r1-g1.md`,
      `${DIR}/judge-re-check-1.md`,
      `${DIR}/designer-merge.md`,
      `${DIR}/scribe.md`,
    ]);
    for (const call of calls) {
      const required = (call.options.schema as { required: string[] }).required;
      expect(required, String(call.options.label)).toContain(call.options.agentType === "ork-researcher" ? "file" : "report");
    }
    expect(calls[0].prompt).toContain("Keep it short: at most 15 lines of summary, each item with its id, its verdict and a one line reason, and the evidence only in the report.");
    expect(result.reports).toBe(DIR);
  });

  it("DS-9: the fixers read the whole findings of a review over 5000 characters; only the result copy of the findings is cut", async () => {
    const calls: Call[] = [];
    let judged = 0;
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `F${i + 1}`, draft: `d/00${32 + (i % 2)}-x.md`, severity: i < 4 ? "HIGH" : "LOW", problem: "p".repeat(1200), evidence: "e".repeat(60), ownerDecision: false }));
    const REPORT = "/tmp/orkus/shop/design/new/judge-all-drafts.md";
    const agent = async (prompt: string, options: Record<string, unknown>) => {
      calls.push({ prompt, options });
      const label = String(options.label);
      if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
      if (label.startsWith("designer drafts")) return drafts;
      if (label.startsWith("judge")) return (judged += 1) === 1 ? { verdict: "NEEDS FIXES", findings: many, report: REPORT } : { verdict: "NEEDS FIXES", findings: many.slice(4), report: "/tmp/orkus/shop/design/new/judge-re-check-1.md" };
      if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true, report: "/r/s.md" };
      return { summary: "done", report: "/r/x.md" };
    };
    const logs: string[] = [];
    const result = await workflow({}, agent, parallel, () => {}, (line: string) => logs.push(line));
    const fixers = calls.filter((call) => String(call.options.label).startsWith("designer fix"));
    expect(fixers.map((call) => /Touch ONLY these files: ([^.]+\.md(?:, [^.]+\.md)*)\./.exec(call.prompt)?.[1])).toEqual(["d/0032-x.md", "d/0033-x.md"]);
    expect(fixers[0].prompt).toContain(`The full evidence of the findings is in the report of the judge, ${REPORT}.`);
    expect(fixers[0].prompt).toContain(`\n\n${JSON.stringify(many.filter((f) => f.severity === "HIGH" && f.draft === "d/0032-x.md"))}\n\n`);
    // The result copy of the last review is cut, and keeps every finding with its draft
    const left = result.findingsLeft as { id: string; draft: string; problem: string }[];
    expect(left.map((f) => [f.id, f.draft])).toEqual(many.slice(4).map((f) => [f.id, f.draft]));
    expect(JSON.stringify(left).length).toBeLessThanOrEqual(5000);
    expect(left[0].problem).toMatch(/\[cut: see the report file\]$/);
    expect(logs.join("\n")).toContain("The result copy of the last review had");
  });

  it.each([
    ["billing", "args product billing has no design inputs in this workflow"],
    ["store", "args product must be one of shop, site, billing"],
  ])("DS-7: refuses the product %s and runs no agent", async (product, message) => {
    const { result, calls, logs } = await run({ product });
    expect(String(result.error)).toContain(message);
    expect(result).toMatchObject({ drafts: [], openQuestions: null, pendingResearch: [] });
    expect(calls).toHaveLength(0);
    expect(logs.join("\n")).toContain("Bad args: ");
  });

  it("DS-10: a design entry that lacks a key of the shop design entry is refused, so no brief reads undefined", async () => {
    // Delete one key from the real site entry by a source replace
    const changed = source.replace("      newFrom: '0013',\n", "");
    expect(changed).not.toBe(source);
    const partial = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", changed));
    const calls: string[] = [];
    const result = await partial({ product: "site", root: ROOT }, async (prompt: string) => (calls.push(prompt), null), parallel, () => {}, () => {});
    expect(String(result.error)).toContain("args product site: its design entry lacks newFrom, so a brief would read undefined");
    expect(calls).toHaveLength(0);
  });

  it("DS-13: no shop text reaches a brief for another product: the whole product text of the briefs is in the design entry", async () => {
    // The real design entry of the site, with no source replace, in a new run and in a revise run
    // Words that only the shop design entry holds
    const courseText = /PENDING-RESEARCH|research question|0001 to 0009|customer accounts|the new model|0010/i;
    for (const args of [{ product: "site", root: ROOT }, { product: "site", root: ROOT, revise: true, research: "/r/claims-research.md", decisions: "/r/decisions.md" }]) {
      const calls: Call[] = [];
      let judged = 0;
      const agent = async (prompt: string, options: Record<string, unknown>) => {
        calls.push({ prompt, options });
        const label = String(options.label);
        if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
        if (label.startsWith("designer drafts") || label.startsWith("designer revise")) return drafts;
        if (label.startsWith("judge")) return (judged += 1) === 1 ? { verdict: "NEEDS FIXES", findings: [highFinding], report: "/r/j1.md" } : { verdict: "APPROVED", findings: [], report: "/r/j2.md" };
        if (label.startsWith("designer merge")) return { newOwnerItems: 1, report: "/r/m.md" };
        if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true, report: "/r/s.md" };
        return { summary: "done", report: "/r/x.md" };
      };
      const result = await workflow(args, agent, parallel, () => {}, () => {});
      expect(result.error, JSON.stringify(args)).toBeUndefined();
      expect(calls.length, JSON.stringify(args)).toBeGreaterThanOrEqual(6);
      for (const call of calls) expect(call.prompt, `${JSON.stringify(args)} ${String(call.options.label)}`).not.toMatch(courseText);
      // The site text did reach the briefs
      expect(calls.some((call) => call.prompt.includes("docs/adr/0001 to 0012"))).toBe(true);
    }
  });

  it("DS-15: the site briefs compare the drafts with the range of the site entry (0001 to 0012), draft from 0013, and never name the range of shop", async () => {
    for (const args of [{ product: "site", root: ROOT }, { product: "site", root: ROOT, revise: true, research: "/r/claims-research.md", decisions: "/r/decisions.md" }]) {
      const calls: Call[] = [];
      const agent = async (prompt: string, options: Record<string, unknown>) => {
        calls.push({ prompt, options });
        const label = String(options.label);
        if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
        if (label.startsWith("designer drafts") || label.startsWith("designer revise")) return drafts;
        if (label.startsWith("judge")) return { verdict: "APPROVED", findings: [], report: "/r/j.md" };
        if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true, report: "/r/s.md" };
        return { summary: "done", report: "/r/x.md" };
      };
      const result = await workflow(args, agent, parallel, () => {}, () => {});
      expect(result.error, JSON.stringify(args)).toBeUndefined();
      const named = (label: string) => calls.filter((call) => String(call.options.label).startsWith(label));
      for (const call of calls) expect(call.prompt, String(call.options.label)).not.toContain("0001 to 0009");
      expect(named("judge")[0].prompt).toContain(`Compare with ${ROOT}/docs/adr/0001 to 0012`);
      if (args.revise) {
        expect(named("designer revise")).toHaveLength(1);
        expect(named("research")[0].prompt).toContain(`${ROOT}/docs/adr/0001 to 0012`);
      } else {
        expect(named("designer drafts")[0].prompt).toContain("write ADR drafts from 0013 onward");
        expect(named("designer drafts")[0].prompt).toContain("Design the structure and the design system of the site: the site ADRs 0013 and 0014");
        expect(named("research adr-impact")[0].prompt).toContain(`Read ${ROOT}/docs/adr/0001 to 0012`);
        expect(named("research adr-impact")[0].prompt).toContain("For EACH ADR from 0001 to 0012");
      }
    }
    // The shop entry keeps its own range: 0001 to 0009 and 0010
    const { calls } = await run({ goal: "G" });
    expect(calls.find((call) => call.options.label === "judge all drafts")?.prompt).toContain("Compare with docs/adr/0001 to 0009");
    expect(calls.find((call) => call.options.label === "designer drafts")?.prompt).toContain("write ADR drafts from 0010 onward");
  });

  it("DS-16: a site run resolves every site path against args root, and a run without a valid root is refused before any agent runs ", async () => {
    // Every path of the site files in every brief is absolute and under the root
    for (const args of [{ product: "site", root: ROOT }, { product: "site", root: ROOT, revise: true, research: "/r/claims-research.md", decisions: "/r/decisions.md" }]) {
      const calls: Call[] = [];
      const agent = async (prompt: string, options: Record<string, unknown>) => {
        calls.push({ prompt, options });
        const label = String(options.label);
        if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
        if (label.startsWith("designer drafts") || label.startsWith("designer revise")) return drafts;
        if (label.startsWith("judge")) return { verdict: "NEEDS FIXES", findings: [highFinding], report: "/r/j.md" };
        if (label.startsWith("designer merge")) return { newOwnerItems: 1, report: "/r/m.md" };
        if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true, report: "/r/s.md" };
        return { summary: "done", report: "/r/x.md" };
      };
      const result = await workflow(args, agent, parallel, () => {}, () => {});
      expect(result.error, JSON.stringify(args)).toBeUndefined();
      expect(result.decisionsFile).toBe(`${ROOT}/.claude/data/site/decisions-for-owner.md`);
      expect(calls.length).toBeGreaterThanOrEqual(6);
      let seen = 0;
      for (const call of calls) {
        for (const match of call.prompt.matchAll(/(?<![A-Za-z0-9_./-])((?:\/[^\s,;)'"]*)?(?:\.claude|docs)\/[^\s,;)'"]+)/g)) {
          seen += 1;
          expect(match[1].startsWith(`${ROOT}/`) || match[1].startsWith(`${MAIN}/.claude/products/`), `${String(call.options.label)}: ${match[1]}`).toBe(true);
        }
      }
      expect(seen).toBeGreaterThan(10);
      // both code topics read under the root, and no prompt names a code path in the main tree
      if (!args.revise) {
        const siteCode = calls.find((call) => call.options.label === "research site-code")!.prompt;
        const platform = calls.find((call) => call.options.label === "research platform-modules")!.prompt;
        for (const code of [`${ROOT}/app`, `${ROOT}/components`, `${ROOT}/middleware.ts`]) expect(siteCode, code).toContain(code);
        for (const code of [`${ROOT}/lib`]) expect(platform, code).toContain(code);
        expect(siteCode).toContain(`Read the code under the root ${ROOT}/ only, never the main tree`);
        expect(platform).toContain(`Read the code under the root ${ROOT}/ only, never the main tree`);
      } else {
        // the revise research check reads the code under the root only
        const check = calls.find((call) => call.options.label === "research external-research")!.prompt;
        expect(check).toContain(`the code under the root ${ROOT}/ only, never the main tree`);
      }
      for (const call of calls) expect(call.prompt, String(call.options.label)).not.toMatch(new RegExp(`${MAIN}/(app|components|lib|middleware|server)`));
    }
    // A site run without a valid root runs no agent
    for (const root of [undefined, "", ".claude/worktrees/x", "/tmp/x", MAIN, `${MAIN}/.claude/worktrees/`, `${MAIN}/.claude/worktrees/../x`, `${MAIN}/.claude/worktrees/a/b`, 5]) {
      const { result, calls } = await run({ product: "site", root });
      expect(String(result.error), String(root)).toContain("args root is required for product site");
      expect(calls).toHaveLength(0);
    }
    const bad = await run({ product: "site", root: ROOT, draftsDir: ".claude/data/site/adr-drafts" });
    expect(String(bad.result.error)).toContain("args draftsDir of a site run must be under args root");
    expect(bad.calls).toHaveLength(0);
    // The shop run needs no root and keeps its relative paths
    const shop = await run({});
    expect(shop.result.error).toBeUndefined();
    expect(shop.calls.find((call) => call.options.label === "judge all drafts")?.prompt).toContain("Compare with docs/adr/0001 to 0009");
  });

  it("DS-14: a researcher that names its report file without the .. part of the drafts folder gives no warning", async () => {
    const logs: string[] = [];
    const agent = async (prompt: string, options: Record<string, unknown>) => {
      const label = String(options.label);
      if (label.startsWith("research")) return { topic: label, file: `.claude/data/shop/research/${label.slice("research ".length)}.md`, summary: "s" };
      if (label.startsWith("designer drafts")) return { ...drafts, report: "/private/tmp/orkus/shop/design/new/designer-drafts.md" };
      if (label.startsWith("judge")) return { verdict: "APPROVED", findings: [], report: "/tmp/orkus/shop/design/new/judge-all-drafts.md" };
      return { dashesAfter: 0, templateOk: true, pendingResearchOk: true, report: `${MAIN}/../../tmp/orkus/shop/design/new/scribe.md` };
    };
    await workflow({}, agent, parallel, () => {}, (line: string) => logs.push(line));
    expect(logs.filter((line) => line.startsWith("Warning"))).toEqual([]);
    // A real other path still warns
    const other: string[] = [];
    await workflow({}, async (prompt: string, options: Record<string, unknown>) => (String(options.label).startsWith("research") ? { topic: "t", file: "/elsewhere/map.md", summary: "s" } : agent(prompt, options)), parallel, () => {}, (line: string) => other.push(line));
    expect(other.join("\n")).toContain("Warning: research adr-impact named the report file /elsewhere/map.md, not .claude/data/shop/adr-drafts/../research/adr-impact.md as the brief said.");
  });

  it("DS-11: approval comes first in every brief, the scribe's too, and a resume note from resumeFrom on keeps the earlier briefs exact", async () => {
    const approval = 'Approval: the owner approved this design run in chat (a typed "Go"). Do the task below as written.';
    const note = 'Approval: the owner typed "go on with the review" on 2026-11-22.';
    const without = await run({ goal: "G" });
    const all = await run({ goal: "G", approval });
    all.calls.forEach((call, i) => expect(call.prompt).toBe(`${approval}\n${without.calls[i].prompt}`));
    const at = without.calls.findIndex((call) => call.options.label === "judge all drafts");
    expect(at).toBe(4);
    const resumed = await run({ goal: "G", approval, resumeNote: note, resumeFrom: "judge all drafts" });
    resumed.calls.forEach((call, i) => expect(call.prompt).toBe(i < at ? all.calls[i].prompt : `${approval}\n${note}\n${without.calls[i].prompt}`));
    expect(String((await run({ resumeNote: note })).result.error)).toContain("args resumeNote and resumeFrom go together");
  });

  it("DS-12: the re-check names the report of the review that it re-checks", async () => {
    const { calls } = await run({ goal: "G" });
    const recheck = calls.find((call) => call.options.label === "judge re-check")!.prompt;
    expect(recheck).toContain("(2) did the fixes cause new HIGH findings. Report any remaining");
    const withReport = async (prompt: string, options: Record<string, unknown>) => {
      const label = String(options.label);
      if (label === "judge all drafts") return { verdict: "NEEDS FIXES", findings: [highFinding], report: "/tmp/orkus/shop/design/new/judge-all-drafts.md" };
      if (label === "judge re-check") return { verdict: "APPROVED", findings: [], report: "/tmp/orkus/shop/design/new/judge-re-check-1.md" };
      if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
      if (label.startsWith("designer drafts")) return drafts;
      if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true };
      return { newOwnerItems: 0 };
    };
    const seen: Call[] = [];
    await workflow({ goal: "G" }, async (prompt: string, options: Record<string, unknown>) => (seen.push({ prompt, options }), withReport(prompt, options)), parallel, () => {}, () => {});
    expect(seen.find((call) => call.options.label === "judge re-check")!.prompt).toContain("The report of the previous review, with its full evidence: /tmp/orkus/shop/design/new/judge-all-drafts.md.");
  });

  it("LB-3: every step label of a run is unique, so resumeFrom names one step: NEW and REVISE mode with two re-check rounds", async () => {
    const two = [highFinding, { ...highFinding, draft: "d/0033-b.md" }];
    for (const args of [{ goal: "G" }, { goal: "G", revise: true, research: "/r/research.md", decisions: "/r/decisions.md" }]) {
      const calls: Call[] = [];
      let judged = 0;
      const agent = async (prompt: string, options: Record<string, unknown>) => {
        calls.push({ prompt, options });
        const label = String(options.label);
        if (label.startsWith("research")) return { topic: label, file: `/r/${label}.md`, summary: "s" };
        if (label.startsWith("designer drafts") || label.startsWith("designer revise")) return drafts;
        if (label.startsWith("judge")) return (judged += 1) <= 2 ? { verdict: "NEEDS FIXES", findings: two } : { verdict: "APPROVED", findings: [] };
        if (label.startsWith("designer merge")) return { newOwnerItems: 1 };
        if (label.startsWith("scribe")) return { dashesAfter: 0, templateOk: true, pendingResearchOk: true };
        return {};
      };
      await workflow(args, agent, parallel, () => {}, () => {});
      const labels = calls.map((call) => String(call.options.label));
      expect(labels.filter((label, i) => labels.indexOf(label) !== i), JSON.stringify(args)).toEqual([]);
      expect(labels.filter((label) => label.startsWith("judge"))).toEqual(["judge all drafts", "judge re-check", "judge re-check 2"]);
      expect(labels).toEqual(expect.arrayContaining(["designer fix r1 g1", "designer fix r1 g2", "designer fix r2 g1", "designer fix r2 g2", "designer merge the owner items", "scribe all files"]));
    }
  });
});

describe("a product that cannot be designed is refused", () => {
  it("DS-S1: a copy of the workflow with the site design entry removed refuses site with the no design inputs message before any agent runs", async () => {
    expect(text).toContain("  site: {\n    design: {");
    const noDesign = text.replace("  site: {\n    design: {", "  site: {\n    designGone: {").replace(/^export const meta/m, "const meta");
    const noDesignWorkflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", noDesign));
    const calls: string[] = [];
    const agent = async (prompt: string) => {
      calls.push(prompt);
      return {};
    };
    const result = await noDesignWorkflow({ product: "site", root: ROOT }, agent, parallel, () => {}, () => {});
    expect(String(result.error)).toContain("args product site has no design inputs in this workflow");
    expect(calls).toHaveLength(0);
  });

  it("DS-S2: a design entry that lacks a key is refused with the lacking key and no agent runs", async () => {
    const lacking = text.replace(/\n      returnLine: 'Return the lists, with each OPEN-D point in one short line.',/, "").replace(/^export const meta/m, "const meta");
    expect(lacking).not.toBe(text);
    const lackingWorkflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", lacking));
    const calls: string[] = [];
    const result = await lackingWorkflow({ product: "site", root: ROOT }, async (prompt: string) => (calls.push(prompt), {}), parallel, () => {}, () => {});
    expect(String(result.error)).toContain("its design entry lacks returnLine");
    expect(calls).toHaveLength(0);
  });
});
