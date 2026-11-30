import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkProject, planProject, readOnly, readProjectFile } from "./project-lib.mjs";
import { FORBIDDEN_STATUS, checkStatus, parseArgs, runStage, USAGE } from "./project-stage.mjs";
import { makeGh, runSync } from "./sync-repo.mjs";

/**
 * The GitHub Project board in the sync (scripts/github/sync-repo.mjs) and the stage script (scripts/github/project-stage.mjs),
 * with .github/project.json as the source. No test calls GitHub: a fake gh answers the GraphQL calls.
 */

const root = path.resolve(__dirname, "../..");
const stageScript = path.join(root, "scripts/github/project-stage.mjs");
const file = readProjectFile();
const quiet = () => {};

type Option = { id: string; name: string; color: string; description: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Request = { method?: string; path: string; fields?: Record<string, string>; body?: { query: string; variables: Record<string, any> } };
type Item = { id: string; issue: number; optionId: string | null; values: Record<string, string | null> };
type Field = { id: string; name: string; dataType: string; options: Option[] };
type FieldSeed = { name: string; dataType?: string; options: Omit<Option, "id">[] };

type Seed = {
  project?: { title?: string; description?: string; readme?: string; repos?: string[]; options?: Omit<Option, "id">[]; fields?: FieldSeed[] } | null;
  items?: { issue: number; status: string | null; values?: Record<string, string> }[];
  issues?: number[];
};

/** The fields of project.json as a seed: the board as it will be after the first sync. */
const fileFields = (): FieldSeed[] => (file.fields ?? []).map((field: { name: string; options: Omit<Option, "id">[] }) => ({ name: field.name, options: field.options }));

/** A GitHub that keeps one user project and a few issues in memory, and answers the GraphQL calls of the scripts. */
function fakeGithub(seed: Seed = {}) {
  let counter = 0;
  const id = (prefix: string) => `${prefix}_${++counter}`;
  const writes: Request[] = [];
  const reads: Request[] = [];
  const issues = new Map<number, { id: string; state: string }>((seed.issues ?? [5, 6, 7]).map((n) => [n, { id: `I_${n}`, state: "OPEN" }]));
  let project: null | { id: string; number: number; title: string; description: string; readme: string; repos: string[]; fieldId: string; options: Option[]; fields: Field[]; items: Item[] } = null;
  const makeField = (seedField: FieldSeed): Field => ({ id: id("PVTSSF"), name: seedField.name, dataType: seedField.dataType ?? "SINGLE_SELECT", options: seedField.options.map((option) => ({ id: id("opt"), ...option })) });
  const makeProject = (title: string, number: number, options: Omit<Option, "id">[], extra: { description?: string; readme?: string; repos?: string[]; fields?: FieldSeed[] } = {}) => {
    project = {
      id: id("PVT"),
      number,
      title,
      description: extra.description ?? "",
      readme: extra.readme ?? "",
      repos: extra.repos ?? [],
      fieldId: id("PVTSSF"),
      options: options.map((option) => ({ id: id("opt"), ...option })),
      fields: (extra.fields ?? []).map(makeField),
      items: [],
    };
  };
  if (seed.project) {
    makeProject(seed.project.title ?? file.title, file.number, seed.project.options ?? file.statusOptions, { fields: fileFields(), ...seed.project });
    for (const item of seed.items ?? []) {
      const option = project!.options.find((candidate) => candidate.name === item.status);
      const values: Record<string, string | null> = {};
      for (const [name, value] of Object.entries(item.values ?? {})) values[name] = project!.fields.find((field) => field.name === name)?.options.find((candidate) => candidate.name === value)?.id ?? null;
      project!.items.push({ id: id("PVTI"), issue: item.issue, optionId: option?.id ?? null, values });
    }
  }
  const gh = (request: Request) => {
    if (request.path !== "graphql") throw new Error(`unexpected call ${request.path}`);
    const query = request.body!.query;
    const v = request.body!.variables;
    const isMutation = /\bmutation\b/.test(query);
    (isMutation ? writes : reads).push(request);
    if (query.includes("createProjectV2(")) {
      makeProject(v.title, 7, [
        { name: "Todo", color: "GREEN", description: "" },
        { name: "In Progress", color: "YELLOW", description: "" },
        { name: "Done", color: "PURPLE", description: "" },
      ]);
      const created = { id: project!.id, number: project!.number };
      return { data: { createProjectV2: { projectV2: created } } };
    }
    if (query.includes("linkProjectV2ToRepository")) {
      project!.repos.push("OWNER/REPO");
      return { data: {} };
    }
    if (query.includes("repository(owner: $owner, name: $name) { id }")) return { data: { repository: { id: "R_1" } } };
    if (query.includes("createProjectV2Field")) {
      const input = v.input as { projectId: string; dataType: string; name: string; singleSelectOptions: Omit<Option, "id">[] };
      if (input.projectId !== project!.id) throw new Error("wrong project");
      if (project!.fields.some((field) => field.name === input.name)) throw new Error("422 a field with that name exists");
      const field = makeField({ name: input.name, dataType: input.dataType, options: input.singleSelectOptions });
      project!.fields.push(field);
      return { data: { createProjectV2Field: { projectV2Field: { id: field.id } } } };
    }
    if (query.includes("updateProjectV2Field")) {
      const wanted = v.input.singleSelectOptions as { id?: string; name: string; color: string; description: string }[];
      const options = wanted.map((option) => ({ id: option.id ?? id("opt"), name: option.name, color: option.color, description: option.description }));
      const ids = new Set(options.map((option) => option.id));
      if (v.input.fieldId === project!.fieldId) {
        project!.options = options;
        for (const item of project!.items) if (item.optionId && !ids.has(item.optionId)) item.optionId = null;
      } else {
        const field = project!.fields.find((candidate) => candidate.id === v.input.fieldId);
        if (!field) throw new Error("no such field");
        field.options = options;
        for (const item of project!.items) if (item.values[field.name] && !ids.has(item.values[field.name] as string)) item.values[field.name] = null;
      }
      return { data: {} };
    }
    if (query.includes("updateProjectV2Item")) {
      const item = project!.items.find((candidate) => candidate.id === v.item)!;
      item.optionId = v.option;
      return { data: {} };
    }
    if (query.includes("updateProjectV2(")) {
      const input = v.input;
      if (input.title !== undefined) project!.title = input.title;
      if (input.shortDescription !== undefined) project!.description = input.shortDescription;
      if (input.readme !== undefined) project!.readme = input.readme;
      return { data: {} };
    }
    if (query.includes("addProjectV2ItemById")) {
      const issue = [...issues.entries()].find(([, row]) => row.id === v.content)![0];
      const item: Item = { id: id("PVTI"), issue, optionId: null, values: {} };
      project!.items.push(item);
      return { data: { addProjectV2ItemById: { item: { id: item.id } } } };
    }
    if (query.includes("projectItems")) {
      const row = issues.get(v.number);
      if (!row) return { data: { repository: { issue: null } } };
      const nodes = project!.items.filter((item) => item.issue === v.number).map((item) => ({ id: item.id, project: { id: project!.id } }));
      return { data: { repository: { issue: { id: row.id, state: row.state, projectItems: { nodes } } } } };
    }
    if (query.includes("items(first")) {
      const valueOf = (item: Item) => (v.field === "Status" ? item.optionId : (item.values[v.field] ?? null));
      return { data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: project!.items.map((item) => ({ fieldValueByName: valueOf(item) ? { optionId: valueOf(item) } : null })) } } } };
    }
    // the project query: the user is found, the project only when its number is right
    const found = project && project.number === v.number ? project : null;
    return {
      data: {
        user: {
          id: "U_1",
          projectV2: found && {
            id: found.id,
            number: found.number,
            title: found.title,
            shortDescription: found.description,
            readme: found.readme,
            repositories: { nodes: found.repos.map((nameWithOwner) => ({ nameWithOwner })) },
            field: { __typename: "ProjectV2SingleSelectField", id: found.fieldId, options: found.options },
            fields: {
              nodes: [
                { __typename: "ProjectV2Field", id: "PVTF_title", name: "Title", dataType: "TITLE" },
                { __typename: "ProjectV2SingleSelectField", id: found.fieldId, name: "Status", dataType: "SINGLE_SELECT", options: found.options },
                ...found.fields.map((field) => ({ __typename: field.dataType === "SINGLE_SELECT" ? "ProjectV2SingleSelectField" : "ProjectV2Field", id: field.id, name: field.name, dataType: field.dataType, options: field.dataType === "SINGLE_SELECT" ? field.options : undefined })),
              ],
            },
          },
        },
      },
    };
  };
  return { gh, writes, reads, project: () => project!, hasProject: () => project !== null };
}

