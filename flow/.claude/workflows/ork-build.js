export const meta = {
  name: 'ork-build',
  description: 'Needs the arg issue, and refuses to start when the pre-work check of that issue fails (a milestone, and an epic parent or sub-issues). Build one frozen slice of a product (product: shop, site or billing) in a git worktree: a planner cuts it into 1 to 4 work packages, fresh engineers build them, then the 9 gates (with up to 3 fix rounds) and an adversarial judge run at the same time. With a base, gate 3 runs only the db tests the changes since the base affect (since the judged commit with fix). With fix, fix the triaged judge findings and re-check; with fix.light, a light round for LOW findings only (one Sonnet engineer, the gates the changed paths can affect, one short re-check) that the code allows or refuses. Never deploys.',
  whenToUse: 'Run after the owner has answered the open questions and a spec and a QA test plan exist for the slice. Run again with fix when the judge said NEEDS FIXES, and with fix.light when every triaged finding is LOW.',
  phases: [
    { title: 'Pre-work check', detail: 'First step of every run: the arg issue is required, and one Haiku gate runner runs scripts/github/pre-work-check.mjs of the main tree for it. The issue must be open, have a milestone, and be a sub-issue of an epic or have sub-issues of its own. A refusal, an exit code that is not 0, or an answer that cannot be read refuses the run in code before the label read and the planner, with the message of the script. There is no way around it in the args.' },
    { title: 'Risk labels', detail: 'Only with an issue: one Haiku gate runner reads the labels of the issue with gh. An issue with the label risk:high needs a run with risk high: the run is refused before the planner when its risk is lower, or when the labels cannot be read.' },
    { title: 'Plan', detail: 'An Opus planner (read only) cuts the slice into 1 to 4 work packages, preferably 2 or 3. Each package has a reading list (spec sections, test case ids, code files), a kind (logic or simple, for reporting) and a critical flag (money calculations, payment application, refunds or credit notes, access checks, auth or RBAC, the audit chain, data or release scripts).' },
    { title: 'Build', detail: 'A fresh engineer builds each package in turn in one worktree and reads only its reading list and the files it changes. Opus with high effort for a critical package of a high-risk slice, Sonnet with high effort for every other package; a Sonnet package that meets critical logic asks to escalate and runs again on Opus. The first package checks out the slice branch from the base. With fix, one engineer fixes the triaged judge findings in the same worktree instead. Engineers commit and never push.' },
    { title: 'Light fix round', detail: 'Only with fix.light: the code decides if the light path is allowed. It is refused when the run has risk high. Before the engineer, one Haiku gate runner runs scripts/github/triage-severities.mjs and the code checks its line: any severity but LOW, or a list that cannot be read, means the full path. After the engineer, a second node lists the paths since the judged commit with their head, and a critical class, a failed path check, or an effective risk high of the whole slice (the normal base to HEAD path read, which runs in every fix run) means the full path from that point on. On the light path the engineer is Sonnet with medium effort, gates 6 and 7 are skipped only when every changed path is a known non-build path, gate 1 only when no advisory input changed, and one Sonnet judge with medium effort re-checks the findings. The result says what ran: fixPath, engineerPath, recheckPath and lightRefused.' },
    { title: 'Risk paths', detail: 'After the last package (after the judge fix in fix mode): one Haiku gate runner lists the paths of the diff with scripts/github/diff-paths.mjs. The workflow matches them with the critical path classes of the product row. A critical class, or a failed path check, raises the judge and the gate fix check to high effort, in code.' },
    { title: 'Review lanes', detail: 'Only in a build run whose effective risk is high (given, from the label, from a critical path class or from a failed path check), and not with lanes false: one read only splitter (ork-researcher, Opus, medium effort) gets the changed paths with their critical path classes and cuts them into 2 to 4 lanes by blast radius, not by folder. The code checks the split, puts every path that no lane holds into a lane named rest, and falls back to the single judge when the split is missing or invalid.' },
    { title: 'Gates', detail: 'The gate runner runs the 9 gates in the worktree, at the same time as the judge. With a base, gate 3 runs only the db tests that the changes since the base affect, directly or through any chain of imports (scripts/github/db-tests-by-impact.mjs): the full suite for ALL (a database foundation, or more than half of the db tests), SKIPPED for NONE. With fix, the range starts at the judged commit. With no base, gate 3 is the full suite. Gate 9 is the scope gate: scripts/github/ork-scope.mjs checks the range against hard rules in code (a test that is only skipped, a deleted test, an allowlist line without a reason, a change in .github or .githooks, a lockfile without its package.json, a file over 1 MB). It needs no Docker. In a build run the gate runner writes the plan file (the package file lists) first, the script warns about files outside the plan, and the gate runner hands back the raw JSON line of the script, the workflow parses it and checks range, pass, plan hash and plan count against its own copy: a mismatch, a missing line or a cut line makes gate 9 BLOCKED. In a gate fix round, gate 3 starts at the head of the last round in which it passed.' },
    { title: 'Fix loop', detail: 'Up to 3 rounds while the judge reviews: the engineer fixes the gate failures, the gate runner reruns.' },
    { title: 'Judge', detail: 'The judge reviews the worktree diff against the spec and the test plan on the commit it finds at its start, while the gates run. Opus: high effort for a high-risk slice, medium for other risks. With review lanes, one Opus judge with high effort runs for each lane instead, each on the files, the spec sections and the question of its own lane, and the code merges their answers: a lane that did not report makes the verdict NEEDS FIXES and the outcome BLOCKED, the findings are deduped by file, line and title, and the result has a lanes summary. With fix it re-checks the findings and the diff since the judged commit, with medium effort, always as one judge.' },
    { title: 'Security', detail: 'A required security review: one Opus ork-security call, at the same moment as the judge and the gates, in every build and fix run, before QA. It reads the same pinned commit as the judge, read only, for access checks, input handling, secrets, data exposure, money paths and privacy. It is one more branch of the same parallel call: a review that did not report is a dead step (the outcome is BLOCKED) and the verdict is NEEDS FIXES, and a verdict that is not APPROVED, or a finding of MEDIUM or above, turns the judge verdict to NEEDS FIXES, as a judge finding does. It runs on each change and never in the background. The result has security.' },
    { title: 'Gate fix check', detail: 'Only when a gate fix round ran: a short Sonnet check with medium effort reviews the diff of the gate fix commits for new problems. A CRITICAL, HIGH or MEDIUM finding turns APPROVED into NEEDS FIXES. Its findings join the judge findings.' },
    { title: 'Orphan check', detail: 'Last step of every run that ran an agent, also after a failure or an escalation: one Haiku agent (gate-runner, low effort) runs scripts/github/orphan-check.mjs of the main tree. It stops orphaned load generators found on this machine and names other orphans in the main tree and its worktrees. The result gets orphans, or null with a warning when the step failed. An arg error runs no agent and no check.' },
  ],
}

const slice = args.slice
const spec = args.spec
const testPlan = args.testPlan
const risk = args.risk === 'high' ? 'high' : 'normal'
const engModel = risk === 'high' ? 'opus' : 'sonnet'

// GitHub flow args (all optional, see docs/process/delivery-flow.md):
//   main:   the absolute path of the main tree of the project (required)
//   base:   the ref the slice starts from, for example origin/milestone/shop-m1
//   branch: the slice branch, for example slice/12-m1-s1-schema
//   issue:  the slice issue number; every commit message ends with "Refs #<issue>"
//   lanes:  optional boolean. Review lanes run in a build run whose effective risk is high; lanes false switches them off
// base and branch go together. The engineer commits on the branch and never pushes. The orchestrator pushes.
const base = args.base ? String(args.base) : null
const branch = args.branch ? String(args.branch) : null
const issue = args.issue === undefined || args.issue === null || args.issue === '' ? null : Number(args.issue)

// Fix mode (args.fix, ): the judge of an earlier run said NEEDS FIXES and the orchestrator triaged the findings
// into a JSON file ({ fix: [...], noChange: [...] }, see docs/process/delivery-flow.md step 7). The run skips the build:
// the engineer fixes the "fix" findings on the same branch in the same worktree, the gates run with the same fix loop,
// and the judge re-checks the findings and the diff since the judged commit. fix needs base and branch.
//   fix.worktree:     the worktree of the earlier run, under MAIN/.claude/worktrees/
//   fix.findingsFile: the absolute path of the triage file
//   fix.judgedHead:   the commit the earlier judge reviewed
//   fix.light:        optional boolean: a light round for LOW findings. The code allows it only when every entry of the
//                     "fix" list of the triage file is LOW, the run has no risk high, the diff since fix.judgedHead holds no critical path class
//                     and the effective risk of the slice is not high; otherwise the round takes the full path. The result says what ran
//                     (fixPath, engineerPath, recheckPath) and why a light round was refused or ended (lightRefused).
// Gate 3 runs by impact in every run that has a base: only the db tests that the changes affect, found by
// scripts/github/db-tests-by-impact.mjs in its default mode (a chain of imports counts, and more than half of all db tests is ALL).
// The range is fix.judgedHead..HEAD in fix mode and <base>...HEAD in a build run. In a gate fix round it starts at the head of
// the last round in which gate 3 PASSED on a clean tree, and a FAIL or a dirty tree never moves it. With no base, gate 3 stays the full suite.
// The main tree of the project: the arg main, an absolute path. This file is shared by every project that links it, so it
// holds no path of its own. The agents read the product context and run the flow scripts from the main tree.
const MAIN = typeof args.main === 'string' ? args.main.replace(/\/+$/, '') : ''
const fix = args.fix === undefined || args.fix === null ? null : args.fix

// The product. Each product has a context file in the main tree, and every agent of the run except the gate runner reads it
// first: the decisions and specs to read, the money and email rules, the test data rules and the facts of the test
// environment. This table holds the product specific text of the briefs. The three rows are SAMPLES (shop, site, billing):
// a project replaces them with its own products. A product whose context file is still a stub is not ready, and the run
// refuses it. Without the arg the product is the first row.
// Critical path classes: a diff that touches one raises the risk of the run to high, in code. flow counts as critical, the
// safest reading. One repo holds every product, so ONE list per class serves every product row. The lists are SAMPLES too:
// a project fills them from its own code (search for the access helpers, the payment, refund, invoice and price code, and
// the email senders), not from memory.
const CRITICAL = {
  money: ['lib/billing/**', 'lib/invoicing/**', 'lib/payments/**', 'lib/pricing/**', 'lib/money.ts', 'app/api/payments/**', 'app/api/invoices/**', 'app/api/*/refund/**'],
  auth: ['lib/auth/**', 'lib/security/**', 'middleware.ts', 'app/api/auth/**', 'app/api/session/**'],
  email: ['lib/email/**', 'app/api/webhooks/**'],
  schema: ['lib/db/**', 'scripts/sql/**', 'migrations/**'],
  flow: ['.claude/workflows/**', '.claude/agents/**', '.claude/hooks/**', '.claude/settings.json', '.github/**', '.githooks/**', 'scripts/github/**', 'Dockerfile', 'k8s/**', 'garden.yaml'],
}
const PRODUCTS = {
  // A product that sells and takes payments
  shop: {
    ready: true,
    critical: CRITICAL,
    careful: 'the payment rules, refunds by credit note',
    // The money review line of the judge, and the money rule of every engineer
    money: 'money rules (invoices stay the source of truth, no rounding drift, no double charge or double refund, idempotency of payment callbacks)',
    moneyBuild: 'Money rules: follow the money rules of the product context. Refunds use credit notes. Keep the ledger rules of the existing invoice code.',
  },
  // A public site that shows prices and takes no payment
  site: {
    ready: true,
    critical: CRITICAL,
    careful: 'the price rules of the spec, no invoice or payment change',
    money: 'price rules (every price comes from the catalog, never from page text; the site changes no invoice, no payment flow and no email text)',
    moneyBuild: 'Money rules: the site shows prices and takes no payment. Every price comes from the catalog, never from page text. Change no invoice, no payment flow and no email text.',
  },
  // The invoices and the renewals of the back office
  billing: {
    ready: true,
    critical: CRITICAL,
    careful: 'invoices as the source of truth, no hand UPDATE on production data',
    money: 'money rules (invoices stay the source of truth; no rounding drift, no double charge or double refund, idempotency of payment recording and of repair or reconciliation runs; no hand UPDATE on production data)',
    moneyBuild: 'Money rules: invoices are the source of truth. Keep the ledger rules of the existing invoice code. Dates are stored and shown in UTC. Fix data through automation with a dry run, never a hand UPDATE on production data.',
  },
}
const DEFAULT_PRODUCT = Object.keys(PRODUCTS)[0]
const product = args.product === undefined || args.product === null || args.product === '' ? DEFAULT_PRODUCT : args.product
const contextFile = MAIN + '/.claude/products/' + product + '.md'
// A ready row needs every key of the first row, or a brief would read undefined
const rowGaps = (row) => Object.keys(PRODUCTS[DEFAULT_PRODUCT]).filter((key) => row[key] === undefined || row[key] === null || row[key] === '')
// The approval note. Subagents see only the latest typed message of the owner, so after an unrelated message a
// careful agent may refuse the work. The orchestrator then passes the approval as a text, and the run puts it
// first in every brief, the brief of the gate runner too. Before this arg the orchestrator kept copies of the workflows with
// a goNote constant. A resume with a new approval text changes every brief, so no cached step replays.
const approval = args.approval === undefined || args.approval === null ? null : args.approval
// resumeNote and resumeFrom: an approval that arrives during a run. The steps before the step that resumeFrom names keep their
// exact briefs, so a resume replays them from the cache, also in a run that started with approval. That step and every later
// one start with the resume note, after the approval text.
const resumeNote = args.resumeNote === undefined || args.resumeNote === null ? null : args.resumeNote
const resumeFrom = args.resumeFrom === undefined || args.resumeFrom === null ? null : args.resumeFrom

const plainPath = (p) => typeof p === 'string' && /^\/[A-Za-z0-9._\/-]+$/.test(p) && !p.includes('..')
const plainRef = (name) => /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(name) && !name.includes('..')
const isSha = (text) => typeof text === 'string' && /^[0-9a-f]{7,40}$/.test(text)
let argError = null
if (!plainPath(MAIN)) argError = 'args main must be the absolute path of the main tree of the project (letters, digits, dot, dash, underscore and slash)'
else if (!Object.keys(PRODUCTS).includes(product)) argError = 'args product must be one of ' + Object.keys(PRODUCTS).join(', ')
else if (!PRODUCTS[product].ready) argError = 'args product ' + product + ' has only a stub context file (' + contextFile + '): write the product rules there first'
else if (rowGaps(PRODUCTS[product]).length > 0) argError = 'args product ' + product + ': its row in the PRODUCTS table of this workflow is ready but lacks ' + rowGaps(PRODUCTS[product]).join(', ') + ', so a brief would read undefined'
else if (approval !== null && !(typeof approval === 'string' && approval.trim() !== '' && approval.length <= 2000)) argError = 'args approval must be a text of 1 to 2000 characters'
else if ((resumeNote === null) !== (resumeFrom === null)) argError = 'args resumeNote and resumeFrom go together'
else if (resumeNote !== null && !(typeof resumeNote === 'string' && resumeNote.trim() !== '' && resumeNote.length <= 2000)) argError = 'args resumeNote must be a text of 1 to 2000 characters'
else if (resumeFrom !== null && !(typeof resumeFrom === 'string' && resumeFrom.trim() !== '')) argError = 'args resumeFrom must be the label of a step'
else if ((base && !branch) || (!base && branch)) argError = 'args base and branch go together'
else if (base && !plainRef(base)) argError = 'args base is not a plain branch name'
else if (branch && !plainRef(branch)) argError = 'args branch is not a plain branch name'
else if (branch && (branch === 'main' || branch.startsWith('milestone/'))) argError = 'args branch must not be main or a milestone branch'
else if (issue === null) argError = 'args issue is required: the pre-work check (scripts/github/pre-work-check.mjs) runs for it before the planner, and a run with no issue has no breakdown to check'
else if (!(Number.isInteger(issue) && issue > 0)) argError = 'args issue must be a positive whole number'
else if (fix !== null && (typeof fix !== 'object' || Array.isArray(fix))) argError = 'args fix must be an object with worktree, findingsFile and judgedHead'
else if (fix && !branch) argError = 'args fix needs base and branch'
else if (fix && !(plainPath(fix.worktree) && fix.worktree.startsWith(MAIN + '/.claude/worktrees/'))) argError = 'args fix.worktree must be a worktree under ' + MAIN + '/.claude/worktrees/'
else if (fix && !(plainPath(fix.findingsFile) && fix.findingsFile.endsWith('.json'))) argError = 'args fix.findingsFile must be the absolute path of a .json file'
else if (fix && !isSha(fix.judgedHead)) argError = 'args fix.judgedHead must be a commit sha'
else if (fix && fix.light !== undefined && typeof fix.light !== 'boolean') argError = 'args fix.light must be true or false'
else if (args.lanes !== undefined && typeof args.lanes !== 'boolean') argError = 'args lanes must be true or false'
else if (args.light !== undefined) argError = 'args light is not an arg: the light round is an option of the fix mode, pass fix.light'
if (argError) {
  log('Bad args: ' + argError)
  return { worktree: null, branch: null, gates: null, judge: null, rounds: 0, error: argError }
}
const P = PRODUCTS[product]
// Every agent call goes through ask: every brief starts with the approval text when the orchestrator gives one, and from the
// step that resumeFrom names on, also with the resume note
const approvalText = approval ? approval.trim() + '\n' : ''
const resumeText = resumeNote ? resumeNote.trim() + '\n' : ''
let resumed = false
const ask = (prompt, options) => {
  if (!resumed && resumeFrom !== null && options && options.label === resumeFrom) resumed = true
  return agent(approvalText + (resumed ? resumeText : '') + prompt, options)
}
// Every return after an agent ran goes through finish (the orphan check, ), which ends in resumeCheck: a label that no step had means that no brief got the resume note
const resumeCheck = (result) => {
  if (resumeFrom !== null && !resumed) log('Warning: no step has the label ' + resumeFrom + ' (args resumeFrom), so no brief got the resume note.')
  return result
}
// The first line of every brief except the gate runner's
const productLineOnly = 'Product: ' + product + '. Read the product context ' + contextFile + ' first: it names the ADRs and specs to read, the money and email rules, the test data rules and the Garden facts of the product.\n'
// The issue of the run in every brief that has the product line. The workflow ran the pre-work check for it in code before the first
// brief, so an engineer or a planner never stops for a missing issue and never runs the check again.
const issueLine = 'Issue: #' + issue + '. The workflow ran the pre-work check for it in code before this brief: do not run it again, and do not stop for it.\n'
const productLine = productLineOnly + issueLine

