#!/usr/bin/env node
// Applies a reviewed change list to the issues of the repo and to the GitHub Project board.
//
// Usage: node scripts/github/board-apply.mjs --file <changes.json> [--dry-run] [--only C001,C002] [--decisions D113,D114] [--skip-stale]
//
// The change list is { "changes": [ { "id", "issue", "field", "from", "to", "reason", "needs" } ] }.
//   id:     a unique name of the entry, for example C001
//   issue:  an issue number, or "new:<key>" for an issue that a "create" entry of the same list makes
//   field:  what the entry changes:
//     create      from null, to { title, body, labels, milestone }: creates the issue and adds it to the board
//     board       from null, to "on": adds the issue to the board
//     Status      from the current Status (or null), to an option of project.json
//     <field>     a field of "fields" in project.json (Priority, Size, Track): the same as Status
//     label       from null, to a label of labels.json: adds it. From a label, to null: removes it
//     milestone   from the current milestone title (or null), to a milestone title (or null)
//     title       from the current title, to the new title
//     parent      from the current parent (or null), to an epic (a number, or "new:<key>"), or null to remove the parent
//     blockedBy   from null, to an open issue: adds "blocked by". From an issue, to null: removes it
//   reason: why, in one sentence. It is printed with the plan.
//   needs:  a decision id (for example D113). The entry applies only when --decisions names it.
// Rules:
//   - It never closes or reopens an issue, and it writes no comment and no body of an existing issue.
//   - Status Done only for a closed issue: an open issue whose Status becomes Done is closed by the Auto-close workflow.
//   - An entry applies only when GitHub still shows its "from" value. When GitHub already shows "to", the entry is done.
//     Any other value is stale: the run writes nothing, unless --skip-stale skips the stale entries.
//   - A label must be in labels.json, an option in project.json, a parent must be an epic (label type:epic),
//     a blocker must be open, a milestone must exist in GitHub. A field or an option that GitHub does not have yet
//     waits for scripts/github/sync-repo.mjs.
//   - The writes run in a safe order: creates, board adds, titles, labels, milestones, parents, blockers, then the
//     board fields. A run that stops halfway can run again: the entries it did are done.
// --dry-run reads GitHub, prints the plan and writes nothing (every write is refused by the read only guard).
// --only applies only the named entries. It calls the gh CLI, so it uses the login of gh. It never prints a token.
//
// Exit 0 when done, or when the dry run found no problem. 1 when an entry is refused, stale or waits, or a file or a
// call is wrong. 2 for a usage error.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GITHUB_DIR, STATUS_FIELD, gql, readOnly, readProject, readProjectFile } from "./project-lib.mjs";
import { makeGh } from "./sync-repo.mjs";

export const USAGE = "Usage: node scripts/github/board-apply.mjs --file CHANGES.json [--dry-run] [--only C001,C002] [--decisions D113,D114] [--skip-stale]";
export const FIELDS = ["create", "board", "label", "milestone", "title", "parent", "blockedBy"];
const NEVER = ["state", "close", "reopen", "comment", "body"];
// GitHub asks for at least one second between two writes
const WRITE_PAUSE_MS = 1000;
const ORDER = ["create", "board", "title", "label", "milestone", "parent", "blockedBy", "field"];
const NEW_KEY = /^new:[a-z0-9][a-z0-9-]*$/;

export function parseArgs(argv) {
  const options = { file: null, dryRun: false, only: null, decisions: [], skipStale: false, help: false };
  const list = (text) =>
    text
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--skip-stale") options.skipStale = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--file" || arg === "--only" || arg === "--decisions") {
      i += 1;
      if (argv[i] === undefined || argv[i].startsWith("--")) throw new Error(`Missing the value of ${arg}\n${USAGE}`);
      if (arg === "--file") options.file = argv[i];
      else if (arg === "--only") options.only = list(argv[i]);
      else options.decisions = list(argv[i]);
    } else if (arg.startsWith("--file=")) options.file = arg.slice("--file=".length);
    else if (arg.startsWith("--only=")) options.only = list(arg.slice("--only=".length));
    else if (arg.startsWith("--decisions=")) options.decisions = list(arg.slice("--decisions=".length));
    else throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
  }
  if (options.help) return options;
  if (!options.file) throw new Error(`Missing --file\n${USAGE}`);
  for (const id of options.decisions) if (!/^D\d+$/.test(id)) throw new Error(`--decisions takes ids such as D113, got: ${id}\n${USAGE}`);
  return options;
}