/** The project as the real one is today: everything matches the file. */
const matching = (extra: Seed = {}): Seed => ({ project: { description: file.description, readme: file.readme, repos: [file.repo] }, ...extra });
const noLabelsOrMilestones = { ...({} as object), labels: [], remove: [], milestones: [] };
/** runSync reads labels and milestones through REST: this wrapper answers them with an empty list. */
const withRest = (gh: (request: Request) => unknown) => (request: Request) => (request.path === "graphql" ? gh(request) : []);
const sync = (github: ReturnType<typeof fakeGithub>, dryRun: boolean, log: (line: string) => void = quiet) =>
  runSync({ repo: file.repo, dryRun, gh: withRest(github.gh), config: { ...noLabelsOrMilestones, project: file }, log, pauseMs: 0 });

describe("project.json", () => {
  it("P-FILE-1: passes the checks, and holds the 7 Status options of the delivery flow in order", () => {
    expect(checkProject(file)).toEqual([]);
    expect(file.owner).toBe("OWNER");
    expect(file.number).toBe(1);
    expect(file.title).toBe("Project board");
    expect(file.statusOptions.map((option: Option) => [option.name, option.color])).toEqual([
      ["Backlog", "GRAY"],
      ["Ready", "BLUE"],
      ["In progress", "YELLOW"],
      ["In review", "ORANGE"],
      ["QA validation", "PURPLE"],
      ["Decision", "RED"],
      ["Done", "GREEN"],
    ]);
  });

  it("P-FILE-2: refuses a bad color, a repeated name, a missing text and an empty list", () => {
    const bad = { ...file, statusOptions: [{ name: "A", color: "TEAL", description: "x" }, { name: "A", color: "RED", description: "x" }], readme: 3 };
    const problems = checkProject(bad);
    expect(problems.some((line: string) => line.includes("color must be one of"))).toBe(true);
    expect(problems.some((line: string) => line.includes("listed twice"))).toBe(true);
    expect(problems.some((line: string) => line.includes("readme must be a text"))).toBe(true);
    expect(checkProject({ ...file, statusOptions: [] })[0]).toContain("statusOptions");
    expect(checkProject({ ...file, repo: "nope" })[0]).toContain("OWNER/NAME");
  });

  it("P-FILE-4: delivery-flow.md names the board, every Status and the rule against Done by hand", () => {
    const doc = readFileSync(path.join(root, "docs/process/delivery-flow.md"), "utf8");
    expect(doc).toContain("https://github.com/users/OWNER/projects/1");
    for (const option of file.statusOptions) expect(doc, option.name).toContain(option.name);
    expect(doc).toContain("Never set Done by hand");
    expect(doc).toContain(`--project "${file.title}"`);
    expect(readFileSync(path.join(root, ".claude/workflows/README.md"), "utf8")).toContain("project-stage.mjs");
  });

  it("P-FILE-5: delivery-flow.md names the fields and their options, the Definition of Ready and of Done, and the board scripts", () => {
    const doc = readFileSync(path.join(root, "docs/process/delivery-flow.md"), "utf8");
    for (const field of file.fields as { name: string; options: { name: string }[] }[]) {
      expect(doc, field.name).toContain(`| ${field.name} | ${field.options.map((option) => option.name).join(", ")} |`);
    }
    for (const text of ["### Definition of Ready", "### Definition of Done", "scripts/github/next-ready.mjs", "scripts/github/board-apply.mjs", "story.yml", "epic.yml", "addBlockedBy", "(track)"]) expect(doc, text).toContain(text);
    expect(readFileSync(path.join(root, ".claude/workflows/README.md"), "utf8")).toContain("scripts/github/next-ready.mjs");
  });

  it("P-FILE-3: has no em dash and no en dash", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    for (const name of [".github/project.json", "scripts/github/project-lib.mjs", "scripts/github/project-stage.mjs", "scripts/github/project-sync.test.ts"]) {
      expect(readFileSync(path.join(root, name), "utf8"), name).not.toMatch(dashes);
    }
  });
});

