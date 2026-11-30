import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { USAGE, checkLabels, checkMilestones, formatPlan, makeGh, parseArgs, planSync, readConfig, requestFor, runSync } from "./sync-repo.mjs";

/**
 * The GitHub sync script (scripts/github/sync-repo.mjs) and the flow files it reads (.github/labels.json and
 * .github/milestones.json, ). No test calls GitHub: a fake gh answers like the REST API does.
 */

const root = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const script = path.join(root, "scripts/github/sync-repo.mjs");

type Label = { name: string; color: string; description: string | null };
type Milestone = { number: number; title: string; description: string | null; state: string; due_on: string | null };
type Request = { method?: string; path: string; fields?: Record<string, string> };

/** A GitHub that keeps its labels and milestones in memory. It refuses a create of a name that exists, like the real one. */
function fakeGithub(seed: { labels?: Label[]; milestones?: Milestone[] } = {}) {
  const labels: Label[] = [...(seed.labels ?? [])];
  const milestones: Milestone[] = [...(seed.milestones ?? [])];
  const reads: string[] = [];
  const writes: Request[] = [];
  let nextNumber = Math.max(0, ...milestones.map((milestone) => milestone.number)) + 1;
  const gh = (request: Request) => {
    const method = request.method ?? "GET";
    const url = new URL(request.path, "https://api.test/");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const kind = parts[3];
    if (method === "GET") {
      reads.push(request.path);
      const rows = kind === "labels" ? labels : milestones;
      const page = Number(url.searchParams.get("page") ?? "1");
      const size = Number(url.searchParams.get("per_page") ?? "30");
      return rows.slice((page - 1) * size, page * size);
    }
    writes.push(request);
    const fields = request.fields ?? {};
    if (kind === "labels") {
      const index = labels.findIndex((label) => label.name.toLowerCase() === (parts[4] ?? fields.name).toLowerCase());
      if (method === "POST") {
        if (index >= 0) throw new Error("422 already_exists");
        labels.push({ name: fields.name, color: fields.color.toLowerCase(), description: fields.description });
      } else if (method === "PATCH") {
        if (index < 0) throw new Error("404 Not Found");
        const current = labels[index];
        labels[index] = { name: fields.new_name ?? current.name, color: (fields.color ?? current.color).toLowerCase(), description: fields.description ?? current.description };
      } else {
        if (index < 0) throw new Error("404 Not Found");
        labels.splice(index, 1);
      }
      return null;
    }
    if (method === "POST") {
      if (milestones.some((milestone) => milestone.title.toLowerCase() === fields.title.toLowerCase())) throw new Error("422 already_exists");
      milestones.push({ number: nextNumber++, title: fields.title, description: fields.description, state: "open", due_on: null });
    } else {
      const current = milestones.find((milestone) => milestone.number === Number(parts[4]));
      if (!current) throw new Error("404 Not Found");
      Object.assign(current, { title: fields.title ?? current.title, description: fields.description ?? current.description });
    }
    return null;
  };
  return { gh, labels, milestones, reads, writes };
}

/** The labels GitHub gives a new repo, as read from OWNER/REPO. */
const githubDefaults = (): Label[] => [
  { name: "bug", color: "d73a4a", description: "Something isn't working" },
  { name: "accessibility", color: "f143ab", description: "Barrier affecting people with disabilities" },
  { name: "documentation", color: "0075ca", description: "Improvements or additions to documentation" },
  { name: "duplicate", color: "cfd3d7", description: "This issue or pull request already exists" },
  { name: "enhancement", color: "a2eeef", description: "New feature or request" },
  { name: "good first issue", color: "7057ff", description: "Good for newcomers" },
  { name: "help wanted", color: "008672", description: "Extra attention is needed" },
  { name: "invalid", color: "e4e669", description: "This doesn't seem right" },
  { name: "question", color: "d876e3", description: "Further information is requested" },
  { name: "wontfix", color: "ffffff", description: "This will not be worked on" },
];

const config = { ...readConfig(), project: null };
const quiet = () => {};

