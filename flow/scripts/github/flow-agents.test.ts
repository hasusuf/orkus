import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The agents and the docs of the flow gates.
 * These tests read the agent files, the delivery flow, the README of the workflows and the table of the evidence rules.
 */
const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const frontmatter = (file: string) => /^---\n([\s\S]*?)\n---\n/.exec(read(file))?.[1] ?? "";

const AGENTS: [string, string][] = [
  ["ork-breakdown", "haiku"],
  ["ork-security", "opus"],
  ["ork-ops", "sonnet"],
  ["ork-release", "haiku"],
  ["ork-retro", "sonnet"],
  ["ork-scrum", "haiku"],
];

describe("the agents of the flow gates", () => {
  for (const [name, model] of AGENTS) {
    it(`FA-1 ${name}: the file has its name, its model ${model} and a When called line`, () => {
      const front = frontmatter(`.claude/agents/${name}.md`);
      expect(front).toMatch(new RegExp(`^name: ${name}$`, "m"));
      expect(front).toMatch(new RegExp(`^model: ${model}$`, "m"));
      expect(read(`.claude/agents/${name}.md`)).toMatch(/^\*\*When called:\*\* .+/m);
    });
  }

  it("FA-2 ork-security: required, at the same moment as the judge, before QA, on each change, not a background scan; its scope names the six areas", () => {
    const text = read(".claude/agents/ork-security.md");
    expect(text).toContain("**When called:** at the same moment as `ork-judge`, once for each change");
    expect(text).toContain("before QA");
    expect(text).toContain("It is a required review, not a background scan");
    for (const area of ["Auth and access", "Input handling", "Secrets", "Data exposure", "Money paths", "Privacy"]) expect(text, area).toContain(`**${area}.**`);
    expect(text).toContain("You do not replace them and you do not weaken them");
  });

  it("FA-3 ork-ops: only after a release or an incident, read only checks with an explicit --context, never changes production", () => {
    const text = read(".claude/agents/ork-ops.md");
    expect(text).toContain("**When called:** only after a release");
    expect(text).toContain("when someone reports an incident");
    expect(text).toContain("always with an explicit `--context`");
    expect(text).toContain("You never change production");
    const mayNot = text.slice(text.indexOf("## You may not"), text.indexOf("## Report"));
    for (const word of ["rollout undo", "apply", "scale", "delete", "deploy", "secret"]) expect(mayNot, word).toContain(word);
    const may = text.slice(text.indexOf("## You may (read only)"), text.indexOf("## You may not"));
    expect(may).not.toMatch(/rollout undo|kubectl apply|deploy-all/);
  });

  it("FA-4 ork-release: prepares and records, has the open decision line, and holds no deploy permission", () => {
    const text = read(".claude/agents/ork-release.md");
    expect(text).toContain("**Whether ork-release runs the production deploy itself is an open decision of the owner.**");
    expect(text).toContain("**When called:** only after the second reviewer posts APPROVED");
    expect(text).toContain("NO deploy permission");
    const may = text.slice(text.indexOf("## You may\n"), text.indexOf("## You may not"));
    expect(may).not.toMatch(/deploy-all|kubectl|rollout|gh release (create|edit)/);
    const mayNot = text.slice(text.indexOf("## You may not"), text.indexOf("## Report"));
    expect(mayNot).toContain("Run the production deploy, `deploy-all.sh`");
    for (const word of ["lead time", "deploy time", "fail and recover times", "timing log", "doc-scribe"]) expect(text, word).toContain(word);
  });

  it("FA-5 ork-retro: once after each release, never a standing loop, writes to the timing log and a proposed docs edit, edits no repo file", () => {
    const text = read(".claude/agents/ork-retro.md");
    expect(text).toContain("**When called:** once after each release");
    expect(text).toMatch(/never a standing loop/i);
    expect(text).toContain("timing log");
    expect(text).toContain("A proposed docs edit");
    expect(text).toContain("Edit any file of the repo");
  });

  it("FA-6 ork-breakdown: the ready checklist has the six items, each reported MET or NOT MET", () => {
    const text = read(".claude/agents/ork-breakdown.md");
    expect(text).toContain("## Ready checklist (the Definition of Ready)");
    for (const item of ["A clear decision.", "Acceptance checks.", "The epic.", "The sub-issues.", "The milestone.", "No blocking open question."]) expect(text, item).toContain(`**${item}**`);
    expect(text).toContain("MET or NOT MET");
    expect(read("docs/process/delivery-flow.md")).toContain("`ork-breakdown` holds the ready checklist");
  });

  it("FA-7 every new agent runs only when called: no schedule, no background run, no loop", () => {
    for (const [name] of AGENTS) {
      const text = read(`.claude/agents/${name}.md`);
      expect(text, name).toMatch(/only when (it is )?called|only when you are called|run only when called|on demand|only after|When called/i);
      expect(text, name).not.toMatch(/\b(cron|every \d+ (minutes|hours)|setInterval|\/loop)\b/i);
    }
    for (const name of ["ork-security", "ork-ops", "ork-release", "ork-retro"]) expect(read(`.claude/agents/${name}.md`), name).toContain("You run only when called. You have no schedule and no background run.");
  });

  it("FA-8 doc-scribe drafts the help text and the release notes at release, and the release steps of the delivery flow name it", () => {
    expect(read(".claude/agents/doc-scribe.md")).toContain("## At release: help text and release notes");
    expect(read(".claude/agents/doc-scribe.md")).toContain("you also draft two texts");
    const flow = read("docs/process/delivery-flow.md");
    expect(flow).toContain("- **Release notes and help text.** `doc-scribe` drafts the release notes and the help text for the release");
    expect(flow).toContain("`doc-scribe` | Haiku | Dash check, ADR template check, link and number checks. At release it also drafts the release notes and the help text");
  });
});