describe("the project in the sync", () => {
  it("P-SYNC-1: a project that matches the file gives no change", () => {
    const github = fakeGithub(matching());
    const lines: string[] = [];
    const result = sync(github, true, (line) => lines.push(line));
    expect(result.projectPlan!.actions).toEqual([]);
    expect(lines.join("\n")).toContain("Nothing to do: the project already matches the file.");
    expect(github.writes).toEqual([]);
  });

  it("P-SYNC-2: a dry run writes nothing, even for a missing project (it refuses a mutation)", () => {
    const github = fakeGithub({ project: null });
    const lines: string[] = [];
    const result = sync(github, true, (line) => lines.push(line));
    expect(result.projectPlan!.actions.map((action: { op: string }) => action.op)).toEqual(["create"]);
    expect(lines.join("\n")).toContain("create project");
    expect(github.writes).toEqual([]);
    expect(github.hasProject()).toBe(false);
    const guarded = readOnly(github.gh as never);
    expect(() => guarded({ method: "POST", path: "graphql", body: { query: "mutation { x }", variables: {} } })).toThrow(/must not write/);
    expect(() => guarded({ method: "PATCH", path: "repos/o/r/labels/x", fields: {} })).toThrow(/must not write/);
  });

  it("P-SYNC-3: a missing project is created, linked, described and given the Status options in order", () => {
    const github = fakeGithub({ project: null });
    const result = sync(github, false);
    const project = github.project();
    expect(project.title).toBe(file.title);
    expect(project.repos).toEqual([file.repo]);
    expect(project.description).toBe(file.description);
    expect(project.readme).toBe(file.readme);
    expect(project.options.map((option) => option.name)).toEqual(file.statusOptions.map((option: Option) => option.name));
    expect(project.options.map((option) => option.color)).toEqual(file.statusOptions.map((option: Option) => option.color));
    expect(project.fields.map((field) => field.name)).toEqual(["Priority", "Size", "Track"]);
    expect(result.written).toBe(4 + 3);
  });

  it("P-SYNC-4: it links the repo and fixes title, description and readme when they differ", () => {
    const github = fakeGithub({ project: { title: "Old", description: "old", readme: "old", repos: [], options: file.statusOptions } });
    sync(github, false);
    const project = github.project();
    expect(project.title).toBe(file.title);
    expect(project.description).toBe(file.description);
    expect(project.readme).toBe(file.readme);
    expect(project.repos).toEqual([file.repo]);
    expect(github.writes).toHaveLength(2);
  });

  it("P-SYNC-5: it keeps the id of each option with the same name, and puts the options in the order of the file", () => {
    const shuffled = [...file.statusOptions].reverse().map((option: Option) => ({ ...option, color: "PINK", description: "old" }));
    const github = fakeGithub(matching({ project: { description: file.description, readme: file.readme, repos: [file.repo], options: shuffled } }));
    const before = new Map(github.project().options.map((option) => [option.name, option.id]));
    sync(github, false);
    const after = github.project().options;
    expect(after.map((option) => option.name)).toEqual(file.statusOptions.map((option: Option) => option.name));
    for (const option of after) expect(option.id, option.name).toBe(before.get(option.name));
    expect(after.map((option) => option.color)).toEqual(file.statusOptions.map((option: Option) => option.color));
    const sent = github.writes[0].body!.variables.input.singleSelectOptions as { id?: string }[];
    expect(sent.every((option) => typeof option.id === "string")).toBe(true);
  });

  it("P-SYNC-6: a new option gets no id (GitHub makes it), and a second run does nothing", () => {
    const fewer = file.statusOptions.filter((option: Option) => option.name !== "QA validation");
    const github = fakeGithub(matching({ project: { description: file.description, readme: file.readme, repos: [file.repo], options: fewer } }));
    sync(github, false);
    const sent = github.writes[0].body!.variables.input.singleSelectOptions as { id?: string; name: string }[];
    expect(sent.find((option) => option.name === "QA validation")?.id).toBeUndefined();
    const second = sync(github, false);
    expect(second.written).toBe(0);
  });

  it("P-SYNC-7: it stops with an error and writes nothing when the file would remove an option that an item uses", () => {
    const extra = [...file.statusOptions, { name: "Parked", color: "PINK", description: "x" }];
    const github = fakeGithub(
      matching({ project: { description: "changed so that a write is planned", readme: file.readme, repos: [file.repo], options: extra }, items: [{ issue: 5, status: "Parked" }, { issue: 6, status: "Parked" }] })
    );
    const lines: string[] = [];
    expect(() => sync(github, false, (line) => lines.push(line))).toThrow(/Parked \(2 item\(s\)\)/);
    expect(github.writes).toEqual([]);
    expect(github.project().options.map((option) => option.name)).toContain("Parked");
    expect(lines.join("\n")).toContain("ERROR");
    // a dry run reports the same error
    expect(() => sync(github, true)).toThrow(/still use/);
  });

  it("P-SYNC-8: it removes an option that no item uses", () => {
    const extra = [...file.statusOptions, { name: "Parked", color: "PINK", description: "x" }];
    const github = fakeGithub(matching({ project: { description: file.description, readme: file.readme, repos: [file.repo], options: extra }, items: [{ issue: 5, status: "Backlog" }] }));
    sync(github, false);
    expect(github.project().options.map((option) => option.name)).toEqual(file.statusOptions.map((option: Option) => option.name));
    expect(github.project().items[0].optionId).not.toBeNull();
  });

  it("P-SYNC-9: planProject is pure: it reports a project without a Status field", () => {
    const plan = planProject(file, { ownerId: "U", used: new Map(), project: { id: "P", number: 1, title: file.title, description: file.description, readme: file.readme, repos: [file.repo], status: null } });
    expect(plan.error).toContain("Status");
  });

  it("P-SYNC-10: makeGh sends a GraphQL body as JSON on stdin and reads the answer", () => {
    const calls: { args: string[]; options: { input?: string; stdio: string[] } }[] = [];
    const gh = makeGh(((_cmd: string, args: string[], options: { input?: string; stdio: string[] }) => {
      calls.push({ args, options });
      return JSON.stringify({ data: { ok: true } });
    }) as never);
    const answer = gh({ method: "POST", path: "graphql", body: { query: "query { x }", variables: { a: 1 } } });
    expect(answer).toEqual({ data: { ok: true } });
    expect(calls[0].args).toEqual(["api", "-X", "POST", "graphql", "--input", "-"]);
    expect(JSON.parse(calls[0].options.input as string)).toEqual({ query: "query { x }", variables: { a: 1 } });
  });
});

