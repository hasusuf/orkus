import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { listHash } from "./diff-paths.mjs";
import { FAIL_CHECKS, FAIL_RULE_COUNT, globMatch, isFlowWork, loadTriageFiles, parseArgs, resultLine, runRules } from "./ork-scope.mjs";

/**
 * scripts/github/ork-scope.mjs: the scope gate. Every case makes a small git repo in a temporary
 * folder, plants one diff on top of a base commit, spawns the script with node and checks the exit code and the one JSON
 * line. No user git config is read. No GitHub call is made. The cases are sync bodies that start several processes, so the
 * file sets a generous timeout (see diff-paths.test.ts).
 */

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/github/ork-scope.mjs");
const defaultRules = JSON.parse(readFileSync(path.join(root, "scripts/github/ork-scope-rules.json"), "utf8"));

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

/** Writes the files (null removes one) and commits them. */
function commit(dir: string, files: Record<string, string | null>, message = "change") {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, file);
    if (text === null) {
      rmSync(full, { force: true });
    } else {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
}

/** A temp folder outside any repo, for plan and rules files. */
function tempDir(prefix: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/**
 * A git repo with a base commit (tag base), then a second commit with the planted diff. The range is base...HEAD. The
 * base files are the ones that exist before the plant, so a delete or an edit has something to change.
 */
function plant(baseFiles: Record<string, string | null>, planted: Record<string, string | null>) {
  const dir = tempDir("ork-scope-");
  git(dir, "init", "-q", "-b", "main");
  commit(dir, { "README.md": "base\n", ...baseFiles }, "base");
  git(dir, "tag", "base");
  commit(dir, planted, "planted");
  return dir;
}

function run(dir: string, args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: "utf8", timeout: RUN_LIMIT_MS });
  if (result.status === null) throw new Error(`ork-scope did not end within ${RUN_LIMIT_MS} ms`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The one JSON line on stdout. */
function jsonLine(stdout: string) {
  const lines = stdout.split("\n").filter(Boolean);
  const first = JSON.parse(lines[0]);
  // a pass or a fail is followed by the final result line (judge R1); an error or --help has no second line
  if ("error" in first) expect(lines).toHaveLength(1);
  else {
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^ork-scope: (PASS|FAIL), /);
    expect(lines[1]).toContain(`range ${first.range}, ${FAIL_RULE_COUNT} rules checked`);
  }
  return first;
}

/** Runs base...HEAD and returns { status, out } with the parsed line. */
function scope(dir: string, extra: string[] = []) {
  const { status, stdout } = run(dir, ["base", "HEAD", ...extra]);
  return { status, out: jsonLine(stdout) };
}

