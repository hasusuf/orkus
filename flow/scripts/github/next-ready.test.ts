import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { readProjectFile } from "./project-lib.mjs";
import {
  PRODUCTS,
  USAGE,
  casePrefix,
  checkReady,
  checklistCount,
  countCases,
  findSection,
  formatText,
  leftOutReasons,
  makeGit,
  orderReady,
  parseArgs,
  parseBuild,
  readMilestoneBranches,
  readProducts,
  runNextReady,
  sliceIdOf,
} from "./next-ready.mjs";

// Every run gets the arg main, the main tree of the project, unless the test gives its own
const withMain = (fn: (...values: unknown[]) => Promise<Record<string, unknown>>) => (args?: unknown, ...rest: unknown[]) => fn({ main: "/work/project", ...((args ?? {}) as object) }, ...rest);

/**
 * The pickup script scripts/github/next-ready.mjs: it reads the board, leaves out blocked items and open
 * decisions, checks the Definition of Ready and prints the ork-build args of each ready item, in order, with the product of
 * Ork.
 * No test calls GitHub or git: a fake gh answers the GraphQL reads, and a fake git holds the files.
 */

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/github/next-ready.mjs");
const file = readProjectFile();
const milestones = readMilestoneBranches();
const M2 = "Shop M2: paid checkout";

type Item = {
  status: string | null;
  fields: Record<string, string>;
  issue: {
    number: number;
    title: string;
    state: string;
    body: string;
    url: string;
    labels: string[];
    milestone: { title: string; dueOn: string | null } | null;
    parent: { number: number; title: string; state: string; labels: string[]; blockedBy: number[] } | null;
    blockedBy: number[];
    blocking: number[];
  };
};

const epic92 = { number: 92, title: "M2: the paid checkout (shop)", state: "OPEN", labels: ["type:epic", "area:shop", "priority:p1"], blockedBy: [] as number[] };
const flowEpic = { number: 300, title: "Flow: the delivery flow and its tools (track)", state: "OPEN", labels: ["type:epic", "area:testing", "priority:p1"], blockedBy: [] as number[] };

/** A Build section as the story form writes it, with the values filled in. */
const buildSection = (values: Record<string, string>) => `### Build\n\n${Object.entries(values).map(([key, value]) => `${key}: ${value}`).join("\n")}\n`;

const sliceBuild = (number: number, id = "M2-S11") =>
  buildSection({
    slice: id,
    spec: ".claude/data/shop-v2/m2/m2-spec.md",
    section: `${id}. The real AcmePay adapter`,
    testPlan: ".claude/data/shop-v2/m2/m2-test-plan.md",
    cases: `${id}-*`,
    acceptance: `AC-${id.split("-")[1]}-01 to AC-${id.split("-")[1]}-07`,
    risk: "high",
    base: "origin/milestone/shop-m2",
    branch: `slice/${number}-${id.toLowerCase()}-acmepay-adapter`,
  });

/** A complete slice on Ready: every line of the Definition of Ready holds. */
function slice(number: number, change: Partial<Item["issue"]> = {}, fields: Record<string, string> = {}, status = "Ready"): Item {
  return {
    status,
    fields: { Status: status, Priority: "P1", Size: "M", Track: "Shop", ...fields },
    issue: {
      number,
      title: `M2-S11: The real AcmePay adapter`,
      state: "OPEN",
      body: `## Goal\n\nPay with AcmePay.\n\n### Acceptance checks\n\n- [ ] AC-S11-01\n\n${sliceBuild(number)}`,
      url: `https://github.com/OWNER/REPO/issues/${number}`,
      labels: ["type:feature", "area:shop", "priority:p1", "risk:high"],
      milestone: { title: M2, dueOn: null },
      parent: { ...epic92 },
      blockedBy: [],
      blocking: [],
      ...change,
    },
  };
}

/** A Flow chore on Ready that is its own spec and test plan. */
function chore(number: number, change: Partial<Item["issue"]> = {}, fields: Record<string, string> = {}): Item {
  return {
    status: "Ready",
    fields: { Status: "Ready", Priority: "P1", Size: "S", Track: "Flow", ...fields },
    issue: {
      number,
      title: "Flow: limit parallel local test runs",
      state: "OPEN",
      body: `## Change\n\nA slot.\n\n## Done when\n- [ ] Tests for the slot\n- [ ] No probe timeout\n\n${buildSection({ slice: "none", spec: `#${number}`, section: "Change", testPlan: `#${number}`, cases: "Done when", acceptance: "Done when", risk: "normal", base: "origin/main", branch: `chore/${number}-test-slots` })}`,
      url: `https://github.com/OWNER/REPO/issues/${number}`,
      labels: ["type:chore", "area:testing", "priority:p1"],
      milestone: null,
      parent: { ...flowEpic },
      blockedBy: [],
      blocking: [],
      ...change,
    },
  };
}

