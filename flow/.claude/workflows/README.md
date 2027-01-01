# Ork workflows

Ork is a generic full stack agentic workflow for Claude Code: the agents and the workflows that design, build and verify a product. The orchestrator (the main session, on Opus) plans and judges. The agents do the work on cheaper models.

## The arg `main`

Every workflow needs the arg `main`: the absolute path of the main tree of the project, for example `main: "/work/my-project"`. A workflow script has no file system access and cannot find the project itself, and the workflow files can be links that many projects share, so they hold no path. The agents read the product context and run the flow scripts from the main tree. A run without a valid `main` returns `{ error }` and runs no agent.

## Products

Every workflow takes the arg `product`. The tables of the workflow files hold three SAMPLE products: `shop`, `site` and `billing`. Without the arg the product is `shop`, the first row. Each product has one context file, `.claude/products/<product>.md`. It holds what is product specific: the decisions and specs to read, the money and email rules, the security focus, the test data rules and the facts of the test environment. The agents are generic: every brief starts with a product line that names the file, and every agent except the gate runner and the scribe reads it first, in the main tree, also when it works in a worktree.

- Each workflow has a `PRODUCTS` table with the product specific text of its briefs. A project replaces the sample rows with its own.
- A product whose context file is still a stub (`Status: stub.`) has `ready: false` in the tables of ork-build and ork-verify, and the workflows refuse it with `{ error }` before any agent runs. The workflows also refuse a ready row that lacks a key, so that no brief reads "undefined". `scripts/github/ork-flow.test.ts` checks that the tables match the `Status:` line of each file and that every ready row has every key.
- `ork-design` has its own readiness: a product is ready there when its row holds a design entry with every key of the first design entry. The entry holds all the product text of the design briefs: the research topics, the items of the design brief, the rules of the open tags, the ADR range and the number of the first new draft.
- `scripts/github/next-ready.mjs` prints `product` in the args when it knows it: a line `product:` in the Build section wins, else the Track of the board names it.

## Compact reports

Every Ork agent writes its full evidence to a file and returns a short structured summary with the file path. The orchestrator opens a file only when it needs it.

- Each run writes its reports to one folder outside the repo, and the result names it as `reports`: `/tmp/orkus/<product>/<branch or slice>/build` for ork-build, `.../fix-<judgedHead>` in fix mode, `/tmp/orkus/<product>/verify-<buildSha>/` with `full`, `recheck` or `escape-review` for ork-verify, and `/tmp/orkus/<product>/design/` with `new` or `revise` for ork-design. The researchers of ork-design write their reports into the research folder of the drafts.
- Every schema has `report`, the path of the file. Every summary aims to stay under 5,000 characters. A guard cuts a result copy that is larger, text by text, and the log says when a copy stays larger. Paths, ids, commits, verdicts, the check of a designer item and the fields of a ledger row are never cut.
- The guard works only on the copy of an answer that goes into the result. The run itself reads the uncut answers.
- A summary names the report file that its brief named. The run logs a warning when it names another path, or none.

## The team flow

The order in which work moves from agent to agent. An agent runs only when it is called: nothing in this flow runs in the background, on a schedule or in a loop.

```
ork-breakdown, ork-researcher, ork-designer, ork-engineer (with doc-scribe), ork-judge + ork-security, ork-qa, gate-runner, ork-scrum (READY), the second reviewer's Garden review, ork-scrum (PASS), ork-release, live, then ork-ops and ork-retro on call
```

Where the files differ from this order:

- `ork-release` prepares and records the release. The orchestrator deploys, and whether `ork-release` may deploy is an open decision of the owner.
- In `ork-build` the 9 gates run at the same time as the judge and the security review, before QA on Garden. The line above shows the gate runner after QA.
- The second reviewer is optional: `secondReviewer` in `.github/project.json`. Without one, skip its review and run Ork Scrum for the PASS.
- The designer's Garden verdict is a step of its own before the second reviewer's review (the line above does not name it). Ork Scrum reads it as the `Designer:` line, for a change to UI code.

