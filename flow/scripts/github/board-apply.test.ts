import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { USAGE, checkChanges, parseArgs, planChanges, readState, runApply } from "./board-apply.mjs";
import { readProjectFile } from "./project-lib.mjs";

/**
 * The apply script scripts/github/board-apply.mjs: it applies a reviewed change list to the issues and the
 * board, dry run first, and only where GitHub still shows the "from" value. No test calls GitHub: a fake gh keeps the
 * issues, the milestones and the board in memory, and answers the REST and GraphQL calls of the script.
 */

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/github/board-apply.mjs");
const file = readProjectFile();
const labels = JSON.parse(readFileSync(path.join(root, ".github/labels.json"), "utf8"));
const quiet = () => {};

type Entry = { id: string; issue: number | string; field: string; from: unknown; to: unknown; reason: string; needs?: string };
type FakeIssue = {
  id: string;
  number: number;
  state: string;
  title: string;
  body: string;
  labels: string[];
  milestone: number | null;
  parent: number | null;
  blockedBy: number[];
  item: { id: string; values: Record<string, string> } | null;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Request = { method?: string; path: string; fields?: Record<string, string>; body?: any };

type Seed = { issues?: Partial<FakeIssue>[]; milestones?: string[]; fields?: string[] };

/** A GitHub with issues, milestones and the board of project.json, with the fields of `seed.fields` (all by default). */
function fakeGithub(seed: Seed = {}) {
  let counter = 0;
  const id = (prefix: string) => `${prefix}_${++counter}`;
  const reads: Request[] = [];
  const writes: Request[] = [];
  const milestones = (seed.milestones ?? ["Shop M2: paid checkout", "Shop M3: returns"]).map((title, index) => ({ number: index + 1, title }));
  const select = (name: string, options: { name: string }[]) => ({ id: id("PVTSSF"), name, dataType: "SINGLE_SELECT", options: options.map((option) => ({ id: id("opt"), name: option.name })) });
  const status = select("Status", file.statusOptions);
  const fields = (file.fields as { name: string; options: { name: string }[] }[]).filter((field) => (seed.fields ?? ["Priority", "Size", "Track"]).includes(field.name)).map((field) => select(field.name, field.options));
  const project = { id: "PVT_1", status, fields };
  const issues = new Map<number, FakeIssue>();
  const add = (row: Partial<FakeIssue>) => {
    const number = row.number ?? 100 + issues.size;
    const issue: FakeIssue = { id: `I_${number}`, number, state: "OPEN", title: `Issue ${number}`, body: "", labels: [], milestone: null, parent: null, blockedBy: [], item: null, ...row };
    // each card has its own id
    if (issue.item) issue.item = { id: `PVTI_${number}`, values: { ...issue.item.values } };
    issues.set(number, issue);
  };
  for (const row of seed.issues ?? []) add(row);
  const byNode = (node: string) => [...issues.values()].find((issue) => issue.id === node)!;
  const fieldById = (fieldId: string) => [status, ...fields].find((field) => field.id === fieldId)!;
  const gh = (request: Request) => {
    const method = request.method ?? (request.path === "graphql" ? "POST" : "GET");
    if (request.path === "graphql") {
      const query: string = request.body.query;
      const v = request.body.variables;
      if (/\bmutation\b/.test(query)) {
        writes.push(request);
        if (query.includes("addProjectV2ItemById")) {
          const issue = byNode(v.content);
          if (issue.item) throw new Error("already on the board");
          issue.item = { id: id("PVTI_added"), values: { Status: "Backlog" } };
          return { data: { addProjectV2ItemById: { item: { id: issue.item.id } } } };
        }
        if (query.includes("updateProjectV2ItemFieldValue")) {
          const issue = [...issues.values()].find((row) => row.item?.id === v.item)!;
          const field = fieldById(v.field);
          issue.item!.values[field.name] = field.options.find((option) => option.id === v.option)!.name;
          return { data: {} };
        }
        if (query.includes("addSubIssue")) {
          byNode(v.child).parent = byNode(v.parent).number;
          return { data: {} };
        }
        if (query.includes("removeSubIssue")) {
          byNode(v.child).parent = null;
          return { data: {} };
        }
        if (query.includes("addBlockedBy")) {
          byNode(v.issue).blockedBy.push(byNode(v.blocker).number);
          return { data: {} };
        }
        if (query.includes("removeBlockedBy")) {
          const issue = byNode(v.issue);
          issue.blockedBy = issue.blockedBy.filter((number) => number !== byNode(v.blocker).number);
          return { data: {} };
        }
        throw new Error(`unexpected mutation ${query.slice(0, 50)}`);
      }
      reads.push(request);
      if (query.includes("user(login: $owner)")) {
        const node = (field: { id: string; name: string; dataType: string; options: { id: string; name: string }[] }) => ({ __typename: "ProjectV2SingleSelectField", ...field });
        return {
          data: {
            user: {
              id: "U_1",
              projectV2: {
                id: project.id,
                number: file.number,
                title: file.title,
                shortDescription: file.description,
                readme: file.readme,
                repositories: { nodes: [{ nameWithOwner: file.repo }] },
                field: node(status),
                fields: { nodes: [{ __typename: "ProjectV2Field", id: "PVTF_title", name: "Title", dataType: "TITLE" }, node(status), ...fields.map(node)] },
              },
            },
          },
        };
      }
      if (query.includes("fragment F on Issue")) {
        const repository: Record<string, unknown> = {};
        for (const match of query.matchAll(/i(\d+): issue\(number: (\d+)\)/g)) {
          const issue = issues.get(Number(match[2]));
          repository[`i${match[1]}`] = issue
            ? {
                id: issue.id,
                number: issue.number,
                state: issue.state,
                title: issue.title,
                labels: { nodes: issue.labels.map((name) => ({ name })) },
                milestone: issue.milestone ? { number: issue.milestone, title: milestones.find((row) => row.number === issue.milestone)!.title } : null,
                parent: issue.parent ? { id: issues.get(issue.parent)!.id, number: issue.parent } : null,
                blockedBy: { nodes: issue.blockedBy.map((number) => ({ number })) },
                projectItems: {
                  nodes: issue.item ? [{ id: issue.item.id, project: { id: project.id }, fieldValues: { nodes: Object.entries(issue.item.values).map(([name, value]) => ({ name: value, field: { name } })) } }] : [],
                },
              }
            : null;
        }
        return { data: { repository } };
      }
      throw new Error(`unexpected query ${query.slice(0, 50)}`);
    }
    const url = new URL(request.path, "https://api.test/");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (method === "GET") {
      reads.push(request);
      if (parts[3] === "milestones") return Number(url.searchParams.get("page")) > 1 ? [] : milestones;
      throw new Error(`unexpected GET ${request.path}`);
    }
    writes.push(request);
    if (method === "POST" && parts.length === 4 && parts[3] === "issues") {
      const number = 900 + issues.size;
      add({ number, title: request.body.title, body: request.body.body, labels: [...request.body.labels], milestone: request.body.milestone ?? null });
      return { number, node_id: `I_${number}` };
    }
    const issue = issues.get(Number(parts[4]))!;
    if (method === "POST" && parts[5] === "labels") {
      for (const name of request.body.labels) if (!issue.labels.includes(name)) issue.labels.push(name);
      return [];
    }
    if (method === "DELETE" && parts[5] === "labels") {
      if (!issue.labels.includes(parts[6])) throw new Error("404 Label does not exist");
      issue.labels = issue.labels.filter((name) => name !== parts[6]);
      return null;
    }
    if (method === "PATCH") {
      if (request.body.title !== undefined) issue.title = request.body.title;
      if (request.body.milestone !== undefined) issue.milestone = request.body.milestone;
      return {};
    }
    throw new Error(`unexpected ${method} ${request.path}`);
  };
  return { gh, reads, writes, issues, project, milestones };
}

const onBoard = (values: Record<string, string> = {}) => ({ id: "PVTI_seed", values: { Status: "Backlog", ...values } });
const epic = (number: number, extra: Partial<FakeIssue> = {}): Partial<FakeIssue> => ({ number, title: `Epic ${number}`, labels: ["type:epic", "area:shop", "priority:p1"], item: { id: `PVTI_${number}`, values: { Status: "In progress" } }, ...extra });
const entry = (id: string, issue: number | string, field: string, from: unknown, to: unknown, extra: Partial<Entry> = {}): Entry => ({ id, issue, field, from, to, reason: "a test", ...extra });
const apply = (github: ReturnType<typeof fakeGithub>, changes: Entry[], options: { dryRun?: boolean; only?: string[]; decisions?: string[]; skipStale?: boolean; log?: (line: string) => void } = {}) =>
  runApply({ gh: github.gh as never, list: { changes }, file, labels, dryRun: options.dryRun ?? false, only: options.only ?? null, decisions: options.decisions ?? [], skipStale: options.skipStale ?? false, log: options.log ?? quiet, pauseMs: 0 });

/** A small list that touches every kind of entry, as the cleanup does. */
function fullList(): Entry[] {
  return [
    entry("C001", "new:flow", "create", null, { title: "Flow: the delivery flow and its tools (track)", body: "## Goal\n\nThe flow.", labels: ["type:epic", "area:testing", "priority:p1"], milestone: null }),
    entry("C002", "new:flow", "Track", null, "Flow"),
    entry("C003", "new:flow", "Status", null, "In progress"),
    entry("C004", 43, "board", null, "on"),
    entry("C005", 43, "parent", null, "new:flow"),
    entry("C006", 43, "Status", "Backlog", "Ready"),
    entry("C007", 43, "Priority", null, "P2"),
    entry("C008", 26, "parent", 1, 92),
    entry("C009", 26, "milestone", null, "Shop M2: paid checkout"),
    entry("C010", 55, "label", "needs:owner", null),
    entry("C011", 55, "label", null, "risk:high"),
    entry("C012", 196, "title", "Draft title", "M2-S20: The profile page and photo"),
    entry("C013", 105, "blockedBy", null, 104),
    entry("C014", 55, "Size", null, "M"),
  ];
}
function fullSeed(): Seed {
  return {
    issues: [
      epic(1, { state: "CLOSED" }),
      epic(92),
      { number: 26, parent: 1, item: onBoard() },
      { number: 43, labels: ["type:bug", "area:testing", "priority:p2"] },
      { number: 55, labels: ["type:bug", "area:billing", "priority:p2", "needs:owner"], item: onBoard({ Status: "Ready" }) },
      { number: 104, title: "M2-S12", item: onBoard({ Status: "In progress" }) },
      { number: 105, title: "M2-S13", item: onBoard() },
      { number: 196, title: "Draft title", item: onBoard({ Status: "In progress" }) },
    ],
  };
}

describe("parseArgs and the command line", () => {
  it("BA-1: needs --file, and knows --dry-run, --only, --decisions and --skip-stale", () => {
    expect(parseArgs(["--file", "c.json", "--dry-run"])).toMatchObject({ file: "c.json", dryRun: true, only: null, decisions: [], skipStale: false });
    expect(parseArgs(["--file=c.json", "--only", "C001, C002", "--decisions=D110,D113", "--skip-stale"])).toMatchObject({ only: ["C001", "C002"], decisions: ["D110", "D113"], skipStale: true });
    expect(() => parseArgs([])).toThrow(/Missing --file/);
    expect(() => parseArgs(["--file"])).toThrow(/Missing the value of --file/);
    expect(() => parseArgs(["--file", "c.json", "--decisions", "113"])).toThrow(/ids such as D113/);
    expect(() => parseArgs(["--file", "c.json", "--close"])).toThrow(/Unknown argument/);
    expect(USAGE).toContain("--dry-run");
  });

  it("BA-2: exits 0 for --help, 2 for a usage error, and 1 for a change list it cannot read (no GitHub call)", () => {
    const run = (...args: string[]) => {
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: "/nonexistent" };
      delete env.NODE_OPTIONS;
      return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
    };
    expect(run("--help").status).toBe(0);
    expect(run().status).toBe(2);
    const missing = run("--file", "/nonexistent/changes.json", "--dry-run");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Cannot read the change list");
    const dir = mkdtempSync(path.join(tmpdir(), "board-apply-"));
    writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ changes: [entry("C1", 5, "state", "OPEN", "CLOSED")] }));
    const bad = run("--file", path.join(dir, "bad.json"), "--dry-run");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("never changes state");
  });
});

