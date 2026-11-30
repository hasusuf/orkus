#!/usr/bin/env node
// Claude Code PreToolUse hook for the Bash tool: blocks a package runner for a tool the project does not have
// (a decision of the owner).
//
// The runners are npx, npm exec (also npm x and npm exe), pnpm dlx (also pnpx and pnx), yarn dlx and bunx (also bun x).
// They download a tool from the registry at run time and run it. That skips the 14 day package age rule and the lockfile,
// so through a runner only a tool the project has installed may run. The hook is set up in .claude/settings.json, as a
// PreToolUse hook on the Bash tool. Claude Code starts it before every Bash call and gives it the call as JSON on stdin
// ({ cwd, tool_name, tool_input: { command } }). The entry has no onFailure, so a hook that fails never blocks a call.
//
// What it does with the command:
//   1. It scans the command like a shell does and finds every runner call: after variable assignments (FOO=1 npx x), after
//      env, time, timeout, nohup, nice, sudo, doas, xargs, command, builtin, exec and corepack, in a chain (&&, ||, ;, |, &,
//      a new line), in ( ), { }, $( ) and backticks, and in the script of bash -c, sh -c, eval and npx -c. A word inside
//      quotes, a comment or a here-document is text and never a command, so `git commit -m "use npx prettier"` is not touched.
//   2. It reads the flags of the runner the way npm does, to find the tool (the first word that is not a flag), or the
//      packages named by -p and --package. A flag that takes a value (--registry URL, -w name) does not hide the tool.
//   3. A tool is installed when npx would run it without a download. For a plain name: node_modules/.bin/<name> exists in
//      the project or in a folder above it, or node_modules/<name> does. For a scoped name: node_modules/@scope/name does.
//      For -p and --package the package must be in the node_modules of the project itself. A version (tool@1.2.3) counts
//      only when it is exactly the installed version. A tag or a range (tool@latest, tool@^5) asks the registry, and a
//      path, URL or git address is installed from outside the project, so none of those count. A name built at run time
//      ($TOOL) cannot be checked, so it does not count either.
//   4. A runner call with a tool that is not installed blocks the command: exit 2 and a message on stderr, which Claude
//      Code gives back to the model. The message says why and what to do instead.
//
// The project is the folder the command runs in: `cwd` of the input (Claude Code moves it into a worktree and after a cd),
// moved by a literal cd in the command (cd /path && npx x), and then the nearest folder upward with a package.json or a
// node_modules, which is what npm itself uses. CLAUDE_PROJECT_DIR stays at the main checkout, so it is only the fallback
// when the input has no cwd.
//
// It never blocks by accident. Input that is not JSON, another tool, a command with no runner and a bug in the hook itself
// let the call run (exit 0, or exit 1 with a message for a bug). Only a runner call with a missing tool exits 2.
//
// What it does not see: a runner called by something else (an npm script, a Makefile, a script file), a name or a command
// built at run time ($RUNNER x, eval "$cmd"), wrappers that are not listed (find -exec, watch, ssh, docker run) and the
// runners behind npm init <name>, npm create and pnpm create. It only reads the Bash command.
//
// Test: .claude/hooks/block-uninstalled-runners.test.ts. By hand:
//   echo '{"tool_name":"Bash","cwd":"'"$PWD"'","tool_input":{"command":"npx prettier ."}}' | node .claude/hooks/block-uninstalled-runners.mjs; echo $?

import { readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK_FILE = ".claude/hooks/block-uninstalled-runners.mjs";
/** How deep a script inside a script (bash -c in eval in $( )) is followed. */
const MAX_DEPTH = 6;

/**
 * One word of a command, with the quotes taken off.
 * @typedef {object} Word
 * @property {string} text      The word as the shell passes it on. Text that comes from an expansion is a placeholder such as $TOOL or $(...).
 * @property {boolean} dynamic  The word holds an expansion (a variable, $( ), backticks): its real value is not known here.
 * @property {boolean} quoted   Some of it was quoted or escaped, so a reserved word or an assignment written this way is not one.
 * @property {string} lead      The text before the first quote or expansion. An assignment is recognized on this.
 */

/**
 * One runner call found in a command.
 * @typedef {object} Run
 * @property {string} label           What was typed: "npx", "npm exec", "pnpm dlx", ...
 * @property {Word[]} packages        The values of -p and --package.
 * @property {Word | null} command    The first word that is not a flag: the tool, or the command to run when packages are given.
 * @property {Word | null} call       The value of -c and --call, a script the runner starts with a shell.
 * @property {Word | null} prefix     The value of --prefix, the folder npm treats as the project.
 */

/**
 * What the check found for one thing a runner would fetch.
 * @typedef {object} Check
 * @property {boolean} ok
 * @property {"dynamic" | "place" | "invalid" | "version" | "missing"} [code]   Why not, when it is not ok.
 * @property {string | null} [installed]   The installed version, for code "version".
 */

/**
 * @typedef {object} Result
 * @property {Word} word
 * @property {"command" | "package"} role   "package" is a value of -p or --package.
 * @property {Check} check
 */

/**
 * A runner call, with the folder it runs in, the project that folder belongs to, and the result for each tool it fetches.
 * @typedef {Run & { dir: string, root: string, results: Result[] }} CheckedRun
 */

// ---------------------------------------------------------------------------------------------------------------------
// What counts as a runner, and how each one reads its flags

const names = (text) => new Set(text.split(" "));

/**
 * The npm configs that take a value: every definition of @npmcli/config 10.9.0 (lib/definitions/definitions.js) whose type
 * is not Boolean, plus the short names npm maps to them (c call, C prefix, m message, w workspace, L location, reg registry,
 * enjoy-by before). Names are written without dashes. A flag that is not here is a switch, as in nopt.
 */
const NPM_VALUE_FLAGS = names(
  "_auth access also audit-level auth-type before ca cache cache-max cache-min cafile call cert cidr cpu depth diff diff-dst-prefix " +
    "diff-src-prefix diff-unified editor expect-result-count fetch-retries fetch-retry-factor fetch-retry-maxtimeout " +
    "fetch-retry-mintimeout fetch-timeout git globalconfig heading https-proxy include init-author-email init-author-name " +
    "init-author-url init-license init-module init-version init.author.email init.author.name init.author.url init.license " +
    "init.module init.version install-strategy key libc local-address location lockfile-version loglevel logs-dir logs-max " +
    "maxsockets message node-options noproxy omit only os otp package pack-destination prefix preid provenance-file proxy " +
    "registry replace-registry-host save-prefix sbom-format sbom-type scope script-shell searchexclude searchlimit searchopts " +
    "searchstaleness shell tag tag-version-prefix umask user-agent userconfig viewer which workspace " +
    "c C m w L reg enjoy-by",
);
/** npx turns -p into --package before npm reads the flags, so for npx -p takes a value. For npm exec -p is --parseable. */
const NPX_VALUE_FLAGS = new Set([...NPM_VALUE_FLAGS, "p"]);
/** pnpm, yarn and bun: the flags that take a value, from their documentation. A flag that is not here is a switch. */
const PNPM_VALUE_FLAGS = names("C dir F filter filter-prod reporter loglevel workspace-concurrency p package allow-build cpu os libc registry store-dir");
const YARN_VALUE_FLAGS = names("p package cwd");
const BUN_VALUE_FLAGS = names("p package cwd env-file minimum-release-age cache-dir registry config c");

const PACKAGE_FLAGS = names("p package");
const NPM_PACKAGE_FLAGS = names("package");
const CALL_FLAGS = names("c call");
const PREFIX_FLAGS = names("prefix C");
/** The words npm accepts for exec: the command, its alias x, and exe (npm completes a unique start of a command). */
const NPM_EXEC_WORDS = names("exec exe x");

/**
 * Splits words into flags and positional words, the way nopt does. A flag with = holds its value, a flag in `values` takes
 * the next word, any other flag is a switch, and `--` ends the flags.
 * @param {Word[]} tokens
 * @param {Set<string>} values   Names, without dashes, of the flags that take a value.
 * @param {boolean} stopAtFirstPositional   The first positional word ends the scan: what follows belongs to the tool.
 * @returns {{ flags: { name: string, value: Word | null }[], positionals: Word[], end: number }}   `end` is the index after the last word read.
 */
function splitArgs(tokens, values, stopAtFirstPositional) {
  const flags = [];
  const positionals = [];
  let i = 0;
  for (; i < tokens.length; i++) {
    const word = tokens[i];
    if (word.text === "--" && !word.quoted) {
      i++;
      if (stopAtFirstPositional) {
        if (i < tokens.length) positionals.push(tokens[i++]);
      } else {
        positionals.push(...tokens.slice(i));
        i = tokens.length;
      }
      break;
    }
    if (word.text.length > 1 && word.text.startsWith("-")) {
      const equals = word.text.indexOf("=");
      const name = (equals === -1 ? word.text : word.text.slice(0, equals)).replace(/^-+/, "");
      if (equals !== -1) {
        flags.push({ name, value: { text: word.text.slice(equals + 1), dynamic: word.dynamic, quoted: word.quoted, lead: "" } });
      } else if (values.has(name) && i + 1 < tokens.length) {
        flags.push({ name, value: tokens[++i] });
      } else {
        flags.push({ name, value: null });
      }
      continue;
    }
    positionals.push(word);
    if (stopAtFirstPositional) {
      i++;
      break;
    }
  }
  return { flags, positionals, end: i };
}

/** @param {{ name: string, value: Word | null }[]} flags */
const valueOf = (flags, wanted) => flags.find((flag) => wanted.has(flag.name))?.value ?? null;
/** @param {{ name: string, value: Word | null }[]} flags */
const valuesOf = (flags, wanted) => flags.filter((flag) => wanted.has(flag.name) && flag.value).map((flag) => /** @type {Word} */ (flag.value));

/**
 * npx [flags] tool args, pnpx, pnx, bunx: the flags, then the tool. Everything after the tool is for the tool.
 * @returns {Run}
 */
function parseDirect(label, args, { values, packageFlags, callFlags = new Set(), prefixFlags = new Set() }) {
  const { flags, positionals } = splitArgs(args, values, true);
  return {
    label,
    packages: valuesOf(flags, packageFlags),
    command: positionals[0] ?? null,
    call: valueOf(flags, callFlags),
    prefix: valueOf(flags, prefixFlags),
  };
}

/**
 * npm [flags] exec [flags] [--] tool args. npm reads every flag until `--`, wherever it stands, so `npm exec tool --package=x`
 * installs x too. Any other subcommand is not a runner.
 * @returns {Run | null}
 */
function parseNpm(args) {
  const { flags, positionals } = splitArgs(args, NPM_VALUE_FLAGS, false);
  const sub = positionals[0];
  if (!sub || sub.dynamic || !NPM_EXEC_WORDS.has(sub.text)) return null;
  return {
    label: sub.text === "x" ? "npm x" : "npm exec",
    packages: valuesOf(flags, NPM_PACKAGE_FLAGS),
    command: positionals[1] ?? null,
    call: valueOf(flags, CALL_FLAGS),
    prefix: valueOf(flags, PREFIX_FLAGS),
  };
}

/**
 * pnpm [flags] dlx [flags] tool args, yarn dlx ..., bun x ...: the flags of the program, the subcommand, the flags of the
 * subcommand, then the tool. Any other subcommand is not a runner.
 * @returns {Run | null}
 */
function parseVia(program, args, subcommand, values) {
  const head = splitArgs(args, values, true);
  const sub = head.positionals[0];
  if (!sub || sub.dynamic || sub.text !== subcommand) return null;
  const tail = splitArgs(args.slice(head.end), values, true);
  return {
    label: `${program} ${subcommand}`,
    packages: valuesOf([...head.flags, ...tail.flags], PACKAGE_FLAGS),
    command: tail.positionals[0] ?? null,
    call: null,
    prefix: null,
  };
}

/** The runner programs, by command name. Each one reads its arguments into a Run, or returns null when it is not a runner call. */
const RUNNERS = {
  npx: (args) => parseDirect("npx", args, { values: NPX_VALUE_FLAGS, packageFlags: PACKAGE_FLAGS, callFlags: CALL_FLAGS, prefixFlags: PREFIX_FLAGS }),
  npm: (args) => parseNpm(args),
  pnpx: (args) => parseDirect("pnpx", args, { values: PNPM_VALUE_FLAGS, packageFlags: PACKAGE_FLAGS }),
  pnx: (args) => parseDirect("pnx", args, { values: PNPM_VALUE_FLAGS, packageFlags: PACKAGE_FLAGS }),
  pnpm: (args) => parseVia("pnpm", args, "dlx", PNPM_VALUE_FLAGS),
  yarn: (args) => parseVia("yarn", args, "dlx", YARN_VALUE_FLAGS),
  bunx: (args) => parseDirect("bunx", args, { values: BUN_VALUE_FLAGS, packageFlags: PACKAGE_FLAGS }),
  bun: (args) => parseVia("bun", args, "x", BUN_VALUE_FLAGS),
};

// ---------------------------------------------------------------------------------------------------------------------
// Words that hand the real command on: env FOO=1 npx x, timeout 5 npx x, bash -c "npx x", eval "npx x", ...

/** The index of the first word that is not a flag. A flag listed in `values` (written with its dashes) takes the next word. */
function afterFlags(args, values = new Set()) {
  let i = 0;
  while (i < args.length) {
    const text = args[i].text;
    if (text === "--") return i + 1;
    if (text.length > 1 && text.startsWith("-")) {
      i += values.has(text) ? 2 : 1;
      continue;
    }
    break;
  }
  return i;
}

/** @returns {{ cmd: Word, args: Word[] } | null} the command at index `i`, or null when there is none. */
const commandAt = (args, i) => (i < args.length ? { cmd: args[i], args: args.slice(i + 1) } : null);
const plainWrapper = (values) => (args) => commandAt(args, afterFlags(args, values));
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

/**
 * A wrapper gets its arguments and returns the command it runs (a word and its arguments), or null when there is none or it
 * was scanned here already (a script string).
 * @type {Record<string, (args: Word[], scanner: Scanner) => { cmd: Word, args: Word[] } | null>}
 */
const WRAPPERS = {
  env: (args) => {
    let i = afterFlags(args, names("-u --unset -C --chdir -S --split-string"));
    while (i < args.length && ASSIGNMENT.test(args[i].lead)) i++;
    return commandAt(args, i);
  },
  command: (args) => {
    const start = afterFlags(args);
    // command -v npx and command -V npx only look the name up
    return args.slice(0, start).some((flag) => /^-[a-zA-Z]*[vV]/.test(flag.text)) ? null : commandAt(args, start);
  },
  builtin: plainWrapper(),
  exec: plainWrapper(names("-a")),
  time: plainWrapper(names("-o -f --output --format")),
  nohup: plainWrapper(),
  nice: plainWrapper(names("-n --adjustment")),
  corepack: plainWrapper(),
  // timeout [flags] DURATION command
  timeout: (args) => commandAt(args, afterFlags(args, names("-s -k --signal --kill-after")) + 1),
  sudo: plainWrapper(names("-u -g -h -p -C -D -R -r -t -T -U --user --group --host --prompt --chdir")),
  doas: plainWrapper(names("-u -C")),
  xargs: plainWrapper(
    names("-a -d -E -e -I -i -L -l -n -P -s --arg-file --delimiter --eof --replace --max-lines --max-args --max-procs --max-chars"),
  ),
  eval: (args, scanner) => {
    if (args.length && !args.some((arg) => arg.dynamic)) scanner.scriptText(args.map((arg) => arg.text).join(" "));
    return null;
  },
};
/**
 * bash -c 'script', and the same with options before it (-lc, -ec, -o pipefail -c). Without -c a shell runs a file, which is
 * not scanned.
 */
const shellWrapper = (args, scanner) => {
  let i = 0;
  let hasC = false;
  while (i < args.length) {
    const text = args[i].text;
    if (text === "--") {
      i++;
      break;
    }
    if (/^[-+][oO]$/.test(text) || text === "--rcfile" || text === "--init-file") {
      i += 2;
    } else if (/^[-+][A-Za-z]+$/.test(text) || text.startsWith("--")) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(text)) hasC = true;
      i++;
    } else {
      break;
    }
  }
  if (hasC && i < args.length && !args[i].dynamic) scanner.scriptText(args[i].text);
  return null;
};
for (const shell of ["bash", "sh", "zsh", "dash", "ksh", "ash"]) WRAPPERS[shell] = shellWrapper;