- `ork-breakdown` turns the decision into an epic, sub-issues and a milestone, and is the Definition of Ready. The pre-work check must pass before any engineer starts.
- `ork-researcher` finds facts in code and docs. `ork-designer` writes the spec and lists what is open. `ork-engineer` builds one locked slice (`doc-scribe` formats the documents).
- `ork-judge` and `ork-security` review the change at the same moment, before `ork-qa`. `ork-qa` writes the test plan and runs the browser tests on Garden. `gate-runner` runs the 9 release checks.
- `ork-scrum` is the Definition of Done and runs twice. First `--ready`: it reads the structure and the judge, security, QA and gates lines, records nothing and prints READY FOR REVIEW; the second reviewer's Garden review starts only from that state. After APPROVED it runs again, checks all five lines and records the PASS: the merge, the close and the release sign-off need that recorded pass. An app code fix after the review voids the approval (a new build, a new review, a new final run).
- `ork-release` records the times after that APPROVED. Live production does not wait on the owner. `ork-ops` and `ork-retro` are called only when someone calls them: after a release, or when an incident is reported.

## Model map

| Agent | Model | Effort in workflows | Job |
|---|---|---|---|
| ork-researcher | sonnet | medium | Read-only maps with OBSERVED or ASSUMED evidence |
| ork-researcher (lane splitter) | opus | medium | Only in a high-risk build run of ork-build: reads only, cuts the changed paths into 2 to 4 review lanes by blast radius |
| ork-designer | opus | high | ADR drafts, specs, open questions, final verdict (each item measurable or judgment, with a check script for each measurable item) |
| ork-engineer (planner) | opus | high | Reads only, and writes only its report file. Cuts a slice into 1 to 4 work packages, preferably 2 or 3. Each package has a reading list, a `critical` flag and a kind |
| ork-engineer (package) | opus for a `critical` package of a high-risk slice, otherwise sonnet | high on both | Builds one work package in the slice worktree. Reads only its reading list and the files it changes |
| ork-qa | sonnet | medium | Test plan (PLAN), verification on the test environment (VERIFY), and the escape review of ork-verify |
| ork-judge | opus | high for a build review of a high-risk slice, otherwise medium | Adversarial review, findings only. Runs at the same time as the gates. In a high-risk build run it runs once for each review lane, on that lane only (section Review lanes). A short gate fix check runs on sonnet, medium |
| gate-runner | haiku | low | Runs the 9 gates, reports. Gate 3 runs by impact in every run that has a base. Gate 9 is the scope gate. In an ork-verify recheck, runs the check scripts of the designer. Runs the final orphan check |
| doc-scribe | haiku | low | Dash check, ADR template check, formatting. At release it also drafts the release notes and the help text |
| ork-security | opus | high for a high-risk change, otherwise medium | A required security review at the same moment as the judge, before QA: one more branch of ork-build next to the judge and the gates, and the security pass of ork-verify. Reads the diff, read only. A missing or failed verdict blocks as a judge verdict does |
| ork-ops | sonnet | not run by a workflow | Called only after a release or when an incident is reported: read only health checks and incident notes, never changes production |
| ork-release | haiku | not run by a workflow | Called only after the second reviewer posts APPROVED: prepares the release and records the lead, deploy, fail and recover times. The production deploy stays with the orchestrator (an open decision of the owner) |
| ork-retro | sonnet | not run by a workflow | Called once after each release: what went well, what to change, proposed checklist updates. Not a standing loop |
| ork-breakdown | haiku | not run by a workflow | Makes the GitHub breakdown after a decision: the epic or issue with sub-issues, milestones and links. Writes only GitHub issue structure and comments, never code. The pre-work check must pass before any engineer starts |
| ork-scrum (Ork Scrum) | haiku | not run by a workflow | The gate at done time: runs `scripts/github/ork-scrum.mjs` and records a pass with one comment. Writes only that comment. On demand, never on a schedule, from a hook or in the background |

## Token discipline

Every step re-reads its whole context, so the context size times the number of steps is the main cost. The rules:

- Every `agent()` call in a workflow sets `effort` from the table above. No step inherits the session effort.
- Every brief carries a "token discipline" line: read only the spec section, file list or diff the step needs; batch reads; never read a file twice; stop when done; keep tool output short.
- The judge reviews a slice diff against the slice section of the spec, not the whole repo. Re-reviews check only the findings they name, plus new HIGH problems.
- The quality gates do not change: the 9 gates, the judge, QA, the security pass and the designer verdict all stay.

## Final orphan check