// Compact reports. Every agent writes its full report to one file and
// returns a short summary with the path of that file. The result of the run holds only the summaries and the paths, and the
// orchestrator opens a file only when it needs it. one build result was about 60,000 characters, most of it
// the package reports and the plan. The files of a run go to one folder outside the repo: a folder for each product and
// branch (or slice), and in it one folder for each mode, so a fix run never writes over the reports of the build run.
const REPORT_LIMIT = 5000
const safeName = (text) => String(text).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
const reportsDir = '/tmp/orkus/' + product + '/' + safeName(branch || slice) + '/' + (fix ? 'fix-' + fix.judgedHead : 'build')
const reportFile = (name) => reportsDir + '/' + safeName(name) + '.md'
const reportRule = (file) => 'Report (the one file you write outside the worktree): write your full report to ' + file + ': the evidence, the command output, the long lists and the reasons. Make its folder with mkdir -p ' + reportsDir + '. It is outside the repo, so it is never committed. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters in all: short sentences, ids and paths in the lists, and report set to the path of that file. The orchestrator opens the file only when it needs the detail.'

// The guard of the result. The run itself reads the uncut answers of its agents: the next briefs, the escape
// review, the ledger rows and every rule of the run. Only the copy of an answer that goes into the result is fitted. A
// copy over REPORT_LIMIT characters is cut, text by text, until it fits: the fix and the tail first, the problem last, and
// every other text in between. A text is cut at the end of a word or a line, and a tail keeps its end. A list keeps every
// item. The texts that are used as they are stay whole: paths, ids, commits, verdicts, the check of a designer item and
// the fields of a ledger row. The run logs each cut. The uncut summary stays in the journal of the workflow, and the full
// report in the report file.
const UNCUT = ['report', 'file', 'files', 'worktree', 'branch', 'head', 'reviewedHead', 'id', 'caseId', 'item', 'verdict', 'severity', 'result', 'kind', 'gate', 'source', 'slice', 'topic', 'adr', 'question', 'command', 'script', 'pass', 'test', 'asserts', 'judgment', 'where', 'evidence', 'evidencePaths', 'page', 'draft', 'drafts', 'changeNotes', 'openQuestions', 'mergedFiles']
const CUT_FIRST = ['fix', 'tail']
const CUT_LAST = ['problem']
const CUT_MARK = '[cut: see the report file]'
const sizeOf = (value) => JSON.stringify(value).length
const tierOf = (key) => (CUT_FIRST.includes(key) ? 0 : CUT_LAST.includes(key) ? 2 : 1)
// A problem keeps at least PROBLEM_FLOOR characters, and the problems are cut only when their smallest cap can bring the copy
// under the limit: a cut that cannot help would lose the problems for nothing
const PROBLEM_FLOOR = 200
const PROBLEM_CAPS = [1000, 600, 400, 250]
const OTHER_CAPS = [1000, 600, 400, 250, 150, 80]
const cutText = (text, max, key) => {
  if (key === 'tail') {
    // A tail keeps its end, from the start of a line when there is one
    const from = text.length - max
    const line = text.indexOf('\n', from)
    return CUT_MARK + ' ' + text.slice(line >= 0 && line < text.length - 1 ? line + 1 : from)
  }
  // The cut is at the last word or line end in the second half of the cap, or at the cap when there is none. A problem is
  // cut at the cap too when that end would keep fewer than PROBLEM_FLOOR characters.
  const head = text.slice(0, max)
  const end = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'))
  const kept = (end > max / 2 ? head.slice(0, end) : head).trimEnd()
  return (key === 'problem' && kept.length < PROBLEM_FLOOR ? head : kept) + ' ' + CUT_MARK
}
const cutTier = (value, max, tier, key) => {
  // A cut text is never longer than the text: a text only a little over the cap stays as it is
  if (typeof value === 'string') return value.length > max + CUT_MARK.length + 1 && !UNCUT.includes(key) && tierOf(key) === tier ? cutText(value, max, key) : value
  if (Array.isArray(value)) return UNCUT.includes(key) ? value : value.map((item) => cutTier(item, max, tier, key))
  if (value && typeof value === 'object') {
    const out = {}
    for (const name of Object.keys(value)) out[name] = UNCUT.includes(name) ? value[name] : cutTier(value[name], max, tier, name)
    return out
  }
  return value
}
const fit = (answer, label) => {
  if (!answer || typeof answer !== 'object' || sizeOf(answer) <= REPORT_LIMIT) return answer
  let out = answer
  let problemsKept = false
  for (const tier of [0, 1, 2]) {
    const caps = tier === 2 ? PROBLEM_CAPS : OTHER_CAPS
    if (tier === 2 && sizeOf(cutTier(out, caps[caps.length - 1], 2, '')) > REPORT_LIMIT) {
      problemsKept = true
      break
    }
    for (const max of caps) {
      out = cutTier(out, max, tier, '')
      if (sizeOf(out) <= REPORT_LIMIT) break
    }
    if (sizeOf(out) <= REPORT_LIMIT) break
  }
  log('The result copy of ' + label + ' had ' + sizeOf(answer) + ' characters, above the limit of ' + REPORT_LIMIT + ': texts were cut at a word or a line end, the fix and the tail first and the problem last, and it now has ' + sizeOf(out) + (sizeOf(out) > REPORT_LIMIT ? ', still above the limit because the texts that are never cut are long' + (problemsKept ? ', and every problem stays whole because cutting them could not bring it under the limit' : '') : '') + '. The full report is in ' + (typeof answer.report === 'string' ? answer.report : typeof answer.file === 'string' ? answer.file : 'its report file') + '.')
  return out
}
// A path in a plain form, for the compare: no . or .. parts, /private/tmp read as /tmp, and a path in the main tree relative
// to it. Two spellings of the same file are no warning.
const normalPath = (p) => {
  const text = String(p).trim()
  const parts = []
  for (const part of text.split('/')) {
    if (part === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
    else if (part !== '.' && part !== '') parts.push(part)
  }
  const plain = ((text.startsWith('/') ? '/' : '') + parts.join('/')).replace(/^\/private\/tmp\//, '/tmp/')
  return plain.startsWith(MAIN + '/') ? plain.slice(MAIN.length + 1) : plain
}
// A summary names the report file that the agent wrote. A path other than the one that the brief named is a warning,
// because the orchestrator would open the wrong file.
const checkReport = (answer, file, label) => {
  if (answer && typeof answer === 'object') {
    const got = typeof answer.report === 'string' ? answer.report : typeof answer.file === 'string' ? answer.file : null
    if (got === null) log('Warning: ' + label + ' named no report file. The brief named ' + file + '.')
    else if (normalPath(got) !== normalPath(file)) log('Warning: ' + label + ' named the report file ' + got + ', not ' + file + ' as the brief said.')
  }
  return answer
}

// The final orphan check. 120 orphaned busy loops from the load tests of agents took Garden down. Every
// return after the first agent ran goes through finish: one gate runner runs the script of the main tree over the main tree (the
// worktrees are under it). The script stops orphaned load generators and names the other orphans, and the run stops none of them.
// The result gets orphans: { stopped, left, errors, report }, or null when the step failed. The arg error returns run no agent,
// so they run no check.
const ORPHAN_COMMAND = 'node ' + MAIN + '/scripts/github/orphan-check.mjs --root ' + MAIN
const orphanSchema = {
  type: 'object',
  properties: {
    stopped: { type: 'array', items: { type: 'object', properties: { pid: { type: 'number' }, ppid: { type: 'number' }, age: { type: 'string' }, cwd: { type: 'string' }, program: { type: 'string' }, kind: { type: 'string' } }, required: ['pid', 'program'], additionalProperties: false } },
    left: { type: 'array', items: { type: 'object', properties: { pid: { type: 'number' }, ppid: { type: 'number' }, age: { type: 'string' }, cwd: { type: 'string' }, program: { type: 'string' } }, required: ['pid', 'program'], additionalProperties: false } },
    errors: { type: 'array', items: { type: 'string' } },
    report: { type: 'string' },
  },
  required: ['stopped', 'left', 'errors', 'report'],
}
const orphanBrief = 'Final orphan check. Run exactly this one command, with NODE_OPTIONS unset, and no other command except mkdir -p ' + reportsDir + ' for the folder of your report file: unset NODE_OPTIONS; ' + ORPHAN_COMMAND + '\n' +
  'It prints one JSON line {"stopped":[{"pid","ppid","age","cwd","program","kind"}],"left":[{"pid","ppid","age","cwd","program"}],"errors":["..."]} and exits with 0, 1 or 2. It stops orphaned load generators itself and only lists the other orphans: do not stop, kill or fix anything yourself, and run the command once. Return the three lists of that line as they are, row for row. Never run ps, lsof or any other command to add a command line or an argument of a process: the rows hold none on purpose. If it prints no JSON line, return empty stopped and left lists and put its error text in errors. Never print a secret. ' +
  'Report (the one file you write): write your full report to ' + reportFile('orphan-check') + ': the command, its exit code and its JSON line. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters, with report set to the path of that file.'
const orphanCheck = async () => {
  phase('Orphan check')
  let answer = null
  try {
    answer = checkReport(await ask(orphanBrief, { label: 'orphan check', phase: 'Orphan check', agentType: 'gate-runner', model: 'haiku', effort: 'low', schema: orphanSchema }), reportFile('orphan-check'), 'the orphan check')
  } catch (error) {
    log('The orphan check agent threw: ' + String(error && error.message ? error.message : error))
  }
  if (!answer || !Array.isArray(answer.stopped) || !Array.isArray(answer.left) || !Array.isArray(answer.errors)) {
    log('Warning: the orphan check failed, so this run has no orphans result. Run it by hand: unset NODE_OPTIONS; ' + ORPHAN_COMMAND)
    return null
  }
  const named = (item) => (item ? ['pid ' + item.pid, item.program, item.kind, item.cwd].filter((part) => typeof part === 'string' && part !== '' || typeof part === 'number').join(' ') : 'unknown')
  if (answer.stopped.length > 0) log('Warning: the orphan check stopped ' + answer.stopped.length + ' orphaned process(es) found on this machine (they may not be from this run): ' + answer.stopped.map(named).join('; '))
  if (answer.left.length > 0) log('The orphan check names ' + answer.left.length + ' other orphan(s) in the main tree and its worktrees (it stops none of them): ' + answer.left.map(named).join('; '))
  if (answer.errors.length > 0) log('Warning: the orphan check reported errors: ' + answer.errors.join('; '))
  return { stopped: answer.stopped, left: answer.left, errors: answer.errors, report: typeof answer.report === 'string' ? answer.report : reportFile('orphan-check') }
}
const finish = async (result) => {
  const orphans = await orphanCheck()
  return resumeCheck(Object.assign({}, result, { orphans }))
}

const gitRules = 'Git: commit only on your slice branch (' + (branch || 'the branch of your worktree') + '). Never commit on main or on a milestone/* branch. Never push: only the orchestrator pushes, opens the PR, merges, tags and deploys.' + (issue ? ' End every commit message with the line "Refs #' + issue + '".' : '') + ' No Co-Authored-By or "Generated with" lines in commit messages. Never use git stash in any form: the stash is shared by every worktree; use git show <base>:<path> to see a base file.'

// Token discipline. Every step re-reads its whole
// context, so a lean context and few steps are the main saving. Effort is set per role below; no step inherits
// the session effort.
const leanTail = 'Open an ADR item only when the spec cites it and you need the detail. Batch your reads in one step when you can, never read a file twice, and stop as soon as the work is done. Keep tool output short: pipe test, lint and build output through tail or grep for FAIL, read files by line range, and never print a whole large file or a full test log. Besides, read the product context ' + contextFile + ' once: it names the ADR range and the money rules of the product.'
const lean = 'Token discipline: read only the section of the spec for this slice and its test plan cases. ' + leanTail
// A package engineer has a reading list. It is narrower than the section of the spec for the slice, so the
// last line of its rules must not say otherwise.
const leanForList = 'Token discipline: read only your reading list and the files you change. ' + leanTail
// node_modules, server-deps/node_modules and drizzle/ are git-ignored, so a fresh worktree has none of them. Links do not
// work for them: a package guard can refuse a package that resolves outside the worktree, and a second ln -s onto an
// existing link writes a self-loop link into the main tree. A clone copy (cp -c on APFS) costs almost no time or disk.
// A tool can make the folder before the setup runs (vitest writes node_modules/.vite), so the check looks for npm's
// own marker file, not the folder.
// The flow scripts are different: in a project that links them, they are untracked links in the main tree, so a fresh
// worktree has none. The setup links each missing entry of scripts/github, and scripts/check-secrets.mjs, to the path of
// the main tree. An entry that the worktree has (a project that tracks the scripts, or its own copy of one) stays.
const flowLinks = 'mkdir -p scripts/github; for f in ' + MAIN + '/scripts/github/* ' + MAIN + '/scripts/check-secrets.mjs; do t="${f#' + MAIN + '/}"; [ -e "$f" ] || continue; [ -e "$t" ] || [ -L "$t" ] || ln -s "$f" "$t"; done'
// Some gates read generated files that git ignores. In a Next.js project the type check needs the route types, and a fresh worktree has none. So the
// last setup step runs the npm script setup:worktree of the project, when it has one. A Next.js project sets it to "next typegen" (PORTING.md, item 6).
const projectSetup = 'NODE_OPTIONS= npm run --if-present setup:worktree'
const setupCommands = ['node_modules', 'server-deps/node_modules'].map((d) => '[ -L ' + d + ' ] && rm ' + d + '; [ -e ' + d + '/.package-lock.json ] || { rm -rf ' + d + ' && cp -cR ' + MAIN + '/' + d + ' ' + d + '; }').join('; ') +
  '; [ -e drizzle ] || { cp -R ' + MAIN + '/drizzle drizzle && chmod -R u+w drizzle; }' +
  '; ' + flowLinks +
  '; ' + projectSetup
const workEnv = 'Environment: a fresh worktree has no node_modules, server-deps/node_modules or drizzle/ (all git-ignored), and in a project that links the flow scripts it has none of them. In the worktree root, run exactly: ' + setupCommands + '. The last command makes the generated files that the gates need (the npm script setup:worktree, when the project has one): when it fails, report its error. Never use ln -s for node_modules or drizzle. Never write anything into the main tree ' + MAIN + '. Never commit node_modules, drizzle/ or a link to a flow script.'

// The pre-push hook runs the secret scan on the slice commits. The engineer runs it first, so the orchestrator's push
// does not stop on a safe pattern hit (M1-S1: an alphabet and a made-up test email).
const secretScan = 'Before you hand back, run node scripts/check-secrets.mjs --range ' + (base || 'origin/main') + '..HEAD. Remove a real secret; an exact match is always a real secret. For a safe pattern hit (an alphabet, a made-up test value), add a line "<path> <rule> <reason>" to .secrets-allowlist, never a value, and commit it.'

// Database tests of an engineer (from the test slots): through the gate script, which takes a db
// slot first. A direct vitest run with the db config takes no slot, and three db suites at once starved the Garden VM
// once. The log path holds the branch, so two runs at the same time never share it.
const dbLog = '/tmp/orkus-dbtest-' + safeName(branch || slice) + '.log'
const dbTests = 'Database tests: run only the db test files you add or change, and the db test files that import the modules you change, through the gate script, which takes a test slot first: node scripts/github/run-db-gate.mjs --log ' + dbLog + ' <files>. Never run vitest with vitest.db.config.ts yourself, and never npm run test:db: they take no slot, and too many db suites at once starve the Garden VM on the same Mac. Do not run the whole db suite: it takes about 22 minutes, and the gate runner runs it. The script writes the vitest output to the log. It may first wait for a free slot (WAIT lines), and its last line starts with EXIT=<code>, where 0 is a pass. Before each start, remove the old log: rm -f ' + dbLog + '. Start it in the background, with NODE_OPTIONS unset, then wait with this foreground shell call, with the timeout 600000: for i in $(seq 1 54); do grep -q "^EXIT=" ' + dbLog + ' && break; sleep 10; done; tail -30 ' + dbLog + '. Repeat that call until the log holds the EXIT= line. Wait for every test run you start to end before you hand back: a run that is still going when your turn ends dies and leaves its test database container behind.'
const engRulesHead = 'Rules: kubectl only with --context dev-cluster. No production, no gcloud, never the Playwright MCP browser, no deploys. ' + gitRules + ' Unset NODE_OPTIONS before node. No customer email capability. npm install never with --legacy-peer-deps, new packages at least 14 days old. Never npx or npm exec with a tool that is not in package.json (for example npx prettier): it downloads and runs the newest version. Tests bring their own data and use the x-e2e-text-fixture header for AI text. ' + P.moneyBuild + ' Short simple sentences. Never use the em dash or en dash.\n' + secretScan + '\n' + dbTests + '\n' + workEnv + '\n'
const engRules = engRulesHead + lean

// The summary of an engineer: the files it changed and the details are in its report file, not here
const buildSchema = {
  type: 'object',
  properties: {
    escalate: { type: 'boolean' },
    escalateReason: { type: 'string' },
    worktree: { type: 'string' },
    branch: { type: 'string' },
    testsAdded: { type: 'array', items: { type: 'string' } },
    gateResults: { type: 'string' },
    openRisks: { type: 'array', items: { type: 'string' } },
    report: { type: 'string' },
  },
  required: ['worktree', 'branch', 'report'],
}
const fixSchema = {
  type: 'object',
  properties: {
    ...buildSchema.properties,
    findingsDone: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' }, action: { type: 'string' } }, required: ['id', 'action'] },
    },
  },
  required: ['worktree', 'branch', 'findingsDone', 'report'],
}
// The summary of a gate fix engineer
const gateFixSchema = {
  type: 'object',
  properties: { summary: { type: 'string' }, gateResults: { type: 'string' }, report: { type: 'string' } },
  required: ['summary', 'report'],
}
// Critical logic. On a high-risk slice only a critical package runs on Opus; every other package runs on
// Sonnet and asks to escalate when it meets this logic. The planner sets the flag, and the engineers use the same list.
const criticalList = 'money calculations, payment application, refunds or credit notes, access checks, auth or RBAC, the audit chain, or data and release scripts'

// Planner and work packages. One engineer per slice carried every file it read in one growing
// context (M1-S2a: 370 steps at about 490K tokens each). Fresh engineers per package keep each context small. Issue:
// at most 4 packages (every package re-reads its files), and each package carries a reading list, so an engineer
// does not read the whole spec.
const MAX_PACKAGES = 4
const planSchema = {
  type: 'object',
  properties: {
    packages: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          kind: { type: 'string', enum: ['logic', 'simple'] },
          critical: { type: 'boolean' },
          files: { type: 'array', items: { type: 'string' } },
          read: { type: 'array', items: { type: 'string' } },
          acceptance: { type: 'array', items: { type: 'string' } },
          tests: { type: 'array', items: { type: 'string' } },
          brief: { type: 'string' },
        },
        required: ['id', 'title', 'kind', 'critical', 'files', 'read', 'brief'],
      },
    },
    sharedNotes: { type: 'string' },
    escalate: { type: 'boolean' },
    escalateReason: { type: 'string' },
    report: { type: 'string' },
  },
  required: ['packages', 'report'],
}
const packageSchema = {
  type: 'object',
  properties: { ...buildSchema.properties, notes: { type: 'string' } },
  required: ['worktree', 'branch', 'notes', 'report'],
}
// The plan in the result: the ids, titles, kinds and flags of the packages. The full plan, with the reading lists
// and the briefs, is in the report file of the planner and in the journal of the workflow.
const compactPlan = (plan) => ({
  report: plan && typeof plan.report === 'string' ? plan.report : null,
  packages: (plan && Array.isArray(plan.packages) ? plan.packages : []).map((p) => ({ id: p.id, title: p.title, kind: p.kind, critical: p.critical })),
})
const gateSchema = {
  type: 'object',
  properties: {
    allPass: { type: 'boolean' },
    // The commit the gates ran on: the output of git rev-parse HEAD before the first gate. The first round
    // gives the head before the fix loop, which is where the gate fix check starts.
    head: { type: 'string' },
    // the output of git status --porcelain before the first gate, cut to 300 characters, an empty string when the tree is clean
    treeStatus: { type: 'string' },
    gates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          number: { type: 'number' },
          command: { type: 'string' },
          result: { type: 'string', enum: ['PASS', 'FAIL', 'BLOCKED', 'SKIPPED'] },
          tail: { type: 'string' },
          note: { type: 'string' },
          // Gate 9 only: the raw JSON line of the scope gate and its final result line, as strings. The workflow parses
          // the JSON line itself and checks range, pass, planCount and planHash in code, so the runner retypes no field.
          scopeLine: { type: 'string' },
          scopeResult: { type: 'string' },
        },
        required: ['number', 'result'],
      },
    },
    report: { type: 'string' },
  },
  required: ['allPass', 'head', 'gates', 'report'],
}
const judgeSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVED', 'NEEDS FIXES'] },
    // The commit the review read (the judge pins it, because it runs while gate fix rounds may commit)
    reviewedHead: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          severity: { type: 'string' },
          where: { type: 'string' },
          problem: { type: 'string' },
          evidence: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'where', 'problem'],
      },
    },
    report: { type: 'string' },
  },
  required: ['verdict', 'findings', 'report'],
}

