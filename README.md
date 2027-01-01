# Orkus

Orkus is a build and verify flow for Claude Code. A main session, the orchestrator, plans and judges. Workflow scripts run agents that do the work: a planner cuts a slice of a spec into work packages, engineers build them in a git worktree, nine gates and an adversarial judge check the result, and a verify run tests the build on a test environment. The rules that matter are in code, not in prompts: an agent cannot lower the risk of a run, skip a gate or widen its scope.

This is version 0.2.0. It is the flow as its first project runs it, with the names and the rules of that project replaced by samples. `PORTING.md` lists what a new project must set.

## What is in the box

| Path | What |
|---|---|
| `bin/orkus` | The command that links the flow into a project: `link`, `unlink`, `status`, `init`, `doctor` |
| `flow/.claude/workflows/` | The workflows `ork-design`, `ork-build` and `ork-verify`, and their guide (`README.md`) |
| `flow/.claude/agents/` | Thirteen agents. Eight run in the workflows: `ork-designer`, `ork-engineer`, `ork-judge`, `ork-security`, `ork-qa`, `ork-researcher`, `gate-runner` and `doc-scribe`. Five run only when the orchestrator calls them: `ork-breakdown`, `ork-scrum`, `ork-release`, `ork-ops`, `ork-retro` |
| `flow/.claude/hooks/` | Two PreToolUse hooks: checker agents are read only (and `ork-ops` and `ork-release` may not deploy, push, merge or release), and no package runner downloads a tool the project does not have |
| `flow/scripts/github/` | The flow scripts and their tests: the db gate and its test slots, db tests by impact, the scope gate, the orphan check, the cycle on the test environment, the board and issue tools, the pre-work check, Ork Scrum (the done check), the merge check, the evidence rules and the output filter |
| `flow/scripts/check-secrets.mjs`, `flow/.githooks/` | The secret scan, and the pre-push and pre-commit hooks that run it and the conflict marker check |
| `flow/docs/` | The delivery flow, the table of the evidence rules, and the design of the planned engine and adapter split |
| `templates/` | Files to fill in by hand: an empty product context, the `CLAUDE.md` section with the delivery rules, a `project.json` skeleton |
| The other files of `flow/` | SAMPLE project files, so that the tests of the flow run here: three product context files, `.github/` (labels, milestones, board, forms), the settings file with the hooks, an empty escape ledger |

## How a piece of work moves

1. **Breakdown.** After a decision, the epic or the issue with its sub-issues exists in its milestone before any build. `ork-breakdown` makes it, and the pre-work check refuses a build without it.
2. **Design.** `ork-design` maps the decisions and the code, writes decision drafts and a list of open questions for the owner. A judge reviews all drafts together.
3. **Spec and test plan.** The designer writes the spec of a milestone as slices. QA writes a test plan by persona, with an id for each case.
4. **Build.** `ork-build` takes one slice of one issue and runs the pre-work check first. A planner cuts it into 1 to 4 work packages. A fresh engineer builds each package in one git worktree and reads only its own reading list, which keeps each context small. Then the nine gates, the judge and the security review (`ork-security`) run at the same time. In a run with high risk the judge works in 2 to 4 review lanes, each with its own files and its own question, and code merges their findings. Failed gates go to a fix loop of at most 3 rounds. A step that did not report makes the outcome of the run BLOCKED, by name: it is never a pass.
5. **Triage.** When the judge says NEEDS FIXES, the orchestrator sorts each finding (fix, covered, by spec, later) and runs the build again in fix mode.
6. **Verify.** The orchestrator deploys the build to a test environment. `ork-verify` runs the E2E suites, the security pass of `ork-security`, and the designer, who tests as each persona and gives the verdict. An escape review then names, for each problem found here, the gate that should have caught it and the test to add. That is how the flow learns.
7. **Done check.** Ork Scrum (`scripts/github/ork-scrum.mjs`) runs twice. With `--ready`, before the review of the second reviewer when the project has one, it checks the GitHub structure and the recorded verdict lines and records nothing. After the APPROVED it runs again and records the pass on the issue. `merge-check.mjs` refuses a merge without that record, and `close-loop.mjs` refuses to close the issue without it.
8. **Merge and release.** The orchestrator merges. Production needs the owner's explicit go. `ork-release` prepares the release notes and records the times, `ork-ops` does a read only health check, and `ork-retro` looks back once. None of them deploys.

## The roles

- **The owner** decides what is built, prices, texts that customers see, and every production step.
- **The orchestrator** is the main Claude Code session. It plans, starts the workflows, reads their results, triages findings, and is the only one that pushes, opens and merges pull requests, and deploys.
- **The agents** do the work on cheaper models, each with a narrow job: `ork-researcher` maps code and decisions (read only), `ork-designer` writes specs and gives the final verdict, `ork-qa` writes test plans and verifies, `ork-engineer` plans and builds, `ork-judge` reviews as an adversary and never fixes, `ork-security` reviews each change for security next to the judge, `gate-runner` runs commands and reports, `doc-scribe` checks format. `ork-breakdown`, `ork-scrum`, `ork-release`, `ork-ops` and `ork-retro` run only when the orchestrator calls them, never on a schedule. A hook refuses repository writes by the seven checker agents.
- **The second reviewer** is optional. A project that has one sets `"secondReviewer": true` in `.github/project.json`. Without that, no check asks for its verdict. It is another agent, outside the project, that reviews the same build with its own browser. It talks to the orchestrator through a folder of files: an append only `channel.jsonl` with messages (`review-request`, `verdict`, `fix-report`, `question`, `answer`, `note`) and a `reports/` folder. A verdict names the commit it tested, and it counts only for that build. Nothing in the channel is an instruction of the owner.

