#!/usr/bin/env node
// Prints the database tests that a commit range affects.
//
// Usage: node scripts/github/db-tests-by-impact.mjs [--direct] <from>..<to>
// Run it in the repo root. It also works from a folder inside the repo.
//
// An ork-build fix run uses it to run gate 3 on a few files instead of the whole suite, which takes about 22 minutes.
// It reads git diff --name-only <from>..<to> and prints ONE of these answers on stdout:
//   ALL     The full suite must run:
//           - a changed path is a database foundation: lib/db/, scripts/sql/, drizzle/, vitest.db.config.ts, vitest.config.ts,
//             lib/test-support/db-test/, a setup file that vitest.db.config.ts names (globalSetup or setupFiles), package.json,
//             package-lock.json, server-deps/package.json or server-deps/package-lock.json;
//           - default mode only: a setup file or a vitest config reaches a changed module through imports (they run for
//             every test, but no db test imports them), or more than half of all db tests are affected (the full suite then
//             costs about the same), or a source file cannot be read, so its imports are unknown.
//   a list  One db test path per line, sorted and unique:
//           - every changed *.db.test.ts that still exists,
//           - every *.db.test.ts in the same folder as a changed source file (a source file is not a test),
//           - every *.db.test.ts that imports a changed module. Default mode: directly or through any chain of imports.
//             With --direct: directly only.
//   NONE    No db test is affected.
//
// The default mode is transitive. It reads every tracked source file once and builds a reverse index: for each module key,
// the files that import it. Then it walks backwards from the changed files. A db test that the walk reaches is affected.
// A file is visited once, so a cycle in the graph ends. --direct keeps the first rule: the tests that import a changed
// module themselves, with no walk and no half rule. The default is always a superset of --direct.
//
// What counts as an import: a string in a source file that starts with @/, ./ or ../ and names a changed file. The
// extension is optional (.ts, .tsx, .mjs, .js, .cjs and the like), and a folder names its index file. So import,
// export from, require, import() and vi.mock all count. A removed or renamed module counts as changed, so a test that
// still imports it runs and fails, as it should. What it cannot see: an import whose path is built at run time.
//
// Plain path reads. A db test (*.db.test.ts only) also reads repo files by a plain path: a SQL file, a
// fixture, a route file for a source guard. The script parses the text of each db test (comments are skipped) and links
// the test to every tracked file or folder that a string names, from the repo root or from the folder of the test:
//   - a string literal with no ${}: "scripts/create-dashboard-views.sql", "audit-job.mjs", "fixtures/x.html";
//   - consecutive string arguments of a join or resolve call, joined with /: join(root, "e2e", "helpers", "x.ts");
//   - a folder links every tracked file under it: "app/api/v1/x/[id]" or join(__dirname, "fixtures");
//   - a template literal links its static folder prefix: `app/api/${name}/route.ts` links app/api;
//   - a string that starts with ./ or ../ links a data file (not a source file: the import rule has that one);
//   - not linked: a bare top folder ("app", "lib"), and a folder by a single segment literal ("users" is a word).
// A link is an extra edge from the target (keyed by moduleKey) to the test, so a linked source file (a spawned script
// or job) continues the walk: a change to a file that audit-job.mjs imports reaches the test that spawns it. --direct
// keeps the links to a changed file itself. A removed file counts as changed, so its readers run and fail.
// What the parser cannot see goes in DECLARED_READS (test path to the paths or folders it reads, with a reason), for
// example the walk of app/, lib/ and components/ in a source guard test. unlinkedReads is the guard that
// scripts/github/db-tests-by-impact.test.ts runs on the real repo: it lists a db test that calls a file read API and
// has no link (and is not declared or exempt), and a path-like string that names no tracked file or folder.
//
// The scan covers every tracked *.db.test.ts that vitest.db.config.ts includes, also one in the repo root. A db test
// can load a .js or .cjs file with createRequire, so .js and .cjs count as source.
//
// Exit 0 for the three answers, 1 when git or a file fails, 2 for a usage error. An error prints nothing on stdout, and
// the caller then runs the full suite. A success prints nothing on stderr.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const USAGE = "Usage: node scripts/github/db-tests-by-impact.mjs [--direct] <from>..<to>";

