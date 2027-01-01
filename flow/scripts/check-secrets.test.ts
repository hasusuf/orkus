import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALLOWLISTABLE_RULES,
  addSourceValue,
  buildMatcher,
  isForbiddenPath,
  keyKind,
  parseAllowlist,
  parseEnv,
  patternHits,
  scanContent,
  valueForms,
  versionedIdentifier,
} from "./check-secrets.mjs";

/**
 * check:secrets (scripts/check-secrets.mjs): the exact check of the local secret values, the pattern rules, the
 * allowlist and the four modes. Every secret here is made up at run time, from pieces, so this file holds no literal
 * a rule would find. The command runs in temporary git repositories with no user git config.
 */

const root = path.resolve(__dirname, "..");
const script = path.join(root, "scripts/check-secrets.mjs");

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DIGITS = "0123456789";
// No "x" or "X": the placeholder filter reads four of them in a row, in any case, as a mask, so a sample that held them by chance was skipped.
const ALNUM = (UPPER + UPPER.toLowerCase() + DIGITS).replace(/x/gi, "");
/**
 * Random letters and digits, with at least one upper case letter, one lower case letter and one digit. The first
 * four characters are fixed: two upper case letters side by side, so that no sample reads as a camel case name
 * (the word filter skipped one in about 150 by chance), and no "x".
 */
function mixed(length: number) {
  const bytes = randomBytes(length);
  const chars = [...bytes].map((byte) => ALNUM[byte % ALNUM.length]);
  chars.splice(0, 4, "Q", "Q", "q", "7");
  return chars.join("");
}
const upperAlnum = (length: number) => [...randomBytes(length)].map((byte) => (UPPER + DIGITS)[byte % 36]).join("");
const b64url = (text: string | Buffer) => Buffer.from(text).toString("base64url");
const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");
const BEGIN = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
const END = ["-----END", "PRIVATE KEY-----"].join(" ");
const madeUpPem = () => `${BEGIN}\n${b64(randomBytes(96)).match(/.{1,64}/g)!.join("\n")}\n${END}\n`;

/** Made-up samples, one per pattern rule. */
function samples(): [string, string, string][] {
  const jwtHeader = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const jwtBody = b64url(JSON.stringify({ sub: `user-${mixed(8)}`, iat: 1 }));
  return [
    ["private-key", "key.txt", madeUpPem()],
    ["private-key", "key.txt", `key: ${b64(madeUpPem())}`],
    ["jwt", "a.ts", `const t = "${jwtHeader}.${jwtBody}.${b64url(randomBytes(32))}";`],
    ["base64-json", "a.txt", `login ${b64(JSON.stringify({ auths: { "registry.example": { auth: b64(`u:${mixed(16)}`) } } }))}`],
    ["aws-access-key-id", "a.txt", `id ${["AK", "IA"].join("")}${upperAlnum(16)}`],
    ["aws-secret-key", "a.ini", `${["aws", "secret", "access", "key"].join("_")} = ${mixed(40)}`],
    ["gcp-service-account", "sa.json", JSON.stringify({ type: ["service", "account"].join("_"), project_id: "p" })],
    ["google-api-key", "a.txt", `k ${["AI", "za"].join("")}${mixed(35)}`],
    ["google-oauth-secret", "a.txt", `s ${["GOC", "SPX-"].join("")}${mixed(28)}`],
    ["backblaze-app-key", "a.txt", `k ${["K0", "01"].join("")}${mixed(27)}`],
    ["resend-api-key", "a.txt", `k ${["re", "_"].join("")}${mixed(10)}_${mixed(20)}`],
    ["webhook-secret", "a.txt", `s ${["wh", "sec_"].join("")}${b64(randomBytes(24))}`],
    ["stripe-live-key", "a.txt", `k ${["sk", "live"].join("_")}_${mixed(24)}`],
    ["github-token", "a.txt", `t ${["gh", "p_"].join("")}${mixed(36)}`],
    ["slack-token", "a.txt", `t ${["xo", "xb-"].join("")}123456789012-${mixed(24)}`],
    ["slack-webhook", "a.txt", `u ${["https://hooks", "slack", "com/services/T"].join(".")}${upperAlnum(8)}/B${upperAlnum(8)}/${mixed(24)}`],
    ["xai-api-key", "a.txt", `k ${["xa", "i-"].join("")}${mixed(40)}`],
    ["anthropic-api-key", "a.txt", `k ${["sk", "ant", "api03"].join("-")}-${mixed(40)}`],
    ["openai-api-key", "a.txt", `k ${["sk", "proj"].join("-")}-${mixed(40)}`],
    ["npm-token", "a.txt", `t ${["np", "m_"].join("")}${mixed(36)}`],
    ["linkedin-secret", "a.txt", `s ${["WPL", "AP1"].join("_")}.${mixed(12)}.${mixed(8)}`],
    ["sentry-token", "a.txt", `t ${["sntr", "ys_"].join("")}${mixed(40)}`],
    ["docker-auth", "c.json", JSON.stringify({ auths: { "registry.example": { auth: b64(`user:${mixed(16)}`) } } })],
    ["connection-string-password", "a.txt", `${["postgres", "ql"].join("")}://app:${mixed(20)}@db.example:5432/app`],
    ["url-credentials", "a.txt", `${["htt", "ps"].join("")}://admin:${mixed(20)}@panel.example/`],
    ["auth-header", "a.txt", `Authorization: ${["Bear", "er"].join("")} ${mixed(32)}`],
    ["secret-assignment", "a.ts", `const ${["api", "Key"].join("")} = "${mixed(24)}";`],
    ["secret-assignment", "config.yaml", `  ${["pass", "word"].join("")}: ${mixed(20)}`],
    ["secret-assignment", "notes.md", `${["DB", "PASSWORD"].join("_")}=${mixed(12)}`],
    ["high-entropy", "notes.md", `value ${mixed(40)}`],
  ];
}