describe("the fields next to Status", () => {
  const names = (options: { name: string }[]) => options.map((option) => option.name);
  const fieldOf = (name: string) => (file.fields as { name: string; options: Option[] }[]).find((field) => field.name === name)!;
  const bare = (extra: Seed = {}): Seed => matching({ project: { description: file.description, readme: file.readme, repos: [file.repo], fields: [] }, ...extra });

  it("P-FIELD-1: project.json holds Priority, Size and Track, and each Priority option names its priority label", () => {
    expect((file.fields as { name: string }[]).map((field) => field.name)).toEqual(["Priority", "Size", "Track"]);
    expect(names(fieldOf("Priority").options)).toEqual(["P0", "P1", "P2"]);
    expect(names(fieldOf("Size").options)).toEqual(["S", "M", "L"]);
    expect(names(fieldOf("Track").options)).toEqual(["Shop", "Site", "Billing", "Security", "Flow", "Platform"]);
    const labels = JSON.parse(readFileSync(path.join(root, ".github/labels.json"), "utf8")).labels.map((label: { name: string }) => label.name);
    for (const option of fieldOf("Priority").options) {
      const label = `priority:${option.name.toLowerCase()}`;
      expect(labels, label).toContain(label);
      expect(option.description, option.name).toContain(label);
    }
  });

  it("P-FIELD-2: refuses a built-in field name, a field listed twice, a field with no options and a bad option", () => {
    const field = { name: "Size", description: "x", options: [{ name: "S", color: "GREEN", description: "x" }] };
    expect(checkProject({ ...file, fields: [field] })).toEqual([]);
    expect(checkProject({ ...file, fields: [{ ...field, name: "Milestone" }] })[0]).toContain("every project has");
    expect(checkProject({ ...file, fields: [field, { ...field, name: "size" }] })[0]).toContain("listed twice");
    expect(checkProject({ ...file, fields: [{ ...field, options: [] }] })[0]).toContain("at least one option");
    expect(checkProject({ ...file, fields: [{ ...field, options: [{ name: "S", color: "TEAL", description: "x" }] }] })[0]).toContain("color must be one of");
    expect(checkProject({ ...file, fields: "Size" })[0]).toContain("fields must be a list");
  });

  it("P-FIELD-3: a dry run plans the three creates and writes nothing; the real run creates them in order, and a second run does nothing", () => {
    const github = fakeGithub(bare());
    const lines: string[] = [];
    const planned = sync(github, true, (line) => lines.push(line));
    expect(planned.projectPlan!.actions.map((action: { op: string; name?: string }) => `${action.op} ${action.name}`)).toEqual(["field-create Priority", "field-create Size", "field-create Track"]);
    expect(lines.join("\n")).toContain("create field      Size (S, M, L)");
    expect(github.writes).toEqual([]);
    const result = sync(github, false);
    expect(result.written).toBe(3);
    const project = github.project();
    expect(project.fields.map((field) => field.name)).toEqual(["Priority", "Size", "Track"]);
    for (const field of project.fields) {
      expect(names(field.options), field.name).toEqual(names(fieldOf(field.name).options));
      expect(field.options.map((option) => option.color), field.name).toEqual(fieldOf(field.name).options.map((option) => option.color));
    }
    const sent = github.writes.map((request) => request.body!.variables.input);
    expect(sent.every((input) => input.dataType === "SINGLE_SELECT" && input.projectId === project.id)).toBe(true);
    expect(sync(github, false).written).toBe(0);
  });

  it("P-FIELD-4: a changed field keeps the id of each option with the same name, and a new option gets no id", () => {
    const oldSize: FieldSeed = { name: "Size", options: [{ name: "L", color: "PINK", description: "old" }, { name: "S", color: "PINK", description: "old" }] };
    const seed = bare({ items: [{ issue: 5, status: "Backlog", values: { Size: "S" } }] });
    seed.project!.fields = [...fileFields().filter((field) => field.name !== "Size"), oldSize];
    const github = fakeGithub(seed);
    const before = new Map(github.project().fields.find((field) => field.name === "Size")!.options.map((option) => [option.name, option.id]));
    sync(github, false);
    const size = github.project().fields.find((field) => field.name === "Size")!;
    expect(names(size.options)).toEqual(["S", "M", "L"]);
    expect(size.options.find((option) => option.name === "S")!.id).toBe(before.get("S"));
    expect(size.options.find((option) => option.name === "L")!.id).toBe(before.get("L"));
    const sent = github.writes[0].body!.variables.input.singleSelectOptions as { id?: string; name: string }[];
    expect(sent.find((option) => option.name === "M")?.id).toBeUndefined();
    expect(github.project().items[0].values.Size).toBe(before.get("S"));
  });

  it("P-FIELD-5: it stops and writes nothing when the file would remove a field option that an item uses", () => {
    const withXl: FieldSeed = { name: "Size", options: [...fieldOf("Size").options, { name: "XL", color: "RED", description: "x" }] };
    const seed = bare({ items: [{ issue: 5, status: "Backlog", values: { Size: "XL" } }] });
    seed.project!.description = "changed so that a write is planned";
    seed.project!.fields = [...fileFields().filter((field) => field.name !== "Size"), withXl];
    const github = fakeGithub(seed);
    expect(() => sync(github, false)).toThrow(/Size option that items still use: XL \(1 item\(s\)\)/);
    expect(github.writes).toEqual([]);
    expect(() => sync(github, true)).toThrow(/still use/);
  });

  it("P-FIELD-6: a field with the same name that is not a single select stops the sync before any write", () => {
    const seed = bare();
    seed.project!.description = "changed so that a write is planned";
    seed.project!.fields = [{ name: "Size", dataType: "NUMBER", options: [] }];
    const github = fakeGithub(seed);
    expect(() => sync(github, false)).toThrow(/Size that is not a single select field/);
    expect(github.writes).toEqual([]);
  });
});

