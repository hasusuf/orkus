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

## Model map

| Agent | Model | Effort in workflows | Job |
|---|---|---|---|
| ork-researcher | sonnet | medium | Read-only maps with OBSERVED or ASSUMED evidence |
| ork-designer | opus | high | ADR drafts, specs, open questions, final verdict (each item measurable or judgment, with a check script for each measurable item) |
| ork-engineer (planner) | opus | high | Reads only, and writes only its report file. Cuts a slice into 1 to 4 work packages, preferably 2 or 3. Each package has a reading list, a `critical` flag and a kind |
| ork-engineer (package) | opus for a `critical` package of a high-risk slice, otherwise sonnet | high on both | Builds one work package in the slice worktree. Reads only its reading list and the files it changes |
| ork-qa | sonnet | medium | Test plan (PLAN), verification on the test environment (VERIFY), and the escape review of ork-verify |
| ork-judge | opus | high for a build review of a high-risk slice, otherwise medium | Adversarial review, findings only. Runs at the same time as the gates. A short gate fix check runs on sonnet, medium |
| gate-runner | haiku | low | Runs the 9 gates, reports. Gate 3 runs by impact in every run that has a base. Gate 9 is the scope gate. In an ork-verify recheck, runs the check scripts of the designer. Runs the final orphan check |
| doc-scribe | haiku | low | Dash check, ADR template check, formatting |

## Token discipline

Every step re-reads its whole context, so the context size times the number of steps is the main cost. The rules:

- Every `agent()` call in a workflow sets `effort` from the table above. No step inherits the session effort.
- Every brief carries a "token discipline" line: read only the spec section, file list or diff the step needs; batch reads; never read a file twice; stop when done; keep tool output short.
- The judge reviews a slice diff against the slice section of the spec, not the whole repo. Re-reviews check only the findings they name, plus new HIGH problems.
- The quality gates do not change: the 9 gates, the judge, QA, the security pass and the designer verdict all stay.

## Final orphan check

Each ork-build and ork-verify run ends with one more step, phase `Orphan check`: a `gate-runner` agent runs `node <main tree>/scripts/github/orphan-check.mjs --root <main tree>`. The script stops orphaned load generators (a busy loop, `yes`, `stress`) wherever they run on the machine, and names the other orphans of the main tree and its worktrees. It stops no service. The step runs on every return after the first agent ran. The result gets `orphans: { stopped, left, errors, report }`, or `null` when the step failed.

## Risk in code

ork-build sets the risk of a run in code. The risk it uses is the highest of three: the risk it is given, the label `risk:high` of its issue, and the risk of the paths its diff touches.

- **The label read.** With `issue` set, the first call of the run is one Haiku gate runner. It runs `gh issue view <issue> --json number,labels` in the main tree and returns the raw JSON line as the one string field `output`. The workflow parses it in code and checks that `number` is the issue of the run.
- **The refusal.** The run is refused before the planner when the label read failed, or when the issue has `risk:high` and the run has risk normal.
- **The path classes.** Each product row of `ork-build.js` has `critical`: the classes money, auth, email, schema and flow, each a list of globs. `**` spans any depth, `*` stays in one segment. The sample lists are examples: a project fills them from its own code.
- **The path check.** After the last package and before the gates, one Haiku gate runner runs `node scripts/github/diff-paths.mjs <base>...HEAD` in the worktree. The workflow parses the line in code, recomputes the count and the hash, and matches the paths with the classes. A failed path check raises the risk to high.
- **What a raise changes.** The build judge runs at high effort, its brief says `Risk: high` with the reason, and the gate fix check runs at high effort.
- **The result.** Every result after the label read has `risk: { given, issueLabels, issueHigh, paths, effective, reasons }`.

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

Returns `{ product, reports, drafts, decisionsFile, pendingResearch, rounds, finalVerdict, findingsLeft, newOwnerItems, scribe }`.

ork-build:
- `slice` (string), `spec` (path), `testPlan` (path)
- `risk`: `normal` or `high`. High means money, auth, payments, RBAC or audit. On high, a package that the planner marked `critical` runs on Opus. On normal, a planner or engineer that finds critical work returns `escalate`; rerun with `risk: high`.
- `base` (optional), for example `origin/milestone/shop-m1`. `branch` (optional), for example `slice/12-m1-s1-schema`. `issue` (optional number). Give `base` and `branch` together. `branch` must not be `main` or a `milestone/*` branch.
- `fix` (optional): `{ worktree, findingsFile, judgedHead }`, for a run after the judge said NEEDS FIXES. `worktree` is the worktree of the earlier run (under `.claude/worktrees/`), `findingsFile` the absolute path of the triage file (`docs/process/delivery-flow.md`, section 9, step 7), `judgedHead` the commit the judge reviewed. `fix.light` (optional boolean): a light round for LOW findings, which the code allows or refuses.
- Gates and judge run at the same time. Up to 3 gate fix rounds run while the judge works. When a gate fix round ran, one short check reviews only the gate fix commits.
- Gate 3 by impact: with a base, the gate runner first runs `node scripts/github/db-tests-by-impact.mjs <range>` and runs only the db tests that the changes affect. `ALL` runs the full suite, `NONE` reports gate 3 as SKIPPED with the reason.
- Test slots: gate 3 and every db test run of an engineer go through `scripts/github/run-db-gate.mjs`, which takes a test slot first.
- Worktree setup: `node_modules` and the other git-ignored folders are copied from the main tree as clones (`cp -cR`), never linked. The flow scripts are the one exception: in a project that links them, the setup links each missing one to the path of the main tree.
- Returns `{ product, reports, worktree, branch, gates, judge, recheck, rounds, headBeforeFix, build }`, and in fix mode `mode: 'fix'`, `fixPath`, `engineerPath`, `recheckPath`, `lightRefused`, `risk` and `judgeFix` too. Never deploys. The engineer never pushes.

ork-verify:
- `buildSha` (string), `spec` (path), `testPlan` (path), `slice` (optional string)
- `escapeReview` (optional): `{ designer, qa, security }`, lists of items. Only the escape review runs. It needs no test environment.
- `recheck` (optional, the short path): `{ checks: [{ item, script, command, pass }], suite: { passed, failed, flaky, skipped, log } }`. One gate runner runs the commands one at a time and applies each pass rule. It refuses a command that names production.
- Returns `{ product, reports, qa, security, designer, escapes, shortPath }`. With `recheck`: `{ product, reports, mode: 'recheck', buildSha, verdict, suite, checks }`.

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
