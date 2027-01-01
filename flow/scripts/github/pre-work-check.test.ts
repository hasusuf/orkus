import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RULES, ghRunner, main, parseArgs } from "./pre-work-check.mjs";

/**
 * scripts/github/pre-work-check.mjs: the breakdown gate at the start. No test calls GitHub: a fake gh runner answers by
 * endpoint, and the tests read what the script prints and its exit code.
 */

type Answer = { status: number | null; stdout: string; stderr: string };
const ok = (data: unknown): Answer => ({ status: 0, stdout: JSON.stringify(data), stderr: "" });
const NO_PARENT: Answer = { status: 1, stdout: '{"message":"No parent issue found","status":"404"}', stderr: "gh: No parent issue found (HTTP 404)" };
const MILESTONE = { title: "Platform: tooling and tests" };

function issue(change: Record<string, unknown> = {}) {
  return { number: 782, state: "open", milestone: MILESTONE, labels: [], ...change };
}

function fakeRun(answers: { issue?: Answer; parent?: Answer; subs?: Answer; comments?: Record<number, Answer> }) {
  const calls: string[] = [];
  const run = (endpoint: string): Answer => {
    calls.push(endpoint);
    const base = endpoint.split("?")[0];
    const page = /[?&]page=(\d+)/.exec(endpoint);
    if (base.endsWith("/parent")) return answers.parent ?? NO_PARENT;
    if (base.endsWith("/sub_issues")) return answers.subs ?? ok([]);
    const comments = /issues\/(\d+)\/comments$/.exec(base);
    if (comments) return Number(page?.[1] ?? 1) > 1 ? ok([]) : answers.comments?.[Number(comments[1])] ?? ok([]);
    return answers.issue ?? ok(issue());
  };
  return { run, calls };
}

function go(answers: Parameters<typeof fakeRun>[0], argv = ["782"]) {
  const out: string[] = [];
  const err: string[] = [];
  const { run, calls } = fakeRun(answers);
  const code = main(argv, { run, log: (l: string) => out.push(l), error: (l: string) => err.push(l) });
  return { code, out, err, calls };
}

const epicParent = ok({ number: 781, state: "open", milestone: MILESTONE, labels: [{ name: "type:epic" }, { name: "type:chore" }] });

