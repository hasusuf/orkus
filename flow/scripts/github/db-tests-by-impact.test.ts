import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  DECLARED_READS,
  EXEMPT_CALLS,
  EXEMPT_LITERALS,
  EXEMPT_READS,
  FOUNDATION_FILES,
  FOUNDATION_PREFIXES,
  isDbTest,
  localSpecifiers,
  moduleKey,
  parseArgs,
  parseRange,
  pathCandidates,
  plainPathLinks,
  reachedFrom,
  selectDbTests,
  setupFilesOf,
  tokenize,
  unlinkedReads,
} from "./db-tests-by-impact.mjs";

/**
 * scripts/github/db-tests-by-impact.mjs: the db tests that a commit range affects. A fix run of ork-build
 * runs gate 3 on that list instead of the whole suite. The default mode is transitive: a db test that reaches a changed
 * module through any chain of imports is affected, and more than half of all db tests gives ALL. --direct keeps the
 * first rule: direct imports only, no half rule.
 *
 * Every case makes a small git repo in a temporary folder with two commits, the base files and the change, and runs the
 * script on HEAD~1..HEAD like the gate runner does. No user git config is read. The rules that both modes share run in
 * both modes. The base holds 12 db tests that nothing touches, so that a small selection stays under half.
 */

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/github/db-tests-by-impact.mjs");

/** A file name with its text. null removes the file in the change commit. */
type Files = Record<string, string | null>;

/**
 * Why this file sets its own timeouts. Every case is a sync body: it makes a git repo (several git
 * processes) and runs the script (a node process that makes git calls of its own), one to a few times. Alone a case
 * takes 0.2 to 0.7 s. Under load (a full npm test and other builds on the same machine) the same case took up to 3.8 s
 * in the measurements of, and vitest.config.ts has no testTimeout, so the 5 s default applies. A sync body that
 * ran longer than the limit fails with a test timeout, although the answer of the script was right. The limit of one
 * run() is a separate one: RUN_LIMIT_MS for the script. A case has room for a few runs at that limit, so the file
 * level timeout is 4 times RUN_LIMIT_MS. A run() that passes its own limit throws a message of its own, so that a slow
 * machine never reads as a wrong answer.
 */
const RUN_LIMIT_MS = 30_000;
// The afterAll hook removes one git repo per case (164 cases). Under load it passed the 10 s default hook limit.
vi.setConfig({ testTimeout: 4 * RUN_LIMIT_MS, hookTimeout: 4 * RUN_LIMIT_MS });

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

function write(dir: string, files: Files) {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, file);
    if (text === null) {
      rmSync(full, { force: true });
    } else {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
  }
}

/** A folder with BASE committed once, with its .git. Every case that starts from BASE copies it: fewer git processes per case. */
let template: string | undefined;
function baseTemplate() {
  if (template) return template;
  const dir = mkdtempSync(path.join(tmpdir(), "db-impact-template-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, BASE);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  template = dir;
  return dir;
}

/** A repo with two commits: the base files, then the change. The range of the change is HEAD~1..HEAD. */
function repo(base: Files, change: Files, beforeCommit?: (dir: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "db-impact-"));
  dirs.push(dir);
  if (Object.keys(BASE).every((file) => file in base)) {
    // The base holds all of BASE: copy the template, and amend its commit only with the files that differ
    cpSync(baseTemplate(), dir, { recursive: true });
    const differs = Object.fromEntries(Object.entries(base).filter(([file, text]) => BASE[file] !== text));
    if (Object.keys(differs).length > 0) {
      write(dir, differs);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "--amend", "--allow-empty", "-m", "base");
    }
  } else {
    git(dir, "init", "-q", "-b", "main");
    write(dir, base);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
  }
  write(dir, change);
  beforeCommit?.(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "change");
  return dir;
}

const RANGE = ["HEAD~1..HEAD"];

/**
 * Runs the script with exactly these arguments. A cycle that never ended, or a machine that is too slow, stops at
 * RUN_LIMIT_MS: that throws a message of its own, so that a timeout never reads as a wrong answer (a null status).
 */
function run(dir: string, args: string[], cwd = dir) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8", timeout: RUN_LIMIT_MS });
  if (result.error || result.signal) {
    const reason = result.error ? result.error.message : `signal ${result.signal}`;
    throw new Error(`db-tests-by-impact.mjs did not end within ${RUN_LIMIT_MS / 1000} s (${reason}): a slow machine or a loop. Arguments: ${args.join(" ")}`);
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, files: result.stdout.split("\n").filter(Boolean) };
}

/** The default mode (transitive), with the range of the change unless the arguments say otherwise */
const impact = (dir: string, args: string[] = RANGE, cwd = dir) => run(dir, args, cwd);
/** The same with --direct */
const direct = (dir: string, args: string[] = RANGE, cwd = dir) => run(dir, ["--direct", ...args], cwd);

const CONFIG =
  'export default { test: { include: ["**/*.db.test.ts"], globalSetup: ["./lib/test-support/db-test/global-setup.ts"], setupFiles: ["./lib/test-support/extra-setup.ts"] } };\n';
/** The config, its two setup files and a readme: a repo with no db test */
const CORE: Files = {
  "vitest.db.config.ts": CONFIG,
  "lib/test-support/db-test/global-setup.ts": "export {};\n",
  "lib/test-support/extra-setup.ts": "export {};\n",
  "README.md": "A fixture repo.\n",
};
const bare = 'import { it } from "vitest";\n';
/** 12 db tests in 12 folders that import nothing local and that no change in the cases touches */
const DECOYS: Files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`lib/decoys/d${i}/d${i}.db.test.ts`, bare]));
const BASE: Files = { ...CORE, ...DECOYS };

/** Both modes run the rules that they share. The default is transitive, --direct is the first rule. */
const MODES: [string, string[]][] = [
  ["the default mode", []],
  ["--direct", ["--direct"]],
];

describe("foundations: a change that every db test depends on gives ALL", () => {
  const foundations = [
    "lib/db/schema.ts",
    "lib/db/index.ts",
    "scripts/sql/2026-11-19-fix.sql",
    "scripts/sql/2026-11-19-fix.db.test.ts",
    "drizzle/0001_start.sql",
    "vitest.db.config.ts",
    "vitest.config.ts",
    "lib/test-support/db-test/global-setup.ts",
    "lib/test-support/db-test/helpers.ts",
    "package.json",
    "package-lock.json",
    "server-deps/package.json",
    "server-deps/package-lock.json",
  ];
  const withSelection = (change: Files) =>
    repo({ ...BASE, "lib/shop/pricing.ts": "export const p = 1;\n", "lib/shop/pricing.db.test.ts": 'import "./pricing";\n' }, { ...change, "lib/shop/pricing.ts": "export const p = 2;\n" });

  it.each(foundations)("%s", (file) => {
    // The repo also holds a db test that the same change would select, so ALL must win over the list
    const dir = withSelection({ [file]: "changed\n" });
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "ALL\n", stderr: "" });
  });

  it.each(["lib/db/schema.ts", "package.json", "lib/test-support/extra-setup.ts"])("%s gives ALL with --direct too", (file) => {
    expect(direct(withSelection({ [file]: "changed\n" }))).toMatchObject({ status: 0, stdout: "ALL\n", stderr: "" });
  });

  it("covers every foundation that the script exports", () => {
    expect([...FOUNDATION_PREFIXES, ...FOUNDATION_FILES].sort()).toEqual(
      [
        "drizzle/",
        "lib/db/",
        "lib/test-support/db-test/",
        "package-lock.json",
        "package.json",
        "scripts/sql/",
        "server-deps/package-lock.json",
        "server-deps/package.json",
        "vitest.config.ts",
        "vitest.db.config.ts",
      ].sort(),
    );
  });

  it("a setup file that the db config names is a foundation, also outside lib/test-support/db-test/", () => {
    const dir = repo(BASE, { "lib/test-support/extra-setup.ts": "export const changed = true;\n" });
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "ALL\n" });
  });

  it("a file next to a named setup file that the config does not name is not a foundation", () => {
    const dir = repo(BASE, { "lib/test-support/other-helper.ts": "export const x = 1;\n" });
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("a path that only looks like a foundation is not one", () => {
    const dir = repo(BASE, { "apps/lib/db/schema.ts": "x\n", "docs/scripts/sql/readme.md": "x\n", "packages/package.json": "{}\n", "server-deps/mcp/package.json": "{}\n" });
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });
});

