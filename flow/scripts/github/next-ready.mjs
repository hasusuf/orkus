#!/usr/bin/env node
// Lists the next items to build from the GitHub Project board (.github/project.json), in order, with the build
// arguments of each.
//
// Usage: node scripts/github/next-ready.mjs [--track NAME] [--limit N] [--json]
//
// What it does:
//   - reads every open issue on the board whose Status is Ready
//   - leaves out an epic, a blocked item (an open "blocked by" issue or the label blocked, on the item or on its epic),
//     an item with an open decision (the label needs:owner), and a slice while another slice of its epic is In progress
//     or In review (slices run one after another: delivery flow, section 7)
//   - checks the Definition of Ready (delivery flow, section 6) and names what is missing; an item whose product context
//     (.claude/products/<product>.md) is still a stub is not ready, and the reason names the issue that writes it
//   - orders the ready items: Priority (P0 first), then the due date of the milestone (earliest first, none last), then
//     the dependency order (an item that unblocks more open issues first, then the order of the sub-issues of its epic),
//     then the issue number
//   - prints the args of the ork-build workflow for each item: slice, spec, testPlan, risk, base, branch, issue, and the product
//     when the Build section or the Track names one
// It reads the Build section of the issue body (the story form), or the lines of the older slice issues
// ("Spec: ... section ...", "**Test plan:**", "**Branch:**"). It checks the spec and the test plan at the base ref
// with git, without a fetch: run git fetch first for fresh refs.
// --track keeps only the items of one track. --limit keeps the first N ready items. --json prints the result as JSON.
// It only reads GitHub (every call goes through the read only guard). It calls the gh CLI, so it uses the login of gh.
// It never prints a token.
//
// Exit 0 when it ran (also when no item is ready), 1 when a file or a call is wrong, 2 for a usage error.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { projectRoot } from "./project-root.mjs";
import { GITHUB_DIR, gql, readOnly, readProjectFile } from "./project-lib.mjs";
import { makeGh } from "./sync-repo.mjs";

export const USAGE = "Usage: node scripts/github/next-ready.mjs [--track NAME] [--limit N] [--json]";
export const READY = "Ready";
export const ACTIVE = ["In progress", "In review"];
export const BUILD_KEYS = ["slice", "spec", "section", "testPlan", "cases", "acceptance", "risk", "base", "branch", "product"];
/** The products of Ork: the files .claude/products/<product>.md, and the arg product of the workflows. */
export const PRODUCTS = ["shop", "site", "billing"];
const ROOT = projectRoot();
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };
const NO_DATE = "9999-12-31";

export function parseArgs(argv) {
  const options = { track: null, limit: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--track" || arg === "--limit") {
      i += 1;
      if (argv[i] === undefined || argv[i].startsWith("--")) throw new Error(`Missing the value of ${arg}\n${USAGE}`);
      options[arg.slice(2)] = argv[i];
    } else if (arg.startsWith("--track=")) options.track = arg.slice("--track=".length);
    else if (arg.startsWith("--limit=")) options.limit = arg.slice("--limit=".length);
    else throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
  }
  if (options.track !== null && options.track.trim() === "") throw new Error(`--track needs a name\n${USAGE}`);
  if (options.limit !== null) {
    if (!/^[1-9][0-9]*$/.test(options.limit)) throw new Error(`--limit must be a whole number, 1 or more, got: ${options.limit}\n${USAGE}`);
    options.limit = Number(options.limit);
  }
  return options;
}

/**
 * The context file of each product of Ork, read from .claude/products/<product>.md: a Map of product to
 * { ready, writtenBy }. A file is ready when its Status line says "Status: ready.". writtenBy is the issue that writes a
 * stub ("#12", from "(#12) writes this file"), or null when no issue does yet.
 * @param {string} [dir]
 * @returns {Map<string, { ready: boolean, writtenBy: string | null }>}
 */
