export const meta = {
  name: 'ork-design',
  description: 'Design a product (the sample products shop and site have design inputs): researchers map ADRs and code, the designer writes ADR drafts and open questions, one judge reviews all drafts with a bounded fix loop, the scribe checks format.',
  whenToUse: 'Run first, before any build, and again with revise=true plus a research file when external research arrives. A product whose design files live on a milestone branch (the sample product site) needs args root, a worktree of that branch.',
  phases: [
    { title: 'Understand', detail: 'Researchers map ADR impact, Phase 1 code, reusable platform modules, and optional external research.' },
    { title: 'Design', detail: 'The designer writes ADR drafts, change notes, and open questions for the owner, and tags the points that wait for research.' },
    { title: 'Review', detail: 'One cross-draft judge, up to 2 fix rounds in up to 3 parallel groups, re-judge, merge the owner items (max 5 new), one scribe call.' },
  ],
}

// The main tree of the project: the arg main, an absolute path. This file is shared by every project that links it, so it
// holds no path of its own.
const MAIN = typeof args.main === 'string' ? args.main.replace(/\/+$/, '') : ''
const mainOk = /^\/[A-Za-z0-9._\/-]+$/.test(MAIN) && !MAIN.includes('..')
// The product. Each product has a context file in the main tree, and every agent of the run except the scribe reads it
// first. A design run needs the design inputs of its product, so the readiness of this workflow is its own: a product is
// ready here when its row holds a design entry with every key of the first design entry. The entry holds all the product
// text of the briefs: the research topics, the items of the design brief, the rules of the open tags, the ADR range and the
// number of the first new draft. The briefs below hold none of it. The rows are SAMPLES: shop and site have an entry, and
// the workflow refuses billing until it has one. A project replaces them with its own. Without the arg the product is shop.
// The root of a site run: the absolute path of a worktree of the site milestone branch under the worktrees folder of the
// main tree. The sample site keeps its design files on that branch, not in the main tree, so every site path is resolved
// against the root.
const WORKTREES = MAIN + '/.claude/worktrees/'
const rootArg = args.root === undefined || args.root === null ? '' : args.root
const W = (p) => rootArg + '/' + p
const rootOk = typeof rootArg === 'string' && rootArg.startsWith(WORKTREES) && /^[A-Za-z0-9._-]+$/.test(rootArg.slice(WORKTREES.length)) && !rootArg.slice(WORKTREES.length).startsWith('.')
const PRODUCTS = {
  shop: {
    design: {
      goal: 'Design the shop product model (see the model notes of the product).',
      draftsDir: '.claude/data/shop/adr-drafts',
      adrDir: 'docs/adr',
      decisionsFile: '.claude/data/shop/decisions-for-owner.md',
      // The questions that the external research answers
      questionsFile: '.claude/data/shop/research-questions.md',
      // The notes that describe the model to design
      memFile: '.claude/data/shop/model-notes.md',
      // The accepted base that the drafts are compared with
      adrs: 'docs/adr/0001 to 0009',
      // The number of the first draft of a NEW run
      newFrom: '0010',
      // The research maps of a NEW run, by the key of their report file. A REVISE run reuses the files of the same keys.
      topics: (d) => [
        {
          key: 'adr-impact',
          prompt: 'ADR impact map. Read ' + d.adrs + ' and ' + d.memFile + '. For EACH ADR from 0001 to 0009, give verdict KEEP, CHANGE or SUPERSEDE against the new model, with the reason and the sections affected. Put the ADR id in "id" (for example "0002") and the verdict in "verdict".',
        },
        {
          key: 'product-code',
          prompt: 'Product code map. Map what exists for shop: schema tables and enums, routes and API routes, back office screens, emails, roles and permissions, message files, tests. For each item say what is reusable for the new model and what belongs to the old one. Put the item name in "id" and REUSE, CHANGE or DROP in "verdict".',
        },
        {
          key: 'platform-modules',
          prompt: 'Platform modules to reuse. Find and describe the existing modules for: auth and sessions, invoices, credit notes, exchange rates, file uploads, audit trail, settings, the email gate, and any realtime code. For each: the entry files, the public functions, the limits, and how a shop feature would use it. Put the module name in "id" and a one line fit note in "reason".',
        },
      ],
      // The check of an external research file (args.research)
      research: (d, file) => 'External research check. Read ' + file + ' and ' + d.questionsFile + '. Extract each finding and mark it OBSERVED (the source cited in the research is real and named) or ASSUMED. Check every factual claim about the project against ' + d.adrs + ' and the code. Correct wrong facts with evidence. Map each finding to a research question number 1 to 8. Put the question number in "id" and a verdict of CONFIRMED, CORRECTED or UNVERIFIED in "verdict".',
      // A REVISE run and the open research tags
      reviseTags: 'Resolve each PENDING-RESEARCH tag that the research file answers (remove the tag, write the decision, say which research finding it came from). Keep the tag when the research does not answer it.',
      // The inputs of the designer besides the research files and the model notes
      inputs: (d) => '; the research questions ' + d.questionsFile,
      // Items 1 and 2 of the design brief: the drafts and the change notes
      brief: '1. One ADR draft per decision. Cover at least: customer accounts, the catalog, the order and payment flow, refunds, and the emails of an order. Use the ADR template of docs/adr/README.md. Status is Proposed.\n2. Change notes (files named change-NNNN.md) for each old ADR that must change or be superseded.\n',
      // What item 3, the open questions, must include
      questions: 'Include: payments, anything about price, and any choice that belongs to the owner.',
      // The open research tags: in the drafts, in the answer of the designer, for the judge, the fixers and the scribe
      tags: 'Tag every point that depends on the external research as PENDING-RESEARCH with the question number, for example "PENDING-RESEARCH Q4". Do not settle those points.',
      returnLine: 'Return the lists, with each PENDING-RESEARCH point in one short line.',
      judgeTags: (d) => 'PENDING-RESEARCH tags that are missing or wrong (see ' + d.questionsFile + ')',
      fixTags: 'Keep PENDING-RESEARCH tags where research does not answer them.',
      scribeTags: '(3) PENDING-RESEARCH question numbers must be 1 to 8.',
    },
  },
  site: {
    design: {
      goal: 'Design the structure and the design system of the site: the site ADRs 0013 and 0014.',
      draftsDir: W('.claude/data/site/adr-drafts'),
      adrDir: W('docs/adr'),
      decisionsFile: W('.claude/data/site/decisions-for-owner.md'),
      // The open research of the site
      questionsFile: W('.claude/data/site/research/open-research-brief.md'),
      memFile: W('.claude/data/site/plan.md'),
      // The accepted base that the drafts are compared with
      adrs: W('docs/adr/0001 to 0012'),
      newFrom: '0013',
      topics: (d) => [
        {
          key: 'adr-impact',
          prompt: 'ADR impact map. Read ' + d.adrs + ' and ' + d.memFile + '. For EACH ADR from 0001 to 0012, give verdict KEEP, CHANGE or SUPERSEDE against the site redesign, with the reason and the sections affected. Put the ADR id in "id" (for example "0005") and the verdict in "verdict".',
        },
        {
          key: 'site-code',
          prompt: 'Site and route code map. Read the code under the root ' + W('') + ' only, never the main tree. Map what exists for the public site: the routes and root layouts (' + W('app') + '), the middleware (' + W('middleware.ts') + ') and the redirect table, the language and direction handling, the header, footer and shared parts (' + W('components') + '), the message files, the content modules, the fonts, and the tests of the site. For each item say what the redesign reuses and what it moves or drops. Put the item name in "id" and REUSE, CHANGE or DROP in "verdict".',
        },
        {
          key: 'platform-modules',
          prompt: 'Platform modules to reuse. Read the code under the root ' + W('') + ' only, never the main tree. Find and describe the existing modules (' + W('lib') + ') for: forms and the staff notification mail, the catalog and the price list, the caches, the settings and the SEO metadata. For each: the entry files, the public functions, the limits, and how a site page would use it. Put the module name in "id" and a one line fit note in "reason".',
        },
      ],
      research: (d, file) => 'External research check. Read ' + file + ' and ' + d.questionsFile + '. Extract each finding and mark it OBSERVED (the source cited in the research is real and named) or ASSUMED. Check every factual claim about the project against ' + d.adrs + ' and the code under the root ' + W('') + ' only, never the main tree. Correct wrong facts with evidence. Map each finding to the open decision it informs (the open decisions of ' + d.memFile + '). Put the decision id in "id" and a verdict of CONFIRMED, CORRECTED or UNVERIFIED in "verdict".',
      reviseTags: 'Resolve each OPEN-D tag that the research file answers (remove the tag, write the decision, say which research finding it came from). Keep the tag when the research does not answer it. A choice of the owner stays open until the owner decides it.',
      inputs: (d) => '; the open research brief ' + d.questionsFile,
      brief: '1. One ADR draft per decision. 0013, structure: the root layouts, the language scheme, the content model and the rendering model. 0014, the design system: tokens, type, logo rules, motion, where it applies. Use the ADR template of ' + W('docs/adr/README.md') + '. Status is Proposed.\n2. Change notes (files named change-NNNN.md) for each accepted ADR that must change or be superseded.\n',
      questions: 'Include: public prices, the payment methods named on the site, and any choice that belongs to the owner.',
      tags: 'Tag every point that depends on an open decision of the owner as OPEN-D with the decision number, for example "OPEN-D16". Do not settle those points. The answered decisions are decided: write them as decided.',
      returnLine: 'Return the lists, with each OPEN-D point in one short line.',
      judgeTags: (d) => 'OPEN-D tags that are missing or wrong (the open decisions are in ' + d.memFile + '), and a point that settles an open decision',
      fixTags: 'Keep OPEN-D tags where the research does not answer them.',
      scribeTags: '(3) every OPEN-D number must name an open decision.',
    },
  },
  billing: {},
}
const product = args.product === undefined || args.product === null || args.product === '' ? 'shop' : args.product
const contextFile = MAIN + '/.claude/products/' + product + '.md'
// The approval note, as in ork-build and ork-verify: an optional text that the run puts first in every brief,
// the brief of the scribe too. resumeNote and resumeFrom carry an approval that arrives during a run: the steps before the
// step that resumeFrom names keep their exact briefs, so a resume replays them from the cache, and that step and every later
// one start with the resume note, after the approval text.
const approval = args.approval === undefined || args.approval === null ? null : args.approval
const resumeNote = args.resumeNote === undefined || args.resumeNote === null ? null : args.resumeNote
const resumeFrom = args.resumeFrom === undefined || args.resumeFrom === null ? null : args.resumeFrom
// A design entry needs every key of the shop design entry, or a brief would read undefined
const designGaps = (row) => Object.keys(PRODUCTS.shop.design).filter((key) => !(row.design && row.design[key]))
let argError = null
if (!mainOk) argError = 'args main must be the absolute path of the main tree of the project (letters, digits, dot, dash, underscore and slash)'
else if (!Object.keys(PRODUCTS).includes(product)) argError = 'args product must be one of ' + Object.keys(PRODUCTS).join(', ')
else if (product === 'site' && !rootOk) argError = 'args root is required for product site: the absolute path of a worktree of the site milestone branch under ' + WORKTREES + ', where the site files are'
else if (product === 'site' && args.draftsDir && !(typeof args.draftsDir === 'string' && args.draftsDir.startsWith(rootArg + '/'))) argError = 'args draftsDir of a site run must be under args root'
else if (!PRODUCTS[product].design) argError = 'args product ' + product + ' has no design inputs in this workflow: its row in the PRODUCTS table holds no design entry yet'
else if (designGaps(PRODUCTS[product]).length > 0) argError = 'args product ' + product + ': its design entry lacks ' + designGaps(PRODUCTS[product]).join(', ') + ', so a brief would read undefined'
else if (approval !== null && !(typeof approval === 'string' && approval.trim() !== '' && approval.length <= 2000)) argError = 'args approval must be a text of 1 to 2000 characters'
else if ((resumeNote === null) !== (resumeFrom === null)) argError = 'args resumeNote and resumeFrom go together'
else if (resumeNote !== null && !(typeof resumeNote === 'string' && resumeNote.trim() !== '' && resumeNote.length <= 2000)) argError = 'args resumeNote must be a text of 1 to 2000 characters'
else if (resumeFrom !== null && !(typeof resumeFrom === 'string' && resumeFrom.trim() !== '')) argError = 'args resumeFrom must be the label of a step'
if (argError) {
  log('Bad args: ' + argError)
  return { drafts: [], openQuestions: null, pendingResearch: [], judgeFindings: [], error: argError }
}
const D = PRODUCTS[product].design
// Every agent call goes through ask, so every brief starts with the approval text when the orchestrator gives one
const approvalText = approval ? approval.trim() + '\n' : ''
const resumeText = resumeNote ? resumeNote.trim() + '\n' : ''
let resumed = false
const ask = (prompt, options) => {
  if (!resumed && resumeFrom !== null && options && options.label === resumeFrom) resumed = true
  return agent(approvalText + (resumed ? resumeText : '') + prompt, options)
}
// Every return after the arg check goes through resumeCheck: a label that no step had means that no brief got the resume note
const resumeCheck = (result) => {
  if (resumeFrom !== null && !resumed) log('Warning: no step has the label ' + resumeFrom + ' (args resumeFrom), so no brief got the resume note.')
  return result
}
// The first line of every brief except the scribe's
const productLine = 'Product: ' + product + '. Read the product context ' + contextFile + ' first: it names the ADRs and specs to read, the money and email rules, the test data rules and the Garden facts of the product.\n'