describe("checkChanges", () => {
  const check = (changes: unknown[]) => checkChanges({ changes }, { labels, project: file });

  it("BA-3: passes the full list, and refuses a list that is not a list", () => {
    expect(check(fullList())).toEqual([]);
    expect(checkChanges({} as never, { labels, project: file })).toEqual(['the change list must be an object with a list "changes"']);
  });

  it("BA-4: refuses closing, comments, an unknown field, a label or an option the files do not have, and a bad shape", () => {
    expect(check([entry("C1", 5, "state", "OPEN", "CLOSED")])[0]).toContain("never changes state");
    expect(check([entry("C1", 5, "comment", null, "hi")])[0]).toContain("never changes comment");
    expect(check([entry("C1", 5, "Assignees", null, "x")])[0]).toContain("field must be one of");
    expect(check([entry("C1", 5, "label", null, "bug")])[0]).toContain("not in labels.json");
    expect(check([entry("C1", 5, "label", "a", "b")])[0]).toContain("adds (from null) or removes (to null)");
    expect(check([entry("C1", 5, "Size", null, "XL")])[0]).toContain("XL is not an option of Size");
    expect(check([entry("C1", 5, "Status", null, "Doing")])[0]).toContain("not an option of Status");
    expect(check([entry("C1", 5, "board", null, "yes")])[0]).toContain('from null to "on"');
    expect(check([entry("C1", 5, "blockedBy", null, 5)])[0]).toContain("cannot block itself");
    expect(check([entry("C1", 5, "parent", null, 5)])[0]).toContain("its own parent");
    expect(check([entry("C1", 5, "title", null, "x")])[0]).toContain("must be titles");
    expect(check([{ id: "C1", issue: 5, field: "label", from: null, to: "risk:high" }])[0]).toContain("reason must be a text");
    expect(check([entry("C1", 5, "label", null, "risk:high", { needs: "113" })])[0]).toContain("needs must be a decision id");
  });

  it("BA-5a: an entry that waits for a decision may name a label or an option that comes with the decision, but keeps its shape", () => {
    // A label that no decision has added yet (made up, so the case never depends on labels.json)
    const waits = entry("C1", 117, "label", null, "area:not-yet", { needs: "D114" });
    expect(check([waits])).toEqual([]);
    expect(checkChanges({ changes: [waits] }, { labels, project: file, decisions: ["D114"] })[0]).toContain("the label area:not-yet is not in labels.json");
    expect(check([entry("C1", 117, "Track", null, "Payments", { needs: "D114" })])).toEqual([]);
    expect(check([entry("C1", 117, "label", "a", "b", { needs: "D114" })])[0]).toContain("adds (from null) or removes (to null)");
    const github = fakeGithub({ issues: [{ number: 117, item: onBoard() }] });
    const result = apply(github, [waits], { dryRun: true });
    expect(result.rows[0].state).toBe("skipped");
  });

  it("BA-5: refuses a new issue without its create entry, two creates for one key, a duplicate id, and a create with a bad label", () => {
    expect(check([entry("C1", "new:x", "Track", null, "Flow")])[0]).toContain("new:x has no create entry");
    expect(check([entry("C1", 5, "parent", null, "new:x")])[0]).toContain("the parent new:x has no create entry");
    const create = entry("C1", "new:x", "create", null, { title: "T", body: "", labels: ["type:epic"], milestone: null });
    expect(check([create, { ...create, id: "C2" }])).toContain("new:x has more than one create entry");
    expect(check([create, { ...create }])[0]).toContain("id is listed twice");
    expect(check([{ ...create, to: { title: "T", body: "", labels: ["epic"], milestone: null } }])[0]).toContain("the label epic is not in labels.json");
    expect(check([{ ...create, to: { title: "T" } }])[0]).toContain("to must be { title, body, labels, milestone }");
    expect(check([{ ...create, issue: 5 }])[0]).toContain('a create entry needs issue "new:<key>"');
  });
});