export function readProducts(dir = path.join(ROOT, ".claude/products")) {
  const products = new Map();
  for (const name of PRODUCTS) {
    let text = "";
    try {
      text = readFileSync(path.join(dir, `${name}.md`), "utf8");
    } catch {
      text = "";
    }
    products.set(name, { ready: /^Status: ready\./m.test(text), writtenBy: /(#\d+)\)? writes this file/.exec(text)?.[1] ?? null });
  }
  return products;
}

/** The integration branch of each milestone in milestones.json: a Map of title to branch. */
export function readMilestoneBranches(dir = GITHUB_DIR) {
  const file = JSON.parse(readFileSync(path.join(dir, "milestones.json"), "utf8"));
  return new Map((file.milestones ?? []).filter((milestone) => milestone.branch).map((milestone) => [milestone.title, milestone.branch]));
}

// ---------------------------------------------------------------------------------------------------------------
// The Build section of an issue body

const unquote = (text) => text.trim().replace(/^`(.*)`$/, "$1").replace(/^"(.*)"$/, "$1").replace(/\.$/, "").trim();
/** A value that is empty or still the placeholder of the form (in angle brackets) counts as missing. */
const isPlaceholder = (value) => !value || /^<.*>$/.test(value.trim()) || /^(tbd|n\/a|-)$/i.test(value.trim());
const KEY_NAMES = {
  slice: "slice",
  sliceid: "slice",
  spec: "spec",
  specpath: "spec",
  section: "section",
  specsection: "section",
  testplan: "testPlan",
  plan: "testPlan",
  cases: "cases",
  testcases: "cases",
  testplancases: "cases",
  acceptance: "acceptance",
  acceptancecriteria: "acceptance",
  risk: "risk",
  base: "base",
  branch: "branch",
  product: "product",
};

/** The lines of the section with the heading `name` (any level from 2 to 4), up to the next heading. Null when absent. */
function sectionLines(body, name) {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^#{2,4}\\s+${name}\\s*$`, "i").test(line.trim()));
  if (start < 0) return null;
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,4}\s/.test(line)) break;
    out.push(line);
  }
  return out;
}

/** The number of checkboxes under a heading "Done when", "Acceptance checks" or "Acceptance", or 0. */
export function checklistCount(body) {
  for (const name of ["Done when", "Acceptance checks", "Acceptance check", "Acceptance"]) {
    const lines = sectionLines(body, name);
    if (lines) {
      const count = lines.filter((line) => /^\s*[-*]\s+\[[ xX]\]\s+\S/.test(line)).length;
      if (count > 0) return count;
    }
  }
  return 0;
}

/**
 * Reads the build arguments of an issue: the Build section first, then the lines of the older slice issues.
 * Returns { values, source }: values has a key of BUILD_KEYS for each value found; source says "build" or "text" per key.
 * "<issue>" and "<this issue>" become the issue number. A slice of "none" is null.
 * @param {string | null | undefined} body
 * @param {number} number
 * @returns {{ values: Partial<Record<"slice" | "spec" | "section" | "testPlan" | "cases" | "acceptance" | "risk" | "base" | "branch" | "product", string | null>>, source: Record<string, string> }}
 */