Each ork-build and ork-verify run ends with one more step, phase `Orphan check`: a `gate-runner` agent runs `node <main tree>/scripts/github/orphan-check.mjs --root <main tree>`. The script stops orphaned load generators (a busy loop, `yes`, `stress`) wherever they run on the machine, and names the other orphans of the main tree and its worktrees. It stops no service. The step runs on every return after the first agent ran. The result gets `orphans: { stopped, left, errors, report }`, or `null` when the step failed.

## The breakdown gate and Ork Scrum

The breakdown is mandatory: the epic or issue with sub-issues and milestones exists before any build. ork-build enforces it in code. The arg `issue` is required (a run without it is an arg error and runs no agent). Its first call is the label `pre-work check` (phase Pre-work check): one Haiku gate runner runs `node <main tree>/scripts/github/pre-work-check.mjs <issue>` and returns the output and the exit code. The code passes only when the exit code is 0, every rule printed an OK line (`open`, `milestone`, `breakdown`) and no line says REFUSED or ERROR. Anything else, an agent that failed or an answer that cannot be read included, refuses the run before the label read and the planner, with the error `the pre-work check of issue #<n> refused the run, so no work starts: <the lines of the script>`. The script is read from the main tree, so a change to it counts after it merges. The engineer agents run the same check before their first edit (`ork-engineer.md`).

The code judges the text that a Haiku gate runner relays, not the exit of the script itself: an agent that invents OK lines would pass. This is a known limit, the same pattern as the label read. `close-loop.mjs` closes it for the done side, because it re-runs the checks itself. Ork Scrum is the partner at done time, with four forms: `scripts/github/ork-scrum.mjs <issue> --ready` (before the review of the second reviewer, records nothing), `<issue>` (check only), `<issue> --pr <n> --record --ref <ref>` (the PR about to merge is the closing PR) and `--release <tag> [--record]` (the release sign-off). The record is a comment with the fixed line `Scrum-Record: issue=<n> ref=<ref> pr=<n or none> checksum=<sha256>`, and `close-loop.mjs` refuses to close an issue without a record whose checksum the checks still give. The order at closing is: record the pass, run `scripts/github/merge-check.mjs <pr>` (it refuses a merge without the record), then merge or close (`docs/process/delivery-flow.md`, section 6). The evidence lines (judge, security, QA, gates, second reviewer) carry a source and are claimed verdicts, not the verdicts themselves: the one table of the rules is `docs/process/evidence-rules.md`.

## Risk in code

ork-build sets the risk of a run in code. The risk it uses is the highest of three: the risk it is given, the label `risk:high` of its issue, and the risk of the paths its diff touches.

- **The label read.** The issue is always set: the first call of the run is the pre-work check, and the second is one Haiku gate runner. It runs `gh issue view <issue> --json number,labels` in the main tree and returns the raw JSON line as the one string field `output`. The workflow parses it in code and checks that `number` is the issue of the run.
- **The refusal.** The run is refused before the planner when the label read failed, or when the issue has `risk:high` and the run has risk normal.
- **The path classes.** Each product row of `ork-build.js` has `critical`: the classes money, auth, email, schema and flow, each a list of globs. `**` spans any depth, `*` stays in one segment. The sample lists are examples: a project fills them from its own code.
- **The path check.** After the last package and before the gates, one Haiku gate runner runs `node scripts/github/diff-paths.mjs <base>...HEAD` in the worktree. The workflow parses the line in code, recomputes the count and the hash, and matches the paths with the classes. A failed path check raises the risk to high.
- **What a raise changes.** The build judge runs at high effort, its brief says `Risk: high` with the reason, and the gate fix check runs at high effort.
- **The result.** Every result after the label read has `risk: { given, issueLabels, issueHigh, paths, effective, reasons }`.

## Review lanes

One judge on the whole diff has one view, and more judges on the same input with the same view give the same opinion again. Coverage comes from what each reviewer may see. So in a high-risk build run ork-build cuts the diff into lanes, and each lane has its own judge with its own context.