/** A git that holds the M2 spec and test plan on origin/milestone/shop-m2. */
function fakeGit(files: Record<string, string> = defaultFiles(), refs = ["origin/milestone/shop-m2", "origin/main"]) {
  return {
    hasRef: (ref: string) => refs.includes(ref),
    exists: (ref: string, name: string) => refs.includes(ref) && name in files,
    show: (ref: string, name: string) => (refs.includes(ref) && name in files ? files[name] : null),
  };
}
function defaultFiles(): Record<string, string> {
  return {
    ".claude/data/shop-v2/m2/m2-spec.md": "# M2 spec\n\n### M2-S11. The real AcmePay adapter\n\nText.\n\n### M2-S12. M2a texts and send paths (with the draft texts; the owner approves them at GA)\n",
    ".claude/data/shop-v2/m2/m2-test-plan.md": "| M2-S11-01 | a |\n| M2-S11-02 | b |\n| M2-S11-02 | again |\n| M2-S12-01 | c |\n",
  };
}

/** A GitHub that answers the board query (one page or two) and the sub-issue order of the epics. It records every call. */
function fakeBoard(items: Item[], epicOrder: Record<number, number[]> = { 92: [103, 104, 105, 106], 300: [191, 192] }, pageSize = 50) {
  const calls: { method?: string; path: string; body?: { query: string; variables: Record<string, unknown> } }[] = [];
  const gh = (request: { method?: string; path: string; body?: { query: string; variables: Record<string, unknown> } }) => {
    calls.push(request);
    const query = request.body!.query;
    if (query.includes("subIssues(first: 100)")) {
      const repository: Record<string, unknown> = {};
      for (const match of query.matchAll(/e(\d+): issue/g)) repository[`e${match[1]}`] = { number: Number(match[1]), subIssues: { nodes: (epicOrder[Number(match[1])] ?? []).map((number) => ({ number })) } };
      return { data: { repository } };
    }
    if (query.includes("projectV2(number: $number)")) {
      const start = request.body!.variables.after ? Number(request.body!.variables.after) : 0;
      const page = items.slice(start, start + pageSize);
      const nodes = page.map((item) => ({
        isArchived: false,
        fieldValues: { nodes: Object.entries(item.fields).map(([name, value]) => ({ name: value, field: { name } })) },
        content: {
          __typename: "Issue",
          ...item.issue,
          labels: { nodes: item.issue.labels.map((name) => ({ name })) },
          parent: item.issue.parent && { ...item.issue.parent, labels: { nodes: item.issue.parent.labels.map((name) => ({ name })) }, blockedBy: { nodes: item.issue.parent.blockedBy.map((number) => ({ number, state: "OPEN" })) } },
          blockedBy: { nodes: item.issue.blockedBy.map((number) => ({ number, state: "OPEN", title: "x" })) },
          blocking: { nodes: item.issue.blocking.map((number) => ({ number, state: "OPEN" })) },
        },
      }));
      const more = start + pageSize < items.length;
      return { data: { user: { projectV2: { items: { pageInfo: { hasNextPage: more, endCursor: more ? String(start + pageSize) : null }, nodes } } } } };
    }
    throw new Error(`unexpected query ${query.slice(0, 60)}`);
  };
  return { gh, calls };
}

describe("parseArgs and the command line", () => {
  it("NR-1: knows --track, --limit and --json, and refuses the rest", () => {
    expect(parseArgs([])).toEqual({ track: null, limit: null, json: false, help: false });
    expect(parseArgs(["--track", "Flow", "--limit", "3", "--json"])).toEqual({ track: "Flow", limit: 3, json: true, help: false });
    expect(parseArgs(["--track=shop", "--limit=1"])).toMatchObject({ track: "shop", limit: 1 });
    expect(() => parseArgs(["--limit", "0"])).toThrow(/whole number/);
    expect(() => parseArgs(["--limit", "two"])).toThrow(/whole number/);
    expect(() => parseArgs(["--track"])).toThrow(/Missing the value of --track/);
    expect(() => parseArgs(["--track", "--json"])).toThrow(/Missing the value/);
    expect(() => parseArgs(["--status", "Ready"])).toThrow(/Unknown argument/);
    expect(USAGE).toContain("--track");
  });

  it("NR-2: exits 0 for --help, 2 for a usage error, and 1 with a message when gh is missing (no stack trace)", () => {
    const run = (...args: string[]) => {
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: "/nonexistent" };
      delete env.NODE_OPTIONS;
      return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
    };
    const help = run("--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect(run("--limit", "x").status).toBe(2);
    const noGh = run();
    expect(noGh.status).toBe(1);
    expect(noGh.stderr).toContain("gh CLI is not installed");
  });
});