const isText = (value) => typeof value === "string" && value.trim() !== "";
const isNumber = (value) => Number.isInteger(value) && value > 0;
const isTarget = (value) => isNumber(value) || (typeof value === "string" && NEW_KEY.test(value));
const show = (value) => (value === null || value === undefined ? "none" : typeof value === "object" ? JSON.stringify(value.title ?? value) : String(value));
const kindOf = (field) => (FIELDS.includes(field) ? field : "field");

/**
 * The problems of a change list that need no GitHub call (empty: all good).
 * `labels` is labels.json ({ labels, delete }), `project` is project.json. An entry whose decision is not in `decisions`
 * does not run, so only its shape is checked: the label or the option it names may come with the decision.
 * @param {any} list
 * @param {{ labels: any, project: any, decisions?: string[] }} files
 */
export function checkChanges(list, { labels, project, decisions = [] }) {
  if (!list || typeof list !== "object" || !Array.isArray(list.changes)) return ['the change list must be an object with a list "changes"'];
  const problems = [];
  const labelNames = new Set(labels.labels.map((label) => label.name));
  const selects = new Map([[STATUS_FIELD, project.statusOptions.map((option) => option.name)], ...(project.fields ?? []).map((field) => [field.name, field.options.map((option) => option.name)])]);
  const ids = new Set();
  const creates = new Set();
  for (const entry of list.changes) if (entry && entry.field === "create" && typeof entry.issue === "string") creates.add(entry.issue);
  list.changes.forEach((entry, index) => {
    const where = `changes[${index}]${entry && isText(entry.id) ? ` (${entry.id})` : ""}`;
    if (!entry || typeof entry !== "object") return problems.push(`${where} must be an object`);
    if (!isText(entry.id)) problems.push(`${where}: id must be a text`);
    else if (ids.has(entry.id)) problems.push(`${where}: id is listed twice`);
    else ids.add(entry.id);
    if (!isTarget(entry.issue)) problems.push(`${where}: issue must be a number or "new:<key>"`);
    if (!isText(entry.reason)) problems.push(`${where}: reason must be a text`);
    if (entry.needs !== undefined && !(typeof entry.needs === "string" && /^D\d+$/.test(entry.needs))) problems.push(`${where}: needs must be a decision id such as D113`);
    const { field, from, to } = entry;
    // An entry that waits for a decision: its label or option may come with the decision
    const runs = entry.needs === undefined || decisions.includes(entry.needs);
    if (NEVER.includes(field)) return problems.push(`${where}: the change list never changes ${field}: closing, reopening and comments stay with the orchestrator`);
    if (!FIELDS.includes(field) && !selects.has(field)) return problems.push(`${where}: field must be one of ${[...FIELDS, ...selects.keys()].join(", ")}`);
    if (typeof entry.issue === "string" && field !== "create" && !creates.has(entry.issue)) problems.push(`${where}: ${entry.issue} has no create entry`);
    if (field === "create") {
      if (typeof entry.issue !== "string") problems.push(`${where}: a create entry needs issue "new:<key>"`);
      if (from !== null) problems.push(`${where}: from must be null for a create`);
      if (!to || typeof to !== "object" || !isText(to.title) || typeof to.body !== "string" || !Array.isArray(to.labels) || !(to.milestone === null || isText(to.milestone))) {
        problems.push(`${where}: to must be { title, body, labels, milestone }`);
      } else if (runs) for (const name of to.labels) if (!labelNames.has(name)) problems.push(`${where}: the label ${name} is not in labels.json`);
    } else if (field === "board") {
      if (from !== null || to !== "on") problems.push(`${where}: a board entry goes from null to "on"`);
    } else if (selects.has(field)) {
      if (typeof to !== "string" || (runs && !selects.get(field).includes(to))) problems.push(`${where}: ${show(to)} is not an option of ${field} in project.json`);
      if (from !== null && typeof from !== "string") problems.push(`${where}: from must be an option name or null`);
    } else if (field === "label") {
      if ((from === null) === (to === null) || !(from === null || isText(from)) || !(to === null || isText(to))) problems.push(`${where}: a label entry adds (from null) or removes (to null) one label`);
      else if (runs && to !== null && !labelNames.has(to)) problems.push(`${where}: the label ${to} is not in labels.json`);
      else if (to !== null && labels.delete?.includes(to)) problems.push(`${where}: the label ${to} is on the delete list of labels.json`);
    } else if (field === "milestone") {
      if (!(from === null || isText(from)) || !(to === null || isText(to))) problems.push(`${where}: from and to must be milestone titles or null`);
    } else if (field === "title") {
      if (!isText(from) || !isText(to)) problems.push(`${where}: from and to must be titles`);
    } else if (field === "parent") {
      if (!(from === null || isNumber(from)) || !(to === null || isTarget(to))) problems.push(`${where}: from must be a number or null, and to a number, "new:<key>" or null`);
      if (typeof to === "string" && !creates.has(to)) problems.push(`${where}: the parent ${to} has no create entry`);
      if (to === entry.issue) problems.push(`${where}: an issue cannot be its own parent`);
    } else if (field === "blockedBy") {
      if ((from === null) === (to === null) || !(from === null || isNumber(from)) || !(to === null || isNumber(to))) problems.push(`${where}: a blockedBy entry adds (from null) or removes (to null) one issue number`);
      else if ((to ?? from) === entry.issue) problems.push(`${where}: an issue cannot block itself`);
    }
  });
  for (const key of creates) {
    if (list.changes.filter((entry) => entry && entry.field === "create" && entry.issue === key).length > 1) problems.push(`${key} has more than one create entry`);
  }
  return problems;
}

