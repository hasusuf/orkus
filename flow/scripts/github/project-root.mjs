// The project that a flow script works on.
//
// The flow files can be links into one shared clone, and node gives a linked script its real path. So the place of a
// script on disk says nothing about the project. Every flow script takes the project from here:
//
//   projectRoot()  ORKUS_PROJECT_ROOT when it is set, else the top of the git work tree of the current directory
//                  (a worktree gives the worktree), else the current directory.
//   mainTree()     ORKUS_PROJECT_ROOT when it is set, else the main work tree of the repository of the current
//                  directory (a worktree gives the main tree, not itself), else projectRoot().
//
// Run a flow script from inside the project, or set ORKUS_PROJECT_ROOT.

import { execFileSync } from "node:child_process";
import path from "node:path";

const git = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

/** @param {string} [cwd] @param {Record<string, string | undefined>} [env] @param {(args: string[], cwd: string) => string} [run] */
export function projectRoot(cwd = process.cwd(), env = process.env, run = git) {
  if (env.ORKUS_PROJECT_ROOT) return path.resolve(env.ORKUS_PROJECT_ROOT);
  return run(["rev-parse", "--show-toplevel"], cwd) || path.resolve(cwd);
}

/** @param {string} [cwd] @param {Record<string, string | undefined>} [env] @param {(args: string[], cwd: string) => string} [run] */
export function mainTree(cwd = process.cwd(), env = process.env, run = git) {
  if (env.ORKUS_PROJECT_ROOT) return path.resolve(env.ORKUS_PROJECT_ROOT);
  const common = run(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (common && path.basename(common) === ".git") return path.dirname(common);
  return projectRoot(cwd, env, run);
}