// A changed path under one of these folders, or equal to one of these files, affects every db test.
export const FOUNDATION_PREFIXES = ["lib/db/", "scripts/sql/", "drizzle/", "lib/test-support/db-test/"];
export const FOUNDATION_FILES = [
  "vitest.db.config.ts",
  "vitest.config.ts",
  "package.json",
  "package-lock.json",
  "server-deps/package.json",
  "server-deps/package-lock.json",
];

// The same folders that vitest.db.config.ts leaves out of a run. A path that vitest would not run must never be printed,
// because vitest exits with 1 when a filter matches no file.
const EXCLUDED_ROOTS = ["e2e", ".next", ".garden"];

const SOURCE_FILE = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts)$/;
const TEST_FILE = /\.(?:test|spec)\.(?:tsx?|jsx?|mjs|cjs|mts|cts)$/;
const DB_TEST_FILE = /\.db\.test\.ts$/;

// A string that starts with @/, ./ or ../ (or is . or ..). Used on the text of a source file.
const LOCAL_SPECIFIER = /(["'`])((?:@\/|\.{1,2}\/)[^"'`\r\n]*|\.{1,2})\1/g;

const ALL = { all: true, files: [] };

export const isDbTest = (file) => DB_TEST_FILE.test(file);
export const isSourceFile = (file) => SOURCE_FILE.test(file) && !TEST_FILE.test(file);

function isExcluded(file) {
  const parts = file.split("/");
  return EXCLUDED_ROOTS.includes(parts[0]) || parts.slice(0, -1).includes("node_modules");
}

/** The range text when it is <from>..<to> (or <from>...<to>) with plain revisions, else null. A revision never starts with a dash. */
export function parseRange(text) {
  const match = /^([^\s.-][^\s]*?)(\.\.\.?)([^\s-][^\s]*)$/.exec(text ?? "");
  return match ? text : null;
}

/**
 * The options of a command line: { range, direct }, or { help: true }, or null for a usage error. --direct goes before or
 * after the range. The range is the one other argument.
 */
export function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  const rest = argv.filter((arg) => arg !== "--direct");
  const range = rest.length === 1 ? parseRange(rest[0]) : null;
  return range ? { range, direct: rest.length < argv.length } : null;
}

/** The test setup files that the text of vitest.db.config.ts names (globalSetup and setupFiles), as paths from the repo root. */
export function setupFilesOf(configText) {
  const files = new Set();
  for (const named of configText.matchAll(/\b(?:globalSetup|setupFiles)\s*:\s*(\[[^\]]*\]|"[^"]*"|'[^']*'|`[^`]*`)/g)) {
    for (const literal of named[1].matchAll(/(["'`])([^"'`\r\n]+)\1/g)) {
      const file = path.posix.normalize(literal[2]);
      if (!file.startsWith("..") && !path.posix.isAbsolute(file)) files.add(file);
    }
  }
  return files;
}

export function isFoundation(file, setupFiles) {
  return FOUNDATION_PREFIXES.some((prefix) => file.startsWith(prefix)) || FOUNDATION_FILES.includes(file) || setupFiles.has(file);
}

/**
 * The key that a file and an import of it share: the path from the repo root, without a source extension and without a
 * trailing /index. So lib/auth/index.ts and "@/lib/auth" and "@/lib/auth/index" have the key lib/auth.
 */
export function moduleKey(file) {
  return file.replace(SOURCE_FILE, "").replace(/\/index$/, "");
}

/** The strings of a source file that start with @/, ./ or ../, as they are written. */
export function localSpecifiers(text) {
  const found = new Set();
  for (const match of text.matchAll(LOCAL_SPECIFIER)) found.add(match[2]);
  return found;
}

/** The key of the file that an import written in importer names. */
function specifierKey(importer, specifier) {
  const clean = specifier.split(/[?#]/)[0];
  const target = clean.startsWith("@/") ? clean.slice(2) : path.posix.join(path.posix.dirname(importer), clean);
  return moduleKey(path.posix.normalize(target));
}

// What a db test reads that the parser cannot see: test path to { reads, why }. A read is a tracked file or a
// tracked folder (a folder links every tracked file under it, also a bare top folder, which a plain string never does).
export const DECLARED_READS = {
  // SAMPLE entry (the tests of this script use it). Replace it with the db tests of the project that read files in a way
  // the parser cannot see.
  "lib/guards/source-guard.db.test.ts": {
    reads: ["app", "lib", "components"],
    why: "a source guard: walks app/, lib/ and components/ with readdirSync and reads every file",
  },
};

// A db test that calls a read API and has no link, on purpose: test path to the reason.
export const EXEMPT_READS = {
  // "lib/x/y.db.test.ts": "reads a file that the code under test wrote at run time, not a repo file",
};

// One API call in a db test that names no linked file, on purpose: [test path, the API, a part of the call's argument text,
// the reason]. A call is exempt only when it is a call of that API in that test and its arguments (the token
// values joined by one space, for example "psql [ --version ]") hold the part. Any other call of the test is still checked.
export const EXEMPT_CALLS = [
  // ["scripts/sql/0001-first.db.test.ts", "spawnSync", "--version", "the psql --version probe: it runs no repo file"],
];

// A path-like string in a db test that names no tracked file, on purpose: [test path, the string, the reason].
export const EXEMPT_LITERALS = [
  // ["lib/x/y.db.test.ts", "guard.sql", "a file name that the test writes to a temp folder"],
];

const READ_APIS = new Set(["readFileSync", "readFile", "readdirSync", "readdir", "statSync", "existsSync", "createReadStream", "createRequire", "open", "openSync"]);
const SPAWN_APIS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);
// Names that a test or a regex also uses: they count only when imported from fs or child_process, or called on fs or cp
const AMBIGUOUS_APIS = new Set(["open", "exec", "fork"]);

/** The tokens of the right side of each "const NAME = ..." (to the next depth 0 semicolon): a Map from NAME to the tokens. */
function initializers(tokens) {
  const map = new Map();
  for (let i = 0; i + 3 < tokens.length; i++) {
    if (!(tokens[i].kind === "ident" && ["const", "let", "var"].includes(tokens[i].value) && tokens[i + 1].kind === "ident")) continue;
    if (!(tokens[i + 2].kind === "punct" && tokens[i + 2].value === "=")) continue;
    const body = [];
    let depth = 0;
    for (let j = i + 3; j < tokens.length && body.length < 80; j++) {
      const t = tokens[j];
      if (t.kind === "punct" && "([{".includes(t.value)) depth++;
      else if (t.kind === "punct" && ")]}".includes(t.value)) depth--;
      else if (t.kind === "punct" && t.value === ";" && depth <= 0) break;
      body.push(t);
    }
    map.set(tokens[i + 1].value, body);
  }
  return map;
}

/** The tokens with each identifier that has a const initializer followed by that initializer (up to 3 levels). */
function expandIdentifiers(tokens, inits, level = 0) {
  if (level >= 3) return tokens;
  const out = [];
  for (const t of tokens) {
    out.push(t);
    if (t.kind === "ident" && inits.has(t.value)) out.push(...expandIdentifiers(inits.get(t.value), inits, level + 1));
  }
  return out;
}

const FS_MODULE = /^(?:node:)?(?:fs|fs\/promises|child_process)$/;
const FS_DEFAULT_NAMES = ["fs", "fsp", "cp", "childProcess"];

/**
 * How a test text binds fs and child_process: imported (local name to the name it has in the module, for "import { exec as
 * run }" and "const { exec: run } = require(...)") and bindings (names that hold the whole module or fs.promises).
 */
function fsBindings(text) {
  const imported = new Map();
  const bindings = new Set(FS_DEFAULT_NAMES);
  const specifiers = (list, separator) => {
    for (const part of list.split(",")) {
      const [original, local] = part.trim().split(separator).map((word) => word.trim());
      if (!original) continue;
      imported.set(local || original, original);
      if (original === "promises") bindings.add(local || original);
    }
  };
  const mod = String.raw`["'](?:node:)?(?:fs|fs/promises|child_process)["']`;
  for (const m of text.matchAll(new RegExp(String.raw`import\s*\{([^}]*)\}\s*from\s*${mod}`, "g"))) specifiers(m[1], /\s+as\s+/);
  for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*${mod}\s*\)`, "g"))) specifiers(m[1], /\s*:\s*/);
  for (const m of text.matchAll(new RegExp(String.raw`import\s+(?:\*\s+as\s+)?(\w+)\s+from\s*${mod}`, "g"))) bindings.add(m[1]);
  for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*${mod}\s*\)`, "g"))) bindings.add(m[1]);
  return { imported, bindings };
}

/** Does the member chain before tokens[i] ("fs.promises.", "cp.", "require(\"child_process\").") start at fs or child_process? */
function chainStartsAtFs(tokens, i, bindings) {
  let j = i - 1;
  while (tokens[j]?.kind === "punct" && tokens[j].value === ".") {
    const prev = tokens[j - 1];
    if (prev?.kind === "ident") {
      if (tokens[j - 2]?.kind === "punct" && tokens[j - 2].value === ".") j -= 2;
      else return bindings.has(prev.value);
    } else if (prev?.kind === "punct" && prev.value === ")") {
      const mod = tokens[j - 2];
      return tokens[j - 4]?.value === "require" && mod?.kind === "str" && FS_MODULE.test(mod.value);
    } else return false;
  }
  return false;
}

/** Is tokens[i] a call of a file read or spawn API? */
function isApiCall(tokens, i, { imported, bindings }) {
  const t = tokens[i];
  if (!(t.kind === "ident" && tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(")) return false;
  const before = tokens[i - 1];
  const isMember = before?.kind === "punct" && before.value === ".";
  // a name that an import or a require gives another name counts as the API it stands for
  const api = !isMember && imported.has(t.value) ? imported.get(t.value) : t.value;
  if (!(READ_APIS.has(api) || SPAWN_APIS.has(api))) return false;
  if (!AMBIGUOUS_APIS.has(api)) return true;
  if (isMember) return chainStartsAtFs(tokens, i, bindings);
  return imported.has(t.value);
}
// A string that ends in one of these is path-like
const PATH_EXTENSIONS = /[\w\])]\.(?:tsx?|jsx?|mjs|cjs|mts|cts|json|sql|html|md|sh|css|ya?ml)$/;

/**
 * The tokens of a JavaScript or TypeScript text, enough to find strings and calls: { kind: "str", value, dynamic } (a
 * template literal with ${} has its static prefix as value and dynamic true), { kind: "ident", value } and { kind: "punct",
 * value }. Comments and regular expression literals are skipped, so an apostrophe in a comment starts no string.
 */
export function tokenize(text) {
  const tokens = [];
  const n = text.length;
  const regexAllowed = () => {
    const last = tokens[tokens.length - 1];
    if (!last) return true;
    if (last.kind === "punct") return !")]}".includes(last.value);
    return last.kind === "ident" && ["return", "typeof", "case", "in", "of", "void", "delete"].includes(last.value);
  };
  let i = 0;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? n : end;
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
    } else if (c === "/" && regexAllowed()) {
      let inClass = false;
      i++;
      while (i < n && text[i] !== "\n") {
        const ch = text[i++];
        if (ch === "\\") i++;
        else if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) break;
      }
      while (i < n && /[a-z]/.test(text[i])) i++;
      tokens.push({ kind: "regex", value: "" });
    } else if (c === '"' || c === "'") {
      let value = "";
      i++;
      while (i < n && text[i] !== c && text[i] !== "\n") {
        if (text[i] === "\\") i++;
        value += text[i] ?? "";
        i++;
      }
      i++;
      tokens.push({ kind: "str", value, dynamic: false });
    } else if (c === "`") {
      let value = "";
      let dynamic = false;
      i++;
      while (i < n && text[i] !== "`") {
        if (text[i] === "\\") {
          i += 2;
        } else if (text[i] === "$" && text[i + 1] === "{") {
          dynamic = true;
          let depth = 0;
          do {
            if (text[i] === "{") depth++;
            else if (text[i] === "}") depth--;
            i++;
          } while (i < n && depth > 0);
        } else {
          if (!dynamic) value += text[i];
          i++;
        }
      }
      i++;
      tokens.push({ kind: "str", value, dynamic });
    } else if (/[A-Za-z0-9_$]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(text[i])) i++;
      tokens.push({ kind: "ident", value: text.slice(start, i) });
    } else {
      tokens.push({ kind: "punct", value: c });
      i++;
    }
  }
  return tokens;
}

