#!/usr/bin/env node
// Claude Code PreToolUse hook: the checker agents of Ork are read only.
//
// The checkers are ork-judge, ork-researcher, gate-runner, ork-qa, ork-security, ork-ops and ork-release (the last two also get the operations rules below). They read the repo and write their report under
// /tmp/orkus/. They never change the repo. The hook is set up in .claude/settings.json as a PreToolUse hook on
// Edit, Write, MultiEdit, NotebookEdit and Bash. Claude Code gives it the call as JSON on stdin
// ({ agent_type, tool_name, tool_input, cwd }). When agent_type is missing or is not a checker, the hook exits 0 at once.
//
// For a checker it exits 2 (the call is refused, one message goes to stderr) in two cases:
//   1. A file tool (Edit, Write, MultiEdit, NotebookEdit) whose target is inside the main tree or one of its worktrees,
//      unless the path matches ALLOWED_IN_REPO of that type. Paths are compared as real paths (/tmp is /private/tmp on
//      macOS). The main tree is the parent of the git common dir of CLAUDE_PROJECT_DIR (or of the cwd), and the worktrees
//      are the ones that `git worktree list` names.
//   2. A Bash command that runs a git subcommand outside the read-only allowlist (READ_ONLY_GIT: status, diff, log, show,
//      rev-parse, merge-base, ls-files, ls-tree, cat-file, grep, blame, rev-list, describe, shortlog, for-each-ref, fetch,
//      archive to stdout only, worktree list, and branch only to list or show). git archive may write a file or reach out
//      with -o, --output, --remote and --exec (or a prefix of a long flag), so those are refused (GitHub).
//      Every other one is refused: commit, push, reset, checkout, switch,
//      restore, clean, stash, merge, rebase, apply, add and the rest. The scan is light: text in
//      quotes, comments and here-documents is not a command, the chain operators split commands, and the script of
//      bash -c, sh -c and eval is scanned too. A git call built at run time is not seen.
//
// ork-ops and ork-release also get the operations rules (refusedOps). The hook is DEFENSE IN DEPTH against mistakes, not a sandbox: it reads the
// text of a command, so a deliberate bypass exists (a script run by path with a tool that the scan does not know, a pipe into xargs, find -exec,
// a call built at run time). The cheap ones are closed (a shell or node or python that reads a script from a pipe or from -c/--eval, a shell file,
// source, a node file outside scripts/github of this repo); the rest is not chased.
//
// Like the runners hook, it fails open: bad JSON or another tool exits 0, and a bug in the hook exits 1 (the call runs).

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK_FILE = ".claude/hooks/read-only-checkers.mjs";
const MAX_DEPTH = 5;

/** The agent types that must not change the repo. */
export const CHECKERS = ["ork-judge", "ork-researcher", "gate-runner", "ork-qa", "ork-security", "ork-ops", "ork-release"];

/**
 * The checkers that also get the operations rules. ork-ops reads production and ork-release prepares and
 * records a release. Neither changes production or ships: a Bash command may not run deploy-all.sh, garden deploy, kubectl with a verb
 * other than get, describe, logs, top or rollout status, git push, gh pr merge or gh release create (also edit, delete, upload). ork-release
 * runs no kubectl at all, because it holds no production context. Neither reaches a server through ssh, scp, sftp or rsync to another host, unless the
 * exact call is in REMOTE_ALLOWED. A call built at run time is not seen (the same limit as the git scan).
 */
export const OPS_AGENTS = ["ork-ops", "ork-release"];
export const KUBECTL_VERBS = ["get", "describe", "logs", "top", "events", "version"];
/** Read only verbs that need a second word: kubectl rollout status and history, auth can-i, config current-context and get-contexts. `config use-context` stays refused. */
const KUBECTL_PAIRS = { rollout: ["status", "history"], auth: ["can-i"], config: ["current-context", "get-contexts"] };

/** The commands that reach a server. A shell on a server could change production, and this hook cannot see what runs there. */
const REMOTE_TOOLS = ["ssh", "scp", "sftp", "rsync"];
/**
 * The remote calls that ork-ops and ork-release may still make: a project lists its own read only calls here, each as the whole command, for example
 * "ssh ops@app.example.com uptime". A call passes only when every word is the same, so one more flag or word is refused. Empty: no call passes.
 */
