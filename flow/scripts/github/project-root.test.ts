import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mainTree, projectRoot } from "./project-root.mjs";

/** scripts/github/project-root.mjs: the project of a flow script comes from the current directory, never from the place of the script. */

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "project-root-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

describe("project-root", () => {
  it("PR-ROOT-1: the env var wins, for both functions", () => {
    const env = { ORKUS_PROJECT_ROOT: "/some/project" };
    expect(projectRoot("/elsewhere", env)).toBe("/some/project");
    expect(mainTree("/elsewhere", env)).toBe("/some/project");
  });

  it("PR-ROOT-2: outside a git repository the root is the current directory", () => {
    const none = () => "";
    expect(projectRoot("/a/b", {}, none)).toBe("/a/b");
    expect(mainTree("/a/b", {}, none)).toBe("/a/b");
  });

  it("PR-ROOT-3: in a real repository a subfolder gives the top, and a worktree gives itself as the root and the main tree as the main tree", () => {
    const repo = path.join(tmp, "repo");
    git(tmp, "init", "-q", "-b", "main", repo);
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first");
    execFileSync("mkdir", ["-p", path.join(repo, "a/b")]);
    expect(projectRoot(path.join(repo, "a/b"), {})).toBe(repo);
    expect(mainTree(path.join(repo, "a/b"), {})).toBe(repo);
    const worktree = path.join(tmp, "wt");
    git(repo, "worktree", "add", "-q", "-b", "side", worktree);
    expect(projectRoot(worktree, {})).toBe(worktree);
    expect(mainTree(worktree, {})).toBe(repo);
  });
});
