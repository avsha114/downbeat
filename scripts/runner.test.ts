import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { SPECIALISTS, type Plan } from './plan.js'
import { abandonRun, advanceStage, amendRun, clearClaim, environmentRetryDelayMs, execute, gateEvidence, merge, prepare, reconcileRun, recordCheckpoint, revalidateReviews, siblingRuns, snapshotWorktree, status, summarize, sweep, type Run, type RunnerHost } from './runner.js'
import { hostLockPath, type HostLockRecord } from './host-lock.js'
import { processStartTime, type ProcessEntry } from './lib/process.js'
import { parseJournal } from './journal.js'
import { cutReason, literal, renderReport } from './report.js'
import { isServingModel } from './served-model.js'
import { evidenceFromLines } from './transcript-evidence.js'
import * as reviews from './review.js'
import { MAX_REPAIR_ROUNDS } from './review.js'
import { DispatchPending, type Dispatch, type Receipt } from './transport.js'
import { nativeTransport } from './native.js'
import { readRequest, startWorker } from './workflow.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const hostLockDirectory = mkdtempSync(join(tmpdir(), 'downbeat-runner-lock-'))
afterAll(() => rmSync(hostLockDirectory, { recursive: true, force: true }))
function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), content) }
}
function setup(plan = fixturePlan(), files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-run-'))
  roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan))
  write(root, files)
  git('add', '.'); git('commit', '-m', 'initial')
  return { root, git, ...prepare(join(root, 'plan.yaml'), root) }
}
const WORKER_SERVER = 'downbeat_worker_a1b2c3d4e5f6'
const IMPLEMENTER_VERBS = ['bind', 'call', 'complete'].map(verb => `mcp__${WORKER_SERVER}_v2_implementer__${verb}`)
const REVIEWER_VERBS = ['bind', 'call', 'complete'].map(verb => `mcp__${WORKER_SERVER}_v2_reviewer__${verb}`)
function withoutContextRecords(usage: unknown) {
  if (!usage || typeof usage !== 'object') return usage
  return Object.fromEntries(Object.entries(usage).filter(([key]) => key !== 'compactions' && key !== 'servedTools'))
}
function workerUsageRow(report: string, label: string) {
  return report.split('\n## Worker usage\n')[1]?.split('\n').find(line => line.startsWith(`| ${label} |`))
}
function host(action?: (request: Dispatch) => unknown): RunnerHost & { calls: Dispatch[] } {
  const calls: Dispatch[] = []
  return { calls, provision() {}, progress() {}, hostLock: { directory: hostLockDirectory, listProcesses: () => [], pollMs: 20 }, transport: { async dispatch(request): Promise<Receipt> {
    calls.push(request)
    let result = action?.(request)
    if (request.role === 'implementer' && !action) writeFileSync(join(request.worktree, 'value.txt'), '1\n')
    result ??= request.role === 'implementer' ? 'Implemented' : { complete: true, findings: [], resolved: [], summary: 'Verified' }
    if (request.role === 'implementer' && typeof result === 'string') result = { complete: true, summary: result }
    return { result, session: `session-${calls.length}`, costUsd: 0.1, usage: { input_tokens: 100, output_tokens: 50 }, durationMs: 1 }
  } } }
}

describe('model policy at the controller boundary', () => {
  // A saved run keeps its recorded plan, whatever policy judged it; this rewrites the snapshot and its hash.
  function savedUnderAnotherPolicy(runDir: string, plan: object) {
    const source = stringify(plan)
    writeFileSync(join(runDir, 'plan.yaml'), source)
    const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    journal.planHash = createHash('sha256').update(source).digest('hex')
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
  }

  it('refuses to prepare, validate or amend in a version-pinned or max-effort choice', () => {
    const plan = fixturePlan()
    plan.stages[0].implementer.model = 'claude-opus-5-5'
    expect(() => setup(plan)).toThrow('Stage 1 implementer: use the family alias opus')
    const root = mkdtempSync(join(tmpdir(), 'downbeat-validate-')); roots.push(root)
    writeFileSync(join(root, 'plan.yaml'), stringify(plan))
    const cli = spawnSync(join(resolve('.'), 'node_modules', '.bin', 'tsx'), [resolve('downbeat.ts'), 'validate', join(root, 'plan.yaml')], { encoding: 'utf8' })
    expect(cli.status).toBe(1)
    expect(cli.stderr).toContain('Model policy (runtime/plan-authoring.md)')
    const task = setup()
    const amended = fixturePlan()
    amended.stages[0].implementer.effort = 'max'
    amended.stages[0].acceptance.push('value.txt ends with a newline')
    expect(() => amendRun(task.runDir, stringify(amended), 'Deeper implementation')).toThrow('Stage 1 implementer: choose low, medium, high or xhigh')
  })

  it('amends a stage of a saved run without re-judging its untouched integration panel', () => {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    const task = setup(plan)
    plan.integration = { brief: 'Verify the combined operations', risks: ['operations'], reviewers: [{ role: 'operations', model: 'claude-opus-5-5', effort: 'high', reason: 'Combined environment', mcp: [] }] }
    savedUnderAnotherPolicy(task.runDir, plan)
    plan.stages[1].acceptance.push('two.txt ends with a newline')
    expect(amendRun(task.runDir, stringify(plan), 'Clarify acceptance').events?.at(-1)?.kind).toBe('contract-amendment')
  })

  it('refuses an amendment that gives a plan-wide Sonnet role code to cover', () => {
    const plan = fixturePlan()
    plan.stages[0].files = ['guide.md']
    plan.stages[0].checks[0].command = 'test -f guide.md'
    plan.coreReviewer = { model: 'sonnet', effort: 'medium', modelReason: 'Prose-only plan' }
    const task = setup(plan)
    plan.stages[0].files.push('src/a.ts')
    expect(() => amendRun(task.runDir, stringify(plan), 'Add the example')).toThrow('Core reviewer: Sonnet is limited to documentation-only prose; src/a.ts requires Opus')
  })

  it('refuses an amendment that adds security risk under a core reviewer below xhigh', () => {
    const task = setup()
    const amended = fixturePlan()
    amended.stages[0].risks = ['security']
    amended.stages[0].implementer.effort = 'xhigh'
    amended.stages[0].reviewers = [{ role: 'security', model: 'opus', effort: 'xhigh', reason: 'Authorization changes', mcp: [] }]
    expect(() => amendRun(task.runDir, stringify(amended), 'Security scope')).toThrow('prepare a new run to add security risk')
  })

  it('routes a justified documentation-only Sonnet implementer and its Opus repair', async () => {
    const plan = fixturePlan()
    plan.stages[0].files = ['guide.md']
    plan.stages[0].checks[0].command = 'test "$(cat guide.md)" = done'
    plan.stages[0].implementer = { model: 'sonnet', effort: 'medium', modelReason: 'Prose-only guide', mcp: [], repair: { model: 'opus', effort: 'high' } }
    const { runDir } = setup(plan)
    let attempts = 0
    const transport = host(request => { if (request.role === 'implementer') writeFileSync(join(request.worktree, 'guide.md'), ++attempts === 1 ? 'draft' : 'done') })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(transport.calls.filter(request => request.role === 'implementer').map(request => [request.model, request.effort])).toEqual([['sonnet', 'medium'], ['opus', 'high']])
  })

  it('reports implementer suggestions without making them', async () => {
    const { runDir } = setup()
    const run = await execute(runDir, host(request => {
      if (request.role !== 'implementer') return
      writeFileSync(join(request.worktree, 'value.txt'), '1\n')
      return { complete: true, summary: 'Created value.txt', suggestions: ['Share the value writer with the import script'] }
    }))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('## Implementer suggestions')
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('- 1: Share the value writer with the import script')
    expect(summarize(run)).toMatchObject({ implementerSuggestions: 1 })
  })

  it('keeps suggestions from implementations that a repair replaced, each once', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'test "$(cat value.txt)" = 1'
    const { runDir } = setup(plan)
    let attempts = 0
    const run = await execute(runDir, host(request => {
      if (request.role !== 'implementer') return
      const first = ++attempts === 1
      writeFileSync(join(request.worktree, 'value.txt'), first ? 'bad' : '1')
      return { complete: true, summary: 'Wrote value.txt', suggestions: first ? ['Validate the value file format'] : ['Validate the value file format', 'Document the value file'] }
    }))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(summarize(run)).toMatchObject({ implementerSuggestions: 2 })
    expect(readFileSync(join(runDir, 'report.md'), 'utf8').match(/- 1: Validate the value file format/g)).toHaveLength(1)
  })
})