const gitStart = base && branch
  ? 'FIRST, in your worktree, run git fetch origin and then git checkout -B ' + branch + ' ' + base + '. This puts your branch on the head of ' + base + '. Check with git status and git log -1 that the tree is clean and on that base. If git refuses (for example the branch is checked out in another worktree), stop and report the error. Never use --force. Build and commit on ' + branch + ' only.\n'
  : ''

// Risk in code. The risk of a run is the highest of three: the risk it is given, the label risk:high of its issue,
// and the risk of the paths its diff touches. The label is read before the planner. The read is this one function, because
// the planned engine and adapter split replaces only this function.
const RISK_LABEL = 'risk:high'
// The node returns the raw JSON line of the command as one string, output. The code parses it. A node that copies a
// list or a number by hand cuts or changes it, so the node copies nothing apart from the line.
const labelsSchema = {
  type: 'object',
  properties: { output: { type: 'string' }, report: { type: 'string' } },
  required: ['output', 'report'],
}
// The JSON text inside an answer: a code fence or a sentence around the line is dropped, from the first { to the last }. Text
// that is cut, or holds two objects, stays invalid and fails the parse . Every check stays after the parse.
const jsonTextOf = (output) => {
  const text = String(output)
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  return start === -1 || end < start ? text : text.slice(start, end + 1)
}
// The names of the labels in the raw line of gh, or null when the line is not the shape of gh for this issue
const parseLabelLine = (output) => {
  let parsed = null
  try {
    parsed = JSON.parse(jsonTextOf(output))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || parsed.number !== issue || !Array.isArray(parsed.labels)) return null
  if (!parsed.labels.every((label) => label && typeof label === 'object' && typeof label.name === 'string')) return null
  return { number: parsed.number, labels: parsed.labels.map((label) => label.name) }
}
// Returns { number, labels }, or null when the read failed or its answer is not that shape
const readIssueLabels = async () => {
  const command = "gh issue view " + issue + " --json number,labels"
  phase('Risk labels')
  let answer = null
  try {
    answer = checkReport(await ask(
      'Risk labels of the issue #' + issue + '. Run exactly this one command, with NODE_OPTIONS unset, and no other command except mkdir -p ' + reportsDir + ' for the folder of your report file (this brief allows these commands): unset NODE_OPTIONS; ' + command + '\n' +
      'It prints one JSON line, like {"number":N,"labels":[{"id":"...","name":"...","description":"...","color":"..."}]}. Return that JSON line exactly as the command printed it, as the one string field output: do not parse it, do not shorten it, do not change a character, and add no text. Return the path of your report file as report. Change nothing: no gh write, no label edit. If the command prints no JSON line, return an empty string as output, and put its error text in your report file. Never print a secret. ' +
      'Report (the one file you write): write your full report to ' + reportFile('issue-labels') + ': the command, its exit code and its JSON line. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters, with report set to the path of that file.',
      { label: 'issue labels', phase: 'Risk labels', agentType: 'gate-runner', model: 'haiku', effort: 'low', schema: labelsSchema }
    ), reportFile('issue-labels'), 'the label read')
  } catch (error) {
    log('The label read agent threw: ' + String(error && error.message ? error.message : error))
  }
  if (!answer || typeof answer !== 'object' || typeof answer.output !== 'string') return null
  return parseLabelLine(answer.output)
}
// The pre-work check: no build starts on an issue with no breakdown. One gate runner runs the script of the main
// tree and returns its raw output and exit code. The code decides: the exit code is 0, every rule printed an OK line, and no line
// says REFUSED or ERROR. Anything else, an unreadable answer included, refuses the run with the text of the script.
const PRE_WORK_RULES = ['open', 'milestone', 'breakdown']
const preWorkSchema = {
  type: 'object',
  properties: { output: { type: 'string' }, exitCode: { type: 'integer' }, report: { type: 'string' } },
  required: ['output', 'exitCode', 'report'],
}
const preWorkVerdict = (answer) => {
  if (!answer || typeof answer !== 'object' || typeof answer.output !== 'string' || !Number.isInteger(answer.exitCode)) return { pass: false, text: 'the answer of the check could not be read' }
  const lines = answer.output.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const text = lines.join(' | ').slice(0, 900) || 'the check printed nothing'
  const allOk = PRE_WORK_RULES.every((rule) => lines.some((line) => line.startsWith('OK ' + rule + ':')))
  const bad = lines.some((line) => line.startsWith('REFUSED') || line.startsWith('ERROR'))
  return { pass: answer.exitCode === 0 && allOk && !bad, text }
}
const runPreWorkCheck = async () => {
  const command = 'node ' + MAIN + '/scripts/github/pre-work-check.mjs ' + issue
  phase('Pre-work check')
  let answer = null
  try {
    answer = checkReport(await ask(
      'Pre-work check of the issue #' + issue + '. Run exactly this one command, with NODE_OPTIONS unset, and no other command except mkdir -p ' + reportsDir + ' for the folder of your report file (this brief allows these commands): unset NODE_OPTIONS; ' + command + '\n' +
      'It prints a few lines and ends with an exit code. Return everything it printed to stdout and stderr exactly as one string field output (do not shorten it, do not change a character, add no text), and its exit code as the integer field exitCode. Return the path of your report file as report. The command only reads GitHub: write nothing to GitHub, edit no label, milestone or issue. If you cannot run the command, return an empty output and exitCode 2. Never print a secret. ' +
      'Report (the one file you write): write your full report to ' + reportFile('pre-work-check') + ': the command, its exit code and its output. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters, with report set to the path of that file.',
      { label: 'pre-work check', phase: 'Pre-work check', agentType: 'gate-runner', model: 'haiku', effort: 'low', schema: preWorkSchema }
    ), reportFile('pre-work-check'), 'the pre-work check')
  } catch (error) {
    log('The pre-work check agent threw: ' + String(error && error.message ? error.message : error))
  }
  return preWorkVerdict(answer)
}
// The result field risk: what the run was given, what the issue says, what the diff touches, and what the run used
const riskInfo = { given: risk, issueLabels: null, issueHigh: false, paths: null, effective: risk, reasons: risk === 'high' ? ['the run was given risk high'] : [] }
{
  const check = await runPreWorkCheck()
  if (!check.pass) {
    const refusal = 'the pre-work check of issue #' + issue + ' refused the run, so no work starts: ' + check.text
    log('Refused: ' + refusal)
    return finish({ product, reports: reportsDir, worktree: null, branch: null, gates: null, judge: null, rounds: 0, error: refusal, risk: riskInfo })
  }
}
if (issue !== null) {
  const read = await readIssueLabels()
  if (read === null) {
    const refusal = 'the label read of issue #' + issue + ' failed, so the run cannot check its risk'
    log('Refused: ' + refusal)
    return finish({ product, reports: reportsDir, worktree: null, branch: null, gates: null, judge: null, rounds: 0, error: refusal, risk: riskInfo })
  }
  riskInfo.issueLabels = read.labels
  riskInfo.issueHigh = read.labels.includes(RISK_LABEL)
  if (riskInfo.issueHigh && risk !== 'high') {
    const refusal = 'issue #' + issue + ' has the label ' + RISK_LABEL + ', but the run has risk ' + risk + ': run it again with risk high'
    log('Refused: ' + refusal)
    return finish({ product, reports: reportsDir, worktree: null, branch: null, gates: null, judge: null, rounds: 0, error: refusal, risk: riskInfo })
  }
  if (riskInfo.issueHigh) riskInfo.reasons.push('the issue has the label ' + RISK_LABEL)
}