export const REMOTE_ALLOWED = [];

/**
 * The files a checker may still write inside the repo, as patterns relative to the main tree or worktree root.
 * ork-researcher writes its research map, and ork-qa in plan mode writes its test plan, and the hook cannot see the mode.
 * `**` matches any folders, `*` matches any text inside one folder name.
 */
export const ALLOWED_IN_REPO = {
  "ork-researcher": [".claude/data/**/research/*.md"],
  "ork-qa": [".claude/data/**/*-test-plan.md"],
};

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const clip = (text, length = 120) => (text.length > length ? `${text.slice(0, length - 3)}...` : text);

// ---------------------------------------------------------------------------------------------------------------------
// Paths

/** The real path of a path that may not exist yet: the nearest existing parent is resolved, the rest is appended. */
function realPathOf(target) {
  let existing = path.resolve(target);
  const rest = [];
  for (;;) {
    try {
      return path.join(realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function git(dir, args) {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[name];
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 5000, env });
  return result.status === 0 ? result.stdout : null;
}

/** The real paths of the main tree and its worktrees. Empty when there is no git repo: then nothing is refused. */
function repoRoots(startDir) {
  const common = git(startDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
  if (!common) return [];
  const main = path.dirname(common);
  const roots = new Set([realPathOf(main)]);
  const list = git(main, ["worktree", "list", "--porcelain"]);
  for (const block of (list ?? "").split(/\n\s*\n/)) {
    const lines = block.split("\n");
    if (lines.includes("bare")) continue;
    const line = lines.find((l) => l.startsWith("worktree "));
    if (line) roots.add(realPathOf(line.slice("worktree ".length)));
  }
  return [...roots];
}

/** The path of the target relative to the deepest root that holds it, or null when it is outside all roots. */
function relativeInRepo(target, roots) {
  let best = null;
  for (const root of roots) {
    const rel = path.relative(root, target);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    if (best === null || root.length > best.root.length) best = { root, rel };
  }
  return best === null ? null : best.rel.split(path.sep).join("/");
}

function globToRegExp(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (glob[i] === "*") {
      source += "[^/]*";
    } else {
      source += glob[i].replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

const isAllowedInRepo = (type, rel) => (ALLOWED_IN_REPO[type] ?? []).some((glob) => globToRegExp(glob).test(rel));

// ---------------------------------------------------------------------------------------------------------------------
// A light shell scan: a command is a list of words

const names = (text) => new Set(text.split(" "));
const RESERVED = names("if then elif else fi while until do done esac { } ! coproc");
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const REDIRECT = /^\d*(?:>>?|<|>&|&>|<&)(.*)$/;
const SHELLS = names("bash sh zsh dash ksh");
/** Words that run the next command: the flags they take a value for, and how many plain words they take first. */
const WRAPPERS = {
  env: { values: names("-u -C -S --unset --chdir"), positional: 0 },
  command: { values: new Set(), positional: 0 },
  builtin: { values: new Set(), positional: 0 },
  exec: { values: names("-a"), positional: 0 },
  nohup: { values: new Set(), positional: 0 },
  time: { values: names("-f -o --format --output"), positional: 0 },
  nice: { values: names("-n --adjustment"), positional: 0 },
  sudo: { values: names("-u -g -h -p -C -D -R -T -U"), positional: 0 },
  timeout: { values: names("-k -s --kill-after --signal"), positional: 1 },
};

/** The index of the `)` that closes the `(` at `open`, counting nested ones and skipping quotes. */
function matchParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "'") i = text.indexOf("'", i + 1) < 0 ? text.length : text.indexOf("'", i + 1);
    else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

/** Reads one word at `i` (quotes removed) up to a space or an operator. Returns [word, nextIndex]. */
function readPlainWord(text, i) {
  let word = "";
  while (i < text.length && !/[\s;&|()<>]/.test(text[i])) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      const stop = end < 0 ? text.length : end;
      word += text.slice(i + 1, stop);
      i = stop + 1;
    } else if (c === "\\" && i + 1 < text.length) {
      word += text[i + 1];
      i += 2;
    } else {
      word += c;
      i++;
    }
  }
  return [word, i];
}

/**
 * Splits a shell text into simple commands, each a list of words. Text in quotes, comments and here-documents is not a
 * command. `$( )`, backticks, ( ) and the chain operators start a new command. The code in `$( )` inside double quotes is
 * scanned too.
 * @param {string} text
 * @param {number} depth
 * @param {boolean} arith true inside $(( )) or (( )): there << is a shift, not a here-document
 * @returns {string[][]}
 */
function commandsOf(text, depth = 0, arith = false) {
  if (depth > MAX_DEPTH) return [];
  const out = [];
  const heredocs = [];
  let words = [];
  let word = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) out.push(words);
    words = [];
  };
  const add = (chunk) => {
    word = (word ?? "") + chunk;
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      if (text[i + 1] !== "\n") add(text[i + 1] ?? "");
      i += 2;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      add(text.slice(i + 1, stop));
      i = stop + 1;
    } else if (c === '"') {
      add("");
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length) {
          add(text[i + 1]);
          i += 2;
        } else if (text[i] === "$" && text[i + 1] === "(") {
          const end = matchParen(text, i + 1);
          out.push(...commandsOf(text.slice(i + 2, end), depth + 1));
          i = end + 1;
        } else if (text[i] === "`") {
          const end = text.indexOf("`", i + 1);
          const stop = end < 0 ? text.length : end;
          out.push(...commandsOf(text.slice(i + 1, stop), depth + 1));
          i = stop + 1;
        } else {
          add(text[i]);
          i++;
        }
      }
      i++;
    } else if (c === "#" && word === null) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && !arith) {
      i += 2;
      const strip = text[i] === "-";
      if (strip) i++;
      while (text[i] === " " || text[i] === "\t") i++;
      const [delimiter, next] = readPlainWord(text, i);
      heredocs.push({ delimiter, strip });
      i = next;
    } else if (c === "\n") {
      endCommand();
      i++;
      for (const { delimiter, strip } of heredocs.splice(0)) {
        while (i < text.length) {
          const end = text.indexOf("\n", i);
          const stop = end < 0 ? text.length : end;
          const line = text.slice(i, stop);
          i = stop + 1;
          if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
    } else if ((c === "$" && text[i + 1] === "(" && text[i + 2] === "(") || (c === "(" && text[i + 1] === "(" && words.length === 0 && word === null)) {
      // Arithmetic: scan its text with << as a shift, so a nested $( ) still counts
      endCommand();
      const open = c === "$" ? i + 1 : i;
      const end = matchParen(text, open);
      out.push(...commandsOf(text.slice(open + 2, Math.max(open + 2, end - 1)), depth + 1, true));
      i = end + 1;
    } else if (c === "$" && text[i + 1] === "(") {
      endCommand();
      i += 2;
    } else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "`") {
      endCommand();
      i++;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else {
      add(c);
      i++;
    }
  }
  endCommand();
  return out;
}

