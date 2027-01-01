export const meta = {
  name: 'ork-verify',
  description: 'Verify a build of a product (product: shop, site or billing) on Garden: QA runs the suites, ork-security does the security pass, the designer gives the final verdict with headless Playwright, then an escape review names the gate that should have caught each item. With recheck (the short path), only the check scripts of the designer run, next to the default suite result that the orchestrator passes in. With escapeReview, only the escape review runs, on the items given.',
  whenToUse: 'Run only after the orchestrator deployed the build to Garden and opened the port forward on localhost:3000. For the short path of measurable LOW and NIT items, run it with recheck after the orchestrator ran the default suite on the new build. With escapeReview it needs no Garden: run it for the new items of a narrow designer re-check that ran outside this workflow.',
  phases: [
    { title: 'QA and security', detail: 'QA runs the default suite and the plan cases; ork-security (the required security reviewer) reviews security, on its slice of the surface: the routes, the data and the permissions. In parallel. A step that does not report makes the outcome of the run BLOCKED, by name.' },
    { title: 'Designer verdict', detail: 'The designer tests as each persona on Garden, on its slice of the surface (the screens by persona, not the routes, the data and the permissions of the security pass), and returns APPROVED or NEEDS FIXES. It marks each item measurable or judgment, and for each measurable item it leaves a check script in its evidence folder, with the exact command and the pass rule.' },
    { title: 'Escape review', detail: 'One Sonnet agent (ork-qa, medium effort, read only) takes the designer items and the QA and security findings. For each item it returns the slice, the item, the severity, the gate that should have caught it and the check to add (file, test name, what it asserts), or judgment. It runs only when there is an item. The orchestrator appends the rows to the ledger in .claude/data/escapes.md.' },
    { title: 'Check scripts', detail: 'Only with recheck, the short path: one Haiku agent (gate-runner, low effort) runs the check scripts of the designer one at a time, by their exact commands, and applies each pass rule. The default suite result comes from the orchestrator. QA, the security pass, the designer and the escape review do not run.' },
    { title: 'Orphan check', detail: 'Last step of every run that ran an agent, also after a failure or an escalation: one Haiku agent (gate-runner, low effort) runs scripts/github/orphan-check.mjs of the main tree. It stops orphaned load generators found on this machine and names other orphans in the main tree and its worktrees. The result gets orphans, or null with a warning when the step failed. An arg error runs no agent and no check.' },
  ],
}

const buildSha = args.buildSha
const spec = args.spec
const testPlan = args.testPlan
// The slice or slices that this build verifies, for example 'S10 (#102)' (optional). The escape review
// names the slice of each item from it. Without it, the review takes the slice from the spec section of the item.
const slice = typeof args.slice === 'string' && args.slice.trim() !== '' ? args.slice.trim() : null
// A narrow designer re-check runs outside this workflow (docs/process/delivery-flow.md, section 9, step 12). escapeReview
// gives its new items to the escape review alone: { designer: [items], qa: [failures], security: [findings] }.
const escapeReview = args.escapeReview === undefined || args.escapeReview === null ? null : args.escapeReview
// The short path: a measurable LOW or NIT item of a designer verdict is checked again by the check that the
// designer left for it, next to the default suite, with no new designer round. The orchestrator deploys the fix round to
// Garden, runs the default suite and passes its result in. Only the check scripts run, through one Haiku agent.
//   recheck.checks: [{ item, script, command, pass }]: the item id, the path of the script, the exact command and the pass
//                   rule, as the designer gave them (the shortPath list of a full run has this shape)
//   recheck.suite:  { passed, failed, flaky, skipped, log }: the result of npm run test:e2e on this build
const recheck = args.recheck === undefined || args.recheck === null ? null : args.recheck