let build = null
let judgeFix = null
// The light fix round (args fix.light). lightOn says that the light path is allowed and still on. lightEngineer says that
// the engineer ran on the light brief, and lightRound that the re-check will run on the light brief. The result names what really ran:
// fixPath ('light', 'full' or 'light-then-full'), engineerPath, recheckPath, and lightRefused, the reason when a light round was asked for
// and refused or ended.
let lightOn = false
let lightEngineer = false
let lightRefused = null
let triageSha = null
// The triage node: one Haiku gate runner runs scripts/github/triage-severities.mjs of the main tree and returns its raw JSON line. The code
// parses and checks the line (count and hash recomputed from the list, the file path), as for diff-paths. The sha256 of the file goes into the
// brief of the re-check, which confirms the severities itself. A list that is cut, empty or has a malformed entry means the full path.
const triageSchema = {
  type: 'object',
  properties: { output: { type: 'string' }, report: { type: 'string' } },
  required: ['output', 'report'],
}
const triageCommand = () => 'node ' + MAIN + '/scripts/github/triage-severities.mjs ' + fix.findingsFile
const readTriageSeverities = async () => {
  try {
    return checkReport(await ask(
      'Severities of the triage file. Run exactly this one command, with NODE_OPTIONS unset, and no other command except mkdir -p ' + reportsDir + ' for the folder of your report file (this brief allows these commands): unset NODE_OPTIONS; ' + triageCommand() + '\n' +
      'It prints one JSON line and exits with 0 or 2: {"file":"...","sha256":"...","count":<n>,"hash":"...","findings":[{"id":"...","severity":"..."}]} on 0, and {"error":"..."} on 2. Return that JSON line exactly as the command printed it, as the one string field output: do not parse it, do not shorten the list, do not change a character, and add no text. Return the path of your report file as report. Change nothing. If it prints no JSON line, return an empty string as output, and put its error text in your report file. Never print a secret. ' +
      'Report (the one file you write): write your full report to ' + reportFile('triage-severities') + ': the command, its exit code and its JSON line. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters, with report set to the path of that file.',
      { label: 'triage severities', phase: 'Light fix round', agentType: 'gate-runner', model: 'haiku', effort: 'low', schema: triageSchema }
    ), reportFile('triage-severities'), 'the triage read')
  } catch (error) {
    log('The triage read agent threw: ' + String(error && error.message ? error.message : error))
    return null
  }
}
// The line of the script as the lines that its hash covers (a copy of findingLines in scripts/github/triage-severities.mjs: a test keeps them equal)
const triageLines = (findings) => findings.map((finding) => finding.id + '\t' + finding.severity)
// { reason, sha256 }: the reason why the light path is refused before the engineer, or null when every entry of the "fix" list is LOW
const lightFromTriage = (answer) => {
  const refuse = (reason) => ({ reason, sha256: null })
  if (!answer || typeof answer !== 'object' || typeof answer.output !== 'string' || answer.output.trim() === '') return refuse('the severities of the "fix" list could not be read')
  let line = null
  try {
    line = JSON.parse(jsonTextOf(answer.output))
  } catch {
    return refuse('the line of triage-severities did not parse')
  }
  if (!line || typeof line !== 'object' || Array.isArray(line)) return refuse('the line of triage-severities is not an object')
  if (typeof line.error === 'string' && line.error !== '') return refuse('the severities of the "fix" list could not be read (' + line.error.slice(0, 100) + ')')
  if (!Array.isArray(line.findings)) return refuse('no list of severities came back')
  const list = line.findings
  if (!list.every((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim() !== '' && typeof item.severity === 'string')) return refuse('an entry of the list of severities has no id or no severity')
  if (line.count !== list.length) return refuse('the list of severities has ' + list.length + ' entries, but the count is ' + JSON.stringify(line.count))
  if (line.hash !== listHash(triageLines(list))) return refuse('the hash of the severities that came back does not match the hash of the script')
  if (line.file !== fix.findingsFile) return refuse('the line of triage-severities names another file than the triage file')
  if (typeof line.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(line.sha256)) return refuse('the line of triage-severities has no sha256 of the file')
  if (list.length === 0) return refuse('the "fix" list is empty')
  const other = list.find((item) => item.severity.trim().toUpperCase() !== 'LOW')
  return other
    ? refuse('finding ' + other.id.trim().slice(0, 40) + ' has the severity ' + JSON.stringify(other.severity.trim().slice(0, 40)) + ', not LOW')
    : { reason: null, sha256: line.sha256 }
}
const lightLine = 'Light round: this is a light round for LOW findings. Fix only the findings of the "fix" list, each with the smallest change that fixes it at its cause, and do not let the round grow: no refactor, no new feature and no change in a file that no finding needs.\n'
// The files of the plan: the sorted unique union of the package file lists. Set in build mode only; gate 9 checks it.
let planFiles = null
if (fix) {
  if (fix.light === true) {
    phase('Light fix round')
    // A run with risk high never goes light: the risk is given, or forced by the label risk:high of the issue (a run that the label
    // forces to high is refused when it was not given risk high), so one test covers both
    if (risk === 'high' || riskInfo.issueHigh) {
      lightRefused = 'the run has risk high' + (riskInfo.issueHigh ? ' (the issue has the label ' + RISK_LABEL + ')' : '')
    } else {
      const triage = lightFromTriage(await readTriageSeverities())
      lightRefused = triage.reason
      triageSha = triage.sha256
    }
    lightOn = lightRefused === null
    lightEngineer = lightOn
    if (lightOn) log('Light round: every finding of the "fix" list is LOW (the file has the sha256 ' + triageSha + ').')
    else log('The light path is refused: ' + lightRefused + '. The round takes the full path.')
  }
  phase('Build')
  log('Fix mode: the engineer fixes the triaged judge findings of ' + fix.findingsFile + ' in ' + fix.worktree)
  judgeFix = await ask(
    productLine + 'Fix the triaged judge findings of the slice "' + slice + '". Work only in the existing worktree ' + fix.worktree + ' on the branch ' + branch + ': cd into it first. Spec: ' + spec + '. QA test plan: ' + testPlan + '. Risk: ' + risk + '.\n' +
    'FIRST check with git status, git branch --show-current and git merge-base --is-ancestor ' + fix.judgedHead + ' HEAD that the worktree is clean, on ' + branch + ', and that ' + fix.judgedHead + ' (the commit the judge reviewed) is its head or an ancestor of it. If not, stop and report the error. Never use --force.\n' +
    'The orchestrator triaged the findings in the JSON file ' + fix.findingsFile + '. The field "fix" lists the findings to fix, each with an instruction from the orchestrator: fix each at its cause and add or change the tests that prove the fix. The field "noChange" lists the findings the orchestrator decided not to fix in this slice, with the reason: change no code for them. Do not widen the scope beyond the "fix" list. If a finding cannot be fixed without a product decision, set escalate true with the reason and fix the others. Run npm test, npm run lint, npx tsc --noEmit and the db test files you changed before you hand back. Commit on the branch in small commits. Return a short summary: the worktree path, the branch, the case ids of the tests you added, the gate results in one line, the open risks in a few short items, and for each finding id what you did in one sentence. The files you changed, the commits and the details go in your report file.\n' +
    (lightOn ? lightLine : '') +
    reportRule(reportFile('judge-fix')) + '\n' +
    engRules,
    { label: 'judge fix ' + slice, phase: 'Build', agentType: 'ork-engineer', model: lightOn ? 'sonnet' : engModel, effort: lightOn ? 'medium' : risk === 'high' ? 'high' : 'medium', schema: fixSchema }
  )
  checkReport(judgeFix, reportFile('judge-fix'), 'the judge fix')
  if (!judgeFix) {
    log('The judge fix agent failed.')
    return finish({ product, reports: reportsDir, risk: riskInfo, worktree: fix.worktree, branch, gates: null, judge: null, rounds: 0, mode: 'fix', fixPath: lightEngineer ? 'light' : 'full', engineerPath: lightEngineer ? 'light' : 'full', recheckPath: null, lightRefused, error: 'judge fix failed' })
  }
  if (judgeFix.branch !== branch) {
    log('Warning: the engineer returned the branch ' + judgeFix.branch + ', not the requested ' + branch + '. Check it before you push.')
  }
  if (judgeFix.escalate) log('Engineer asked to ESCALATE a finding: ' + judgeFix.escalateReason)
  build = { worktree: fix.worktree, branch }
} else {
  phase('Plan')
  const readAt = base
    ? 'Read the code as it is at ' + base + ': run git fetch origin, then read files with git show ' + base + ':<path>, or from the main tree ' + MAIN + ' when git -C ' + MAIN + ' rev-parse HEAD equals git rev-parse ' + base + '.'
    : 'Read the code in the main tree ' + MAIN + '.'
  const plan = await ask(
    productLine + 'PLAN ONLY. Cut the slice "' + slice + '" into work packages for fresh engineers. Do not edit, write or commit anything in the repo, and do not create a worktree: the one file you write is your report. Spec: ' + spec + '. QA test plan: ' + testPlan + '. Risk: ' + risk + '. ' + readAt + '\n' +
    'Read the section of the spec for this slice and its test plan cases, then only the code you need to place the work in files. Make 1 to ' + MAX_PACKAGES + ' packages in build order (a small slice is one package). Prefer 2 or 3 packages. Merge small packages that share files or ideas, because every package costs a fresh engineer that reads its files again. Each package owns a group of files that no other package changes, with its acceptance criteria ids and test case ids, so that every acceptance criterion and every test case of the slice is in exactly one package. Put shared building blocks (schema, types, helpers) in an early package. Mark a package "logic" when it holds rules, data, access checks, money, auth, RBAC, audit, scripts or APIs, and "simple" when it is mechanical work only: deleting retired code and its tests, copy and message texts, renames, fixtures, or updating E2E specs to a changed page. When in doubt, mark it logic. The kind is for the report only. Set "critical" to true only for a package that holds ' + criticalList + '; set it to false for every other package. On a high-risk slice a critical package runs on Opus and every other package runs on Sonnet, so mark critical only what must be: when in doubt about a package that holds one of these items, mark it critical. Give each package a "read" list: the headings or line ranges of the spec that it needs, the ids of its test plan cases, and the code files it must read (with line ranges for a long file). Its engineer reads only that list and the files it changes, and never the whole spec, so make the list complete and short. Give each package a brief of a few sentences: what to build and what the next packages need from it. Put decisions that every package must follow (names, shared helpers, the order of migrations) in sharedNotes.\n' +
    'Escapes: read the table Ledger of .claude/data/escapes.md the same way, if the file exists. A row that names a check and has no Check PR is open, and its Gate is an open escape kind. For each open kind that this slice can meet (for example E2E layout for a new or changed table, card or width target, or seed parity for a new or changed test seed), put that check in the brief of the package that owns the files. In sharedNotes, add one line "Escape kinds covered: " with each kind you covered, its package id and its check, or "Escape kinds covered: none" when no open kind applies.\n' +
    (risk === 'high' ? '' : 'If the slice touches ' + criticalList + ', set escalate true with the reason and return no packages.\n') +
    'Report (the one file you write): write the plan with your reasons (what you read, why this cut, the escape kinds) to ' + reportFile('plan') + '. Make its folder with mkdir -p ' + reportsDir + '. It is outside the repo. Return the plan in the schema in full, as before, because the workflow builds the briefs of the engineers from it, and set report to the path of that file.\n' +
    'Token discipline: do not read whole ADRs or whole directories; read the files you need to name, by line range. Keep tool output short. Never print secrets. Short simple sentences. Never use the em dash or en dash.',
    { label: 'plan ' + slice, phase: 'Plan', agentType: 'ork-engineer', model: 'opus', effort: 'high', schema: planSchema }
  )
  checkReport(plan, reportFile('plan'), 'the planner')
  if (!plan) {
    log('The planner failed.')
    return finish({ product, reports: reportsDir, risk: riskInfo, worktree: null, branch: null, gates: null, judge: null, rounds: 0, error: 'plan failed' })
  }
  if (plan.escalate && risk !== 'high') {
    log('Planner asked to ESCALATE: ' + plan.escalateReason)
    return finish({ product, reports: reportsDir, risk: riskInfo, worktree: null, branch: null, gates: null, judge: null, rounds: 0, escalate: true, escalateReason: plan.escalateReason, plan: compactPlan(plan) })
  }
  const pkgs = Array.isArray(plan.packages) ? plan.packages : []
  if (pkgs.length === 0 || pkgs.length > MAX_PACKAGES) {
    log('The plan has ' + pkgs.length + ' packages; it must have 1 to ' + MAX_PACKAGES + '.')
    return finish({ product, reports: reportsDir, risk: riskInfo, worktree: null, branch: null, gates: null, judge: null, rounds: 0, error: 'plan has ' + pkgs.length + ' packages', plan: compactPlan(plan) })
  }
  planFiles = [...new Set(pkgs.flatMap((p) => (Array.isArray(p.files) ? p.files : [])).filter((file) => typeof file === 'string' && file !== ''))].sort()
  log('Plan: ' + pkgs.map((p) => p.id + ' ' + p.kind + (p.critical ? ' critical' : '')).join(', '))

  phase('Build')
  const planSummary = pkgs.map((p) => '- ' + p.id + ' (' + p.kind + (p.critical ? ', critical' : '') + '): ' + p.title + '. Files: ' + (p.files || []).join(', ')).join('\n')
  // Opus only where it matters: on a high-risk slice a critical package runs on Opus, every other package on
  // Sonnet. A Sonnet package that meets critical logic stops, and the package runs again on Opus. The names are old: simpleRule
  // is for a package that is not critical, in a high-risk slice.
  const highRule = 'This slice is HIGH risk and the planner marked your package critical (' + criticalList + '). You run on Opus. Be extra careful: idempotency, access checks on every route, audit entries, ' + P.careful + '.\n'
  const simpleRule = 'This slice is HIGH risk, but the planner did not mark your package critical. You run on Sonnet. If you find critical logic to write (' + criticalList + '), set escalate true with the reason and stop without writing code: the package then runs again on Opus.\n'
  const normalRule = 'If your package touches critical logic (' + criticalList + '), set escalate true with the reason, and stop without writing code.\n'
  // The engineer reads only the reading list of its package
  const readRule = (p) => Array.isArray(p.read) && p.read.length > 0
    ? 'Reading list: read only these items and the files you change: ' + p.read.join('; ') + '. Do not read the whole spec or the whole test plan. If the list lacks something you truly need, read only that part and name it in your notes.'
    : 'Your package has no reading list: read only the section of the spec that holds your acceptance criteria, the test cases of your package and the files you need. Do not read the whole spec or the whole test plan.'
  // A package in the result: its summary without the worktree, the branch and the notes for the next packages
  const packageEntry = (p, result) => Object.assign(
    { id: p.id, report: result.report, testsAdded: result.testsAdded, gateResults: result.gateResults, openRisks: result.openRisks },
    result.escalate ? { escalate: true, escalateReason: result.escalateReason } : {}
  )
  const notes = []
  const earlierReports = []
  const packageResults = []
  let worktree = null
  let builtBranch = branch
  for (let i = 0; i < pkgs.length; i++) {
    const p = pkgs[i]
    const packageFile = (onOpus) => reportFile('build-' + (i + 1) + '-' + p.id + '-' + (onOpus ? 'opus' : 'sonnet'))
    // Every label of a run is unique, so resumeFrom names one step: the rerun of a package on Opus is
    // 'build <id> <slice> on Opus'
    const buildPackage = (onOpus, rerun) => {
      // The first call makes the worktree. Every later call, a rerun on Opus of the first package included, works in it.
      const fresh = worktree === null
      const where = fresh
        ? gitStart + 'Work in your own git worktree and branch. Set it up as the environment line below says.\n'
        : 'Work only in the existing worktree ' + worktree + ' on the branch ' + builtBranch + ': cd into it first. If the path does not exist, stop and report. Check with git status and git branch --show-current that the tree is clean and on that branch; if not, stop and report. The earlier work set up the environment and committed.\n'
      return ask(
        productLine + 'Build work package ' + p.id + ' (' + (i + 1) + ' of ' + pkgs.length + ') of the slice "' + slice + '": ' + p.title + '. Spec: ' + spec + '. QA test plan: ' + testPlan + '. Risk: ' + risk + '.\n' +
        where +
        'The planner cut the slice into these packages, in build order:\n' + planSummary + '\n' +
        'Your package: ' + JSON.stringify(p) + '\n' +
        (plan.sharedNotes ? 'Shared notes from the planner: ' + plan.sharedNotes + '\n' : '') +
        (notes.length ? 'Notes from the earlier packages:\n' + notes.join('\n') + '\n' + 'The full reports of the earlier packages: ' + earlierReports.join(', ') + '.\n' : '') +
        'Build only your package: its files, its acceptance criteria and its test cases, with the case ids in the test names. Do not change the files of another package; if your package truly needs a change there, make the smallest change and say so in your notes. ' + readRule(p) + ' Run npm test, npm run lint and npx tsc --noEmit, and the db test files you changed, before you hand back. Commit your work on the branch before you hand back, in small commits with clear messages. Return a short summary: the worktree path, the branch, the case ids of the tests you added, the gate results in one line, the open risks in a few short items, and notes for the next packages (names you made, helpers to reuse, anything they must know) in at most 1000 characters. The files you changed, the commits and the details go in your report file.\n' +
        reportRule(packageFile(onOpus)) + '\n' +
        (risk === 'high' ? (onOpus ? highRule : simpleRule) : normalRule) +
        engRulesHead + (Array.isArray(p.read) && p.read.length > 0 ? leanForList : lean),
        Object.assign(
          { label: 'build ' + p.id + ' ' + slice + (rerun ? ' on Opus' : ''), phase: 'Build', agentType: 'ork-engineer', model: onOpus ? 'opus' : 'sonnet', effort: 'high', schema: packageSchema },
          fresh ? { isolation: 'worktree' } : {}
        )
      )
    }
    const onOpus = risk === 'high' && p.critical === true
    let lastOnOpus = onOpus
    let result = checkReport(await buildPackage(onOpus, false), packageFile(onOpus), 'package ' + p.id)
    if (result && result.escalate && risk === 'high' && !onOpus) {
      log('Package ' + p.id + ' asked for Opus: ' + result.escalateReason + '. It runs again on Opus.')
      if (worktree === null && result.worktree) {
        worktree = result.worktree
        builtBranch = result.branch || branch
      }
      lastOnOpus = true
      result = checkReport(await buildPackage(true, true), packageFile(true), 'package ' + p.id + ' on Opus')
    }
    if (!result) {
      log('Package ' + p.id + ' failed.')
      return finish({ product, reports: reportsDir, risk: riskInfo, worktree, branch: builtBranch, gates: null, judge: null, rounds: 0, error: 'package ' + p.id + ' failed', plan: compactPlan(plan), packages: packageResults })
    }
    if (result.escalate) {
      log('Package ' + p.id + ' asked to ESCALATE: ' + result.escalateReason)
      return finish({ product, reports: reportsDir, risk: riskInfo, worktree: worktree || result.worktree || null, branch: builtBranch || result.branch || null, gates: null, judge: null, rounds: 0, escalate: true, escalateReason: result.escalateReason, plan: compactPlan(plan), packages: packageResults.concat([fit(packageEntry(p, result), 'package ' + p.id)]) })
    }
    if (worktree === null) {
      worktree = result.worktree
      builtBranch = result.branch
    }
    if (branch && result.branch !== branch) {
      log('Warning: package ' + p.id + ' returned the branch ' + result.branch + ', not the requested ' + branch + '. Check it before you push.')
    }
    // The next package reads the uncut notes, and the path of the full report
    notes.push(p.id + ': ' + (result.notes || 'no notes'))
    earlierReports.push(p.id + ' ' + (typeof result.report === 'string' ? result.report : packageFile(lastOnOpus)))
    packageResults.push(fit(packageEntry(p, result), 'package ' + p.id))
  }
  build = { worktree, branch: builtBranch, plan: compactPlan(plan), packages: packageResults }
}

// Risk paths. After the last package (after the judge fix in fix mode) one cheap node lists the paths of the diff
// with scripts/github/diff-paths.mjs, and this code matches them with the critical classes of the product row. A critical class,
// or a failed path check, raises the risk of the judge and of the gate fix check to high. The engineers, the planner and the
// escalation keep the risk the run was given: the raise comes after the build.
// A glob: ** spans any depth (also none), * stays inside one segment, every other character is literal (a paren too)
function globMatch(glob, file) {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      i += 1
      if (glob[i + 1] === '/') {
        i += 1
        out += '(?:.*/)?'
      } else out += '.*'
    } else if (c === '*') out += '[^/]*'
    else out += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + out + '$').test(file)
}
// The node returns the raw JSON line of diff-paths.mjs as one string, output. The code parses it and checks it.
const pathsSchema = {
  type: 'object',
  properties: { output: { type: 'string' }, report: { type: 'string' } },
  required: ['output', 'report'],
}
// The hash that scripts/github/diff-paths.mjs prints for the sorted list (a copy of its listHash: a test keeps them equal).
// The code recomputes the count and the hash from the list in the line it got . The node no longer copies the
// list by hand, but a line that was cut on the way still fails the parse or the checks.
function listHash(files) {
  const text = files.join('\n')
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0')
}
// The files that match each class: { money: [...], ... } with the classes that matched only
const criticalMatches = (files) => {
  const found = {}
  for (const name of Object.keys(P.critical)) {
    const hits = files.filter((file) => P.critical[name].some((glob) => globMatch(glob, file)))
    if (hits.length > 0) found[name] = hits
  }
  return found
}
// The default call is the risk path check of the run. The light round reads the paths since the judged commit with the same node.
const readRiskPaths = async (opt = {}) => {
  const range = opt.range || (base || 'origin/main') + '...HEAD'
  const command = 'node scripts/github/diff-paths.mjs ' + range
  const label = opt.label || 'risk paths'
  const phaseName = opt.phase || 'Risk paths'
  const reportName = opt.report || 'risk-paths'
  phase(phaseName)
  let answer = null
  try {
    answer = checkReport(await ask(
      (opt.intro || 'Risk paths of the diff. ') + 'Run exactly this in the directory ' + build.worktree + ', and no other command except mkdir -p ' + reportsDir + ' for the folder of your report file (this brief allows these commands): unset NODE_OPTIONS; ' + command + '\n' +
      'It prints one JSON line and exits with 0 or 2: {"range":"...","count":<n>,"hash":"...","files":["..."]} on 0, and {"error":"..."} on 2. Return that JSON line exactly as the command printed it, as the one string field output: do not parse it, do not count the files, do not shorten the list, do not change a character, and add no text. Return the path of your report file as report. Change nothing. If it prints no JSON line, return an empty string as output, and put its error text in your report file. Never print a secret. ' +
      'Report (the one file you write): write your full report to ' + reportFile(reportName) + ': the command, its exit code and its JSON line. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters, with report set to the path of that file.',
      { label: label, phase: phaseName, agentType: 'gate-runner', model: 'haiku', effort: 'low', schema: pathsSchema }
    ), reportFile(reportName), 'the path check')
  } catch (error) {
    log('The risk paths agent threw: ' + String(error && error.message ? error.message : error))
  }
  if (!answer || typeof answer !== 'object' || typeof answer.output !== 'string' || answer.output.trim() === '') return { files: null, error: 'no line of paths came back' }
  let line = null
  try {
    line = JSON.parse(jsonTextOf(answer.output))
  } catch {
    return { files: null, error: 'the line of diff-paths did not parse' }
  }
  if (!line || typeof line !== 'object' || Array.isArray(line)) return { files: null, error: 'the line of diff-paths is not an object' }
  if (typeof line.error === 'string' && line.error !== '') return { files: null, error: line.error }
  if (!Array.isArray(line.files) || !line.files.every((file) => typeof file === 'string')) return { files: null, error: 'no list of paths came back' }
  // A list that was cut or changed on the way fails the check: the count and the hash must match the files 
  if (line.count !== line.files.length) return { files: null, error: 'the count ' + line.count + ' does not match the ' + line.files.length + ' paths that came back' }
  if (line.hash !== listHash(line.files)) return { files: null, error: 'the hash of the paths that came back does not match the hash of the script' }
  return { files: line.files, error: null, head: typeof line.head === 'string' ? line.head : null }
}
// The light fix round. The code decides, never a model, from the answers of nodes that run scripts and return their raw
// line. Before the engineer: the run has no risk high, and every severity of the "fix" list is LOW (lightFromTriage). After the engineer:
// the paths since the judged commit hold no critical class and the path check worked (lightPathRefusal), and the effective risk of the
// slice (the normal base...HEAD read) is not high. Any refusal means the full path, with the reason in the result (lightRefused).
//
// The gates 6 and 7 are skipped only when EVERY changed path is on this list of known non-build paths. A path that is on no list, known
// or unknown, makes the build gates run. The list: docs, root Markdown files, .claude except the workflows, .github, .githooks, e2e, specs,
// scripts/github, and the test files by the test file patterns of the repo (the ledger tsv files are under .claude/data).
const NON_BUILD_PATHS = [/^docs\//, /^[^/]+\.md$/, /^\.claude\/(?!workflows\/)/, /^\.github\//, /^\.githooks\//, /^e2e\//, /^specs\//, /^scripts\/github\//, /\.(?:test|spec)\.(?:ts|tsx|mjs|js)$/]
// Gate 1 is the advisory audit: it reads the manifests and lockfiles of the app and of server-deps (scripts/check-advisories.mjs), and its own script and exception list
const ADVISORY_INPUTS = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'server-deps/package.json', 'server-deps/package-lock.json', 'scripts/check-advisories.mjs', 'scripts/advisory-exceptions.json']
const lightFactsOf = (files) => ({
  count: files.length,
  buildNeeded: files.some((file) => !NON_BUILD_PATHS.some((pattern) => pattern.test(file))),
  packageChanged: files.some((file) => ADVISORY_INPUTS.includes(file)),
})
const lightPathRefusal = (touched) => {
  if (touched.files === null) return 'the path check since ' + fix.judgedHead + ' failed (' + touched.error + ')'
  if (!isSha(touched.head)) return 'the path check since ' + fix.judgedHead + ' gave no head commit'
  const hits = criticalMatches(touched.files)
  const names = Object.keys(hits)
  if (names.length === 0) return null
  return 'the diff since ' + fix.judgedHead + ' touches critical paths: ' + names.map((name) => name + ' (' + hits[name].slice(0, 3).join(', ') + (hits[name].length > 3 ? ', and ' + (hits[name].length - 3) + ' more' : '') + ')').join('; ')
}
const readLightPaths = (label) => readRiskPaths({
  range: fix.judgedHead + '..HEAD',
  label,
  phase: 'Light fix round',
  report: safeName(label),
  intro: 'Paths of the diff since the judged commit, for the light round. ',
})
// The light path ends: the rest of the round takes the full path. The reason goes into the result.
const endLight = (reason) => {
  lightOn = false
  lightRefused = reason
  log('The light path ends: ' + reason + '. The round takes the full path from here.')
}
// The risk of a diff: the paths that match a critical class, or a failed path check, raise the risk of the judge and of the gate fix check to high
const applyTouched = (touched) => {
  if (touched.files === null) {
    riskInfo.reasons.push('the path check failed (' + touched.error + ')')
  } else {
    riskInfo.paths = criticalMatches(touched.files)
    for (const name of Object.keys(riskInfo.paths)) riskInfo.reasons.push('the diff touches ' + name + ' paths (' + riskInfo.paths[name].slice(0, 3).join(', ') + (riskInfo.paths[name].length > 3 ? ', and ' + (riskInfo.paths[name].length - 3) + ' more' : '') + ')')
  }
  riskInfo.effective = risk === 'high' || riskInfo.reasons.length > 0 ? 'high' : 'normal'
  if (riskInfo.effective === 'high' && risk !== 'high') log('Risk raised to high: ' + riskInfo.reasons.join('; '))
}
let lightFacts = null
// The commit of the last path read of the light round: the gates must report the same head, on a clean tree
let lightHead = null
if (lightOn) {
  const since = await readLightPaths('light paths')
  const refusal = lightPathRefusal(since)
  if (refusal === null) {
    lightFacts = lightFactsOf(since.files)
    lightHead = since.head
  } else {
    endLight(refusal)
  }
}
// The normal risk read (base...HEAD) runs in every run: riskInfo says what the whole slice touches, also on the light path
const touchedAll = await readRiskPaths({ phase: 'Risk paths' })
applyTouched(touchedAll)
// The changed paths of the slice, for the review lanes: null when the path check failed
const changedFiles = touchedAll.files
if (lightOn && riskInfo.effective === 'high') endLight('the effective risk of the slice is high (' + riskInfo.reasons.join('; ') + ')')
let effectiveRisk = riskInfo.effective
let riskReason = riskInfo.reasons.length > 0 ? ' (' + riskInfo.reasons.join('; ') + ')' : ''
// The judge of the first review runs on this path: a later switch to the full path does not change it
const lightRound = lightOn

