// Shared code of the flow gates: the pre-work check and Ork Scrum. Reads GitHub through `gh api` and never writes, except
// the one POST that Ork Scrum makes with --record. A test needs no gh: every function takes the runner as a parameter.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { projectRoot } from "./project-root.mjs";

/** The repository of the project: ORKUS_REPO when set, else the field repo of its .github/project.json. No file of the flow holds it. */
export function projectRepo(env = process.env, root = projectRoot()) {
  if (env.ORKUS_REPO) return env.ORKUS_REPO;
  try {
    const repo = JSON.parse(readFileSync(path.join(root, ".github/project.json"), "utf8")).repo;
    if (typeof repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return repo;
  } catch {
    // no project.json, or one that does not parse: the placeholder below makes gh fail with a clear repository name
  }
  return "OWNER/REPO";
}
export const REPO = projectRepo();
export const EPIC_LABEL = "type:epic";
const GH_TIMEOUT_MS = 60_000;
export const PAGE = 100;
/** A list is read page by page up to this many pages (3000 entries). A longer list is an error, never a cut list. */
export const MAX_PAGES = 30;

/** Raised when gh fails or its answer is not the shape of GitHub: exit 2, never a pass. */
export class ReadError extends Error {}

/**
 * True when the project has a second reviewer: the field secondReviewer of its .github/project.json. The second reviewer is optional, so a missing file
 * or a missing field means no. A file that cannot be read, or a value that is not true or false, is an error and never a silent no: a typing mistake must
 * not drop a required line.
 */
export function hasSecondReviewer(root = projectRoot()) {
  let text;
  try {
    text = readFileSync(path.join(root, ".github/project.json"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw new ReadError(`cannot read .github/project.json: ${firstLine(error?.message)}`);
  }
  const value = parseJson(text, ".github/project.json")?.secondReviewer;
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new ReadError("the field secondReviewer of .github/project.json must be true or false");
  return value;
}

/**
 * The default gh runner: `env -u NODE_OPTIONS gh api <endpoint>`, a GET unless `post` is given (a JSON object sent on stdin). It returns
 * { status, stdout, stderr } and never throws, so that a test needs no gh and a missing parent (HTTP 404) can be told from a failure.
 */
export function ghRunner(exec = spawnSync) {
  return (endpoint, post) => {
    const args = ["-u", "NODE_OPTIONS", "gh", "api", endpoint];
    if (post !== undefined) args.push("--method", "POST", "--input", "-");
    const result = exec("env", args, { encoding: "utf8", timeout: GH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, input: post === undefined ? undefined : JSON.stringify(post), stdio: [post === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    if (result.error) return { status: null, stdout: "", stderr: String(result.error.message ?? result.error) };
    return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  };
}

export const firstLine = (text) => String(text ?? "").split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "";

export function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ReadError(`the answer for ${what} is not JSON`);
  }
}

export function readObject(run, endpoint, what) {
  const answer = run(endpoint);
  if (answer.status !== 0) throw new ReadError(`gh could not read ${what}: ${firstLine(answer.stderr) || `exit ${answer.status}`}`);
  const data = parseJson(answer.stdout, what);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ReadError(`the answer for ${what} is not an object`);
  return data;
}

/** A whole list, page by page (per_page 100). A page with fewer than 100 entries ends it. */
export function readList(run, endpoint, what) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = run(`${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`);
    if (answer.status !== 0) throw new ReadError(`gh could not read ${what}: ${firstLine(answer.stderr) || `exit ${answer.status}`}`);
    const data = parseJson(answer.stdout, what);
    if (!Array.isArray(data)) throw new ReadError(`the answer for ${what} is not a list`);
    all.push(...data);
    if (data.length < PAGE) return all;
  }
  throw new ReadError(`${what} has more than ${MAX_PAGES * PAGE} entries, which this check does not read in full`);
}

/** The parent of an issue: an object, or null when the issue has none (HTTP 404 "No parent issue found"). */
export function readParent(run, number) {
  const answer = run(`repos/${REPO}/issues/${number}/parent`);
  if (answer.status !== 0) {
    const text = `${answer.stderr}\n${answer.stdout}`;
    if (/No parent issue found/i.test(text) || (/HTTP 404/.test(text) && /parent/i.test(text))) return null;
    throw new ReadError(`gh could not read the parent of #${number}: ${firstLine(answer.stderr) || `exit ${answer.status}`}`);
  }
  const parent = parseJson(answer.stdout, `the parent of #${number}`);
  if (!parent || !Number.isInteger(parent.number) || typeof parent.state !== "string" || !Array.isArray(parent.labels) || !parent.labels.every((l) => l && typeof l.name === "string")) {
    throw new ReadError(`the answer for the parent of #${number} has no number, state or labels`);
  }
  if (parent.milestone === undefined || (parent.milestone !== null && !(typeof parent.milestone === "object" && typeof parent.milestone.title === "string"))) {
    throw new ReadError(`the answer for the parent of #${number} has a milestone that cannot be read`);
  }
  return parent;
}

/** An issue of the REST API, checked for the fields that the gates read. */
export function readIssue(run, number) {
  const what = `issue #${number}`;
  const issue = readObject(run, `repos/${REPO}/issues/${number}`, what);
  if (issue.number !== number) throw new ReadError(`the answer for ${what} is for another issue`);
  if (typeof issue.state !== "string") throw new ReadError(`the answer for ${what} has no state`);
  if (issue.milestone === undefined || (issue.milestone !== null && !(typeof issue.milestone === "object" && typeof issue.milestone.title === "string"))) {
    throw new ReadError(`the answer for ${what} has a milestone that cannot be read`);
  }
  return issue;
}

export const milestoneTitle = (issue) => (issue.milestone ? issue.milestone.title : null);

/**
 * The marker lines of the flow, exact format, at the start of a line: "Moved #N: <reason>", "Carried over #N: <reason>" and
 * "No code: <reason>". A sentence that holds the words in another place, or a negative sentence, is no marker.
 */
export function markerLine(kind, number) {
  const word = kind === "moved" ? "Moved" : kind === "carried" ? "Carried over" : null;
  if (word === null) return /^No code: \S.*$/m;
  return new RegExp(`^${word} #${number}: \\S.*$`, "m");
}

/** True when one of the texts (comment bodies) holds the marker line. */
export function hasMarker(texts, kind, number) {
  const pattern = markerLine(kind, number);
  return texts.some((text) => typeof text === "string" && pattern.test(text));
}

/** The comments of an issue, as a list of bodies. */
export function readCommentBodies(run, number) {
  return readList(run, `repos/${REPO}/issues/${number}/comments`, `the comments of #${number}`).map((c) => {
    if (!c || typeof c.body !== "string") throw new ReadError(`a comment of #${number} cannot be read`);
    return c.body;
  });
}

/** The comments of an issue or a PR, as { body, createdAt, updatedAt, association } in the order of GitHub (oldest first). */
export function readComments(run, number) {
  return readList(run, `repos/${REPO}/issues/${number}/comments`, `the comments of #${number}`).map((c, index) => {
    if (!c || typeof c.body !== "string") throw new ReadError(`a comment of #${number} cannot be read`);
    return { body: c.body, createdAt: typeof c.created_at === "string" ? c.created_at : null, updatedAt: typeof c.updated_at === "string" ? c.updated_at : null, association: typeof c.author_association === "string" ? c.author_association : null, index };
  });
}
