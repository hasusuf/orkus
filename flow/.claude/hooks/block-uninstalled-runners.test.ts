import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyze, blockMessage, parseSpec, projectRoot, runHook } from "./block-uninstalled-runners.mjs";

/**
 * The Bash hook that blocks npx, npm exec, pnpm dlx, yarn dlx and bunx for a tool the project does not have
 * (.claude/hooks/block-uninstalled-runners.mjs). The tests build small projects in a
 * temporary folder, so they need no network and no installed tool. The settings entry is run the way Claude Code runs it.
 *
 * The fixture, like this repo, has worktrees inside the project folder:
 *   project/                    tsc, vitest and playwright in node_modules/.bin, packages typescript 5.4.2 and @scope/tool 1.0.0
 *   project/app/                a plain subfolder
 *   project/.claude/worktrees/fresh/   a package.json and no node_modules: npx finds the bins of project/ above it
 *   project/.claude/worktrees/other/   its own node_modules, with prettier (a tool only this worktree has)
 *   stray/                      not inside any project
 */

const repoRoot = path.resolve(__dirname, "../..");
const hookFile = path.join(__dirname, "block-uninstalled-runners.mjs");

let base: string;
let project: string;
let fresh: string;
let other: string;
let stray: string;

function addBin(dir: string, name: string) {
  mkdirSync(path.join(dir, "node_modules/.bin"), { recursive: true });
  const file = path.join(dir, "node_modules/.bin", name);
  writeFileSync(file, "#!/bin/sh\n");
  chmodSync(file, 0o755);
}
function addPackage(dir: string, name: string, version: string) {
  mkdirSync(path.join(dir, "node_modules", name), { recursive: true });
  writeFileSync(path.join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
}

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "runner-hook-"));
  project = path.join(base, "project");
  fresh = path.join(project, ".claude/worktrees/fresh");
  other = path.join(project, ".claude/worktrees/other");
  stray = path.join(base, "stray");
  for (const dir of [project, fresh, other]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), "{}");
  }
  mkdirSync(path.join(project, "app"));
  mkdirSync(stray);
  for (const bin of ["tsc", "vitest", "playwright"]) addBin(project, bin);
  addPackage(project, "typescript", "5.4.2");
  addPackage(project, "@scope/tool", "1.0.0");
  addBin(other, "prettier");
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const blocks = (command: string, cwd = project) => analyze(command, { cwd }).blocked.length > 0;
const runners = (command: string, cwd = project) => analyze(command, { cwd }).runs.map((run) => run.label);
const toolsBlocked = (command: string, cwd = project) => analyze(command, { cwd }).blocked.map((item) => item.word.text);

describe("a runner for a tool the project has installed", () => {
  it.each([
    "npx tsc",
    "npx tsc --noEmit",
    "npx vitest run",
    "npx playwright test --config=e2e/playwright.config.ts",
    "npm exec -- tsc",
    "npm exec tsc",
    "npm x tsc",
    "npm exe tsc",
    "pnpm dlx tsc",
    "pnpx tsc",
    "pnx tsc",
    "yarn dlx tsc",
    "bunx tsc",
    "bun x tsc",
  ])("runs: %s", (command) => {
    expect(runners(command)).toHaveLength(1);
    expect(blocks(command)).toBe(false);
  });

  it("accepts a package of that name, a scoped package and the exact installed version", () => {
    for (const command of ["npx typescript", "npx @scope/tool", "npx typescript@5.4.2 tsc", "npx @scope/tool@1.0.0", "npx typescript@v5.4.2"]) {
      expect(blocks(command), command).toBe(false);
    }
  });

  it("accepts -p and --package when the package is installed in the project, in every spelling", () => {
    for (const command of [
      "npx -p typescript tsc",
      "npx --package typescript tsc",
      "npx --package=typescript tsc",
      "npx -p=typescript tsc",
      "npx -y -p typescript tsc --noEmit",
      "npx -p typescript -p @scope/tool tsc",
      "npx -p typescript@5.4.2 tsc",
      "npm exec --package=typescript -- tsc",
      "npm exec --package typescript -- tsc",
      "pnpm dlx --package typescript tsc",
      "yarn dlx -p typescript tsc",
      "bunx -p typescript tsc",
    ]) {
      expect(blocks(command), command).toBe(false);
    }
  });
});

describe("a runner for a tool the project does not have", () => {
  it("blocks the case that started it: npx prettier", () => {
    expect(toolsBlocked("npx prettier --check .")).toEqual(["prettier"]);
  });

  it.each([
    "npx prettier",
    "npm exec -- prettier",
    "npm exec prettier",
    "npm x prettier",
    "npm exe prettier",
    "pnpm dlx prettier",
    "pnpx prettier",
    "pnx prettier",
    "yarn dlx prettier",
    "bunx prettier",
    "bun x prettier",
  ])("blocks: %s", (command) => {
    expect(toolsBlocked(command)).toEqual(["prettier"]);
  });

  it("blocks -p and --package for a package the project does not have, even when the command is installed", () => {
    for (const command of [
      "npx -p prettier tsc",
      "npx --package prettier tsc",
      "npx --package=prettier tsc",
      "npm exec --package=prettier -- tsc",
      "pnpm dlx --package prettier tsc",
      "yarn dlx -p prettier tsc",
      "bunx -p prettier tsc",
    ]) {
      expect(toolsBlocked(command), command).toEqual(["prettier"]);
    }
  });

  it("looks at every package of -p, and names only the missing ones", () => {
    expect(toolsBlocked("npx -p typescript -p prettier -p eslint tsc")).toEqual(["prettier", "eslint"]);
  });

  it("a bin name is not a package name: -p wants the package", () => {
    // tsc is a bin of typescript. A package called tsc is another package, and npx would download it.
    expect(toolsBlocked("npx -p tsc tsc")).toEqual(["tsc"]);
    expect(toolsBlocked("npx tsc@latest")).toEqual(["tsc@latest"]);
  });
});

