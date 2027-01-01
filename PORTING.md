# Porting: what a new project sets

The flow files under `flow/` came from one project. Its names are gone, but many values are still those of its stack: a Next.js and TypeScript app with npm, vitest, Playwright, Postgres in Docker, a Kubernetes test environment that Garden deploys, and GitHub. This file lists each such value with its file and line (paths are inside `flow/`, lines as of version 0.2.0).

A linked file is shared by every project. To change a value, replace the link with your own copy of the file (`orkus status` then shows it as an override), or wait for the engine and adapter split (`flow/docs/ork/ork2-split-design.md`).

**Copy a script together with the scripts that import it.** Node gives a linked script its real path, so a linked script loads the files next to it in the clone, not the copies of the project. When you copy a file that another script imports, copy that script too, and each script that imports that one. This command, run in `scripts/github`, lists the direct importers: `grep -l '"./<file>"' *.mjs`. Items 18 and 23 name the full lists. Two kinds of value need no copied script: the rules file of the scope gate (item 14) and the fields of `.github/project.json` (section 1).

## 1. Values that come from outside the files

| Value | How the flow gets it |
|---|---|
| The main tree of the project | The arg `main` of every workflow run (`.claude/workflows/ork-build.js:56`, `ork-verify.js:33`, `ork-design.js:14`) |
| The project of a flow script | The git work tree of the current directory, or the variable `ORKUS_PROJECT_ROOT` (`scripts/github/project-root.mjs`) |
| The GitHub repository | `gh` takes it from the current directory for the label read (`.claude/workflows/ork-build.js`, `readIssueLabels`). `scripts/github/flow-gh.mjs` (`projectRepo`, used by `close-loop.mjs`, `pre-work-check.mjs`, `ork-scrum.mjs` and `merge-check.mjs`) takes `ORKUS_REPO`, else the field `repo` of `.github/project.json`. `sync-repo.mjs` takes `--repo` |
| The board | `.github/project.json`: `owner`, `number`, `title`, `repo` (lines 2 to 7 of the sample) |
| The second reviewer | The field `secondReviewer` of `.github/project.json`: `true` or `false`. Missing means `false`: no `Second reviewer:` line is needed. `scripts/github/flow-gh.mjs` (`hasSecondReviewer`) reads it for `ork-scrum.mjs`, `merge-check.mjs` and `close-loop.mjs` |
| The folder of the test slots | `/tmp/orkus-test-slots-<uid>`, or `ORKUS_TEST_SLOTS_DIR` (`scripts/github/test-slots.mjs:72`, `:148`) |

## 2. Sample values to replace

