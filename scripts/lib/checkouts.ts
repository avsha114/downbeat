/**
 * A repository's checkouts as a run reads them: the main checkout its linked worktrees share, the worktrees Git has
 * registered and the run directories those checkouts hold.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseJournal, runDirectory } from '../journal.js'
import type { Run } from '../runner.js'

const RUN_STORAGE_DIRECTORY = 'runs'
const JOURNAL_FILE = 'run.json'

/**
 * The checkout every linked worktree of `repository` shares, which Git's common directory names. A bare repository or
 * a submodule has no such checkout, so `repository` itself is returned. Throws when Git cannot read `repository`.
 */
export function mainCheckout(repository: string): string {
  const common = realpathSync(resolve(repository, git(repository, 'rev-parse', '--git-common-dir')))
  return basename(common) === '.git' ? dirname(common) : repository
}

/** A checkout `git worktree list` names, with the branch it has checked out when it has one. */
export interface RegisteredWorktree {
  worktree: string
  branch?: string
}

/**
 * Every checkout Git has registered for `repository`, its main checkout first, including any whose directory no longer
 * exists. Throws when Git cannot read `repository`.
 */
export function registeredWorktrees(repository: string): RegisteredWorktree[] {
  return git(repository, 'worktree', 'list', '--porcelain').split('\n\n').flatMap(block => {
    const worktree = /^worktree (.+)$/m.exec(block)?.[1]
    if (worktree === undefined) return []
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]
    return [branch === undefined ? { worktree } : { worktree, branch }]
  })
}

/** A run directory whose `run.json` parses as a run journal, and whether it is at home: where its journal places it. */
export interface ScannedRunDirectory {
  runDir: string
  isAtHome: boolean
  journal: Run
}

/** What an unparseable `run.json` that is a JSON object records: its version, and its id, plan path and status when strings. */
export interface RecordedRunFields {
  version?: unknown
  id?: string
  planPath?: string
  status?: string
}

/**
 * A run directory whose `run.json` cannot be read or parsed, or a storage directory that cannot be listed. `recorded`
 * is present when the `run.json` is a JSON object. `unreadable` marks a file system failure to list the storage
 * directory or read the `run.json`, as opposed to contents that do not parse.
 */
export interface UnparseableRunDirectory {
  runDir: string
  checkout: string
  error: string
  recorded?: RecordedRunFields
  unreadable?: true
}

export interface RunDirectoryScan {
  runs: ScannedRunDirectory[]
  unparseable: UnparseableRunDirectory[]
  /** Registered worktrees whose directory no longer exists; none of them is scanned. */
  missingWorktrees: string[]
}

/**
 * Lists every `<checkout>/.downbeat/runs/<id>` directory holding a `run.json`, for the main checkout of
 * `repository` and each of its registered worktrees, once per real path. An entry with no `run.json` is skipped; one
 * whose `run.json` cannot be read for any other reason, such as a run directory that cannot be searched, is unparseable.
 * It only reads: nothing is written, locked or pruned. Throws when Git cannot read `repository`.
 */
export function scanRunDirectories(repository: string): RunDirectoryScan {
  const scan: RunDirectoryScan = { runs: [], unparseable: [], missingWorktrees: [] }
  const seen = new Set<string>()
  for (const checkout of distinctCheckouts(repository, scan.missingWorktrees)) scanStorageDirectory(checkout, seen, scan)
  return scan
}

/**
 * One entry per journal id, in listing order: the first entry at home for that id, else its first entry.
 */
export function distinctRuns(runs: readonly ScannedRunDirectory[]): ScannedRunDirectory[] {
  const chosen = new Map<string, ScannedRunDirectory>()
  for (const entry of runs) {
    const current = chosen.get(entry.journal.id)
    if (current === undefined || (!current.isAtHome && entry.isAtHome)) chosen.set(entry.journal.id, entry)
  }
  const kept = new Set(chosen.values())
  return runs.filter(entry => kept.has(entry))
}

function distinctCheckouts(repository: string, missingWorktrees: string[]): string[] {
  const main = mainCheckout(repository)
  const checkouts = new Map<string, string>()
  for (const candidate of [main, ...registeredWorktrees(main).map(entry => entry.worktree)]) {
    const real = realPath(candidate)
    if (real === undefined) {
      if (!missingWorktrees.includes(candidate)) missingWorktrees.push(candidate)
      continue
    }
    if (!checkouts.has(real)) checkouts.set(real, candidate)
  }
  return [...checkouts.values()]
}

function scanStorageDirectory(checkout: string, seen: Set<string>, scan: RunDirectoryScan): void {
  const storageDirectory = join(checkout, '.downbeat', RUN_STORAGE_DIRECTORY)
  let entries: string[]
  try {
    entries = readdirSync(storageDirectory).sort()
  } catch (error) {
    // Only a storage directory that is not there is skipped: one hidden behind a `.downbeat` that cannot be searched
    // may hold runs, so it is reported like one that cannot be listed.
    if (isAbsentFileError(error)) return
    scan.unparseable.push({ runDir: storageDirectory, checkout, error: errorText(error), unreadable: true })
    return
  }
  for (const entry of entries) {
    const runDir = realPath(join(storageDirectory, entry))
    if (runDir === undefined || seen.has(runDir)) continue
    seen.add(runDir)
    scanRunDirectory(checkout, runDir, scan)
  }
}

function scanRunDirectory(checkout: string, runDir: string, scan: RunDirectoryScan): void {
  let source: string
  try {
    source = readFileSync(join(runDir, JOURNAL_FILE), 'utf8')
  } catch (error) {
    if (isAbsentFileError(error)) return
    scan.unparseable.push({ runDir, checkout, error: errorText(error), unreadable: true })
    return
  }
  try {
    const journal = parseJournal(source)
    scan.runs.push({ runDir, isAtHome: runDir === runDirectory(journal), journal })
  } catch (error) {
    const recorded = recordedRunFields(source)
    scan.unparseable.push({ runDir, checkout, error: errorText(error), ...(recorded === undefined ? {} : { recorded }) })
  }
}

function isAbsentFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function recordedRunFields(source: string): RecordedRunFields | undefined {
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch {
    return undefined
  }
  if (!isRecord(value)) return undefined
  const recorded: RecordedRunFields = Object.hasOwn(value, 'version') ? { version: value.version } : {}
  for (const key of ['id', 'planPath', 'status'] as const) {
    const field = value[key]
    if (typeof field === 'string') recorded[key] = field
  }
  return recorded
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
