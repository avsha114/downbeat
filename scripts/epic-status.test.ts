import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { epicStatus } from './epic-status.js'
import { fixturePlan } from './fixtures.js'
import type { Plan } from './plan.js'
import { abandonRun, execute, merge, prepare, type RunnerHost } from './runner.js'

const FINALIZE_EPIC_MD = join(__dirname, '..', 'commands', 'finalize-epic.md')
const EPIC = 'docs/dev/feat'
const PLAN_1 = `${EPIC}/plans/2026-09-30-plan-1-values.yaml`
const PLAN_2 = `${EPIC}/plans/2026-09-30-plan-2-totals.yaml`

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function plan(name: string, file: string): Plan {
  const value = fixturePlan()
  value.name = name
  value.stages[0].files = [file]
  value.stages[0].brief = `Create ${file} containing the numeral 1 and a newline.`
  value.stages[0].checks = [{ name: `${file} exists`, command: `test -f ${file}`, timeoutSec: 5 }]
  return value
}

function repository(plans: Record<string, Plan>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-epic-')))
  roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\n')
  for (const [path, value] of Object.entries(plans)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), stringify(value))
  }
  git('add', '.'); git('commit', '-m', 'epic plans')
  return { root, git }
}

function host(findings: (role: string) => object[] = () => [], suggestions = ['Share the value writer']): RunnerHost {
  return { provision() {}, progress() {}, transport: { async dispatch(request) {
    for (const file of request.role === 'implementer' ? request.files ?? [] : []) writeFileSync(join(request.worktree, file), '1\n')
    const result = request.role === 'implementer' ? { complete: true, summary: 'Implemented', suggestions } : { complete: true, findings: findings(request.role), resolved: [], summary: 'Verified' }
    return { result, session: `session-${request.role}`, costUsd: 0.1, usage: {}, durationMs: 1 }
  } } }
}

const journal = (runDir: string) => JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))