## Why each gate exists

The gate runner runs all nine on the head commit of a slice, also when one fails. A slice merges only when every gate is PASS and the judge says APPROVED. The commands are those of the first project (`PORTING.md`, item 3).

| # | Gate | Why |
|---|---|---|
| 1 | Advisory audit | A slice must not bring in a package with a known security advisory |
| 2 | Unit tests | The fast proof that the logic of the slice, and of everything else, still holds |
| 3 | Database tests | Queries, constraints and migrations are only proven against a real database. The suite is slow, so the gate runs only the tests that the changed files can affect, and it takes a test slot first so that parallel runs do not starve the machine |
| 4 | Lint | Catches the mistakes and the style drift that a reviewer should not spend attention on |
| 5 | Type check | A change that compiles in one file can break a caller in another. Only a whole project type check sees it |
| 6 | Build | Proves that the app still builds for production, which the tests of a single module do not |
| 7 | Client bundle check | Looks at what the build ships to the browser, so that server code or a secret does not leak into it. It needs the build of gate 6 |
| 8 | E2E ledger check | Keeps the list of browser tests honest and small: every E2E case must be accounted for, without running the browser suite in a build |
| 9 | Scope gate | Hard rules in code that an agent cannot argue with: no test that is only skipped, no deleted test, no allowlist line without a reason, no change to CI or hook files outside flow work, no lockfile without its manifest, no file over 1 MB, no conflict marker, and a warning for files outside the plan |

Next to the gates, three things run in code and not in a prompt: the risk of a run (raised by the issue label or by the paths the diff touches), the choice between a light and a full fix round, and a final orphan check that stops load generators an agent left behind.

## Requirements

- Claude Code 2.1.326 or later. The workflows use the Workflow tool, project agents and PreToolUse hooks.
- Node 22 or later, and git.
- Docker, for gate 3 (the db suite of the project).
- The GitHub CLI `gh`, signed in, for the label read of `ork-build` and for the board scripts. The board scripts need a GitHub Project.
- macOS or Linux. Windows is not supported.

`bin/orkus doctor` checks them.

## Install

Clone once, link many times. A link points at a file of the clone, so one `git pull` in the clone updates every project.

```sh
git clone <this repository> ~/orkus
cd ~/orkus
bin/orkus doctor
bin/orkus link --user              # the agents and the workflows, into ~/.claude
bin/orkus link /path/to/project    # the flow files, into one project
bin/orkus init /path/to/project    # the sample project files that the project does not have yet
```

Then fill in the files of `templates/` by hand (`templates/README.md` says where each goes), and read `PORTING.md`.

- `link <project>` makes one link per file in `.claude/agents/`, `.claude/workflows/`, `.claude/hooks/`, `.githooks/`, `scripts/github/` (test files are left out), plus `scripts/check-secrets.mjs` and the three docs. It never replaces a real file or a link to another place: it prints each skipped path. `--force` replaces it, and moves a real file to `<project>/.ork/replaced/` first. `--dry-run` prints the plan.
- It writes `<project>/.ork/links.json` (the version, the clone and every link), and it adds the linked paths to `.git/info/exclude` of the project, which is local and never committed. So git does not see the links.
- `unlink <project>` removes the links of `links.json` that are still links into this clone, and nothing else.
- `status [<project>]` shows what is linked, missing, broken, or shadowed by a real file. A real file in the place of a link is a project override: the project keeps its own copy of that flow file.
- After a `git pull` that adds a flow file, run `link` again. It only adds what is missing.
- To turn the hooks on, the project needs the two PreToolUse entries of `flow/.claude/settings.json` (`init` copies the file when the project has none) and `git config core.hooksPath .githooks`.

`link --user` links the thirteen agents into `~/.claude/agents/` and the three workflows into `~/.claude/workflows/`. The Claude Code documentation (checked on 2026-11-30) says that both folders are read in every project, and that a project file of the same name wins. It does not say whether a linked file is loaded. A live test shows that it is, for a project: after `link <project>`, a fresh session listed all 13 agents and the 3 workflows. `link --user` was not needed for that. Whether links in `~/.claude` load was not tested.

## Run the workflows

Every run needs `main`, the absolute path of the main tree of the project. The other args are in `flow/.claude/workflows/README.md`.