const goal = args.goal || D.goal
const draftsDir = args.draftsDir || D.draftsDir
const researchDir = draftsDir + '/../research'
const openQuestions = draftsDir + '/../open-questions.md'
const additionsDir = draftsDir + '/../open-questions-additions'
const decisionsFile = D.decisionsFile

// Compact reports. Every agent writes its full report to one file and
// returns a short summary with the path of that file. A researcher writes its report into the research folder of the drafts,
// as before. The other agents write theirs to one folder outside the repo, with a folder for each mode.
const REPORT_LIMIT = 5000
const safeName = (text) => String(text).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
const reportsDir = '/tmp/orkus/' + product + '/design/' + (args.revise ? 'revise' : 'new')
const reportFile = (name) => reportsDir + '/' + safeName(name) + '.md'
const reportRule = (file) => 'Report (the one file you write outside the repo): write your full report to ' + file + ': the evidence, the long lists and the reasons. Make its folder with mkdir -p ' + reportsDir + '. Your answer is only a short summary, under ' + REPORT_LIMIT + ' characters in all: short sentences, ids and paths in the lists, and report set to the path of that file. The orchestrator opens the file only when it needs the detail.'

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

const rules = 'Rules: read-only except your one output file. Mark every claim OBSERVED (with path:line) or ASSUMED. No production access, no gcloud, no commits. Use kubectl only with --context dev-cluster and only if needed. No customer data in output. Short simple sentences. Never use the em dash or en dash. Token discipline: work from the spec and the named files. Open an ADR item only when the spec cites it and you need the detail. Batch your reads in one step when you can, never read a file twice, and stop as soon as the work is done. Keep tool output short: pipe test, lint and build output through tail or grep for FAIL, read files by line range, and never print a whole large file or a full test log.'

