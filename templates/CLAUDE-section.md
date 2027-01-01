<!-- Paste these sections into the CLAUDE.md of your project and replace every value in angle brackets. -->

## Delivery flow

- Issues first: no work starts without an issue. Every issue and PR has labels, and a milestone when the work belongs to one. Each product milestone has an epic with the slices as its sub-issues.
- Branches: `main`; `milestone/<slug>` for each milestone; `slice/<issue>-<slug>` for each slice, branched from the milestone head after the previous slice merged; `fix/`, `chore/` and `docs/` branches named `<issue>-<slug>`.
- Squash merge only, linear history, head branches deleted after the merge. The squash commit is the PR title plus the PR body.
- Only the orchestrator (the main session) pushes, opens and merges PRs, tags, creates releases and deploys. Agents never push. Engineers commit only on their own slice branch.
- A slice PR into its milestone branch: the orchestrator merges it when the 9 gates pass and the judge says APPROVED.
- A PR with app code into `main`: the orchestrator merges it after verification on the test environment, the designer's APPROVED and then, when the project has a second reviewer (`secondReviewer` in `.github/project.json`), its APPROVED on the same build.
- A PR with no app code (only `.claude/`, `.github/`, `.githooks/`, `docs/`, `scripts/github/` or the root Markdown files) merges when its own tests pass.
- A production release, a launch switch, customer emails, secrets and deleting data need the owner's explicit go.
- Decisions about product, look, scope, dates and money are the owner's. They go to the owner as one table with an ID on each row: question, options, recommendation.
- No secrets in git. The secret scan runs in the pre-push hook (`git config core.hooksPath .githooks`). Never bypass it.
- Every Ork workflow run gets the arg `main: "<absolute path of this main tree>"`.
- The long form of these rules is `docs/process/delivery-flow.md`.

## Agents and their order

The flow is Ork: the agents `ork-designer`, `ork-qa`, `ork-engineer`, `ork-judge`, `ork-researcher`, `ork-security`, `gate-runner` and `doc-scribe` (`.claude/agents/`), run by the workflows `ork-design`, `ork-build` and `ork-verify` (`.claude/workflows/README.md`).

1. The owner gives the task. The orchestrator clarifies the scope. `ork-breakdown` or the orchestrator creates the epic or the issue with its sub-issues, in its milestone. No build starts before `node scripts/github/pre-work-check.mjs <issue>` passes.
2. `ork-designer` writes the spec. `ork-qa` writes the test plan by persona.
3. `ork-engineer` builds the code and the tests of the plan. The 9 gates, `ork-judge` and `ork-security` check the build at the same time.
4. The orchestrator deploys to the test environment. Agents never deploy.
5. `ork-qa` runs the suites there and `ork-security` does the security pass. Findings go back to the engineer.
6. `ork-designer` tests as each persona and gives its verdict: APPROVED or NEEDS FIXES. NEEDS FIXES loops back to step 3.
7. The second reviewer, when the project has one, reviews the same build and gives the second sign-off through its file channel (`<folder of the channel>`).
8. Ork Scrum is the done check: `node scripts/github/ork-scrum.mjs <issue> --ready` before the second review, and the final run with `--record` after it. Run `node scripts/github/merge-check.mjs <pr>` before every merge. The rules are one table: `docs/process/evidence-rules.md`.
9. `ork-release`, `ork-ops` and `ork-retro` run only when the orchestrator calls them, after a release or for an incident. None of them deploys.

The orchestrator plans and judges. It delegates a change that spans several files to the engineer, and never skips QA after a meaningful change.

## Engineering principles

1. **Consistency.** An entity looks and acts the same on every surface that shows it. Before a change, list every page that renders the entity. After the change, check every surface.
2. **Ask the expert first.** Never make a product, UX or architecture decision yourself. Ask the designer before you build UI or resolve an ambiguity.
3. **End to end evidence.** A feature or fix is done only when it is verified on the deployed build, with evidence: the UI state, the API response, a database query, a console with no errors. A passing build or a code reading is not evidence. For a bug, reproduce it first and show before and after.
4. **Persona driven tests.** Every test starts from a persona: a role, its permissions and its intent. Tests bring their own data and remove it. Never skip a test for missing data.
5. **Finish what you start.** All tests pass, not most. Do not present partial work as done. Stop only for a decision of the owner or a real blocker, and escalate it clearly.
6. **Every change gets a test**, in the same PR: a new feature, a bug fix (a test that reproduces it), a behavior change (update the assertions), a removed feature (remove its tests).
