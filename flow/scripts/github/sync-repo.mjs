#!/usr/bin/env node
// Makes a GitHub repo match .github/labels.json and .github/milestones.json, and its GitHub Project match .github/project.json.
//
// Usage: node scripts/github/sync-repo.mjs --repo OWNER/REPO [--dry-run]
//
// What it does:
//   - creates the labels that are missing, and fixes the color, the description and the letter case of the others
//   - deletes the labels listed under "delete" in labels.json
//   - never deletes a label that is not listed (the GitHub default label "accessibility" stays, for example)
//   - creates the milestones that are missing, and fixes their title case and description
//   - never changes the state or the due date of a milestone: closing one, or setting a date, stays in GitHub
//   - the project (a user project, see project.json): creates it when missing, links the repo, fixes title, description and readme,
//     and makes the Status options match the file in order. It keeps the id of each option that has the same name.
//   - the single select fields under "fields" of project.json (Priority, Size, Track): creates a field that is missing, and makes
//     the options of each field match the file in order, with the same id rule. Views and the built-in workflows stay in the web UI.
//   - stops with an error, and writes nothing at all, when project.json would remove a Status or field option that an item still uses,
//     or when a field of the file exists in GitHub with another type
//
// It is safe to run again: when the repo already matches, a run does nothing.
// --dry-run reads from GitHub, prints the plan and writes nothing.
// It calls the gh CLI, so it uses the login of gh. It never prints a token.
//
// Exit 0 when done, 1 when a file or a call is wrong, 2 for a usage error.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { projectRoot } from "./project-root.mjs";
import { applyProjectPlan, formatProjectPlan, planProject, readOnly, readProjectFile, readProjectState } from "./project-lib.mjs";

export const USAGE = "Usage: node scripts/github/sync-repo.mjs --repo OWNER/NAME [--dry-run]";
export const GITHUB_DIR = path.join(projectRoot(), ".github");

// GitHub asks for at least one second between two writes. A run of about 45 writes then takes under a minute.
const WRITE_PAUSE_MS = 1000;
// GitHub limits: a label name has 50 characters, a label description 100, a milestone title 255
const MAX_LABEL_NAME = 50;
const MAX_LABEL_DESCRIPTION = 100;
const MAX_MILESTONE_TITLE = 255;

export function parseArgs(argv) {
  const options = { repo: null, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--repo") {
      i += 1;
      options.repo = argv[i] ?? null;
    } else if (arg.startsWith("--repo=")) options.repo = arg.slice("--repo=".length);
    else throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
  }
  if (options.help) return options;
  if (!options.repo) throw new Error(`Missing --repo\n${USAGE}`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repo)) {
    throw new Error(`--repo must look like OWNER/NAME, got: ${options.repo}\n${USAGE}`);
  }
  return options;
}

/** The problems of the label list and the delete list (empty: all good). */
export function checkLabels(labels, remove) {
  const problems = [];
  if (!Array.isArray(labels)) return ['labels.json: "labels" must be an array'];
  if (!Array.isArray(remove)) return ['labels.json: "delete" must be an array'];
  const seen = new Set();
  labels.forEach((label, index) => {
    const where = `labels.json: labels[${index}]${label && typeof label.name === "string" ? ` (${label.name})` : ""}`;
    if (!label || typeof label !== "object") return problems.push(`${where} must be an object`);
    if (typeof label.name !== "string" || label.name.trim() === "" || label.name !== label.name.trim()) problems.push(`${where}: name must be a text without spaces at the ends`);
    else if (label.name.length > MAX_LABEL_NAME) problems.push(`${where}: name is longer than ${MAX_LABEL_NAME} characters`);
    if (typeof label.color !== "string" || !/^[0-9a-fA-F]{6}$/.test(label.color)) problems.push(`${where}: color must be 6 hex characters, without #`);
    if (typeof label.description !== "string" || label.description.trim() === "") problems.push(`${where}: description must be a text`);
    else if (label.description.length > MAX_LABEL_DESCRIPTION) problems.push(`${where}: description is longer than ${MAX_LABEL_DESCRIPTION} characters`);
    if (typeof label.name === "string") {
      const key = label.name.toLowerCase();
      if (seen.has(key)) problems.push(`${where}: name is listed twice (GitHub ignores letter case)`);
      seen.add(key);
    }
  });
  const doomed = new Set();
  remove.forEach((name, index) => {
    if (typeof name !== "string" || name.trim() === "") return problems.push(`labels.json: delete[${index}] must be a text`);
    const key = name.toLowerCase();
    if (doomed.has(key)) problems.push(`labels.json: delete lists "${name}" twice`);
    doomed.add(key);
    if (seen.has(key)) problems.push(`labels.json: "${name}" is both a wanted label and in delete`);
  });
  return problems;
}

