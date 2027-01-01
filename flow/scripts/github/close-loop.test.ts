import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPO, Refusal, checkComment, closeLoop, findBoxes, main, makeGh, normalizeText, parseArgs, parseDone, planBoxes, readInputs, tickBoxes, projectRepo } from "./close-loop.mjs";

/**
 * scripts/github/close-loop.mjs: ticks the confirmed boxes of an issue and its PRs, posts the closing comment and closes
 * the issue. No test here calls GitHub: a fake gh keeps one issue and two PRs in memory and records every call, so a test can read the
 * order of the reads and the writes. The bodies are the real text, a filled PR body in the shape of the PR template, and
 * the PR template itself.
 */

// A sample issue body (the first lines of its sections)
const ISSUE_BODY = [
  "Source: a choice of the owner (a fixed step is code, not a model call). The goal for the flow: deliver fast with quality.",
  "",
  "## Problem",
  "The orchestrator runs fixed steps by hand, in the most expensive context: the Garden deploy, the image check, the rollout and health checks, the suite, the PR box ticking and the issue closing.",
  "",
  "## Change",
  "1. `scripts/github/garden-cycle.mjs`: deploy the main tree to Garden, check the image and the rollout, wait for health, run a named suite, and write one summary file.",
  "2. `scripts/github/close-loop.mjs`: tick the confirmed boxes of an issue and its PRs, post the closing comment with the links, and close the issue, with a dry run first.",
  "",
  "## Done when",
  "- [ ] Both scripts have tests that do not need Garden or GitHub.",
  "- [ ] The next Garden cycle and the next issue close use them.",
  "- [ ] `docs/process/delivery-flow.md` names them.",
].join("\n");

const BOX_1 = "Both scripts have tests that do not need Garden or GitHub.";
const BOX_2 = "The next Garden cycle and the next issue close use them.";
const BOX_3 = "`docs/process/delivery-flow.md` names them.";

// A PR body in the shape of .github/pull_request_template.md, filled in. The test plan holds real kinds of lines (a tick, a case id in
// backticks, a file in parentheses). The comment line has a box in it, which is no box.
const PR_BODY = [
  "## Summary",
  "",
  "Two scripts for the fixed steps of the flow.",
  "",
  "## Issue",
  "",
  "Refs #179",
  "",
  "## Gates",
  "",
  "Head commit: `a1b2c3d`",
  "",
  "| # | Gate | Result |",
  "|---|------|--------|",
  "| 1 | `npm run audit:advisories` | PASS |",
  "| 2 | `npm test` | PASS |",
  "",
  "## Test plan cases",
  "",
  "<!-- One checkbox for each case id of the QA test plan that this PR covers. Example: - [ ] `X-1`: what it proves -->",
  "",
  "- [x] `GC-10`: the steps run in this order (`scripts/github/garden-cycle.test.ts`)",
  "- [ ] `GC-31`: a lock that a live run holds refuses the run (`scripts/github/garden-cycle.test.ts`)",
  "- [ ] `CL-11`: a box that is not found refuses the whole run (`scripts/github/close-loop.test.ts`)",
  "",
  "## Garden",
  "",
  "N/A",
  "",
  "## Checklist",
  "",
  "- [ ] No secrets in the diff, in the commits or in this text",
  "- [x] `npm run check:secrets` passed",
  "- [ ] Tests added or updated",
  "- [ ] Docs or ADRs updated",
  "- [ ] No em dash or en dash",
].join("\n");

const PR_BOX_A = "`GC-31`: a lock that a live run holds refuses the run (`scripts/github/garden-cycle.test.ts`)";
const PR_BOX_B = "`CL-11`: a box that is not found refuses the whole run (`scripts/github/close-loop.test.ts`)";
const PR_BOX_C = "Tests added or updated";

const COMMENT = [
  "Orchestrator: merged by #181 into milestone/shop-m2 (a1b2c3d). 8 of 8 gates PASS, judge APPROVED.",
  "",
  "- scripts/github/garden-cycle.mjs and scripts/github/close-loop.mjs are in, with their tests.",
  "- docs/process/delivery-flow.md names both. Refs #179.",
  "",
].join("\n");

// ---------------------------------------------------------------------------------------------------------------------
// The fake GitHub

type Issue = { state: string; title: string; body: string; comments: { body: string }[] };
type Pr = { state: string; title: string; body: string; baseRefName: string };
type GhCall = { args: string[]; input?: string };
type Seed = { issues?: Record<number, Issue>; prs?: Record<number, Pr>; fail?: (args: string[]) => boolean };

const openIssue = (body = ISSUE_BODY, extra: Partial<Issue> = {}): Issue => ({ state: "OPEN", title: "Flow: scripts for the Garden cycle and for closing an issue", body, comments: [], ...extra });
const mergedPr = (body = PR_BODY, extra: Partial<Pr> = {}): Pr => ({ state: "MERGED", title: "Flow scripts: the Garden cycle and the loop closer", body, baseRefName: "milestone/shop-m2", ...extra });