const researchSchema = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    file: { type: 'string' },
    summary: { type: 'string' },
    observedCount: { type: 'number' },
    assumedCount: { type: 'number' },
    openDecisions: { type: 'array', items: { type: 'string' } },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string' },
          reason: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['id', 'reason'],
      },
    },
  },
  required: ['topic', 'file', 'summary'],
}

phase('Understand')

// The research maps of the product: a REVISE run reuses the maps of a NEW run, and only the external research runs
const topics = args.revise ? [] : D.topics(D)

if (args.research) {
  topics.push({ key: 'external-research', prompt: D.research(D, args.research) })
}

const maps = await parallel(topics.map((t) => async () =>
  checkReport(await ask(
    productLine + 'Goal: ' + goal + '\n\nTask: ' + t.prompt + '\n\nWrite the full report to ' + researchDir + '/' + t.key + '.md and return the structured summary. Keep it short: at most 15 lines of summary, each item with its id, its verdict and a one line reason, and the evidence only in the report. Your answer is under ' + REPORT_LIMIT + ' characters in all, and file is the path of the report. ' + rules,
    { label: 'research ' + t.key, phase: 'Understand', agentType: 'ork-researcher', model: 'sonnet', effort: 'medium', schema: researchSchema }
  ), researchDir + '/' + t.key + '.md', 'research ' + t.key)
))
// Null-safe merge. parallel() never rejects: a branch that threw is null, in place. Each map is read with the topic
// of its own place, so a topic whose researcher did not report has a name. dead holds one sentence for each dead step of the run,
// and the result returns it as outcome.dead with the state BLOCKED.
const dead = []
const mapOf = (at) => (Array.isArray(maps) && maps.length === topics.length && maps[at] ? maps[at] : null)
const goodMaps = topics.map((t, at) => mapOf(at)).filter(Boolean)
const missingResearch = topics.filter((t, at) => !mapOf(at)).map((t) => t.key)
log('Research maps returned: ' + goodMaps.length + ' of ' + topics.length + (args.revise ? ' (revise mode: existing maps in ' + researchDir + ' are reused)' : ''))
if (missingResearch.length > 0) {
  log('Warning: no research map came back for ' + missingResearch.join(', ') + '. The designer is told which maps are missing.')
  for (const key of missingResearch) dead.push('research ' + key + ' did not report')
}
if (!args.revise && goodMaps.length === 0) {
  log('No research result. Stop.')
  return resumeCheck({ product, reports: reportsDir, drafts: [], openQuestions: null, pendingResearch: [], judgeFindings: [], error: 'research failed' })
}

