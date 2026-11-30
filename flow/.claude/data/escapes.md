# Escapes and speed: the ledger, the scorecard and the speed fixes

An escape is an item that the build gates missed and a check on Garden found: a designer verdict item, a QA failure or a security finding. This file is how the flow learns from them. It also holds the time of each Garden step and one speed fix for each slice. The steps are in `docs/process/delivery-flow.md`, section 9, steps 11 to 13.

- **Ledger:** one row per escape. The row names the gate that should have caught the item and the check to add. An item that only a person can judge (wording, a look) says so.
- **Scorecard:** one row per slice: the lead time, the Garden rounds, the escapes and the cost. It shows whether the flow gets faster without losing quality. A second table holds the minutes of each Garden step, one row for each Garden round.
- **Speed fixes:** one row per slice: the Garden step that went furthest over its time target, and the fix for it.

## How to fill it

1. After each Garden verdict, the escape review returns one row for each item (`ork-verify`, phase "Escape review"). The orchestrator appends the rows to the ledger, with the next row ids.
2. Each row that names a check becomes a small test PR. When the PR merges, the orchestrator links it in the column "Check PR". When the fix PR of the item adds the check, the fix PR is the link. Rows that name the same check share one PR.
3. A row with a check and no link is open. Its gate is an open escape kind. The planner of `ork-build` reads the open escape kinds, and each plan names the kinds it covers.
4. For a `spec text` row, the check is the spec change, and the link is the PR of the spec revision.
5. For a `judgment` row, the column "Check" reads "judgment: only a person can judge this", and the row has no link.
6. When the designer says APPROVED for a slice on Garden, or the last open items of the slice pass the short path, the orchestrator adds the scorecard row of the slice and puts it in the closing comment of the slice issue.
7. At the same time it adds one row for each Garden round of the slice to the table "Minutes per Garden step". The deploy and suite minutes are the `ms` of the steps `deploy` and `suite` in the `summary.json` of `scripts/github/garden-cycle.mjs`, in minutes. A step that ran without the script has its time in its log: the deploy is the sum of the init, image build and rollout times that `garden deploy` prints, and the suite is the time on the last line of the run. The check scripts and designer minutes come from the agent transcripts. The transcript of an agent has a timestamp on every message, so the time of an agent is its last timestamp minus its first. An agent that ran in a workflow has its transcript in the workflow folder, next to the `journal.jsonl` that names it. An agent that ran outside a workflow has its transcript in the `subagents` folder of the session. The round total runs from the start of the deploy to the last timestamp of the agent that gives the verdict of the round. The start of the deploy is the `startedAt` of the step `deploy` in the summary. Without the script, it is the time of the Bash call that started `garden deploy`, in the orchestrator transcript.
8. Then it does the speed review (`docs/process/delivery-flow.md`, section 9, step 13). The step with the most minutes over its target, in any round, gets one fix and one row in the table "Speed fixes". When every step is within its target, the columns "Slowest step" and "Fix issue or PR" say "none". The closing comment of the slice shows the minutes against the targets and the speed fix.
9. Leave a cell empty when the value is not known, or when the step did not run in that round. Never guess a number.

The gates of the column "Gate":

| Gate | The check that should have caught the item |
|------|--------------------------------------------|
| `unit` | A lib or component test in `npm test` (gate 2): `*.test.ts`, `*.test.tsx` |
| `route` | A route handler test: `*.route.test.ts`, or `*.route.db.test.ts` in the db suite |
| `db` | A db test: `*.db.test.ts` (gate 3) |
| `api` | An E2E API spec on Garden: `e2e/**/*-api.spec.ts` |
| `E2E default` | A browser case of the default suite (`npm run test:e2e`) |
| `E2E layout` | A browser case that measures a layout target at named widths and sidebar states, with long data: for example `scrollWidth` against `clientWidth`, or one line per cell. A unit test of the classes cannot measure it |
| `seed parity` | A test that a test support seed writes a row as the real writer does, or refuses a row that the real writer never writes |
| `lint` | An ESLint rule (gate 4) |
| `spec text` | The spec must state the rule, or change to match a build that the designer accepted |
| `judgment` | None. Only a person can judge the item |

## Ledger

| Row | Slice | Build | Severity | Item | Gate | Check | Check PR |
|-----|-------|-------|----------|------|------|-------|----------|

## Scorecard

| Slice | Build start (UTC) | Garden APPROVED (UTC) | Lead time | Garden rounds | Escapes | Cost (API-equivalent USD) |
|-------|-------------------|-----------------------|-----------|---------------|---------|---------------------------|

### Minutes per Garden step

| Slice | Round | Deploy | Suite | Check scripts | Designer pass | Whole check |
|-------|-------|--------|-------|---------------|---------------|-------------|

## Speed fixes

| Slice | Slowest step | Minutes over target | Fix issue or PR |
|-------|--------------|---------------------|-----------------|
