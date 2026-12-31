// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The run reader behind the deck, over two real
// Downbeat runs (scrubbed by fixtures/make-fixtures.mjs) and the states derived from them in kit/fixtures.ts: the
// scanner's snapshot additions, Scanner.detail, the pure readers it is built from, and questions.md as the cleaners
// leave it.
import { describe, expect, test } from 'claude-code/testing'
import type { DownbeatProgressRequest, DownbeatProgressRun, DownbeatProgressRunDetail } from '../progress/types.ts'
import { LIMITS, Scanner, type Files } from '../progress/scan.ts'
import { planDetails, planStages } from '../progress/plan-index.ts'
import { costOf, decodeEntities, readReport, REPORT_CHARS, stageCosts } from '../progress/report-file.ts'
import { isWholeRead, QUESTION_TITLE_CHARS, QUESTIONS_CHARS, QUESTIONS_KEPT, readQuestions } from '../progress/questions-file.ts'
import { cleanRun, cleanRunDetail } from '../deck/view.tsx'
import { REDACTED } from '../deck/redact.ts'
import { findingsLedger, type LedgerReceipt } from '../progress/ledger.ts'
import { CHECK_LOG_READS_PER_SCAN, classifyCheckLog } from '../progress/check-logs.ts'
import { memoryFiles } from './kit/world.ts'
import { GROWTH_TIMEOUT_MS, elapsedTime, readingGrowthProblem } from './kit/timing.ts'
import {
  fileText, finding, journalOf, loadRun, REAL_RUNS, requestId, SYNTHETIC_VARIANTS, withFile, withJournal, withJournalValue, withoutFile, withoutFiles, withRequest,
  type LoadedRun, type VariantName,
} from './kit/fixtures.ts'

const MINUTE = 60_000

async function scanned(run: LoadedRun) {
  const record = { reads: [] as string[], lists: [] as string[] }
  const scanner = new Scanner(memoryFiles(run.files, record))
  const snapshot = await scanner.scan(run.root, run.now, true, true)
  const view = snapshot.runs.find(candidate => candidate.runDir === run.runDir)
  if (!view) throw new Error(`no run at ${run.runDir}: ${snapshot.problems.join('; ')}`)
  return { scanner, snapshot, view, record }
}

/** A run's detail with what only its journal tells present: the findings, the dispatch rows and the checks running. */
type JournalDetail = DownbeatProgressRunDetail & Required<Pick<DownbeatProgressRunDetail, 'findings' | 'dispatches' | 'checksRunning'>>

function journalRead(detail: DownbeatProgressRunDetail): JournalDetail {
  const { findings, dispatches, checksRunning } = detail
  if (!findings || !dispatches || !checksRunning) throw new Error(`the detail read no journal: ${detail.problems.join('; ')}`)
  return { ...detail, findings, dispatches, checksRunning }
}

/** The detail once the per-call read budget has read everything: called until it stops changing. */
async function settledDetail(scanner: Scanner, view: DownbeatProgressRun, now: number): Promise<JournalDetail> {
  let previous = ''
  for (let call = 0; call < 40; call += 1) {
    const detail = await scanner.detail(view, now)
    const text = JSON.stringify(detail)
    if (text === previous) return journalRead(detail)
    previous = text
  }
  throw new Error('the detail kept changing')
}

async function detailOf(run: LoadedRun) {
  const { scanner, snapshot, view, record } = await scanned(run)
  return { scanner, snapshot, view, record, detail: await settledDetail(scanner, view, run.now) }
}

const keyOf = (item: { stage: string; reviewer: string; id: string }) => `${item.stage}/${item.reviewer}/${item.id}`
const counted = (detail: JournalDetail, state: string) => detail.findings.filter(item => item.state === state)
const logName = (log: { stage: string; generation: number; round: number; index: number }) => `${log.stage}-g${log.generation}-r${log.round}-check-${log.index}`

/** The Est. USD of report.md's `| Total |` row. */
function reportTotal(run: LoadedRun): number {
  const match = /^\| Total \|.*\| \$(\d+\.\d+) \|$/m.exec(fileText(run, 'report.md'))
  if (!match) throw new Error('report.md has no Total row')
  return Number(match[1])
}

/** Expected wave receipts worked out from the fixture's own receipts and `.started` texts. */
function expectedWave(run: LoadedRun, stages: string[]) {
  const receipts = journalOf(run).receipts.filter(receipt => stages.includes(receipt.stage))
  const spans = receipts.map(receipt => {
    const id = /request:([0-9a-f]{32})$/.exec(receipt.session)?.[1] ?? ''
    const start = Number(fileText(run, `requests/${id}.json.started`))
    return { start, end: start + receipt.durationMs }
  })
  return {
    workers: receipts.length,
    busyMs: receipts.reduce((sum, receipt) => sum + receipt.durationMs, 0),
    wallMs: Math.max(...spans.map(span => span.end)) - Math.min(...spans.map(span => span.start)),
  }
}

/** The ids of the run's request files. */
const requestIdsOf = (run: LoadedRun): string[] => Object.keys(run.files).flatMap(path => /\/requests\/([0-9a-f]{32})\.json$/.exec(path)?.[1] ?? [])

const recordOf = (detail: DownbeatProgressRunDetail, id: string): DownbeatProgressRequest | undefined => detail.requests.find(request => request.id === id)

/** A request marker's JSON as the fixture holds it. */
function markerJson(run: LoadedRun, id: string, marker: string): Record<string, unknown> {
  const parsed: Record<string, unknown> = JSON.parse(fileText(run, `requests/${id}.json.${marker}`))
  return parsed
}

const hasMarker = (run: LoadedRun, id: string, marker: string): boolean => run.files[`${run.runDir}/requests/${id}.json.${marker}`] !== undefined

/** When a fixture file was last modified, as the loaded run dates it. */
const modifiedAt = (run: LoadedRun, path: string): number => run.files[`${run.runDir}/${path}`]?.mtimeMs ?? NaN

/** The run without the request files of `id` whose marker is one of `markers`. */
const withoutMarkers = (run: LoadedRun, id: string, markers: string[]): LoadedRun => withoutFiles(run, path => markers.some(marker => path === `requests/${id}.json.${marker}`))

describe('a real run: cc-2-1-292 alignment', () => {
  test('reads the estimated cost and dispatch count from the total cost line', async () => {
    const { detail, view } = await detailOf(loadRun(REAL_RUNS.cc))
    expect(detail.cost).toMatchObject({ estimatedUsd: 25.9042, priced: 17, dispatches: 17, isUnavailable: false, retrieved: '2026-10-02' })
    expect(detail.dispatches).toHaveLength(17)
    expect(view.dispatches).toBe(17)
  })

  test('sums the worker-usage estimate per stage to the report total', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { detail } = await detailOf(run)
    const stages = Object.values(detail.cost?.byStage ?? {})
    expect(stages.every(stage => !stage.isPartial)).toBe(true)
    expect(Math.abs(stages.reduce((sum, stage) => sum + stage.usd, 0) - reportTotal(run))).toBeLessThan(0.0005 * 17)
  })

  test('holds nine minor notes and no blocking, pending or resolved findings', async () => {
    const { detail } = await detailOf(loadRun(REAL_RUNS.cc))
    expect([counted(detail, 'open'), counted(detail, 'pending'), counted(detail, 'resolved')].map(list => list.length)).toEqual([0, 0, 0])
    expect(counted(detail, 'note')).toHaveLength(9)
    expect(counted(detail, 'note').every(note => note.severity === 'minor' && note.round === undefined)).toBe(true)
  })

  test('classifies all 37 check logs as passing and names each by the check whose command it ran', async () => {
    const { detail } = await detailOf(loadRun(REAL_RUNS.cc))
    expect(detail.checkLogs).toHaveLength(37)
    expect(detail.checkLogs.every(log => log.status === 'pass' && log.name !== undefined && log.command !== undefined)).toBe(true)
    const gate = detail.checkLogs.filter(log => log.stage === '_integration')
    expect(gate.map(log => log.index)).toEqual([...Array(17).keys()])
    expect(gate[0]?.name).toBe('Served-effort receipt tests')
    expect(gate.at(-1)?.name).toBe('Full downbeat scripts suite')
  })

  test('reads each stage brief, acceptance and checks, and the integration brief and checks, from plan.yaml', async () => {
    const { detail } = await detailOf(loadRun(REAL_RUNS.cc))
    const plan = detail.plan
    expect(plan?.stages.map(stage => stage.id)).toEqual(['1', '2', '3', '4'])
    const first = plan?.stages[0]
    expect(first?.brief).toStartWith('Facts (scripts):\n- Each assistant record in a Claude Code transcript')
    expect(first?.acceptance).toHaveLength(5)
    expect(first?.acceptance[0]).toStartWith('evidenceFromLines and stoppedWorkerHook record each serving record')
    expect(first?.checks.map(check => [check.name, check.stageOnly])).toEqual([
      ['Served-effort receipt tests', false], ['Comment discipline, prompt pins and command fences', false],
      ['Finalize commands name served-effort warnings', false], ['Aux drift-screen lines untouched', true], ['Type check', false],
    ])
    expect(first?.checks[3]?.command).toStartWith('test -n "${DOWNBEAT_STAGE_BASE:-}" && git cat-file -e')
    expect(first?.checks[3]?.command).not.toContain('\n')
    expect(plan?.integration?.brief).toStartWith('Verify the four stages compose on the integrated branch.\n- Stage 2')
    expect(plan?.integration?.checks.map(check => check.name)).toEqual(['Full downbeat scripts suite', 'Scripts type check'])
  })

  test('builds a receipt per wave from the dispatch rows, their start markers and the per-stage cost', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { detail, view } = await detailOf(run)
    expect(view.waves.map(wave => wave.stages.join('+'))).toEqual(['1+3', '2', '4', '_integration'])
    view.waves.forEach((wave, index) => {
      const receipt = detail.waveReceipts[index]
      expect(receipt).toMatchObject({ ...expectedWave(run, wave.stages), isPartial: false })
      const usd = wave.stages.reduce((sum, stage) => sum + (detail.cost?.byStage[stage]?.usd ?? 0), 0)
      expect(Math.abs((receipt?.usd ?? 0) - usd)).toBeLessThan(0.00005)
    })
    expect(detail.waveReceipts.reduce((sum, receipt) => sum + (receipt?.workers ?? 0), 0)).toBe(17)
  })

  test('joins each dispatch to its request through the receipt session', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { detail } = await detailOf(run)
    const last = detail.dispatches.at(-1)
    expect(last).toMatchObject({ stage: '_integration', role: 'documentation-contract', round: 0, generation: 0, requestId: 'fc58e3da4480fbc089d76b83195b6f2a', planned: { model: 'opus', effort: 'medium' }, served: { models: ['claude-opus-5-5'], efforts: [] }, durationMs: 126076, verdict: 'pass', isFiled: true })
    expect(last?.startedMs).toBe(Number(fileText(run, 'requests/fc58e3da4480fbc089d76b83195b6f2a.json.started')))
    expect(last?.tokens).toEqual({ input: 42, output: 11581, cacheRead: 1123061, cacheWrite: 82258 })
    expect(detail.dispatches.filter(row => row.role === 'implementer').every(row => row.verdict === undefined)).toBe(true)
  })

  test('starts the run at its earliest started request and names the main checkout', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { snapshot, view } = await scanned(run)
    const starts = Object.keys(run.files).filter(path => path.endsWith('.json.started')).map(path => run.files[path]!.mtimeMs)
    expect(view.startedMs).toBe(Math.min(...starts))
    expect(snapshot.mainCheckout).toBe(run.root)
  })
})

