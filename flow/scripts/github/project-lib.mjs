// Shared code of the GitHub Project board: sync-repo.mjs makes the board match .github/project.json,
// project-stage.mjs moves one issue on it, next-ready.mjs reads the queue and board-apply.mjs applies a reviewed change list.
// They call GitHub through the same gh runner (see makeGh in sync-repo.mjs).
// A GraphQL call is a request { method: "POST", path: "graphql", body: { query, variables } }.
// project.json holds the Status options and, under "fields", the other single select fields (Priority, Size, Track, ).

import { readFileSync } from "node:fs";
import path from "node:path";
import { projectRoot } from "./project-root.mjs";

// The .github folder of the project, not of the place of this script (project-root.mjs)
export const GITHUB_DIR = path.join(projectRoot(), ".github");
export const STATUS_FIELD = "Status";
// The values of the GraphQL enum ProjectV2SingleSelectFieldOptionColor
export const PROJECT_COLORS = ["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"];
// The fields that every GitHub Project has. A field of project.json must not take one of these names.
export const BUILT_IN_FIELDS = ["Title", "Assignees", "Status", "Labels", "Linked pull requests", "Milestone", "Repository", "Reviewers", "Parent issue", "Sub-issues progress", "Created", "Updated", "Closed", "Type", "Tracks", "Tracked by"];

/** The problems of project.json (empty: all good). */
export function checkProject(project) {
  if (!project || typeof project !== "object" || Array.isArray(project)) return ["project.json must be an object"];
  const problems = [];
  const text = (key) => {
    if (typeof project[key] !== "string" || project[key].trim() === "") problems.push(`project.json: ${key} must be a text`);
  };
  text("owner");
  text("title");
  text("repo");
  if (typeof project.description !== "string") problems.push("project.json: description must be a text");
  if (typeof project.readme !== "string") problems.push("project.json: readme must be a text");
  if (!Number.isInteger(project.number) || project.number < 1) problems.push("project.json: number must be a whole number, 1 or more");
  if (typeof project.repo === "string" && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(project.repo)) problems.push("project.json: repo must look like OWNER/NAME");
  if (!Array.isArray(project.statusOptions) || project.statusOptions.length === 0) {
    problems.push("project.json: statusOptions must be a list with at least one option");
    return problems;
  }
  checkOptions(project.statusOptions, "project.json: statusOptions", problems);
  // A field has a name, a description and its options. GitHub keeps no description for a field: it is for the reader of the file.
  if (project.fields !== undefined) {
    if (!Array.isArray(project.fields)) {
      problems.push("project.json: fields must be a list");
      return problems;
    }
    const names = new Set();
    project.fields.forEach((field, index) => {
      const where = `project.json: fields[${index}]${field && typeof field.name === "string" ? ` (${field.name})` : ""}`;
      if (!field || typeof field !== "object") return problems.push(`${where} must be an object`);
      if (typeof field.name !== "string" || field.name.trim() === "" || field.name !== field.name.trim()) problems.push(`${where}: name must be a text without spaces at the ends`);
      else if (BUILT_IN_FIELDS.some((name) => name.toLowerCase() === field.name.toLowerCase())) problems.push(`${where}: name is a field that every project has`);
      else if (names.has(field.name.toLowerCase())) problems.push(`${where}: name is listed twice`);
      else names.add(field.name.toLowerCase());
      if (typeof field.description !== "string") problems.push(`${where}: description must be a text`);
      if (!Array.isArray(field.options) || field.options.length === 0) problems.push(`${where}: options must be a list with at least one option`);
      else checkOptions(field.options, `${where}: options`, problems);
    });
  }
  return problems;
}

/** Adds the problems of one list of single select options to `problems`. */
function checkOptions(options, label, problems) {
  const seen = new Set();
  options.forEach((option, index) => {
    const where = `${label}[${index}]${option && typeof option.name === "string" ? ` (${option.name})` : ""}`;
    if (!option || typeof option !== "object") return problems.push(`${where} must be an object`);
    if (typeof option.name !== "string" || option.name.trim() === "" || option.name !== option.name.trim()) problems.push(`${where}: name must be a text without spaces at the ends`);
    else if (seen.has(option.name)) problems.push(`${where}: name is listed twice`);
    else seen.add(option.name);
    if (!PROJECT_COLORS.includes(option.color)) problems.push(`${where}: color must be one of ${PROJECT_COLORS.join(", ")}`);
    if (typeof option.description !== "string") problems.push(`${where}: description must be a text`);
  });
}

