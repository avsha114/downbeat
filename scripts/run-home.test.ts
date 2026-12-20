import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { parseJournal } from './journal.js'
import { scanRunDirectories, type RunDirectoryScan } from './lib/checkouts.js'
import { abandonRun, execute, merge, prepare, siblingRuns, status, summarize, sweep, type Run, type RunnerHost, type SweepEntry } from './runner.js'

vi.mock('./lib/checkouts.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./lib/checkouts.js')>()
  return { ...actual, scanRunDirectories: vi.fn(actual.scanRunDirectories) }
})

const PLAN_FILE = 'plan.yaml'
const JOURNAL_FILE = 'run.json'
const LOCK_FILE = 'runner.lock'
const FINISHED_RUN_COUNT = 50
const MINIMUM_JOURNAL_BYTES = 300 * 1024
const LISTING_LIMIT_MS = 5000

const roots: string[] = []
const { scanRunDirectories: listRunDirectories } = await vi.importActual<typeof import('./lib/checkouts.js')>('./lib/checkouts.js')

beforeEach(() => {
  const home = temporaryDirectory('downbeat-run-home-profile-')
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporaryDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(directory)
  return directory
}

function initializedRepository(prefix: string) {
  const root = temporaryDirectory(prefix)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\n')
  writeFileSync(join(root, PLAN_FILE), stringify(fixturePlan()))
  git('add', '.'); git('commit', '-m', 'plan')
  return { root, git }
}

/** A main checkout with the plan committed, and a linked worktree `epic` added after it. */
function repository() {
  const { root, git } = initializedRepository('downbeat-run-home-')
  const epic = join(root, '.worktrees', 'epic')
  git('worktree', 'add', '-b', 'epic', epic)
  return { root, git, epic }
}

function host(): RunnerHost {
  return { provision() {}, progress() {}, transport: { async dispatch(request) {
    for (const file of request.role === 'implementer' ? request.files ?? [] : []) writeFileSync(join(request.worktree, file), '1\n')
    const result = request.role === 'implementer' ? { complete: true, summary: 'Implemented' } : { complete: true, findings: [], resolved: [], summary: 'Verified' }
    return { result, session: `session-${request.role}`, costUsd: 0.1, usage: {}, durationMs: 1 }
  } } }
}

function readJournal(runDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir, JOURNAL_FILE), 'utf8'))
}

function writeJournal(runDir: string, journal: object): void {
  writeFileSync(join(runDir, JOURNAL_FILE), JSON.stringify(journal, null, 2))
}

/** Moves a run prepared from `epic` into that checkout and drops its run home, so its journal places it there. */
function atHomeInLinkedWorktree(epic: string, runDir: string, id: string): string {
  const linkedRunDir = join(epic, '.downbeat', 'runs', id)
  mkdirSync(dirname(linkedRunDir), { recursive: true })
  renameSync(runDir, linkedRunDir)
  const { runHome: _runHome, ...journal } = readJournal(linkedRunDir)
  writeJournal(linkedRunDir, journal)
  return linkedRunDir
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function capturedStderr(): string[] {
  const lines: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { lines.push(String(chunk)); return true })
  return lines
}

/** A merged journal under a new id, its receipts repeated until it holds at least `bytes`. */
function largeFinishedJournal(merged: Run, id: string, bytes: number): Run {
  const journal: Run = { ...structuredClone(merged), id, branch: `downbeat/${id}` }
  while (JSON.stringify(journal, null, 2).length < bytes) journal.receipts.push(...structuredClone(merged.receipts))
  return journal
}

function timed<T>(action: () => T): { result: T; elapsedMs: number } {
  const started = performance.now()
  const result = action()
  return { result, elapsedMs: performance.now() - started }
}