/**
 * The same tool written in the ways an agent writes a command. Each shape holds one runner call. With a tool that is not
 * installed it must block. With a tool that is installed it must run. So a shape that hides the runner, or the tool, fails.
 */
const shapes: [string, (tool: string) => string][] = [
  ["plain", (t) => `npx ${t}`],
  ["the flag -y", (t) => `npx -y ${t}`],
  ["the flag --yes", (t) => `npx --yes ${t}`],
  ["two switches", (t) => `npx --yes --quiet ${t}`],
  ["--no-install", (t) => `npx --no-install ${t}`],
  ["a flag with a value", (t) => `npx --registry https://registry.example.com ${t}`],
  ["a flag with =", (t) => `npx --registry=https://registry.example.com ${t}`],
  ["a workspace flag", (t) => `npx -w web ${t}`],
  ["--", (t) => `npx -- ${t}`],
  ["flags of the tool after it", (t) => `npx ${t} --version --yes -p x`],
  ["npm exec --", (t) => `npm exec -- ${t}`],
  ["npm exec with a flag", (t) => `npm exec --yes -- ${t}`],
  ["npm with a flag before exec", (t) => `npm --silent exec -- ${t}`],
  ["npm exec with a workspace", (t) => `npm exec -w web -- ${t}`],
  ["npm --prefix before exec", (t) => `npm --prefix ${project} exec -- ${t}`],
  ["pnpm with a filter", (t) => `pnpm --filter web dlx ${t}`],
  ["yarn dlx with a flag", (t) => `yarn dlx -q ${t}`],
  ["bunx with a flag", (t) => `bunx --bun ${t}`],
  ["a variable before it", (t) => `FOO=1 npx ${t}`],
  ["two variables, one quoted", (t) => `FOO=1 BAR="two words" npx ${t}`],
  ["env", (t) => `env FOO=1 npx ${t}`],
  ["env with options", (t) => `env -i -u HOME FOO=1 npx ${t}`],
  ["the path of env", (t) => `/usr/bin/env npx ${t}`],
  ["the path of npx", (t) => `/usr/local/bin/npx ${t}`],
  ["a path with ~", (t) => `~/.asdf/shims/npx ${t}`],
  ["quotes around the runner", (t) => `"npx" ${t}`],
  ["a backslash in the runner", (t) => `\\npx ${t}`],
  ["after &&", (t) => `cd app && npx ${t}`],
  ["after ||", (t) => `false || npx ${t}`],
  ["after ;", (t) => `true; npx ${t}`],
  ["after a pipe", (t) => `echo a | npx ${t}`],
  ["after &", (t) => `sleep 1 & npx ${t}`],
  ["on the next line", (t) => `echo a\nnpx ${t}`],
  ["after && and a line break", (t) => `echo a &&\n  npx ${t}`],
  ["after a line continuation", (t) => `echo a && \\\n  npx ${t}`],
  ["before &&", (t) => `npx ${t} && echo done`],
  ["before ;", (t) => `npx ${t}; echo done`],
  ["with a redirection after it", (t) => `npx ${t} > out.txt 2>&1`],
  ["with a redirection before it", (t) => `>out.txt npx ${t}`],
  ["in a subshell", (t) => `(npx ${t})`],
  ["in a subshell with cd", (t) => `(cd app && npx ${t})`],
  ["in a group", (t) => `{ npx ${t}; }`],
  ["in an if", (t) => `if true; then npx ${t}; fi`],
  ["in a condition", (t) => `if npx ${t}; then echo ok; fi`],
  ["in a negation", (t) => `! npx ${t}`],
  ["in a for loop", (t) => `for f in a b; do npx ${t} $f; done`],
  ["in a while loop", (t) => `while true; do npx ${t}; done`],
  ["in $( )", (t) => `echo $(npx ${t})`],
  ["in $( ) in quotes", (t) => `echo "$(npx ${t})"`],
  ["in backticks", (t) => `echo \`npx ${t}\``],
  ["in an assignment", (t) => `OUT=$(npx ${t})`],
  ["in <( )", (t) => `diff <(npx ${t}) other.txt`],
  ["in ${ }", (t) => `echo "\${X:-$(npx ${t})}"`],
  ["after time", (t) => `time npx ${t}`],
  ["after nohup", (t) => `nohup npx ${t} &`],
  ["after timeout", (t) => `timeout 30 npx ${t}`],
  ["after timeout with a flag", (t) => `timeout -k 5 30 npx ${t}`],
  ["after nice", (t) => `nice -n 10 npx ${t}`],
  ["after sudo", (t) => `sudo -u bob npx ${t}`],
  ["after command", (t) => `command npx ${t}`],
  ["after exec", (t) => `exec npx ${t}`],
  ["after xargs", (t) => `echo a | xargs -n 1 npx ${t}`],
  ["after corepack", (t) => `corepack pnpm dlx ${t}`],
  ["in bash -c", (t) => `bash -c "npx ${t}"`],
  ["in sh -c with a chain", (t) => `sh -c 'echo a && npx ${t}'`],
  ["in bash -lc", (t) => `bash -lc 'npx ${t}'`],
  ["in bash -c with other options", (t) => `bash -e -o pipefail -c 'npx ${t}'`],
  ["in zsh -c", (t) => `zsh -c "npx ${t}"`],
  ["in eval", (t) => `eval "npx ${t}"`],
  ["in the script of npx -c", (t) => `npx -c 'npx ${t}'`],
  ["in the script of npm exec -c", (t) => `npm exec -c 'npx ${t}'`],
  ["in a here-document that runs", (t) => `cat <<EOF\n$(npx ${t})\nEOF`],
  ["after a here-document", (t) => `cat <<'EOF'\nnpx not-a-command\nEOF\nnpx ${t}`],
  ["in a git commit message heredoc substitution", (t) => `git commit -m "$(cat <<'EOF'\nmessage\nEOF\n)" && npx ${t}`],
];