describe("the label and milestone files", () => {
  it("pass the checks of the script", () => {
    expect(checkLabels(config.labels, config.remove)).toEqual([]);
    expect(checkMilestones(config.milestones)).toEqual([]);
  });

  it("hold the colors of the delivery flow", () => {
    const color = new Map<string, string>(config.labels.map((label: { name: string; color: string }) => [label.name, label.color]));
    const expected: Record<string, string> = {
      "type:feature": "1D76DB",
      "type:bug": "D73A4A",
      "type:security": "B60205",
      "type:chore": "C5DEF5",
      "type:docs": "0075CA",
      "type:spec": "5319E7",
      "app:site": "0E8A16",
      "app:backoffice": "006B75",
      "priority:p0": "E11D21",
      "priority:p1": "FBCA04",
      "priority:p2": "FEF2C0",
      "risk:high": "D93F0B",
      "needs:owner": "7057FF",
      blocked: "000000",
      "status:garden": "2EA44F",
    };
    for (const [name, value] of Object.entries(expected)) expect(color.get(name), name).toBe(value);
    for (const name of ["source:qa", "source:review", "source:bot", "source:monitoring", "source:owner"]) expect(color.get(name), name).toBe("D4C5F9");
  });

  it("have at most 15 area labels, all with the same color", () => {
    const areas = config.labels.filter((label: { name: string }) => label.name.startsWith("area:"));
    expect(areas.length).toBeGreaterThan(0);
    expect(areas.length).toBeLessThanOrEqual(15);
    for (const area of areas) expect(area.color, area.name).toBe("BFDADC");
  });

  it("keep duplicate and wontfix, and delete the other GitHub defaults", () => {
    const names = config.labels.map((label: { name: string }) => label.name);
    expect(names).toContain("duplicate");
    expect(names).toContain("wontfix");
    expect(config.remove).toEqual(["bug", "documentation", "enhancement", "good first issue", "help wanted", "invalid", "question"]);
    for (const name of config.remove) expect(names).not.toContain(name);
  });

  it("list the sample milestones (product milestones with a branch, release milestones without), with no state and no due date", () => {
    expect(config.milestones.map((milestone: { title: string }) => milestone.title)).toEqual([
      "Shop M1: catalog and accounts",
      "Shop M2: paid checkout",
      "Shop M2b: order tracking",
      "Shop M3: returns",
      "Shop M4: subscriptions",
      "Site M1: the redesign",
      "v1.7.0",
      "v1.7.1",
    ]);
    // A release milestone (vX.Y.Z) has no integration branch: its PRs go into main
    for (const milestone of config.milestones) {
      const keys = /^v\d+\.\d+\.\d+$/.test(milestone.title) ? ["description", "title"] : ["branch", "description", "title"];
      expect(Object.keys(milestone).sort()).toEqual(keys);
    }
    expect(config.milestones[0].description).toBe("Sample milestone, row M1.");
    expect(config.milestones.map((milestone: { branch?: string }) => milestone.branch)).toEqual(["milestone/shop-m1", "milestone/shop-m2", "milestone/shop-m2b", "milestone/shop-m3", "milestone/shop-m4", "milestone/site-m1", undefined, undefined]);
  });
});

describe("checkLabels and checkMilestones", () => {
  const good = { name: "type:x", color: "1D76DB", description: "A label" };

  it("refuse a bad color, an empty or long description, and a long name", () => {
    expect(checkLabels([{ ...good, color: "#1D76DB" }], [])).toHaveLength(1);
    expect(checkLabels([{ ...good, color: "1D76D" }], [])).toHaveLength(1);
    expect(checkLabels([{ ...good, color: "GGGGGG" }], [])).toHaveLength(1);
    expect(checkLabels([{ ...good, description: "" }], [])).toHaveLength(1);
    expect(checkLabels([{ ...good, description: "x".repeat(101) }], [])).toHaveLength(1);
    expect(checkLabels([{ ...good, name: "n".repeat(51) }], [])).toHaveLength(1);
    expect(checkLabels([good], [])).toEqual([]);
  });

  it("refuse the same label twice (GitHub ignores the letter case) and a label that is also deleted", () => {
    expect(checkLabels([good, { ...good, name: "TYPE:X" }], [])).toHaveLength(1);
    expect(checkLabels([good], ["Type:X"])).toHaveLength(1);
    expect(checkLabels([good], ["old", "OLD"])).toHaveLength(1);
  });

  it("refuse a milestone field that the file does not own (state, due date)", () => {
    const milestone = { title: "Shop M1", description: "text" };
    expect(checkMilestones([milestone])).toEqual([]);
    expect(checkMilestones([{ ...milestone, state: "closed" }])).toHaveLength(1);
    expect(checkMilestones([{ ...milestone, due_on: "2026-12-01T00:00:00Z" }])).toHaveLength(1);
    expect(checkMilestones([milestone, { ...milestone, title: "shop m1" }])).toHaveLength(1);
  });

  it("accept the integration branch of a milestone, and refuse a branch that is not milestone/<slug>", () => {
    const milestone = { title: "Shop M1", description: "text" };
    expect(checkMilestones([{ ...milestone, branch: "milestone/shop-m1" }])).toEqual([]);
    expect(checkMilestones([{ ...milestone, branch: "milestone/v1.7.0" }])).toEqual([]);
    expect(checkMilestones([{ ...milestone, branch: "main" }])[0]).toContain("milestone/<slug>");
    expect(checkMilestones([{ ...milestone, branch: "milestone/Shop M1" }])).toHaveLength(1);
    const plan = planSync({ ...config, labels: [], remove: [], milestones: [{ ...milestone, branch: "milestone/shop-m1" }] }, { labels: [], milestones: [] });
    expect(requestFor("o/r", plan.actions[0]).fields).toEqual({ title: "Shop M1", description: "text" });
  });
});