phase('Design')

const reusedFiles = args.revise ? D.topics(D).map((t) => researchDir + '/' + t.key + '.md') : []
const mapFiles = reusedFiles.concat(goodMaps.map((m) => m.file)).join(', ')
const reviseText = args.revise
  ? 'REVISE mode: drafts already exist in ' + draftsDir + '. Read them and revise in place. Do not start over. Keep numbers and file names. ' + D.reviseTags + ' Update ' + openQuestions + '.' + (args.decisions ? ' OWNER DECISIONS: read ' + args.decisions + '. Write each decision into the drafts as decided (not as a proposal) and remove it from ' + openQuestions + ' and from ' + decisionsFile + '. Do not re-ask a decided question.' : '')
  : 'NEW mode: write ADR drafts from ' + D.newFrom + ' onward, one file per ADR, named NNNN-short-name.md. Check ' + D.adrDir + ' for the highest existing number first.'

const designSchema = {
  type: 'object',
  properties: {
    drafts: { type: 'array', items: { type: 'string' } },
    changeNotes: { type: 'array', items: { type: 'string' } },
    openQuestions: { type: 'string' },
    openQuestionCount: { type: 'number' },
    pendingResearch: {
      type: 'array',
      items: {
        type: 'object',
        properties: { adr: { type: 'string' }, question: { type: 'string' }, point: { type: 'string' } },
        required: ['adr', 'question'],
      },
    },
    report: { type: 'string' },
  },
  required: ['drafts', 'openQuestions', 'pendingResearch', 'report'],
}