describe("the usual ways to write the command", () => {
  it.each(shapes)("%s: blocks a missing tool", (_label, build) => {
    expect(toolsBlocked(build("prettier"))).toEqual(["prettier"]);
  });

  it.each(shapes)("%s: lets an installed tool run", (_label, build) => {
    const command = build("tsc");
    expect(runners(command).length, command).toBeGreaterThan(0);
    expect(blocks(command), command).toBe(false);
  });

  it("finds each runner call of a chain, and blocks when any of them has a missing tool", () => {
    const command = "npx tsc && npm exec -- prettier; pnpm dlx vitest || bunx eslint";
    expect(runners(command)).toEqual(["npx", "npm exec", "pnpm dlx", "bunx"]);
    expect(toolsBlocked(command)).toEqual(["prettier", "eslint"]);
  });

  it("reads a flag that takes a value before the tool, so the value is not taken for the tool", () => {
    // --registry takes https://... ; if it were a switch, the URL would be read as the tool, which is not installed
    expect(blocks("npx --registry https://registry.example.com tsc")).toBe(false);
    expect(toolsBlocked("npx --registry https://registry.example.com prettier")).toEqual(["prettier"]);
    expect(blocks("npx --cache /tmp/cache --userconfig /tmp/rc tsc")).toBe(false);
    expect(blocks("npx --loglevel silent tsc")).toBe(false);
    expect(blocks("npx --silent tsc")).toBe(false);
    expect(blocks("npx -y -q tsc")).toBe(false);
  });

  it("reads -p as the package for npx, and as a switch for npm exec", () => {
    // npx turns -p into --package. npm exec has -p as --parseable, so the tool is the first word after the flags.
    expect(toolsBlocked("npx -p prettier tsc")).toEqual(["prettier"]);
    expect(toolsBlocked("npm exec -p prettier tsc")).toEqual(["prettier"]);
    expect(blocks("npm exec -p tsc")).toBe(false);
  });

  it("reads the flags of npx only up to the tool, and the flags of npm exec up to --", () => {
    // After the tool, npx gives every word to the tool, so --package=prettier here is an argument of tsc
    expect(blocks("npx tsc --package=prettier")).toBe(false);
    // npm exec reads every flag until --, so this one installs prettier
    expect(toolsBlocked("npm exec tsc --package=prettier")).toEqual(["prettier"]);
    expect(blocks("npm exec -- tsc --package=prettier")).toBe(false);
  });

  it("blocks several runner calls with one message that lists each", () => {
    const { blocked } = analyze("npx prettier && yarn dlx eslint", { cwd: project });
    const message = blockMessage(blocked);
    expect(message).toContain("npx prettier");
    expect(message).toContain("yarn dlx eslint");
  });
});