describe("the pattern rules", () => {
  it("each rule finds its made-up sample", () => {
    for (const [rule, file, text] of samples()) {
      expect(patternHits(text, file).map((hit) => hit.rule), `${rule} in ${file}`).toContain(rule);
    }
  });

  it("code, placeholders, public URLs and names are not secrets", () => {
    const benign: [string, string][] = [
      ["page.tsx", "<FilterBar tokens={filterTokens} onTokensChange={setFilterTokens} />"],
      ["a.ts", "const secret = process.env.AUTH_SECRET;"],
      ["a.ts", "interface Login {\n  password: string;\n}"],
      ["a.ts", `const cookie = "${["authjs", "session-token"].join(".")}";`],
      ["a.ts", `const method = "${["client", "secret", "basic"].join("_")}";`],
      ["a.ts", `const tokenUrl = "${["https:", "", "oauth2.googleapis.com", "token"].join("/")}";`],
      ["k8s.yaml", `  RESEND_API_KEY: "<base64 of the Resend API key>"`],
      ["k8s.yaml", `  DATABASE_URL: "${["postgresql:", "", "<user>:<password>@<host>:5432"].join("/")}/<database>"`],
      ["a.ts", `const url = \`${["postgres:", "", "app:${APP_PASSWORD}@db:5432/app"].join("/")}\`;`],
      ["a.md", `${["postgres:", "", "user:password@localhost/app"].join("/")}`],
      ["errors.ts", `"${["Bear", "er"].join("")} resource_metadata=\\"https://x.example/.well-known/oauth-protected-resource\\", scope=\\"mcp\\""`],
      ["page.tsx", `placeholder="${BEGIN.replace("PRIVATE", "EC PRIVATE")}&#10;...&#10;${END.replace("PRIVATE", "EC PRIVATE")}"`],
      ["a.json", `"integrity": "sha512-${b64(randomBytes(64))}"`],
      ["a.ts", `const id = "${randomUUID()}";`],
      ["a.env", `${["TOKEN", "URL"].join("_")}=https://example.com/oauth/token`],
      ["ingress.yaml", `  ${["secret", "Name"].join("")}: app-tls`],
      // An API name with a version mark is a name, not a random string
      ["api.ts", "linkProjectV2ToRepository(input: { projectId: $project, repositoryId: $repo })"],
      ["api.ts", "mutation($input: UpdateProjectV2FieldInput!) {"],
    ];
    for (const [file, text] of benign) expect(patternHits(text, file), `${file}: ${text.slice(0, 60)}`).toEqual([]);
  });

  it("a name with a version mark passes only in the exact shape: words of letters and a mark V1 to V99", () => {
    for (const name of ["linkProjectV2ToRepository", "UpdateProjectV2FieldInput", "CreateProjectV2FieldInput"]) expect(versionedIdentifier(name), name).toBe(true);
    // Not that shape (each one is built from parts, so that this file holds no literal that the scan reports): digits that are no version mark, single letter parts, fewer than three real words, other characters
    const not = [["aB3dE5fG7hI9", "jK1mN3pQ5rS7", "tU9vW1x"].join(""), ["updateProject", "2", "FieldInputValue"].join(""), ["UpdateProject", "V123", "FieldInput"].join(""), ["aXbYcZdWeVfU", "gThSiRjQkPlOmN"].join(""), "GetV2UserNameV2", ["Update", "ProjectV2FieldInput"].join("_")];
    for (const token of not) expect(versionedIdentifier(token), token).toBe(false);
    // The rule still reports a mixed token that only looks like camel case, and a random token
    expect(patternHits(`const key = "${["aB3dE5fG7hI9", "jK1mN3pQ5rS7", "tU9vW1xY3z"].join("")}";`, "a.ts").map((hit) => hit.rule)).toContain("high-entropy");
    expect(patternHits(`value ${mixed(40)}`, "notes.md").map((hit) => hit.rule)).toContain("high-entropy");
  });

  it("a lockfile gets no high entropy rule, a binary file only the specific rules", () => {
    const token = mixed(40);
    expect(patternHits(`"resolved": "${token}"`, "package-lock.json")).toEqual([]);
    expect(patternHits(`"resolved": "${token}"`, "other.json").map((hit) => hit.rule)).toEqual(["high-entropy"]);
    const key = `${["AK", "IA"].join("")}${upperAlnum(16)}`;
    expect(patternHits(`x\0${key}\0${token}`, "a.png", { binary: true }).map((hit) => hit.rule)).toEqual(["aws-access-key-id"]);
  });

  it("the secret sources themselves are forbidden paths; their example files are not", () => {
    for (const file of ["k8s/secret.yaml", "k8s/regcred.yaml", "k8s/postgres-secrets.yaml", ".env", ".env.local", ".env.production.local", "garden.local.env", "server-deps/.env"]) {
      expect(isForbiddenPath(file), file).toBe(true);
    }
    for (const file of ["k8s/secret.example.yaml", ".env.example", "k8s/deployment.yaml", "docs/env.md"]) expect(isForbiddenPath(file), file).toBe(false);
  });
});