describe("project-stage", () => {
  const stage = (github: ReturnType<typeof fakeGithub>, status: string, dryRun = false, issue = 5) => runStage({ issue, status, dryRun, gh: github.gh as never, file, log: quiet });

  it("P-STAGE-1: it sets the Status of a card that exists", () => {
    const github = fakeGithub(matching({ items: [{ issue: 5, status: "Backlog" }] }));
    const result = stage(github, "In progress");
    expect(result.added).toBe(false);
    const project = github.project();
    expect(project.options.find((option) => option.id === project.items[0].optionId)?.name).toBe("In progress");
    expect(github.writes).toHaveLength(1);
  });

  it("P-STAGE-2: it adds the issue to the project when it is missing, then sets the Status", () => {
    const github = fakeGithub(matching());
    const result = stage(github, "Ready", false, 6);
    expect(result.added).toBe(true);
    const project = github.project();
    expect(project.items).toHaveLength(1);
    expect(project.items[0].issue).toBe(6);
    expect(project.options.find((option) => option.id === project.items[0].optionId)?.name).toBe("Ready");
    expect(github.writes).toHaveLength(2);
  });

  it("P-STAGE-3: a dry run writes nothing and says what it would do", () => {
    const github = fakeGithub(matching());
    const lines: string[] = [];
    runStage({ issue: 6, status: "In review", dryRun: true, gh: github.gh as never, file, log: (line: string) => lines.push(line) });
    expect(github.writes).toEqual([]);
    expect(github.project().items).toEqual([]);
    expect(lines.join("\n")).toContain("Would add issue #6 to the project");
    expect(lines.join("\n")).toContain('Would set Status to "In review"');
  });

  it("P-STAGE-4: it refuses Done, with no call to GitHub", () => {
    const github = fakeGithub(matching({ items: [{ issue: 5, status: "QA validation" }] }));
    expect(() => stage(github, FORBIDDEN_STATUS)).toThrow(/do not set Done by hand/);
    expect(() => stage(github, FORBIDDEN_STATUS, true)).toThrow(/Auto-close/);
    expect(github.reads).toEqual([]);
    expect(github.writes).toEqual([]);
  });

  it("P-STAGE-5: it refuses a status that is not in the file, and lists the allowed ones without Done", () => {
    const github = fakeGithub(matching());
    expect(() => stage(github, "in progress")).toThrow(/not a Status in project.json/);
    const message = checkStatus(file, "Nope").error as string;
    expect(message).toContain("Decision");
    expect(message).not.toContain("Done,");
    expect(github.writes).toEqual([]);
  });

  it("P-STAGE-6: it stops when the issue or the project does not exist", () => {
    expect(() => stage(fakeGithub(matching()), "Ready", false, 99)).toThrow(/Issue #99 not found/);
    expect(() => stage(fakeGithub({ project: null }), "Ready")).toThrow(/does not exist/);
  });

  it("P-STAGE-7: usage errors", () => {
    expect(parseArgs(["--issue", "12", "--status", "Ready", "--dry-run"])).toMatchObject({ issue: 12, status: "Ready", dryRun: true });
    expect(parseArgs(["--issue=3", "--status=QA validation"])).toMatchObject({ issue: 3, status: "QA validation", dryRun: false });
    expect(() => parseArgs(["--status", "Ready"])).toThrow(/Missing --issue/);
    expect(() => parseArgs(["--issue", "5"])).toThrow(/Missing --status/);
    expect(() => parseArgs(["--issue", "abc", "--status", "Ready"])).toThrow(/whole number/);
    expect(() => parseArgs(["--issue", "0", "--status", "Ready"])).toThrow(/whole number/);
    expect(() => parseArgs(["--issue", "5", "--status", "Ready", "--bogus"])).toThrow(/Unknown argument/);
    expect(USAGE).toContain("--issue");
  });
});

describe("project-stage command line", () => {
  const run = (...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: "/nonexistent" };
    delete env.NODE_OPTIONS;
    return spawnSync(process.execPath, [stageScript, ...args], { encoding: "utf8", env });
  };

  it("P-STAGE-8: exits 2 with the usage when an argument is missing or wrong, and 0 for --help (no GitHub call)", () => {
    expect(run().status).toBe(2);
    expect(run().stderr).toContain("Usage:");
    expect(run("--issue", "x", "--status", "Ready").status).toBe(2);
    const help = run("--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage:");
  });

  it("P-STAGE-9: exits 1 and calls nothing when the status is Done or unknown (gh is not on the PATH here)", () => {
    const done = run("--issue", "5", "--status", "Done", "--dry-run");
    expect(done.status).toBe(1);
    expect(done.stderr).toContain("do not set Done by hand");
    const unknown = run("--issue", "5", "--status", "Nope", "--dry-run");
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("not a Status in project.json");
  });
});