describe('a real run: downbeat unattended resilience', () => {
  const CANCELLED = ['39114708cc4762b1a418bac1585db309', '844a9dc6e228f3c6fd4b315fea78daf7', 'e491f828f5b1877f6333f024a17d98c2']
  const COMPLETED = '0043962c48764396dd57ce0cc657fe8d'

  test('starts every request at the time its .started holds and ends a completed one at that start plus its duration', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { detail } = await detailOf(run)
    const started = requestIdsOf(run).filter(id => /^\d+$/.test(fileText(run, `requests/${id}.json.started`).trim()))
    expect(started).toHaveLength(101)
    const completed = started.filter(id => hasMarker(run, id, 'complete'))
    expect(completed).toHaveLength(98)
    for (const id of started) expect(recordOf(detail, id)?.startedMs, id).toBe(Number(fileText(run, `requests/${id}.json.started`)))
    for (const id of completed) {
      const startedMs = Number(fileText(run, `requests/${id}.json.started`))
      expect(recordOf(detail, id), id).toMatchObject({ state: 'completed', end: 'complete', endedMs: startedMs + Number(markerJson(run, id, 'complete').durationMs) })
    }
  })

  test('ends each cancelled request at the time its cancellation names, with its reason', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { detail } = await detailOf(run)
    expect(requestIdsOf(run).filter(id => hasMarker(run, id, 'cancelled')).sort()).toEqual(CANCELLED)
    for (const id of CANCELLED) {
      const cancellation = markerJson(run, id, 'cancelled')
      expect(recordOf(detail, id), id).toMatchObject({ state: 'cancelled', end: 'cancelled', endedMs: Date.parse(String(cancellation.at)), cancelReason: cancellation.reason })
    }
  })

  test('ends a request stopped without a result at its stop record\'s time, or at its .ended without one', async () => {
    let run = withoutMarkers(loadRun(REAL_RUNS.resilience), COMPLETED, ['complete'])
    const workflowStopped = CANCELLED[1]!
    run = withoutMarkers(run, workflowStopped, ['cancelled'])
    const endedOnly = requestIdsOf(run).find(id => id !== COMPLETED && hasMarker(run, id, 'complete') && hasMarker(run, id, 'ended'))!
    run = withoutMarkers(run, endedOnly, ['complete', 'worker-stopped'])
    const { detail } = await detailOf(run)
    expect(recordOf(detail, COMPLETED)).toMatchObject({ state: 'stopped', end: 'stopped', endedMs: Date.parse(String(markerJson(run, COMPLETED, 'worker-stopped').at)) })
    expect(recordOf(detail, workflowStopped)).toMatchObject({ state: 'stopped', end: 'stopped', endedMs: Date.parse('2026-10-15T07:24:57.741Z'), stop: { kind: 'Workflow', models: [], efforts: [] } })
    expect(recordOf(detail, endedOnly)).toMatchObject({ state: 'stopped', end: 'ended', endedMs: modifiedAt(run, `requests/${endedOnly}.json.ended`) })
    expect(recordOf(detail, endedOnly)?.stop).toBeUndefined()
  })

  test('reads a request reconcile cancelled before it started as cancelled, with no start time', async () => {
    const at = '2026-10-15T09:00:00.000Z'
    let run = withoutMarkers(loadRun(REAL_RUNS.resilience), COMPLETED, ['complete', 'ended', 'worker-stopped'])
    run = withFile(run, `requests/${COMPLETED}.json.started`, 'cancelled-before-start', 60_000)
    run = withFile(run, `requests/${COMPLETED}.json.cancelled`, JSON.stringify({ reason: 'never started', at }), 60_000)
    const { detail } = await detailOf(run)
    const record = recordOf(detail, COMPLETED)
    expect(record).toMatchObject({ state: 'cancelled', end: 'cancelled', endedMs: Date.parse(at), cancelReason: 'never started' })
    expect(record?.startedMs).toBeUndefined()
  })

  test('carries each SubagentStop record\'s agent, served models and efforts and transcript on its request, never its handle', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { detail } = await detailOf(run)
    const stopped = requestIdsOf(run).filter(id => hasMarker(run, id, 'worker-stopped') && markerJson(run, id, 'worker-stopped').kind === 'SubagentStop')
    expect(stopped).toHaveLength(100)
    for (const id of stopped) {
      const { agentId, models, efforts, at, transcript } = markerJson(run, id, 'worker-stopped')
      expect(recordOf(detail, id)?.stop, id).toEqual({ kind: 'SubagentStop', agentId, models, efforts, at: Date.parse(String(at)), transcript })
    }
    expect(recordOf(detail, COMPLETED)?.stop?.transcript).toMatch(/^\/home\/dev\/.*\/agent-a1111111111112222\.jsonl$/)
    expect(JSON.stringify(detail.requests)).not.toContain('handle')
  })

  test('counts every request file as a record or an unread request on each call, oldest start first once all are read', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { scanner, view } = await scanned(run)
    const first = await scanner.detail(view, run.now)
    expect(first.requests.length + first.unreadRequests).toBe(101)
    expect(first.unreadRequests).toBeGreaterThan(0)
    expect(first.problems).toEqual([])
    const settled = await settledDetail(scanner, view, run.now)
    expect([settled.requests.length, settled.unreadRequests]).toEqual([101, 0])
    const starts = settled.requests.map(request => request.startedMs ?? NaN)
    expect(starts).toEqual([...starts].sort((a, b) => a - b))
    expect(settled.problems).toEqual([])
  })

  test('names each request\'s stage, role, round, generation and planned model and effort from its request file', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { detail } = await detailOf(run)
    for (const id of requestIdsOf(run)) {
      const request: { dispatch: { role: string; model: string; effort: string; controller: { stage: string; round: number; generation: number } } } = JSON.parse(fileText(run, `requests/${id}.json`))
      const { dispatch } = request
      const { stage, round, generation } = dispatch.controller
      expect(recordOf(detail, id), id).toMatchObject({ stage, role: dispatch.role, round, generation, planned: { model: dispatch.model, effort: dispatch.effort } })
    }
    expect(recordOf(detail, CANCELLED[1]!)).toMatchObject({ stage: '7', role: 'implementer', round: 2, generation: 2 })
  })

  test('reads each stage entry\'s worktree, branch, commits and review from run.json', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { detail } = await detailOf(run)
    type Entry = { worktree: string; branch: string; base: string; head: string; review: { rounds: number; reviewers: string[]; status: string; reason: string } }
    const journal: { stages: Record<string, Entry> } = JSON.parse(fileText(run, 'run.json'))
    const entries = journal.stages
    expect(Object.keys(detail.stages ?? {})).toEqual(Object.keys(entries))
    for (const [id, entry] of Object.entries(entries)) {
      const { worktree, branch, base, head, review } = entry
      expect(detail.stages?.[id], id).toStrictEqual({ worktree, branch, base, head, rounds: review.rounds, reviewers: review.reviewers, reviewStatus: review.status })
    }
    expect(detail.stages?.['7']).toMatchObject({ rounds: 2, reviewers: ['correctness', 'security', 'failure-recovery'], reviewStatus: 'passed' })
  })

  test('reads a stage entry\'s review reason, and leaves out what an entry does not hold', async () => {
    let run = withJournalValue(loadRun(REAL_RUNS.resilience), ['stages', '2', 'review', 'reason'], 'A repair did not resolve its finding')
    run = withJournalValue(run, ['stages', '3', 'worktree'], 42)
    run = withJournalValue(run, ['stages', '3', 'head'], '')
    const { detail } = await detailOf(run)
    expect(detail.stages?.['2']?.reason).toBe('A repair did not resolve its finding')
    expect(detail.stages?.['3']).not.toHaveProperty('worktree')
    expect(detail.stages?.['3']).not.toHaveProperty('head')
    expect(detail.stages?.['3']).not.toHaveProperty('reason')
  })
})

