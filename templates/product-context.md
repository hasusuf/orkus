# <Product>: the product context of Ork

Status: stub.

Change the line above to `Status: ready.` when every section is written, and set `ready: true` in the row of the product in the workflow files. The workflows refuse a product whose file is still a stub. Every Ork agent whose brief names this product reads this file first. Save it as `.claude/products/<product>.md`.

## The product

- One or two lines: what the product is, its stack, and who decides what.

## Decisions and specs to read

- Where the decisions (ADRs), the specs, the test plans and the design files of this product are, by path.

## Money rules

- What counts as money in this product, the rules that code must keep, and what a review checks.

## Email rules

- Which emails the product may send, and who approves each text.

## Security focus

- The risks that a security pass must look at first for this product.

## Test data rules

- How tests make and remove their data, the personas, the shape of a case id, and the states to cover.

## Garden facts

- The test environment of this product: who deploys it, how to reach it, which credentials to use, and what never to do there.