// The main tree of the project: the arg main, an absolute path. This file is shared by every project that links it, so it
// holds no path of its own.
const MAIN = typeof args.main === 'string' ? args.main.replace(/\/+$/, '') : ''
const mainOk = /^\/[A-Za-z0-9._\/-]+$/.test(MAIN) && !MAIN.includes('..')
// The product. Each product has a context file in the main tree, and every agent of the run except the check runner reads
// it first: the decisions and specs to read, the money and email rules, the test data rules and the facts of the test
// environment. This table holds the product specific text of the briefs. The three rows are SAMPLES (shop, site, billing):
// a project replaces them with its own products. A product whose context file is still a stub is not ready, and the run
// refuses it. Without the arg the product is the first row.
const PRODUCTS = {
  shop: {
    ready: true,
    security: 'Review the code of the shop feature (read the repo diff against the last release tag, and the routes, server actions and queries it adds). Check: access control per role and per customer (can customer A read the data, the files or the orders of customer B), signed URL lifetime, XSS in user text, upload limits, rate limits, idempotency of money paths, the audit trail, secrets in client bundles.',
    personas: 'visitor, signed in customer, staff roles',
  },
  site: {
    ready: true,
    security: 'Review the code of the site pages (read the repo diff against the last release tag, and the routes, middleware rules, server actions and queries it adds). Check: open redirects in the redirect table and the language picker; the public forms (validation, rate limits, spam, injected text in the staff mail); cookies are read on the server and never trusted as a path; the canonical and Open Graph host never comes from a request header; secrets in client bundles.',
    personas: 'a visitor on a computer, a visitor on a phone at 360 and 390 px on a slow network, a keyboard user, a screen reader user, a visitor with JavaScript off, a staff Admin, a staff Viewer',
  },
  billing: {
    ready: true,
    security: 'Review the code of the billing feature (read the repo diff against the last release tag, and the routes, server actions and queries it adds). Check: role access for each staff role, the audit trail, idempotency of payment and automation routes, no customer data in error reports or logs, no customer email capability, XSS in invoice text, secrets in client bundles.',
    personas: 'Admin, finance staff, Viewer',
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

const sources = ['designer', 'qa', 'security']
const isText = (value) => typeof value === 'string' && value.trim() !== ''
const isCount = (value) => Number.isInteger(value) && value >= 0
// A check runs on Garden only. These names belong to production (SAMPLE values: the context, the namespace and the
// host of production of the project go here), and a kubectl call with no --context dev-cluster uses the
// production context, which is the default context. Each kubectl call of a command needs its own --context dev-cluster.
// The host counts with or without https://, with a port, and in upper or lower case. A longer name that only ends like it
// (dev.app.example.com, staging-app.example.com) is another host.
const touchesProduction = (command) =>
  /prod-cluster|app-prod|(?<![A-Za-z0-9_.-])(?:www\.)?app\.example\.com\b/i.test(command) ||
  command.split(/\bkubectl\b/).slice(1).some((call) => !/^[^;&|\n]*--context[= ]dev-cluster\b/.test(call))
let argError = null
if (!mainOk) argError = 'args main must be the absolute path of the main tree of the project (letters, digits, dot, dash, underscore and slash)'
else if (!Object.keys(PRODUCTS).includes(product)) argError = 'args product must be one of ' + Object.keys(PRODUCTS).join(', ')
else if (!PRODUCTS[product].ready) argError = 'args product ' + product + ' has only a stub context file (' + contextFile + '): write the product rules there first'
else if (rowGaps(PRODUCTS[product]).length > 0) argError = 'args product ' + product + ': its row in the PRODUCTS table of this workflow is ready but lacks ' + rowGaps(PRODUCTS[product]).join(', ') + ', so a brief would read undefined'
else if (approval !== null && !(typeof approval === 'string' && approval.trim() !== '' && approval.length <= 2000)) argError = 'args approval must be a text of 1 to 2000 characters'
else if ((resumeNote === null) !== (resumeFrom === null)) argError = 'args resumeNote and resumeFrom go together'
else if (resumeNote !== null && !(typeof resumeNote === 'string' && resumeNote.trim() !== '' && resumeNote.length <= 2000)) argError = 'args resumeNote must be a text of 1 to 2000 characters'
else if (resumeFrom !== null && !(typeof resumeFrom === 'string' && resumeFrom.trim() !== '')) argError = 'args resumeFrom must be the label of a step'
else if (recheck && escapeReview) argError = 'args recheck and escapeReview do not go together'
else if (recheck !== null && (typeof recheck !== 'object' || Array.isArray(recheck))) argError = 'args recheck must be an object with checks and suite'
else if (recheck && !isText(buildSha)) argError = 'args recheck needs buildSha, the build that Garden runs'
else if (recheck && !(Array.isArray(recheck.checks) && recheck.checks.length > 0)) argError = 'args recheck.checks must list at least one check'
else if (recheck && !recheck.checks.every((check) => check && typeof check === 'object' && isText(check.item) && isText(check.command) && isText(check.pass))) argError = 'args recheck.checks: every check needs an item, a command and a pass rule'
else if (recheck && recheck.checks.some((check) => touchesProduction(check.command))) argError = 'args recheck.checks: a command names production or kubectl without --context dev-cluster; a check runs on Garden only'
else if (recheck && !(recheck.suite && typeof recheck.suite === 'object' && isCount(recheck.suite.passed) && isCount(recheck.suite.failed))) argError = 'args recheck.suite must give the default suite result, with passed and failed as whole numbers'
else if (escapeReview !== null && (typeof escapeReview !== 'object' || Array.isArray(escapeReview))) argError = 'args escapeReview must be an object with the lists designer, qa and security'
else if (escapeReview && sources.some((key) => escapeReview[key] !== undefined && escapeReview[key] !== null && !Array.isArray(escapeReview[key]))) argError = 'args escapeReview.designer, escapeReview.qa and escapeReview.security must be lists'
else if (escapeReview && !sources.some((key) => Array.isArray(escapeReview[key]) && escapeReview[key].length > 0)) argError = 'args escapeReview must hold at least one item'
if (argError) {
  log('Bad args: ' + argError)
  return { qa: null, security: null, designer: null, escapes: null, error: argError }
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
// The first line of every brief except the check runner's
const productLine = 'Product: ' + product + '. Read the product context ' + contextFile + ' first: it names the ADRs and specs to read, the money and email rules, the test data rules and the Garden facts of the product.\n'

// Compact reports. Every agent writes its full report to one file and
// returns a short summary with the path of that file. The result of the run holds only the summaries and the paths, and the
// orchestrator opens a file only when it needs it. The files of a run go to one folder outside the repo: a folder for each
// product and build, and in it one folder for each mode.
const REPORT_LIMIT = 5000
const safeName = (text) => String(text).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
const reportsDir = '/tmp/orkus/' + product + '/' + safeName('verify-' + (isText(buildSha) ? buildSha : 'no-build')) + '/' + (recheck ? 'recheck' : escapeReview ? 'escape-review' : 'full')
const reportFile = (name) => reportsDir + '/' + safeName(name) + '.md'
const reportRule = (file) => 'Report (the one file you write outside the repo): write your full report to ' + file + ': the evidence, the command output, the long lists and the reasons. Make its folder with mkdir -p ' + reportsDir + '. It is outside the repo, so it is never committed. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters in all: short sentences, ids and paths in the lists, and report set to the path of that file. The orchestrator opens the file only when it needs the detail.'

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

const rules = 'Rules: Garden only, kubectl only with --context dev-cluster. No production, no gcloud, no commits. Never use the Playwright MCP browser tools; use the Playwright test runner or your own headless scripts. No large aggregate queries on Garden Postgres. AI text tests use the x-e2e-text-fixture header (Garden can hold a real key of an AI service). Never print secrets. No customer data or client IPs in reports. Unset NODE_OPTIONS before node. Short simple sentences. Never use the em dash or en dash. Token discipline: work from the spec and the named files. Open an ADR item only when the spec cites it and you need the detail. Batch your reads in one step when you can, never read a file twice, and stop as soon as the work is done. Keep tool output short: pipe test, lint and build output through tail or grep for FAIL, read files by line range, and never print a whole large file or a full test log.'

const qaSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'NEEDS FIXES', 'BLOCKED'] },
    passed: { type: 'number' },
    failed: { type: 'number' },
    flaky: { type: 'number' },
    skipped: { type: 'number' },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          caseId: { type: 'string' },
          kind: { type: 'string' },
          steps: { type: 'string' },
          expected: { type: 'string' },
          actual: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['caseId', 'actual'],
      },
    },
    report: { type: 'string' },
  },
  required: ['verdict', 'passed', 'failed', 'report'],
}
const secSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVED', 'NEEDS FIXES'] },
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
        },
        required: ['severity', 'where', 'problem'],
      },
    },
    report: { type: 'string' },
  },
  required: ['verdict', 'findings', 'report'],
}
const designerSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVED', 'NEEDS FIXES'] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          severity: { type: 'string' },
          // measurable (a script decides it with a fixed rule) or judgment (only a person can judge it)
          kind: { type: 'string', enum: ['measurable', 'judgment'] },
          page: { type: 'string' },
          steps: { type: 'string' },
          expected: { type: 'string' },
          evidence: { type: 'string' },
          // For a measurable item: the check that the designer left in its evidence folder
          check: {
            type: 'object',
            properties: {
              script: { type: 'string' },
              command: { type: 'string' },
              pass: { type: 'string' },
            },
            required: ['script', 'command', 'pass'],
          },
        },
        required: ['id', 'severity', 'kind', 'page', 'steps'],
      },
    },
    evidencePaths: { type: 'array', items: { type: 'string' } },
    report: { type: 'string' },
  },
  required: ['verdict', 'items', 'report'],
}
const checkSchema = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          item: { type: 'string' },
          command: { type: 'string' },
          exitCode: { type: 'number' },
          result: { type: 'string', enum: ['PASS', 'FAIL', 'BLOCKED'] },
          tail: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['item', 'result'],
      },
    },
    report: { type: 'string' },
  },
  required: ['results', 'report'],
}