const design = checkReport(await ask(
  productLine + 'Goal: ' + goal + '\n\n' + reviseText + '\n\n' +
  'Inputs: the research files ' + mapFiles + (missingResearch.length > 0 ? ' (these research maps did not come back, so their files are missing or old: ' + missingResearch.join(', ') + '; mark what you would have taken from them ASSUMED)' : '') + '; the memory file ' + D.memFile + D.inputs(D) + (args.research ? '; the external research ' + args.research : '') + '.\n\n' +
  'Write into ' + draftsDir + ':\n' +
  D.brief +
  '3. ' + openQuestions + ': numbered questions for the owner, each with options, your recommendation, and what it blocks. ' + D.questions + '\n' +
  D.tags + ' Do not raise legal or tax points. Do not decide pricing or payment providers.\n' +
  D.returnLine + ' ' + reportRule(reportFile(args.revise ? 'designer-revise' : 'designer-drafts')) + ' In the report file give what you read and what you decided, with the reasons.\n' +
  'Short simple sentences. Never use the em dash or en dash.',
  { label: args.revise ? 'designer revise' : 'designer drafts', phase: 'Design', agentType: 'ork-designer', model: 'opus', effort: 'high', schema: designSchema }
), reportFile(args.revise ? 'designer-revise' : 'designer-drafts'), 'the designer')
if (!design) {
  log('Designer failed.')
  return resumeCheck({ product, reports: reportsDir, drafts: [], openQuestions: null, pendingResearch: [], judgeFindings: [], error: 'design failed' })
}