describe('the committed fixtures', () => {
  const FORBIDDEN = [
    /\/Users\/|\/private\/|\/var\/folders\//, /(?:tsk|sk|rk)_live_/, /gh[pousr]_[A-Za-z0-9]{20,}/, /github_pat_/, /AIza[0-9A-Za-z_-]{35}/,
    /AKIA[0-9A-Z]{16}/, /xox[abpr]-/, /sk-ant-/, /Bearer ey/, /BEGIN [A-Z ]*PRIVATE KEY/, /PROBEKEY|s3cretpass|hunter2|swordfish/i,
  ]
  const isHighEntropy = (run: string) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run) && !/^[0-9a-fA-F-]+$/.test(run)

  test('hold no home or temp path, secret shape or high-entropy token once their entities are decoded', () => {
    const leaks: string[] = []
    for (const fixture of Object.values(REAL_RUNS)) {
      for (const [path, file] of Object.entries(fixture.files)) {
        const text = decodeEntities(file.text)
        for (const shape of FORBIDDEN) if (shape.test(text)) leaks.push(`${fixture.id}/${path}: ${shape.source}`)
        for (const run of text.match(/[A-Za-z0-9_-]{32,}/g) ?? []) if (isHighEntropy(run)) leaks.push(`${fixture.id}/${path}: ${run}`)
      }
    }
    expect(leaks).toEqual([])
  })
})

describe('the total cost line', () => {
  const header = '# Downbeat run demo\n\nStatus: **running**\n'
  test('reads the priced form with its retrieval date', () => {
    expect(costOf(`${header}Dispatches: 3; estimated list-price cost: $1.5000 for 2 of 3 dispatches (Anthropic list prices retrieved 2026-10-02; not an invoice; unpriced: claude&#95;next)\n`))
      .toEqual({ estimatedUsd: 1.5, priced: 2, dispatches: 3, isUnavailable: false, retrieved: '2026-10-02', byStage: {} })
  })

  test('reads the unavailable form', () => {
    expect(costOf(`${header}Dispatches: 3; estimated list-price cost: unavailable\n`)).toEqual({ dispatches: 3, isUnavailable: true, byStage: {} })
  })

  test('gives no cost for a layout it does not know, or none at all', () => {
    expect(costOf(`${header}Dispatches: 4; spent: plenty\n`)).toBeUndefined()
    expect(costOf(header)).toBeUndefined()
    expect(readReport(header, header.length)).toEqual({ report: { text: header, bytes: header.length, isTruncated: false } })
  })

  test('decodes the numeric and named entities report.ts writes', () => {
    expect(decodeEntities('&#95;integration &#124; a&#92;b &#x2A; &amp; &lt;x&gt; &bogus; &#0;')).toBe('_integration | a\\b * & <x> &bogus; &#0;')
  })

  test('sums worker-usage rows per stage, a repeated row included, and marks a stage with unpriced cells partial', () => {
    const table = [
      '## Worker usage', '', 'Read from the worker transcripts of 4 of 4 dispatches.', '',
      '| Stage / role / round | Served | Input | Cache read | Cache write 5m / 1h | Output | Est. USD |', '|---|---|---:|---:|---:|---:|---:|',
      '| 1 / implementer / 0 | m | 1 | 1 | 1 / 0 | 1 | $1.2500 |',
      '| 1 / implementer / 0 | m | 1 | 1 | 1 / 0 | 1 | $0.2500 |',
      '| &#95;integration / correctness / 0 | m | 1 | 1 | 1 / 0 | 1 | unpriced |',
      '| 2 / security / 1 | m | 1 | 1 | 1 / 0 | 1 | $2.0000 + unpriced |',
      '', '| Model | Messages | Input | Cache read | Cache write 5m / 1h | Output | Est. USD |', '|---|---:|---:|---:|---:|---:|---:|',
      '| m | 4 | 4 | 4 | 4 / 0 | 4 | $3.5000 + unpriced |', '| Total | 4 | 4 | 4 | 4 / 0 | 4 | $3.5000 + unpriced |', '', '## Findings',
    ].join('\n')
    expect(stageCosts(`${header}\n${table}\n`)).toEqual({ '1': { usd: 1.5, isPartial: false }, _integration: { usd: 0, isPartial: true }, '2': { usd: 2, isPartial: true } })
    expect(stageCosts(`${header}\n## Served models\n\n| 1 / implementer / 0 | opus / high | m | 2.1.292 |\n`)).toEqual({})
  })
})

describe('the findings ledger', () => {
  const report = (stage: string, role: string, round: number, findings: ReturnType<typeof finding>[], resolved: string[] = [], filed?: boolean): LedgerReceipt => ({
    stage, role, round, result: { complete: true, findings, resolved, summary: '' }, ...(filed === undefined ? {} : { filed }),
  })

  test('counts a finding in a reviewer report the controller has not filed as pending, never open', async () => {
    const { detail, view } = await detailOf(SYNTHETIC_VARIANTS['reviews not filed yet']())
    const stage4 = detail.findings.filter(item => item.stage === '4' && item.state !== 'note')
    expect(stage4.map(item => [item.id, item.state, item.reviewer, item.round])).toEqual([['C-NEW', 'pending', 'correctness', 0], ['C-NIT', 'pending', 'correctness', 0]])
    expect(view.stages.find(stage => stage.id === '4')?.open).toEqual({ blocker: 0, major: 0 })
    expect(detail.dispatches.filter(row => row.stage === '4' && row.role !== 'implementer').map(row => [row.role, row.verdict, row.isFiled])).toEqual([['correctness', 'changes', false], ['documentation-contract', 'pass', false]])
  })

  test('ignores a resolution another reviewer lists for a finding it did not raise', () => {
    const { findings } = findingsLedger({ '2': { review: { open: [], notes: [] } } }, [
      report('2', 'security', 0, [finding('SEC-1', 'major')]),
      report('2', 'correctness', 1, [], ['SEC-1']),
    ])
    expect(findings).toEqual([])
  })

  test('counts a resolution only after the raising it resolves, and a raise again after it reopens the finding', () => {
    const { findings } = findingsLedger({ '1': { review: { open: [], notes: [] } } }, [
      report('1', 'security', 0, [finding('S-1', 'major')], ['S-1']),
      report('1', 'security', 1, [finding('S-2', 'blocker')]),
      report('1', 'security', 2, [], ['S-2']),
      report('1', 'security', 3, [finding('S-2', 'major')]),
    ])
    expect(findings).toEqual([])
  })

  test('orders receipts by round within a stage, whatever their journal order', () => {
    const { findings } = findingsLedger({ '1': { review: { open: [], notes: [] } } }, [
      report('1', 'security', 1, [], ['S-1']),
      report('1', 'security', 0, [finding('S-1', 'major')]),
    ])
    expect(findings.map(item => [item.id, item.state, item.round])).toEqual([['S-1', 'resolved', 0]])
  })

  test('takes no resolution from a reviewer report the controller has not filed', () => {
    const { findings } = findingsLedger({ '1': { review: { open: [], notes: [] } } }, [
      report('1', 'security', 0, [finding('S-1', 'major')]),
      report('1', 'security', 1, [], ['S-1'], false),
    ])
    expect(findings).toEqual([])
  })

  test('takes no finding and no resolution from an incomplete reviewer report', () => {
    const { findings } = findingsLedger({ '1': { review: { open: [], notes: [] } } }, [
      report('1', 'security', 0, [finding('S-1', 'major')]),
      { stage: '1', role: 'security', round: 1, result: { complete: false, findings: [], resolved: ['S-1'] } },
      { stage: '1', role: 'correctness', round: 1, filed: false, result: { complete: false, findings: [finding('C-1', 'blocker')], resolved: [] } },
    ])
    expect(findings).toEqual([])
  })

  test('shows a finding a reviewer raises again before its panel files only as open', () => {
    const { findings } = findingsLedger({ '1': { review: { open: [finding('S-1', 'major', 'security')], notes: [] } } }, [
      report('1', 'security', 0, [finding('S-1', 'major')]),
      report('1', 'security', 1, [finding('S-1', 'major')], [], false),
    ])
    expect(findings.map(item => [keyOf(item), item.state])).toEqual([['1/security/S-1', 'open']])
  })

  test('shows a finding a filed report resolved only as open while the journal still holds it open', () => {
    const { findings } = findingsLedger({ '1': { review: { open: [finding('S-1', 'major', 'security')], notes: [] } } }, [
      report('1', 'security', 0, [finding('S-1', 'major')]),
      report('1', 'security', 1, [], ['S-1']),
    ])
    expect(findings.map(item => [keyOf(item), item.state])).toEqual([['1/security/S-1', 'open']])
  })

  test('counts recorded findings it cannot read instead of inventing their fields', () => {
    const { findings, unreadable } = findingsLedger({ '1': { review: { open: [{ id: 'X' }, null], notes: [{ ...finding('N-1', 'minor'), reviewer: 'security' }, 'note'] } } }, [
      { stage: '1', role: 'security', round: 0, filed: false, result: { complete: true, findings: [{ id: 'Y', severity: 'urgent' }, { id: 'Z', severity: 'minor' }] } },
    ])
    expect(unreadable).toBe(4)
    expect(findings.map(item => [item.id, item.state, item.file, item.evidence])).toEqual([['Z', 'pending', '', ''], ['N-1', 'note', 'mods/progress/scan.ts', 'N-1 evidence']])
  })
})