/** The problems of the milestone list (empty: all good). */
export function checkMilestones(milestones) {
  if (!Array.isArray(milestones)) return ['milestones.json: "milestones" must be an array'];
  const problems = [];
  const seen = new Set();
  milestones.forEach((milestone, index) => {
    const where = `milestones.json: milestones[${index}]${milestone && typeof milestone.title === "string" ? ` (${milestone.title})` : ""}`;
    if (!milestone || typeof milestone !== "object") return problems.push(`${where} must be an object`);
    if (typeof milestone.title !== "string" || milestone.title.trim() === "" || milestone.title !== milestone.title.trim()) problems.push(`${where}: title must be a text without spaces at the ends`);
    else if (milestone.title.length > MAX_MILESTONE_TITLE) problems.push(`${where}: title is longer than ${MAX_MILESTONE_TITLE} characters`);
    if (typeof milestone.description !== "string") problems.push(`${where}: description must be a text`);
    // branch: the integration branch of the milestone. The sync does not send it: next-ready.mjs reads it to check a base.
    if (milestone.branch !== undefined && (typeof milestone.branch !== "string" || !/^milestone\/[a-z0-9][a-z0-9.-]*$/.test(milestone.branch))) {
      problems.push(`${where}: branch must look like milestone/<slug>`);
    }
    for (const key of Object.keys(milestone)) {
      if (key !== "title" && key !== "description" && key !== "branch") problems.push(`${where}: "${key}" is not a field of this file (the state and the due date are set in GitHub)`);
    }
    if (typeof milestone.title === "string") {
      const key = milestone.title.toLowerCase();
      if (seen.has(key)) problems.push(`${where}: title is listed twice`);
      seen.add(key);
    }
  });
  return problems;
}

/** Reads and checks the three files. Throws with every problem named when one is wrong. */
export function readConfig(dir = GITHUB_DIR) {
  const read = (file) => {
    try {
      return JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    } catch (error) {
      throw new Error(`Cannot read ${file}: ${error.message}`);
    }
  };
  const labelsFile = read("labels.json");
  const milestonesFile = read("milestones.json");
  const config = { labels: labelsFile.labels, remove: labelsFile.delete ?? [], milestones: milestonesFile.milestones };
  const problems = [...checkLabels(config.labels, config.remove), ...checkMilestones(config.milestones)];
  if (problems.length > 0) throw new Error(`The files are not valid:\n- ${problems.join("\n- ")}`);
  config.project = readProjectFile(dir);
  return config;
}

/**
 * What to do so that GitHub matches the files. `existing` is { labels, milestones } as GitHub gives them.
 * The actions come in a safe order: creates and updates first, deletes of labels last.
 */