describe("parseBuild", () => {
  it("NR-3: reads the Build section of the story form, puts the issue number in <issue>, and reads slice: none", () => {
    const body = `## Goal\n\nx\n\n### Build\n\n\`\`\`\nslice: M2-S11\nspec: \`.claude/data/shop-v2/m2/m2-spec.md\`\nsection: M2-S11. The real AcmePay adapter\ntest plan: .claude/data/shop-v2/m2/m2-test-plan.md\ncases: M2-S11-*\nacceptance: AC-S11-01 to AC-S11-07\nrisk: high\nbase: origin/milestone/shop-m2\nbranch: slice/<issue>-m2-s11-acmepay\n\`\`\`\n\n### Next\n\nbranch: not this one\n`;
    const { values, source } = parseBuild(body, 103);
    expect(values).toEqual({
      slice: "M2-S11",
      spec: ".claude/data/shop-v2/m2/m2-spec.md",
      section: "M2-S11. The real AcmePay adapter",
      testPlan: ".claude/data/shop-v2/m2/m2-test-plan.md",
      cases: "M2-S11-*",
      acceptance: "AC-S11-01 to AC-S11-07",
      risk: "high",
      base: "origin/milestone/shop-m2",
      branch: "slice/103-m2-s11-acmepay",
    });
    expect(source.branch).toBe("build");
    expect(parseBuild("### Build\nslice: none\n", 5).values.slice).toBeNull();
  });

  it("NR-4: reads the lines of the older slice issues (the M2 slice body)", () => {
    const body = [
      'Parent: #92 (Shop M2). Spec: `.claude/data/shop-v2/m2/m2-spec.md`, section "M2-S11. The real AcmePay adapter" (revision 3, on `milestone/shop-m2` since `2b8a031`, PR #61; the owner\'s OK D57 A).',
      "- **Release:** M2a when the AcmePay staging keys come in time, else its own release (spec 9.1)",
      "- **Risk:** high (money, external).",
      "- **Depends on:** M2-S6; the AcmePay staging account.",
      "- **Acceptance criteria:** AC-S11-01 to AC-S11-07 (7)",
      "- **Test plan:** `.claude/data/shop-v2/m2/m2-test-plan.md`, cases M2-S11-* (9 cases)",
      "- **Branch:** `slice/<this issue>-m2-s11-the-real-acmepay-adapter`, from the head of `milestone/shop-m2` after the previous slice merged",
    ].join("\n");
    const { values, source } = parseBuild(body, 103);
    expect(values).toEqual({
      spec: ".claude/data/shop-v2/m2/m2-spec.md",
      section: "M2-S11. The real AcmePay adapter",
      risk: "high",
      acceptance: "AC-S11-01 to AC-S11-07",
      testPlan: ".claude/data/shop-v2/m2/m2-test-plan.md",
      cases: "M2-S11-*",
      branch: "slice/103-m2-s11-the-real-acmepay-adapter",
      base: "origin/milestone/shop-m2",
    });
    expect(source.spec).toBe("text");
    expect(parseBuild("- **Risk:** medium (money).", 1).values.risk).toBe("normal");
  });

  it("NR-5: the empty Build block of the story form counts as missing in every line, and a Build value wins over the older lines", () => {
    const form = parse(readFileSync(path.join(root, ".github/ISSUE_TEMPLATE/story.yml"), "utf8")) as { body: { id?: string; attributes: { value?: string } }[] };
    const template = form.body.find((item) => item.id === "build")!.attributes.value!;
    expect(parseBuild(`### Build\n\n${template}`, 7).values).toEqual({});
    const both = `${buildSection({ risk: "normal" })}\n- **Risk:** high (money).`;
    expect(parseBuild(both, 7).values.risk).toBe("normal");
  });

  it("NR-6: small helpers: the slice id of a title, the case prefix, the case count, the checklist and the section", () => {
    expect(sliceIdOf("M2-S11: The real AcmePay adapter")).toBe("M2-S11");
    expect(sliceIdOf("M1-S2a: Retire the old parts")).toBe("M1-S2a");
    expect(sliceIdOf("W3-E3-S2: Design tokens, light and dark")).toBe("W3-E3-S2");
    expect(sliceIdOf("Flow: a short path")).toBeNull();
    expect(sliceIdOf("M2: the paid checkout (shop)")).toBeNull();
    expect(sliceIdOf("API: auto-export the REST routes")).toBeNull();
    expect(casePrefix("M2-S11-*")).toBe("M2-S11-");
    expect(casePrefix("M2-S11-01 to M2-S11-09")).toBe("M2-S11-");
    expect(casePrefix("Done when")).toBeNull();
    expect(countCases(defaultFiles()[".claude/data/shop-v2/m2/m2-test-plan.md"], "M2-S11-")).toBe(2);
    expect(checklistCount("## Done when\n- [ ] a\n- [x] b\n## Next\n- [ ] c")).toBe(2);
    expect(checklistCount("### Acceptance checks\n\n- [ ] a")).toBe(1);
    expect(checklistCount("## Goal\n- [ ] a")).toBe(0);
    const spec = defaultFiles()[".claude/data/shop-v2/m2/m2-spec.md"];
    expect(findSection(spec, "M2-S11. The real AcmePay adapter", "M2-S11")).toEqual({ found: true, heading: null });
    expect(findSection(spec, "M2-S12. M2a texts and send paths (after the owner approves the texts)", "M2-S12")).toEqual({ found: true, heading: "M2-S12. M2a texts and send paths (with the draft texts; the owner approves them at GA)" });
    expect(findSection(spec, "M2-S19. Notices", "M2-S19").found).toBe(false);
  });
});