describe('the plan reader', () => {
  const plan = (stages: string, rest = '') => `downbeat: 2\nname: demo\nstages:\n${stages}${rest}`

  test('keeps a literal brief\'s line breaks and joins a folded one\'s lines', () => {
    const detail = planDetails(plan([
      "  - id: '1'", '    title: One', '    dependsOn: []', '    brief: |', '      Facts:', '      - first', '', '      Change:', '    acceptance:', '      - plain item',
      "      - 'single ''quoted'' item'", '      - "double \\"quoted\\" item"', '      - >-', '        folded item', '        over two lines',
      "  - id: '2'", '    title: Two', "    dependsOn: ['1']", '    brief: >-', '      folded', '      brief', '',
      '      second paragraph', '',
    ].join('\n')))
    expect(detail?.stages.map(stage => stage.brief)).toEqual(['Facts:\n- first\n\nChange:\n', 'folded brief\nsecond paragraph'])
    expect(detail?.stages[0]?.acceptance).toEqual(['plain item', "single 'quoted' item", 'double "quoted" item', 'folded item over two lines'])
    expect(detail?.stages[1]?.acceptance).toEqual([])
  })

  test('reads checks with their stageOnly flag, and the integration brief and checks', () => {
    const detail = planDetails(plan([
      "  - id: '1'", '    dependsOn: []', '    checks:', '      - name: Unit', '        command: npm test', '        timeoutSec: 60',
      '      - name: Own diff', '        stageOnly: true', '        command: >-', '          git diff --stat', '          "$DOWNBEAT_STAGE_BASE"', '',
    ].join('\n'), ['integration:', '  brief: |', '    Compose.', '  checks:', '    - name: All', '      command: npm run all', ''].join('\n')))
    expect(detail?.stages[0]?.checks).toEqual([{ name: 'Unit', command: 'npm test', stageOnly: false }, { name: 'Own diff', command: 'git diff --stat "$DOWNBEAT_STAGE_BASE"', stageOnly: true }])
    expect(detail?.stages[0]?.title).toBe('1')
    expect(detail?.integration).toEqual({ brief: 'Compose.\n', checks: [{ name: 'All', command: 'npm run all', stageOnly: false }] })
  })

  test('reads the integration repair\'s files only when the plan lists them', () => {
    const stages = ["  - id: '1'", '    dependsOn: []', ''].join('\n')
    const listed = planDetails(plan(stages, ['integration:', '  brief: Compose.', '  files:', '    - docs/a.md', "    - 'b c.ts'", ''].join('\n')))
    expect(listed?.integration).toStrictEqual({ brief: 'Compose.', checks: [], files: ['docs/a.md', 'b c.ts'] })
    expect(planDetails(plan(stages, ['integration:', '  brief: Compose.', ''].join('\n')))?.integration).toStrictEqual({ brief: 'Compose.', checks: [] })
  })

  test('reads each stage\'s files from a flow or a block list, none when the stage lists none', () => {
    const detail = planDetails(plan([
      "  - id: '1'", '    dependsOn: []', '    files: [a.ts, b/c.ts]',
      "  - id: '2'", "    dependsOn: ['1']", '    files:', '      - d.ts', "      - 'e f.ts'",
      "  - id: '3'", "    dependsOn: ['2']", '',
    ].join('\n')))
    expect(detail?.stages.map(stage => stage.files)).toEqual([['a.ts', 'b/c.ts'], ['d.ts', 'e f.ts'], []])
  })

  test('leaves out a field it cannot read without failing the stage graph', () => {
    const source = plan([
      "  - id: '1'", '    title: One', '    dependsOn: []', '    files: [a.ts]', '    brief: {flow: map}', '    acceptance: not a list',
      '    checks:', '      - name: Unit', '      - name: Lint', '        command: npm run lint', '',
    ].join('\n'))
    expect(planDetails(source)?.stages).toEqual([{ id: '1', title: 'One', acceptance: [], files: ['a.ts'], checks: [] }])
    expect(planStages(source)).toEqual([{ id: '1', title: 'One', dependsOn: [], files: ['a.ts'] }])
    expect(planDetails('downbeat: 2\nname: demo\n')).toBeUndefined()
  })
})