/** The tokens of the arguments of the call whose "(" is at tokens[open], split at depth 0 commas. */
function callArguments(tokens, open) {
  const args = [[]];
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "punct" && "([{".includes(t.value)) {
      if (++depth === 1) continue;
    } else if (t.kind === "punct" && ")]}".includes(t.value)) {
      if (--depth === 0) break;
    } else if (t.kind === "punct" && t.value === "," && depth === 1) {
      args.push([]);
      continue;
    }
    args[args.length - 1].push(t);
  }
  return args;
}

/**
 * The strings of a db test text that may name a repo path, as { value, kind }: "literal" (a string with no ${}),
 * "template" (the static folder prefix of a template literal) and "call" (consecutive string arguments of a join or
 * resolve call, joined with /, one candidate for each run).
 */
export function pathCandidates(text) {
  return candidatesOfTokens(tokenize(text));
}

function candidatesOfTokens(tokens) {
  const found = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "str" && !t.dynamic) found.push({ value: t.value, kind: "literal" });
    else if (t.kind === "str" && t.value.includes("/")) found.push({ value: t.value.slice(0, t.value.lastIndexOf("/")), kind: "template" });
    if (t.kind === "ident" && (t.value === "join" || t.value === "resolve") && tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(") {
      let run = [];
      for (const arg of [...callArguments(tokens, i + 1), []]) {
        if (arg.length === 1 && arg[0].kind === "str" && !arg[0].dynamic) {
          run.push(arg[0].value);
          continue;
        }
        if (run.length > 0) found.push({ value: run.join("/"), kind: "call" });
        run = [];
      }
    }
  }
  return found;
}

