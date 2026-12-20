import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Ajv } from 'ajv'
import { writeAtomicFile } from './atomic-file.js'
import { createLockFile, nodeScript, readLockFile, releaseRecord, stealStaleRecord, VITEST_SCRIPT, VITEST_TITLE } from './host-lock.js'
import { claimLiveness, parseUtcProcessStart, pidLiveness, processStartTime, type ClaimLiveness, type ControllerClaim, type ProcessEntry } from './lib/process.js'
import type { Request } from './workflow.js'

/** How many runs of one request's checks a hand-in hands back; the next failing result is saved. */
export const HAND_IN_RETURNS = 3

/** The phrase on the first line of every error that leaves nothing saved and the request with its session. */
export const NOTHING_SAVED = 'NOTHING SAVED'

/** The line a hand-in implementer's instructions carry about who runs CHECKS and when. */
export const CHECKS_AT_COMPLETE = 'CHECKS AT COMPLETE: complete runs every CHECKS command on your tree before it saves your result. Do not run a CHECKS command only to see all of it pass. Before you call complete, run the tests you add or change and the tests your edits can break, and every CHECKS command that runs no tests (a type check, a lint, a validator); when those tests are all a CHECKS command selects, run that command. When complete returns an error whose first line contains NOTHING SAVED, nothing was saved and the request is still yours: that error is not a reason to stop. If a check failed, fix the cause and call complete again; when the failing test passes if you run it alone and nothing you changed explains the failure, call complete again without a change. Call complete with complete:false and the conflict only when the failure also happens at DIFF BASE or needs a file you do not own. After the third return the next failing result is saved and charged as a repair round.'

const INTEGRATION_STAGE = '_integration'
const CHECK_FAILED_GUIDANCE = `Nothing was saved and this request is still yours: do not stop and do not return a continuation. Read the end of the log, fix the cause and call complete again; call complete with complete:false and the conflict only when the failure also happens at DIFF BASE or needs a file you do not own. After return ${HAND_IN_RETURNS} the next failing result is saved and charged as a repair round.`
const WORKTREE_CHANGED_GUIDANCE = 'Nothing was saved. If you are still editing, finish first; if a check changes files, the next run checks the changed tree. Call complete again.'
const NOT_CHECKED_GUIDANCE = 'Nothing was saved or counted. Call complete again.'
const LOCK_POLL_MS = 200

/** The failing check a run handed back: its kept log and, when the log has one, its `results:` line. */
export interface ReturnedCheck { name: string; command: string; log: string; results?: string }

/** The error a failing check's run is handed back with; `returnNumber` counts from 1. */
export function checkFailedError(check: ReturnedCheck, returnNumber: number): string {
  const results = check.results === undefined ? '' : `; ${check.results}`
  return `CHECK FAILED, ${NOTHING_SAVED}: check "${check.name}" (${check.command}) failed; log: ${check.log}${results}. Return ${returnNumber} of ${HAND_IN_RETURNS}.\n${CHECK_FAILED_GUIDANCE}`
}

/** The error a run is handed back with when the worktree changed while it ran. */
export function worktreeChangedError(returnNumber: number): string {
  return `WORKTREE CHANGED, ${NOTHING_SAVED}: the worktree changed while complete ran the checks. Return ${returnNumber} of ${HAND_IN_RETURNS}.\n${WORKTREE_CHANGED_GUIDANCE}`
}

/** The error of a hand-in whose checks could not start; it counts as no return. */
export function notCheckedError(cause: string): string {
  return `NOT CHECKED, ${NOTHING_SAVED}: the checks could not start: ${cause}.\n${NOT_CHECKED_GUIDANCE}`
}

/** The error of a hand-in whose checks ran but whose verdict could not be recorded; it counts as no return. */
export function verdictNotRecordedError(cause: string): string {
  return `NOT CHECKED, ${NOTHING_SAVED}: the checks ran, but their verdict could not be recorded: ${cause}.\n${NOT_CHECKED_GUIDANCE}`
}

/**
 * Whether `complete` with `complete: true` on this request runs the stage's checks before it saves the result: an
 * implementer request with controller scope outside the integration gate, in either engine.
 */
export function isHandInRequest(request: Pick<Request, 'dispatch'>): boolean {
  const scope = request.dispatch.controller
  return request.dispatch.role === 'implementer' && scope !== undefined && scope.stage !== INTEGRATION_STAGE
}

/**
 * Whether the session that holds the request can no longer call `complete`: its supervisor ended, a stop names the
 * supervisor's handle, or the supervisor's process is gone. A request with no readable supervisor record has no session.
 */