describe.each(MODES)("%s: the rules that both modes share", (_mode, flags) => {
  const impactHere = (dir: string, args: string[] = RANGE, cwd = dir) => run(dir, [...flags, ...args], cwd);

  describe("a changed db test", () => {
    it("runs, and so does a new one, but not the db tests next to it", () => {
      const dir = repo(
        { ...BASE, "lib/billing/ledger.ts": "export const l = 1;\n", "lib/billing/ledger.db.test.ts": 'import "./ledger";\n', "lib/billing/sibling.db.test.ts": bare },
        { "lib/billing/ledger.db.test.ts": 'import "./ledger";\n// edited\n', "lib/billing/added.db.test.ts": bare },
      );
      expect(impactHere(dir)).toMatchObject({ status: 0, files: ["lib/billing/added.db.test.ts", "lib/billing/ledger.db.test.ts"] });
    });

    it("does not run when it is a unit test or a spec that is not a db test", () => {
      const dir = repo({ ...BASE, "lib/billing/ledger.db.test.ts": bare }, { "lib/billing/ledger.test.ts": bare, "lib/billing/ledger.spec.ts": bare });
      expect(impactHere(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
    });
  });

  describe("a db test in the same folder as a changed source file", () => {
    const base: Files = {
      ...BASE,
      "lib/shop/pricing.db.test.ts": bare,
      "lib/shop/rounds.db.test.ts": bare,
      "lib/shop/deeper/inner.db.test.ts": bare,
      "lib/billing/ledger.db.test.ts": bare,
    };

    it("runs every db test of the folder, and no db test of another or a deeper folder", () => {
      const dir = repo(base, { "lib/shop/pricing.ts": "export const p = 1;\n" });
      expect(impactHere(dir)).toMatchObject({ status: 0, files: ["lib/shop/pricing.db.test.ts", "lib/shop/rounds.db.test.ts"] });
    });

    it.each(["ts", "tsx", "mjs", "js", "cjs"])("a changed .%s source file counts", (extension) => {
      const dir = repo(base, { [`lib/shop/widget.${extension}`]: "export {};\n" });
      expect(impactHere(dir).files).toEqual(["lib/shop/pricing.db.test.ts", "lib/shop/rounds.db.test.ts"]);
    });

    it.each(["lib/shop/notes.md", "lib/shop/data.json", "lib/shop/query.sql", "lib/shop/pricing.test.ts", "lib/shop/pricing.spec.tsx"])("%s is not a source file", (file) => {
      const dir = repo(base, { [file]: "x\n" });
      expect(impactHere(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
    });

    it("a removed source file counts, because a test that still imports it must fail", () => {
      const dir = repo({ ...base, "lib/shop/old.ts": "export const o = 1;\n" }, { "lib/shop/old.ts": null });
      expect(impactHere(dir).files).toEqual(["lib/shop/pricing.db.test.ts", "lib/shop/rounds.db.test.ts"]);
    });
  });

  describe("a db test that imports a changed module", () => {
    it("matches the alias @/<path> in every way of writing the import", () => {
      const dir = repo(
        {
          ...BASE,
          "lib/shared/a.ts": "export const a = 1;\n",
          "lib/shared/b.ts": "export const b = 1;\n",
          "lib/shared/c.ts": "export const c = 1;\n",
          "lib/shared/d.ts": "export const d = 1;\n",
          "lib/shared/e.mjs": "export const e = 1;\n",
          "lib/shared/f.ts": "export const f = 1;\n",
          "lib/shared/g.ts": "export const g = 1;\n",
          "lib/shared/unchanged.ts": "export const u = 1;\n",
          "lib/other/a.ts": "export const o = 1;\n",
          "app/t1/t1.db.test.ts": 'import { a } from "@/lib/shared/a";\n',
          "app/t2/t2.db.test.ts": "import { b } from '@/lib/shared/b';\n",
          "app/t3/t3.db.test.ts": 'vi.mock("@/lib/shared/c", () => ({}));\n',
          "app/t4/t4.db.test.ts": 'const d = await import("@/lib/shared/d");\n',
          "app/t5/t5.db.test.ts": 'import { e } from "@/lib/shared/e.mjs";\n',
          "app/t6/t6.db.test.ts": 'import { f } from "@/lib/shared/f.ts";\n',
          "app/t7/t7.db.test.ts": "const g = require(`@/lib/shared/g`);\n",
          // None of these imports a changed module
          "app/d1/d1.db.test.ts": 'import { u } from "@/lib/shared/unchanged";\n',
          "app/d2/d2.db.test.ts": 'import { o } from "@/lib/other/a";\n',
          "app/d3/d3.db.test.ts": 'import _ from "lodash";\nimport { a } from "shared/a";\n',
          "app/d4/d4.db.test.ts": 'import { a } from "@/lib/shared/ab";\n',
        },
        Object.fromEntries(["a.ts", "b.ts", "c.ts", "d.ts", "e.mjs", "f.ts", "g.ts"].map((file) => [`lib/shared/${file}`, "export const changed = true;\n"])),
      );
      expect(impactHere(dir)).toMatchObject({
        status: 0,
        files: ["app/t1/t1.db.test.ts", "app/t2/t2.db.test.ts", "app/t3/t3.db.test.ts", "app/t4/t4.db.test.ts", "app/t5/t5.db.test.ts", "app/t6/t6.db.test.ts", "app/t7/t7.db.test.ts"],
      });
    });

    it("matches a path relative to the test file, and checks where it leads", () => {
      const dir = repo(
        {
          ...BASE,
          "lib/shared/helper.ts": "export const h = 1;\n",
          "app/lib/shared/helper.ts": "export const h = 2;\n",
          "app/api/v1/z/route.db.test.ts": 'import { h } from "../../../../lib/shared/helper";\n',
          "lib/other/o.db.test.ts": 'import { h } from "../shared/helper";\n',
          // Three levels up from app/api/v1/y is app/, so this one leads to app/lib/shared/helper, not to lib/shared/helper
          "app/api/v1/y/route.db.test.ts": 'import { h } from "../../../lib/shared/helper";\n',
        },
        { "lib/shared/helper.ts": "export const h = 3;\n" },
      );
      expect(impactHere(dir)).toMatchObject({ status: 0, files: ["app/api/v1/z/route.db.test.ts", "lib/other/o.db.test.ts"] });
    });

    it("a folder import reaches the index file of that folder", () => {
      const dir = repo(
        {
          ...BASE,
          "lib/auth/index.ts": "export const auth = 1;\n",
          "app/q1/q1.db.test.ts": 'vi.mock("@/lib/auth", () => ({}));\n',
          "app/q2/q2.db.test.ts": 'import { auth } from "@/lib/auth/index";\n',
          "lib/q3/q3.db.test.ts": 'import { auth } from "../auth";\n',
          "app/q4/q4.db.test.ts": 'import { authz } from "@/lib/authz";\n',
        },
        { "lib/auth/index.ts": "export const auth = 2;\n" },
      );
      expect(impactHere(dir)).toMatchObject({ status: 0, files: ["app/q1/q1.db.test.ts", "app/q2/q2.db.test.ts", "lib/q3/q3.db.test.ts"] });
    });

    it("matches a .mjs module by its written extension, and a data file by its full name", () => {
      const dir = repo(
        {
          ...BASE,
          "server-deps/mcp/audit.mjs": "export const audit = 1;\n",
          "lib/fixtures/rates.json": "{}\n",
          "lib/mcp/x.db.test.ts": 'import { audit } from "@/server-deps/mcp/audit.mjs";\n',
          "lib/mcp/y.db.test.ts": bare,
          "app/r/r.db.test.ts": 'const rates = new URL("../../lib/fixtures/rates.json", import.meta.url);\n',
        },
        { "server-deps/mcp/audit.mjs": "export const audit = 2;\n", "lib/fixtures/rates.json": '{"a":1}\n' },
      );
      expect(impactHere(dir).files).toEqual(["app/r/r.db.test.ts", "lib/mcp/x.db.test.ts"]);
    });

    it("a renamed module counts under its old and its new name", () => {
      const dir = repo(
        { ...BASE, "lib/shared/money.ts": "export const money = 1;\n", "app/a/alias.db.test.ts": 'import { money } from "@/lib/shared/money";\n', "app/b/other.db.test.ts": 'import { x } from "@/lib/shared/else";\n' },
        { "lib/shared/money.ts": null, "lib/shared/cash.ts": "export const money = 1;\n" },
      );
      expect(impactHere(dir).files).toEqual(["app/a/alias.db.test.ts"]);
    });

    it("finds the db test in the repo root, which loads server.js and a .cjs module", () => {
      const rootTest = 'const server = load("./server.js");\nconst ip = load("./lib/security/ip-address.cjs");\n';
      const base: Files = { ...BASE, "server.js": "module.exports = {};\n", "lib/security/ip-address.cjs": "module.exports = {};\n", "server-ban-sync.db.test.ts": rootTest, "lib/billing/ledger.db.test.ts": bare };
      expect(impactHere(repo(base, { "server.js": "module.exports = { a: 1 };\n" })).files).toEqual(["server-ban-sync.db.test.ts"]);
      // lib/security has no db test: only the import of the .cjs file leads to the root test
      expect(impactHere(repo(base, { "lib/security/ip-address.cjs": "module.exports = { a: 1 };\n" })).files).toEqual(["server-ban-sync.db.test.ts"]);
    });
  });

  describe("the list", () => {
    it("is sorted, and has each db test once however many rules select it", () => {
      const dir = repo(
        {
          ...BASE,
          "lib/zeta/z.ts": "export const z = 1;\n",
          "lib/zeta/z.db.test.ts": 'import { z } from "./z";\n',
          "app/api/alpha.db.test.ts": 'import { z } from "@/lib/zeta/z";\n',
          "lib/middle/m.db.test.ts": 'import { z } from "../zeta/z";\n',
        },
        // z.db.test.ts is changed, in the folder of a changed source file, and imports it: three rules
        { "lib/zeta/z.ts": "export const z = 2;\n", "lib/zeta/z.db.test.ts": 'import { z } from "./z";\n// edited\n' },
      );
      const result = impactHere(dir);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("app/api/alpha.db.test.ts\nlib/middle/m.db.test.ts\nlib/zeta/z.db.test.ts\n");
    });

    it("holds a path with brackets and parentheses as it is", () => {
      const test = "app/(site)/en/store/(member)/shop/[slug]/checkout/page.db.test.ts";
      const dir = repo({ ...BASE, [test]: bare }, { "app/(site)/en/store/(member)/shop/[slug]/checkout/page.tsx": "export default null;\n" });
      expect(impactHere(dir).files).toEqual([test]);
    });

    it("selects a db test that cannot be read: one test too many is better than one too few", () => {
      const dir = repo({ ...BASE, "lib/shared/a.ts": "export const a = 1;\n" }, { "lib/shared/a.ts": "export const a = 2;\n" }, (made) => {
        mkdirSync(path.join(made, "lib/broken"), { recursive: true });
        symlinkSync("no-such-file", path.join(made, "lib/broken/dangling.db.test.ts"));
      });
      expect(impactHere(dir).files).toEqual(["lib/broken/dangling.db.test.ts"]);
    });

    it("gives the same answer from a folder inside the repo", () => {
      const dir = repo({ ...BASE, "lib/shop/pricing.db.test.ts": bare }, { "lib/shop/pricing.ts": "export const p = 1;\n" });
      mkdirSync(path.join(dir, "lib/shop/deeper"), { recursive: true });
      expect(impactHere(dir, RANGE, path.join(dir, "lib/shop/deeper")).files).toEqual(["lib/shop/pricing.db.test.ts"]);
    });

    it("reads the range as <from>..<to>, not as the checked out commit", () => {
      const dir = repo({ ...BASE, "lib/shop/pricing.db.test.ts": bare }, { "lib/shop/pricing.ts": "export const p = 1;\n" });
      writeFileSync(path.join(dir, "docs.md"), "later\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "later");
      expect(impactHere(dir, ["HEAD~2..HEAD~1"]).files).toEqual(["lib/shop/pricing.db.test.ts"]);
      expect(impactHere(dir, ["HEAD~1..HEAD"]).stdout).toBe("NONE\n");
    });
  });

  describe("a db test that is not affected", () => {
    it("a deleted db test is left out", () => {
      const dir = repo({ ...BASE, "lib/billing/ledger.db.test.ts": bare }, { "lib/billing/ledger.db.test.ts": null });
      expect(impactHere(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
    });

    it("a deleted db test does not appear next to the tests that are selected", () => {
      const dir = repo(
        { ...BASE, "lib/billing/ledger.db.test.ts": bare, "lib/shop/pricing.db.test.ts": bare },
        { "lib/billing/ledger.db.test.ts": null, "lib/shop/pricing.db.test.ts": bare + "// edited\n" },
      );
      expect(impactHere(dir).files).toEqual(["lib/shop/pricing.db.test.ts"]);
    });

    it.each([
      ["a doc", { "README.md": "changed\n" }],
      ["a file under .claude", { ".claude/workflows/ork-build.js": "x\n" }],
      ["a source file in a folder with no db test that nothing imports", { "lib/lonely/thing.ts": "export const t = 1;\n" }],
      ["an e2e spec", { "e2e/shop/checkout.spec.ts": "x\n" }],
      ["a db test under a folder that vitest.db.config.ts excludes", { "e2e/helpers/odd.db.test.ts": bare }],
      ["nothing at all", {}],
    ] as [string, Files][])("%s gives NONE", (_name, change) => {
      const dir = repo({ ...BASE, "lib/billing/ledger.db.test.ts": bare, "lib/billing/ledger.ts": "export const l = 1;\n", "app/a/a.db.test.ts": 'import "@/lib/billing/ledger";\n' }, change);
      expect(impactHere(dir)).toMatchObject({ status: 0, stdout: "NONE\n", stderr: "" });
    });
  });
});

describe("O2-2: a build selects the db tests by impact", () => {
  // An API route is the usual change of a slice. The route file has no db test of its own name, but its folder has one.
  const routeBase: Files = {
    ...BASE,
    "app/api/v1/x/route.ts": "export const GET = 1;\n",
    // Rule 2: the folder of the changed route. A db test with another name in the same folder counts too.
    "app/api/v1/x/route.db.test.ts": 'import "./route";\n',
    "app/api/v1/x/sibling.db.test.ts": bare,
    // A deeper folder is not the folder of the route, and this test imports nothing
    "app/api/v1/x/deeper/deep.db.test.ts": bare,
    // Rule 3: a db test elsewhere that imports the route directly
    "app/api/v1/direct/direct.db.test.ts": 'import { GET } from "@/app/api/v1/x/route";\n',
    // Rule 3, transitive: the db test imports chain, chain imports wrap, wrap imports the route
    "lib/y/wrap.ts": 'import { GET } from "@/app/api/v1/x/route";\nexport const wrap = GET;\n',
    "lib/z/chain.ts": 'import { wrap } from "../y/wrap";\nexport const chain = wrap;\n',
    "app/api/v1/chained/chained.db.test.ts": 'import { chain } from "@/lib/z/chain";\n',
    // Unrelated: a db test whose chain never reaches the route
    "lib/unrelated.ts": "export const u = 1;\n",
    "app/api/v1/unrelated/unrelated.db.test.ts": 'import { u } from "@/lib/unrelated";\n',
  };
  const routeChange: Files = { "app/api/v1/x/route.ts": "export const GET = 2;\n" };

  it("O2-2-AC2 a changed route.ts selects the db tests of its folder and every db test that imports it directly or through a chain, and no other db test", () => {
    expect(impact(repo(routeBase, routeChange))).toMatchObject({
      status: 0,
      files: ["app/api/v1/chained/chained.db.test.ts", "app/api/v1/direct/direct.db.test.ts", "app/api/v1/x/route.db.test.ts", "app/api/v1/x/sibling.db.test.ts"],
    });
  });

  it("O2-2-AC2 --direct keeps the folder and the direct importers, and leaves out the chain", () => {
    expect(direct(repo(routeBase, routeChange))).toMatchObject({
      status: 0,
      files: ["app/api/v1/direct/direct.db.test.ts", "app/api/v1/x/route.db.test.ts", "app/api/v1/x/sibling.db.test.ts"],
    });
  });

  it("O2-2-AC2 a changed route.ts and its changed db test give the same list, with the db test once", () => {
    const dir = repo(routeBase, { ...routeChange, "app/api/v1/x/route.db.test.ts": 'import "./route";\n// edited\n' });
    expect(impact(dir).files).toEqual(["app/api/v1/chained/chained.db.test.ts", "app/api/v1/direct/direct.db.test.ts", "app/api/v1/x/route.db.test.ts", "app/api/v1/x/sibling.db.test.ts"]);
  });

  // A flow slice changes the workflows, the agent files, the docs and the scripts of scripts/github. No db test sits in those
  // folders and none imports them, so no db test is affected.
  const flowBase: Files = {
    ...BASE,
    ".claude/workflows/ork-build.js": "export default {};\n",
    ".claude/agents/ork-engineer.md": "agent\n",
    ".claude/products/shop.md": "context\n",
    ".claude/data/escapes.md": "ledger\n",
    "docs/process/delivery-flow.md": "flow\n",
    "scripts/github/run-db-gate.mjs": "export const gate = 1;\n",
    "scripts/github/run-db-gate.test.ts": 'import { gate } from "./run-db-gate.mjs";\n',
    // A db test in the folder above and one that imports something else: neither is touched by a change in scripts/github/
    "scripts/compare.db.test.ts": bare,
    "lib/billing/ledger.ts": "export const l = 1;\n",
    "lib/billing/ledger.db.test.ts": 'import "./ledger";\n',
  };

  it.each(MODES)("O2-2-AC3 a flow-only range gives NONE (%s)", (_mode, flags) => {
    const dir = repo(flowBase, {
      ".claude/workflows/ork-build.js": "export default { changed: true };\n",
      ".claude/agents/ork-engineer.md": "agent changed\n",
      ".claude/products/shop.md": "context changed\n",
      ".claude/data/escapes.md": "ledger changed\n",
      "docs/process/delivery-flow.md": "flow changed\n",
      "scripts/github/run-db-gate.mjs": "export const gate = 2;\n",
      "scripts/github/run-db-gate.test.ts": 'import { gate } from "./run-db-gate.mjs";\n// edited\n',
      "scripts/github/new-tool.mjs": "export {};\n",
      "scripts/github/new-tool.test.ts": bare,
    });
    expect(run(dir, [...flags, ...RANGE])).toMatchObject({ status: 0, stdout: "NONE\n", stderr: "" });
  });

  it("O2-2-AC3 a flow range that also holds one foundation file still gives ALL", () => {
    const dir = repo(flowBase, { "docs/process/delivery-flow.md": "flow changed\n", "lib/test-support/db-test/helpers.ts": "export {};\n" });
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "ALL\n" });
  });
});

describe("the default mode is transitive: a chain of imports reaches the db test", () => {
  it("a two-step chain is selected: the db test imports b, and b imports the changed a", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/chain/a.ts": "export const a = 1;\n",
        "lib/chain/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
        "lib/chain/unrelated.ts": "export const x = 1;\n",
        "app/api/two/two.db.test.ts": 'import { b } from "../../../lib/chain/b";\n',
        // The chain of this one never reaches a
        "app/api/other/other.db.test.ts": 'import { x } from "../../../lib/chain/unrelated";\n',
      },
      { "lib/chain/a.ts": "export const a = 2;\n" },
    );
    expect(impact(dir)).toMatchObject({ status: 0, files: ["app/api/two/two.db.test.ts"] });
    expect(direct(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("an alias chain is selected: @/ at every step", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/x/a.ts": "export const a = 1;\n",
        "lib/y/b.ts": 'import { a } from "@/lib/x/a";\nexport const b = a;\n',
        "lib/z/c.ts": 'import { b } from "@/lib/y/b";\nexport const c = b;\n',
        "app/api/three/three.db.test.ts": 'import { c } from "@/lib/z/c";\n',
      },
      { "lib/x/a.ts": "export const a = 2;\n" },
    );
    expect(impact(dir)).toMatchObject({ status: 0, files: ["app/api/three/three.db.test.ts"] });
    expect(direct(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("a long chain runs through .tsx, .mjs, .js and an index file, with an extension written or left out", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/m/a.ts": "export const a = 1;\n",
        "lib/m/b.tsx": 'import { a } from "./a";\nexport const B = a;\n',
        "lib/n/c.mjs": 'import { B } from "../m/b.tsx";\nexport const c = B;\n',
        "lib/n/d.js": 'const c = require("./c.mjs");\nmodule.exports = c;\n',
        "lib/p/index.ts": 'export * from "../n/d.js";\n',
        "app/four/four.db.test.ts": 'import "@/lib/p";\n',
      },
      { "lib/m/a.ts": "export const a = 2;\n" },
    );
    expect(impact(dir)).toMatchObject({ status: 0, files: ["app/four/four.db.test.ts"] });
  });

  it("a vi.mock of a module on the chain counts, because a partial mock loads the original", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/x/a.ts": "export const a = 1;\n",
        "lib/y/b.ts": 'import { a } from "@/lib/x/a";\nexport const b = a;\n',
        "app/mock/mock.db.test.ts": 'vi.mock("@/lib/y/b", async (original) => ({ ...(await original()) }));\n',
      },
      { "lib/x/a.ts": "export const a = 2;\n" },
    );
    expect(impact(dir).files).toEqual(["app/mock/mock.db.test.ts"]);
  });

  it("a cycle in the graph ends, and the tests behind it are selected", () => {
    const dir = repo(
      {
        ...BASE,
        // a imports b, b imports c, c imports a
        "lib/cyc/a.ts": 'import "./b";\nexport const a = 1;\n',
        "lib/cyc/b.ts": 'import "./c";\nexport const b = 1;\n',
        "lib/cyc/c.ts": 'import "./a";\nexport const c = 1;\n',
        // a file that imports itself
        "lib/loop/self.ts": 'import "./self";\nexport const s = 1;\n',
        "app/cyc/cyc.db.test.ts": 'import "@/lib/cyc/b";\n',
        "app/loop/loop.db.test.ts": 'import "@/lib/loop/self";\n',
        "app/safe/safe.db.test.ts": 'import "@/lib/loop/untouched";\n',
        "lib/loop/untouched.ts": "export const u = 1;\n",
      },
      // The changed files keep their imports: the cycle must still be there after the change
      { "lib/cyc/a.ts": 'import "./b";\nexport const a = 2;\n', "lib/loop/self.ts": 'import "./self";\nexport const s = 2;\n' },
    );
    // A loop that never ended would stop at the limit of run(), which throws its own message
    expect(impact(dir)).toMatchObject({ status: 0, files: ["app/cyc/cyc.db.test.ts", "app/loop/loop.db.test.ts"] });
  });

  it("a removed module still leads to the db tests behind it", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/gone/a.ts": "export const a = 1;\n",
        "lib/gone/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
        "app/gone/gone.db.test.ts": 'import { b } from "@/lib/gone/b";\n',
      },
      { "lib/gone/a.ts": null },
    );
    expect(impact(dir).files).toEqual(["app/gone/gone.db.test.ts"]);
    expect(direct(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("a data file that a module reads leads to the db tests behind the module", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/data/rates.json": "{}\n",
        "lib/data/loader.ts": 'import rates from "./rates.json";\nexport default rates;\n',
        "app/data/data.db.test.ts": 'import loader from "@/lib/data/loader";\n',
      },
      { "lib/data/rates.json": '{"a":1}\n' },
    );
    expect(impact(dir).files).toEqual(["app/data/data.db.test.ts"]);
    expect(direct(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("a test file on the chain counts like any other module", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/h/a.ts": "export const a = 1;\n",
        "lib/h/helper.test.ts": 'import { a } from "./a";\nexport const helper = a;\n',
        "app/h/h.db.test.ts": 'import { helper } from "../../lib/h/helper.test";\n',
      },
      { "lib/h/a.ts": "export const a = 2;\n" },
    );
    expect(impact(dir).files).toEqual(["app/h/h.db.test.ts"]);
  });

  it("the default holds everything that --direct selects, and more", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/x/a.ts": "export const a = 1;\n",
        "lib/y/b.ts": 'import { a } from "@/lib/x/a";\n',
        "app/direct/direct.db.test.ts": 'import { a } from "@/lib/x/a";\n',
        "app/chain/chain.db.test.ts": 'import { b } from "@/lib/y/b";\n',
        "lib/x/sibling.db.test.ts": bare,
      },
      { "lib/x/a.ts": "export const a = 2;\n" },
    );
    const directFiles = direct(dir).files;
    const defaultFiles = impact(dir).files;
    expect(directFiles).toEqual(["app/direct/direct.db.test.ts", "lib/x/sibling.db.test.ts"]);
    expect(defaultFiles).toEqual(["app/chain/chain.db.test.ts", "app/direct/direct.db.test.ts", "lib/x/sibling.db.test.ts"]);
    for (const file of directFiles) expect(defaultFiles).toContain(file);
  });

  it("a setup file that imports a changed module gives ALL, because the setup runs for every test", () => {
    const dir = repo(
      { ...BASE, "lib/test-support/extra-setup.ts": 'import "@/lib/setup-dep";\n', "lib/setup-dep.ts": 'import "./deeper";\n', "lib/deeper.ts": "export {};\n" },
      { "lib/deeper.ts": "export const changed = 1;\n" },
    );
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "ALL\n" });
    // --direct keeps the first rule, which does not follow a chain
    expect(direct(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("the vitest config that imports a changed module gives ALL too", () => {
    const dir = repo({ ...BASE, "vitest.db.config.ts": 'import "./lib/cfg";\n' + CONFIG, "lib/cfg.ts": "export {};\n" }, { "lib/cfg.ts": "export const changed = 1;\n" });
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "ALL\n" });
  });

  it("a source file that cannot be read gives ALL, because its imports are unknown", () => {
    const dir = repo({ ...BASE, "lib/shared/a.ts": "export const a = 1;\n" }, { "lib/shared/a.ts": "export const a = 2;\n" }, (made) => {
      mkdirSync(path.join(made, "lib/broken"), { recursive: true });
      symlinkSync("no-such-file", path.join(made, "lib/broken/dangling.ts"));
    });
    expect(impact(dir)).toMatchObject({ status: 0, stdout: "ALL\n" });
    expect(direct(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("no change gives NONE without reading the repo", () => {
    expect(impact(repo(BASE, {}))).toMatchObject({ status: 0, stdout: "NONE\n" });
  });
});

describe("the half rule: more than half of all db tests gives ALL in the default mode", () => {
  /** 4 db tests in 4 folders, each importing its own module m1 to m4 */
  const four: Files = {
    ...CORE,
    ...Object.fromEntries(
      [1, 2, 3, 4].flatMap((n): [string, string][] => [
        [`lib/m${n}.ts`, `export const m${n} = 1;\n`],
        [`app/t${n}/t${n}.db.test.ts`, `import "@/lib/m${n}";\n`],
      ]),
    ),
  };
  const edit = (...ns: number[]) => Object.fromEntries(ns.map((n) => [`lib/m${n}.ts`, `export const m${n} = 2;\n`]));

  it("exactly half is a list", () => {
    expect(impact(repo(four, edit(1, 2)))).toMatchObject({ status: 0, files: ["app/t1/t1.db.test.ts", "app/t2/t2.db.test.ts"] });
  });

  it("more than half is ALL", () => {
    expect(impact(repo(four, edit(1, 2, 3)))).toMatchObject({ status: 0, stdout: "ALL\n" });
    expect(impact(repo(four, edit(1, 2, 3, 4)))).toMatchObject({ status: 0, stdout: "ALL\n" });
  });

  it("--direct has no half rule: it keeps the old output", () => {
    expect(direct(repo(four, edit(1, 2, 3)))).toMatchObject({ status: 0, files: ["app/t1/t1.db.test.ts", "app/t2/t2.db.test.ts", "app/t3/t3.db.test.ts"] });
  });

  it("counts the tests that a chain reaches, and the tests of the folder rule, together", () => {
    // t1 imports m1 directly, t2 and t3 reach m1 through the module hub, and t4 imports nothing that changes
    const hub: Files = {
      ...CORE,
      "lib/m1.ts": "export const m1 = 1;\n",
      "lib/hub.ts": 'import "./m1";\n',
      "app/t1/t1.db.test.ts": 'import "@/lib/m1";\n',
      "app/t2/t2.db.test.ts": 'import "@/lib/hub";\n',
      "app/t3/t3.db.test.ts": 'import "@/lib/hub";\n',
      "app/t4/t4.db.test.ts": bare,
    };
    expect(impact(repo(hub, { "lib/m1.ts": "export const m1 = 2;\n" }))).toMatchObject({ stdout: "ALL\n" });
    expect(direct(repo(hub, { "lib/m1.ts": "export const m1 = 2;\n" }))).toMatchObject({ files: ["app/t1/t1.db.test.ts"] });
    // Only the folder rule: 3 of the 4 db tests sit in the folder of the changed source file
    const folder: Files = { ...CORE, "app/x/a.db.test.ts": bare, "app/x/b.db.test.ts": bare, "app/x/c.db.test.ts": bare, "app/y/d.db.test.ts": bare };
    expect(impact(repo(folder, { "app/x/page.tsx": "export default null;\n" }))).toMatchObject({ stdout: "ALL\n" });
    expect(direct(repo(folder, { "app/x/page.tsx": "export default null;\n" })).files).toEqual(["app/x/a.db.test.ts", "app/x/b.db.test.ts", "app/x/c.db.test.ts"]);
  });

  it("one db test that is selected is all of the db tests, so ALL; with none at all it is NONE", () => {
    const one: Files = { ...CORE, "lib/m.ts": "export const m = 1;\n", "app/t/t.db.test.ts": 'import "@/lib/m";\n' };
    expect(impact(repo(one, { "lib/m.ts": "export const m = 2;\n" }))).toMatchObject({ stdout: "ALL\n" });
    expect(impact(repo(CORE, { "lib/m.ts": "export const m = 2;\n" }))).toMatchObject({ stdout: "NONE\n" });
  });
});

describe("--direct and the arguments", () => {
  it("--direct goes before or after the range, and twice is the same as once", () => {
    const dir = repo(
      { ...BASE, "lib/chain/a.ts": "export const a = 1;\n", "lib/chain/b.ts": 'import "./a";\n', "app/t/t.db.test.ts": 'import "@/lib/chain/b";\n' },
      { "lib/chain/a.ts": "export const a = 2;\n" },
    );
    expect(impact(dir).files).toEqual(["app/t/t.db.test.ts"]);
    for (const args of [["--direct", "HEAD~1..HEAD"], ["HEAD~1..HEAD", "--direct"], ["--direct", "--direct", "HEAD~1..HEAD"]]) {
      expect(run(dir, args), args.join(" ")).toMatchObject({ status: 0, stdout: "NONE\n" });
    }
  });

  it("the flag is called --direct and nothing else: another flag is a usage error", () => {
    const dir = repo(BASE, { "README.md": "changed\n" });
    for (const args of [["--transitive", "HEAD~1..HEAD"], ["--direct"], ["--direct", "HEAD"], ["--direct=false", "HEAD~1..HEAD"]]) {
      const result = run(dir, args);
      expect(result, args.join(" ")).toMatchObject({ status: 2, stdout: "" });
      expect(result.stderr).toContain("Usage: node scripts/github/db-tests-by-impact.mjs [--direct] <from>..<to>");
    }
  });
});

describe("usage and errors: nothing on stdout, so the caller runs the full suite", () => {
  const dir = () => repo(BASE, { "README.md": "changed\n" });

  it("prints the usage and exits 2 without a range or with two", () => {
    const made = dir();
    for (const args of [[], ["HEAD~1..HEAD", "HEAD"]]) {
      const result = impact(made, args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Usage: node scripts/github/db-tests-by-impact.mjs [--direct] <from>..<to>");
    }
  });

  it.each(["HEAD", "HEAD~1..", "..HEAD", "-x..HEAD", "HEAD~1..-x", "--output=out.txt..HEAD", "a b..HEAD"])("refuses the range %j with exit 2", (range) => {
    const result = impact(dir(), [range]);
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr).toContain("Usage:");
  });

  it("--help prints the usage and exits 0", () => {
    expect(impact(dir(), ["--help"])).toMatchObject({ status: 0, stderr: "" });
    expect(impact(dir(), ["--help"]).stdout).toContain("Usage: node scripts/github/db-tests-by-impact.mjs [--direct]");
  });

  it("exits 1 with one error line when git does not know a revision, in both modes", () => {
    for (const result of [impact(dir(), ["no-such-revision..HEAD"]), direct(dir(), ["no-such-revision..HEAD"])]) {
      expect(result).toMatchObject({ status: 1, stdout: "" });
      expect(result.stderr).toMatch(/^Error: /);
      expect(result.stderr.trim().split("\n")).toHaveLength(1);
    }
  });

  it("exits 1 outside a git repository", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "db-impact-none-"));
    dirs.push(outside);
    expect(impact(outside, ["HEAD~1..HEAD"])).toMatchObject({ status: 1, stdout: "" });
  });
});