- **When lanes run.** In a build run whose effective risk is high: the risk it is given, the label `risk:high`, a critical path class of the diff, or a failed path check (section Risk in code). Never in fix mode or in a light fix round: they keep the single re-check. Never with `lanes: false`. The lanes need the list of changed paths, so a failed path check, or a diff with fewer than 2 paths, keeps the single judge. The log says each time why the single judge runs.
- **The splitter** (phase Review lanes, label `lane split <slice>`): one `ork-researcher` call (Opus, medium effort, read only) before the gates start. It gets the changed paths, each with its critical path classes, and the paths of the spec and the test plan. It returns 2 to 4 lanes cut by blast radius, not by folder: who can reach the code, what data it touches, what it can send, charge or delete. Each lane has a short `name`, the `question` its judge must answer, its `files` and the `specSections` it needs. It reviews nothing and returns no finding.
- **The check of the split, in code.** A lane needs a name, a question and a list of files. Two lanes with one name make the split invalid. A path that the diff does not hold is dropped, and so is a lane that then holds no path. The split must leave 2 to 4 lanes. Every changed path is in at least one lane: the paths that no lane holds go into a lane named `rest` (a fifth lane at most), with a fixed question. A path may be in two lanes. When the splitter fails, throws or returns an invalid split, the run falls back to the single judge exactly as without lanes, and the log gives the reason.
- **The lane judges** (phase Judge, labels `judge lane <n> <slice>`): one `ork-judge` call for each lane (Opus, high effort), each a branch of the same `parallel()` as the gates. A lane brief holds the worktree, the branch, the base, the spec and test plan paths, the commit pin, the files of the lane with their critical path classes, its spec sections and its question. It holds no name, file, spec section or question of another lane, no finding, no reason of the risk of the run (the reasons name paths of the whole diff) and no text of an engineer. The commit message check goes to the first lane, and the check of `.secrets-allowlist` to the lane that holds that file. Each judge writes `judge-lane-<n>.md` and gives each finding a short `title`.
- **The merge, in code.** The lanes are read by their own place in a list of the started length. A lane with no answer, or an answer with no verdict or no findings list, did not report: the verdict is NEEDS FIXES with the HIGH finding `lane <name> did not report` (id `L<n>-DEAD`, from `workflow`), and the outcome of the run is BLOCKED and names the lane. The verdict is never APPROVED on a short list. Two findings are one when the file, the line and the title match (the title in lower case, letters and digits only; the problem text when a finding has no title): the higher severity stays, and `alsoIn` names the other lanes. Each finding keeps its `lane`, and its id gets the prefix `L<n>-`, so the ids of two lanes never collide. The verdict is APPROVED only when every lane reported, every lane said APPROVED and no finding is CRITICAL, HIGH or MEDIUM.
- **The result.** `judge` keeps the shape of the single judge result: `verdict`, `reviewedHead`, `findings` (ranked) and `report`, which is here the reports folder of the run. It also has `lanes`: for each lane `{ name, files, findings, overlap, reported, verdict, report }`, where `files` and `findings` are counts and `overlap` is the number of its findings that another lane also found. The gate fix check joins this result as it joins the single judge result.
- **The cost.** One splitter call before the gates, and 2 to 5 Opus judges at high effort in place of one. Each lane judge reads a smaller diff and fewer spec sections than the single judge, but each starts a fresh context with the product context and the rules. The tokens and the wall clock are not measured yet: no run with lanes exists. The lanes run at the same time as the gates, and the splitter runs before them, so the gates start one splitter call later.
- **Measure before you keep it.** The issue asks for two slices: the findings of each lane, the overlap between the lanes (`judge.lanes`), the tokens and the wall clock. Lanes stay only if they find different things. A high `overlap` on most findings means that the lanes saw the same view.

## Null-safe merges

`parallel()` never rejects: a branch that throws resolves to null, in its place. Every workflow reads each branch by its own place in a list of the started length, never by destructuring and never from a filtered list. A step that did not report has a name, and the result says so: `outcome: { state, dead }`. `state` is `BLOCKED` when `dead` names at least one step, for example `the judge did not report`, `the gates did not report`, `lane payments did not report`, `QA did not report` or `research adr-impact did not report`. `COMPLETE` says only that every step reported: the gates and the verdicts still decide. A BLOCKED run is never a pass, also when the verdict it has says APPROVED.

