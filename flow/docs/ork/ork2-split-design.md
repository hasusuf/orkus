# The engine and the adapter: the planned split

Status: a design, not built. This version of Orkus ships the flow as it runs in its first project, with sample values where that project had its own. This file describes the next step: an engine that holds no fact of one project, and an adapter that each project supplies.

## Summary

- The flow becomes a Claude Code plugin. It ships the workflows `ork-build`, `ork-verify` and `ork-design`, the seven agents, a few skills, the checker and guard hooks, an optional GitHub Projects kit and a set of scripts.
- Each project has one adapter file in its git, `.ork/ork.json`. It names the worktree setup, the gates (taken from what the project's CI runs), the products, the verify environment, the board and the house rules.
- A project can extend or replace any agent of the engine, and any brief that a workflow gives a role, with files in `.ork/agents/` and `.ork/briefs/`. No override can remove a rule of the list below.
- Safety never depends on the adapter. The production guards of a computer (for example a kubectl context that is production by default) live in a machine file, `~/.ork/machine.json`. The hooks apply them to every Bash call they can see.
- When the plugin meets a project with no adapter, a discovery phase (`ork init`) finds every answer it can by reading, read only: the stack, the CI and its gates, the test commands, the verify environment, the branches and the house rules. It asks the user only for the rest, as multiple choice with a recommendation.

## 1. The boundary

The principle: the engine holds no path, stack or rule of one project.

| | Engine (the plugin) | Adapter (`.ork/ork.json`) | Machine (`~/.ork/machine.json`) |
|---|---|---|---|
| Holds | The flow: planner and packages, gates and fix loop, judge and gate fix check, verify, escape review, and the design runs. The model map, the briefs, the schemas and the result guard. The rules no project can remove. The hooks, the orphan check, the long gate protocol, the slot script and discovery. | Every path, command and rule of one project: setup, gates, products, verify, board, house rules. It can add rules, never remove one. | Facts and guards of one computer |
| Changed by | A plugin release | A flow PR in the project | The person, once per computer |

Today the engine still holds project values. `PORTING.md` lists them: the product tables, the critical path classes, the gate commands, the worktree setup, the names of the test environment and the report folders.

Three rules keep the boundary:

1. **No project words in the engine.** Each project checks the installed engine against its own list of words. Tables that must name stacks and tools are data files, not code, and no content of them reaches a brief.
2. **The adapter is code**, because agents run its commands. So `.ork/**` is a flow path: the scope gate refuses it in a slice that is not flow work, and the judge reviews each change to it.
3. **Neither the adapter nor an override can weaken the flow.**

## 2. The adapter

| File | In git | Holds |
|---|---|---|
| `.ork/ork.json` | Yes | The adapter. JSON, so the resolver needs no parser. The plugin ships its JSON Schema. |
| Product context files | Yes | Product rules, one file per product |
| `~/.ork/machine.json` | No | Machine facts and guards |
| `~/.ork/state/<project id>/` | No | Reports, gate logs and the run log |
| `~/.ork/projects/<project id>/` | Not in the project's git | For a repo that must not hold the flow's files: the adapter, the product files and the durable data folder |

A resolver builds the resolved adapter: the file, the machine file, the engine defaults, and two values found at run time. The main tree comes from `git rev-parse --git-common-dir`, and the state folder from the project id. So the adapter holds no absolute path. With no machine file, the resolver refuses to run, so no run starts on a computer whose guards are not set.

Required fields: the schema version, the project id, name and main branch, at least one gate, and at least one product with an id and a context file.

### Rules no adapter can remove

| Rule | Where it is enforced |
|---|---|
| Agents never push, merge, tag, release, deploy or write GitHub state. Only the orchestrator does. | Every brief, and the guard hook |
| No `git stash` in any form, because every worktree shares the stash. No `--force`. | Every brief, and the guard hook |
| The main branch is always protected. | The arg check of the workflow, in code |
| A secret scan runs on every engineer's commits. The judge checks each new allowlist line. | Engineer briefs, the judge |
| Checkers never write in the repo: the judge, the researcher, QA and the gate runner. | The checker hook and the resolver |
| The judge and the gate fix check run no gate command, no test runner and no build while the gates run. | Their briefs |
| The judge, the gate fix check, the orphan check, the model map and the scope gate run on every project. QA, the security pass and the designer verdict run on every verify run. | The workflows |

## 3. How the adapter reaches a workflow

A workflow script has no file system or shell access and cannot load modules. It reads its input from the global `args`. So code outside the script must read the adapter. Two designs were compared:

- **A. The skill passes it.** A skill runs the resolver with Bash, and the orchestrator passes its output to the workflow as an argument. The adapter then sits in the orchestrator's context twice for every run.
- **B. The first node reads it. Chosen.** The first cheap node of each workflow runs the resolver and returns its output with a checksum. In `ork-build` that node is the one that reads the issue labels today. The workflow checks the checksum in code before the planner runs, and the orchestrator's context holds none of the adapter.

In this version, the one value that a workflow needs from outside is the main tree, and it arrives as the arg `main`.

## 4. Discovery

Every skill that meets a project with no adapter starts discovery first, in place of a refusal. The client rules come first: one round asks which data agents may see, what they may run, and whether the flow's files may be committed to the repo. Then a read only scan drafts the adapter, and the user answers only what the scan could not find. Discovery never runs a build.

## 5. The plugin

```text
plugin
├── .claude-plugin/plugin.json   name, version, engines.claude-code
├── workflows/                   ork-build.js, ork-verify.js, ork-design.js
├── agents/                      engineer, judge, qa, designer, researcher, gate-runner, scribe
├── skills/                      build, verify, design, init
├── hooks/hooks.json             PreToolUse: the checker hook and the guard hook
├── bin/                         sh wrappers of the scripts, on the PATH of the Bash tool
├── scripts/                     the code behind bin/, with its tests and data tables
└── schema/ork.schema.json       the adapter schema
```

- Files in `bin/` are on the PATH of the Bash tool while the plugin is enabled. So a brief names a bare command, and no brief needs the plugin's install path.
- No npm dependency: the one YAML parser is a pinned file in the plugin.
- The version floor is Claude Code 2.1.326, the version on which the checks below passed. Hooks that fail closed (`"onFailure": "block"`) need 2.1.295 or later.

### What a spike confirmed on Claude Code 2.1.326

| Point | Answer |
|---|---|
| The `name` input of the Workflow tool starts a plugin workflow (`<plugin>:<name>`) | Yes |
| `agent(prompt, { agentType: '<plugin>:<agent>' })` in a workflow starts a plugin agent | Yes |
| A plugin agent that a workflow starts passes its scoped name as `agent_type` to the PreToolUse hooks | Yes |
| Plugin `bin/` is on the PATH of workflow agents | Yes |
| `${CLAUDE_PLUGIN_ROOT}` is filled in a workflow script | No |
| Workflow `args` of 20 KB arrive intact | Yes. Larger args were not tried |
| `isolation: 'worktree'` works for a plugin agent as for a project agent | Yes |
| `"onFailure": "block"` works in a plugin's hooks file | Yes |

Limits of the spike: every run was headless, in a folder that was never trusted; the plugin was loaded in place and not installed; only Haiku ran, and no MCP server was loaded.

## 6. The migration

1. The engine reads the adapter, inside the first project. Its acceptance check is the word list of rule 1.
2. Discovery.
3. The plugin, which the first project then installs. Its own copies of the engine go away.
4. A proof on a second project of another stack.

## 7. Until then

This version links the flow files of one clone into each project (`bin/orkus link`). A project that needs other products, gates or rules replaces a link with its own copy of the file. That copy no longer follows the clone: the split above is what removes this cost.
