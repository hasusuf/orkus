import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * .githooks/pre-push refuses a push when a new commit contains a secret manifest (every old branch and tag does), or
 * when scripts/check-secrets.mjs finds anything in the files the new commits change. The test pushes for real, with
 * git's pre-push protocol, from a temporary clone to a temporary bare repository. No user git config is read, and
 * every secret is made up at run time.
 */

const root = path.resolve(__dirname, "..");
const madeUpToken = () => `${["gh", "p_"].join("")}Qq7${randomBytes(24).toString("hex").slice(0, 33)}`;

describe(".githooks/pre-push", () => {
  let dir: string;
  let work: string;
  let remote: string;
  let env: NodeJS.ProcessEnv;

  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  const push = (...args: string[]) => {
    const result = spawnSync("git", ["push", "origin", ...args], { cwd: work, env, encoding: "utf8" });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  const remoteRef = (ref: string) => {
    try {
      return git(remote, "rev-parse", "--verify", "--quiet", ref);
    } catch {
      return null;
    }
  };
  const commitFile = (file: string, text: string, message: string) => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), text);
    git(work, "add", "-f", file);
    git(work, "commit", "-q", "-m", message);
    return git(work, "rev-parse", "HEAD");
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "pre-push-"));
    work = path.join(dir, "work");
    remote = path.join(dir, "remote.git");
    // The hook runs node from PATH: this node, whatever version manager the machine uses
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, path.join(bin, "node"));
    env = {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: dir,
      NODE_ENV: "test",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    execFileSync("git", ["init", "-q", "--bare", remote], { env });
    mkdirSync(path.join(work, ".githooks"), { recursive: true });
    mkdirSync(path.join(work, "scripts"));
    git(work, "init", "-q", "-b", "main");
    copyFileSync(path.join(root, ".githooks/pre-push"), path.join(work, ".githooks/pre-push"));
    chmodSync(path.join(work, ".githooks/pre-push"), 0o755);
    copyFileSync(path.join(root, "scripts/check-secrets.mjs"), path.join(work, "scripts/check-secrets.mjs"));
    symlinkSync(path.join(root, "node_modules"), path.join(work, "node_modules"));
    writeFileSync(path.join(work, ".gitignore"), "/node_modules\n/k8s/secret.yaml\n");
    writeFileSync(path.join(work, "README.md"), "A clean repository.\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "start");
    git(work, "config", "core.hooksPath", ".githooks");
    git(work, "remote", "add", "origin", remote);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("lets a clean push through, and scans only the new commits of an update", () => {
    const first = push("main");
    expect(first.status, first.output).toBe(0);
    // .githooks/pre-push, .gitignore, README.md and scripts/check-secrets.mjs
    expect(first.output).toContain("check:secrets: scanned 4 files changed by 1 commit.");
    expect(first.output).toContain("check:secrets: PASS, nothing found.");
    expect(remoteRef("main")).toBe(git(work, "rev-parse", "HEAD"));

    const next = commitFile("notes.md", "Clean notes.\n", "notes");
    const second = push("main");
    expect(second.status, second.output).toBe(0);
    expect(second.output).toContain("check:secrets: scanned 1 file changed by 1 commit.");
    expect(remoteRef("main")).toBe(next);
  });

  it("refuses a new commit with a secret: names the file, line, rule and commit, never the value", () => {
    expect(push("main").status).toBe(0);
    const before = remoteRef("main");
    const token = madeUpToken();
    const bad = commitFile("config.txt", `one\ntoken ${token}\n`, "add a token");
    const result = push("main");
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(`config.txt:2: github-token commit=${bad.slice(0, 10)}`);
    expect(result.output).toContain("pre-push: push refused: refs/heads/main -> refs/heads/main: the secret scan above found something");
    expect(result.output).not.toContain(token);
    expect(result.output).not.toContain(token.slice(4, 20));
    expect(remoteRef("main")).toBe(before);
  });

  it("refuses every commit that holds a secret manifest, even one a later commit removed, and a tag on it", () => {
    expect(push("main").status).toBe(0);
    git(work, "checkout", "-q", "-b", "old");
    const withManifest = commitFile("k8s/secret.yaml", "apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\ndata: {}\n", "manifest");
    git(work, "rm", "-q", "k8s/secret.yaml");
    git(work, "commit", "-q", "-m", "remove the manifest");
    git(work, "tag", "v0", withManifest);

    const branch = push("old");
    expect(branch.status).not.toBe(0);
    expect(branch.output).toContain(`pre-push: push refused: refs/heads/old -> refs/heads/old: commit ${git(work, "rev-parse", "--short", withManifest)}`);
    expect(branch.output).toContain("contains k8s/secret.yaml. The secret manifests never leave this machine.");
    expect(branch.output).toContain("Never push old branches or tags, --all or --mirror.");
    expect(remoteRef("old")).toBeNull();

    const tag = push("v0");
    expect(tag.status).not.toBe(0);
    expect(tag.output).toContain("refs/tags/v0 -> refs/tags/v0: commit");
    expect(remoteRef("v0")).toBeNull();

    const all = push("--all");
    expect(all.status).not.toBe(0);
    expect(remoteRef("old")).toBeNull();
  });

  it("lets a branch delete through: it pushes no commit", () => {
    git(work, "branch", "tmp");
    expect(push("tmp").status).toBe(0);
    expect(remoteRef("tmp")).not.toBeNull();
    const deleted = push(":tmp");
    expect(deleted.status, deleted.output).toBe(0);
    expect(remoteRef("tmp")).toBeNull();
  });

  it("is executable in git, so a fresh clone gets a working hook", () => {
    const entry = execFileSync("git", ["ls-files", "-s", ".githooks/pre-push"], { cwd: root, encoding: "utf8" });
    expect(entry.split(" ")[0]).toBe("100755");
  });
});