// The escape review. Every item found on Garden passed the build gates, so the gates missed it. One read
// only agent names the gate that should have caught each item and the check to add, and the orchestrator appends the rows
// to the ledger in .claude/data/escapes.md. The gates match the table of gates in that file.
const GATES = ['unit', 'route', 'db', 'api', 'E2E default', 'E2E layout', 'seed parity', 'lint', 'spec text', 'judgment']
const gateGuide = 'unit: a lib or component test in npm test (gate 2), *.test.ts or *.test.tsx. route: a route handler test, *.route.test.ts, or *.route.db.test.ts in the db suite. db: a db test, *.db.test.ts (gate 3). api: an E2E API spec on Garden, e2e/**/*-api.spec.ts. E2E default: a browser case of the default suite (npm run test:e2e). E2E layout: a browser case that measures a layout target at named widths and sidebar states, with long data, for example scrollWidth against clientWidth or one line per cell. seed parity: a test that a test support seed (lib/test-support, e2e/helpers) writes a row as the real writer does, or refuses a row that the real writer never writes. lint: an ESLint rule (gate 4). spec text: the spec must state the rule, or change to match a build that the designer accepted. judgment: only a person can judge the item (wording, a look), so no check can decide it.'
const escapeSchema = {
  type: 'object',
  properties: {
    escapes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          slice: { type: 'string' },
          source: { type: 'string', enum: sources },
          id: { type: 'string' },
          item: { type: 'string' },
          severity: { type: 'string' },
          gate: { type: 'string', enum: GATES },
          // The check to add. Every gate except judgment names one.
          check: {
            type: 'object',
            properties: {
              file: { type: 'string' },
              test: { type: 'string' },
              asserts: { type: 'string' },
            },
            required: ['file', 'test', 'asserts'],
          },
          // Only for the gate judgment: why no check can decide the item
          judgment: { type: 'string' },
        },
        required: ['slice', 'source', 'item', 'severity', 'gate'],
      },
    },
    report: { type: 'string' },
  },
  required: ['escapes', 'report'],
}
// The escape review reads the uncut items of the three reports, and the paths of the reports for their evidence
const escapePrompt = (input, reportsOf) =>
  productLine + 'ESCAPE REVIEW for build ' + buildSha + '. This is not PLAN or VERIFY mode. Read only: write no file except your report file, change nothing, and run no test, build or browser. Spec: ' + spec + '. Test plan: ' + testPlan + '.' + (slice ? ' Slice: ' + slice + '.' : '') + '\n' +
  'Each item below was found on Garden after the build gates passed (the 9 gates and the judge), so the gates missed it. Return one row for each item, in the order given: the slice (' + (slice ? slice + ', unless the spec puts the item in another slice' : 'from the spec section of the item') + '); the source (designer, qa or security); the id of the item, when it has one; the item in one short sentence; its severity as given; the gate that should have caught it; and the check to add: the test file (an existing file when one fits, or a new file next to the code it tests), the test name (it starts with the test plan case id when there is one), and what it asserts. For an item that only a person can judge, the gate is judgment: give no check, and say in judgment why no check can decide it.\n' +
  'The gates: ' + gateGuide + '\n' +
  'Choose the cheapest gate that can decide the item before Garden: a unit check before a browser check, and a browser check before a person. A layout target (a table wider than its card, a text that wraps at a width) is E2E layout, because a unit test of the classes cannot measure it: name the widths, the sidebar state and the data of the measure. An item that the spec did not decide, or a spec text that must change to match a build the designer accepted, is spec text. An item that the designer marked judgment stays judgment, unless a check can decide it with no person. For a measurable designer item, the check script of the designer shows the measure: base the check on it. If the table Ledger of .claude/data/escapes.md has an open row (a check and no Check PR) whose check would catch the item, name the same file and test, and say "same check as <row>". Read only that table of the file, and only the code and tests you need to name the check.\n' +
  reportRule(reportFile('escape-review')) + ' The rows go in your answer in full, because the orchestrator appends them to the ledger: keep each row short.\n' +
  (reportsOf && Object.values(reportsOf).some(isText) ? 'The full reports of these items, with their evidence: ' + sources.filter((key) => isText(reportsOf[key])).map((key) => key + ' ' + reportsOf[key]).join(', ') + '. Open one only when an item needs its detail.\n' : '') +
  'Items: ' + JSON.stringify(input) + '\n' + rules