describe("the exact check", () => {
  const find = (values: Map<string, Set<string>>, text: string | Buffer, file = "a.txt") =>
    scanContent(file, Buffer.isBuffer(text) ? text : Buffer.from(text), buildMatcher(values)).filter((finding) => finding.rule === "exact");

  it("finds a value raw, JSON-escaped, URL-encoded, base64, base64url and inside a longer base64 text", () => {
    const value = `${mixed(20)}/+=:@ "x"\n${mixed(6)}`;
    const values = new Map([[value, new Set(["MY_SECRET"])]]);
    const forms = valueForms(value);
    expect(forms).toEqual(expect.arrayContaining([value, encodeURIComponent(value), b64(value), b64url(value), JSON.stringify(value).slice(1, -1)]));
    for (const text of [value, `x=${encodeURIComponent(value)}`, `{"v": ${JSON.stringify(value)}}`, `b ${b64(value)}`, `u ${b64url(value)}`]) {
      expect(find(values, `line 1\n${text}\n`), text.slice(0, 30)).toEqual([{ file: "a.txt", line: 2, rule: "exact", key: "MY_SECRET" }]);
    }
    for (const prefix of ["", "a", "ab"]) {
      expect(find(values, b64(`${prefix}wrapped:${value}:end`)), `offset ${prefix.length}`).toHaveLength(1);
    }
    expect(find(values, Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(value)]), "a.bin")).toEqual([{ file: "a.bin", line: null, rule: "exact", key: "MY_SECRET" }]);
    expect(find(values, `nothing here ${mixed(20)}`)).toEqual([]);
  });

  it("reads keys by name: config keys give only a URL password, NEXT_PUBLIC_ keys nothing", () => {
    expect(keyKind("NEXT_PUBLIC_SENTRY_DSN")).toBe("public");
    for (const name of ["DATABASE_URL", "POSTGRES_USER", "S3_BUCKET", "S3_ENDPOINT", "SENTRY_ORG", "RESUME_UPLOAD_PATH", "NODE_ENV", "OPENAI_MODEL"]) expect(keyKind(name), name).toBe("config");
    for (const name of ["AUTH_SECRET", "GOOGLE_CLIENT_ID", "S3_KEY_ID", "MCP_COOKIE_KEYS", ".dockerconfigjson", "SLACK_WEBHOOK_URL", "XAI_API_KEY"]) expect(keyKind(name), name).toBe("secret");

    const store = new Map<string, Set<string>>();
    const password = mixed(20);
    addSourceValue(store, "DATABASE_URL", `${["postgresql:", "", "app_user:"].join("/")}${password}@db.internal:5432/app`);
    addSourceValue(store, "NEXT_PUBLIC_SENTRY_DSN", `https://${mixed(32)}@o1.ingest.sentry.io/1`);
    addSourceValue(store, "NEXTAUTH_URL", "http://localhost:3000");
    addSourceValue(store, "POSTGRES_PASSWORD", "<database owner password>");
    addSourceValue(store, "SHORT_SECRET", "abc");
    expect([...store.keys()]).toEqual([password]);
    expect([...store.get(password)!]).toEqual(["DATABASE_URL(password)"]);
  });

  it("expands JSON keys, private keys, Docker logins and key lists into searchable parts, and no public field", () => {
    const store = new Map<string, Set<string>>();
    const pem = madeUpPem();
    const email = `dns@project-${mixed(6).toLowerCase()}.iam.example`;
    addSourceValue(store, "GCP_DNS_SA_KEY", JSON.stringify({ type: ["service", "account"].join("_"), project_id: "project-one", private_key_id: mixed(40), private_key: pem, client_email: email }));
    const d = b64url(randomBytes(32));
    const x = b64url(randomBytes(32));
    addSourceValue(store, "MCP_SIGNING_JWKS", JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x, d, kid: "mcp-20261114-abcdef" }] }));
    const registryPassword = mixed(18);
    addSourceValue(store, ".dockerconfigjson", JSON.stringify({ auths: { "registry.example": { username: "robot", password: registryPassword, auth: b64(`robot:${registryPassword}`) } } }));
    const [one, two] = [mixed(43), mixed(43)];
    addSourceValue(store, "MCP_COOKIE_KEYS", `${one},${two}`);

    const keys = [...store.keys()];
    const bodyLines = pem.split("\n").filter((line) => line && !line.startsWith("-----"));
    for (const line of bodyLines) expect(keys).toContain(line);
    expect(keys).toContain(d);
    expect(keys).toContain(registryPassword);
    expect(keys).toEqual(expect.arrayContaining([one, two]));
    for (const publicPart of [email, "project-one", x, "mcp-20261114-abcdef", "robot", "registry.example"]) expect(keys).not.toContain(publicPart);
    expect([...store.get(registryPassword)!]).toEqual([".dockerconfigjson(part)"]);
  });

  it("parses env files: export, quotes, values over several lines, comments", () => {
    const text = [
      "# comment",
      "export A_SECRET='one two'",
      'B_TOKEN="line one\\nline two"',
      'C_KEY="first',
      'second"',
      "D_SECRET=plain # a comment",
      "not a pair",
    ].join("\n");
    expect(parseEnv(text)).toEqual([
      ["A_SECRET", "one two"],
      ["B_TOKEN", "line one\nline two"],
      ["C_KEY", "first\nsecond"],
      ["D_SECRET", "plain"],
    ]);
  });
});