phase('Review')

let reviewAgents = 0
const files = design.drafts || []
const allDrafts = files.join(', ')

const reviewSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVED', 'NEEDS FIXES'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          draft: { type: 'string' },
          severity: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
          problem: { type: 'string' },
          evidence: { type: 'string' },
          ownerDecision: { type: 'boolean' },
        },
        required: ['draft', 'severity', 'problem', 'ownerDecision'],
      },
    },
    report: { type: 'string' },
  },
  required: ['verdict', 'findings', 'report'],
}
// The summary of a designer fix round
const fixRoundSchema = {
  type: 'object',
  properties: { summary: { type: 'string' }, files: { type: 'array', items: { type: 'string' } }, report: { type: 'string' } },
  required: ['summary', 'report'],
}
const mergeSchema = {
  type: 'object',
  properties: {
    newOwnerItems: { type: 'number' },
    defaultsApplied: { type: 'array', items: { type: 'string' } },
    mergedFiles: { type: 'array', items: { type: 'string' } },
    report: { type: 'string' },
  },
  required: ['newOwnerItems', 'report'],
}
const scribeSchema = {
  type: 'object',
  properties: {
    filesChecked: { type: 'number' },
    dashesBefore: { type: 'number' },
    dashesAfter: { type: 'number' },
    templateOk: { type: 'boolean' },
    pendingResearchOk: { type: 'boolean' },
    issuesLeft: { type: 'array', items: { type: 'string' } },
    report: { type: 'string' },
  },
  required: ['dashesAfter', 'templateOk', 'pendingResearchOk', 'report'],
}

const judgeBase = 'Review ALL drafts and change notes together (drafts: ' + allDrafts + '; change notes: ' + (design.changeNotes || []).join(', ') + '; folder ' + draftsDir + '). Compare with ' + D.adrs + ', the memory file ' + D.memFile + ', ' + (args.decisions ? 'the owner decisions ' + args.decisions + ', ' : '') + 'and ' + decisionsFile + '. Look for: conflicts with accepted ADRs or owner decisions, contradictions between drafts, missing states, untestable statements, points the owner must decide but are written as settled, ' + D.judgeTags(D) + ', anything legal or tax. Each finding: draft (file path), severity HIGH, MEDIUM or LOW, problem, evidence, ownerDecision (true only if it needs the owner). Verdict APPROVED only if there are zero HIGH findings. Do not fix.'