describe("pre-work-check", () => {
  it("PW-1 passes: an open issue with a milestone and a parent epic", () => {
    const r = go({ parent: epicParent });
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["OK open: #782 is open", 'OK milestone: milestone "Platform: tooling and tests"', "OK breakdown: sub-issue of the epic #781", "Pre-work check passed for #782."]);
    expect(r.err).toEqual([]);
  });

  it("PW-2 passes: an issue with its own sub-issues and no parent", () => {
    const r = go({ subs: ok([{ number: 9 }, { number: 10 }]) });
    expect(r.code).toBe(0);
    expect(r.out).toContain("OK breakdown: has 2 linked sub-issues");
  });

  it("PW-3 refuses: no milestone", () => {
    const r = go({ issue: ok(issue({ milestone: null })), parent: epicParent });
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED milestone"))).toContain("has no milestone");
    expect(r.out.some((l) => l.startsWith("OK open"))).toBe(true);
  });

  it("PW-4 refuses: no parent and no sub-issues", () => {
    const r = go({});
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED breakdown"))).toContain("no parent epic and no sub-issues");
    expect(r.out.at(-1)).toContain("Pre-work check REFUSED for #782");
  });

  it("PW-5 refuses: a closed issue", () => {
    const r = go({ issue: ok(issue({ state: "closed" })), parent: epicParent });
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED open"))).toContain("closed, not open");
  });

  it("PW-6 refuses: a parent without the epic label and no sub-issues", () => {
    const r = go({ parent: ok({ number: 700, state: "open", milestone: MILESTONE, labels: [{ name: "type:chore" }] }) });
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED breakdown"))).toContain("the parent #700 has no label type:epic");
  });

  it("PW-7 refuses: a pull request number", () => {
    const r = go({ issue: ok(issue({ pull_request: { url: "x" } })), parent: epicParent });
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED open"))).toContain("pull request");
  });

  it("PW-8 exits 2 when gh fails on the issue, the parent or the sub-issues", () => {
    const failure: Answer = { status: 1, stdout: "", stderr: "gh: HTTP 502 bad gateway" };
    for (const answers of [{ issue: failure }, { parent: failure }, { parent: NO_PARENT, subs: failure }]) {
      const r = go(answers);
      expect(r.code).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err.join("\n")).toContain("This is not a pass");
    }
    const missing = main(["782"], { run: () => ({ status: null, stdout: "", stderr: "cannot run gh" }), log: () => {}, error: () => {} });
    expect(missing).toBe(2);
  });

  it("PW-9 exits 2 on malformed JSON or a wrong shape", () => {
    const bad: Answer = { status: 0, stdout: "{not json", stderr: "" };
    expect(go({ issue: bad }).code).toBe(2);
    expect(go({ parent: bad }).code).toBe(2);
    expect(go({ parent: epicParent, issue: ok([]) }).code).toBe(2);
    expect(go({ issue: ok(issue({ number: 5 })) }).code).toBe(2);
    expect(go({ issue: ok({ number: 782, milestone: null }) }).code).toBe(2);
    expect(go({ issue: ok(issue({ milestone: undefined })) }).code).toBe(2);
    expect(go({ parent: ok({ number: 781 }) }).code).toBe(2);
    expect(go({ parent: ok({ number: 781, state: "open", labels: [] }) }).code).toBe(2);
    expect(go({ subs: ok({ not: "a list" }) }).code).toBe(2);
    expect(go({ subs: { status: 0, stdout: "oops", stderr: "" } }).code).toBe(2);
  });

  it("PW-10 exits 0 only with an OK line for every rule", () => {
    for (const answers of [{ parent: epicParent }, { subs: ok([{}]) }]) {
      const r = go(answers);
      expect(r.code).toBe(0);
      for (const rule of RULES) expect(r.out.some((l) => l.startsWith(`OK ${rule}:`)), rule).toBe(true);
      expect(r.out.some((l) => l.startsWith("REFUSED"))).toBe(false);
    }
  });

  it("PW-11 refuses a bad command line with exit 2 and has no escape option", () => {
    expect(go({}, []).code).toBe(2);
    expect(go({}, ["abc"]).code).toBe(2);
    expect(go({}, ["782", "--allow"]).code).toBe(2);
    expect(go({}, ["--allow", "782"]).code).toBe(2);
    expect(parseArgs(["12"])).toEqual({ number: 12 });
    expect(readFileSync(path.resolve(__dirname, "pre-work-check.mjs"), "utf8")).not.toMatch(/--allow|--force|--skip/);
  });

  it("PW-13 refuses a closed epic and points to section 6 of the delivery flow", () => {
    const closed = go({ parent: ok({ number: 781, state: "closed", milestone: MILESTONE, labels: [{ name: "type:epic" }] }) });
    expect(closed.code).toBe(1);
    expect(closed.out.find((l) => l.startsWith("REFUSED breakdown"))).toContain("the epic #781 is closed");
    expect(closed.out.at(-1)).toContain("docs/process/delivery-flow.md, section 6");
  });

  it("PW-14 a story in another milestone than its epic is refused, unless the marker line Moved #N: reason is on the epic or on the story", () => {
    const other = ok(issue({ milestone: { title: "Shop: round 1" } }));
    const refused = go({ issue: other, parent: epicParent });
    expect(refused.code).toBe(1);
    expect(refused.out.find((l) => l.startsWith("REFUSED breakdown"))).toContain('is not the milestone of the epic #781');
    expect(go({ issue: other, parent: epicParent, comments: { 781: ok([{ body: "Moved #782: it waits for the bank." }]) } }).code).toBe(0);
    expect(go({ issue: other, parent: epicParent, comments: { 782: ok([{ body: "intro\nMoved #782: it waits for the bank." }]) } }).code).toBe(0);
    // Not a marker: another place in the line, another number, a negative sentence, no reason
    for (const body of ["I moved #782 to Shop: round 1", "Moved #78: x", "We have not Moved #782: x", "Moved #782:", "moved #782: lower case"]) {
      expect(go({ issue: other, parent: epicParent, comments: { 781: ok([{ body }]) } }).code, body).toBe(1);
    }
  });

  it("PW-12 the default runner calls gh api through env -u NODE_OPTIONS and maps a spawn error", () => {
    const seen: unknown[][] = [];
    const run = ghRunner(((cmd: string, args: string[]) => {
      seen.push([cmd, args]);
      return { status: 0, stdout: "{}", stderr: "" };
    }) as never);
    expect(run("repos/x/issues/1")).toEqual({ status: 0, stdout: "{}", stderr: "" });
    expect(seen[0]).toEqual(["env", ["-u", "NODE_OPTIONS", "gh", "api", "repos/x/issues/1"]]);
    const broken = ghRunner((() => ({ error: new Error("ENOENT") })) as never);
    expect(broken("x").status).toBeNull();
  });
});