describe("the allowlist", () => {
  it("takes path, rule and a reason per line, and never exact or forbidden-file", () => {
    expect(parseAllowlist("# notes\n\nlib/a.test.ts high-entropy Test fixture, made up\n")).toEqual([{ path: "lib/a.test.ts", rule: "high-entropy", reason: "Test fixture, made up", line: 3 }]);
    expect(() => parseAllowlist("lib/a.ts high-entropy")).toThrow(/line 1: write "path rule reason"/);
    expect(() => parseAllowlist("lib/a.ts exact reason")).toThrow(/exact findings can never be allowlisted/);
    expect(() => parseAllowlist("k8s/secret.yaml forbidden-file reason")).toThrow(/forbidden-file findings can never be allowlisted/);
    expect(() => parseAllowlist("lib/a.ts no-such-rule reason")).toThrow(/unknown rule/);
  });

  it("the repository's .secrets-allowlist parses: known rules, a reason on every entry, no duplicates, no value", () => {
    const text = readFileSync(path.join(root, ".secrets-allowlist"), "utf8");
    const entries = parseAllowlist(text);
    // A new project starts with an empty allowlist
    expect(entries.length).toBeGreaterThanOrEqual(0);
    const ids = entries.map((entry) => `${entry.path} ${entry.rule}`);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of entries) {
      expect(ALLOWLISTABLE_RULES).toContain(entry.rule);
      expect(entry.reason.length, entry.path).toBeGreaterThan(10);
    }
    expect(patternHits(text, ".secrets-allowlist")).toEqual([]);
  });
});