export function parseBuild(body, number) {
  const text = body ?? "";
  /** @type {Record<string, string | null>} */
  const values = {};
  /** @type {Record<string, string>} */
  const source = {};
  const put = (key, value, from) => {
    if (value === undefined || value === null) return;
    const clean = unquote(String(value).replace(/<this issue>|<issue>/gi, String(number)));
    if (key === "slice" && /^none$/i.test(clean)) {
      values.slice = null;
      source.slice = from;
      return;
    }
    if (isPlaceholder(clean) || values[key] !== undefined) return;
    values[key] = clean;
    source[key] = from;
  };
  for (const line of sectionLines(text, "Build") ?? []) {
    if (/^\s*```/.test(line)) continue;
    const match = line.match(/^\s*(?:[-*]\s+)?\**([A-Za-z][A-Za-z ]*?)\**\s*:\s*(.*)$/);
    if (!match) continue;
    const key = KEY_NAMES[match[1].toLowerCase().replace(/\s+/g, "")];
    if (key) put(key, match[2], "build");
  }
  // The older slice issues (M2): one line each for the spec, the risk, the acceptance criteria, the test plan and the branch
  const spec = text.match(/Spec:\s*`([^`]+)`\s*,\s*section\s*"([^"]+)"/i);
  if (spec) {
    put("spec", spec[1], "text");
    put("section", spec[2], "text");
  }
  const risk = text.match(/\*\*Risk:\*\*\s*([A-Za-z]+)/);
  if (risk) put("risk", /^high$/i.test(risk[1]) ? "high" : "normal", "text");
  const acceptance = text.match(/\*\*Acceptance criteria:\*\*\s*([^\n]+)/);
  if (acceptance) put("acceptance", acceptance[1].replace(/\s*\(\d+\)\s*$/, ""), "text");
  const plan = text.match(/\*\*Test plan:\*\*\s*`([^`]+)`(?:\s*,\s*cases\s+([^\n(]+))?/i);
  if (plan) {
    put("testPlan", plan[1], "text");
    if (plan[2]) put("cases", plan[2], "text");
  }
  const branch = text.match(/\*\*Branch:\*\*\s*`([^`]+)`(?:[^\n`]*?from the head of\s*`([^`]+)`)?/i);
  if (branch) {
    put("branch", branch[1], "text");
    if (branch[2]) put("base", `origin/${branch[2].replace(/^origin\//, "")}`, "text");
  }
  return { values, source };
}

/** The slice id of a title such as "M2-S11: The real AcmePay adapter" or "W3-E3-S2: Design tokens", or null. */
export function sliceIdOf(title) {
  const match = String(title ?? "").match(/^((?:[A-Z]+\d+[a-z]?-)+S\d+[a-z]?)\s*:/);
  return match ? match[1] : null;
}

const isIssueRef = (value) => /^#\d+$/.test(String(value ?? "").trim());
const plainPath = (value) => /^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(value) && !value.includes("..") && !value.startsWith("/");
const normalize = (text) => String(text).toLowerCase().replace(/[`*_"]/g, "").replace(/\s+/g, " ").trim();

/** Finds the section in the spec text. Returns { found, heading } (heading: the heading that matched only by the slice id). */
export function findSection(specText, section, sliceId) {
  const headings = specText.split(/\r?\n/).filter((line) => /^#{1,6}\s/.test(line)).map((line) => line.replace(/^#{1,6}\s+/, "").trim());
  const wanted = normalize(section);
  if (headings.some((heading) => normalize(heading) === wanted) || normalize(specText).includes(wanted)) return { found: true, heading: null };
  if (sliceId) {
    const byId = headings.find((heading) => new RegExp(`^${sliceId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[.:\\s]`, "i").test(heading));
    if (byId) return { found: true, heading: byId };
  }
  return { found: false, heading: null };
}

/** The case id prefix of a cases text ("M2-S11-*" or "M2-S11-01 to M2-S11-09" give "M2-S11-"), or null. */
export function casePrefix(cases) {
  const match = String(cases ?? "").match(/\b([A-Z][A-Za-z0-9]*(?:-[A-Z][A-Za-z0-9]*)*-)(?:\*|\d+)/);
  return match ? match[1] : null;
}

/** How many different case ids with the prefix the text holds. */
export function countCases(text, prefix) {
  const pattern = new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d+`, "g");
  return new Set(text.match(pattern) ?? []).size;
}

// ---------------------------------------------------------------------------------------------------------------
// GitHub

const BOARD_QUERY = `query($owner: String!, $number: Int!, $after: String) {
  user(login: $owner) {
    projectV2(number: $number) {
      items(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isArchived
          fieldValues(first: 30) { nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } } }
          content {
            __typename
            ... on Issue {
              number title state body url
              labels(first: 40) { nodes { name } }
              milestone { title dueOn }
              parent { number title state labels(first: 40) { nodes { name } } blockedBy(first: 20) { nodes { number state } } }
              blockedBy(first: 20) { nodes { number state title } }
              blocking(first: 50) { nodes { number state } }
            }
          }
        }
      }
    }
  }
}`;

/** Every issue on the board, with its board fields: [{ status, fields: { name: value }, issue }]. Reads every page. */
export function readBoard(gh, file) {
  const items = [];
  let after = null;
  for (;;) {
    const data = gql(gh, BOARD_QUERY, { owner: file.owner, number: file.number, after });
    const page = data?.user?.projectV2?.items;
    if (!page) throw new Error(`The project ${file.owner} #${file.number} cannot be read`);
    for (const node of page.nodes) {
      if (!node || node.isArchived || node.content?.__typename !== "Issue") continue;
      const fields = {};
      for (const value of node.fieldValues?.nodes ?? []) if (value?.field?.name && value.name) fields[value.field.name] = value.name;
      const issue = node.content;
      const names = (list) => (list?.nodes ?? []).map((label) => label.name);
      items.push({
        status: fields.Status ?? null,
        fields,
        issue: {
          number: issue.number,
          title: issue.title,
          state: issue.state,
          body: issue.body ?? "",
          url: issue.url,
          labels: names(issue.labels),
          milestone: issue.milestone ? { title: issue.milestone.title, dueOn: issue.milestone.dueOn ?? null } : null,
          parent: issue.parent
            ? { number: issue.parent.number, title: issue.parent.title, state: issue.parent.state, labels: names(issue.parent.labels), blockedBy: (issue.parent.blockedBy?.nodes ?? []).filter((row) => row.state === "OPEN").map((row) => row.number) }
            : null,
          blockedBy: (issue.blockedBy?.nodes ?? []).filter((row) => row.state === "OPEN").map((row) => row.number),
          blocking: (issue.blocking?.nodes ?? []).filter((row) => row.state === "OPEN").map((row) => row.number),
        },
      });
    }
    if (!page.pageInfo.hasNextPage) return items;
    after = page.pageInfo.endCursor;
  }
}

/** The order of the sub-issues of each epic: a Map of epic number to the list of its sub-issue numbers. */
export function readEpicOrder(gh, repo, epics) {
  const order = new Map();
  const [owner, name] = repo.split("/");
  const list = [...new Set(epics)];
  for (let i = 0; i < list.length; i += 20) {
    const group = list.slice(i, i + 20);
    const parts = group.map((number) => `e${number}: issue(number: ${Number(number)}) { number subIssues(first: 100) { nodes { number } } }`).join(" ");
    const data = gql(gh, `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${parts} } }`, { owner, name });
    for (const number of group) order.set(number, (data?.repository?.[`e${number}`]?.subIssues?.nodes ?? []).map((node) => node.number));
  }
  return order;
}

/**
 * Reads files at a git ref without a fetch. Every answer is cached.
 * @param {string} [root]
 * @param {(file: string, args: string[], options: object) => string | Buffer} [exec]
 * @returns {Git}
 */
export function makeGit(root = ROOT, exec = execFileSync) {
  const cache = new Map();
  const run = (args) => {
    const key = args.join("\0");
    if (!cache.has(key)) {
      try {
        cache.set(key, { ok: true, out: String(exec("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 })) });
      } catch {
        cache.set(key, { ok: false, out: "" });
      }
    }
    return cache.get(key);
  };
  return {
    hasRef: (ref) => run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok,
    exists: (ref, file) => run(["cat-file", "-e", `${ref}:${file}`]).ok,
    show: (ref, file) => {
      const answer = run(["show", `${ref}:${file}`]);
      return answer.ok ? answer.out : null;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The Definition of Ready

/**
 * @typedef {{ hasRef: (ref: string) => boolean, exists: (ref: string, file: string) => boolean, show: (ref: string, file: string) => string | null }} Git
 */

/**
 * Checks one Ready item against the Definition of Ready. Returns { missing, notes, args, build }.
 * `milestones` is the Map of milestone title to branch; `git` reads the spec and the test plan at the base.
 * @param {any} item
 * @param {{ milestones?: Map<string, string>, git?: Git | null, products?: Map<string, { ready: boolean, writtenBy: string | null }> | null }} [options]
 */
export function checkReady(item, { milestones = new Map(), git = null, products = null } = {}) {
  const { issue, fields } = item;
  const missing = [];
  const notes = [];
  const labels = issue.labels;
  const types = labels.filter((label) => label.startsWith("type:"));
  if (types.length !== 1) missing.push(`one type: label (it has ${types.length})`);
  if (!labels.some((label) => label.startsWith("area:"))) missing.push("an area: label");
  const priorities = labels.filter((label) => label.startsWith("priority:"));
  if (priorities.length !== 1) missing.push(`one priority: label (it has ${priorities.length})`);
  if (!fields.Priority) missing.push("the Priority field");
  else if (priorities.length === 1 && priorities[0] !== `priority:${fields.Priority.toLowerCase()}`) missing.push(`the Priority field to match the label ${priorities[0]} (it says ${fields.Priority})`);
  if (!fields.Size) missing.push("the Size field");
  if (!fields.Track) missing.push("the Track field");
  if (!issue.milestone && fields.Track !== "Flow") missing.push("a milestone (only Flow work may have none)");
  if (!issue.parent) missing.push("an epic parent");
  else if (!issue.parent.labels.includes("type:epic")) missing.push(`an epic parent (#${issue.parent.number} has no type:epic label)`);
  else if (issue.parent.state !== "OPEN") missing.push(`an open epic parent (#${issue.parent.number} is closed)`);

  const build = parseBuild(issue.body, issue.number);
  const b = build.values;
  const sliceId = b.slice === null ? null : (b.slice ?? sliceIdOf(issue.title));
  if (!b.spec) missing.push("Build: spec");
  else if (!isIssueRef(b.spec) && !plainPath(b.spec)) missing.push(`Build: spec must be a repo path or #<issue>, not ${b.spec}`);
  if (b.spec && !isIssueRef(b.spec) && !b.section) missing.push("Build: section");
  if (!b.testPlan) missing.push("Build: testPlan");
  else if (!isIssueRef(b.testPlan) && !plainPath(b.testPlan)) missing.push(`Build: testPlan must be a repo path or #<issue>, not ${b.testPlan}`);
  if (!b.cases) missing.push("Build: cases");
  const checks = checklistCount(issue.body);
  if (!b.acceptance && checks === 0) missing.push("acceptance criteria (Build: acceptance, or a Done when list)");
  if (/^done when$/i.test(b.cases ?? "") || /^done when$/i.test(b.acceptance ?? "")) {
    if (checks === 0) missing.push("the Done when list that the Build section names");
  }

  const riskLabel = labels.includes("risk:high");
  let risk = riskLabel ? "high" : "normal";
  if (b.risk !== undefined) {
    if (b.risk !== "high" && b.risk !== "normal") missing.push(`Build: risk must be normal or high, not ${b.risk}`);
    else if (b.risk === "normal" && riskLabel) missing.push("Build: risk says normal, but the issue has the label risk:high");
    else if (b.risk === "high" && !riskLabel) missing.push("the label risk:high (the Build section says high)");
    else risk = b.risk;
  }

  // The product of Ork: a Build line "product:" wins, else the Track when it names a product (Shop, Site,
  // Billing). Other tracks name none, and ork-build then runs its default product, shop.
  let product = PRODUCTS.find((name) => name === String(fields.Track ?? "").toLowerCase()) ?? null;
  if (b.product !== undefined) {
    const named = String(b.product).toLowerCase();
    if (PRODUCTS.includes(named)) product = named;
    else missing.push(`Build: product must be ${PRODUCTS.join(", ")}, not ${b.product}`);
  }
  // Ork refuses a product whose context file is still a stub, so the item waits for the issue that writes it
  if (product && products) {
    const context = products.get(product);
    if (!context || !context.ready) missing.push(`the product context is missing: ${context?.writtenBy ?? "no issue writes it yet"}`);
  }

  const milestoneBranch = issue.milestone ? milestones.get(issue.milestone.title) : null;
  let baseOk = false;
  if (!b.base) missing.push(`Build: base${milestoneBranch ? ` (origin/${milestoneBranch} for its milestone)` : ""}`);
  else if (!/^origin\/(main|milestone\/[a-z0-9][a-z0-9.-]*)$/.test(b.base)) missing.push(`Build: base must be origin/main or origin/milestone/<slug>, not ${b.base}`);
  else if (milestoneBranch && b.base !== `origin/${milestoneBranch}`) missing.push(`Build: base must be origin/${milestoneBranch}, the branch of its milestone (it says ${b.base})`);
  else baseOk = true;

  if (!b.branch) missing.push("Build: branch");
  else {
    const match = b.branch.match(/^(slice|fix|chore|docs)\/(\d+)-[a-z0-9]+(?:-[a-z0-9]+)*$/);
    if (!match) missing.push(`Build: branch must be slice/, fix/, chore/ or docs/ with <issue>-<slug>, not ${b.branch}`);
    else if (Number(match[2]) !== issue.number) missing.push(`Build: branch must start with the number of this issue (${issue.number}), not ${match[2]}`);
    else if (sliceId && match[1] !== "slice") missing.push(`Build: branch of the slice ${sliceId} must start with slice/`);
  }

  // The spec and the test plan at the base ref
  if (baseOk && git) {
    if (!git.hasRef(b.base)) notes.push(`files not checked: ${b.base} is not a local ref (run git fetch)`);
    else {
      if (b.spec && plainPath(b.spec) && !isIssueRef(b.spec)) {
        const specText = git.show(b.base, b.spec);
        if (specText === null) missing.push(`the spec ${b.spec} on ${b.base}`);
        else if (b.section) {
          const found = findSection(specText, b.section, sliceId);
          if (!found.found) missing.push(`the section "${b.section}" in ${b.spec}`);
          else if (found.heading) notes.push(`the spec heading now reads "${found.heading}"`);
        }
      }
      if (b.testPlan && plainPath(b.testPlan) && !isIssueRef(b.testPlan)) {
        const planText = git.show(b.base, b.testPlan);
        if (planText === null) missing.push(`the test plan ${b.testPlan} on ${b.base}`);
        else {
          const prefix = casePrefix(b.cases);
          if (prefix) {
            const count = countCases(planText, prefix);
            if (count === 0) missing.push(`a case ${prefix}* in ${b.testPlan}`);
            else notes.push(`${count} cases ${prefix}* in the test plan`);
          }
        }
      }
    }
  }
  if (fields.Size === "L") notes.push("size L: the planner may need all 4 work packages; split it if it needs more");

  const args = {
    slice: sliceId ? `${sliceId} (#${issue.number})` : `${issue.title} (#${issue.number})`,
    spec: b.spec ?? null,
    testPlan: b.testPlan ?? null,
    risk,
    base: b.base ?? (milestoneBranch ? `origin/${milestoneBranch}` : null),
    branch: b.branch ?? null,
    issue: issue.number,
    ...(product ? { product } : {}),
  };
  return { missing, notes, args, build: { section: b.section ?? null, cases: b.cases ?? null, acceptance: b.acceptance ?? (checks > 0 ? `Done when (${checks} checks)` : null) } };
}

/** Why an item on Ready is left out of the queue, or an empty list. `active` maps an epic number to its slices that are being built. */
export function leftOutReasons(item, active) {
  const { issue } = item;
  const reasons = [];
  if (issue.state !== "OPEN") reasons.push("the issue is closed");
  if (issue.labels.includes("type:epic")) reasons.push("an epic: its stories are built, not the epic");
  if (issue.blockedBy.length > 0) reasons.push(`blocked by ${issue.blockedBy.map((number) => `#${number}`).join(", ")} (open)`);
  if (issue.labels.includes("blocked")) reasons.push("the label blocked");
  if (issue.parent?.blockedBy?.length > 0) reasons.push(`its epic #${issue.parent.number} is blocked by ${issue.parent.blockedBy.map((number) => `#${number}`).join(", ")}`);
  if (issue.parent?.labels?.includes("blocked")) reasons.push(`its epic #${issue.parent.number} has the label blocked`);
  if (issue.labels.includes("needs:owner")) reasons.push("an open decision (the label needs:owner)");
  if (sliceIdOf(issue.title) && issue.parent) {
    const others = (active.get(issue.parent.number) ?? []).filter((other) => other.issue.number !== issue.number);
    if (others.length > 0) reasons.push(`waits: ${others.map((other) => `#${other.issue.number} (${other.status})`).join(", ")} of the same epic is being built, and slices run one after another`);
  }
  return reasons;
}

/** The sort key of a ready item: Priority, the milestone due date, the issues it unblocks, the epic order, the number. */
function sortKey(entry, epicOrder) {
  const { issue, fields } = entry.item;
  const position = issue.parent ? (epicOrder.get(issue.parent.number) ?? []).indexOf(issue.number) : -1;
  return [PRIORITY_RANK[fields.Priority] ?? 3, issue.milestone ? (issue.milestone.dueOn ?? NO_DATE).slice(0, 10) : `${NO_DATE}z`, -issue.blocking.length, position < 0 ? 9999 : position, issue.number];
}

/**
 * Orders the ready entries (each { item }) in place and returns them.
 * @template T
 * @param {T[]} entries
 * @param {Map<number, number[]>} [epicOrder]
 * @returns {T[]}
 */
export function orderReady(entries, epicOrder = new Map()) {
  const keys = new Map(entries.map((entry) => [entry, sortKey(entry, epicOrder)]));
  return entries.sort((a, b) => {
    const left = keys.get(a);
    const right = keys.get(b);
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] < right[i]) return -1;
      if (left[i] > right[i]) return 1;
    }
    return 0;
  });
}

/**
 * Reads the board and builds the queue. Returns { track, ready, notReady, leftOut, counts }.
 * `gh` is wrapped in the read only guard: this script never writes.
 * `products` (from readProducts) makes an item whose product context is a stub not ready.
 * @param {{ gh: (request: any) => any, file: any, milestones?: Map<string, string>, git?: Git | null, track?: string | null, limit?: number | null, products?: Map<string, { ready: boolean, writtenBy: string | null }> | null }} options
 */
export function runNextReady({ gh, file, milestones = new Map(), git = null, track = null, limit = null, products = null }) {
  const reader = readOnly(gh);
  const trackField = (file.fields ?? []).find((field) => field.name === "Track");
  let trackName = null;
  if (track !== null) {
    const known = (trackField?.options ?? []).map((option) => option.name);
    trackName = known.find((name) => name.toLowerCase() === track.toLowerCase()) ?? null;
    if (!trackName) throw Object.assign(new Error(`Unknown track "${track}". Choose one of: ${known.join(", ")}`), { usage: true });
  }
  const items = readBoard(reader, file);
  const active = new Map();
  for (const item of items) {
    if (item.issue.state === "OPEN" && ACTIVE.includes(item.status) && sliceIdOf(item.issue.title) && item.issue.parent) {
      active.set(item.issue.parent.number, [...(active.get(item.issue.parent.number) ?? []), item]);
    }
  }
  const onReady = items.filter((item) => item.status === READY && (trackName === null || item.fields.Track === trackName));
  const ready = [];
  const notReady = [];
  const leftOut = [];
  for (const item of onReady) {
    const reasons = leftOutReasons(item, active);
    if (reasons.length > 0) {
      leftOut.push({ item, reasons });
      continue;
    }
    const check = checkReady(item, { milestones, git, products });
    (check.missing.length === 0 ? ready : notReady).push({ item, ...check });
  }
  const epicOrder = readEpicOrder(reader, file.repo, ready.filter((entry) => entry.item.issue.parent).map((entry) => entry.item.issue.parent.number));
  orderReady(ready, epicOrder);
  const shown = limit ? ready.slice(0, limit) : ready;
  const summary = (item) => ({
    number: item.issue.number,
    title: item.issue.title,
    url: item.issue.url,
    status: item.status,
    priority: item.fields.Priority ?? null,
    size: item.fields.Size ?? null,
    track: item.fields.Track ?? null,
    milestone: item.issue.milestone?.title ?? null,
    epic: item.issue.parent?.number ?? null,
  });
  return {
    track: trackName,
    ready: shown.map((entry) => ({ ...summary(entry.item), args: entry.args, build: entry.build, notes: entry.notes })),
    hidden: ready.length - shown.length,
    notReady: notReady.map((entry) => ({ ...summary(entry.item), missing: entry.missing, notes: entry.notes })),
    leftOut: leftOut.map((entry) => ({ ...summary(entry.item), reasons: entry.reasons })),
    counts: { board: items.length, onReady: onReady.length, ready: ready.length, notReady: notReady.length, leftOut: leftOut.length },
  };
}

/** The result as lines of text. */
export function formatText(result) {
  const lines = [];
  const scope = result.track ? `track ${result.track}` : "all tracks";
  lines.push(`Ready queue (${scope}): ${result.counts.ready} ready, ${result.counts.notReady} on Ready but not ready, ${result.counts.leftOut} left out. ${result.counts.onReady} item(s) on Ready.`);
  const facts = (entry) => [entry.priority ?? "no priority", entry.size ? `size ${entry.size}` : "no size", entry.track ?? "no track", entry.epic ? `epic #${entry.epic}` : "no epic", entry.milestone ?? "no milestone"].join(", ");
  if (result.ready.length === 0) lines.push("", "No item is ready to start.");
  else {
    lines.push("", `Next: #${result.ready[0].number} ${result.ready[0].title}`);
    result.ready.forEach((entry, index) => {
      lines.push("", `${index + 1}. #${entry.number} ${entry.title}`, `   ${facts(entry)}`, `   ork-build args: ${JSON.stringify(entry.args)}`);
      const build = [entry.build.section ? `section: ${entry.build.section}` : null, entry.build.cases ? `cases: ${entry.build.cases}` : null, entry.build.acceptance ? `acceptance: ${entry.build.acceptance}` : null].filter(Boolean);
      if (build.length > 0) lines.push(`   ${build.join("; ")}`);
      for (const note of entry.notes) lines.push(`   note: ${note}`);
    });
    if (result.hidden > 0) lines.push("", `${result.hidden} more ready item(s) not shown (--limit).`);
  }
  if (result.notReady.length > 0) {
    lines.push("", "On Ready, but the Definition of Ready is not met (fix these, or move them back to Backlog):");
    for (const entry of result.notReady) {
      lines.push(`- #${entry.number} ${entry.title} (${facts(entry)})`, `  missing: ${entry.missing.join("; ")}`);
      for (const note of entry.notes) lines.push(`  note: ${note}`);
    }
  }
  if (result.leftOut.length > 0) {
    lines.push("", "Left out:");
    for (const entry of result.leftOut) lines.push(`- #${entry.number} ${entry.title}: ${entry.reasons.join("; ")}`);
  }
  return lines;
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
    const result = runNextReady({ gh: makeGh(), file: readProjectFile(), milestones: readMilestoneBranches(), git: makeGit(), track: options.track, limit: options.limit, products: readProducts() });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else for (const line of formatText(result)) console.log(line);
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return error.usage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) process.exit(main(process.argv.slice(2)));
