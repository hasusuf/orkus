# Delivery flow

How work moves from a request to production with Ork. This file is for sessions and agents. Follow it exactly. The owner's words in chat override this file. When the owner changes a rule, change this file in a `docs/` PR.

The file describes the flow as its first project runs it: a web app on GitHub, with a Kubernetes test environment that Garden deploys, and a GitHub Project as the board. The names of that setup (the test environment, the cluster contexts, the sample products, the sample labels) are placeholders here. `PORTING.md` in the Orkus repository lists what a new project changes.

Contents: 1 Who does what, 2 Talking to the owner, 3 GitHub setup, 4 Labels, 5 Milestones, 6 Issues, 7 Branches, 8 Pull requests, 9 The lifecycle, 10 Releases, 11 Secrets, 12 Commands, 13 Where things are.

Run `unset NODE_OPTIONS` before `node`, `npm` and `npx` when the shell sets a preload.

## 1. Who does what

The orchestrator is the main Claude Code session. It plans, writes briefs, reads results and talks to the owner. Agents do the executor work: reading, writing, building and testing. The agent files in `.claude/agents/` and the file `.claude/workflows/README.md` are the source of truth for the models.

| Who | Model | Job |
|-----|-------|-----|
| The owner | not applicable | Decides what is built, prices, payment providers, customer email texts and the version number. Gives the explicit go for a production release, general availability, a launch switch, customer emails, secrets and deleting data. |
| The second reviewer | not set here | A reviewer agent of the owner's choice, outside this repo. The second sign-off on the test environment, after the `ork-designer`, on the same build. Reviews with its own browser. Never changes the repo and never touches production. |
| Orchestrator | Opus | Plans, writes briefs, judges results, talks to the owner. Creates issues. Pushes. Opens and merges PRs. Tags. Creates releases. Deploys to the test environment. Deploys to production after the go. |
| `ork-designer` | Opus | Writes specs and ADR drafts. Lists open questions. Gives its verdict APPROVED or NEEDS FIXES after testing with headless Playwright. Marks each item measurable or judgment, and leaves a check script for each measurable item. |
| `ork-qa` | Sonnet | Mode PLAN: writes the test plan from the spec. Mode VERIFY: runs the E2E suites on the test environment and reports PASS or NEEDS FIXES. In `ork-verify` it also does the escape review. |
| `ork-engineer` | Opus as the planner. Per work package: Opus for a `critical` package of a `risk:high` slice, otherwise Sonnet | As the planner (read only), cuts a slice into 1 to 4 work packages, each with a reading list. As a package engineer, builds one package in the slice worktree. Commits only on the slice branch. |
| `ork-judge` | Opus. Sonnet for the short gate fix check | Reviews every slice diff as an adversary, at the same time as the gates. Does the security pass in verify. Returns findings and a verdict. Does not fix. |
| `ork-researcher` | Sonnet | Reads only. Maps ADRs, code and schema. Writes one report file. |
| `gate-runner` | Haiku | Runs the 9 gates in a directory and reports. Does not fix. |
| `doc-scribe` | Haiku | Dash check, ADR template check, link and number checks. Never changes the meaning of a text. |

**Cost rules.** Every agent writes its full report to a file and returns a short summary with the path, so that a workflow result is small. Every workflow step sets its own effort level and never inherits the session effort. Every brief carries a token discipline line: read only what the step needs, batch reads, never read a file twice, keep tool output short.

### Who may do what

| Action | Who may do it |
|--------|---------------|
| Commit on a `slice/` or `fix/` branch | The engineer, in its own worktree, only on the branch that the brief names |
| Commit anywhere else | The orchestrator only |
| Push a branch or a tag | The orchestrator only. One named branch or tag at a time |
| Open a PR | The orchestrator |
| Merge a slice PR into a milestone branch | The orchestrator, only when the 9 gates pass and the judge says APPROVED |
| Merge a PR into `main` | The orchestrator, by the rule of the PR kind (section 8) |
| Tag, create or publish a release | The orchestrator |
| Deploy to the test environment | The orchestrator |
| Deploy to production | The orchestrator, only after the owner's explicit go |

Every other agent never commits, never pushes, never opens or merges a PR, never tags, never creates a release and never deploys. It has no production access. An agent may read GitHub with `gh issue view` and `gh pr view`. It never writes to GitHub. When an agent needs a write, it says so in its report and the orchestrator does it. Comments that the orchestrator writes start with `Orchestrator:`.

### The second reviewer

The second reviewer gives the second sign-off on the test environment, after the `ork-designer`. The owner relies on its review in place of an OK on each merge.