describe('tolerant reads', () => {
  test('lists a half-written run.json as a problem and keeps what the journal last read whole holds', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { scanner, view } = await scanned(run)
    const whole = await settledDetail(scanner, view, run.now)
    const path = `${run.runDir}/run.json`
    run.files[path] = { text: run.files[path]!.text.slice(0, 5_000), mtimeMs: run.now }
    const detail = await scanner.detail(view, run.now + 1_000)
    expect(detail.problems.some(problem => problem.startsWith('run.json: '))).toBe(true)
    expect([detail.findings, detail.dispatches, detail.checksRunning]).toEqual([whole.findings, whole.dispatches, whole.checksRunning])
    expect(counted(journalRead(detail), 'note')).toHaveLength(9)
    expect(detail.waveReceipts).toEqual(whole.waveReceipts)
    expect(detail.plan).toEqual(whole.plan)
    expect(detail.checkLogs).toHaveLength(37)
    expect(detail.cost?.estimatedUsd).toBe(25.9042)
  })

  test('leaves the journal\'s fields out, never empty, while no journal of the run has read whole', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { view } = await scanned(run)
    const path = `${run.runDir}/run.json`
    run.files[path] = { text: run.files[path]!.text.slice(0, 5_000), mtimeMs: run.now }
    const detail = await new Scanner(memoryFiles(run.files)).detail(view, run.now + 1_000)
    expect(detail.problems.some(problem => problem.startsWith('run.json: '))).toBe(true)
    expect([detail.findings, detail.dispatches, detail.checksRunning]).toEqual([undefined, undefined, undefined])
    expect(detail.waveReceipts).toEqual(view.waves.map(() => undefined))
    expect(detail.plan).toBeUndefined()
    expect(detail.checkLogs).toHaveLength(37)
  })

  test('leaves the report and cost out when report.md is missing', async () => {
    const { detail } = await detailOf(withoutFile(loadRun(REAL_RUNS.cc), 'report.md'))
    expect(detail.report).toBeUndefined()
    expect(detail.cost).toBeUndefined()
    expect(detail.problems).toEqual([])
    expect(detail.waveReceipts.every(receipt => receipt?.isPartial === true && receipt.usd === undefined)).toBe(true)
  })

  test('keeps a log with no result line unread and lists it', async () => {
    const run = withFile(loadRun(REAL_RUNS.cc), '4-g0-r0-check-2.log', 'command: npm test\ncwd: /repo\n\n RUN  v3\n', 1_000)
    const { detail } = await detailOf(run)
    expect(detail.checkLogs.find(log => logName(log) === '4-g0-r0-check-2')).toMatchObject({ status: 'unread', command: 'npm test' })
    expect(detail.problems).toEqual(['4-g0-r0-check-2.log has no result line yet'])
    expect(classifyCheckLog('')).toEqual({ status: 'unread' })
    expect(classifyCheckLog('command: a\ncwd: b\n\nerror: Check timed out after 30s\n')).toEqual({ status: 'fail', command: 'a', message: 'Check timed out after 30s' })
  })

  test('lists a half-written request file as a problem, names its worker by the request, and reads it again once it is whole', async () => {
    const implementer = requestId('2')
    const security = requestId('9')
    let run = withRequest(SYNTHETIC_VARIANTS['claims in every state'](), security, { stage: '4', role: 'security', round: 2, model: 'sonnet', effort: 'low' }, 'running', 30_000)
    const whole = { [implementer]: fileText(run, `requests/${implementer}.json`), [security]: fileText(run, `requests/${security}.json`) }
    run = withFile(run, `requests/${implementer}.json`, '{"id": "2222', 3 * MINUTE)
    run = withFile(run, `requests/${security}.json`, '{"id": "9999', 90_000)
    const { scanner, view, detail } = await detailOf(run)
    expect(view.claims.find(claim => claim.stage === '2' && claim.kind === 'dispatch')).toEqual({ stage: '2', kind: 'dispatch', role: 'implementer', state: 'running', sinceMs: run.now - 2 * MINUTE, lastTouchMs: run.now - 2 * MINUTE })
    expect(view.events).toContainEqual({ at: run.now - 30_000, text: 'request 99999999 started' })
    expect(detail.events).toContainEqual({ at: run.now - 2 * MINUTE, text: 'request 22222222 started' })
    expect([...detail.problems].sort()).toEqual([`requests/${implementer}.json is not whole JSON`, `requests/${security}.json is not whole JSON`])

    for (const id of [implementer, security]) run.files[`${run.runDir}/requests/${id}.json`] = { text: whole[id]!, mtimeMs: run.now + 1_000 }
    const later = run.now + 2_000
    const rescanned = (await scanner.scan(run.root, later, true, true)).runs.find(candidate => candidate.runDir === run.runDir)
    expect(rescanned?.claims.find(claim => claim.stage === '2' && claim.kind === 'dispatch')).toMatchObject({ model: 'opus', effort: 'xhigh' })
    expect(rescanned?.events).toContainEqual({ at: run.now - 30_000, stage: '4', text: 'security r2 started' })
    expect(rescanned?.events.length).toBeLessThanOrEqual(10)
    const settled = await settledDetail(scanner, rescanned!, later)
    expect(settled.events).toContainEqual({ at: run.now - 2 * MINUTE, stage: '2', text: 'implementer r0 started' })
    expect(settled.events).toContainEqual({ at: run.now - 30_000, stage: '4', text: 'security r2 started' })
    expect(settled.problems).toEqual([])
  })

  test('reads a start marker again once a worker finished writing it', async () => {
    const id = 'fc58e3da4480fbc089d76b83195b6f2a'
    const run = loadRun(REAL_RUNS.cc)
    const marker = run.files[`${run.runDir}/requests/${id}.json.started`]!
    const startedText = marker.text
    marker.text = ''
    const { scanner, view, detail } = await detailOf(run)
    expect(detail.problems).toEqual([`requests/${id}.json.started holds no start time`])
    expect(detail.dispatches.find(row => row.requestId === id)?.startedMs).toBeUndefined()
    marker.text = startedText
    const settled = await settledDetail(scanner, view, run.now + 1_000)
    expect(settled.problems).toEqual([])
    expect(settled.dispatches.find(row => row.requestId === id)?.startedMs).toBe(Number(startedText))
  })

  const CC_REQUEST = 'fc58e3da4480fbc089d76b83195b6f2a'

  test('leaves a half-written stop record off its request, lists it once, and reads it whole once it changed', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const path = `${run.runDir}/requests/${CC_REQUEST}.json.worker-stopped`
    const whole = run.files[path]!
    run.files[path] = { text: whole.text.slice(0, 40), mtimeMs: whole.mtimeMs }
    const { scanner, view, detail } = await detailOf(run)
    expect(recordOf(detail, CC_REQUEST)).toMatchObject({ state: 'completed', end: 'complete' })
    expect(recordOf(detail, CC_REQUEST)?.stop).toBeUndefined()
    expect(detail.problems).toEqual([`requests/${CC_REQUEST}.json.worker-stopped is not whole JSON`])
    run.files[path] = { text: whole.text, mtimeMs: whole.mtimeMs + 1 }
    const settled = await settledDetail(scanner, view, run.now + 1_000)
    expect(recordOf(settled, CC_REQUEST)?.stop).toMatchObject({ kind: 'SubagentStop', models: ['claude-opus-5-5'] })
    expect(settled.problems).toEqual([])
  })

  test('reads a stop record Downbeat rewrote again on the next scan, and one whose stamp is unchanged never', async () => {
    const run = withoutMarkers(loadRun(REAL_RUNS.cc), CC_REQUEST, ['complete'])
    const path = `${run.runDir}/requests/${CC_REQUEST}.json.worker-stopped`
    const { scanner, detail, record } = await detailOf(run)
    const first = markerJson(run, CC_REQUEST, 'worker-stopped')
    expect(recordOf(detail, CC_REQUEST)).toMatchObject({ state: 'stopped', end: 'stopped', endedMs: Date.parse(String(first.at)), stop: { agentId: first.agentId } })
    const rewrittenAt = run.now - MINUTE
    const rewritten = { ...first, agentId: 'a0123456789abcdef', at: new Date(rewrittenAt).toISOString() }
    run.files[path] = { text: JSON.stringify(rewritten), mtimeMs: run.files[path]!.mtimeMs + 1 }
    const later = run.now + 1_000
    const rescanned = (await scanner.scan(run.root, later, true, true)).runs[0]!
    const settled = await settledDetail(scanner, rescanned, later)
    expect(recordOf(settled, CC_REQUEST)).toMatchObject({ state: 'stopped', end: 'stopped', endedMs: rewrittenAt, stop: { kind: 'SubagentStop', agentId: 'a0123456789abcdef' } })
    expect(record.reads.filter(candidate => candidate === path)).toHaveLength(2)
    await scanner.scan(run.root, later + 1_000, true, true)
    await settledDetail(scanner, rescanned, later + 1_000)
    expect(record.reads.filter(candidate => candidate === path)).toHaveLength(2)
    expect(settled.problems).toEqual([])
  })

  test('keeps the last good listing of a requests folder that could not be listed after a good scan, with its problem, and reads it again once it lists', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const requestsFolder = `${run.runDir}/requests`
    const memory = memoryFiles(run.files)
    let isListingRefused = false
    const files: Files = {
      ...memory,
      list: async path => {
        if (isListingRefused && path === requestsFolder) throw new Error(`EMFILE: too many open files, scandir '${path}'`)
        return memory.list(path)
      },
    }
    const scanner = new Scanner(files)
    const view = (await scanner.scan(run.root, run.now, true, true)).runs[0]!
    const whole = await settledDetail(scanner, view, run.now)
    expect([whole.requests.length, whole.problems]).toEqual([17, []])
    isListingRefused = true
    const refused = [expect.stringMatching(/^requests\/ could not be listed: EMFILE: too many open files/)]
    const refusedDetail = await scanner.detail(view, run.now + 1_000)
    expect([refusedDetail.requests.length, refusedDetail.problems]).toEqual([17, refused])
    const rescannedAt = run.now + 2_000
    const refusedSnapshot = await scanner.scan(run.root, rescannedAt, true, true)
    const rescanned = refusedSnapshot.runs[0]!
    expect(refusedSnapshot.problems).toEqual([expect.stringMatching(new RegExp(`^${rescanned.id}: requests/ could not be listed: EMFILE: too many open files`))])
    expect(rescanned.claims, 'a refused listing sent the run\'s claims back to queued').toEqual(view.claims)
    const rescannedDetail = await scanner.detail(rescanned, rescannedAt)
    expect([rescannedDetail.requests.length, rescannedDetail.problems]).toEqual([17, refused])
    isListingRefused = false
    const settled = await settledDetail(scanner, rescanned, run.now + 3_000)
    expect([settled.requests.length, settled.problems]).toEqual([17, []])
    expect((await scanner.scan(run.root, run.now + 4_000, true, true)).problems).toEqual([])
  })

  const dormantRuns: Record<string, () => { run: LoadedRun; now: number }> = {
    'an abandoned run': () => {
      const run = withJournalValue(loadRun(REAL_RUNS.cc), ['status'], 'abandoned', 0)
      return { run, now: run.now }
    },
    'a merged run past the fresh-journal window': () => {
      const run = loadRun(REAL_RUNS.cc)
      return { run, now: run.now + 7 * 3_600_000 }
    },
  }
  for (const [name, dormantRun] of Object.entries(dormantRuns)) {
    test(`reports a refused requests listing on ${name} read dormant once per discovery pass, and drops it once the folder lists`, async () => {
      const { run, now } = dormantRun()
      const requestsFolder = `${run.runDir}/requests`
      const memory = memoryFiles(run.files)
      let isListingRefused = true
      const files: Files = {
        ...memory,
        list: async path => {
          if (isListingRefused && path === requestsFolder) throw new Error(`EMFILE: too many open files, scandir '${path}'`)
          return memory.list(path)
        },
      }
      const scanner = new Scanner(files)
      const isRefusedListing = (problem: string) => problem.startsWith(`${run.id}: requests/ could not be listed: EMFILE: too many open files`)
      const refusedScan = await scanner.scan(run.root, now, true, true)
      expect(refusedScan.runs.map(view => view.liveness)).toEqual(['dormant'])
      expect(refusedScan.problems.filter(isRefusedListing)).toHaveLength(1)
      for (const [offset, includeDormant] of [[1_000, false], [2_000, true]] as const) {
        const stillRefused = await scanner.scan(run.root, now + offset, true, includeDormant)
        expect(stillRefused.problems.filter(isRefusedListing), `discovery with includeDormant ${includeDormant} while refused`).toHaveLength(1)
      }
      isListingRefused = false
      for (const [offset, includeDormant] of [[3_000, false], [4_000, true]] as const) {
        const recovered = await scanner.scan(run.root, now + offset, true, includeDormant)
        const leftover = recovered.problems.filter(isRefusedListing)
        expect(leftover, `a discovery with includeDormant ${includeDormant} after the folder lists still holds: ${leftover.join('; ')}`).toEqual([])
        const fresh = await new Scanner(memoryFiles(run.files)).scan(run.root, now + offset, true, true)
        expect(recovered.runs, 'the view is rebuilt from the good listing').toEqual(fresh.runs)
      }
    })
  }

  test('lists a request file that names no worker and markers with no request file once each, by the request', async () => {
    const nameless = requestId('d')
    const orphan = requestId('e')
    let run = withFile(loadRun(REAL_RUNS.cc), `requests/${nameless}.json`, JSON.stringify({ id: nameless, dispatch: {} }), 3 * MINUTE)
    run = withFile(run, `requests/${nameless}.json.started`, String(run.now - 3 * MINUTE), 3 * MINUTE)
    run = withFile(run, `requests/${orphan}.json.started`, String(run.now - 2 * MINUTE), 2 * MINUTE)
    const { detail } = await detailOf(run)
    expect([...detail.problems].sort()).toEqual([`markers for ${orphan} have no request file`, `requests/${nameless}.json names no worker`])
    expect([detail.requests.length, detail.unreadRequests]).toEqual([17, 2])
  })

  test('leaves a completion over the read limit unread and its end time out, then reads it once it changed', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const path = `${run.runDir}/requests/${CC_REQUEST}.json.complete`
    run.files[path]!.size = 5 * 1024 * 1024
    const { scanner, view, detail, record } = await detailOf(run)
    expect(recordOf(detail, CC_REQUEST)).toMatchObject({ state: 'completed', end: 'complete' })
    expect(recordOf(detail, CC_REQUEST)?.endedMs).toBeUndefined()
    expect(detail.problems).toEqual([`requests/${CC_REQUEST}.json.complete is ${5 * 1024 * 1024} bytes, over the 4 MiB read limit`])
    expect(record.reads).not.toContain(path)
    delete run.files[path]!.size
    run.files[path]!.mtimeMs += 1
    const settled = await settledDetail(scanner, view, run.now + 1_000)
    const startedMs = Number(fileText(run, `requests/${CC_REQUEST}.json.started`))
    expect(recordOf(settled, CC_REQUEST)?.endedMs).toBe(startedMs + Number(markerJson(run, CC_REQUEST, 'complete').durationMs))
    expect(settled.problems).toEqual([])
  })

  test('counts a request whose file cannot be read as unread, lists why once, and reads it once it changed', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const path = `${run.runDir}/requests/${CC_REQUEST}.json`
    const denied = new Set([path])
    const memory = memoryFiles(run.files)
    const files: Files = {
      ...memory,
      read: async candidate => {
        if (denied.has(candidate)) throw new Error(`EACCES: permission denied, open '${candidate}'`)
        return memory.read(candidate)
      },
    }
    const scanner = new Scanner(files)
    const view = (await scanner.scan(run.root, run.now, true, true)).runs[0]!
    const detail = await settledDetail(scanner, view, run.now)
    expect(recordOf(detail, CC_REQUEST)).toBeUndefined()
    expect([detail.requests.length, detail.unreadRequests]).toEqual([16, 1])
    expect(detail.problems).toEqual([expect.stringMatching(new RegExp(`^requests/${CC_REQUEST}\\.json could not be read: EACCES: permission denied`))])
    denied.delete(path)
    run.files[path]!.mtimeMs += 1
    const settled = await settledDetail(scanner, view, run.now + 1_000)
    expect(recordOf(settled, CC_REQUEST)).toMatchObject({ stage: '_integration', role: 'documentation-contract', state: 'completed' })
    expect([settled.requests.length, settled.unreadRequests, settled.problems]).toEqual([17, 0, []])
  })

  test('leaves the start out of a .started reconcile is still writing, lists it once, and reads it as cancelled before start once whole', async () => {
    const id = requestId('c')
    const at = new Date(REAL_RUNS.cc.newestMs - 60_000).toISOString()
    let run = withFile(loadRun(REAL_RUNS.cc), `requests/${id}.json`, JSON.stringify({ id, dispatch: { role: 'security', controller: { stage: '4', round: 1, generation: 0 } } }), 3 * MINUTE)
    run = withFile(run, `requests/${id}.json.started`, 'cancelled-bef', 60_000)
    const { scanner, view, detail } = await detailOf(run)
    expect(recordOf(detail, id)).toMatchObject({ stage: '4', role: 'security', state: 'running' })
    expect(recordOf(detail, id)?.startedMs).toBeUndefined()
    expect(detail.problems).toEqual([`requests/${id}.json.started holds no start time`])
    run.files[`${run.runDir}/requests/${id}.json.started`] = { text: 'cancelled-before-start', mtimeMs: run.now - 30_000 }
    run.files[`${run.runDir}/requests/${id}.json.cancelled`] = { text: JSON.stringify({ reason: 'never started', at }), mtimeMs: run.now - 30_000 }
    const settled = await settledDetail(scanner, view, run.now + 1_000)
    expect(recordOf(settled, id)).toMatchObject({ state: 'cancelled', end: 'cancelled', endedMs: Date.parse(at), cancelReason: 'never started' })
    expect(recordOf(settled, id)?.startedMs).toBeUndefined()
    expect(settled.problems).toEqual([])
  })

  test('shows a request\'s state from its markers alone while its markers are unread, with no time they have not told', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { scanner, view } = await scanned(run)
    let detail = await scanner.detail(view, run.now)
    for (let call = 0; call < 40 && detail.unreadRequests > 0; call += 1) detail = await scanner.detail(view, run.now)
    expect(detail.unreadRequests).toBe(0)
    const unreadEnds = detail.requests.filter(request => request.end === 'complete' && request.endedMs === undefined)
    expect(unreadEnds.length).toBeGreaterThan(0)
    expect(unreadEnds.every(request => request.state === 'completed' && request.stop === undefined)).toBe(true)
  })

  test('rebuilds a dormant run whose journal changed even when the detail read the new journal first', async () => {
    const resume = async (isDetailFirst: boolean) => {
      const run = loadRun(REAL_RUNS.cc)
      const scanner = new Scanner(memoryFiles(run.files))
      const dormantAt = run.now + 30 * 3_600_000
      const dormant = (await scanner.scan(run.root, dormantAt, true, true)).runs[0]!
      const resumedAt = dormantAt + MINUTE
      const journal = journalOf(run)
      journal.status = 'running'
      journal.stages['4']!.review.open.push(finding('FR-RESUME', 'major', 'failure-recovery'))
      run.files[`${run.runDir}/run.json`] = { text: JSON.stringify(journal), mtimeMs: resumedAt }
      const detail = isDetailFirst ? await scanner.detail(dormant, resumedAt + 500) : undefined
      const resumed = (await scanner.scan(run.root, resumedAt + 1_000, true, true)).runs[0]
      return { dormant, detail, resumed }
    }
    const scanOnly = await resume(false)
    const detailFirst = await resume(true)
    expect([scanOnly.dormant.liveness, scanOnly.resumed?.status, scanOnly.resumed?.liveness]).toEqual(['dormant', 'running', 'live'])
    const isStaleDormantView = detailFirst.resumed?.liveness === 'dormant' && detailFirst.resumed.status === detailFirst.dormant.status
    expect({ isStaleDormantView, status: detailFirst.resumed?.status, liveness: detailFirst.resumed?.liveness })
      .toEqual({ isStaleDormantView: false, status: scanOnly.resumed?.status, liveness: scanOnly.resumed?.liveness })
    expect(counted(journalRead(detailFirst.detail!), 'open').map(keyOf)).toEqual(['4/failure-recovery/FR-RESUME'])
    expect(detailFirst.detail?.dispatches).toHaveLength(17)
  })

  test('never throws for a run directory that is gone: the problem is listed and what it held is absent', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { scanner, view } = await scanned(run)
    for (const path of Object.keys(run.files)) if (path.startsWith(`${run.runDir}/`)) delete run.files[path]
    const detail = await scanner.detail(view, run.now + 1_000)
    expect(detail.problems).toHaveLength(1)
    expect(detail.problems[0]).toMatch(/ENOENT/)
    expect({ ...detail, problems: [] }).toStrictEqual({ runDir: run.runDir, events: [], checkLogs: [], waveReceipts: view.waves.map(() => undefined), requests: [], unreadRequests: 0, problems: [] })
  })

  test('lists a missing plan file and leaves every log unnamed', async () => {
    const { detail } = await detailOf(withoutFile(loadRun(REAL_RUNS.cc), 'plan.yaml'))
    expect(detail.plan).toBeUndefined()
    expect(detail.problems).toEqual(['plan.yaml is missing'])
    expect(detail.checkLogs.every(log => log.name === undefined && log.status === 'pass')).toBe(true)
  })

  test('refuses a journal and a report over the read limit without reading them', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { scanner, view, record } = await scanned(run)
    run.files[`${run.runDir}/run.json`]!.size = 5 * 1024 * 1024
    run.files[`${run.runDir}/run.json`]!.mtimeMs += 1
    run.files[`${run.runDir}/report.md`]!.size = 5 * 1024 * 1024
    const reads = record.reads.length
    const detail = await scanner.detail(view, run.now + 1_000)
    expect(detail.problems).toEqual([`run.json: run.json is ${5 * 1024 * 1024} bytes, over the 4 MiB read limit`, `report.md is ${5 * 1024 * 1024} bytes, over the 4 MiB read limit`])
    expect(record.reads.slice(reads).filter(path => path.endsWith('/run.json') || path.endsWith('/report.md'))).toEqual([])
  })
})

