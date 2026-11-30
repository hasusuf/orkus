import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ledgerProblems, mergeLedger, parseArgs, parseLedger } from "./merge-milestone.mjs";

/**
 * scripts/github/merge-milestone.mjs. Every case builds a small repo with a bare origin in a temporary folder:
 * a base commit on main with a generated file stand-in (made by gen.mjs from src/ files) and a ledger tsv, a slice branch
 * and a moved main that both change them. The script runs with node and a test config (the real generators need the
 * whole app). No user git config is read. Nothing is pushed anywhere but to the temporary origin, by the fixture.
 */

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/github/merge-milestone.mjs");
const RUN_LIMIT_MS = 30_000;
vi.setConfig({ testTimeout: 4 * RUN_LIMIT_MS });

const dirs: string[] = [];
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: tmpdir(),
  NODE_ENV: "test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const HEADER = "group\tfile\tline\ttitle\n";
const row = (file: string, line: number, title = "t") => `A\t${file}\t${line}\t${title}\n`;
// Built from parts: a literal marker line here would trip the conflict-markers rule on the diff that adds this file
const MARK = "<".repeat(7);

// The stand-in of the two generators: schemas.json from src/schemas.txt, catalog.json from src/routes.txt and schemas.json.
const GEN = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const lines = (f) => readFileSync(f, "utf8").split("\\n").filter(Boolean).sort();
const out = (name) => name === "schemas"
  ? JSON.stringify({ schemas: lines("src/schemas.txt"), count: lines("src/schemas.txt").length }, null, 1) + "\\n"
  : JSON.stringify({ routes: lines("src/routes.txt"), schemaCount: JSON.parse(readFileSync("out/schemas.json", "utf8")).schemas.length, total: lines("src/routes.txt").length + lines("src/schemas.txt").length }, null, 1) + "\\n";