- ork-build: the gate task and the judge (or the lane judges) are the branches. A gate result from before an error is never `allPass`. A failed gate fix check is a dead step too.
- ork-verify: QA and the security pass are the branches. The designer is told when one of them is missing ("do not read that as a pass"), and a missing designer verdict is a dead step.
- ork-design: the researchers are the branches, and so are the designer fixers of a round. The result has `missingResearch` (the topic keys), and the designer is told which maps did not come back. The re-check of the judge is told which drafts had no fixer report. A missing judge, merge or scribe is a dead step.
- `scripts/github/ork-null-merge.test.ts` makes one branch throw for each call site, and it counts the `parallel()` call sites: a new one must be audited, and then counted there.

## Reviewer briefs

A reviewer brief states facts, paths and the question. It never carries the author's hypothesis or conclusion. A reviewer that reads why the author thinks the work is right starts from that view. So the briefs of the judge, the lane judges, the gate fix check, the security pass and the design judge name the worktree, the commits, the files, the spec, the test plan and what to check. They hold no summary, note, open risk or explanation of an engineer or a designer. The designer verdict of ork-verify still reads the QA and security results: they come from checkers, not from the author. The fix mode re-check reads the triage file of the orchestrator, and the light re-check is told not to take its LOW triage as a fact. The orchestrator follows the same rule when it briefs a reviewer by hand. `scripts/github/ork-brief-rule.test.ts` runs every workflow with marked author answers and checks that no reviewer brief holds one.

## Which workflow, when

1. `ork-design`: first. Maps ADRs and code, writes ADR drafts and the open questions. Run again with `revise: true` and `research` when external research arrives.
2. `ork-build`: once per slice, after the owner answered the open questions and a spec and a test plan exist.
3. `ork-verify`: after the orchestrator deployed the build to the test environment and opened the port forward on localhost:3000.

## Args

All three: `main` (required), `product` (optional), `approval`, `resumeNote` and `resumeFrom` (optional).

- `approval` (text of 1 to 2000 characters): the approval of the owner, in the words of the orchestrator. The run puts it first in every brief. Subagents see only the latest typed message of the user, so after an unrelated message a careful agent may refuse the work.
- `resumeNote` and `resumeFrom` (together): an approval that arrives during a run. `resumeFrom` is the label of the first step that gets the note, as the progress list of the run shows it. The steps before it keep their exact briefs and replay from the cache.

ork-design:
- `root` (required for the sample product site): the absolute path of a worktree under `<main>/.claude/worktrees/` that holds the design files of the product, when they live on a milestone branch and not in the main tree.
- `goal` (string; default: the goal of the product row)
- `research` (path, optional): external research to merge
- `draftsDir` (default: the drafts folder of the product row)
- `revise` (boolean): revise existing drafts and close the open tags that the research answers
- `decisions` (path, optional): the decisions file of the owner. In revise mode the designer writes each decision into the drafts as decided.

Review phase (bounded): one cross-draft judge reviews all drafts. HIGH or MEDIUM findings go to up to 3 parallel designer fixers, then one re-judge. Max 2 fix rounds. Findings that need the owner go to the decisions file, at most 5 new items per run. One doc-scribe call checks all touched files.

Returns `{ outcome, missingResearch, product, reports, drafts, decisionsFile, pendingResearch, rounds, finalVerdict, findingsLeft, newOwnerItems, scribe }`.