// The findings of a review in the summary: short, with the full evidence in the report file
const reviewRule = (name) => ' Give each finding an id, the problem in one or two sentences and the evidence in one short line. ' + reportRule(reportFile(name)) + ' In the report file give the full evidence of each finding.'
// Every label of a run is unique, so resumeFrom names one step: the first re-check is 'judge re-check', the
// second 'judge re-check 2'
const judge = async (focus, name, label) => {
  reviewAgents++
  return checkReport(await ask(productLine + judgeBase + (focus ? '\n\n' + focus : '') + reviewRule(name),
    { label, phase: 'Review', agentType: 'ork-judge', model: 'opus', effort: 'high', schema: reviewSchema }), reportFile(name), 'the judge')
}
const base = (p) => String(p).split('/').pop()
const sev = (r, s) => (r ? r.findings.filter((f) => f.severity === s) : [])
const approved = (r) => !!r && sev(r, 'HIGH').length === 0

let review = await judge('', 'judge-all-drafts', 'judge all drafts')
let rounds = 0
let everCeo = false
const maxRounds = 2

while (review && rounds < maxRounds && (sev(review, 'HIGH').length + sev(review, 'MEDIUM').length) > 0) {
  const actionable = review.findings.filter((f) => f.severity !== 'LOW')
  const byDraft = {}
  actionable.forEach((f) => { (byDraft[f.draft] = byDraft[f.draft] || []).push(f) })
  const keys = Object.keys(byDraft).sort((a, b) => byDraft[b].length - byDraft[a].length)
  const groupCount = Math.min(3, keys.length)
  const groups = Array.from({ length: groupCount }, () => ({ drafts: [], findings: [] }))
  keys.forEach((k) => {
    const g = groups.reduce((m, x) => (x.findings.length < m.findings.length ? x : m), groups[0])
    g.drafts.push(k)
    g.findings = g.findings.concat(byDraft[k])
  })
  if (actionable.some((f) => f.ownerDecision)) everCeo = true
  reviewAgents += groups.length
  const fixed = await parallel(groups.map((g, n) => async () =>
    checkReport(await ask(
      productLine + 'Fix round ' + (rounds + 1) + '. Touch ONLY these files: ' + g.drafts.join(', ') + '. Fix the findings below. A finding with ownerDecision true is NOT decided by you: do not settle it in the draft, write it as a numbered question (question, 2 to 4 options, recommendation with reason, what it blocks) to ' + additionsDir + '/' + g.drafts.map(base).join('+') + '.md instead, and keep the draft neutral on that point. Never edit ' + openQuestions + ' or ' + decisionsFile + '. ' + D.fixTags + '\n\n' + JSON.stringify(g.findings) + '\n\n' + (review.report ? 'The full evidence of the findings is in the report of the judge, ' + review.report + '. ' : '') + 'Return a short summary and the files you changed. ' + reportRule(reportFile('designer-fix-r' + (rounds + 1) + '-g' + (n + 1))) + '\nShort simple sentences. Never use the em dash or en dash.',
      { label: 'designer fix r' + (rounds + 1) + ' g' + (n + 1), phase: 'Review', agentType: 'ork-designer', model: 'opus', effort: 'high', schema: fixRoundSchema }
    ), reportFile('designer-fix-r' + (rounds + 1) + '-g' + (n + 1)), 'designer fix r' + (rounds + 1) + ' g' + (n + 1))
  ))
  rounds++
  // A fixer that did not report is named, with its drafts, and the re-check is told as a fact which drafts had no fixer report
  const deadGroups = groups.filter((g, n) => !(Array.isArray(fixed) && fixed.length === groups.length && fixed[n]))
  for (const g of deadGroups) {
    log('Warning: the designer fixer of round ' + rounds + ' for ' + g.drafts.join(', ') + ' did not report. Its ' + g.findings.length + ' finding(s) count as not fixed until the re-check says otherwise.')
    dead.push('designer fix round ' + rounds + ' for ' + g.drafts.map(base).join('+') + ' did not report')
  }
  const deadDrafts = deadGroups.flatMap((g) => g.drafts)
  const prevHigh = sev(review, 'HIGH')
  const prevReport = typeof review.report === 'string' ? review.report : null
  review = await judge('RE-CHECK round ' + rounds + '. Focus: (1) are these previous HIGH findings resolved: ' + JSON.stringify(prevHigh) + ' (2) did the fixes cause new HIGH findings.' + (prevReport ? ' The report of the previous review, with its full evidence: ' + prevReport + '.' : '') + (deadDrafts.length > 0 ? ' The fixer of these drafts did not report, so check every earlier HIGH and MEDIUM finding of these drafts again: ' + deadDrafts.join(', ') + '.' : '') + ' Report any remaining or new findings with severity. Do not repeat LOW findings you already reported.', 'judge-re-check-' + rounds, rounds === 1 ? 'judge re-check' : 'judge re-check ' + rounds)
}