export function isSessionGone(requestPath: string): boolean {
  if (existsSync(`${requestPath}.ended`)) return true
  const supervisor = readJsonOrUndefined(`${requestPath}.supervisor`)
  if (!isRecord(supervisor) || typeof supervisor.handle !== 'string' || !Number.isInteger(supervisor.pid)) return true
  const stop = readJsonOrUndefined(`${requestPath}.worker-stopped`)
  if (isRecord(stop) && stop.handle === supervisor.handle) return true
  return !pidLiveness(Number(supervisor.pid), undefined, 'Worker supervisor').alive
}

export type HandInState = 'running' | 'returned' | 'passed' | 'failed' | 'unchecked'

/** The stage claim a hand-in's run took. */
export interface HandInOwner { token: string; pid: number; pidStart?: string }

/** Why a run was saved without a pass: `check` is the failing check's index; `environment` marks an environment failure. */
export interface HandInFailure { error: string; check?: number; log?: string; environment?: boolean }

/** One run handed back: when, on which tree, why, and for a failing check, which and its kept log. */
export interface HandInReturn { at: string; tree: string; reason: 'failed' | 'changed'; check?: ReturnedCheck }

/** What a request's hand-in has run and decided, kept beside the request. */
export interface HandInRecord { version: 1; owner: HandInOwner; tree: string; result: unknown; state: HandInState; failure?: HandInFailure; returned: HandInReturn[] }

const OWNER_SCHEMA = { type: 'object', additionalProperties: false, required: ['token', 'pid'], properties: { token: { type: 'string', minLength: 1 }, pid: { type: 'integer', minimum: 1 }, pidStart: { type: 'string' } } }
const RETURNED_CHECK_SCHEMA = { type: 'object', additionalProperties: false, required: ['name', 'command', 'log'], properties: { name: { type: 'string' }, command: { type: 'string' }, log: { type: 'string' }, results: { type: 'string' } } }
const validateHandInRecord = new Ajv().compile<HandInRecord>({
  type: 'object', additionalProperties: false, required: ['version', 'owner', 'tree', 'result', 'state', 'returned'],
  properties: {
    version: { const: 1 },
    owner: OWNER_SCHEMA,
    tree: { type: 'string' },
    result: {},
    state: { enum: ['running', 'returned', 'passed', 'failed', 'unchecked'] },
    failure: { type: 'object', additionalProperties: false, required: ['error'], properties: { error: { type: 'string' }, check: { type: 'integer', minimum: 0 }, log: { type: 'string' }, environment: { type: 'boolean' } } },
    returned: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['at', 'tree', 'reason'], properties: { at: { type: 'string' }, tree: { type: 'string' }, reason: { enum: ['failed', 'changed'] }, check: RETURNED_CHECK_SCHEMA } } },
  },
})

export function handInRecordPath(requestPath: string): string {
  return `${requestPath}.handin`
}

/** The request's hand-in record; undefined when it is missing, unreadable, malformed or of another version. */
export function readHandInRecord(requestPath: string): HandInRecord | undefined {
  const value = readJsonOrUndefined(handInRecordPath(requestPath))
  if (!validateHandInRecord(value)) return undefined
  const isSavedWithoutPass = value.state === 'failed' || value.state === 'unchecked'
  if ((value.failure !== undefined) !== isSavedWithoutPass) return undefined
  if (value.returned.some(entry => (entry.reason === 'failed') !== (entry.check !== undefined))) return undefined
  return value
}

export function writeHandInRecord(requestPath: string, record: HandInRecord): void {
  writeAtomicFile(handInRecordPath(requestPath), JSON.stringify(record))
}

/** The reason a controller pass records when it releases the stage claim of a hand-in whose owner died. */
export function staleHandInClaimReason(liveness: string): string {
  return `Stale hand-in claim released: ${liveness}. Its check run died; the request's hand-in record decides what the pass does next.`
}

/** The line a controller pass prints on stderr when it saved a hand-in's result from the request's record. */
export function handInFinishedNotice(stage: string, requestId: string, state: HandInState): string {
  return `downbeat: stage ${stage}: hand-in of request ${requestId} finished from its record (${state})`
}

/** The error a recorded return was handed back with; `returnNumber` is the entry's place in `returned`, from 1. */
export function returnedError(entry: HandInReturn, returnNumber: number): string {
  return entry.check === undefined ? worktreeChangedError(returnNumber) : checkFailedError(entry.check, returnNumber)
}