const [name, flag] = process.argv.slice(2);
const target = "out/" + name + ".json";
if (flag === "--check") {
  const ok = existsSync(target) && readFileSync(target, "utf8") === out(name);
  console.log(ok ? target + " is current" : target + " is stale");
  process.exit(ok ? 0 : 1);
}
writeFileSync(target, out(name));
`;

const config = (extra: Record<string, unknown> = {}) => ({
  generated: [
    { name: "schemas", files: ["out/schemas.json"], write: ["node", "gen.mjs", "schemas"], check: ["node", "gen.mjs", "schemas", "--check"] },
    { name: "catalog", files: ["out/catalog.json"], write: ["node", "gen.mjs", "catalog"], check: ["node", "gen.mjs", "catalog", "--check"] },
  ],
  ledger: { dir: "data", pattern: "^verdicts(-[a-z]+)?\\.tsv$", keyColumns: [1, 2] },
  ...extra,
});

function write(dir: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}

function regenerate(dir: string) {
  for (const name of ["schemas", "catalog"]) {
    const r = spawnSync(process.execPath, ["gen.mjs", name], { cwd: dir, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
  }
}

const append = (dir: string, file: string, text: string) => write(dir, file, readFileSync(path.join(dir, file), "utf8") + text);
const prepend = (dir: string, file: string, text: string) => write(dir, file, text + readFileSync(path.join(dir, file), "utf8"));

/**
 * A work repo on branch slice/x with a bare origin. Both main and the slice changed src/routes.txt (so catalog.json), and
 * both appended a row to data/verdicts.tsv.
 */
function fixture(options: { moveMain?: boolean; sliceRoute?: boolean; ledgerBase?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "merge-milestone-"));
  dirs.push(dir);
  const origin = path.join(dir, "origin.git");
  const work = path.join(dir, "work");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", origin);
  write(work, "gen.mjs", GEN);
  write(work, "src/schemas.txt", "s1\ns2\ns3\n");
  write(work, "src/routes.txt", "r1\nr2\nr3\n");
  write(work, "out/.keep", "");
  write(work, "data/verdicts.tsv", HEADER + (options.ledgerBase ?? row("a.spec.ts", 1)));
  write(work, "README.md", "base\n");
  regenerate(work);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", "origin", "main");

  git(work, "checkout", "-q", "-b", "slice/x");
  if (options.sliceRoute !== false) append(work, "src/routes.txt", "slice-route\n");
  append(work, "src/schemas.txt", "slice-schema\n");
  append(work, "data/verdicts.tsv", row("slice.spec.ts", 5));
  regenerate(work);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "slice work");

  if (options.moveMain !== false) {
    git(work, "checkout", "-q", "main");
    prepend(work, "src/routes.txt", "main-route\n");
    prepend(work, "src/schemas.txt", "main-schema\n");
    append(work, "data/verdicts.tsv", row("main.spec.ts", 9));
    regenerate(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main moved");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
  }
  return { dir, work, origin, configFile: writeConfig(dir, config()) };
}

function writeConfig(dir: string, value: unknown) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

function merge(work: string, args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: work, env, encoding: "utf8", timeout: RUN_LIMIT_MS });
  if (result.status === null) throw new Error(`merge-milestone did not end within ${RUN_LIMIT_MS} ms`);
  const lines = result.stdout.split("\n").filter(Boolean);
  expect(lines.length).toBeGreaterThan(0);
  return { status: result.status, out: JSON.parse(lines[lines.length - 1]), stderr: result.stderr };
}

const mergeHeadExists = (work: string) => existsSync(path.join(work, ".git", "MERGE_HEAD"));

describe("merge-milestone: the merge", () => {
  it("ORK3-MM-1 two conflicts in a generated file and in the ledger: regenerated, rows merged, checks pass, the merge is committed", () => {
    const { work, origin, configFile } = fixture();
    const originMain = git(origin, "rev-parse", "main");
    const sliceHead = git(work, "rev-parse", "HEAD");

    // the plain merge does conflict on both: the case is real
    expect(spawnSync("git", ["merge", "--no-commit", "origin/main"], { cwd: work, env }).status).toBe(1);
    git(work, "merge", "--abort");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(0);
    expect(out).toMatchObject({ merged: true, dryRun: false, upToDate: false, base: "origin/main", branch: "slice/x", otherConflicts: [], ledgerRowsAdded: 1 });
    expect(out.regenerated.sort()).toEqual(["out/catalog.json", "out/schemas.json"]);
    expect(out.ledgerFiles).toEqual(["data/verdicts.tsv"]);
    expect(out.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(out.commit).toBe(git(work, "rev-parse", "HEAD"));

    // a merge commit with both parents, a clean tree, no markers
    expect(git(work, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(git(work, "rev-parse", "HEAD^1")).toBe(sliceHead);
    expect(git(work, "status", "--porcelain")).toBe("");
    for (const file of ["out/catalog.json", "out/schemas.json", "data/verdicts.tsv"]) expect(readFileSync(path.join(work, file), "utf8")).not.toContain(MARK);

    // the generated files hold both sides, and are what the generators write
    const catalog = JSON.parse(readFileSync(path.join(work, "out/catalog.json"), "utf8"));
    expect(catalog.routes).toEqual(["main-route", "r1", "r2", "r3", "slice-route"]);
    expect(catalog.schemaCount).toBe(5);
    expect(catalog.total).toBe(10);

    // the ledger: the header once, the three rows of the base, the main and the slice, the rows of main first
    expect(readFileSync(path.join(work, "data/verdicts.tsv"), "utf8")).toBe(HEADER + row("a.spec.ts", 1) + row("main.spec.ts", 9) + row("slice.spec.ts", 5));

    // never pushes
    expect(git(origin, "rev-parse", "main")).toBe(originMain);
    expect(git(origin, "branch", "--list")).not.toContain("slice/x");
  });

  it("ORK3-MM-2 the ledger alone: a slice that adds rows to a part file next to a moved base merges with the rows of both", () => {
    const { work, configFile } = fixture({ moveMain: false });
    // main moves: a new row in the main ledger and another part file; the slice also adds a part file row
    git(work, "checkout", "-q", "main");
    append(work, "data/verdicts.tsv", row("m1.spec.ts", 2) + row("m2.spec.ts", 3));
    write(work, "data/verdicts-mcp.tsv", HEADER + row("mcp.spec.ts", 1));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main ledger");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    write(work, "data/verdicts-mcp.tsv", HEADER + row("mcp.spec.ts", 1) + row("slice-mcp.spec.ts", 2));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "slice part file");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(0);
    expect(out.otherConflicts).toEqual([]);
    expect(out.ledgerRowsAdded).toBe(2);
    expect(readFileSync(path.join(work, "data/verdicts.tsv"), "utf8")).toBe(HEADER + row("a.spec.ts", 1) + row("m1.spec.ts", 2) + row("m2.spec.ts", 3) + row("slice.spec.ts", 5));
    // slice mcp row stays, the part file header is once
    expect(readFileSync(path.join(work, "data/verdicts-mcp.tsv"), "utf8")).toContain("slice-mcp.spec.ts");
    expect(ledgerProblems(readFileSync(path.join(work, "data/verdicts-mcp.tsv"), "utf8"), [1, 2])).toEqual([]);
  });

  it("ORK3-MM-3 any other conflicted file stops the script with the list, exit 1, the merge left open", () => {
    const { work, configFile } = fixture({ moveMain: false });
    git(work, "checkout", "-q", "main");
    write(work, "README.md", "main text\n");
    append(work, "data/verdicts.tsv", row("main.spec.ts", 9));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main readme");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    write(work, "README.md", "slice text\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "slice readme");
    const before = git(work, "rev-parse", "HEAD");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(1);
    expect(out).toMatchObject({ merged: false, commit: null, otherConflicts: ["README.md"] });
    expect(mergeHeadExists(work)).toBe(true);
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    // nothing else was touched: the ledger conflict is still open too
    expect(git(work, "diff", "--name-only", "--diff-filter=U").split("\n").sort()).toEqual(["README.md", "data/verdicts.tsv"]);
  });

  it("ORK3-MM-4 a row both sides changed in different ways is a conflict, not a silent pick", () => {
    const { work, configFile } = fixture({ moveMain: false });
    git(work, "checkout", "-q", "main");
    write(work, "data/verdicts.tsv", HEADER + row("a.spec.ts", 1, "main title"));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main edits row");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    write(work, "data/verdicts.tsv", HEADER + row("a.spec.ts", 1, "slice title"));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "slice edits row");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(1);
    expect(out.otherConflicts).toEqual(["data/verdicts.tsv"]);
    expect(out.notes.join(" ")).toContain("a.spec.ts line 1");
    expect(mergeHeadExists(work)).toBe(true);
  });

  it("ORK3-MM-5 a failing --check leaves the merge open and not committed, exit 1", () => {
    const { dir, work } = fixture();
    const broken = writeConfig(dir, config({ generated: [
        { name: "schemas", files: ["out/schemas.json"], write: ["node", "gen.mjs", "schemas"], check: ["node", "gen.mjs", "schemas", "--check"] },
        { name: "never", files: ["out/catalog.json"], write: ["node", "gen.mjs", "catalog"], check: ["node", "-e", "process.exit(3)"] },
      ] }));
    const before = git(work, "rev-parse", "HEAD");
    const { status, out } = merge(work, ["main", "--config", broken]);
    expect(status).toBe(1);
    expect(out.merged).toBe(false);
    expect(out.checks.filter((c: { ok: boolean }) => !c.ok)).toHaveLength(1);
    expect(mergeHeadExists(work)).toBe(true);
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
  });

  it("ORK3-MM-6 a clean merge that leaves a generated file stale is regenerated once and the files are in the merge commit", () => {
    const { work, configFile } = fixture({ moveMain: false });
    // the slice forgot to regenerate: its out/ files are the base ones, but src/routes.txt has its route
    git(work, "checkout", "-q", "main", "--", "out");
    git(work, "commit", "-q", "-m", "slice forgot to regenerate");
    // main changes the schemas and regenerates: out/ merges with no text conflict, and catalog.json lacks the slice route
    git(work, "checkout", "-q", "main");
    prepend(work, "src/schemas.txt", "main-schema\n");
    regenerate(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main schemas");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    expect(spawnSync("git", ["merge", "--no-commit", "origin/main"], { cwd: work, env }).status).toBe(0);
    git(work, "merge", "--abort");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(0);
    expect(out.merged).toBe(true);
    expect(out.regenerated.sort()).toEqual(["out/catalog.json", "out/schemas.json"]);
    expect(out.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(JSON.parse(readFileSync(path.join(work, "out/catalog.json"), "utf8")).routes).toContain("slice-route");
    expect(git(work, "status", "--porcelain")).toBe("");
  });

  it("ORK3-MM-7 neighbouring ledger rows: one side edits a row, the other the next row, both edits are kept and no key is doubled", () => {
    const { work, configFile } = fixture({ moveMain: false, ledgerBase: row("x.spec.ts", 10) + row("x.spec.ts", 20) });
    git(work, "checkout", "-q", "main");
    write(work, "data/verdicts.tsv", HEADER + row("x.spec.ts", 10) + row("x.spec.ts", 20, "main edit"));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main edits row 20");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    write(work, "data/verdicts.tsv", HEADER + row("x.spec.ts", 10, "slice edit") + row("x.spec.ts", 20) + row("slice.spec.ts", 5));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "slice edits row 10");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(0);
    expect(readFileSync(path.join(work, "data/verdicts.tsv"), "utf8")).toBe(HEADER + row("x.spec.ts", 10, "slice edit") + row("x.spec.ts", 20, "main edit") + row("slice.spec.ts", 5));
    expect(out.ledgerFiles).toEqual(["data/verdicts.tsv"]);
    expect(out.ledgerRowsAdded).toBe(1);
  });

  it("ORK3-MM-8 a row removed on one side and changed on the other is a conflict that names the file; so is a row both sides changed", () => {
    const { work, configFile } = fixture({ moveMain: false, ledgerBase: row("x.spec.ts", 10) + row("x.spec.ts", 20) + row("x.spec.ts", 30) });
    git(work, "checkout", "-q", "main");
    write(work, "data/verdicts.tsv", HEADER + row("x.spec.ts", 10) + row("x.spec.ts", 30, "main edit"));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main removes row 20, edits row 30");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    write(work, "data/verdicts.tsv", HEADER + row("x.spec.ts", 10) + row("x.spec.ts", 20, "slice edit") + row("x.spec.ts", 30, "slice edit"));
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "slice edits rows 20 and 30");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(1);
    expect(out.merged).toBe(false);
    expect(out.otherConflicts).toEqual(["data/verdicts.tsv"]);
    expect(out.notes.join(" ")).toContain("x.spec.ts line 20");
    expect(out.notes.join(" ")).toContain("x.spec.ts line 30");
    expect(mergeHeadExists(work)).toBe(true);
  });

  it("ORK3-MM-17 M1: one generated file conflicts, the other merges cleanly but is stale: both are regenerated and both are in the commit", () => {
    const { work, configFile } = fixture({ moveMain: false, sliceRoute: false });
    // main adds a schema at the top of the source and regenerates. Source: clean. schemas.json: both add after s3, so it conflicts.
    // catalog.json: both change schemaCount and total the same way, so it merges clean to 4 and 7, and the truth is 5 and 8.
    git(work, "checkout", "-q", "main");
    prepend(work, "src/schemas.txt", "t-main\n");
    // the slice schema is named so that it sorts right after the main one in the JSON
    regenerate(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main schema");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    write(work, "src/schemas.txt", "s1\ns2\ns3\nt-slice\n");
    regenerate(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "slice schema renamed");
    expect(spawnSync("git", ["merge", "--no-commit", "origin/main"], { cwd: work, env }).status).toBe(1);
    expect(git(work, "diff", "--name-only", "--diff-filter=U")).toBe("out/schemas.json");
    git(work, "merge", "--abort");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(0);
    expect(out.merged).toBe(true);
    expect(git(work, "status", "--porcelain")).toBe("");
    // what is in the commit, not on disk
    const committed = JSON.parse(git(work, "show", "HEAD:out/catalog.json"));
    expect(committed.schemaCount).toBe(5);
    expect(committed.total).toBe(8);
    expect(JSON.parse(git(work, "show", "HEAD:out/schemas.json")).schemas).toEqual(["s1", "s2", "s3", "t-main", "t-slice"]);
  });

  it("ORK3-MM-18 a conflict in a source file next to the generated files stops with the source named, and settles nothing", () => {
    const { work, configFile } = fixture({ moveMain: false });
    git(work, "checkout", "-q", "main");
    append(work, "src/routes.txt", "main-end\n");
    regenerate(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main route at the end");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(1);
    expect(out.otherConflicts).toEqual(["src/routes.txt"]);
    expect(out.notes.join(" ")).toContain("merge-milestone.mjs main --continue");
    expect(out.regenerated).toEqual([]);
    expect(mergeHeadExists(work)).toBe(true);
    expect(git(work, "diff", "--name-only", "--diff-filter=U").split("\n")).toContain("out/catalog.json");
  });

  it("ORK3-MM-19 a stray file that a generator writes is refused: the merge is left open, the file is named", () => {
    const { dir, work } = fixture();
    const stray = writeConfig(
      dir,
      config({
        generated: [
          ...config().generated,
          { name: "stray", files: [], write: ["node", "-e", "require('fs').writeFileSync('stray.txt','x')"], check: ["node", "-e", "0"] },
        ],
      }),
    );
    const { status, out } = merge(work, ["main", "--config", stray]);
    expect(status).toBe(1);
    expect(out.merged).toBe(false);
    expect(out.unstaged).toEqual(["stray.txt"]);
    expect(out.otherConflicts).toEqual(["stray.txt"]);
    expect(mergeHeadExists(work)).toBe(true);
  });

  it("ORK3-MM-20 L1: an error after the merge started returns exit 1 with the full result and says the merge is open", () => {
    const { dir, work } = fixture();
    const failing = writeConfig(dir, config({
        generated: [
          { name: "boom", files: ["out/schemas.json"], write: ["node", "-e", "process.exit(4)"], check: ["node", "-e", "0"] },
          { name: "catalog", files: ["out/catalog.json"], write: ["node", "gen.mjs", "catalog"], check: ["node", "gen.mjs", "catalog", "--check"] },
        ],
      }));
    const { status, out } = merge(work, ["main", "--config", failing]);
    expect(status).toBe(1);
    expect(out).toMatchObject({ merged: false, branch: "slice/x" });
    expect(out.notes.join(" ")).toContain("the merge is left open");
    expect(out.notes.join(" ")).toContain("exited 4");
    expect(mergeHeadExists(work)).toBe(true);
  });

});

describe("merge-milestone: --continue", () => {
  /** MM-18: the registry stand-in src/routes.txt conflicts, the generated files and the ledger conflict too. Returns the open merge. */
  function openMerge(readme = false) {
    const f = fixture({ moveMain: false });
    const { work, configFile } = f;
    git(work, "checkout", "-q", "main");
    append(work, "src/routes.txt", "main-end\n");
    append(work, "data/verdicts.tsv", row("main.spec.ts", 9));
    if (readme) write(work, "README.md", "main text\n");
    regenerate(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main route at the end");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    if (readme) {
      write(work, "README.md", "slice text\n");
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", "slice readme");
    }
    const first = merge(work, ["main", "--config", configFile]);
    expect(first.status).toBe(1);
    return { ...f, first };
  }

  it("ORK3-MM-21 N1: the source conflict is settled by hand, then --continue merges the ledger, regenerates, checks and commits; --dry-run first changes nothing", () => {
    const { work, configFile, first } = openMerge();
    expect(first.out.otherConflicts).toEqual(["src/routes.txt"]);
    const sliceHead = git(work, "rev-parse", "HEAD");
    // the engineer settles only the named file
    write(work, "src/routes.txt", "r1\nr2\nr3\nslice-route\nmain-end\n");
    git(work, "add", "src/routes.txt");

    const dry = merge(work, ["main", "--continue", "--dry-run", "--config", configFile]);
    expect(dry.status).toBe(0);
    expect(dry.out).toMatchObject({ dryRun: true, merged: false, regenerated: expect.arrayContaining(["out/catalog.json"]), ledgerFiles: ["data/verdicts.tsv"] });
    expect(dry.out.notes.join(" ")).toContain("would merge the ledger rows");
    expect(mergeHeadExists(work)).toBe(true);
    expect(git(work, "rev-parse", "HEAD")).toBe(sliceHead);

    const { status, out } = merge(work, ["main", "--continue", "--config", configFile]);
    expect(status).toBe(0);
    expect(out).toMatchObject({ merged: true, otherConflicts: [], ledgerRowsAdded: 1 });
    expect(out.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(git(work, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(git(work, "rev-parse", "HEAD^1")).toBe(sliceHead);
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(mergeHeadExists(work)).toBe(false);
    expect(JSON.parse(git(work, "show", "HEAD:out/catalog.json")).routes).toEqual(["r1", "r2", "r3", "main-end", "slice-route"].sort());
    expect(git(work, "show", "HEAD:data/verdicts.tsv")).toBe((HEADER + row("a.spec.ts", 1) + row("main.spec.ts", 9) + row("slice.spec.ts", 5)).trimEnd());
    for (const file of ["data/verdicts.tsv", "out/catalog.json", "out/schemas.json", "src/routes.txt"]) expect(git(work, "show", `HEAD:${file}`)).not.toContain(MARK);
  });

  it("ORK3-MM-22 --continue with no merge open is refused, exit 2", () => {
    const { work, configFile } = fixture();
    const { status, out } = merge(work, ["main", "--continue", "--config", configFile]);
    expect(status).toBe(2);
    expect(out.error).toContain("no merge is open");
  });

  it("ORK3-MM-23 --continue stops while another file is still unmerged, and names it", () => {
    const { work, configFile, first } = openMerge(true);
    expect(first.out.otherConflicts).toEqual(["README.md", "src/routes.txt"]);
    // only the source file is settled
    write(work, "src/routes.txt", "r1\nr2\nr3\nslice-route\nmain-end\n");
    git(work, "add", "src/routes.txt");
    const { status, out } = merge(work, ["main", "--continue", "--config", configFile]);
    expect(status).toBe(1);
    expect(out.otherConflicts).toEqual(["README.md"]);
    expect(out.merged).toBe(false);
    expect(mergeHeadExists(work)).toBe(true);
  });

  it("ORK3-MM-24 --continue stops when a resolved file still holds a conflict marker, and when a file is only half resolved", () => {
    const { work, configFile } = openMerge();
    write(work, "src/routes.txt", `r1\nr2\nr3\n${MARK} HEAD\nslice-route\nmain-end\n`);
    git(work, "add", "src/routes.txt");
    const { status, out } = merge(work, ["main", "--continue", "--config", configFile]);
    expect(status).toBe(1);
    expect(out.otherConflicts).toEqual(["src/routes.txt"]);
    expect(out.notes.join(" ")).toContain("conflict marker at line 4");
    expect(mergeHeadExists(work)).toBe(true);
    // fixed: it goes through
    write(work, "src/routes.txt", "r1\nr2\nr3\nslice-route\nmain-end\n");
    git(work, "add", "src/routes.txt");
    expect(merge(work, ["main", "--continue", "--config", configFile]).status).toBe(0);
  });

  it("ORK3-MM-25 --continue refuses a merge that is not a merge of the head of origin/<base>", () => {
    const f = fixture({ moveMain: false });
    const { work, configFile } = f;
    git(work, "checkout", "-q", "main");
    append(work, "src/routes.txt", "main-end\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main A");
    write(work, "README.md", "later\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main B");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    // a merge of the older main commit is open by hand
    expect(spawnSync("git", ["merge", "--no-commit", "origin/main~1"], { cwd: work, env }).status).toBe(1);
    const { status, out } = merge(work, ["main", "--continue", "--no-fetch", "--config", configFile]);
    expect(status).toBe(2);
    expect(out.error).toContain("not a merge of the head of origin/main");
    expect(mergeHeadExists(work)).toBe(true);
  });

  it("ORK3-MM-26 N2: when git refuses to start the merge, the result does not say the merge is open, exit 2", () => {
    const { work, configFile } = fixture({ moveMain: false });
    // a local edit that git status hides (skip-worktree) in a file the base changes: git refuses to start the merge, the tree looks clean
    git(work, "checkout", "-q", "main");
    write(work, "README.md", "from main\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main readme");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    git(work, "update-index", "--skip-worktree", "README.md");
    write(work, "README.md", "local\n");
    expect(git(work, "status", "--porcelain")).toBe("");
    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(2);
    expect(out.error).toContain("git merge failed");
    expect(JSON.stringify(out)).not.toContain("left open");
    expect(mergeHeadExists(work)).toBe(false);
  });
  it("ORK3-MM-27 L-B: a generated file staged with markers is put back from the slice copy and made again, and --continue commits", () => {
    const { work, configFile } = openMerge();
    write(work, "src/routes.txt", "r1\nr2\nr3\nslice-route\nmain-end\n");
    write(work, "out/catalog.json", `${MARK} HEAD\n{}\n`);
    git(work, "add", "src/routes.txt", "out/catalog.json");
    const { status, out } = merge(work, ["main", "--continue", "--config", configFile]);
    expect(status).toBe(0);
    expect(out.merged).toBe(true);
    expect(out.notes.join(" ")).toContain("out/catalog.json held a conflict marker");
    expect(git(work, "show", "HEAD:out/catalog.json")).not.toContain(MARK);
    expect(JSON.parse(git(work, "show", "HEAD:out/catalog.json")).routes).toContain("main-end");
  });

  it("ORK3-MM-28 L-C: the notes for a moved base and for a ledger row conflict say to save the settled files before git merge --abort", () => {
    const { work, configFile } = openMerge();
    git(work, "merge", "--abort");
    git(work, "checkout", "-q", "main");
    append(work, "README.md", "more\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main moved again");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    expect(spawnSync("git", ["merge", "--no-commit", "origin/main~1"], { cwd: work, env }).status).toBe(1);
    const refused = merge(work, ["main", "--continue", "--no-fetch", "--config", configFile]);
    expect(refused.status).toBe(2);
    expect(refused.out.error).toContain("Save the settled source files first");
    git(work, "merge", "--abort");

    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(1);
    expect(out.notes.join(" ")).toContain("save the settled source files first");
  });

  it("ORK3-MM-29 L-A: git that exits 1 from merge with no MERGE_HEAD and no unmerged path is a refusal, exit 2, never an open merge", () => {
    const { dir, work, configFile } = fixture({ moveMain: false });
    git(work, "checkout", "-q", "main");
    append(work, "README.md", "more\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main moved");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    const realGit = spawnSync("which", ["git"], { env, encoding: "utf8" }).stdout.trim();
    const stub = path.join(dir, "stub");
    mkdirSync(stub);
    const stubFile = path.join(stub, "git");
    writeFileSync(stubFile, `#!/bin/sh\nif [ "$1" = merge ] && [ "$2" = --no-commit ]; then echo "stub refusal" >&2; exit 1; fi\nexec ${realGit} "$@"\n`);
    chmodSync(stubFile, 0o755);
    const result = spawnSync(process.execPath, [script, "main", "--no-fetch", "--config", configFile], { cwd: work, env: { ...env, PATH: `${stub}:${env.PATH}` }, encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("git merge refused");
    expect(result.stdout).not.toContain("left open");
    expect(mergeHeadExists(work)).toBe(false);
  });
});