describe("the helpers", () => {
  it("parseRange accepts <from>..<to> and <from>...<to> with plain revisions", () => {
    for (const range of ["a..b", "HEAD~3..HEAD", "origin/milestone/shop-m2..slice/12-x", "9c5f2d2..HEAD", "a...b"]) expect(parseRange(range), range).toBe(range);
    for (const range of ["a", "a..", "..b", "-x..b", "a..-b", "", "a b..c", "a..b c"]) expect(parseRange(range), range).toBeNull();
    expect(parseRange(undefined as unknown as string)).toBeNull();
  });

  it("parseArgs reads the range and --direct in either order, and refuses anything else", () => {
    expect(parseArgs(["a..b"])).toEqual({ range: "a..b", direct: false });
    expect(parseArgs(["--direct", "a..b"])).toEqual({ range: "a..b", direct: true });
    expect(parseArgs(["a..b", "--direct"])).toEqual({ range: "a..b", direct: true });
    expect(parseArgs(["--help"])).toEqual({ help: true });
    expect(parseArgs(["-h"])).toEqual({ help: true });
    for (const argv of [[], ["--direct"], ["a..b", "c..d"], ["--wat", "a..b"], ["--direct", "a"], ["--help", "a..b"]]) expect(parseArgs(argv), argv.join(" ")).toBeNull();
  });

  it("reachedFrom walks the index backwards, visits a file once, and ends on a cycle", () => {
    // key -> the files that import it. b.ts imports a, c.ts imports b, a.ts imports c: a cycle. d.ts imports c.
    const importers = new Map([
      ["a", new Set(["b.ts"])],
      ["b", new Set(["c.ts"])],
      ["c", new Set(["a.ts", "d.ts"])],
    ]);
    expect([...reachedFrom(new Set(["a"]), importers)].sort()).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
    expect([...reachedFrom(new Set(["c"]), importers)].sort()).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
    expect([...reachedFrom(new Set(["d"]), importers)]).toEqual([]);
    expect([...reachedFrom(new Set(), importers)]).toEqual([]);
    // A file that imports itself
    expect([...reachedFrom(new Set(["s"]), new Map([["s", new Set(["s.ts"])]]))]).toEqual(["s.ts"]);
  });

  it("setupFilesOf reads globalSetup and setupFiles in every way of writing them", () => {
    const text = `export default { test: { globalSetup: ['./a.ts', "./b/c.ts"], setupFiles: "./d.ts", other: ["./not-a-setup.ts"] } }`;
    expect([...setupFilesOf(text)].sort()).toEqual(["a.ts", "b/c.ts", "d.ts"]);
    expect(setupFilesOf("export default {}").size).toBe(0);
    expect([...setupFilesOf('{ setupFiles: ["../outside.ts", "/abs.ts", "./in.ts"] }')]).toEqual(["in.ts"]);
  });

  it("moduleKey drops a source extension and a trailing /index, and nothing else", () => {
    expect(moduleKey("lib/a/b.ts")).toBe("lib/a/b");
    expect(moduleKey("lib/a/b.server.tsx")).toBe("lib/a/b.server");
    expect(moduleKey("server-deps/mcp/x.mjs")).toBe("server-deps/mcp/x");
    expect(moduleKey("lib/security/ip-address.cjs")).toBe("lib/security/ip-address");
    expect(moduleKey("lib/auth/index.ts")).toBe("lib/auth");
    expect(moduleKey("lib/rates.json")).toBe("lib/rates.json");
    expect(moduleKey("lib/reindex.ts")).toBe("lib/reindex");
  });

  it("localSpecifiers finds the strings that start with @/, ./ or ../ and no others", () => {
    const text = [
      'import a from "@/lib/a";',
      "import b from './b';",
      "vi.mock(`../c`);",
      'const d = await import("../../d");',
      'const here = ".";',
      'const bare = "lodash";',
      'const url = "https://example.com/x";',
      'const dotfile = ".env";',
    ].join("\n");
    expect([...localSpecifiers(text)].sort()).toEqual([".", "../../d", "../c", "./b", "@/lib/a"]);
  });
});

