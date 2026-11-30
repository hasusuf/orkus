import { describe, expect, it } from "vitest";
import { makeGh } from "./close-loop.mjs";
import { classify, fileIssues, issueBody, issueComment, issueMarker, issueTitle, mergeRuns, parseDbLog, parseUnitJson, summaryText, buildFindings } from "./nightly-health-report.mjs";

/**
 * scripts/github/nightly-health-report.mjs (NH1): the parse, classify, issue and summary logic of the nightly health
 * check. No test here calls GitHub, Docker or git: gh is a fake that keeps the issues in memory and records every call.
 */

const ESC = String.fromCharCode(27);
const EM = String.fromCharCode(0x2014);
const EN = String.fromCharCode(0x2013);

type Run = "passed" | "failed";
type Result = { suite: "unit" | "db"; file: string; name: string; runs: Run[]; rerun: Run | null; pinnedRerun: Run | null; hung: boolean; excerpt: string };

const result = (extra: Partial<Result> = {}): Result => ({
  suite: "unit",
  file: "lib/billing/dates.test.ts",
  name: "dates > adds one month",
  runs: ["failed", "failed", "failed"],
  rerun: "failed",
  pinnedRerun: "failed",
  hung: false,
  excerpt: "AssertionError: expected 1 to be 2",
  ...extra,
});

type Branch = { branch: string; sha: string; committedAt: string; dockerUp: boolean; unit: { runs: number; failed: Result[] }; db: { ran: boolean; exitCode: number | null; failed: Result[] } | null; setupError: string | null };
const branch = (name: string, extra: Partial<Branch> = {}): Branch => ({
  branch: name,
  sha: "0123456789abcdef".repeat(3).slice(0, 40),
  committedAt: "2026-11-23T10:00:00Z",
  dockerUp: true,
  unit: { runs: 3, failed: [] },
  db: { ran: true, exitCode: 0, failed: [] },
  setupError: null,
  ...extra,
});
const night = (branches: Branch[], skipped: string | null = null) => ({ startedAt: "2026-11-24T01:00:00Z", branches, skipped });

// ---------------------------------------------------------------------------------------------------------------------
// The fake GitHub

type FakeIssue = { number: number; title: string; body: string; state: string; comments: string[] };

const tracking: FakeIssue = { number: 365, title: "tracking", body: "", state: "OPEN", comments: [] };