| # | What | Where | What to do |
|---|---|---|---|
| 1 | The products `shop`, `site`, `billing` and the text of their briefs (money rules, security pass, personas) | `.claude/workflows/ork-build.js:75`, `ork-verify.js:40`, `ork-design.js:29`; `scripts/github/next-ready.mjs:41` | Write your own rows, and one `.claude/products/<product>.md` per row. The first row is the default product |
| 2 | The critical path classes (money, auth, email, schema, flow): the globs that raise the risk of a run | `.claude/workflows/ork-build.js:68` | Fill them from your code: the access helpers, the payment and price code, the email senders, the schema, the deploy files |
| 3 | The 9 gates and their commands: `npm run audit:advisories`, `npm test`, `npm run test:db`, `npm run lint`, `npx tsc --noEmit`, `npm run build`, `npm run check:client-bundles`, `npm run test:e2e:ledger`, the scope gate | `.claude/agents/gate-runner.md:31` to `:39`; `.github/pull_request_template.md`; the gate rules of `.claude/workflows/ork-build.js` (from line 909: the advisory inputs and the non build paths of the light round) | Give your project npm scripts of these names, or change the list. Gates 1, 7 and 8 are checks of the first project |
| 4 | The db suite: `vitest run --config vitest.db.config.ts`, files named `*.db.test.ts`, about 22 minutes | `scripts/github/run-db-gate.mjs:240`; `scripts/github/db-tests-by-impact.mjs:64` (the foundation paths `lib/db/`, `scripts/sql/`, `drizzle/`, `lib/test-support/db-test/`), `:65`, `:76`, `:152` (a sample entry of the declared reads); `.claude/agents/gate-runner.md:45` | Your project supplies `vitest.db.config.ts` and its global setup |
| 5 | The db test container: its name must be `orkus-db-tests-<pid of vitest>-<time>` | `scripts/github/db-test-containers.mjs:12` | Name the container this way in the global setup of your db tests, with `process.pid` and `Date.now()`. The gate removes a leftover container only by this name |
| 6 | The worktree setup: clone copies of `node_modules` and `server-deps/node_modules` (`cp -cR`, APFS), a copy of `drizzle/` | `.claude/workflows/ork-build.js:330`; `scripts/github/nightly-health.mjs` (`setupCommands`) | Change it for your git-ignored folders. `cp -c` is macOS only |
| 6b | The commands that run once in a fresh worktree, before the gates: the npm script `setup:worktree`, run with `--if-present`. Git ignores generated files, so a fresh worktree has none, and a gate can fail without them | `.claude/workflows/ork-build.js:329` (`projectSetup`) | Add the script to your `package.json`. The value for the sample stack (Next.js 15.5 or later) is `"setup:worktree": "next typegen"`: it makes the route types that `npx tsc --noEmit` needs. Leave it out when no gate needs a generated file |
| 7 | The test environment: the kubectl context `dev-cluster`, the namespace `app-dev`, the deployment and the service `app-web`, the port forward on `localhost:3000`, the health URL `/api/health`, `garden deploy`, the suite `test:e2e` | `scripts/github/garden-cycle.mjs:122`, `:133`, `:134`, `:139`, `:140`, `:186` to `:195`; the agent files (`--context dev-cluster`, for example `.claude/agents/ork-engineer.md:94`); `.claude/workflows/ork-build.js:345`, `ork-verify.js:262` | Set your own names. They are constants, never options, on purpose |
| 8 | The names of production that a check command must never hold: `prod-cluster`, `app-prod`, `app.example.com` | `.claude/workflows/ork-verify.js:82` | Set the context, the namespace and the host of your production. Write the host without `https://`: the check finds it with or without a scheme, with a port and in upper case |
| 9 | The report folders `/tmp/orkus/<product>/...` and the logs `/tmp/orkus-dbtest-<branch>.log`, `/tmp/orkus-gate3-<name>-round<n>.log` | `.claude/workflows/ork-build.js:177`, `:343`, `:984`; `ork-verify.js:131`; `ork-design.js:172`; the Report section of each agent file | Keep them, or change them in every file at once |
| 10 | The house rules of the engineer brief: no `npm install --legacy-peer-deps`, packages at least 14 days old, the header `x-e2e-text-fixture` for AI text tests, no gcloud, never the Playwright MCP browser | `.claude/workflows/ork-build.js:345`; `ork-verify.js:262`; the Standing rules of each agent file | Replace them with the rules of your project |
| 11 | The labels and the board: `risk:high`, `needs:owner`, `status:garden`, `type:epic`, the `area:`, `priority:` and `source:` labels; the Status options; the fields Priority, Size, Track | `.claude/workflows/ork-build.js:492`; `scripts/github/next-ready.mjs` (for example `:371`, `:401`); `scripts/github/board-apply.mjs`; `.github/labels.json`, `.github/project.json` | `orkus init` copies the sample files. `sync-repo.mjs` makes GitHub match them |
| 12 | The secret sources of the exact match: `k8s/secret.yaml`, `k8s/regcred.yaml`, `k8s/postgres-secrets.yaml`, `garden.local.env`, `.env.local`, `.env` | `scripts/check-secrets.mjs:40`; `.githooks/pre-push:16` | List the local secret files of your project |
| 13 | The generated files that `merge-milestone` makes again after a merge, and the E2E ledger that it merges row by row | `scripts/github/merge-milestone.mjs:43` to `:60` | Pass your own list with `--config`, or change the default |
| 14 | The scope gate rules: the test globs, the CI and flow globs, the labels that allow flow work, the lockfiles, the file size limit | `scripts/github/ork-scope-rules.json` | Replace the link `scripts/github/ork-scope-rules.json` with your own file and commit it to the base branch. No script must be copied. Gate 9 takes the rules from the base commit, so a slice cannot change its own rules, and a file that is not in the base yet has no effect. A run of `ork-scope.mjs` by hand needs `--rules scripts/github/ork-scope-rules.json` |
| 15 | The channel folder of the second reviewer, for example `~/orkus-channel/` | `docs/process/delivery-flow.md`, section 1 | Only with a second reviewer (`"secondReviewer": true`, section 1). Any folder outside the repo. No script reads it |
| 16 | The nightly health check: the LaunchAgent template with three placeholders, the log folder `~/Library/Logs/orkus-nightly-health` | `scripts/github/launchd/dev.orkus.nightly-health.plist`; `scripts/github/nightly-health.mjs:11` | macOS only. Nothing installs it |
| 17 | The stack words of the agent files: Next.js, React, Drizzle, Postgres, shadcn/ui, Zod, `lib/auth/rbac.ts`, `/opt/homebrew/opt/libpq/bin` | `.claude/agents/ork-engineer.md`, `gate-runner.md:22` | Rewrite the build rules for your stack |
| 18 | The path classes of the evidence rules (G enforcement, D design, T tests, N no app code, U UI code, A other app code) | `scripts/github/evidence-rules.mjs:16` to `:23`; `docs/process/evidence-rules.md`, section 1 | Fill them from your tree, in the script and in the table, in one PR. Copy these files together: `evidence-rules.mjs`, `ork-scrum.mjs`, `merge-check.mjs`, `close-loop.mjs`, and the table |
| 19 | The operations rules of `ork-ops` and `ork-release`: the deploy commands `deploy-all.sh` and `garden deploy`, the read only kubectl verbs, and the remote calls (`ssh`, `scp`, `sftp`, `rsync` to another host) that may pass | `.claude/hooks/read-only-checkers.mjs:48`, `:49`, `:59`, `:399` | Name your own deploy command, and keep the list of verbs read only. `REMOTE_ALLOWED` is empty, so every remote call is refused. Add only read only calls, each as the whole command |
| 20 | Production as `ork-ops` reads it: the context `prod-cluster`, the namespace `app-prod`, the health URL `https://app.example.com/api/health` | `.claude/agents/ork-ops.md:22`, `:23` | Your own names. The agent only reads |
| 21 | The timing log of a release, `~/orkus-channel/files/<version>-timing-log.md` | `.claude/agents/ork-release.md:27`; `.claude/agents/ork-retro.md:16` | Any folder outside the repo. No script reads it |
| 22 | The log folder of `trim-output.mjs`: `<tmp folder>/orkus-trim`, or `TRIM_LOG_DIR` | `scripts/github/trim-output.mjs:171` | Keep it, or set the variable |
| 23 | The epic label `type:epic` of the pre-work check and Ork Scrum, and who may write an evidence line (author association OWNER, MEMBER or COLLABORATOR) | `scripts/github/flow-gh.mjs:21`; `scripts/github/evidence-rules.mjs:135` | To change the label, copy these files together: `flow-gh.mjs`, `pre-work-check.mjs`, `ork-scrum.mjs`, `merge-check.mjs`, `close-loop.mjs`. Two board scripts hold the label on their own: `next-ready.mjs:374`, `:477` and `board-apply.mjs:301`, `:311`. To change who may write a line, copy the files of item 18 |