const listOf = (value) => (Array.isArray(value) ? value : [])
const runEscapeReview = async (input, reportsOf) => {
  const count = input.designer.length + input.qa.length + input.security.length
  if (count === 0) {
    log('No item for the escape review: it does not run.')
    return []
  }
  // The rows go to the ledger whole: the guard never cuts them
  const review = checkReport(await ask(escapePrompt(input, reportsOf), { label: 'escape review', phase: 'Escape review', agentType: 'ork-qa', model: 'sonnet', effort: 'medium', schema: escapeSchema }), reportFile('escape-review'), 'the escape review')
  if (!review || !Array.isArray(review.escapes)) {
    log('The escape review failed. Run ork-verify again with escapeReview and the same items.')
    return null
  }
  const rows = review.escapes
  if (rows.length !== count) log('Warning: the escape review returned ' + rows.length + ' rows for ' + count + ' items.')
  const noCheck = rows.filter((row) => row.gate !== 'judgment' && !(row.check && row.check.file && row.check.test && row.check.asserts))
  if (noCheck.length > 0) log('Warning: ' + noCheck.length + ' row(s) name a gate but no complete check: ' + noCheck.map((row) => row.id || row.item).join('; '))
  return rows
}

// The short path. The gate runner runs commands and reports, and fixes nothing, so it runs the check scripts.
// The verdict: NEEDS FIXES when the default suite or a check failed, BLOCKED when a check could not run or has no
// result, PASS when the suite and every check passed.
const checkPrompt = (checks) =>
  'Run the check scripts of the designer for build ' + buildSha + ' on Garden. This is the short path: do not run the 9 gates and do not run the default suite (the orchestrator already ran it on this build). Garden answers on http://localhost:3000 through a port forward that the orchestrator runs: do not start, stop or replace it. This brief allows only the commands of the checks below. Run them one at a time, in the order given. Run each in its own foreground shell call, with the timeout 600000, as: unset NODE_OPTIONS; <the command exactly as written>. Do not change, fix or retry a command, and do not edit, add or remove a file other than your report file. Apply the pass rule of each check to its exit code and its output: PASS when the rule holds, FAIL when it does not. BLOCKED when the command cannot run or does not end (a missing file, the port forward is down, the 10 minute limit): say why in the note. Return for each check its item, the command, the exit code, the result and the last 10 lines of its output as tail. Report (the one file you write): write your full report to ' + reportFile('check-scripts') + ': for each check the last 40 lines of its output. This brief also allows mkdir -p ' + reportsDir + ' for its folder. Your answer is only the short summary, under ' + REPORT_LIMIT + ' characters, with report set to the path of that file.\n' +
  'Checks: ' + JSON.stringify(checks) + '\n' + rules

