# Templates

Files to copy by hand and fill in. `orkus init` does not copy them: it copies the sample project files of `flow/`.

| File | Goes to | What it is |
|---|---|---|
| `product-context.md` | `.claude/products/<product>.md` | An empty product context: the headings that the agents expect, and one line under each that says what belongs there |
| `CLAUDE-section.md` | Into the `CLAUDE.md` of the project | The delivery rules, the agents and their order, and the engineering principles |
| `project.json` | `.github/project.json` | The board of the project: set `owner`, `number` (it must be a whole number above 0), `title`, `repo`, `secondReviewer` (`true` only when the project has a second reviewer) and the Track options. The Status options and the other fields are the ones the scripts expect |