function fakeGithub(seed: Seed = {}) {
  const issues = seed.issues ?? { 179: openIssue() };
  const prs = seed.prs ?? { 181: mergedPr() };
  const calls: GhCall[] = [];
  const writes = () => calls.filter((call) => ["edit", "comment", "close"].includes(call.args[1]));
  const gh = (args: string[], options: { input?: string } = {}): string => {
    calls.push({ args, input: options.input });
    if (seed.fail?.(args)) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: simulated failure`);
    const [kind, verb, numberText] = args;
    const number = Number(numberText);
    const issue = issues[number];
    const pr = prs[number];
    if (kind === "issue" && verb === "view" && issue) return JSON.stringify({ number, url: `https://github.com/${REPO}/issues/${number}`, ...issue });
    if (kind === "pr" && verb === "view" && pr) return JSON.stringify({ number, url: `https://github.com/${REPO}/pull/${number}`, ...pr });
    // gh issue view answers for the number of a PR too, with the url of the PR
    if (kind === "issue" && verb === "view" && pr) return JSON.stringify({ number, url: `https://github.com/${REPO}/pull/${number}`, ...pr, comments: [] });
    if (kind === "issue" && verb === "edit" && issue) issue.body = options.input ?? "";
    else if (kind === "pr" && verb === "edit" && pr) pr.body = options.input ?? "";
    else if (kind === "issue" && verb === "comment" && issue) issue.comments.push({ body: options.input ?? "" });
    else if (kind === "issue" && verb === "close" && issue) issue.state = "CLOSED";
    else throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: Could not resolve to an item with the number ${number}.`);
    return "";
  };
  return { gh, calls, issues, prs, writes, lines: () => calls.map((call) => call.args.slice(0, 3).join(" ")) };
}

let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "close-loop-test-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Writes a done file and the comment next to it. Returns the path of the done file. */
function files(done: Record<string, unknown> = {}, comment: string | null = COMMENT) {
  if (comment !== null) writeFileSync(path.join(tmp, "comment.md"), comment);
  const file = path.join(tmp, "done.json");
  writeFileSync(file, JSON.stringify({ boxes: [BOX_1, BOX_2, BOX_3], prs: [{ number: 181, boxes: [PR_BOX_A, PR_BOX_B, PR_BOX_C] }], comment: "comment.md", ...done }));
  return file;
}

/** Runs main with the fake GitHub. */
const PASS_OK = () => ({ ok: true as const, record: { issue: 179, ref: "abc1234", pr: null, checksum: "0".repeat(64) } });

function run(github: ReturnType<typeof fakeGithub>, argv: string[], verifyPass: (n: number) => unknown = PASS_OK) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { gh: github.gh, verifyPass: verifyPass as never, readFile: (file: string) => readFileSync(file, "utf8"), log: (line: string) => out.push(line), error: (line: string) => err.push(line) });
  return { code, out, err };
}

/** The positions at which two texts of the same length differ. */
function changedAt(before: string, after: string): number[] {
  expect(after.length).toBe(before.length);
  return [...before].flatMap((char, index) => (char === after[index] ? [] : [index]));
}

const KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[:\s]+(?:[\w.-]+\/[\w.-]+)?#\d+/gi;

describe("close-loop command line and done file", () => {
  it("CL-01: the options are --issue and --done, with --dry-run; both forms of a value work", () => {
    expect(parseArgs(["--issue", "179", "--done", "d.json"])).toEqual({ issue: 179, done: "d.json", dryRun: false });
    expect(parseArgs(["--issue=179", "--done=d.json", "--dry-run"])).toEqual({ issue: 179, done: "d.json", dryRun: true });
    expect(parseArgs(["--help"])).toEqual({ help: true });
    expect(parseArgs(["-h"])).toEqual({ help: true });
  });

  it("CL-02: a usage error names the option", () => {
    expect(parseArgs([])).toEqual({ error: "--issue is required" });
    expect(parseArgs(["--issue", "179"])).toEqual({ error: "--done is required" });
    expect(parseArgs(["--done", "d.json"])).toEqual({ error: "--issue is required" });
    for (const bad of ["abc", "0", "-3", "1.5", "#179"]) expect(parseArgs(["--issue", bad, "--done", "d.json"]), bad).toMatchObject({ error: expect.stringMatching(/--issue/) });
    expect(parseArgs(["--issue", "--done", "d.json"])).toEqual({ error: "--issue needs a value" });
    expect(parseArgs(["--issue", "5", "--done"])).toEqual({ error: "--done needs a value" });
    expect(parseArgs(["--issue", "5", "--done", "d.json", "--force"])).toEqual({ error: "unknown option --force" });
    expect(parseArgs(["--issue", "5", "--done", "d.json", "now"])).toEqual({ error: "unexpected argument now" });
    expect(parseArgs(["--issue", "5", "--done", "d.json", "--dry-run=1"])).toEqual({ error: "--dry-run takes no value" });
  });

  it("CL-03: the done file has boxes, prs and a comment; boxes and prs may be left out", () => {
    expect(parseDone(JSON.stringify({ boxes: ["a"], prs: [{ number: 12, boxes: ["b"] }], comment: "c.md" }))).toEqual({
      done: { boxes: ["a"], prs: [{ number: 12, boxes: ["b"] }], comment: "c.md" },
    });
    expect(parseDone(JSON.stringify({ comment: "c.md" }))).toEqual({ done: { boxes: [], prs: [], comment: "c.md" } });
    expect(parseDone(JSON.stringify({ comment: "c.md", prs: [{ number: 7 }] }))).toEqual({ done: { boxes: [], prs: [{ number: 7, boxes: [] }], comment: "c.md" } });
  });

  it("CL-04: a wrong done file is an error that names the problem: not JSON, not an object, a typo, bad types, a double PR, no comment", () => {
    const error = (data: unknown) => (parseDone(typeof data === "string" ? data : JSON.stringify(data)) as { error?: string }).error;
    expect(error("{not json")).toContain("not valid JSON");
    expect(error("[]")).toBe("the done file must be a JSON object");
    expect(error("null")).toBe("the done file must be a JSON object");
    expect(error({ box: ["a"], comment: "c.md" })).toBe("the done file has unknown keys: box. The keys are boxes, prs and comment");
    expect(error({ boxes: "a", comment: "c.md" })).toContain("boxes must be a list of texts");
    expect(error({ boxes: ["a", ""], comment: "c.md" })).toContain("boxes must be a list of texts");
    expect(error({ boxes: [1], comment: "c.md" })).toContain("boxes must be a list of texts");
    expect(error({ prs: 5, comment: "c.md" })).toContain("prs must be a list");
    expect(error({ prs: [12], comment: "c.md" })).toContain("each entry of prs must be an object");
    expect(error({ prs: [{ number: 0 }], comment: "c.md" })).toContain("each entry of prs must be an object");
    expect(error({ prs: [{ number: "12" }], comment: "c.md" })).toContain("each entry of prs must be an object");
    expect(error({ prs: [{ number: 12, box: ["x"] }], comment: "c.md" })).toBe("PR #12 has unknown keys: box. The keys are number and boxes");
    expect(error({ prs: [{ number: 12, boxes: "x" }], comment: "c.md" })).toContain("the boxes of PR #12 must be a list of texts");
    expect(error({ prs: [{ number: 12 }, { number: 12 }], comment: "c.md" })).toBe("PR #12 is listed twice");
    expect(error({ boxes: ["a"] })).toContain("comment must be the path");
    expect(error({ comment: "" })).toContain("comment must be the path");
  });
});

describe("close-loop: the boxes of a body", () => {
  it("CL-05: finds the three boxes of the real issue body, with their text and their state", () => {
    expect(findBoxes(ISSUE_BODY).map((box) => [box.text, box.checked, box.line])).toEqual([
      [BOX_1, false, 11],
      [BOX_2, false, 12],
      [BOX_3, false, 13],
    ]);
  });

  it("CL-06: finds the boxes of a filled PR body: ticked and open, and none in the comment line or the table", () => {
    const boxes = findBoxes(PR_BODY);
    expect(boxes.map((box) => [box.text, box.checked])).toEqual([
      ["`GC-10`: the steps run in this order (`scripts/github/garden-cycle.test.ts`)", true],
      [PR_BOX_A, false],
      [PR_BOX_B, false],
      ["No secrets in the diff, in the commits or in this text", false],
      ["`npm run check:secrets` passed", true],
      [PR_BOX_C, false],
      ["Docs or ADRs updated", false],
      ["No em dash or en dash", false],
    ]);
  });

  it("CL-07: finds the boxes of the real PR template, so a change of the template that breaks the reading is caught", () => {
    const template = readFileSync(path.join(__dirname, "../../.github/pull_request_template.md"), "utf8");
    const expected = [...template.matchAll(/^- \[ \] (.+)$/gm)].map((match) => match[1]);
    expect(expected.length).toBeGreaterThanOrEqual(6);
    expect(findBoxes(template).map((box) => box.text)).toEqual(expected);
    expect(expected).toContain("Tests added or updated");
    // the box inside the HTML comment line of the template is not one: only the checklist and the case line are
    expect(findBoxes(template).every((box) => !box.checked)).toBe(true);
  });

  it("CL-08: a list marker of - or * or + or a number counts, a nested item counts, [X] is ticked", () => {
    const body = ["- [ ] dash", "* [ ] star", "+ [x] plus", "1. [ ] number", "10) [X] number with a bracket", "  - [ ] nested", "\t- [ ] tab"].join("\n");
    expect(findBoxes(body).map((box) => [box.text, box.checked])).toEqual([
      ["dash", false],
      ["star", false],
      ["plus", true],
      ["number", false],
      ["number with a bracket", true],
      ["nested", false],
      ["tab", false],
    ]);
  });

  it("CL-09: a line that only looks like a box is none: no text, no space, a bad mark, no list marker, a quote", () => {
    const body = ["- [ ]", "- [ ]   ", "-[ ] no space", "- [] empty brackets", "- [  ] two spaces", "- [y] other mark", "[ ] no list marker", "text - [ ] in a line", "> - [ ] quoted"].join("\n");
    expect(findBoxes(body)).toEqual([]);
  });

  it("CL-10: a box in a fenced code block or in an HTML comment is none, and the lines after them count again", () => {
    const body = [
      "- [ ] before",
      "```md",
      "- [ ] in a fence",
      "```",
      "~~~",
      "- [ ] in a tilde fence",
      "~~~",
      "<!--",
      "- [ ] in a comment",
      "-->",
      "<!-- - [ ] in a one line comment -->",
      "- [ ] after",
      "````",
      "```",
      "- [ ] a shorter fence does not close a longer one",
      "````",
      "- [ ] last",
    ].join("\n");
    expect(findBoxes(body).map((box) => box.text)).toEqual(["before", "after", "last"]);
  });

  it("CL-10a: a line like \`\`\`x\`\`\` text is inline code, not a fence, and the boxes after it are still found", () => {
    expect(findBoxes("\`\`\`foo\`\`\` text\n- [ ] after inline code\n").map((box) => box.text)).toEqual(["after inline code"]);
    // a fence with an info string is a fence, and so is a tilde fence with a backtick in the info string
    expect(findBoxes("\`\`\`js title\n- [ ] in the fence\n\`\`\`\n- [ ] after\n").map((box) => box.text)).toEqual(["after"]);
    expect(findBoxes("~~~ a\`b\n- [ ] in the fence\n~~~\n- [ ] after\n").map((box) => box.text)).toEqual(["after"]);
  });

  it("CL-11: normalizeText folds white space, and nothing else", () => {
    expect(normalizeText("  a \t b\n c  ")).toBe("a b c");
    expect(normalizeText("Keep `code`, CASE and punctuation.")).toBe("Keep `code`, CASE and punctuation.");
  });

  it("CL-12: tickBoxes changes the one character of each given box, and no other character of the body", () => {
    const boxes = findBoxes(ISSUE_BODY);
    const ticked = tickBoxes(ISSUE_BODY, [boxes[0], boxes[2]]);
    expect(changedAt(ISSUE_BODY, ticked)).toEqual([boxes[0].index, boxes[2].index]);
    expect(ticked[boxes[0].index]).toBe("x");
    expect(ISSUE_BODY[boxes[0].index]).toBe(" ");
    expect(findBoxes(ticked).map((box) => box.checked)).toEqual([true, false, true]);
    expect(tickBoxes(ISSUE_BODY, [])).toBe(ISSUE_BODY);
  });

  it("CL-13: a body with \\r\\n line breaks keeps them", () => {
    const crlf = PR_BODY.replace(/\n/g, "\r\n");
    const boxes = findBoxes(crlf);
    expect(boxes.map((box) => box.text)).toEqual(findBoxes(PR_BODY).map((box) => box.text));
    const ticked = tickBoxes(crlf, boxes.filter((box) => !box.checked));
    expect(ticked.split("\r\n")).toHaveLength(PR_BODY.split("\n").length);
    expect(ticked.replace(/\r\n/g, "\n")).toBe(tickBoxes(PR_BODY, findBoxes(PR_BODY).filter((box) => !box.checked)));
    expect(changedAt(crlf, ticked)).toHaveLength(boxes.filter((box) => !box.checked).length);
  });
});