describe('runner with real isolated Git worktrees', () => {
  it('keeps a run under .downbeat/runs and reads a journal that records no storage there', () => {
    const task = setup()
    expect(task.runDir).toBe(join(realpathSync(task.root), '.downbeat', 'runs', task.run.id))
    const journal = JSON.parse(readFileSync(join(task.runDir, 'run.json'), 'utf8'))
    expect(journal.storage).toBe('runs')
    delete journal.storage
    writeFileSync(join(task.runDir, 'run.json'), JSON.stringify(journal))
    expect(summarize(status(task.runDir))).toMatchObject({ report: join(task.runDir, 'report.md') })
  })
  it('journals parent checkpoints and reports them apart from recovery history', () => {
    const task = setup()
    const at = '2026-10-02T03:00:00.000Z'
    recordCheckpoint(task.runDir, { mode: 'fallback', reason: 'no checkpoint mod heartbeat', at })
    const journal = JSON.parse(readFileSync(join(task.runDir, 'run.json'), 'utf8'))
    expect(journal.events).toEqual([{ kind: 'checkpoint', mode: 'fallback', reason: 'no checkpoint mod heartbeat', at }])
    expect(parseJournal(JSON.stringify(journal))).toEqual(journal)
    expect(() => parseJournal(JSON.stringify({ ...journal, events: [{ ...journal.events[0], mode: 'compacted' }] }))).toThrow('Invalid run journal')
    const report = readFileSync(join(task.runDir, 'report.md'), 'utf8')
    expect(report).toContain('## Parent checkpoints\n\n| When | Mode | Reason |\n|---|---|---|\n| 2026-10-02T03:00:00.000Z | fallback | no checkpoint mod heartbeat |')
    expect(report).not.toContain('## Recovery history')
    const mixed = renderReport({ ...journal, events: [...journal.events, { kind: 'claim-released', stage: '1', reason: 'Controller killed', at }] })
    const recovery = mixed.slice(mixed.indexOf('## Recovery history'), mixed.indexOf('## Parent checkpoints'))
    expect(recovery).toContain('| claim-released | 1 |')
    expect(recovery).not.toContain('checkpoint')
  })
  it('raises an alarm when every parent checkpoint fell back for the same reason', () => {
    const journal = parseJournal(readFileSync(join(setup().runDir, 'run.json'), 'utf8'))
    const at = '2026-10-02T03:00:00.000Z'
    const checkpoint = (mode: 'fallback' | 'mod' | 'disabled', reason: string) => ({ kind: 'checkpoint', mode, reason, at })
    const missing = checkpoint('fallback', 'no checkpoint mod heartbeat')
    const report = (...events: Array<ReturnType<typeof checkpoint>>) => renderReport({ ...journal, events })
    expect(report(missing, missing, missing)).toContain('- Alarm: all 3 parent checkpoints fell back for the same reason, so checkpoint compaction never ran: no checkpoint mod heartbeat. Check the checkpoint mod and its heartbeat before reading this as policy.')
    expect(report(missing)).not.toContain('Alarm')
    expect(report(missing, checkpoint('mod', 'compaction requested'))).not.toContain('Alarm')
    expect(report(missing, checkpoint('fallback', 'stale or ended checkpoint mod heartbeat'))).not.toContain('Alarm')
    // Policy outcomes, each read from a working configuration or heartbeat.
    const disabled = checkpoint('disabled', 'parentCompaction is disabled')
    expect(report(disabled, disabled)).not.toContain('Alarm')
    const headless = checkpoint('fallback', 'the checkpoint mod heartbeat reports a non-interactive session')
    expect(report(headless, headless)).not.toContain('Alarm')
  })
  it('cuts long event and checkpoint reasons between words, never inside a word the redaction must recognise', () => {
    const journal = parseJournal(readFileSync(join(setup().runDir, 'run.json'), 'utf8'))
    const at = '2026-10-02T03:00:00.000Z'
    const token = `sk-ant-api03-${'A'.repeat(60)}`
    const long = `${'word '.repeat(55)}leaked ${token} after`
    expect(long.indexOf(token)).toBeLessThan(300)
    expect(long.indexOf(token) + token.length).toBeGreaterThan(300)
    const report = renderReport({ ...journal, events: [
      { kind: 'claim-released', stage: '1', reason: long, at },
      { kind: 'checkpoint', mode: 'fallback', reason: long, at },
      { kind: 'checkpoint', mode: 'fallback', reason: long, at },
    ] })
    const cut = `${'word '.repeat(55)}leaked…`
    expect(report).toContain(`| claim-released | 1 | — | — | ${cut} |`)
    expect(report).toContain(`| ${at} | fallback | ${cut} |`)
    expect(report).toContain(`compaction never ran: ${cut}. Check`)
    expect(report).not.toContain('sk-ant')
  })
  it('cuts a reason at the last blank at or before the limit and leaves out a first word longer than the limit', () => {
    expect(cutReason('short reason', 300)).toBe('short reason')
    expect(cutReason('alpha beta gamma', 16)).toBe('alpha beta gamma')
    expect(cutReason('alpha beta gamma', 10)).toBe('alpha beta…')
    expect(cutReason('alpha beta gamma', 11)).toBe('alpha beta…')
    expect(cutReason('alpha beta gamma', 13)).toBe('alpha beta…')
    expect(cutReason('alpha\tbeta\ngamma', 12)).toBe('alpha\tbeta…')
    expect(cutReason('alpha    beta', 8)).toBe('alpha…')
    expect(cutReason(`${'x'.repeat(301)} tail`, 300)).toBe('…')
    expect(cutReason('x'.repeat(301), 300)).toBe('…')
  })
  it('runs selected final specialists and re-verifies journeys after another owner repairs', async () => {
    const plan = fixturePlan()
    plan.coreReviewer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    plan.integration = {
      brief: 'Verify cross-stage recovery, user journey, records and invariants',
      risks: ['user-experience', 'operations', 'failure-recovery', 'documentation-contract', 'architecture'],
      reviewers: [
        { role: 'user-experience', model: 'opus', effort: 'medium', reason: 'Complete journey', mcp: ['browser'] },
        ...(['operations', 'failure-recovery', 'documentation-contract', 'architecture'] as const).map(role => ({ role, model: 'opus', effort: 'high' as const, reason: `Combined ${role}`, mcp: [] })),
      ],
      checks: [{ name: 'combined', command: 'test -f value.txt && test -f two.txt', timeoutSec: 5 }],
      journeys: [{ id: 'switch', url: 'http://localhost:3000', steps: ['Switch workspace'], expected: ['Correct workspace items'] }],
    }
    const task = setup(plan)
    const transport = host(request => {
      const scope = request.controller!
      if (request.role === 'implementer') {
        // The integration implementer runs only to repair, and a repair that changes nothing is never re-reviewed.
        writeFileSync(join(request.worktree, scope.stage === '2' ? 'two.txt' : 'value.txt'), scope.stage === '_integration' ? 'repaired' : '1')
        return 'Implemented'
      }
      if (request.role === 'operations') return { complete: true, summary: 'Fixture operation verification', resolved: scope.round ? ['ops-1'] : [], findings: scope.round ? [] : [{ id: 'ops-1', severity: 'major', file: 'value.txt', description: 'Fixture repair', evidence: 'Synthetic test outcome', fixedWhen: 'Repair verified' }] }
      if (request.role === 'user-experience') return { complete: true, summary: 'Fixture journey verification', resolved: [], findings: [], journeys: [{ id: 'switch', status: 'passed', evidence: 'Synthetic browser outcome for controller test' }] }
    })
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    const calls = transport.calls.filter(call => call.controller?.stage === '_integration')
    expect(calls.filter(call => call.controller?.round === 0).map(call => call.role)).toEqual(['correctness', ...plan.integration.risks])
    expect(calls.filter(call => call.role === 'user-experience')).toHaveLength(2)
    expect(calls.find(call => call.role === 'user-experience')).toMatchObject({ model: 'opus', effort: 'medium', mcp: ['browser'] })
    expect(calls.find(call => call.role === 'implementer')).toMatchObject({ model: 'opus', effort: 'high', mcp: [] })
    expect(calls[0].prompt).toContain('JOURNEYS')
    expect(calls.find(call => call.role === 'implementer')!.prompt).toContain('REVIEW PANEL:\ncorrectness: Does the implementation meet acceptance with meaningful tests and working integration?\nuser-experience: Complete journey\noperations: Combined operations')
    expect(calls.find(call => call.role === 'operations')!.prompt).toMatch(/\nROLE: operations\nQUESTION: .+\nFOCUS \(the planner's pointer; answer the whole question\): Combined operations$/)
    expect(calls.find(call => call.role === 'correctness')!.prompt).not.toContain('FOCUS')
    expect(calls[0].prompt).toContain('test -f value.txt && test -f two.txt')
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(run.stages._integration.review.open).toEqual([])
  })
  it('blocks a claimed-complete journey review that supplies no executed outcomes', async () => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['user-experience']
    plan.stages[0].reviewers = [{ role: 'user-experience', model: 'opus', effort: 'high', reason: 'Verify journey', mcp: [] }]
    plan.stages[0].journeys = [{ id: 'switch', url: 'http://localhost:3000', steps: ['Switch'], expected: ['Changed'] }]
    const task = setup(plan)
    const run = await execute(task.runDir, host())
    expect(run.status).toBe('blocked')
    expect(run.error).toContain('every planned journey')
    expect(() => merge(task.runDir)).toThrow('not passed')
  })
  it('audits integration-only amendments and protects completed final reviews', async () => {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    const task = setup(plan)
    plan.integration = { brief: 'Verify documentation against combined behavior', risks: ['documentation-contract'], reviewers: [{ role: 'documentation-contract', model: 'opus', effort: 'high', reason: 'Check release claims', mcp: [] }] }
    const amended = amendRun(task.runDir, stringify(plan), 'Explicit final documentation coverage')
    expect(amended.events?.at(-1)?.kind).toBe('contract-amendment')
    const transport = host(request => { if (request.role === 'implementer') writeFileSync(join(request.worktree, request.controller?.stage === '2' ? 'two.txt' : 'value.txt'), '1') })
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.at(-1)?.role).toBe('documentation-contract')
    expect(() => amendRun(task.runDir, stringify(plan), 'Reopen')).toThrow('completed run')
  })
  it('re-runs the integration repair an approach amendment reopens, instead of re-reviewing the tree that kept the finding', async () => {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    plan.integration = { brief: 'Verify combined operations', risks: ['operations'], reviewers: [{ role: 'operations', model: 'opus', effort: 'high', reason: 'Combined operations', mcp: [] }] }
    const task = setup(plan)
    let revised = false
    const transport = host(request => {
      const scope = request.controller!
      if (request.role === 'implementer') {
        writeFileSync(join(request.worktree, scope.stage === '2' ? 'two.txt' : 'value.txt'), scope.stage === '_integration' ? (revised ? 'revised' : 'repaired') : '1')
        return 'Implemented'
      }
      if (request.role === 'operations') {
        const fixed = readFileSync(join(request.worktree, 'value.txt'), 'utf8') === 'revised'
        return { complete: true, summary: 'Combined operations', resolved: fixed ? ['ops-1'] : [], findings: fixed ? [] : [{ id: 'ops-1', severity: 'major', file: 'value.txt', description: 'Fixture defect', evidence: 'Synthetic test outcome', fixedWhen: 'value.txt reads revised' }] }
      }
    })
    expect((await execute(task.runDir, transport)).error).toBe('A repair did not resolve its finding; revise the approach before retrying')
    plan.integration.brief += '\nApproach revision: value.txt reads revised.'
    amendRun(task.runDir, stringify(plan), 'The repair kept ops-1; revise the approach')
    revised = true
    const before = transport.calls.length
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.slice(before).map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:1', 'correctness:1', 'operations:1'])
  })
  it('does not let an amendment remove promised journey acceptance', () => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['user-experience']
    plan.stages[0].reviewers = [{ role: 'user-experience', model: 'opus', effort: 'high', reason: 'Verify workspace switch', mcp: [] }]
    plan.stages[0].journeys = [{ id: 'switch', url: 'http://localhost:3000', steps: ['Switch workspace'], expected: ['Correct workspace items'] }]
    const task = setup(plan)
    delete plan.stages[0].journeys
    expect(() => amendRun(task.runDir, stringify(plan), 'Remove verification')).toThrow('cannot remove acceptance journeys')
  })
  it('retries environment setup without dispatching workers or spending repair or reconciliation budgets', async () => {
    const { runDir } = setup()
    const transport = host()
    let ready = false
    transport.provision = async () => { if (!ready) throw new Error('Missing backend dependencies') }
    for (let retry = 0; retry < 3; retry++) {
      const blocked = await execute(runDir, transport)
      expect(blocked.status).toBe('blocked')
      expect(blocked.stages['1'].environmentBlocked).toBe(true)
      expect(blocked.stages['1'].review.rounds).toBe(0)
      expect(transport.calls).toHaveLength(0)
    }
    ready = true
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages['1'].review.rounds).toBe(0)
    expect(run.stages['1'].generation).toBeUndefined()
    expect(run.events ?? []).toEqual([])
  })
  it('retains accepted implementation when setup fails before checks', async () => {
    const { runDir } = setup()
    const transport = host()
    let calls = 0
    transport.provision = async () => { if (++calls === 2) throw new Error('Prisma generation failed') }
    const blocked = await execute(runDir, transport)
    expect(blocked.status).toBe('blocked')
    expect(blocked.stages['1'].implementationDone).toBe(true)
    expect(blocked.stages['1'].review.rounds).toBe(0)
    expect(blocked.receipts).toHaveLength(1)
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => call.role)).toEqual(['implementer', 'correctness'])
    expect(run.stages['1'].review.rounds).toBe(0)
  })
  it('commits a deletion the implementer already staged with git rm', async () => {
    const plan = fixturePlan()
    plan.stages[0].files = ['value.txt', 'retired.txt']
    plan.stages[0].checks = [{ name: 'retired file gone', command: 'test -f value.txt && test ! -e retired.txt', timeoutSec: 5 }]
    const { root, runDir } = setup(plan, { 'retired.txt': 'old\n' })
    const transport = host(request => {
      if (request.role !== 'implementer') return
      execFileSync('git', ['rm', '-q', 'retired.txt'], { cwd: request.worktree })
      writeFileSync(join(request.worktree, 'value.txt'), '1\n')
    })
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(merge(runDir).status).toBe('merged')
    expect(existsSync(join(root, 'retired.txt'))).toBe(false)
    expect(readFileSync(join(root, 'value.txt'), 'utf8')).toBe('1\n')
  })
  it('retries only the commit, re-judging nothing, when committing accepted work failed', async () => {
    const { git, runDir } = setup()
    const hooks = mkdtempSync(join(tmpdir(), 'downbeat-hooks-'))
    roots.push(hooks)
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(hooks, 'pre-commit'), 0o755)
    git('config', 'core.hooksPath', hooks)
    const transport = host()
    for (let attempt = 0; attempt < 2; attempt++) {
      const blocked = await execute(runDir, transport)
      expect(blocked.status).toBe('blocked')
      expect(blocked.stages['1'].error).toContain('retries only the commit')
      expect(blocked.stages['1'].review.status).toBe('passed')
    }
    git('config', '--unset', 'core.hooksPath')
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => call.role)).toEqual(['implementer', 'correctness'])
    expect(run.stages['1'].review.rounds).toBe(0)
    expect(run.events ?? []).toEqual([])
  })
  it('does not turn integration setup failures into code repairs', async () => {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    const { runDir } = setup(plan)
    const transport = host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, request.worktree.endsWith('-2') ? 'two.txt' : 'value.txt'), '1')
    })
    let ready = false
    transport.provision = async worktree => { if (worktree.endsWith('_integration') && !ready) throw new Error('Missing integration dependencies') }
    const blocked = await execute(runDir, transport)
    expect(blocked.stages._integration.environmentBlocked).toBe(true)
    expect(blocked.stages._integration.review.rounds).toBe(0)
    expect(blocked.stages['1'].status).toBe('merged')
    ready = true
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.filter(call => call.role === 'implementer')).toHaveLength(2)
    expect(run.stages._integration.review.rounds).toBe(0)
  })
  it('rejects worker commits before accepting receipts or starting review and preserves the evidence', async () => {
    const { runDir, git } = setup()
    const before = git('rev-parse', 'HEAD')
    const transport = host(request => {
      writeFileSync(join(request.worktree, 'value.txt'), '1')
      execFileSync('git', ['add', 'value.txt'], { cwd: request.worktree })
      execFileSync('git', ['commit', '-m', 'worker commit'], { cwd: request.worktree })
    })
    const run = await execute(runDir, transport)
    expect(run.status).toBe('blocked')
    expect(run.error).toContain('only the controller may commit')
    expect(run.receipts).toHaveLength(0)
    expect(run.stages['1'].review.rounds).toBe(0)
    expect(transport.calls).toHaveLength(1)
    expect(git('rev-parse', 'HEAD')).toBe(before)
    expect(readFileSync(join(run.stages['1'].worktree, 'value.txt'), 'utf8')).toBe('1')
  })
  it('does not auto-retry provisioning that changes tracked source', async () => {
    const { runDir } = setup()
    const transport = host()
    transport.provision = worktree => { writeFileSync(join(worktree, 'value.txt'), 'unexpected generated source') }
    const run = await execute(runDir, transport)
    expect(run.status).toBe('blocked')
    expect(run.error).toContain('Environment setup changed tracked source')
    expect(run.stages['1'].environmentBlocked).toBeUndefined()
    expect(run.stages['1'].review.rounds).toBe(0)
    expect(transport.calls).toHaveLength(0)
  })
  it('stops immediately on an explicit implementation conflict without spending repair rounds', async () => {
    const { runDir } = setup()
    const transport = host(() => ({ complete: false, summary: 'The specified dependency API does not exist' }))
    const run = await execute(runDir, transport)
    expect(run.status).toBe('blocked')
    expect(run.error).toContain('dependency API does not exist')
    expect((await execute(runDir, transport)).status).toBe('blocked')
    expect(transport.calls).toHaveLength(1)
    expect(run.stages['1'].review.rounds).toBe(0)
  })
  it('implements, checks, reviews and integrates without changing the parent until merge', async () => {
    const { root, git, runDir } = setup()
    const original = git('rev-parse', 'HEAD')
    const transport = host()
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => call.role)).toEqual(['implementer', 'correctness'])
    expect(git('rev-parse', 'HEAD')).toBe(original)
    expect(readFileSync(join(run.worktree, 'value.txt'), 'utf8')).toBe('1\n')
    await execute(runDir, transport)
    expect(transport.calls).toHaveLength(2)
    expect(merge(runDir).status).toBe('merged')
    expect(readFileSync(join(root, 'value.txt'), 'utf8')).toBe('1\n')
    expect(status(runDir).receipts).toHaveLength(2)
  })
  it('estimates the list-price cost of a native worker whose transcript arrives by merge', async () => {
    const { runDir } = setup()
    const transport = host()
    const dispatch = transport.transport.dispatch
    const native = 'a'.repeat(32)
    transport.transport.dispatch = async request => {
      const receipt = { ...await dispatch(request), costUsd: null }
      return request.role === 'implementer' ? receipt : { ...receipt, session: `workflow-request:${native}`, usage: null }
    }
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('Dispatches: 2; estimated list-price cost: unavailable\n')
    expect(summarize(run)).not.toHaveProperty('usageCoverage')
    mkdirSync(join(runDir, 'requests'), { recursive: true })
    writeFileSync(join(runDir, 'requests', `${native}.json.worker-stopped`), JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: resolve('fixtures/worker-transcript.jsonl') }))
    const merged = merge(runDir)
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('Dispatches: 2; estimated list-price cost: $0.6086 for 1 of 2 dispatches (Anthropic list prices retrieved 2026-12-21; not an invoice)\n')
    expect(summarize(merged)).toMatchObject({ estimatedCostUsd: 0.6086, usageCoverage: '1/2' })
  })
  it('records the effort a native worker\'s transcript served and warns when it differs from the request', async () => {
    const { runDir } = setup()
    const transport = host()
    const dispatch = transport.transport.dispatch
    const native = 'a'.repeat(32)
    transport.transport.dispatch = async request => {
      const receipt = await dispatch(request)
      return request.role === 'implementer' ? receipt : { ...receipt, session: `workflow-request:${native}`, costUsd: null, usage: null }
    }
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.receipts.find(receipt => receipt.role === 'correctness')?.effort).toBe('high')
    const transcript = join(runDir, 'agent-effort.jsonl')
    const withServedEffort = (line: string) => {
      if (!line.trim()) return line
      let record
      try { record = JSON.parse(line) } catch { return line }
      return record.type === 'assistant' && isServingModel(record.message?.model) ? JSON.stringify({ ...record, effort: 'xhigh' }) : line
    }
    writeFileSync(transcript, readFileSync(resolve('fixtures/worker-transcript.jsonl'), 'utf8').split('\n').map(withServedEffort).join('\n'))
    mkdirSync(join(runDir, 'requests'), { recursive: true })
    writeFileSync(join(runDir, 'requests', `${native}.json.worker-stopped`), JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript }))
    const merged = merge(runDir)
    const correctness = merged.receipts.find(receipt => receipt.role === 'correctness')!
    expect(correctness.usage).toMatchObject({ source: 'transcript', messages: 4 })
    expect(correctness.served).toMatchObject({ source: 'transcript' })
    expect(correctness.served?.efforts).toEqual(['xhigh'])
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('| 1 / correctness / 0 | opus / high | claude-sonnet-5, claude-opus-4-8 | xhigh | 2.1.287 |')
    expect(summarize(merged)).toMatchObject({ servedEffortWarnings: ['1 / correctness / 0: requested high effort but ran at xhigh'] })
  })
  it('records the compactions and served tools of a native worker\'s transcript and warns about tools outside its definition', async () => {
    const { runDir } = setup()
    const transport = host()
    const dispatch = transport.transport.dispatch
    const native = 'a'.repeat(32)
    transport.transport.dispatch = async request => {
      const receipt = await dispatch(request)
      return request.role === 'implementer' ? receipt : { ...receipt, session: `workflow-request:${native}`, costUsd: null, usage: null }
    }
    expect((await execute(runDir, transport)).status).toBe('awaiting-merge')
    const servedTools = ['Read', 'Bash', 'StructuredOutput', ...REVIEWER_VERBS, 'advisor', 'Agent']
    const compaction = { type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 366970 } }
    const shape = { type: 'api-request-shape', agentId: 'a1', sessionId: 's1', shapeHash: 'hash', version: '2.1.316', shape: { system: [], tools: servedTools.map(name => ({ name, description: name, input_schema: {} })) } }
    const transcript = join(runDir, 'agent-context.jsonl')
    writeFileSync(transcript, [...readFileSync(resolve('fixtures/worker-transcript.jsonl'), 'utf8').split('\n'), JSON.stringify(compaction), JSON.stringify(shape)].join('\n'))
    mkdirSync(join(runDir, 'requests'), { recursive: true })
    writeFileSync(join(runDir, 'requests', `${native}.json.worker-stopped`), JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript }))
    const merged = merge(runDir)
    const correctness = merged.receipts.find(receipt => receipt.role === 'correctness')!
    expect(correctness.usage).toMatchObject({ compactions: [{ trigger: 'auto', preTokens: 366970 }], servedTools })
    expect(correctness.served).not.toHaveProperty('tools')
    expect(correctness.served).not.toHaveProperty('servedTools')
    expect(status(runDir).receipts.find(receipt => receipt.role === 'correctness')?.usage).toMatchObject({ servedTools })
    const report = readFileSync(join(runDir, 'report.md'), 'utf8')
    const warnings = ['1 / correctness / 0: offered tools outside its definition: Agent', 'Grep, Glob: listed in the worker definitions but not offered to 1 of 1 dispatches with recorded tools']
    expect(report).toContain('\n- Context compactions, 1 / correctness / 0: 1 (auto at 366,970 tokens).\n')
    expect(report.indexOf('\n## Served tools\n')).toBeGreaterThan(0)
    expect(report.indexOf('\n## Served tools\n')).toBeLessThan(report.indexOf('\n## Worker usage\n'))
    for (const warning of warnings) expect(report).toContain(`\n- Warning: ${literal(warning)}\n`)
    const plain = renderReport({ ...merged, receipts: merged.receipts.map(receipt => receipt === correctness ? { ...receipt, usage: withoutContextRecords(receipt.usage) } : receipt) })
    expect(workerUsageRow(report, '1 / correctness / 0')).toBe(workerUsageRow(plain, '1 / correctness / 0'))
    expect(workerUsageRow(report, '1 / correctness / 0')).toMatch(/ \| \$\d+\.\d{4} \|$/)
    expect(summarize(merged)).toMatchObject({ servedToolWarnings: warnings })
  })
  it('renders served tools grouped by distinct set and one compaction note per compacted dispatch', async () => {
    const { runDir } = setup()
    const run = await execute(runDir, host())
    const { usage } = evidenceFromLines(readFileSync(resolve('fixtures/worker-transcript.jsonl'), 'utf8').split('\n'))
    const implementerTools = ['Read', 'Bash', 'Write', 'Edit', 'StructuredOutput', ...IMPLEMENTER_VERBS, 'advisor']
    const reviewerTools = ['Read', 'Bash', 'StructuredOutput', ...REVIEWER_VERBS, 'advisor']
    const reordered = ['Bash', 'Read', 'StructuredOutput', ...REVIEWER_VERBS, 'advisor']
    const [template] = run.receipts
    const receipt = (stage: string, role: 'implementer' | 'correctness', receiptUsage: object | null) => ({ ...template, stage, role, round: 0, usage: receiptUsage })
    const receipts = [
      receipt('1', 'implementer', { ...usage, servedTools: implementerTools, compactions: [{ trigger: 'auto', preTokens: 376382 }, { trigger: 'auto' }] }),
      receipt('1', 'correctness', { ...usage, servedTools: reviewerTools }),
      receipt('2', 'correctness', { ...usage, servedTools: reordered, compactions: [{ trigger: 'auto', preTokens: 366970 }] }),
      receipt('2', 'implementer', null),
    ]
    const report = renderReport({ ...run, receipts })
    expect(report).toContain([
      '', '## Served tools', '',
      'Recorded for 3 of 4 dispatches from the tool lists their API requests carried (Claude Code 2.1.300 and later). Each list is compared with its role\'s worker definition; StructuredOutput and advisor are Claude Code\'s own additions.',
      '', '| Tools | Dispatches |', '|---|---|',
      `| ${literal(implementerTools.join(', '))} | 1 / implementer / 0 |`,
      `| ${literal(reviewerTools.join(', '))} | 1 / correctness / 0, 2 / correctness / 0 |`,
      '- Warning: Grep, Glob: listed in the worker definitions but not offered to 3 of 3 dispatches with recorded tools',
      '', '## Worker usage', '',
    ].join('\n'))
    expect(report).toContain([
      '- Context compactions, 1 / implementer / 0: 2 (auto at 376,382 tokens; auto at an unrecorded size).',
      '- Context compactions, 2 / correctness / 0: 1 (auto at 366,970 tokens).',
      '',
    ].join('\n'))
    expect(report.match(/^- Context compactions/gm)).toHaveLength(2)
  })
  it('renders no served tools section, compaction note or tool warning without recorded tools or compactions', async () => {
    const { runDir } = setup()
    const run = await execute(runDir, host())
    const { usage } = evidenceFromLines(readFileSync(resolve('fixtures/worker-transcript.jsonl'), 'utf8').split('\n'))
    const malformed = { ...usage, servedTools: [42, 'Read'], compactions: [{ trigger: 5, preTokens: 100 }, 'auto', null] }
    for (const receipts of [run.receipts.map(receipt => ({ ...receipt, usage })), run.receipts.map(receipt => ({ ...receipt, usage: malformed })), run.receipts.map(receipt => ({ ...receipt, usage: { ...usage, servedTools: 'Read', compactions: 'auto' } }))]) {
      const report = renderReport({ ...run, receipts })
      expect(report).toContain('\n## Worker usage\n')
      expect(report).not.toContain('## Served tools')
      expect(report).not.toContain('| Tools | Dispatches |')
      expect(report).not.toContain('Context compactions')
      expect(summarize({ ...run, receipts })).not.toHaveProperty('servedToolWarnings')
    }
  })
  it('notes Claude Code lowering a requested xhigh effort to high without warning about it', async () => {
    const { runDir } = setup()
    const run = await execute(runDir, host())
    const receipts = run.receipts.map(receipt => receipt.role === 'implementer' ? { ...receipt, effort: 'xhigh' as const, served: { models: ['claude-opus-4-6'], efforts: ['high'], source: 'transcript' as const } } : receipt)
    const report = renderReport({ ...run, receipts })
    expect(report).toContain('| 1 / implementer / 0 | opus / xhigh | claude-opus-4-6 | high | unknown |')
    expect(report).toContain('- Note: 1 / implementer / 0: requested xhigh effort, ran at high (Claude Code lowers xhigh and max to high')
    expect(report).not.toContain('requested xhigh effort but ran at')
    expect(report).not.toContain('- Warning: 1 / implementer / 0: requested xhigh effort')
    expect(summarize({ ...run, receipts })).not.toHaveProperty('servedEffortWarnings')
  })
  it('accepts a journal whose served record lists efforts and rejects a non-array efforts value', async () => {
    const { runDir } = setup()
    await execute(runDir, host())
    const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    const served = (efforts: unknown) => JSON.stringify({ ...journal, receipts: journal.receipts.map((receipt: object, index: number) => index === 0 ? { ...receipt, served: { models: ['claude-opus-5-5'], source: 'transcript', efforts } } : receipt) })
    expect(parseJournal(served(['xhigh'])).receipts[0].served?.efforts).toEqual(['xhigh'])
    expect(() => parseJournal(served('xhigh'))).toThrow('Invalid run journal')
    expect(() => parseJournal(served([42]))).toThrow('Invalid run journal')
    expect(parseJournal(JSON.stringify(journal)).receipts[0].served).toBeUndefined()
  })
  it('names the models it has no list price for beside the estimate instead of counting them as free', async () => {
    const { runDir } = setup()
    const run = await execute(runDir, host())
    const tokens = { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, messages: 1 }
    const usage = { source: 'transcript', transcripts: 1, ...tokens, byModel: { 'claude-opus-9': tokens } }
    const receipts = run.receipts.map((receipt, index) => (index === 0 ? { ...receipt, usage } : receipt))
    expect(summarize({ ...run, receipts })).toMatchObject({ estimatedCostUsd: 0, usageCoverage: `1/${receipts.length}`, unpricedModels: ['claude-opus-9'] })
    expect(renderReport({ ...run, receipts })).toContain('unpriced: claude-opus-9')
    expect(summarize(run)).not.toHaveProperty('unpricedModels')
  })
  it('retains work and blocks undeclared source changes', async () => {
    const { runDir } = setup()
    const result = await execute(runDir, host(request => {
      if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'outside.txt'), 'wrong'); return 'Done' }
    }))
    expect(result.status).toBe('blocked')
    expect(result.error).toContain('undeclared')
    expect(() => merge(runDir)).toThrow('not passed')
  })
  it('blocks a reviewer that changes the reviewed tree', async () => {
    const { runDir } = setup()
    const result = await execute(runDir, host(request => {
      writeFileSync(join(request.worktree, 'value.txt'), request.role === 'implementer' ? '1\n' : '2\n')
    }))
    expect(result.status).toBe('blocked')
    expect(result.error).toContain('Reviewer correctness modified')
  })
  it('does not automatically redispatch an interrupted child', async () => {
    const { runDir } = setup()
    const transport = host(() => { throw new Error('connection lost') })
    expect((await execute(runDir, transport)).status).toBe('blocked')
    await expect(execute(runDir, transport)).rejects.toThrow('Interrupted dispatch')
    expect(transport.calls).toHaveLength(1)
  })
  it('refuses a tampered plan snapshot and a moved parent branch', async () => {
    const { runDir, root, git } = setup()
    await execute(runDir, host())
    writeFileSync(join(root, 'other.txt'), 'new'); git('add', 'other.txt'); git('commit', '-m', 'parent moved')
    expect(() => merge(runDir)).toThrow('Parent branch moved')
    writeFileSync(join(runDir, 'plan.yaml'), 'downbeat: 2\n')
    expect(() => status(runDir)).toThrow('hash')
  })
  it('repairs failing checks within the same two-repair budget', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'test "$(cat value.txt)" = 1'
    plan.stages[0].implementer.repair = { model: 'opus', effort: 'xhigh', modelReason: 'Repair requires deeper integration reasoning' }
    const { runDir } = setup(plan)
    let attempts = 0
    const transport = host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), ++attempts === 1 ? 'bad' : '1')
    })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(result.stages['1'].review.rounds).toBe(1)
    expect(transport.calls.map(request => request.role)).toEqual(['implementer', 'implementer', 'correctness'])
    expect(transport.calls.slice(0, 2).map(request => request.effort)).toEqual(['high', 'xhigh'])
    expect(result.receipts[1].modelReason).toBe('Repair requires deeper integration reasoning')
  })
  it('never calls reviewers or merges when checks exhaust the repair budget', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'exit 1'
    const { runDir } = setup(plan)
    let attempts = 0
    const transport = host(request => { writeFileSync(join(request.worktree, 'value.txt'), `${++attempts}\n`) })
    const result = await execute(runDir, transport)
    expect(result.status).toBe('blocked')
    expect(result.stages['1'].review.rounds).toBe(MAX_REPAIR_ROUNDS)
    // One initial implementation plus one per repair round, and no reviewer at any point.
    expect(transport.calls.map(request => request.role)).toEqual(Array.from({ length: MAX_REPAIR_ROUNDS + 1 }, () => 'implementer'))
  })
  it('blocks without another dispatch when a repair changes nothing and the checks still fail', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'exit 1'
    const { runDir } = setup(plan)
    const transport = host()
    const result = await execute(runDir, transport)
    expect(result.status).toBe('blocked')
    expect(result.error).toContain('Repair round 1 changed nothing')
    expect(result.error).toContain('Check "value exists" failed')
    expect(result.stages['1'].review.rounds).toBe(1)
    expect(transport.calls.map(request => request.role)).toEqual(['implementer', 'implementer'])
  })
  it('executes independent stages concurrently and reviews the integrated diff from the original base', async () => {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'second file', command: 'test -f two.txt', timeoutSec: 5 }] })
    const { runDir, git } = setup(plan)
    const original = git('rev-parse', 'HEAD')
    const calls: Dispatch[] = []
    let started = 0
    let release: () => void = () => {}
    const bothStarted = new Promise<void>(resolve => { release = resolve })
    const transport: RunnerHost = { provision() {}, progress() {}, transport: { async dispatch(request) {
      calls.push(request)
      if (request.role === 'implementer') {
        if (++started === 2) release()
        await bothStarted
        writeFileSync(join(request.worktree, request.worktree.endsWith('stage-01-1') ? 'value.txt' : 'two.txt'), '1')
      }
      return { result: request.role === 'implementer' ? { complete: true, summary: 'Done' } : { complete: true, findings: [], resolved: [], summary: 'Verified' }, session: 'fake', costUsd: 0, usage: {}, durationMs: 1 }
    } } }
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(calls).toHaveLength(5)
    expect(calls.at(-1)?.prompt).toContain(`DIFF BASE: ${original}`)
    expect(result.stages._integration.status).toBe('merged')
  })
  it('refuses simultaneous runner processes and changes made after final review', async () => {
    const { runDir } = setup()
    writeFileSync(join(runDir, 'runner.lock'), String(process.pid))
    await expect(execute(runDir, host())).rejects.toThrow('already owned')
    rmSync(join(runDir, 'runner.lock'))
    const run = await execute(runDir, host())
    writeFileSync(join(run.worktree, 'extra.txt'), 'unreviewed')
    execFileSync('git', ['add', 'extra.txt'], { cwd: run.worktree })
    execFileSync('git', ['commit', '-m', 'unreviewed'], { cwd: run.worktree })
    expect(() => merge(runDir)).toThrow('changed after integration review')
  })

  it('gives back every worktree and branch once the run has merged, and still answers status', async () => {
    const { root, git, runDir } = setup()
    await execute(runDir, host())
    const merged = merge(runDir)
    expect(merged.released?.retained).toEqual([])
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
    expect(git('branch', '--list', 'downbeat/*')).toBe('')
    expect(existsSync(join(root, '.worktrees', 'downbeat', merged.id))).toBe(false)
    expect(status(runDir).status).toBe('merged')
    expect(readFileSync(join(root, 'value.txt'), 'utf8')).toBe('1\n')
  })

  it('keeps a worktree Git refuses to remove, says why, and lets a later sweep finish the job', async () => {
    const { git, runDir } = setup()
    const run = await execute(runDir, host())
    const stage = Object.values(run.stages)[0]
    writeFileSync(join(stage.worktree, 'scratch.txt'), 'uncommitted\n')
    const merged = merge(runDir)
    expect(merged.status).toBe('merged')
    expect(merged.released?.retained.map(item => item.target)).toEqual([stage.worktree])
    expect(existsSync(join(stage.worktree, 'scratch.txt'))).toBe(true)
    expect(git('branch', '--list', stage.branch)).not.toBe('')
    expect(git('branch', '--list', run.branch)).toBe('')
    expect(status(runDir).status).toBe('merged')

    rmSync(join(stage.worktree, 'scratch.txt'))
    expect(sweep(run.repository, false)).toMatchObject([{ run: run.id, status: 'merged', action: 'release', worktrees: [stage.worktree] }])
    expect(existsSync(stage.worktree)).toBe(true)
    expect(sweep(run.repository, true)[0].released?.retained).toEqual([])
    expect(existsSync(stage.worktree)).toBe(false)
    expect(git('branch', '--list', 'downbeat/*')).toBe('')
    expect(status(runDir).released?.removed).toContain(stage.worktree)
  })

  it('never nests a run inside the linked worktree it was started from', async () => {
    const { root, git } = setup()
    const epic = join(realpathSync(root), '.worktrees', 'epic')
    git('worktree', 'add', '-b', 'epic', epic)
    const task = prepare(join(epic, 'plan.yaml'), epic)
    expect(task.run.repository).toBe(epic)
    expect(task.run.worktree).toBe(join(realpathSync(root), '.worktrees', 'downbeat', task.run.id, 'plan'))
    await execute(task.runDir, host())
    expect(Object.values(status(task.runDir).stages).every(stage => !stage.worktree.startsWith(`${epic}/`))).toBe(true)
    expect(merge(task.runDir).released?.retained).toEqual([])
    expect(readFileSync(join(epic, 'value.txt'), 'utf8')).toBe('1\n')
    expect(existsSync(join(root, 'value.txt'))).toBe(false)
  })

  it('sweeps an orphaned run but never one whose journal says it is still in flight', () => {
    const { root, git, runDir, run } = setup()
    expect(sweep(root, true)).toMatchObject([{ run: run.id, status: 'ready', action: 'skip' }])
    expect(existsSync(run.worktree)).toBe(true)
    rmSync(runDir, { recursive: true, force: true })
    expect(sweep(root, true)).toMatchObject([{ run: run.id, status: 'orphaned', action: 'release', released: { retained: [] } }])
    expect(existsSync(run.worktree)).toBe(false)
    expect(git('branch', '--list', 'downbeat/*')).toBe('')
  })

  it.skipIf(process.getuid?.() === 0)('never releases a run whose journal cannot be read, or cannot be parsed and does not say it finished', () => {
    const { root, git, runDir, run } = setup()
    const journal = join(runDir, 'run.json')
    const saved = readFileSync(journal, 'utf8')
    const skipped = { run: run.id, status: 'unreadable', action: 'skip', reason: `Run journal ${journal} cannot be read, or cannot be parsed and does not say the run finished; restore it before releasing the run` }
    chmodSync(journal, 0o000)
    try { expect(sweep(root, true)).toMatchObject([skipped]) } finally { chmodSync(journal, 0o644) }
    writeFileSync(journal, saved.slice(0, saved.length / 2))
    expect(sweep(root, true)).toMatchObject([skipped])
    // A field a newer release added makes the journal unparseable here, while it still says the run is in flight.
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(saved), status: 'running', addedByNewerRelease: true }))
    expect(sweep(root, true)).toMatchObject([skipped])
    expect(existsSync(run.worktree)).toBe(true)
    writeFileSync(journal, saved)
    expect(sweep(root, true)).toMatchObject([{ run: run.id, status: 'ready', action: 'skip' }])
    // A journal that cannot be parsed and says its run merged does say it finished, so its worktree is released.
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(saved), status: 'merged', addedByNewerRelease: true }))
    expect(sweep(root, true)).toMatchObject([{ run: run.id, status: 'orphaned', action: 'release', released: { retained: [] } }])
    expect(existsSync(run.worktree)).toBe(false)
    expect(git('branch', '--list', 'downbeat/*')).toBe('')
  })

  it('leaves an orphaned branch whose commits exist nowhere else', () => {
    const { root, git, runDir, run } = setup()
    writeFileSync(join(run.worktree, 'only-here.txt'), 'x\n')
    execFileSync('git', ['add', '.'], { cwd: run.worktree }); execFileSync('git', ['commit', '-m', 'unmerged work'], { cwd: run.worktree, stdio: 'pipe' })
    rmSync(runDir, { recursive: true, force: true })
    const [entry] = sweep(root, true)
    expect(entry.released?.retained).toEqual([{ target: run.branch, reason: 'No branch outside this run contains its commits' }])
    expect(git('branch', '--list', run.branch)).not.toBe('')
  })

  it('lets an amendment take a merged stage\'s check out of a gate it can never pass, and nothing else', async () => {
    const plan = fixturePlan()
    // Holds in stage 1's own worktree and can never hold once stage 2 is integrated beside it.
    plan.stages[0].checks.push({ name: 'fence', command: 'test ! -e two.txt', timeoutSec: 5 })
    plan.stages[0].checks.push({ name: 'base is where the stage forked', command: 'test "$DOWNBEAT_STAGE_BASE" = "$(git rev-parse HEAD)" && test "$(git diff --name-only "$DOWNBEAT_STAGE_BASE" --)" = ""', timeoutSec: 5, stageOnly: true })
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    plan.integration!.checks = [{ name: 'gate measures the whole plan', command: 'test "$(git diff --name-only "$DOWNBEAT_STAGE_BASE" HEAD | sort | tr "\\n" " ")" = "two.txt value.txt "', timeoutSec: 5 }]
    const task = setup(plan)
    const transport = host(request => {
      const file = request.worktree.endsWith('stage-01-1') ? 'value.txt' : request.worktree.endsWith('stage-02-2') ? 'two.txt' : undefined
      if (request.role === 'implementer' && file) writeFileSync(join(request.worktree, file), '1')
    })
    const stuck = await execute(task.runDir, transport)
    expect(stuck.status).toBe('blocked')
    expect(stuck.error).toContain('Check "fence" failed')
    expect(stuck.stages['1'].status).toBe('merged')

    const edited = structuredClone(plan)
    edited.stages[0].checks[0].command = 'true'
    expect(() => amendRun(task.runDir, stringify(edited), 'Weaken a verified stage')).toThrow('Cannot amend completed stage 1')

    plan.stages[0].checks[1].stageOnly = true
    const amended = amendRun(task.runDir, stringify(plan), 'The fence measures stage 1 alone and cannot hold for the integrated plan')
    expect(amended.events?.at(-1)).toMatchObject({ kind: 'contract-amendment', reason: expect.stringContaining('fence') })
    expect(amended.stages['1']).toEqual(stuck.stages['1'])
    const dispatched = transport.calls.length
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.slice(dispatched).map(call => call.role)).toEqual(['correctness'])
    expect(merge(task.runDir).status).toBe('merged')
  })

  it('never releases a worktree that still hosts another run', async () => {
    const outer = setup()
    // A run started from inside the outer plan worktree, as runs were before worktrees were homed in the main checkout.
    const nestedHome = outer.run.worktree
    const innerRoot = join(nestedHome, '.worktrees', 'downbeat', 'inner-aaaaaaaaaaaa')
    mkdirSync(innerRoot, { recursive: true })
    outer.git('worktree', 'add', '-b', 'downbeat/inner-aaaaaaaaaaaa', join(innerRoot, 'plan'))
    const innerJournal = join(nestedHome, '.downbeat', 'runs', 'inner-aaaaaaaaaaaa')
    mkdirSync(innerJournal, { recursive: true })
    writeFileSync(join(innerJournal, 'run.json'), JSON.stringify({ status: 'blocked' }))
    await execute(outer.runDir, host())
    const merged = merge(outer.runDir)
    expect(merged.released?.retained).toContainEqual({ target: outer.run.worktree, reason: expect.stringContaining('Contains another worktree') })
    expect(existsSync(join(innerRoot, 'plan', 'plan.yaml'))).toBe(true)

    outer.git('worktree', 'remove', join(innerRoot, 'plan'))
    expect(sweep(outer.root, true).find(entry => entry.run === outer.run.id)?.released?.retained).toContainEqual({ target: outer.run.worktree, reason: expect.stringContaining('journal of an unfinished run') })
    expect(existsSync(join(innerJournal, 'run.json'))).toBe(true)
  })

})