describe("the README of the workflows and the team flow", () => {
  it("FA-10 the README shows this exact order of the team flow", () => {
    const readme = read(".claude/workflows/README.md");
    expect(readme).toContain("ork-breakdown, ork-researcher, ork-designer, ork-engineer (with doc-scribe), ork-judge + ork-security, ork-qa, gate-runner, ork-scrum (READY), the second reviewer's Garden review, ork-scrum (PASS), ork-release, live, then ork-ops and ork-retro on call");
  });

  it("FA-13 Ork Scrum appears twice: the README and the delivery flow name both runs, and so does the agent", () => {
    const readme = read(".claude/workflows/README.md");
    expect(read("docs/process/delivery-flow.md")).toContain("ork-scrum (1 of 2, ready for review), the second reviewer's Garden review, ork-scrum (2 of 2, definition of done), ork-release");
    expect(readme.match(/ork-scrum \((READY|PASS)\)/g)).toEqual(["ork-scrum (READY)", "ork-scrum (PASS)"]);
    const agent = read(".claude/agents/ork-scrum.md");
    expect(agent).toMatch(/^\*\*When called:\*\* on demand, twice for each piece of work/m);
    expect(agent).toContain("`--ready`");
    expect(agent).toContain("READY FOR REVIEW");
    expect(agent).toContain("the final run after the second reviewer's APPROVED");
    const flow = read("docs/process/delivery-flow.md");
    expect(flow).toContain("`node scripts/github/ork-scrum.mjs <issue> --ready` (\"Ork Scrum: READY FOR REVIEW\": the review starts only from a READY state)");
    expect(flow).toContain("**Before the second reviewer: the READY run**");
    expect(read(".claude/agents/gate-runner.md")).toContain("`node scripts/github/ork-scrum.mjs <issue> --ready` before the second reviewer's review");
  });

  it("FA-11 every agent of the diagram has an agent file with the model of the diagram, and the model map of the README lists it", () => {
    const readme = read(".claude/workflows/README.md");
    const expected: [string, string][] = [["ork-researcher", "sonnet"], ["ork-designer", "opus"], ["doc-scribe", "haiku"], ["ork-judge", "opus"], ["ork-security", "opus"], ["ork-qa", "sonnet"], ["gate-runner", "haiku"], ["ork-release", "haiku"], ["ork-ops", "sonnet"], ["ork-retro", "sonnet"], ["ork-breakdown", "haiku"], ["ork-scrum", "haiku"]];
    for (const [name, model] of expected) {
      expect(frontmatter(`.claude/agents/${name}.md`), name).toMatch(new RegExp(`^model: ${model}$`, "m"));
      expect(readme, name).toMatch(new RegExp(`^\\| ${name}[^|]* \\| ${model} \\|`, "m"));
    }
  });

});

describe("the definition of done", () => {

  it("FA-22 the definition of done points to the one table, names the lines with #<pr>, the two runs, the voiding rule and the markers", () => {
    const flow = read("docs/process/delivery-flow.md");
    const start = flow.indexOf("**Definition of done.**");
    const paragraph = flow.slice(start, flow.indexOf("\n", start));
    for (const part of ["[docs/process/evidence-rules.md](evidence-rules.md)", "<Name>: <verdict> #<pr> <commit> [<Garden tag>] <source>", "Judge, Security, Gates, Tests, QA, Designer and Second reviewer", "claimed verdicts with their source", "READY FOR REVIEW", "the review starts only from a READY state", "may not close a story, close an epic or sign off a release before that recorded pass", "A fix after the review voids"]) expect(paragraph, part).toContain(part);
    // The delivery flow links to the table and no longer restates the case by case rules
    for (const gone of ["**The designer's line**", "**An epic closed by its milestone PR**", "**Which lines when (a slice story)**", "**The evidence lines.**"]) expect(flow, gone).not.toContain(gone);
  });
});