/** The tracked paths of a repo, as the script reads them */
const trackedOf = (cwd: string) => git(cwd, "ls-files", "-z").split("\0").filter(Boolean);

describe("372: a db test is linked to the repo files that it reads by a plain path", () => {
  // Each shape has its own db test, in its own folder. The files that the tests read are in the base.
  const reads: Files = {
    ...BASE,
    // A sql file under scripts/ that is not a foundation (scripts/sql/ is one), read from the repo root
    "scripts/views.sql": "select 1;\n",
    "lib/p1/root-literal.db.test.ts":
      'import { readFileSync } from "node:fs";\nimport path from "node:path";\nconst sql = readFileSync(path.join(process.cwd(), "scripts/views.sql"), "utf8");\n',
    // A fixture from the folder of the test
    "lib/p2/fixtures/x.html": "<p>x</p>\n",
    "lib/p2/folder-literal.db.test.ts": 'import { readFileSync } from "node:fs";\nconst html = readFileSync(path.join(__dirname, "fixtures/x.html"), "utf8");\n',
    // A file by consecutive arguments of a join call
    "e2e/helpers/shop/support.ts": "export const s = 1;\n",
    "lib/p3/join.db.test.ts": 'import { readFileSync } from "node:fs";\nconst t = readFileSync(join(root, "e2e", "helpers", "shop", "support.ts"), "utf8");\n',
    // A folder: every file under it
    "app/api/v1/q/[id]/draft/route.ts": "export const d = 1;\n",
    "lib/p4/folder.db.test.ts": 'import { readdirSync } from "node:fs";\nconst files = readdirSync(path.join(process.cwd(), "app/api/v1/q/[id]"), { recursive: true });\n',
    // A spawned source file: the test links to it, and it imports a helper
    "lib/p5/job.mjs": 'import { help } from "../helper.mjs";\nexport const job = help;\n',
    "lib/helper.mjs": "export const help = 1;\n",
    "lib/p5/spawn.db.test.ts": 'import { spawnSync } from "node:child_process";\nconst JOB = path.join(__dirname, "job.mjs");\nspawnSync(process.execPath, [JOB]);\n',
    // A template literal links its static folder prefix
    "app/gen/one/data.json": "{}\n",
    "lib/p6/template.db.test.ts": 'import { readFileSync } from "node:fs";\nconst f = (name: string) => readFileSync(`app/gen/${name}/data.json`, "utf8");\n',
    // Not linked: a bare top folder in a list, a word that is a folder name, a path in a comment
    "lib/q1/top.db.test.ts": 'const dirs = ["app", "lib", "scripts"];\n',
    "lib/q2/comment.db.test.ts": "// it's the file \"scripts/views.sql\" and it's read elsewhere 'x'\nconst a = 1;\n",
    // A db test that names nothing
    "lib/q3/none.db.test.ts": bare,
  };
  const shapes: [string, Files, string][] = [
    ["a root literal", { "scripts/views.sql": "select 2;\n" }, "lib/p1/root-literal.db.test.ts"],
    ["a literal from the test folder", { "lib/p2/fixtures/x.html": "<p>y</p>\n" }, "lib/p2/folder-literal.db.test.ts"],
    ["consecutive join arguments", { "e2e/helpers/shop/support.ts": "export const s = 2;\n" }, "lib/p3/join.db.test.ts"],
    ["a folder literal", { "app/api/v1/q/[id]/draft/route.ts": "export const d = 2;\n" }, "lib/p4/folder.db.test.ts"],
    ["a spawned source file", { "lib/p5/job.mjs": 'import { help } from "../helper.mjs";\nexport const job = 2;\n' }, "lib/p5/spawn.db.test.ts"],
    ["the static folder prefix of a template literal", { "app/gen/one/data.json": '{"a":1}\n' }, "lib/p6/template.db.test.ts"],
  ];

  it.each(MODES.flatMap(([mode, flags]) => shapes.map(([shape, change, test]) => [mode, shape, flags, change, test] as const)))(
    "372-AC1 synthetic: (%s) a change to the file that a db test reads by %s selects it",
    (_mode, _shape, flags, change, test) => {
      const dir = repo(reads, change);
      expect(run(dir, [...flags, ...RANGE])).toMatchObject({ status: 0, stdout: `${test}\n` });
    },
  );

  it("372-AC1 synthetic: a sql file under scripts/ that is no foundation selects its reader, and not ALL", () => {
    const dir = repo(reads, { "scripts/views.sql": "select 3;\n" });
    for (const flags of [[], ["--direct"]]) expect(run(dir, [...flags, ...RANGE]).stdout, flags.join(" ")).not.toBe("ALL\n");
  });

  it("372-AC1 synthetic: a removed file selects the db test that reads it, in both modes", () => {
    const dir = repo(reads, { "scripts/views.sql": null });
    expect(impact(dir).files).toEqual(["lib/p1/root-literal.db.test.ts"]);
    expect(direct(dir).files).toEqual(["lib/p1/root-literal.db.test.ts"]);
  });

  it("372-AC1 synthetic: a change to a file that the spawned source file imports selects the db test in the default mode only", () => {
    const dir = repo(reads, { "lib/helper.mjs": "export const help = 2;\n" });
    expect(impact(dir).files).toEqual(["lib/p5/spawn.db.test.ts"]);
    expect(direct(dir)).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("372-AC1 synthetic: a declared read selects its db test, in both modes (the declared map)", () => {
    const test = "lib/guards/source-guard.db.test.ts";
    expect(DECLARED_READS[test as keyof typeof DECLARED_READS].reads).toEqual(expect.arrayContaining(["app", "lib", "components"]));
    const base: Files = { ...BASE, [test]: bare, "lib/walk/a.ts": "export const a = 1;\n", "components/c/b.tsx": "export const b = 1;\n" };
    for (const change of ["lib/walk/a.ts", "components/c/b.tsx"]) {
      const dir = repo(base, { [change]: "export const changed = 1;\n" });
      expect(impact(dir).files, change).toEqual([test]);
      expect(direct(dir).files, change).toEqual([test]);
    }
  });

  it("372-AC1 synthetic: a bare top folder in a list, a word and a comment link nothing", () => {
    const dir = repo(reads, { "lib/q1/other.ts": "export const o = 1;\n", "app/x/y.ts": "export const y = 1;\n", "docs/readme.md": "x\n" });
    for (const flags of [[], ["--direct"]]) {
      const answer = run(dir, [...flags, ...RANGE]);
      expect(answer.files, flags.join(" ")).not.toContain("lib/q2/comment.db.test.ts");
      // lib/q1/other.ts is in the folder of lib/q1/top.db.test.ts (rule 2); app/x/y.ts reaches no db test, although "app" is named
      expect(answer.files, flags.join(" ")).toEqual(["lib/q1/top.db.test.ts"]);
    }
  });

  it("372-AC1 synthetic: plainPathLinks lists the targets of each db test", () => {
    const dir = repo(reads, {});
    const links = plainPathLinks(dir, trackedOf(dir));
    expect([...(links.get("lib/p1/root-literal.db.test.ts") ?? [])]).toEqual(["scripts/views.sql"]);
    expect([...(links.get("lib/p4/folder.db.test.ts") ?? [])]).toEqual(["app/api/v1/q/[id]/draft/route.ts"]);
    expect(links.has("lib/q1/top.db.test.ts")).toBe(false);
    expect(links.has("lib/q2/comment.db.test.ts")).toBe(false);
    expect(links.has("lib/q3/none.db.test.ts")).toBe(false);
  });

  it("372-AC2 synthetic: the guard reports a db test that reads a file the script does not link, and a path literal that names no tracked file", () => {
    const dir = repo(
      {
        ...BASE,
        "scripts/views.sql": "select 1;\n",
        "lib/g1/linked.db.test.ts": 'const sql = readFileSync(path.join(process.cwd(), "scripts/views.sql"));\n',
        // A read with a path that is built at run time: no link
        "lib/g2/runtime.db.test.ts": 'const text = readFileSync(somePath, "utf8");\n',
        // A spawn with a variable
        "lib/g3/spawned.db.test.ts": "execFileSync(tool, [file]);\n",
        // A path literal that no tracked file or folder has, and one that is only a tail of a file that the test does not link
        "lib/g4/typo.db.test.ts": 'const missing = "scripts/views-typo.sql";\nconst tail = "views.sql";\nconst word = "lib/g4/typo.db.test.ts";\n',
        // Not path-like: a sentence, a url, an email, a flag, an import
        "lib/g5/quiet.db.test.ts": 'const a = ["see scripts/gone.sql", "https://x.test/a.html", "a@b.md", "--file=a.html", "./gone.ts"];\n// "scripts/gone.sql"\n',
        // A declared read does not need a link of its own
        "lib/guards/source-guard.db.test.ts": "readdirSync(dir);\n",
        "app/api/v1/vm/gone/x.ts": "export const x = 1;\n",
      },
      {},
    );
    const rows = unlinkedReads(dir, trackedOf(dir));
    expect(rows.map((row: { test: string; problem: string }) => `${row.test}: ${row.problem}`).sort()).toEqual([
      "lib/g2/runtime.db.test.ts: calls readFileSync( with no tracked file or folder named by a plain path in its arguments",
      "lib/g3/spawned.db.test.ts: calls execFileSync( with no tracked file or folder named by a plain path in its arguments",
      'lib/g4/typo.db.test.ts: the path-like string "scripts/views-typo.sql" names no tracked file or folder',
      // a tail of a tracked path counts only when that file is linked to the test, and g4 links none
      'lib/g4/typo.db.test.ts: the path-like string "views.sql" names no tracked file or folder',
    ]);
  });

  it("372-AC2 synthetic: a tail names a file only when that file is linked to the test", () => {
    const dir = repo(
      {
        ...BASE,
        "scripts/views.sql": "select 1;\n",
        "scripts/x.sql": "select 2;\n",
        // one link, and a read of x.sql through a folder variable: scripts/x.sql is not linked
        "lib/h1/tail.db.test.ts": 'const a = readFileSync(path.join(process.cwd(), "scripts/views.sql"));\nconst b = readFileSync(path.join(DIR, "x.sql"));\n',
        // the tail is linked by another literal of the same test
        "lib/h2/linked.db.test.ts": 'const a = readFileSync(path.join(process.cwd(), "scripts/x.sql"));\nconst b = "x.sql";\n',
      },
      {},
    );
    const rows = unlinkedReads(dir, trackedOf(dir)).map((row: { test: string; problem: string }) => `${row.test}: ${row.problem}`);
    expect(rows).toContain('lib/h1/tail.db.test.ts: the path-like string "x.sql" names no tracked file or folder');
    expect(rows.filter((row: string) => row.startsWith("lib/h2/"))).toEqual([]);
  });

  it("372-AC2 synthetic: a linked test with one extra unlinked read is reported, an exempt call is not", () => {
    const dir = repo(
      {
        ...BASE,
        "scripts/views.sql": "select 1;\n",
        "lib/i1/extra.db.test.ts": 'const a = readFileSync(path.join(process.cwd(), "scripts/views.sql"));\nconst b = readFileSync(runtimePath);\nconst c = readdirSync("fixtures");\n',
        "lib/i2/exempt.db.test.ts": 'const a = readFileSync(path.join(process.cwd(), "scripts/views.sql"));\nconst b = readFileSync(runtimePath);\n',
        // a constant that holds the path counts
        "lib/i3/const.db.test.ts": 'const FILE = path.join(process.cwd(), "scripts/views.sql");\nconst a = readFileSync(FILE);\n',
      },
      {},
    );
    const rows = unlinkedReads(dir, trackedOf(dir), [["lib/i2/exempt.db.test.ts", "readFileSync", "runtimePath", "a path made at run time"]]).map(
      (row: { test: string; problem: string }) => `${row.test}: ${row.problem}`,
    );
    expect(rows.filter((row: string) => row.startsWith("lib/i1/")).length).toBe(2);
    expect(rows.filter((row: string) => row.startsWith("lib/i2/") || row.startsWith("lib/i3/"))).toEqual([]);
  });

  it("372-AC2 synthetic: exec, execSync, fork, open and openSync count as read or spawn calls", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/j1/api.db.test.ts":
          'import { exec, execSync, fork } from "node:child_process";\nimport { open, openSync } from "node:fs";\nexec(a);\nexecSync(b);\nfork(c);\nopen(d);\nopenSync(e);\n',
        // a regular expression exec, a local function open and a method are not file APIs
        "lib/j2/quiet.db.test.ts": "const m = /a/.exec(text);\nasync function open(x) { return x; }\nawait open(slug);\nclient.exec(q);\n",
        "lib/j3/member.db.test.ts": "fs.openSync(f);\n",
      },
      {},
    );
    const rows = unlinkedReads(dir, trackedOf(dir)).map((row: { test: string; problem: string }) => `${row.test}: ${row.problem}`);
    for (const api of ["exec", "execSync", "fork", "open", "openSync"]) {
      expect(rows, api).toContain(`lib/j1/api.db.test.ts: calls ${api}( with no tracked file or folder named by a plain path in its arguments`);
    }
    expect(rows.filter((row: string) => row.startsWith("lib/j2/"))).toEqual([]);
    expect(rows.filter((row: string) => row.startsWith("lib/j3/")).length).toBe(1);
  });

  it("372-AC2 synthetic: an exempt call is exempt alone, a second unlinked call of the same API in the test is reported", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/k1/exempt.db.test.ts": 'const a = spawnSync("psql", ["--version"]);\nconst b = spawnSync(tool, [other]);\n',
        "lib/k2/exempt.db.test.ts": 'const a = spawnSync("psql", ["--version"]);\n',
      },
      {},
    );
    const exempt = [
      ["lib/k1/exempt.db.test.ts", "spawnSync", "--version", "the psql probe"],
      ["lib/k2/exempt.db.test.ts", "spawnSync", "--version", "the psql probe"],
    ];
    const rows = unlinkedReads(dir, trackedOf(dir), exempt).map((row: { test: string; problem: string }) => `${row.test}: ${row.problem}`);
    expect(rows).toEqual(["lib/k1/exempt.db.test.ts: calls spawnSync( with no tracked file or folder named by a plain path in its arguments"]);
  });

  it("372-AC2 synthetic: open, exec and fork are seen in aliased, fs.promises, child_process member and require forms", () => {
    const dir = repo(
      {
        ...BASE,
        "lib/l1/alias.db.test.ts": 'import { exec as run } from "node:child_process";\nrun(a);\n',
        "lib/l2/promises.db.test.ts": 'import fs from "node:fs";\nawait fs.promises.open(a);\n',
        "lib/l3/member.db.test.ts": 'import child_process from "node:child_process";\nchild_process.exec(a);\n',
        "lib/l4/require.db.test.ts": 'require("child_process").exec(a);\nconst f = require("node:child_process").fork(b);\n',
        "lib/l7/promises-name.db.test.ts": 'import { promises } from "fs";\nawait promises.open(a);\n',
        "lib/l5/destructure.db.test.ts": 'const { fork: start } = require("child_process");\nstart(a);\n',
        // a regular expression, a method of another object and a local function of the same name stay quiet
        "lib/l6/quiet.db.test.ts": "const m = /a/.exec(t);\nclient.exec(q);\nobj.fs.open(x);\nasync function run(x) { return x; }\nrun(a);\n",
      },
      {},
    );
    const rows = unlinkedReads(dir, trackedOf(dir)).map((row: { test: string; problem: string }) => `${row.test}: ${row.problem}`);
    expect(rows).toContain("lib/l1/alias.db.test.ts: calls run( with no tracked file or folder named by a plain path in its arguments");
    expect(rows).toContain("lib/l2/promises.db.test.ts: calls open( with no tracked file or folder named by a plain path in its arguments");
    expect(rows).toContain("lib/l3/member.db.test.ts: calls exec( with no tracked file or folder named by a plain path in its arguments");
    expect(rows.filter((row: string) => row.startsWith("lib/l4/")).length).toBe(2);
    expect(rows).toContain("lib/l5/destructure.db.test.ts: calls start( with no tracked file or folder named by a plain path in its arguments");
    expect(rows).toContain("lib/l7/promises-name.db.test.ts: calls open( with no tracked file or folder named by a plain path in its arguments");
    expect(rows.filter((row: string) => row.startsWith("lib/l6/"))).toEqual([]);
  });

  it("372-AC2 synthetic: a clean repo gives no row", () => {
    const dir = repo(reads, {});
    expect(unlinkedReads(dir, trackedOf(dir))).toEqual([]);
  });

  it("the tokenizer skips comments and regular expressions, and the candidates hold literals, template prefixes and join runs", () => {
    const text = [
      "// it's a comment with \"scripts/in-comment.sql\"",
      "/* a 'block' \"scripts/in-block.sql\" */",
      "const re = /[\"']scripts\\/in-regex/;",
      'const a = "scripts/a.sql";',
      "const b = `app/x/${name}/b.json`;",
      "const c = `no folder ${name}`;",
      'const d = path.join(process.cwd(), "e2e", "helpers", file, "x", "y.ts");',
      'const e = resolve(__dirname, "../..", "z.md");',
      "const f = 10 / 2 + 'half';",
    ].join("\n");
    expect(tokenize(text).filter((t: { kind: string }) => t.kind === "str").map((t: { value: string }) => t.value)).toEqual([
      "scripts/a.sql",
      "app/x/",
      "no folder ",
      "e2e",
      "helpers",
      "x",
      "y.ts",
      "../..",
      "z.md",
      "half",
    ]);
    expect(pathCandidates(text).filter((c: { kind: string }) => c.kind !== "literal")).toEqual([
      { value: "app/x", kind: "template" },
      { value: "e2e/helpers", kind: "call" },
      { value: "x/y.ts", kind: "call" },
      { value: "../../z.md", kind: "call" },
    ]);
  });

});

