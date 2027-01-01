# Changelog

## 0.2.0

The flow follows its first project again: the gates around the build, the security review and the null-safe merges.

- Six new agents: `ork-security` (a required security review next to the judge, in `ork-build` and as the security pass of `ork-verify`), `ork-breakdown` (the breakdown on GitHub and the Definition of Ready), `ork-scrum` (the done check), `ork-release`, `ork-ops` and `ork-retro`. The last five run only when the orchestrator calls them.
- The breakdown gate: `scripts/github/pre-work-check.mjs`. `ork-build` now needs the arg `issue` and runs the check in code as its first step. BREAKING: a run with no issue is an arg error.
- The done check: `scripts/github/ork-scrum.mjs` with `--ready`, the final run, `--record` and `--release`; `scripts/github/merge-check.mjs` before a merge; `close-loop.mjs` refuses an issue with no recorded pass that still holds. The rules are data in `scripts/github/evidence-rules.mjs` and one table in `docs/process/evidence-rules.md`.
- Review lanes: in a build run with high risk, a splitter cuts the diff into 2 to 4 lanes, each lane has its own judge, and code merges the findings. `lanes: false` switches them off.
- Null-safe merges: every workflow reads each parallel branch by its place, and a step that did not report makes the result `outcome: { state: 'BLOCKED', dead }`. BREAKING for a reader of the results: read `outcome` first.
- The reviewer brief rule: a brief for a reviewer holds facts, paths and the question, never the view of the author. A test checks the briefs.
- Compact reports: each agent file asks for a report of about 25 lines, and `scripts/github/trim-output.mjs` sends the full output of a long command to a log file.
- The read-only hook now covers `ork-security`, `ork-ops` and `ork-release`, and refuses deploy, push, merge and release commands for the last two.
- The engineer and the designer files carry working rules and craft rules. `doc-scribe` drafts release notes and help text at release.
- `scripts/github/flow-gh.mjs` holds the shared GitHub reads and the repository name (`ORKUS_REPO`, else `.github/project.json`).
- `bin/orkus link` also links `docs/process/evidence-rules.md`.

Five faults, found while the flow was ported to another project, are fixed:

- Project values behind a link. A linked script loads the files next to it in the clone, so a project copy of only the data file did nothing. Gate 9 now takes `ork-scope-rules.json` of the project from the base commit. `PORTING.md` names the scripts to copy together for the evidence rules and for the epic label.
- The second reviewer is optional in code too: the field `secondReviewer` of `.github/project.json`, `false` when it is missing. BREAKING: a project that has a second reviewer must set it to `true`, or no check asks for its line.
- The worktree setup of `ork-build` runs the npm script `setup:worktree` of the project, when it has one. A Next.js project sets it to `next typegen`, because the type check fails in a fresh worktree without the generated route types.
- The read-only hook refuses `ssh`, `scp`, `sftp` and `rsync` to another host for `ork-ops` and `ork-release`, except the calls that a project lists in `REMOTE_ALLOWED`.
- `ork-verify` finds the production host in a check command also without `https://`, with a port and in upper case.

Not brought over from the first project: its rule for production releases, its CI draft, its team flow picture, its back office conventions and the test of its retired agents. They hold names and rules of that project.

## 0.1.0

The first version: the flow as its first project runs it, made portable.

- The workflows `ork-design`, `ork-build` and `ork-verify`, the seven agents and the two hooks.
- The flow scripts with their tests: the db gate with test slots, db tests by impact, the scope gate, the orphan check, the cycle on the test environment, the board and issue tools, the secret scan and its git hooks.
- `bin/orkus`: `link`, `unlink`, `status`, `init` and `doctor`. One clone serves every project through links.
- Changed for linking: every workflow takes the main tree as the arg `main`; the flow scripts take the project from the working directory or from `ORKUS_PROJECT_ROOT`; a linked script still runs as a command; `check-secrets` finds the `yaml` package of the project; `close-loop` reads the repository from `ORKUS_REPO` or `.github/project.json`; the worktree setup of `ork-build` links the flow scripts into a fresh worktree.
- The names and the rules of the first project are replaced by samples: the products `shop`, `site` and `billing`, sample critical path lists, sample labels, milestones and board, placeholder names for the test environment and for production.
- `README.md`, `PORTING.md` (every value a new project sets, with file and line, and the rename table), `templates/`, the delivery flow and the design of the planned engine and adapter split.

- The licence is MIT (`LICENSE`).

Not in this version: the engine and adapter split, a plugin package, a lockfile for the tests of the flow.