if (recheck) {
  phase('Check scripts')
  const suite = recheck.suite
  const checks = recheck.checks.map((check) => ({ item: check.item.trim(), script: isText(check.script) ? check.script : '', command: check.command, pass: check.pass }))
  log('Short path: ' + checks.length + ' check(s) for ' + checks.map((check) => check.item).join(', ') + '. The default suite from the orchestrator: ' + suite.passed + ' passed, ' + suite.failed + ' failed.')
  const ran = checkReport(await ask(checkPrompt(checks), { label: 'check scripts', phase: 'Check scripts', agentType: 'gate-runner', model: 'haiku', effort: 'low', schema: checkSchema }), reportFile('check-scripts'), 'the check runner')
  if (!ran) log('The check runner failed, so every check is BLOCKED. Run the recheck again.')
  const results = ran && Array.isArray(ran.results) ? ran.results : []
  // Each check takes the first result with its item. A check with no result is BLOCKED.
  const done = checks.map((check) => {
    const found = results.find((result) => result && String(result.item).trim() === check.item)
    return found
      ? Object.assign({}, check, { result: found.result, exitCode: found.exitCode, tail: found.tail, note: found.note })
      : Object.assign({}, check, { result: 'BLOCKED', note: 'The check runner gave no result for this check.' })
  })
  const failed = done.filter((check) => check.result === 'FAIL')
  const blocked = done.filter((check) => check.result !== 'PASS' && check.result !== 'FAIL')
  const verdict = suite.failed > 0 || failed.length > 0 ? 'NEEDS FIXES' : blocked.length > 0 ? 'BLOCKED' : 'PASS'
  if (suite.failed > 0) log('The default suite has ' + suite.failed + ' failure(s), so the short path is NEEDS FIXES.')
  log('Short path: ' + verdict + (failed.length > 0 ? '. FAIL: ' + failed.map((check) => check.item).join(', ') : '') + (blocked.length > 0 ? '. BLOCKED: ' + blocked.map((check) => check.item).join(', ') : '') + '.')
  return finish(fit({ product, reports: reportsDir, mode: 'recheck', buildSha, verdict, suite, checks: done }, 'the check runner'))
}

