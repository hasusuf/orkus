import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CHECKS, PASS_TITLE, fingerprint, ghRunner, main, parseArgs, parseRecord, passComment, scrumIssue, useGit, verifyPass } from "./ork-scrum.mjs";

/**
 * scripts/github/ork-scrum.mjs: the gate at done time. No test calls GitHub: a fake gh runner answers by endpoint and records
 * every call, so a test can see that the only write is the pass comment.
 */

type Answer = { status: number | null; stdout: string; stderr: string };
const ok = (data: unknown): Answer => ({ status: 0, stdout: JSON.stringify(data), stderr: "" });
const FAIL: Answer = { status: 1, stdout: "", stderr: "gh: HTTP 502" };
const NO_PARENT: Answer = { status: 1, stdout: '{"message":"No parent issue found","status":"404"}', stderr: "gh: No parent issue found (HTTP 404)" };
const M = { title: "Platform: tooling and tests" };
const OTHER = { title: "Shop: round 1" };
const epic = ok({ number: 781, state: "open", milestone: M, labels: [{ name: "type:epic" }] });
const sub = (number: number, state = "closed", milestone: unknown = M) => ({ number, state, milestone });
const crossRef = (number: number) => ({ event: "cross-referenced", source: { issue: { number, pull_request: { url: "x" } } } });
/** The commit of the tests, and the one line of evidence that a PR with no app code needs (the Tests line, naming its PR) */
const BUILD = "abc1234def";
const T0 = "2026-12-01T00:00:00Z";
/** A comment as the API gives it: edited never, written by the owner */
const cmt = (body: string, extra: Record<string, unknown> = {}) => ({ body, created_at: T0, updated_at: T0, author_association: "OWNER", ...extra });
const evidenceLines = (pr = 900, commit = BUILD) => `Tests: PASS #${pr} ${commit} /tmp/orkus/tests-${pr}.log`;
// The structure tests need no local git: this one says that every tree is the same and every commit is an ancestor
beforeAll(() => {
  useGit({ has: () => true, need: () => {}, tree: () => "T", diffNames: () => [], isAncestor: () => true, parents: () => [], firstParentChain: () => [], mergeBase: () => "0", mergeTree: () => null });
});
const pull = (number: number, change: Record<string, unknown> = {}) => ({ number, state: "closed", merged_at: "2026-12-04T00:00:00Z", title: "t", body: "Refs #782", draft: false, mergeable: null, mergeable_state: "unknown", head: { sha: BUILD }, merge_commit_sha: BUILD, ...change });
const openPull = (number: number, change: Record<string, unknown> = {}) => pull(number, { state: "open", merged_at: null, mergeable: true, mergeable_state: "clean", ...change });


type Setup = {
  /** The evidence that every comment list gets in front: a text, or false for none. Default: the five lines of BUILD */
  evidence?: string | false;
  issue?: Answer;
  parent?: Answer;
  subs?: Answer | unknown[];
  comments?: Record<number, Answer | string[]>;
  timeline?: Answer | unknown[];
  pulls?: Record<number, Answer | Record<string, unknown>>;
  reviews?: Record<number, Answer | unknown[]>;
  /** The changed files of a PR (pulls/N/files); default none */
  files?: Record<number, Answer | unknown[]>;
  post?: Answer;
  other?: Record<string, Answer>;
};

/** Serves a list in pages of 100 like GitHub, or an answer as it is */
function paged(list: Answer | unknown[], endpoint: string): Answer {
  if (!Array.isArray(list)) return list;
  const page = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? 1);
  return ok(list.slice((page - 1) * 100, page * 100));
}

function fakeRun(setup: Setup) {
  const calls: { endpoint: string; post?: unknown }[] = [];
  const run = (endpoint: string, post?: unknown): Answer => {
    calls.push({ endpoint, post });
    const base = endpoint.split("?")[0];
    if (post !== undefined) return setup.post ?? ok({ id: 1 });
    if (setup.other?.[endpoint]) return setup.other[endpoint];
    if (setup.other?.[base]) return setup.other[base];
    if (base.endsWith("/parent")) return setup.parent ?? NO_PARENT;
    if (base.endsWith("/sub_issues")) return paged(setup.subs ?? [], endpoint);
    if (base.endsWith("/timeline")) return paged(setup.timeline ?? [], endpoint);
    const comments = /issues\/(\d+)\/comments$/.exec(base);
    if (comments) {
      const own = setup.comments?.[Number(comments[1])] ?? [];
      const evidence = setup.evidence === false ? [] : [cmt(setup.evidence ?? `${evidenceLines(900)}\n${evidenceLines(901)}`)];
      return paged(Array.isArray(own) ? [...evidence, ...own.map((body) => cmt(body))] : own, endpoint);
    }
    const prFiles = /pulls\/(\d+)\/files$/.exec(base);
    if (prFiles) return paged(setup.files?.[Number(prFiles[1])] ?? [], endpoint);
    const reviews = /pulls\/(\d+)\/reviews$/.exec(base);
    if (reviews) return paged(setup.reviews?.[Number(reviews[1])] ?? [], endpoint);
    const pr = /pulls\/(\d+)$/.exec(base);
    if (pr) {
      const answer = setup.pulls?.[Number(pr[1])];
      return answer === undefined ? { status: 1, stdout: "", stderr: "no pull" } : "status" in answer && "stdout" in answer ? (answer as Answer) : ok(answer);
    }
    return setup.issue ?? ok({ number: 782, state: "open", milestone: M, body: "" });
  };
  return { run, calls };
}