// ---------------------------------------------------------------------------------------------------------------------
// The shell scanner

/** Words that start a command or nothing at all: the command that follows them is the real one. */
const RESERVED = names("if then elif else fi while until do done esac { } ! coproc");

/**
 * Reads a command line the way a shell splits it, without running anything. It records each runner call in `ctx.runs`. It
 * keeps the folder the next command runs in, which a literal cd moves.
 */
class Scanner {
  /**
   * @param {string} src
   * @param {string} dir
   * @param {{ runs: (Run & { dir: string })[] }} ctx
   * @param {number} depth
   */
  constructor(src, dir, ctx, depth) {
    this.src = src;
    this.i = 0;
    this.dir = dir;
    this.ctx = ctx;
    this.depth = depth;
    /** @type {{ delimiter: string, stripTabs: boolean, expands: boolean }[]} */
    this.heredocs = [];
  }

  /** The script of bash -c, eval or npx -c, or a backtick substitution: a new scan in the same folder. A cd in it does not move this one. */
  scriptText(text) {
    if (this.depth >= MAX_DEPTH) return;
    new Scanner(text, this.dir, this.ctx, this.depth + 1).list(null);
  }

  /** A ( ) group, $( ) or <( ): a cd in it does not leave it. */
  group() {
    const saved = this.dir;
    this.list(")");
    this.dir = saved;
  }