describe('dependency-ready scheduling', () => {
  // A and C depend on nothing and B on A; each writes its own file.
  function dependentPlan(): Plan {
    const plan = fixturePlan()
    const [template] = plan.stages
    plan.stages = ['a', 'b', 'c'].map(id => ({ ...structuredClone(template), id, title: `Write ${id}`, dependsOn: id === 'b' ? ['a'] : [], files: [`${id}.txt`], checks: [{ name: `${id} exists`, command: `test -f ${id}.txt`, timeoutSec: 5 }] }))
    return plan
  }
  const stageOf = (request: Dispatch) => /^STAGE: \d+\. (\S+)/m.exec(request.prompt)?.[1] ?? ''
  const review = { complete: true, findings: [], resolved: [], summary: 'Verified' }

  it('starts B as soon as A merges while slow C runs, merges A without waiting for C, keeps two lifecycles at most and starts the gate after every stage merged', async () => {
    const { runDir } = setup(dependentPlan())
    let releaseC!: () => void
    const cReleased = new Promise<void>(done => { releaseC = done })
    const seen: Array<{ stage: string; role: string; merged: string[]; lifecycles: number; cImplementing: boolean }> = []
    let cImplementing = false
    const runner: RunnerHost = { provision() {}, progress() {}, hostLock: { directory: hostLockDirectory, listProcesses: () => [], pollMs: 20 }, transport: { async dispatch(request) {
      const stage = stageOf(request)
      const run = status(runDir)
      seen.push({ stage, role: request.role, merged: Object.keys(run.stages).filter(id => run.stages[id].status === 'merged').sort(), lifecycles: Object.values(run.stages).filter(entry => entry.status === 'running' || entry.claim).length, cImplementing })
      if (stage === 'b' && request.role === 'implementer') releaseC()
      if (stage === 'c' && request.role === 'implementer') { cImplementing = true; await cReleased; cImplementing = false }
      if (request.role === 'implementer') writeFileSync(join(request.worktree, `${stage}.txt`), '1\n')
      return { result: request.role === 'implementer' ? { complete: true, summary: 'Done' } : review, session: `session-${seen.length}`, costUsd: 0, usage: {}, durationMs: 1 }
    } } }
    const run = await execute(runDir, runner)
    expect(run.status, run.error).toBe('awaiting-merge')
    const bStart = seen.find(call => call.stage === 'b')!
    expect(bStart).toMatchObject({ role: 'implementer', merged: ['a'], cImplementing: true })
    expect(seen.find(call => call.stage === '_integration')).toMatchObject({ merged: ['a', 'b', 'c'] })
    expect(Math.max(...seen.map(call => call.lifecycles))).toBe(2)
    expect(Object.keys(run.stages).filter(id => run.stages[id].status === 'merged').sort()).toEqual(['_integration', 'a', 'b', 'c'])
  })

  it('runs A and B to merged while C is blocked, then reports the run blocked on C alone', async () => {
    const { runDir } = setup(dependentPlan())
    const transport = host(request => {
      if (request.role !== 'implementer') return undefined
      if (stageOf(request) === 'c') return { complete: false, summary: 'Needs a contract change' }
      writeFileSync(join(request.worktree, `${stageOf(request)}.txt`), '1\n')
      return undefined
    })
    const run = await execute(runDir, transport)
    expect(run).toMatchObject({ status: 'blocked', error: 'Implementer blocked: Needs a contract change', stages: { a: { status: 'merged' }, b: { status: 'merged' }, c: { status: 'blocked' } } })
    expect(run.stages._integration).toBeUndefined()
    const calls = transport.calls.length
    expect((await execute(runDir, transport)).status).toBe('blocked')
    expect(transport.calls).toHaveLength(calls)
  })

  it('refuses an amendment that changes a waiting stage\'s dependencies while a worker is active, and takes it in a run with none', async () => {
    const amended = dependentPlan()
    amended.stages[1].dependsOn = ['a', 'c']
    const task = setup(dependentPlan())
    const profile = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-profile-'))); roots.push(profile)
    await execute(task.runDir, { transport: nativeTransport(task.runDir, resolve('..'), profile, {}, 'workflow'), provision() {}, progress() {} })
    const requests = readdirSync(join(task.runDir, 'requests')).filter(name => name.endsWith('.json')).map(name => join(task.runDir, 'requests', name))
    startWorker(requests.find(path => readRequest(path).dispatch.controller!.stage === 'c')!)
    expect(status(task.runDir).stages.b).toBeUndefined()
    const before = readFileSync(join(task.runDir, 'run.json'), 'utf8')
    expect(() => amendRun(task.runDir, stringify(amended), 'B also reads c.txt')).toThrow('Cannot change stage dependencies while workers or controller claims are active')
    expect(readFileSync(join(task.runDir, 'run.json'), 'utf8')).toBe(before)
    const idle = setup(dependentPlan())
    expect(amendRun(idle.runDir, stringify(amended), 'B also reads c.txt').events?.at(-1)).toMatchObject({ kind: 'contract-amendment' })
  })

  it('reports the run blocked on stopped workers whose unreconciled requests fill every slot, never running with nothing to start', async () => {
    const plan = dependentPlan()
    for (const stage of plan.stages) stage.dependsOn = []
    const task = setup(plan)
    const profile = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-profile-'))); roots.push(profile)
    const workflowHost = () => ({ transport: nativeTransport(task.runDir, resolve('..'), profile, {}, 'workflow'), provision() {}, progress() {} })
    await execute(task.runDir, workflowHost())
    const requests = readdirSync(join(task.runDir, 'requests')).filter(name => name.endsWith('.json')).map(name => join(task.runDir, 'requests', name))
    expect(requests.map(path => readRequest(path).dispatch.controller!.stage).sort()).toEqual(['a', 'b'])
    for (const path of requests) { startWorker(path); writeFileSync(`${path}.ended`, JSON.stringify({ at: new Date().toISOString() })) }
    for (let pass = 0; pass < 3; pass++) {
      const passHost = workflowHost()
      const run = await execute(task.runDir, passHost)
      const offered = passHost.transport.batch() as { scriptPaths?: string[] }
      const outcome = run.stages.c?.status === 'running' ? 'dispatched c'
        : run.status === 'blocked' ? `blocked: ${run.error}`
        : `${run.status} while no worker is active, ${offered.scriptPaths?.length ?? 0} scripts are offered and no stage is pending`
      expect(outcome).toMatch(/^blocked: Worker [a-f0-9]{32} exited without completion; reconcile its retained work$/)
      expect(run.stages).toMatchObject({ a: { status: 'blocked' }, b: { status: 'blocked' } })
      expect(run.stages.c).toBeUndefined()
    }
  })
})