const ISSUE_FRAGMENT = `fragment F on Issue {
  id number state title
  labels(first: 60) { nodes { name } }
  milestone { title number }
  parent { id number }
  blockedBy(first: 50) { nodes { number } }
  projectItems(first: 20) {
    nodes {
      id
      project { id }
      fieldValues(first: 30) { nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } } }
    }
  }
}`;

/** The issues by number, as GitHub has them now, with the card on this project (item null when not on the board). */
export function readIssues(gh, repo, projectId, numbers) {
  const [owner, name] = repo.split("/");
  const issues = new Map();
  const list = [...new Set(numbers)].sort((a, b) => a - b);
  for (let i = 0; i < list.length; i += 25) {
    const group = list.slice(i, i + 25);
    const parts = group.map((number) => `i${number}: issue(number: ${Number(number)}) { ...F }`).join(" ");
    const data = gql(gh, `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${parts} } } ${ISSUE_FRAGMENT}`, { owner, name });
    for (const number of group) {
      const issue = data?.repository?.[`i${number}`];
      if (!issue) continue;
      const card = (issue.projectItems?.nodes ?? []).find((node) => node.project?.id === projectId);
      const values = {};
      for (const value of card?.fieldValues?.nodes ?? []) if (value?.field?.name && value.name) values[value.field.name] = value.name;
      issues.set(number, {
        id: issue.id,
        number: issue.number,
        state: issue.state,
        title: issue.title,
        labels: (issue.labels?.nodes ?? []).map((label) => label.name),
        milestone: issue.milestone ? issue.milestone.title : null,
        parent: issue.parent ? { id: issue.parent.id, number: issue.parent.number } : null,
        blockedBy: (issue.blockedBy?.nodes ?? []).map((node) => node.number),
        item: card ? { id: card.id, values } : null,
      });
    }
  }
  return issues;
}