  /** The commands up to `closer` (")" inside a group) or the end of the text. */
  list(closer) {
    const src = this.src;
    /** @type {Word[]} */
    let command = [];
    const flush = () => {
      if (command.length) {
        const done = command;
        command = [];
        this.simple(done);
      }
    };
    while (this.i < src.length) {
      const c = src[this.i];
      if (c === " " || c === "\t" || c === "\r") {
        this.i++;
      } else if (c === "\n") {
        flush();
        this.i++;
        this.readHeredocs();
      } else if (c === "\\" && src[this.i + 1] === "\n") {
        this.i += 2;
      } else if (c === "#") {
        while (this.i < src.length && src[this.i] !== "\n") this.i++;
      } else if (c === ";" || c === "|") {
        flush();
        this.i++;
      } else if (c === "&") {
        // &> and &>> redirect the output. & and && end the command.
        if (src[this.i + 1] !== ">") flush();
        this.i++;
      } else if (c === "(") {
        flush();
        if (src[this.i + 1] === "(" && this.skipArithmetic(this.i + 2)) continue;
        this.i++;
        this.group();
      } else if (c === ")") {
        flush();
        this.i++;
        if (closer === ")") return;
      } else if (c === "<" || c === ">") {
        const substitution = this.redirect();
        if (substitution) command.push(substitution);
      } else {
        const word = this.word();
        // In 2>&1 and 3>file the number belongs to the redirection that follows
        if (/^[0-9]+$/.test(word.text) && !word.quoted && (src[this.i] === "<" || src[this.i] === ">")) continue;
        command.push(word);
      }
    }
    flush();
  }

