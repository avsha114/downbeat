import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { distinctRuns, mainCheckout, registeredWorktrees, scanRunDirectories } from './checkouts.js'

const CONFIG_FILE = 'orchestrate-plan.config.json'
const PROJECT_LAYER = join('.claude', CONFIG_FILE)

const DIRECTORIES: string[] = []

afterAll(() => {
  for (const directory of DIRECTORIES) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  DIRECTORIES.push(directory)
  return directory
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
}

function writeLayer(checkout: string, layer: object | string): void {
  mkdirSync(join(checkout, '.claude'), { recursive: true })
  writeFileSync(join(checkout, PROJECT_LAYER), typeof layer === 'string' ? layer : JSON.stringify(layer))
}

/** A main checkout with one commit: a project layer. */
function mainRepository(): string {
  const main = temporaryDirectory('checkouts-main-')
  git(main, 'init', '-q', '-b', 'main')
  git(main, 'config', 'user.email', 'checkouts@example.test')
  git(main, 'config', 'user.name', 'Checkouts Test')
  git(main, 'config', 'commit.gpgsign', 'false')
  writeLayer(main, { gapHunt: false })
  git(main, 'add', '-A')
  git(main, 'commit', '-q', '-m', 'project layer')
  return main
}

function linkedWorktree(main: string): string {
  const worktree = join(temporaryDirectory('checkouts-worktree-'), 'feature')
  git(main, 'worktree', 'add', '-q', '-b', `feature-${DIRECTORIES.length}`, worktree)
  return worktree
}

describe('mainCheckout', () => {
  it('names the main checkout from a linked worktree', () => {
    const main = mainRepository()
    expect(mainCheckout(linkedWorktree(main))).toBe(realpathSync(main))
  })

  it('names a main checkout as itself', () => {
    const main = mainRepository()
    expect(realpathSync(mainCheckout(main))).toBe(realpathSync(main))
  })

  it('returns a bare repository itself, which has no checkout', () => {
    const bare = temporaryDirectory('checkouts-bare-')
    git(bare, 'init', '-q', '--bare')
    expect(mainCheckout(bare)).toBe(bare)
  })

  it('throws for a directory Git cannot read', () => {
    expect(() => mainCheckout(temporaryDirectory('checkouts-plain-'))).toThrow()
  })
})

const COMMIT = '0'.repeat(40)

function runJournal(id: string): object {
  return {
    version: 2, storage: 'runs', id, repository: '/fixture', planPath: '/fixture/plan.yaml', planHash: 'a'.repeat(64), parentBranch: 'main', parentHead: COMMIT,
    branch: `downbeat/${id}`, worktree: '/fixture/worktree', status: 'running', stages: {}, receipts: [], active: {},
  }
}

function writeRunDirectory(checkout: string, name: string, journal: object | string): string {
  const runDir = join(checkout, '.downbeat', 'runs', name)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, 'run.json'), typeof journal === 'string' ? journal : JSON.stringify(journal))
  return realpathSync(runDir)
}

describe('registeredWorktrees', () => {
  it('lists the main checkout first, then each linked worktree with its branch', () => {
    const main = mainRepository()
    const worktree = linkedWorktree(main)
    const listed = registeredWorktrees(main)
    expect(listed.map(entry => realpathSync(entry.worktree))).toEqual([realpathSync(main), realpathSync(worktree)])
    expect(listed[0].branch).toBe('main')
    expect(listed[1].branch).toMatch(/^feature-/)
  })

  it('lists a detached worktree without a branch and keeps a worktree whose directory is gone', () => {
    const main = mainRepository()
    const detached = join(temporaryDirectory('checkouts-detached-'), 'detached')
    git(main, 'worktree', 'add', '-q', '--detach', detached)
    const gone = linkedWorktree(main)
    rmSync(gone, { recursive: true, force: true })
    const listed = registeredWorktrees(linkedWorktree(main))
    expect(listed.find(entry => entry.worktree.endsWith('/detached'))).toEqual({ worktree: expect.stringMatching(/\/detached$/) })
    expect(listed.some(entry => basename(dirname(entry.worktree)) === basename(dirname(gone)))).toBe(true)
  })
})

