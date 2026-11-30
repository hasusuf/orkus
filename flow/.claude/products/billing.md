# Billing: the product context of Ork

Status: ready.

SAMPLE FILE. It belongs to the sample product `billing` of the workflow tables. Replace every line with the facts of your own product, or delete the file and its row. Every Ork agent whose brief names the product billing reads this file first. It holds what is product specific. The rules for every product are in the agent files and in the `CLAUDE.md` of the project.

## The product

- The invoices and the renewals of the back office.
- The owner decides pricing, payment providers and anything in the open questions.

## Decisions and specs to read

- Decisions are in `docs/adr/`. Name the range that applies to this product.
- Milestone specs and test plans: `.claude/data/billing/<milestone>/`, for example `m1/m1-spec.md` and `m1/m1-test-plan.md`.
- Design files: ADR drafts in `.claude/data/billing/adr-drafts/`, research reports in `.claude/data/billing/research/<topic>.md`, the open questions in `.claude/data/billing/open-questions.md`, and the decisions of the owner in `.claude/data/billing/decisions-for-owner.md`.
- ADR layout: follow `docs/adr/README.md`.

## Money rules

- Invoices are the source of truth. Dates are stored and shown in UTC. Fix data through automation with a dry run, never a hand UPDATE on production data.
- A review checks: invoices stay the source of truth, no rounding drift, no double charge or double refund, idempotency of payment recording and of repair or reconciliation runs.

## Email rules

- Build no customer email and no capability to send one, unless the owner has reviewed the content.

## Security focus

- Role access for each staff role, the audit trail, idempotency of payment and automation routes, no customer data in error reports or logs, no customer email capability, XSS in invoice text, secrets in client bundles.

## Test data rules

- Tests bring their own data and clean up: create it in `beforeAll` through the API, delete it in `afterAll`. Never `test.skip` for missing data.
- Personas: Admin, finance staff, Viewer.
- A test plan case has an id, and the test names hold the case ids.
- Cover all states: empty, loading, success, error and denied by role. Cover edge cases and the double click.

## Garden facts

- The orchestrator deploys a build to the test environment and opens the port forward on `localhost:3000`. Never deploy yourself.
- Test as the dev personas with the dev credentials of the test environment.
- Use kubectl only with `--context dev-cluster`. Run no large aggregate queries on the test database: use `LIMIT` and narrow `WHERE` clauses.