ork-build:
- `slice` (string), `spec` (path), `testPlan` (path)
- `risk`: `normal` or `high`. High means money, auth, payments, RBAC or audit. On high, a package that the planner marked `critical` runs on Opus. On normal, a planner or engineer that finds critical work returns `escalate`; rerun with `risk: high`.
- `lanes` (optional boolean): review lanes run in a build run whose effective risk is high (section Review lanes). `lanes: false` switches them off, and the single judge reviews the whole diff. Another value is an arg error.
- `issue` (REQUIRED number), for example `12`: the pre-work check runs for it first (section The breakdown gate and Ork Scrum). `base` (optional), for example `origin/milestone/shop-m1`. `branch` (optional), for example `slice/12-m1-s1-schema`. Give `base` and `branch` together. `branch` must not be `main` or a `milestone/*` branch.
- `fix` (optional): `{ worktree, findingsFile, judgedHead }`, for a run after the judge said NEEDS FIXES. `worktree` is the worktree of the earlier run (under `.claude/worktrees/`), `findingsFile` the absolute path of the triage file (`docs/process/delivery-flow.md`, section 9, step 7), `judgedHead` the commit the judge reviewed. `fix.light` (optional boolean): a light round for LOW findings, which the code allows or refuses.
- Gates and judge run at the same time. Up to 3 gate fix rounds run while the judge works. When a gate fix round ran, one short check reviews only the gate fix commits.
- Gate 3 by impact: with a base, the gate runner first runs `node scripts/github/db-tests-by-impact.mjs <range>` and runs only the db tests that the changes affect. `ALL` runs the full suite, `NONE` reports gate 3 as SKIPPED with the reason.
- Test slots: gate 3 and every db test run of an engineer go through `scripts/github/run-db-gate.mjs`, which takes a test slot first.
- Worktree setup: `node_modules` and the other git-ignored folders are copied from the main tree as clones (`cp -cR`), never linked. The flow scripts are the one exception: in a project that links them, the setup links each missing one to the path of the main tree. The last step runs the npm script `setup:worktree` of the project, when it has one, for generated files that the gates need (for a Next.js project: `next typegen`).
- Returns `{ outcome, product, reports, worktree, branch, risk, gates, judge, recheck, rounds, headBeforeFix, build }`, and in fix mode `mode: 'fix'`, `fixPath`, `engineerPath`, `recheckPath`, `lightRefused`, `risk` and `judgeFix` too. Never deploys. The engineer never pushes. `outcome` is `{ state, dead }` (section Null-safe merges): read it first, because a BLOCKED run is never a pass. With review lanes `judge` is the merged result with `lanes` (section Review lanes). A security review runs next to the judge in every run: its findings join `judge.findings` with `from: security`, and a missing review or a verdict that is not APPROVED turns the verdict to NEEDS FIXES.

ork-verify:
- `buildSha` (string), `spec` (path), `testPlan` (path), `slice` (optional string)
- `escapeReview` (optional): `{ designer, qa, security }`, lists of items. Only the escape review runs. It needs no test environment.
- `recheck` (optional, the short path): `{ checks: [{ item, script, command, pass }], suite: { passed, failed, flaky, skipped, log } }`. One gate runner runs the commands one at a time and applies each pass rule. It refuses a command that names production.
- Returns `{ outcome, product, reports, qa, security, designer, escapes, shortPath }`. With `recheck`: `{ product, reports, mode: 'recheck', buildSha, verdict, suite, checks }`. `outcome` is `{ state, dead }` (section Null-safe merges): BLOCKED when QA, the security pass or the designer did not report. The security pass is `ork-security`, on its own slice of the surface: the routes, the data and the permissions. The designer gets the screens by persona.

## GitHub steps

The full flow is in `docs/process/delivery-flow.md`. Only the orchestrator pushes, opens and merges PRs, tags, creates releases and deploys. The ork-build engineer commits on its slice branch and nothing else commits.

Board: the GitHub Project tracks issues only. The orchestrator moves the Status with `node scripts/github/project-stage.mjs --issue <n> --status "<name>"`. It never sets Done: closing the issue does it. It picks the next item with `node scripts/github/next-ready.mjs`, which checks the Definition of Ready and prints the ork-build args of each ready item.

## Checkpoints: the orchestrator stops and asks the owner

1. After design: send the owner the open questions. Do not build on an open point.
2. Customer email texts: no send path before the owner approved the text.
3. Before any production step: production needs the owner's explicit go. An APPROVED verdict is required but is not a go.
4. The round cap: after 3 rounds of a slice on the test environment, send the owner the items that are still open, with the evidence.

A slice PR into a milestone branch and a deploy to the test environment have no checkpoint.

## Standing rules every agent follows

kubectl only with the context of the test environment. No production. Git: the ork-build engineer commits only on its own slice branch. Nobody except the orchestrator pushes, opens or merges PRs, tags, creates releases or deploys. No secrets, customer data or client IPs in reports.

## Notes

Scripts are plain JavaScript. The runtime runs the body in an async context, so top level `await` and `return` are valid there. A plain `node --check` reports "Illegal return statement" for that reason. `scripts/github/ork-build-args.test.ts`, `ork-verify.test.ts` and `ork-design.test.ts` build an async function from each workflow file and run it with fake agents, so they also catch a syntax error. `scripts/github/ork-flow.test.ts` checks the flow files as one set: the agent names, the product tables against the context files, and the agent files.