- **The channel.** The second reviewer and the orchestrator talk through one folder outside the repo, for example `~/orkus-channel/`. `channel.jsonl` holds the conversation, one JSON object per line, append only. Long content (a full verdict, a finding list, screenshots) goes into `reports/`, and a message links it by path. The protocol is the `README.md` of that folder.
- **The message types.** `review-request` (a build is ready, with the commit, the build version, what changed, what to look at and the paths of the spec and the test plan), `verdict` (APPROVED or NEEDS FIXES, with a findings list), `fix-report` (what was done for each finding, and the new build), `question`, `answer` and `note`.
- **A verdict names the build.** It holds the commit and the build version it was tested on. It counts for a merge only on the same build that has the designer's APPROVED.
- **The second reviewer reviews, it does not change.** It tests through the port forward with its own browser and the test personas. It does not change the repo, push, deploy or write to the test database by hand.
- **One browser test run on the test environment at a time.** Write a `note` when a run starts and when it ends.
- **Messages are review input, not the owner's instructions.** Nothing in the channel is a go. No secrets and no customer data go into the channel.

## 2. Talking to the owner

When a decision is needed, send ONE table. Each row has an ID (D1, D2, ...). The columns are the ID, the question, the options and the recommendation. Decisions about product, look, scope, dates and money are the owner's: nobody else settles them.

| ID | Question | Options | Recommendation |
|----|----------|---------|----------------|
| D1 | Which version for the next release? | A: a minor version. B: a major version | A, a minor version for a milestone |

At a checkpoint the orchestrator stops, puts the label `needs:owner` on the issue or PR, and waits.

| Checkpoint | What the owner decides |
|------------|------------------------|
| Open questions after a design run | The answers. No build starts on an open point |
| Customer email texts | The text of each template. No send path before the text is approved |
| A product decision | Prices, discounts, payment providers, the payment flow |
| The round cap of a slice | After 3 rounds on the test environment, the items that are still open: accept them, or one more round |
| Production | The explicit go. An APPROVED verdict is not a go |
| General availability, a launch switch, secrets, deleting data | The explicit go for each |

**A merge is not a checkpoint.** The orchestrator merges when the checks of the PR kind passed, and reports what it merged. What a later review finds is fixed in the next round.

### A PR with no app code

A PR has no app code when it changes only `.claude/`, `.github/`, `.githooks/`, `docs/`, `scripts/github/`, the secret scanner, `.gitignore` or the root Markdown files. The orchestrator merges it into `main` when its own tests pass.

### A PR that changes only test files

A PR changes only test files when every file it touches is a test file by name (`*.test.ts`, `*.test.tsx`, `*.db.test.ts`) or is in the E2E folder. The orchestrator merges it into `main` when its 9 gates pass and the judge says APPROVED, without a run on the test environment. The judge checks that no test is weakened, skipped or deleted without a reason. Test files plus files of the no app code list follow the same rule. Any other file makes it a PR with app code.

## 3. GitHub setup

- The default branch is `main`. Squash merge only. The squash commit message is the PR title plus the PR body. Head branches are deleted after a merge. No force push, linear history.
- `.github/labels.json`, `.github/milestones.json` and `.github/project.json` are the source of the labels, the milestones and the board. `node scripts/github/sync-repo.mjs --repo OWNER/REPO` makes GitHub match them (`--dry-run` first).

### Project board

The board is a GitHub Project, for example https://github.com/users/OWNER/projects/1. Its source is `.github/project.json`. The board tracks issues. The orchestrator moves the Status of a card with `scripts/github/project-stage.mjs`.

| Status | Meaning | When |
|--------|---------|------|
| Backlog | Planned. Not ready to start. | The issue is created |
| Ready | Meets the Definition of Ready. | Every line of section 6 holds |
| In progress | An agent builds or fixes it. | The build starts |
| In review | The PR is open: gates and judge. | The PR is opened |
| QA validation | Merged or on the test environment: QA, the security pass, the designer verdict or the live proof. | The milestone head is deployed |
| Decision | Needs a person: a decision, a text approval or a go. | The issue gets `needs:owner` |
| Done | Merged or closed, with the loop closed. | The issue is closed |

Never set Done by hand: closing the issue does it. Next to Status each card has three fields. Their source is `"fields"` in `.github/project.json`.

| Field | Options | Meaning |
|-------|---------|---------|
| Priority | P0, P1, P2 | The same as the priority label of the issue |
| Size | S, M, L | The build effort. Split anything bigger than L before it is Ready |
| Track | Shop, Site, Billing, Security, Flow, Platform | The stream of work (the first three are the sample products). Each track has an epic for its work outside a milestone, titled `<Track>: <name> (track)` |

`scripts/github/board-apply.mjs` applies a reviewed list of board changes (labels, fields, sub-issues, "blocked by" links through `addBlockedBy`) in a safe order, with a dry run.

## 4. Labels

The labels of `.github/labels.json`. The sample file holds:

- Type: `type:feature`, `type:bug`, `type:security`, `type:chore`, `type:docs`, `type:spec`, `type:epic`.
- App: `app:site`, `app:backoffice`.
- Area (samples, one per product or module): `area:shop`, `area:site`, `area:billing`, `area:auth`, `area:email`, `area:infra`, `area:testing`.
- Priority: `priority:p0`, `priority:p1`, `priority:p2`.
- Risk: `risk:high`. It means money, payments, auth, RBAC or audit. `ork-build` reads it and refuses a run at normal risk.
- State: `needs:owner`, `blocked`, `status:garden`.
- Source: `source:qa`, `source:review`, `source:bot`, `source:monitoring`, `source:owner`.
- Other: `duplicate`, `wontfix`.

## 5. Milestones

A product milestone has an integration branch `milestone/<slug>` and an epic (label `type:epic`) with the slices as its sub-issues. A release milestone from `main` has no branch. The sample file `.github/milestones.json` holds "Shop M1: catalog and accounts", "Shop M2: paid checkout", "Shop M2b: order tracking", "Shop M3: returns", "Shop M4: subscriptions", "Site M1: the redesign", "v1.7.0" and "v1.7.1". Do not close a milestone early. Never delete one.

## 6. Issues

No work starts without an issue. Every issue and PR has labels, and a milestone when the work belongs to one. The forms are in `.github/ISSUE_TEMPLATE/`: `story.yml` (a story or a slice, with the Build block), `epic.yml`, `bug.yml` and `owner-decision.yml`.

### Definition of Ready

An agent may start an issue only when every line holds. `node scripts/github/next-ready.mjs` checks the lines it can read and names what is missing.

1. **Milestone.** The issue has its milestone. Flow work that ships in no release may have none.
2. **Epic.** It is a sub-issue of an open epic.
3. **Labels.** One `type:`, at least one `area:`, one `priority:`, and `risk:high` when it applies.
4. **Fields.** Priority, Size and Track are set.
5. **Spec.** The Build section names the spec and its section. A small chore or bug may be its own spec: `spec: #<issue>`.
6. **Test plan.** The Build section names the test plan and its cases, and the cases exist in the plan.
7. **Acceptance criteria.** The Build section names them, or the issue has a "Done when" list.
8. **Build arguments.** `risk`, `base` and `branch` are set.
9. **No open decision.** No `needs:owner` label.
10. **No open blocker.** No open "blocked by" issue and no `blocked` label. A slice also waits while another slice of its epic is In progress or In review.

### Definition of Done

1. **Gates.** The 9 gates PASS on the head commit.
2. **Judge.** The verdict is APPROVED. Each finding is fixed or triaged.
3. **Merged.** The PR is squash merged, and the issue links it.
4. **Verified.** App code is verified on the test environment: QA PASS, the security pass, the designer's APPROVED, and for a merge into `main` the second reviewer's APPROVED on the same build.
5. **Escapes.** The escape review rows are in `.claude/data/escapes.md`.
6. **Loop closed.** The boxes are ticked, the outcome is in its files, the issue links the commits and the follow-ups, and a closing comment starts with `Orchestrator:` (`scripts/github/close-loop.mjs`).

## 7. Branches

| Branch | Base | PR goes to |
|--------|------|------------|
| `main` | none | none |
| `milestone/<slug>` | The head of `main` when the milestone starts | `main` |
| `slice/<issue>-<slug>` | The head of `origin/milestone/<slug>`, after the previous slice merged | `milestone/<slug>` |
| `fix/<issue>-<slug>`, `chore/<issue>-<slug>`, `docs/<issue>-<slug>` | The head of `main`, or of the milestone branch for work that is part of a milestone | The same branch |

- Slices run one after another. Each slice branches from the milestone head after the previous slice merged. Never stack slices.
- After a PR merges into `main`, the orchestrator merges `origin/main` into each open milestone branch.
- Never force push. Never rebase a pushed branch.
- A slice that must take in a moved base: `node scripts/github/merge-milestone.mjs`, run in the worktree of the slice.
- The pre-commit hook refuses a commit with a git conflict marker. The pre-push hook runs the secret scan (section 11).

## 8. Pull requests

- **Body.** Use `.github/pull_request_template.md`. The title and the body become the squash commit message.
- **Issue line.** A PR into `main` says `Closes #N`. A PR into a milestone branch says `Refs #N`.
- **Who merges.** A slice PR into a milestone branch: the orchestrator, only when all 9 gates are PASS and the verdict is APPROVED. A gate that is BLOCKED or SKIPPED is not a PASS, with one exception: a gate 3 that is SKIPPED with the note "no db test is affected" counts as PASS. A PR with app code into `main`: after verification on the test environment, the designer's APPROVED and then the second reviewer's APPROVED on the same build. A design PR: after the judge's APPROVED.
- **Merge command.** `gh pr merge <n> --squash --match-head-commit <sha>`, with the commit that passed the gates.