interface HandInLockRecord { token: string; pid: number; pidStart?: string }

/** A held hand-in lock; releasing removes the lock file only while it still holds this taker's record. */
export interface HandInLock { release(): void }

export function handInLockPath(requestPath: string): string {
  return `${requestPath}.handin-lock`
}

/**
 * Takes the request's hand-in lock if no live process holds it; undefined otherwise. A lock whose holder is dead, or
 * that does not parse, is taken over by moving exactly that content aside, so of two takers of one stale lock only one
 * holds it.
 */
export function takeHandInLockNow(requestPath: string): HandInLock | undefined {
  const attempt = attemptHandInLock(requestPath)
  return 'lock' in attempt ? attempt.lock : undefined
}

/**
 * Takes the request's hand-in lock, waiting while a live process holds it; `hasWaited` tells whether it had to. Once it
 * waited, `heldSince` is when the first holder it waited for took the lock: the time that holder's lock file was written.
 */
export async function takeHandInLock(requestPath: string, pollMs = LOCK_POLL_MS): Promise<{ lock: HandInLock; hasWaited: boolean; heldSince?: number }> {
  let heldSince: number | undefined
  for (;;) {
    const attempt = attemptHandInLock(requestPath)
    if ('lock' in attempt) return heldSince === undefined ? { lock: attempt.lock, hasWaited: false } : { lock: attempt.lock, hasWaited: true, heldSince }
    heldSince ??= attempt.heldSince
    await delay(pollMs)
  }
}

type LockAttempt = { lock: HandInLock } | { heldSince: number }

function attemptHandInLock(requestPath: string): LockAttempt {
  const lockPath = handInLockPath(requestPath)
  const pidStart = processStartTime(process.pid)
  const record: HandInLockRecord = { token: randomBytes(16).toString('hex'), pid: process.pid, ...(pidStart ? { pidStart } : {}) }
  for (;;) {
    const current = readHeldLock(lockPath)
    if (!current) {
      if (createLockFile(lockPath, record)) return { lock: heldHandInLock(lockPath, record.token) }
      continue
    }
    const holder = parseHandInLockRecord(current.content)
    if (holder && isHolderAlive(holder)) return { heldSince: current.writtenAt }
    stealStaleRecord(lockPath, current.content)
  }
}