/** The single select fields of the file: Status first, then the fields of "fields". */
export function selectFields(file) {
  return [{ name: STATUS_FIELD, options: file.statusOptions }, ...(file.fields ?? []).map((field) => ({ name: field.name, options: field.options }))];
}

/** Reads and checks .github/project.json. Throws with every problem named when it is wrong. */
export function readProjectFile(dir = GITHUB_DIR) {
  let project;
  try {
    project = JSON.parse(readFileSync(path.join(dir, "project.json"), "utf8"));
  } catch (error) {
    throw new Error(`Cannot read project.json: ${error.message}`);
  }
  const problems = checkProject(project);
  if (problems.length > 0) throw new Error(`The files are not valid:\n- ${problems.join("\n- ")}`);
  return project;
}

/** A GraphQL query or mutation through the gh runner. Returns the data. */
export function gql(gh, query, variables = {}) {
  const answer = gh({ method: "POST", path: "graphql", body: { query, variables } });
  if (answer && Array.isArray(answer.errors) && answer.errors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${answer.errors.map((error) => error.message).join("; ")}`);
  }
  return answer?.data ?? null;
}

/** A gh that refuses everything but a read: a GET, or a GraphQL query (never a mutation). Used by every dry run. */
export function readOnly(gh) {
  return (request) => {
    const isQuery = request.path === "graphql" && !/\bmutation\b/i.test(request.body?.query ?? "");
    if ((request.method ?? "GET") !== "GET" && !isQuery) throw new Error("A dry run must not write");
    return gh(request);
  };
}

const PROJECT_QUERY = `query($owner: String!, $number: Int!, $statusName: String!) {
  user(login: $owner) {
    id
    projectV2(number: $number) {
      id number title shortDescription readme
      repositories(first: 100) { nodes { nameWithOwner } }
      field(name: $statusName) { __typename ... on ProjectV2SingleSelectField { id options { id name color description } } }
      fields(first: 50) { nodes { __typename ... on ProjectV2FieldCommon { id name dataType } ... on ProjectV2SingleSelectField { options { id name color description } } } }
    }
  }
}`;

const USAGE_QUERY = `query($project: ID!, $after: String, $field: String!) {
  node(id: $project) {
    ... on ProjectV2 {
      items(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } }
      }
    }
  }
}`;

/** The project as GitHub has it: { ownerId, project } with project null when it does not exist. */
export function readProject(gh, owner, number) {
  const data = gql(gh, PROJECT_QUERY, { owner, number, statusName: STATUS_FIELD });
  if (!data?.user) throw new Error(`GitHub has no user ${owner}`);
  const project = data.user.projectV2;
  if (!project) return { ownerId: data.user.id, project: null };
  const field = project.field;
  const status = field && field.__typename === "ProjectV2SingleSelectField" ? { id: field.id, options: field.options ?? [] } : null;
  // Every field by name: { id, dataType, options } (options only for a single select field)
  const fields = new Map();
  for (const node of project.fields?.nodes ?? []) {
    if (node?.name) fields.set(node.name, { id: node.id, dataType: node.dataType, options: node.options ?? [] });
  }
  return {
    ownerId: data.user.id,
    project: {
      id: project.id,
      number: project.number,
      title: project.title,
      description: project.shortDescription ?? "",
      readme: project.readme ?? "",
      repos: (project.repositories?.nodes ?? []).map((repo) => repo.nameWithOwner),
      status,
      fields,
    },
  };
}

/** How many items use each option of a single select field (Status by default): a Map of option id to count. Reads every page. */
export function readOptionUsage(gh, projectId, fieldName = STATUS_FIELD) {
  const used = new Map();
  let after = null;
  for (;;) {
    const data = gql(gh, USAGE_QUERY, { project: projectId, after, field: fieldName });
    const items = data?.node?.items;
    if (!items) throw new Error("GitHub gave an unexpected answer for the project items");
    for (const item of items.nodes) {
      const id = item?.fieldValueByName?.optionId;
      if (id) used.set(id, (used.get(id) ?? 0) + 1);
    }
    if (!items.pageInfo.hasNextPage) return used;
    after = items.pageInfo.endCursor;
  }
}

/** Reads the project and, when the file would remove an option of a field, how many items use it. */
export function readProjectState(gh, file) {
  const state = readProject(gh, file.owner, file.number);
  state.used = new Map();
  // fieldUsed: field name to a Map of option id to count, for the fields of "fields" that would lose an option
  state.fieldUsed = new Map();
  const status = state.project?.status;
  if (status && status.options.some((option) => !file.statusOptions.some((wanted) => wanted.name === option.name))) {
    state.used = readOptionUsage(gh, state.project.id);
  }
  for (const wanted of file.fields ?? []) {
    const current = state.project?.fields?.get(wanted.name);
    if (current?.dataType === "SINGLE_SELECT" && current.options.some((option) => !wanted.options.some((keep) => keep.name === option.name))) {
      state.fieldUsed.set(wanted.name, readOptionUsage(gh, state.project.id, wanted.name));
    }
  }
  return state;
}

const sameOption = (current, wanted) => current.name === wanted.name && current.color === wanted.color && (current.description ?? "") === wanted.description;

/** The Status options the file wants, with the id kept for each option that already exists (same name). */
export function desiredOptions(file, current) {
  return keepIds(file.statusOptions, current);
}

/** The wanted options, with the id kept for each option that already exists (same name), so that no item loses its value. */
function keepIds(wantedOptions, current) {
  const byName = new Map(current.map((option) => [option.name, option]));
  return wantedOptions.map((wanted) => {
    const have = byName.get(wanted.name);
    return have ? { id: have.id, name: wanted.name, color: wanted.color, description: wanted.description } : { name: wanted.name, color: wanted.color, description: wanted.description };
  });
}

/**
 * The plan of one field of "fields": create it, update its options, or nothing.
 * Returns { action, error }. An error means that nothing may be written.
 */
function planField(wanted, current, used) {
  if (!current) return { action: { kind: "project", op: "field-create", name: wanted.name, options: wanted.options.map((option) => ({ name: option.name, color: option.color, description: option.description })) }, error: null };
  if (current.dataType !== "SINGLE_SELECT") return { action: null, error: `The project has a field named ${wanted.name} that is not a single select field. Rename or delete it in GitHub first.` };
  const removed = current.options.filter((option) => !wanted.options.some((keep) => keep.name === option.name));
  const inUse = removed.filter((option) => (used?.get(option.id) ?? 0) > 0);
  if (inUse.length > 0) {
    const list = inUse.map((option) => `${option.name} (${used.get(option.id)} item(s))`).join(", ");
    return { action: null, error: `project.json would remove a ${wanted.name} option that items still use: ${list}. Move those items first. Nothing was written.` };
  }
  const same = current.options.length === wanted.options.length && current.options.every((option, index) => sameOption(option, wanted.options[index]));
  if (same) return { action: null, error: null };
  return {
    action: {
      kind: "project",
      op: "field-options",
      name: wanted.name,
      fieldId: current.id,
      options: keepIds(wanted.options, current.options),
      added: wanted.options.filter((keep) => !current.options.some((option) => option.name === keep.name)).map((keep) => keep.name),
      removed: removed.map((option) => option.name),
    },
    error: null,
  };
}

/**
 * What to do so that the project matches the file. `state` is what readProjectState gives.
 * Returns { actions, error, unchanged }. When `error` is set, nothing may be written.
 */
export function planProject(file, state) {
  const project = state.project;
  if (!project) return { actions: [{ kind: "project", op: "create", title: file.title }], error: null, unchanged: false };
  const actions = [];
  if (!project.repos.some((repo) => repo.toLowerCase() === file.repo.toLowerCase())) actions.push({ kind: "project", op: "link", repo: file.repo });
  const fields = {};
  if (project.title !== file.title) fields.title = file.title;
  if (project.description !== file.description) fields.shortDescription = file.description;
  if (project.readme !== file.readme) fields.readme = file.readme;
  if (Object.keys(fields).length > 0) actions.push({ kind: "project", op: "update", fields });

  if (!project.status) return { actions, error: `The project has no single select field named ${STATUS_FIELD}`, unchanged: false };
  const current = project.status.options;
  const removed = current.filter((option) => !file.statusOptions.some((wanted) => wanted.name === option.name));
  const inUse = removed.filter((option) => (state.used?.get(option.id) ?? 0) > 0);
  if (inUse.length > 0) {
    const list = inUse.map((option) => `${option.name} (${state.used.get(option.id)} item(s))`).join(", ");
    return { actions, error: `project.json would remove a Status option that items still use: ${list}. Move those items first. Nothing was written.`, unchanged: false };
  }
  const sameList = current.length === file.statusOptions.length && current.every((option, index) => sameOption(option, file.statusOptions[index]));
  if (!sameList) {
    actions.push({
      kind: "project",
      op: "options",
      fieldId: project.status.id,
      options: desiredOptions(file, current),
      added: file.statusOptions.filter((wanted) => !current.some((option) => option.name === wanted.name)).map((wanted) => wanted.name),
      removed: removed.map((option) => option.name),
    });
  }
  for (const wanted of file.fields ?? []) {
    const { action, error } = planField(wanted, project.fields?.get(wanted.name), state.fieldUsed?.get(wanted.name));
    if (error) return { actions, error, unchanged: false };
    if (action) actions.push(action);
  }
  return { actions, error: null, unchanged: actions.length === 0 };
}

export function describeProjectAction(action) {
  if (action.op === "create") return `create project    ${action.title}`;
  if (action.op === "link") return `link project      to ${action.repo}`;
  if (action.op === "update") return `update project    (${Object.keys(action.fields).join(", ")})`;
  if (action.op === "field-create") return `create field      ${action.name} (${action.options.map((option) => option.name).join(", ")})`;
  const parts = [`${action.options.length} options in order`];
  if (action.added.length > 0) parts.push(`add ${action.added.join(", ")}`);
  if (action.removed.length > 0) parts.push(`remove ${action.removed.join(", ")}`);
  return `update ${action.op === "field-options" ? action.name : "Status"}    (${parts.join("; ")})`;
}

/** The project part of the plan as lines of text. */
export function formatProjectPlan(plan, file) {
  const lines = [`Project: ${file.owner} #${file.number} ${file.title}`];
  if (plan.error) lines.push(`  ERROR: ${plan.error}`);
  for (const action of plan.actions) lines.push(`  ${describeProjectAction(action)}`);
  if (plan.actions[0]?.op === "create") lines.push("  then: link the repo, set the description and the readme, set the Status options, create the fields");
  if (plan.unchanged) lines.push("  Nothing to do: the project already matches the file.");
  return lines;
}