/** The milestones of the repo by title: a Map of title to number. Reads every page. */
export function readMilestones(gh, repo) {
  const milestones = new Map();
  for (let page = 1; ; page += 1) {
    const rows = gh({ path: `repos/${repo}/milestones?state=all&per_page=100&page=${page}` });
    if (!Array.isArray(rows)) throw new Error("GitHub gave an unexpected answer for the milestones");
    for (const row of rows) milestones.set(row.title, row.number);
    if (rows.length < 100) return milestones;
  }
}

/** Every issue number that the plan must read: the targets, the parents and the blockers. */
function numbersOf(list) {
  const numbers = [];
  for (const entry of list.changes) {
    if (isNumber(entry.issue)) numbers.push(entry.issue);
    if (entry.field === "parent" && isNumber(entry.to)) numbers.push(entry.to);
    if (entry.field === "blockedBy") for (const value of [entry.from, entry.to]) if (isNumber(value)) numbers.push(value);
  }
  return numbers;
}

/** Reads what the plan needs from GitHub: the project, the milestones and the issues. */
export function readState(gh, { file, list }) {
  const { project } = readProject(gh, file.owner, file.number);
  if (!project) throw new Error(`The project ${file.owner} #${file.number} does not exist. Run scripts/github/sync-repo.mjs first.`);
  return { project, milestones: readMilestones(gh, file.repo), issues: readIssues(gh, file.repo, project.id, numbersOf(list)) };
}

/**
 * Compares each entry with GitHub. Returns rows { entry, state, detail } with the state
 * apply, done, stale, refused, waits or skipped. It writes nothing.
 * @param {any} list
 * @param {any} state
 * @param {{ decisions?: string[], only?: string[] | null }} [options]
 */