describe('run home', () => {
  it('keeps the records of a plan prepared from a linked worktree in the main checkout', () => {
    const { root, epic } = repository()
    const { runDir, run } = prepare(join(epic, PLAN_FILE), epic)
    expect(runDir).toBe(join(root, '.downbeat', 'runs', run.id))
    expect(existsSync(join(epic, '.downbeat'))).toBe(false)
    expect(readJournal(runDir)).toMatchObject({ runHome: root, repository: epic, worktreeHome: root })
    expect(status(runDir).status).toBe('ready')
  })

  it('writes no run home for a plan prepared from the main checkout', () => {
    const { root } = repository()
    const { runDir, run } = prepare(join(root, PLAN_FILE), root)
    expect(runDir).toBe(join(root, '.downbeat', 'runs', run.id))
    expect(Object.hasOwn(readJournal(runDir), 'runHome')).toBe(false)
  })

  it('reads a merged run after the linked worktree it was prepared from is removed', async () => {
    const { root, git, epic } = repository()
    const { runDir } = prepare(join(epic, PLAN_FILE), epic)
    await execute(runDir, host())
    merge(runDir)
    git('worktree', 'remove', epic)
    expect(existsSync(epic)).toBe(false)
    const run = status(runDir)
    expect(run.status).toBe('merged')
    expect(summarize(run)).toMatchObject({ report: join(root, '.downbeat', 'runs', run.id, 'report.md'), status: 'merged' })
  })

  it('refuses an unfinished run whose repository is gone, naming how to recreate it', () => {
    const { root, git, epic } = repository()
    const { runDir } = prepare(join(epic, PLAN_FILE), epic)
    git('worktree', 'remove', epic)
    expect(() => status(runDir)).toThrow(new Error(`Run repository ${epic} no longer exists; only a merged or abandoned run can be read without it: recreate that checkout with \`git -C ${root} worktree add ${epic} epic\`, then resume the run.`))
    git('worktree', 'add', epic, 'epic')
    expect(status(runDir).status).toBe('ready')
  })

  it('refuses a run home that is not the main checkout of its repository', async () => {
    const { git, epic } = repository()
    const { root: other } = initializedRepository('downbeat-run-home-other-')
    const { runDir, run } = prepare(join(epic, PLAN_FILE), epic)
    await execute(runDir, host())
    merge(runDir)
    expect(status(runDir).status).toBe('merged')
    const foreignRunDir = join(other, '.downbeat', 'runs', run.id)
    mkdirSync(dirname(foreignRunDir), { recursive: true })
    renameSync(runDir, foreignRunDir)
    writeJournal(foreignRunDir, { ...readJournal(foreignRunDir), runHome: other })
    expect(() => status(foreignRunDir)).toThrow(new Error('Run home does not match its repository'))
    git('worktree', 'remove', epic)
    expect(() => status(foreignRunDir)).toThrow(new Error('Run home does not match its repository'))
  })

  it('refuses a run directory that is not where its journal places it, naming that place, and reads it again once it is back', () => {
    const { root, epic } = repository()
    const { runDir } = prepare(join(root, PLAN_FILE), root)
    const moved = join(epic, '.downbeat', 'runs', 'moved-by-hand')
    mkdirSync(dirname(moved), { recursive: true })
    renameSync(runDir, moved)
    expect(() => status(moved)).toThrow(new Error(`Run directory does not match its journal identity: its journal places it at ${runDir}`))
    renameSync(moved, runDir)
    expect(status(runDir).status).toBe('ready')
  })

  it('reads a finished run whose worktree is gone without a release record', async () => {
    const { root, git } = repository()
    const abandoned = prepare(join(root, PLAN_FILE), root)
    const executed = await execute(abandoned.runDir, host())
    abandonRun(abandoned.runDir, 'Superseded by a successor plan')
    for (const worktree of [...Object.values(executed.stages).map(stage => stage.worktree), executed.worktree]) git('worktree', 'remove', '--force', worktree)
    const read = status(abandoned.runDir)
    expect(read.status).toBe('abandoned')
    expect(read.released).toBeUndefined()

    const ready = prepare(join(root, PLAN_FILE), root)
    git('worktree', 'remove', '--force', ready.run.worktree)
    expect(() => status(ready.runDir)).toThrow(/ENOENT/)
  })

  it('rejects a run home that is not a string', () => {
    const { root } = repository()
    const { runDir } = prepare(join(root, PLAN_FILE), root)
    const journal = readJournal(runDir)
    expect(parseJournal(JSON.stringify({ ...journal, runHome: root })).runHome).toBe(root)
    expect(() => parseJournal(JSON.stringify({ ...journal, runHome: 5 }))).toThrow('Invalid run journal')
  })

  it('tells prepare about an unmerged run of the plan whose directory is in another checkout', () => {
    const { root, epic } = repository()
    const first = prepare(join(epic, PLAN_FILE), epic)
    const linkedRunDir = atHomeInLinkedWorktree(epic, first.runDir, first.run.id)
    expect(status(linkedRunDir).status).toBe('ready')
    const stderr = capturedStderr()
    prepare(join(root, PLAN_FILE), root)
    expect(stderr).toContain(`downbeat: unmerged run ${first.run.id} (ready) already executes this plan: continue it with /orchestrate --resume ${epic}/.downbeat/runs/${first.run.id}; this prepare starts a separate run\n`)
  })

  it('warns prepare once about an unmerged run copied into the main checkout, naming the copy at home', () => {
    const { root, epic } = repository()
    const first = prepare(join(epic, PLAN_FILE), epic)
    const linkedRunDir = atHomeInLinkedWorktree(epic, first.runDir, first.run.id)
    cpSync(linkedRunDir, join(root, '.downbeat', 'runs', first.run.id), { recursive: true })
    const stderr = capturedStderr()

    prepare(join(root, PLAN_FILE), root)

    const warnings = stderr.filter(line => line.includes(`unmerged run ${first.run.id}`))
    expect(warnings, 'the warning must name the at-home copy once').toEqual([`downbeat: unmerged run ${first.run.id} (ready) already executes this plan: continue it with /orchestrate --resume ${epic}/.downbeat/runs/${first.run.id}; this prepare starts a separate run\n`])
  })

  it('names a sibling awaiting merge whose directory is in another checkout, once', async () => {
    const { root, epic } = repository()
    capturedStderr()
    const first = prepare(join(root, PLAN_FILE), root)
    const awaiting = await execute(first.runDir, host())
    expect(awaiting.status).toBe('awaiting-merge')
    const second = prepare(join(epic, PLAN_FILE), epic)
    writeFileSync(join(second.run.worktree, 'value.txt'), '2\n')
    gitIn(second.run.worktree, 'add', 'value.txt')
    gitIn(second.run.worktree, 'commit', '-m', 'value')
    const linkedRunDir = atHomeInLinkedWorktree(epic, second.runDir, second.run.id)
    writeJournal(linkedRunDir, { ...readJournal(linkedRunDir), status: 'awaiting-merge', parentBranch: 'main' })
    const expected = [{ runId: second.run.id, plan: join(epic, PLAN_FILE), branch: second.run.branch, overlappingFiles: ['value.txt'] }]
    expect(siblingRuns(status(first.runDir))).toEqual(expected)

    const handCopy = join(root, '.downbeat', 'runs', second.run.id)
    cpSync(linkedRunDir, handCopy, { recursive: true })
    expect(scanRunDirectories(root).runs.filter(entry => entry.journal.id === second.run.id).map(entry => [entry.runDir, entry.isAtHome])).toEqual([[handCopy, false], [linkedRunDir, true]])
    expect(siblingRuns(status(first.runDir))).toEqual(expected)

    rmSync(linkedRunDir, { recursive: true, force: true })
    expect(siblingRuns(status(first.runDir))).toEqual(expected)
  })

  it('keeps a plan worktree that an unfinished run was prepared from when its own run merges', async () => {
    const { root, git } = repository()
    const outer = prepare(join(root, PLAN_FILE), root)
    expect((await execute(outer.runDir, host())).status).toBe('awaiting-merge')
    const inner = prepare(join(outer.run.worktree, PLAN_FILE), outer.run.worktree)
    expect(inner.runDir).toBe(join(root, '.downbeat', 'runs', inner.run.id))

    const merged = merge(outer.runDir)

    expect(merged.released?.retained).toContainEqual({ target: outer.run.worktree, reason: `Is the repository of unfinished run ${inner.run.id}` })
    expect(merged.released?.removed).not.toContain(outer.run.worktree)
    expect(existsSync(outer.run.worktree)).toBe(true)
    expect(git('branch', '--list', outer.run.branch)).not.toBe('')
    expect(status(inner.runDir).status).toBe('ready')
  })

  it('keeps a plan worktree that an unfinished run was prepared from when sweep releases its own run', () => {
    const { root, git } = repository()
    const outer = prepare(join(root, PLAN_FILE), root)
    abandonRun(outer.runDir, 'Superseded by a successor plan')
    const inner = prepare(join(outer.run.worktree, PLAN_FILE), outer.run.worktree)

    const entry = sweep(root, true).find(candidate => candidate.run === outer.run.id)

    expect(entry?.released?.retained).toContainEqual({ target: outer.run.worktree, reason: `Is the repository of unfinished run ${inner.run.id}` })
    expect(existsSync(outer.run.worktree)).toBe(true)
    expect(git('branch', '--list', outer.run.branch)).not.toBe('')
    expect(status(inner.runDir).status).toBe('ready')

    abandonRun(inner.runDir, 'Superseded by a successor plan')
    const released = sweep(root, true).find(candidate => candidate.run === outer.run.id)
    expect(released?.released?.removed).toContain(outer.run.worktree)
    expect(existsSync(outer.run.worktree)).toBe(false)
  })

  it('keeps a plan worktree that a run with an unparseable journal was prepared from when sweep releases its own run', () => {
    const { root, git } = repository()
    const outer = prepare(join(root, PLAN_FILE), root)
    abandonRun(outer.runDir, 'Superseded by a successor plan')
    const inner = prepare(join(outer.run.worktree, PLAN_FILE), outer.run.worktree)
    writeJournal(inner.runDir, { ...readJournal(inner.runDir), version: 3, fromNewerRelease: true })
    expect(() => parseJournal(readFileSync(join(inner.runDir, JOURNAL_FILE), 'utf8'))).toThrow()

    const entry = sweep(root, true).find(candidate => candidate.run === outer.run.id)

    expect(entry?.released?.retained).toContainEqual({ target: outer.run.worktree, reason: `Is the repository of run directory ${inner.runDir}, whose journal cannot be parsed and does not say its run finished` })
    expect(entry?.released?.removed).not.toContain(outer.run.worktree)
    expect(existsSync(outer.run.worktree)).toBe(true)
    expect(git('branch', '--list', outer.run.branch)).not.toBe('')
  })

  it('releases a plan worktree whose only dependent run has an unparseable journal that says it finished', () => {
    const { root } = repository()
    const outer = prepare(join(root, PLAN_FILE), root)
    abandonRun(outer.runDir, 'Superseded by a successor plan')
    const inner = prepare(join(outer.run.worktree, PLAN_FILE), outer.run.worktree)
    abandonRun(inner.runDir, 'Superseded by a successor plan')
    writeJournal(inner.runDir, { ...readJournal(inner.runDir), version: 3, fromNewerRelease: true })

    const entry = sweep(root, true).find(candidate => candidate.run === outer.run.id)

    expect(entry?.released?.removed).toContain(outer.run.worktree)
    expect(existsSync(outer.run.worktree)).toBe(false)
  })

  it('does not release the worktrees of an in-flight run whose directory was renamed by hand', () => {
    const { root } = repository()
    const { runDir, run } = prepare(join(root, PLAN_FILE), root)
    renameSync(runDir, join(root, '.downbeat', 'runs', 'renamed-by-hand'))
    const entry = sweep(root, true).find(candidate => candidate.run === run.id)
    expect(entry).toMatchObject({ action: 'skip', status: 'ready' })
    expect(existsSync(run.worktree)).toBe(true)
  })

  it.skipIf(process.getuid?.() === 0)('does not release the worktrees of an in-flight run whose run directory cannot be searched', () => {
    const { root, git } = repository()
    const { runDir, run } = prepare(join(root, PLAN_FILE), root)
    chmodSync(runDir, 0o000)
    let entry: SweepEntry | undefined
    try {
      entry = sweep(root, true).find(candidate => candidate.run === run.id)
    } finally { chmodSync(runDir, 0o755) }
    expect(entry, 'sweep released an in-flight run whose run directory cannot be read').toMatchObject({ status: 'unreadable', action: 'skip' })
    expect(entry?.reason).toContain(join(runDir, JOURNAL_FILE))
    expect(existsSync(run.worktree), 'sweep released an in-flight run whose run directory cannot be read').toBe(true)
    expect(git('branch', '--list', run.branch)).not.toBe('')
  })

  it.skipIf(process.getuid?.() === 0).each(['runs', ''])('releases nothing while a storage directory of run directories cannot be listed (.downbeat/%s at mode 000)', locked => {
    const { root } = repository()
    const { run } = prepare(join(root, PLAN_FILE), root)
    const storage = join(root, '.downbeat', 'runs')
    const unsearchable = join(root, '.downbeat', locked)
    chmodSync(unsearchable, 0o000)
    try {
      expect(() => sweep(root, true), 'sweep took the runs of a storage directory it could not list for gone').toThrow(`Cannot list run directories in ${storage}`)
    } finally { chmodSync(unsearchable, 0o755) }
    expect(existsSync(run.worktree)).toBe(true)
  })

  it(`lists and compares ${FINISHED_RUN_COUNT} finished runs in the main checkout within 5 seconds`, async () => {
    const { root } = repository()
    const template = prepare(join(root, PLAN_FILE), root)
    await execute(template.runDir, host())
    const merged = merge(template.runDir)
    for (let index = 0; index < FINISHED_RUN_COUNT; index++) {
      const id = `finished-${String(index).padStart(2, '0')}-0123456789ab`
      const runDir = join(root, '.downbeat', 'runs', id)
      mkdirSync(runDir)
      writeJournal(runDir, largeFinishedJournal(merged, id, MINIMUM_JOURNAL_BYTES))
    }
    const pending = prepare(join(root, PLAN_FILE), root)
    const awaiting = await execute(pending.runDir, host())
    expect(awaiting.status).toBe('awaiting-merge')

    const listing = timed(() => scanRunDirectories(root))
    const comparison = timed(() => siblingRuns(awaiting))
    const large = listing.result.runs.filter(entry => entry.journal.id.startsWith('finished-'))
    expect(large).toHaveLength(FINISHED_RUN_COUNT)
    expect(large.every(entry => entry.isAtHome && readFileSync(join(entry.runDir, JOURNAL_FILE)).length >= MINIMUM_JOURNAL_BYTES)).toBe(true)
    expect(listing.result.unparseable).toEqual([])
    expect(comparison.result).toEqual([])
    expect(listing.elapsedMs).toBeLessThan(LISTING_LIMIT_MS)
    expect(comparison.elapsedMs).toBeLessThan(LISTING_LIMIT_MS)
  })
})