function go(setup: Setup, argv = ["782"]) {
  const out: string[] = [];
  const err: string[] = [];
  const { run, calls } = fakeRun(setup);
  const code = main(argv, { run, log: (l: string) => out.push(l), error: (l: string) => err.push(l), now: () => new Date("2026-12-04T10:00:00Z") });
  return { code, out, err, calls, writes: calls.filter((c) => c.post !== undefined) };
}

/** A story with a parent epic and one merged PR that names it */
const story: Setup = { parent: epic, timeline: [crossRef(900)], pulls: { 900: pull(900) } };
const REC = ["782", "--record", "--ref", "abc1234"];

describe("ork-scrum", () => {
  it("OS-1 passes a story with a parent epic, in the milestone, with a merged PR: one OK line for every check", () => {
    const r = go(story);
    expect(r.code).toBe(0);
    for (const check of CHECKS) expect(r.out.some((l) => l.startsWith(`OK ${check}:`)), check).toBe(true);
    expect(r.out.some((l) => l.startsWith("REFUSED"))).toBe(false);
    expect(r.writes).toEqual([]);
    expect(r.out.at(-1)).toContain("Nothing is recorded");
    expect(r.out.find((l) => l.startsWith("OK pull-request"))).toBe("OK pull-request: merged PR #900");
  });

  it("OS-2 passes an epic whose sub-issues are all closed in its milestone, with no PR of its own", () => {
    const r = go({ subs: [sub(783), sub(784)] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("OK breakdown: has 2 linked sub-issues");
    expect(r.out).toContain("OK children: 2 sub-issues in order");
    expect(r.out).toContain("OK pull-request: an epic: its sub-issues carry the PRs");
  });

  it("OS-3 refuses: no milestone", () => {
    const r = go({ ...story, issue: ok({ number: 782, state: "open", milestone: null }) });
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED milestone"))).toContain("no milestone");
  });

  it("OS-4 refuses: no parent epic and no sub-issues, or a parent without the epic label", () => {
    expect(go({ ...story, parent: NO_PARENT }).out.find((l) => l.startsWith("REFUSED breakdown"))).toContain("no parent epic and no sub-issues");
    const plain = go({ ...story, parent: ok({ number: 700, state: "open", milestone: M, labels: [{ name: "type:chore" }] }) });
    expect(plain.code).toBe(1);
    expect(plain.out.find((l) => l.startsWith("REFUSED breakdown"))).toContain("the parent #700 has no label type:epic");
  });

  it("OS-5 epic: a sub-issue in another milestone needs the exact line Moved #N: reason, on the epic or on the sub-issue", () => {
    const subs = [sub(783, "closed", OTHER)];
    const refused = go({ subs });
    expect(refused.code).toBe(1);
    expect(refused.out.find((l) => l.startsWith("REFUSED children"))).toContain('the line "Moved #783: <reason>" is on neither #782 nor #783');
    expect(go({ subs, comments: { 782: ["Moved #783: it waits for the bank."] } }).code).toBe(0);
    expect(go({ subs, comments: { 783: ["hello\nMoved #783: it waits for the bank."] } }).code).toBe(0);
    // Not markers: words inside a sentence, a negative sentence, another number, no reason, other letter case
    for (const body of ["#783 is in the wrong milestone", "Moved #78: x", "Moved #7830: x", "We have not Moved #783: x", "Moved #783:", "moved #783: x", "Please do not mention Moved #783 here", "Carried over #783: x"]) {
      expect(go({ subs, comments: { 782: [body] } }).code, body).toBe(1);
    }
  });

  it("OS-6 epic: an open sub-issue needs the exact line Carried over #N: reason, and a negative sentence does not count", () => {
    const subs = [sub(783, "open")];
    const refused = go({ subs });
    expect(refused.code).toBe(1);
    expect(refused.out.find((l) => l.startsWith("REFUSED children"))).toContain('the line "Carried over #783: <reason>"');
    expect(go({ subs, comments: { 782: ["Carried over #783: it goes to the next round."] } }).code).toBe(0);
    expect(go({ subs, comments: { 783: ["Carried over #783: it goes to the next round."] } }).code).toBe(0);
    for (const body of ["#783 is carried over to the next round.", "#783 must not be carried over", "see #783", "Moved #783: x"]) expect(go({ subs, comments: { 782: [body] } }).code, body).toBe(1);
  });

  it("OS-7 story: a closed parent with an open story is inconsistent, a closed parent with a closed story is fine", () => {
    const closedParent = ok({ number: 781, state: "closed", milestone: M, labels: [{ name: "type:epic" }] });
    const r = go({ ...story, parent: closedParent });
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED parent"))).toContain("closed but #782 is open");
    expect(go({ ...story, parent: closedParent, issue: ok({ number: 782, state: "closed", milestone: M, body: "" }) }).code).toBe(0);
  });

  it("OS-8 a story in another milestone than its epic is refused, unless Moved #N: reason is on the epic or the story", () => {
    const other = ok({ number: 782, state: "open", milestone: OTHER, body: "" });
    const r = go({ ...story, issue: other });
    expect(r.code).toBe(1);
    expect(r.out.find((l) => l.startsWith("REFUSED breakdown"))).toContain("is not the milestone of the epic #781");
    expect(go({ ...story, issue: other, comments: { 781: ["Moved #782: the bank."] } }).code).toBe(0);
    expect(go({ ...story, issue: other, comments: { 782: ["Moved #782: the bank."] } }).code).toBe(0);
  });

  it("OS-9 pull requests: an open PR refuses and asks for --pr, a closed one with no merge does not count, and no PR at all refuses", () => {
    const timeline = [crossRef(900), crossRef(901), crossRef(902), { event: "labeled" }];
    const open = go({ ...story, timeline, pulls: { 900: openPull(900), 901: pull(901), 902: openPull(902, { body: "Refs #999" }) } });
    expect(open.code).toBe(1);
    expect(open.out.find((l) => l.startsWith("REFUSED pull-request"))).toContain("PR #900 names #782 and is not merged: name the closing PR with --pr <number>");
    const merged = go({ ...story, timeline, pulls: { 900: pull(900), 901: pull(901), 902: openPull(902, { body: "Refs #999" }) } });
    expect(merged.code).toBe(0);
    expect(merged.out.find((l) => l.startsWith("OK pull-request"))).toContain("#900, #901");
    const abandoned = go({ ...story, timeline: [crossRef(900)], pulls: { 900: pull(900, { merged_at: null }) } });
    expect(abandoned.code).toBe(1);
    expect(abandoned.out.find((l) => l.startsWith("REFUSED pull-request"))).toContain("PR #900 was closed with no merge");
    const none = go({ ...story, timeline: [] });
    expect(none.code).toBe(1);
    expect(none.out.find((l) => l.startsWith("REFUSED pull-request"))).toContain("no merged PR names #782");
  });

  it("OS-10 an issue with no PR passes with the marker line No code: reason, on the issue or in its body, and with no other text", () => {
    const bare: Setup = { parent: epic, timeline: [] };
    expect(go({ ...bare, comments: { 782: ["No code: a decision, nothing to build."] } }).code).toBe(0);
    expect(go({ ...bare, issue: ok({ number: 782, state: "open", milestone: M, body: "text\nNo code: a decision." }) }).code).toBe(0);
    for (const body of ["there is no code", "No code:", "We said No code: x", "no code: x"]) expect(go({ ...bare, comments: { 782: [body] } }).code, body).toBe(1);
  });

  it("OS-11 --pr: the closing PR may be open and ready, or merged; a draft, a closed one, one that asks for changes, one that is not ready or one that does not name the issue refuses", () => {
    const argv = ["782", "--pr", "900"];
    const base = { parent: epic, timeline: [crossRef(900)] };
    const ready = go({ ...base, pulls: { 900: openPull(900) }, reviews: { 900: [{ state: "APPROVED", user: { login: "a" } }] } }, argv);
    expect(ready.code).toBe(0);
    expect(ready.out.find((l) => l.startsWith("OK pull-request"))).toContain("the closing PR #900 is open and ready to merge (1 approving review");
    expect(go({ ...base, pulls: { 900: pull(900) } }, argv).out.find((l) => l.startsWith("OK pull-request"))).toBe("OK pull-request: the closing PR #900 is merged");
    const refuse = (pr: Record<string, unknown>, reviews: unknown[] = []) => go({ ...base, pulls: { 900: pr }, reviews: { 900: reviews } }, argv);
    expect(refuse(openPull(900, { draft: true })).out.join("\n")).toContain("is a draft");
    expect(refuse(pull(900, { merged_at: null })).out.join("\n")).toContain("was closed with no merge");
    expect(refuse(openPull(900), [{ state: "CHANGES_REQUESTED", user: { login: "a" } }]).out.join("\n")).toContain("asks for changes");
    // The latest review of a person counts
    expect(refuse(openPull(900), [{ state: "CHANGES_REQUESTED", user: { login: "a" } }, { state: "APPROVED", user: { login: "a" } }]).code).toBe(0);
    expect(refuse(openPull(900, { mergeable_state: "dirty", mergeable: false })).out.join("\n")).toContain("is not ready to merge");
    expect(refuse(openPull(900, { mergeable_state: "blocked" })).code).toBe(1);
    expect(refuse(openPull(900, { body: "Refs #999" })).out.join("\n")).toContain("does not name #782");
    // Another open PR still refuses
    const second = go({ ...base, timeline: [crossRef(900), crossRef(901)], pulls: { 900: openPull(900), 901: openPull(901) } }, argv);
    expect(second.out.find((l) => l.startsWith("REFUSED pull-request"))).toContain("PR #901 names #782 and is not merged");
    // Mergeability not worked out yet: exit 2, not a pass
    expect(refuse(openPull(900, { mergeable: null })).code).toBe(2);
  });

  it("OS-12 lists of more than 100 entries are read in full: sub-issues, comments and the timeline", () => {
    const subs = Array.from({ length: 230 }, (_, i) => sub(1000 + i));
    const r = go({ subs });
    expect(r.code).toBe(0);
    expect(r.out).toContain("OK breakdown: has 230 linked sub-issues");
    // The 230th sub-issue is open: it is read, so the run refuses
    const last = go({ subs: [...subs.slice(0, 229), sub(1229, "open")] });
    expect(last.code).toBe(1);
    expect(last.out.find((l) => l.startsWith("REFUSED children"))).toContain("#1229 is open");
    // A marker on the 150th comment is found
    const comments = Array.from({ length: 150 }, (_, i) => (i === 149 ? "Carried over #1229: later." : `note ${i}`));
    expect(go({ subs: [...subs.slice(0, 229), sub(1229, "open")], comments: { 782: comments } }).code).toBe(0);
    // A timeline of 120 entries before the PR
    const timeline = [...Array.from({ length: 120 }, () => ({ event: "labeled" })), crossRef(900)];
    expect(go({ ...story, timeline }).out).toContain("OK pull-request: merged PR #900");
  });

  it("OS-13 exits 2 when gh fails or an answer cannot be read, with no output line and no write", () => {
    const bad: Answer = { status: 0, stdout: "{nope", stderr: "" };
    const cases: Setup[] = [
      { issue: FAIL }, { issue: bad }, { issue: ok([]) }, { issue: ok({ number: 5, state: "open", milestone: M }) }, { issue: ok({ number: 782, state: "open" }) },
      { parent: FAIL }, { parent: ok({ number: 781 }) }, { ...story, subs: FAIL }, { ...story, subs: ok({}) }, { ...story, subs: [{ number: 1 }] },
      { subs: [sub(783, "open")], comments: { 782: FAIL } }, { ...story, timeline: FAIL }, { ...story, timeline: ok({}) },
      { ...story, timeline: [crossRef(900)], pulls: { 900: FAIL } }, { ...story, timeline: [crossRef(900)], pulls: { 900: { number: 900 } } },
      { ...story, other: { "repos/OWNER/REPO/issues/782/sub_issues": bad } },
    ];
    cases.forEach((setup, i) => {
      const r = go(setup, REC);
      expect(r.code, `case ${i}`).toBe(2);
      expect(r.out, `case ${i}`).toEqual([]);
      expect(r.err.join("\n"), `case ${i}`).toContain("This is not a pass");
      expect(r.writes, `case ${i}`).toEqual([]);
    });
  });

  it("OS-14 --record with a pass posts one comment in the fixed format, and nothing else is written", () => {
    const r = go(story, ["782", "--record", "--ref", "v1.16.0"]);
    expect(r.code).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0].endpoint).toBe("repos/OWNER/REPO/issues/782/comments");
    const body = (r.writes[0].post as { body: string }).body;
    const lines = body.split("\n");
    expect(lines[0]).toBe(PASS_TITLE);
    expect(lines[1]).toMatch(/^Scrum-Record: issue=782 ref=v1\.16\.0 pr=none checksum=[0-9a-f]{64}$/);
    expect(lines[2]).toBe("Date: 2026-12-04 (UTC)");
    expect(lines[3]).toBe("Ref (commit or release): v1.16.0");
    expect(lines[4]).toBe("Closing PR: none");
    for (const check of CHECKS) expect(body).toContain(`- ${check}:`);
    expect(parseRecord(body)).toMatchObject({ issue: 782, ref: "v1.16.0", pr: null });
    expect(r.out.at(-1)).toBe("Ork Scrum: PASS recorded on #782.");
  });

  it("OS-15 --pr and --record: the record names the closing PR, and the checksum is the same after the merge", () => {
    const base = { parent: epic, timeline: [crossRef(900)] };
    const before = go({ ...base, pulls: { 900: openPull(900) } }, ["782", "--pr", "900", "--record", "--ref", "abc1234"]);
    expect(before.code).toBe(0);
    const body = (before.writes[0].post as { body: string }).body;
    expect(body).toContain("Closing PR: #900");
    const record = parseRecord(body)!;
    expect(record.pr).toBe(900);
    // After the merge, with the comment on the issue, the checks give the same checksum
    const { run } = fakeRun({ ...base, pulls: { 900: pull(900) }, comments: { 782: [body] } });
    expect(verifyPass(782, run)).toMatchObject({ ok: true });
  });

  it("OS-16 verifyPass: no record, a hand typed line, a wrong checksum, another issue or ref, and a pass that no longer holds are refused", () => {
    const checks = scrumIssue(782, fakeRun(story).run).checks;
    const good = passComment({ number: 782, ref: "abc1234", pr: null, date: "2026-12-04", checks });
    const check = (bodies: string[], setup: Setup = story) => verifyPass(782, fakeRun({ ...setup, comments: { 782: bodies } }).run) as { ok: boolean; problems?: string[] };
    expect(check([good]).ok).toBe(true);
    const none = check([]);
    expect(none.ok).toBe(false);
    expect(none.problems?.[0]).toContain("has no recorded pass");
    expect(check(["Ork Scrum: PASS"]).ok).toBe(false);
    expect(check(["Ork Scrum: PASS\nDate: today"]).ok).toBe(false);
    expect(check([good.replace(/checksum=[0-9a-f]{64}/, `checksum=${"0".repeat(64)}`)]).problems?.[0]).toContain("checksum that the checks do not give now");
    expect(check([good.replace("issue=782", "issue=781")]).ok).toBe(false);
    // A changed ref in the line breaks the checksum
    expect(check([good.replace("ref=abc1234", "ref=other")]).ok).toBe(false);
    // The structure changed after the pass: the milestone of the epic moved
    const moved = check([good], { ...story, parent: ok({ number: 781, state: "open", milestone: OTHER, labels: [{ name: "type:epic" }] }) });
    expect(moved.ok).toBe(false);
    expect(moved.problems?.[0]).toContain("does not hold now");
    // A valid record among several: the latest valid one counts
    expect(check([good, "chatter", "Ork Scrum: PASS"]).ok).toBe(true);
  });

  it("OS-17 the checksum is made from the stable part: it does not depend on the date, the text or the state of a PR", () => {
    const a = [{ check: "milestone", ok: true, text: "one text", stable: "milestone:M" }];
    const b = [{ check: "milestone", ok: true, text: "another text", stable: "milestone:M" }];
    expect(fingerprint(1, "r", a)).toBe(fingerprint(1, "r", b));
    expect(fingerprint(1, "r", a)).not.toBe(fingerprint(2, "r", a));
    expect(fingerprint(1, "r", a)).not.toBe(fingerprint(1, "s", a));
    expect(fingerprint(1, "r", a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("OS-18 --record writes nothing on a refusal, a failed write is exit 2, and a pass for the same ref is not posted twice", () => {
    const refused = go({ ...story, parent: NO_PARENT }, REC);
    expect(refused.code).toBe(1);
    expect(refused.writes).toEqual([]);
    const failed = go({ ...story, post: { status: 1, stdout: "", stderr: "gh: HTTP 403" } }, REC);
    expect(failed.code).toBe(2);
    expect(failed.err.join("\n")).toContain("The pass is not recorded");
    expect(failed.out.join("\n")).not.toContain("recorded on");
    const first = go(story, REC);
    const body = (first.writes[0].post as { body: string }).body;
    const again = go({ ...story, comments: { 782: [body] } }, REC);
    expect(again.code).toBe(0);
    expect(again.writes).toEqual([]);
    expect(again.out.at(-1)).toContain("already recorded on #782");
    // Another ref posts
    expect(go({ ...story, comments: { 782: [body] } }, ["782", "--record", "--ref", "v2"]).writes).toHaveLength(1);
  });

  it("OS-19 without --record there is no write at all", () => {
    expect(go(story).writes).toEqual([]);
    expect(go({}).writes).toEqual([]);
  });

  it("OS-20 the command line: the three forms, and no skip option", () => {
    expect(parseArgs(["12"])).toEqual({ number: 12, pr: null, record: false, ref: null, ready: false });
    expect(parseArgs(["12", "--ready"])).toEqual({ number: 12, pr: null, record: false, ref: null, ready: true });
    expect(parseArgs(["12", "--pr", "30", "--record", "--ref", "abc1234"])).toEqual({ number: 12, pr: 30, record: true, ref: "abc1234", ready: false });
    expect(parseArgs(["--release", "v1.16.0"])).toEqual({ release: "v1.16.0", record: false });
    expect(parseArgs(["--release", "v1.16.0", "--record"])).toEqual({ release: "v1.16.0", record: true });
    expect(parseArgs(["--release", "v1.15.9..main"])).toEqual({ release: "v1.15.9..main", record: false });
    const bad = [[], ["x"], ["1", "2"], ["12", "--record"], ["12", "--ref", "abc"], ["12", "--record", "--ref"], ["12", "--record", "--ref", "a b"], ["12", "--record", "--ref", "$(x)"], ["12", "--allow"], ["12", "--force"], ["12", "--pr"], ["12", "--pr", "x"], ["--release"], ["--release", "v1", "12"], ["--release", "v1", "--ref", "x"], ["--release", "v1", "--pr", "3"], ["--release", "a b"], ["12", "--ready", "--record", "--ref", "abc1234"], ["12", "--ready", "--record"], ["12", "--ready", "--ref", "abc1234"], ["--release", "v1", "--ready"], ["--release", "a...b"], ["--release", "a..b..c"], ["--release", "a.."]];
    for (const argv of bad) {
      expect(parseArgs(argv), argv.join(" ")).toHaveProperty("error");
      expect(go({}, argv).code).toBe(2);
    }
    expect(readFileSync(path.resolve(__dirname, "ork-scrum.mjs"), "utf8")).not.toMatch(/--allow|--force|--skip/);
  });

  it("OS-21 the default runner sends a POST with the body on stdin and maps a spawn error", () => {
    const seen: { cmd: string; args: string[]; opts: { input?: string } }[] = [];
    const run = ghRunner(((cmd: string, args: string[], opts: { input?: string }) => {
      seen.push({ cmd, args, opts });
      return { status: 0, stdout: "{}", stderr: "" };
    }) as never);
    run("repos/x/issues/1");
    run("repos/x/issues/1/comments", { body: "hi" });
    expect(seen[0].args).toEqual(["-u", "NODE_OPTIONS", "gh", "api", "repos/x/issues/1"]);
    expect(seen[1].args).toEqual(["-u", "NODE_OPTIONS", "gh", "api", "repos/x/issues/1/comments", "--method", "POST", "--input", "-"]);
    expect(seen[1].opts.input).toBe('{"body":"hi"}');
    expect(ghRunner((() => ({ error: new Error("ENOENT") })) as never)("x").status).toBeNull();
  });
});

describe("ork-scrum READY: it never records and its output is never read as a pass", () => {
  it("RD-I8 --ready with --record or --ref exits 2 and posts nothing, and the READY output is no record for close-loop or merge-check", () => {
    for (const argv of [["782", "--ready", "--record", "--ref", "abc1234"], ["782", "--ready", "--record"], ["782", "--ready", "--ref", "abc1234"]]) {
      const r = go(story, argv);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.writes).toEqual([]);
      expect(r.err.join("\n")).toContain("--ready records nothing");
    }
    const ready = go(story, ["782", "--ready"]);
    expect(ready.writes).toEqual([]);
    const text = ready.out.join("\n");
    expect(text).toContain("READY");
    expect(text).not.toContain("Ork Scrum: PASS");
    expect(parseRecord(text)).toBeNull();
    expect(parseRecord(`Ork Scrum: READY FOR REVIEW\nScrum-Record: issue=782 ref=abc1234 pr=none checksum=${"0".repeat(64)}`)).toBeNull();
    const verdict = verifyPass(782, fakeRun({ ...story, comments: { 782: [text] } }).run) as { ok: boolean; problems?: string[] };
    expect(verdict.ok).toBe(false);
    expect(verdict.problems?.[0]).toContain("has no recorded pass");
  });
});

describe("ork-scrum --release", () => {
  const R = "repos/OWNER/REPO";
  const SHA = (n: number) => `${String(n).repeat(40)}`.slice(0, 40);
  const commitOf = (ref: string, sha: string) => ({ [`${R}/commits/${ref}`]: ok({ sha }) });
  const pullsFor = (sha: string, prs: unknown[]) => ({ [`${R}/commits/${sha}/pulls`]: ok(prs) });
  const releasePr = (number: number, body: string, merged = true) => ({ number, state: "closed", title: "Release", body, merged_at: merged ? "2026-12-04T00:00:00Z" : null, head: { sha: BUILD } });
  const issueOf = (number: number) => ok({ number, state: "closed", milestone: M, body: "" });

  /** A router that answers per issue: #781 is the closing issue with sub-issues #782 and #783, each a story with a merged PR 901 */
  function routed(extra: Record<string, Answer> = {}, opts: { subs?: number[]; closing?: number[] } = {}) {
    const posts: { endpoint: string; body: string }[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const subsOf = opts.subs ?? [782, 783];
    const base = fakeRun({ parent: NO_PARENT, issue: ok({ number: 781, state: "open", milestone: M, body: "" }), subs: subsOf.map((n) => sub(n)), timeline: [crossRef(900)], pulls: { 900: releasePr(900, "Closes #781") }, other: extra });
    const run = (endpoint: string, post?: unknown): Answer => {
      if (post !== undefined) {
        posts.push({ endpoint, body: (post as { body: string }).body });
        return ok({ id: 1 });
      }
      const m = /issues\/(\d+)(\/[a-z_]+)?(\?|$)/.exec(endpoint);
      const number = m ? Number(m[1]) : 0;
      if (m && subsOf.includes(number)) {
        if (m[2] === "/parent") return epic;
        if (m[2] === "/sub_issues") return ok([]);
        if (m[2] === "/comments") return ok([cmt(evidenceLines(901))]);
        if (m[2] === "/timeline") return ok([crossRef(901)]);
        return issueOf(number);
      }
      if (/pulls\/901$/.test(endpoint.split("?")[0])) return ok(pull(901, { body: "Refs #782 and #783" }));
      return base.run(endpoint);
    };
    const go = (argv: string[]) => ({ code: main(argv, { run, log: (l: string) => out.push(l), error: (l: string) => err.push(l), now: () => new Date("2026-12-04T10:00:00Z") }), out, err, posts });
    return go;
  }

  it("RL-1 a tag on the squash commit of one PR: the target is the issue that PR closes and its sub-issues, all checked, the pass recorded on the closing issue", () => {
    const r = routed({ ...commitOf("v1.16.0", SHA(1)), ...pullsFor(SHA(1), [releasePr(900, "Closes #781")]) })(["--release", "v1.16.0", "--record"]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toBe("OK release: v1.16.0 holds PR #900 and closes #781; sub-issues #782, #783 are checked too");
    for (const n of [781, 782, 783]) for (const check of CHECKS) expect(r.out.some((l) => l.startsWith(`OK #${n} ${check}:`)), `#${n} ${check}`).toBe(true);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0].endpoint).toBe("repos/OWNER/REPO/issues/781/comments");
    expect(parseRecord(r.posts[0].body)).toMatchObject({ issue: 781, ref: "v1.16.0", pr: 900 });
  });

  it("RL-2 a range <base>..<head> holds every PR merged in it, also when the head is not tagged yet: a release with two PRs checks both", () => {
    const extra = {
      ...commitOf("v1.15.9", SHA(1)),
      ...commitOf("main", SHA(2)),
      [`${R}/compare/${SHA(1)}...${SHA(2)}?per_page=100&page=1`]: ok({ total_commits: 2, commits: [{ sha: SHA(3) }, { sha: SHA(4) }] }),
      ...pullsFor(SHA(3), [releasePr(900, "Closes #781")]),
      ...pullsFor(SHA(4), [releasePr(902, "Refs #782 only")]),
      [`${R}/pulls/902`]: ok(releasePr(902, "Refs #782 only")),
    };
    const r = routed(extra, { subs: [782, 783] })(["--release", "v1.15.9..main", "--record"]);
    expect(r.err).toEqual([]);
    expect(r.out[0]).toContain("holds PR #900, #902 and closes #781");
    expect(r.out.some((l) => l.startsWith("OK #781 milestone"))).toBe(true);
    // The record goes on the closing issue only, with the range as the ref
    expect(r.posts).toHaveLength(1);
    expect(parseRecord(r.posts[0].body)).toMatchObject({ issue: 781, ref: "v1.15.9..main", pr: 900 });
  });

  it("RL-3 the range is read in pages, and a range of more than 500 commits is an error, never a cut list", () => {
    const page = (n: number) => `${R}/compare/${SHA(1)}...${SHA(2)}?per_page=100&page=${n}`;
    const shas = Array.from({ length: 130 }, (_, i) => `${String(i).padStart(2, "0")}${"a".repeat(38)}`);
    const extra: Record<string, Answer> = { ...commitOf("a", SHA(1)), ...commitOf("b", SHA(2)), [page(1)]: ok({ total_commits: 130, commits: shas.slice(0, 100).map((sha) => ({ sha })) }), [page(2)]: ok({ total_commits: 130, commits: shas.slice(100).map((sha) => ({ sha })) }) };
    for (const sha of shas) Object.assign(extra, pullsFor(sha, [releasePr(900, "Closes #781")]));
    const r = routed(extra)(["--release", "a..b"]);
    expect(r.err).toEqual([]);
    expect(r.out[0]).toContain("holds PR #900");
    const huge = routed({ ...commitOf("a", SHA(1)), ...commitOf("b", SHA(2)), [page(1)]: ok({ total_commits: 900, commits: shas.slice(0, 100).map((sha) => ({ sha })) }), [page(2)]: ok({ total_commits: 900, commits: shas.slice(0, 100).map((sha) => ({ sha })) }), [page(3)]: ok({ total_commits: 900, commits: shas.slice(0, 100).map((sha) => ({ sha })) }), [page(4)]: ok({ total_commits: 900, commits: shas.slice(0, 100).map((sha) => ({ sha })) }), [page(5)]: ok({ total_commits: 900, commits: shas.slice(0, 100).map((sha) => ({ sha })) }) })(["--release", "a..b"]);
    expect(huge.code).toBe(2);
    expect(huge.err.join("\n")).toContain("more than 500 commits");
  });

  it("RL-4 a PR that names no issue, a commit that no merged PR holds, and a range with no PR refuse the release with the fix, and record nothing", () => {
    const none = routed({ ...commitOf("v1.16.0", SHA(1)), ...pullsFor(SHA(1), [releasePr(900, "no issue here")]) })(["--release", "v1.16.0", "--record"]);
    expect(none.code).toBe(1);
    expect(none.out[0]).toContain('PR #900 names no issue: write "Closes #<issue>" (or "Refs #<issue>")');
    expect(none.posts).toEqual([]);
    const bare = routed({ ...commitOf("v1.16.0", SHA(1)), ...pullsFor(SHA(1), []) })(["--release", "v1.16.0", "--record"]);
    expect(bare.code).toBe(1);
    expect(bare.out[0]).toContain("is held by no merged PR");
    const open = routed({ ...commitOf("v1.16.0", SHA(1)), ...pullsFor(SHA(1), [releasePr(900, "Closes #781", false)]) })(["--release", "v1.16.0"]);
    expect(open.code).toBe(1);
  });

  it("RL-5 a refused closing issue refuses the release and records nothing", () => {
    const r = routed({ ...commitOf("v1.16.0", SHA(1)), ...pullsFor(SHA(1), [releasePr(900, "Closes #781")]) }, { subs: [] })(["--release", "v1.16.0", "--record"]);
    expect(r.code).toBe(1);
    expect(r.out.some((l) => l.startsWith("REFUSED #781 breakdown"))).toBe(true);
    expect(r.out.at(-1)).toContain("do not sign it off");
    expect(r.posts).toEqual([]);
  });

  it("RL-6 exits 2 when a ref, the range or the PRs of a commit cannot be read", () => {
    const argv = ["--release", "v1.16.0", "--record"];
    const go1 = (extra: Record<string, Answer>) => routed(extra)(argv);
    expect(go1({ [`${R}/commits/v1.16.0`]: FAIL }).code).toBe(2);
    expect(go1({ [`${R}/commits/v1.16.0`]: ok({ sha: "short" }) }).code).toBe(2);
    expect(go1({ ...commitOf("v1.16.0", SHA(1)), [`${R}/commits/${SHA(1)}/pulls`]: FAIL }).code).toBe(2);
    expect(go1({ ...commitOf("v1.16.0", SHA(1)), [`${R}/commits/${SHA(1)}/pulls`]: ok({}) }).code).toBe(2);
    const range = routed({ ...commitOf("a", SHA(1)), ...commitOf("b", SHA(2)), [`${R}/compare/${SHA(1)}...${SHA(2)}?per_page=100&page=1`]: ok({ commits: [] }) })(["--release", "a..b"]);
    expect(range.code).toBe(2);
  });
});

/**
 * Ork Scrum runs on demand at done time and never by itself: no schedule, no hook, no background runner, no workflow step starts it.
 * Only the docs, its own files and the agents that describe it may name it. (L8: this is a test of the repo files. It cannot see a
 * schedule that someone makes outside the repo, for example in a cloud routine or the cron of a machine.)
 */
const ROOT = path.resolve(__dirname, "../..");
function filesUnder(dir: string, skip: string[] = []): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (skip.includes(name)) continue;
    if (statSync(full).isDirectory()) out.push(...filesUnder(full, skip));
    else out.push(full);
  }
  return out;
}
const exists = (rel: string) => {
  try {
    return statSync(path.join(ROOT, rel)).isFile() || statSync(path.join(ROOT, rel)).isDirectory();
  } catch {
    return false;
  }
};
const expand = (rel: string) => (exists(rel) ? (statSync(path.join(ROOT, rel)).isDirectory() ? filesUnder(path.join(ROOT, rel)) : [path.join(ROOT, rel)]) : []);
const rel = (file: string) => path.relative(ROOT, file);

/** The files that can start something by themselves: the CI and git hooks, the Claude hooks and settings, the workflows, launchd, package.json */
const RUNNERS = [".github", ".githooks", ".claude/hooks", ".claude/workflows", "scripts/github/launchd", "package.json", ...readdirSync(path.join(ROOT, ".claude")).filter((n) => /^settings.*\.json$/.test(n)).map((n) => `.claude/${n}`)].flatMap(expand);

/** Phrases that say it never runs by itself. They are cut out of a line before the scan, so a line cannot hide a bad word behind a "no". */
const SAFE_PHRASES = [
  /no schedule, no hook and no background run/gi,
  /no schedule, no hook, no background runner/gi,
  /never on a schedule, from a hook or in the background/gi,
  /never run in the background, on a schedule or from a hook/gi,
  /never in the background/gi,
  /never by itself/gi,
  /on a schedule, from a hook or in the background/gi,
];
const SCHEDULE_WORDS = /\b(cron|schedule[sd]?|hourly|daily|nightly|launchd|background|setInterval|watch|routine|every\s+\d)\b|\bhooks?\b|(?<![\w-])loops?(?![\w-])/i;

describe("ork-scrum has no caller that runs by itself", () => {
  it("GD-1 no CI file, git hook, Claude hook, Claude settings file, workflow, launchd file or package.json starts ork-scrum, ork-ops, ork-release or ork-retro", () => {
    // The read only hook names ork-ops and ork-release to RESTRICT them, and the README of the workflows documents all four
    const allowed: Record<string, string[]> = { "ork-scrum": [], "ork-ops": [".claude/hooks/read-only-checkers.mjs"], "ork-release": [".claude/hooks/read-only-checkers.mjs"], "ork-retro": [] };
    const runners = [...RUNNERS, ...expand("docs/ci")];
    for (const [name, also] of Object.entries(allowed)) {
      const naming = runners.filter((file) => new RegExp(name, "i").test(readFileSync(file, "utf8"))).map(rel);
      expect(naming.filter((file) => file !== ".claude/workflows/README.md" && !file.endsWith(".test.ts") && !also.includes(file)), name).toEqual([]);
    }
    for (const workflow of ["ork-build.js", "ork-verify.js", "ork-design.js"]) {
      const text = readFileSync(path.join(ROOT, ".claude/workflows", workflow), "utf8");
      for (const name of Object.keys(allowed)) expect(text, `${workflow} ${name}`).not.toMatch(new RegExp(`agentType: '${name}'`));
    }
  });

  it("GD-2 no line that names it in .claude/, docs/ or the root Markdown files holds a schedule word, once the safe phrases are cut out of the line", () => {
    const files = [...filesUnder(path.join(ROOT, ".claude"), ["worktrees", "node_modules", "agent-memory", "data"]), ...filesUnder(path.join(ROOT, "docs"), ["adr", "planning", "releases", "wireframes"]), ...readdirSync(ROOT).filter((n) => n.endsWith(".md")).map((n) => path.join(ROOT, n))];
    const found: string[] = [];
    for (const file of files) {
      if (!/\.(md|js|mjs|ts|json|ya?ml|sh|cjs)$/.test(file) || file.endsWith(".test.ts")) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        if (!/ork-scrum/i.test(line)) return;
        const cleaned = SAFE_PHRASES.reduce((text, phrase) => text.replace(phrase, ""), line);
        if (SCHEDULE_WORDS.test(cleaned)) found.push(`${rel(file)}:${i + 1}: ${line.slice(0, 120)}`);
      });
    }
    expect(found).toEqual([]);
  });

  it("GD-3 a bad word behind a negative word is still caught: the scan cuts only the safe phrases", () => {
    const scan = (line: string) => SCHEDULE_WORDS.test(SAFE_PHRASES.reduce((text, phrase) => text.replace(phrase, ""), line));
    expect(scan("ork-scrum has no schedule, no hook and no background run")).toBe(false);
    expect(scan("run ork-scrum every day, never mind the cron")).toBe(true);
    expect(scan("not only a hook: ork-scrum runs nightly")).toBe(true);
    expect(scan("ork-scrum, no problem, in a loop")).toBe(true);
  });

  it("GD-4 the workflows and the gate runner never start it: the script is not in any agent call of a workflow", () => {
    for (const name of ["ork-build.js", "ork-verify.js", "ork-design.js"]) {
      expect(readFileSync(path.join(ROOT, ".claude/workflows", name), "utf8"), name).not.toMatch(/ork-scrum\.mjs/);
    }
  });

  it("GD-5 the scripts of package.json do not run it, and the only script files that import it are close-loop and merge-check (they verify a pass, they never record one)", () => {
    // The flow has no package.json of its own: the one of the clone, above the sample project, holds the scripts
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "../package.json"), "utf8")) as { scripts?: Record<string, string> };
    for (const [name, command] of Object.entries(pkg.scripts ?? {})) expect(command, name).not.toMatch(/ork-scrum/);
    const importers = filesUnder(path.join(ROOT, "scripts")).filter((file) => /\.(mjs|js|ts)$/.test(file) && !file.endsWith(".test.ts") && /ork-scrum/.test(readFileSync(file, "utf8")) && !file.endsWith("ork-scrum.mjs")).map(rel);
    expect(importers).toEqual(["scripts/github/close-loop.mjs", "scripts/github/evidence-rules.mjs", "scripts/github/merge-check.mjs"]);
    for (const file of importers) expect(readFileSync(path.join(ROOT, file), "utf8"), file).not.toMatch(/recordPass|passComment/);
  });
});