describe('questions.md', () => {
  const QUESTIONS = 'questions.md'
  const idsOf = (text: string): string[] => readQuestions(text, text.length).items.map(item => item.id)
  const questionsReads = (record: { reads: string[] }, run: LoadedRun): number => record.reads.filter(path => path === `${run.runDir}/${QUESTIONS}`).length
  /** The run's questions.md modification time, as the snapshot carries it beside the question ids. */
  const questionsModifiedMs = (run: LoadedRun): number | undefined => run.files[`${run.runDir}/${QUESTIONS}`]?.mtimeMs

  /** The run's questions.md answering every read with `error` while `isRefused()`. */
  function refusingQuestions(run: LoadedRun, error: string, isRefused: () => boolean, record?: { reads: string[]; lists: string[] }): Files {
    const memory = memoryFiles(run.files, record)
    return {
      ...memory,
      read: async path => {
        if (isRefused() && path === `${run.runDir}/${QUESTIONS}`) throw new Error(error)
        return memory.read(path)
      },
    }
  }

  test('takes a question only from a `## Q<n>` heading outside fenced code, the first of each id, in file order', () => {
    const text = [
      '# Deferred questions', '',
      '## Q3: third, written first', 'body', '',
      '```md', '## Q9 inside a backtick fence', '```', '',
      '~~~', '## Q8 inside a tilde fence', '```', '## Q7 still inside: backticks close no tilde fence', '~~~~', '',
      '````', '```', '## Q6 still inside: a shorter run closes no fence', '````', '',
      '### Q5 a third-level heading', '## Questions', '## Q1a', '## Q12345', '#### Q4', ' ## Q11 indented',
      '## Q2 (second)', '##   Q1   - spaced  ', '## Q2 repeated', '## Q4', '',
    ].join('\n')
    expect(readQuestions(text, text.length).items).toEqual([
      { id: 'Q3', title: ': third, written first' },
      { id: 'Q2', title: '(second)' },
      { id: 'Q1', title: '- spaced' },
      { id: 'Q4', title: '' },
    ])
  })

  test('reads a heading that ends its line or the text across CR line breaks, and none inside a fence left open', () => {
    expect(idsOf('## Q1\r\n## Q2: b\r## Q3')).toEqual(['Q1', 'Q2', 'Q3'])
    expect(idsOf('## Q1\n```\n## Q2\n')).toEqual(['Q1'])
    expect(idsOf('``` a`b\n## Q1\n')).toEqual(['Q1'])
    expect(idsOf('free text\n1. first question\n- **Q1**: bullet\n')).toEqual([])
  })

  test('opens no backtick fence on a line that holds a backtick after its run, while a tilde fence may hold one', () => {
    expect(idsOf('```a`\n## Q5\n')).toEqual(['Q5'])
    expect(idsOf('`````` x ` y\n## Q6\n')).toEqual(['Q6'])
    expect(idsOf('   ````a`\n## Q7\n')).toEqual(['Q7'])
    expect(idsOf('~~~ a`b\n## Q1\n~~~\n## Q2\n')).toEqual(['Q2'])
    expect(idsOf('    ```\n## Q3\n')).toEqual(['Q3'])
  })

  test('reads a heading whose title holds a Unicode line or paragraph separator, which ends no Markdown line', () => {
    const text = '## Q1 a b\n## Q2 c\n'
    expect(readQuestions(text, text.length).items).toEqual([{ id: 'Q1', title: 'a b' }, { id: 'Q2', title: 'c' }])
  })

  test('cuts the text at 60,000 characters and keeps the question headings past the cut', () => {
    const text = `## Q1 first\n${'x'.repeat(QUESTIONS_CHARS - 12)}\n## Q2 past the cut\n`
    expect(text.length).toBeGreaterThan(QUESTIONS_CHARS)
    const reading = readQuestions(text, text.length + 3)
    expect(reading.text).toBe(text.slice(0, QUESTIONS_CHARS))
    expect([reading.bytes, reading.isTruncated, reading.items.map(item => item.id)]).toEqual([text.length + 3, true, ['Q1', 'Q2']])
    const exact = 'y'.repeat(QUESTIONS_CHARS)
    expect(readQuestions(exact, exact.length).isTruncated).toBe(false)
    const oneOver = `${exact}y`
    expect(readQuestions(oneOver, oneOver.length)).toEqual({ text: exact, bytes: QUESTIONS_CHARS + 1, isTruncated: true, items: [] })
  })

  test('lists only the first 100 questions of a file, each title cut between words to 200 characters', () => {
    const text = Array.from({ length: 400 }, (_, index) => `## Q${index + 1}: ${'word '.repeat(60)}`).join('\n')
    const { items } = readQuestions(text, text.length)
    expect(items.map(item => item.id)).toEqual(Array.from({ length: QUESTIONS_KEPT }, (_, index) => `Q${index + 1}`))
    for (const item of items) {
      expect(item.title.length).toBeLessThanOrEqual(QUESTION_TITLE_CHARS)
      expect(item.title).toMatch(/^: (?:word )+word…$/)
    }
  })

  test('leaves out of a title cut short the whole word the cut fell in, so no part of a secret stays', () => {
    const heading = `## Q1 ${'a '.repeat(97)}ghp_${'Z'.repeat(36)} after`
    const [item] = readQuestions(heading, heading.length).items
    expect(item?.title).toBe(`${'a '.repeat(96)}a…`)
  })

  test('takes a read as whole only when the listed size lies between its length in UTF-16 code units and in UTF-8 bytes', () => {
    const text = '## Q1 café → ok\n'
    const utf8Bytes = text.length + 1 + 2
    expect([isWholeRead(text, utf8Bytes), isWholeRead(text, text.length), isWholeRead('', 0), isWholeRead('\u{1F600}', 4)]).toEqual([true, true, true, true])
    expect([isWholeRead(text, utf8Bytes + 1), isWholeRead(text, text.length - 1), isWholeRead('', 5)]).toEqual([false, false, false])
  })
})