describe('sweep beside another writer of one run', () => {
  /** Runs `between` once the next listing of run directories, which is sweep's, is read and before it returns. */
  function betweenSweepListingAndLock(between: () => void): void {
    vi.mocked(scanRunDirectories).mockImplementationOnce((repository: string): RunDirectoryScan => {
      const listing = listRunDirectories(repository)
      between()
      return listing
    })
  }

  function sweepEntryOf(entries: SweepEntry[], id: string): SweepEntry {
    const matching = entries.filter(entry => entry.run === id)
    expect(matching).toHaveLength(1)
    return matching[0]
  }

  /** A run prepared from the main checkout and abandoned, which sweep releases. */
  function abandonedRun(root: string) {
    const prepared = prepare(join(root, PLAN_FILE), root)
    abandonRun(prepared.runDir, 'Superseded by a successor plan')
    return prepared
  }

  it('keeps what another sweep recorded after it listed the run and before it took the run lock', () => {
    const { root } = repository()
    const { runDir, run } = abandonedRun(root)
    betweenSweepListingAndLock(() => { sweep(root, true, [run.branch]) })

    const entry = sweepEntryOf(sweep(root, true), run.id)

    const saved = parseJournal(readFileSync(join(runDir, JOURNAL_FILE), 'utf8'))
    expect(saved.events?.map(event => event.kind), 'sweep saved the journal it listed, losing the discard recorded under the run lock').toContain('branch-discard')
    expect(entry).toMatchObject({ status: 'abandoned', action: 'release' })
    expect(entry.released?.removed).toContain(run.worktree)
    expect(saved.released?.removed).toEqual(expect.arrayContaining([run.worktree, run.branch]))
    expect(existsSync(run.worktree)).toBe(false)
    expect(status(runDir).status).toBe('abandoned')
  })

  it('skips a run whose directory was moved away after sweep listed it, with the lock error, and keeps its worktree', () => {
    const { root } = repository()
    const { runDir, run } = abandonedRun(root)
    const movedAway = join(temporaryDirectory('downbeat-run-home-moved-'), run.id)
    betweenSweepListingAndLock(() => renameSync(runDir, movedAway))

    const entry = sweepEntryOf(sweep(root, true), run.id)

    expect(entry).toMatchObject({ status: 'abandoned', action: 'skip' })
    expect(entry.reason).toContain('ENOENT')
    expect(entry.reason).toContain(join(runDir, LOCK_FILE))
    expect(existsSync(runDir)).toBe(false)
    expect(existsSync(run.worktree)).toBe(true)
  })

  it('keeps the worktrees of a run whose journal appeared in the main checkout after sweep listed its run directories', () => {
    const { root } = repository()
    const { runDir, run } = prepare(join(root, PLAN_FILE), root)
    const aside = join(temporaryDirectory('downbeat-run-home-aside-'), run.id)
    renameSync(runDir, aside)
    betweenSweepListingAndLock(() => renameSync(aside, runDir))

    const entry = sweepEntryOf(sweep(root, true), run.id)

    expect(entry).toEqual({ run: run.id, status: 'orphaned', action: 'skip', worktrees: [run.worktree], reason: `Run directory ${runDir} holds a journal for this run that the listing did not include; sweep again` })
    expect(existsSync(run.worktree)).toBe(true)
    expect(gitIn(root, 'branch', '--list', run.branch)).not.toBe('')
    expect(sweepEntryOf(sweep(root, true), run.id)).toMatchObject({ status: 'ready', action: 'skip' })
    expect(status(runDir).status).toBe('ready')
  })

  it('skips a run directory whose journal names another run once sweep holds its lock', () => {
    const { root } = repository()
    const { runDir, run } = abandonedRun(root)
    const replacement = { ...readJournal(runDir), id: 'replacement-run' }
    betweenSweepListingAndLock(() => writeJournal(runDir, replacement))

    const entry = sweepEntryOf(sweep(root, true), run.id)

    expect(entry).toMatchObject({ action: 'skip', reason: `Run directory ${runDir} now holds run replacement-run` })
    expect(readJournal(runDir)).toEqual(replacement)
    expect(existsSync(run.worktree)).toBe(true)
  })

  it('skips a run whose journal is gone once sweep holds its lock', () => {
    const { root } = repository()
    const { runDir, run } = abandonedRun(root)
    betweenSweepListingAndLock(() => rmSync(join(runDir, JOURNAL_FILE)))

    const entry = sweepEntryOf(sweep(root, true), run.id)

    expect(entry.action).toBe('skip')
    expect(entry.reason).toContain(`Run journal ${join(runDir, JOURNAL_FILE)} cannot be read again under the run lock`)
    expect(existsSync(join(runDir, JOURNAL_FILE))).toBe(false)
    expect(existsSync(run.worktree)).toBe(true)
  })
})