// The gates and the judge run at the same time. The judge reads the commit it finds at its start, and the gate
// runner records the same commit as head before the first gate. A gate fix round commits after that, so a short check
// reviews the gate fix commits alone, in the phase Gate fix check below.

// Gate 3 outlives one shell call and dies with the agent's turn if left in the background. A Monitor notice
// never reaches a workflow agent after its turn ends, so the wait is a foreground poll under the 600 s shell limit.
// Gate 3 runs through scripts/github/run-db-gate.mjs. The script writes a line to the log as each test file starts
// and ends, stops a hung test file by itself (SIGTERM to its worker after 15 minutes without a new line, then a line
// HUNG <file>) and writes EXIT=<code> last. The brief gives the log path, so the runner never chooses one. The path is outside
// the repo tree, and it holds the name of the worktree and the round: two runs at the same time have two worktrees, so they
// never share a path, and every round keeps its own log. A fix run reuses the worktree of the build run, so its first round
// meets the log of the build run: the runner removes an old log first, and the script cuts it again, so no old EXIT line is read.
const gate3Dir = (String(build.worktree).split('/').filter(Boolean).pop() || 'worktree').replace(/[^A-Za-z0-9._-]/g, '-')
const gate3Log = (round) => '/tmp/orkus-gate3-' + gate3Dir + '-round' + round + '.log'
const gate3Poll = (log) => 'for i in $(seq 1 54); do grep -q "^EXIT=" ' + log + ' && break; sleep 10; done; tail -5 ' + log + '; grep "^TIME " ' + log + ' | tail -1'
// The slot wait and the leftover rule (from the test slots): a wait for a test slot is not a slow
// run, so it does not count in the 60 minutes of the run, and only the container with the pid of the VITEST line of the log
// belongs to this run. Three times a gate runner called the live container of another run a leftover.
const gate3Result = (log) => 'When the log holds the EXIT= line, run grep "^HUNG " ' + log + '. A line HUNG <file> means gate 3 is FAIL, with the note "hung in <file>": the script stopped the worker of that file, and vitest ran the other files. With no HUNG line, the code right after EXIT= decides: 0 is PASS and any other code is FAIL. Put the minutes of the EXIT line in the note of gate 3, for example "waited 3 min, ran 22 min". The script writes a line TIME waited <w> min, ran <r> min every minute, and the last line of each wait call shows the newest one. If the newest TIME line says waited 60 min or more and the log has no SLOT line, report gate 3 as BLOCKED with the note "no test slot after 60 minutes" and the last WAIT line, and stop nothing. If the newest TIME line says ran 60 min or more and the log still has no EXIT= line, report gate 3 as FAIL with the note "no EXIT line after 60 minutes", and stop nothing. When the log has no TIME line (an older gate script), count your wait calls instead: each one waits up to 9 minutes, and the 60 minutes of the run count from the SLOT line, or from the start when the log has no WAIT line. After it ends, find the test database container of your own run: run grep "^VITEST " ' + log + '. The line VITEST pid <pid> gives the pid of your vitest, and your container is named orkus-db-tests-<pid>-<time>. List only that one: docker ps --filter name=orkus-db-tests-<pid>- --format "{{.Names}}". A name in that list is a leftover of your run: report it in the note of gate 3. Never call another db test container a leftover: it belongs to another run, often a live one in another worktree. Remove none. With no VITEST line (vitest never started, or the worktree has an older gate script), report no leftover, and add the note "own container not known" when the log has START lines.'
const gate3Wait = (round) => {
  const log = gate3Log(round)
  return 'Gate 3 is the database suite (npm run test:db). It takes about 22 minutes, and one shell call waits at most 10 minutes. Run it with the gate script and this exact log path, which is fixed for this run: node scripts/github/run-db-gate.mjs --log ' + log + '. Choose no other log path. Before you start it, remove an old log of that path: rm -f ' + log + '. Start it in the background, with NODE_OPTIONS unset. The script writes one line to the log as each test file starts and ends, it stops a hung test file by itself, and its last line is EXIT=<code> waited <w> min, ran <r> min. Before vitest starts, the script takes a test slot (at most 2 db suites at once on the Mac, and 1 while a Garden run is active): while it waits it writes WAIT lines, each ending with the minutes waited so far as (waited <m> min), and the line SLOT ... taken after waiting <m> min when it has one. Then wait with this foreground shell call, with the timeout 600000: ' + gate3Poll(log) + '. Repeat that same call until the log holds the EXIT= line. Do not wait with the Monitor tool or a long sleep: the harness blocks a long sleep, and a Monitor notice never reaches you after your turn ends. Allow up to 60 minutes for the run: a hang adds up to 15 minutes before the script stops it. A wait for a test slot does not count in these 60 minutes: while the log shows WAIT lines and no SLOT line yet, allow up to 60 more minutes for the wait. Stop and kill nothing yourself: the script ends a hung file. Never end your turn while it runs: a background run dies with your turn and leaves its test database container behind. ' + gate3Result(log) +
    ' If the directory has no scripts/github/run-db-gate.mjs (a worktree made before the script existed), start (npm run test:db > ' + log + ' 2>&1; echo "EXIT=$?" >> ' + log + ') instead and wait the same way, with no WAIT lines: nothing then stops a hang, so add "no hang watchdog" to the note.'
}

// Gate 3 by impact: the db tests that the changes since the judged commit (fix mode) or since the
// merge base with the base ref (build mode) affect. The range grows with every gate fix commit, so a later round runs the same
// rule on everything since its start. The build range has three dots, from the merge base: the remote refs are shared by all
// worktrees, so the base ref can move during a build, and two dots would add the files of other slices.
const impactRange = fix ? fix.judgedHead + '..HEAD' : base ? base + '...HEAD' : null
const impactSince = fix ? fix.judgedHead : base
// in a gate fix round gate 3 starts at the head of the last round in which gate 3 PASSED, as fix mode starts at the judged
// commit. Only a PASS moves the start: a FAIL, a BLOCKED or a SKIPPED gate 3 leaves it. A SKIPPED round proved no test, so the
// earlier PASS stays the start (the range then holds more, never less). With no PASS yet the range stays as above.
let gate3Pass = null
const gate3From = () => (gate3Pass ? { range: gate3Pass.head + '..HEAD', since: gate3Pass.head, note: ' (gate 3 passed on ' + gate3Pass.head + ' in round ' + gate3Pass.round + ')' } : { range: impactRange, since: impactSince, note: '' })
const noteGate3Pass = (answer, round) => {
  if (!impactRange || !answer || typeof answer !== 'object' || !Array.isArray(answer.gates) || !isSha(answer.head)) return
  // A dirty tree (or no status at all) means that gate 3 may have run on an edit that no commit holds: the start stays
  if (typeof answer.treeStatus !== 'string' || answer.treeStatus.trim() !== '') return
  const gate = answer.gates.find((g) => g && g.number === 3)
  if (gate && gate.result === 'PASS') gate3Pass = { head: answer.head, round }
}
const gate3Impact = (round) => {
  if (!impactRange) return ''
  const log = gate3Log(round)
  const from = gate3From()
  return 'Gate 3 runs by impact in this run. Before gate 3, run in that directory, with NODE_OPTIONS unset: node scripts/github/db-tests-by-impact.mjs ' + from.range + '. Add no flag. On success it prints ALL, or NONE, or one db test path per line, and nothing else. (1) ALL: the full suite is needed (a database foundation changed, or more than half of the db tests are affected), so gate 3 is the full suite. ' + gate3Wait(round) +
    ' (2) NONE: no db test is affected. Do not run gate 3. Report it as SKIPPED, with the note "no db test is affected by the changes since ' + from.since + from.note + '". (3) A list of paths: gate 3 is only those files. Write the printed paths, one per line and exactly as printed, to the list file ' + log + '.list (use a quoted heredoc or the Write tool, so that the shell does not change names like [invoiceId]). Then run node scripts/github/run-db-gate.mjs --log ' + log + ' --list ' + log + '.list. The script reads the list file itself, and it refuses an empty list, so it never runs the whole suite by mistake. Do not type the paths into the command. Use the same log path, the same background and wait rule, and the same result rule as for the full suite: a HUNG line is FAIL with the note "hung in <file>", the code 0 right after EXIT= is PASS, and any other code is FAIL. Then compare the Test Files line of the log with the list: if vitest ran more than 10 files above the number of paths in the list, the list did not reach vitest. The gate still counts, because it ran more tests than needed, but add the note "the path list did not reach vitest: it ran <n> files". Report the command as node scripts/github/run-db-gate.mjs --list with the number of files, not the paths, and put "db tests by impact: <n> files" in the note. If the impact script fails, is missing or prints anything else, or if scripts/github/run-db-gate.mjs is missing, run the full suite as in (1). Set allPass to true only when all 9 gates are PASS: a SKIPPED gate 3 is not a PASS. This brief allows these commands besides the 9 gates: git rev-parse HEAD, git status --porcelain and the impact script.'
}

// Gate 9, the scope gate: scripts/github/ork-scope.mjs checks the range against hard rules. It needs no Docker and
// runs last, after gate 8, in every round. The range is the same as the range of gate 3 by impact: the judged commit in fix mode,
// the base with a base, origin/main with no base. The labels come only from the label node: the script decides alone if
// they make the slice flow work, so the workflow keeps only labels of a safe shape. The plan file is for build mode only: a fix
// run has no plan file of its own, the script builds its plan (see scopePlanArgs).
const SCOPE_LABEL = /^[A-Za-z0-9:._-]+$/
const scopeFrom = fix ? fix.judgedHead : base || 'origin/main'
const scopeLabels = Array.isArray(riskInfo.issueLabels) ? riskInfo.issueLabels.filter((name) => SCOPE_LABEL.test(name)) : []
const scopePlanFile = reportsDir + '/scope-plan.json'
// A fix run has no new plan: the script builds it from the plan file of the build run, when that file exists,
// and from the files that the "fix" entries of the triage file name, so a deletion that a finding asks for passes and any other
// deletion still fails.
const buildPlanFile = '/tmp/orkus/' + product + '/' + safeName(branch || slice) + '/build/scope-plan.json'
const scopePlanArgs = planFiles ? ' --plan ' + scopePlanFile : fix ? ' --build-plan ' + buildPlanFile + ' --triage ' + fix.findingsFile : ''
const scopeArgs = scopeFrom + ' HEAD' + (scopeLabels.length > 0 ? ' --labels ' + scopeLabels.join(',') : '') + scopePlanArgs
// The gate runs from the copies of the BASE commit (the whole folder scripts/github, so the script, its rules
// file and every module it imports), extracted outside the worktree, so a slice cannot relax or edit its own gate in its diff. Only when
// the base has no ork-scope.mjs (the first version of the gate) does it run the copy of the slice, and it says so on stderr.
const scopeBaseRef = base || 'origin/main'
// A project that links the flow scripts may track only its own copy of the rules file. A linked script reads the rules next to its real
// path, in the clone, so the command passes the rules of the base commit with --rules. It never takes them from the slice. Only a real file
// counts (git mode 100...): a tracked link holds a path, not rules.
// A base ref that does not resolve is BLOCKED (exit 2, a line {"error":...}), never the bootstrap: git cat-file
// also fails for an unknown ref, and the slice copy of the script must not run as if the base had no gate.
// Judge finding N2: the base copy of the script parses the flags, so a new gate 9 flag must land in the base before this command passes it.
// the JSON line of the script holds every warning and can be several thousand characters, more than the
// answer of the runner may hold. So the command itself, in code, prints a second short line after the output of the script: "ork-scope-line: "
// and the JSON of range, pass, planCount, planHash and the counts of failures and warnings. The runner copies that short line into scopeLine,
// and nothing in it grows with the number of warnings. The workflow parses it as it parses the full line.
const SCOPE_COMPACT_JS = 'const t=require("fs").readFileSync(process.argv[1],"utf8");const l=t.split(String.fromCharCode(10)).find(x=>x.startsWith("{"));if(l){const j=JSON.parse(l);console.log("ork-scope-line: "+JSON.stringify({range:j.range,pass:j.pass,planCount:j.planCount,planHash:j.planHash,failures:(j.failures||[]).length,warnings:(j.warnings||[]).length,error:j.error}))}'
const scopeCommand = 'd=$(mktemp -d) && if ! git rev-parse --verify --quiet "' + scopeBaseRef + '^{commit}" >/dev/null 2>&1; then echo \'{"error":"gate 9 blocked: the base ref ' + scopeBaseRef + ' does not resolve"}\' > "$d/out"; rc=2; ' +
  'elif git cat-file -e ' + scopeBaseRef + ':scripts/github/ork-scope.mjs 2>/dev/null; then git archive ' + scopeBaseRef + ' scripts/github | tar -x -C "$d" && node "$d/scripts/github/ork-scope.mjs" ' + scopeArgs + ' > "$d/out"' +
  '; rc=$?; else echo "bootstrap: the base has no scope gate" >&2; set --; case "$(git ls-tree ' + scopeBaseRef + ' scripts/github/ork-scope-rules.json)" in 100*) git show ' + scopeBaseRef + ':scripts/github/ork-scope-rules.json > "$d/rules.json"; set -- --rules "$d/rules.json";; esac; ' +
  'node scripts/github/ork-scope.mjs ' + scopeArgs + ' "$@" > "$d/out"; rc=$?; fi; ' +
  'cat "$d/out"; node -e \'' + SCOPE_COMPACT_JS + '\' "$d/out"; rm -rf "${d:?}"; exit $rc'