describe("the plan and the dry run", () => {
  it("BA-6: a dry run reads, prints the state of each entry, and writes nothing", () => {
    const github = fakeGithub(fullSeed());
    const lines: string[] = [];
    const result = apply(github, fullList(), { dryRun: true, log: (line) => lines.push(line) });
    expect(result.written).toBe(0);
    expect(github.writes).toEqual([]);
    expect(result.rows.map((row: { entry: Entry; state: string }) => `${row.entry.id} ${row.state}`)).toEqual(fullList().map((row) => `${row.id} apply`));
    const text = lines.join("\n");
    expect(text).toContain("Mode: dry run, nothing is written");
    expect(text).toContain('C001   apply    new:flow create "Flow: the delivery flow and its tools (track)"  [a new issue, added to the board]');
    expect(text).toContain("C008   apply    #26 parent: 1 -> 92");
    expect(text).toContain("C010   apply    #55 label - needs:owner");
    expect(text).toContain("C013   apply    #105 blocked by + #104");
    expect(text).toContain("Plan: 14 to apply, 0 done, 0 stale, 0 refused, 0 wait for the sync, 0 skipped");
  });

  it("BA-7: names done, stale, refused, waits and skipped entries, and a dry run with a problem fails", () => {
    const github = fakeGithub({ ...fullSeed(), fields: ["Priority"] });
    const changes = [
      entry("C1", 55, "Status", "Ready", "Ready"),
      entry("C2", 104, "Status", "Ready", "In review"),
      entry("C3", 104, "Status", "In progress", "Done"),
      entry("C4", 26, "parent", 1, 105),
      entry("C5", 105, "blockedBy", null, 1),
      entry("C6", 26, "milestone", null, "Shop M9"),
      entry("C7", 55, "Size", null, "M"),
      entry("C8", 43, "Priority", null, "P2"),
      entry("C9", 26, "label", null, "risk:high", { needs: "D113" }),
      entry("C10", 999, "label", null, "risk:high"),
    ];
    const state = readState(github.gh as never, { file, list: { changes } });
    const rows = planChanges({ changes }, state, {});
    expect(rows.map((row: { entry: Entry; state: string; detail: string }) => `${row.entry.id} ${row.state}: ${row.detail}`)).toEqual([
      "C1 done: ",
      "C2 stale: GitHub shows In progress, the list says Ready",
      "C3 refused: Done only for a closed issue: the Auto-close workflow would close an open one",
      "C4 refused: the parent #105 is not an epic (no label type:epic)",
      "C5 refused: the blocker #1 is closed",
      'C6 refused: no milestone "Shop M9" in GitHub: add it to milestones.json and run the sync',
      "C7 waits: the project has no single select field Size: run scripts/github/sync-repo.mjs first",
      "C8 refused: #43 is not on the board: add a board entry before this one",
      "C9 skipped: needs D113",
      "C10 refused: issue #999 not found",
    ]);
    expect(() => apply(github, changes, { dryRun: true })).toThrow("The plan has problems: 1 stale (C2); 6 refused (C3, C4, C5, C6, C8, C10); 1 waits (C7). Fix the list, or run with --skip-stale to skip the stale entries. Run scripts/github/sync-repo.mjs first.");
    expect(github.writes).toEqual([]);
  });
});