describe("working rules and output rules", () => {
  const RULES = ["Think before coding.", "Simplicity first.", "Surgical changes.", "Goal driven."];
  const AGENTS_WITH_REPORT = ["ork-engineer", "ork-qa", "ork-judge", "ork-designer", "ork-researcher", "gate-runner", "ork-security", "ork-breakdown", "ork-scrum", "ork-release", "ork-ops", "ork-retro", "doc-scribe"];

  it("WR-1 ork-engineer.md carries the four rule names, and rule 4 has the scoped suite and the full suite on Garden", () => {
    const text = read(".claude/agents/ork-engineer.md");
    expect(text).toContain("## Working rules");
    RULES.forEach((rule, i) => expect(text, rule).toContain(`${i + 1}. **${rule}**`));
    expect(text).toContain("the guard tests that pin other files");
    expect(text).toContain("the ledger check");
    expect(text).toContain("The full suite runs on Garden (dev-cluster) against the release candidate");
    expect(text).toContain("the command, the commit SHA, the Garden tag, the pass count and the duration");
  });

  it("OR-2 each agent file has a report line of about 25 lines with the verdict, the counts and the path of the log, as a second paragraph so the shared Report paragraph stays the same", () => {
    for (const name of AGENTS_WITH_REPORT) {
      const text = read(`.claude/agents/${name}.md`);
      const start = text.indexOf("## Report\n\n");
      expect(start, name).toBeGreaterThan(-1);
      const section = text.slice(start, text.indexOf("\n## ", start + 5) === -1 ? undefined : text.indexOf("\n## ", start + 5));
      expect(section, name).toContain("about 25 lines");
      expect(section, name).toMatch(/path of the (full )?(log|report)|paths? of|give (its|their) paths?|give the issue numbers|give the path/);
    }
  });

  it("OR-3 the filter script exists with its test, and trims by the rules of the issue", () => {
    const script = read("scripts/github/trim-output.mjs");
    expect(script).toContain("MAX_FAILURES = 10");
    expect(script).toContain("MAX_FAILURE_LINES = 8");
    expect(script).toContain("TAIL_LINES = 40");
    expect(existsSync(path.join(ROOT, "scripts/github/trim-output.test.ts"))).toBe(true);
  });
});

describe("the README under the team flow", () => {
  it("P3-1 the README lists where the files differ from the order of the team flow", () => {
    const readme = read(".claude/workflows/README.md");
    const image = readme.indexOf("## The team flow");
    const list = readme.indexOf("Where the files differ from this order:");
    expect(image).toBeGreaterThan(-1);
    expect(list).toBeGreaterThan(image);
    for (const part of ["`ork-release` prepares and records the release", "the 9 gates run at the same time as the judge", "The designer's Garden verdict is a step of its own before the second reviewer's review"]) expect(readme, part).toContain(part);
  });

});

describe("the table: a line counts for its PR", () => {
  it("P5-1 the table says that a line counts only for the PR it names, with no carry at merge time, and per PR sets later", () => {
    const table = read("docs/process/evidence-rules.md");
    for (const part of ["A line counts only for the PR it names", "merge-check never does for the PR's own lines", "Only READY, PASS and the range check R use carry", "per PR: its own lines, carried by squash to B"]) expect(table, part).toContain(part);
  });

});

describe("the table: the epic rule", () => {
  it("P6-1 the table has the epic rule: the epic path needs a story pass in M, no Judge line on M, the lines on M, and the range check R", () => {
    const table = read("docs/process/evidence-rules.md");
    for (const part of ["The epic rule", "at least one sub-issue has a recorded Scrum PASS whose ref is M or an ancestor of M", "no Judge on M (O5)", "**The range check R**", "`type:epic` is ignored by the evidence rule"]) expect(table, part).toContain(part);
  });
});

describe("the table: the rule files and the breakdown", () => {

  it("P8-2 CLAUDE.md and the table are class G themselves, so the rules cannot change on a Tests line alone; the table says so", () => {
    const table = read("docs/process/evidence-rules.md");
    expect(table).toContain("the two rule files themselves, `CLAUDE.md` and `docs/process/evidence-rules.md`, so that the rules cannot change on a Tests line alone");
  });

  it("P8-5 section 5 says that an epic with zero sub-issues is refused at the breakdown check", () => {
    expect(read("docs/process/evidence-rules.md")).toContain("An epic with zero sub-issues is refused at the breakdown check");
  });
});
