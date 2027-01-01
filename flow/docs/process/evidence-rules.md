# Evidence rules for the definition of done, revision 2

One normative table. It replaces the case by case rules of delivery-flow.md section 6 ("Which lines when", "An epic closed by its milestone PR", "The designer's line"). The tooling (`ork-scrum.mjs`, `merge-check.mjs`, `close-loop.mjs`) reads it as data. Two points are stricter than the owner's text (C2 class G, C8 wider class U); they are listed at the end. This file is the source of truth: `scripts/github/evidence-rules.mjs` holds it as data, and `docs/process/delivery-flow.md` links here and does not restate it.

## 1. Inputs and terms

**Path class** of each changed file. The old name of a rename counts. The classes are total and disjoint: a file takes the FIRST class in this order that matches, so the path wins over the test suffix.
1. `G` enforcement (stricter than the owner's text): `scripts/github/**`, `.claude/hooks/**`, `.claude/agents/**`, `.claude/workflows/**`, `.githooks/**`, `.github/**`, `scripts/check-secrets.mjs` (with its test), `.secrets-allowlist`, `.claude/products/**` (O9), and the two rule files themselves, `CLAUDE.md` and `docs/process/evidence-rules.md`, so that the rules cannot change on a Tests line alone. A test file under these paths is G.
2. `D` design: `docs/adr/**`, `docs/planning/**`, `docs/wireframes/**`, and under `.claude/data/` (any depth, today the root, `shop-v2/`, `shop-v2/m1/`, `shop-v2/m2/`, `shop-v2/round1/`, `site-m1/`): `*-spec.md`, `*-plan.md` (this holds `*-test-plan.md`), `*-design.md` (this holds `*-redesign.md`).
3. `T` tests of app code: `e2e/**`, the ledger `.claude/data/e2e-diet-verdicts*.tsv`, and outside the G and N paths: `*.test.ts`, `*.test.tsx`, `*.db.test.ts`, `**/fixtures/**` (for example `lib/shop/fixtures/`, `scripts/fixtures/`). `lib/test-support/` is NOT T (see O8).
4. `N` no app code: `.claude/**`, `docs/**`, `.gitignore`, root `*.md`, the `version` file. A test file under these paths is N.
5. `U` UI app code (the paths are wider than the owner's text for the designer: the designer covers class U on the Garden build, never on a slice PR): `components/**`; `app/**` except `app/api/**` and `app/actions/**`; `styles/**`, `public/**`, `assets/**`, `hooks/**`; `tailwind.config.ts`, `postcss.config.mjs`; the page content modules `lib/**/content/**`, `lib/i18n/messages/**`, `lib/**/texts.ts` and `lib/**/*-texts.ts`.
6. `A` other app code: every other path (package files, `k8s/`, `server.js`, `middleware.ts`, `lib/test-support/`, `scripts/` outside G, ...).

**Target** of a PR, from its base branch: `main`, `milestone/<slug>`, or other (a stacked PR into a slice branch). **Milestone PR**: head branch `milestone/<slug>`, base `main`.

**Evidence lines**: `<Name>: <verdict> #<pr> <commit> [<Garden tag>] <source>`, for Judge, Security, Gates, Tests, QA, Designer (tag), Second (tag). A line counts only for the PR it names (C7). Garden lines (QA, Designer, Second) name the PR whose head is the build: the PR itself into main, or the milestone PR for a milestone build (so the milestone PR is opened before the Garden round).
- The newest line of a kind for a PR counts. A newer NEEDS FIXES or FAIL voids an older pass.
- A line in an edited comment never counts: the comment's `updated_at` must equal its `created_at` (C10). To correct a line, post a new comment.
- Only comments whose author association is OWNER, MEMBER or COLLABORATOR count (O3).
- A line proves a claimed verdict with its source, not the verdict. The tool checks the format and the fit, and never opens the source.

**The Tests line** (O2, C11): `Tests: PASS #<pr> <commit> <source>`. The orchestrator posts it after a scoped local run on the exact tree of the head: the tests of the touched paths, the tests that read a touched file (`git grep` of its path in test files), the guard tests (`scripts/github/**/*.test.ts`, `.claude/hooks/**/*.test.ts`), the ledger check, and `npm run check:secrets`. The source is the path of the run's log. A Gates line on the exact tree also counts as a Tests line (the 9 gates hold the run).

**Fit relations** between the commit L of a line and the commit C it must cover. They compare trees (`git diff --name-only L C`), not SHAs, and are used for staleness only; which PR a line belongs to comes from its `#<pr>`:
- `exact`: the diff is empty.
- `N-only`: every path in the diff is class N.
- `TN-only`: every path in the diff is class T or N.

**The second reviewer is optional.** The field `secondReviewer` of `.github/project.json` says if the project has one: `true` or `false`, and a missing field means `false`. With `false` no row needs a Second line: read each "Second" in this file as not needed. Every other line stays. The newest QA line then names the build B, also for a release head (row j). Another value, or a file that is not JSON, is an error with exit 2, never a pass.

**Build B**: the Garden build (commit and tag) named by the Second line, or by the QA line before a Second line exists or in a project with no second reviewer.

**Squash carry**: a line of PR p counts for a build B when p names the issue, merged by squash with merge commit S, and S is B or an ancestor of B. Only READY, PASS and the range check R use carry. merge-check never does for the PR's own lines.

**Local git**: the fit relations, R and the base check need a local clone with `origin/main`, the milestone branch and both parents of each merge fetched. `gh api` alone cannot run them. The tool fetches first and exits 2 when a commit is missing (2 is never a pass).

## 2. Per line: where it sits and what makes it stale

| Line | Must fit | Stale when |
|---|---|---|
| Judge | the PR head, `exact` or `N-only` after it (O1) | a G, D, T, U or A path changed after it; a newer Judge line for the PR |
| Security | the PR head, `TN-only` after it | a G, D, U or A path changed after it; a newer Security line |
| Gates | the head (or B for a Garden build), `exact` (O6) | any change after it: tests read files under `.claude/data/` and `docs/` |
| Tests | the PR head, `exact` | any change after it |
| QA | B; the head that merges is `TN-only` after B | a G, D, U or A change after B; a newer QA line |
| Designer | B, or a commit before B with `TN-only` up to B; never after B | a G, D, U or A change after it; a verdict on a commit later than B |
| Second | B; the head that merges (or the release head) is `TN-only` after B | a G, D, U or A change after B (owner rule: an app fix voids it) |

## 3. The table of change kinds

The rows name the lines per class. A PR that mixes classes takes the union (section 4).

| Kind | Decided from the diff and branches | merge-check needs | READY needs | PASS needs | On which commit | Stale when |
|---|---|---|---|---|---|---|
| (a) no-app-code PR | every path N | Tests | not applicable: prints "no second review for this kind", exit 0 | structure, Tests | head, `exact` | any change after the Tests line |
| (a2) enforcement PR | at least one G; the rest G or N | Judge, Tests | not applicable | structure, Judge, Tests | head (row 2) | row 2 |
| (b) test-only PR | at least one T; the rest T, D or N; no G, U, A | Judge, Gates | not applicable | structure, Judge, Gates | head (row 2) | row 2 |
| (c) design PR | at least one D; the rest D or N | Judge, Tests | not applicable | structure, Judge, Tests | head, `N-only` after the Judge line | a D change after the Judge line |
| (d) app PR into main, non-UI | target `main`, not a milestone PR, at least one A, no U | the head contains `origin/main` (C9), and Closes: the Scrum PASS record, re-run; Refs: the PASS lines checked directly | Judge, Security, Gates, QA | READY lines plus Second | Judge, Security, Gates on the head; QA, Second on B; head `TN-only` after B | row 2; main moved past the head |
| (e) app PR into main with UI | as (d) with at least one U | as (d) | as (d) plus Designer | as (d) plus Designer | as (d); Designer on B or before it | row 2 |
| (f) slice PR into a milestone | target `milestone/<slug>`; lines by class: U or A gives Judge, Security, Gates; T gives Judge, Gates; G or D gives Judge, Tests; N only gives Tests | the lines of its classes, naming THIS PR, no carry | none at PR level (see g, i) | none at PR level | head of this PR | row 2 |
| (f2) PR into another branch | target is not `main` and not `milestone/*` | no line | none | none | none | its code is checked when its base reaches a milestone or main |
| (g) story with several PRs | the issue's PR set: every PR that names it (Closes or Refs), merged; an open one refuses; a closed unmerged one is ignored | each PR at its own merge: its own row | per PR: its own lines, carried by squash to B; once per build: QA, Gates (Designer if any PR has U) on B | READY lines plus Second on B | per PR: its own head; Garden lines: B (the milestone head M, or for PRs into main the B of each app PR) | a merged app PR whose S is not in B |
| (h) closed by hand, no PR | no PR names the issue | n/a | n/a | structure, and the line `No code: <reason>` | none | a PR names the issue: `No code:` is then ignored and (g) applies |
| (i) epic with its milestone PR | milestone PR AND at least one sub-issue has a Scrum PASS whose ref is M or an ancestor of M | Security, Gates, QA, Second on M (Designer when main...M has U), the range check R; no Judge on M (O5) | as merge-check without Second | children: each sub-issue has a PASS in M, or a Moved, Carried over or No code line; plus the merge-check lines | M (row 2); slice lines through R | a G, D, U or A change after B; R refuses |
| (i2) milestone PR without the epic path | milestone PR, and no sub-issue has a PASS in M (only markers: a sub-issue with a Moved, Carried over or No code line) | as (d) or (e) for the whole diff main...M: Judge and Security on M (a judge run on main...M), plus R | as (d) or (e) | as (d) or (e) | head M | row 2 |
| (j) release range | `<prev tag>..<head>` on main; every first-parent commit is the squash commit of a merged PR | n/a | n/a | every PR passed its own row at its merge; every issue it closes has a Scrum PASS; when any PR in the range has U or A, the head is `TN-only` after a B with a Second APPROVED line | each PR as its row; the release head against B | a commit with no PR; an app PR merged after B |

**The range check R** (rows i and i2). Each commit on the first-parent chain from M back to the merge base with `origin/main` must be one of:
1. the squash commit of a merged PR into `milestone/<slug>` that has its own valid lines of row (f) for its classes (Judge and Security when it has U or A), each naming that PR (C6: the issue it names does not matter);
2. a clean merge of main: a merge commit whose second parent is reachable from `origin/main` (`git merge-base --is-ancestor <p2> origin/main`) AND whose tree equals the mechanical merge `git -c merge.renames=true -c merge.directoryRenames=false merge-tree --write-tree <p1> <p2>` (git 2.38 or later; fixed options so one git version gives one answer) (C1);
3. a commit whose diff is N only (for example the `version` bump, C4).
Anything else (a direct push, a hand resolved conflict, a merge of a branch that is not main) is app code: it refuses unless a Judge and a Security line name the milestone PR and that commit.

## 4. Mixed kinds: the strictest wins

- **A PR with several path classes** needs the union of the lines of each class at its target. U or A into main gives (d) or (e), whatever else the PR holds. A Gates line covers the Tests line. Union is monotone: adding a file never removes a line.
- **An issue whose PRs are of different kinds** needs, for each PR, the lines of its own row, naming that PR, on its own head. Garden lines are needed once, on a B that holds the merge commit of every app PR of the issue, when at least one PR has U or A. Designer is needed when at least one PR has U.
- **Labels and markers never select a row.** `type:epic` is ignored by the evidence rule. `No code:` counts only when no PR names the issue. `Moved` and `Carried over` only remove a story from the children check of its epic; they never remove a line from a merged PR.

## 5. The epic rule

The epic path (row i) applies only when both hold: (1) the PR that closes the epic is a milestone PR; (2) at least one sub-issue has a recorded Scrum PASS whose ref is M or an ancestor of M. Otherwise the epic is an ordinary issue: (g) by the kinds of the PRs that name it, or (h) when none does.
- An epic with zero sub-issues is refused at the breakdown check (an epic needs sub-issues). An epic whose sub-issues are only marker lines (no story has a pass in M) takes (i2): a Judge line on M from a judge run on main...M. The state can close.
- A fix PR with app code into main that closes an epic takes (d) or (e), with its own Judge line.
- An epic closed by hand with no PR of its own needs only the children check.
- R runs on every milestone PR, so a direct push or a hand resolved merge in the milestone is seen.

## 6. Invariants the judge can test

| ID | Invariant | How to test it |
|---|---|---|
| I1 | No U or A path reaches main unless Judge and Security lines fit the commit that carries it: the PR head (d, e, i2), or each commit of R (i). | Fixtures: an app commit pushed to the milestone; a hand resolved merge of main; a clean merge of a branch that is not main; a fix PR closing an epic. Each refuses. |
| I2 | Every state can close: each required line has a producer. Judge: ork-judge. Security: ork-security. Gates: gate-runner. Tests: the orchestrator. QA, Designer: ork-verify. Second: The second reviewer. Markers: the orchestrator. | One fixture per row with those lines; each passes. The `version` bump in a milestone passes R. |
| I3 | A label cannot weaken a rule. | Every fixture with and without `type:epic` and other labels: the same required lines. |
| I4 | A marker cannot weaken a rule. | `No code:` on an issue with an app PR: still (g). `Moved` on a story whose app PR merged into M: R still needs that PR's lines. |
| I5 | Monotone: required(P plus f) holds required(P). | Property test over the classes and the targets. |
| I6 | merge-check never carries a line; a line counts only for the PR it names. | P5-H1 fixture: a line of an earlier merged PR refuses. Two PRs with N-only different heads: each needs its own line. |
| I7 | A line proves a claimed verdict with its source, not the verdict. | A line without a source refuses; an edited comment refuses; a non-member author refuses; the output says "claimed". |
| I8 | READY never records, and its output is never read as a pass. | `--ready --record` exits 2 and posts nothing; close-loop and merge-check ignore READY text. |
| I9 | A G, D, U or A change after B voids QA, Designer and Second; a T or N change does not. | A head with a `lib/` change after B refuses; an `e2e/` change after B passes (with a fresh Judge and Gates). |
| I10 | An app PR into main contains `origin/main`; the release head is `TN-only` after a B with Second APPROVED when the range holds app code. | A PR behind main refuses at merge-check. |
| I11 | No file outside T imports a T path (O7). | A gate check; a fixture where `lib/x.ts` imports `lib/shop/fixtures/` fails. |
| I12 | The classes are total and disjoint. | Each path of `git ls-files` maps to exactly one class. |

## 7. Decided choices

`lib/test-support/` stays class A: runtime code may import it, so it ships in the app image, and in class T a test-only PR could change runtime code with no Security line and no run on the test environment. `.claude/products/**` is class G: it changes what agents may do with money and email, so a judge reads it.

## 8. Two stricter rules

Two rules are stricter than a plain reading of "a PR with no app code needs only its tests": class G needs the judge, and the designer covers class U on the Garden build, never on a slice PR. The path lists of the classes are the values of a project: a new project changes them in `scripts/github/evidence-rules.mjs` and in section 1 of this file, in one PR.
