import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { listHash, listPaths, parseArgs } from "./diff-paths.mjs";

/**
 * scripts/github/diff-paths.mjs: the paths that a commit range touches, as one JSON line. ork-build
 * maps them to the critical path classes. Every case makes a small git repo in a temporary folder and spawns the script
 * with node for the exit code. No user git config is read. The cases are sync bodies that start several processes, so the
 * file sets a generous timeout (see db-tests-by-impact.test.ts, ).
 */

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/github/diff-paths.mjs");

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

/** A new git repo with the branch main and no commit. */
function newRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "diff-paths-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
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

function run(dir: string, args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: "utf8", timeout: RUN_LIMIT_MS });
  if (result.status === null) throw new Error(`diff-paths did not end within ${RUN_LIMIT_MS} ms`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The one JSON line on stdout. */
function jsonLine(stdout: string) {
  const lines = stdout.split("\n").filter(Boolean);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
}

describe("diff-paths", () => {
  it("O2-1-DP-1 lists the added, changed and deleted paths of A...B as one JSON line {range, files}, unique and sorted, exit 0", () => {
    const dir = newRepo();
    commit(dir, { "keep.txt": "1", "edit.txt": "1", "gone.txt": "1", "lib/auth/x.ts": "1" });
    commit(dir, { "z/new.ts": "1", "edit.txt": "2", "gone.txt": null, "lib/auth/x.ts": "2", "a b.txt": "1" });
    const result = run(dir, ["HEAD~1...HEAD"]);
    expect(result.status).toBe(0);
    const files = ["a b.txt", "edit.txt", "gone.txt", "lib/auth/x.ts", "z/new.ts"];
    expect(jsonLine(result.stdout)).toEqual({ range: "HEAD~1...HEAD", head: git(dir, "rev-parse", "HEAD"), count: 5, hash: listHash(files), files });
    // two dots are accepted too
    const twoDots = run(dir, ["HEAD~1..HEAD"]);
    expect(twoDots.status).toBe(0);
    expect(jsonLine(twoDots.stdout).range).toBe("HEAD~1..HEAD");
    // the exported function gives the same list
    expect(listPaths("HEAD~1...HEAD", dir)).toEqual(jsonLine(result.stdout).files);
  });

  it("O2-1-DP-2 a rename lists both the old and the new path", () => {
    const dir = newRepo();
    commit(dir, { "old/name.ts": "export const same = 'a long enough body so that git sees a rename';\n".repeat(5) });
    mkdirSync(path.join(dir, "new"));
    git(dir, "mv", "old/name.ts", "new/name.ts");
    git(dir, "commit", "-q", "-m", "rename");
    const result = run(dir, ["HEAD~1...HEAD"]);
    expect(result.status).toBe(0);
    expect(jsonLine(result.stdout).files).toEqual(["new/name.ts", "old/name.ts"]);
  });

  it("O2-1-DP-3 a three-dot range uses the merge base: a commit on the base after the fork is not listed", () => {
    const dir = newRepo();
    commit(dir, { "common.txt": "1" });
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, { "feature.txt": "1" });
    git(dir, "checkout", "-q", "main");
    commit(dir, { "later-on-main.txt": "1" });
    const three = run(dir, ["main...feature"]);
    expect(three.status).toBe(0);
    expect(jsonLine(three.stdout).files).toEqual(["feature.txt"]);
    // the two-dot range compares the two heads, so it also lists the later commit of the base
    const two = run(dir, ["main..feature"]);
    expect(jsonLine(two.stdout).files).toEqual(["feature.txt", "later-on-main.txt"]);
  });

  it("O2-1-DP-4 a bad range, a range that starts with a dash, or an unknown ref prints one JSON line {error} and exits 2; --help prints the usage and exits 0", () => {
    const dir = newRepo();
    commit(dir, { "a.txt": "1" });
    commit(dir, { "a.txt": "2" });
    for (const args of [["HEAD~1"], ["--stat...HEAD"], ["-p..HEAD"], ["HEAD~1...--output=x"], ["a b...HEAD"], [], ["HEAD~1...HEAD", "extra"]]) {
      const result = run(dir, args);
      expect(result.status, args.join(" ")).toBe(2);
      const line = jsonLine(result.stdout);
      expect(Object.keys(line)).toEqual(["error"]);
      expect(typeof line.error).toBe("string");
    }
    const unknown = run(dir, ["nosuchref...HEAD"]);
    expect(unknown.status).toBe(2);
    expect(Object.keys(jsonLine(unknown.stdout))).toEqual(["error"]);
    for (const flag of ["--help", "-h"]) {
      const help = run(dir, [flag]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Usage: node scripts/github/diff-paths.mjs");
    }
    expect(parseArgs(["--help"])).toEqual({ help: true });
    expect(parseArgs(["a...b"])).toEqual({ range: "a...b" });
    expect(parseArgs(["-x...b"])).toBeNull();
  });

  it("O2-1-DP-5 an empty diff prints files []", () => {
    const dir = newRepo();
    commit(dir, { "a.txt": "1" });
    commit(dir, {}, "empty");
    const result = run(dir, ["HEAD~1...HEAD"]);
    expect(result.status).toBe(0);
    expect(jsonLine(result.stdout)).toEqual({ range: "HEAD~1...HEAD", head: git(dir, "rev-parse", "HEAD"), count: 0, hash: listHash([]), files: [] });
  });

  it("O2-1-DP-6 the count is the length of files, and the hash changes with any path that is dropped, added, renamed or moved", () => {
    const list = ["a.ts", "b.ts", "lib/auth/x.ts"];
    expect(listHash(list)).toMatch(/^[0-9a-f]{14}$/);
    expect(listHash([...list])).toBe(listHash(list));
    expect(listHash(list.slice(0, 2))).not.toBe(listHash(list));
    expect(listHash([...list, "c.ts"])).not.toBe(listHash(list));
    expect(listHash(["a.ts", "b.ts", "lib/auth/y.ts"])).not.toBe(listHash(list));
    expect(listHash([list[1], list[0], list[2]])).not.toBe(listHash(list));
    expect(listHash(["a.tsb.ts"])).not.toBe(listHash(["a.ts", "b.ts"]));
  });
});