function writeJson(name: string, value: unknown) {
  const file = path.join(tempDir("ork-scope-data-"), name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

// Built from parts: a literal call of the skip or only kind in this file would trip the rule on the diff that adds the file
const call = (fn: string, mod: string) => `${fn}.${mod}("a", () => {});`;

const rulesOf = (out: { failures: { rule: string }[] }) => out.failures.map((f) => f.rule);

describe("ork-scope rule count", () => {
  it("O2-3-R4-F1 the rule count of the result line is the number of checks that runRules runs", () => {
    expect(FAIL_RULE_COUNT).toBe(FAIL_CHECKS.length);
    expect(FAIL_CHECKS.length).toBeGreaterThan(0);
    for (const check of FAIL_CHECKS) expect(typeof check).toBe("function");
    expect(resultLine({ pass: true, failures: [], range: "a...HEAD", filesChecked: 2 })).toBe(`ork-scope: PASS, range a...HEAD, ${FAIL_CHECKS.length} rules checked, 2 files`);
  });

  it("O2-3-R4-F1 runRules runs every check of the array and nothing else", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "ork-scope-count-"));
    try {
      const git = (...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });
      git("init", "-q", "-b", "main");
      writeFileSync(path.join(cwd, "a.txt"), "a\n");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "a");
      writeFileSync(path.join(cwd, "b.txt"), "b\n");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "b");
      const rules = { flowLabels: [], maxFileBytes: 1e6 } as never;
      const calls: number[] = [];
      const saved = [...FAIL_CHECKS];
      FAIL_CHECKS.length = 0;
      saved.forEach((_, i) => FAIL_CHECKS.push(() => (calls.push(i), [])));
      FAIL_CHECKS.push(() => [{ rule: "extra", file: "b.txt" }]);
      try {
        const result = runRules({ base: "HEAD~1", head: "HEAD", labels: [], planFiles: null, rules, cwd });
        expect(calls).toEqual(saved.map((_, i) => i));
        expect(result.failures).toEqual([{ rule: "extra", file: "b.txt" }]);
      } finally {
        FAIL_CHECKS.length = 0;
        FAIL_CHECKS.push(...saved);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("ork-scope", () => {
  it("O2-3-AC1-1 skip-only: a .skip or .only added to a test fails, a clean test passes", () => {
    const base = { "lib/a.test.ts": 'it("a", () => {});\n', "lib/b.ts": "export const b = 1;\n" };
    for (const planted of [call("test", "skip"), call("it", "only"), call("describe", "skip"), call("test.describe", "only"), call("it", "skip").replace("(", " (")]) {
      const dir = plant(base, { "lib/a.test.ts": `it("a", () => {});\n${planted}\n` });
      const { status, out } = scope(dir);
      expect(status, planted).toBe(1);
      expect(out.pass).toBe(false);
      expect(out.failures).toEqual([{ rule: "skip-only", file: "lib/a.test.ts", detail: expect.any(String) }]);
    }
    // a new spec file and a tsx test are covered too
    const spec = plant(base, { "e2e/x.spec.tsx": call("test", "only") + "\n" });
    expect(scope(spec).status).toBe(1);

    // clean: a normal test, a word that holds skip, a skip in a file that is not a test, and a skip that was already there
    const clean = plant(
      { ...base, "lib/old.test.ts": call("it", "skip") + "\n" },
      { "lib/a.test.ts": 'it("a", () => {});\nit("skipped rows are hidden", () => {});\nconst skipped = true;\n', "lib/b.ts": `// ${"test"}.${"skip"}(\n`, "lib/old.test.ts": call("it", "skip") + '\nit("new", () => {});\n' },
    );
    const { status, out } = scope(clean);
    expect(status).toBe(0);
    expect(out).toMatchObject({ pass: true, failures: [], warnings: [] });
  });

  it("O2-3-AC1-2 deleted-test: a deleted test file that the plan did not name fails, a named one passes", () => {
    const base = { "lib/a.test.ts": 'it("a", () => {});\n', "lib/b.spec.ts": 'it("b", () => {});\n', "lib/c.ts": "export const c = 1;\n" };
    const dir = plant(base, { "lib/a.test.ts": null });
    // no plan: every deleted test file fails
    let result = scope(dir);
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([{ rule: "deleted-test", file: "lib/a.test.ts", detail: expect.any(String) }]);
    // a plan that names another file
    const other = writeJson("plan.json", { files: ["lib/b.spec.ts"] });
    result = scope(dir, ["--plan", other]);
    expect(result.status).toBe(1);
    expect(rulesOf(result.out)).toEqual(["deleted-test"]);
    // a plan that names the file, and a plan that names it by glob
    for (const entry of ["lib/a.test.ts", "lib/**"]) {
      const plan = writeJson("plan.json", { files: [entry] });
      result = scope(dir, ["--plan", plan]);
      expect(result.status, entry).toBe(0);
      expect(result.out).toMatchObject({ pass: true, failures: [], warnings: [] });
    }
    // a deleted file that is not a test passes without a plan
    const clean = plant(base, { "lib/c.ts": null });
    result = scope(clean);
    expect(result.status).toBe(0);
    expect(result.out.pass).toBe(true);
  });

  it("O2-3-AC1-3 allowlist-reason: an added allowlist line without a reason fails, full and comment lines pass", () => {
    const base = { ".secrets-allowlist": "# header\napp/old.ts pattern-rule an old reason\n" };
    const header = "# header\napp/old.ts pattern-rule an old reason\n";
    const dir = plant(base, { ".secrets-allowlist": `${header}app/new.ts pattern-rule\n` });
    let result = scope(dir);
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([{ rule: "allowlist-reason", file: ".secrets-allowlist", detail: expect.stringContaining("2 of 3") }]);
    // a path alone, and two bad lines
    const two = plant(base, { ".secrets-allowlist": `${header}app/new.ts\napp/other.ts rule-only\n` });
    result = scope(two);
    expect(result.status).toBe(1);
    expect(result.out.failures).toHaveLength(2);

    const clean = plant(base, { ".secrets-allowlist": `${header}\n# a comment line\napp/new.ts pattern-rule made up test value\n` });
    result = scope(clean);
    expect(result.status).toBe(0);
    expect(result.out).toMatchObject({ pass: true, failures: [] });
    // an old bad line that the diff does not add does not fail
    const old = plant({ ".secrets-allowlist": `${header}app/bad.ts rule\n` }, { "README.md": "changed\n" });
    expect(scope(old).status).toBe(0);
  });

  it("O2-3-AC1-4 ci-change: a CI or hook change fails unless the labels make it flow work", () => {
    const base = { ".github/workflows/ci.yml": "name: ci\n" };
    const dir = plant(base, { ".github/workflows/ci.yml": "name: ci2\n", ".githooks/pre-push": "#!/bin/sh\n" });
    // no labels, or labels that are not flow work
    for (const labels of [[], ["--labels", "type:chore"], ["--labels", "type:bug"], ["--labels", "type:feature,area:shop"]]) {
      const { status, out } = scope(dir, labels);
      expect(status, labels.join(" ")).toBe(1);
      expect(out.failures).toEqual([
        { rule: "ci-change", file: ".githooks/pre-push", detail: expect.any(String) },
        { rule: "ci-change", file: ".github/workflows/ci.yml", detail: expect.any(String) },
      ]);
    }
    // flow work: area:infra or area:testing, any type
    for (const labels of ["type:chore,area:infra", "area:testing,type:bug,priority:p1", "area:infra"]) {
      const { status, out } = scope(dir, ["--labels", labels]);
      expect(status, labels).toBe(0);
      expect(out).toMatchObject({ pass: true, failures: [] });
    }
    // no CI file in the diff: passes without labels
    const clean = plant(base, { "lib/a.ts": "export const a = 1;\n" });
    expect(scope(clean).status).toBe(0);
    // a deleted CI file counts as a change
    expect(scope(plant(base, { ".github/workflows/ci.yml": null })).status).toBe(1);
  });

  it("O2-3-AC1-5 lockfile: a lockfile change without the package.json of the same folder fails", () => {
    const base = { "package.json": '{"name":"a"}\n', "package-lock.json": "{}\n", "server-deps/package.json": '{"name":"s"}\n', "server-deps/package-lock.json": "{}\n" };
    let result = scope(plant(base, { "package-lock.json": '{"a":1}\n' }));
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([{ rule: "lockfile", file: "package-lock.json", detail: expect.stringContaining("package.json") }]);
    // the root package.json does not cover server-deps
    result = scope(plant(base, { "server-deps/package-lock.json": '{"a":1}\n', "package.json": '{"name":"b"}\n' }));
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([{ rule: "lockfile", file: "server-deps/package-lock.json", detail: expect.stringContaining("server-deps/package.json") }]);
    // pnpm lockfile
    expect(scope(plant({ ...base, "pnpm-lock.yaml": "a\n" }, { "pnpm-lock.yaml": "b\n" })).status).toBe(1);

    // clean: both files, both folders, and a package.json alone
    result = scope(plant(base, { "package-lock.json": '{"a":1}\n', "package.json": '{"name":"b"}\n', "server-deps/package-lock.json": '{"a":1}\n', "server-deps/package.json": '{"name":"t"}\n' }));
    expect(result.status).toBe(0);
    expect(result.out.failures).toEqual([]);
    expect(scope(plant(base, { "package.json": '{"name":"c"}\n' })).status).toBe(0);
  });

  it("ORK3-CM-3 conflict-markers: a left over conflict and a half resolved one fail, a Markdown underline passes, a deleted file passes", () => {
    // Built from parts: a literal marker line in this file would trip the rule on the diff that adds it
    const open = `${"<".repeat(7)} HEAD`;
    const mid = "=".repeat(7);
    const close = `${">".repeat(7)} origin/main`;
    const result = scope(plant({}, { "lib/a.ts": `a\n${open}\nx\n${mid}\ny\n${close}\nb\n`, "docs/ok.md": `Title\n${mid}\ntext\n`, "docs/lone.md": `${open}\nno close\n` }));
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([
      { rule: "conflict-markers", file: "docs/lone.md", detail: expect.stringContaining("line 1") },
      { rule: "conflict-markers", file: "lib/a.ts", detail: expect.stringContaining("line 2") },
    ]);
    // a file that the range deletes passes
    const gone = scope(plant({ "lib/old.ts": `${open}\n${mid}\n${close}\n` }, { "lib/old.ts": null }));
    expect(gone.status).toBe(0);
  });

  it("O2-3-AC1-6 file-size: an added or modified file over the limit fails, a file at the limit passes", () => {
    const limit = defaultRules.maxFileBytes as number;
    const big = "x".repeat(limit + 1);
    let result = scope(plant({}, { "data/big.txt": big }));
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([{ rule: "file-size", file: "data/big.txt", detail: expect.stringContaining(String(limit + 1)) }]);
    // a modified file that grows over the limit
    result = scope(plant({ "data/m.txt": "small\n" }, { "data/m.txt": big }));
    expect(rulesOf(result.out)).toEqual(["file-size"]);

    // exactly the limit passes, and a big file that the range deletes passes
    result = scope(plant({ "data/old.txt": big }, { "data/ok.txt": "x".repeat(limit), "data/old.txt": null }));
    expect(result.status).toBe(0);
    expect(result.out).toMatchObject({ pass: true, failures: [] });
    // a big file that the range does not touch passes
    expect(scope(plant({ "data/old.txt": big }, { "README.md": "changed\n" })).status).toBe(0);
  });

  it("O2-3-AC1-7 outside-plan: a changed file that no plan entry names is a warning, not a failure", () => {
    const dir = plant({ "lib/a.ts": "export const a = 1;\n" }, { "lib/a.ts": "export const a = 2;\n", "lib/extra.ts": "export const e = 1;\n", "docs/n.md": "n\n" });
    const plan = writeJson("plan.json", { files: ["lib/a.ts", "docs/**"] });
    let result = scope(dir, ["--plan", plan]);
    expect(result.status).toBe(0);
    expect(result.out.pass).toBe(true);
    expect(result.out.failures).toEqual([]);
    expect(result.out.warnings).toEqual([{ rule: "outside-plan", file: "lib/extra.ts" }]);
    // every file named: no warning
    const full = writeJson("plan.json", { files: ["lib/*.ts", "docs/n.md"] });
    result = scope(dir, ["--plan", full]);
    expect(result.status).toBe(0);
    expect(result.out.warnings).toEqual([]);
    // no plan: no warning at all
    result = scope(dir);
    expect(result.status).toBe(0);
    expect(result.out.warnings).toEqual([]);
    // a warning does not hide a failure
    const bad = plant({}, { "lib/x.test.ts": call("it", "only") + "\n" });
    result = scope(bad, ["--plan", writeJson("plan.json", { files: ["docs/**"] })]);
    expect(result.status).toBe(1);
    expect(result.out.warnings).toEqual([{ rule: "outside-plan", file: "lib/x.test.ts" }]);
  });

  it("O2-3-AC1-8 CLI: one JSON line, exit 0 pass, 1 fail, 2 error, 0 for --help", () => {
    const clean = plant({}, { "lib/a.ts": "export const a = 1;\n" });
    let r = run(clean, ["base", "HEAD"]);
    expect(r.status).toBe(0);
    const pass = jsonLine(r.stdout);
    expect(Object.keys(pass)).toEqual(["range", "pass", "failures", "warnings", "planCount", "planHash"]);
    expect(pass).toMatchObject({ range: "base...HEAD", pass: true, failures: [], warnings: [], planCount: null, planHash: null });

    const bad = plant({}, { "lib/a.test.ts": call("test", "skip") + "\n" });
    r = run(bad, ["base", "HEAD"]);
    expect(r.status).toBe(1);
    expect(jsonLine(r.stdout)).toMatchObject({ pass: false, failures: [{ rule: "skip-only", file: "lib/a.test.ts" }] });
    // the fix range: an ancestor base gives the same result as two dots
    const head = git(bad, "rev-parse", "HEAD");
    expect(jsonLine(run(bad, ["base", head]).stdout).failures).toHaveLength(1);

    // errors: one JSON line with error, exit 2, nothing else on stdout
    const missingFile = path.join(tempDir("ork-scope-none-"), "missing.json");
    const notJson = path.join(tempDir("ork-scope-bad-"), "bad.json");
    writeFileSync(notJson, "not json");
    const cases: string[][] = [
      [],
      ["base"],
      ["base", "HEAD", "extra"],
      ["base...HEAD"],
      ["--bad", "base", "HEAD"],
      ["base", "HEAD", "--labels"],
      ["base", "HEAD", "--plan"],
      ["-x", "HEAD"],
      ["base", "nope-ref"],
      ["nope-ref", "HEAD"],
      ["base", "HEAD", "--plan", missingFile],
      ["base", "HEAD", "--plan", notJson],
      ["base", "HEAD", "--plan", writeJson("p.json", { files: "lib" })],
      ["base", "HEAD", "--rules", missingFile],
      ["base", "HEAD", "--rules", notJson],
      ["base", "HEAD", "--rules", writeJson("r.json", { ...defaultRules, maxFileBytes: "big" })],
      ["base", "HEAD", "--rules", writeJson("r2.json", { ...defaultRules, skipOnlyPattern: "(" })],
    ];
    for (const args of cases) {
      r = run(clean, args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(jsonLine(r.stdout)).toEqual({ error: expect.any(String) });
    }
    // a folder that is not a git repo
    r = run(tempDir("ork-scope-nogit-"), ["base", "HEAD"]);
    expect(r.status).toBe(2);
    expect(jsonLine(r.stdout).error).toEqual(expect.any(String));
    // two unrelated histories have no merge base: a git error, exit 2
    const alone = tempDir("ork-scope-orphan-");
    git(alone, "init", "-q", "-b", "main");
    commit(alone, { "a.txt": "a\n" });
    git(alone, "checkout", "-q", "--orphan", "other");
    commit(alone, { "b.txt": "b\n" });
    r = run(alone, ["main", "other"]);
    expect(r.status).toBe(2);
    expect(jsonLine(r.stdout)).toEqual({ error: expect.any(String) });

    r = run(clean, ["--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Usage: node scripts/github/ork-scope.mjs");
  });

  it("O2-3-AC1-9 rules as data: --rules replaces the default file, planHash is listHash of the sorted unique plan", () => {
    // the default rules file holds every key the contract names
    expect(Object.keys(defaultRules).sort()).toEqual(["allowlistFile", "allowlistMinFields", "ciGlobs", "flowGlobs", "flowLabels", "lockfiles", "maxFileBytes", "skipOnlyPattern", "testGlobs"]);
    expect(defaultRules.flowLabels).toEqual({ all: [], any: ["area:testing", "area:infra"] });
    expect(defaultRules.maxFileBytes).toBe(1048576);

    // a rules file with other limits changes the result of the same diff
    const dir = plant({}, { "data/mid.txt": "x".repeat(2000), ".github/workflows/ci.yml": "a\n", "lib/a.test.ts": call("it", "only") + "\n" });
    const standard = scope(dir);
    expect(rulesOf(standard.out).sort()).toEqual(["ci-change", "skip-only"]);
    const strict = writeJson("rules.json", { ...defaultRules, maxFileBytes: 1000 });
    expect(rulesOf(scope(dir, ["--rules", strict]).out).sort()).toEqual(["ci-change", "file-size", "skip-only"]);
    // the rules file replaces the default whole: no CI glob, no test glob, so those rules go quiet
    const loose = writeJson("rules.json", { ...defaultRules, ciGlobs: [], testGlobs: ["**/*.nothing"] });
    const looseResult = scope(dir, ["--rules", loose]);
    expect(looseResult.status).toBe(0);
    expect(looseResult.out.failures).toEqual([]);
    // other flow labels
    const labels = writeJson("rules.json", { ...defaultRules, flowLabels: { all: ["flow"], any: [] } });
    expect(rulesOf(scope(dir, ["--rules", labels, "--labels", "flow"]).out)).toEqual(["skip-only"]);
    // other lockfile pairs
    const pairs = writeJson("rules.json", { ...defaultRules, lockfiles: { "yarn.lock": "package.json" } });
    const lockDir = plant({ "package-lock.json": "{}\n", "yarn.lock": "a\n" }, { "package-lock.json": "{1}\n", "yarn.lock": "b\n" });
    expect(scope(lockDir).out.failures).toHaveLength(1);
    expect(scope(lockDir, ["--rules", pairs]).out.failures).toEqual([{ rule: "lockfile", file: "yarn.lock", detail: expect.any(String) }]);

    // planHash and planCount cover the sorted unique plan files, null without a plan
    const files = ["lib/b.ts", "lib/a.ts", "lib/b.ts", "docs/**"];
    const withPlan = scope(dir, ["--plan", writeJson("plan.json", { files })]);
    const sorted = [...new Set(files)].sort();
    expect(withPlan.out.planCount).toBe(3);
    expect(withPlan.out.planHash).toBe(listHash(sorted));
    expect(withPlan.out.planHash).toMatch(/^[0-9a-f]{14}$/);
    expect(scope(dir, ["--plan", writeJson("plan.json", { files: [...files].reverse() })]).out.planHash).toBe(withPlan.out.planHash);
    expect(standard.out.planCount).toBeNull();
    expect(standard.out.planHash).toBeNull();
    // an empty plan is a plan: count 0, every changed file warns
    const empty = scope(plant({}, { "lib/z.ts": "z\n" }), ["--plan", writeJson("plan.json", { files: [] })]);
    expect(empty.out).toMatchObject({ planCount: 0, planHash: listHash([]), warnings: [{ rule: "outside-plan", file: "lib/z.ts" }] });
  });

  it("O2-3-AC1-9 helpers: glob semantics of ork-build, argument parsing and flow labels", () => {
    expect(globMatch("**/*.test.ts", "a.test.ts")).toBe(true);
    expect(globMatch("**/*.test.ts", "a/b/c.test.ts")).toBe(true);
    expect(globMatch("**/*.test.ts", "a/b/c.test.tsx")).toBe(false);
    expect(globMatch("lib/*.ts", "lib/a/b.ts")).toBe(false);
    expect(globMatch(".github/**", ".github/workflows/ci.yml")).toBe(true);
    expect(globMatch(".github/**", "x.github/a")).toBe(false);
    expect(globMatch("app/(x)/a.ts", "app/(x)/a.ts")).toBe(true);
    expect(globMatch("a.b", "aXb")).toBe(false);
    expect(parseArgs(["--help"])).toEqual({ help: true });
    expect(parseArgs(["a", "b", "--labels", "x, y,,z"])).toMatchObject({ base: "a", head: "b", labels: ["x", "y", "z"], plan: null, rules: null });
    expect(parseArgs(["a", "b", "--plan", "p.json", "--rules", "r.json"])).toMatchObject({ plan: "p.json", rules: "r.json" });
    expect(parseArgs(["a"])).toBeNull();
    expect(parseArgs(["a..b", "c"])).toBeNull();
    expect(parseArgs(["a", "b", "--labels", "--plan"])).toBeNull();
    expect(isFlowWork([], defaultRules.flowLabels)).toBe(false);
    expect(isFlowWork(["type:chore", "area:infra"], defaultRules.flowLabels)).toBe(true);
    expect(isFlowWork(["area:infra"], defaultRules.flowLabels)).toBe(true);
    expect(isFlowWork(["type:bug", "area:testing"], defaultRules.flowLabels)).toBe(true);
    expect(isFlowWork(["type:chore"], defaultRules.flowLabels)).toBe(false);
    expect(isFlowWork(["type:feature", "area:shop"], defaultRules.flowLabels)).toBe(false);
  });
  it("O2-3-AC1-1 skip-only: x-prefixed calls, fixme, chained modifiers and skipIf or runIf with a literal fail, an environment guard passes", () => {
    const base = { "lib/a.test.ts": 'it("a", () => {});\n' };
    const forms = [
      "x" + 'it("a", () => {});',
      "x" + 'describe("a", () => {});',
      "x" + 'test("a", () => {});',
      call("test", "fixme"),
      call("test.describe", "fixme"),
      call("describe.concurrent", "skip"),
      call("test.describe.serial", "only"),
      call("it.concurrent", "only"),
      "it.skip" + "If(true)(\"a\", () => {});",
      "it.run" + "If(false)(\"a\", () => {});",
      "test.describe.skip" + "If( true )(\"a\", () => {});",
    ];
    for (const planted of forms) {
      const dir = plant(base, { "lib/a.test.ts": `it("a", () => {});\n${planted}\n` });
      const { status, out } = scope(dir);
      expect(status, planted).toBe(1);
      expect(rulesOf(out), planted).toEqual(["skip-only"]);
    }
    // allowed: environment guards, names that only look alike, and plain chained calls
    const allowed = [
      'it.skip' + 'If(process.env.CI === "true")("a", () => {});',
      'it.run' + 'If(hasDocker)("a", () => {});',
      'describe.skip' + 'If(!process.env.DATABASE_URL)("a", () => {});',
      'test.describe.serial("a", () => {});',
      'it.concurrent("a", () => {});',
      'const exit = 1; matrix("a");',
    ];
    const clean = plant(base, { "lib/a.test.ts": `it("a", () => {});\n${allowed.join("\n")}\n` });
    const { status, out } = scope(clean);
    expect(status, JSON.stringify(out)).toBe(0);
    expect(out.pass).toBe(true);
  });

  it("O2-3-AC1-10b flow-file (judge O1): flow work is decided by area, so a flow bug passes and a feature or an unlabeled slice fails", () => {
    const dir = plant({ ".claude/workflows/ork-build.js": "a\n" }, { ".claude/workflows/ork-build.js": "b\n" });
    const passed = scope(dir, ["--labels", "type:bug,area:testing"]);
    expect(passed.status).toBe(0);
    expect(passed.out).toMatchObject({ pass: true, failures: [] });
    for (const labels of [["--labels", "type:feature,area:shop"], []]) {
      const { status, out } = scope(dir, labels);
      expect(status, labels.join(" ")).toBe(1);
      expect(rulesOf(out)).toEqual(["flow-file"]);
    }
  });
  it("O2-3-AC1-10 flow-file: a non-flow slice that edits the scope gate, its rules, a workflow, an agent or a hook fails; a flow slice passes", () => {
    const files = [
      "scripts/github/ork-scope-rules.json",
      "scripts/github/ork-scope.mjs",
      "scripts/github/diff-paths.mjs",
      "scripts/github/conflict-markers.mjs",
      ".claude/workflows/ork-build.js",
      ".claude/agents/ork-engineer.md",
      ".claude/hooks/guard.sh",
    ];
    const base = Object.fromEntries(files.map((f) => [f, "a\n"]));
    const dir = plant(base, Object.fromEntries(files.map((f) => [f, "b\n"])));
    for (const labels of [[], ["--labels", "type:chore"], ["--labels", "type:feature,area:shop"]]) {
      const { status, out } = scope(dir, labels);
      expect(status, labels.join(" ")).toBe(1);
      expect(out.failures.map((f: { file: string }) => f.file).sort()).toEqual([...files].sort());
      expect(rulesOf(out)).toEqual(files.map(() => "flow-file"));
    }
    for (const labels of ["type:chore,area:infra", "area:testing,type:bug", "type:bug,area:testing,priority:p1"]) {
      const { status, out } = scope(dir, ["--labels", labels]);
      expect(status, labels).toBe(0);
      expect(out).toMatchObject({ pass: true, failures: [] });
    }
    // the rules file cannot relax its own protection: a diff that empties flowGlobs and edits the rules file still fails
    const relaxed = plant(
      { "scripts/github/ork-scope-rules.json": "{}\n", ".claude/agents/x.md": "a\n" },
      { "scripts/github/ork-scope-rules.json": '{"flowGlobs":[]}\n', ".claude/agents/x.md": "b\n" },
    );
    const rules = writeJson("rules.json", { ...defaultRules, flowGlobs: [] });
    const result = scope(relaxed, ["--rules", rules]);
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([{ rule: "flow-file", file: "scripts/github/ork-scope-rules.json", detail: expect.any(String) }]);
    // a slice outside these folders is untouched by the rule
    expect(scope(plant({}, { "lib/a.ts": "export const a = 1;\n" })).status).toBe(0);
    // a bad flowGlobs value is a usage error
    const bad = scope(dir, ["--rules", writeJson("bad.json", { ...defaultRules, flowGlobs: "x" })]);
    expect(bad.status).toBe(2);
  });

  it("O2-3-AC1-11 fix plan: --triage and --build-plan make the plan of a fix run, a deletion named there passes, any other fails", () => {
    const base = { "lib/a.test.ts": 'it("a", () => {});\n', "lib/b.test.ts": 'it("b", () => {});\n', "lib/c.test.ts": 'it("c", () => {});\n', "lib/d.ts": "export const d = 1;\n" };
    const dir = plant(base, { "lib/a.test.ts": null, "lib/b.test.ts": null, "lib/c.test.ts": null });
    const triage = writeJson("triage.json", {
      fix: [
        { id: "F1", where: "lib/a.test.ts:10-12 (the test)", instruction: "Delete the test, it checks nothing." },
        { id: "F2", where: "lib/d.ts:3", instruction: "Remove the dead branch." },
      ],
      noChange: [{ id: "F3", where: "lib/c.test.ts:1", reason: "keep" }],
    });
    // the triage names a.test.ts only (the noChange entry names c.test.ts and does not count)
    const result = scope(dir, ["--triage", triage]);
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([
      { rule: "deleted-test", file: "lib/b.test.ts", detail: expect.any(String) },
      { rule: "deleted-test", file: "lib/c.test.ts", detail: expect.any(String) },
    ]);
    expect(result.out.planCount).toBe(2);
    // the build plan file adds its files, and a missing build plan file is no error
    const build = writeJson("scope-plan.json", { files: ["lib/b.test.ts"] });
    const withBuild = scope(dir, ["--triage", triage, "--build-plan", build]);
    expect(withBuild.out.failures).toEqual([{ rule: "deleted-test", file: "lib/c.test.ts", detail: expect.any(String) }]);
    expect(withBuild.out.planCount).toBe(3);
    const missing = scope(dir, ["--triage", triage, "--build-plan", path.join(tempDir("ork-none-"), "none.json")]);
    expect(missing.out.planCount).toBe(2);
    // with no --triage and no --plan every deletion still fails
    expect(scope(dir).out.failures).toHaveLength(3);
    // a bad triage file is an error, exit 2
    expect(scope(dir, ["--triage", writeJson("t.json", { nope: 1 })]).status).toBe(2);
    expect(scope(dir, ["--triage", path.join(tempDir("ork-none-"), "none.json")]).status).toBe(2);
    expect(loadTriageFiles(triage)).toEqual(["lib/a.test.ts", "lib/d.ts"]);
  });
  it("O2-3-AC1-12 triage glob: a token with a star is no plan entry, so a glob in an instruction cannot delete every test", () => {
    const dir = plant({ "lib/a.test.ts": 'it("a", () => {});\n', "lib/b.test.ts": 'it("b", () => {});\n' }, { "lib/a.test.ts": null, "lib/b.test.ts": null });
    const triage = writeJson("glob-triage.json", { fix: [{ id: "F1", where: "lib/*.test.ts", instruction: "Delete lib/**/*.test.ts and lib/a.test.ts, they are dead." }] });
    expect(loadTriageFiles(triage)).toEqual(["lib/a.test.ts"]);
    const result = scope(dir, ["--triage", triage]);
    expect(result.status).toBe(1);
    expect(result.out.failures).toEqual([{ rule: "deleted-test", file: "lib/b.test.ts", detail: expect.any(String) }]);
  });
});