let newOwnerItems = 0
let mergeResult = null
if (everCeo) {
  reviewAgents++
  mergeResult = checkReport(await ask(
    productLine + 'Merge the addition files in ' + additionsDir + ' (the folder may hold several files) into the "Decide now" section of ' + decisionsFile + '. Use the same item format as the existing items: question, 2 to 4 options, recommendation with reason, what it blocks. Remove duplicates and anything already decided in ' + (args.decisions || 'the decisions file') + '. CAP: at most 5 NEW owner items in this run. Anything beyond the cap you decide yourself as a default and list under "Defaults I applied" in the same file. Then move the processed addition files to ' + additionsDir + '/merged/. Return the count of new owner items you added. ' + reportRule(reportFile('designer-merge')) + ' Short simple sentences. Never use the em dash or en dash.',
    { label: 'designer merge the owner items', phase: 'Review', agentType: 'ork-designer', model: 'opus', effort: 'high', schema: mergeSchema }
  ), reportFile('designer-merge'), 'the merge')
  if (!mergeResult) {
    log('owner item merge failed. Check ' + additionsDir + ' by hand.')
    dead.push('the merge of the owner items did not report')
  }
  newOwnerItems = mergeResult ? mergeResult.newOwnerItems : 0
}

reviewAgents++
const touched = files.concat(design.changeNotes || [], [openQuestions, decisionsFile])
const scribe = checkReport(await ask(
  'Check and fix format only for ALL of these files in one pass: ' + touched.join(', ') + '. (1) Dash check with grep for the em dash and en dash characters, fix them with the normal dash. (2) ADR template check for the drafts (title, Status, Date, Changes, Context, Decision, Results, Options not chosen); add a missing heading only as an empty placeholder and list it in issuesLeft. ' + D.scribeTags + ' Never change meaning. Return the result. ' + reportRule(reportFile('scribe')),
  { label: 'scribe all files', phase: 'Review', agentType: 'doc-scribe', model: 'haiku', effort: 'low', schema: scribeSchema }
), reportFile('scribe'), 'the scribe')

log('Review phase used ' + reviewAgents + ' agents (' + rounds + ' fix rounds).')
if (!review) dead.push('the judge did not report')
if (!scribe) {
  log('Warning: the scribe did not report, so the format of the files is not checked.')
  dead.push('the scribe did not report')
}
if (dead.length > 0) log('The run is BLOCKED: ' + dead.join('; ') + '.')

return resumeCheck({
  // BLOCKED names every step that did not report. COMPLETE says only that every step reported: finalVerdict still decides.
  outcome: { state: dead.length > 0 ? 'BLOCKED' : 'COMPLETE', dead },
  missingResearch,
  product,
  reports: reportsDir,
  drafts: files,
  decisionsFile,
  pendingResearch: fit({ pendingResearch: design.pendingResearch || [], report: design.report }, 'the designer').pendingResearch,
  rounds,
  finalVerdict: review ? (approved(review) ? 'APPROVED' : 'NEEDS FIXES') : 'JUDGE FAILED',
  findingsLeft: review ? fit({ findings: review.findings, report: review.report }, 'the last review').findings : [],
  newOwnerItems,
  scribe: fit(scribe, 'the scribe'),
})