if (escapeReview) {
  phase('Escape review')
  const escapes = await runEscapeReview({ designer: listOf(escapeReview.designer), qa: listOf(escapeReview.qa), security: listOf(escapeReview.security) })
  return finish({ product, reports: reportsDir, mode: 'escapeReview', escapes })
}

phase('QA and security')

// Different slices of the surface. Two reviewers with the same list give one opinion twice. The security pass gets the
// routes, the data and the permissions, and the designer gets the screens by persona. Neither brief repeats the list of the other.
const securitySlice = ' Your slice of the surface: the routes, the data and the permissions. Work from the routes, the server actions and the queries that the diff adds or changes. For each one: who may call it, what data it reads and writes, and what each role gets back. The screens belong to another reviewer: do not review them.'
const designerSlice = ' Your slice of the surface: the screens, by persona. For each persona: the pages it can open, every state of each page (loading, empty, error, success), the wording and the layout. The routes, the data and the permissions belong to the security pass: do not review them again, and report an access problem only when a screen shows it to a persona.'

// Null-safe merge. parallel() never rejects: a branch that threw is null, in place. Each branch is read by its own
// place in a list of the length that was started, and a branch that did not come back is a dead step with a name: the outcome of the
// run is then BLOCKED, never a pass, also when the designer says APPROVED.
const partOf = (list, at, count) => (Array.isArray(list) && list.length === count && list[at] !== undefined ? list[at] : null)
const dead = []
const outcomeOf = () => {
  if (dead.length > 0) log('The run is BLOCKED: ' + dead.join('; ') + '.')
  return { state: dead.length > 0 ? 'BLOCKED' : 'COMPLETE', dead }
}
const firstParts = await parallel([
  async () =>
    checkReport(await ask(
      productLine + 'VERIFY mode. Build sha: ' + buildSha + '. Spec: ' + spec + '. Test plan: ' + testPlan + '. The build is deployed on Garden and the port forward is on localhost:3000. First check the running build matches the sha; if not, return verdict BLOCKED. Run the default E2E suite (npm run test:e2e) and the new cases from the plan. Report each failure with the case id, steps, expected, actual and evidence. Separate product bugs (kind "product") from test bugs (kind "test"). Any test.skip for missing data is a failure. Keep each failure short in the answer: the case id, the kind, and the steps, expected and actual in a sentence each, with the evidence as a path. ' + reportRule(reportFile('qa-verify')) + '\n' + rules,
      { label: 'QA verify', phase: 'QA and security', agentType: 'ork-qa', model: 'sonnet', effort: 'medium', schema: qaSchema }
    ), reportFile('qa-verify'), 'QA'),
  async () =>
    checkReport(await ask(
      productLine + 'Security pass for build ' + buildSha + '. Spec: ' + spec + '. ' + P.security + ' Read only. You may probe Garden with read-only HTTP requests to localhost:3000 as the dev personas.' + securitySlice + ' Return the verdict and the ranked findings, each with an id, the severity, where and the problem in one or two sentences, and the evidence in one short line. ' + reportRule(reportFile('security-pass')) + ' In the report file give the full evidence of each finding, and what you checked and found clean.\n' + rules,
      { label: 'security pass', phase: 'QA and security', agentType: 'ork-security', model: 'opus', effort: 'high', schema: secSchema }
    ), reportFile('security-pass'), 'the security pass'),
])
const qa = partOf(firstParts, 0, 2)
const security = partOf(firstParts, 1, 2)
if (!qa) {
  log('BLOCKED: QA did not report, so this build has no suite result.')
  dead.push('QA did not report')
}
if (!security) {
  log('BLOCKED: the security pass did not report, so this build has no security review.')
  dead.push('the security pass did not report')
}
// The designer reads a missing result as missing, never as a clean one
const qaText = qa ? 'QA result: ' + JSON.stringify(qa) + '.' : 'QA result: missing. The QA step did not report, so this build has no suite result: do not read that as a pass.'
const securityText = security ? 'Security result: ' + JSON.stringify(security) + '.' : 'Security result: missing. The security pass did not report, so this build has no security review: do not read that as a pass.'