describe("checkReady: the Definition of Ready", () => {
  it("NR-7: a complete slice passes, and its args are the ork-build args", () => {
    const check = checkReady(slice(103), { milestones, git: fakeGit() });
    expect(check.missing).toEqual([]);
    expect(check.args).toEqual({
      slice: "M2-S11 (#103)",
      spec: ".claude/data/shop-v2/m2/m2-spec.md",
      testPlan: ".claude/data/shop-v2/m2/m2-test-plan.md",
      risk: "high",
      base: "origin/milestone/shop-m2",
      branch: "slice/103-m2-s11-acmepay-adapter",
      issue: 103,
      product: "shop",
    });
    expect(check.notes).toContain("2 cases M2-S11-* in the test plan");
    expect(check.build).toEqual({ section: "M2-S11. The real AcmePay adapter", cases: "M2-S11-*", acceptance: "AC-S11-01 to AC-S11-07" });
  });

  it("NR-8: a Flow chore can be its own spec and test plan, with no milestone", () => {
    const check = checkReady(chore(191), { milestones, git: fakeGit() });
    expect(check.missing).toEqual([]);
    expect(check.args).toEqual({ slice: "Flow: limit parallel local test runs (#191)", spec: "#191", testPlan: "#191", risk: "normal", base: "origin/main", branch: "chore/191-test-slots", issue: 191 });
    // the Done when list must exist when the Build section names it
    const noList = chore(191, { body: `${buildSection({ spec: "#191", section: "Change", testPlan: "#191", cases: "Done when", acceptance: "Done when", risk: "normal", base: "origin/main", branch: "chore/191-test-slots" })}` });
    expect(checkReady(noList, { milestones }).missing).toContain("the Done when list that the Build section names");
  });

  it("NR-9: names every missing line: labels, fields, milestone, epic, Build lines, branch and base rules", () => {
    const bare = slice(103, { labels: ["type:feature", "type:bug"], milestone: null, parent: null, body: "## Goal\n\nx" }, { Priority: "", Size: "", Track: "" });
    const missing = checkReady(bare, { milestones }).missing;
    expect(missing).toEqual([
      "one type: label (it has 2)",
      "an area: label",
      "one priority: label (it has 0)",
      "the Priority field",
      "the Size field",
      "the Track field",
      "a milestone (only Flow work may have none)",
      "an epic parent",
      "Build: spec",
      "Build: testPlan",
      "Build: cases",
      "acceptance criteria (Build: acceptance, or a Done when list)",
      "Build: base",
      "Build: branch",
    ]);
    const wrong = slice(
      103,
      {
        parent: { ...epic92, labels: ["area:shop"] },
        body: buildSection({ spec: "/etc/passwd", testPlan: "plan.md", cases: "M2-S11-*", acceptance: "x", risk: "normal", base: "origin/main", branch: "fix/99-acmepay" }),
      },
      { Priority: "P2" },
    );
    expect(checkReady(wrong, { milestones }).missing).toEqual([
      "the Priority field to match the label priority:p1 (it says P2)",
      "an epic parent (#92 has no type:epic label)",
      "Build: spec must be a repo path or #<issue>, not /etc/passwd",
      "Build: section",
      "Build: risk says normal, but the issue has the label risk:high",
      "Build: base must be origin/milestone/shop-m2, the branch of its milestone (it says origin/main)",
      "Build: branch must start with the number of this issue (103), not 99",
    ]);
    const notSlice = slice(103, { labels: ["type:feature", "area:shop", "priority:p1"], body: buildSection({ spec: "#103", testPlan: "#103", cases: "x", acceptance: "x", risk: "high", base: "origin/milestone/shop-m2", branch: "fix/103-acmepay" }) });
    expect(checkReady(notSlice, { milestones }).missing).toEqual(["the label risk:high (the Build section says high)", "Build: branch of the slice M2-S11 must start with slice/"]);
    expect(checkReady(slice(103, { parent: { ...epic92, state: "CLOSED" } }), { milestones }).missing).toEqual(["an open epic parent (#92 is closed)"]);
  });

  it("NR-10: checks the spec and the test plan at the base: a missing file, a missing section, a renamed heading, no case, no local ref", () => {
    const git = fakeGit();
    const moved = slice(104, { title: "M2-S12: M2a texts and send paths (after the owner approves the texts)", body: `### Acceptance checks\n- [ ] a\n${sliceBuild(104, "M2-S12").replace("M2-S12. The real AcmePay adapter", "M2-S12. M2a texts and send paths (after the owner approves the texts)")}` });
    const renamed = checkReady(moved, { milestones, git });
    expect(renamed.missing).toEqual([]);
    expect(renamed.notes).toContain('the spec heading now reads "M2-S12. M2a texts and send paths (with the draft texts; the owner approves them at GA)"');
    const gone = slice(109, { title: "M2-S17: Chat images", body: `### Acceptance checks\n- [ ] a\n${sliceBuild(109, "M2-S17")}` });
    expect(checkReady(gone, { milestones, git }).missing).toEqual(['the section "M2-S17. The real AcmePay adapter" in .claude/data/shop-v2/m2/m2-spec.md', "a case M2-S17-* in .claude/data/shop-v2/m2/m2-test-plan.md"]);
    expect(checkReady(slice(103), { milestones, git: fakeGit({}) }).missing).toEqual([
      "the spec .claude/data/shop-v2/m2/m2-spec.md on origin/milestone/shop-m2",
      "the test plan .claude/data/shop-v2/m2/m2-test-plan.md on origin/milestone/shop-m2",
    ]);
    const noRef = checkReady(slice(103), { milestones, git: fakeGit(defaultFiles(), []) });
    expect(noRef.missing).toEqual([]);
    expect(noRef.notes).toContain("files not checked: origin/milestone/shop-m2 is not a local ref (run git fetch)");
  });
});