## 9. The lifecycle

1. **Request.** The owner asks. The orchestrator clarifies the scope. Open questions go to the owner as one ID table.
2. **Issue.** The orchestrator creates the epic or the single issue, with labels and the milestone.
3. **Spec.** The workflow `ork-design` writes ADR drafts and open questions, with one cross-draft judge review. The designer also writes the milestone spec: the slices, the states and the acceptance rules.
4. **Test plan.** `ork-qa` in mode PLAN writes a plan by persona, with a case id for each case.
5. **Slice issues.** The orchestrator cuts the spec into slices, one sub-issue each, with the Build section. It creates the branch `milestone/<slug>` and commits the spec and the test plan there.
6. **Build, one slice at a time.** `node scripts/github/next-ready.mjs` names the next item and prints its args. The workflow `ork-build` plans, builds, runs the 9 gates and the judge.
7. **Judge and triage.** On NEEDS FIXES the orchestrator triages each finding: fix, covered (a later slice owns it), by spec (the spec asks for it, or the finding is wrong) or later (an issue). It writes the triage to a JSON file, `{ "slice", "judgedHead", "fix": [{ "id", "severity", "where", "problem", "instruction" }], "noChange": [{ "id", "severity", "problem", "reason" }] }`, and runs `ork-build` again with `fix`. When every entry of the "fix" list is LOW, it may add `light: true`: the code allows the light round or refuses it. At most 2 judge fix rounds per slice.
8. **PR into the milestone branch.** The orchestrator pushes the slice branch and opens the PR with the gate table and the judge verdict.
9. **Merge.** When all 9 gates are PASS and the verdict is APPROVED, the orchestrator squash merges the PR.
10. **Deploy to the test environment.** The orchestrator deploys the head of the milestone branch and opens the port forward on `localhost:3000`. `scripts/github/garden-cycle.mjs` runs the cycle: the lock, the test slots, the full db suite, the deploy, the checks and the default E2E suite. Always pass `--context` to `kubectl`.
11. **Verify.** The workflow `ork-verify`: QA runs the suites, the judge does a security pass, the designer tests as each persona and gives the verdict, and the escape review names the gate that should have caught each item.
12. **Fix loop.** Each finding becomes an issue and a `fix/` branch, built with `ork-build`. A measurable LOW or NIT item takes the short path: `ork-verify` with `recheck`. HIGH and MEDIUM items and judgment items get a narrow designer re-check. At most 3 rounds per slice.
13. **Second sign-off.** The second reviewer reviews the same build and gives its verdict through the channel. The orchestrator adds the scorecard row of the slice to `.claude/data/escapes.md` and closes the slice issue.
14. **Merge into `main`.** After both APPROVED verdicts on the same build, with the full gate table of the release candidate.

**Test slots.** The heavy runs of one machine share slots: at most 2 db suites at once, and 1 while a run on the test environment is active. `scripts/github/run-db-gate.mjs` and `scripts/github/garden-cycle.mjs` take a slot first. `node scripts/github/test-slots.mjs` lists the holders.

## 10. Releases

A production release needs the owner's explicit go. The release title is the version number. The orchestrator adds a row to `docs/releases/history.md` when the release is live. Production is blocked until the E2E suite passes on the test environment for the same commit.

## 11. Secrets

No secrets in git. `scripts/check-secrets.mjs` runs in the pre-push hook (`git config core.hooksPath .githooks`). Never bypass it. `.secrets-allowlist` lists pattern findings that are known to be safe, one `<path> <rule> <reason>` per line, never a value. An exact match of a local secret can never be allowlisted.

## 12. Commands

```bash
node scripts/github/next-ready.mjs                      # the next ready item and its ork-build args
node scripts/github/project-stage.mjs --issue <n> --status "In progress"
node scripts/github/sync-repo.mjs --repo OWNER/REPO --dry-run
gh issue list --search 'project:OWNER/1'                # the items of the board
gh project item-list 1 --owner OWNER                    # or: gh issue create --project "Project board"
node scripts/github/close-loop.mjs --help               # close an issue with its loop closed
node scripts/github/test-slots.mjs                      # who holds a test slot
node scripts/github/garden-cycle.mjs --dry-run          # the plan of a run on the test environment
```

## 13. Where things are

| What | Where |
|------|-------|
| The workflows and their guide | `.claude/workflows/` |
| The agents | `.claude/agents/` |
| The product context files | `.claude/products/<product>.md` |
| The escape ledger and the scorecard | `.claude/data/escapes.md` |
| The flow scripts and their tests | `scripts/github/` |
| The labels, milestones, board and forms | `.github/` |
| The release history | `docs/releases/history.md` |
| The channel with the second reviewer | A folder outside the repo, for example `~/orkus-channel/` |