/** Drops what comes before the command word: reserved words, assignments, redirections and wrappers like env. */
function commandStart(words) {
  let rest = words;
  for (;;) {
    const [first] = rest;
    if (first === undefined) return rest;
    const redirect = REDIRECT.exec(first);
    if (RESERVED.has(first) || ASSIGNMENT.test(first)) rest = rest.slice(1);
    else if (redirect) rest = rest.slice(redirect[1] === "" ? 2 : 1);
    else if (Object.hasOwn(WRAPPERS, path.basename(first))) {
      const { values, positional } = WRAPPERS[path.basename(first)];
      rest = rest.slice(1);
      let plain = positional;
      for (;;) {
        const [next] = rest;
        if (next === undefined) break;
        if (next.startsWith("-") && next.length > 1) rest = rest.slice(values.has(next) ? 2 : 1);
        else if (ASSIGNMENT.test(next) && first === "env") rest = rest.slice(1);
        else if (plain > 0) {
          plain--;
          rest = rest.slice(1);
        } else break;
      }
    } else return rest;
  }
}

/** The git subcommands a checker may run. Each is read only, or (fetch) moves only remote refs. */
const READ_ONLY_GIT = names(
  "status diff log show rev-parse merge-base ls-files ls-tree cat-file grep blame rev-list describe shortlog for-each-ref fetch archive",
);
/** The flags of git branch that change or create a branch. */
const BRANCH_WRITE_FLAGS = names("-d -D -m -M -c -C -f -u --delete --move --copy --force --set-upstream-to --unset-upstream --edit-description --track --no-track");
/** The flags of git branch whose next word is a value to read with, not a branch name to create. */
const BRANCH_READ_FLAGS = names("-l --list --contains --no-contains --merged --no-merged --points-at --show-current");