describe('a questions.md built to make a pattern backtrack', () => {
  const QUESTIONS = 'questions.md'
  const MEBIBYTE = 1024 * 1024
  const CRAFTED_LINE_CHARS = 16_000
  const backticksThenBacktick = (size: number): string => `${'`'.repeat(size - 2)}x\``
  /** Lines cut at `size` characters, the last one within its backticks, so that a text shorter than one line grows too. */
  const linesOfBackticksThenBacktick = (size: number): string =>
    `${backticksThenBacktick(CRAFTED_LINE_CHARS)}\n`.repeat(Math.ceil(size / (CRAFTED_LINE_CHARS + 1))).slice(0, size)

  /** Texts that hold no question heading, each built for any size. */
  const CRAFTED_QUESTIONS: Array<[string, (size: number) => string]> = [
    ['one line of backticks, then x and a backtick', backticksThenBacktick],
    ['one line of backticks, then x', size => `${'`'.repeat(size - 1)}x`],
    ['one line of backticks, then x and a backtick, inside an open backtick fence', size => `\`\`\`\n${backticksThenBacktick(size - 4)}`],
    ['one line of backticks, then x and a backtick, inside an open tilde fence', size => `~~~\n${backticksThenBacktick(size - 4)}`],
    ['a heading marker, blanks, then x', size => `## ${' '.repeat(size - 4)}x`],
    [`${CRAFTED_LINE_CHARS}-character lines, each backticks, then x and a backtick`, linesOfBackticksThenBacktick],
  ]
  for (const [what, build] of CRAFTED_QUESTIONS) {
    test(`reads 1 MiB of ${what} in time linear in the text's length, and finds no question in it`, { timeoutMs: GROWTH_TIMEOUT_MS }, () => {
      expect(readingGrowthProblem(build, grown => readQuestions(grown, grown.length), MEBIBYTE), elapsedTime(what)).toBeUndefined()
      const text = build(MEBIBYTE)
      expect(readQuestions(text, text.length).items).toEqual([])
    })
  }
})

describe('values Downbeat does not write', () => {
  const CC = REAL_RUNS.cc.id

  test('reads a run status Downbeat does not write as unknown, and lists why under the run', async () => {
    const { view, snapshot, detail } = await detailOf(withJournalValue(loadRun(REAL_RUNS.cc), ['status'], '\u202Edeggrem'))
    expect(view.status).toBe('unknown')
    expect(snapshot.problems).toEqual([`${CC}: run.json holds a run status Downbeat does not write; it reads as unknown`])
    expect(detail.problems).toEqual(['run.json holds a run status Downbeat does not write; it reads as unknown'])
  })

  test('lists a run under its directory\'s name, its status unknown, when run.json names another run', async () => {
    const { view, snapshot } = await scanned(withJournalValue(SYNTHETIC_VARIANTS['run awaiting-merge'](), ['id'], '@../../.ssh/id_rsa'))
    expect([view.id, view.plan, view.status]).toEqual([CC, 'cc-2-1-292-alignment', 'unknown'])
    expect(snapshot.problems).toEqual([`${CC}: run.json names a different run; its status reads as unknown`])
  })

  test('leaves out a stage entry whose review round count is no count, and says so', async () => {
    const { view, snapshot, detail } = await detailOf(withJournalValue(loadRun(REAL_RUNS.cc), ['stages', '1', 'review', 'rounds'], '\u202E3'))
    expect(view.stages.find(stage => stage.id === '1')).toMatchObject({ status: 'not-started', round: 0 })
    expect(view.stages.find(stage => stage.id === '2')?.status).toBe('merged')
    expect(snapshot.problems).toEqual([`${CC}: run.json stage 1 has a status or review Downbeat does not write; it is left out`])
    expect(detail.findings.some(item => item.stage === '1')).toBe(false)
  })

  test('leaves out a stage entry whose status or review status Downbeat does not write', async () => {
    for (const [path, value] of [[['stages', '2', 'status'], 'shipped'], [['stages', '2', 'review', 'status'], '\u202Epassed'], [['stages', '2', 'review'], null]] as const) {
      const { view } = await scanned(withJournalValue(loadRun(REAL_RUNS.cc), path, value))
      expect(view.stages.find(stage => stage.id === '2')?.status, path.join('.')).toBe('not-started')
    }
  })

  test('keeps a controller claim whose pid is no process id without its pid, and says so', async () => {
    const { view, snapshot } = await scanned(withJournalValue(loadRun(REAL_RUNS.cc), ['stages', '1', 'claim'], { pid: '\u202E4242', checkPid: 'x' }))
    expect(view.claims.filter(claim => claim.stage === '1')).toEqual([{ stage: '1', kind: 'controller' }])
    expect(snapshot.problems).toEqual([`${CC}: run.json stage 1 claim names no process id`])
  })

  test('reads no request or plan file a journal names outside the run\'s own', async () => {
    let run = withJournalValue(loadRun(REAL_RUNS.cc), ['planRevision'], '../../../outside-plan.yaml')
    run = withJournalValue(run, ['stages', '4', 'requestId'], '../../../outside-request')
    run = withJournalValue(run, ['active'], { '4': 'implementer' })
    const { view, snapshot, record } = await detailOf(run)
    expect(record.reads.filter(path => path.includes('outside'))).toEqual([])
    expect(view.claims.find(claim => claim.stage === '4' && claim.kind === 'dispatch')).toMatchObject({ role: 'implementer', state: 'queued' })
    expect(snapshot.problems).toEqual([`${CC}: run.json names a plan revision Downbeat does not write; plan.yaml is read instead`])
  })
})

describe('the read budget', () => {
  test('classifies more logs than one call may read over successive calls, newest first', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { scanner, view } = await scanned(run)
    const classified: number[] = []
    for (let call = 0; call < 6; call += 1) {
      const detail = await scanner.detail(view, run.now)
      classified.push(detail.checkLogs.filter(log => log.status !== 'unread').length)
    }
    expect(CHECK_LOG_READS_PER_SCAN).toBe(8)
    expect(classified).toEqual([8, 16, 24, 32, 37, 37])
  })

  test('reads a log, report.md and the plan again only when they changed', async () => {
    const run = loadRun(REAL_RUNS.cc)
    const { scanner, view, record } = await scanned(run)
    await settledDetail(scanner, view, run.now)
    const before = record.reads.length
    await scanner.detail(view, run.now)
    expect(record.reads.slice(before)).toEqual([])
    const log = `${run.runDir}/1-g0-r0-check-0.log`
    run.files[log]!.mtimeMs += 1
    run.files[`${run.runDir}/report.md`]!.mtimeMs += 1
    const detail = await scanner.detail(view, run.now + 1_000)
    expect(record.reads.slice(before).sort()).toEqual([log, `${run.runDir}/report.md`])
    expect(detail.checkLogs.every(entry => entry.status === 'pass')).toBe(true)
  })

  test('reads each file of a 101-request run\'s requests at most once across details and scans', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { scanner, view, record } = await scanned(run)
    await settledDetail(scanner, view, run.now)
    await scanner.scan(run.root, run.now + 1_000, true, true)
    await settledDetail(scanner, view, run.now + 2_000)
    const requestReads = record.reads.filter(path => path.includes('/requests/'))
    expect(requestReads.length).toBe(new Set(requestReads).size)
    expect(new Set(requestReads).size).toBe(101 * 2 + 98 + 3 + 101)
  })

  test('spends at most its own read budget on request files per detail call, leaving the snapshot its own', async () => {
    const run = loadRun(REAL_RUNS.resilience)
    const { scanner, view, record } = await scanned(run)
    for (let call = 0; call < 3; call += 1) {
      const before = record.reads.length
      await scanner.detail(view, run.now)
      expect(record.reads.slice(before).filter(path => path.includes('/requests/')).length).toBeLessThanOrEqual(LIMITS.requestReadsPerScan)
    }
    const id = requestId('a')
    const live = withRequest(run, id, { stage: '8', role: 'security', round: 1 }, 'running', 1_000)
    Object.assign(run.files, live.files)
    const snapshot = await scanner.scan(run.root, run.now + 1_000, true, true)
    expect(snapshot.runs[0]?.events).toContainEqual({ at: run.now - 1_000, stage: '8', text: 'security r1 started' })
  })
})