describe("merge-milestone: refusals, dry run, up to date", () => {
  it("ORK3-MM-9 a dirty tree is refused, exit 2, nothing changes", () => {
    const { work, configFile } = fixture();
    writeFileSync(path.join(work, "scratch.txt"), "x\n");
    const before = git(work, "rev-parse", "HEAD");
    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(2);
    expect(out.error).toContain("not clean");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    expect(mergeHeadExists(work)).toBe(false);
  });

  it("ORK3-MM-10 refuses the base branch itself, a detached head, and an open merge", () => {
    const { work, configFile } = fixture();
    git(work, "checkout", "-q", "main");
    expect(merge(work, ["main", "--config", configFile]).out.error).toContain("base branch");
    git(work, "checkout", "-q", "--detach", "slice/x");
    expect(merge(work, ["main", "--config", configFile]).out.error).toContain("detached");
    git(work, "checkout", "-q", "slice/x");
    spawnSync("git", ["merge", "--no-commit", "origin/main"], { cwd: work, env });
    expect(merge(work, ["main", "--config", configFile]).out.error).toContain("already open");
    git(work, "merge", "--abort");
    expect(merge(work, ["no-such-branch", "--config", configFile]).status).toBe(2);
    // L3: a refspec, a revision or a glob is not a branch name; nothing is fetched or moved
    const before = git(work, "rev-parse", "main");
    for (const bad of ["+main:refs/heads/main", "main^", "main~1", "ma*", "main:x", "@{u}"]) {
      const result = merge(work, [bad, "--config", configFile]);
      expect(result.status, bad).toBe(2);
      expect(result.out.error, bad).toContain("not a plain branch name");
    }
    expect(git(work, "rev-parse", "main")).toBe(before);
  });

  it("ORK3-MM-11 --dry-run changes nothing and sorts the conflicted files into generated, ledger and other", () => {
    const { work, configFile } = fixture({ moveMain: false });
    git(work, "checkout", "-q", "main");
    write(work, "README.md", "main text\n");
    prepend(work, "src/schemas.txt", "main-schema\n");
    append(work, "data/verdicts.tsv", row("main.spec.ts", 9));
    regenerate(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "main moved");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "slice/x");
    write(work, "README.md", "slice text\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "slice readme");
    const before = git(work, "rev-parse", "HEAD");

    const { status, out } = merge(work, ["main", "--dry-run", "--config", configFile]);
    expect(status).toBe(1);
    expect(out).toMatchObject({ dryRun: true, merged: false, otherConflicts: ["README.md"], ledgerFiles: ["data/verdicts.tsv"], ledgerRowsAdded: null });
    expect(out.regenerated).toEqual(["out/catalog.json"]);
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    expect(mergeHeadExists(work)).toBe(false);
    expect(git(work, "status", "--porcelain")).toBe("");

    // without the readme conflict the dry run says exit 0
    git(work, "reset", "-q", "--hard", "HEAD~1");
    expect(merge(work, ["main", "--dry-run", "--config", configFile]).status).toBe(0);
  });

  it("ORK3-MM-12 a branch that has the base already is up to date: exit 0, no commit", () => {
    const { work, configFile } = fixture({ moveMain: false });
    const before = git(work, "rev-parse", "HEAD");
    const { status, out } = merge(work, ["main", "--config", configFile]);
    expect(status).toBe(0);
    expect(out).toMatchObject({ merged: true, upToDate: true, commit: before });
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("merge-milestone: units", () => {
  const keys = [1, 2];

  it("ORK3-MM-13 mergeLedger keeps the header once, makes the rows unique, and orders base rows before the slice rows", () => {
    const base = HEADER + row("a.ts", 1);
    const ours = base + row("s2.ts", 2) + row("s1.ts", 1);
    const theirs = base + row("t1.ts", 7) + row("s1.ts", 1);
    const merged = mergeLedger(base, ours, theirs, keys);
    expect(merged.conflicts).toEqual([]);
    // s1.ts is the same row on both sides: once. s2 is the only slice row.
    expect(merged.text).toBe(HEADER + row("a.ts", 1) + row("t1.ts", 7) + row("s1.ts", 1) + row("s2.ts", 2));
    expect(merged.added).toBe(1);
    expect(merged.text.split("\n").filter((l) => l === HEADER.trim())).toHaveLength(1);
  });

  it("ORK3-MM-14 mergeLedger takes a change of one side, and a deletion of one side; two different changes conflict; two different headers conflict", () => {
    const base = HEADER + row("a.ts", 1) + row("b.ts", 2) + row("c.ts", 3);
    const ours = HEADER + row("a.ts", 1, "ours") + row("b.ts", 2) + row("c.ts", 3);
    const theirs = HEADER + row("a.ts", 1) + row("c.ts", 3, "theirs");
    expect(mergeLedger(base, ours, theirs, keys).text).toBe(HEADER + row("a.ts", 1, "ours") + row("c.ts", 3, "theirs"));
    expect(mergeLedger(base, ours, HEADER + row("a.ts", 1, "other") + row("b.ts", 2) + row("c.ts", 3), keys).conflicts[0]).toContain("a.ts line 1");
    expect(mergeLedger(base, "x\ty\n" + base.split("\n").slice(1).join("\n"), "z\n" + base.split("\n").slice(1).join("\n"), keys).conflicts).toContain("the two headers differ");
    // a file both sides added: no base
    expect(mergeLedger(null, HEADER + row("a.ts", 1), HEADER + row("b.ts", 1), keys).text).toBe(HEADER + row("b.ts", 1) + row("a.ts", 1));
  });

  it("ORK3-MM-15 ledgerProblems finds a second header and a duplicate key, and passes a clean file", () => {
    expect(ledgerProblems(HEADER + row("a.ts", 1) + row("b.ts", 1), keys)).toEqual([]);
    expect(ledgerProblems(HEADER + row("a.ts", 1) + HEADER + row("b.ts", 1), keys)[0]).toContain("header line is there 2 times");
    expect(ledgerProblems(HEADER + row("a.ts", 1) + row("a.ts", 1, "again"), keys)).toEqual(["the key a.ts line 1 is there twice"]);
    expect(parseLedger(HEADER + row("a.ts", 1), keys).order).toEqual(["a.ts\t1"]);
  });

  it("ORK3-MM-16 parseArgs", () => {
    expect(parseArgs(["milestone/x"])).toMatchObject({ base: "milestone/x", dryRun: false, fetch: true });
    expect(parseArgs(["origin/main", "--dry-run", "--no-fetch"])).toMatchObject({ base: "main", dryRun: true, fetch: false });
    expect(parseArgs([])).toBeNull();
    expect(parseArgs(["a", "b"])).toBeNull();
    expect(parseArgs(["--push", "main"])).toBeNull();
    expect(parseArgs(["main", "--config"])).toBeNull();
  });
});