// A gate 9 PASS must show the final result line of the script. The line is checked in code (checkScopeGate).
// The line holds the range of this run (<from>...HEAD), so an old line of another run is not accepted.
const scopeRange = scopeFrom + '...HEAD'
const scopeResultLine = (range) => new RegExp('\\bork-scope: PASS, range ' + String(range).replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&') + ', \\d+ rules checked, \\d+ files\\b')
const SCOPE_RESULT_LINE = scopeResultLine(scopeRange)
const gate9Brief = () =>
  ' Gate 9 is the scope gate. It needs no Docker. Run it last, after gate 8, in every round, also when another gate failed. ' +
  (planFiles
    ? 'Before gate 9, write exactly this one line of JSON, and nothing else, to the file ' + scopePlanFile + ' (use the Write tool, or a quoted heredoc so that the shell does not change names like [invoiceId]; mkdir -p ' + reportsDir + ' first): ' + JSON.stringify({ files: planFiles }) + ' Never change that line. '
    : '') +
  'Then run in that directory, with NODE_OPTIONS unset, this exact command and no other: ' + scopeCommand + '. It prints one JSON line {"range":"...","pass":true or false,"failures":[{"rule","file","detail"}],"warnings":[{"rule","file"}],"planCount":N or null,"planHash":"..." or null} and exits 0 (pass, warnings allowed), 1 (at least one failure) or 2 (a line {"error":"..."}). After the JSON line a pass or a fail also prints one final result line that starts with "ork-scope: PASS, range ' + scopeRange + ', " or "ork-scope: FAIL, ". Copy the final result line of a PASS into the note of gate 9, as it is. Exit 0 with no such line is not a PASS: report BLOCKED. Exit 0 is PASS, exit 1 is FAIL and exit 2 is BLOCKED, with the error text as the note. For gates 1 to 8 the note says what you saw as before. A warning does not fail the gate. Report the command exactly as given. The command runs the gate from the copy of the base commit, so the slice cannot change its own rules. When it prints the line "bootstrap: the base has no scope gate" on stderr, the base had no gate: start the note of gate 9 with that text. ' +
  (planFiles
    ? 'The plan hash and count are checked in code against the JSON line: never compute them. '
    : fix
      ? 'The script builds the plan of this fix run itself, from the plan file of the build run and the triage file. '
      : 'This run has no plan file. ') +
  'After the output of the script the command prints one short line that starts with "ork-scope-line: ": the JSON of range, pass, planCount, planHash and the counts of failures and warnings. Put that short line, exactly as printed, in the field scopeLine of gate 9: it is made by code and it stays short, so it is never cut. Put the final result line, exactly as printed, in the field scopeResult. Copy each line character by character, never retype a field of it, never shorten it, never fix it. The workflow parses the short line in code (range, pass, planCount, planHash): a missing or cut line on a PASS makes gate 9 BLOCKED. In the note of gate 9 list every failure as rule: file (detail) and give only the number of warnings, never the warnings themselves. ' +
  'A gate 9 that is FAIL or BLOCKED means allPass is false.'
// The check of gate 9 in code: in build mode the plan hash and the plan count of the script must match the workflow's own
// copy of the plan. A mismatch means that the runner changed the plan file, or never ran the script on it: gate 9 is BLOCKED. A gate 9
// that is not PASS also keeps allPass false. It returns a new object: the answer of the agent stays as it came.
const checkScopeGate = (answer) => {
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.gates)) return answer
  const gate = answer.gates.find((g) => g && g.number === 9)
  if (!gate) {
    // No gate 9 means that no scope check ran: BLOCKED, like a plan hash that does not match
    const note = 'the gate runner gave no result for gate 9, the scope gate'
    log('Gate 9 is BLOCKED: ' + note)
    return { ...answer, allPass: false, gates: [...answer.gates, { number: 9, command: scopeCommand, result: 'BLOCKED', note }] }
  }
  let result = gate.result
  let note = gate.note
  const own = typeof gate.note === 'string' && gate.note !== '' ? '; ' + gate.note : ''
  // the JSON line of the script, as a raw string, is parsed here, from the first { to the last }. A missing or cut line is
  // BLOCKED. The range, pass, planCount and planHash are read from the parsed line and checked against this run.
  if (result !== 'BLOCKED') {
    let parsed = null
    try {
      let lineText = typeof gate.scopeLine === 'string' ? gate.scopeLine : ''
      // R1: a runner that pastes the whole output of the command is read from its short line: only the text after the LAST
      // "ork-scope-line: ", to the end of that line, is parsed
      const marker = lineText.lastIndexOf('ork-scope-line: ')
      if (marker !== -1) lineText = lineText.slice(marker + 'ork-scope-line: '.length).split('\n')[0]
      parsed = JSON.parse(jsonTextOf(lineText))
    } catch {
      parsed = null
    }
    let problem = null
    const lineOk = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    // A FAIL with no or a cut line stays FAIL (the fix round must run). A PASS with no valid line is BLOCKED, and so is
    // a parsed line that disagrees with this run, whatever the result is.
    if (!lineOk) {
      if (result === 'PASS') problem = 'the gate runner gave no raw JSON line of the scope gate, or the line is cut'
    } else if (parsed.range !== scopeRange) problem = 'the range of the JSON line is ' + JSON.stringify(parsed.range) + ', not ' + scopeRange
    else if (result === 'PASS' && parsed.pass !== true) problem = 'the JSON line says pass is not true'
    else if (planFiles && (parsed.planHash !== listHash(planFiles) || parsed.planCount !== planFiles.length)) {
      problem = 'plan check: the plan hash or count of gate 9 does not match the plan of this run (' + planFiles.length + ' files, hash ' + listHash(planFiles) + '; got count ' + parsed.planCount + ', hash ' + parsed.planHash + ')'
    }
    if (problem) {
      result = 'BLOCKED'
      note = 'scope line check: ' + problem + own
      log('Gate 9 is BLOCKED: ' + note)
    }
  }
  // R1: a PASS with no final result line of the script means that the script may have run nothing: BLOCKED
  if (result === 'PASS' && !SCOPE_RESULT_LINE.test(String(note || '') + '\n' + String(gate.tail || '') + '\n' + String(gate.scopeResult || ''))) {
    result = 'BLOCKED'
    note = 'the scope gate printed no final result line (ork-scope: PASS, range ' + scopeRange + ', N rules checked, M files), so it may have run nothing or ran for another range' + (typeof gate.note === 'string' && gate.note !== '' ? '; ' + gate.note : '')
    log('Gate 9 is BLOCKED: ' + note)
  }
  const allPass = answer.allPass === true && result === 'PASS'
  if (result === gate.result && allPass === answer.allPass) return answer
  return { ...answer, allPass, gates: answer.gates.map((g) => (g === gate ? { ...g, result, note } : g)) }
}

// The report of the gate runner: the summary holds the last 10 lines of a failing gate, the file the last 40
const gateReport = (round) => ' In your answer give each gate its number, command, result and a short note, and for a FAIL its last 10 lines as tail. Report (the one file you write): write your full report to ' + reportFile('gates-round' + round) + ': the table of the 9 gates with the seconds of each, and the last 40 lines of each failing gate. This brief allows mkdir -p ' + reportsDir + ' for its folder. Your answer is only the short summary, under ' + REPORT_LIMIT + ' characters, with report set to the path of that file.'
// The gates of a light round, chosen in code from the paths since the judged commit (lightFacts). Gates 2, 4, 5, 8 and 9
// always run, gate 3 runs by impact as in every fix round. Gates 6 and 7 are skipped only when every changed path is a known non-build
// path (NON_BUILD_PATHS), gate 1 only when no path is an input of the advisory audit (ADVISORY_INPUTS). A gate that is not needed is
// SKIPPED with the reason, and only then does a SKIPPED count as a pass (checkLightGates).
const lightSkipReason = (number) => {
  if (!lightOn || !lightFacts) return null
  if (number === 1 && !lightFacts.packageChanged) return 'light round: no path changed since ' + fix.judgedHead + ' is package.json, a lockfile, scripts/check-advisories.mjs or scripts/advisory-exceptions.json'
  if ((number === 6 || number === 7) && !lightFacts.buildNeeded) return 'light round: every path changed since ' + fix.judgedHead + ' is a known non-build path (docs, root Markdown, .claude, .github, .githooks, e2e, specs, scripts/github, test files)'
  return null
}
const lightGateBrief = () => {
  if (!lightOn || !lightFacts) return ''
  const skips = [1, 6, 7].filter((number) => lightSkipReason(number) !== null)
  return ' This is a LIGHT fix round: the workflow chose in code which gates run, from the paths changed since ' + fix.judgedHead + '. Run gates 2, 4, 5, 8 and 9 as always, and gate 3 by impact as the rule above says. ' +
    (skips.length > 0
      ? 'Do NOT run gate' + (skips.length > 1 ? 's ' : ' ') + skips.join(', ') + ': report ' + (skips.length > 1 ? 'each' : 'it') + ' as SKIPPED with the note that follows. ' + skips.map((number) => 'Gate ' + number + ': "' + lightSkipReason(number) + '".').join(' ') + ' '
      : '') +
    'Run every other gate (1 to 9) as always. This changes the allPass rule above: set allPass to true only when every gate you ran is PASS and every gate you skipped by this paragraph is SKIPPED, and a SKIPPED gate 3 is not a PASS. Report exactly one row for each gate. The workflow decides allPass itself, in code, from the changed paths: it never takes a skip on your word.'
}
// The check of a light round in code. allPass is computed here, from the rows, and the runner's own allPass is not used:
// each of the 9 gates has exactly one row, with a gate number that is a number from 1 to 9, and that row is PASS, or SKIPPED where the
// paths allow the skip (lightSkipReason). A gate with two rows is BLOCKED (FAIL when one of its rows failed). A needed gate with no row is
// BLOCKED, an allowed gate with no row gets a SKIPPED row with the reason, and a needed gate that the runner reported SKIPPED is BLOCKED
// (gate 7 stays SKIPPED when gate 6 failed, as in every round). The gates must have run on the commit of the last path read and on a clean
// tree: otherwise the light skips are not trusted, the allowed SKIPPED rows are BLOCKED and the round takes the full path.
// Set when the head or tree check ends the light path: the gate task then runs the gates once more, in full (N2)
let lightTrustEnded = false
const checkLightGates = (answer) => {
  if (!lightOn || !lightFacts || !answer || typeof answer !== 'object' || !Array.isArray(answer.gates)) return answer
  const valid = (gate) => !!gate && typeof gate === 'object' && Number.isInteger(gate.number) && gate.number >= 1 && gate.number <= 9
  const invalid = answer.gates.filter((gate) => !valid(gate))
  if (invalid.length > 0) log('The gate runner gave ' + invalid.length + ' row(s) with no gate number from 1 to 9 (or a number as text): they count as no result.')
  const six = answer.gates.find((gate) => valid(gate) && gate.number === 6)
  const withNote = (gate, note) => ({ ...gate, note: note + (typeof gate.note === 'string' && gate.note !== '' ? '; ' + gate.note : '') })
  const rows = []
  for (let number = 1; number <= 9; number++) {
    const found = answer.gates.filter((gate) => valid(gate) && gate.number === number)
    const reason = lightSkipReason(number)
    if (found.length === 0) {
      rows.push(reason !== null ? { number, result: 'SKIPPED', note: reason } : { number, result: 'BLOCKED', note: 'the gate runner gave no result for gate ' + number })
    } else if (found.length > 1) {
      const failed = found.find((gate) => gate.result === 'FAIL')
      rows.push(failed ? withNote(failed, 'the gate runner gave ' + found.length + ' rows for gate ' + number) : withNote({ ...found[0], result: 'BLOCKED' }, 'the gate runner gave ' + found.length + ' rows for gate ' + number))
    } else if (found[0].result === 'SKIPPED') {
      if (reason !== null) rows.push(withNote(found[0], reason))
      else if ([1, 6, 7].includes(number) && !(number === 7 && six && six.result === 'FAIL')) rows.push(withNote({ ...found[0], result: 'BLOCKED' }, 'the gate runner skipped gate ' + number + ', but the changed paths need it in a light round'))
      else rows.push(found[0])
    } else {
      rows.push(found[0])
    }
  }
  for (const row of rows) if (row.result === 'BLOCKED' && !answer.gates.includes(row)) log('Gate ' + row.number + ' is BLOCKED: ' + row.note)
  let gates = [...rows, ...invalid]
  let allPass = invalid.length === 0 && rows.every((row) => row.result === 'PASS' || (row.result === 'SKIPPED' && lightSkipReason(row.number) !== null))
  // The gates ran on the commit of the path read, on a clean tree
  const sameHead = typeof answer.head === 'string' && isSha(answer.head.trim()) && isSha(lightHead) && (answer.head.trim().startsWith(lightHead) || lightHead.startsWith(answer.head.trim()))
  const clean = typeof answer.treeStatus === 'string' && answer.treeStatus.trim() === ''
  if (!sameHead || !clean) {
    const why = !sameHead ? 'the gates ran on ' + JSON.stringify(answer.head) + ', not on ' + lightHead + ' where the paths were read' : 'the tree was not clean when the gates ran'
    gates = gates.map((row) => (row.result === 'SKIPPED' && lightSkipReason(row.number) !== null ? withNote({ ...row, result: 'BLOCKED' }, 'light skip not trusted: ' + why) : row))
    allPass = false
    lightTrustEnded = true
    endLight(why)
  }
  return { ...answer, allPass, gates }
}
const runGates = async (label, round) => {
  const checked = checkLightGates(checkScopeGate(checkReport(await ask(
    'Run the 9 gates in the directory ' + build.worktree + ' in order and report. Do not fix anything. ' + workEnv + ' FIRST, before any gate, run git rev-parse HEAD in that directory and return its output as head, then run git status --porcelain there and return its output, cut to 300 characters, as treeStatus (an empty string when the tree is clean). This brief allows these two commands. ' + (impactRange ? gate3Impact(round) : gate3Wait(round)) + lightGateBrief() + gate9Brief() + gateReport(round),
    { label: label, phase: 'Gates', agentType: 'gate-runner', model: 'haiku', effort: 'low', schema: gateSchema }
  ), reportFile('gates-round' + round), label)))
  noteGate3Pass(checked, round)
  return checked
}

