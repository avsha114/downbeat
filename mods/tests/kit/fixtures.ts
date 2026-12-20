// Real Downbeat runs as kit fixtures, and the states no real run left behind derived
// from them in code. A fixture lands under a chosen checkout root with every file
// modified `ageMs` before a chosen time, so the same run reads as live, waiting or
// dormant. The real runs were recorded once with fixtures/make-fixtures.mjs and are
// kept by hand; the resilience run keeps only its journal, plan and requests.
import { ccAlignmentRun } from '../fixtures/cc-alignment-run.ts'
import { resilienceRun } from '../fixtures/resilience-run.ts'
import { ROOT, type Files } from './world.ts'

export type RunFixture = { id: string; storage: 'runs'; newestMs: number; files: Record<string, { text: string; ageMs: number }> }

export const REAL_RUNS = { cc: ccAlignmentRun, resilience: resilienceRun } satisfies Record<string, RunFixture>

/** A fixture placed in a file map: its run directory, and the time its ages count back from. */
export type LoadedRun = { id: string; runDir: string; root: string; now: number; files: Files }

export type LoadOptions = { root?: string; now?: number }

const MINUTE = 60_000

/**
 * The fixture's files under `<root>/.downbeat/<storage>/<id>`, each modified `ageMs` before `now`, with a `.git` folder
 * that makes `root` a checkout. `now` defaults to the run's newest modification, where the times its files hold agree
 * with their ages.
 */