describe('repair round snapshots', () => {
  const finding = { id: 'F1', severity: 'major', file: 'value.txt', description: 'Holds 0', evidence: 'cat value.txt', fixedWhen: 'value.txt holds 1' }
  const clean = { complete: true, findings: [], resolved: [], summary: 'Verified' }

  it('captures tracked, staged and untracked work without moving HEAD, the index, any file or any ref', () => {
    const root = mkdtempSync(join(tmpdir(), 'downbeat-snapshot-')); roots.push(root)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
    git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
    writeFileSync(join(root, '.gitignore'), '*.log\n')
    writeFileSync(join(root, 'tracked.txt'), 'one\n')
    writeFileSync(join(root, 'kept.log'), 'tracked despite the ignore rule\n')
    git('add', '.gitignore', 'tracked.txt'); git('add', '-f', 'kept.log'); git('commit', '-m', 'initial')
    writeFileSync(join(root, 'tracked.txt'), 'two\n')
    writeFileSync(join(root, 'staged.txt'), 'staged\n'); git('add', 'staged.txt')
    writeFileSync(join(root, 'untracked.txt'), 'new\n')
    writeFileSync(join(root, 'kept.log'), 'changed\n')
    writeFileSync(join(root, 'noise.log'), 'ignored\n')
    const files = ['tracked.txt', 'staged.txt', 'untracked.txt', 'kept.log', 'noise.log']
    const observe = () => ({ status: git('status', '--porcelain', '--untracked-files=all'), head: git('rev-parse', 'HEAD'), refs: git('for-each-ref'), files: files.map(file => readFileSync(join(root, file), 'utf8')) })
    const before = observe()
    const index = resolve(root, git('rev-parse', '--git-path', 'index'))
    const indexBytes = readFileSync(index)

    const commit = snapshotWorktree(root, 'downbeat repair round 1 base')

    expect(readFileSync(index).equals(indexBytes)).toBe(true)
    expect(observe()).toEqual(before)
    expect(git('rev-parse', `${commit}^`)).toBe(before.head)
    expect(git('log', '-1', '--format=%s', commit)).toBe('downbeat repair round 1 base')
    expect(git('show', `${commit}:untracked.txt`)).toBe('new')
    expect(git('show', `${commit}:tracked.txt`)).toBe('two')
    expect(git('show', `${commit}:staged.txt`)).toBe('staged')
    expect(git('show', `${commit}:kept.log`)).toBe('changed')
    expect(git('ls-tree', '-r', '--name-only', commit).split('\n')).not.toContain('noise.log')
  })

  it('gives the re-review the round base, never round 0 and never the implementer', async () => {
    const { runDir } = setup()
    const rounds: number[] = []
    let snapshot: { round: number; commit: string } | undefined
    let roundDiff = ''
    const transport = host(request => {
      const round = request.controller!.round
      rounds.push(round)
      const git = (...args: string[]) => execFileSync('git', args, { cwd: request.worktree, encoding: 'utf8', stdio: 'pipe' }).trim()
      if (request.role === 'implementer' && round === 0) { writeFileSync(join(request.worktree, 'value.txt'), '0\n'); return }
      if (request.role === 'implementer') {
        snapshot = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).stages['1'].review.roundBase
        // The snapshot is taken before this implementer starts and leaves its work exactly as the last round left it.
        expect(git('status', '--porcelain')).toBe('?? value.txt')
        expect(readFileSync(join(request.worktree, 'value.txt'), 'utf8')).toBe('0\n')
        writeFileSync(join(request.worktree, 'value.txt'), '1\n')
        return
      }
      if (round === 0) return { ...clean, findings: [finding] }
      const [, base, tree] = /`git diff ([0-9a-f]{40}) ([0-9a-f]{40})`/.exec(request.prompt) ?? []
      roundDiff = git('diff', '--name-status', base, tree)
      return { ...clean, resolved: ['F1'] }
    })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => call.role)).toEqual(['implementer', 'correctness', 'implementer', 'correctness'])
    expect(rounds).toEqual([0, 0, 1, 1])
    expect(snapshot?.round).toBe(1)
    const stage = result.stages['1']
    expect(execFileSync('git', ['show', `${snapshot!.commit}:value.txt`], { cwd: stage.worktree, encoding: 'utf8' })).toBe('0\n')
    expect(transport.calls.map(call => call.prompt.includes('ROUND BASE:'))).toEqual([false, false, false, true])
    const reReview = transport.calls[3].prompt
    expect(reReview.indexOf(`DIFF BASE: ${stage.base}`)).toBeLessThan(reReview.indexOf(`ROUND BASE: ${snapshot!.commit}`))
    expect(reReview.indexOf(`ROUND BASE: ${snapshot!.commit}`)).toBeLessThan(reReview.indexOf('REPAIR ROUND: 1'))
    // Only the round's own change, although value.txt was never committed.
    expect(roundDiff).toBe('M\tvalue.txt')
    expect(stage.review.roundBase).toEqual(snapshot)
    expect(parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8')).stages['1'].review.roundBase).toEqual(snapshot)
  })

  it('keeps the last reviewed base through a repair round whose checks failed', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'test "$(cat value.txt)" != bad'
    const { runDir } = setup(plan)
    const writes = ['0\n', 'bad', '1\n']
    let reviewedBase: string | undefined
    let roundDiff = ''
    const transport = host(request => {
      const round = request.controller!.round
      if (request.role === 'implementer') {
        if (round === 1) reviewedBase = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).stages['1'].review.roundBase?.commit
        writeFileSync(join(request.worktree, 'value.txt'), writes[round])
        return
      }
      if (round === 0) return { ...clean, findings: [finding] }
      const [, base, tree] = /`git diff ([0-9a-f]{40}) ([0-9a-f]{40})`/.exec(request.prompt) ?? []
      roundDiff = execFileSync('git', ['diff', base, tree], { cwd: request.worktree, encoding: 'utf8' })
      return { ...clean, resolved: ['F1'] }
    })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:0', 'correctness:0', 'implementer:1', 'implementer:2', 'correctness:2'])
    expect(reviewedBase).toMatch(/^[0-9a-f]{40}$/)
    expect(result.stages['1'].review.roundBase).toEqual({ round: 2, commit: reviewedBase })
    expect(transport.calls[4].prompt).toContain(`ROUND BASE: ${reviewedBase}`)
    // Every repair since the review, measured from the tree it saw; the unreviewed failed attempt is not a base.
    expect(roundDiff).toContain('-0\n+1')
  })

  it('gives no round base to the first review after failed checks', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'test "$(cat value.txt)" != bad'
    const { runDir } = setup(plan)
    const transport = host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), request.controller!.round === 0 ? 'bad' : '1\n')
    })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:0', 'implementer:1', 'correctness:1'])
    expect(transport.calls[2].prompt).not.toContain('ROUND BASE')
    expect(result.stages['1'].review.roundBase).toBeUndefined()
  })

  it('resumes a repair round from a journal without a round base and tells the re-review its base is unavailable', async () => {
    const { runDir } = setup()
    let interrupted = false
    const action = (request: Dispatch) => {
      const round = request.controller!.round
      if (request.role === 'implementer' && round === 0) { writeFileSync(join(request.worktree, 'value.txt'), '0\n'); return }
      if (request.role === 'implementer') {
        if (!interrupted) { interrupted = true; throw new DispatchPending('Handed to Workflow') }
        // Leaves the tree as reviewed: with no base to compare against, the round is still re-reviewed.
        return
      }
      return round === 0 ? { ...clean, findings: [finding] } : { ...clean, resolved: ['F1'] }
    }
    const first = host(action)
    expect((await execute(runDir, first)).active).toEqual({ '1': 'implementer' })
    // As a journal holds it when the round's snapshot failed.
    const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    expect(journal.stages['1'].review.roundBase?.round).toBe(1)
    delete journal.stages['1'].review.roundBase
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
    expect(status(runDir).stages['1'].review.roundBase).toBeUndefined()

    const resumed = host(action)
    const result = await execute(runDir, { ...resumed, transport: { ...resumed.transport, resumable: true } })
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(resumed.calls.map(call => call.role)).toEqual(['implementer', 'correctness'])
    // Named, so a re-review that cannot be isolated never reads like a first review.
    expect(resumed.calls[1].prompt).toContain('ROUND BASE: unavailable (no snapshot of the tree the last review saw)')
    expect(resumed.calls[1].prompt).not.toContain('git diff')
    expect(result.stages['1'].review.roundBase).toBeUndefined()
  })

  it('blocks without re-review when a repair leaves the reviewed tree unchanged, until an amendment changes what is judged', async () => {
    const plan = fixturePlan()
    const { runDir } = setup(plan)
    const pass = () => host(request => {
      if (request.role === 'implementer') { if (request.controller!.round === 0) writeFileSync(join(request.worktree, 'value.txt'), '0\n'); return }
      return request.controller!.round === 0 ? { ...clean, findings: [finding] } : { ...clean, resolved: ['F1'], findings: [{ ...finding, id: 'F2' }] }
    })
    const transport = pass()
    const result = await execute(runDir, transport)
    expect(result.status).toBe('blocked')
    expect(result.error).toContain('Repair round 1 left the reviewed tree unchanged, so findings F1 stand without re-review')
    expect(result.stages['1'].review.rounds).toBe(1)
    expect(transport.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:0', 'correctness:0', 'implementer:1'])
    // The block's own route: the amended contract is re-reviewed on the same tree, and the next unchanged round blocks again.
    plan.stages[0].acceptance.push('value.txt holds 0 by design')
    amendRun(runDir, stringify(plan), 'F1 asks for 1, but 0 is settled, so the contract changes and the code does not')
    const amended = pass()
    expect((await execute(runDir, amended)).error).toContain('Repair round 2 left the reviewed tree unchanged, so findings F2 stand')
    expect(amended.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:1', 'correctness:1', 'implementer:2'])
  })

  it('re-reviews a round whose base commit Git pruned, naming why the round cannot be measured', async () => {
    const { runDir } = setup()
    const transport = host(request => {
      const round = request.controller!.round
      if (request.role !== 'implementer') return round === 0 ? { ...clean, findings: [finding] } : { ...clean, resolved: ['F1'] }
      if (round === 1) {
        const { commit } = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).stages['1'].review.roundBase
        const objects = resolve(request.worktree, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: request.worktree, encoding: 'utf8' }).trim(), 'objects')
        rmSync(join(objects, commit.slice(0, 2), commit.slice(2)))
      }
      writeFileSync(join(request.worktree, 'value.txt'), `${round}\n`)
    })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(transport.calls[3].prompt).toContain('ROUND BASE: unavailable (the round cannot be measured: ')
  })

  it('compares with the last reviewed tree, so a repair that fails checks and then restores it still blocks', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'test "$(cat value.txt)" != bad'
    const { runDir } = setup(plan)
    const writes = ['0\n', 'bad', '0\n']
    const transport = host(request => {
      if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), writes[request.controller!.round]); return }
      return { ...clean, findings: [finding] }
    })
    const result = await execute(runDir, transport)
    expect(result.error).toContain('Repair round 2 left the reviewed tree unchanged')
    expect(transport.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:0', 'correctness:0', 'implementer:1', 'implementer:2'])
  })

  const repositoryGit = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  const keptBases = (root: string, runId: string) => repositoryGit(root, 'for-each-ref', '--format=%(refname)', `refs/downbeat/${runId}/`).split('\n').filter(Boolean)
  const roundBaseAt = (runDir: string): { round: number; commit: string } | undefined => JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).stages['1'].review.roundBase

  it('keeps the base of every review-opened repair round under refs/downbeat, through gc', async () => {
    const { root, runDir, run } = setup()
    const bases = new Map<number, string>()
    const transport = host(request => {
      const round = request.controller!.round
      if (request.role === 'implementer') {
        const base = roundBaseAt(runDir)
        if (base) bases.set(base.round, base.commit)
        writeFileSync(join(request.worktree, 'value.txt'), `${round}\n`)
        return
      }
      if (round === 0) return { ...clean, findings: [finding] }
      if (round === 1) return { ...clean, resolved: ['F1'], findings: [{ ...finding, id: 'F2' }] }
      return { ...clean, resolved: ['F2'] }
    })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect([...bases.keys()]).toEqual([1, 2])
    expect(keptBases(root, run.id)).toEqual([`refs/downbeat/${run.id}/1/r1`, `refs/downbeat/${run.id}/1/r2`])
    expect(result.stages['1'].review.roundBase?.commit).toBe(bases.get(2))
    repositoryGit(root, 'gc', '--prune=now', '--quiet')
    for (const [round, commit] of bases) {
      expect(repositoryGit(root, 'rev-parse', `refs/downbeat/${run.id}/1/r${round}`)).toBe(commit)
      expect(repositoryGit(root, 'cat-file', '-t', commit)).toBe('commit')
    }
  })

  it('creates no base ref for a round that only failing checks sent back', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].command = 'test "$(cat value.txt)" != bad'
    const { root, runDir, run } = setup(plan)
    const writes = ['0\n', 'bad', '1\n']
    const transport = host(request => {
      const round = request.controller!.round
      if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), writes[round]); return }
      return round === 0 ? { ...clean, findings: [finding] } : { ...clean, resolved: ['F1'] }
    })
    const result = await execute(runDir, transport)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(result.stages['1'].review.roundBase?.round).toBe(2)
    expect(keptBases(root, run.id)).toEqual([`refs/downbeat/${run.id}/1/r1`])
    expect(repositoryGit(root, 'rev-parse', `refs/downbeat/${run.id}/1/r1`)).toBe(result.stages['1'].review.roundBase?.commit)
  })

  it('overwrites the base ref when recovery opens the same repair round again', async () => {
    const { root, runDir, run } = setup()
    let interrupted = false
    const action = (request: Dispatch) => {
      const round = request.controller!.round
      if (request.role === 'implementer' && round === 0) { writeFileSync(join(request.worktree, 'value.txt'), '0\n'); return }
      if (request.role === 'implementer') {
        if (!interrupted) { interrupted = true; throw new DispatchPending('Handed to Workflow') }
        writeFileSync(join(request.worktree, 'value.txt'), '1\n')
        return
      }
      return round === 0 ? { ...clean, findings: [finding] } : { ...clean, resolved: ['F1'] }
    }
    const first = host(action)
    expect((await execute(runDir, first)).active).toEqual({ '1': 'implementer' })
    const firstBase = roundBaseAt(runDir)!
    expect(repositoryGit(root, 'rev-parse', `refs/downbeat/${run.id}/1/r1`)).toBe(firstBase.commit)
    // As a controller killed after the snapshot and before its journal write leaves the stage.
    const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    Object.assign(journal.stages['1'].review, { rounds: 0, status: 'repair' })
    delete journal.stages['1'].review.roundBase
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
    writeFileSync(join(status(runDir).stages['1'].worktree, 'value.txt'), 'changed after the first snapshot\n')

    const resumed = host(action)
    const result = await execute(runDir, { ...resumed, transport: { ...resumed.transport, resumable: true } })
    expect(result.status, result.error).toBe('awaiting-merge')
    const secondBase = result.stages['1'].review.roundBase!
    expect(secondBase.round).toBe(1)
    expect(secondBase.commit).not.toBe(firstBase.commit)
    expect(keptBases(root, run.id)).toEqual([`refs/downbeat/${run.id}/1/r1`])
    expect(repositoryGit(root, 'rev-parse', `refs/downbeat/${run.id}/1/r1`)).toBe(secondBase.commit)
  })

  it('keeps the round going with its base recorded when the base ref cannot be written', async () => {
    const { root, runDir, run } = setup()
    const progress: string[] = []
    let baseDuringRepair: { round: number; commit: string } | undefined
    const transport = host(request => {
      const round = request.controller!.round
      if (request.role === 'implementer') {
        if (round === 1) baseDuringRepair = roundBaseAt(runDir)
        writeFileSync(join(request.worktree, 'value.txt'), `${round}\n`)
        return
      }
      if (round > 0) return { ...clean, resolved: ['F1'] }
      // A ref at the stage's own path leaves no room for the round refs beneath it.
      repositoryGit(root, 'update-ref', `refs/downbeat/${run.id}/1`, 'HEAD')
      return { ...clean, findings: [finding] }
    })
    const result = await execute(runDir, { ...transport, progress: line => progress.push(line) })
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(baseDuringRepair?.round).toBe(1)
    expect(baseDuringRepair?.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(transport.calls[3].prompt).toContain(`ROUND BASE: ${baseDuringRepair!.commit}`)
    expect(progress.filter(line => line.includes('base is not kept'))).toEqual([expect.stringMatching(/^1: repair round 1 base is not kept: .+/)])
    expect(keptBases(root, run.id)).toEqual([`refs/downbeat/${run.id}/1`])
  })
})

describe('recovering an interrupted review panel', () => {
  const panel = () => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['performance']
    plan.stages[0].reviewers = [{ role: 'performance', model: 'opus', effort: 'high', reason: 'Hot path', mcp: [] }]
    return plan
  }
  const stopped = { complete: false, findings: [], resolved: [], summary: 'Stopped before reading the diff' }
  // The implementer writes the value; performance stops (or is handed off) before its report.
  const firstPass = (performance: () => unknown) => host(request => {
    if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), '1\n')
    return request.role === 'performance' ? performance() : undefined
  })

  it('re-runs only the reviewer that did not finish, keeping complete reviews of the unchanged tree', async () => {
    const { runDir } = setup(panel())
    const first = firstPass(() => stopped)
    expect((await execute(runDir, first)).error).toContain('performance could not complete review')
    expect(first.calls.map(call => call.role)).toEqual(['implementer', 'correctness', 'performance'])
    const recovered = reconcileRun(runDir, '1', 'Performance reviewer stopped before its report')
    expect(recovered.events!.at(-1)).toMatchObject({ cause: 'partial-result', reason: 'Performance reviewer stopped before its report; kept complete reviews: correctness' })
    const second = host()
    const result = await execute(runDir, second)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(second.calls.map(call => call.role)).toEqual(['performance'])
    expect(second.calls[0].controller).toMatchObject({ generation: 1, round: 0 })
    expect(second.calls[0].prompt).toContain(`in CHECKS order:\n${join(runDir, '1-g0-r0-check-0.log')} (`)
    expect(existsSync(join(runDir, '1-g1-r0-check-0.log'))).toBe(false)
  })

  it('re-runs an unfinished reviewer even when a later reviewer of the panel reported after it', async () => {
    const plan = panel()
    plan.stages[0].risks!.push('accessibility')
    plan.stages[0].reviewers!.push({ role: 'accessibility', model: 'opus', effort: 'high', reason: 'Keyboard paths', mcp: [] })
    const { runDir } = setup(plan)
    const first = firstPass(() => stopped)
    expect((await execute(runDir, first)).error).toContain('performance could not complete review')
    expect(first.calls.map(call => call.role)).toEqual(['implementer', 'correctness', 'performance', 'accessibility'])
    const recovered = reconcileRun(runDir, '1', 'Performance reviewer saved a placeholder report')
    expect(recovered.events!.at(-1)).toMatchObject({ cause: 'partial-result', reason: 'Performance reviewer saved a placeholder report; kept complete reviews: correctness, accessibility' })
    const second = host()
    const result = await execute(runDir, second)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(second.calls.map(call => call.role)).toEqual(['performance'])
  })

  it('keeps no review across an amendment, which changes the contract the reviews judged', async () => {
    const plan = panel()
    const { runDir } = setup(plan)
    await execute(runDir, firstPass(() => stopped))
    plan.stages[0].acceptance.push('value.txt ends with a newline')
    amendRun(runDir, stringify(plan), 'Acceptance names the trailing newline')
    const after = host()
    expect((await execute(runDir, after)).status).toBe('awaiting-merge')
    expect(after.calls.map(call => call.role)).toEqual(['implementer', 'correctness', 'performance'])
  })

  it('names the dispatch still outstanding, so a later reviewer is not mistaken for work that never ran', async () => {
    const { runDir } = setup(panel())
    const pending = await execute(runDir, firstPass(() => { throw new DispatchPending('Handed to Workflow') }))
    expect(summarize(pending)).toMatchObject({ stages: { '1': { status: 'running', active: 'performance' } } })
  })
})