describe("parseArgs and the command line", () => {
  it("needs --repo as OWNER/NAME, and knows --dry-run", () => {
    expect(parseArgs(["--repo", "OWNER/REPO"])).toEqual({ repo: "OWNER/REPO", dryRun: false, help: false });
    expect(parseArgs(["--dry-run", "--repo=OWNER/REPO"])).toEqual({ repo: "OWNER/REPO", dryRun: true, help: false });
    expect(() => parseArgs([])).toThrow(/Missing --repo/);
    expect(() => parseArgs(["--repo"])).toThrow(/Missing --repo/);
    expect(() => parseArgs(["--repo", "orkus-platform"])).toThrow(/OWNER\/NAME/);
    expect(() => parseArgs(["--repo", "--dry-run"])).toThrow(/OWNER\/NAME/);
    expect(() => parseArgs(["--repo", "a/b", "--force"])).toThrow(/Unknown argument: --force/);
  });

  it("exits 2 with the usage when --repo is missing or wrong, and 0 for --help (no GitHub call)", () => {
    const run = (args: string[]) => {
      try {
        const stdout = execFileSync(process.execPath, [script, ...args], { encoding: "utf8", stdio: "pipe" });
        return { status: 0, stdout, stderr: "" };
      } catch (error) {
        const failed = error as { status: number; stdout: string; stderr: string };
        return { status: failed.status, stdout: failed.stdout, stderr: failed.stderr };
      }
    };
    const missing = run([]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("Missing --repo");
    expect(missing.stderr).toContain(USAGE);
    expect(run(["--repo", "nope"]).status).toBe(2);
    const help = run(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain(USAGE);
  });
});

describe("planSync", () => {
  it("on a new repo: creates every label that is not a default, deletes the 7 defaults, leaves accessibility alone", () => {
    const plan = planSync(config, { labels: githubDefaults(), milestones: [] });
    const creates = plan.actions.filter((action: { op: string; kind: string }) => action.kind === "label" && action.op === "create");
    expect(creates).toHaveLength(config.labels.length - 2);
    expect(plan.unchanged.labels).toEqual(["duplicate", "wontfix"]);
    expect(plan.actions.filter((action: { op: string }) => action.op === "delete").map((action: { name?: string }) => action.name)).toEqual(config.remove);
    expect(plan.leftAlone).toEqual(["accessibility"]);
    expect(plan.actions.filter((action: { kind: string; op: string }) => action.kind === "milestone" && action.op === "create")).toHaveLength(8);
  });

  it("puts every delete after every create and update", () => {
    const plan = planSync(config, { labels: githubDefaults(), milestones: [] });
    const firstDelete = plan.actions.findIndex((action: { op: string }) => action.op === "delete");
    expect(firstDelete).toBeGreaterThan(0);
    for (const action of plan.actions.slice(firstDelete)) expect(action.op).toBe("delete");
  });

  it("updates what differs: color, description and letter case, and nothing else", () => {
    const existing: Label[] = [
      { name: "type:feature", color: "ffffff", description: null },
      { name: "Type:Bug", color: "d73a4a", description: "Something does not work as specified" },
      { name: "type:docs", color: "0075ca", description: "ADRs, process and other docs" },
    ];
    const plan = planSync({ ...config, remove: [], milestones: [] }, { labels: existing, milestones: [] });
    const updates = plan.actions.filter((action: { op: string }) => action.op === "update");
    expect(updates).toEqual([
      { kind: "label", op: "update", name: "type:feature", fields: { color: "1D76DB", description: "New capability or a change in behavior" } },
      { kind: "label", op: "update", name: "Type:Bug", fields: { new_name: "type:bug" } },
    ]);
    expect(plan.unchanged.labels).toContain("type:docs");
  });

  it("never touches the state or the due date of a milestone: only the description and the letter case", () => {
    const closed: Milestone = { number: 7, title: "Shop M1: catalog and accounts", description: "old text", state: "closed", due_on: "2026-12-01T08:00:00Z" };
    const plan = planSync({ ...config, labels: [], remove: [] }, { labels: [], milestones: [closed] });
    const update = plan.actions.find((action: { op: string; kind: string }) => action.kind === "milestone" && action.op === "update");
    expect(update).toEqual({ kind: "milestone", op: "update", number: 7, title: closed.title, fields: { description: "Sample milestone, row M1." } });
    expect(requestFor("o/r", update)).toEqual({ method: "PATCH", path: "repos/o/r/milestones/7", fields: { description: "Sample milestone, row M1." } });
  });

  it("encodes a label name in the path of a call", () => {
    expect(requestFor("o/r", { kind: "label", op: "delete", name: "good first issue" }).path).toBe("repos/o/r/labels/good%20first%20issue");
    expect(requestFor("o/r", { kind: "label", op: "update", name: "type:feature", fields: { color: "1D76DB" } })).toEqual({
      method: "PATCH",
      path: "repos/o/r/labels/type%3Afeature",
      fields: { color: "1D76DB" },
    });
    expect(requestFor("o/r", { kind: "label", op: "create", name: "a", color: "1D76DB", description: "d" })).toEqual({
      method: "POST",
      path: "repos/o/r/labels",
      fields: { name: "a", color: "1D76DB", description: "d" },
    });
  });

  it("formats a plan with the repo, the mode and the counts", () => {
    const plan = planSync(config, { labels: githubDefaults(), milestones: [] });
    const lines = formatPlan(plan, { repo: "OWNER/REPO", dryRun: true });
    expect(lines[0]).toBe("Repo: OWNER/REPO");
    expect(lines[1]).toBe("Mode: dry run, nothing is written");
    expect(lines).toContain("  delete label      bug");
    expect(lines).toContain("Left alone (on GitHub, not in labels.json): accessibility");
    expect(lines.at(-1)).toBe(`Plan: labels ${config.labels.length - 2} to create, 0 to update, 7 to delete; milestones 8 to create, 0 to update`);
    expect(formatPlan(planSync({ ...config, labels: [], remove: [], milestones: [] }, { labels: [], milestones: [] }), { repo: "o/r", dryRun: false })).toContain(
      "Nothing to do: the repo already matches the files."
    );
  });
});

describe("runSync", () => {
  it("a dry run reads GitHub and writes nothing", () => {
    const github = fakeGithub({ labels: githubDefaults() });
    const lines: string[] = [];
    const result = runSync({ repo: "o/r", dryRun: true, gh: github.gh, config, log: (line: string) => lines.push(line), pauseMs: 0 });
    expect(result.written).toBe(0);
    expect(github.writes).toEqual([]);
    expect(github.reads.length).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain("Mode: dry run");
  });

  it("a real run makes GitHub match the files, never deletes a label that is not listed, and a second run does nothing", () => {
    const github = fakeGithub({ labels: githubDefaults() });
    const first = runSync({ repo: "o/r", dryRun: false, gh: github.gh, config, log: quiet, pauseMs: 0 });
    expect(first.written).toBe(config.labels.length - 2 + config.milestones.length + 7);
    const names = github.labels.map((label) => label.name).sort();
    expect(names).toEqual([...config.labels.map((label: { name: string }) => label.name), "accessibility"].sort());
    expect(github.milestones.map((milestone) => milestone.title)).toEqual(config.milestones.map((milestone: { title: string }) => milestone.title));
    expect(github.writes.filter((request) => request.method === "DELETE").map((request) => decodeURIComponent(request.path.split("/").pop() as string))).toEqual(config.remove);
    const writesAfterFirst = github.writes.length;
    const second = runSync({ repo: "o/r", dryRun: false, gh: github.gh, config, log: quiet, pauseMs: 0 });
    expect(second.written).toBe(0);
    expect(github.writes).toHaveLength(writesAfterFirst);
  });

  it("a real run keeps a closed milestone closed and its due date", () => {
    const closed: Milestone = { number: 3, title: "Shop M2: paid checkout", description: null, state: "closed", due_on: "2026-12-15T08:00:00Z" };
    const github = fakeGithub({ milestones: [closed] });
    runSync({ repo: "o/r", dryRun: false, gh: github.gh, config: { ...config, labels: [], remove: [] }, log: quiet, pauseMs: 0 });
    const kept = github.milestones.find((milestone) => milestone.number === 3);
    expect(kept).toMatchObject({ state: "closed", due_on: "2026-12-15T08:00:00Z", description: "Sample milestone, row M2." });
    const patch = github.writes.find((request) => request.method === "PATCH");
    expect(Object.keys(patch?.fields ?? {})).toEqual(["description"]);
  });

  it("reads every page: a repo with 150 labels", () => {
    const many: Label[] = Array.from({ length: 150 }, (_, index) => ({ name: `old-${index}`, color: "ffffff", description: null }));
    const github = fakeGithub({ labels: many });
    const plan = runSync({ repo: "o/r", dryRun: true, gh: github.gh, config, log: quiet, pauseMs: 0 }).plan;
    expect(plan.leftAlone).toHaveLength(150);
    expect(github.reads.filter((request) => request.includes("/labels?"))).toHaveLength(2);
  });

  it("stops at the first failed call and says which one", () => {
    const github = fakeGithub({ labels: [{ name: "type:feature", color: "ffffff", description: null }] });
    const failing = (request: Request) => {
      if (request.method === "POST" && request.fields?.name === "type:bug") throw new Error("gh api POST repos/o/r/labels failed: HTTP 403");
      return github.gh(request);
    };
    expect(() => runSync({ repo: "o/r", dryRun: false, gh: failing, config, log: quiet, pauseMs: 0 })).toThrow(/HTTP 403/);
    expect(github.labels.map((label) => label.name)).not.toContain("type:security");
  });
});

describe("makeGh", () => {
  const stub = (answer: string) => {
    const calls: { file: string; args: string[] }[] = [];
    const exec = ((file: string, args: string[]) => {
      calls.push({ file, args });
      return answer;
    }) as unknown as typeof execFileSync;
    return { calls, gh: makeGh(exec) };
  };

  it("builds the gh api call, sends fields as text, and parses the JSON answer", () => {
    const { calls, gh } = stub('[{"name":"x"}]');
    expect(gh({ path: "repos/o/r/labels?per_page=100&page=1" })).toEqual([{ name: "x" }]);
    expect(gh({ method: "PATCH", path: "repos/o/r/labels/type%3Afeature", fields: { color: "000000", description: "a=b" } })).toEqual([{ name: "x" }]);
    expect(calls[0]).toEqual({ file: "gh", args: ["api", "-X", "GET", "repos/o/r/labels?per_page=100&page=1"] });
    expect(calls[1].args).toEqual(["api", "-X", "PATCH", "repos/o/r/labels/type%3Afeature", "-f", "color=000000", "-f", "description=a=b"]);
  });

  it("returns null for an empty answer (a DELETE)", () => {
    expect(stub("").gh({ method: "DELETE", path: "repos/o/r/labels/x" })).toBeNull();
  });

  it("names the call and the gh error text when gh fails, and says when gh is missing", () => {
    const failing = makeGh((() => {
      throw Object.assign(new Error("exit 1"), { stderr: "HTTP 404: Not Found\n" });
    }) as unknown as typeof execFileSync);
    expect(() => failing({ path: "repos/o/r/labels" })).toThrow("gh api GET repos/o/r/labels failed: HTTP 404: Not Found");
    const missing = makeGh((() => {
      throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    }) as unknown as typeof execFileSync);
    expect(() => missing({ path: "repos/o/r/labels" })).toThrow(/gh CLI is not installed/);
  });
});

describe("the other flow files agree with labels.json", () => {
  const labelNames = new Set<string>(config.labels.map((label: { name: string }) => label.name));
  const forms = ["story.yml", "epic.yml", "bug.yml", "owner-decision.yml"];

  it("release.yml: every label it names exists, and it leaves out duplicate and wontfix", () => {
    const release = parse(read(".github/release.yml")) as { changelog: { exclude: { labels: string[] }; categories: { title: string; labels: string[] }[] } };
    expect(release.changelog.exclude.labels).toEqual(["duplicate", "wontfix"]);
    const titles = release.changelog.categories.map((category) => category.title);
    expect(titles.slice(0, 6)).toEqual(["Milestones", "Security", "Features", "Fixes", "Docs and design", "Maintenance"]);
    const named = release.changelog.categories.flatMap((category) => category.labels).filter((name) => name !== "*");
    expect(named).toEqual(["type:epic", "type:security", "type:feature", "type:bug", "type:docs", "type:spec", "type:chore"]);
    for (const name of [...named, ...release.changelog.exclude.labels]) expect(labelNames.has(name), name).toBe(true);
  });

  it("the issue forms: valid structure, labels that exist, and needs:owner on the owner decision form", () => {
    for (const file of forms) {
      const form = parse(read(`.github/ISSUE_TEMPLATE/${file}`)) as {
        name: string;
        description: string;
        labels: string[];
        body: { type: string; id?: string; attributes: { label?: string; value?: string; options?: string[] }; validations?: { required?: boolean } }[];
      };
      expect(typeof form.name, file).toBe("string");
      expect(typeof form.description, file).toBe("string");
      expect(form.body.length, file).toBeGreaterThan(1);
      const ids = new Set<string>();
      for (const item of form.body) {
        expect(["markdown", "textarea", "input", "dropdown", "checkboxes"], file).toContain(item.type);
        if (item.type === "markdown") {
          expect(typeof item.attributes.value, file).toBe("string");
          continue;
        }
        expect(item.id, `${file}: id`).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(ids.has(item.id as string), `${file}: ${item.id} twice`).toBe(false);
        ids.add(item.id as string);
        expect(typeof item.attributes.label, `${file}: ${item.id} label`).toBe("string");
        if (item.type === "dropdown") {
          const options = item.attributes.options ?? [];
          expect(options.length, `${file}: ${item.id} options`).toBeGreaterThan(0);
          expect(new Set(options).size, `${file}: ${item.id} options are unique`).toBe(options.length);
        }
      }
      for (const name of form.labels) expect(labelNames.has(name), `${file}: ${name}`).toBe(true);
    }
    const labelsOf = (file: string) => (parse(read(`.github/ISSUE_TEMPLATE/${file}`)) as { labels: string[] }).labels;
    expect(labelsOf("owner-decision.yml")).toEqual(["needs:owner"]);
    expect(labelsOf("story.yml")).toEqual(["type:feature"]);
    expect(labelsOf("epic.yml")).toEqual(["type:epic"]);
    expect(labelsOf("bug.yml")).toEqual(["type:bug"]);
  });

  it("every issue form adds the new issue to the board of project.json", () => {
    const project = JSON.parse(read(".github/project.json")) as { owner: string; number: number };
    for (const file of forms) {
      const form = parse(read(`.github/ISSUE_TEMPLATE/${file}`)) as { projects?: string[] };
      expect(form.projects, file).toEqual([`${project.owner}/${project.number}`]);
    }
  });

  it("the story form has the Build block with every key that next-ready.mjs reads, each value in angle brackets", () => {
    const form = parse(read(".github/ISSUE_TEMPLATE/story.yml")) as { body: { id?: string; attributes: { label?: string; value?: string } }[] };
    const build = form.body.find((item) => item.id === "build")!;
    expect(build.attributes.label).toBe("Build");
    const lines = (build.attributes.value ?? "").trim().split("\n");
    expect(lines.map((line) => line.split(":")[0])).toEqual(["slice", "spec", "section", "testPlan", "cases", "acceptance", "risk", "base", "branch"]);
    for (const line of lines) expect(line, line).toMatch(/^[A-Za-z]+: <.+>$/);
  });

  it("the issue form fields match the delivery flow", () => {
    const fieldIds = (file: string) =>
      (parse(read(`.github/ISSUE_TEMPLATE/${file}`)) as { body: { type: string; id?: string }[] }).body.filter((item) => item.type !== "markdown").map((item) => item.id);
    expect(fieldIds("story.yml")).toEqual(["goal", "scope_in", "scope_out", "acceptance", "build"]);
    expect(fieldIds("epic.yml")).toEqual(["goal", "scope", "scope_out", "release", "done", "decisions"]);
    expect(fieldIds("bug.yml")).toEqual(["what_happened", "expected", "steps", "evidence", "source", "severity"]);
    expect(fieldIds("owner-decision.yml")).toEqual(["context", "decisions", "blocks"]);
    expect(parse(read(".github/ISSUE_TEMPLATE/config.yml"))).toEqual({ blank_issues_enabled: true });
  });

  it("the PR template has the sections of the delivery flow, in order, and the 9 gates of the gate-runner", () => {
    const template = read(".github/pull_request_template.md");
    const headings = [...template.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    expect(headings).toEqual(["Summary", "Issue", "Scope", "Risk", "Gates", "Judge verdict and findings", "Test plan cases", "Garden", "Checklist"]);
    const gates = [...read(".claude/agents/gate-runner.md").matchAll(/^\d\. `([^`]+)`/gm)].map((match) => match[1]);
    expect(gates).toHaveLength(9);
    for (const gate of gates) expect(template, gate).toContain(`\`${gate}\``);
    for (const item of ["No secrets", "npm run check:secrets", "Tests added or updated", "Docs or ADRs updated", "No em dash or en dash"]) expect(template).toContain(item);
  });

  it("delivery-flow.md names every label and every milestone, and the history file has its table", () => {
    const doc = read("docs/process/delivery-flow.md");
    for (const name of labelNames) expect(doc, name).toContain(`\`${name}\``);
    for (const milestone of config.milestones) expect(doc, milestone.title).toContain(milestone.title);
    const history = read("docs/releases/history.md");
    const versions = [...history.matchAll(/^\| (v\d+\.\d+\.\d+)/gm)].map((match) => match[1]);
    // One row per release: the table is there, and a new project starts with its sample row
    expect(versions.length).toBeGreaterThan(0);
  });

  it("no em dash and no en dash in any of the flow files (the owner's writing rule)", () => {
    const files = [
      ".github/labels.json",
      ".github/milestones.json",
      ".github/release.yml",
      ".github/pull_request_template.md",
      ".github/ISSUE_TEMPLATE/story.yml",
      ".github/ISSUE_TEMPLATE/epic.yml",
      ".github/ISSUE_TEMPLATE/bug.yml",
      ".github/ISSUE_TEMPLATE/owner-decision.yml",
      ".github/ISSUE_TEMPLATE/config.yml",
      "docs/process/delivery-flow.md",
      "docs/releases/history.md",
      ".github/project.json",
      "scripts/github/project-lib.mjs",
      "scripts/github/project-stage.mjs",
      "scripts/github/project-sync.test.ts",
      "scripts/github/next-ready.mjs",
      "scripts/github/next-ready.test.ts",
      "scripts/github/board-apply.mjs",
      "scripts/github/board-apply.test.ts",
      "scripts/github/sync-repo.mjs",
      "scripts/github/sync-repo.test.ts",
      "scripts/github/ork-build-args.test.ts",
      "scripts/github/db-tests-by-impact.mjs",
      "scripts/github/db-tests-by-impact.test.ts",
      ".claude/workflows/ork-build.js",
      ".claude/workflows/ork-verify.js",
      ".claude/workflows/ork-design.js",
      ".claude/workflows/README.md",
      ".claude/data/escapes.md",
      "scripts/github/ork-verify.test.ts",
      "scripts/github/ork-design.test.ts",
      "scripts/github/ork-flow.test.ts",
      ".claude/products/shop.md",
      ".claude/products/site.md",
      ".claude/products/billing.md",
      ".claude/agents/ork-designer.md",
      ".claude/agents/ork-engineer.md",
      ".claude/agents/ork-judge.md",
      ".claude/agents/ork-qa.md",
      ".claude/agents/ork-researcher.md",
      ".claude/agents/doc-scribe.md",
      ".claude/agents/gate-runner.md",
    ];
    // The en dash is U+2013 and the em dash is U+2014. The pattern is built from the codes, so this file holds neither.
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    for (const file of files) expect(read(file), file).not.toMatch(dashes);
  });
});