export function planSync(config, existing) {
  const have = new Map(existing.labels.map((label) => [label.name.toLowerCase(), label]));
  const haveMilestone = new Map(existing.milestones.map((milestone) => [milestone.title.toLowerCase(), milestone]));
  const writes = [];
  const deletes = [];
  const unchanged = { labels: [], milestones: [] };

  for (const label of config.labels) {
    const current = have.get(label.name.toLowerCase());
    if (!current) {
      writes.push({ kind: "label", op: "create", name: label.name, color: label.color, description: label.description });
      continue;
    }
    const fields = {};
    if (current.name !== label.name) fields.new_name = label.name;
    if (String(current.color).toLowerCase() !== label.color.toLowerCase()) fields.color = label.color;
    if ((current.description ?? "") !== label.description) fields.description = label.description;
    if (Object.keys(fields).length > 0) writes.push({ kind: "label", op: "update", name: current.name, fields });
    else unchanged.labels.push(label.name);
  }

  for (const milestone of config.milestones) {
    const current = haveMilestone.get(milestone.title.toLowerCase());
    if (!current) {
      writes.push({ kind: "milestone", op: "create", title: milestone.title, description: milestone.description });
      continue;
    }
    const fields = {};
    if (current.title !== milestone.title) fields.title = milestone.title;
    if ((current.description ?? "") !== milestone.description) fields.description = milestone.description;
    if (Object.keys(fields).length > 0) writes.push({ kind: "milestone", op: "update", number: current.number, title: current.title, fields });
    else unchanged.milestones.push(milestone.title);
  }

  const absent = [];
  for (const name of config.remove) {
    const current = have.get(name.toLowerCase());
    if (current) deletes.push({ kind: "label", op: "delete", name: current.name });
    else absent.push(name);
  }

  const wanted = new Set(config.labels.map((label) => label.name.toLowerCase()));
  const doomed = new Set(config.remove.map((name) => name.toLowerCase()));
  const leftAlone = existing.labels.map((label) => label.name).filter((name) => !wanted.has(name.toLowerCase()) && !doomed.has(name.toLowerCase()));

  return { actions: [...writes, ...deletes], unchanged, absent, leftAlone };
}

function describeAction(action) {
  if (action.kind === "label") {
    if (action.op === "create") return `create label      ${action.name}  (${action.color})  ${action.description}`;
    if (action.op === "update") return `update label      ${action.name}  (${Object.keys(action.fields).join(", ")})`;
    return `delete label      ${action.name}`;
  }
  if (action.op === "create") return `create milestone  ${action.title}`;
  return `update milestone  #${action.number} ${action.title}  (${Object.keys(action.fields).join(", ")})`;
}

const count = (actions, kind, op) => actions.filter((action) => action.kind === kind && action.op === op).length;

/** The plan as lines of text. */
export function formatPlan(plan, { repo, dryRun }) {
  const { actions, unchanged, absent, leftAlone } = plan;
  const lines = [`Repo: ${repo}`, dryRun ? "Mode: dry run, nothing is written" : "Mode: write", ""];
  if (actions.length === 0) lines.push("Nothing to do: the repo already matches the files.");
  for (const action of actions) lines.push(`  ${describeAction(action)}`);
  lines.push("");
  lines.push(`Unchanged: ${unchanged.labels.length} labels, ${unchanged.milestones.length} milestones`);
  if (absent.length > 0) lines.push(`Not on GitHub, nothing to delete: ${absent.join(", ")}`);
  lines.push(`Left alone (on GitHub, not in labels.json): ${leftAlone.length > 0 ? leftAlone.join(", ") : "none"}`);
  lines.push(
    `Plan: labels ${count(actions, "label", "create")} to create, ${count(actions, "label", "update")} to update, ${count(actions, "label", "delete")} to delete; ` +
      `milestones ${count(actions, "milestone", "create")} to create, ${count(actions, "milestone", "update")} to update`
  );
  return lines;
}

/** The gh call of one action. */
export function requestFor(repo, action) {
  if (action.kind === "label") {
    if (action.op === "create") return { method: "POST", path: `repos/${repo}/labels`, fields: { name: action.name, color: action.color, description: action.description } };
    if (action.op === "update") return { method: "PATCH", path: `repos/${repo}/labels/${encodeURIComponent(action.name)}`, fields: action.fields };
    return { method: "DELETE", path: `repos/${repo}/labels/${encodeURIComponent(action.name)}` };
  }
  if (action.op === "create") return { method: "POST", path: `repos/${repo}/milestones`, fields: { title: action.title, description: action.description } };
  return { method: "PATCH", path: `repos/${repo}/milestones/${action.number}`, fields: action.fields };
}

