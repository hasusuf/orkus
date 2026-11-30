# Changelog

## 0.1.0

The first version: the flow as its first project runs it, made portable.

- The workflows `ork-design`, `ork-build` and `ork-verify`, the seven agents and the two hooks.
- The flow scripts with their tests: the db gate with test slots, db tests by impact, the scope gate, the orphan check, the cycle on the test environment, the board and issue tools, the secret scan and its git hooks.
- `bin/orkus`: `link`, `unlink`, `status`, `init` and `doctor`. One clone serves every project through links.
- Changed for linking: every workflow takes the main tree as the arg `main`; the flow scripts take the project from the working directory or from `ORKUS_PROJECT_ROOT`; a linked script still runs as a command; `check-secrets` finds the `yaml` package of the project; `close-loop` reads the repository from `ORKUS_REPO` or `.github/project.json`; the worktree setup of `ork-build` links the flow scripts into a fresh worktree.
- The names and the rules of the first project are replaced by samples: the products `shop`, `site` and `billing`, sample critical path lists, sample labels, milestones and board, placeholder names for the test environment and for production.
- `README.md`, `PORTING.md` (every value a new project sets, with file and line, and the rename table), `templates/`, the delivery flow and the design of the planned engine and adapter split.

- The licence is MIT (`LICENSE`).

Not in this version: the engine and adapter split, a plugin package, a lockfile for the tests of the flow.