describe("the queue", () => {
  it("NR-11: leaves out an epic, a closed issue, a blocked item, an item whose epic is blocked, an open decision, and a slice while another slice of its epic is built", () => {
    const active = new Map([[92, [slice(104, { title: "M2-S12: texts" }, {}, "In progress")]]]);
    expect(leftOutReasons(slice(103), new Map())).toEqual([]);
    expect(leftOutReasons(slice(103), active)).toEqual(["waits: #104 (In progress) of the same epic is being built, and slices run one after another"]);
    expect(leftOutReasons(chore(191), active)).toEqual([]);
    expect(leftOutReasons(slice(103, { blockedBy: [104, 7] }), new Map())).toEqual(["blocked by #104, #7 (open)"]);
    expect(leftOutReasons(slice(103, { labels: ["type:feature", "blocked", "needs:owner"] }), new Map())).toEqual(["the label blocked", "an open decision (the label needs:owner)"]);
    expect(leftOutReasons(slice(103, { parent: { ...epic92, blockedBy: [201], labels: ["type:epic", "blocked"] } }), new Map())).toEqual(["its epic #92 is blocked by #201", "its epic #92 has the label blocked"]);
    expect(leftOutReasons(slice(92, { title: "M2: the paid round", labels: ["type:epic"] }), new Map())).toEqual(["an epic: its stories are built, not the epic"]);
    expect(leftOutReasons(slice(103, { state: "CLOSED" }), new Map())).toEqual(["the issue is closed"]);
  });

  it("NR-12: orders by Priority, then the milestone due date (none last, no milestone after), then the issues it unblocks, then the epic order, then the number", () => {
    const entry = (item: Item) => ({ item });
    const p2 = entry(slice(110, {}, { Priority: "P2" }));
    const late = entry(slice(111, { milestone: { title: "Shop M3: returns", dueOn: "2027-01-10T00:00:00Z" } }));
    const soon = entry(slice(112, { milestone: { title: M2, dueOn: "2026-11-30T00:00:00Z" } }));
    const undated = entry(slice(113));
    const noMilestone = entry(chore(191));
    const unblocks = entry(slice(114, { blocking: [120, 121] }));
    const epicFirst = entry(slice(105));
    const epicSecond = entry(slice(106));
    const noPriority = entry(slice(100, {}, { Priority: "" }));
    const ordered = orderReady([p2, noMilestone, undated, epicSecond, late, unblocks, noPriority, soon, epicFirst], new Map([[92, [103, 104, 105, 106]]]));
    expect(ordered.map((row) => row.item.issue.number)).toEqual([112, 111, 114, 105, 106, 113, 191, 110, 100]);
  });

  it("NR-13: runNextReady reads every page, keeps a track, a limit, and never writes", () => {
    const items = [
      slice(103),
      slice(104, { title: "M2-S12: texts", body: sliceBuild(104, "M2-S12") }, {}, "Backlog"),
      chore(191),
      chore(192, { labels: ["type:chore", "area:testing", "priority:p1", "needs:owner"] }),
      chore(193, { body: "## Change\n\nx" }),
      slice(105, { title: "M2-S13: Moves", blockedBy: [104] }),
    ];
    const board = fakeBoard(items, undefined, 2);
    const result = runNextReady({ gh: board.gh as never, file, milestones, git: fakeGit() });
    expect(result.ready.map((entry: { number: number }) => entry.number)).toEqual([103, 191]);
    expect(result.notReady.map((entry: { number: number; missing: string[] }) => [entry.number, entry.missing[0]])).toEqual([[193, "Build: spec"]]);
    expect(result.leftOut.map((entry: { number: number; reasons: string[] }) => [entry.number, entry.reasons])).toEqual([
      [192, ["an open decision (the label needs:owner)"]],
      [105, ["blocked by #104 (open)"]],
    ]);
    expect(result.counts).toEqual({ board: 6, onReady: 5, ready: 2, notReady: 1, leftOut: 2 });
    expect(board.calls.every((call) => call.path === "graphql" && !/\bmutation\b/.test(call.body!.query))).toBe(true);
    expect(board.calls.filter((call) => call.body!.query.includes("projectV2(number: $number)"))).toHaveLength(3);

    const flow = runNextReady({ gh: fakeBoard(items).gh as never, file, milestones, git: fakeGit(), track: "flow", limit: 1 });
    expect(flow.track).toBe("Flow");
    expect(flow.ready.map((entry: { number: number }) => entry.number)).toEqual([191]);
    expect(flow.counts.onReady).toBe(3);
    expect(() => runNextReady({ gh: fakeBoard(items).gh as never, file, milestones, track: "Payments" })).toThrow(/Unknown track "Payments". Choose one of: Shop, Site/);

    // a slice waits while another slice of its epic is In progress
    const busy = runNextReady({ gh: fakeBoard([slice(103), slice(104, { title: "M2-S12: texts" }, {}, "In progress")]).gh as never, file, milestones, git: fakeGit() });
    expect(busy.ready).toEqual([]);
    expect(busy.leftOut[0].reasons[0]).toContain("#104 (In progress)");
  });

  it("NR-14: the text names the next item, its args, what is missing and why an item is left out", () => {
    const items = [slice(103), chore(193, { body: "## Change\n\nx" }), slice(105, { title: "M2-S13: Moves", blockedBy: [104] })];
    const result = runNextReady({ gh: fakeBoard(items).gh as never, file, milestones, git: fakeGit() });
    const text = formatText(result).join("\n");
    expect(text).toContain("Ready queue (all tracks): 1 ready, 1 on Ready but not ready, 1 left out. 3 item(s) on Ready.");
    expect(text).toContain("Next: #103 M2-S11: The real AcmePay adapter");
    expect(text).toContain('ork-build args: {"slice":"M2-S11 (#103)","spec":".claude/data/shop-v2/m2/m2-spec.md"');
    expect(text).toContain("P1, size M, Shop, epic #92, Shop M2: paid checkout");
    expect(text).toContain("- #193 Flow: limit parallel local test runs (P1, size S, Flow, epic #300, no milestone)");
    expect(text).toContain("  missing: Build: spec; Build: testPlan; Build: cases;");
    expect(text).toContain("- #105 M2-S13: Moves: blocked by #104 (open)");
    expect(formatText(runNextReady({ gh: fakeBoard([]).gh as never, file, milestones })).join("\n")).toContain("No item is ready to start.");
  });
});