// The holder's record and the time its lock file was written come from one open file, so the time is that holder's
// even when it lets go, or another process takes the lock, right after the read.
function readHeldLock(lockPath: string): { content: string; writtenAt: number } | undefined {
  let descriptor: number
  try { descriptor = openSync(lockPath, 'r') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try { return { content: readFileSync(descriptor, 'utf8'), writtenAt: fstatSync(descriptor).mtimeMs } }
  finally { closeSync(descriptor) }
}

/** Whether a live process holds the request's hand-in lock. */
export function hasLiveHandInHolder(requestPath: string): boolean {
  const current = readLockFile(handInLockPath(requestPath), parseHandInLockRecord)
  return current?.record !== undefined && isHolderAlive(current.record)
}

/** Waits while a live process holds the request's hand-in lock, without taking it; returns whether it waited. */
export async function waitWhileHandInHeld(requestPath: string, pollMs = LOCK_POLL_MS): Promise<boolean> {
  let hasWaited = false
  while (hasLiveHandInHolder(requestPath)) {
    hasWaited = true
    await delay(pollMs)
  }
  return hasWaited
}

function heldHandInLock(lockPath: string, token: string): HandInLock {
  return { release: () => releaseRecord(lockPath, token, parseHandInLockRecord) }
}

function isHolderAlive(record: HandInLockRecord): boolean {
  return pidLiveness(record.pid, record.pidStart, 'Hand-in lock holder').alive
}

function parseHandInLockRecord(content: string): HandInLockRecord | undefined {
  let value: unknown
  try { value = JSON.parse(content) } catch { return undefined }
  if (!isRecord(value) || typeof value.token !== 'string' || !value.token || !Number.isInteger(value.pid) || Number(value.pid) < 1) return undefined
  if (value.pidStart !== undefined && typeof value.pidStart !== 'string') return undefined
  return { token: value.token, pid: Number(value.pid), ...(typeof value.pidStart === 'string' ? { pidStart: value.pidStart } : {}) }
}

/** What a hand-in run's check process group is known by: the request whose record the run wrote, the stage worktree and its CHECKS commands. */
export interface HandInCheckRun { requestPath: string; worktree: string; commands: readonly string[] }

/**
 * Whether process group `group` still runs the work of the hand-in run `checkRun` describes. Once the run's group has
 * ended its number may name any group of the same user, so the group counts only while its leader, the process the
 * number names, runs one of the stage's CHECKS commands or the dependency setup inside the stage worktree and started no
 * earlier than the run's record was written. A group the process table cannot show to be that is not the run's. A
 * leader that shows only vitest's title runs a CHECKS command whose last command starts vitest, which bash ran in its
 * own place. No process is given a group's number while the group has members, so a group whose leader has exited, or
 * is a zombie, is still the group that leader started, and it counts while a member it left is such a process, as
 * vitest is after the bash that started it was killed.
 */
export function isHandInCheckGroup(group: number, checkRun: HandInCheckRun): boolean {
  return checkGroupJudgment(group, checkRun) === 'check'
}

/**
 * What isHandInCheckGroup decides about process group `group`, or `unknown` when ps could not list the host's processes,
 * which shows nothing about the group either way: a reader then keeps the claim, and nothing signals the group.
 */
export function checkGroupJudgment(group: number, checkRun: HandInCheckRun): 'check' | 'other' | 'unknown' {
  const recordWrittenAt = modifiedAt(handInRecordPath(checkRun.requestPath))
  const worktree = realPathOrUndefined(checkRun.worktree)
  if (recordWrittenAt === undefined || !worktree) return 'other'
  const processes = groupProcesses(group)
  if (!processes) return 'unknown'
  const running = processes.filter(entry => !entry.isZombie)
  const leader = running.find(entry => entry.pid === group)
  return (leader ? [leader] : running).some(entry => isCheckProcess(entry, checkRun, recordWrittenAt, worktree)) ? 'check' : 'other'
}

// Whether a process of the group runs one of the stage's CHECKS commands or the dependency setup inside the stage
// worktree, and started no earlier than the run's record was written; its working directory is read last, and only
// for a process whose command line is such a command.
function isCheckProcess(entry: ProcessEntry, checkRun: HandInCheckRun, recordWrittenAt: number, worktree: string): boolean {
  const startedAt = parseUtcProcessStart(entry.startedAt)
  if (startedAt === undefined || !isStartedSinceRecord(startedAt, recordWrittenAt)) return false
  const isCheck = isCheckCommandLine(entry.command, checkRun.commands) || isRetitledVitestCheck(entry.command, checkRun.commands)
  if (!isCheck && !isDependencySetupLine(entry.command, worktree)) return false
  const directory = workingDirectory(entry.pid)
  return directory !== undefined && isWithin(worktree, directory)
}

/**
 * The liveness of a stage claim a hand-in run took. A claim whose controller died lives while its check process group
 * runs, and so only while that group still runs the run's check, or while the process table cannot tell.
 */
export function handInClaimLiveness(claim: ControllerClaim, checkRun: HandInCheckRun): ClaimLiveness {
  const liveness = claimLiveness(claim)
  if (!liveness.alive || claim.checkPid === undefined) return liveness
  const controller = pidLiveness(claim.pid, claim.pidStart, 'Controller process')
  if (controller.alive) return liveness
  const judgment = checkGroupJudgment(claim.checkPid, checkRun)
  if (judgment === 'check') return liveness
  if (judgment === 'unknown') return { alive: true, reason: `${controller.reason}; process group ${claim.checkPid} runs, and ps could not list the processes that would show whether it runs this hand-in's check` }
  return { alive: false, reason: `${controller.reason}; process group ${claim.checkPid} runs, but no check of this hand-in` }
}

const GROUP_PROCESS = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/

/** Parses `ps -o pid=,pgid=,stat=,lstart=,command=` output into the processes of group `group`; a row that does not match is skipped. */
function parseGroupProcesses(output: string, group: number): Array<ProcessEntry & { isZombie: boolean }> {
  return output.split('\n').flatMap(line => {
    const match = GROUP_PROCESS.exec(line)
    return match && Number(match[2]) === group ? [{ pid: Number(match[1]), pgid: group, startedAt: match[4], command: match[5].trimEnd(), isZombie: match[3].startsWith('Z') }] : []
  })
}

// One listing of the host's processes, so the leader and the members are judged from the same moment; ps prints a start
// time that parses only in the C locale and UTC. Undefined when ps cannot give the listing.
function groupProcesses(group: number): Array<ProcessEntry & { isZombie: boolean }> | undefined {
  if (process.platform === 'win32') return []
  let output: string
  try { output = execFileSync('ps', ['-axww', '-o', 'pid=,pgid=,stat=,lstart=,command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 }) }
  catch { return undefined }
  return parseGroupProcesses(output, group)
}

const LSOF = '/usr/sbin/lsof'

// Linux shows a process's working directory as a link and lsof prints it on its `n` line; both fail once the process is
// gone or belongs to another user.
function workingDirectory(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') return readlinkSync(`/proc/${pid}/cwd`)
    const output = execFileSync(existsSync(LSOF) ? LSOF : 'lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return output.split('\n').find(line => line.startsWith('n'))?.slice(1)
  } catch { return undefined }
}

// ps shows a character it cannot print as an escape such as `\012` or `M-C`, or as `?`, so each run of such characters
// compares as one `?`, and a trailing one, like trailing blanks, not at all.
const UNPRINTABLE_SHOWN = /\\[0-7]{3}|M[-^].|[^\x20-\x7e]|\?/g
const COMMAND_SEPARATORS = [';', '&', '|', '\n']

/**
 * Whether a command line ps shows runs one of `commands` as a check runs it: `bash -lc <command>`, or the command after
 * the last `;`, `&`, `|` or line break once bash runs that in its own place, maybe under the interpreter its script names.
 */
function isCheckCommandLine(shown: string, commands: readonly string[]): boolean {
  const line = comparableCommandLine(shown)
  return commands.some(command => [command, lastCommand(command)].some(expected => isEndedBy(line, comparableCommandLine(expected))))
}

// vitest sets its process title to `node (vitest)`, which replaces the command line ps shows.
function isRetitledVitestCheck(shown: string, commands: readonly string[]): boolean {
  return VITEST_TITLE.test(comparableCommandLine(shown)) && commands.some(command => {
    const program = lastProgram(command)
    return program !== undefined && VITEST_SCRIPT.test(program)
  })
}

const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/
const PROGRAM_PREFIXES = new Set(['exec', 'env'])
const QUOTES = /^['"]+|['"]+$/g

// What the last command runs once bash hands it its own place: past variable assignments, `exec`, and `env` with its
// options; under node, the script node runs.
function lastProgram(command: string): string | undefined {
  const words = lastCommand(command).split(/\s+/).filter(Boolean).map(word => word.replace(QUOTES, ''))
  let index = 0
  while (index < words.length && (ASSIGNMENT_WORD.test(words[index]) || PROGRAM_PREFIXES.has(words[index]) || (words[index].startsWith('-') && words.slice(0, index).includes('env')))) index++
  const rest = words.slice(index)
  return nodeScript(rest) ?? rest[0]
}

function isEndedBy(line: string, command: string): boolean {
  return command !== '' && (line === command || line.endsWith(` ${command}`))
}

function lastCommand(command: string): string {
  const trimmed = command.trimEnd()
  const lastSeparator = Math.max(...COMMAND_SEPARATORS.map(separator => trimmed.lastIndexOf(separator)))
  return trimmed.slice(lastSeparator + 1).trim()
}

function comparableCommandLine(text: string): string {
  return text.replace(UNPRINTABLE_SHOWN, '?').replace(/\?+/g, '?').replace(/[\s?]+$/, '').trim()
}

// The dependency setup runs the worktree's own Prisma CLI under node: `<node> <CLI inside the worktree> generate`.
const DEPENDENCY_SETUP_LINE = /^\S+ (.+) generate$/

function isDependencySetupLine(shown: string, worktree: string): boolean {
  const cli = DEPENDENCY_SETUP_LINE.exec(shown)?.[1]
  return cli !== undefined && isWithin(worktree, cli)
}

function isWithin(directory: string, path: string): boolean {
  return path === directory || path.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`)
}

// ps shows a start time to the second.
function startOfSecond(epochMs: number): number {
  return Math.floor(epochMs / 1000) * 1000
}

/**
 * Whether a process ps shows started at `startedAt`, in whole seconds, started no earlier than a record written at
 * `recordWrittenAt`. Linux ps adds a process's start, counted from boot, to a boot time it reads in whole seconds, so it
 * may show a process about a second earlier than the clock that dated the record did; there a second earlier counts.
 */
export function isStartedSinceRecord(startedAt: number, recordWrittenAt: number, platform: NodeJS.Platform = process.platform): boolean {
  return startedAt >= startOfSecond(recordWrittenAt) - (platform === 'linux' ? 1000 : 0)
}

function modifiedAt(path: string): number | undefined {
  try { return statSync(path).mtimeMs } catch { return undefined }
}

function realPathOrUndefined(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}

function readJsonOrUndefined(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