export function planChanges(list, state, { decisions = [], only = null } = {}) {
  const decided = new Set(decisions);
  const chosen = only ? new Set(only) : null;
  const rows = [];
  const creates = new Map();
  const boardAdds = new Set();
  for (const entry of list.changes) {
    const row = (status, detail = "") => rows.push({ entry, state: status, detail });
    if (chosen && !chosen.has(entry.id)) {
      row("skipped", "not in --only");
      continue;
    }
    if (entry.needs && !decided.has(entry.needs)) {
      row("skipped", `needs ${entry.needs}`);
      continue;
    }
    const isNew = typeof entry.issue === "string";
    if (isNew && entry.field !== "create" && !creates.has(entry.issue)) {
      row("refused", `${entry.issue} is created by an entry that does not run in this plan`);
      continue;
    }
    if (entry.field === "create") {
      const missing = entry.to.milestone && !state.milestones.has(entry.to.milestone);
      if (missing) row("refused", `no milestone "${entry.to.milestone}" in GitHub: add it to milestones.json and run the sync`);
      else {
        creates.set(entry.issue, entry);
        row("apply", "a new issue, added to the board");
      }
      continue;
    }
    const target = isNew ? null : state.issues.get(entry.issue);
    if (!isNew && !target) {
      row("refused", `issue #${entry.issue} not found`);
      continue;
    }
    const { field, from, to } = entry;
    if (field === "board") {
      if (isNew || target.item) row("done", isNew ? "a create adds it" : "already on the board");
      else {
        boardAdds.add(entry.issue);
        row("apply");
      }
      continue;
    }
    if (field === "label") {
      const has = !isNew && target.labels.includes(to ?? from);
      if (to !== null) row(has ? "done" : "apply");
      else row(has ? "apply" : "done");
      continue;
    }
    if (field === "milestone") {
      if (to !== null && !state.milestones.has(to)) {
        row("refused", `no milestone "${to}" in GitHub: add it to milestones.json and run the sync`);
        continue;
      }
      compare(row, isNew ? from : target.milestone, entry, isNew);
      continue;
    }
    if (field === "title") {
      compare(row, isNew ? from : target.title, entry, isNew);
      continue;
    }
    if (field === "parent") {
      if (isNumber(to)) {
        const parent = state.issues.get(to);
        if (!parent) {
          row("refused", `the parent #${to} not found`);
          continue;
        }
        if (!parent.labels.includes("type:epic")) {
          row("refused", `the parent #${to} is not an epic (no label type:epic)`);
          continue;
        }
      } else if (typeof to === "string") {
        const create = creates.get(to);
        if (!create) {
          row("refused", `the parent ${to} is created by an entry that does not run in this plan`);
          continue;
        }
        if (!create.to.labels.includes("type:epic")) {
          row("refused", `the parent ${to} is not an epic (no label type:epic)`);
          continue;
        }
      }
      compare(row, isNew ? null : (target.parent?.number ?? null), entry, isNew);
      continue;
    }
    if (field === "blockedBy") {
      const blocker = state.issues.get(to ?? from);
      if (to !== null && !blocker) {
        row("refused", `the blocker #${to} not found`);
        continue;
      }
      if (to !== null && blocker.state !== "OPEN") {
        row("refused", `the blocker #${to} is closed`);
        continue;
      }
      const has = !isNew && target.blockedBy.includes(to ?? from);
      if (to !== null) row(has ? "done" : "apply");
      else row(has ? "apply" : "done");
      continue;
    }
    // Status or a field of project.json
    const definition = field === STATUS_FIELD ? state.project.status : state.project.fields?.get(field);
    if (!definition || (definition.dataType && definition.dataType !== "SINGLE_SELECT")) {
      row("waits", `the project has no single select field ${field}: run scripts/github/sync-repo.mjs first`);
      continue;
    }
    if (!definition.options.some((option) => option.name === to)) {
      row("waits", `the field ${field} has no option ${to} in GitHub: run scripts/github/sync-repo.mjs first`);
      continue;
    }
    if (field === STATUS_FIELD && to === "Done" && (isNew || target.state !== "CLOSED")) {
      row("refused", "Done only for a closed issue: the Auto-close workflow would close an open one");
      continue;
    }
    const addedNow = isNew || boardAdds.has(entry.issue);
    if (!addedNow && !target.item) {
      row("refused", `#${entry.issue} is not on the board: add a board entry before this one`);
      continue;
    }
    const current = addedNow ? null : (target.item.values[field] ?? null);
    // An issue that this run adds gets Backlog from the workflow "Item added to project": both count as its start value
    if (addedNow && (from === null || (field === STATUS_FIELD && from === "Backlog"))) row("apply", isNew ? "a new issue" : "added by this run");
    else compare(row, current, entry, false);
  }
  return rows;
}

/** apply when GitHub shows "from", done when it shows "to", stale otherwise. */
function compare(row, current, entry, isNew) {
  if (isNew) return row("apply", "a new issue");
  if (current === entry.to) return row("done");
  if (current === entry.from) return row("apply");
  return row("stale", `GitHub shows ${show(current)}, the list says ${show(entry.from)}`);
}

const describe = (entry) => {
  const target = typeof entry.issue === "string" ? entry.issue : `#${entry.issue}`;
  if (entry.field === "create") return `${target} create "${entry.to.title}"`;
  if (entry.field === "label") return `${target} label ${entry.to !== null ? `+ ${entry.to}` : `- ${entry.from}`}`;
  if (entry.field === "blockedBy") return `${target} blocked by ${entry.to !== null ? `+ #${entry.to}` : `- #${entry.from}`}`;
  if (entry.field === "board") return `${target} add to the board`;
  return `${target} ${entry.field}: ${show(entry.from)} -> ${show(entry.to)}`;
};

/** The plan as lines of text, with a count of each state. */
export function formatPlan(rows, { dryRun }) {
  const lines = [dryRun ? "Mode: dry run, nothing is written" : "Mode: write", ""];
  for (const row of rows) lines.push(`${row.entry.id.padEnd(6)} ${row.state.padEnd(8)} ${describe(row.entry)}${row.detail ? `  [${row.detail}]` : ""}`);
  const count = (status) => rows.filter((row) => row.state === status).length;
  lines.push("", `Plan: ${count("apply")} to apply, ${count("done")} done, ${count("stale")} stale, ${count("refused")} refused, ${count("waits")} wait for the sync, ${count("skipped")} skipped`);
  return lines;
}