describe('the snapshot\'s additions', () => {
  test('reads the planned model and effort of each active dispatch claim from its request file', async () => {
    const run = SYNTHETIC_VARIANTS['claims in every state']()
    const { detail, view } = await detailOf(run)
    const claims = view.claims.map(claim => [claim.stage, claim.kind, claim.role, claim.state, claim.model, claim.effort])
    expect(claims).toEqual([
      ['1', 'controller', undefined, undefined, undefined, undefined], ['1', 'dispatch', 'correctness', 'queued', 'opus', 'high'],
      ['2', 'controller', undefined, undefined, undefined, undefined], ['2', 'dispatch', 'implementer', 'running', 'opus', 'xhigh'],
      ['3', 'controller', undefined, undefined, undefined, undefined], ['3', 'dispatch', 'security', 'stopped', 'sonnet', 'medium'],
      ['4', 'controller', undefined, undefined, undefined, undefined], ['4', 'dispatch', 'documentation-contract', 'completed', 'opus', 'medium'],
      ['_integration', 'controller', undefined, undefined, undefined, undefined],
    ])
    expect(detail.checksRunning).toEqual(['_integration'])
  })

  test('leaves the main checkout out outside a Git checkout', async () => {
    const run = loadRun(REAL_RUNS.cc)
    delete run.files[`${run.root}/.git/HEAD`]
    const scanner = new Scanner(memoryFiles(run.files))
    const snapshot = await scanner.scan(run.root, run.now, true, true)
    expect(snapshot.mainCheckout).toBeUndefined()
    expect(snapshot.runs.map(candidate => candidate.id)).toEqual([REAL_RUNS.cc.id])
  })

  test('starts no run that has no started request', async () => {
    const { view } = await scanned(SYNTHETIC_VARIANTS['run ready']())
    expect(view.startedMs).toBeUndefined()
  })

  test('starts a run at its earliest request a worker began once it read that reconcile cancelled an earlier one unstarted', async () => {
    const real = loadRun(REAL_RUNS.cc)
    const begun = Object.keys(real.files).filter(path => path.endsWith('.json.started')).map(path => real.files[path]!.mtimeMs)
    const ageMs = real.now - Math.min(...begun) + MINUTE
    let run = withFile(real, `requests/${requestId('c')}.json.started`, 'cancelled-before-start', ageMs)
    run = withFile(run, `requests/${requestId('c')}.json.cancelled`, '{"reason":"never started"}', ageMs)
    const { scanner, view } = await scanned(run)
    expect(view.startedMs).toBe(run.now - ageMs)
    const detail = await scanner.detail(view, run.now)
    expect(detail.events).toContainEqual({ at: run.now - ageMs, text: `request ${requestId('c').slice(0, 8)} cancelled before start` })
    const rescanned = await scanner.scan(run.root, run.now + 1_000, true, true)
    expect(rescanned.runs[0]?.startedMs).toBe(Math.min(...begun))
  })
})

describe('synthetic variants', () => {
  const names = Object.keys(SYNTHETIC_VARIANTS) as VariantName[]
  for (const name of names) {
    test(`reads the ${name} variant without a problem or a throw`, async () => {
      const { detail, snapshot } = await detailOf(SYNTHETIC_VARIANTS[name]())
      expect(snapshot.problems).toEqual([])
      expect(detail.problems).toEqual([])
    })
  }

  test('reads a ready run as stages not started, with no dispatch rows and no wave receipts', async () => {
    const { detail, view } = await detailOf(SYNTHETIC_VARIANTS['run ready']())
    expect(view.status).toBe('ready')
    expect(view.stages.every(stage => stage.status === 'not-started')).toBe(true)
    expect([detail.dispatches, detail.checkLogs, detail.findings]).toEqual([[], [], []])
    expect(detail.waveReceipts).toEqual([undefined, undefined, undefined, undefined])
    expect(detail.cost).toEqual({ dispatches: 0, isUnavailable: true, byStage: {} })
  })

  test('reads a running run as live with its worker in flight', async () => {
    const { view } = await detailOf(SYNTHETIC_VARIANTS['run running']())
    expect([view.status, view.liveness]).toEqual(['running', 'live'])
    expect(view.claims).toContainEqual(expect.objectContaining({ stage: '4', role: 'implementer', state: 'running', model: 'opus', effort: 'medium' }))
  })

  test('reads blocked and awaiting-merge runs', async () => {
    const blocked = await detailOf(SYNTHETIC_VARIANTS['run blocked']())
    expect([blocked.view.status, blocked.view.stages.find(stage => stage.id === '2')?.status]).toEqual(['blocked', 'blocked'])
    const awaiting = await detailOf(SYNTHETIC_VARIANTS['run awaiting-merge']())
    expect([awaiting.view.status, awaiting.view.liveness]).toEqual(['awaiting-merge', 'awaiting-merge'])
  })

  test('reads stages pending, running and blocked, and a wave with no finished dispatch has no receipt', async () => {
    const { detail, view } = await detailOf(SYNTHETIC_VARIANTS['stages pending, running and blocked']())
    expect(view.stages.map(stage => [stage.id, stage.status])).toEqual([['1', 'merged'], ['2', 'pending'], ['3', 'running'], ['4', 'blocked'], ['_integration', 'not-started']])
    expect(view.stages.find(stage => stage.id === '4')?.error).toMatch(/^Check "Kit" failed/)
    expect(detail.waveReceipts.map(receipt => receipt?.workers)).toEqual([3, undefined, undefined, undefined])
  })

  test('reads a review in repair with its open blocker and major findings', async () => {
    const { detail, view } = await detailOf(SYNTHETIC_VARIANTS['review in repair']())
    expect(view.stages.find(stage => stage.id === '2')).toMatchObject({ review: 'repair', round: 1, open: { blocker: 1, major: 1 } })
    expect(counted(detail, 'open').map(item => [keyOf(item), item.severity])).toEqual([['2/data-migration/DM-9', 'blocker'], ['2/failure-recovery/FR-9', 'major']])
    expect(counted(detail, 'resolved')).toEqual([])
  })

  test('reads receipts before their usage was back-filled as unpriced and partial', async () => {
    const { detail } = await detailOf(SYNTHETIC_VARIANTS['receipts before back-fill']())
    expect(detail.cost).toEqual({ dispatches: 17, isUnavailable: true, byStage: {} })
    expect(detail.dispatches.every(row => row.tokens === undefined && row.served.models.length === 0)).toBe(true)
    expect(detail.waveReceipts.every(receipt => receipt?.isPartial === true && receipt.tokensIn === undefined && receipt.usd === undefined && receipt.wallMs !== undefined)).toBe(true)
  })

  test('reads receipts partly back-filled as k of n priced', async () => {
    const { detail } = await detailOf(SYNTHETIC_VARIANTS['receipts partly back-filled']())
    expect(detail.cost).toMatchObject({ estimatedUsd: 12.5, priced: 10, dispatches: 17, isUnavailable: false })
    expect(detail.dispatches.filter(row => row.tokens !== undefined)).toHaveLength(10)
    expect(detail.waveReceipts.some(receipt => receipt?.isPartial)).toBe(true)
  })

  test('reads the effort each dispatch planned beside the effort it was served', async () => {
    const { detail } = await detailOf(SYNTHETIC_VARIANTS['served efforts below plan']())
    expect(detail.dispatches.every(row => row.planned.effort === 'xhigh' && row.served.efforts.join() === 'medium')).toBe(true)
  })

  for (const mode of ['mod', 'fallback', 'disabled', 'resumed'] as const) {
    test(`names the latest checkpoint mode ${mode}`, async () => {
      const { view } = await detailOf(SYNTHETIC_VARIANTS[`checkpoint ${mode}`]())
      expect(view.checkpoint?.mode).toBe(mode)
    })
  }

  test('reads the run error and a stage error', async () => {
    const { view } = await detailOf(SYNTHETIC_VARIANTS['run and stage errors']())
    expect(view.error).toBe('Environment setup failed: npm ci exited with 1')
    expect(view.stages.find(stage => stage.id === '3')?.error).toBe('Worker changed Git history or branch; only the controller may commit')
  })

  test('reads a single-stage plan with no integration gate', async () => {
    const { detail, view } = await detailOf(SYNTHETIC_VARIANTS['single-stage plan']())
    expect(view.stages.map(stage => stage.id)).toEqual(['1'])
    expect(view.waves).toEqual([{ stages: ['1'], status: 'merged' }])
    expect(detail.plan?.stages.map(stage => stage.id)).toEqual(['1'])
    expect(detail.plan?.integration).toBeUndefined()
    expect(detail.waveReceipts.map(receipt => receipt?.workers)).toEqual([3])
  })

  test('labels a started request with no receipt by its request file', async () => {
    const run = withRequest(loadRun(REAL_RUNS.cc), requestId('9'), { stage: '4', role: 'security', round: 2 }, 'running', 30_000)
    const { detail } = await detailOf(run)
    expect(detail.events).toContainEqual({ at: run.now - 30_000, stage: '4', text: 'security r2 started' })
    expect(detail.events.filter(event => event.text.startsWith('request '))).toEqual([])
  })
})