const refsCheck = issue ? ' Also check that every commit message' + (fix ? ' after ' + fix.judgedHead : '') + ' ends with "Refs #' + issue + '" and has no attribution line.' : ''
const allowlistCheck = ' Check every new line in .secrets-allowlist: the hit it allows must be safe, and its reason must be true.'
// The findings of a review in the summary: short, with the full evidence in the report file
const findingsRule = (file) => ' Do not fix. Return the verdict and the ranked findings, each with a concrete fix: give each finding an id (F1, F2 and so on), the severity, where (path:line), the problem in one or two sentences, the evidence in one short line and the fix in one sentence. ' + reportRule(file) + ' In the report file give the full evidence of each finding, and what you checked and found clean.'
// The lane judges share the tail of this line
const judgeLeanTail = ' Open another file only to confirm or rule out a specific finding. Do not read whole ADRs: the spec cites the ADR items. Batch your reads, never read a file twice, and stop when the review is complete. Keep tool output short: pipe test, lint and build output through tail or grep for FAIL, read files by line range, and never print a whole large file or a full test log. Read the product context ' + contextFile + ' once: it names the ADR range and the money rules to check.'
const judgeLean = '\nToken discipline: review the diff against the section of the spec for this slice and its test plan cases.' + judgeLeanTail
const laneLean = '\nToken discipline: review the diff of your files against the parts of the spec and the test plan cases of your lane.' + judgeLeanTail
// The judge runs while the gates run and a gate fix round may commit. It pins the commit it finds at its
// start and reads only that commit, and it never runs what the gate runner runs.
const judgePin = ' The gate runner runs the 9 gates in this directory at the same time as your review, and a gate fix round may commit on the branch while you work. You do not get the gate state: judge by reading. Read only. Do not run npm, npx, vitest, playwright, docker or a build, because they would clash with the gate runner. Use git only to read commits: git rev-parse, git show, git diff between two commits, git log and git grep at a sha. Never run git status, git add, git checkout or git stash. FIRST run git rev-parse HEAD and call that sha REVIEWED. Use REVIEWED in place of HEAD in every command, read a file with git show REVIEWED:<path>, search with git grep -n <text> REVIEWED -- <path>, and return REVIEWED as reviewedHead.'
const judgePrompt = lightRound
  ? 'Re-check the slice "' + slice + '" after a LIGHT judge fix round. Worktree ' + build.worktree + ', branch ' + build.branch + ' (read only). The earlier judge reviewed the commit ' + fix.judgedHead + '. The findings and the orchestrator\'s triage are in ' + fix.findingsFile + '. The orchestrator triaged every finding of the field "fix" as LOW, and the workflow read that file with the sha256 ' + triageSha + '. Do not take that as a fact: run shasum -a 256 on the file (this one command is allowed) and compare, read the field "fix" yourself, and raise a MEDIUM finding when the sha256 differs or when a finding of the field "fix" is not LOW by its own problem text. Check these things. (1) For each finding in the field "fix": is it fixed at its cause, and does a test or a check prove the fix (a finding of a comment, a text or a style needs no new test)? (2) Review git diff ' + fix.judgedHead + '..HEAD and git log ' + fix.judgedHead + '..HEAD inside that directory for NEW problems: a fix that changes behavior beyond the finding it fixes, a test or an assertion that was weakened, skipped or deleted, a type or lint rule that was loosened (any, ts-ignore, eslint-disable), an access check, an audit entry or a money rule that was removed or bypassed, and a new secret. A change in a file that no finding names is a MEDIUM finding. Does the diff hold anything NEW of MEDIUM or higher? (3) Do not re-raise a finding of the field "noChange" unless its reason is wrong, and do not re-review the rest of the slice. Spec: ' + spec + '. Test plan: ' + testPlan + '. Risk: ' + effectiveRisk + riskReason + '.' + judgePin + refsCheck + allowlistCheck + ' Severity: HIGH blocks the merge or breaks security, money or an accepted ADR; MEDIUM will cause rework or a bug; LOW is polish. A finding of MEDIUM or higher makes the verdict NEEDS FIXES. Verdict APPROVED only if no HIGH or MEDIUM finding remains.' + findingsRule(reportFile('re-check')) + judgeLean
  : fix
  ? 'Re-check the slice "' + slice + '" after a judge fix round. Worktree ' + build.worktree + ', branch ' + build.branch + ' (read only). The earlier judge reviewed the commit ' + fix.judgedHead + '. The findings and the orchestrator\'s triage are in ' + fix.findingsFile + '. (1) For each finding in the field "fix": is it fixed at its cause, and does a test prove it? (2) Review git diff ' + fix.judgedHead + '..HEAD and git log ' + fix.judgedHead + '..HEAD inside that directory for NEW problems that the fixes introduced. (3) Do not re-raise a finding of the field "noChange" unless its reason is wrong; then say why. Do not re-review the rest of the slice. Spec: ' + spec + '. Test plan: ' + testPlan + '. Risk: ' + effectiveRisk + riskReason + '.' + judgePin + refsCheck + allowlistCheck + ' Severity: HIGH blocks the merge or breaks security, money or an accepted ADR; MEDIUM will cause rework or a bug; LOW is polish. Verdict APPROVED only if no HIGH or MEDIUM finding remains.' + findingsRule(reportFile('re-check')) + judgeLean
  : 'Review the diff of the branch ' + build.branch + ' in ' + build.worktree + ' against ' + (base ? base + ' (git diff ' + base + '...HEAD and git log ' + base + '..HEAD inside that directory; read only)' : 'its base (use git diff and git log inside that directory; read only)') + '. Slice: "' + slice + '". Spec: ' + spec + '. Test plan: ' + testPlan + '. Risk: ' + effectiveRisk + riskReason + '.' + judgePin + ' Check correctness, security, RBAC, ' + P.money + ', consistency with ADRs and app patterns, missing tests for plan cases, scope creep.' + refsCheck + allowlistCheck + findingsRule(reportFile('judge')) + judgeLean

// State of the gate task lives out here, so that an error inside the task does not lose the rounds that already ran
let gates = null
let rounds = 0
let headBeforeFix = null

// A gate fix round commits more: the paths since the judged commit are read again, so a gate that a new file needs runs, and a critical
// class turns the rest of the round to the full path (the gates run in full, the gate fix check reads with the raised risk). The light
// re-check has already read the commit before the gate fix rounds, as the judge does in a full round.
const refreshLight = async (round) => {
  const since = await readLightPaths('light paths round ' + round)
  const refusal = lightPathRefusal(since)
  if (refusal === null) {
    lightFacts = lightFactsOf(since.files)
    lightHead = since.head
    return
  }
  endLight('in gate fix round ' + round + ': ' + refusal)
  // A critical class in a gate fix commit raises the risk of the gate fix check. A failed path check does too, as in every run.
  applyTouched(since)
  effectiveRisk = riskInfo.effective
  riskReason = riskInfo.reasons.length > 0 ? ' (' + riskInfo.reasons.join('; ') + ')' : ''
}
// One gate round. When the head or tree check ended the light path, the light skips were not trusted (their rows are BLOCKED), so the gates
// run once more, in full: gates 1, 6 and 7 then get a real result. The second run is a full run and cannot end a light path again.
const gateRound = async (label, round) => {
  lightTrustEnded = false
  const first = await runGates(label, round)
  if (!lightTrustEnded) return first
  log('The gates run again in full, because the light skips were not trusted.')
  return runGates(label + ' full', round + 'full')
}
const gateTask = async () => {
  gates = await gateRound('gates round 0', 0)
  headBeforeFix = gates && typeof gates.head === 'string' ? gates.head.trim() : null
  if (gates && !isSha(headBeforeFix)) log('Warning: the gate runner did not report the head as a commit sha: ' + JSON.stringify(headBeforeFix))

  while (gates && !gates.allPass && rounds < 3) {
    const failed = gates.gates.filter((g) => g.result === 'FAIL')
    if (failed.length === 0) {
      log('Only BLOCKED or SKIPPED gates remain. Stop the loop.')
      break
    }
    rounds += 1
    log('Fix round ' + rounds + ': ' + failed.length + ' gate(s) failed')
    const gateFix = checkReport(await ask(
      productLine + 'Fix these gate failures in your worktree ' + build.worktree + ' (branch ' + build.branch + '). Work only in that directory: cd into it first. Slice: "' + slice + '". Spec: ' + spec + '. Do not widen the scope. Fix the cause, not the test, unless the test is wrong. Commit the fix on that branch. The full output of each failed gate is in the report of the gate runner, ' + (typeof gates.report === 'string' ? gates.report : reportFile('gates-round' + (rounds - 1))) + '. If that file is missing, or it holds no output of a failed gate, run that gate again in the worktree to see its output. For gate 3, run only the failing db test files that its tail names, through the gate script as the rule "Database tests" below says, never the whole db suite. Failures:\n' + JSON.stringify(failed) + '\n' +
      'Return a short summary of what you fixed, and the gate results in one line. ' + reportRule(reportFile('fix-round' + rounds)) + '\n' + engRules,
      { label: 'fix round ' + rounds, phase: 'Fix loop', agentType: 'ork-engineer', model: engModel, effort: risk === 'high' ? 'high' : 'medium', schema: gateFixSchema }
    ), reportFile('fix-round' + rounds), 'fix round ' + rounds)
    if (!gateFix) {
      log('Fix agent failed in round ' + rounds)
      break
    }
    if (lightOn) await refreshLight(rounds)
    gates = await gateRound('gates round ' + rounds, rounds)
  }
  // The task says that it ran to its end: parallel() gives null for a branch that threw, so only this value means "done"
  return 'done'
}

// Build mode: Opus, high effort for a high-risk slice and medium for other risks. Fix mode: Opus with medium effort, because the re-check is narrow.
const judgeTask = async () =>
  checkReport(await ask(productLine + judgePrompt, { label: (fix ? 're-check ' : 'judge ') + slice, phase: 'Judge', agentType: 'ork-judge', model: lightRound ? 'sonnet' : 'opus', effort: !fix && effectiveRisk === 'high' ? 'high' : 'medium', schema: judgeSchema }), reportFile(fix ? 're-check' : 'judge'), fix ? 'the re-check' : 'the judge')

// The security review: a required review at the same moment as the judge, before QA. One more branch of the same parallel call.
const securityDiff = fix
  ? 'Review git diff ' + fix.judgedHead + '..HEAD and git log ' + fix.judgedHead + '..HEAD in ' + build.worktree + ' (branch ' + build.branch + ', read only): the changes since the earlier review, and what they touch. The findings and the orchestrator\'s triage are in ' + fix.findingsFile + '.'
  : 'Review the diff of the branch ' + build.branch + ' in ' + build.worktree + ' against ' + (base ? base + ' (git diff ' + base + '...HEAD and git log ' + base + '..HEAD inside that directory; read only)' : 'its base (use git diff and git log inside that directory; read only)') + '.'
const securityScope = ' Scope: access checks on every route, page and server action (lib/auth/rbac.ts), input handling (Zod, injection, XSS, uploads), secrets, data exposure to the client and in logs, money paths, privacy, and the security focus of the product context. A CRITICAL, HIGH or MEDIUM finding means NEEDS FIXES.'
const securityPrompt = 'Security review of the slice "' + slice + '", a required review next to the judge and before QA. ' + securityDiff + ' Spec: ' + spec + '.' + judgePin + securityScope + findingsRule(reportFile(fix ? 'security-re-check' : 'security')) + judgeLeanTail
const securityTask = async () =>
  checkReport(await ask(productLine + securityPrompt, { label: (fix ? 'security re-check ' : 'security ') + slice, phase: 'Security', agentType: 'ork-security', model: 'opus', effort: effectiveRisk === 'high' ? 'high' : 'medium', schema: judgeSchema }), reportFile(fix ? 'security-re-check' : 'security'), 'the security review')

// Null-safe merge. parallel() never rejects: a branch that threw is null, in place. Each branch is read by its own
// place in a list of the length that was started, and a branch that did not come back is a dead step with a name: the outcome of the
// run is then BLOCKED, never a pass. dead holds one sentence for each dead step, and the result returns it as outcome.dead.
const dead = []
const partOf = (list, at, count) => (Array.isArray(list) && list.length === count && list[at] !== undefined ? list[at] : null)
// The severity rules of the run: a CRITICAL, HIGH or MEDIUM finding blocks (the gate fix check, the light re-check and the lane merge use them)
const severityRank = (finding) => {
  const at = ['critical', 'high', 'medium', 'low'].indexOf(String(finding && finding.severity).trim().toLowerCase().split(/[^a-z]/)[0])
  return at === -1 ? 4 : at
}
const blocks = (finding) => severityRank(finding) <= 2

// Review lanes. One judge on the whole diff has one view. In a build run whose effective risk is high (the risk
// given, the label of the issue, a critical path class of the diff, or a failed path check), a splitter cuts the changed paths into 2 to
// 4 lanes by blast radius: who can reach the code, what data it touches, what it can send, charge or delete. Each lane judge gets only
// the files, the spec sections and the question of its own lane: no name, file or finding of another lane, and no text of an engineer.
// The merge is code (mergeLanes). The fix mode and the light fix mode keep their single re-check. lanes false switches the lanes off.
// The split needs the list of changed paths, so a failed path check, fewer than 2 paths, or a missing or invalid split means the single
// judge, exactly as without lanes, and the log says why.
const MAX_LANES = 4
const LANE_NAME_MAX = 40
const REST_LANE = 'rest'
const REST_QUESTION = 'No other reviewer holds these files. What is the worst thing that the changes in them can do to a user, to data or to money, and does a test prove that it cannot happen?'
const splitSchema = {
  type: 'object',
  properties: {
    lanes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          question: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          specSections: { type: 'array', items: { type: 'string' } },
        },
        required: ['name', 'question', 'files', 'specSections'],
      },
    },
    report: { type: 'string' },
  },
  required: ['lanes', 'report'],
}
// A lane judge returns the shape of the judge, and each finding has a short title: the merge compares the titles
const laneJudgeSchema = {
  ...judgeSchema,
  properties: {
    ...judgeSchema.properties,
    findings: {
      type: 'array',
      items: { type: 'object', properties: { ...judgeSchema.properties.findings.items.properties, title: { type: 'string' } }, required: ['severity', 'where', 'problem'] },
    },
  },
}
const classesOf = (file) => Object.keys(P.critical).filter((name) => P.critical[name].some((glob) => globMatch(glob, file)))
const textOr = (value) => (typeof value === 'string' ? value.trim() : '')
// The lanes of a split, checked in code: { lanes, error }. Every changed path is in at least one lane: the paths that no lane holds go
// into the lane rest. A path that is not in the diff is dropped, and so is a lane that then holds no path.
const lanesFrom = (answer, files) => {
  const refuse = (error) => ({ lanes: null, error })
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.lanes)) return refuse('no list of lanes came back')
  const known = new Set(files)
  const names = new Set()
  const lanes = []
  for (const raw of answer.lanes) {
    if (!raw || typeof raw !== 'object' || textOr(raw.name) === '' || textOr(raw.question) === '' || !Array.isArray(raw.files)) return refuse('a lane has no name, no question or no list of files')
    const name = textOr(raw.name).replace(/\s+/g, ' ').slice(0, LANE_NAME_MAX).trim()
    if (names.has(name.toLowerCase())) return refuse('two lanes have the name ' + name)
    names.add(name.toLowerCase())
    const own = [...new Set(raw.files.map(textOr).filter((path) => path !== ''))]
    const unknown = own.filter((path) => !known.has(path))
    if (unknown.length > 0) log('The lane ' + name + ' names ' + unknown.length + ' path(s) that the diff does not hold: they are dropped.')
    const kept = own.filter((path) => known.has(path)).sort()
    if (kept.length === 0) {
      log('The lane ' + name + ' holds no changed path: it is dropped.')
      continue
    }
    lanes.push({ name, question: textOr(raw.question), files: kept, specSections: (Array.isArray(raw.specSections) ? raw.specSections : []).map(textOr).filter((section) => section !== '') })
  }
  const cut = lanes.filter((lane) => lane.name.toLowerCase() !== REST_LANE)
  if (cut.length < 2 || cut.length > MAX_LANES) return refuse('the split has ' + cut.length + ' lane(s) with changed paths, and it must have 2 to ' + MAX_LANES)
  const held = new Set(lanes.flatMap((lane) => lane.files))
  const left = files.filter((path) => !held.has(path)).sort()
  if (left.length > 0) {
    log('The split left ' + left.length + ' changed path(s) in no lane: they go into the lane ' + REST_LANE + '.')
    const rest = lanes.find((lane) => lane.name.toLowerCase() === REST_LANE)
    if (rest) rest.files = rest.files.concat(left).sort()
    else lanes.push({ name: REST_LANE, question: REST_QUESTION, files: left, specSections: [] })
  }
  return { lanes, error: null }
}
const diffOf = (paths) => (base ? 'git diff ' + base + '...REVIEWED -- ' + paths : 'git diff <the base of the branch>...REVIEWED -- ' + paths)
const splitBrief = (files) =>
  productLine + 'LANE SPLIT ONLY, for the review of the slice "' + slice + '". Do not review the code and return no finding. Read only: do not edit, write or commit anything in the repo, and run no npm, npx, vitest, playwright, docker or build. The one file you write is your report. Worktree ' + build.worktree + ', branch ' + build.branch + '. ' + (base ? 'The diff is git diff ' + base + '...HEAD inside that directory.' : 'The diff is the branch against its base (git diff inside that directory).') + ' Spec: ' + spec + '. Test plan: ' + testPlan + '.\n' +
  'The changed paths of the diff, each with the critical path classes that it matches (money, auth, email, schema, flow; an empty list means none):\n' + JSON.stringify(files.map((path) => ({ path, classes: classesOf(path) }))) + '\n' +
  'Cut these paths into 2 to ' + MAX_LANES + ' review lanes. A separate reviewer gets each lane, and it sees only the files, the spec sections and the question of its lane. Cut by blast radius, not by folder: who can reach the code (a visitor, a signed in customer, staff by role, a cron job, a webhook, a bot), what data it reads or writes, and what it can send, charge or delete. Put the files of one blast radius in one lane, also when they sit in different folders: a route with its lib module, its migration and its tests. Two lanes must be able to find different problems: do not make two lanes with the same reach, the same data and the same effect. Every path is in at least one lane. A path is in two lanes only when both blast radii need it, for example a shared access helper. Give each lane: name (1 to 3 plain words, at most ' + LANE_NAME_MAX + ' characters, no two lanes with the same name); question (the one question that its reviewer must answer, about the worst thing this code can do inside that blast radius; write a question, never a suspicion that a named bug exists and never an answer); files (the paths exactly as given above); specSections (the headings or line ranges of the spec and the ids of the test plan cases that the lane needs, short and complete). To place the files you may read the diff and the headings of the spec and the test plan, by line range, and nothing else.\n' +
  'Report (the one file you write): write the split with your reasons to ' + reportFile('lane-split') + '. Make its folder with mkdir -p ' + reportsDir + '. It is outside the repo. Return the lanes in the schema in full, because the workflow builds the briefs of the reviewers from them, and set report to the path of that file.\n' +
  'Token discipline: batch your reads, never read a file twice, keep tool output short and stop when the split is done. Never print secrets. Short simple sentences. Never use the em dash or en dash.'