describe("the real run", () => {
  it("BA-8: applies every entry in the safe order, and a second run finds everything done", () => {
    const github = fakeGithub(fullSeed());
    const result = apply(github, fullList());
    expect(result.written).toBe(15);
    const created = [...github.issues.values()].find((issue) => issue.title.startsWith("Flow:"))!;
    expect(created.labels).toEqual(["type:epic", "area:testing", "priority:p1"]);
    expect(created.item!.values).toMatchObject({ Track: "Flow", Status: "In progress" });
    const issue = (number: number) => github.issues.get(number)!;
    expect(issue(43).parent).toBe(created.number);
    expect(issue(43).item!.values).toMatchObject({ Status: "Ready", Priority: "P2" });
    expect(issue(26).parent).toBe(92);
    expect(issue(26).milestone).toBe(1);
    expect(issue(55).labels).toEqual(["type:bug", "area:billing", "priority:p2", "risk:high"]);
    expect(issue(55).item!.values.Size).toBe("M");
    expect(issue(196).title).toBe("M2-S20: The profile page and photo");
    expect(issue(105).blockedBy).toEqual([104]);
    // the order: the create first, then the board add, then the title, labels, milestone, parents, blockers, fields
    const kinds = github.writes.map((request) => (request.path === "graphql" ? request.body.query.match(/(addProjectV2ItemById|updateProjectV2ItemFieldValue|addSubIssue|addBlockedBy)/)![1] : `${request.method} ${request.path.split("/").slice(3).join("/")}`));
    expect(kinds).toEqual([
      "POST issues",
      "addProjectV2ItemById",
      "addProjectV2ItemById",
      "PATCH issues/196",
      "DELETE issues/55/labels/needs%3Aowner",
      "POST issues/55/labels",
      "PATCH issues/26",
      "addSubIssue",
      "addSubIssue",
      "addBlockedBy",
      "updateProjectV2ItemFieldValue",
      "updateProjectV2ItemFieldValue",
      "updateProjectV2ItemFieldValue",
      "updateProjectV2ItemFieldValue",
      "updateProjectV2ItemFieldValue",
    ]);
    // a second run of the same list, without the create, finds every other entry done
    const again = apply(github, fullList().filter((row) => !String(row.issue).startsWith("new:") && row.to !== "new:flow"));
    expect(again.written).toBe(0);
    expect(again.rows.every((row: { state: string }) => row.state === "done")).toBe(true);
  });

  it("BA-9: a stale entry stops the whole run with nothing written, and --skip-stale applies the rest", () => {
    const github = fakeGithub(fullSeed());
    const changes = [entry("C1", 104, "Status", "Ready", "In review"), entry("C2", 55, "Size", null, "S")];
    expect(() => apply(github, changes)).toThrow("Nothing was written: 1 stale (C1). Fix the list, or run with --skip-stale to skip the stale entries.");
    expect(github.writes).toEqual([]);
    const result = apply(github, changes, { skipStale: true });
    expect(result.written).toBe(1);
    expect(github.issues.get(55)!.item!.values.Size).toBe("S");
    expect(github.issues.get(104)!.item!.values.Status).toBe("In progress");
  });

  it("BA-10: Done applies only to a closed issue, and only with the decision that the entry needs", () => {
    const github = fakeGithub({ issues: [{ number: 51, state: "CLOSED", item: onBoard({ Status: "In progress" }) }] });
    const done = [entry("C1", 51, "Status", "In progress", "Done", { needs: "D110" })];
    expect(apply(github, done).written).toBe(0);
    expect(github.issues.get(51)!.item!.values.Status).toBe("In progress");
    expect(apply(github, done, { decisions: ["D110"] }).written).toBe(1);
    expect(github.issues.get(51)!.item!.values.Status).toBe("Done");
  });

  it("BA-11: --only applies only the named entries, refuses an unknown id, and refuses an entry whose create does not run", () => {
    const github = fakeGithub(fullSeed());
    expect(apply(github, fullList(), { only: ["C011", "C014"] }).written).toBe(2);
    expect(github.issues.get(55)!.labels).toContain("risk:high");
    expect(github.issues.get(55)!.labels).toContain("needs:owner");
    expect(() => apply(github, fullList(), { only: ["C999"] })).toThrow(/not in the list: C999/);
    expect(() => apply(github, fullList(), { only: ["C002"] })).toThrow(/1 refused \(C002\)/);
  });

  it("BA-12: a failed write stops the run and names the error; the next run finds the earlier writes done and does the rest", () => {
    const github = fakeGithub(fullSeed());
    let fail = true;
    const flaky = (request: Request) => {
      if (fail && request.path === "graphql" && request.body.query.includes("updateProjectV2ItemFieldValue")) throw new Error("gh api POST graphql failed: HTTP 502");
      return github.gh(request);
    };
    const changes = [entry("C1", 55, "label", null, "risk:high"), entry("C2", 196, "title", "Draft title", "M2-S20: The profile page and photo"), entry("C3", 55, "Size", null, "M")];
    expect(() => runApply({ gh: flaky as never, list: { changes }, file, labels, dryRun: false, log: quiet, pauseMs: 0 })).toThrow(/HTTP 502/);
    expect(github.issues.get(196)!.title).toBe("M2-S20: The profile page and photo");
    expect(github.issues.get(55)!.labels).toContain("risk:high");
    expect(github.issues.get(55)!.item!.values.Size).toBeUndefined();
    fail = false;
    const rerun = runApply({ gh: flaky as never, list: { changes }, file, labels, dryRun: false, log: quiet, pauseMs: 0 });
    expect(rerun.rows.map((row: { state: string }) => row.state)).toEqual(["done", "done", "apply"]);
    expect(rerun.written).toBe(1);
    expect(github.issues.get(55)!.item!.values.Size).toBe("M");
  });

  it("BA-14: a long list of problems names at most 10 ids for each state", () => {
    const github = fakeGithub({ ...fullSeed(), fields: [] });
    const changes = Array.from({ length: 12 }, (_, index) => entry(`C${index + 1}`, 55, "Size", null, "M"));
    expect(() => apply(github, changes, { dryRun: true })).toThrow("The plan has problems: 12 waits (C1, C2, C3, C4, C5, C6, C7, C8, C9, C10, and 2 more). Run scripts/github/sync-repo.mjs first.");
  });

  it("BA-13: an issue that this run adds to the board takes its Status from Backlog or none, and a parent of null removes the parent", () => {
    const github = fakeGithub({ issues: [epic(92), { number: 131, parent: 92 }] });
    const changes = [entry("C1", 131, "board", null, "on"), entry("C2", 131, "Status", "Backlog", "Decision"), entry("C3", 131, "parent", 92, null)];
    expect(apply(github, changes).written).toBe(3);
    expect(github.issues.get(131)!.item!.values.Status).toBe("Decision");
    expect(github.issues.get(131)!.parent).toBeNull();
  });
});