describe("a gate fix round starts at the head where gate 3 last passed", () => {
  /** The build commit changes a source that a db test reaches, then a gate fix commit follows. The ranges are the two that the workflow builds. */
  function twoCommits(fixChange: Files) {
    const dir = repo(
      { ...BASE, "lib/billing/ledger.ts": "export const l = 1;\n", "lib/billing/ledger.db.test.ts": 'import "./ledger";\n', ".claude/data/e2e-diet-verdicts.tsv": "a\tb\n" },
      { "lib/billing/ledger.ts": "export const l = 2;\n" },
    );
    const passHead = git(dir, "rev-parse", "HEAD");
    write(dir, fixChange);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "gate fix");
    return { dir, passHead };
  }

  it("ORK1-A1 a fix commit that touches only the ledger tsv: the old range reruns the db test, the range from the passing head gives NONE", () => {
    const { dir, passHead } = twoCommits({ ".claude/data/e2e-diet-verdicts.tsv": "a\tb\nc\td\n" });
    expect(impact(dir, ["HEAD~2...HEAD"])).toMatchObject({ status: 0, files: ["lib/billing/ledger.db.test.ts"] });
    expect(impact(dir, [`${passHead}..HEAD`])).toMatchObject({ status: 0, stdout: "NONE\n" });
  });

  it("ORK1-A2 a fix commit that touches a file a db test reaches gives those tests from the passing head", () => {
    const { dir, passHead } = twoCommits({ "lib/billing/ledger.ts": "export const l = 3;\n" });
    expect(impact(dir, [`${passHead}..HEAD`])).toMatchObject({ status: 0, files: ["lib/billing/ledger.db.test.ts"] });
  });
  it("ORK1-F5 a pass head that is not an ancestor of HEAD (amend or rebase in a fix round): the range still lists every file that differs", () => {
    const dir = repo(
      { ...BASE, "lib/billing/ledger.ts": "export const l = 1;\n", "lib/billing/ledger.db.test.ts": 'import "./ledger";\n', ".claude/data/e2e-diet-verdicts.tsv": "a\tb\n" },
      { "lib/billing/ledger.ts": "export const l = 2;\n" },
    );
    const passHead = git(dir, "rev-parse", "HEAD");
    git(dir, "reset", "-q", "--hard", "HEAD~1");
    write(dir, { "lib/billing/ledger.ts": "export const l = 9;\n" });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "rewritten");
    expect(spawnSync("git", ["merge-base", "--is-ancestor", passHead, "HEAD"], { cwd: dir, env }).status).toBe(1);
    expect(impact(dir, [`${passHead}..HEAD`])).toMatchObject({ status: 0, files: ["lib/billing/ledger.db.test.ts"] });
  });
});