/** The git call of a command as text when it is not a read-only one, else null. */
function refusedGitCall(args) {
  const valueFlags = names("-C -c --git-dir --work-tree --namespace --super-prefix --config-env");
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += valueFlags.has(args[i]) ? 2 : 1;
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return null;
  if (sub === "worktree") return rest[0] === "list" ? null : `git worktree ${rest[0] ?? ""}`.trim();
  if (sub === "branch") {
    if (rest.some((arg) => BRANCH_WRITE_FLAGS.has(arg.split("=")[0]) || /^-[A-Za-z]*[dDmMcCfu]/.test(arg) && !arg.startsWith("--"))) return "git branch (a write flag)";
    const listing = rest.some((arg) => BRANCH_READ_FLAGS.has(arg.split("=")[0]));
    if (!listing && rest.some((arg) => !arg.startsWith("-"))) return "git branch <name>";
    return null;
  }
  if (!READ_ONLY_GIT.has(sub)) return `git ${sub}`;
  // diff, log and show can write a file with --output
  if (rest.some((arg) => arg === "--output" || arg.startsWith("--output="))) return `git ${sub} --output`;
  if (sub === "archive") return refusedArchiveFlag(rest);
  return null;
}

/** The long flags of git archive that write a file or reach out. git parse-options accepts any unique prefix of a long flag. */
const ARCHIVE_LONG_FLAGS = ["--output", "--remote", "--exec"];

/** The refused flag of a git archive call as text (for example `git archive -o`), or null. Without these flags archive writes to stdout. */
function refusedArchiveFlag(rest) {
  for (const arg of rest) {
    if (/^-[A-Za-z0-9]*o/.test(arg)) return "git archive -o";
    if (!arg.startsWith("--")) continue;
    const flag = arg.split("=")[0];
    if (flag.length < 3) continue;
    const full = ARCHIVE_LONG_FLAGS.find((long) => long.startsWith(flag));
    if (full) return `git archive ${full}`;
  }
  return null;
}

/** The flags of kubectl that take a value, so the word after one is not the verb. */
const KUBECTL_VALUE_FLAGS = names("--context -n --namespace --kubeconfig --cluster --user -s --server --request-timeout --as --as-group --token --certificate-authority --client-certificate --client-key --cache-dir --profile");

/** A node file that ork-ops and ork-release may run: a .mjs file directly in scripts/github of the main tree or a worktree (a path that merely contains scripts/github elsewhere is refused). */
function allowedNodeFile(file, ctx) {
  if (file.includes("..") || !/^[A-Za-z0-9._-]+\.mjs$/.test(path.basename(file))) return false;
  const resolved = realPathOf(path.resolve(ctx.cwd, file));
  const roots = ctx.roots.length > 0 ? ctx.roots : [realPathOf(ctx.cwd)];
  return roots.some((root) => path.dirname(resolved) === path.join(root, "scripts", "github"));
}

/** True when a rsync call reaches another host: host:path, host::module, rsync://, or a remote shell flag. A copy between local folders does not. */
const rsyncIsRemote = (args) => args.some((arg) => (arg.startsWith("-") ? /^--rsh\b/.test(arg) || /^-[A-Za-z]*e/.test(arg) : /^[^/]*:/.test(arg)));