describe('the gap-hunt critic at the plan gate', () => {
  // A temporary profile whose user configuration layer holds `settings`; the plugin default leaves gapHunt off.
  function profile(settings: object = {}): string {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-profile-')); roots.push(directory)
    writeFileSync(join(directory, 'orchestrate-plan.config.json'), JSON.stringify(settings))
    return directory
  }
  const finding = (id: string, severity = 'major') => ({ id, severity, file: 'value.txt', description: `Defect ${id}`, evidence: 'Synthetic reproduction', fixedWhen: 'Repair verified' })
  const twoStages = () => {
    const plan = fixturePlan()
    plan.coreReviewer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    plan.integration = { brief: 'Verify the combined operation', risks: ['operations'], reviewers: [{ role: 'operations', model: 'opus', effort: 'high', reason: 'Combined environment', mcp: [] }] }
    return plan
  }
  const journeyPlan = () => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['user-experience']
    plan.stages[0].reviewers = [{ role: 'user-experience', model: 'opus', effort: 'medium', reason: 'Verify journey', mcp: [] }]
    plan.stages[0].journeys = [{ id: 'switch', url: 'http://localhost:3000', steps: ['Switch'], expected: ['Changed'] }]
    return plan
  }
  const section = (prompt: string, header: string) => prompt.split('\n\n').find(part => part.startsWith(header)) ?? ''
  // A journal whose receipts record no `filed`: none says whether the controller filed its report.
  const unmark = (runDir: string) => {
    const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    for (const receipt of journal.receipts) delete receipt.filed
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
  }

  it('dispatches no gap-hunt request anywhere while gapHunt is off, its shipped default', async () => {
    expect(JSON.parse(readFileSync(resolve('..', 'orchestrate-plan.config.json'), 'utf8')).gapHunt).toBe(false)
    const task = setup(twoStages())
    const transport = { ...host(request => { if (request.role === 'implementer') writeFileSync(join(request.worktree, request.controller!.stage === '2' ? 'two.txt' : 'value.txt'), '1') }), profileDir: profile() }
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => call.role)).not.toContain('gap-hunt')
  })

  it('hunts once at the integration gate after its panel passes, given the panel findings, the run\'s demonstrated shapes and its deferred notes', async () => {
    const plan = twoStages()
    plan.coreReviewer.effort = 'xhigh'
    const task = setup(plan)
    const transport = { ...host(request => {
      const { stage, round } = request.controller!
      if (request.role === 'implementer') { writeFileSync(join(request.worktree, stage === '2' ? 'two.txt' : 'value.txt'), `${stage}:${round}`); return 'Implemented' }
      if (stage === '1' && request.role === 'correctness') return { complete: true, summary: 'Stage review', resolved: round ? ['c-1'] : [], findings: round ? [] : [finding('c-1'), finding('n-1', 'minor')] }
      if (stage === '_integration' && request.role === 'operations') return { complete: true, summary: 'Combined review', resolved: round ? ['ops-1'] : [], findings: round ? [] : [finding('ops-1')] }
    }), profileDir: profile({ gapHunt: true }) }
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.filter(call => call.role === 'gap-hunt').map(call => call.controller!.stage)).toEqual(['_integration'])
    expect(transport.calls.filter(call => call.controller!.stage === '_integration').map(call => `${call.role}:${call.controller!.round}`)).toEqual(['correctness:0', 'operations:0', 'implementer:1', 'correctness:1', 'operations:1', 'gap-hunt:1'])
    const hunt = transport.calls.at(-1)!
    expect(hunt).toMatchObject({ role: 'gap-hunt', model: 'opus', effort: 'xhigh', mcp: [] })
    expect(hunt.prompt).toContain(`INSTRUCTION SOURCE: ${resolve('..', 'runtime', 'gap-hunt.md')}\n${readFileSync(resolve('..', 'runtime', 'gap-hunt.md'), 'utf8').trim()}`)
    // A hunt after a repair round still reads the brief's ROUND BASE; its question keeps it off the re-review's narrow scope.
    expect(hunt.prompt).toContain('ROUND BASE: ')
    expect(hunt.prompt).toContain(`in CHECKS order:\n${join(task.runDir, '_integration-g0-r1-check-0.log')} (no line near the end of its output holds a count)\n${join(task.runDir, '_integration-g0-r1-check-1.log')} (`)
    expect(hunt.prompt).toContain('\nROLE: gap-hunt\nQUESTION: What did the review panel miss? Search the whole change since DIFF BASE, its repairs included.\n\nPANEL FINDINGS')
    const panel = section(hunt.prompt, 'PANEL FINDINGS (never re-report):')
    const prior = section(hunt.prompt, 'PRIOR FINDINGS')
    const notes = section(hunt.prompt, 'DEFERRED NOTES')
    expect(panel).toContain('"reviewer":"operations","id":"ops-1","severity":"major"')
    expect(prior).toContain('"stage":"1","reviewer":"correctness","id":"c-1","severity":"major"')
    expect(notes).toContain('(hunt targets: capture each that claims a defect under a new ID, or clear it in your summary)')
    expect(notes).toContain('"stage":"1","reviewer":"correctness","id":"n-1"')
    expect([panel.includes('c-1'), panel.includes('n-1'), prior.includes('ops-1'), prior.includes('n-1')]).toEqual([false, false, false, false])
    expect(section(hunt.prompt, 'UNSELECTED RISKS:')).toContain(`security: ${SPECIALISTS.security} Not selected.`)
    expect(section(hunt.prompt, 'UNSELECTED RISKS:')).not.toContain('operations:')
  })

  it('runs once after a single-stage plan\'s final panel, hunting that panel\'s deferred notes, and only its own re-review closes what it finds', async () => {
    const run = (gapHunt: (round: number) => object) => {
      const transport = { ...host(request => {
        if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), `${request.controller!.round}\n`); return 'Implemented' }
        if (request.role === 'gap-hunt') return gapHunt(request.controller!.round)
        if (request.role === 'correctness' && !request.controller!.round) return { complete: true, summary: 'Reviewed', resolved: [], findings: [finding('n-1', 'minor')] }
        // Another owner's ID is a cross-reference; it never closes gap-hunt's finding.
        if (request.role === 'correctness') return { complete: true, summary: 'Rechecked', resolved: ['gh-1'], findings: [] }
      }), profileDir: profile({ gapHunt: true }) }
      return { transport, result: execute(setup().runDir, transport) }
    }
    // Silent on re-review: the finding stays open only because no other owner's resolution closes it.
    const kept = run(round => ({ complete: true, summary: 'Hunted', resolved: [], findings: round ? [] : [finding('gh-1')] }))
    const blocked = await kept.result
    expect(blocked.error).toBe('A repair did not resolve its finding; revise the approach before retrying')
    expect(blocked.stages['1'].review.open).toMatchObject([{ id: 'gh-1', reviewer: 'gap-hunt' }])
    expect(kept.transport.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:0', 'correctness:0', 'gap-hunt:0', 'implementer:1', 'correctness:1', 'gap-hunt:1'])
    // A round blocked by an unresolved repair still filed every report into the open findings.
    expect(blocked.receipts.map(({ role, round, filed }) => `${role}:${round}:${filed}`)).toEqual(['implementer:0:undefined', 'correctness:0:true', 'gap-hunt:0:true', 'implementer:1:undefined', 'correctness:1:true', 'gap-hunt:1:true'])
    const [hunt, recheck] = kept.transport.calls.filter(call => call.role === 'gap-hunt')
    expect(hunt.prompt).toContain('PANEL FINDINGS (never re-report):\n[]')
    expect(section(hunt.prompt, 'DEFERRED NOTES')).toContain('"stage":"1","reviewer":"correctness","id":"n-1"')
    expect(recheck.prompt).toMatch(/\nROLE: gap-hunt\nQUESTION: Do your open findings \(reviewer gap-hunt\) still hold\? Verify only; search for no new gaps\.$/)
    expect(recheck.prompt).not.toContain('gap-hunt.md')
    expect(kept.transport.calls[3].prompt).toContain('"id":"gh-1"')
    const closed = run(round => ({ complete: true, summary: 'Hunted', resolved: round ? ['gh-1'] : [], findings: round ? [] : [finding('gh-1')] }))
    expect((await closed.result).status).toBe('awaiting-merge')
    expect(closed.transport.calls.filter(call => call.role === 'gap-hunt')).toHaveLength(2)
  })

  it('re-runs the journeys in the round that repairs a gap-hunt finding', async () => {
    const transport = { ...host(request => {
      const { round } = request.controller!
      if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), `${round}\n`); return 'Implemented' }
      if (request.role === 'user-experience') return { complete: true, findings: [], resolved: [], summary: 'Journey', journeys: [{ id: 'switch', status: 'passed', evidence: 'Synthetic outcome' }] }
      if (request.role === 'gap-hunt') return { complete: true, summary: 'Hunted', resolved: round ? ['gh-1'] : [], findings: round ? [] : [finding('gh-1')] }
    }), profileDir: profile({ gapHunt: true }) }
    const run = await execute(setup(journeyPlan()).runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(transport.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(['implementer:0', 'correctness:0', 'user-experience:0', 'gap-hunt:0', 'implementer:1', 'correctness:1', 'gap-hunt:1', 'user-experience:1'])
  })

  it('re-runs only an interrupted gap-hunt after recovery, without collecting the passed panel again or calling its partial findings the panel\'s', async () => {
    const { runDir } = setup(journeyPlan())
    // The journey reviewer's last report resolves its own finding; collected again, it would resolve a closed one.
    const journeys = (round: number) => ({ complete: true, findings: round ? [] : [finding('ux-1')], resolved: round ? ['ux-1'] : [], summary: 'Journey', journeys: [{ id: 'switch', status: 'passed', evidence: 'Synthetic outcome' }] })
    const stopped = { complete: false, findings: [finding('gh-partial')], resolved: [], summary: 'Stopped partway through the hunt' }
    const first = { ...host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), `${request.controller!.round}\n`)
      return request.role === 'user-experience' ? journeys(request.controller!.round) : request.role === 'gap-hunt' ? stopped : undefined
    }), profileDir: profile({ gapHunt: true }) }
    expect((await execute(runDir, first)).error).toContain('gap-hunt could not complete review')
    expect(first.calls.map(call => call.role)).toEqual(['implementer', 'correctness', 'user-experience', 'implementer', 'correctness', 'user-experience', 'gap-hunt'])
    expect(reconcileRun(runDir, '1', 'Gap-hunt stopped before its report').events!.at(-1)!.reason).toContain('kept complete reviews: correctness, user-experience')
    const second = { ...host(), profileDir: first.profileDir }
    const result = await execute(runDir, second)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(second.calls.map(call => call.role)).toEqual(['gap-hunt'])
    const panel = section(second.calls[0].prompt, 'PANEL FINDINGS (never re-report):')
    expect(panel).toContain('"reviewer":"user-experience","id":"ux-1"')
    expect(panel).not.toContain('gh-partial')
  })

  it('shows the hunt no finding of a panel reviewer\'s partial report, which review state never held', async () => {
    const { runDir } = setup()
    const flag = profile({ gapHunt: true })
    const first = { ...host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), '1\n')
      if (request.role === 'correctness') return { complete: false, findings: [finding('c-partial', 'blocker')], resolved: [], summary: 'Stopped partway' }
    }), profileDir: flag }
    expect((await execute(runDir, first)).error).toContain('correctness could not complete review')
    reconcileRun(runDir, '1', 'Correctness stopped before its report')
    const second = { ...host(), profileDir: flag }
    expect((await execute(runDir, second)).status).toBe('awaiting-merge')
    expect(second.calls.map(call => call.role)).toEqual(['correctness', 'gap-hunt'])
    expect(section(second.calls[1].prompt, 'PANEL FINDINGS (never re-report):')).toBe('PANEL FINDINGS (never re-report):\n[]')
  })

  it.each([
    ['shows the hunt the panel findings the controller filed, not those of a report it rejected', false, false],
    ['shows the hunt the panel findings the controller filed, not those of a report collected beside an incomplete one, which files neither', true, false],
    ['reads receipts that record no filing as filed when complete, showing the hunt every complete panel report\'s findings', false, true],
  ])('%s, after the amendment that recovers the stage', async (_title, beside, unmarked) => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['performance']
    plan.stages[0].reviewers = [{ role: 'performance', model: 'opus', effort: 'high', reason: 'Hot path', mcp: [] }]
    const { runDir } = setup(plan)
    const flag = profile({ gapHunt: true })
    const first = { ...host(request => {
      const { round } = request.controller!
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), `${round}\n`)
      // Filed in round 0. Round 1's c-unfiled never is: an in-process engine rejects the report when it collects it, as
      // x-0 is no finding, or the report's sibling is incomplete.
      if (request.role === 'correctness') return round ? { complete: true, summary: 'Rechecked', resolved: beside ? ['c-1'] : ['c-1', 'x-0'], findings: [finding('c-unfiled', 'blocker')] } : { complete: true, summary: 'Reviewed', resolved: [], findings: [finding('c-1')] }
      if (request.role === 'performance') return round ? { complete: !beside, summary: 'Stopped partway', resolved: beside ? [] : ['p-1'], findings: [] } : { complete: true, summary: 'Reviewed', resolved: [], findings: [finding('p-1')] }
    }), profileDir: flag }
    expect((await execute(runDir, first)).error).toBe(beside ? 'performance could not complete review: Stopped partway' : 'correctness resolved an unknown finding: x-0')
    if (unmarked) unmark(runDir)
    plan.stages[0].acceptance.push('value.txt ends with a newline')
    amendRun(runDir, stringify(plan), 'Acceptance names the newline')
    const second = { ...host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), 'repaired\n')
      if (request.role !== 'implementer' && request.role !== 'gap-hunt') return { complete: true, summary: 'Rechecked', resolved: [request.role === 'correctness' ? 'c-1' : 'p-1'], findings: [] }
    }), profileDir: flag }
    const result = await execute(runDir, second)
    expect(result.status, result.error).toBe('awaiting-merge')
    const panel = section(second.calls.find(call => call.role === 'gap-hunt')!.prompt, 'PANEL FINDINGS (never re-report):')
    expect(panel).toContain('"reviewer":"correctness","id":"c-1","severity":"major"')
    expect(panel).toContain('"reviewer":"performance","id":"p-1","severity":"major"')
    expect(panel.includes('c-unfiled')).toBe(unmarked)
  })

  it.each([
    ['nothing', ['implementer:0', 'correctness:0', 'gap-hunt:0', 'implementer:1', 'correctness:1', 'gap-hunt:1']],
    ['a panel finding', ['implementer:0', 'correctness:0', 'implementer:1', 'correctness:1', 'gap-hunt:1', 'implementer:2', 'correctness:2', 'gap-hunt:2']],
    ['a failed check', ['implementer:0', 'implementer:1', 'correctness:1', 'gap-hunt:1', 'implementer:2', 'correctness:2', 'gap-hunt:2']],
  ])('hunts again after an amendment when the controller rejected the first hunt\'s report, and the amended stage first repairs %s', async (first, sequence) => {
    const plan = fixturePlan()
    const { runDir } = setup(plan)
    const flag = profile({ gapHunt: true })
    const rejected = { ...host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), '1\n')
      // An in-process engine checks closures only when it collects the report.
      if (request.role === 'gap-hunt') return { complete: true, summary: 'Hunted', resolved: ['c-0'], findings: [finding('gh-1', 'blocker')] }
    }), profileDir: flag }
    expect((await execute(runDir, rejected)).error).toBe('gap-hunt resolved an unknown finding: c-0')
    plan.stages[0].acceptance.push('value.txt ends with a newline')
    amendRun(runDir, stringify(plan), 'Acceptance names the newline')
    let hunts = 0
    const second = { ...host(request => {
      const { round } = request.controller!
      // The fixture's check needs value.txt.
      if (request.role === 'implementer') return void (first === 'a failed check' && !round ? rmSync(join(request.worktree, 'value.txt')) : writeFileSync(join(request.worktree, 'value.txt'), `${round + 2}\n`))
      if (request.role === 'correctness' && first === 'a panel finding' && round < 2) return { complete: true, summary: 'Reviewed', resolved: round ? ['c-1'] : [], findings: round ? [] : [finding('c-1', 'blocker')] }
      if (request.role === 'gap-hunt') return hunts++ ? { complete: true, summary: 'Rechecked', resolved: ['gh-1'], findings: [] } : { complete: true, summary: 'Hunted', resolved: [], findings: [finding('gh-1', 'blocker')] }
    }), profileDir: flag }
    const result = await execute(runDir, second)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(second.calls.map(call => `${call.role}:${call.controller!.round}`)).toEqual(sequence)
    expect(second.calls.find(call => call.role === 'gap-hunt')!.prompt).toContain('QUESTION: What did the review panel miss?')
  })

  it('takes gapHunt from the setting the pass resolved, reading no layer, however the layer reads', async () => {
    for (const gapHunt of [false, true]) {
      const directory = profile()
      writeFileSync(join(directory, 'orchestrate-plan.config.json'), '{')
      const transport = { ...host(), profileDir: directory, gapHunt }
      const run = await execute(setup().runDir, transport)
      expect(run.status, run.error).toBe('awaiting-merge')
      expect(transport.calls.map(call => call.role)).toEqual(['implementer', 'correctness', ...(gapHunt ? ['gap-hunt'] : [])])
    }
  })

  // A controller killed after it filed the hunt and before the repair began leaves the hunt's round the stage's own;
  // clear-claim then releases the stage to an amendment.
  const killedBeforeRepair = (runDir: string) => {
    const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    const entry = journal.stages['1']
    Object.assign(entry, { status: 'running', implementationDone: true, checksPassed: true, review: { ...entry.review, rounds: 0, reviewers: ['gap-hunt'], status: 'repair' } })
    delete entry.error
    delete entry.review.roundBase
    journal.receipts = journal.receipts.filter((receipt: { round: number }) => receipt.round === 0)
    journal.status = 'ready'
    delete journal.error
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
  }

  it.each([
    ['', () => {}],
    [' after a controller was killed between filing the hunt and starting its repair', killedBeforeRepair],
  ])('keeps gap-hunt as the owner of its open finding across an amendment%s', async (_case, rewrite) => {
    const plan = fixturePlan()
    const { runDir } = setup(plan)
    const flag = profile({ gapHunt: true })
    const first = { ...host(request => {
      if (request.role === 'gap-hunt') return { complete: true, summary: 'Hunted', resolved: [], findings: [finding('gh-1')] }
      if (request.role === 'implementer') return request.controller!.round ? { complete: false, status: 'blocked', summary: 'The repair needs a wider contract' } : void writeFileSync(join(request.worktree, 'value.txt'), '1\n')
    }), profileDir: flag }
    expect((await execute(runDir, first)).error).toContain('Implementer blocked')
    rewrite(runDir)
    plan.stages[0].acceptance.push('value.txt ends with a newline')
    amendRun(runDir, stringify(plan), 'Acceptance names the repair')
    const second = { ...host(request => {
      if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), 'repaired\n'); return 'Implemented' }
      if (request.role === 'gap-hunt') return { complete: true, summary: 'Rechecked', resolved: ['gh-1'], findings: [] }
    }), profileDir: flag }
    const result = await execute(runDir, second)
    expect(result.status, result.error).toBe('awaiting-merge')
    expect(second.calls.map(call => call.role)).toEqual(['implementer', 'correctness', 'gap-hunt'])
    expect(second.calls[2].prompt).toContain('Verify only')
  })

  it('holds the gate as an environment block while a continuation cannot read the gapHunt setting, and hunts once the layer is fixed', async () => {
    const { runDir } = setup()
    const directory = profile()
    writeFileSync(join(directory, 'orchestrate-plan.config.json'), '{')
    const blocked = await execute(runDir, { ...host(), profileDir: directory })
    expect(blocked.error).toContain('gapHunt')
    expect(summarize(blocked)).toMatchObject({ stages: { '1': { blockedOn: 'environment' } } })
    writeFileSync(join(directory, 'orchestrate-plan.config.json'), JSON.stringify({ gapHunt: true }))
    const second = { ...host(), profileDir: directory }
    expect((await execute(runDir, second)).status).toBe('awaiting-merge')
    expect(second.calls.map(call => call.role)).toEqual(['gap-hunt'])
  })

  // The hunt runs only once the panel passes, so it would get whatever repair rounds the panel left.
  describe('the repair rounds a hunt keeps', () => {
    const last = MAX_REPAIR_ROUNDS
    const report = (resolved: string[], ...findings: string[]) => ({ complete: true, summary: 'Reviewed', resolved, findings: findings.map(id => finding(id)) })
    // The panel files a new major in each round before `passes` and passes in that round, where the hunt runs. `answer`
    // speaks first for every worker; undefined leaves it to that panel or the host's defaults.
    const lateHunt = (passes: number, answer: (role: string, round: number, worktree: string) => unknown = () => undefined) => ({ ...host(request => {
      const { round } = request.controller!
      const answered = answer(request.role, round, request.worktree)
      if (answered !== undefined) return answered
      if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), `${round}\n`); return 'Implemented' }
      if (request.role === 'correctness' && round <= passes) return report(round ? [`c-${round - 1}`] : [], ...(round < passes ? [`c-${round}`] : []))
    }), profileDir: profile({ gapHunt: true }) })
    // The hunt in round `at` files gh-1, and each later re-check closes it unless the repair `kept` it.
    const hunting = (at: number, kept = false) => (round: number) => round === at ? report([], 'gh-1') : report(kept ? [] : ['gh-1'])
    // After the hunt, correctness closes its last finding and files a new one every round, so only the cap stops the stage.
    const regressing = (at: number) => (round: number) => round > at ? report(round > at + 1 ? [`c-${round - 1}`] : [], `c-${round}`) : undefined
    const trail = (calls: Dispatch[], from: number) => calls.filter(call => call.controller!.round >= from).map(call => `${call.role}:${call.controller!.round}`)
    const panel = (round: number, ...roles: string[]) => ['implementer', 'correctness', ...roles].map(role => `${role}:${round}`)

    it.each([
      ['repairs its finding in the first', () => undefined, [...panel(last, 'gap-hunt'), ...panel(last + 1, 'gap-hunt')]],
      ['repairs what that repair broke in the second', (round: number) => round === last + 1 ? report([], 'c-new') : round === last + 2 ? report(['c-new']) : undefined, [...panel(last, 'gap-hunt'), ...panel(last + 1, 'gap-hunt'), ...panel(last + 2)]],
    ])('keeps two repair rounds after a hunt in the panel\'s last round, and %s', async (_case, correctness, sequence) => {
      const transport = lateHunt(last, (role, round) => role === 'gap-hunt' ? hunting(last)(round) : role === 'correctness' && round > last ? correctness(round) : undefined)
      const run = await execute(setup().runDir, transport)
      expect(run.status, run.error).toBe('awaiting-merge')
      expect(trail(transport.calls, last)).toEqual(sequence)
    })

    it('blocks a finding new in the second of those rounds as the budget exhausted, and refuses to amend the stage', async () => {
      const plan = fixturePlan()
      const { runDir } = setup(plan)
      const transport = lateHunt(last, (role, round) => role === 'gap-hunt' ? hunting(last)(round) : role === 'correctness' ? regressing(last)(round) : undefined)
      const run = await execute(runDir, transport)
      expect(run.error).toBe('Repair budget exhausted')
      expect(run.stages['1'].review.rounds).toBe(last + 2)
      expect(trail(transport.calls, last + 1)).toEqual([...panel(last + 1, 'gap-hunt'), ...panel(last + 2)])
      plan.stages[0].acceptance.push('value.txt ends with a newline')
      expect(() => amendRun(runDir, stringify(plan), 'Acceptance names the newline')).toThrow('Stage 1 exhausted its repair budget; needs a successor approach')
    })

    it.each([[0, last], [2, last], [last - 1, last + 1]])('caps a stage whose hunt ran in round %i at %i repair rounds', async (at, cap) => {
      const transport = lateHunt(at, (role, round) => role === 'gap-hunt' ? hunting(at)(round) : role === 'correctness' ? regressing(at)(round) : undefined)
      const run = await execute(setup().runDir, transport)
      expect(run.error).toBe('Repair budget exhausted')
      expect(run.stages['1'].review.rounds).toBe(cap)
      expect(transport.calls.at(-1)).toMatchObject({ role: 'correctness', controller: { round: cap } })
    })

    it('still blocks a finding its repair did not resolve inside those rounds', async () => {
      const run = await execute(setup().runDir, lateHunt(last, (role, round) => role === 'gap-hunt' ? hunting(last, true)(round) : undefined))
      expect(run.error).toBe('A repair did not resolve its finding; revise the approach before retrying')
      expect(run.stages['1'].review.rounds).toBe(last + 1)
    })

    it.each([
      ['passes once a later repair does', [last + 1], 'awaiting-merge', [`implementer:${last + 1}`, ...panel(last + 2, 'gap-hunt')]],
      ['blocks on the check failure in the last of them', [last + 1, last + 2], 'blocked', [`implementer:${last + 1}`, `implementer:${last + 2}`]],
    ])('lets the checks fail in the rounds the hunt keeps like in any round, and %s', async (_case, failing, outcome, sequence) => {
      const plan = fixturePlan()
      plan.stages[0].checks[0].command = '! grep -q bad value.txt'
      const transport = lateHunt(last, (role, round, worktree) => role === 'implementer' && failing.includes(round) ? (writeFileSync(join(worktree, 'value.txt'), `bad ${round}\n`), 'Implemented') : role === 'gap-hunt' ? hunting(last)(round) : undefined)
      const run = await execute(setup(plan).runDir, transport)
      expect(run.status, run.error).toBe(outcome)
      expect(trail(transport.calls, last + 1)).toEqual(sequence)
      if (outcome === 'blocked') expect(run.error).toContain('Check "value exists" failed')
    })

    // A journal whose stage blocked as exhausted in the hunt's own round, the hunt's report filed.
    const blockedInHuntRound = (runDir: string) => {
      const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
      const entry = journal.stages['1']
      journal.receipts = journal.receipts.filter((receipt: { round: number }) => receipt.round <= last)
      Object.assign(entry.review, { rounds: last, reviewers: ['gap-hunt'], status: 'blocked', reason: 'Repair budget exhausted' })
      delete entry.review.roundBase
      entry.error = journal.error = 'Repair budget exhausted'
      writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
    }

    it.each([
      ['in the round after the hunt', () => {}, last + 1],
      ['as exhausted in the hunt\'s own round, the hunt filed', blockedInHuntRound, last],
    ])('amends a stage blocked %s, which has rounds left', async (_case, rewrite, round) => {
      const plan = fixturePlan()
      const { runDir } = setup(plan)
      const first = lateHunt(last, (role, round) => role === 'gap-hunt' ? hunting(last)(round) : role === 'implementer' && round > last ? { complete: false, status: 'blocked', summary: 'The repair needs a wider contract' } : undefined)
      expect((await execute(runDir, first)).error).toContain('Implementer blocked')
      rewrite(runDir)
      plan.stages[0].acceptance.push('value.txt ends with a newline')
      amendRun(runDir, stringify(plan), 'Acceptance names the repair')
      const second = { ...host(request => {
        if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), 'repaired\n'); return 'Implemented' }
        if (request.role === 'gap-hunt') return report(['gh-1'])
      }), profileDir: first.profileDir }
      const result = await execute(runDir, second)
      expect(result.status, result.error).toBe('awaiting-merge')
      expect(trail(second.calls, 0)).toEqual(panel(round, 'gap-hunt'))
    })

    it('revalidates a hunt in the panel\'s last round that the controller rejected, and still repairs its finding', async () => {
      const { runDir } = setup()
      const collect = vi.spyOn(reviews, 'collectReviews')
      try {
        const first = lateHunt(last, (role, round) => {
          if (role !== 'gap-hunt') return undefined
          // The controller rejects the hunt's report when it collects it.
          collect.mockImplementationOnce(() => { throw new Error('gap-hunt resolved an unknown finding: x-0') })
          return hunting(last)(round)
        })
        expect((await execute(runDir, first)).error).toBe('gap-hunt resolved an unknown finding: x-0')
      } finally { collect.mockRestore() }
      expect(revalidateReviews(runDir, '1', 'The hunt report was rejected in error').stages['1'].review).toMatchObject({ rounds: last, status: 'repair', open: [{ id: 'gh-1', reviewer: 'gap-hunt' }] })
      const second = lateHunt(last, (role, round) => role === 'gap-hunt' ? hunting(last)(round) : undefined)
      const result = await execute(runDir, second)
      expect(result.status, result.error).toBe('awaiting-merge')
      expect(trail(second.calls, 0)).toEqual(panel(last + 1, 'gap-hunt'))
    })

    it('counts the round of the hunt the controller filed, not of one it rejected before an amendment', async () => {
      const plan = fixturePlan()
      const { runDir } = setup(plan)
      const first = lateHunt(3, role => role === 'gap-hunt' ? report(['x-0']) : undefined)
      expect((await execute(runDir, first)).error).toBe('gap-hunt resolved an unknown finding: x-0')
      plan.stages[0].acceptance.push('value.txt ends with a newline')
      amendRun(runDir, stringify(plan), 'Acceptance names the newline')
      // The amended stage's re-review files a new major in rounds 3 and 4 and passes in the panel's last round, where the
      // hunt runs again; its repair breaks something, which the next round repairs.
      const rereview = [report([], 'd-3'), report(['d-3'], 'd-4'), report(['d-4']), report([], 'c-new'), report(['c-new'])]
      const second = lateHunt(last, (role, round) => role === 'gap-hunt' ? hunting(last)(round) : role === 'correctness' ? rereview[round - 3] : undefined)
      const result = await execute(runDir, second)
      expect(result.status, result.error).toBe('awaiting-merge')
      expect(trail(second.calls, last)).toEqual([...panel(last, 'gap-hunt'), ...panel(last + 1, 'gap-hunt'), ...panel(last + 2)])
    })

    it.each([
      ['off', {}],
      ['on, before any hunt has run', { gapHunt: true }],
    ])('keeps the stage\'s own rounds while gapHunt is %s', async (_case, settings) => {
      const plan = fixturePlan()
      const { runDir } = setup(plan)
      const transport = { ...lateHunt(last + 1), profileDir: profile(settings) }
      const run = await execute(runDir, transport)
      expect(run.error).toBe('Repair budget exhausted')
      expect(run.stages['1'].review.rounds).toBe(last)
      expect(transport.calls.map(call => call.role)).not.toContain('gap-hunt')
      expect(transport.calls.at(-1)).toMatchObject({ role: 'correctness', controller: { round: last } })
      plan.stages[0].acceptance.push('value.txt ends with a newline')
      expect(() => amendRun(runDir, stringify(plan), 'Acceptance names the newline')).toThrow('exhausted its repair budget')
    })
  })
})

describe('sibling runs at the merge question', () => {
  it('names the other runs awaiting merge into the same parent with the files both change', async () => {
    const plan = fixturePlan()
    plan.stages[0].files = ['a.txt', 'b.txt']
    plan.stages[0].checks[0].command = 'test -f a.txt'
    const { root, git, runDir } = setup(plan)
    const run = await execute(runDir, host(request => {
      if (request.role === 'implementer') for (const file of ['a.txt', 'b.txt']) writeFileSync(join(request.worktree, file), `${file}\n`)
    }))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(siblingRuns(run)).toEqual([])

    const branchWith = (branch: string, files: string[]) => {
      git('checkout', '-q', '-b', branch, 'main')
      for (const file of files) writeFileSync(join(root, file), `${branch}\n`)
      git('add', '-A'); git('commit', '-q', '-m', branch); git('checkout', '-q', 'main')
    }
    const sibling = (id: string, changes: Partial<typeof run>) => {
      mkdirSync(join(root, '.downbeat', 'runs', id))
      writeFileSync(join(root, '.downbeat', 'runs', id, 'run.json'), JSON.stringify({ ...run, id, branch: `downbeat/${id}`, planPath: join(root, `${id}.yaml`), ...changes }))
    }
    branchWith('downbeat/fixture-b', ['b.txt', 'c.txt'])
    branchWith('downbeat/fixture-c', ['c.txt'])
    branchWith('downbeat/fixture-d', ['a.txt'])
    branchWith('downbeat/fixture-f', ['a.txt'])
    sibling('fixture-b', {})
    sibling('fixture-c', {})
    sibling('fixture-d', { parentBranch: 'release' })
    sibling('fixture-e', {})
    sibling('fixture-f', { status: 'running' })
    // The parent moving on after the runs forked is not a change of any run's.
    writeFileSync(join(root, 'b.txt'), 'parent\n'); git('add', 'b.txt'); git('commit', '-q', '-m', 'parent moves')

    const expected = [
      { runId: 'fixture-b', plan: join(root, 'fixture-b.yaml'), branch: 'downbeat/fixture-b', overlappingFiles: ['b.txt'] },
      { runId: 'fixture-c', plan: join(root, 'fixture-c.yaml'), branch: 'downbeat/fixture-c', overlappingFiles: [] },
      { runId: 'fixture-e', plan: join(root, 'fixture-e.yaml'), branch: 'downbeat/fixture-e', overlappingFiles: null, reason: 'Branch downbeat/fixture-e no longer exists' },
    ]
    expect(siblingRuns(status(runDir))).toEqual(expected)
    expect(summarize(status(runDir))).toMatchObject({ siblingRuns: expected })
    expect(summarize({ ...status(runDir), status: 'blocked' })).not.toHaveProperty('siblingRuns')
  })
})

