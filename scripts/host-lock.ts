import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { constants as osConstants, homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isProcessGroupRunning, listProcesses, pidLiveness, processGroupEnded, processStartTime, type ClaimLiveness, type ProcessEntry } from './lib/process.js'

/** The run, stage and check that ask for the host's vitest slot. */
export interface HostLockOwner { runId: string; runDir: string; stage: string; check: string; repository: string }

/**
 * What the lock file holds: its owner and the process that took it. Once its command starts, also that command's process
 * group, the group leader's start time, and the deadline after which the group may be ended if the holder has died.
 */
export interface HostLockRecord extends HostLockOwner { token: string; pid: number; pidStart?: string; pgid?: number; pgidStart?: string; deadline?: string; since: string }

/** Why an acquisition is waiting, reported on every poll; `since` changes only when a new wait begins. */
export interface HostLockWait { reason: 'lock' | 'foreign'; holder?: HostLockRecord; foreign?: number[]; ignored?: number[]; since: string }

export interface HostLockOptions {
  /** Defaults to hostLockDirectory(). */
  directory?: string
  /** The host's process table; defaults to reading ps. */
  listProcesses?: () => ProcessEntry[]
  pollMs?: number
}

export interface HostLock {
  readonly record: HostLockRecord
  /** Watch-mode vitest processes the acquisition saw and did not wait for. */
  readonly ignored: number[]
  /**
   * Records the process group of the command now running under the lock and how long it may run. A holder that dies
   * leaves the slot held while that group lives, until `runLimitMs` plus a grace has passed.
   */
  recordProcessGroup(pgid: number, runLimitMs: number): void
  /** Removes the lock file if it still holds this acquisition's record; safe to call twice. */
  release(): void
}

export interface VitestScan { foreign: number[]; ignored: number[] }

/** `overrunGroup` names a dead holder's process group that is still running past the record's deadline. */
export interface HolderLiveness extends ClaimLiveness { overrunGroup?: number }

const LOCK_FILE = 'vitest.lock'
const POLL_MS = 1000
const QUIET_POLLS = 2
// Covers the holder's own handling of a timed-out command: the kill, the wait for its group to end and the release.
const DEADLINE_GRACE_MS = 60_000
// A vitest 3 process replaces its argv with the title "node (vitest)", so ps cannot show whether it runs once or
// watches. One whose mode nothing else in its process group reveals is waited on only while it is this young.
const UNREADABLE_MODE_GRACE_MS = 15 * 60_000