describe("close-loop: finding the named boxes", () => {
  it("CL-14: a named box must match one box exactly; white space is folded, the case and the punctuation are not", () => {
    const plan = planBoxes(ISSUE_BODY, [`  ${BOX_1.replace("tests that", "tests   that")} `, BOX_3]);
    expect(plan.toTick.map((box) => box.text)).toEqual([BOX_1, BOX_3]);
    expect(plan.missing).toEqual([]);
    for (const wrong of ["Both scripts have tests", BOX_1.toLowerCase(), BOX_1.replace(/\.$/, ""), "Both scripts have tests that do not need Garden or GitHub. And more"]) {
      expect(planBoxes(ISSUE_BODY, [wrong]).missing, wrong).toEqual([wrong]);
    }
  });

  it("CL-15: a box that is ticked already is found, and it is not ticked again", () => {
    const plan = planBoxes(PR_BODY, ["`GC-10`: the steps run in this order (`scripts/github/garden-cycle.test.ts`)", PR_BOX_A]);
    expect(plan.already.map((box) => box.text)).toHaveLength(1);
    expect(plan.toTick.map((box) => box.text)).toEqual([PR_BOX_A]);
    expect(plan.missing).toEqual([]);
  });

  it("CL-16: two boxes with one text are ambiguous, and a text named twice counts once", () => {
    const body = "- [ ] same\n- [ ] other\n- [x] same\n";
    expect(planBoxes(body, ["same"])).toMatchObject({ ambiguous: [{ name: "same", count: 2 }], toTick: [], missing: [] });
    expect(planBoxes(body, ["other", "other", " other"]).toTick).toHaveLength(1);
  });

  it("CL-17: the open boxes are listed for the refusal", () => {
    expect(planBoxes(PR_BODY, ["x"]).open.map((box) => box.text)).toHaveLength(6);
  });
});