const MUTATIONS = {
  add: `mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`,
  set: `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
    updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
  }`,
  addSubIssue: `mutation($parent: ID!, $child: ID!) { addSubIssue(input: { issueId: $parent, subIssueId: $child, replaceParent: true }) { issue { number } } }`,
  removeSubIssue: `mutation($parent: ID!, $child: ID!) { removeSubIssue(input: { issueId: $parent, subIssueId: $child }) { issue { number } } }`,
  addBlockedBy: `mutation($issue: ID!, $blocker: ID!) { addBlockedBy(input: { issueId: $issue, blockingIssueId: $blocker }) { issue { number } } }`,
  removeBlockedBy: `mutation($issue: ID!, $blocker: ID!) { removeBlockedBy(input: { issueId: $issue, blockingIssueId: $blocker }) { issue { number } } }`,
};

/**
 * Writes the rows in the state "apply", in the safe order. Returns the number of writes.
 * `state` is what readState gave; new issues and new cards are added to it as they are made.
 */
export function applyRows({ gh, rows, state, file, log = console.log, pause = () => {} }) {
  const repo = file.repo;
  const created = new Map();
  let writes = 0;
  const write = (run) => {
    if (writes > 0) pause();
    const answer = run();
    writes += 1;
    return answer;
  };
  const resolve = (issue) => (typeof issue === "string" ? created.get(issue) : state.issues.get(issue));
  const addCard = (target) => {
    const itemId = write(() => gql(gh, MUTATIONS.add, { project: state.project.id, content: target.id }))?.addProjectV2ItemById?.item?.id;
    if (!itemId) throw new Error(`GitHub did not add #${target.number} to the board`);
    target.item = { id: itemId, values: {} };
  };
  const todo = rows.filter((row) => row.state === "apply");
  todo.sort((a, b) => ORDER.indexOf(kindOf(a.entry.field)) - ORDER.indexOf(kindOf(b.entry.field)));
  for (const { entry } of todo) {
    const { field, from, to } = entry;
    if (field === "create") {
      const body = { title: to.title, body: to.body, labels: to.labels };
      if (to.milestone) body.milestone = state.milestones.get(to.milestone);
      const issue = write(() => gh({ method: "POST", path: `repos/${repo}/issues`, body }));
      if (!issue?.number || !issue?.node_id) throw new Error(`GitHub did not create the issue of ${entry.id}`);
      const target = { id: issue.node_id, number: issue.number, state: "OPEN", title: to.title, labels: [...to.labels], milestone: to.milestone, parent: null, blockedBy: [], item: null };
      created.set(entry.issue, target);
      addCard(target);
      log(`done: ${entry.id} ${entry.issue} is #${issue.number}, on the board`);
      continue;
    }
    const target = resolve(entry.issue);
    if (!target) throw new Error(`${entry.id}: ${entry.issue} was not created`);
    if (field === "board") addCard(target);
    else if (field === "title") write(() => gh({ method: "PATCH", path: `repos/${repo}/issues/${target.number}`, body: { title: to } }));
    else if (field === "label" && to !== null) write(() => gh({ method: "POST", path: `repos/${repo}/issues/${target.number}/labels`, body: { labels: [to] } }));
    else if (field === "label") write(() => gh({ method: "DELETE", path: `repos/${repo}/issues/${target.number}/labels/${encodeURIComponent(from)}` }));
    else if (field === "milestone") write(() => gh({ method: "PATCH", path: `repos/${repo}/issues/${target.number}`, body: { milestone: to === null ? null : state.milestones.get(to) } }));
    else if (field === "parent" && to === null) write(() => gql(gh, MUTATIONS.removeSubIssue, { parent: target.parent.id, child: target.id }));
    else if (field === "parent") {
      const parent = resolve(to);
      if (!parent) throw new Error(`${entry.id}: the parent ${to} was not created`);
      write(() => gql(gh, MUTATIONS.addSubIssue, { parent: parent.id, child: target.id }));
    } else if (field === "blockedBy") {
      const blocker = state.issues.get(to ?? from);
      write(() => gql(gh, to !== null ? MUTATIONS.addBlockedBy : MUTATIONS.removeBlockedBy, { issue: target.id, blocker: blocker.id }));
    } else {
      const definition = field === STATUS_FIELD ? state.project.status : state.project.fields.get(field);
      const option = definition.options.find((candidate) => candidate.name === to);
      if (!target.item) throw new Error(`${entry.id}: #${target.number} is not on the board`);
      write(() => gql(gh, MUTATIONS.set, { project: state.project.id, item: target.item.id, field: definition.id, option: option.id }));
    }
    log(`done: ${entry.id} ${describe({ ...entry, issue: target.number })}`);
  }
  return writes;
}

