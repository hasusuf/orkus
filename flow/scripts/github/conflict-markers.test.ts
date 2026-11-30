import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { findConflicts } from "./conflict-markers.mjs";

/**
 * scripts/github/conflict-markers.mjs and .githooks/pre-commit: a commit with a conflict left in a text file is
 * refused. The marker lines are built from parts, so this file holds none itself.
 */

const root = path.resolve(__dirname, "../..");
vi.setConfig({ testTimeout: 60_000 });

const open = `${"<".repeat(7)} HEAD`;
const mid = "=".repeat(7);
const close = `${">".repeat(7)} origin/main`;
const conflict = `before\n${open}\nours\n${mid}\ntheirs\n${close}\nafter\n`;

describe("findConflicts", () => {
  it("ORK3-CM-1 finds the pair with its line numbers, also with CRLF and without the middle line (diff3 style)", () => {
    expect(findConflicts(conflict)).toEqual([{ start: 2, end: 6 }]);
    expect(findConflicts(conflict.replace(/\n/g, "\r\n"))).toEqual([{ start: 2, end: 6 }]);
    expect(findConflicts(`${open}\na\n${"|".repeat(7)} base\nb\n${mid}\nc\n${close}\n`)).toEqual([{ start: 1, end: 7 }]);
    expect(findConflicts(`${conflict}${conflict}`)).toHaveLength(2);
  });

  it("ORK3-CM-2 passes a Markdown underline, indented or quoted markers, a middle line alone and binary text", () => {
    expect(findConflicts(`Title\n${mid}\ntext\n`)).toEqual([]);
    expect(findConflicts(`a\n${mid}\nb\n`)).toEqual([]);
    expect(findConflicts(`  ${open}\n${mid}\n  ${close}\n`)).toEqual([]);
    expect(findConflicts(`> ${open}\n${close.slice(1)}\n`)).toEqual([]);
    expect(findConflicts(`${"<".repeat(8)}x\n${">".repeat(8)}x\n`)).toEqual([]);
    expect(findConflicts(`\0\n${open}\n${close}\n`)).toEqual([]);
  });
});

describe("findConflicts: a half resolved conflict", () => {
  it("ORK3-CM-7 flags a lone opening line, a lone closing line, and the pair next to a lone line, each with its own line number", () => {
    // someone kept the bottom side and deleted the closing line
    expect(findConflicts(`a\n${open}\nours\n${mid}\ntheirs\nb\n`)).toEqual([{ start: 2, end: 2 }]);
    // someone kept the top side and deleted the opening line
    expect(findConflicts(`a\nours\n${mid}\ntheirs\n${close}\nb\n`)).toEqual([{ start: 5, end: 5 }]);
    expect(findConflicts(`${open}\n${open}\nx\n${close}\n`)).toEqual([{ start: 1, end: 1 }, { start: 2, end: 4 }]);
  });
});

describe(".githooks/pre-commit", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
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

  function repo() {
    const dir = mkdtempSync(path.join(tmpdir(), "conflict-markers-"));
    dirs.push(dir);
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    mkdirSync(path.join(dir, ".githooks"));
    mkdirSync(path.join(dir, "scripts/github"), { recursive: true });
    copyFileSync(path.join(root, ".githooks/pre-commit"), path.join(dir, ".githooks/pre-commit"));
    chmodSync(path.join(dir, ".githooks/pre-commit"), 0o755);
    copyFileSync(path.join(root, "scripts/github/conflict-markers.mjs"), path.join(dir, "scripts/github/conflict-markers.mjs"));
    git("config", "core.hooksPath", ".githooks");
    return { dir, git };
  }

  it("ORK3-CM-4 refuses a commit that holds a conflict, and names the file and the line", () => {
    const { dir, git } = repo();
    writeFileSync(path.join(dir, "a.ts"), conflict);
    git("add", "a.ts");
    const result = git("commit", "-q", "-m", "bad");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("a.ts holds a merge conflict marker at line 2-6");
    expect(git("rev-list", "--all", "--count").stdout.trim()).toBe("0");
  });

  it("ORK3-CM-5 accepts a clean file and a Markdown file with an underline, in one commit", () => {
    const { dir, git } = repo();
    writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(dir, "notes.md"), `Title\n${mid}\n\ntext\n`);
    git("add", "-A");
    const result = git("commit", "-q", "-m", "ok");
    expect(result.status).toBe(0);
    expect(git("rev-list", "--all", "--count").stdout.trim()).toBe("1");
  });

  it("ORK3-CM-8 refuses a half resolved conflict (only the opening line is left)", () => {
    const { dir, git } = repo();
    writeFileSync(path.join(dir, "data.tsv"), `a\tb\n${open}\nc\td\n`);
    git("add", "data.tsv");
    const result = git("commit", "-q", "-m", "half");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("data.tsv holds a merge conflict marker at line 2");
  });

  it("ORK3-CM-6 checks the staged version: a fixed file on disk does not hide a staged conflict", () => {
    const { dir, git } = repo();
    writeFileSync(path.join(dir, "a.ts"), conflict);
    git("add", "a.ts");
    writeFileSync(path.join(dir, "a.ts"), "fixed\n");
    expect(git("commit", "-q", "-m", "bad").status).not.toBe(0);
  });
});