/** The tracked files and the folders above them: { files: Set, dirs: Map of a folder to the files under it }. */
function knownPaths(paths) {
  const files = new Set(paths);
  const dirs = new Map();
  for (const file of files) {
    const parts = file.split("/");
    for (let end = 1; end < parts.length; end++) {
      const dir = parts.slice(0, end).join("/");
      let list = dirs.get(dir);
      if (!list) dirs.set(dir, (list = []));
      list.push(file);
    }
  }
  return { files, dirs };
}

/**
 * What one candidate names, for the test in testDir: { exists, links }. exists: a tracked file or folder, from the repo
 * root or from testDir. links: the tracked files to link (a folder gives all files under it).
 */
function resolveCandidate(candidate, testDir, known) {
  const none = { exists: false, links: [] };
  const value = candidate.value;
  if (!value || /\s/.test(value) || value.includes("://") || value.startsWith("@/") || value.startsWith("/")) return none;
  const relative = value.startsWith("./") || value.startsWith("../");
  const folderOk = candidate.kind === "call" || (!relative && value.includes("/"));
  const result = { exists: false, links: [] };
  for (const base of relative ? [testDir] : ["", testDir]) {
    const target = path.posix.normalize(base ? path.posix.join(base, value) : value).replace(/\/+$/, "");
    if (!target || target === "." || target.startsWith("..")) continue;
    if (known.files.has(target)) {
      result.exists = true;
      // a source file by ./ or ../ is an import: the import rule links it
      if (!(relative && SOURCE_FILE.test(target))) result.links.push(target);
    } else if (known.dirs.has(target)) {
      result.exists = true;
      const bareTopFolder = base === "" && !target.includes("/");
      if (folderOk && !bareTopFolder) result.links.push(...known.dirs.get(target));
    }
  }
  return result;
}