describe("close-loop: the closing comment", () => {
  it("CL-18: a good comment starts with Orchestrator: and has no problem", () => {
    expect(checkComment(COMMENT)).toEqual([]);
    expect(checkComment("\n  Orchestrator: closed the loop. Refs #179.")).toEqual([]);
  });

  it("CL-19: an empty comment, one without the prefix, and one with an em dash or an en dash are refused", () => {
    expect(checkComment("")).toEqual(["the closing comment is empty"]);
    expect(checkComment("  \n ")).toEqual(["the closing comment is empty"]);
    expect(checkComment("Done. Refs #179.")[0]).toContain('must start with "Orchestrator:"');
    for (const dash of [String.fromCharCode(0x2014), String.fromCharCode(0x2013)]) {
      expect(checkComment(`Orchestrator: done ${dash} all of it`), dash.charCodeAt(0).toString(16)).toEqual([expect.stringContaining("em dash or an en dash")]);
    }
  });

  it("CL-20: a closing keyword with an issue number is refused: closes, fixes, resolves, in every form", () => {
    for (const text of ["Closes #179", "closed #5", "Fixes #12.", "fixed: #3", "Resolves #8", "resolved #8", "FIX #1", "Closes OWNER/REPO#9", "close  #2", "Closes: https://github.com/OWNER/REPO/issues/179"]) {
      expect(checkComment(`Orchestrator: ${text}`), text).toEqual([expect.stringContaining("closing keyword")]);
    }
    for (const text of ["Refs #179", "merged by #181", "the loop is closed", "disclosed 12 findings", "closest to #5", "Fixes the wording", "see #179 and #180", "closed the loop of https://github.com/OWNER/REPO/pull/181"]) {
      expect(checkComment(`Orchestrator: ${text}`), text).toEqual([]);
    }
  });
});

