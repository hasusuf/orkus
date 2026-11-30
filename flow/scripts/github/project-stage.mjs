#!/usr/bin/env node
// Moves one issue to a Status of the GitHub Project board (.github/project.json).
//
// Usage: node scripts/github/project-stage.mjs --issue <number> --status "<name>" [--dry-run]
//
// What it does:
//   - adds the issue to the project when it is not there yet
//   - sets the Status of the card
//   - refuses a Status that is not in project.json
//   - refuses Done. An issue moves to Done only when it is closed, after its loop is closed:
//     the project workflow "Auto-close issue" would close an issue whose Status becomes Done.
// --dry-run reads from GitHub, prints what it would do and writes nothing.
// It calls the gh CLI, so it uses the login of gh. It never prints a token.
//
// Exit 0 when done, 1 when a file, a call or a refusal is wrong, 2 for a usage error.

import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { STATUS_FIELD, gql, readOnly, readProject, readProjectFile } from "./project-lib.mjs";
import { makeGh } from "./sync-repo.mjs";

export const USAGE = 'Usage: node scripts/github/project-stage.mjs --issue NUMBER --status "NAME" [--dry-run]';
export const FORBIDDEN_STATUS = "Done";

export function parseArgs(argv) {
  const options = { issue: null, status: null, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--issue") {
      i += 1;
      options.issue = argv[i] ?? null;
    } else if (arg.startsWith("--issue=")) options.issue = arg.slice("--issue=".length);
    else if (arg === "--status") {
      i += 1;
      options.status = argv[i] ?? null;
    } else if (arg.startsWith("--status=")) options.status = arg.slice("--status=".length);
    else throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
  }
  if (options.help) return options;
  if (options.issue === null) throw new Error(`Missing --issue\n${USAGE}`);
  if (!/^[1-9][0-9]*$/.test(options.issue)) throw new Error(`--issue must be a whole number, got: ${options.issue}\n${USAGE}`);
  options.issue = Number(options.issue);
  if (options.status === null || options.status.trim() === "") throw new Error(`Missing --status\n${USAGE}`);
  return options;
}

/** The option of the file for a status name, or an error text. Done and unknown names are refused. */
export function checkStatus(file, status) {
  const names = file.statusOptions.map((option) => option.name);
  if (status === FORBIDDEN_STATUS) {
    return { error: `Refused: do not set ${FORBIDDEN_STATUS} by hand. An issue moves to ${FORBIDDEN_STATUS} when it is closed, after its loop is closed. The Auto-close issue workflow would close it.` };
  }
  if (!names.includes(status)) return { error: `Refused: "${status}" is not a Status in project.json. Choose one of: ${names.filter((name) => name !== FORBIDDEN_STATUS).join(", ")}` };
  return { error: null };
}

const ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { id state projectItems(first: 50) { nodes { id project { id } } } }
  }
}`;
const ADD_MUTATION = `mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`;
const SET_MUTATION = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
}`;

/** Moves the issue. Returns { added, itemId } (itemId is null in a dry run that would add the issue). */
export function runStage({ issue, status, dryRun, gh, file, log = console.log }) {
  const check = checkStatus(file, status);
  if (check.error) throw new Error(check.error);
  const reader = dryRun ? readOnly(gh) : gh;
  const { project } = readProject(reader, file.owner, file.number);
  if (!project) throw new Error(`The project ${file.owner} #${file.number} does not exist. Run scripts/github/sync-repo.mjs first.`);
  if (!project.status) throw new Error(`The project has no ${STATUS_FIELD} field`);
  const option = project.status.options.find((candidate) => candidate.name === status);
  if (!option) throw new Error(`The project has no Status named "${status}". Run scripts/github/sync-repo.mjs first.`);

  const [owner, name] = file.repo.split("/");
  const found = gql(reader, ISSUE_QUERY, { owner, name, number: issue })?.repository?.issue;
  if (!found) throw new Error(`Issue #${issue} not found in ${file.repo}`);
  const card = found.projectItems.nodes.find((item) => item.project.id === project.id);
  log(`Issue #${issue} (${found.state.toLowerCase()}) in ${file.repo}`);
  log(dryRun ? "Mode: dry run, nothing is written" : "Mode: write");
  if (dryRun) {
    log(card ? `Card exists: ${card.id}` : `Would add issue #${issue} to the project`);
    log(`Would set Status to "${status}"`);
    return { added: !card, itemId: card?.id ?? null };
  }
  let itemId = card?.id;
  if (!card) {
    itemId = gql(gh, ADD_MUTATION, { project: project.id, content: found.id })?.addProjectV2ItemById?.item?.id;
    if (!itemId) throw new Error(`GitHub did not add issue #${issue} to the project`);
    log(`done: added issue #${issue} to the project`);
  }
  gql(gh, SET_MUTATION, { project: project.id, item: itemId, field: project.status.id, option: option.id });
  log(`done: Status of issue #${issue} is "${status}"`);
  return { added: !card, itemId };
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
    runStage({ issue: options.issue, status: options.status, dryRun: options.dryRun, gh: makeGh(), file: readProjectFile() });
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) process.exit(main(process.argv.slice(2)));