describe("commands that must never be blocked", () => {
  const commandsWithoutRunner = [
    "git status",
    'git commit -m "use npx prettier"',
    "git commit -m 'npm exec prettier'",
    'git log --grep="npx"',
    'gh issue create --title "Rule" --body "Never run npx prettier or pnpm dlx x"',
    'gh pr create --body "$(cat <<\'EOF\'\n## Test plan\n- npx prettier --check .\n- npm exec -- eslint\nEOF\n)"',
    'git commit -m "$(cat <<EOF\nrun npx prettier\nnpx prettier --check .\nEOF\n)"',
    "echo npx prettier",
    "echo npm exec prettier",
    "printf '%s\\n' 'npx prettier'",
    "cat README.md | grep npx",
    'grep -rn "npx " .',
    "grep npx package.json",
    'rg "npm exec" docs',
    "sed -i 's/npx/npm exec/' notes.md",
    "awk '/npx/ {print}' notes.md",
    "find . -name npx",
    "which npx",
    "command -v npx",
    "command -V npm",
    "type npx",
    "hash npx",
    "whereis npx",
    "man npx",
    "npm run lint",
    "npm run exec",
    "npm run x",
    "npm run dlx",
    "npm test",
    "npm install",
    "npm ci",
    "npm ls",
    "npm view npx",
    "npm help exec",
    "npm install -g npx",
    "npm -v",
    "npm --version",
    "npm config get registry",
    "pnpm install",
    "pnpm run dlx",
    "pnpm exec tsc",
    "yarn install",
    "yarn run dlx",
    "yarn exec tsc",
    "bun install",
    "bun run x",
    "bun test",
    "ls node_modules/.bin",
    "./node_modules/.bin/prettier --check .",
    "node_modules/.bin/tsc --noEmit",
    "node node_modules/.bin/prettier",
    "tsc --noEmit",
    "node scripts/check-secrets.mjs",
    "env -u NODE_OPTIONS node scripts/check-advisories.mjs",
    "unset NODE_OPTIONS; npm test",
    "docker exec app npx prettier",
    "docker run --rm node:22 npx prettier",
    "kubectl exec -it pod -- npx prettier",
    "ssh host npx prettier",
    "NPX=npx",
    'TOOL="npx prettier"',
    "export RUNNER=npx",
    "alias npx=true",
    "for tool in npx pnpm; do echo $tool; done",
    "case $1 in npx) echo yes;; esac",
    "[ -x node_modules/.bin/npx ] && echo yes",
    "test -f package.json && echo ok",
    "ls # npx prettier",
    "# npx prettier\nls",
    "echo hi # a && npx prettier",
    "ls # it's done; npx prettier",
    "# one\n# two; npx prettier\nls",
    "ls;# npx prettier",
    "cat > run.sh <<'EOF'\nnpx prettier .\nEOF",
    "cat <<EOF\nrun npx prettier\nEOF",
    "cat <<-'EOF'\n\tnpx prettier\n\tEOF",
    "cat <<EOF > notes.txt\nnpx prettier\nnpm exec foo\nEOF\nls",
    'echo "a; npx prettier"',
    "echo 'a && npx prettier'",
    'echo "a | npx prettier"',
    "echo '$(npx prettier)'",
    'echo "\\$(npx prettier)"',
    'echo "\\`npx prettier\\`"',
    "cat <<'EOF'\n$(npx prettier)\nEOF",
    "cat <<EOF\n\\$(npx prettier)\nEOF",
    "time ls",
    "nohup ls &",
    "timeout 5 ls",
    "xargs echo npx",
    "env FOO=1 ls",
    "bash -c 'echo npx prettier'",
    "bash script.sh npx prettier",
    "eval 'echo npx prettier'",
    "sh -c 'ls'",
    "find . -name '*.sh' -exec grep -l npx {} +",
    "function npx() { echo hi; }",
    "cd /tmp && ls",
    "",
    "   ",
    "\n",
  ];

  it.each(commandsWithoutRunner.map((command) => ({ command })))("not blocked, and no runner found: $command", ({ command }) => {
    expect(runners(command)).toEqual([]);
    expect(blocks(command)).toBe(false);
  });

  it.each([
    "npx",
    "npx --version",
    "npx -v",
    "npx --help",
    "npx -h",
    "npm exec",
    "npm exec --help",
    "npm x -h",
    "pnpm dlx --help",
    "yarn dlx --help",
    "bunx --help",
    "npx -c 'tsc --version'",
    "npm exec -c 'tsc --version'",
    "npx --yes",
    "npx --",
  ])("a runner with no tool to fetch is not blocked: %s", (command) => {
    expect(runners(command).length).toBeGreaterThan(0);
    expect(blocks(command)).toBe(false);
  });
});