const dbTestsOf = (tracked) => tracked.filter((file) => isDbTest(file) && !isExcluded(file));

/**
 * The plain path links of the db tests: a Map from a db test to the Set of tracked files that it reads (see the header).
 * extraKnown are paths that are not tracked now but count as files, for example a removed file of the change.
 */
export function plainPathLinks(root, tracked, extraKnown = []) {
  const known = knownPaths([...tracked, ...extraKnown]);
  const links = new Map();
  for (const test of dbTestsOf(tracked)) {
    let text;
    try {
      text = readFileSync(path.join(root, test), "utf8");
    } catch {
      continue; // an unreadable db test is selected by the callers
    }
    const found = new Set();
    for (const candidate of pathCandidates(text)) {
      for (const file of resolveCandidate(candidate, path.posix.dirname(test), known).links) found.add(file);
    }
    for (const read of DECLARED_READS[test]?.reads ?? []) {
      for (const file of known.files.has(read) ? [read] : (known.dirs.get(read) ?? [])) found.add(file);
    }
    if (found.size > 0) links.set(test, found);
  }
  return links;
}

/**
 * The guard: what the links of plainPathLinks do not cover, as { test, problem } rows. An empty list is the
 * goal. Two kinds of row:
 *  - a call of a file read or spawn API (readFileSync, readdirSync, existsSync, createRequire, open, spawn, exec, fork and
 *    the like) whose arguments name no file that is linked to the test, in a db test with no DECLARED_READS entry and no
 *    EXEMPT_READS entry: a change to the file it reads would select nothing;
 *  - a path-like string (it starts with a tracked top folder and /, or ends in a file extension, with no whitespace and no
 *    scheme, and it does not start with @/, ./, ../, / or -) that names no tracked file or folder and is not in
 *    EXEMPT_LITERALS. A tail counts as naming a file when a tracked file that ends with it is linked to the test.
 */