describe('reconciling a worker an account limit stopped', () => {
  const deadPid = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
  const weekly = "You've hit your weekly limit · resets Oct 7 at 3am (UTC)"
  const turn = JSON.stringify({ type: 'assistant', timestamp: '2026-10-04T07:20:00.000Z', message: { id: 'msg_1', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } })
  // The shape of the last turn Claude Code 2.1.289 wrote for each Workflow agent the weekly limit stopped.
  const limited = JSON.stringify({ type: 'assistant', timestamp: '2026-10-04T07:23:37.737Z', message: { id: 'synthetic', model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: weekly }], usage: { input_tokens: 0, output_tokens: 0 } }, quotaLimits: { status: 'rejected', resetsAt: 1791342000, rateLimitType: 'seven_day' }, error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429, version: '2.1.289' })
  // The weekly window above resets at 2026-10-07T03:00:00Z.
  const afterReset = Date.parse('2026-10-07T03:00:01.000Z')
  // A per-model limit names no window or reset time.
  const modelLimit = JSON.stringify({ type: 'assistant', timestamp: '2026-10-04T07:23:37.737Z', message: { id: 'synthetic', model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've reached your Fable limit" }], usage: { input_tokens: 0, output_tokens: 0 } }, error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429, version: '2.1.289' })
  const seed = (runDir: string, ...causes: string[]) => {
    const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    journal.events = [...journal.events ?? [], ...causes.map(cause => ({ kind: 'reconcile', stage: '1', reason: 'seeded', at: new Date().toISOString(), cause }))]
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
  }
  // A native worker that bound its request, then exited without completing it; `lines` is its transcript.
  async function stoppedWorker(lines?: string[]) {
    const task = setup()
    const profile = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-profile-'))); roots.push(profile)
    await execute(task.runDir, { transport: nativeTransport(task.runDir, resolve('..'), profile, {}, 'workflow'), provision() {}, progress() {} })
    const [path] = readdirSync(join(task.runDir, 'requests')).filter(name => name.endsWith('.json')).map(name => join(task.runDir, 'requests', name))
    startWorker(path)
    writeFileSync(`${path}.lease`, JSON.stringify({ pid: deadPid() }))
    const transcript = join(profile, 'agent-a1.jsonl')
    if (lines) writeFileSync(transcript, `${lines.join('\n')}\n`)
    return { ...task, path, profile, transcript }
  }

  it('records the uncharged provider-limit cause from the worker transcript, even with the stage budget spent', async () => {
    const task = await stoppedWorker([turn, limited, JSON.stringify({ type: 'attachment', attachment: { type: 'total_tokens_reminder' } })])
    writeFileSync(`${task.path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: task.transcript }))
    seed(task.runDir, 'worker-stopped', 'partial-result')
    const recovered = reconcileRun(task.runDir, '1', 'Worker exited without completion', afterReset)
    expect(recovered.events!.at(-1)).toMatchObject({ kind: 'reconcile', stage: '1', cause: 'provider-limit', resetsAt: '2026-10-07T03:00:00.000Z', reason: `Worker exited without completion; provider limit seven_day resets 2026-10-07T03:00:00.000Z: ${weekly}` })
    expect(recovered).toMatchObject({ status: 'ready', active: {} })
    expect(recovered.stages['1'].generation).toBe(1)
    expect(existsSync(`${task.path}.cancelled`)).toBe(true)
    expect(parseJournal(readFileSync(join(task.runDir, 'run.json'), 'utf8')).events!.at(-1)!.cause).toBe('provider-limit')
  })

  it('charges a limit stop as partial-result when the generation holds an earlier incomplete result, so a spent budget refuses it', async () => {
    const lines = [turn, limited, JSON.stringify({ type: 'attachment', attachment: { type: 'total_tokens_reminder' } })]
    const withEarlierPartial = async () => {
      const task = await stoppedWorker(lines)
      writeFileSync(`${task.path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: task.transcript }))
      const journal = JSON.parse(readFileSync(join(task.runDir, 'run.json'), 'utf8'))
      journal.receipts.push({ stage: '1', role: 'implementer', round: 0, generation: 0, result: { complete: false, status: 'partial', summary: 'Half done' }, session: 'earlier', costUsd: null, usage: null, durationMs: 1, treeHash: 'earlier' })
      writeFileSync(join(task.runDir, 'run.json'), JSON.stringify(journal))
      return task
    }
    const task = await withEarlierPartial()
    const recorded = reconcileRun(task.runDir, '1', 'Worker exited without completion', afterReset).events!.at(-1)
    expect(recorded, `recorded cause: ${recorded?.cause}`).toMatchObject({ kind: 'reconcile', stage: '1', cause: 'partial-result', reason: 'Worker exited without completion' })
    expect(recorded, `recorded cause: ${recorded?.cause}`).not.toHaveProperty('resetsAt')

    const spent = await withEarlierPartial()
    seed(spent.runDir, 'worker-stopped', 'partial-result')
    expect(() => reconcileRun(spent.runDir, '1', 'Worker exited without completion', afterReset)).toThrow('Reconciliation budget exhausted')
  })

  it('never takes the cause from the stated reason, and charges a worker whose transcript ended any other way', async () => {
    const claimed = await stoppedWorker()
    seed(claimed.runDir, 'worker-stopped')
    expect(reconcileRun(claimed.runDir, '1', `usage limit; resets Oct 7 at 3am, too far out to wait for. ${weekly}`).events!.at(-1)).toMatchObject({ cause: 'worker-stopped' })
    const resumed = await stoppedWorker([limited, JSON.stringify({ type: 'user', timestamp: '2026-10-07T03:01:00.000Z', message: { role: 'user', content: 'Continue' } }), turn])
    writeFileSync(`${resumed.path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: resumed.transcript }))
    seed(resumed.runDir, 'worker-stopped', 'partial-result')
    expect(() => reconcileRun(resumed.runDir, '1', 'Worker exited without completion')).toThrow('Reconciliation budget exhausted')
  })

  it('charges the stop when any other started worker of the stage ended without a limit', async () => {
    const task = await stoppedWorker([turn, limited])
    writeFileSync(`${task.path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: task.transcript }))
    const request = JSON.parse(readFileSync(task.path, 'utf8'))
    const dispatch = { ...request.dispatch, prompt: `${request.dispatch.prompt}\nSecond worker.` }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    const other = join(task.runDir, 'requests', `${id}.json`)
    writeFileSync(other, JSON.stringify({ ...request, id, dispatch, agentType: request.agentType }))
    writeFileSync(`${other}.started`, String(Date.now()))
    writeFileSync(`${other}.lease`, JSON.stringify({ pid: deadPid() }))
    expect(reconcileRun(task.runDir, '1', 'Workers exited without completion').events!.at(-1)).toMatchObject({ cause: 'worker-stopped' })
  })

  it('finds a supervised worker\'s transcript through the Workflow records of the profile its supervisor names', async () => {
    const task = await stoppedWorker()
    const session = '0f5e4c2a-1111-4222-8333-444455556666'
    const sessionDir = join(task.profile, 'projects', 'project', session)
    const transcript = join(sessionDir, 'subagents', 'workflows', 'wf_q', 'agent-w1.jsonl')
    mkdirSync(join(sessionDir, 'subagents', 'workflows', 'wf_q'), { recursive: true }); mkdirSync(join(sessionDir, 'workflows'))
    writeFileSync(transcript, `${[turn, limited].join('\n')}\n`)
    writeFileSync(join(task.runDir, 'workflow-q1.js'), '')
    writeFileSync(join(task.runDir, 'parent-sessions.json'), JSON.stringify([session]))
    writeFileSync(join(sessionDir, 'workflows', 'wf_q.json'), JSON.stringify({ runId: 'wf_q', scriptPath: join(task.runDir, 'workflow-q1.js'), workflowProgress: [{ type: 'workflow_agent', agentId: 'w1', state: 'error', promptPreview: `Bind request ${task.path} with your scoped MCP bind tool.` }] }))
    writeFileSync(`${task.path}.supervisor`, JSON.stringify({ version: 1, handle: 'h'.repeat(48), path: task.path, profileDir: task.profile, role: 'implementer', endpoint: 'gone', pid: deadPid() }))
    writeFileSync(`${task.path}.worker-stopped`, JSON.stringify({ kind: 'Workflow', evidencePath: join(sessionDir, 'workflows', 'wf_q.json'), handle: 'h'.repeat(48) }))
    expect(reconcileRun(task.runDir, '1', 'Workflow agent failed', afterReset).events!.at(-1)).toMatchObject({ cause: 'provider-limit' })
  })

  it('refuses until the limit has reset, since a worker redispatched before then dies on it again', async () => {
    const task = await stoppedWorker([turn, limited])
    writeFileSync(`${task.path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: task.transcript }))
    expect(() => reconcileRun(task.runDir, '1', 'Worker exited without completion', afterReset - 2_000)).toThrow('Provider limit seven_day resets at 2026-10-07T03:00:00.000Z; reconcile after it')
    expect(existsSync(`${task.path}.cancelled`)).toBe(false)
    expect(status(task.runDir).events ?? []).toEqual([])
    expect(reconcileRun(task.runDir, '1', 'Worker exited without completion', afterReset).events!.at(-1)).toMatchObject({ cause: 'provider-limit' })
  })

  it('charges a limit that names no reset time, so a worker that dies on it every time exhausts the stage budget', async () => {
    const task = await stoppedWorker([turn, modelLimit])
    writeFileSync(`${task.path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: task.transcript }))
    seed(task.runDir, 'worker-stopped')
    const first = reconcileRun(task.runDir, '1', 'Worker exited without completion')
    expect(first.events!.at(-1)).toMatchObject({ cause: 'provider-limit', reason: "Worker exited without completion; provider limit: You've reached your Fable limit" })
    expect(first.events!.at(-1)).not.toHaveProperty('resetsAt')
    await execute(task.runDir, { transport: nativeTransport(task.runDir, resolve('..'), task.profile, {}, 'workflow'), provision() {}, progress() {} })
    const next = readdirSync(join(task.runDir, 'requests')).filter(name => name.endsWith('.json')).map(name => join(task.runDir, 'requests', name)).find(path => !existsSync(`${path}.started`))!
    startWorker(next)
    writeFileSync(`${next}.lease`, JSON.stringify({ pid: deadPid() }))
    writeFileSync(`${next}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', transcript: task.transcript }))
    expect(() => reconcileRun(task.runDir, '1', 'Worker exited without completion')).toThrow('Reconciliation budget exhausted')
  })
})

describe('abandoning a superseded run', () => {
  const deadPid = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
  const REASON = 'Superseded by a successor plan, which reworks the same stages'
  const REFUSAL = `Run was abandoned: ${REASON}`
  const requestPaths = (runDir: string) => readdirSync(join(runDir, 'requests')).filter(name => name.endsWith('.json')).map(name => join(runDir, 'requests', name))
  const editJournal = (runDir: string, edit: (journal: Run) => void) => {
    const journal: Run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    edit(journal)
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(journal))
  }
  // A run whose Workflow worker bound its one request and died without completing it, as a successor plan leaves it.
  async function supersededRun() {
    const task = setup()
    const profile = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-profile-'))); roots.push(profile)
    await execute(task.runDir, { transport: nativeTransport(task.runDir, resolve('..'), profile, {}, 'workflow'), provision() {}, progress() {} })
    const [path] = requestPaths(task.runDir)
    startWorker(path)
    writeFileSync(`${path}.lease`, JSON.stringify({ pid: deadPid() }))
    const stage = status(task.runDir).stages['1']
    const commitInStage = (file: string, content: string) => {
      writeFileSync(join(stage.worktree, file), content)
      execFileSync('git', ['add', file], { cwd: stage.worktree }); execFileSync('git', ['commit', '-m', `work on ${file}`], { cwd: stage.worktree, stdio: 'pipe' })
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: stage.worktree, encoding: 'utf8' }).trim()
    }
    return { ...task, path, profile, stage, commitInStage }
  }

  it('cancels the open request, records the reason, and keeps the journal, report, requests and worktrees', async () => {
    const task = await supersededRun()
    expect(status(task.runDir)).toMatchObject({ status: 'running', active: { '1': 'implementer' } })
    const evidence = readdirSync(task.runDir)
    const abandoned = abandonRun(task.runDir, REASON)
    expect(abandoned.status).toBe('abandoned')
    expect(abandoned.events?.at(-1)).toMatchObject({ kind: 'abandon', reason: REASON })
    expect(JSON.parse(readFileSync(`${task.path}.cancelled`, 'utf8'))).toMatchObject({ reason: `Run abandoned: ${REASON}` })
    expect(readdirSync(task.runDir)).toEqual(expect.arrayContaining(evidence))
    expect(readFileSync(join(task.runDir, 'report.md'), 'utf8')).toContain(`Abandoned: ${REASON}`)
    expect(summarize(status(task.runDir))).toMatchObject({ status: 'abandoned', abandonReason: REASON })
    expect(existsSync(task.stage.worktree)).toBe(true)
    expect(() => abandonRun(task.runDir, 'Again')).toThrow(REFUSAL)
  })

  it('refuses while a controller claim, a live worker lease, a live supervisor or an unevidenced dispatch holds the run', async () => {
    const task = await supersededRun()
    editJournal(task.runDir, journal => { journal.stages['1'].claim = { token: 'a'.repeat(32), pid: deadPid() } })
    expect(() => abandonRun(task.runDir, REASON)).toThrow('Stage 1 holds a controller claim')
    editJournal(task.runDir, journal => { delete journal.stages['1'].claim })
    writeFileSync(`${task.path}.lease`, JSON.stringify({ pid: process.pid }))
    expect(() => abandonRun(task.runDir, REASON)).toThrow(`Worker process ${process.pid} of request`)
    writeFileSync(`${task.path}.lease`, JSON.stringify({ pid: deadPid() }))
    writeFileSync(`${task.path}.supervisor`, JSON.stringify({ version: 1, handle: 'h'.repeat(48), path: task.path, profileDir: task.profile, role: 'implementer', endpoint: 'gone', pid: process.pid }))
    expect(() => abandonRun(task.runDir, REASON)).toThrow(`Worker supervisor ${process.pid} of request`)
    expect(existsSync(`${task.path}.cancelled`)).toBe(false)
    expect(status(task.runDir).status).toBe('running')

    writeFileSync(`${task.path}.supervisor`, JSON.stringify({ version: 1, handle: 'h'.repeat(48), path: task.path, profileDir: task.profile, role: 'implementer', endpoint: 'gone', pid: deadPid() }))
    expect(abandonRun(task.runDir, REASON).status).toBe('abandoned')

    const unevidenced = await supersededRun()
    writeFileSync(`${unevidenced.path}.cancelled`, JSON.stringify({ reason: 'superseded by hand' }))
    expect(() => abandonRun(unevidenced.runDir, REASON)).toThrow('Stage 1 records an active implementer with no open request')
  })

  it('refuses a merged run', async () => {
    const { runDir } = setup()
    await execute(runDir, host())
    merge(runDir)
    expect(() => abandonRun(runDir, REASON)).toThrow('Run has merged')
    expect(status(runDir).status).toBe('merged')
  })

  it('refuses to run, advance, amend, reconcile, clear a claim, revalidate or merge it, naming the reason', async () => {
    const task = await supersededRun()
    abandonRun(task.runDir, REASON)
    await expect(execute(task.runDir, host())).rejects.toThrow(REFUSAL)
    await expect(advanceStage(task.runDir, '1', host())).rejects.toThrow(REFUSAL)
    const amended = fixturePlan()
    amended.stages[0].acceptance.push('value.txt ends with a newline')
    expect(() => amendRun(task.runDir, stringify(amended), 'Tighten the acceptance')).toThrow(REFUSAL)
    expect(() => reconcileRun(task.runDir, '1', 'Worker exited without completion')).toThrow(REFUSAL)
    expect(() => clearClaim(task.runDir, '1', 'Controller died')).toThrow(REFUSAL)
    expect(() => revalidateReviews(task.runDir, '1', 'Saved panel is valid')).toThrow(REFUSAL)
    expect(() => merge(task.runDir)).toThrow(REFUSAL)
    expect(status(task.runDir)).toMatchObject({ status: 'abandoned', events: [{ kind: 'abandon', reason: REASON }] })
  })

  const settled = (running: Promise<Run>) => running.then(run => run.status, (error: unknown) => error instanceof Error ? error.message : String(error))

  it('keeps a run abandoned after its stage was claimed, and merges nothing into the plan branch', async () => {
    const task = setup()
    const planHead = task.git('rev-parse', task.run.branch)
    const outcome = await settled(execute(task.runDir, host(request => {
      if (request.role !== 'implementer') return undefined
      writeFileSync(join(request.worktree, 'value.txt'), '1\n')
      editJournal(task.runDir, journal => {
        journal.status = 'abandoned'
        journal.events = [...journal.events ?? [], { kind: 'abandon', reason: REASON, at: new Date().toISOString() }]
      })
      return 'Implemented'
    })))
    const run = status(task.runDir)
    expect(run.status, `execute overwrote an abandoned run's status with ${run.status}`).toBe('abandoned')
    expect(run.events?.filter(event => event.kind === 'abandon')).toMatchObject([{ reason: REASON }])
    expect(outcome).toBe(REFUSAL)
    expect(run.stages['1'].status).not.toBe('merged')
    expect(task.git('rev-parse', task.run.branch)).toBe(planHead)
    expect(() => merge(task.runDir)).toThrow(REFUSAL)
  })

  it('keeps a run abandoned between execute claiming the run and its first stage claim', async () => {
    const task = setup()
    const planHead = task.git('rev-parse', task.run.branch)
    const racing = host()
    const { dispatch } = racing.transport
    const abandonWhileUnlocked = () => {
      if (!existsSync(join(task.runDir, 'runner.lock')) && status(task.runDir).status === 'running') abandonRun(task.runDir, REASON)
    }
    racing.transport = { dispatch, get concurrency() { abandonWhileUnlocked(); return 2 } }
    const outcome = await settled(execute(task.runDir, racing))
    const run = status(task.runDir)
    expect(run.status, `execute overwrote an abandoned run's status with ${run.status}`).toBe('abandoned')
    expect(outcome).toBe(REFUSAL)
    expect(racing.calls).toEqual([])
    expect(task.git('rev-parse', task.run.branch)).toBe(planHead)
  })

  it('fails run, amend and reconcile through downbeat.ts with the abandon reason', async () => {
    const task = await supersededRun()
    const cli = (input: string, ...args: string[]) => spawnSync(join(resolve('..'), 'scripts', 'node_modules', '.bin', 'tsx'), [join(resolve('..'), 'scripts', 'downbeat.ts'), ...args], { cwd: task.root, input, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: '', DOWNBEAT_HOST_LOCK_DIR: hostLockDirectory } })
    const abandoned = cli(REASON, 'abandon', task.runDir)
    expect(abandoned.status, abandoned.stderr).toBe(0)
    expect(JSON.parse(abandoned.stdout)).toMatchObject({ status: 'abandoned', abandonReason: REASON })
    writeFileSync(join(task.root, 'amended.yaml'), stringify(fixturePlan()))
    for (const [input, ...args] of [['', 'run', task.runDir], ['Tighten the acceptance', 'amend', task.runDir, join(task.root, 'amended.yaml')], ['Worker exited', 'reconcile', task.runDir, '1']]) {
      const refused = cli(input, ...args)
      expect(refused.status, args[0]).toBe(1)
      expect(refused.stderr, args[0]).toContain(`downbeat: ${REFUSAL}`)
    }
  })

  it('releases its clean worktrees and contained branches, and lists a branch with unique commits without deleting it', async () => {
    const task = await supersededRun()
    const head = task.commitInStage('value.txt', 'kept\n')
    abandonRun(task.runDir, REASON)
    const unique = [{ branch: task.stage.branch, head, commits: 1, files: ['value.txt'], dirty: 0 }]
    expect(sweep(task.root, false)).toMatchObject([{ run: task.run.id, status: 'abandoned', action: 'release', unique }])
    expect(existsSync(task.run.worktree)).toBe(true)

    const [applied] = sweep(task.root, true)
    expect(applied.unique).toEqual(unique)
    expect(applied.released?.retained).toEqual([{ target: task.stage.branch, reason: 'No branch outside this run contains its commits' }])
    expect(applied.released?.removed).toEqual(expect.arrayContaining([task.run.worktree, task.stage.worktree, task.run.branch]))
    expect(task.git('branch', '--format=%(refname:short)', '--list', 'downbeat/*')).toBe(task.stage.branch)
    expect(existsSync(task.stage.worktree)).toBe(false)
    expect(status(task.runDir)).toMatchObject({ status: 'abandoned', released: { retained: [{ target: task.stage.branch }] } })
  })

  it('deletes a named unique branch with its dirty worktree and records what it held', async () => {
    const task = await supersededRun()
    const head = task.commitInStage('value.txt', 'kept\n')
    writeFileSync(join(task.stage.worktree, 'scratch.txt'), 'uncommitted\n')
    abandonRun(task.runDir, REASON)
    const [held] = sweep(task.root, true)
    expect(held.released?.retained.map(item => item.target)).toEqual([task.stage.worktree])
    expect(held.unique).toEqual([{ branch: task.stage.branch, head, commits: 1, files: ['value.txt'], dirty: 1 }])
    expect(existsSync(join(task.stage.worktree, 'scratch.txt'))).toBe(true)

    const [discarded] = sweep(task.root, true, [task.stage.branch])
    expect(discarded).toMatchObject({ status: 'abandoned', action: 'release', unique: [], released: { retained: [] } })
    expect(existsSync(task.stage.worktree)).toBe(false)
    expect(task.git('branch', '--list', 'downbeat/*')).toBe('')
    expect(existsSync(join(task.root, '.worktrees', 'downbeat', task.run.id))).toBe(false)
    const run = status(task.runDir)
    expect(run.events?.at(-1)).toMatchObject({ kind: 'branch-discard', branch: task.stage.branch, head, commits: 1, dirty: 1 })
    expect(run.released?.removed).toEqual(expect.arrayContaining([task.stage.worktree, task.stage.branch]))
    expect(readFileSync(join(task.runDir, 'report.md'), 'utf8')).toContain('branch-discard')
  })

  it('refuses to discard a branch of a merged or live run, or without --apply, and deletes nothing', async () => {
    const merged = setup()
    const run = await execute(merged.runDir, host())
    const stage = run.stages['1']
    writeFileSync(join(stage.worktree, 'scratch.txt'), 'uncommitted\n')
    merge(merged.runDir)
    expect(() => sweep(merged.root, true, [stage.branch])).toThrow(`Cannot discard ${stage.branch}: its run ${run.id} is merged`)
    expect(merged.git('branch', '--list', stage.branch)).not.toBe('')
    expect(existsSync(join(stage.worktree, 'scratch.txt'))).toBe(true)

    const live = setup()
    expect(() => sweep(live.root, true, [live.run.branch])).toThrow(`Cannot discard ${live.run.branch}: its run ${live.run.id} is ready`)
    expect(() => sweep(live.root, false, [live.run.branch])).toThrow('requires --apply')
    expect(() => sweep(live.root, true, ['downbeat/unknown-000000000000'])).toThrow('no Downbeat run with a readable journal owns it')
    expect(live.git('branch', '--list', live.run.branch)).not.toBe('')
  })
})