  /**
   * A redirection. Its operator and target are not words of the command. A here-document is remembered: its body starts on
   * the next line. <( ) and >( ) run a command and stand in the command as one word.
   * @returns {Word | null}
   */
  redirect() {
    const src = this.src;
    const first = src[this.i];
    if (src[this.i + 1] === "(") {
      this.i += 2;
      this.group();
      return { text: "<(...)", dynamic: true, quoted: false, lead: "" };
    }
    let operator = first;
    this.i++;
    const next = src[this.i];
    if (first === "<" && next === "<") {
      this.i++;
      operator = "<<";
      if (src[this.i] === "<") {
        this.i++;
        operator = "<<<";
      } else if (src[this.i] === "-") {
        this.i++;
        operator = "<<-";
      }
    } else if ((first === "<" && (next === "&" || next === ">")) || (first === ">" && (next === ">" || next === "&" || next === "|"))) {
      this.i++;
    }
    while (src[this.i] === " " || src[this.i] === "\t") this.i++;
    if (this.i >= src.length || "\n;&|()<>".includes(src[this.i])) return null;
    const target = this.word();
    if (operator === "<<" || operator === "<<-") {
      this.heredocs.push({ delimiter: target.text, stripTabs: operator === "<<-", expands: !target.quoted });
    }
    return null;
  }