describe("close-loop: a full run", () => {
  it("CL-21: it reads first, then writes in this order: the body of the PR, the body of the issue, the comment, the close", () => {
    const github = fakeGithub();
    const result = run(github, ["--issue", "179", "--done", files()]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(github.lines()).toEqual(["issue view 179", "pr view 181", "pr edit 181", "issue edit 179", "issue comment 179", "issue close 179"]);
    expect(github.calls[0].args).toEqual(["issue", "view", "179", "--json", "number,state,title,body,comments,url"]);
    expect(github.calls[1].args).toEqual(["pr", "view", "181", "--json", "number,state,title,body,baseRefName"]);
    expect(github.calls[2].args).toEqual(["pr", "edit", "181", "--body-file", "-"]);
    expect(github.calls[3].args).toEqual(["issue", "edit", "179", "--body-file", "-"]);
    expect(github.calls[4].args).toEqual(["issue", "comment", "179", "--body-file", "-"]);
    expect(github.calls[5].args).toEqual(["issue", "close", "179", "--reason", "completed"]);
    expect(github.calls[4].input).toBe(COMMENT);
  });

  it("CL-22: the issue ends closed with its boxes ticked and the comment posted; the PR has its boxes ticked", () => {
    const github = fakeGithub();
    run(github, ["--issue", "179", "--done", files()]);
    const issue = github.issues[179];
    expect(issue.state).toBe("CLOSED");
    expect(findBoxes(issue.body).map((box) => box.checked)).toEqual([true, true, true]);
    expect(issue.comments).toEqual([{ body: COMMENT }]);
    expect(findBoxes(github.prs[181].body).filter((box) => !box.checked).map((box) => box.text)).toEqual([
      "No secrets in the diff, in the commits or in this text",
      "Docs or ADRs updated",
      "No em dash or en dash",
    ]);
    expect(github.prs[181].state).toBe("MERGED");
  });

  it("CL-23: it ticks only the named boxes, and changes no other character of a body", () => {
    const github = fakeGithub();
    run(github, ["--issue", "179", "--done", files({ boxes: [BOX_2], prs: [{ number: 181, boxes: [PR_BOX_B] }] })]);
    const issueBoxes = findBoxes(github.issues[179].body);
    expect(issueBoxes.map((box) => box.checked)).toEqual([false, true, false]);
    expect(changedAt(ISSUE_BODY, github.issues[179].body)).toEqual([findBoxes(ISSUE_BODY)[1].index]);
    const before = findBoxes(PR_BODY);
    expect(changedAt(PR_BODY, github.prs[181].body)).toEqual([before.find((box) => box.text === PR_BOX_B)!.index]);
    expect(findBoxes(github.prs[181].body).filter((box) => box.checked)).toHaveLength(3);
  });

  it("CL-24: it never writes a closing keyword: the bodies and the comment hold none that the input did not hold", () => {
    const github = fakeGithub({ issues: { 179: openIssue() }, prs: { 181: mergedPr(`${PR_BODY}\n\nCloses #179`) } });
    const kept = (PR_BODY + "\n\nCloses #179").match(KEYWORD) ?? [];
    run(github, ["--issue", "179", "--done", files()]);
    expect(github.prs[181].body.match(KEYWORD)).toEqual(kept);
    expect(github.issues[179].body.match(KEYWORD)).toBeNull();
    for (const call of github.writes()) {
      expect([call.args.join(" "), call.input ?? ""].join("\n").match(KEYWORD)?.length ?? 0, call.args.join(" ")).toBeLessThanOrEqual(call.args[0] === "pr" ? kept.length : 0);
    }
    expect(github.issues[179].comments[0].body.match(KEYWORD)).toBeNull();
  });

  it("CL-25: with no PR, only the issue is changed", () => {
    const github = fakeGithub({ issues: { 179: openIssue() }, prs: {} });
    const result = run(github, ["--issue", "179", "--done", files({ prs: [] })]);
    expect(result.code).toBe(0);
    expect(github.lines()).toEqual(["issue view 179", "issue edit 179", "issue comment 179", "issue close 179"]);
  });

  it("CL-26: with no box to tick anywhere, the bodies are not written, and the comment and the close still are", () => {
    const github = fakeGithub();
    const result = run(github, ["--issue", "179", "--done", files({ boxes: [], prs: [{ number: 181 }] })]);
    expect(result.code).toBe(0);
    expect(github.lines()).toEqual(["issue view 179", "pr view 181", "issue comment 179", "issue close 179"]);
    expect(result.out.join("\n")).toContain("skip: PR #181: nothing to tick");
    expect(github.issues[179].body).toBe(ISSUE_BODY);
  });

  it("CL-27: the order of the PRs follows the done file, and a PR body that uses \\r\\n keeps it", () => {
    const crlf = PR_BODY.replace(/\n/g, "\r\n");
    const github = fakeGithub({ issues: { 179: openIssue() }, prs: { 181: mergedPr(crlf), 182: mergedPr() } });
    run(github, ["--issue", "179", "--done", files({ prs: [{ number: 182, boxes: [PR_BOX_A] }, { number: 181, boxes: [PR_BOX_A] }] })]);
    expect(github.lines()).toEqual(["issue view 179", "pr view 182", "pr view 181", "pr edit 182", "pr edit 181", "issue edit 179", "issue comment 179", "issue close 179"]);
    expect(github.prs[181].body.split("\r\n")).toHaveLength(PR_BODY.split("\n").length);
    expect(changedAt(crlf, github.prs[181].body)).toEqual([findBoxes(crlf).find((box) => box.text === PR_BOX_A)!.index]);
  });

  it("CL-28: it prints each write and a last line", () => {
    const result = run(fakeGithub(), ["--issue", "179", "--done", files()]);
    expect(result.out).toEqual([
      "close-loop for issue #179 (OWNER/REPO)",
      "note: PR #181 keeps 3 boxes open",
      "done: PR #181: ticked 3 boxes",
      "done: issue #179: ticked 3 boxes",
      "done: issue #179: comment posted",
      "done: issue #179: closed as completed",
      "close-loop: issue #179 is closed. 6 boxes ticked in 2 bodies.",
    ]);
  });
});

describe("close-loop: the refusals", () => {
  it("CL-29: a named box that the issue does not have refuses the run (exit 3), and nothing is written", () => {
    const github = fakeGithub();
    const result = run(github, ["--issue", "179", "--done", files({ boxes: [BOX_1, "A box that is not there"] })]);
    expect(result.code).toBe(3);
    expect(github.writes()).toEqual([]);
    expect(github.issues[179].body).toBe(ISSUE_BODY);
    expect(github.issues[179].state).toBe("OPEN");
    expect(github.prs[181].body).toBe(PR_BODY);
    const text = result.err.join("\n");
    expect(text).toContain('Refused: issue #179: no box has the text "A box that is not there". The open boxes are:');
    expect(text).toContain(`- ${BOX_1}`);
    expect(text).toContain(`- ${BOX_3}`);
    expect(text).toContain("Nothing was written.");
  });

  it("CL-30: a named box that a PR does not have refuses the run too, and the box of the issue is not ticked either", () => {
    const github = fakeGithub();
    const result = run(github, ["--issue", "179", "--done", files({ prs: [{ number: 181, boxes: [PR_BOX_A, "`X-1`: a case that the PR does not list"] }] })]);
    expect(result.code).toBe(3);
    expect(github.writes()).toEqual([]);
    expect(result.err.join("\n")).toContain('Refused: PR #181: no box has the text "`X-1`: a case that the PR does not list"');
    // the box of the issue is in the issue, and it was not ticked: all or nothing
    expect(findBoxes(github.issues[179].body).some((box) => box.checked)).toBe(false);
  });

  it("CL-31: every problem is reported at once, one line for each", () => {
    const github = fakeGithub();
    const result = run(github, ["--issue", "179", "--done", files({ boxes: ["nope 1", "nope 2"], prs: [{ number: 181, boxes: ["nope 3"] }] })]);
    expect(result.code).toBe(3);
    expect(result.err.filter((line) => line.startsWith("Refused:"))).toHaveLength(3);
  });

  it("CL-32: a text that two boxes have is refused as ambiguous", () => {
    const body = "- [ ] same text\n- [ ] same text\n- [ ] one\n";
    const github = fakeGithub({ issues: { 179: openIssue(body) }, prs: {} });
    const result = run(github, ["--issue", "179", "--done", files({ boxes: ["same text", "one"], prs: [] })]);
    expect(result.code).toBe(3);
    expect(result.err.join("\n")).toContain('issue #179: 2 boxes have the text "same text"');
    expect(github.writes()).toEqual([]);
  });

  it("CL-33: a box inside a code block is not found, so naming it refuses the run", () => {
    const body = "```\n- [ ] in a code block\n```\n- [ ] real\n";
    const github = fakeGithub({ issues: { 179: openIssue(body) }, prs: {} });
    expect(run(github, ["--issue", "179", "--done", files({ boxes: ["in a code block"], prs: [] })]).code).toBe(3);
    expect(github.writes()).toEqual([]);
  });

  it("CL-34: a list of open boxes in a refusal is cut after 12 boxes", () => {
    const body = Array.from({ length: 15 }, (_, index) => `- [ ] box number ${index + 1}`).join("\n");
    const github = fakeGithub({ issues: { 179: openIssue(body) }, prs: {} });
    const text = run(github, ["--issue", "179", "--done", files({ boxes: ["missing"], prs: [] })]).err.join("\n");
    expect(text).toContain("- box number 12");
    expect(text).not.toContain("- box number 13");
    expect(text).toContain("... and 3 more");
  });

  it("CL-35: a bad comment refuses the run before any call to GitHub: no prefix, a closing keyword, a dash, an empty file", () => {
    for (const comment of ["Merged by #181.", `${COMMENT}\nCloses #179`, `Orchestrator: done ${String.fromCharCode(0x2014)} yes`, ""]) {
      const github = fakeGithub();
      const result = run(github, ["--issue", "179", "--done", files({}, comment)]);
      expect(result.code, comment).toBe(3);
      expect(github.calls, comment).toEqual([]);
    }
  });

  it("CL-36: a done file that cannot be read, is not valid, or points to a missing comment refuses the run, with no call to GitHub", () => {
    const github = fakeGithub();
    expect(run(github, ["--issue", "179", "--done", path.join(tmp, "missing.json")]).code).toBe(3);
    writeFileSync(path.join(tmp, "bad.json"), "{nope");
    expect(run(github, ["--issue", "179", "--done", path.join(tmp, "bad.json")]).code).toBe(3);
    const noComment = run(github, ["--issue", "179", "--done", files({ comment: "no-such-file.md" }, null)]);
    expect(noComment.code).toBe(3);
    expect(noComment.err.join("\n")).toContain("cannot read the closing comment");
    expect(github.calls).toEqual([]);
  });

  it("CL-37: the comment path is relative to the done file, not to the folder that the script runs in", () => {
    const github = fakeGithub({ issues: { 179: openIssue() }, prs: {} });
    const inputs = readInputs(files({ prs: [] }));
    expect(inputs.comment).toBe(COMMENT);
    expect(run(github, ["--issue", "179", "--done", files({ prs: [] })]).code).toBe(0);
  });

  it("CL-38: Refusal holds one text for each problem", () => {
    const refusal = new Refusal(["a", "b"]);
    expect(refusal.problems).toEqual(["a", "b"]);
    expect(refusal.message).toBe("a\nb");
    expect(refusal).toBeInstanceOf(Error);
  });
});

describe("close-loop: the boxes that stay open", () => {
  it("CL-56: the dry run and the real run note the open boxes of the issue by text, and the open boxes of a PR by count", () => {
    const named = files({ boxes: [BOX_1], prs: [{ number: 181, boxes: [PR_BOX_A] }] });
    const dry = run(fakeGithub(), ["--issue", "179", "--done", named, "--dry-run"]);
    const notes = dry.out.filter((line) => line.startsWith("note:"));
    expect(notes).toEqual([
      `note: issue #179 keeps 2 boxes open: "${BOX_2}"; "${BOX_3}"`,
      "note: PR #181 keeps 5 boxes open",
    ]);
    // the notes come before the comment and the close, so a dry run shows what the issue still lacks
    expect(dry.out.findIndex((line) => line.startsWith("note:"))).toBeLessThan(dry.out.findIndex((line) => line.startsWith("Would post")));
    const real = run(fakeGithub(), ["--issue", "179", "--done", named]);
    expect(real.out.filter((line) => line.startsWith("note:"))).toEqual(notes);
    expect(real.out.findIndex((line) => line.startsWith("note:"))).toBeLessThan(real.out.findIndex((line) => line.startsWith("done:")));
    expect(real.code).toBe(0);
  });

  it("CL-57: a box that this run ticks is not open, and an issue with no open box gets no note", () => {
    const all = run(fakeGithub({ issues: { 179: openIssue() }, prs: {} }), ["--issue", "179", "--done", files({ prs: [] }), "--dry-run"]);
    expect(all.out.filter((line) => line.startsWith("note:"))).toEqual([]);
  });

  it("CL-58: a long list of open boxes is cut after 8", () => {
    const body = Array.from({ length: 12 }, (_, index) => `- [ ] box number ${index + 1}`).join("\n");
    const github = fakeGithub({ issues: { 179: openIssue(body) }, prs: {} });
    const result = run(github, ["--issue", "179", "--done", files({ boxes: ["box number 1"], prs: [] }), "--dry-run"]);
    const note = result.out.find((line) => line.startsWith("note:")) ?? "";
    // box number 1 is ticked by this run, so the 11 open boxes are 2 to 12, and 8 of them are shown
    expect(note).toContain("keeps 11 boxes open");
    expect(note).toContain('"box number 9"');
    expect(note).not.toContain('"box number 10"');
    expect(note.endsWith("; ...")).toBe(true);
  });
});

describe("close-loop: the dry run", () => {
  it("CL-40: it reads, prints each change and writes nothing", () => {
    const github = fakeGithub();
    const result = run(github, ["--issue", "179", "--done", files(), "--dry-run"]);
    expect(result.code).toBe(0);
    expect(github.lines()).toEqual(["issue view 179", "pr view 181"]);
    expect(github.writes()).toEqual([]);
    expect(github.issues[179].body).toBe(ISSUE_BODY);
    expect(github.issues[179].state).toBe("OPEN");
    expect(github.issues[179].comments).toEqual([]);
    const text = result.out.join("\n");
    expect(text).toContain("close-loop dry run for issue #179 (OWNER/REPO): nothing is written");
    expect(text).toContain('issue #179 "Flow: scripts for the Garden cycle and for closing an issue" is OPEN');
    expect(text).toContain("  would tick 3 boxes:");
    expect(text).toContain(`    [x] ${BOX_1}`);
    expect(text).toContain(`    [x] ${BOX_3}`);
    expect(text).toContain('PR #181 "Flow scripts: the Garden cycle and the loop closer" is MERGED');
    expect(text).toContain(
      `Would post a comment on issue #179 (4 lines, ${COMMENT.length} characters). It starts: Orchestrator: merged by #181 into milestone/shop-m2 (a1b2c3d). 8 of 8 gates PASS, judge APPROVED.`
    );
    expect(text).toContain("Would close issue #179 as completed");
  });

  it("CL-41: the dry run refuses a missing box just like a real run (exit 3)", () => {
    const github = fakeGithub();
    const result = run(github, ["--issue", "179", "--done", files({ boxes: ["not there"] }), "--dry-run"]);
    expect(result.code).toBe(3);
    expect(github.writes()).toEqual([]);
  });

  it("CL-42: the dry run says what a real run would skip: a box that is ticked, a comment that is there, an issue that is closed", () => {
    const issue = openIssue(ISSUE_BODY.replace("- [ ] Both", "- [x] Both"), { state: "CLOSED", comments: [{ body: COMMENT.replace(/\n/g, "\r\n") }] });
    const github = fakeGithub({ issues: { 179: issue }, prs: {} });
    const result = run(github, ["--issue", "179", "--done", files({ prs: [] }), "--dry-run"]);
    expect(result.code).toBe(0);
    const text = result.out.join("\n");
    expect(text).toContain("would tick 2 boxes (1 already ticked):");
    expect(text).toContain("The comment is on issue #179 already: it would not be posted again");
    expect(text).toContain("Issue #179 is closed already: it would not be closed again");
    expect(github.writes()).toEqual([]);
  });
});

describe("close-loop: a run that is repeated and a call that fails", () => {
  it("CL-43: a call that fails stops the run (exit 1), says what was done, and does not close the issue", () => {
    const github = fakeGithub({ fail: (args) => args[0] === "issue" && args[1] === "comment" });
    const result = run(github, ["--issue", "179", "--done", files()]);
    expect(result.code).toBe(1);
    expect(github.lines()).toEqual(["issue view 179", "pr view 181", "pr edit 181", "issue edit 179", "issue comment 179"]);
    const text = result.err.join("\n");
    expect(text).toContain("issue #179: comment posted failed: gh issue comment failed: simulated failure.");
    expect(text).toContain("Done so far: PR #181: ticked 3 boxes; issue #179: ticked 3 boxes.");
    expect(text).toContain("Run the same command again: it skips what is done.");
    expect(github.issues[179].state).toBe("OPEN");
  });

  it("CL-44: the same command again finishes the job: no second edit of a body, one comment, one close", () => {
    let broken = true;
    const github = fakeGithub({ fail: (args) => broken && args[0] === "issue" && args[1] === "comment" });
    const file = files();
    expect(run(github, ["--issue", "179", "--done", file]).code).toBe(1);
    broken = false;
    const second = run(github, ["--issue", "179", "--done", file]);
    expect(second.code).toBe(0);
    const secondCalls = github.lines().slice(5);
    expect(secondCalls).toEqual(["issue view 179", "pr view 181", "issue comment 179", "issue close 179"]);
    expect(github.issues[179].comments).toHaveLength(1);
    expect(github.issues[179].state).toBe("CLOSED");
    expect(second.out.join("\n")).toContain("skip: PR #181: nothing to tick");
  });

  it("CL-45: a third run changes nothing at all: the comment is there and the issue is closed", () => {
    const github = fakeGithub();
    const file = files();
    expect(run(github, ["--issue", "179", "--done", file]).code).toBe(0);
    const before = github.calls.length;
    const again = run(github, ["--issue", "179", "--done", file]);
    expect(again.code).toBe(0);
    expect(github.lines().slice(before)).toEqual(["issue view 179", "pr view 181"]);
    expect(github.issues[179].comments).toHaveLength(1);
    const text = again.out.join("\n");
    expect(text).toContain("skip: issue #179: nothing to tick");
    expect(text).toContain("skip: issue #179: the same comment is there already");
    expect(text).toContain("skip: issue #179 is closed already");
  });

  it("CL-46: a call that fails at the first read is exit 1 with nothing written", () => {
    const github = fakeGithub({ fail: (args) => args[1] === "view" });
    const result = run(github, ["--issue", "179", "--done", files()]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("Error: gh issue view failed: simulated failure");
    expect(github.writes()).toEqual([]);
  });

  it("CL-53: the number of a PR as --issue is refused (exit 3): gh issue close would close that PR", () => {
    const github = fakeGithub({ issues: { 179: openIssue() }, prs: { 181: mergedPr(PR_BODY, { state: "OPEN" }) } });
    const result = run(github, ["--issue", "181", "--done", files({ boxes: [], prs: [] })]);
    expect(result.code).toBe(3);
    expect(result.err.join("\n")).toContain("#181 is a pull request, not an issue (https://github.com/OWNER/REPO/pull/181)");
    expect(github.writes()).toEqual([]);
    expect(github.prs[181].state).toBe("OPEN");
  });

  it("CL-47: an issue or a PR that does not exist is exit 1", () => {
    expect(run(fakeGithub(), ["--issue", "999", "--done", files()]).code).toBe(1);
    const noPr = run(fakeGithub({ issues: { 179: openIssue() }, prs: {} }), ["--issue", "179", "--done", files()]);
    expect(noPr.code).toBe(1);
    expect(noPr.err.join("\n")).toContain("gh pr view failed");
  });

  it("CL-48: an answer of gh that is not JSON is exit 1", () => {
    const code = main(["--issue", "179", "--done", files({ prs: [] })], { gh: () => "<html>", verifyPass: PASS_OK as never, readFile: (file: string) => readFileSync(file, "utf8"), log: () => {}, error: () => {} });
    expect(code).toBe(1);
  });

  it("CL-49: closeLoop gives back what it did", () => {
    const github = fakeGithub();
    const lines: string[] = [];
    const done = { boxes: [BOX_1], prs: [{ number: 181, boxes: [PR_BOX_A] }], comment: "c.md" };
    expect(closeLoop({ issue: 179, done, comment: COMMENT, dryRun: false, gh: github.gh, verifyPass: PASS_OK, log: (line: string) => lines.push(line) })).toEqual({ ticked: 2, bodies: 2, commented: true, closed: true });
    expect(closeLoop({ issue: 179, done, comment: COMMENT, dryRun: false, gh: github.gh, verifyPass: PASS_OK, log: (line: string) => lines.push(line) })).toEqual({ ticked: 0, bodies: 0, commented: false, closed: false });
  });
});

describe("close-loop: gh and the command line", () => {
  it("CL-50: gh runs as env -u NODE_OPTIONS gh ... -R OWNER/REPO, and the text for stdin goes in as input", () => {
    const seen: { command: string; args: string[]; options: { input?: string; stdio: string[]; timeout?: number } }[] = [];
    const gh = makeGh(((command: string, args: string[], options: { input?: string; stdio: string[]; timeout?: number }) => {
      seen.push({ command, args, options });
      return { status: 0, stdout: '{"number":1}', stderr: "" };
    }) as never);
    expect(REPO).toBe("OWNER/REPO");
    expect(gh(["issue", "view", "1", "--json", "number"])).toBe('{"number":1}');
    gh(["issue", "edit", "1", "--body-file", "-"], { input: "new body" });
    expect(seen[0].command).toBe("env");
    expect(seen[0].args).toEqual(["-u", "NODE_OPTIONS", "gh", "issue", "view", "1", "--json", "number", "-R", "OWNER/REPO"]);
    expect(seen[0].options.input).toBeUndefined();
    expect(seen[0].options.stdio[0]).toBe("ignore");
    // a call that stalls is stopped
    expect(seen[0].options.timeout).toBe(120_000);
    expect(seen[1].options.timeout).toBe(120_000);
    expect(seen[1].args).toEqual(["-u", "NODE_OPTIONS", "gh", "issue", "edit", "1", "--body-file", "-", "-R", "OWNER/REPO"]);
    expect(seen[1].options.input).toBe("new body");
    expect(seen[1].options.stdio[0]).toBe("pipe");
  });

  it("CL-51: a gh that fails gives an error with its first line of stderr, and a gh that cannot start gives its own error", () => {
    const failing = makeGh((() => ({ status: 1, stdout: "", stderr: "\nGraphQL: Could not resolve to an Issue with the number of 999. (repository.issue)\nmore" })) as never);
    expect(() => failing(["issue", "view", "999"])).toThrow("gh issue view failed: GraphQL: Could not resolve to an Issue with the number of 999. (repository.issue)");
    const silent = makeGh((() => ({ status: 4, stdout: "", stderr: "" })) as never);
    expect(() => silent(["pr", "edit", "1"])).toThrow("gh pr edit failed: exit 4");
    const missing = makeGh((() => ({ status: null, error: new Error("spawnSync env ENOENT") })) as never);
    expect(() => missing(["issue", "view", "1"])).toThrow("cannot run gh: spawnSync env ENOENT");
    const stalled = makeGh((() => ({ status: null, error: Object.assign(new Error("spawnSync env ETIMEDOUT"), { code: "ETIMEDOUT" }) })) as never);
    expect(() => stalled(["issue", "comment", "1"])).toThrow("gh issue comment did not answer in 120 seconds");
  });

  it("CL-54: started through a symlink, the script still runs (it used to exit 0 and print nothing)", () => {
    const link = path.join(tmp, "link-to-close-loop.mjs");
    symlinkSync(path.join(__dirname, "close-loop.mjs"), link);
    const env = { NODE_ENV: "test" as const, PATH: "/nonexistent" };
    const none = spawnSync(process.execPath, [link], { encoding: "utf8", env });
    expect(none.status).toBe(2);
    expect(none.stderr).toContain("--issue is required");
    expect(spawnSync(process.execPath, [link, "--help"], { encoding: "utf8", env }).stdout).toContain("Usage: node scripts/github/close-loop.mjs");
  });

  it("CL-52: the command line with nothing on the PATH: --help is 0, a usage error is 2, a bad done file is 3, a missing gh is 1", () => {
    const script = path.join(__dirname, "close-loop.mjs");
    const env = { NODE_ENV: "test" as const, PATH: "/nonexistent" };
    const start = (...argv: string[]) => spawnSync(process.execPath, [script, ...argv], { encoding: "utf8", env });
    const help = start("--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: node scripts/github/close-loop.mjs --issue");
    const usage = start("--issue", "x", "--done", "d.json");
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain("--issue must be a whole number");
    expect(usage.stderr).toContain("Usage:");
    expect(start().status).toBe(2);
    const refused = start("--issue", "179", "--done", path.join(tmp, "missing.json"), "--dry-run");
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain("Refused: cannot read the done file");
    expect(refused.stderr).toContain("Nothing was written.");
    const noGh = start("--issue", "179", "--done", files(), "--dry-run");
    expect(noGh.status).toBe(1);
    expect(noGh.stderr).toContain("Error: cannot run gh:");
  });
});

describe("close-loop and the Ork Scrum pass", () => {
  const argv = () => ["--issue", "179", "--done", files()];
  const noPass = () => ({ ok: false as const, problems: ["#179 has no recorded pass: run node scripts/github/ork-scrum.mjs 179 --record --ref <commit or release> (docs/process/delivery-flow.md, section 6)"] });

  it("CL-70: an issue with no recorded pass is refused with exit 3, nothing is written and the problem tells what to run", () => {
    const github = fakeGithub();
    const r = run(github, argv(), noPass);
    expect(r.code).toBe(3);
    expect(r.err.join("\n")).toContain("has no recorded pass");
    expect(r.err.join("\n")).toContain("Nothing was written.");
    expect(github.writes()).toEqual([]);
  });

  it("CL-71: a pass that does not hold now (a wrong checksum or a changed structure) is refused the same way, together with the other problems", () => {
    const r = run(fakeGithub(), ["--issue", "179", "--done", files({ boxes: ["a box that is not there"] })], () => ({ ok: false, problems: ["the recorded pass of #179 (ref abc1234) has a checksum that the checks do not give now"] }));
    expect(r.code).toBe(3);
    expect(r.err.join("\n")).toContain("a box that is not there");
    expect(r.err.join("\n")).toContain("checksum that the checks do not give now");
  });

  it("CL-72: with a valid pass the issue closes, the check is asked for the issue number, and a dry run says that the pass holds", () => {
    const asked: number[] = [];
    const github = fakeGithub();
    expect(run(github, argv(), (n) => (asked.push(n), PASS_OK())).code).toBe(0);
    expect(asked).toEqual([179]);
    const dry = run(fakeGithub(), [...argv(), "--dry-run"], PASS_OK);
    expect(dry.code).toBe(0);
    expect(dry.out.join("\n")).toContain("Ork Scrum pass of #179 is recorded and holds: ref abc1234");
  });

  it("CL-73: closeLoop called with no verifyPass throws, so no caller closes an issue by leaving the check out", () => {
    const done = { boxes: [BOX_1], prs: [], comment: "c.md" };
    expect(() => closeLoop({ issue: 179, done, comment: COMMENT, dryRun: false, gh: fakeGithub().gh } as never)).toThrow("closeLoop needs verifyPass");
  });

  it("CL-74: an issue that is closed already is not asked for a pass again", () => {
    const github = fakeGithub({ issues: { 179: openIssue(ISSUE_BODY, { state: "CLOSED" }) } });
    let asked = 0;
    run(github, argv(), () => (asked += 1, noPass()));
    expect(asked).toBe(0);
  });

  it("CL-75: a read error of the check is exit 1 and nothing is written", () => {
    const github = fakeGithub();
    const r = run(github, argv(), () => {
      throw new Error("gh could not read the comments of #179: boom");
    });
    expect(r.code).toBe(1);
    expect(github.writes()).toEqual([]);
  });
});

describe("close-loop: the files", () => {
  it("CL-60: has no em dash and no en dash", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    for (const name of ["close-loop.mjs", "close-loop.test.ts"]) expect(readFileSync(path.join(__dirname, name), "utf8"), name).not.toMatch(dashes);
  });
});

describe("close-loop: the repository of the project", () => {
  it("CL-REPO: ORKUS_REPO wins, then the repo of .github/project.json, then the placeholder", () => {
    expect(projectRepo({ ORKUS_REPO: "acme/app" }, "/nowhere")).toBe("acme/app");
    expect(projectRepo({}, path.resolve(__dirname, "../.."))).toBe("OWNER/REPO");
    expect(projectRepo({}, "/nowhere")).toBe("OWNER/REPO");
  });
});