export function loadRun(fixture: RunFixture, options: LoadOptions = {}): LoadedRun {
  const root = options.root ?? ROOT
  const now = options.now ?? fixture.newestMs
  const runDir = `${root}/.downbeat/${fixture.storage}/${fixture.id}`
  const files: Files = { [`${root}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: now - 60 * MINUTE } }
  for (const [path, file] of Object.entries(fixture.files)) files[`${runDir}/${path}`] = { text: file.text, mtimeMs: now - file.ageMs }
  return { id: fixture.id, runDir, root, now, files }
}

export type FindingDraft = { id: string; severity: string; file: string; description: string; evidence: string; fixedWhen: string; reviewer?: string }
export type ReceiptDraft = {
  stage: string
  role: string
  round: number
  generation?: number
  result: { complete: boolean; findings?: FindingDraft[]; resolved?: string[]; summary?: string; status?: string }
  session: string
  costUsd: null
  usage: unknown
  durationMs: number
  model?: string
  effort?: string
  served?: { models: string[]; efforts?: string[]; source: string }
  filed?: boolean
}
export type StageDraft = {
  status: string
  generation?: number
  requestId?: string
  claim?: { pid: number; checkPid?: number }
  implementationDone: boolean
  checksPassed: boolean
  error?: string
  review: { rounds: number; status: string; reviewers: string[]; open: FindingDraft[]; notes: FindingDraft[]; reason?: string }
}
export type JournalDraft = {
  id: string
  status: string
  planHash: string
  planRevision?: string
  storage?: string
  error?: string
  active: Record<string, string>
  stages: Record<string, StageDraft>
  receipts: ReceiptDraft[]
  events?: Array<{ kind: string; at: string; reason: string; mode?: string; stage?: string; cause?: string }>
}

export function journalOf(run: LoadedRun): JournalDraft {
  return JSON.parse(run.files[`${run.runDir}/run.json`]?.text ?? '{}') as JournalDraft
}

/** The run with its journal edited, written `ageMs` before its time. */
export function withJournal(run: LoadedRun, edit: (journal: JournalDraft) => void, ageMs = 30_000): LoadedRun {
  const journal = journalOf(run)
  edit(journal)
  return withFile(run, 'run.json', JSON.stringify(journal), ageMs)
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * The run with the run.json value at `path` (keys from the top, e.g. ['stages', '1', 'review', 'rounds']) set to
 * `value`, which may be one no Downbeat journal holds, written `ageMs` before its time.
 */
export function withJournalValue(run: LoadedRun, path: readonly string[], value: unknown, ageMs = 30_000): LoadedRun {
  const journal: unknown = JSON.parse(fileText(run, 'run.json'))
  const key = path.at(-1)
  const parent = path.slice(0, -1).reduce<unknown>((node, step) => isObject(node) ? node[step] : undefined, journal)
  if (!isObject(parent) || key === undefined) throw new Error(`run.json has no ${path.join('.')}`)
  parent[key] = value
  return withFile(run, 'run.json', JSON.stringify(journal), ageMs)
}

/** The run with a file of its run directory written `ageMs` before its time. */
export function withFile(run: LoadedRun, path: string, text: string, ageMs = 30_000): LoadedRun {
  return { ...run, files: { ...run.files, [`${run.runDir}/${path}`]: { text, mtimeMs: run.now - ageMs } } }
}

export function withoutFile(run: LoadedRun, path: string): LoadedRun {
  return withoutFiles(run, candidate => candidate === path)
}

/** The run without the files of its run directory whose relative path `isDropped`. */
export function withoutFiles(run: LoadedRun, isDropped: (path: string) => boolean): LoadedRun {
  const files = { ...run.files }
  for (const path of Object.keys(files)) if (path.startsWith(`${run.runDir}/`) && isDropped(path.slice(run.runDir.length + 1))) delete files[path]
  return { ...run, files }
}

export function fileText(run: LoadedRun, path: string): string {
  return run.files[`${run.runDir}/${path}`]?.text ?? ''
}

/** A request id made of one repeated hex digit, distinct per `digit`. */
export const requestId = (digit: string): string => digit.repeat(32)

/** A request file and the markers that put it in `state`, written for `stage`, `role` and `round`. */
export function withRequest(run: LoadedRun, id: string, dispatch: { stage: string; role: string; round?: number; model?: string; effort?: string }, state: 'queued' | 'running' | 'stopped' | 'completed', ageMs = 2 * MINUTE): LoadedRun {
  const { stage, role, round = 0, model, effort } = dispatch
  const request = { id, dispatch: { role, ...(model ? { model } : {}), ...(effort ? { effort } : {}), controller: { runDir: run.runDir, stage, round, generation: 0 }, prompt: `ROLE: ${role}` } }
  let next = withFile(run, `requests/${id}.json`, JSON.stringify(request), ageMs + MINUTE)
  if (state === 'queued') return next
  next = withFile(next, `requests/${id}.json.started`, String(run.now - ageMs), ageMs)
  if (state === 'stopped') return withFile(next, `requests/${id}.json.ended`, JSON.stringify({ pid: 4242, completed: false }), ageMs / 2)
  if (state === 'completed') {
    const result = role === 'implementer' ? { complete: true, status: 'complete', summary: 'done' } : { complete: true, findings: [], resolved: [], summary: 'no findings' }
    return withFile(next, `requests/${id}.json.complete`, JSON.stringify({ result, treeHash: 't', durationMs: ageMs / 2 }), ageMs / 2)
  }
  return next
}

export const finding = (id: string, severity: string, reviewer?: string): FindingDraft => ({
  id, severity, file: 'mods/progress/scan.ts', description: `${id} description`, evidence: `${id} evidence`, fixedWhen: `${id} fixed`, ...(reviewer ? { reviewer } : {}),
})

/** Why the stage of 'running before repair' is in repair, as run.json records it. */
export const REPAIR_REASON = 'Correctness asked for changes: repair the open major before the next review round'

const CC_COST_LINE = /^Dispatches: 17; .*$/m
const CHECK_LOG = /-check-\d+\.log$/

/** The cc run's report with its total cost line replaced and its worker-usage section removed. */
function reportWithCostLine(run: LoadedRun, line: string): string {
  const report = fileText(run, 'report.md').replace(CC_COST_LINE, line)
  return report.replace(/\n## Worker usage\n[\s\S]*?(?=\n## )/, '\n')
}

/** The cc plan cut down to its first stage, which leaves it with no integration gate. */
function singleStagePlan(run: LoadedRun): string {
  const lines = fileText(run, 'plan.yaml').split('\n')
  const second = lines.findIndex(line => line === "  - id: '2'")
  return `${lines.slice(0, second).join('\n')}\n`
}

const cc = () => loadRun(REAL_RUNS.cc)

/**
 * The states no real run has, each derived from a real fixture: run statuses, stage states, a review in repair, a
 * running stage before one in repair, a panel not yet filed, every claim state, receipts before their usage was back-filled, served efforts below plan,
 * each checkpoint mode, run and stage errors and a single-stage plan.
 */
export const SYNTHETIC_VARIANTS = {
  'run ready': () => {
    const prepared = withoutFiles(cc(), path => path.startsWith('requests/') || CHECK_LOG.test(path))
    const run = withJournal(prepared, journal => {
      journal.status = 'ready'
      journal.stages = {}
      journal.receipts = []
      journal.events = []
    })
    return withFile(run, 'report.md', reportWithCostLine(run, 'Dispatches: 0; estimated list-price cost: unavailable'))
  },
  'run running': () => withRequest(withJournal(cc(), journal => {
    journal.status = 'running'
    const stage = journal.stages['4']!
    stage.status = 'running'
    stage.implementationDone = false
    stage.checksPassed = false
    stage.requestId = requestId('a')
    journal.active = { '4': 'implementer' }
    delete journal.stages._integration
    journal.receipts = journal.receipts.filter(receipt => receipt.stage !== '4' && receipt.stage !== '_integration')
  }), requestId('a'), { stage: '4', role: 'implementer', model: 'opus', effort: 'medium' }, 'running'),
  'run blocked': () => withJournal(cc(), journal => {
    journal.status = 'blocked'
    const stage = journal.stages['2']!
    stage.status = 'blocked'
    stage.review.status = 'blocked'
    stage.review.reason = 'A repair did not resolve its finding; revise the approach before retrying'
    delete journal.stages._integration
  }),
  'run awaiting-merge': () => withJournal(cc(), journal => {
    journal.status = 'awaiting-merge'
    for (const stage of Object.values(journal.stages)) stage.status = 'passed'
  }),
  'stages pending, running and blocked': () => withRequest(withJournal(cc(), journal => {
    journal.status = 'running'
    journal.stages['2']!.status = 'pending'
    journal.stages['3']!.status = 'running'
    journal.stages['3']!.implementationDone = false
    journal.stages['3']!.requestId = requestId('b')
    journal.stages['4']!.status = 'blocked'
    journal.stages['4']!.error = 'Check "Kit" failed; evidence: 4-g0-r0-check-0.log'
    delete journal.stages._integration
    journal.active = { '3': 'implementer' }
    journal.receipts = journal.receipts.filter(receipt => receipt.stage === '1')
  }), requestId('b'), { stage: '3', role: 'implementer' }, 'running'),
  'review in repair': () => withJournal(cc(), journal => {
    journal.status = 'running'
    const stage = journal.stages['2']!
    stage.status = 'running'
    stage.review = { ...stage.review, status: 'repair', rounds: 1, open: [finding('DM-9', 'blocker', 'data-migration'), finding('FR-9', 'major', 'failure-recovery')] }
    journal.receipts.push(
      { stage: '2', role: 'data-migration', round: 0, result: { complete: true, findings: [finding('DM-9', 'blocker')], resolved: [], summary: 'blocker' }, session: `workflow-request:${requestId('c')}`, costUsd: null, usage: null, durationMs: 60_000, filed: true },
      { stage: '2', role: 'failure-recovery', round: 0, result: { complete: true, findings: [finding('FR-9', 'major')], resolved: [], summary: 'major' }, session: `workflow-request:${requestId('d')}`, costUsd: null, usage: null, durationMs: 60_000, filed: true },
    )
  }),
  'running before repair': () => withRequest(withJournal(cc(), journal => {
    journal.status = 'running'
    const running = journal.stages['2']!
    running.status = 'running'
    running.implementationDone = false
    running.checksPassed = false
    running.requestId = requestId('9')
    const repair = journal.stages['3']!
    repair.status = 'running'
    repair.review = { ...repair.review, status: 'repair', rounds: 1, open: [finding('C-7', 'major', 'correctness')], reason: REPAIR_REASON }
    journal.active = { '2': 'implementer' }
    delete journal.stages._integration
    journal.receipts = journal.receipts.filter(receipt => receipt.stage === '1')
  }), requestId('9'), { stage: '2', role: 'implementer' }, 'running'),
  'reviews not filed yet': () => withJournal(cc(), journal => {
    journal.status = 'running'
    const stage = journal.stages['4']!
    stage.status = 'running'
    stage.review = { ...stage.review, status: 'review', rounds: 0, reviewers: ['correctness', 'documentation-contract', 'security'] }
    journal.receipts = journal.receipts.filter(receipt => receipt.stage !== '4' || receipt.role === 'implementer')
    journal.receipts.push(
      { stage: '4', role: 'correctness', round: 0, result: { complete: true, findings: [finding('C-NEW', 'major'), finding('C-NIT', 'minor')], resolved: [], summary: 'changes' }, session: `workflow-request:${requestId('e')}`, costUsd: null, usage: null, durationMs: 60_000, filed: false },
      { stage: '4', role: 'documentation-contract', round: 0, result: { complete: true, findings: [], resolved: [], summary: 'pass' }, session: `workflow-request:${requestId('f')}`, costUsd: null, usage: null, durationMs: 60_000, filed: false },
    )
  }),
  'claims in every state': () => {
    let run = withJournal(cc(), journal => {
      journal.status = 'running'
      journal.active = { '1': 'correctness', '2': 'implementer', '3': 'security', '4': 'documentation-contract' }
      const ids: Record<string, string> = { '1': requestId('1'), '2': requestId('2'), '3': requestId('3'), '4': requestId('4') }
      for (const [stage, id] of Object.entries(ids)) {
        journal.stages[stage]!.status = 'running'
        journal.stages[stage]!.requestId = id
        journal.stages[stage]!.claim = { pid: 1000 + Number(stage) }
      }
      journal.stages._integration!.status = 'running'
      journal.stages._integration!.claim = { pid: 2000, checkPid: 2001 }
    })
    run = withRequest(run, requestId('1'), { stage: '1', role: 'correctness', model: 'opus', effort: 'high' }, 'queued')
    run = withRequest(run, requestId('2'), { stage: '2', role: 'implementer', model: 'opus', effort: 'xhigh' }, 'running')
    run = withRequest(run, requestId('3'), { stage: '3', role: 'security', model: 'sonnet', effort: 'medium' }, 'stopped')
    return withRequest(run, requestId('4'), { stage: '4', role: 'documentation-contract', model: 'opus', effort: 'medium' }, 'completed')
  },
  'receipts before back-fill': () => {
    const run = withJournal(cc(), journal => {
      for (const receipt of journal.receipts) {
        receipt.usage = null
        delete receipt.served
      }
    })
    return withFile(run, 'report.md', reportWithCostLine(run, 'Dispatches: 17; estimated list-price cost: unavailable'))
  },
  'receipts partly back-filled': () => {
    const run = withJournal(cc(), journal => {
      for (const receipt of journal.receipts.slice(10)) {
        receipt.usage = null
        delete receipt.served
      }
    })
    return withFile(run, 'report.md', reportWithCostLine(run, 'Dispatches: 17; estimated list-price cost: $12.5000 for 10 of 17 dispatches (Anthropic list prices retrieved 2026-10-02; not an invoice; unpriced: claude-opus-9-9)'))
  },
  'served efforts below plan': () => withJournal(cc(), journal => {
    for (const receipt of journal.receipts) {
      receipt.effort = 'xhigh'
      receipt.served = { models: ['claude-opus-5-5'], efforts: ['medium'], source: 'transcript' }
    }
  }),
  ...Object.fromEntries(['mod', 'fallback', 'disabled', 'resumed'].map(mode => [`checkpoint ${mode}`, () => withJournal(cc(), journal => {
    journal.events = [...journal.events ?? [], { kind: 'checkpoint', mode, reason: `checkpoint ${mode}`, at: new Date(REAL_RUNS.cc.newestMs).toISOString() }]
  })])) as Record<`checkpoint ${'mod' | 'fallback' | 'disabled' | 'resumed'}`, () => LoadedRun>,
  'run and stage errors': () => withJournal(cc(), journal => {
    journal.status = 'blocked'
    journal.error = 'Environment setup failed: npm ci exited with 1'
    journal.stages['3']!.status = 'blocked'
    journal.stages['3']!.error = 'Worker changed Git history or branch; only the controller may commit'
  }),
  'single-stage plan': () => {
    const run = withJournal(cc(), journal => {
      journal.planHash = 'f'.repeat(64)
      journal.stages = { '1': journal.stages['1']! }
      journal.receipts = journal.receipts.filter(receipt => receipt.stage === '1')
    })
    return withFile(run, 'plan.yaml', singleStagePlan(run), 90 * MINUTE)
  },
} satisfies Record<string, () => LoadedRun>

export type VariantName = keyof typeof SYNTHETIC_VARIANTS

/** An outside link and a credential a questions.md may quote, as QUESTION_SHAPES' last shape holds them. */
export const QUESTION_LINK = '[x](https://evil.example/x)'
export const QUESTION_SECRET = 'hunter2'

/**
 * questions.md as the parent model writes it free-form, one synthetic text per layout seen in real runs: a numbered
 * list, `## Q<n>` headings with a separate `## Answers` section, free headings, bullets only, and a heading over a quoted
 * credential and an outside link.
 */
export const QUESTION_SHAPES = {
  'a numbered list': [
    '# Deferred questions',
    '',
    '1. Should the deck keep its tab bar on one row at the 57-column dock?',
    '2. Does a reply fill the prompt or send it?',
    '',
  ].join('\n'),
  'headings and an Answers section': [
    '# Deferred questions',
    '',
    '## Q1: should the Runs tab keep its count badge at 57 columns?',
    '',
    'The badge costs two columns the seventh tab needs.',
    '',
    '## Q2 (non-blocking) — keep the drill-down beside the deck?',
    '',
    'Recommendation: keep it.',
    '',
    '## Answers',
    '',
    '- Q1: drop it there.',
    '',
  ].join('\n'),
  'free headings': [
    '# Open points',
    '',
    '## Dock width',
    '',
    'Is 57 columns the narrowest dock worth drawing?',
    '',
    '## Badge rule',
    '',
    'Which badges stay when the tab bar runs out of room?',
    '',
  ].join('\n'),
  'bullets only': [
    '- Should the mini list every question id?',
    '- Answer: only as many as fit, then a count.',
    '',
  ].join('\n'),
  'a credential and an outside link': [
    '# Deferred questions',
    '',
    '## Q1 (CRITICAL) rotate the leaked deploy password?',
    '',
    `password: ${QUESTION_SECRET}`,
    '',
    `The incident note is at ${QUESTION_LINK}.`,
    '',
  ].join('\n'),
} as const satisfies Record<string, string>

export type QuestionShape = keyof typeof QUESTION_SHAPES

/** 'run running' with questions.md holding `text`, written `ageMs` before its time. */
export function withQuestions(text: string, ageMs = 30_000): LoadedRun {
  return withFile(SYNTHETIC_VARIANTS['run running'](), 'questions.md', text, ageMs)
}
