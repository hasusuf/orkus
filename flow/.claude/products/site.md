# Site: the product context of Ork

Status: ready.

SAMPLE FILE. It belongs to the sample product `site` of the workflow tables. Replace every line with the facts of your own product, or delete the file and its row. Every Ork agent whose brief names the product site reads this file first. It holds what is product specific. The rules for every product are in the agent files and in the `CLAUDE.md` of the project.

## The product

- A public site that shows prices and takes no payment.
- The owner decides pricing, payment providers and anything in the open questions.

## Decisions and specs to read

- Decisions are in `docs/adr/`. Name the range that applies to this product.
- Milestone specs and test plans: `.claude/data/site/<milestone>/`, for example `m1/m1-spec.md` and `m1/m1-test-plan.md`.
- Design files: ADR drafts in `.claude/data/site/adr-drafts/`, research reports in `.claude/data/site/research/<topic>.md`, the open questions in `.claude/data/site/open-questions.md`, and the decisions of the owner in `.claude/data/site/decisions-for-owner.md`.
- ADR layout: follow `docs/adr/README.md`.

## Money rules

- The site shows prices and takes no payment. Every price comes from the catalog, never from page text. A site slice changes no invoice, no payment flow and no email text.
- A review checks: every price comes from the catalog, and the slice changes no invoice, no payment flow and no email text.

## Email rules

- Build no customer email and no capability to send one, unless the owner has reviewed the content.

## Security focus

- Open redirects, the public forms (validation, rate limits, spam, injected text in the staff mail), cookies never trusted as a path, the canonical host never taken from a request header, secrets in client bundles.

## Test data rules

- Tests bring their own data and clean up: create it in `beforeAll` through the API, delete it in `afterAll`. Never `test.skip` for missing data.
- Personas: a visitor on a computer, a visitor on a phone at 360 and 390 px on a slow network, a keyboard user, a screen reader user, a visitor with JavaScript off, a staff Admin, a staff Viewer.
- A test plan case has an id, and the test names hold the case ids.
- Cover all states: empty, loading, success, error and denied by role. Cover edge cases and the double click.

## Garden facts

- The orchestrator deploys a build to the test environment and opens the port forward on `localhost:3000`. Never deploy yourself.
- Test as the dev personas with the dev credentials of the test environment.
- Use kubectl only with `--context dev-cluster`. Run no large aggregate queries on the test database: use `LIMIT` and narrow `WHERE` clauses.