function fakeGh(seed: FakeIssue[] = [{ ...tracking }], fail: (args: string[]) => boolean = () => false) {
  const issues = [...seed];
  const calls: { args: string[]; input?: string }[] = [];
  let next = 500;
  const gh = (args: string[], options: { input?: string } = {}): string => {
    calls.push({ args, input: options.input });
    if (fail(args)) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: simulated failure`);
    const [kind, verb] = args;
    // gh api --paginate with --jq prints one JSON object per line, over all pages
    if (kind === "api") {
      if (!args.includes("--paginate")) throw new Error("the issue list must be paged");
      return issues.filter((issue) => issue.state === "OPEN").map(({ number, title, body }) => JSON.stringify({ number, title, body })).join("\n");
    }
    if (kind === "issue" && verb === "create") {
      next += 1;
      issues.push({ number: next, title: args[args.indexOf("--title") + 1], body: options.input ?? "", state: "OPEN", comments: [] });
      return `https://github.com/OWNER/REPO/issues/${next}\n`;
    }
    if (kind === "issue" && verb === "comment") {
      const issue = issues.find((i) => i.number === Number(args[2]));
      if (!issue) throw new Error("gh issue comment failed: not found");
      issue.comments.push(options.input ?? "");
      return "";
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  const writes = () => calls.filter((call) => ["create", "comment", "edit", "close"].includes(call.args[1]));
  return { gh, issues, calls, writes };
}

// ---------------------------------------------------------------------------------------------------------------------

describe("parseUnitJson", () => {
  const json = JSON.stringify({
    testResults: [
      {
        name: "/work/tree/lib/a.test.ts",
        status: "failed",
        assertionResults: [
          { ancestorTitles: ["a", "inner"], title: "adds", fullName: "a inner adds", status: "passed", failureMessages: [] },
          { ancestorTitles: ["a"], title: "breaks", fullName: "a breaks", status: "failed", failureMessages: [`${ESC}[31mAssertionError: nope${ESC}[39m\n  at line ${"x".repeat(50)}`] },
          { ancestorTitles: [], title: "later", fullName: "later", status: "skipped", failureMessages: [] },
        ],
      },
      { name: "/work/tree/lib/broken.test.ts", status: "failed", message: "Error: cannot import", assertionResults: [] },
    ],
  });

  it("NH-01: reads passed, failed and skipped tests with file, full name and a cut excerpt", () => {
    const entries = parseUnitJson(`> vitest run\n${json}`, { root: "/work/tree" });
    expect(entries.map((e) => [e.file, e.name, e.status])).toEqual([
      ["lib/a.test.ts", "a > inner > adds", "passed"],
      ["lib/a.test.ts", "a > breaks", "failed"],
      ["lib/a.test.ts", "later", "skipped"],
      ["lib/broken.test.ts", "(file did not load)", "failed"],
    ]);
    expect(entries[1].excerpt).toContain("AssertionError: nope");
    expect(entries[1].excerpt).not.toContain(ESC);
    expect(entries[3].excerpt).toBe("Error: cannot import");
    const long = JSON.stringify({ testResults: [{ name: "/r/x.test.ts", assertionResults: [{ title: "t", fullName: "t", status: "failed", failureMessages: [Array.from({ length: 60 }, (_, i) => `line ${i} ${"y".repeat(80)}`).join("\n")] }] }] });
    const cut = parseUnitJson(long)[0].excerpt ?? "";
    expect(cut.split("\n").length).toBeLessThanOrEqual(20);
    expect(cut.length).toBeLessThanOrEqual(2000);
    expect(() => parseUnitJson("no json here")).toThrow(/no JSON/);
  });
});

describe("parseDbLog", () => {
  const log = [
    "RUN full suite",
    `START lib/a.db.test.ts`,
    `END lib/a.db.test.ts passed 1200ms`,
    `START lib/b.db.test.ts`,
    `END lib/b.db.test.ts failed 900ms`,
    `START lib/c.db.test.ts`,
    `START lib/d.db.test.ts`,
    `END lib/d.db.test.ts failed 100ms`,
    `${ESC}[31m FAIL ${ESC}[39m  lib/b.db.test.ts > invoices > pays once`,
    `${ESC}[31mAssertionError: expected 3 to be 4${ESC}[39m`,
    "  at somewhere",
    "",
    "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯",
    "HUNG lib/c.db.test.ts",
    "EXIT=1 waited 0 min, ran 5 min",
  ].join("\n");

  it("NH-02: reads failed and hung files from END and HUNG lines and the test names from FAIL lines, with ANSI codes", () => {
    const out = parseDbLog(log);
    expect(out.failed).toEqual(["lib/b.db.test.ts", "lib/d.db.test.ts"]);
    expect(out.hung).toEqual(["lib/c.db.test.ts"]);
    expect(out.tests).toEqual([
      { file: "lib/b.db.test.ts", name: "invoices > pays once", status: "failed", excerpt: "AssertionError: expected 3 to be 4\n  at somewhere" },
      { file: "lib/d.db.test.ts", name: "(file failed)", status: "failed", excerpt: "" },
      expect.objectContaining({ file: "lib/c.db.test.ts", name: "(file hung)", hung: true }),
    ]);
  });
});

describe("classify", () => {
  it("NH-03: gives date dependent, flaky and broken by the rules, and a hung file is broken with note hung", () => {
    expect(classify(result({ pinnedRerun: "passed" })).class).toBe("date dependent");
    expect(classify(result({ runs: ["failed", "passed", "failed"], rerun: "passed", pinnedRerun: null })).class).toBe("flaky");
    expect(classify(result({ runs: ["failed", "failed", "failed"], rerun: "passed", pinnedRerun: "passed" })).class).toBe("flaky");
    expect(classify(result({ runs: ["failed", "passed", "passed"], rerun: "failed", pinnedRerun: "passed" })).class).toBe("flaky");
    expect(classify(result()).class).toBe("broken");
    expect(classify(result({ rerun: null, pinnedRerun: null })).class).toBe("broken");
    expect(classify(result({ suite: "db", hung: true, runs: ["failed"], rerun: null, pinnedRerun: null }))).toEqual({ class: "broken", note: "hung" });
  });

  it("NH-03: mergeRuns builds the results from three runs plus the reruns", () => {
    const e = (name: string, status: "passed" | "failed") => ({ file: "x.test.ts", name, status, excerpt: status === "failed" ? "boom" : "" });
    const merged = mergeRuns({
      suite: "unit",
      runs: [[e("a", "failed"), e("b", "passed"), e("c", "failed")], [e("a", "failed"), e("b", "passed"), e("c", "passed")], [e("a", "failed"), e("b", "passed"), e("c", "failed")]],
      rerun: [e("a", "failed"), e("b", "passed"), e("c", "passed")],
      pinnedRerun: [e("a", "passed")],
    });
    expect(merged.map((r) => [r.name, r.runs.join(","), r.rerun, r.pinnedRerun])).toEqual([
      ["a", "failed,failed,failed", "failed", "passed"],
      ["c", "failed,passed,failed", "passed", null],
    ]);
    expect(merged.map((r) => classify(r).class)).toEqual(["date dependent", "flaky"]);
    expect(merged[0].excerpt).toBe("boom");
  });
});

describe("issue texts", () => {
  const failing = result({ excerpt: Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") });
  const n = night([branch("main", { unit: { runs: 3, failed: [failing] } })]);
  const [finding] = buildFindings(n);

  it("NH-04: the issue marker is stable for one test across nights and branches, and the body has branch, sha, class, counts and an excerpt of at most 20 lines", () => {
    expect(issueMarker("a.test.ts", "x > y")).toBe("<!-- nightly-health:test a.test.ts :: x > y -->");
    const other = buildFindings(night([branch("milestone/shop-m2", { sha: "f".repeat(40), unit: { runs: 3, failed: [{ ...failing, runs: ["failed", "passed", "failed"] as Run[] }] } })]))[0];
    expect(other.key).toBe(finding.key);
    const body = issueBody(finding, n.startedAt);
    expect(body.startsWith(finding.key)).toBe(true);
    expect(body).toContain("Branch main");
    expect(body).toContain("0123456789ab");
    expect(body).toContain("class broken");
    expect(body).toContain("failed 3 of 3 runs");
    const fenced = body.split("```")[1].trim().split("\n");
    expect(fenced.length).toBeLessThanOrEqual(20);
    expect(issueComment(finding, n.startedAt)).toContain("failed again");
    expect(issueComment(finding, n.startedAt)).not.toContain("nightly-health:test");
    expect(issueTitle(finding)).toBe("Nightly health: adds one month fails (dates.test.ts)");
  });
});

describe("summaryText", () => {
  it("NH-06: gives an all-green line, a unit-only note when Docker was down, a skip line with its reason, and counts per class with issue links", () => {
    const green = summaryText(night([branch("main"), branch("milestone/shop-m2")]));
    expect(green.split("\n")).toHaveLength(1);
    expect(green).toContain("all green");
    expect(green).toContain("main (0123456)");
    expect(green).toContain("milestone/shop-m2");
    expect(green).toContain("db suite");

    const noDocker = summaryText(night([branch("main", { dockerUp: false, db: null })]));
    expect(noDocker).toContain("all green");
    expect(noDocker).toContain("Docker was not running, so only the unit suite ran on main.");

    const skipped = summaryText(night([], "A Garden run was active for 30 minutes."));
    expect(skipped).toContain("skipped");
    expect(skipped).toContain("A Garden run was active for 30 minutes.");

    const date = result({ pinnedRerun: "passed" });
    const flaky = result({ name: "other > flaky one", runs: ["failed", "passed", "passed"], rerun: "passed" });
    const broken = result({ suite: "db", file: "lib/x.db.test.ts", name: "x > breaks", runs: ["failed"] });
    const n = night([branch("main", { unit: { runs: 3, failed: [date, flaky] }, db: { ran: true, exitCode: 1, failed: [broken] } })]);
    const links = Object.fromEntries(buildFindings(n).map((f, i) => [f.key, `#${10 + i}`]));
    const text = summaryText(n, links);
    expect(text).toContain("3 failing tests (1 date dependent, 1 flaky, 1 broken)");
    expect(text).toContain("#10");
    expect(text).toContain("#12");
    expect(text).not.toContain("all green");
  });
});

describe("fileIssues", () => {
  const failing = result();
  const failNight = () => night([branch("main", { unit: { runs: 3, failed: [failing] } }), branch("milestone/shop-m2", { unit: { runs: 3, failed: [{ ...failing }] } })]);

  it("NH-05: a new failing test creates one issue with the labels, an open match gets a comment and no new issue, the same test on two branches gives one issue", () => {
    const fake = fakeGh();
    const first = fileIssues({ night: failNight(), gh: fake.gh, summaryIssue: 365 });
    expect(first.errors).toEqual([]);
    const creates = fake.calls.filter((c) => c.args[1] === "create");
    expect(creates).toHaveLength(1);
    expect(creates[0].args).toEqual(expect.arrayContaining(["--label", "type:bug", "area:testing"]));
    expect(creates[0].args.join(" ")).toContain("--label type:bug --label area:testing");
    expect(creates[0].input).toContain("main");
    expect(creates[0].input).toContain("milestone/shop-m2");
    expect(fake.issues[1].body.startsWith(issueMarker(failing.file, failing.name))).toBe(true);

    const second = fileIssues({ night: failNight(), gh: fake.gh, summaryIssue: 365 });
    expect(second.errors).toEqual([]);
    expect(fake.calls.filter((c) => c.args[1] === "create")).toHaveLength(1);
    const comments = fake.calls.filter((c) => c.args[1] === "comment" && c.args[2] === "501");
    expect(comments).toHaveLength(1);
    expect(comments[0].input).toContain("failed again");
  });

  it("NH-05: a closed issue is not reopened and a new one is filed", () => {
    const marker = issueMarker(failing.file, failing.name);
    const fake = fakeGh([{ ...tracking }, { number: 7, title: "old", body: marker, state: "CLOSED", comments: [] }]);
    fileIssues({ night: failNight(), gh: fake.gh, summaryIssue: 365 });
    expect(fake.calls.filter((c) => c.args[1] === "create")).toHaveLength(1);
    expect(fake.calls.some((c) => c.args[2] === "7")).toBe(false);
  });

  it("NH-07: the summary goes as a comment on the summary issue, or on the open marker issue, which is created once when missing; a dry run makes no write call", () => {
    const quiet = night([branch("main")]);
    const a = fakeGh();
    const out = fileIssues({ night: quiet, gh: a.gh, summaryIssue: 365 });
    expect(a.writes().map((c) => c.args.slice(0, 3).join(" "))).toEqual(["issue comment 365"]);
    expect(a.writes()[0].input).toBe(out.summary);
    expect(out.summary).toContain("all green");

    const b = fakeGh([]);
    fileIssues({ night: quiet, gh: b.gh });
    expect(b.writes().map((c) => c.args[1])).toEqual(["create", "comment"]);
    expect(b.issues[0].body).toContain("<!-- nightly-health:summary -->");
    fileIssues({ night: quiet, gh: b.gh });
    expect(b.calls.filter((c) => c.args[1] === "create")).toHaveLength(1);
    expect(b.issues[0].comments).toHaveLength(2);

    const c = fakeGh();
    const dry = fileIssues({ night: failNight(), gh: c.gh, dryRun: true });
    expect(c.writes()).toEqual([]);
    expect(dry.dryRun).toBe(true);
    expect(dry.written.map((w) => w.kind)).toEqual(["create", "create", "summary"]);
    expect(dry.summary).toContain("1 failing test");
  });

  it("NH-08: a gh failure on one issue is reported in errors, and the other issues and the summary are still written", () => {
    const other = result({ file: "lib/other.test.ts", name: "other > breaks" });
    const n = night([branch("main", { unit: { runs: 3, failed: [failing, other] } })]);
    const fake = fakeGh([{ ...tracking }], (args) => args[1] === "create" && args.join(" ").includes("fails (dates.test.ts)"));
    const out = fileIssues({ night: n, gh: fake.gh, summaryIssue: 365 });
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0].message).toContain("simulated failure");
    expect(fake.issues.slice(1).map((i) => i.title)).toEqual(["Nightly health: breaks fails (other.test.ts)"]);
    const summary = fake.calls.filter((c) => c.args[1] === "comment" && c.args[2] === "365");
    expect(summary).toHaveLength(1);
    expect(summary[0].input).toContain("Issue not filed.");
    expect(out.summary).toBe(summary[0].input);
  });

  it("NH-09: every text it writes has no em dash or en dash and no environment value", () => {
    const secret = ["sk", "live", "0123456789abcdef"].join("-");
    const home = "/Users/someone/private-home";
    const previous = { A: process.env.NIGHTLY_TEST_API_TOKEN, B: process.env.NIGHTLY_TEST_WORKDIR };
    process.env.NIGHTLY_TEST_API_TOKEN = secret;
    process.env.NIGHTLY_TEST_WORKDIR = home;
    try {
      const dirty = result({ name: `dash ${EM} test ${EN} name`, excerpt: `token ${secret} at ${home}/app.ts ${EM} bad ${EN} worse\n${ESC}[31mred${ESC}[39m` });
      const n = night([branch("main", { unit: { runs: 3, failed: [dirty] }, setupError: `setup failed ${EM} ${secret}` })]);
      const fake = fakeGh([]);
      fileIssues({ night: n, gh: fake.gh });
      const texts = [...fake.calls.map((c) => c.input ?? ""), ...fake.calls.flatMap((c) => c.args)];
      expect(texts.length).toBeGreaterThan(3);
      for (const text of texts) {
        expect(text).not.toContain(EM);
        expect(text).not.toContain(EN);
        expect(text).not.toContain(secret);
        expect(text).not.toContain(home);
        expect(text).not.toContain(ESC);
      }
      expect(texts.join("\n")).toContain("[env]");
    } finally {
      if (previous.A === undefined) delete process.env.NIGHTLY_TEST_API_TOKEN;
      else process.env.NIGHTLY_TEST_API_TOKEN = previous.A;
      if (previous.B === undefined) delete process.env.NIGHTLY_TEST_WORKDIR;
      else process.env.NIGHTLY_TEST_WORKDIR = previous.B;
    }
  });
});

describe("the marker search and the summary notes", () => {
  it("NH-25: with 600 open issues and the markers at the end, it finds them and files no duplicate", () => {
    const filler: FakeIssue[] = Array.from({ length: 600 }, (_, i) => ({ number: 1000 + i, title: `other ${i}`, body: "", state: "OPEN", comments: [] }));
    const n = night([branch("main", { unit: { runs: 3, failed: [result()] } })]);
    const first = fakeGh([...filler]);
    fileIssues({ night: n, gh: first.gh });
    const createdNumbers = first.calls.filter((c) => c.args[1] === "create").map((c) => first.issues.find((i) => i.title === c.args[c.args.indexOf("--title") + 1])!.number);
    const created = first.issues.filter((i) => createdNumbers.includes(i.number));
    expect(created).toHaveLength(2);
    const markerIssue = created.find((i) => i.body.includes("nightly-health:summary"));
    const findingIssue = created.find((i) => !i.body.includes("nightly-health:summary"));
    expect(markerIssue).toBeDefined();
    expect(findingIssue).toBeDefined();
    // The next night: both markers sit at the end of 600 other issues
    const before = markerIssue!.comments.length;
    const second = fakeGh([...filler, markerIssue!, findingIssue!]);
    const out = fileIssues({ night: n, gh: second.gh });
    expect(out.errors).toEqual([]);
    expect(second.calls.some((c) => c.args[1] === "create")).toBe(false);
    expect(second.calls.some((c) => c.args[0] === "api" && c.args.includes("--paginate"))).toBe(true);
    expect(second.issues.find((i) => i.number === markerIssue!.number)?.comments).toHaveLength(before + 1);
    expect(second.issues.find((i) => i.number === findingIssue!.number)?.comments).toHaveLength(1);
  });

  it("NH-25: with no summary issue given, the summary is posted on an all green night with 600 open issues", () => {
    const filler: FakeIssue[] = Array.from({ length: 600 }, (_, i) => ({ number: 1000 + i, title: `other ${i}`, body: "", state: "OPEN", comments: [] }));
    const fake = fakeGh([...filler]);
    const out = fileIssues({ night: night([branch("main")]), gh: fake.gh });
    expect(out.errors).toEqual([]);
    expect(out.written.map((w) => w.kind)).toEqual(["create", "summary"]);
    const tracker = fake.issues.find((i) => i.body.includes("nightly-health:summary"));
    expect(tracker?.comments).toHaveLength(1);
  });

  it("NH-25: when the list call fails, it files nothing and the summary says so", () => {
    const fake = fakeGh([{ ...tracking, comments: [] }], (args) => args[0] === "api");
    const n = night([branch("main", { unit: { runs: 3, failed: [result()] } })]);
    const out = fileIssues({ night: n, gh: fake.gh, summaryIssue: 365 });
    expect(fake.calls.some((c) => c.args[1] === "create")).toBe(false);
    expect(out.errors.map((e) => e.target)).toEqual(["issues"]);
    expect(out.summary).toContain("could not be read");
    expect(out.summary).toContain("Issue not filed.");
    expect(fake.issues.find((i) => i.number === 365)?.comments[0]).toContain("could not be read");
  });

  it("NH-26: a failed list with no summary issue never throws: nothing is posted and the result says so", () => {
    const fake = fakeGh([{ ...tracking, comments: [] }], (args) => args[0] === "api");
    const lines: string[] = [];
    const out = fileIssues({ night: night([branch("main")]), gh: fake.gh, log: (l) => lines.push(l) });
    expect(out.posted).toBe(false);
    expect(fake.writes()).toEqual([]);
    expect(out.summary.length).toBeGreaterThan(0);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0].message).toContain("was not posted");
  });

  it("NH-26: a given summary issue is posted even when the list call fails", () => {
    const fake = fakeGh([{ ...tracking, comments: [] }], (args) => args[0] === "api");
    const out = fileIssues({ night: night([branch("main")]), gh: fake.gh, summaryIssue: 365 });
    expect(out.posted).toBe(true);
    expect(out.errors).toEqual([]);
    expect(fake.issues.find((i) => i.number === 365)?.comments).toHaveLength(1);
  });

  it("NH-27: the real gh wrapper sends the exact argv of the paged list (no -R), of create and of comment (with -R)", () => {
    const argvs: string[][] = [];
    const exec = ((cmd: string, argv: string[]) => {
      expect(cmd).toBe("env");
      argvs.push(argv);
      const out = argv.includes("api") ? "" : argv.includes("create") ? "https://github.com/OWNER/REPO/issues/700\n" : "";
      return { status: 0, stdout: out, stderr: "" };
    }) as never;
    const gh = makeGh(exec);
    fileIssues({ night: night([branch("main", { unit: { runs: 3, failed: [result()] } })]), gh, summaryIssue: 403 });
    const base = ["-u", "NODE_OPTIONS", "gh"];
    const list = argvs.find((a) => a[3] === "api")!;
    expect(list).toEqual([...base, "api", "--paginate", "repos/OWNER/REPO/issues?state=open&per_page=100", "--jq", ".[] | select(.pull_request | not) | {number, title, body}"]);
    expect(list).not.toContain("-R");
    const create = argvs.find((a) => a[4] === "create")!;
    expect(create.slice(-2)).toEqual(["-R", "OWNER/REPO"]);
    expect(create.slice(0, 5)).toEqual([...base, "issue", "create"]);
    const comment = argvs.find((a) => a[4] === "comment")!;
    expect(comment.slice(0, 6)).toEqual([...base, "issue", "comment", "403"]);
    expect(comment.slice(-2)).toEqual(["-R", "OWNER/REPO"]);
    expect(argvs.join(" ")).not.toContain("{owner}");
  });

  it("NH-25: a list below the limit still finds the marker and files no duplicate", () => {
    const fake = fakeGh();
    const n = night([branch("main", { unit: { runs: 3, failed: [result()] } })]);
    fileIssues({ night: n, gh: fake.gh, summaryIssue: 365 });
    fileIssues({ night: n, gh: fake.gh, summaryIssue: 365 });
    expect(fake.calls.filter((c) => c.args[1] === "create")).toHaveLength(1);
  });

  it("NH-23: the summary names the main tree branch and commit on every kind of night", () => {
    const tree = { branch: "feature/x", sha: "89abcdef0123" };
    expect(summaryText({ ...night([branch("main")]), mainTree: tree })).toContain("Script from the main tree: branch feature/x, commit 89abcde.");
    expect(summaryText({ ...night([], "Busy."), mainTree: tree })).toContain("branch feature/x");
    expect(summaryText(night([branch("main")]))).not.toContain("Script from the main tree");
  });

  it("NH-21: a time limit with skipped steps is never an all-green night", () => {
    const text = summaryText({ ...night([branch("main")]), timeLimit: { minutes: 240, skipped: ["main: db suite"] } });
    expect(text).not.toContain("all green");
    expect(text).toContain("maximum run time of 240 minutes");
    expect(text).toContain("Skipped: main: db suite.");
    expect(summaryText({ ...night([branch("main")]), timeLimit: { minutes: 240, skipped: [] } })).toContain("all green");
  });
});
