# Shop: the product context of Ork

Status: ready.

SAMPLE FILE. It belongs to the sample product `shop` of the workflow tables. Replace every line with the facts of your own product, or delete the file and its row. Every Ork agent whose brief names the product shop reads this file first. It holds what is product specific. The rules for every product are in the agent files and in the `CLAUDE.md` of the project.

## The product

- A product that sells and takes payments.
- The owner decides pricing, payment providers and anything in the open questions.

## Decisions and specs to read

- Decisions are in `docs/adr/`. Name the range that applies to this product.
- Milestone specs and test plans: `.claude/data/shop/<milestone>/`, for example `m1/m1-spec.md` and `m1/m1-test-plan.md`.
- Design files: ADR drafts in `.claude/data/shop/adr-drafts/`, research reports in `.claude/data/shop/research/<topic>.md`, the open questions in `.claude/data/shop/open-questions.md`, and the decisions of the owner in `.claude/data/shop/decisions-for-owner.md`.
- ADR layout: follow `docs/adr/README.md`.

## Money rules

- Money means invoices, credit notes, exchange rates, prices and refunds. Refunds use credit notes. Keep the ledger rules of the existing invoice code.
- A review checks: invoices stay the source of truth, no rounding drift, no double charge or double refund, idempotency of payment callbacks.

## Email rules

- Build no customer email and no capability to send one, unless the owner has reviewed the content.

## Security focus

- Broken access control: can customer A read the data, the files or the orders of customer B? Signed URL lifetime, injection, XSS in user text, upload limits, rate limits, secrets (also in client bundles), the idempotency of money paths, the audit trail.

## Test data rules

- Tests bring their own data and clean up: create it in `beforeAll` through the API, delete it in `afterAll`. Never `test.skip` for missing data.
- Personas: visitor, signed in customer, staff roles.
- A test plan case has an id, and the test names hold the case ids.
- Cover all states: empty, loading, success, error and denied by role. Cover edge cases and the double click.

## Garden facts

- The orchestrator deploys a build to the test environment and opens the port forward on `localhost:3000`. Never deploy yourself.
- Test as the dev personas with the dev credentials of the test environment.
- Use kubectl only with `--context dev-cluster`. Run no large aggregate queries on the test database: use `LIMIT` and narrow `WHERE` clauses.