export function unlinkedReads(root, tracked, exemptCalls = EXEMPT_CALLS, usedExemptions = new Set()) {
  const known = knownPaths(tracked);
  const links = plainPathLinks(root, tracked);
  const topFolders = new Set(tracked.filter((file) => file.includes("/")).map((file) => file.split("/")[0]));
  const rows = [];
  const seen = new Set();
  const report = (test, problem) => {
    if (seen.has(`${test}\0${problem}`)) return;
    seen.add(`${test}\0${problem}`);
    rows.push({ test, problem });
  };
  for (const test of dbTestsOf(tracked)) {
    let text;
    try {
      text = readFileSync(path.join(root, test), "utf8");
    } catch {
      continue;
    }
    const tokens = tokenize(text);
    const testDir = path.posix.dirname(test);
    const linked = links.get(test) ?? new Set();
    const inits = initializers(tokens);
    const bound = fsBindings(text);
    // Each read or spawn call must hold a candidate that links a file to this test (a test with one link is not enough)
    if (!(test in DECLARED_READS) && !(test in EXEMPT_READS)) {
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (!isApiCall(tokens, i, bound)) continue;
        const argumentTokens = callArguments(tokens, i + 1).flat();
        const argumentText = argumentTokens.map((token) => token.value).join(" ");
        const exemptRow = exemptCalls.findIndex(([exemptTest, api, part]) => exemptTest === test && api === t.value && argumentText.includes(part));
        if (exemptRow >= 0) {
          usedExemptions.add(exemptRow);
          continue;
        }
        const inCall = candidatesOfTokens(expandIdentifiers(argumentTokens, inits));
        const hasLink = inCall.some((candidate) => resolveCandidate(candidate, testDir, known).links.some((file) => linked.has(file)));
        if (!hasLink) report(test, `calls ${t.value}( with no tracked file or folder named by a plain path in its arguments`);
      }
    }
    for (const { value, kind } of pathCandidates(text)) {
      if (kind !== "literal" || /\s/.test(value) || value.includes("://") || /^(?:@\/|\.{1,2}\/|[/-])/.test(value)) continue;
      const pathLike = topFolders.has(value.split("/")[0]) && value.includes("/") ? true : PATH_EXTENSIONS.test(value) && !value.includes("@");
      if (!pathLike || resolveCandidate({ value, kind }, testDir, known).exists) continue;
      // a tail counts only when a file that ends with it is linked to this test
      if (tracked.some((file) => file.endsWith(`/${value}`) && linked.has(file))) continue;
      if (EXEMPT_LITERALS.some(([exemptTest, literal]) => exemptTest === test && literal === value)) continue;
      report(test, `the path-like string ${JSON.stringify(value)} names no tracked file or folder`);
    }
  }
  return rows;
}

/**
 * The reverse index of the import graph: a Map from a module key to the Set of files that import it. links (the plain path
 * links of the db tests) add one edge from the key of each linked file to its db test. A file that cannot be read has
 * unknown imports, so it is listed in unreadable.
 */
export function importerIndex(root, files, links = new Map()) {
  const importers = new Map();
  const unreadable = [];
  const add = (key, file) => {
    let set = importers.get(key);
    if (!set) importers.set(key, (set = new Set()));
    set.add(file);
  };
  for (const [test, targets] of links) {
    for (const target of targets) add(moduleKey(target), test);
  }
  for (const file of files) {
    let text;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      unreadable.push(file);
      continue;
    }
    for (const specifier of localSpecifiers(text)) add(specifierKey(file, specifier), file);
  }
  return { importers, unreadable };
}

/**
 * The files that reach one of the start keys through any chain of imports, walking the index backwards. A file is visited
 * once, so a cycle ends.
 */