describe("text is text, and a substitution inside it is a command", () => {
  it("a word in quotes, a comment or a here-document is never a command", () => {
    expect(runners('echo "npx prettier" && echo \'npm exec prettier\' # pnpm dlx prettier')).toEqual([]);
    expect(runners("cat <<'EOF'\nnpx prettier\nEOF")).toEqual([]);
  });

  it("$( ) and backticks in double quotes or in an unquoted here-document run, so they are scanned", () => {
    expect(toolsBlocked('echo "$(npx prettier)"')).toEqual(["prettier"]);
    expect(toolsBlocked('echo "`npx prettier`"')).toEqual(["prettier"]);
    expect(toolsBlocked("cat <<EOF\n$(npx prettier)\nEOF")).toEqual(["prettier"]);
    expect(toolsBlocked("git commit -F - <<EOF\nUse `npx prettier` here\nEOF")).toEqual(["prettier"]);
    // ... and not in single quotes or in a quoted here-document
    expect(runners("echo '$(npx prettier)'")).toEqual([]);
    expect(runners("git commit -F - <<'EOF'\nUse `npx prettier` here\nEOF")).toEqual([]);
  });

  it("a command after a here-document is still read, and a here-document is closed by its own delimiter only", () => {
    expect(toolsBlocked("cat <<EOF\nnpx a\nEOF\nnpx prettier")).toEqual(["prettier"]);
    expect(toolsBlocked("cat <<-EOF\n\tnpx a\n\tEOF\nnpx prettier")).toEqual(["prettier"]);
    expect(runners("cat <<EOF\nnpx a\nEOFX\nnpx b\nEOF")).toEqual([]);
    expect(toolsBlocked("cat <<A <<B\none\nA\ntwo\nB\nnpx prettier")).toEqual(["prettier"]);
  });

  it("arithmetic is not commands, and a << in it is a shift, not a here-document that hides the next lines", () => {
    expect(toolsBlocked("echo $((1<<3))\nnpx prettier")).toEqual(["prettier"]);
    expect(toolsBlocked("(( i = 1 << 3 ))\nnpx prettier")).toEqual(["prettier"]);
    expect(toolsBlocked("x=$(( 2 * (3 + 4) )); npx prettier")).toEqual(["prettier"]);
    expect(toolsBlocked('echo "$((1<<3))"\nnpx prettier')).toEqual(["prettier"]);
    expect(runners("echo $((1+2))")).toEqual([]);
  });

  it("a here-string and a function body: the string is text, the body is read", () => {
    expect(runners('cat <<< "npx prettier"')).toEqual([]);
    expect(toolsBlocked("lint() { npx prettier; }; lint")).toEqual(["prettier"]);
    expect(toolsBlocked("function lint { npx prettier; }")).toEqual(["prettier"]);
    expect(toolsBlocked("function lint() { npx prettier; }")).toEqual(["prettier"]);
  });

  it("a cd inside a subshell or a substitution does not leave it", () => {
    expect(blocks(`(cd ${other} && npx prettier); true`)).toBe(false);
    expect(blocks(`(cd ${other} && true); npx prettier`)).toBe(true);
    expect(blocks(`echo $(cd ${other}); npx prettier`)).toBe(true);
  });
});

describe("what a runner is asked to run", () => {
  it("a version counts only when it is exactly the installed version", () => {
    expect(blocks("npx typescript@5.4.2 tsc")).toBe(false);
    expect(toolsBlocked("npx typescript@5.4.1 tsc")).toEqual(["typescript@5.4.1"]);
    for (const spec of ["typescript@latest", "typescript@next", "typescript@^5", "typescript@~5.4.0", "typescript@5", "typescript@*"]) {
      expect(toolsBlocked(`npx ${spec} tsc`), spec).toEqual([spec]);
    }
    // quoted, as a shell needs it: a bare > starts a redirection
    expect(toolsBlocked("npx 'typescript@>=5' tsc")).toEqual(["typescript@>=5"]);
    expect(toolsBlocked("npx prettier@3.0.0")).toEqual(["prettier@3.0.0"]);
    expect(toolsBlocked("npx -p typescript@^5 tsc")).toEqual(["typescript@^5"]);
  });

  it("a path, a URL and a git address never count", () => {
    for (const spec of [
      "./tools/run.js",
      "../tools",
      "/abs/dir",
      "~/tools",
      ".",
      "..",
      "file:../tool",
      "github:user/repo",
      "user/repo",
      "user/repo#main",
      "https://example.com/tool.tgz",
      "http://example.com/tool.tgz",
      "git+https://github.com/user/repo.git",
      "git+ssh://git@github.com/user/repo.git",
      "npm:other@1.0.0",
    ]) {
      expect(toolsBlocked(`npx ${spec}`), spec).toEqual([spec]);
      expect(analyze(`npx ${spec}`, { cwd: project }).blocked[0].check.code, spec).toBe("place");
    }
  });

  it("a name built at run time cannot be checked, so it does not count", () => {
    for (const spec of ["$TOOL", '"$TOOL"', "${TOOL:-tsc}", "$(cat tool.txt)", "`cat tool.txt`", "$1", "tsc$SUFFIX"]) {
      const { blocked } = analyze(`npx ${spec}`, { cwd: project });
      expect(blocked, spec).toHaveLength(1);
      expect(blocked[0].check.code, spec).toBe("dynamic");
    }
    expect(toolsBlocked("npx -p $PKG tsc")).toEqual(["$PKG"]);
  });

  it("a script of -c fetches nothing by itself, and a runner inside it is checked", () => {
    expect(blocks("npx -c 'tsc --noEmit'")).toBe(false);
    expect(toolsBlocked("npx -c 'prettier --check . && npx eslint .'")).toEqual(["eslint"]);
    expect(toolsBlocked("npx -p prettier -c 'prettier --check .'")).toEqual(["prettier"]);
  });

  it("parseSpec reads a package, a scoped package, a version and a place", () => {
    expect(parseSpec("tsc")).toEqual({ kind: "package", name: "tsc", scoped: false, version: null });
    expect(parseSpec("typescript@5.4.2")).toEqual({ kind: "package", name: "typescript", scoped: false, version: "5.4.2" });
    expect(parseSpec("@scope/tool")).toEqual({ kind: "package", name: "@scope/tool", scoped: true, version: null });
    expect(parseSpec("@scope/tool@^1")).toEqual({ kind: "package", name: "@scope/tool", scoped: true, version: "^1" });
    expect(parseSpec("user/repo")).toEqual({ kind: "place" });
    expect(parseSpec("./x")).toEqual({ kind: "place" });
    expect(parseSpec("")).toEqual({ kind: "empty" });
    expect(parseSpec("a b")).toEqual({ kind: "invalid" });
    expect(parseSpec("@scope")).toEqual({ kind: "invalid" });
  });
});