phase('Designer verdict')

const designer = checkReport(await ask(
  productLine + 'Final verdict mode. Build sha: ' + buildSha + '.' + (slice ? ' Slice: ' + slice + '.' : '') + ' Spec: ' + spec + '. Test plan: ' + testPlan + '. Garden is on localhost:3000 (port forward). ' + qaText + ' ' + securityText + ' Write your own headless Playwright scripts and test as each persona (' + P.personas + ').' + designerSlice + ' Check every state and edge case, and that the same entity looks and acts the same everywhere. If QA or security found open product bugs, say whether they block. Return APPROVED or NEEDS FIXES with items and evidence paths. Give each item an id, and mark it measurable (a script can decide it with a fixed rule: a width at a named layout, a text, a focus target, a status code) or judgment (only a person can judge it: wording, a look). For each measurable item, leave a check in your evidence folder: a headless Playwright script or a command, with the path of the script, the exact command (it starts with cd to an absolute folder, so it runs from any directory) and the pass rule. Run it once: it must fail on this build. After the fix round of a measurable LOW or NIT item, the orchestrator runs your check with the default suite (the short path), and you see the result at your next check. Keep each item short in the answer: the steps and the expected result in a sentence each, and the evidence as paths; give the check of a measurable item whole (its script, command and pass rule). ' + reportRule(reportFile('designer-verdict')) + ' Your evidence folder keeps the scripts, logs and screenshots.\n' + rules,
  { label: 'designer verdict', phase: 'Designer verdict', agentType: 'ork-designer', model: 'opus', effort: 'high', schema: designerSchema }
), reportFile('designer-verdict'), 'the designer verdict')