describe('scanRunDirectories', () => {
  it('finds parseable run directories in the main checkout and every worktree, once per real path', () => {
    const main = mainRepository()
    const worktree = linkedWorktree(main)
    const mainRun = writeRunDirectory(main, 'main-run-0123456789ab', runJournal('main-run-0123456789ab'))
    const worktreeRun = writeRunDirectory(worktree, 'worktree-run-0123456789ab', runJournal('worktree-run-0123456789ab'))
    symlinkSync(mainRun, join(worktree, '.downbeat', 'runs', 'linked-to-main-run'))
    mkdirSync(join(main, '.downbeat', 'runs', 'not-a-run'), { recursive: true })

    const scan = scanRunDirectories(worktree)
    expect(scan.runs.map(run => [run.runDir, run.journal.id])).toEqual([
      [mainRun, 'main-run-0123456789ab'],
      [worktreeRun, 'worktree-run-0123456789ab'],
    ])
    expect(scan.runs.map(run => run.isAtHome)).toEqual([false, false])
    expect(scan.unparseable).toEqual([])
    expect(scan.missingWorktrees).toEqual([])
  })

  it('marks a run directory that is not where its journal places it', () => {
    const main = mainRepository()
    const worktree = linkedWorktree(main)
    const id = 'linked-run-0123456789ab'
    const journal = { ...runJournal(id), repository: realpathSync(worktree) }
    const atHomeInWorktree = writeRunDirectory(worktree, id, journal)
    expect(scanRunDirectories(main).runs.map(run => [run.runDir, run.isAtHome])).toEqual([[atHomeInWorktree, true]])

    rmSync(atHomeInWorktree, { recursive: true, force: true })
    const inMain = writeRunDirectory(main, id, journal)
    expect(scanRunDirectories(main).runs.map(run => [run.runDir, run.isAtHome])).toEqual([[inMain, false]])

    writeRunDirectory(main, id, { ...journal, runHome: realpathSync(main) })
    expect(scanRunDirectories(main).runs.map(run => [run.runDir, run.isAtHome])).toEqual([[inMain, true]])
  })

  it('keeps what an unparseable run.json recorded', () => {
    const main = mainRepository()
    writeRunDirectory(main, 'other-version', '{"version":3,"id":"x","status":"running","planPath":"/p"}')
    writeRunDirectory(main, 'truncated', '{"version": 2')
    const [otherVersion, truncated] = scanRunDirectories(main).unparseable
    expect(otherVersion.recorded).toEqual({ version: 3, id: 'x', status: 'running', planPath: '/p' })
    expect(truncated).not.toHaveProperty('recorded')
    expect(otherVersion, 'a run.json that does not parse was marked as unreadable').not.toHaveProperty('unreadable')
    expect(truncated, 'a run.json that does not parse was marked as unreadable').not.toHaveProperty('unreadable')
  })

  it.skipIf(process.getuid?.() === 0)('reports a run directory that cannot be searched, and skips entries with no run.json', () => {
    const main = mainRepository()
    const unsearchable = writeRunDirectory(main, 'unsearchable-run-0123456789ab', runJournal('unsearchable-run-0123456789ab'))
    mkdirSync(join(main, '.downbeat', 'runs', 'scratch'))
    writeFileSync(join(main, '.downbeat', 'runs', 'stray-file'), 'notes\n')
    chmodSync(unsearchable, 0o000)
    try {
      const scan = scanRunDirectories(main)
      expect(scan.runs).toEqual([])
      expect(scan.unparseable.map(entry => entry.runDir)).toEqual([unsearchable])
      expect(scan.unparseable[0].error).toMatch(/EACCES/)
      expect(scan.unparseable[0].unreadable).toBe(true)
    } finally { chmodSync(unsearchable, 0o755) }
  })

  it.skipIf(process.getuid?.() === 0)('reports the storage directory behind a .downbeat that cannot be searched', () => {
    const main = mainRepository()
    writeRunDirectory(main, 'hidden-run-0123456789ab', runJournal('hidden-run-0123456789ab'))
    const downbeat = join(main, '.downbeat')
    const listed = join(realpathSync(main), '.downbeat')
    chmodSync(downbeat, 0o000)
    try {
      const scan = scanRunDirectories(main)
      expect(scan.runs).toEqual([])
      expect(scan.unparseable.map(entry => [entry.runDir, entry.unreadable]), 'a .downbeat that cannot be searched hid its runs').toEqual([[join(listed, 'runs'), true]])
    } finally { chmodSync(downbeat, 0o755) }
  })

  it('keeps one entry per run id, the copy at home first', () => {
    const main = mainRepository()
    const worktree = linkedWorktree(main)
    const id = 'copied-run-0123456789ab'
    const journal = { ...runJournal(id), repository: realpathSync(worktree) }
    const copy = writeRunDirectory(main, 'hand-copy', journal)
    const other = writeRunDirectory(main, 'other-run-0123456789ab', runJournal('other-run-0123456789ab'))
    const atHome = writeRunDirectory(worktree, id, journal)
    const listed = scanRunDirectories(main).runs
    expect(listed.map(run => run.runDir)).toEqual([copy, other, atHome])
    expect(distinctRuns(listed).map(run => run.runDir)).toEqual([other, atHome])

    const elsewhere = { ...journal, repository: '/elsewhere' }
    writeRunDirectory(main, 'hand-copy', elsewhere)
    writeRunDirectory(worktree, id, elsewhere)
    expect(distinctRuns(scanRunDirectories(main).runs).map(run => run.runDir)).toEqual([copy, other])
  })

  it('reports a run directory whose run.json does not parse as a journal with the error, and goes on', () => {
    const main = mainRepository()
    const broken = writeRunDirectory(main, 'broken', '{"version": 2')
    const invalid = writeRunDirectory(main, 'invalid', { version: 1 })
    const valid = writeRunDirectory(main, 'valid-run-0123456789ab', runJournal('valid-run-0123456789ab'))
    const scan = scanRunDirectories(main)
    expect(scan.runs.map(run => run.runDir)).toEqual([valid])
    expect(scan.unparseable.map(entry => entry.runDir)).toEqual([broken, invalid])
    expect(scan.unparseable[0].error).toMatch(/JSON/)
    expect(scan.unparseable[1].error).toMatch(/Invalid run journal/)
  })

  it('skips and counts a registered worktree that no longer exists on disk', () => {
    const main = mainRepository()
    const gone = linkedWorktree(main)
    writeRunDirectory(gone, 'gone-run-0123456789ab', runJournal('gone-run-0123456789ab'))
    rmSync(gone, { recursive: true, force: true })
    const scan = scanRunDirectories(main)
    expect(scan.runs).toEqual([])
    expect(scan.missingWorktrees).toHaveLength(1)
    expect(scan.missingWorktrees[0].endsWith('/feature')).toBe(true)
  })

  it('writes nothing into the checkouts it scans', () => {
    const main = mainRepository()
    writeRunDirectory(main, 'quiet-run-0123456789ab', runJournal('quiet-run-0123456789ab'))
    const before = git(main, 'status', '--porcelain', '--ignored')
    scanRunDirectories(main)
    expect(git(main, 'status', '--porcelain', '--ignored')).toBe(before)
  })

  it('throws for a directory Git cannot read', () => {
    expect(() => scanRunDirectories(temporaryDirectory('checkouts-plain-'))).toThrow()
  })
})