describe("which project the tool must be installed in", () => {
  it("is the folder the command runs in, found the way npm finds it", () => {
    expect(projectRoot(path.join(project, "app"))).toBe(project);
    expect(projectRoot(fresh)).toBe(fresh);
    expect(projectRoot(stray)).toBe(stray);
    expect(blocks("npx tsc", path.join(project, "app"))).toBe(false);
  });

  it("is not the project of the session when the command runs somewhere else", () => {
    // from a folder outside every project, npx would download tsc: a package that is not typescript
    expect(toolsBlocked("npx tsc", stray)).toEqual(["tsc"]);
    expect(toolsBlocked("cd /tmp && npx tsc")).toEqual(["tsc"]);
    expect(toolsBlocked(`cd ${stray} && npx tsc`)).toEqual(["tsc"]);
  });

  it("follows a literal cd, absolute or relative, like the worktrees of this repo", () => {
    expect(blocks(`cd ${project} && npx tsc`, stray)).toBe(false);
    expect(blocks("cd app && npx tsc")).toBe(false);
    expect(blocks("cd .. && npx tsc", path.join(project, "app"))).toBe(false);
    expect(blocks(`cd ${other} && npx prettier`)).toBe(false);
    expect(blocks(`cd ${other} && npx prettier`, stray)).toBe(false);
    expect(blocks("npx prettier", other)).toBe(false);
    // prettier is only in the worktree, so the project folder does not have it
    expect(blocks("npx prettier")).toBe(true);
    expect(blocks(`cd ${project} && npx prettier`, other)).toBe(true);
    expect(blocks(`cd ${project}; cd ${other}; npx prettier`)).toBe(false);
    expect(blocks(`cd -- ${other} && npx prettier`)).toBe(false);
    expect(blocks(`pushd ${other} && npx prettier`)).toBe(false);
  });

  it("keeps the folder when the cd is built at run time", () => {
    expect(blocks("cd $WORKTREE && npx tsc")).toBe(false);
    expect(blocks("cd $WORKTREE && npx prettier")).toBe(true);
    expect(blocks(`cd "$(git rev-parse --show-toplevel)" && npx tsc`)).toBe(false);
  });

  it("finds a bin the way npx does: in the project or in a folder above it", () => {
    // fresh has a package.json and no node_modules, and it sits inside project/, so npx runs the bin of project/
    expect(blocks("npx tsc", fresh)).toBe(false);
    expect(blocks("npx prettier", fresh)).toBe(true);
    // -p wants the package in the node_modules of the project itself, and fresh has none
    expect(toolsBlocked("npx -p typescript tsc", fresh)).toEqual(["typescript"]);
    // the nearest folder with a package.json is the project, so other/ does not see project/node_modules/.bin/prettier
    expect(blocks("npx tsc", other)).toBe(false);
  });

  it("follows --prefix, the folder npm treats as the project", () => {
    expect(blocks(`npx --prefix ${other} prettier`)).toBe(false);
    expect(blocks(`npm --prefix ${other} exec -- prettier`)).toBe(false);
    expect(blocks(`npx -C ${other} prettier`)).toBe(false);
    expect(blocks(`npx --prefix ${stray} tsc`)).toBe(true);
  });

  it("says in the block message which folder it looked from", () => {
    const message = blockMessage(analyze("npx prettier", { cwd: path.join(project, "app") }).blocked);
    expect(message).toContain(`looked from ${project} upward`);
  });
});

describe("the message", () => {
  let message: string;
  beforeAll(() => {
    message = blockMessage(analyze("npx prettier --check .", { cwd: project }).blocked);
  });

  it("names the command and the tool, and says why it is blocked", () => {
    expect(message).toContain("npx prettier");
    expect(message).toContain('"prettier" is not installed in this project');
    expect(message).toContain("no node_modules/.bin/prettier");
    expect(message).toContain("download");
    expect(message).toContain("14 day package age rule");
    expect(message).toContain("lockfile");
  });

  it("says what to do instead: an npm script, or add the tool to package.json through a reviewed change", () => {
    expect(message).toContain("npm script");
    expect(message).toContain("package.json");
    expect(message).toContain("reviewed change");
    expect(message).toContain("A tool that is installed there still runs through npx.");
    expect(message).toContain("Do not try another runner");
  });

  it("explains a version, a place and a name built at run time in their own words", () => {
    const text = (command: string) => blockMessage(analyze(command, { cwd: project }).blocked);
    expect(text("npx typescript@latest tsc")).toContain(
      "a version or a tag is fetched from the registry unless it is exactly the installed version (installed: 5.4.2)",
    );
    expect(text("npx prettier@3")).toContain('"prettier" is not installed');
    expect(text("npx ./tool")).toContain("a path, a URL or a git address is installed into the runner's cache");
    expect(text("npx $TOOL")).toContain("the tool name is built at run time");
    expect(text("npx -p prettier tsc")).toContain("no node_modules/prettier in");
    expect(text("npx @scope/missing")).toContain("no node_modules/@scope/missing in");
  });

  it("uses no long dash", () => {
    // The pattern is built from char codes so that this file holds no long dash itself
    const longDashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    expect(message).not.toMatch(longDashes);
  });
});