// The escape review runs after the designer verdict, on the items of all three reports. Without a verdict the run is
// not complete, and a second run would review the same QA and security items again, so it does not run.
if (!designer) {
  log('The designer verdict failed, so the escape review does not run. Run ork-verify again.')
  dead.push('the designer verdict did not report')
  return finish({ outcome: outcomeOf(), product, reports: reportsDir, qa: fit(qa, 'QA'), security: fit(security, 'the security pass'), designer, escapes: null, shortPath: [] })
}

// The short path list: the checks of the measurable LOW and NIT items, in the shape of recheck.checks. A
// measurable item with no complete check cannot take the short path.
const severityOf = (item) => String(item && item.severity).trim().toUpperCase().split(/[^A-Z]/)[0]
const hasCheck = (item) => Boolean(item && item.check && isText(item.check.command) && isText(item.check.pass))
const measurable = listOf(designer.items).filter((item) => item && item.kind === 'measurable')
const noScript = measurable.filter((item) => !hasCheck(item))
if (noScript.length > 0) log('Warning: ' + noScript.length + ' measurable item(s) have no complete check, so they cannot take the short path: ' + noScript.map((item) => item.id || item.page).join(', '))
const shortPath = measurable
  .filter((item) => hasCheck(item) && ['LOW', 'NIT'].includes(severityOf(item)))
  .map((item) => ({ item: isText(item.id) ? item.id : String(item.page), script: isText(item.check.script) ? item.check.script : '', command: item.check.command, pass: item.check.pass }))
if (shortPath.length > 0) log('Short path candidates (measurable LOW and NIT items with a check): ' + shortPath.map((check) => check.item).join(', ') + '.')

phase('Escape review')

const escapes = await runEscapeReview(
  { designer: listOf(designer.items), qa: listOf(qa && qa.failures), security: listOf(security && security.findings) },
  { designer: designer.report, qa: qa && qa.report, security: security && security.report }
)

return finish({ outcome: outcomeOf(), product, reports: reportsDir, qa: fit(qa, 'QA'), security: fit(security, 'the security pass'), designer: fit(designer, 'the designer verdict'), escapes, shortPath })