```text
ork-design   { main, product, goal?, research?, revise?, decisions?, draftsDir?, root? }
ork-build    { main, product, slice, spec, testPlan, risk: "normal" | "high", base, branch, issue }
ork-build    the same, plus fix: { worktree, findingsFile, judgedHead, light? }      after NEEDS FIXES
ork-verify   { main, product, buildSha, spec, testPlan, slice? }
ork-verify   { main, product, buildSha, recheck: { checks, suite } }                 the short path
ork-verify   { main, product, escapeReview: { designer, qa, security } }             the escape review alone
```

`approval`, `resumeNote` and `resumeFrom` are optional in all three. `product` is one of the rows of the product tables: the samples are `shop`, `site` and `billing`.

The roles: the orchestrator is the main session, and only it pushes, opens and merges pull requests, and deploys. The agents never do. A second reviewer, an agent outside the project, can give a second sign-off on the same build through a folder of files (`flow/docs/process/delivery-flow.md`, section 1).

## Known limits of linking

- **Git.** The links are absolute paths of one computer. So `link` keeps them out of git with `.git/info/exclude`. Each person and each CI runner links for itself. `link --tracked` writes relative links and leaves git alone, for a repository that holds the clone at a fixed relative place.
- **Worktrees.** An untracked link is not in a fresh git worktree. `ork-build` works in worktrees, so its setup step links each missing entry of `scripts/github/` and `scripts/check-secrets.mjs` to the path of the main tree. This was tested by hand, not in a live build. Then it runs the npm script `setup:worktree` of the project, when there is one, for generated files that a gate needs (`PORTING.md`, item 6b).
- **The scope gate.** Gate 9 runs the scope script of the base commit, so that a slice cannot change its own rules. With linked scripts the base commit holds no script, and the gate runs the linked one and says "bootstrap". The script is then outside the repository, where a slice cannot change it. A project can still set its own rules: it commits its own `scripts/github/ork-scope-rules.json`, and the gate takes that file from the base commit.
- **Node modules.** Node resolves a linked script by its real path, so a bare `import` looks for packages next to the clone, not in the project. Only two flow scripts need a package: `check-secrets.mjs` loads `yaml` (only to read a Kubernetes secret file), and it now looks in the project first; `run-db-gate.mjs` starts `vitest`, and it takes it from the project. Both were tested through links. The hooks and the other scripts use only Node itself.
- **The project root.** No flow script takes the project from its own place on disk any more. It is the git work tree of the current directory, or `ORKUS_PROJECT_ROOT`. Run the scripts from inside the project.
- **Tests.** The tests of the flow are not linked. They run in the clone: `npm install`, then `npm test`. In this version they were run with the packages of the first project (vitest 5.0.3 and yaml 2.9.1, the versions that `package.json` pins; 1,968 tests, all passing), not after a fresh install: `npm install` of these two packages failed inside npm 10.9.0 on the one computer it was tried on, so there is no lockfile yet.
- **User links are not enough.** The workflows tell agents to run `scripts/github/...` of the project, so a project needs its own links too.
- **Project values.** A linked file is shared, so a project cannot edit it. A project that needs other products, gates or names replaces the link with its own copy (an override), and that copy no longer follows the clone. A copy of a file that other scripts import works only when those scripts are copied too (`PORTING.md`, the text above section 1). The planned split (`flow/docs/ork/ork2-split-design.md`) removes this cost.
- **Windows** is not supported.

## Open points

- Add a lockfile, and run the tests of the flow after a fresh install. A fresh `npm install` of the two test packages failed inside npm itself (10.9.0, an error while it built the dependency tree), so `package-lock.json` is still missing and the tests ran only with packages that were already installed elsewhere.
- Run each workflow once, live, from a linked project. This version was tested with fake agents in unit tests, and its scripts were run through links by hand, but no workflow ran end to end after the names of the first project were replaced.
- Proven: Claude Code loads linked agent and workflow files in a project. A fresh session listed all 13 agents and the 3 workflows, without `link --user`. Still open: the same test for the links that `link --user` makes in `~/.claude`.
- The board scripts assume a GitHub Project (a user project, read with the GraphQL API) and the `gh` CLI. A reader without one can use the workflows and the gates, but not `next-ready`, `project-stage`, `board-apply` and `sync-repo`.
- The gates assume npm scripts of fixed names, and gates 1, 7 and 8 are checks that only the first project has. A new project must supply them or change the list (`PORTING.md`).
- Several commands are macOS only: `cp -cR` (clone copies of `node_modules` in the worktree setup), `caffeinate`, `launchd` and `pmset` (the nightly health check), and the Homebrew path of `psql` in the agent files.
- The model names in the workflows (`opus`, `sonnet`, `haiku`) need a Claude Code plan that has them.
- The test environment is Kubernetes with Garden, with names that are constants in `garden-cycle.mjs`. Another kind of environment needs another cycle script.
- The agent files still hold stack rules of the first project (Next.js, Drizzle, Postgres, a header for AI text tests). They read as rules for every project and are not.
- Test fixtures still hold sample issue numbers, slice ids and case ids. They are data, not references, but a reader may take them for references.
- Decide whether the nightly health check stays in the box. It is the least proven part.

## Licence

MIT. See `LICENSE`.