/** The refused operations call of one command as text (for example `kubectl delete`), or null. */
function refusedOpsCall(name, args, type, ctx) {
  if (name === "deploy-all.sh") return "deploy-all.sh";
  if (name === "garden" && args.some((arg) => !arg.startsWith("-") && arg === "deploy")) return "garden deploy";
  if (name === "kubectl") {
    if (type === "ork-release") return "kubectl (ork-release holds no production context)";
    const words = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i].startsWith("-")) i += args[i].includes("=") || !KUBECTL_VALUE_FLAGS.has(args[i]) ? 0 : 1;
      else words.push(args[i]);
    }
    const [verb, next] = words;
    if (verb === undefined) return null;
    if (KUBECTL_VERBS.includes(verb)) return null;
    if (Object.hasOwn(KUBECTL_PAIRS, verb) && KUBECTL_PAIRS[verb].includes(next)) return null;
    return `kubectl ${verb}${Object.hasOwn(KUBECTL_PAIRS, verb) && next ? ` ${next}` : ""}`;
  }
  if (REMOTE_TOOLS.includes(name) && (name !== "rsync" || rsyncIsRemote(args))) {
    const call = [name, ...args].join(" ");
    return (ctx.remoteAllowed ?? REMOTE_ALLOWED).includes(call) ? null : `${name} (a server is reached only by a call in REMOTE_ALLOWED)`;
  }
  // A script that the agent wrote could hold any command and the scan would not see it: ork-ops and ork-release run no shell file,
  // no shell that reads a script from a pipe, no source, no inline node or python code, and no node file outside scripts/github of this repo
  // (the scripts of the flow, which are reviewed). bash -c and eval are scanned. This is defense in depth against mistakes, not a sandbox.
  if (SHELLS.has(name) && !args.some((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg))) return `${name} <file or stdin>`;
  if (name === "source" || name === ".") return `${name} <file>`;
  if (/^python[0-9.]*$/.test(name) && (args.length === 0 || args.some((arg) => arg === "-" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)))) return `${name} -c or stdin`;
  if (name === "node") {
    if (args.some((arg) => /^(--eval|--print|-e|-p|-pe)(=.*)?$/.test(arg))) return "node --eval";
    const file = args.find((arg) => !arg.startsWith("-"));
    if (args.length === 0 || args.includes("-")) return "node <stdin>";
    if (file !== undefined && !allowedNodeFile(file, ctx)) return "node <file outside scripts/github>";
  }
  if (name === "git") {
    const valueFlags = names("-C -c --git-dir --work-tree --namespace --super-prefix --config-env");
    let i = 0;
    while (i < args.length && args[i].startsWith("-")) i += valueFlags.has(args[i]) ? 2 : 1;
    if (args[i] === "push") return "git push";
  }
  if (name === "gh") {
    const words = args.filter((arg) => !arg.startsWith("-"));
    if (words[0] === "pr" && words[1] === "merge") return "gh pr merge";
    if (words[0] === "release" && ["create", "edit", "delete", "upload"].includes(words[1])) return `gh release ${words[1]}`;
  }
  return null;
}

/**
 * The first refused operations call in a Bash command, as text, or null. Only for OPS_AGENTS.
 * @param {string} command
 * @param {string} type
 * @param {number} depth
 * @returns {string | null}
 */
export function refusedOps(command, type, depth = 0, ctx = { cwd: process.cwd(), roots: [] }) {
  for (const words of commandsOf(command, depth)) {
    const [first, ...args] = commandStart(words);
    if (first === undefined) continue;
    const name = path.basename(first);
    const refused = refusedOpsCall(name, args, type, ctx);
    if (refused) return refused;
    if (SHELLS.has(name) || name === "eval") {
      let script = null;
      if (name === "eval") script = args.join(" ");
      else {
        const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
        if (flag >= 0 && args[flag + 1] !== undefined) script = args[flag + 1];
      }
      if (script !== null && depth < MAX_DEPTH) {
        const nested = refusedOps(script, type, depth + 1, ctx);
        if (nested) return nested;
      }
    }
  }
  return null;
}

