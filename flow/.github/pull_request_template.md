## Summary

<!-- One to three short sentences: what changes and why. Remove every comment line before you open the PR. The title and this body become the squash commit message. -->

## Issue

<!-- PR into main: write "Closes #N". PR into a milestone branch (a slice or a fix): write "Refs #N". A closing keyword closes an issue only when the PR merges into main. -->

## Scope

<!-- In: what this PR changes. Out: what it leaves to other PRs. For a milestone PR, list the slice issues and PRs. -->

## Risk

<!-- Normal or high. High means money, payments, auth, RBAC or audit. Say what can go wrong and how it is checked. -->

## Gates

<!-- Result of the gate-runner on the head commit. Write PASS or FAIL for each gate. A docs only PR writes N/A for gates 1 to 9. -->

Head commit: `<sha>`

| # | Gate | Result |
|---|------|--------|
| 1 | `npm run audit:advisories` | PASS or FAIL |
| 2 | `npm test` | PASS or FAIL |
| 3 | `npm run test:db` | PASS or FAIL |
| 4 | `npm run lint` | PASS or FAIL |
| 5 | `npx tsc --noEmit` | PASS or FAIL |
| 6 | `npm run build` | PASS or FAIL |
| 7 | `npm run check:client-bundles` | PASS or FAIL |
| 8 | `PWTEST_CACHE_DIR=$(mktemp -d) npm run test:e2e:ledger` | PASS or FAIL |
| 9 | `node scripts/github/ork-scope.mjs <from> <to> [--labels ...] [--plan ...] [--build-plan ...] [--triage ...]` | PASS or FAIL |

## Judge verdict and findings

<!-- Verdict: APPROVED or NEEDS FIXES. List the findings with their severity and say how each one ended (fixed, deferred to an issue, or not valid). -->

## Test plan cases

<!-- One checkbox for each case id of the QA test plan that this PR covers, with the test file. Tick a box when your own run confirmed the case. A case that only Garden or production can show stays open until you have verified it. -->

- [ ] `<case id>`: what it proves (`<test file>`)

## Garden

<!-- When it applies: the deployed commit, the date, and the verify result (QA, security pass, designer verdict). Otherwise write N/A. -->

## Checklist

- [ ] No secrets in the diff, in the commits or in this text
- [ ] `npm run check:secrets` passed
- [ ] Tests added or updated
- [ ] Docs or ADRs updated
- [ ] No em dash or en dash