/** The title a vitest process shows in place of its command line. */
export const VITEST_TITLE = /^node \(vitest(?: \d+)?\)$/
/** A command word that starts vitest: its bin link, its entry script or a file of its build. */
export const VITEST_SCRIPT = /(?:^|\/)(?:vitest(?:\.mjs)?|vitest\/dist\/\S+)$/
const NODE_BINARY = /(?:^|\/)node(?:\.exe)?$/
const NODE_VALUED_FLAGS = new Set(['--import', '-r', '--require', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists', '--conditions', '-C', '--title'])
const SHELL_SEPARATORS = new Set(['&&', '||', ';', '|', '&'])
const QUOTES_AND_GROUPING = /^['"(]+|['");]+$/g

/** Exit status of `downbeat.ts exclusive` when its wait for the slot runs out: the status that reports an environment failure. */
export const EXCLUSIVE_WAIT_EXPIRED_EXIT = 75
export const EXCLUSIVE_DEFAULT_WAIT_SECONDS = 90
// The wait shares the default limit, and that limit plus the kill grace ends inside the Bash tool's 600 s maximum.
export const EXCLUSIVE_MAX_WAIT_SECONDS = 540
/** How long `downbeat.ts exclusive` may wait for the slot and run its command together, unless the environment sets it. */
export const EXCLUSIVE_DEFAULT_LIMIT_SECONDS = 540
export const EXCLUSIVE_MAX_LIMIT_SECONDS = 1800
export const EXCLUSIVE_LIMIT_VARIABLE = 'DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS'
/** Exit status of `downbeat.ts exclusive` when its command was still running at the limit and was ended. */
export const EXCLUSIVE_LIMIT_EXIT = 124
const EXCLUSIVE_USAGE = 'usage: downbeat.ts exclusive [--wait <seconds>] [--role <role>] -- <command…>'
const EXCLUSIVE_FALLBACK_IDENTITY = 'worker'
const EXCLUSIVE_ADVICE = 'retry in a minute or run a narrower test'
const OWN_BACKGROUND_CALL_HINT = '; if that holder is your own earlier call that Claude Code moved to the background, wait for it to finish instead'
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
const FORWARD_GRACE_MS = 10_000
const SPAWN_FAILURE_EXIT = 127
const WAIT_SECONDS = /^\d{1,3}$/
const LIMIT_SECONDS = /^\d{1,4}$/
const DOWNBEAT_WORKTREE = /^(.+)\/\.worktrees\/downbeat\/([a-z][a-z0-9-]{0,80})\/(plan|stage-[^/]+)$/
const STAGE_DIRECTORY = /^stage-(?:\d{2}-)?(.+)$/

/** What `downbeat.ts exclusive` runs: the command, where, as whom, and how long it may wait for the slot. */
export interface ExclusiveRun {
  command: string[]
  cwd: string
  owner: HostLockOwner
  waitSeconds: number
  lock?: HostLockOptions
  /** Where SIGINT, SIGTERM and SIGHUP arrive; defaults to this process. */
  signals?: NodeJS.EventEmitter
  /** Prints one line for the caller; defaults to stderr. */
  report?: (line: string) => void
  /** How long waiting and running may take together; defaults to exclusiveLimitSeconds(process.env). */
  limitSeconds?: number
  /** How long a process group sent SIGTERM may take to end before it gets SIGKILL; defaults to 10 s. */
  killGraceMs?: number
}

/** `$DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS` when set: whole seconds from 1 to 1800; else 540. Throws on any other value. */
export function exclusiveLimitSeconds(environment: NodeJS.ProcessEnv = process.env): number {
  const value = environment[EXCLUSIVE_LIMIT_VARIABLE]
  if (value === undefined || value === '') return EXCLUSIVE_DEFAULT_LIMIT_SECONDS
  const seconds = Number(value)
  if (!LIMIT_SECONDS.test(value) || seconds < 1 || seconds > EXCLUSIVE_MAX_LIMIT_SECONDS) {
    throw new Error(`${EXCLUSIVE_LIMIT_VARIABLE} must be whole seconds from 1 to ${EXCLUSIVE_MAX_LIMIT_SECONDS}, not '${value}'`)
  }
  return seconds
}

/** `$DOWNBEAT_HOST_LOCK_DIR`, else `~/.downbeat/locks`: one per host user, shared by every Claude profile. */
export function hostLockDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.DOWNBEAT_HOST_LOCK_DIR || join(homedir(), '.downbeat', 'locks')
}

export function hostLockPath(directory: string = hostLockDirectory()): string {
  return join(directory, LOCK_FILE)
}

/**
 * Takes the host's single vitest slot, waiting while another live holder has it and then until no foreign `vitest run`
 * has been seen for two consecutive polls. `onWait` hears every waiting poll. A holder whose process (pid and start
 * time) and recorded process group are gone is stale, and its record is taken over. So is a dead holder's group still
 * running past the record's deadline, once this acquisition has killed it.
 */
export async function acquireHostLock(owner: HostLockOwner, onWait: (wait: HostLockWait) => void, options: HostLockOptions = {}): Promise<HostLock> {
  const directory = options.directory ?? hostLockDirectory()
  const pollMs = options.pollMs ?? POLL_MS
  const processes = options.listProcesses ?? listProcesses
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const lockPath = hostLockPath(directory)
  const pidStart = processStartTime(process.pid)
  const record: HostLockRecord = { ...owner, token: randomBytes(16).toString('hex'), pid: process.pid, ...(pidStart ? { pidStart } : {}), since: new Date().toISOString() }
  const report = waitReporter(onWait)
  let quietPolls = 0
  try {
    for (;;) {
      const holder = claimSlot(lockPath, record)
      if (holder) {
        quietPolls = 0
        report({ reason: 'lock', holder })
      } else {
        const table = processes()
        const scan = scanVitest(table, excludedGroups(table, record), Date.now())
        if (scan.foreign.length) {
          quietPolls = 0
          report({ reason: 'foreign', foreign: scan.foreign, ...(scan.ignored.length ? { ignored: scan.ignored } : {}) })
        } else {
          report.settle()
          if (++quietPolls >= QUIET_POLLS) return heldLock(lockPath, record, scan.ignored)
        }
      }
      await delay(pollMs)
    }
  } catch (error) {
    releaseRecord(lockPath, record.token, parseLockRecord)
    throw error
  }
}

/**
 * The holder's process, else its recorded process group until the record's deadline, decides whether a lock record is
 * still in use. A group that outlives its dead holder's deadline is reported as `overrunGroup`, to be ended, only while
 * its recorded leader still leads it; a group without that leader is left running and its record taken over.
 */
export function holderLiveness(record: HostLockRecord, now = Date.now()): HolderLiveness {
  const holder = pidLiveness(record.pid, record.pidStart, 'Lock holder')
  if (holder.alive || record.pgid === undefined || process.platform === 'win32') return holder
  const group = recordedGroupLiveness(record.pgid, record.pgidStart)
  if (!group.alive) return { alive: false, reason: `${holder.reason}; ${group.reason}` }
  if (!isPastDeadline(record, now)) return group
  const overrun = `${holder.reason}; its process group ${record.pgid} still runs after the deadline ${record.deadline}`
  if (!group.isLedByRecordedLeader) return { alive: false, reason: `${overrun} without its recorded leader, so it may be another group that took the number, and it is left running` }
  return { alive: false, reason: overrun, overrunGroup: record.pgid }
}

interface GroupLiveness extends ClaimLiveness { isLedByRecordedLeader: boolean }

// A group id is its leader's pid, which the system does not reuse while the group has members. Once the recorded leader
// is gone, though, the number may lead another group, so only a group that leader (pid and start time) still leads is
// known to be the recorded one. A group left with only zombies, whose parent escaped the group and never reaps them,
// runs nothing and holds nothing.
function recordedGroupLiveness(pgid: number, leaderStart: string | undefined): GroupLiveness {
  if (!isProcessGroupRunning(pgid)) return { alive: false, reason: `Lock holder process group ${pgid} has no running process`, isLedByRecordedLeader: false }
  const currentStart = processStartTime(pgid)
  if (leaderStart && currentStart && currentStart !== leaderStart) return { alive: false, reason: `Lock holder process group ${pgid} now belongs to a process started at ${currentStart}, not ${leaderStart}`, isLedByRecordedLeader: false }
  return { alive: true, reason: `Lock holder process group ${pgid} is still running`, isLedByRecordedLeader: leaderStart !== undefined && currentStart === leaderStart }
}

function isPastDeadline(record: HostLockRecord, now: number): boolean {
  return record.deadline !== undefined && now > Date.parse(record.deadline)
}

/**
 * Splits the vitest processes outside `excludedGroups` into those to wait for (`foreign`: a `vitest run`) and those
 * to leave alone (`ignored`: watch mode). A process group is judged as a whole, from the vitest commands any of its
 * members shows, so a worker or a titled vitest 3 process takes the mode of the command that started it.
 */
export function scanVitest(processes: readonly ProcessEntry[], excludedGroups: ReadonlySet<number>, now: number): VitestScan {
  const members = new Map<number, ProcessEntry[]>()
  for (const entry of processes) members.set(entry.pgid, [...members.get(entry.pgid) ?? [], entry])
  const scan: VitestScan = { foreign: [], ignored: [] }
  for (const [pgid, group] of members) {
    const vitest = group.filter(entry => isVitestProcess(entry.command))
    if (!vitest.length || excludedGroups.has(pgid)) continue
    const target = isRunningOnce(group, vitest, now) ? scan.foreign : scan.ignored
    target.push(...vitest.map(entry => entry.pid))
  }
  return { foreign: scan.foreign.sort((a, b) => a - b), ignored: scan.ignored.sort((a, b) => a - b) }
}

function isVitestProcess(command: string): boolean {
  if (VITEST_TITLE.test(command)) return true
  const script = nodeScript(command.split(/\s+/))
  return script !== undefined && VITEST_SCRIPT.test(script)
}

/** The script `node [flags] <script>` runs, from the words of a command line; undefined when it does not run node. */
export function nodeScript(words: string[]): string | undefined {
  if (!words.length || !NODE_BINARY.test(words[0])) return undefined
  let index = 1
  while (index < words.length && words[index].startsWith('-')) index += NODE_VALUED_FLAGS.has(words[index]) ? 2 : 1
  return words[index]
}

function isRunningOnce(group: readonly ProcessEntry[], vitest: readonly ProcessEntry[], now: number): boolean {
  const modes = group.filter(entry => !VITEST_TITLE.test(entry.command)).flatMap(entry => invocationModes(entry.command))
  if (modes.includes('run')) return true
  if (modes.length) return false
  const started = Math.min(...vitest.map(entry => Date.parse(entry.startedAt)).filter(Number.isFinite))
  return Number.isFinite(started) && now - started < UNREADABLE_MODE_GRACE_MS
}

function invocationModes(command: string): Array<'run' | 'watch'> {
  const raw = command.split(/\s+/)
  const words = raw.map(word => word.replace(QUOTES_AND_GROUPING, ''))
  const modes: Array<'run' | 'watch'> = []
  words.forEach((word, index) => {
    if (!VITEST_SCRIPT.test(word)) return
    const separator = raw.findIndex((token, at) => at > index && SHELL_SEPARATORS.has(token))
    const args = words.slice(index + 1, separator < 0 ? undefined : separator)
    modes.push(args.includes('run') && !args.includes('--watch') && !args.includes('-w') ? 'run' : 'watch')
  })
  return modes
}

// A test run's own vitest, and the command running under the lock, are never foreign to it.
function excludedGroups(processes: readonly ProcessEntry[], record: HostLockRecord): Set<number> {
  const own = processes.find(entry => entry.pid === process.pid)?.pgid
  return new Set([own, record.pgid].filter((pgid): pgid is number => pgid !== undefined))
}

function waitReporter(onWait: (wait: HostLockWait) => void): ((wait: Omit<HostLockWait, 'since'>) => void) & { settle(): void } {
  let current: { key: string; since: string } | undefined
  const report = (wait: Omit<HostLockWait, 'since'>) => {
    const key = `${wait.reason}\0${wait.holder?.token ?? ''}`
    if (current?.key !== key) current = { key, since: new Date().toISOString() }
    onWait({ ...wait, since: current.since })
  }
  return Object.assign(report, { settle: () => { current = undefined } })
}

// Undefined once this acquisition holds the slot; otherwise the holder to wait for, which includes a dead holder's
// overrunning group until a later poll finds it gone.
function claimSlot(lockPath: string, record: HostLockRecord): HostLockRecord | undefined {
  for (;;) {
    const current = readLockFile(lockPath, parseLockRecord)
    if (current?.record?.token === record.token) return undefined
    if (!current) {
      record.since = new Date().toISOString()
      if (createLockFile(lockPath, record)) return undefined
      continue
    }
    if (current.record) {
      const liveness = holderLiveness(current.record)
      if (liveness.alive) return current.record
      if (liveness.overrunGroup !== undefined) {
        signalProcessGroup(liveness.overrunGroup, 'SIGKILL')
        return current.record
      }
    }
    stealStaleRecord(lockPath, current.content)
  }
}

/**
 * Creates the lock file holding `record` unless a lock file exists; returns whether it did. Linking a fully written file
 * is an exclusive create that never shows a reader a partial record.
 */
export function createLockFile<LockRecord extends { token: string }>(lockPath: string, record: LockRecord): boolean {
  const staged = `${lockPath}.${record.token}.tmp`
  writeFileSync(staged, JSON.stringify(record), { mode: 0o600 })
  try {
    linkSync(staged, lockPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally { unlinkIfPresent(staged) }
}

/**
 * Removes the lock file while it still holds exactly `staleContent`, the record its caller judged stale. Only one stealer
 * can move a given record aside, so two stealers of one stale record never both take the lock. A stealer that moved a
 * record it did not judge (the lock changed hands meanwhile) links it back without replacing one.
 */
export function stealStaleRecord(lockPath: string, staleContent: string): void {
  if (readLockContent(lockPath) !== staleContent) return
  const aside = `${lockPath}.stale-${randomBytes(8).toString('hex')}`
  try { renameSync(lockPath, aside) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    if (readFileSync(aside, 'utf8') === staleContent) return
    linkSync(aside, lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally { unlinkIfPresent(aside) }
}

/** The lock file's content and, when `parse` accepts it, its record; undefined when no lock file exists. */
export function readLockFile<LockRecord>(lockPath: string, parse: (content: string) => LockRecord | undefined): { content: string; record?: LockRecord } | undefined {
  const content = readLockContent(lockPath)
  if (content === undefined) return undefined
  const record = parse(content)
  return record ? { content, record } : { content }
}

function readLockContent(lockPath: string): string | undefined {
  try { return readFileSync(lockPath, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function parseLockRecord(content: string): HostLockRecord | undefined {
  let value: unknown
  try { value = JSON.parse(content) } catch { return undefined }
  return isHostLockRecord(value) ? value : undefined
}

function isHostLockRecord(value: unknown): value is HostLockRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  const isText = (key: string) => typeof record[key] === 'string'
  const isProcessId = (key: string) => Number.isInteger(record[key]) && Number(record[key]) > 0
  return ['token', 'runId', 'runDir', 'stage', 'check', 'repository', 'since'].every(isText) && isProcessId('pid')
    && (record.pidStart === undefined || isText('pidStart')) && (record.pgid === undefined || isProcessId('pgid'))
    && (record.pgidStart === undefined || isText('pgidStart')) && (record.deadline === undefined || isText('deadline'))
}

function heldLock(lockPath: string, record: HostLockRecord, ignored: number[]): HostLock {
  let released = false
  return {
    record, ignored,
    recordProcessGroup(pgid, runLimitMs) {
      const leaderStart = processStartTime(pgid)
      Object.assign(record, { pgid, ...(leaderStart ? { pgidStart: leaderStart } : {}), deadline: new Date(Date.now() + runLimitMs + DEADLINE_GRACE_MS).toISOString() })
      if (readLockFile(lockPath, parseLockRecord)?.record?.token !== record.token) return
      const staged = `${lockPath}.${record.token}.tmp`
      writeFileSync(staged, JSON.stringify(record), { mode: 0o600 })
      renameSync(staged, lockPath)
    },
    release() {
      if (released) return
      released = true
      releaseRecord(lockPath, record.token, parseLockRecord)
    },
  }
}

// EPERM means nothing left in the group can be signalled, as when it has turned into zombies since the liveness read.
function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pgid, signal) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ESRCH' && code !== 'EPERM') throw error
  }
}

/** Removes the lock file only while the record `parse` reads from it carries `token`. */
export function releaseRecord<LockRecord extends { token: string }>(lockPath: string, token: string, parse: (content: string) => LockRecord | undefined): void {
  if (readLockFile(lockPath, parse)?.record?.token === token) unlinkIfPresent(lockPath)
}

function unlinkIfPresent(path: string): void {
  try { unlinkSync(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

/** The arguments of `downbeat.ts exclusive`: `[--wait <seconds>] [--role <role>] -- <command…>`. Throws on anything else. */
export function parseExclusiveArguments(args: readonly string[]): { waitSeconds: number; role?: string; command: string[] } {
  const separator = args.indexOf('--')
  const command = separator < 0 ? [] : args.slice(separator + 1)
  if (!command.length) throw new Error(EXCLUSIVE_USAGE)
  let waitSeconds = EXCLUSIVE_DEFAULT_WAIT_SECONDS
  let role: string | undefined
  const options = args.slice(0, separator)
  for (let index = 0; index < options.length; index += 2) {
    const [name, value] = [options[index], options[index + 1]]
    if (name === '--wait' && isWaitSeconds(value)) waitSeconds = Number(value)
    else if (name === '--role' && value) role = value
    else throw new Error(`${EXCLUSIVE_USAGE}; --wait takes whole seconds from 0 to ${EXCLUSIVE_MAX_WAIT_SECONDS}`)
  }
  return { waitSeconds, ...(role ? { role } : {}), command }
}

function isWaitSeconds(value: string | undefined): value is string {
  return value !== undefined && WAIT_SECONDS.test(value) && Number(value) <= EXCLUSIVE_MAX_WAIT_SECONDS
}

/**
 * Who a wrapped command holds the slot as. A Downbeat stage or plan worktree (`worktree` is the top level of the
 * command's checkout) names its run and stage; anything else is "worker". The role defaults to "worker" too.
 */
export function exclusiveOwner(worktree: string, role = EXCLUSIVE_FALLBACK_IDENTITY): HostLockOwner {
  const match = DOWNBEAT_WORKTREE.exec(worktree)
  if (!match) return { runId: EXCLUSIVE_FALLBACK_IDENTITY, runDir: '', stage: EXCLUSIVE_FALLBACK_IDENTITY, check: role, repository: worktree }
  const [, home, runId, directory] = match
  const runDir = join(home, '.downbeat', 'runs', runId)
  return { runId, runDir: existsSync(runDir) ? runDir : '', stage: STAGE_DIRECTORY.exec(directory)?.[1] ?? directory, check: role, repository: worktree }
}

/**
 * Runs `run.command` with inherited stdio in `run.cwd` once this process holds the host's vitest slot, releases the
 * slot once the command has exited, and returns the command's exit status (128 plus the signal number when a signal
 * ended it). Waiting and running share one limit counted from this call. A wait still blocked after `waitSeconds` or
 * at the limit takes nothing, reports who holds the slot and returns 75; a slot taken with no time left is released
 * and also returns 75. A command still running at the limit has its process group sent SIGTERM, then SIGKILL once
 * `killGraceMs` has passed, and returns 124. SIGINT, SIGTERM and SIGHUP end a wait, or are passed to the command's
 * process group, which gets SIGKILL if it is still running `killGraceMs` later.
 */
export async function runExclusive(run: ExclusiveRun): Promise<number> {
  const limitSeconds = run.limitSeconds ?? exclusiveLimitSeconds()
  const endsAt = Date.now() + limitSeconds * 1000
  const signals = run.signals ?? process
  const report = run.report ?? printLine
  let received: NodeJS.Signals | undefined
  let forward: ((signal: NodeJS.Signals) => void) | undefined
  const onSignal = (signal: NodeJS.Signals) => {
    received ??= signal
    forward?.(signal)
  }
  for (const name of FORWARDED_SIGNALS) signals.on(name, onSignal)
  try {
    const outcome = await acquireWithin(run, endsAt, () => received !== undefined)
    if (!('release' in outcome)) {
      if (received) return signalExitStatus(received)
      report(waitExpiredLine(outcome, run.owner, Date.now()))
      return EXCLUSIVE_WAIT_EXPIRED_EXIT
    }
    try {
      if (received) return signalExitStatus(received)
      if (Date.now() >= endsAt) {
        report(noTimeLeftLine(limitSeconds))
        return EXCLUSIVE_WAIT_EXPIRED_EXIT
      }
      const command: LimitedCommand = { command: run.command, cwd: run.cwd, report, lock: outcome, endsAt, limitSeconds, killGraceMs: run.killGraceMs ?? FORWARD_GRACE_MS }
      return await runCommand(command, signalCommand => { forward = signalCommand })
    } finally { outcome.release() }
  } finally {
    for (const name of FORWARDED_SIGNALS) signals.off(name, onSignal)
  }
}

function waitExpiredLine(wait: HostLockWait, owner: HostLockOwner, now: number): string {
  const secondsSince = (since: string) => Math.max(0, Math.round((now - Date.parse(since)) / 1000))
  if (wait.holder) return `downbeat exclusive: vitest lock held by ${wait.holder.runId}/${wait.holder.stage} (${wait.holder.check}) for ${secondsSince(wait.holder.since)} s; ${EXCLUSIVE_ADVICE}${isHeldByCaller(wait.holder, owner) ? OWN_BACKGROUND_CALL_HINT : ''}`
  return `downbeat exclusive: foreign vitest run (pids ${(wait.foreign ?? []).join(', ')}) still running after ${secondsSince(wait.since)} s; ${EXCLUSIVE_ADVICE}`
}

// The fallback identity is shared by every caller outside a Downbeat worktree, so it never shows the holder is the caller.
function isHeldByCaller(holder: HostLockRecord, owner: HostLockOwner): boolean {
  return owner.runId !== EXCLUSIVE_FALLBACK_IDENTITY && holder.runId === owner.runId && holder.stage === owner.stage && holder.check === owner.check
}

function noTimeLeftLine(limitSeconds: number): string {
  return `downbeat exclusive: the slot came free with no time left of the ${limitSeconds} s limit on waiting plus running (${EXCLUSIVE_LIMIT_VARIABLE}), so the command did not run; ${EXCLUSIVE_ADVICE}`
}

function limitReachedLine(limitSeconds: number): string {
  return `downbeat exclusive: the command was still running at the ${limitSeconds} s limit on waiting plus running (${EXCLUSIVE_LIMIT_VARIABLE}), so its process group was ended; run a narrower test or set a longer limit`
}

class WaitEnded extends Error {
  constructor(readonly wait: HostLockWait) { super('downbeat exclusive stopped waiting for the vitest lock') }
}

// The wait limit applies to waiting polls only, so a free slot is taken however short the limit.
async function acquireWithin(run: ExclusiveRun, endsAt: number, isInterrupted: () => boolean): Promise<HostLock | HostLockWait> {
  const giveUpAt = Math.min(Date.now() + run.waitSeconds * 1000, endsAt)
  const onWait = (wait: HostLockWait) => {
    if (isInterrupted() || Date.now() >= giveUpAt) throw new WaitEnded(wait)
  }
  try { return await acquireHostLock(run.owner, onWait, run.lock) }
  catch (error) {
    if (error instanceof WaitEnded) return error.wait
    throw error
  }
}

interface LimitedCommand {
  command: readonly string[]
  cwd: string
  report: (line: string) => void
  lock: HostLock
  /** When the command is ended if it still runs (epoch ms). */
  endsAt: number
  limitSeconds: number
  killGraceMs: number
}

// The command leads a process group of its own, so a signal reaches whatever it started, not only its first process.
// The first of a forwarded signal and the limit decides the status; the other then changes nothing.
function runCommand(run: LimitedCommand, onStart: (signalCommand: (signal: NodeJS.Signals) => void) => void): Promise<number> {
  return new Promise(done => {
    const isGroupLeader = process.platform !== 'win32'
    const child = spawn(run.command[0], run.command.slice(1), { cwd: run.cwd, stdio: 'inherit', detached: isGroupLeader })
    const leaderExited = new Promise<void>(exited => child.once('exit', () => exited()))
    const isLeaderRunning = () => child.exitCode === null && child.signalCode === null
    let escalation: NodeJS.Timeout | undefined
    let limitTimer: NodeJS.Timeout | undefined
    let isEndingAtLimit = false
    let isSettled = false
    const settle = (status: number) => {
      if (isSettled) return
      isSettled = true
      clearTimeout(escalation)
      clearTimeout(limitTimer)
      done(status)
    }
    const signalStarted = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return
      if (isGroupLeader) signalProcessGroup(child.pid, signal)
      else child.kill(signal)
    }
    const signalCommand = (signal: NodeJS.Signals) => { if (isLeaderRunning()) signalStarted(signal) }
    const hasEnded = (graceEndsAt: number) => isGroupLeader && child.pid !== undefined
      ? processGroupEnded(child.pid, graceEndsAt).catch(error => { reportUnreadableGroup(run, error); return false })
      : becomesTrue(() => !isLeaderRunning(), graceEndsAt)
    const endAtLimit = async () => {
      signalStarted('SIGTERM')
      if (!(await hasEnded(Date.now() + run.killGraceMs))) signalStarted('SIGKILL')
      await leaderExited
      run.report(limitReachedLine(run.limitSeconds))
      settle(EXCLUSIVE_LIMIT_EXIT)
    }
    onStart(signal => {
      if (isEndingAtLimit) return
      clearTimeout(limitTimer)
      signalCommand(signal)
      escalation ??= setTimeout(() => signalCommand('SIGKILL'), run.killGraceMs)
    })
    child.once('error', error => {
      run.report(`downbeat exclusive: cannot run ${run.command[0]}: ${error.message}`)
      settle(SPAWN_FAILURE_EXIT)
    })
    child.once('exit', (code, signal) => { if (!isEndingAtLimit) settle(code ?? signalExitStatus(signal ?? 'SIGKILL')) })
    if (child.pid === undefined) return
    if (isGroupLeader) recordCommandGroup(run, child.pid)
    limitTimer = setTimeout(() => {
      isEndingAtLimit = true
      void endAtLimit()
    }, Math.max(0, run.endsAt - Date.now()))
  })
}

// A group recorded in the lock lets a later caller end it once this wrapper has died and the deadline has passed.
function recordCommandGroup(run: LimitedCommand, pgid: number): void {
  try { run.lock.recordProcessGroup(pgid, run.endsAt - Date.now()) }
  catch (error) { run.report(`downbeat exclusive: cannot record process group ${pgid} in the vitest lock (${errorMessage(error)}); the command runs on`) }
}

function reportUnreadableGroup(run: LimitedCommand, error: unknown): void {
  run.report(`downbeat exclusive: cannot tell whether the command's process group ended (${errorMessage(error)}); sending it SIGKILL`)
}

async function becomesTrue(condition: () => boolean, deadline: number, pollMs = 20): Promise<boolean> {
  while (!condition()) {
    if (Date.now() >= deadline) return false
    await delay(pollMs)
  }
  return true
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function signalExitStatus(signal: NodeJS.Signals): number {
  return 128 + (osConstants.signals[signal] ?? 0)
}

function printLine(line: string): void {
  process.stderr.write(`${line}\n`)
}