describe("the product of Ork in the args", () => {
  it("NR-17: the Track names the product (Shop, Site, Billing), another track names none, and a Build line product wins", () => {
    const productOf = (item: Item) => checkReady(item, { milestones, git: fakeGit() }).args.product;
    expect(productOf(slice(103))).toBe("shop");
    expect(productOf(slice(103, {}, { Track: "Site" }))).toBe("site");
    expect(productOf(slice(103, {}, { Track: "Billing" }))).toBe("billing");
    for (const track of ["Flow", "MCP", "Security", "Platform"]) expect(productOf(chore(191, {}, { Track: track })), track).toBeUndefined();
    const named = (product: string) => chore(191, { body: `${chore(191).issue.body}\nproduct: ${product}\n` });
    expect(parseBuild(named("Billing").issue.body, 191).values.product).toBe("Billing");
    expect(productOf(named("Billing"))).toBe("billing");
    expect(productOf(slice(103, { body: `${slice(103).issue.body}product: site\n` }))).toBe("site");
    // An unknown product is a missing line, and the args keep the product of the Track
    const wrong = checkReady(slice(103, { body: `${slice(103).issue.body}product: store\n` }), { milestones, git: fakeGit() });
    expect(wrong.missing).toEqual(["Build: product must be shop, site, billing, not store"]);
    expect(wrong.args.product).toBe("shop");
  });

  it("NR-18: the products are the context files of .claude/products", () => {
    const files = readdirSync(path.join(root, ".claude/products")).filter((name) => name.endsWith(".md")).map((name) => name.replace(/\.md$/, ""));
    expect([...PRODUCTS].sort()).toEqual(files.sort());
  });

  it("NR-19: an item whose product context is a stub is not ready, and the reason names the issue that writes it", () => {
    const products = new Map([
      ["shop", { ready: true, writtenBy: null }],
      ["site", { ready: false, writtenBy: "#248" }],
      ["billing", { ready: false, writtenBy: null }],
    ]);
    const missingOf = (item: Item) => checkReady(item, { milestones, git: fakeGit(), products }).missing;
    expect(missingOf(slice(103))).toEqual([]);
    expect(missingOf(slice(103, {}, { Track: "Site" }))).toEqual(["the product context is missing: #248"]);
    expect(missingOf(slice(103, {}, { Track: "Billing" }))).toEqual(["the product context is missing: no issue writes it yet"]);
    // A track that names no product runs with the default product, shop, and needs no context check
    expect(missingOf(chore(191))).toEqual([]);
    // Without the map nothing is checked, as before
    expect(checkReady(slice(103, {}, { Track: "Site" }), { milestones, git: fakeGit() }).missing).toEqual([]);
  });

  it("NR-20: readProducts reads the Status line and the issue that writes a stub from the real files (site is ready)", () => {
    expect([...readProducts()]).toEqual([
      ["shop", { ready: true, writtenBy: null }],
      ["site", { ready: true, writtenBy: null }],
      ["billing", { ready: true, writtenBy: null }],
    ]);
  });

  it("NR-21: the queue lists such an item as on Ready but not ready, with the reason (a stub fixture, not a real file)", () => {
    // A fixture map: the real site context is ready now, so a stub is made here
    const products = new Map([
      ["shop", { ready: true, writtenBy: null }],
      ["site", { ready: false, writtenBy: "#248" }],
      ["billing", { ready: false, writtenBy: null }],
    ]);
    const items = [slice(103), slice(104, { title: "W1-E3-S1: A site page" }, { Track: "Site" })];
    const result = runNextReady({ gh: fakeBoard(items).gh as never, file, milestones, git: fakeGit(), products });
    expect(result.ready.map((entry: { number: number }) => entry.number)).toEqual([103]);
    expect(result.notReady.map((entry: { number: number; missing: string[] }) => [entry.number, entry.missing])).toEqual([[104, ["the product context is missing: #248"]]]);
    expect(formatText(result).join("\n")).toContain("  missing: the product context is missing: #248");
  });
});