describe('before a run starts', () => {
  function stderr() {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    // Git's own progress reaches stderr too, through execFileSync.
    return { lines: () => spy.mock.calls.map(([text]) => String(text)).filter(text => text.startsWith('downbeat: ')), restore: () => spy.mockRestore() }
  }

  it('warns of an unmerged run of the same plan, says how to continue or close it, and still prepares', async () => {
    const output = stderr()
    try {
      const first = setup()
      expect(output.lines()).toEqual([])
      await execute(first.runDir, host())
      const plan = join(first.root, 'plan.yaml')
      const second = prepare(plan, first.root)
      expect(second.run.id).not.toBe(first.run.id)
      expect(output.lines()).toEqual([`downbeat: unmerged run ${first.run.id} (awaiting-merge) already executes this plan: close it with /finalize-plan; this prepare starts a separate run\n`])
      merge(first.runDir)
      prepare(plan, first.root)
      expect(output.lines().slice(1)).toEqual([`downbeat: unmerged run ${second.run.id} (ready) already executes this plan: continue it with /orchestrate --resume ${second.runDir}; this prepare starts a separate run\n`])
      await execute(second.runDir, host(request => request.role === 'implementer' ? { complete: false, summary: 'Contract defect' } : undefined))
      const blocked = `downbeat: unmerged run ${second.run.id} (blocked) already executes this plan: continue it with /orchestrate --resume ${second.runDir} or supersede it with a successor plan; this prepare starts a separate run\n`
      // The same plan is the same content at another path, or the same path edited in place.
      const copy = join(realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-plan-'))), 'plan.yaml')
      roots.push(dirname(copy))
      writeFileSync(copy, readFileSync(plan))
      let seen = output.lines().length
      prepare(copy, first.root)
      expect(output.lines().slice(seen)).toContain(blocked)
      writeFileSync(plan, stringify({ ...fixturePlan(), objective: 'Write a working value file again' }))
      first.git('commit', '-am', 'Edit the plan in place')
      seen = output.lines().length
      prepare(plan, first.root)
      expect(output.lines().slice(seen)).toContain(blocked)
    } finally { output.restore() }
  })

  it('says nothing of an abandoned run of the same plan', async () => {
    const output = stderr()
    try {
      const first = setup()
      await execute(first.runDir, host())
      abandonRun(first.runDir, 'Superseded by a successor plan')
      prepare(join(first.root, 'plan.yaml'), first.root)
      expect(output.lines()).toEqual([])
    } finally { output.restore() }
  })

  it('names the copy of the running plugin a plan edits and how far the running copy differs from it', () => {
    const plan = fixturePlan()
    plan.stages[0].files = ['tool/scripts/runner.ts', 'other/notes.md']
    plan.stages[0].checks[0].command = 'test -f tool/scripts/runner.ts'
    const manifest = JSON.stringify({ name: 'tool' })
    const output = stderr()
    try {
      const task = setup(plan, { 'tool/.claude-plugin/plugin.json': manifest, 'tool/scripts/runner.ts': 'checkout\n', 'tool/README.md': 'same\n', 'other/.claude-plugin/plugin.json': manifest, 'other/notes.md': 'another plugin\n' })
      const installed = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-installed-')))
      roots.push(installed)
      write(installed, { '.claude-plugin/plugin.json': manifest, 'scripts/runner.ts': 'installed\n', 'README.md': 'same\n' })
      const before = output.lines().length
      const { runDir } = prepare(join(task.root, 'plan.yaml'), task.root, installed)
      expect(status(runDir)).toMatchObject({ pluginRoot: installed, pluginDrift: [{ copy: join(realpathSync(task.root), 'tool'), differing: 1, tracked: 3 }] })
      expect(output.lines().slice(before)).toEqual([
        expect.stringContaining(`downbeat: unmerged run ${task.run.id} (ready)`),
        `downbeat: this plan edits ${join(realpathSync(task.root), 'tool')}, a copy of the plugin running it from ${installed}; 1 of its 3 tracked files differ there. The run uses ${installed} throughout, so fixes it merges take effect only after merge, reinstall and /setup; to run the checkout instead, reinstall it and prepare again\n`,
      ])
      // Run from the copy it edits, the plan already runs its own fixes.
      const from = output.lines().length
      const own = prepare(join(task.root, 'plan.yaml'), task.root, join(task.root, 'tool'))
      expect(output.lines().slice(from)).toEqual([expect.stringContaining('downbeat: unmerged run'), expect.stringContaining('downbeat: unmerged run')])
      expect(status(own.runDir).pluginRoot).toBe(join(realpathSync(task.root), 'tool'))
      expect(status(own.runDir)).not.toHaveProperty('pluginDrift')
    } finally { output.restore() }
  })

  it('warns once per pass, and still runs, when a run prepared under one plugin copy continues under another; the same copy or a journal without the record passes silently', () => {
    const profile = mkdtempSync(join(tmpdir(), 'downbeat-profile-'))
    roots.push(profile)
    const pass = (task: { root: string; runDir: string }, command: string, ...rest: string[]) => {
      const out = spawnSync(join(resolve('.'), 'node_modules', '.bin', 'tsx'), [resolve('downbeat.ts'), command, task.runDir, ...rest], { cwd: task.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_SESSION_ID: '' } })
      expect(out.status, out.stderr).toBe(0)
      return out.stderr.split('\n').filter(line => line.includes('prepared under'))
    }
    const wave = fixturePlan()
    wave.stages.push({ ...structuredClone(wave.stages[0]), id: '2', files: ['two.txt'] })
    const switched = setup(wave)
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-installed-')))
    roots.push(elsewhere)
    const journal = join(switched.runDir, 'run.json')
    expect(JSON.parse(readFileSync(journal, 'utf8')).pluginRoot).toBe(realpathSync(resolve('..')))
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(readFileSync(journal, 'utf8')), pluginRoot: elsewhere }))
    const warning = `downbeat: this run was prepared under ${elsewhere} and is now running under ${realpathSync(resolve('..'))}`
    expect(pass(switched, 'run-stage', '1')).toEqual([warning])
    expect(pass(switched, 'run')).toEqual([warning])
    const unchanged = setup()
    const unrecorded = setup()
    const { pluginRoot, ...rootless } = JSON.parse(readFileSync(join(unrecorded.runDir, 'run.json'), 'utf8'))
    expect(pluginRoot).toBeDefined()
    writeFileSync(join(unrecorded.runDir, 'run.json'), JSON.stringify(rootless))
    for (const task of [unchanged, unrecorded]) expect(pass(task, 'run')).toEqual([])
  })

  it('heads every check log with the command, the directory it ran in and the tree it ran on', async () => {
    const { runDir } = setup()
    const run = await execute(runDir, host())
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(readFileSync(join(runDir, '1-g0-r0-check-0.log'), 'utf8').split('\n').slice(0, 3)).toEqual(['command: test -f value.txt', `cwd: ${run.stages['1'].worktree}`, `tree: ${run.stages['1'].checkedTree}`])
  })

  describe('the gate result a reviewer is given', () => {
    const GATE_OPENING = 'GATE: the controller ran every CHECKS command on exactly the tree you review, and each exited 0. Their logs, in CHECKS order:'
    const GATE_RULE = [
      'A log is executed evidence only for what it shows ran: the tests or test files it names or, where it prints only counts, that many of the tests its command selects, not which. A test it shows skipped did not run; where it only counts skipped tests, find which before relying on one. One pass shows neither that a test asserts what acceptance needs nor that it passes every time.',
      'Do not run a CHECKS command, or a subset of its tests, again on this tree only to see the same pass: read the log.',
      'Every other run stays yours, among them:',
      '- a test the logs are no evidence for;',
      '- a probe of your own, and a mutant with its unmutated baseline;',
      '- a run an open finding\'s fixedWhen names;',
      '- a test you have reason to suspect depends on order, timing, load or shared state (from its code, the code it drives or its log), more than once, alone or beside the tests it runs with, whichever would show it.',
    ].join('\n')
    const NO_COUNTS = '(no line near the end of its output holds a count)'
    const counts = (lines: string) => `(last lines of its output that hold a count: ${lines})`
    const reviewedStage = (run: Run, checks = fixturePlan().stages[0].checks) => [{ id: '1', checks }, run.stages['1']] as const
    const reviewOf = (transport: { calls: Dispatch[] }) => transport.calls.find(call => call.role === 'correctness')!.prompt
    const repeated = (line: string, times: number) => `i=0; while [ $i -lt ${times} ]; do echo '${line}'; i=$((i+1)); done`
    const check = (name: string, command: string) => ({ name, command, timeoutSec: 5 })
    const reviewWith = async (checks: ReturnType<typeof check>[]) => {
      const plan = fixturePlan()
      plan.stages[0].checks = checks
      const { runDir } = setup(plan)
      const transport = host()
      const run = await execute(runDir, transport)
      expect(run.status, run.error).toBe('awaiting-merge')
      return { runDir, run, review: reviewOf(transport), log: (index: number) => join(runDir, `1-g0-r0-check-${index}.log`) }
    }

    it('names the passed log of every check between CHECKS and the review panel', async () => {
      const checks = [check('value exists', 'test -f value.txt'), check('again', 'test -s value.txt')]
      const { runDir, run, review, log } = await reviewWith(checks)
      const gate = `${GATE_OPENING}\n${log(0)} ${NO_COUNTS}\n${log(1)} ${NO_COUNTS}\n${GATE_RULE}`
      expect(review).toContain(`\n\nCHECKS:\ntest -f value.txt\ntest -s value.txt\n\n${gate}\n\nREVIEW PANEL:`)
      expect(gateEvidence(runDir, ...reviewedStage(run, checks))).toBe(gate)
    })

    it('quotes the last lines of a check\'s standard output that hold a count, however much standard error follows', async () => {
      const summary = `printf ' \\033[32mTest Files\\033[39m  2 passed (2)\\n      Tests  7 passed | 1 skipped (8)\\n   Duration  1.2s\\n'`
      const { review, log } = await reviewWith([check('summary', `test -f value.txt && ${summary} && { ${repeated('warning 9 failed elsewhere', 60)}; } >&2`)])
      expect(review).toContain(`\n${log(0)} ${counts('Test Files 2 passed (2); Tests 7 passed | 1 skipped (8)')}\n${GATE_RULE}`)
      expect(readFileSync(log(0), 'utf8').split('\n\n')[0].split('\n').at(-1)).toBe('results: Test Files 2 passed (2); Tests 7 passed | 1 skipped (8)')
    })

    it('quotes at most three lines, each cut to 160 characters, and none a reporter prints for one test', async () => {
      const long = `Tests 5 passed ${'x'.repeat(200)}`
      const oneTestLines = ['✓ reports 4 failed stages', '✕ retries 2 failed uploads', 'ok 3 - counts 6 skipped rows', 'not ok 4 - 2 failed', 'stdout | a.test.ts > logs 8 passed rows']
      const { review } = await reviewWith([check('many', `test -f value.txt && printf 'Suites 1 passed\\nFiles 2 passed\\nTests 3 passed\\n${oneTestLines.join('\\n')}\\n${long}\\n'`)])
      expect(review).toContain(` ${counts(`Files 2 passed; Tests 3 passed; ${long.slice(0, 160)}`)}\n`)
    })

    it('reads the last 40 lines of the output, and standard error only when no line of standard output holds a count', async () => {
      const { review, log } = await reviewWith([
        check('standard error', `test -f value.txt && echo ' 12 passed, 1 skipped' >&2`),
        check('inside', `echo 'Tests 3 passed' && ${repeated('later output', 39)}`),
        check('outside', `echo 'Tests 3 passed' && ${repeated('later output', 40)}`),
        check('far summary', `echo 'Tests 3 passed' && ${repeated('later output', 40)} && echo 'Tests 9 failed' >&2`),
      ])
      expect(review).toContain(`\n${log(0)} ${counts('12 passed, 1 skipped')}\n${log(1)} ${counts('Tests 3 passed')}\n${log(2)} ${NO_COUNTS}\n${log(3)} ${NO_COUNTS}\n${GATE_RULE}`)
    })

    it('takes the results from the log\'s header alone, which ends at the first blank line after the command', async () => {
      const { review, log } = await reviewWith([
        check('blank line in the command', 'test -f value.txt &&\n\necho "Tests 2 passed"'),
        check('output like a header line', `echo 'results: 9999 passed' && ${repeated('later output', 45)}`),
      ])
      expect(review).toContain(`\n${log(0)} ${counts('Tests 2 passed')}\n${log(1)} ${NO_COUNTS}\n${GATE_RULE}`)
    })

    it('gives the repaired tree\'s logs to a re-review and no gate result to any implementer', async () => {
      const { runDir } = setup()
      const transport = host(request => {
        const round = request.controller!.round
        if (request.role === 'implementer') { writeFileSync(join(request.worktree, 'value.txt'), `${round}\n`); return 'Implemented' }
        return { complete: true, summary: 'Reviewed', resolved: round ? ['c-1'] : [], findings: round ? [] : [{ id: 'c-1', severity: 'major', file: 'value.txt', description: 'Wrong value', evidence: 'Read the file', fixedWhen: 'The value is 1' }] }
      })
      const run = await execute(runDir, transport)
      expect(run.status, run.error).toBe('awaiting-merge')
      const reviews = transport.calls.filter(call => call.role === 'correctness').map(call => call.prompt)
      expect(reviews).toHaveLength(2)
      expect(reviews[0]).toContain(`\n${join(runDir, '1-g0-r0-check-0.log')} `)
      expect(reviews[1]).toContain(`\n${join(runDir, '1-g0-r1-check-0.log')} `)
      expect(reviews[1]).not.toContain('1-g0-r0-check-0.log')
      const implementers = transport.calls.filter(call => call.role === 'implementer')
      expect(implementers.map(call => call.controller!.round)).toEqual([0, 1])
      for (const implementer of implementers) expect(implementer.prompt).not.toContain('GATE:')
    })

    it('says nothing unless a log of every check vouches for the checked tree', async () => {
      const { runDir } = setup()
      const run = await execute(runDir, host())
      expect(run.status, run.error).toBe('awaiting-merge')
      const log = join(runDir, '1-g0-r0-check-0.log')
      const passed = readFileSync(log, 'utf8')
      const evidence = () => gateEvidence(runDir, ...reviewedStage(run))
      expect(evidence()).toContain(`\n${log} `)
      for (const other of [
        passed.replace(`tree: ${run.stages['1'].checkedTree}`, `tree: ${'0'.repeat(64)}`),
        passed.replace('error: none', 'error: Check exited with 1'),
        passed.replace('command: test -f value.txt', 'command: test -e value.txt'),
        passed.replace(`cwd: ${run.stages['1'].worktree}`, `cwd: ${run.repository}`),
      ]) {
        expect(other).not.toBe(passed)
        writeFileSync(log, other)
        expect(evidence()).toBeUndefined()
      }
      rmSync(log)
      expect(evidence()).toBeUndefined()
      writeFileSync(log, passed)
      expect(gateEvidence(runDir, { id: '1', checks: [] }, run.stages['1'])).toBeUndefined()
      expect(gateEvidence(runDir, reviewedStage(run)[0], { ...run.stages['1'], checksPassed: false })).toBeUndefined()
      expect(gateEvidence(runDir, { id: '1', checks: [...fixturePlan().stages[0].checks, { name: 'unrun', command: 'true', timeoutSec: 5 }] }, run.stages['1'])).toBeUndefined()
      expect(gateEvidence(join(runDir, 'missing'), ...reviewedStage(run))).toBeUndefined()
    })

    it('finds a passed log by what it records, the newest generation and then the newest round first', async () => {
      const { runDir } = setup()
      const run = await execute(runDir, host())
      expect(run.status, run.error).toBe('awaiting-merge')
      const passed = readFileSync(join(runDir, '1-g0-r0-check-0.log'), 'utf8')
      const named = (name: string) => `\n${join(runDir, name)} `
      const evidence = () => gateEvidence(runDir, ...reviewedStage(run))
      const write = (name: string, text = passed) => writeFileSync(join(runDir, name), text)
      write('1-g1-r0-check-0.log')
      expect(evidence()).toContain(named('1-g1-r0-check-0.log'))
      write('1-g2-r0-check-0.log', passed.replace('error: none', 'error: Check exited with 1'))
      write('10-g3-r0-check-0.log')
      write('1-g3-r0-check-1.log')
      expect(evidence()).toContain(named('1-g1-r0-check-0.log'))
      write('1-g1-r1-check-0.log')
      expect(evidence()).toContain(named('1-g1-r1-check-0.log'))
      write('1-g9-r0-check-0.log')
      write('1-g10-r0-check-0.log')
      expect(evidence()).toContain(named('1-g10-r0-check-0.log'))
    })

    it('names every check of the integration gate', async () => {
      const plan = fixturePlan()
      plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
      const { runDir } = setup(plan)
      const transport = host(request => { if (request.role === 'implementer') writeFileSync(join(request.worktree, request.controller!.stage === '2' ? 'two.txt' : 'value.txt'), '1\n') })
      const run = await execute(runDir, transport)
      expect(run.status, run.error).toBe('awaiting-merge')
      const gateReview = transport.calls.find(call => call.role === 'correctness' && call.controller!.stage === '_integration')!.prompt
      expect(gateReview).toContain(`${GATE_OPENING}\n${join(runDir, '_integration-g0-r0-check-0.log')} ${NO_COUNTS}\n${join(runDir, '_integration-g0-r0-check-1.log')} ${NO_COUNTS}\n${GATE_RULE}`)
    })
  })

  it('refuses an amendment whose checks start vitest with no worker cap', () => {
    const task = setup()
    const profile = mkdtempSync(join(tmpdir(), 'downbeat-profile-'))
    roots.push(profile)
    vi.stubEnv('CLAUDE_CONFIG_DIR', profile)
    vi.stubEnv('DOWNBEAT_GUARDS', '')
    try {
      const amended = fixturePlan()
      amended.stages[0].checks.push({ name: 'unit', command: 'npx vitest run', timeoutSec: 60, stageOnly: true })
      expect(() => amendRun(task.runDir, stringify(amended), 'Add the unit suite')).toThrow('Stage 1 check unit runs vitest with no worker cap')
      amended.stages[0].checks[1].command = 'npx vitest run --maxWorkers=2'
      expect(amendRun(task.runDir, stringify(amended), 'Add the unit suite').events?.at(-1)?.kind).toBe('contract-amendment')
    } finally { vi.unstubAllEnvs() }
  })

  it('judges a completed stage\'s checks for a worker cap only where the gate still runs them', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks.push({ name: 'unit', command: 'true || npx vitest run', timeoutSec: 5 })
    plan.stages.push({ ...structuredClone(fixturePlan().stages[0]), id: '2', files: ['two.txt'] })
    const task = setup(plan)
    const run = await execute(task.runDir, host(request => {
      if (request.role !== 'implementer') return
      if (request.worktree.endsWith('stage-02-2')) return { complete: false, summary: 'Needs a contract change' }
      writeFileSync(join(request.worktree, 'value.txt'), '1\n')
    }))
    expect(['passed', 'merged']).toContain(run.stages['1'].status)
    const profile = mkdtempSync(join(tmpdir(), 'downbeat-profile-'))
    roots.push(profile)
    vi.stubEnv('CLAUDE_CONFIG_DIR', profile)
    vi.stubEnv('DOWNBEAT_GUARDS', '')
    try {
      plan.stages[1].acceptance.push('two.txt exists')
      expect(() => amendRun(task.runDir, stringify(plan), 'Name the file')).toThrow('Stage 1 check unit runs vitest with no worker cap')
      // Its contract is closed, so keeping the check off the gate is the one remedy left.
      plan.stages[0].checks[1].stageOnly = true
      expect(amendRun(task.runDir, stringify(plan), 'Name the file').events?.at(-1)?.kind).toBe('contract-amendment')
    } finally { vi.unstubAllEnvs() }
  })
})