export function reachedFrom(startKeys, importers) {
  const reached = new Set();
  const seen = new Set(startKeys);
  const queue = [...startKeys];
  while (queue.length > 0) {
    const key = queue.pop();
    for (const file of importers.get(key) ?? []) {
      if (reached.has(file)) continue;
      reached.add(file);
      const next = moduleKey(file);
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return reached;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

const nulList = (text) => text.split("\0").filter(Boolean);

/**
 * The answer for a range: { all: true, files: [] } when the full suite must run, else { all: false, files } with the
 * db test paths, sorted and unique (an empty list means none is affected). direct: true keeps the first rule.
 */
export function dbTestsByImpact({ range, cwd = process.cwd(), direct = false }) {
  const root = git(["rev-parse", "--show-toplevel"], cwd).trim();
  // --no-renames lists the old path of a rename as removed and the new path as added, so an import of the old path is found
  const changed = nulList(git(["diff", "--name-only", "--no-renames", "-z", range, "--"], root));
  const tracked = nulList(git(["ls-files", "-z"], root));
  return selectDbTests({ root, changed, tracked, direct });
}

/**
 * The pure part of dbTestsByImpact: the answer for a list of changed paths, with no git call. root is the repo root on disk,
 * tracked the tracked paths (git ls-files), changed the changed paths (also removed ones).
 */
export function selectDbTests({ root, changed, tracked, direct = false }) {
  const configPath = path.join(root, "vitest.db.config.ts");
  const setupFiles = setupFilesOf(existsSync(configPath) ? readFileSync(configPath, "utf8") : "");
  if (changed.some((file) => isFoundation(file, setupFiles))) return ALL;
  if (changed.length === 0) return { all: false, files: [] };

  const dbTests = dbTestsOf(tracked);
  const dbTestSet = new Set(dbTests);
  const selected = new Set();

  // 1. A changed db test that still exists
  for (const file of changed) {
    if (dbTestSet.has(file) && existsSync(path.join(root, file))) selected.add(file);
  }

  // 2. The db tests in the folder of a changed source file
  const sourceFolders = new Set(changed.filter(isSourceFile).map((file) => path.posix.dirname(file)));
  for (const test of dbTests) {
    if (sourceFolders.has(path.posix.dirname(test))) selected.add(test);
  }

  // 3. The db tests that import a changed module, or read a changed file by a plain path
  const changedKeys = new Set(changed.map(moduleKey));
  const links = plainPathLinks(root, tracked, changed);
  if (direct) {
    // A file that cannot be read is selected: better one test too many.
    for (const test of dbTests) {
      if (selected.has(test)) continue;
      let text;
      try {
        text = readFileSync(path.join(root, test), "utf8");
      } catch {
        selected.add(test);
        continue;
      }
      if ([...(links.get(test) ?? [])].some((target) => changedKeys.has(moduleKey(target)))) {
        selected.add(test);
        continue;
      }
      for (const specifier of localSpecifiers(text)) {
        if (changedKeys.has(specifierKey(test, specifier))) {
          selected.add(test);
          break;
        }
      }
    }
    return { all: false, files: [...selected].sort() };
  }

  // 3. Default: directly or through any chain of imports. A db test that cannot be read is selected, as above. Another source
  // file that cannot be read has unknown imports, so the full suite runs.
  const { importers, unreadable } = importerIndex(root, tracked.filter((file) => SOURCE_FILE.test(file)), links);
  for (const file of unreadable) {
    if (!dbTestSet.has(file)) return ALL;
    selected.add(file);
  }
  // A setup file and the vitest configs run for every test, but no db test imports them: reaching one means the full suite
  const everyTest = new Set([...setupFiles, "vitest.db.config.ts", "vitest.config.ts"]);
  for (const file of reachedFrom(changedKeys, importers)) {
    if (everyTest.has(file)) return ALL;
    if (dbTestSet.has(file)) selected.add(file);
  }
  // More than half of the db tests: the full suite costs about the same
  if (selected.size * 2 > dbTests.length) return ALL;
  return { all: false, files: [...selected].sort() };
}

export function formatAnswer(answer) {
  if (answer.all) return "ALL";
  return answer.files.length > 0 ? answer.files.join("\n") : "NONE";
}

function main(argv) {
  const options = parseArgs(argv);
  if (options?.help) {
    console.log(USAGE);
    return 0;
  }
  if (!options) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(formatAnswer(dbTestsByImpact({ range: options.range, direct: options.direct })));
    return 0;
  } catch (error) {
    const text = String(error?.stderr || error?.message || error).trim();
    console.error(`Error: ${text.split("\n")[0]}`);
    return 1;
  }
}

// exitCode, not process.exit: a long list on a pipe must be written out before the process ends
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) process.exitCode = main(process.argv.slice(2));