  /** Called after a new line: reads the bodies of the here-documents that were opened on the line before. */
  readHeredocs() {
    const src = this.src;
    while (this.heredocs.length) {
      const heredoc = /** @type {{ delimiter: string, stripTabs: boolean, expands: boolean }} */ (this.heredocs.shift());
      let body = "";
      while (this.i < src.length) {
        const end = src.indexOf("\n", this.i);
        const line = end === -1 ? src.slice(this.i) : src.slice(this.i, end);
        this.i = end === -1 ? src.length : end + 1;
        if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) break;
        body += `${line}\n`;
      }
      // The body of <<EOF is text, but a $( ) or backticks in it run. The body of <<'EOF' is only text.
      if (heredoc.expands && body && this.depth < MAX_DEPTH) new Scanner(body, this.dir, this.ctx, this.depth + 1).quotedText(null);
    }
  }

  /** One word with its quotes taken off. It stops before a space, a new line or an operator. */
  word() {
    const src = this.src;
    let text = "";
    let dynamic = false;
    let quoted = false;
    /** @type {string | null} */
    let lead = null;
    const mark = () => {
      if (lead === null) lead = text;
    };
    scan: while (this.i < src.length) {
      const c = src[this.i];
      switch (c) {
        case " ":
        case "\t":
        case "\n":
        case "\r":
        case ";":
        case "&":
        case "|":
        case "(":
        case ")":
        case "<":
        case ">":
          break scan;
        case "\\":
          mark();
          quoted = true;
          if (src[this.i + 1] !== "\n") text += src[this.i + 1] ?? "";
          this.i += 2;
          break;
        case "'": {
          mark();
          quoted = true;
          const end = src.indexOf("'", this.i + 1);
          text += src.slice(this.i + 1, end === -1 ? src.length : end);
          this.i = end === -1 ? src.length : end + 1;
          break;
        }
        case '"': {
          mark();
          quoted = true;
          this.i++;
          const inner = this.quotedText('"');
          text += inner.text;
          dynamic ||= inner.dynamic;
          break;
        }
        case "`":
          mark();
          dynamic = true;
          text += "`...`";
          this.backtick();
          break;
        case "$": {
          mark();
          const next = src[this.i + 1];
          if (next === "'") {
            quoted = true;
            this.i += 2;
            text += this.ansiQuoted();
          } else if (next === '"') {
            quoted = true;
            this.i += 2;
            const inner = this.quotedText('"');
            text += inner.text;
            dynamic ||= inner.dynamic;
          } else {
            const inner = this.dollar();
            text += inner.text;
            dynamic ||= inner.dynamic;
          }
          break;
        }
        default:
          text += c;
          this.i++;
      }
    }
    return { text, dynamic, quoted, lead: lead ?? text };
  }

  /**
   * The text inside double quotes, up to `terminator` (or the end of the text, for a here-document). A variable in it is a
   * value. A $( ) or backticks in it run, so they are scanned for commands.
   * @param {string | null} terminator
   * @returns {{ text: string, dynamic: boolean }}
   */
  quotedText(terminator) {
    const src = this.src;
    let text = "";
    let dynamic = false;
    while (this.i < src.length) {
      const c = src[this.i];
      if (terminator !== null && c === terminator) {
        this.i++;
        break;
      }
      if (c === "\\") {
        const next = src[this.i + 1];
        if (next === "\n") {
          this.i += 2;
        } else if (next !== undefined && "$`\"\\".includes(next)) {
          text += next;
          this.i += 2;
        } else {
          text += c;
          this.i++;
        }
      } else if (c === "$") {
        const inner = this.dollar();
        text += inner.text;
        dynamic ||= inner.dynamic;
      } else if (c === "`") {
        dynamic = true;
        text += "`...`";
        this.backtick();
      } else {
        text += c;
        this.i++;
      }
    }
    return { text, dynamic };
  }

  /**
   * At a $: $( ) runs the commands in it, ${ } and $name are values, and a $ with nothing after it is text.
   * @returns {{ text: string, dynamic: boolean }}
   */
  dollar() {
    const src = this.src;
    const next = src[this.i + 1];
    if (next === "(") {
      if (src[this.i + 2] === "(" && this.skipArithmetic(this.i + 3)) return { text: "$((...))", dynamic: true };
      this.i += 2;
      this.group();
      return { text: "$(...)", dynamic: true };
    }
    if (next === "{") {
      this.skipBraces();
      return { text: "${...}", dynamic: true };
    }
    const start = this.i;
    if (next !== undefined && /[A-Za-z_]/.test(next)) {
      this.i++;
      while (/[A-Za-z0-9_]/.test(src[this.i] ?? "")) this.i++;
      return { text: src.slice(start, this.i), dynamic: true };
    }
    if (next !== undefined && /[0-9@*#?$!-]/.test(next)) {
      this.i += 2;
      return { text: src.slice(start, this.i), dynamic: true };
    }
    this.i++;
    return { text: "$", dynamic: false };
  }

  /**
   * (( ... )) and $(( ... )) are arithmetic, not commands, and a << in them is a shift, not a here-document. `from` is the
   * index just after the opening (( . When the text closes with )) the scanner moves past it and this returns true. When it
   * does not (it was a group in a group), nothing moves and this returns false.
   */
  skipArithmetic(from) {
    const src = this.src;
    let depth = 0;
    for (let i = from; i < src.length; i++) {
      const c = src[i];
      if (c === "\\") {
        i++;
      } else if (c === "'" || c === '"') {
        i = src.indexOf(c, i + 1);
        if (i === -1) return false;
      } else if (c === "(") {
        depth++;
      } else if (c === ")") {
        if (depth > 0) {
          depth--;
        } else if (src[i + 1] === ")") {
          this.i = i + 2;
          return true;
        } else {
          return false;
        }
      }
    }
    return false;
  }

  /** A `...` substitution: the commands in it are scanned. */
  backtick() {
    const src = this.src;
    this.i++;
    let inner = "";
    while (this.i < src.length) {
      const c = src[this.i];
      if (c === "`") {
        this.i++;
        break;
      }
      const next = src[this.i + 1];
      if (c === "\\" && (next === "`" || next === "\\" || next === "$")) {
        inner += next;
        this.i += 2;
      } else {
        inner += c;
        this.i++;
      }
    }
    this.scriptText(inner);
  }

  /** ${ ... }: skipped up to its closing brace. A $( ) in it still runs. */
  skipBraces() {
    const src = this.src;
    this.i += 2;
    let depth = 1;
    while (this.i < src.length && depth > 0) {
      const c = src[this.i];
      const next = src[this.i + 1];
      if (c === "\\") {
        this.i += 2;
      } else if (c === "'") {
        const end = src.indexOf("'", this.i + 1);
        this.i = end === -1 ? src.length : end + 1;
      } else if (c === '"') {
        this.i++;
        this.quotedText('"');
      } else if (c === "`") {
        this.backtick();
      } else if (c === "$" && next === "(") {
        this.i += 2;
        this.group();
      } else if (c === "$" && next === "{") {
        depth++;
        this.i += 2;
      } else if (c === "}") {
        depth--;
        this.i++;
      } else {
        this.i++;
      }
    }
  }

  /** $'...': an escaped quote inside does not end it. */
  ansiQuoted() {
    const src = this.src;
    let text = "";
    while (this.i < src.length) {
      const c = src[this.i];
      if (c === "\\") {
        text += src[this.i + 1] ?? "";
        this.i += 2;
      } else if (c === "'") {
        this.i++;
        break;
      } else {
        text += c;
        this.i++;
      }
    }
    return text;
  }

  /** The words of one simple command: skip the assignments and reserved words in front, then look at the command. */
  simple(words) {
    let k = 0;
    while (k < words.length) {
      const word = words[k];
      if (!word.quoted && word.text === "function") {
        k += 2; // function name { ...
      } else if ((!word.quoted && RESERVED.has(word.text)) || ASSIGNMENT.test(word.lead)) {
        k++;
      } else {
        break;
      }
    }
    if (k < words.length) this.run(words[k], words.slice(k + 1));
  }

  /** A command and its arguments: a wrapper hands it on, cd moves the folder, a runner is recorded. */
  run(first, rest) {
    let cmd = first;
    let args = rest;
    for (let guard = 0; guard < 16; guard++) {
      if (cmd.dynamic) return;
      const name = path.posix.basename(cmd.text);
      if (name === "cd" || name === "pushd") {
        this.cd(args);
        return;
      }
      if (Object.hasOwn(WRAPPERS, name)) {
        const next = WRAPPERS[name](args, this);
        if (!next) return;
        cmd = next.cmd;
        args = next.args;
        continue;
      }
      const found = Object.hasOwn(RUNNERS, name) ? RUNNERS[name](args) : null;
      if (found) {
        if (found.call && !found.call.dynamic) this.scriptText(found.call.text);
        this.ctx.runs.push({ ...found, dir: this.dir });
      }
      return;
    }
  }

  /** cd /path, cd relative, cd ~ and cd alone. A folder that is not written out ($DIR) leaves the folder as it was. */
  cd(args) {
    const target = args[afterFlags(args)];
    if (!target) {
      this.dir = os.homedir();
    } else if (!target.dynamic && target.text !== "-") {
      this.dir = path.resolve(this.dir, target.text.replace(/^~(?=$|\/)/, os.homedir()));
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Is the tool installed in the project?

const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};
const isDirectory = (dir) => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** The project of a folder, as npm decides it: the nearest folder upward with a package.json or a node_modules. */
export function projectRoot(dir) {
  for (let current = dir; ; current = path.dirname(current)) {
    if (isFile(path.join(current, "package.json")) || isDirectory(path.join(current, "node_modules"))) return current;
    if (path.dirname(current) === current) return dir;
  }
}

/** npx finds a bin in node_modules/.bin of the project or of any folder above it. */
function binInstalled(root, name) {
  for (let current = root; ; current = path.dirname(current)) {
    if (isFile(path.join(current, "node_modules", ".bin", name))) return true;
    if (path.dirname(current) === current) return false;
  }
}

/** The version of a package in the node_modules of the project ("" when it has none), or null when the package is not there. */
function installedVersion(root, name) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : "";
  } catch {
    return null;
  }
}