describe("the hook as Claude Code runs it", () => {
  const input = (command: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      session_id: "test",
      transcript_path: "/tmp/none",
      cwd: project,
      permission_mode: "default",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command, description: "test", timeout: 120000, run_in_background: false },
      tool_use_id: "toolu_test",
      ...extra,
    });
  // A clean environment: no NODE_OPTIONS of this machine, only what the hook needs
  const cleanEnv = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, ...extra });
  const hook = (stdin: string, env = cleanEnv()) => spawnSync(process.execPath, [hookFile], { input: stdin, env, encoding: "utf8" });

  it("exit 2 with the message on stderr and nothing on stdout, for a tool that is missing", () => {
    const result = hook(input("npx prettier --check ."));
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Blocked by the project hook .claude/hooks/block-uninstalled-runners.mjs");
    expect(result.stderr).toContain('"prettier" is not installed in this project');
    expect(result.stderr).toContain("npm script");
    expect(result.stderr).toContain("package.json");
  });

  it("exit 0 and no output for a tool that is installed, and for a command with no runner", () => {
    for (const command of ["npx tsc --noEmit", "npx --yes -p typescript tsc", "git status", 'git commit -m "npx prettier"', "ls | wc -l"]) {
      const result = hook(input(command));
      expect(result.status, command).toBe(0);
      expect(result.stdout, command).toBe("");
      expect(result.stderr, command).toBe("");
    }
  });

  it("starts from cwd of the input, which follows Claude into a worktree, and not from CLAUDE_PROJECT_DIR, which stays at the main checkout", () => {
    // The session started in project/ and Claude went into the worktree: cwd moved, CLAUDE_PROJECT_DIR did not
    const fromProject = cleanEnv({ CLAUDE_PROJECT_DIR: project });
    expect(hook(input("npx prettier", { cwd: other }), fromProject).status).toBe(0);
    expect(hook(input("npx prettier", { cwd: project }), cleanEnv({ CLAUDE_PROJECT_DIR: other })).status).toBe(2);
    expect(hook(input("npx tsc", { cwd: stray }), fromProject).status).toBe(2);
    expect(hook(input("npx prettier", { cwd: other })).status).toBe(0);
    expect(hook(input("npx prettier", { cwd: project })).status).toBe(2);
  });

  it("falls back to CLAUDE_PROJECT_DIR when the input has no cwd", () => {
    const noCwd = JSON.stringify({ tool_name: "Bash", tool_input: { command: "npx tsc" } });
    expect(hook(noCwd, cleanEnv({ CLAUDE_PROJECT_DIR: project })).status).toBe(0);
    expect(hook(noCwd, cleanEnv({ CLAUDE_PROJECT_DIR: stray })).status).toBe(2);
  });

  it("lets everything else run: not JSON, an empty input, another tool, no command, a command that is not text", () => {
    for (const stdin of [
      "",
      "not json",
      "[]",
      "null",
      "42",
      "{}",
      JSON.stringify({ tool_name: "Bash" }),
      JSON.stringify({ tool_name: "Bash", tool_input: {} }),
      JSON.stringify({ tool_name: "Bash", tool_input: { command: 42 } }),
      JSON.stringify({ tool_name: "Bash", tool_input: { command: "" } }),
      JSON.stringify({ tool_name: "Read", tool_input: { command: "npx prettier" }, cwd: project }),
      JSON.stringify({ tool_name: "Write", tool_input: { file_path: "/tmp/x", content: "npx prettier" }, cwd: project }),
    ]) {
      const result = hook(stdin);
      expect(result.status, stdin).toBe(0);
      expect(result.stderr, stdin).toBe("");
    }
  });

  it("works through runHook with an injected writer", () => {
    const written: string[] = [];
    expect(runHook(input("npx prettier"), {}, (message) => written.push(message))).toBe(2);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("prettier");
    expect(runHook(input("npx tsc"), {}, (message) => written.push(message))).toBe(0);
    expect(written).toHaveLength(1);
  });

  it("still guards when the script is reached through a symlink (a linked checkout, /tmp and /var on macOS)", () => {
    // node reports the real path of the module, so a guard that compares it with argv[1] would start, do nothing and exit 0
    const linked = path.join(base, "linked-hooks");
    symlinkSync(__dirname, linked);
    const viaLink = (command: string) =>
      spawnSync(process.execPath, [path.join(linked, "block-uninstalled-runners.mjs")], { input: input(command), env: cleanEnv(), encoding: "utf8" });
    expect(viaLink("npx prettier").status).toBe(2);
    expect(viaLink("npx tsc").status).toBe(0);
    // and a relative path, as in `node .claude/hooks/block-uninstalled-runners.mjs`
    const relative = spawnSync(process.execPath, [path.relative(repoRoot, hookFile)], {
      input: input("npx prettier"),
      env: cleanEnv(),
      encoding: "utf8",
      cwd: repoRoot,
    });
    expect(relative.status).toBe(2);
  });

  it("answers fast: a typical call costs little more than starting node", () => {
    const started = process.hrtime.bigint();
    const runs = 10;
    for (let i = 0; i < runs; i++) hook(input("git status && npm run lint"));
    const perCall = Number(process.hrtime.bigint() - started) / 1e6 / runs;
    // A guard against something slow (a network call, a big import). On a normal machine this is about 40 ms.
    expect(perCall).toBeLessThan(1000);
  });
});