const laneFile = (at) => reportFile('judge-lane-' + (at + 1))
// The brief of a lane judge: facts, paths and the question of its own lane. It holds nothing of another lane and no text of an engineer.
// The risk line has no reason: the reasons of the run name paths of the whole diff, and the lane gets the classes of its own files.
const laneBrief = (lane, at) => {
  const quoted = lane.files.map((path) => "'" + path + "'").join(' ')
  const byClass = Object.keys(P.critical).map((name) => ({ name, hits: lane.files.filter((path) => classesOf(path).includes(name)) })).filter((row) => row.hits.length > 0)
  return 'Review one lane of the diff of the branch ' + build.branch + ' in ' + build.worktree + (base ? ' against ' + base : ' against its base') + ' (read only). Slice: "' + slice + '". Spec: ' + spec + '. Test plan: ' + testPlan + '. Risk: ' + effectiveRisk + '.' + judgePin +
    ' Your lane is "' + lane.name + '". It holds these files of the diff, and only these: ' + lane.files.join(', ') + '. Read their diff with ' + diffOf(quoted) + ' and their commits with git log' + (base ? ' ' + base + '..REVIEWED' : '') + ' -- ' + quoted + '.' +
    (byClass.length > 0 ? ' Critical path classes of your files: ' + byClass.map((row) => row.name + ' (' + row.hits.join(', ') + ')').join('; ') + '.' : ' None of your files matches a critical path class.') +
    (lane.specSections.length > 0 ? ' The parts of the spec and the test plan for your lane: ' + lane.specSections.join('; ') + '. Read these parts, and another part only when a finding needs it.' : ' Read the section of the spec for this slice and the test plan cases that name your files.') +
    ' The question that you must answer: ' + lane.question + ' Put your answer to it, with the evidence, first in your report file. Then check your files for correctness, security, RBAC, ' + P.money + ', consistency with ADRs and app patterns, missing tests for the plan cases of your lane, and scope creep. Other reviewers hold the other files of the diff: do not review them, and open a file outside your lane only to confirm or rule out a specific finding in your files.' +
    (at === 0 ? refsCheck : '') + (lane.files.includes('.secrets-allowlist') ? allowlistCheck : '') +
    ' Give each finding a title of at most 8 plain words that names the defect.' + findingsRule(laneFile(at)) + laneLean
}
const laneTask = (lane, at) => async () =>
  checkReport(await ask(productLine + laneBrief(lane, at), { label: 'judge lane ' + (at + 1) + ' ' + slice, phase: 'Judge', agentType: 'ork-judge', model: 'opus', effort: effectiveRisk === 'high' ? 'high' : 'medium', schema: laneJudgeSchema }), laneFile(at), 'the judge of the lane ' + lane.name)
// The merge of the lanes, in code. A lane that did not report is a finding and a dead step: the verdict is NEEDS FIXES, never APPROVED on
// a short list. Two findings are one when they name the same file, the same line and the same title (lower case, letters and digits
// only): the one with the higher severity stays, with the names of the other lanes as alsoIn. The verdict is APPROVED only when every
// lane reported, every lane said APPROVED and no finding is CRITICAL, HIGH or MEDIUM. The result has the shape of the judge result, plus
// lanes: for each lane its name, the number of its files, of its findings and of its findings that another lane also found (overlap).
const findingKey = (finding) => {
  const where = textOr(finding && finding.where)
  const match = where.match(/^(.*?):(\d+)/)
  const title = (textOr(finding && finding.title) || textOr(finding && finding.problem)).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return (match ? normalPath(match[1]) + ':' + match[2] : normalPath(where) + ':') + '|' + title
}
const mergeLanes = (lanes, answers) => {
  const rows = lanes.map((lane, at) => {
    const answer = Array.isArray(answers) && answers.length === lanes.length ? answers[at] : null
    const reported = !!answer && typeof answer === 'object' && Array.isArray(answer.findings) && (answer.verdict === 'APPROVED' || answer.verdict === 'NEEDS FIXES')
    return { lane, at, answer: reported ? answer : null, keys: new Set() }
  })
  const kept = []
  const byKey = new Map()
  for (const row of rows) {
    const name = row.lane.name
    if (!row.answer) {
      log('BLOCKED: the judge of the lane ' + name + ' did not report, so ' + row.lane.files.length + ' file(s) of the diff have no review.')
      dead.push('lane ' + name + ' did not report')
      kept.push({ finding: { id: 'L' + (row.at + 1) + '-DEAD', severity: 'HIGH', where: 'lane ' + name, problem: 'lane ' + name + ' did not report', evidence: row.lane.files.length + ' file(s) of the diff have no review; the report file of the lane would be ' + laneFile(row.at), fix: 'Resume the run so that this lane runs again, or review its files by hand, before any merge.', lane: name, from: 'workflow' } })
      continue
    }
    row.answer.findings.forEach((raw, n) => {
      const finding = Object.assign({}, raw, { id: 'L' + (row.at + 1) + '-' + (textOr(raw && raw.id) || 'F' + (n + 1)), lane: name })
      const key = findingKey(finding)
      row.keys.add(key)
      const first = byKey.get(key)
      if (!first) {
        const item = { finding, seen: [name] }
        byKey.set(key, item)
        kept.push(item)
        return
      }
      // The same finding again: the higher severity stays, and every lane that found it is named
      if (!first.seen.includes(name)) first.seen.push(name)
      if (severityRank(finding) < severityRank(first.finding)) first.finding = finding
    })
  }
  const findings = kept
    .map((item) => {
      const others = (item.seen || []).filter((other) => other !== item.finding.lane)
      return others.length > 0 ? Object.assign({}, item.finding, { alsoIn: others }) : item.finding
    })
    .sort((a, b) => severityRank(a) - severityRank(b))
  const reported = rows.filter((row) => row.answer)
  const approved = reported.length === lanes.length && reported.every((row) => row.answer.verdict === 'APPROVED') && !findings.some(blocks)
  const heads = [...new Set(reported.map((row) => textOr(row.answer.reviewedHead)).filter((head) => head !== ''))]
  if (heads.length > 1) log('Warning: the lane judges read different commits: ' + heads.join(', ') + '. The result names the first one as reviewedHead.')
  const summary = rows.map((row) => ({
    name: row.lane.name,
    files: row.lane.files.length,
    findings: row.answer ? row.answer.findings.length : 0,
    overlap: [...row.keys].filter((key) => rows.some((other) => other !== row && other.keys.has(key))).length,
    reported: !!row.answer,
    verdict: row.answer ? row.answer.verdict : null,
    report: row.answer && typeof row.answer.report === 'string' ? row.answer.report : laneFile(row.at),
  }))
  log('Review lanes merged: ' + summary.map((row) => row.name + ' (' + row.files + ' files, ' + (row.reported ? row.findings + ' findings, ' + row.overlap + ' also in another lane' : 'did not report') + ')').join('; ') + '. Verdict: ' + (approved ? 'APPROVED' : 'NEEDS FIXES') + '.')
  // report is the folder of the lane reports: each lane names its own file in lanes
  return Object.assign({ verdict: approved ? 'APPROVED' : 'NEEDS FIXES' }, heads.length > 0 ? { reviewedHead: heads[0] } : {}, { findings, report: reportsDir, lanes: summary })
}
// The split runs before the gates start: one call, and only when the lanes can run
let lanePlan = null
if (!fix && effectiveRisk === 'high') {
  if (args.lanes === false) log('Review lanes are switched off (args lanes false): the single judge reviews the whole diff.')
  else if (!Array.isArray(changedFiles)) log('Review lanes need the list of changed paths, and the path check failed: the single judge reviews the whole diff.')
  else if (changedFiles.length < 2) log('Review lanes need at least 2 changed paths, and the diff has ' + changedFiles.length + ': the single judge reviews the whole diff.')
  else {
    phase('Review lanes')
    let answer = null
    try {
      answer = checkReport(await ask(splitBrief(changedFiles), { label: 'lane split ' + slice, phase: 'Review lanes', agentType: 'ork-researcher', model: 'opus', effort: 'medium', schema: splitSchema }), reportFile('lane-split'), 'the lane splitter')
    } catch (error) {
      log('The lane splitter threw: ' + String(error && error.message ? error.message : error))
    }
    const split = lanesFrom(answer, changedFiles)
    if (split.lanes) {
      lanePlan = split.lanes
      log('Review lanes: ' + lanePlan.map((lane) => lane.name + ' (' + lane.files.length + ' files)').join(', ') + '. Each lane has its own judge, and the merge is code.')
    } else {
      log('The lane split failed (' + split.error + '): the single judge reviews the whole diff, as without lanes.')
    }
  }
}

phase('Gates')
// With lanes, each lane judge is its own branch next to the gate task, so no parallel() runs inside another
const tasks = (lanePlan ? [gateTask].concat(lanePlan.map(laneTask)) : [gateTask, judgeTask]).concat([securityTask])
const parts = await parallel(tasks)
if (partOf(parts, 0, tasks.length) !== 'done') {
  log('Warning: the gates and the fix loop stopped on an error. Check the gate result before you trust it.')
  dead.push(gates
    ? 'the gates and the fix loop stopped on an error after ' + rounds + ' fix round' + (rounds === 1 ? '' : 's') + ': the gate result is the last one before the error'
    : 'the gates did not report')
  // A gate result from before the error is never a pass
  if (gates && gates.allPass === true) gates = { ...gates, allPass: false }
} else if (!gates) {
  dead.push('the gates did not report')
}
// The security review is the last branch, so the places of the gates and the judges stay as they were
let judge = lanePlan ? mergeLanes(lanePlan, lanePlan.map((lane, at) => partOf(parts, at + 1, tasks.length))) : partOf(parts, 1, tasks.length)
const securityPart = partOf(parts, tasks.length - 1, tasks.length)
// An answer with no verdict is a review that did not report
const security = securityPart && typeof securityPart.verdict === 'string' ? securityPart : null
const judgeName = fix ? 'the re-check' : 'the judge'
if (!judge) {
  log('BLOCKED: ' + judgeName + ' did not report, so the run has no verdict.')
  dead.push(judgeName + ' did not report')
}

// The security verdict joins the judge verdict. A review that did not report is a dead step and a finding of MEDIUM: the run is
// BLOCKED and the verdict is NEEDS FIXES. A verdict that is not APPROVED, or a finding of MEDIUM or above, turns APPROVED to NEEDS FIXES.
if (!security) {
  log('BLOCKED: the security review did not report, so this change has no security verdict.')
  dead.push('the security review did not report')
}
if (judge) {
  const secFindings = security
    ? (Array.isArray(security.findings) ? security.findings : []).map((f) => Object.assign({}, f, { from: 'security' }))
    : [{ severity: 'MEDIUM', where: 'the security review', problem: 'The security review did not report, so this change has no security verdict.', fix: 'Run the security review again (ork-security) on the same commit.', from: 'security' }]
  const secTurns = judge.verdict === 'APPROVED' && (!security || security.verdict !== 'APPROVED' || secFindings.some(blocks))
  if (secTurns) log('The security review did not approve: the verdict turns from APPROVED to NEEDS FIXES.')
  const own = Array.isArray(judge.findings) ? judge.findings : []
  judge = Object.assign({}, judge, {
    verdict: secTurns ? 'NEEDS FIXES' : judge.verdict,
    findings: secFindings.length > 0 ? own.concat(secFindings).sort((a, b) => severityRank(a) - severityRank(b)) : own,
  })
}

// The gate fix check: the judge reviewed the commit before the gate fix rounds, so a short Sonnet check
// reviews what the rounds committed. Its findings join the judge findings. It turns APPROVED into NEEDS FIXES only with a
// CRITICAL, HIGH or MEDIUM finding. When it fails, the gate fix commits are not reviewed, so the verdict is NEEDS FIXES.
// The severity helpers (severityRank, blocks) are above, before the lanes.

// The light re-check: a finding of MEDIUM or higher is NEEDS FIXES, in code too, so a verdict that disagrees with its own findings never passes
if (lightRound && judge && judge.verdict === 'APPROVED' && Array.isArray(judge.findings) && judge.findings.some((finding) => severityRank(finding) <= 2)) {
  log('The light re-check found a problem of MEDIUM or above: the verdict turns from APPROVED to NEEDS FIXES.')
  judge = Object.assign({}, judge, { verdict: 'NEEDS FIXES' })
}

let recheck = null
if (rounds > 0) {
  phase('Gate fix check')
  // The head that the gates first ran on. Without it the range starts further back, which reviews more and never less.
  const checkFrom = isSha(headBeforeFix) ? headBeforeFix : fix ? fix.judgedHead : base
  if (!isSha(headBeforeFix)) log('The head before the gate fix rounds is not known: the gate fix check starts at ' + (checkFrom || 'the newest commits of the branch') + '.')
  const checkScope = checkFrom
    ? 'Review only git diff ' + checkFrom + '..HEAD and git log ' + checkFrom + '..HEAD inside that directory.'
    : 'The commit before the gate fix rounds was not recorded. Use git log to find the newest commits that fix a gate failure, and review only those.'
  const checkRefs = issue ? ' Also check that every commit message in that range ends with "Refs #' + issue + '" and has no attribution line.' : ''
  recheck = checkReport(await ask(
    productLine + 'Check the gate fix commits of the slice "' + slice + '" for NEW problems. Worktree ' + build.worktree + ', branch ' + build.branch + ' (read only). The gates found failures, and ' + rounds + ' gate fix round' + (rounds > 1 ? 's' : '') + ' committed fixes. ' + checkScope + ' The judge reviewed the commit before the fixes, at the same time as the gates: do not review the rest of the slice. Look for a fix that changes behavior beyond the failure it fixes, a test or an assertion that was weakened, skipped or deleted, a type or lint rule that was loosened (any, ts-ignore, eslint-disable), an access check, an audit entry or a money rule that was removed or bypassed, and a new secret. If the range holds no commit, return APPROVED with no findings. Spec: ' + spec + '. Test plan: ' + testPlan + '. Risk: ' + effectiveRisk + riskReason + '.' + checkRefs + allowlistCheck + ' Severity: HIGH blocks the merge or breaks security, money or an accepted ADR; MEDIUM will cause rework or a bug; LOW is polish. Verdict APPROVED only if no HIGH or MEDIUM finding remains. Read only: do not run npm, npx, vitest, playwright, docker or a build, and do not write in the directory.' + findingsRule(reportFile('gate-fix-check')) + judgeLean,
    { label: 'gate fix check ' + slice, phase: 'Gate fix check', agentType: 'ork-judge', model: 'sonnet', effort: effectiveRisk === 'high' ? 'high' : 'medium', schema: judgeSchema }
  ), reportFile('gate-fix-check'), 'the gate fix check')
  if (judge) {
    let extra
    if (recheck) {
      extra = (Array.isArray(recheck.findings) ? recheck.findings : []).map((f) => Object.assign({}, f, { from: 'gate fix check' }))
    } else {
      log('The gate fix check failed: the gate fix commits are not reviewed, so the verdict is NEEDS FIXES.')
      dead.push('the gate fix check did not report')
      extra = [{ severity: 'MEDIUM', where: 'the gate fix commits', problem: 'The gate fix check did not run, so the commits of the gate fix rounds are not reviewed.', fix: 'Review git diff ' + (checkFrom || '<the commit before the fix rounds>') + '..HEAD by hand or with a judge agent, then decide.', from: 'workflow' }]
    }
    const turns = judge.verdict === 'APPROVED' && extra.some(blocks)
    if (turns) log('The gate fix check found a problem of MEDIUM or above: the verdict turns from APPROVED to NEEDS FIXES.')
    const own = Array.isArray(judge.findings) ? judge.findings : []
    // The sort is stable, so the order inside one severity stays as it was. Without new findings nothing is reordered.
    judge = Object.assign({}, judge, {
      verdict: turns ? 'NEEDS FIXES' : judge.verdict,
      findings: extra.length > 0 ? own.concat(extra).sort((a, b) => severityRank(a) - severityRank(b)) : own,
    })
  } else if (!recheck) {
    // No judge and no gate fix check: both are dead steps, each with its name
    log('The gate fix check failed: the gate fix commits are not reviewed.')
    dead.push('the gate fix check did not report')
  }
}

// The outcome of the run: BLOCKED names every step that did not report. COMPLETE says only that every step reported:
// the gates and the verdict still decide the merge.
const outcome = { state: dead.length > 0 ? 'BLOCKED' : 'COMPLETE', dead }
if (dead.length > 0) log('The run is BLOCKED: ' + dead.join('; ') + '.')

return finish(fix
  ? { outcome, product, reports: reportsDir, worktree: build.worktree, branch: build.branch, risk: riskInfo, gates: fit(gates, 'the gates'), judge: fit(judge, 'the judge'), security: fit(security, 'the security review'), recheck: fit(recheck, 'the gate fix check'), rounds, headBeforeFix, mode: 'fix', fixPath: lightEngineer ? (lightOn ? 'light' : 'light-then-full') : 'full', engineerPath: lightEngineer ? 'light' : 'full', recheckPath: lightRound ? 'light' : 'full', lightRefused, judgeFix: fit(judgeFix, 'the judge fix') }
  : { outcome, product, reports: reportsDir, worktree: build.worktree, branch: build.branch, risk: riskInfo, gates: fit(gates, 'the gates'), judge: fit(judge, 'the judge'), security: fit(security, 'the security review'), recheck: fit(recheck, 'the gate fix check'), rounds, headBeforeFix, build })
