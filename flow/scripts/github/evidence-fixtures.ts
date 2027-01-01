import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { realGit } from "./evidence-rules.mjs";

/**
 * Fixtures for the tests of the evidence rules (docs/process/evidence-rules.md): a real local git repo that the tests build commit by commit, a fake gh
 * that answers from a map, and the builders of PRs, comments and evidence lines. The repo is real because the fit relations compare trees.
 */

export const R = "repos/OWNER/REPO/";
/** The commit of main as GitHub says it: tests set it (the check reads it from GitHub, not from the local origin/main) */
export const mainRef = { sha: "" };
export type Answer = { status: number | null; stdout: string; stderr: string };
export const ok = (data: unknown): Answer => ({ status: 0, stdout: JSON.stringify(data), stderr: "" });

/** A repo with origin/main. `commit` writes files (null deletes one) and returns the sha. */
export function makeRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "evidence-repo-"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", NODE_OPTIONS: "" };
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  const repo = {
    dir,
    git,
    sha: (rev = "HEAD") => git("rev-parse", rev),
    commit(files: Record<string, string | null>, message = "c") {
      for (const [file, text] of Object.entries(files)) {
        const full = path.join(dir, file);
        if (text === null) rmSync(full, { force: true });
        else {
          mkdirSync(path.dirname(full), { recursive: true });
          writeFileSync(full, text);
        }
      }
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
    branch: (name: string, from = "HEAD") => git("checkout", "-q", "-B", name, from),
    checkout: (name: string) => git("checkout", "-q", name),
    /** Moves origin/main (the remote tracking ref) to a commit */
    setOriginMain: (rev: string) => git("update-ref", "refs/remotes/origin/main", rev),
    realGit: () => realGit(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  return repo;
}

/**
 * A project folder whose .github/project.json has these settings (null: no file, a text: the file as it is). use() makes it the project that the flow
 * scripts read (ORKUS_PROJECT_ROOT), and the function that it returns puts the old value back.
 */
export function makeProject(settings: Record<string, unknown> | string | null) {
  const dir = mkdtempSync(path.join(tmpdir(), "evidence-project-"));
  if (settings !== null) {
    mkdirSync(path.join(dir, ".github"));
    writeFileSync(path.join(dir, ".github/project.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
  }
  return {
    dir,
    use() {
      const old = process.env.ORKUS_PROJECT_ROOT;
      process.env.ORKUS_PROJECT_ROOT = dir;
      return () => {
        if (old === undefined) delete process.env.ORKUS_PROJECT_ROOT;
        else process.env.ORKUS_PROJECT_ROOT = old;
      };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** The fake gh: answers by endpoint (the path without the query), pages of 100 as GitHub does. */
export function fakeGh(answers: Record<string, unknown>) {
  const calls: string[] = [];
  const run = (endpoint: string, post?: unknown): Answer => {
    calls.push(endpoint);
    if (post !== undefined) return ok({ id: 1 });
    const base = endpoint.split("?")[0];
    const page = /[?&]page=(\d+)/.exec(endpoint);
    if (page && page[1] !== "1" && Array.isArray(answers[base])) return ok([]);
    if (base.endsWith("/parent") && !(base in answers)) return { status: 1, stdout: '{"message":"No parent issue found"}', stderr: "gh: No parent issue found (HTTP 404)" };
    // The paging parameters are not part of the key: the key is the endpoint with its own query
    if (base === `${R}git/ref/heads/main` && !(base in answers)) return ok({ object: { sha: mainRef.sha } });
    const keyed = endpoint.replace(/[?&]per_page=\d+/g, "").replace(/[?&]page=\d+/g, "");
    if (keyed in answers) return ok(answers[keyed]);
    if (endpoint in answers) return ok(answers[endpoint]);
    return base in answers ? ok(answers[base]) : { status: 1, stdout: "", stderr: `no fake for ${endpoint}` };
  };
  return { run, calls };
}

export const T0 = "2026-12-04T00:00:00Z";
/** A comment as the API gives it: never edited, by the owner */
export const cmt = (body: string, extra: Record<string, unknown> = {}) => ({ body, created_at: T0, updated_at: T0, author_association: "OWNER", ...extra });

export type PrSpec = { number: number; head: string; base?: string; headRef?: string; merged?: boolean; merge?: string | null; body?: string; files?: string[]; renamed?: Record<string, string> };
/** The answers for one PR: the PR, its files and its (empty) reviews. */
export function prAnswers(spec: PrSpec): Record<string, unknown> {
  const merged = spec.merged === true;
  return {
    [`${R}pulls/${spec.number}`]: { number: spec.number, state: merged ? "closed" : "open", merged_at: merged ? T0 : null, draft: false, mergeable: true, mergeable_state: "clean", base: { ref: spec.base ?? "main" }, head: { sha: spec.head, ref: spec.headRef ?? "feat" }, merge_commit_sha: spec.merge ?? null, title: "t", body: spec.body ?? "Refs #782" },
    [`${R}pulls/${spec.number}/files`]: (spec.files ?? []).map((filename) => ({ filename, ...(spec.renamed?.[filename] ? { previous_filename: spec.renamed[filename] } : {}) })),
    [`${R}pulls/${spec.number}/reviews`]: [],
  };
}

/** The evidence lines. `pr` is the PR the line names; tag for the Garden lines. */
export const line = {
  judge: (pr: number, c: string, v = "APPROVED") => `Judge: ${v} #${pr} ${c} /tmp/j-${pr}.md`,
  security: (pr: number, c: string, v = "APPROVED") => `Security: ${v} #${pr} ${c} /tmp/s-${pr}.md`,
  gates: (pr: number, c: string) => `Gates: 9 of 9 PASS #${pr} ${c} /tmp/g-${pr}.md`,
  tests: (pr: number, c: string, v = "PASS") => `Tests: ${v} #${pr} ${c} /tmp/t-${pr}.log`,
  qa: (pr: number, c: string, v = "PASS") => `QA: ${v} #${pr} ${c} /tmp/qa-${pr}.md`,
  designer: (pr: number, c: string) => `Designer: APPROVED #${pr} ${c} v-tag /tmp/d-${pr}.md`,
  second: (pr: number, c: string) => `Second reviewer: APPROVED #${pr} ${c} v-tag channel:900`,
};