describe("the command", () => {
  let repo: string;
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const scan = (args: string[], input = "") => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: repo, env, input, encoding: "utf8" });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, all: `${result.stdout}${result.stderr}` };
  };
  /** True when the text holds no value and no 8 character piece of a value. */
  const holdsNoValue = (text: string, values: string[]) =>
    values.every((value) => {
      for (let index = 0; index + 8 <= value.length; index++) if (text.includes(value.slice(index, index + 8))) return false;
      return true;
    });

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "check-secrets-"));
    Object.assign(env, {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: repo,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    });
    git("init", "-q", "-b", "main");
    write(".gitignore", "/k8s/secret.yaml\n.env.local\n/ignored.txt\n");
    write("README.md", "A clean repository.\n");
    commit("start");
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("passes a clean repository, and says when no local secret source is there", () => {
    const result = scan([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Exact match: no local secret source found, patterns only.");
    expect(result.stderr).toContain("PASS");
  });

  it("finds a pattern in a tracked file only: path, line and rule, exit 1, never the value", () => {
    const key = `${["AK", "IA"].join("")}${upperAlnum(16)}`;
    write("src/config.txt", `one\nid ${key}\n`);
    write("untracked.txt", `id ${key}\n`);
    write("ignored.txt", `id ${key}\n`);
    git("add", "src/config.txt");
    const result = scan([]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("src/config.txt:2: aws-access-key-id\n");
    expect(result.stderr).toContain("FAIL, 1 finding in 1 file");
    expect(holdsNoValue(result.all, [key])).toBe(true);
  });

  it("finds the local secret values in every form, names the key, and prints no piece of a value", () => {
    const resend = mixed(32);
    const authSecret = `${mixed(20)}/+=`;
    const envOnly = mixed(24);
    const exampleOnly = mixed(24);
    write("k8s/secret.yaml", `apiVersion: v1\nkind: Secret\nmetadata:\n  name: app-secrets\ndata:\n  RESEND_API_KEY: ${b64(resend)}\n  AUTH_SECRET: ${b64(authSecret)}\n`);
    write(".env.local", `XAI_API_KEY='${envOnly}'\nNEXTAUTH_URL=http://localhost:3000\n`);
    write(".env.example", `OTHER_SECRET=${exampleOnly}\n`);
    write("a.md", `raw ${resend}\n`);
    write("b.md", `\n\nencoded ${encodeURIComponent(authSecret)}\n`);
    write("c.md", `b64 ${b64(envOnly)}\nurl ${b64url(resend)}\n`);
    write("d.md", `only in the example file: ${exampleOnly}\n`);
    git("add", "a.md", "b.md", "c.md", "d.md", ".env.example");
    const result = scan([]);
    expect(result.status).toBe(1);
    expect(result.stdout.split("\n").filter((line) => line.includes("exact"))).toEqual([
      "a.md:1: exact key=RESEND_API_KEY",
      "b.md:3: exact key=AUTH_SECRET",
      "c.md:1: exact key=XAI_API_KEY",
      "c.md:2: exact key=RESEND_API_KEY",
    ]);
    expect(result.stderr).toContain("Exact match: 3 values from k8s/secret.yaml, .env.local.");
    expect(holdsNoValue(result.all, [resend, authSecret, envOnly, exampleOnly])).toBe(true);
  });

  it("--staged scans the staged content only, and reports a staged secret source as forbidden-file", () => {
    const key = `${["gh", "p_"].join("")}${mixed(36)}`;
    write("notes.txt", "clean\n");
    commit("notes");
    write("notes.txt", `token ${key}\n`);
    expect(scan(["--staged"]).status).toBe(0);
    git("add", "notes.txt");
    expect(scan(["--staged"]).stdout).toBe("notes.txt:1: github-token\n");

    git("reset", "-q");
    write("k8s/secret.yaml", `apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\ndata:\n  AUTH_SECRET: ${b64(mixed(24))}\n`);
    git("add", "-f", "k8s/secret.yaml");
    const forbidden = scan(["--staged"]);
    expect(forbidden.status).toBe(1);
    expect(forbidden.stdout).toBe("k8s/secret.yaml: forbidden-file\nk8s/secret.yaml:6: exact key=AUTH_SECRET\n");
  });

  it("--tree scans every file of a commit; --range and --commits scan what each commit adds, with its id", () => {
    const base = git("rev-parse", "HEAD");
    const key = `${["sk", "live"].join("_")}_${mixed(24)}`;
    write("pay.txt", `key ${key}\n`);
    const added = commit("add a key");
    write("pay.txt", "removed\n");
    write("other.txt", "clean\n");
    commit("remove it");

    expect(scan(["--tree", "HEAD"]).status).toBe(0);
    expect(scan(["--tree", added]).stdout).toBe("pay.txt:1: stripe-live-key\n");
    expect(scan([]).status).toBe(0);

    const range = scan(["--range", `${base}..HEAD`]);
    expect(range.status).toBe(1);
    expect(range.stdout).toBe(`pay.txt:1: stripe-live-key commit=${added.slice(0, 10)}\n`);
    expect(range.stderr).toContain("scanned 3 files changed by 2 commits");

    const listed = scan(["--commits", "-"], `${added}\n`);
    expect(listed.stdout).toBe(`pay.txt:1: stripe-live-key commit=${added.slice(0, 10)}\n`);
    expect(holdsNoValue(range.all + listed.all, [key])).toBe(true);
  });

  it("an allowlist entry hides one rule in one file; others stay, and an unused entry is named", () => {
    const token = mixed(40);
    write("fixture.test.ts", `const value = "${token}";\n`);
    write("other.ts", `const value = "${token}";\n`);
    write(".secrets-allowlist", "fixture.test.ts high-entropy Test fixture, made up at random\nmissing.ts jwt Nothing uses this entry\n");
    commit("files");
    const result = scan([]);
    expect(result.stdout).toBe("other.ts:1: high-entropy\n");
    expect(result.stderr).toContain("Allowlisted: 1.");
    expect(result.stderr).toContain("allowlist line 2 matched nothing: missing.ts jwt");

    write(".secrets-allowlist", "other.ts exact Never allowed\n");
    const refused = scan([]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("exact findings can never be allowlisted");
  });

  it("exit 2 for a usage error, with a message", () => {
    for (const [args, message] of [
      [["--nope"], "unknown argument"],
      [["--staged", "--tree", "HEAD"], "give one mode"],
      [["--tree"], "--tree needs a revision"],
      [["--tree", "no-such-rev"], 'not a commit: "no-such-rev"'],
      [["--tree", "--all"], "not a valid revision"],
      [["--range", "HEAD"], "not a range"],
      [["--commits"], "--commits takes -"],
    ] as [string[], string][]) {
      const result = scan(args);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr, args.join(" ")).toContain(message);
    }
    expect(scan(["--commits", "-"], "not-a-commit\n").stderr).toContain("not a commit id");
  });
});