/**
 * What a runner is asked to run: a package name (tsc, @scope/tool) with or without a version after the last @, or a place
 * (a path, a URL, a git address, user/repo).
 * @param {string} text
 * @returns {{ kind: "empty" | "place" | "invalid" } | { kind: "package", name: string, scoped: boolean, version: string | null }}
 */
export function parseSpec(text) {
  if (text === "") return { kind: "empty" };
  if (/^([./~]|[A-Za-z][A-Za-z0-9+.-]*:)/.test(text) || /^[^@/\s][^/\s]*\/[^/\s]+$/.test(text)) return { kind: "place" };
  const match = /^(@[^@/\s]+\/[^@/\s]+|[^@/\s]+)(?:@(\S+))?$/.exec(text);
  if (!match) return { kind: "invalid" };
  return { kind: "package", name: match[1], scoped: match[1].startsWith("@"), version: match[2] ?? null };
}

/**
 * Checks one thing a runner would fetch.
 * @param {Word} word
 * @param {"command" | "package"} role   A value of -p or --package is looked for in node_modules/<name> only, as npm does.
 * @param {string} root   The project folder.
 * @returns {Check}
 */
function check(word, role, root) {
  if (word.dynamic) return { ok: false, code: "dynamic" };
  const spec = parseSpec(word.text);
  if (spec.kind === "empty") return { ok: true };
  if (spec.kind !== "package") return { ok: false, code: spec.kind };
  const installed = installedVersion(root, spec.name);
  if (spec.version === null) {
    const there = installed !== null || (role === "command" && !spec.scoped && binInstalled(root, spec.name));
    return there ? { ok: true } : { ok: false, code: "missing" };
  }
  const exact = /^[v=]?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)$/.exec(spec.version);
  return exact && installed === exact[1] ? { ok: true } : { ok: false, code: "version", installed };
}