## 3. What your project supplies

- `.claude/products/<product>.md` for each product: the sample files show the sections.
- `.claude/settings.json` with the two hook entries, and `git config core.hooksPath .githooks`.
- `.claude/data/escapes.md`, the escape ledger (the sample is empty).
- `.github/labels.json`, `milestones.json`, `project.json`, the issue forms and the pull request template, when you use the board scripts.
- `.secrets-allowlist`.
- The npm scripts of the gates, the npm script `setup:worktree` when a gate needs generated files (item 6b), `vitest.db.config.ts` and its global setup, and an E2E suite.
- A `CLAUDE.md` section that tells the orchestrator the delivery rules.
- For the pre-work check and Ork Scrum: issues that sit in a milestone and under an epic (GitHub sub-issues), and a local clone that has `origin/main`.

## 4. Renames made for this version

Applied the same way in the code, the tests and the docs.

| What | Before | Now |
|---|---|---|
| The report folder | `/tmp/<first project>-ork` | `/tmp/orkus` |
| Containers, logs, temp folders, the slots folder | the prefix `<first project>-` | the prefix `orkus-` |
| Environment variables | the prefix `<FIRST PROJECT>_` | `ORKUS_` (`ORKUS_TEST_SLOTS_DIR`, `ORKUS_NIGHTLY_PIN_MS`) |
| New environment variables | none | `ORKUS_PROJECT_ROOT`, `ORKUS_REPO` |
| The LaunchAgent label and file | a reverse domain name of the first project | `dev.orkus.nightly-health` |
| The channel folder of the second reviewer | `~/<first project>-ork-channel` | `~/orkus-channel` |
| The GitHub repository | a constant | `OWNER/REPO` as a placeholder, read from config (section 1) |
| The main tree | an absolute path as a constant in each workflow | the arg `main` |
| The kubectl contexts | the names of two clusters | `dev-cluster`, `prod-cluster` |
| The namespaces, the deployment and the service | the names of the first project | `app-dev`, `app-prod`, `app-web` |
| Hosts and mail addresses | the domain of the first project | `app.example.com`, `example.com`, `app.dev.example.test`, `registry.example.test` |
| The products | three products of the first project | the samples `shop`, `site`, `billing` |
| The owner | a personal name | "the owner" |
| The label and the form of a decision | named after a job title | `needs:owner`, `source:owner`, `owner-decision.yml`, `decisions-for-owner.md`, `ownerDecision`, `newOwnerItems` |
| The second reviewer | the name of a reviewer agent | "the second reviewer" |
| The open research tag and its fields | a tag named after one research round | `PENDING-RESEARCH`, `pendingResearch`, `questionsFile` |
| The open decision tag of the sample site | a tag with a letter of the first project | `OPEN-D` |
| The source labels | named after two tools | `source:bot`, `source:monitoring` |
| A payment provider in test data | a real provider | `AcmePay` |