describe("the settings entry", () => {
  const settings = JSON.parse(readFileSync(path.join(repoRoot, ".claude/settings.json"), "utf8"));
  const groups: { matcher?: string; hooks: { type: string; command: string; timeout?: number; onFailure?: string }[] }[] = settings.hooks.PreToolUse;
  const entry = groups.find((group) => group.matcher === "Bash")?.hooks.find((hook) => hook.command.includes("block-uninstalled-runners.mjs"));

  /** Runs the command of the entry the way Claude Code does on macOS and Linux: sh -c, with CLAUDE_PROJECT_DIR in the environment. */
  const runEntry = (command: string, projectDir: string, cwd = project) => {
    const stdin = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command } });
    // NODE_OPTIONS points at a file that does not exist, like a broken preload: the entry removes it, so node still starts
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, CLAUDE_PROJECT_DIR: projectDir, NODE_OPTIONS: "--require=/nonexistent/preload.cjs" };
    return spawnSync("sh", ["-c", entry?.command ?? ""], { input: stdin, env, encoding: "utf8" });
  };

  it("is a command hook on Bash before the tool runs, and runs a script that exists", () => {
    expect(entry).toBeDefined();
    expect(entry?.type).toBe("command");
    expect(entry?.command).toContain('"${CLAUDE_PROJECT_DIR}"/.claude/hooks/block-uninstalled-runners.mjs');
    expect(existsSync(path.join(repoRoot, ".claude/hooks/block-uninstalled-runners.mjs"))).toBe(true);
  });

  it("does not turn a failure of the hook into a block: only a found runner with a missing tool exits 2", () => {
    expect(entry?.onFailure).toBeUndefined();
    expect(typeof entry?.timeout).toBe("number");
  });

  it("blocks and allows when its command runs as the settings say", () => {
    const blocked = runEntry("npx prettier .", repoRoot);
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain("prettier");
    expect(runEntry("npx tsc --noEmit", repoRoot).status).toBe(0);
    expect(runEntry("git status", repoRoot).status).toBe(0);
  });

  it("works from a project folder with a space in its name, because the placeholder is quoted", () => {
    const spaced = path.join(base, "with space");
    mkdirSync(path.join(spaced, ".claude/hooks"), { recursive: true });
    copyFileSync(hookFile, path.join(spaced, ".claude/hooks/block-uninstalled-runners.mjs"));
    expect(runEntry("npx prettier .", spaced).status).toBe(2);
    expect(runEntry("npx tsc", spaced).status).toBe(0);
  });
});

describe("a scanner written by hand must not hang or throw", () => {
  // A fixed pseudo random generator, so a failure repeats
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pieces = [
    "npx", "npm", "exec", "x", "dlx", "pnpm", "yarn", "bunx", "bun", "-y", "-p", "--package", "--", "tsc", "prettier", "&&", "||", ";", "|", "&", "(", ")", "{", "}",
    "$(", "$((", "${", "`", "'", '"', "<<EOF", "<<-EOF", "<<'EOF'", "EOF", "<<<", "<(", ">(", "<", ">", ">>", "2>&1", "\n", " ", "\t", "\\", "$", "#", "cd", "/tmp", "..", "~",
    "=", "FOO=1", "env", "bash", "-c", "-lc", "eval", "time", "timeout", "5", "sudo", "xargs", "command", "-v", "@scope/tool", "typescript@5.4.2", "$TOOL", "!", "if", "then", "fi", "do", "done",
  ];

  it("returns for 4000 random mixes of the shell's special characters and the runner words", () => {
    const next = random(20261121);
    for (let n = 0; n < 4000; n++) {
      let command = "";
      const length = 1 + Math.floor(next() * 28);
      for (let i = 0; i < length; i++) command += pieces[Math.floor(next() * pieces.length)] + (next() < 0.6 ? " " : "");
      expect(() => analyze(command, { cwd: project }), JSON.stringify(command)).not.toThrow();
    }
  });

  it("reads a very long command in one pass", () => {
    const body = "line of text with npx prettier and $HOME\n".repeat(20000);
    const started = Date.now();
    expect(runners(`cat <<'EOF'\n${body}EOF\nnpx tsc`)).toEqual(["npx"]);
    expect(runners(`echo "${body}" && npx tsc`)).toEqual(["npx"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("stops following scripts inside scripts after a few levels, without failing", () => {
    expect(() => analyze(`${"eval ".repeat(50)}npx prettier`, { cwd: project })).not.toThrow();
    expect(toolsBlocked("eval eval eval npx prettier")).toEqual(["prettier"]);
  });

  it("copes with quotes and substitutions that never close", () => {
    for (const command of ['npx "prettier', "npx 'prettier", "npx $(prettier", "npx `prettier", "npx ${prettier", "cat <<EOF\nnpx prettier", "(npx prettier", "npx prettier)"]) {
      expect(() => analyze(command, { cwd: project }), command).not.toThrow();
    }
  });
});