describe("the args reach ork-build", () => {
  it("NR-15: the args of a ready slice pass the arg check of .claude/workflows/ork-build.js, and the planner gets them (a site slice too)", async () => {
    const source = readFileSync(path.join(root, ".claude/workflows/ork-build.js"), "utf8").replace(/^export const meta/m, "const meta");
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
    const workflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", source));
    // A site slice gets the product site, which ork-build accepts now that .claude/products/site.md is ready
    const site = checkReady(slice(103, {}, { Track: "Site" }), { milestones, git: fakeGit() });
    expect(site.args.product).toBe("site");
    for (const item of [slice(103), slice(103, {}, { Track: "Site" }), chore(191)]) {
      const { args } = checkReady(item, { milestones, git: fakeGit() });
      const prompts: string[] = [];
      const logs: string[] = [];
      // The label node answers no labels and is not counted below. The planner answers nothing, so the run stops right after the arg check and the plan step
      const result = await workflow(args, async (prompt: string, options: { label?: string }) => (options.label === "pre-work check" ? { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "/tmp/orkus/pre-work-check.md" } : options.label === "issue labels" ? { output: JSON.stringify({ labels: [], number: Number(args.issue) }), report: "r" } : (prompts.push(prompt), null)), async () => [], () => {}, (line: string) => logs.push(line));
      expect(logs.join("\n"), JSON.stringify(args)).not.toContain("Bad args");
      expect(result.error).toBe("plan failed");
      // The planner, and the final orphan check
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("Final orphan check");
      expect(prompts[0]).toContain(`Cut the slice "${args.slice}"`);
      expect(prompts[0]).toContain(`Spec: ${args.spec}.`);
      expect(prompts[0]).toContain(`QA test plan: ${args.testPlan}.`);
    }
  });

  it("NR-22: a Billing track item is ready with product billing and its args pass the ork-build arg check", async () => {
    const source = readFileSync(path.join(root, ".claude/workflows/ork-build.js"), "utf8").replace(/^export const meta/m, "const meta");
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Record<string, unknown>>;
    const workflow = withMain(new AsyncFunction("args", "agent", "parallel", "phase", "log", source));
    // The real context files: billing.md says Status: ready., so the item is not held back
    const { args, missing } = checkReady(slice(103, {}, { Track: "Billing" }), { milestones, git: fakeGit(), products: readProducts() });
    expect(missing).toEqual([]);
    expect(args.product).toBe("billing");
    const prompts: string[] = [];
    const logs: string[] = [];
    const result = await workflow(args, async (prompt: string, options: { label?: string }) => (options.label === "pre-work check" ? { output: ["OK open: #12 is open", "OK milestone: milestone m", "OK breakdown: sub-issue of the epic #1", "Pre-work check passed for #12."].join("\n"), exitCode: 0, report: "/tmp/orkus/pre-work-check.md" } : options.label === "issue labels" ? { output: JSON.stringify({ labels: [], number: Number(args.issue) }), report: "r" } : (prompts.push(prompt), null)), async () => [], () => {}, (line: string) => logs.push(line));
    expect(logs.join("\n")).not.toContain("Bad args");
    expect(result.error).toBe("plan failed");
    // The planner, and the final orphan check
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Final orphan check");
    expect(prompts[0].startsWith(`Product: billing. Read the product context /work/project/.claude/products/billing.md first:`)).toBe(true);
  });

  it("NR-16: makeGit asks git for a ref, a file and its text, and caches each answer", () => {
    const calls: string[][] = [];
    const exec = ((_cmd: string, args: string[]) => {
      calls.push(args);
      if (args.includes("rev-parse")) return "abc\n";
      if (args[2] === "show" && args[3] === "origin/main:a.md") return "# A\n";
      throw new Error("missing");
    }) as never;
    const git = makeGit("/repo", exec);
    expect(git.hasRef("origin/main")).toBe(true);
    expect(git.show("origin/main", "a.md")).toBe("# A\n");
    expect(git.show("origin/main", "a.md")).toBe("# A\n");
    expect(git.show("origin/main", "b.md")).toBeNull();
    expect(git.exists("origin/main", "b.md")).toBe(false);
    expect(calls[0]).toEqual(["-C", "/repo", "rev-parse", "--verify", "--quiet", "origin/main^{commit}"]);
    expect(calls.filter((args) => args.includes("origin/main:a.md"))).toHaveLength(1);
  });
});