const sleep = (ms) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Checks the list, reads GitHub, prints the plan and, unless dryRun, writes it. Returns { rows, written }.
 * @param {{ gh: (request: any) => any, list: any, file: any, labels: any, dryRun: boolean, only?: string[] | null, decisions?: string[], skipStale?: boolean, log?: (line: string) => void, pauseMs?: number }} options
 */
export function runApply({ gh, list, file, labels, dryRun, only = null, decisions = [], skipStale = false, log = console.log, pauseMs = WRITE_PAUSE_MS }) {
  const problems = checkChanges(list, { labels, project: file, decisions });
  if (problems.length > 0) throw new Error(`The change list is not valid:\n- ${problems.join("\n- ")}`);
  if (only) {
    const ids = new Set(list.changes.map((entry) => entry.id));
    const unknown = only.filter((id) => !ids.has(id));
    if (unknown.length > 0) throw new Error(`--only names entries that are not in the list: ${unknown.join(", ")}`);
  }
  const reader = dryRun ? readOnly(gh) : gh;
  const state = readState(reader, { file, list });
  const rows = planChanges(list, state, { decisions, only });
  for (const line of formatPlan(rows, { dryRun })) log(line);
  const blocking = rows.filter((row) => row.state === "refused" || row.state === "waits" || (row.state === "stale" && !skipStale));
  if (blocking.length > 0) {
    // One part per state, with at most 10 ids each, so that a long list stays readable
    const parts = ["stale", "refused", "waits"].flatMap((status) => {
      const ids = blocking.filter((row) => row.state === status).map((row) => row.entry.id);
      if (ids.length === 0) return [];
      return [`${ids.length} ${status} (${ids.slice(0, 10).join(", ")}${ids.length > 10 ? `, and ${ids.length - 10} more` : ""})`];
    });
    const hints = [];
    if (blocking.some((row) => row.state === "stale")) hints.push("Fix the list, or run with --skip-stale to skip the stale entries.");
    if (blocking.some((row) => row.state === "waits")) hints.push("Run scripts/github/sync-repo.mjs first.");
    throw new Error(`${dryRun ? "The plan has problems" : "Nothing was written"}: ${parts.join("; ")}.${hints.length > 0 ? ` ${hints.join(" ")}` : ""}`);
  }
  if (dryRun) {
    log("Dry run only. Run the same command without --dry-run to write this plan.");
    return { rows, written: 0 };
  }
  const written = applyRows({ gh, rows, state, file, log, pause: () => sleep(pauseMs) });
  log(`Done: ${written} write(s).`);
  return { rows, written };
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    let list;
    try {
      list = JSON.parse(readFileSync(path.resolve(options.file), "utf8"));
    } catch (error) {
      throw new Error(`Cannot read the change list ${options.file}: ${error.message}`);
    }
    const labels = JSON.parse(readFileSync(path.join(GITHUB_DIR, "labels.json"), "utf8"));
    runApply({ gh: makeGh(), list, file: readProjectFile(), labels, dryRun: options.dryRun, only: options.only, decisions: options.decisions, skipStale: options.skipStale });
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) process.exit(main(process.argv.slice(2)));