describe('epic status', () => {
  it('reports each plan\'s runs, whether a merge landed, and the evidence an epic gate reads', async () => {
    const values = plan('values', 'value.txt')
    values.coreReviewer.effort = 'xhigh'
    values.stages[0].implementer.effort = 'xhigh'
    values.stages[0].risks = ['security']
    values.stages[0].reviewers = [{ role: 'security', model: 'opus', effort: 'xhigh', reason: 'The value file is read by the importer', mcp: [] }]
    values.stages[0].checks.push({ name: 'value is non-empty', command: 'test -s value.txt', timeoutSec: 5, stageOnly: true })
    const { root } = repository({ [PLAN_1]: values, [PLAN_2]: plan('totals', 'total.txt'), 'docs/dev/other/plans/2026-09-30-other.yaml': plan('other', 'other.txt') })
    const first = prepare(join(root, PLAN_1), root)
    const note = (id: string, description: string) => ({ id, severity: 'minor', file: 'value.txt', description, evidence: 'value.txt:1', fixedWhen: 'The format is documented' })
    await execute(first.runDir, host(role => role === 'security' ? [note('s1', 'y'.repeat(400))] : [note('n1', 'Trailing newline is implicit'), note('n2', 'Encoding is implicit')]))
    const merged = merge(first.runDir)
    const second = prepare(join(root, PLAN_2), root)
    prepare(join(root, 'docs/dev/other/plans/2026-09-30-other.yaml'), root)

    const status = epicStatus(join(root, EPIC), root)
    expect(status.plans.map(entry => [entry.path, entry.name])).toEqual([[join(root, PLAN_1), 'values'], [join(root, PLAN_2), 'totals']])
    expect(status.plans[0].runs).toEqual([{
      runDir: first.runDir, id: merged.id, status: 'merged', parentBranch: 'main', parentHead: merged.parentHead, integratedHead: merged.integratedHead, landed: true,
      reviewers: ['correctness', 'security'], checks: [{ name: 'value.txt exists', command: 'test -f value.txt', timeoutSec: 5 }],
      notes: { correctness: 2, security: 1 }, securityNotes: [{ stage: '1', file: 'value.txt', description: `${'y'.repeat(300)}…` }],
      suggestions: [{ stage: '1', suggestion: 'Share the value writer' }],
    }])
    expect(status.plans[1].runs).toEqual([{ runDir: second.runDir, id: second.run.id, status: 'ready', parentBranch: 'main', parentHead: second.run.parentHead, landed: false, reviewers: [] }])
    expect(status.unmatchedRuns).toEqual([])
  })

  it('does not count a merge as landed once its parent branch no longer reaches it, and says when Git cannot tell', async () => {
    const { root, git } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir } = prepare(join(root, PLAN_1), root)
    await execute(runDir, host())
    const merged = merge(runDir)
    git('reset', '--hard', merged.parentHead)
    const [reset] = epicStatus(join(root, EPIC), root).plans[0].runs
    expect(reset).toMatchObject({ status: 'merged', integratedHead: merged.integratedHead, landed: false })
    expect(reset.landedError).toBeUndefined()
    git('checkout', '-b', 'next'); git('branch', '-D', 'main')
    expect(epicStatus(join(root, EPIC), root).plans[0].runs[0]).toMatchObject({ landed: false, landedError: expect.stringContaining('refs/heads/main') })
  })

  it('never counts an abandoned run as landed, even when its reviewed revision reached the parent branch', async () => {
    const { root, git } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir, run } = prepare(join(root, PLAN_1), root)
    const finished = await execute(runDir, host())
    git('merge', '--no-ff', '--no-edit', run.branch)
    expect(epicStatus(join(root, EPIC), root).plans[0].runs[0]).toMatchObject({ status: 'awaiting-merge', integratedHead: finished.integratedHead, landed: true })
    abandonRun(runDir, 'Merged by hand and superseded')
    const [abandoned] = epicStatus(join(root, EPIC), root).plans[0].runs
    expect(abandoned).toMatchObject({ status: 'abandoned', integratedHead: finished.integratedHead, landed: false, events: { abandon: 1 } })
    expect(abandoned.landedError).toBeUndefined()
  })

  it('finds a journal in another checkout and matches its plan by name and contract when the paths differ', () => {
    const { root, git } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const epicCheckout = join(root, '.worktrees', 'epic')
    git('worktree', 'add', '-b', 'epic', epicCheckout)
    const { runDir, run } = prepare(join(epicCheckout, PLAN_1), epicCheckout)
    expect(runDir.startsWith(`${root}/.downbeat/runs/`)).toBe(true)
    expect(epicStatus(join(root, EPIC), root).plans[0].runs).toMatchObject([{ runDir, id: run.id, parentBranch: 'epic' }])

    writeFileSync(join(root, PLAN_1), stringify({ ...plan('values', 'value.txt'), objective: 'Write a documented value file' }))
    const status = epicStatus(join(root, EPIC), root)
    expect(status.plans[0].runs).toEqual([])
    expect(status.unmatchedRuns).toEqual([{ runDir, id: run.id, status: 'ready', planPath: join(epicCheckout, PLAN_1), reason: `${join(root, PLAN_1)} has this run's plan name but none of its contract revisions` }])

    writeFileSync(join(root, PLAN_1), stringify(plan('renamed', 'value.txt')))
    expect(epicStatus(join(root, EPIC), root).unmatchedRuns.map(entry => entry.reason)).toEqual(['Plan YAML matches no plan of this epic by path, or by name and contract'])
    rmSync(join(epicCheckout, PLAN_1))
    expect(epicStatus(join(root, EPIC), root).unmatchedRuns.map(entry => entry.reason)).toEqual(['Plan YAML no longer exists'])
  })

  it('lists a merged run as landed after the linked worktree it was prepared from is removed', async () => {
    const { root, git } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const epicCheckout = join(root, '.worktrees', 'epic')
    git('worktree', 'add', '-b', 'epic', epicCheckout)
    const { runDir, run } = prepare(join(epicCheckout, PLAN_1), epicCheckout)
    await execute(runDir, host())
    merge(runDir)
    git('worktree', 'remove', epicCheckout)

    const { runs } = epicStatus(join(root, EPIC), root).plans[0]
    expect(runs).toMatchObject([{ runDir, id: run.id, status: 'merged', parentBranch: 'epic', landed: true }])
    expect(runDir.startsWith(`${root}/.downbeat/runs/`)).toBe(true)
  })

  it.skipIf(process.getuid?.() === 0)('fails naming a storage directory it cannot list instead of dropping its runs', async () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir } = prepare(join(root, PLAN_1), root)
    await execute(runDir, host())
    merge(runDir)
    const storage = join(root, '.downbeat', 'runs')
    chmodSync(storage, 0o000)
    try {
      expect(() => epicStatus(join(root, EPIC), root), 'epic-status dropped the runs of a storage directory it could not list').toThrow(`Cannot list run directories in ${storage}: `)
    } finally { chmodSync(storage, 0o755) }
    expect(epicStatus(join(root, EPIC), root).plans[0].runs).toMatchObject([{ runDir, status: 'merged', landed: true }])
  })

  it.skipIf(process.getuid?.() === 0)('fails naming a run.json it cannot read, and still skips one that is not JSON', async () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir } = prepare(join(root, PLAN_1), root)
    await execute(runDir, host())
    merge(runDir)
    const notJson = join(root, '.downbeat', 'runs', 'not-json-0123456789ab')
    mkdirSync(notJson)
    writeFileSync(join(notJson, 'run.json'), 'not json\n')
    const journalPath = join(runDir, 'run.json')
    chmodSync(journalPath, 0o000)
    try {
      expect(() => epicStatus(join(root, EPIC), root), 'epic-status dropped a run whose run.json it could not read').toThrow(`Cannot read ${journalPath}: `)
    } finally { chmodSync(journalPath, 0o644) }
    const status = epicStatus(join(root, EPIC), root)
    expect(status.plans[0].runs).toMatchObject([{ runDir, status: 'merged', landed: true }])
    expect(status.unmatchedRuns).toEqual([])
  })

  it('flags a run whose plan YAML changed in place after it was prepared', () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir } = prepare(join(root, PLAN_1), root)
    writeFileSync(join(root, PLAN_1), stringify({ ...plan('values', 'value.txt'), objective: 'Write a documented value file' }))
    expect(epicStatus(join(root, EPIC), root).plans[0].runs).toMatchObject([{ runDir, planChanged: true }])
  })

  it('carries served-model and served-effort warnings, recovery history and retained worktrees from a merged journal', async () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir } = prepare(join(root, PLAN_1), root)
    const run = await execute(runDir, host())
    const stage = Object.values(run.stages)[0]
    writeFileSync(join(stage.worktree, 'scratch.txt'), 'uncommitted\n')
    merge(runDir)
    const saved = journal(runDir)
    const review = saved.receipts.find((receipt: { role: string }) => receipt.role === 'correctness')
    Object.assign(review, { model: 'opus', effort: 'high', served: { models: ['claude-sonnet-5'], efforts: ['low'], source: 'transcript' } })
    const at = '2026-09-30T10:00:00.000Z'
    saved.events = [{ kind: 'reconcile', stage: '1', cause: 'worker-stopped', reason: 'Worker stopped', at }, { kind: 'claim-released', stage: '1', reason: 'Controller killed', at }, { kind: 'reconcile', stage: '1', cause: 'never-started', reason: 'Never started', at }]
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(saved))

    const [entry] = epicStatus(join(root, EPIC), root).plans[0].runs
    expect(entry.servedModelWarnings).toEqual(['1 / correctness: requested opus but claude-sonnet-5 served it'])
    expect(entry.servedEffortWarnings).toEqual(['1 / correctness / 0: requested high effort but ran at low'])
    expect(entry.events).toEqual({ reconcile: 2, 'claim-released': 1 })
    expect(entry.retained?.map(item => item.target)).toEqual([stage.worktree])
  })

  it('leaves out served-effort warnings when Claude Code only lowered a requested xhigh effort to high', async () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir } = prepare(join(root, PLAN_1), root)
    await execute(runDir, host())
    merge(runDir)
    const saved = journal(runDir)
    const implementation = saved.receipts.find((receipt: { role: string }) => receipt.role === 'implementer')
    Object.assign(implementation, { effort: 'xhigh', served: { models: ['claude-opus-4-6'], efforts: ['high'], source: 'transcript' } })
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(saved))

    const [entry] = epicStatus(join(root, EPIC), root).plans[0].runs
    expect(entry.status).toBe('merged')
    expect(entry).not.toHaveProperty('servedEffortWarnings')
  })

  it('does not count parent checkpoints as recovery events', () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir } = prepare(join(root, PLAN_1), root)
    const saved = journal(runDir)
    const at = '2026-10-02T03:00:00.000Z'
    const checkpoint = { kind: 'checkpoint', mode: 'fallback', reason: 'no checkpoint mod heartbeat', at }
    saved.events = [checkpoint, { kind: 'claim-released', stage: '1', reason: 'Controller killed', at }, { ...checkpoint, mode: 'resumed' }]
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(saved))
    expect(epicStatus(join(root, EPIC), root).plans[0].runs[0].events).toEqual({ 'claim-released': 1 })
    saved.events = [checkpoint]
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(saved))
    expect(epicStatus(join(root, EPIC), root).plans[0].runs[0]).not.toHaveProperty('events')
  })

  it('gives implementer suggestions in brief, capped, and only for merged runs', async () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt'), [PLAN_2]: plan('totals', 'total.txt') })
    const suggestions = ['z'.repeat(400), ...Array.from({ length: 11 }, (_, n) => `Suggestion ${n}`)]
    const first = prepare(join(root, PLAN_1), root)
    await execute(first.runDir, host(undefined, suggestions))
    merge(first.runDir)
    const second = prepare(join(root, PLAN_2), root)
    await execute(second.runDir, host(undefined, suggestions))

    const [merged, awaiting] = epicStatus(join(root, EPIC), root).plans.map(entry => entry.runs[0])
    expect(merged.suggestions).toEqual([`${'z'.repeat(300)}…`, ...suggestions.slice(1, 10)].map(suggestion => ({ stage: '1', suggestion })))
    expect(merged.suggestionsOmitted).toBe(2)
    expect(awaiting.status).toBe('awaiting-merge')
    expect(awaiting).not.toHaveProperty('suggestions')
    expect(awaiting).not.toHaveProperty('suggestionsOmitted')
  })

  it('reports an invalid journal of the epic, ignores a journal that is not in the current format, and changes nothing', async () => {
    const { root, git } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const valid = prepare(join(root, PLAN_1), root)
    const invalid = prepare(join(root, PLAN_1), root)
    writeFileSync(join(invalid.runDir, 'run.json'), JSON.stringify({ ...journal(invalid.runDir), unknownField: true }))
    const otherFormat = join(root, '.downbeat', 'runs', 'values-other-format')
    mkdirSync(otherFormat, { recursive: true })
    writeFileSync(join(otherFormat, 'run.json'), JSON.stringify({ id: 'values-other-format', status: 'running', planPath: join(root, PLAN_1) }))
    const snapshot = () => ({
      git: [git('worktree', 'list', '--porcelain'), git('branch', '--list'), git('status', '--porcelain', '--ignored')],
      files: Object.fromEntries([valid.runDir, invalid.runDir, otherFormat].flatMap(dir => readdirSync(dir).map(name => [join(dir, name), readFileSync(join(dir, name), 'utf8')]))),
    })
    const before = snapshot()

    const status = epicStatus(join(root, EPIC), root)
    expect(status.plans[0].runs).toMatchObject([{ runDir: valid.runDir, id: valid.run.id }])
    expect(status.unmatchedRuns).toMatchObject([{ runDir: invalid.runDir, id: invalid.run.id, status: 'ready', planPath: join(root, PLAN_1), reason: expect.stringContaining('Invalid run journal') }])
    expect(snapshot()).toEqual(before)
  })

  it('gives the finalize-epic smoke each distinct gate check of the merged runs once, with its run\'s base', async () => {
    const shared = { name: 'repository exists', command: 'test -e .git', timeoutSec: 7 }
    const values = plan('values', 'value.txt')
    const totals = plan('totals', 'total.txt')
    for (const entry of [values, totals]) entry.stages[0].checks.push(shared)
    const { root } = repository({ [PLAN_1]: values, [PLAN_2]: totals })
    const runs = []
    for (const path of [PLAN_1, PLAN_2]) {
      const { runDir } = prepare(join(root, path), root)
      await execute(runDir, host())
      runs.push(merge(runDir))
    }
    prepare(join(root, PLAN_2), root)
    const gate = mkdtempSync(join(tmpdir(), 'downbeat-epic-gate-'))
    roots.push(gate)
    writeFileSync(join(gate, 'status.json'), JSON.stringify(epicStatus(join(root, EPIC), root)))
    const fence = /```bash\n([\s\S]*?)```/.exec(readFileSync(FINALIZE_EPIC_MD, 'utf8'))![1].replaceAll('<gate-dir>', gate)

    const result = spawnSync('bash', ['-c', fence], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.stdout.trim().split('\n')).toEqual([
      `1 5 ${join(root, PLAN_1)} "value.txt exists"`, `2 7 ${join(root, PLAN_1)} "repository exists"`, `3 5 ${join(root, PLAN_2)} "total.txt exists"`,
    ])
    expect(readdirSync(gate).sort()).toEqual(['check-1.sh', 'check-2.sh', 'check-3.sh', 'status.json'])
    expect(readFileSync(join(gate, 'check-2.sh'), 'utf8')).toBe(`export DOWNBEAT_STAGE_BASE=${runs[0].parentHead}\ntest -e .git\n`)
    expect(readFileSync(join(gate, 'check-3.sh'), 'utf8')).toBe(`export DOWNBEAT_STAGE_BASE=${runs[1].parentHead}\ntest -f total.txt\n`)
  })

  it('gives a gate check above 600 s its reason beside its timeout, so the smoke knows to run it in the background', async () => {
    const values = plan('values', 'value.txt')
    values.stages[0].checks.push({ name: 'slow suite', command: 'test -s value.txt', timeoutSec: 900, timeoutReason: 'The browser suite runs about 12 minutes' })
    const { root } = repository({ [PLAN_1]: values })
    const { runDir } = prepare(join(root, PLAN_1), root)
    await execute(runDir, host())
    merge(runDir)
    expect(epicStatus(join(root, EPIC), root).plans[0].runs[0].checks).toEqual([
      { name: 'value.txt exists', command: 'test -f value.txt', timeoutSec: 5 },
      { name: 'slow suite', command: 'test -s value.txt', timeoutSec: 900, timeoutReason: 'The browser suite runs about 12 minutes' },
    ])
  })

  it('prints the status through `downbeat.ts epic-status` run from a subdirectory with a relative epic path', () => {
    const { root } = repository({ [PLAN_1]: plan('values', 'value.txt') })
    const { runDir, run } = prepare(join(root, PLAN_1), root)
    const cli = spawnSync(join(__dirname, 'node_modules', '.bin', 'tsx'), [join(__dirname, 'downbeat.ts'), 'epic-status', 'dev/feat'], { cwd: join(root, 'docs'), encoding: 'utf8' })
    expect(cli.status, cli.stderr).toBe(0)
    expect(JSON.parse(cli.stdout)).toEqual({
      epicDir: join(root, EPIC), unmatchedRuns: [],
      plans: [{ path: join(root, PLAN_1), name: 'values', runs: [{ runDir, id: run.id, status: 'ready', parentBranch: 'main', parentHead: run.parentHead, landed: false, reviewers: [] }] }],
    })
  })

  it('lists no plans for an epic that has none yet', () => {
    const { root } = repository({ [`${EPIC}/specs/2026-09-30-feat-design.md`]: plan('unused', 'unused.txt') })
    expect(epicStatus(join(root, EPIC), root)).toEqual({ epicDir: join(root, EPIC), plans: [], unmatchedRuns: [] })
  })
})