/**
 * Finds the runner calls in a command and checks the tool of each.
 * @param {string} command
 * @param {{ cwd: string }} options   The folder the command starts in.
 * @returns {{ runs: CheckedRun[], blocked: { run: CheckedRun, word: Word, role: "command" | "package", check: Check }[] }}
 */
export function analyze(command, { cwd }) {
  /** @type {{ runs: (Run & { dir: string })[] }} */
  const ctx = { runs: [] };
  new Scanner(command, cwd, ctx, 0).list(null);
  const runs = ctx.runs.map((run) => {
    const root = run.prefix && !run.prefix.dynamic ? path.resolve(run.dir, run.prefix.text) : projectRoot(run.dir);
    // With -p or --package the runner fetches those packages, and the command only runs from them. Without them the command is the tool.
    /** @type {{ word: Word, role: "command" | "package" }[]} */
    const targets = run.packages.length
      ? run.packages.map((word) => ({ word, role: "package" }))
      : run.command
        ? [{ word: run.command, role: "command" }]
        : [];
    return { ...run, root, results: targets.map(({ word, role }) => ({ word, role, check: check(word, role, root) })) };
  });
  const blocked = runs.flatMap((run) => run.results.filter((result) => !result.check.ok).map((result) => ({ run, ...result })));
  return { runs, blocked };
}

// ---------------------------------------------------------------------------------------------------------------------
// The message and the entry point

const clip = (text, length = 80) => (text.length > length ? `${text.slice(0, length - 3)}...` : text);

/** One line for one blocked tool: what was run and why it is not allowed. */
function describe({ run, word, role, check: result }) {
  const what = `${run.label}${role === "package" ? " --package" : ""} ${clip(word.text)}`;
  const spec = parseSpec(word.text);
  const name = spec.kind === "package" ? spec.name : clip(word.text);
  switch (result.code) {
    case "missing": {
      const where =
        role === "command" && spec.kind === "package" && !spec.scoped
          ? `no node_modules/.bin/${name} and no node_modules/${name}, looked from ${run.root} upward`
          : `no node_modules/${name} in ${run.root}`;
      return `${what}: "${name}" is not installed in this project (${where}), so the runner would download it.`;
    }
    case "version":
      return `${what}: a version or a tag is fetched from the registry unless it is exactly the installed version (${result.installed ? `installed: ${result.installed}` : `"${name}" is not installed`}). Write the name without a version to use the installed one.`;
    case "place":
      return `${what}: a path, a URL or a git address is installed into the runner's cache together with its dependencies from the registry.`;
    case "dynamic":
      return `${what}: the tool name is built at run time, so the hook cannot check that it is installed. Write the tool name out.`;
    default:
      return `${what}: this is not a package name the hook can check.`;
  }
}

/** The text of the block, for stderr. Claude Code gives it back to the model. */
export function blockMessage(blocked) {
  return [
    `Blocked by the project hook ${HOOK_FILE}.`,
    "",
    "The command runs a package runner for a tool this project does not have. The runner would download that tool from the network and run it, which skips the 14 day package age rule and the lockfile.",
    "",
    ...blocked.map((item) => `  ${describe(item)}`),
    "",
    "Do this instead:",
    "  1. Use a tool the project already has: an npm script from package.json (npm run <script>), or a bin from node_modules/.bin. A tool that is installed there still runs through npx.",
    "  2. If the project needs the tool, add it to package.json through a reviewed change, and then run it from an npm script or from node_modules/.bin.",
    "Do not try another runner (npm exec, pnpm dlx, yarn dlx, bunx) or a global install to get around this block.",
    "",
  ].join("\n");
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The hook: the input JSON in, an exit code out. 0 lets the call run, 2 blocks it and the message goes to `write`.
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
  if (input.tool_name !== undefined && input.tool_name !== "Bash") return 0;
  const command = input.tool_input?.command;
  if (typeof command !== "string" || command === "") return 0;
  const cwd = [input.cwd, env.CLAUDE_PROJECT_DIR, process.cwd()].find((dir) => typeof dir === "string" && dir !== "");
  const { blocked } = analyze(command, { cwd });
  if (blocked.length === 0) return 0;
  write(blockMessage(blocked));
  return 2;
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
    process.stderr.write(`${HOOK_FILE}: internal error, the command was not checked: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

/**
 * True when node started this file (node file.mjs), false when a test imports it. The two paths are compared as real paths:
 * node gives import.meta.url as a real path, and a symlink in the way of the other one (/tmp and /var on macOS, a linked
 * checkout) would make the hook start, do nothing and exit 0.
 */
function startedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedDirectly()) void main();