/**
 * The first refused git call in a Bash command, as text (for example `git commit`), or null.
 * @param {string} command
 * @param {number} depth
 * @returns {string | null}
 */
export function refusedGit(command, depth = 0) {
  for (const words of commandsOf(command, depth)) {
    const [first, ...args] = commandStart(words);
    if (first === undefined) continue;
    const name = path.basename(first);
    if (name === "git") {
      const refused = refusedGitCall(args);
      if (refused) return refused;
    } else if (SHELLS.has(name) || name === "eval") {
      let script = null;
      if (name === "eval") script = args.join(" ");
      else {
        const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
        if (flag >= 0 && args[flag + 1] !== undefined) script = args[flag + 1];
      }
      if (script !== null && depth < MAX_DEPTH) {
        const refused = refusedGit(script, depth + 1);
        if (refused) return refused;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// The hook

const refusal = (type, tool, what) =>
  `${HOOK_FILE}: ${type} may not use ${tool} on ${what}. Checkers are read only: they never change the repo. Write your report under /tmp/orkus/.\n`;

/**
 * The hook: the input JSON in, an exit code out. 0 lets the call run, 2 refuses it and the message goes to `write`.
 * @param {string} raw   What Claude Code wrote on stdin.
 * @param {NodeJS.ProcessEnv} env
 * @param {(message: string) => void} write
 * @returns {number}
 */
export function runHook(raw, env, write) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (!input || typeof input !== "object") return 0;
  const type = input.agent_type;
  if (typeof type !== "string" || !CHECKERS.includes(type)) return 0;
  const tool = input.tool_name;
  const toolInput = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const cwd = [input.cwd, env.CLAUDE_PROJECT_DIR, process.cwd()].find((dir) => typeof dir === "string" && dir !== "");

  if (tool === "Bash") {
    if (typeof toolInput.command !== "string" || toolInput.command === "") return 0;
    if (OPS_AGENTS.includes(type)) {
      const op = refusedOps(toolInput.command, type, 0, { cwd, roots: repoRoots(env.CLAUDE_PROJECT_DIR || cwd) });
      if (op !== null) {
        write(`${HOOK_FILE}: ${type} may not run "${op}" in the command: ${clip(toolInput.command)}. ${type} reads production and records, and never changes production or ships: the orchestrator does that, under the rules of the owner. Allowed: kubectl get, describe, logs, top and rollout status (ork-ops only), curl, read-only git, and the remote calls in REMOTE_ALLOWED of this hook.\n`);
        return 2;
      }
    }
    const refused = refusedGit(toolInput.command);
    if (refused === null) return 0;
    write(refusal(type, "Bash", `"${refused}" in the command: ${clip(toolInput.command)}. A checker may run only read-only git (status, diff, log, show, rev-parse, merge-base, ls-files, ls-tree, cat-file, grep, blame, rev-list, describe, shortlog, for-each-ref, fetch, archive to stdout, worktree list, branch to list)`));
    return 2;
  }

  if (FILE_TOOLS.has(tool)) {
    const file = toolInput.file_path ?? toolInput.notebook_path;
    if (typeof file !== "string" || file === "") return 0;
    const target = realPathOf(path.resolve(cwd, file));
    const roots = repoRoots(env.CLAUDE_PROJECT_DIR || cwd);
    const rel = relativeInRepo(target, roots);
    if (rel === null || isAllowedInRepo(type, rel)) return 0;
    write(refusal(type, tool, file));
    return 2;
  }
  return 0;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (process.stdin.isTTY) {
    process.stderr.write(`${HOOK_FILE}: reads the PreToolUse input of Claude Code as JSON on stdin.\n`);
    return;
  }
  try {
    process.exitCode = runHook(await readStdin(), process.env, (message) => process.stderr.write(message));
  } catch (error) {
    // A bug in the hook must not stop the work: exit 1 is shown to the user and the call runs.
    process.stderr.write(`${HOOK_FILE}: internal error, the call was not checked: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

/** True when node started this file (node file.mjs), false when a test imports it. Real paths, as in the runners hook. */
function startedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedDirectly()) void main();