const MUTATIONS = {
  create: `mutation($owner: ID!, $title: String!) { createProjectV2(input: { ownerId: $owner, title: $title }) { projectV2 { id number } } }`,
  link: `mutation($project: ID!, $repo: ID!) {
    linkProjectV2ToRepository(input: { projectId: $project, repositoryId: $repo }) { repository { id } }
  }`,
  repoId: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }`,
  update: `mutation($input: UpdateProjectV2Input!) { updateProjectV2(input: $input) { projectV2 { id } } }`,
  options: `mutation($input: UpdateProjectV2FieldInput!) {
    updateProjectV2Field(input: $input) { projectV2Field { ... on ProjectV2SingleSelectField { id } } }
  }`,
  fieldCreate: `mutation($input: CreateProjectV2FieldInput!) {
    createProjectV2Field(input: $input) { projectV2Field { ... on ProjectV2SingleSelectField { id } } }
  }`,
};

/** Runs one project action on an existing project. */
function applyAction(gh, projectId, action) {
  if (action.op === "link") {
    const [owner, name] = action.repo.split("/");
    const repo = gql(gh, MUTATIONS.repoId, { owner, name })?.repository;
    if (!repo) throw new Error(`GitHub has no repo ${action.repo}`);
    gql(gh, MUTATIONS.link, { project: projectId, repo: repo.id });
  } else if (action.op === "update") {
    gql(gh, MUTATIONS.update, { input: { projectId, ...action.fields } });
  } else if (action.op === "field-create") {
    gql(gh, MUTATIONS.fieldCreate, { input: { projectId, dataType: "SINGLE_SELECT", name: action.name, singleSelectOptions: action.options } });
  } else {
    gql(gh, MUTATIONS.options, { input: { fieldId: action.fieldId, singleSelectOptions: action.options } });
  }
}

/**
 * Writes the project plan. A missing project is created first, then read again and planned again,
 * so that the new ids are used. Returns the number of writes.
 */
export function applyProjectPlan({ gh, file, state, plan, log = console.log, pause = () => {} }) {
  let writes = 0;
  const step = (action, run) => {
    if (writes > 0) pause();
    run();
    writes += 1;
    log(`done: ${describeProjectAction(action)}`);
  };
  let actions = plan.actions;
  let projectId = state.project?.id;
  if (actions[0]?.op === "create") {
    const create = actions[0];
    let createdNumber = file.number;
    step(create, () => {
      const created = gql(gh, MUTATIONS.create, { owner: state.ownerId, title: create.title })?.createProjectV2?.projectV2;
      if (!created) throw new Error("GitHub did not create the project");
      if (created.number !== file.number) log(`Warning: GitHub numbered the new project ${created.number}, but project.json says ${file.number}. Fix the number in project.json.`);
      projectId = created.id;
      createdNumber = created.number;
    });
    const fresh = readProjectState(gh, { ...file, number: createdNumber });
    if (!fresh.project) throw new Error("The new project cannot be read");
    actions = planProject(file, fresh).actions;
  }
  for (const action of actions) step(action, () => applyAction(gh, projectId, action));
  return writes;
}