/**
 * A function that calls `gh api`. A request is { method, path, fields, body }. Fields go as text (-f). A body goes as JSON on stdin. It returns the parsed JSON,
 * or null for an empty answer. `exec` is a parameter so that a test needs no gh.
 * @returns {(request: { method?: string, path: string, fields?: Record<string, string>, body?: unknown }) => any}
 */
export function makeGh(exec = execFileSync) {
  return ({ method = "GET", path: apiPath, fields = {}, body = undefined }) => {
    const args = ["api", "-X", method, apiPath];
    for (const [key, value] of Object.entries(fields)) args.push("-f", `${key}=${value}`);
    // A body (a GraphQL call) goes as JSON on stdin
    if (body !== undefined) args.push("--input", "-");
    let output;
    try {
      const options = { encoding: "utf8", stdio: [body === undefined ? "ignore" : "pipe", "pipe", "pipe"] };
      if (body !== undefined) options.input = JSON.stringify(body);
      output = exec("gh", args, options);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error("The gh CLI is not installed, or it is not on the PATH");
      const detail = String(error.stderr ?? error.message ?? "").trim();
      throw new Error(`gh api ${method} ${apiPath} failed: ${detail}`);
    }
    const text = String(output ?? "").trim();
    return text === "" ? null : JSON.parse(text);
  };
}

function listAll(gh, base) {
  const rows = [];
  for (let page = 1; ; page += 1) {
    const batch = gh({ path: `${base}${base.includes("?") ? "&" : "?"}per_page=100&page=${page}` });
    if (!Array.isArray(batch)) throw new Error(`GitHub gave an unexpected answer for ${base}`);
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

const sleep = (ms) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Reads GitHub, prints the plan and, unless dryRun, writes it. Returns the plan and the number of writes. */
export function runSync({ repo, dryRun, gh, config, log = console.log, pauseMs = WRITE_PAUSE_MS }) {
  // A dry run gets a gh that refuses every call that is not a read. It cannot write by mistake.
  const read = readOnly(gh);
  const reader = dryRun ? read : gh;
  const existing = {
    labels: listAll(reader, `repos/${repo}/labels`),
    milestones: listAll(reader, `repos/${repo}/milestones?state=all`),
  };
  const plan = planSync(config, existing);
  // The project is read and checked before any write. An error here means that nothing is written, not even a label.
  const file = config.project ?? null;
  const projectState = file ? readProjectState(reader, file) : null;
  const projectPlan = file ? planProject(file, projectState) : null;
  for (const line of formatPlan(plan, { repo, dryRun })) log(line);
  if (file) for (const line of formatProjectPlan(projectPlan, file)) log(line);
  if (projectPlan?.error) throw new Error(projectPlan.error);
  if (dryRun) {
    log("Dry run only. Run the same command without --dry-run to write this plan.");
    return { plan, projectPlan, written: 0 };
  }
  let written = 0;
  for (const action of plan.actions) {
    if (written > 0) sleep(pauseMs);
    gh(requestFor(repo, action));
    written += 1;
    log(`done: ${describeAction(action)}`);
  }
  if (file && projectPlan.actions.length > 0) {
    if (written > 0) sleep(pauseMs);
    written += applyProjectPlan({ gh, file, state: projectState, plan: projectPlan, log, pause: () => sleep(pauseMs) });
  }
  log(`Done: ${written} write(s).`);
  return { plan, projectPlan, written };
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
    runSync({ repo: options.repo, dryRun: options.dryRun, gh: makeGh(), config: readConfig() });
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) process.exit(main(process.argv.slice(2)));