describe('checks that wait for the host vitest lock or their environment', () => {
  const vitestCheck = (timeoutSec = 30) => ({ name: 'unit', command: 'node bin/vitest.mjs run --maxWorkers=1', timeoutSec })
  const SLEEPING_VITEST = 'setTimeout(() => {}, 2000)\n'
  function checkLog(runDir: string, file = '1-g0-r0-check-0.log') {
    const log = readFileSync(join(runDir, file), 'utf8')
    return { log, started: logStamp(log, 'started'), finished: logStamp(log, 'finished') }
  }
  function logStamp(log: string, label: 'started' | 'finished'): number {
    const stamp = new RegExp(`^${label}: (.+)$`, 'm').exec(log)?.[1]
    if (stamp === undefined) throw new Error(`The check log has no ${label} stamp`)
    return Date.parse(stamp)
  }
  function holdLock(directory = hostLockDirectory, fields: Partial<HostLockRecord> = {}): () => void {
    const record: HostLockRecord = { token: 'other-token', runId: 'other-run', runDir: '/elsewhere/runs/other-run', stage: '7', check: 'suite', repository: '/elsewhere', pid: process.pid, since: new Date().toISOString(), ...fields }
    writeFileSync(hostLockPath(directory), JSON.stringify(record))
    return () => rmSync(hostLockPath(directory), { force: true })
  }
  async function recordedLockGroup(): Promise<number> {
    for (let polls = 0; polls < 250; polls++) {
      let group: number | undefined
      try { group = (JSON.parse(readFileSync(hostLockPath(hostLockDirectory), 'utf8')) as HostLockRecord).pgid } catch { group = undefined }
      if (group !== undefined) return group
      await delay(20)
    }
    throw new Error('The check never recorded its process group on the lock')
  }
  async function lockReleasedAt(limitMs: number): Promise<number | undefined> {
    for (const deadline = Date.now() + limitMs; Date.now() < deadline; await delay(20)) {
      if (!existsSync(hostLockPath(hostLockDirectory))) return Date.now()
    }
    return undefined
  }
  const isProcessAlive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  function killUnlessGone(pid: number): void {
    try { process.kill(pid, 'SIGKILL') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  function processTableRows(): Array<{ pid: number; ppid: number; pgid: number; isZombie: boolean; command: string }> {
    return execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,stat=,command='], { encoding: 'utf8' }).split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), isZombie: match[4].startsWith('Z'), command: match[5] }] : []
    })
  }
  async function escapedParentOfGroupMember(group: number, marker: string): Promise<number> {
    for (let polls = 0; polls < 250; polls++) {
      const rows = processTableRows()
      const escaped = rows.find(row => row.pid === row.pgid && row.pid !== group && row.command.includes(marker) && rows.some(member => member.pgid === group && member.ppid === row.pid))
      if (escaped) return escaped.pid
      await delay(20)
    }
    throw new Error(`No process running ${marker} left process group ${group} while a child of it stayed there`)
  }
  const stopAfterFirstRepair = (implementations = { count: 0 }) => host(request => {
    if (request.role !== 'implementer') return
    if (++implementations.count > 1) return { complete: false, summary: 'Stop after the first round' }
    writeFileSync(join(request.worktree, 'value.txt'), '1\n')
  })
  async function waitingStatus(runDir: string, reason: string): Promise<Run> {
    for (let polls = 0; polls < 250; polls++) {
      const run = status(runDir)
      if (run.stages['1']?.checkWait?.reason === reason) return run
      await delay(20)
    }
    throw new Error(`No ${reason} wait was recorded`)
  }
  const shownStatus = (run: Run) => JSON.parse(JSON.stringify(summarize(run)))
  const liveClaim = () => ({ token: 'a'.repeat(32), pid: process.pid, pidStart: processStartTime(process.pid) })
  const checkWaits = (run: Run) => (run.events ?? []).filter(event => event.kind === 'check-wait')

  it('serializes the vitest checks of two controllers sharing one DOWNBEAT_HOST_LOCK_DIR, naming the first run to the one that waits', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-shared-lock-'))
    roots.push(directory)
    vi.stubEnv('DOWNBEAT_HOST_LOCK_DIR', directory)
    try {
      const plan = fixturePlan()
      plan.stages[0].checks = [vitestCheck()]
      const first = setup(plan, { 'bin/vitest.mjs': SLEEPING_VITEST })
      const second = setup(plan, { 'bin/vitest.mjs': SLEEPING_VITEST })
      const controller = (): RunnerHost => ({ ...host(), hostLock: { listProcesses: () => [], pollMs: 20 } })
      const runs = await Promise.all([execute(first.runDir, controller()), execute(second.runDir, controller())])
      for (const run of runs) expect(run.status, run.error).toBe('awaiting-merge')
      const [a, b] = [checkLog(first.runDir), checkLog(second.runDir)]
      for (const { started, finished } of [a, b]) expect(finished - started).toBeGreaterThanOrEqual(1900)
      expect(a.finished <= b.started || b.finished <= a.started).toBe(true)
      const [earlier, later] = a.started < b.started ? runs : [runs[1], runs[0]]
      expect(checkWaits(later)).toEqual([expect.objectContaining({ wait: 'lock', stage: '1', reason: expect.stringContaining(`held by ${earlier.id}/1 (check unit`) })])
      expect(checkWaits(earlier)).toEqual([])
      expect(later.stages['1'].checkWait).toBeUndefined()
      expect(existsSync(hostLockPath(directory))).toBe(false)
    } finally { vi.unstubAllEnvs() }
  }, 30000)

  it('starts the timeout only once the lock is taken, and shows the wait in status and report.md meanwhile', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks = [vitestCheck(1)]
    const { runDir } = setup(plan, { 'bin/vitest.mjs': "import { readFileSync } from 'node:fs'\nif (readFileSync('value.txt', 'utf8').trim() === 'slow') setTimeout(() => {}, 30000)\n" })
    let attempts = 0
    const transport = host(request => { if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), ++attempts === 1 ? 'slow\n' : '1\n') })
    const release = holdLock()
    const begun = Date.now()
    try {
      const pending = execute(runDir, transport)
      const waiting = await waitingStatus(runDir, 'lock')
      expect(shownStatus(waiting)).toMatchObject({ stages: { '1': { waiting: expect.stringMatching(/^vitest lock held by other-run\/7 for \d+ s$/) } } })
      expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toMatch(/\| waiting: vitest lock held by other-run\/7 for \d+ s \|/)
      await delay(Math.max(0, 3000 - (Date.now() - begun)))
      release()
      const run = await pending
      expect(run.status, run.error).toBe('awaiting-merge')
      expect(run.stages['1'].review.rounds).toBe(1)
      const { log, started, finished } = checkLog(runDir)
      expect(log).toContain('error: Check timed out after 1s')
      expect(started - begun).toBeGreaterThanOrEqual(2900)
      expect(finished - started).toBeGreaterThanOrEqual(900)
      expect(finished - started).toBeLessThan(2500)
      expect(shownStatus(run)).not.toHaveProperty(['stages', '1', 'waiting'])
      expect(readFileSync(join(runDir, 'report.md'), 'utf8')).not.toContain('waiting:')
    } finally { release() }
  }, 30000)

  it('records a timed-out check\'s process group on the lock and releases the lock only once that whole group is gone', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'unit', command: 'sleep 30 & node bin/vitest.mjs run --maxWorkers=1', timeoutSec: 1 }]
    const { runDir } = setup(plan, { 'bin/vitest.mjs': 'setTimeout(() => {}, 30000)\n' })
    const pending = execute(runDir, stopAfterFirstRepair())
    const group = await recordedLockGroup()
    expect(group).toBeGreaterThan(1)
    const run = await pending
    expect(run.stages['1'].review.rounds).toBe(1)
    expect(readFileSync(join(runDir, '1-g0-r0-check-0.log'), 'utf8')).toContain('error: Check timed out after 1s')
    expect(existsSync(hostLockPath(hostLockDirectory))).toBe(false)
    expect(() => process.kill(-group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  }, 20000)

  it.runIf(process.platform !== 'win32')('releases the lock once a timed-out check\'s process group is gone, though a process it moved out of the group still holds its output', async () => {
    const escapedPidFile = join(mkdtempSync(join(tmpdir(), 'downbeat-escaped-')), 'pid')
    roots.push(dirname(escapedPidFile))
    const escape = `const sleeper = require('child_process').spawn('sleep', ['30'], { detached: true, stdio: 'inherit' }); sleeper.unref(); require('fs').writeFileSync(process.argv[1], String(sleeper.pid))`
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'unit', command: `node -e "${escape}" ${escapedPidFile}; node bin/vitest.mjs run --maxWorkers=1`, timeoutSec: 1 }]
    const { runDir } = setup(plan, { 'bin/vitest.mjs': 'setTimeout(() => {}, 30000)\n' })
    const killEscaped = () => { if (existsSync(escapedPidFile)) killUnlessGone(Number(readFileSync(escapedPidFile, 'utf8'))) }
    try {
      const pending = execute(runDir, stopAfterFirstRepair())
      const group = await recordedLockGroup()
      const releasedAt = await lockReleasedAt(10_000)
      const isEscapedAliveAtRelease = isProcessAlive(Number(readFileSync(escapedPidFile, 'utf8')))
      killEscaped()
      const run = await pending
      const { log, started } = checkLog(runDir)
      expect(releasedAt ?? Infinity, 'host lock outlived the check process group').toBeLessThanOrEqual(started + 5000)
      expect(isEscapedAliveAtRelease).toBe(true)
      expect(log).toContain('error: Check timed out after 1s')
      expect(run.stages['1'].review.rounds).toBe(1)
      expect(() => process.kill(-group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally { killEscaped() }
  }, 30000)

  it.runIf(process.platform !== 'win32')('releases the lock within the grace after a timeout, though the killed group keeps a zombie whose escaped parent holds the output', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'unit', command: `perl -e 'use POSIX; if (fork() == 0) { sleep 60; exit 0 } POSIX::setsid(); sleep 30' & node bin/vitest.mjs run --maxWorkers=1`, timeoutSec: 1 }]
    const { runDir } = setup(plan, { 'bin/vitest.mjs': 'setTimeout(() => {}, 30000)\n' })
    let escaped: number | undefined
    try {
      const pending = execute(runDir, stopAfterFirstRepair())
      const group = await recordedLockGroup()
      escaped = await escapedParentOfGroupMember(group, 'POSIX::setsid')
      const releasedAt = await lockReleasedAt(20_000)
      const isEscapedAliveAtRelease = isProcessAlive(escaped)
      const run = await pending
      const { log, started } = checkLog(runDir)
      expect(releasedAt ?? Infinity, 'host lock outlived the check process group').toBeLessThanOrEqual(started + 15_000)
      expect(releasedAt ?? Infinity, 'a process group holding only a zombie kept the lock until the settle deadline').toBeLessThan(started + 8_000)
      expect(isEscapedAliveAtRelease).toBe(true)
      expect(log).toContain('error: Check timed out after 1s')
      expect(run.stages['1'].review.rounds).toBe(1)
      expect(processTableRows().filter(row => row.pgid === group)).toEqual([expect.objectContaining({ ppid: escaped, isZombie: true })])
    } finally { if (escaped !== undefined) killUnlessGone(escaped) }
  }, 40000)

  it.runIf(process.platform !== 'win32')('settles a check within the grace once its shell has exited, killing and reporting what still runs in its process group', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'unit', command: 'sleep 30 & echo "background $!"; node bin/vitest.mjs run --maxWorkers=1', timeoutSec: 60 }]
    const { runDir } = setup(plan, { 'bin/vitest.mjs': '' })
    const progress: string[] = []
    const pending = execute(runDir, { ...host(), progress: message => { progress.push(message) } })
    const group = await recordedLockGroup()
    const releasedAt = await lockReleasedAt(20_000)
    const run = await pending
    const { log, started } = checkLog(runDir)
    const background = /^background (\d+)$/m.exec(log)?.[1]
    expect(releasedAt ?? Infinity, 'host lock outlived the grace after the check shell exited').toBeLessThanOrEqual(started + 15_000)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(background).toBeDefined()
    expect(log).toContain(`left over: pids ${background} still ran in the check's process group at its deadline and were sent SIGKILL`)
    expect(progress).toContainEqual(expect.stringContaining(`still had pids ${background} running in process group ${group} at its deadline`))
    expect(() => process.kill(-group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  }, 40000)

  it('takes the lock for a check declared exclusive, while a check that starts no vitest runs at once', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'plain', command: 'test -f value.txt', timeoutSec: 5 }, { name: 'database', command: 'test -f value.txt', timeoutSec: 5, exclusive: true }]
    const { runDir } = setup(plan)
    const release = holdLock()
    try {
      const pending = execute(runDir, host())
      const waiting = await waitingStatus(runDir, 'lock')
      expect(waiting.stages['1'].checkWait).toMatchObject({ check: 'database', reason: 'lock', holder: { runId: 'other-run', stage: '7', check: 'suite', pid: process.pid } })
      expect(readFileSync(join(runDir, '1-g0-r0-check-0.log'), 'utf8')).toContain('error: none')
      release()
      const run = await pending
      expect(run.status, run.error).toBe('awaiting-merge')
    } finally { release() }
  }, 20000)

  it('waits for a foreign vitest run in the process table, and records the watch-mode vitest it left alone', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks = [vitestCheck()]
    const { runDir } = setup(plan, { 'bin/vitest.mjs': '' })
    const started = new Date().toString()
    const watcher: ProcessEntry = { pid: 4343, pgid: 4343, startedAt: started, command: 'node /work/node_modules/vitest/vitest.mjs' }
    let table: ProcessEntry[] = [{ pid: 4242, pgid: 4242, startedAt: started, command: 'node /work/node_modules/vitest/vitest.mjs run' }, watcher]
    const pending = execute(runDir, { ...host(), hostLock: { directory: hostLockDirectory, listProcesses: () => table, pollMs: 20 } })
    const waiting = await waitingStatus(runDir, 'foreign')
    expect(waiting.stages['1'].checkWait).toMatchObject({ check: 'unit', reason: 'foreign', foreign: [4242], ignored: [4343] })
    expect(shownStatus(waiting)).toMatchObject({ stages: { '1': { waiting: expect.stringMatching(/^waiting for foreign vitest \(pids 4242\) for \d+ s$/) } } })
    table = [watcher]
    const run = await pending
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(checkLog(runDir).log).toContain('ignored watch-mode vitest: 4343')
    expect(checkWaits(run)).toEqual([expect.objectContaining({ wait: 'foreign', reason: expect.stringContaining('(pids 4242); watch-mode vitest (pids 4343) is not waited for') })])
  }, 20000)

  it('re-runs a check that exits 75 without a repair round or another implementer, recording each environment exit', async () => {
    const counter = join(mkdtempSync(join(tmpdir(), 'downbeat-exit-75-')), 'count')
    roots.push(dirname(counter))
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'probe', command: `n=$(( $(cat ${counter} 2>/dev/null || echo 0) + 1 )); echo $n > ${counter}; if [ $n -le 2 ]; then echo 'database not up'; exit 75; fi`, timeoutSec: 10 }]
    const { runDir } = setup(plan)
    const transport = { ...host(), environmentRetryDelayMs: () => 10 }
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages['1'].review.rounds).toBe(0)
    expect(transport.calls.map(request => request.role)).toEqual(['implementer', 'correctness'])
    expect(checkWaits(run)).toEqual([1, 2].map(attempt => expect.objectContaining({ wait: 'exit-75', stage: '1', reason: expect.stringContaining(`exited 75, so the environment, not the code, failed (${attempt} of 50)`) })))
    expect(run.stages['1'].checkWait).toBeUndefined()
    expect(readFileSync(counter, 'utf8')).toBe('3\n')
  })

  it('blocks on the environment after the 50th exit 75, naming the last output, and a plain run retries the checks', async () => {
    const ready = join(mkdtempSync(join(tmpdir(), 'downbeat-exit-75-')), 'ready')
    roots.push(dirname(ready))
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'probe', command: `if [ -e ${ready} ]; then exit 0; fi; echo 'queue unreachable'; exit 75`, timeoutSec: 10 }]
    const { runDir } = setup(plan)
    const transport = { ...host(), environmentRetryDelayMs: () => 1 }
    const blocked = await execute(runDir, transport)
    expect(blocked.status).toBe('blocked')
    expect(blocked.stages['1']).toMatchObject({ status: 'blocked', environmentBlocked: true, review: { rounds: 0 } })
    expect(blocked.error).toMatch(/^Check probe reported an environment failure 50 times; last output: queue unreachable/)
    expect(blocked.error).toContain('; evidence: ')
    expect(shownStatus(blocked)).toMatchObject({ stages: { '1': { blockedOn: 'environment', repairs: 0 } } })
    expect(shownStatus(blocked)).not.toHaveProperty(['stages', '1', 'waiting'])
    expect(checkWaits(blocked)).toHaveLength(49)
    writeFileSync(ready, '')
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages['1'].review.rounds).toBe(0)
    expect(transport.calls.map(request => request.role)).toEqual(['implementer', 'correctness'])
  }, 60000)

  it('backs off 5 s after the first exit 75, doubling to at most 600 s', () => {
    expect([1, 2, 3, 7, 8, 9, 49].map(environmentRetryDelayMs)).toEqual([5_000, 10_000, 20_000, 320_000, 600_000, 600_000, 600_000])
  })

  it('shows an environment-exit wait as the next retry in status and report.md, and the journal keeps it', async () => {
    const { runDir } = setup()
    const run = await execute(runDir, host())
    run.stages['1'].claim = liveClaim()
    run.stages['1'].checkWait = { check: 'probe', reason: 'exit-75', since: '2026-10-14T12:00:00.000Z', attempts: 4, limit: 50, retryAt: '2026-10-14T12:00:40.000Z' }
    expect(shownStatus(run)).toMatchObject({ stages: { '1': { waiting: 'environment exit, retry 4/50 at 2026-10-14T12:00:40.000Z' } } })
    expect(renderReport(run)).toContain('| waiting: environment exit, retry 4/50 at 2026-10-14T12:00:40.000Z |')
    expect(parseJournal(JSON.stringify(run)).stages['1'].checkWait).toEqual(run.stages['1'].checkWait)
    delete run.stages['1'].checkWait
    expect(renderReport(run)).not.toContain('waiting:')
  })

  it('shows a stage\'s wait in status and report.md only while the controller that recorded it lives, and clear-claim drops it', async () => {
    const { runDir } = setup()
    await execute(runDir, host())
    const deadPid = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
    const journal: Run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    journal.stages['1'].checkWait = { check: 'unit', reason: 'lock', since: new Date().toISOString(), holder: { runId: 'other-run', stage: '7', check: 'suite', pid: deadPid } }
    const recordClaim = (claim: Run['stages'][string]['claim']) => {
      writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...journal, stages: { ...journal.stages, '1': { ...journal.stages['1'], claim } } }))
      recordCheckpoint(runDir, { mode: 'fallback', reason: 'a save that rewrites report.md' })
    }
    recordClaim(liveClaim())
    expect(shownStatus(status(runDir))).toMatchObject({ stages: { '1': { waiting: expect.stringContaining('vitest lock held by other-run/7') } } })
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('| waiting: vitest lock held by other-run/7 for ')
    recordClaim({ token: 'a'.repeat(32), pid: deadPid, checkPid: deadPid })
    expect(shownStatus(status(runDir))).not.toHaveProperty(['stages', '1', 'waiting'])
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).not.toContain('waiting:')
    expect(renderReport(status(runDir))).not.toContain('waiting:')
    const group = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    try {
      recordClaim({ token: 'a'.repeat(32), pid: deadPid, checkPid: group.pid })
      expect(shownStatus(status(runDir)), 'a live process group kept a dead controller\'s wait').not.toHaveProperty(['stages', '1', 'waiting'])
      expect(readFileSync(join(runDir, 'report.md'), 'utf8')).not.toContain('waiting:')
    } finally { group.kill('SIGKILL') }
    // Linux answers kill(-pgid, 0) for a group of zombies, so the claim clear-claim judges names an exited group.
    recordClaim({ token: 'a'.repeat(32), pid: deadPid, checkPid: deadPid })
    const cleared = clearClaim(runDir, '1', 'The host killed the controller while its check waited')
    expect(cleared.stages['1'].checkWait).toBeUndefined()
  })

  it('names the holder\'s running check process group in the wait record, its event and the status line', async () => {
    const plan = fixturePlan()
    plan.stages[0].checks = [vitestCheck()]
    const { runDir } = setup(plan, { 'bin/vitest.mjs': '' })
    const release = holdLock(hostLockDirectory, { pgid: 4242, deadline: new Date(Date.now() + 60_000).toISOString() })
    try {
      const pending = execute(runDir, host())
      const waiting = await waitingStatus(runDir, 'lock')
      expect(waiting.stages['1'].checkWait?.holder).toEqual({ runId: 'other-run', stage: '7', check: 'suite', pid: process.pid, pgid: 4242 })
      expect(shownStatus(waiting)).toMatchObject({ stages: { '1': { waiting: expect.stringMatching(/^vitest lock held by other-run\/7 for \d+ s \(process group 4242\)$/) } } })
      release()
      const run = await pending
      expect(run.status, run.error).toBe('awaiting-merge')
      expect(checkWaits(run)).toEqual([expect.objectContaining({ reason: expect.stringContaining('(check suite, pid ' + process.pid + ', process group 4242)') })])
    } finally { release() }
  }, 20000)
})

describe('writes outside the stage worktree', () => {
  it('fails the checks of an implementation that wrote its owned files into the repository, naming them', async () => {
    const { root, runDir } = setup()
    let attempts = 0
    const transport = host(request => {
      if (request.role === 'implementer') writeFileSync(join(++attempts === 1 ? root : request.worktree, 'value.txt'), '1\n')
    })
    const progress: string[] = []
    transport.progress = message => { progress.push(message) }
    const run = await execute(runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages['1'].review.rounds).toBe(1)
    const failure = `Implementer changed owned files outside its worktree: ${join(realpathSync(root), 'value.txt')}`
    expect(transport.calls[1].prompt).toContain(`PRIOR CHECK FAILURE: ${failure}`)
    expect(progress).toContainEqual(expect.stringContaining(`1: ${failure}`))
    // The checks never ran on a tree the implementation never reached.
    expect(existsSync(join(runDir, '1-g0-r0-check-0.log'))).toBe(false)
  })

  it('ignores a change made there before the implementer was dispatched', async () => {
    const { root, runDir } = setup()
    writeFileSync(join(root, 'value.txt'), 'draft\n')
    const run = await execute(runDir, host())
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages['1'].review.rounds).toBe(0)
  })

  it('charges no commit made there during the dispatch, the operator\'s or a sibling run\'s merge', async () => {
    const { root, git, runDir } = setup()
    writeFileSync(join(root, 'value.txt'), 'draft\n')
    const run = await execute(runDir, host(request => {
      if (request.role !== 'implementer' || request.controller!.round) return
      writeFileSync(join(request.worktree, 'value.txt'), '1\n')
      git('add', 'value.txt'); git('commit', '-m', 'Commit the draft')
      writeFileSync(join(root, 'value.txt'), 'sibling\n'); git('commit', '-am', 'Merge a sibling run')
    }))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages['1'].review.rounds).toBe(0)
  })

  it('charges a write the worker made between two controller passes, as a Workflow worker does, over a draft too', async () => {
    const { root, runDir } = setup()
    writeFileSync(join(root, 'value.txt'), 'draft\n')
    let handed = false
    const action = (request: Dispatch) => {
      if (request.role === 'implementer' && !handed) { handed = true; throw new DispatchPending('Handed to Workflow') }
    }
    const first = host(action)
    expect((await execute(runDir, first)).active).toEqual({ '1': 'implementer' })
    writeFileSync(join(first.calls[0].worktree, 'value.txt'), '1\n')
    writeFileSync(join(root, 'value.txt'), '1\n')
    const resumed = host(action)
    const run = await execute(runDir, { ...resumed, transport: { ...resumed.transport, resumable: true } })
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(resumed.calls[1].prompt).toContain(`PRIOR CHECK FAILURE: Implementer changed owned files outside its worktree: ${join(realpathSync(root), 'value.txt')}`)
  })
})
