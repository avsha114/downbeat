import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import {
  CHECKS_AT_COMPLETE, HAND_IN_RETURNS, NOTHING_SAVED, checkFailedError, checkGroupJudgment, handInClaimLiveness, handInFinishedNotice, handInLockPath, handInRecordPath, isHandInCheckGroup, isHandInRequest, isSessionGone, isStartedSinceRecord,
  notCheckedError, readHandInRecord, returnedError, staleHandInClaimReason, takeHandInLock, takeHandInLockNow, verdictNotRecordedError, worktreeChangedError, writeHandInRecord, type HandInCheckRun, type HandInRecord,
} from './hand-in.js'
import { acquireRunLock, parseJournal } from './journal.js'
import { claimLiveness, isProcessGroupRunning, processStartTime } from './lib/process.js'
import { nativeTransport } from './native.js'
import { advanceNativeRequest } from './native-continuation.js'
import { advanceStage, blockInfraStop, clearClaim, endedCheckGroup, execute, prepare, reconcileRun, runHandIn, status, type CheckRunOptions, type HandInOutcome, type Run } from './runner.js'
import { DispatchPending, type Dispatch } from './transport.js'
import { completeWorker, fingerprint, readRequest, startWorker } from './workflow.js'
import { bindSupervisedWorker, callSupervisedWorker, readSupervisor, stopSupervisedWorker, supervisorRpc, type Supervisor } from './worker-owner.js'

const plugin = resolve('..')
const TSX_LOADER = resolve('node_modules/tsx/dist/loader.mjs')
const implemented = { complete: true, summary: 'Wrote value.txt' }
const reviewed = { complete: true, findings: [], resolved: [], summary: 'Verified value.txt' }
const QUIET: CheckRunOptions = { provision() {} }
// The stage worktree sits four levels below the checkout that holds the run directory, so a check can see whether any
// request of its run has a saved result yet.
const SAVED_STATE = '{ ls ../../../../.downbeat/runs/*/requests/*.json.complete >/dev/null 2>&1 && echo saved || echo unsaved; }'

const roots: string[] = []
const owners: Supervisor[] = []
const children: ChildProcess[] = []
const groups: number[] = []
const clients: Client[] = []

beforeEach(() => {
  const home = temporaryDirectory('downbeat-hand-in-home-')
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  vi.stubEnv('PATH', '/usr/bin:/bin')
  vi.stubEnv('CLAUDE_CODE_EXECPATH', undefined)
  vi.stubEnv('DOWNBEAT_CLAUDE_EXECUTABLE', undefined)
})
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const group of groups.splice(0)) killGroup(group)
  await Promise.allSettled(clients.splice(0).map(client => client.close()))
  await Promise.allSettled(owners.splice(0).map(owner => stopSupervisedWorker(owner, { kind: 'test-cleanup' })))
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  roots.push(directory)
  return directory
}

interface StageTask { root: string; runDir: string; profile: string; path: string; worktree: string; counter: string; secondCounter: string; support: string; command: string; engine: 'workflow' | 'serial' }

/**
 * A prepared run of one stage whose check appends a line to a counter file before it runs `check`; a `secondCheck`
 * runs after it as a second check with a counter of its own.
 */
async function stageTask(check: string, options: { engine?: 'workflow' | 'serial'; exclusive?: boolean; secondCheck?: string } = {}): Promise<StageTask> {
  const support = temporaryDirectory('downbeat-hand-in-support-')
  const counter = join(support, 'count')
  const secondCounter = join(support, 'count-second')
  const root = temporaryDirectory('downbeat-hand-in-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  const command = `${SAVED_STATE} >> ${counter}; ${check}`
  const plan = fixturePlan()
  plan.coreReviewer.mcp = []
  plan.stages[0].checks = [{ name: 'value', command, timeoutSec: 30, ...(options.exclusive ? { exclusive: true } : {}) }]
  if (options.secondCheck) plan.stages[0].checks.push({ name: 'second', command: `${SAVED_STATE} >> ${secondCounter}; ${options.secondCheck}`, timeoutSec: 30 })
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'fixture')
  const profile = join(root, 'profile')
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  const engine = options.engine ?? 'workflow'
  await execute(runDir, quietHost(nativeTransport(runDir, plugin, profile, {}, engine)))
  const [path] = requestPaths(runDir)
  return { root, runDir, profile, path, worktree: readRequest(path).dispatch.worktree, counter, secondCounter, support, command, engine }
}

function quietHost(transport: ReturnType<typeof nativeTransport>) {
  return { transport, provision() {}, progress() {} }
}

function requestPaths(runDir: string): string[] {
  return readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file))
}

function checkRuns(task: StageTask, counter = task.counter): string[] {
  return existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []
}

function writeValue(task: StageTask, content = '1\n'): void {
  writeFileSync(join(task.worktree, 'value.txt'), content)
}

async function bound(task: StageTask, path = task.path): Promise<{ handle: string; owner: Supervisor }> {
  const result = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string }
  const owner = readSupervisor(task.profile, 'implementer', result.handle)
  owners.push(owner)
  return { handle: result.handle, owner }
}

function complete(task: StageTask, handle: string, result: object = implemented, options: CheckRunOptions = QUIET) {
  return callSupervisedWorker(plugin, task.profile, 'implementer', handle, 'complete', { result }, options)
}

async function refusalOf(call: Promise<unknown>): Promise<string> {
  const message = await call.then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error))
  if (message === undefined) throw new Error('The call was expected to fail')
  return message
}

function stageEntry(task: StageTask) {
  return status(task.runDir).stages['1']
}

function implementerReceipts(task: StageTask, round: number) {
  return status(task.runDir).receipts.filter(receipt => receipt.stage === '1' && receipt.role === 'implementer' && receipt.round === round)
}

function editJournal(runDir: string, change: (run: Run) => void): void {
  const release = acquireRunLock(runDir, 5000)
  try {
    const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
    change(run)
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(run))
  } finally { release() }
}

async function until(isReached: () => boolean, description: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!isReached()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${description}`)
    await delay(25)
  }
}

function settlement(call: Promise<unknown>): { readonly isSettled: boolean } {
  const state = { isSettled: false }
  void call.then(() => { state.isSettled = true }, () => { state.isSettled = true })
  return state
}

const exitedProcessId = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))

function liveSleeper(): number {
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
  children.push(sleeper)
  if (sleeper.pid === undefined) throw new Error('The sleeper did not start')
  return sleeper.pid
}

/** Starts `command` as the leader of a process group of its own, which the test's cleanup kills whole. */
function startedGroup(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): number {
  const leader = spawn(command, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: 'ignore' })
  leader.unref()
  if (leader.pid === undefined) throw new Error(`${command} did not start`)
  groups.push(leader.pid)
  return leader.pid
}

// ESRCH: the group has ended already; EPERM: only zombies are left in it, as macOS answers for such a group.
function killGroup(group: number): void {
  try { process.kill(-group, 'SIGKILL') }
  catch (error) { if (!['ESRCH', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))) throw error }
}

// A stage check that waits two minutes in a run whose environment sets HOLD_ABANDONED_CHECK, as a check a dead owner left
// running does, and otherwise passes once value.txt exists.
const HOLDING_CHECK = 'test -z "$HOLD_ABANDONED_CHECK" || sleep 120; test -f value.txt'

/** Starts the stage's check in its worktree as the owner's run of it would, held until the test's cleanup kills it. */
async function abandonedCheck(task: StageTask): Promise<number> {
  const runsBefore = checkRuns(task).length
  const group = startedGroup('bash', ['-lc', task.command], task.worktree, { HOLD_ABANDONED_CHECK: '1' })
  await until(() => checkRuns(task).length > runsBefore, 'the abandoned check started')
  return group
}

function failedErrorText(name: string, command: string, log: string, results: string, returnNumber: number): string {
  return `CHECK FAILED, NOTHING SAVED: check "${name}" (${command}) failed; log: ${log}; ${results}. Return ${returnNumber} of 3.\nNothing was saved and this request is still yours: do not stop and do not return a continuation. Read the end of the log, fix the cause and call complete again; call complete with complete:false and the conflict only when the failure also happens at DIFF BASE or needs a file you do not own. After return 3 the next failing result is saved and charged as a repair round.`
}

function changedErrorText(returnNumber: number): string {
  return `WORKTREE CHANGED, NOTHING SAVED: the worktree changed while complete ran the checks. Return ${returnNumber} of 3.\nNothing was saved. If you are still editing, finish first; if a check changes files, the next run checks the changed tree. Call complete again.`
}

const FAILS_WITHOUT_VALUE = 'test -f value.txt || { echo "Tests  1 failed (1)"; exit 1; }'

describe('the fixed texts and numbers of a hand-in', () => {
  it('hands back at most three runs and marks every error that saves nothing', () => {
    expect(HAND_IN_RETURNS).toBe(3)
    expect(NOTHING_SAVED).toBe('NOTHING SAVED')
  })

  it('builds the failed, changed and not-checked errors word for word', () => {
    expect(checkFailedError({ name: 'suite', command: 'npm test', log: '/runs/1-g0-r0-check-0.log.returned-2', results: 'results: Tests 2 failed' }, 2)).toBe(failedErrorText('suite', 'npm test', '/runs/1-g0-r0-check-0.log.returned-2', 'results: Tests 2 failed', 2))
    expect(checkFailedError({ name: 'suite', command: 'npm test', log: '/runs/log.returned-1' }, 1)).toBe('CHECK FAILED, NOTHING SAVED: check "suite" (npm test) failed; log: /runs/log.returned-1. Return 1 of 3.\nNothing was saved and this request is still yours: do not stop and do not return a continuation. Read the end of the log, fix the cause and call complete again; call complete with complete:false and the conflict only when the failure also happens at DIFF BASE or needs a file you do not own. After return 3 the next failing result is saved and charged as a repair round.')
    expect(worktreeChangedError(3)).toBe(changedErrorText(3))
    expect(notCheckedError('Run is already owned by process 42')).toBe('NOT CHECKED, NOTHING SAVED: the checks could not start: Run is already owned by process 42.\nNothing was saved or counted. Call complete again.')
    expect(verdictNotRecordedError('ENOSPC: no space left on device, write')).toBe('NOT CHECKED, NOTHING SAVED: the checks ran, but their verdict could not be recorded: ENOSPC: no space left on device, write.\nNothing was saved or counted. Call complete again.')
    expect(returnedError({ at: 'now', tree: 't', reason: 'changed' }, 2)).toBe(changedErrorText(2))
    for (const error of [checkFailedError({ name: 'a', command: 'b', log: 'c' }, 1), worktreeChangedError(1), notCheckedError('x'), verdictNotRecordedError('x')]) expect(error.split('\n')[0]).toContain('NOTHING SAVED')
  })

  it('builds the bind line and the stale hand-in claim reason word for word', () => {
    expect(CHECKS_AT_COMPLETE).toBe('CHECKS AT COMPLETE: complete runs every CHECKS command on your tree before it saves your result. Do not run a CHECKS command only to see all of it pass. Before you call complete, run the tests you add or change and the tests your edits can break, and every CHECKS command that runs no tests (a type check, a lint, a validator); when those tests are all a CHECKS command selects, run that command. When complete returns an error whose first line contains NOTHING SAVED, nothing was saved and the request is still yours: that error is not a reason to stop. If a check failed, fix the cause and call complete again; when the failing test passes if you run it alone and nothing you changed explains the failure, call complete again without a change. Call complete with complete:false and the conflict only when the failure also happens at DIFF BASE or needs a file you do not own. After the third return the next failing result is saved and charged as a repair round.')
    expect(staleHandInClaimReason('Controller process 7 no longer exists')).toBe("Stale hand-in claim released: Controller process 7 no longer exists. Its check run died; the request's hand-in record decides what the pass does next.")
  })

  it('builds the notice of a hand-in finished from its record word for word', () => {
    expect(handInFinishedNotice('2', 'a'.repeat(32), 'returned')).toBe(`downbeat: stage 2: hand-in of request ${'a'.repeat(32)} finished from its record (returned)`)
  })
})

describe('which requests hand in', () => {
  const request = (role: Dispatch['role'], stage?: string): { dispatch: Dispatch } => ({
    dispatch: { role, model: 'opus', effort: 'high', worktree: '/w', prompt: 'p', mcp: [], ...(stage ? { controller: { runDir: '/runs/r', stage, planHash: 'a'.repeat(64), generation: 0, round: 0 } } : {}) },
  })

  it('is an implementer request with controller scope outside the integration gate', () => {
    expect(isHandInRequest(request('implementer', '1'))).toBe(true)
    expect(isHandInRequest(request('implementer', 'second'))).toBe(true)
  })

  it('is no integration repair, no reviewer and no request without controller scope', () => {
    expect(isHandInRequest(request('implementer', '_integration'))).toBe(false)
    for (const role of ['correctness', 'gap-hunt', 'user-experience'] as const) expect(isHandInRequest(request(role, '1')), role).toBe(false)
    expect(isHandInRequest(request('implementer'))).toBe(false)
  })
})

describe('the hand-in record', () => {
  const record = (overrides: Partial<HandInRecord> = {}): HandInRecord => ({ version: 1, owner: { token: 'a'.repeat(32), pid: 4242 }, tree: 'tree', result: implemented, state: 'running', returned: [], ...overrides })

  it('reads back what was written beside the request, under a name no request reader takes for a request', () => {
    const path = join(temporaryDirectory('downbeat-record-'), `${'f'.repeat(32)}.json`)
    const written = record({ state: 'returned', returned: [{ at: 'now', tree: 'tree', reason: 'failed', check: { name: 'n', command: 'c', log: 'l.returned-1' } }] })
    writeHandInRecord(path, written)
    expect(handInRecordPath(path)).toBe(`${path}.handin`)
    expect(handInRecordPath(path).endsWith('.json')).toBe(false)
    expect(readHandInRecord(path)).toEqual(written)
  })

  it('reads a missing, unreadable, malformed or other-version record as no record', () => {
    const path = join(temporaryDirectory('downbeat-record-'), `${'f'.repeat(32)}.json`)
    expect(readHandInRecord(path)).toBeUndefined()
    for (const content of ['{', '[]', JSON.stringify({ ...record(), version: 2 }), JSON.stringify({ ...record(), state: 'done' }), JSON.stringify(record({ state: 'failed' })),
      JSON.stringify(record({ state: 'passed', failure: { error: 'x' } })), JSON.stringify(record({ returned: [{ at: 'now', tree: 't', reason: 'failed' }] }))]) {
      writeFileSync(handInRecordPath(path), content)
      expect(readHandInRecord(path), content).toBeUndefined()
    }
  })
})

describe('whether a hand-in\'s session is gone', () => {
  it('is gone without a supervisor, once it ended, once a stop names its handle or once its process is dead', () => {
    const path = join(temporaryDirectory('downbeat-session-'), `${'e'.repeat(32)}.json`)
    expect(isSessionGone(path)).toBe(true)
    writeFileSync(`${path}.supervisor`, JSON.stringify({ handle: 'h'.repeat(48), pid: process.pid }))
    expect(isSessionGone(path)).toBe(false)
    writeFileSync(`${path}.worker-stopped`, JSON.stringify({ handle: 'other' }))
    expect(isSessionGone(path)).toBe(false)
    writeFileSync(`${path}.worker-stopped`, JSON.stringify({ handle: 'h'.repeat(48) }))
    expect(isSessionGone(path)).toBe(true)
    rmSync(`${path}.worker-stopped`)
    writeFileSync(`${path}.ended`, '{}')
    expect(isSessionGone(path)).toBe(true)
    rmSync(`${path}.ended`)
    writeFileSync(`${path}.supervisor`, JSON.stringify({ handle: 'h'.repeat(48), pid: exitedProcessId() }))
    expect(isSessionGone(path)).toBe(true)
  })
})

describe('whether a process group still runs a hand-in run\'s check', () => {
  const held = { HOLD_ABANDONED_CHECK: '1' }

  /** A hand-in run whose record was just written beside its request, with an empty worktree and a directory outside it. */
  function checkRun(commands: string[] = [HOLDING_CHECK]): HandInCheckRun & { outside: string } {
    const outside = realpathSync(temporaryDirectory('downbeat-check-group-'))
    const worktree = join(outside, 'worktree')
    mkdirSync(worktree)
    const requestPath = join(outside, `${'d'.repeat(32)}.json`)
    writeFileSync(handInRecordPath(requestPath), '{}')
    return { requestPath, worktree, commands, outside }
  }

  // ps exits non-zero when no process has the pid.
  function shownCommand(pid: number): string | undefined {
    try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined }
    catch { return undefined }
  }

  it('is a group whose leader runs a CHECKS command through bash in the worktree, started after the record', () => {
    const run = checkRun()
    expect(isHandInCheckGroup(startedGroup('bash', ['-lc', HOLDING_CHECK], run.worktree, held), run)).toBe(true)
  })

  it('is a group whose leader is the last command of a CHECKS command, which bash runs in its own place', async () => {
    const run = checkRun(['true\nsleep 61'])
    const group = startedGroup('bash', ['-lc', 'true\nsleep 61'], run.worktree)
    await until(() => shownCommand(group) === 'sleep 61', 'bash ran the last command in its own place')
    expect(isHandInCheckGroup(group, run)).toBe(true)
  })

  it('is a group whose leader runs the dependency setup of the worktree', () => {
    const run = checkRun()
    const cli = join(run.worktree, 'node_modules', 'prisma', 'build', 'index.js')
    mkdirSync(dirname(cli), { recursive: true })
    writeFileSync(cli, 'setTimeout(() => {}, 60000)\n')
    expect(isHandInCheckGroup(startedGroup(process.execPath, [cli, 'generate'], run.worktree), run)).toBe(true)
  })

  it('is no group whose leader runs a CHECKS command outside the worktree, as another run\'s check does', () => {
    const run = checkRun()
    expect(isHandInCheckGroup(startedGroup('bash', ['-lc', HOLDING_CHECK], run.outside, held), run)).toBe(false)
  })

  it('is no group whose leader started before the record was written', () => {
    const run = checkRun()
    const group = startedGroup('bash', ['-lc', HOLDING_CHECK], run.worktree, held)
    const writtenLater = new Date(Date.now() + 5000)
    utimesSync(handInRecordPath(run.requestPath), writtenLater, writtenLater)
    expect(isHandInCheckGroup(group, run)).toBe(false)
  })

  it('counts a leader started in the second before the record as started since it only where Linux ps may show it that early', () => {
    const written = Date.parse('2026-11-12T10:00:00.400Z')
    const shown = (time: string) => Date.parse(`2026-11-12T${time}.000Z`)
    expect(isStartedSinceRecord(shown('10:00:00'), written, 'darwin')).toBe(true)
    expect(isStartedSinceRecord(shown('09:59:59'), written, 'darwin')).toBe(false)
    expect(isStartedSinceRecord(shown('09:59:59'), written, 'linux')).toBe(true)
    expect(isStartedSinceRecord(shown('09:59:58'), written, 'linux')).toBe(false)
  })

  it('is no group whose leader runs anything else in the worktree', () => {
    const run = checkRun()
    expect(isHandInCheckGroup(startedGroup('sleep', ['60'], run.worktree), run)).toBe(false)
  })

  const LEFT_CHECK = 'sleep 61'

  // The command lines of the group's processes; ps shows a process that has not yet run its command as its parent.
  function groupCommands(group: number): string[] {
    return execFileSync('ps', ['-axww', '-o', 'pgid=,command='], { encoding: 'utf8' }).split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      return match && Number(match[1]) === group ? [match[2].trim()] : []
    })
  }

  /** A group whose leader exits at once, leaving `member` running on in `directory`. */
  async function leaderlessGroup(directory: string, member = LEFT_CHECK): Promise<number> {
    const group = startedGroup('bash', ['-lc', `${member} & exit 0`], directory)
    await until(() => shownCommand(group) === undefined, 'the group leader exited')
    await until(() => groupCommands(group).includes(member), 'the member ran its command')
    expect(isProcessGroupRunning(group)).toBe(true)
    return group
  }

  // Perl forks the leader and never reaps it, so the group's leader stays a zombie beside the member it left.
  const ZOMBIE_LEADER = 'my $leader = fork(); if ($leader == 0) { setpgrp(0, 0); if (fork() == 0) { exec(@ARGV) } exit 0 } $| = 1; print "$leader\n"; sleep 60'

  async function zombieLedGroup(directory: string, member: string[]): Promise<number> {
    const parent = spawn('/usr/bin/perl', ['-e', ZOMBIE_LEADER, ...member], { cwd: directory, stdio: ['ignore', 'pipe', 'inherit'] })
    children.push(parent)
    const group = await new Promise<number>(resolve => parent.stdout!.once('data', data => resolve(Number(String(data).trim()))))
    groups.push(group)
    await until(() => shownCommand(group)?.includes('defunct') === true || shownCommand(group) === '(perl)', 'the group leader became a zombie')
    await until(() => groupCommands(group).includes(member.join(' ')), 'the member ran its command')
    return group
  }

  it('is a group whose leader exited, or is a zombie, while a member it left runs a CHECKS command in the worktree, started after the record', async () => {
    const run = checkRun([LEFT_CHECK])
    expect(isHandInCheckGroup(await leaderlessGroup(run.worktree), run), 'a check whose bash was killed lost its claim while vitest ran on').toBe(true)
    expect(isHandInCheckGroup(await zombieLedGroup(run.worktree, ['sleep', '61']), run), 'a zombie leader hid the check it left').toBe(true)
  })

  it('is no group whose leader exited when the members it left run no CHECKS command, run outside the worktree or started before the record', async () => {
    const run = checkRun([LEFT_CHECK])
    expect(isHandInCheckGroup(await leaderlessGroup(run.worktree, 'sleep 62'), run), 'a later group of the number, such as a dev server, counted as the check').toBe(false)
    expect(isHandInCheckGroup(await leaderlessGroup(run.outside), run)).toBe(false)
    const earlier = await leaderlessGroup(run.worktree)
    const writtenLater = new Date(Date.now() + 5000)
    utimesSync(handInRecordPath(run.requestPath), writtenLater, writtenLater)
    expect(isHandInCheckGroup(earlier, run)).toBe(false)
  })

  it('keeps a dead hand-in claim, and signals nothing, while ps cannot list the processes that would show what its group runs', async () => {
    const run = checkRun()
    const group = startedGroup('sleep', ['60'], run.worktree)
    const claim = { token: 'c'.repeat(32), pid: exitedProcessId(), checkPid: group }
    expect(handInClaimLiveness(claim, run).alive).toBe(false)
    vi.stubEnv('PATH', temporaryDirectory('downbeat-no-ps-'))
    expect(checkGroupJudgment(group, run)).toBe('unknown')
    expect(handInClaimLiveness(claim, run)).toMatchObject({ alive: true, reason: expect.stringContaining('ps could not list the processes') })
    expect(await endedCheckGroup(group, run)).toMatch(/^ps could not list the processes that would show whether process group \d+ still runs the check/)
    vi.stubEnv('PATH', '/usr/bin:/bin')
    expect(isProcessGroupRunning(group), 'a group ps could not show was signalled').toBe(true)
  })

  it('kills a group whose leader exited when a member it left runs the check, and leaves one whose members run something else', async () => {
    const run = checkRun([LEFT_CHECK])
    const other = await leaderlessGroup(run.worktree, 'sleep 62')
    expect(await endedCheckGroup(other, run)).toBe(true)
    expect(isProcessGroupRunning(other), 'a group running no check of the hand-in was killed').toBe(true)
    const check = await leaderlessGroup(run.worktree)
    expect(await endedCheckGroup(check, run)).toBe(true)
    expect(isProcessGroupRunning(check), 'the check a killed bash left was not killed').toBe(false)
  }, 30_000)

  // A stand-in for vitest in `directory` that names its process as vitest does; ps then shows only that title.
  function retitledVitest(directory: string): string {
    const bin = join(directory, 'node_modules', '.bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'vitest'), `#!${process.execPath}\nprocess.title = 'node (vitest)'\nsetTimeout(() => {}, 60000)\n`, { mode: 0o755 })
    return './node_modules/.bin/vitest run --maxWorkers=2 foo.test.ts'
  }

  it('is a group whose leader is a vitest check that bash ran in its own place, shown only by vitest\'s title', async () => {
    const run = checkRun()
    const command = retitledVitest(run.worktree)
    const group = startedGroup('bash', ['-lc', command], run.worktree)
    await until(() => shownCommand(group) === 'node (vitest)', 'the check showed only vitest\'s title')
    const vitestRun = { ...run, commands: [command] }
    expect(isHandInCheckGroup(group, vitestRun), 'an abandoned vitest check was not recognized').toBe(true)
    expect(await endedCheckGroup(group, vitestRun)).toBe(true)
    expect(isProcessGroupRunning(group)).toBe(false)
  }, 30_000)

  it('is no vitest-titled group outside the worktree, started before the record, or beside CHECKS that start no vitest', async () => {
    const run = checkRun()
    const command = retitledVitest(run.worktree)
    retitledVitest(run.outside)
    const [inside, outside] = [run.worktree, run.outside].map(cwd => startedGroup('bash', ['-lc', command], cwd))
    await until(() => [inside, outside].every(group => shownCommand(group) === 'node (vitest)'), 'both checks showed only vitest\'s title')
    const vitestRun = { ...run, commands: [command] }
    expect(isHandInCheckGroup(outside, vitestRun)).toBe(false)
    expect(isHandInCheckGroup(inside, { ...run, commands: [HOLDING_CHECK] })).toBe(false)
    expect(isHandInCheckGroup(inside, { ...run, commands: [`echo ${command}`] })).toBe(false)
    const writtenLater = new Date(Date.now() + 5000)
    utimesSync(handInRecordPath(run.requestPath), writtenLater, writtenLater)
    expect(isHandInCheckGroup(inside, vitestRun)).toBe(false)
  }, 30_000)

  for (const [form, command] of [
    ['node', `${process.execPath} ./node_modules/.bin/vitest run --maxWorkers=2 foo.test.ts`],
    ['exec', 'exec ./node_modules/.bin/vitest run --maxWorkers=2 foo.test.ts'],
    ['env', 'env CI=1 ./node_modules/.bin/vitest run --maxWorkers=2 foo.test.ts'],
  ] as const) {
    it(`is a group whose leader is a vitest check that starts vitest through ${form}, shown only by vitest's title`, async () => {
      const run = checkRun()
      retitledVitest(run.worktree)
      const group = startedGroup('bash', ['-lc', command], run.worktree)
      await until(() => shownCommand(group) === 'node (vitest)', 'the check showed only vitest\'s title')
      expect(isHandInCheckGroup(group, { ...run, commands: [command] }), 'an abandoned vitest check was not recognized').toBe(true)
    }, 30_000)
  }

  it('leaves a group that runs no check of the hand-in unsignalled and kills one that does', async () => {
    const run = checkRun()
    const unrelated = startedGroup('sleep', ['60'], run.outside)
    expect(await endedCheckGroup(unrelated, run)).toBe(true)
    expect(isProcessGroupRunning(unrelated), 'an unrelated process group was killed').toBe(true)
    const check = startedGroup('bash', ['-lc', HOLDING_CHECK], run.worktree, held)
    expect(await endedCheckGroup(check, run)).toBe(true)
    expect(isProcessGroupRunning(check)).toBe(false)
  })
})

describe('the hand-in lock', () => {
  const RACING_TAKER = [
    'const [modulePath, requestPath, startAt] = process.argv.slice(2)',
    'const { takeHandInLockNow } = await import(modulePath)',
    'while (Date.now() < Number(startAt)) {}',
    "process.stdout.write(takeHandInLockNow(requestPath) ? 'held' : 'refused')",
    'setTimeout(() => {}, 1500)',
  ].join('\n')

  // Hands the taker the dead holder's record on its first read of the lock, after a rival has already taken the lock
  // over, as another taker would between that read and this taker's next step.
  const RIVAL_TAKES_OVER_AFTER_FIRST_READ = [
    "import { createRequire, syncBuiltinESMExports } from 'node:module'",
    "const fs = createRequire(import.meta.url)('node:fs')",
    'const read = fs.readFileSync',
    'let hasTakenOver = false',
    'fs.readFileSync = function (path, ...rest) {',
    '  const content = read.call(this, path, ...rest)',
    '  if (!hasTakenOver && path === process.env.DOWNBEAT_TEST_LOCK_PATH) {',
    '    hasTakenOver = true',
    '    fs.unlinkSync(path)',
    '    fs.writeFileSync(path, process.env.DOWNBEAT_TEST_RIVAL_RECORD)',
    '  }',
    '  return content',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
  const SINGLE_TAKER = [
    'const [modulePath, requestPath] = process.argv.slice(2)',
    'const { takeHandInLockNow } = await import(modulePath)',
    "process.stdout.write(takeHandInLockNow(requestPath) ? 'held' : 'refused')",
  ].join('\n')

  function lockedBy(path: string, holder: object): void {
    writeFileSync(handInLockPath(path), JSON.stringify(holder))
  }

  it('is never taken from a live holder, and a waiter takes it once that holder has died', async () => {
    const path = join(temporaryDirectory('downbeat-lock-'), `${'d'.repeat(32)}.json`)
    const holder = liveSleeper()
    lockedBy(path, { token: 'live-holder', pid: holder, pidStart: processStartTime(holder) })
    expect(takeHandInLockNow(path)).toBeUndefined()
    const waiter = takeHandInLock(path, 20)
    const waiting = settlement(waiter)
    await delay(400)
    expect(waiting.isSettled).toBe(false)
    expect(JSON.parse(readFileSync(handInLockPath(path), 'utf8')).token).toBe('live-holder')
    process.kill(holder, 'SIGKILL')
    const { lock, hasWaited } = await waiter
    expect(hasWaited).toBe(true)
    expect(JSON.parse(readFileSync(handInLockPath(path), 'utf8'))).toMatchObject({ pid: process.pid })
    lock.release()
    expect(existsSync(handInLockPath(path))).toBe(false)
  })

  // Lets the holder go right after the taker read its lock, as a holder of a few milliseconds does while the taker still
  // asks whether that holder lives.
  const HOLDER_LETS_GO_AFTER_READ = [
    "import { createRequire, syncBuiltinESMExports } from 'node:module'",
    "const fs = createRequire(import.meta.url)('node:fs')",
    'const read = fs.readFileSync',
    'let hasLetGo = false',
    'fs.readFileSync = function (path, ...rest) {',
    '  const content = read.call(this, path, ...rest)',
    "  if (!hasLetGo && String(content).includes('quick-holder')) {",
    '    hasLetGo = true',
    '    fs.unlinkSync(process.env.DOWNBEAT_TEST_LOCK_PATH)',
    '  }',
    '  return content',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
  const WAITING_TAKER = [
    'const [modulePath, requestPath] = process.argv.slice(2)',
    'const { takeHandInLock } = await import(modulePath)',
    'const { lock, hasWaited, heldSince } = await takeHandInLock(requestPath, 20)',
    'lock.release()',
    'process.stdout.write(JSON.stringify({ hasWaited, heldSince: heldSince ?? null }))',
  ].join('\n')

  it('dates a wait from when its holder took the lock, even when that holder lets go while the taker asks whether it lives', () => {
    const directory = temporaryDirectory('downbeat-lock-quick-holder-')
    const path = join(directory, `${'e'.repeat(32)}.json`)
    const [interleave, taker] = [join(directory, 'holder-lets-go.mjs'), join(directory, 'waiting-taker.mjs')]
    writeFileSync(interleave, HOLDER_LETS_GO_AFTER_READ)
    writeFileSync(taker, WAITING_TAKER)
    const holder = liveSleeper()
    lockedBy(path, { token: 'quick-holder', pid: holder, pidStart: processStartTime(holder) })
    const takenAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
    utimesSync(handInLockPath(path), takenAt, takenAt)
    const answer = execFileSync(process.execPath, ['--import', TSX_LOADER, '--import', pathToFileURL(interleave).href, taker, pathToFileURL(resolve('hand-in.ts')).href, path], {
      encoding: 'utf8', env: { ...process.env, DOWNBEAT_TEST_LOCK_PATH: handInLockPath(path) },
    })
    expect(JSON.parse(answer), 'a holder that let go during the liveness check left the wait undated').toEqual({ hasWaited: true, heldSince: takenAt.getTime() })
  }, 30_000)

  it('takes over a lock that does not parse, and a release leaves another taker\'s lock alone', () => {
    const path = join(temporaryDirectory('downbeat-lock-'), `${'d'.repeat(32)}.json`)
    writeFileSync(handInLockPath(path), '{')
    const first = takeHandInLockNow(path)
    expect(first).toBeDefined()
    lockedBy(path, { token: 'someone-else', pid: process.pid })
    first?.release()
    expect(JSON.parse(readFileSync(handInLockPath(path), 'utf8')).token).toBe('someone-else')
  })

  it('leaves a rival\'s lock in place when the rival took over the dead holder\'s lock after this taker read it', () => {
    const directory = temporaryDirectory('downbeat-lock-interleave-')
    const path = join(directory, `${'c'.repeat(32)}.json`)
    const [interleave, taker] = [join(directory, 'rival-takes-over.mjs'), join(directory, 'single-taker.mjs')]
    writeFileSync(interleave, RIVAL_TAKES_OVER_AFTER_FIRST_READ)
    writeFileSync(taker, SINGLE_TAKER)
    lockedBy(path, { token: 'dead-holder', pid: exitedProcessId() })
    const rival = JSON.stringify({ token: 'rival', pid: process.pid, pidStart: processStartTime(process.pid) })
    const answer = execFileSync(process.execPath, ['--import', TSX_LOADER, '--import', pathToFileURL(interleave).href, taker, pathToFileURL(resolve('hand-in.ts')).href, path], {
      encoding: 'utf8', env: { ...process.env, DOWNBEAT_TEST_LOCK_PATH: handInLockPath(path), DOWNBEAT_TEST_RIVAL_RECORD: rival },
    })
    expect(answer).toBe('refused')
    expect(readFileSync(handInLockPath(path), 'utf8')).toBe(rival)
  }, 30_000)

  it('is held by exactly one of several takers that race for one dead holder\'s lock', async () => {
    const directory = temporaryDirectory('downbeat-lock-race-')
    const taker = join(directory, 'racing-taker.mjs')
    writeFileSync(taker, RACING_TAKER)
    for (let round = 0; round < 3; round++) {
      const path = join(directory, `${String(round).repeat(32)}.json`)
      lockedBy(path, { token: 'dead-holder', pid: exitedProcessId() })
      const startAt = Date.now() + 2000
      const outputs = await Promise.all(Array.from({ length: 6 }, () => new Promise<string>((done, reject) => {
        const child = spawn(process.execPath, ['--import', TSX_LOADER, taker, pathToFileURL(resolve('hand-in.ts')).href, path, String(startAt)], { stdio: ['ignore', 'pipe', 'inherit'] })
        children.push(child)
        let output = ''
        child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
        child.once('error', reject)
        child.once('exit', () => done(output))
      })))
      expect(outputs.filter(output => output === 'held'), `round ${round}: ${outputs.join(', ')}`).toHaveLength(1)
      expect(outputs.filter(output => output === 'refused')).toHaveLength(5)
    }
  }, 60_000)
})

describe('a hand-in that passes', () => {
  it('runs every check once before the result is saved, then saves it and hands the first reviewer the gate evidence of that run', async () => {
    const task = await stageTask('test -f value.txt', { secondCheck: 'grep -q 1 value.txt' })
    const { handle } = await bound(task)
    writeValue(task)
    const continuation = await complete(task, handle) as { status: string; next: { id: string; role: string; round: number } }
    expect(continuation).toMatchObject({ completed: readRequest(task.path).id, status: 'next', next: { role: 'correctness', round: 0 } })
    expect(Object.keys(continuation)).toEqual(['stage', 'completed', 'planHash', 'generation', 'status', 'next', 'reason'])
    expect(checkRuns(task)).toEqual(['unsaved'])
    expect(checkRuns(task, task.secondCounter)).toEqual(['unsaved'])
    expect(Object.keys(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')))).toEqual(['result', 'treeHash', 'durationMs'])
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'passed', tree: fingerprint(task.worktree), result: implemented, returned: [] })
    expect(stageEntry(task)).toMatchObject({ checksPassed: true, checkedTree: fingerprint(task.worktree) })
    expect(stageEntry(task).claim).toBeUndefined()
    const reviewer = readRequest(join(task.runDir, 'requests', `${continuation.next.id}.json`))
    expect(reviewer.dispatch.prompt).toContain(`GATE: the controller ran every CHECKS command on exactly the tree you review, and each exited 0. Their logs, in CHECKS order:\n${join(task.runDir, '1-g0-r0-check-0.log')} (`)
    expect(reviewer.dispatch.prompt).toContain(`\n${join(task.runDir, '1-g0-r0-check-1.log')} (`)
    expect(existsSync(handInLockPath(task.path))).toBe(false)
  }, 60_000)

  it('saves a serial request\'s result after its checks and answers the completion, and the next pass runs no check again', async () => {
    const task = await stageTask('test -f value.txt', { engine: 'serial' })
    const { handle } = await bound(task)
    writeValue(task)
    expect(await complete(task, handle)).toEqual({ completed: readRequest(task.path).id })
    expect(checkRuns(task)).toEqual(['unsaved'])
    await execute(task.runDir, quietHost(nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')))
    expect(checkRuns(task)).toEqual(['unsaved'])
    const reviewer = requestPaths(task.runDir).map(path => readRequest(path)).find(request => request.dispatch.role === 'correctness')
    expect(reviewer?.dispatch.prompt).toContain(join(task.runDir, '1-g0-r0-check-0.log'))
    expect(stageEntry(task)).toMatchObject({ checksPassed: true })
  }, 60_000)

  it('saves the result while the run still holds the stage claim, and gives the claim up before the continuation starts', async () => {
    const task = await stageTask('test -f value.txt')
    const observations = join(task.support, 'claim-at-save.jsonl')
    const observer = join(task.support, 'observe-claim.mjs')
    writeFileSync(observer, [
      "import { appendFileSync, readFileSync } from 'node:fs'",
      "import { createRequire, syncBuiltinESMExports } from 'node:module'",
      "const fs = createRequire(import.meta.url)('node:fs')",
      'const write = fs.writeFileSync',
      'fs.writeFileSync = function (file, ...rest) {',
      "  if (typeof file === 'string' && file.endsWith('.json.complete')) {",
      "    const run = JSON.parse(readFileSync(process.env.DOWNBEAT_TEST_RUN_JOURNAL, 'utf8'))",
      "    appendFileSync(process.env.DOWNBEAT_TEST_CLAIM_LOG, JSON.stringify(run.stages['1'].claim ?? null) + '\\n')",
      '  }',
      '  return write.call(this, file, ...rest)',
      '}',
      'syncBuiltinESMExports()',
    ].join('\n'))
    vi.stubEnv('NODE_OPTIONS', `${process.env.NODE_OPTIONS ?? ''} --import=${JSON.stringify(observer)}`)
    vi.stubEnv('DOWNBEAT_TEST_CLAIM_LOG', observations)
    vi.stubEnv('DOWNBEAT_TEST_RUN_JOURNAL', join(task.runDir, 'run.json'))
    const { handle } = await bound(task)
    writeValue(task)
    const continuation = await complete(task, handle)
    const claims = readFileSync(observations, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    expect(claims).toEqual([expect.objectContaining({ token: readHandInRecord(task.path)?.owner.token, pid: process.pid })])
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(stageEntry(task).claim).toBeUndefined()
  }, 60_000)
})

describe('a hand-in whose check fails', () => {
  it('hands the failure back with nothing saved and the request still the session\'s, keeps the failing log, and saves the fixed tree on the next complete', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE)
    const { handle, owner } = await bound(task)
    const message = await refusalOf(complete(task, handle))
    const kept = join(task.runDir, '1-g0-r0-check-0.log.returned-1')
    expect(message).toBe(failedErrorText('value', task.command, kept, 'results: Tests 1 failed (1)', 1))
    expect(['.complete', '.ended'].filter(suffix => existsSync(`${task.path}${suffix}`))).toEqual([])
    expect(await supervisorRpc(owner, 'describe')).toMatchObject({ handle })
    const run = status(task.runDir)
    expect(run.stages['1']).toMatchObject({ requestId: readRequest(task.path).id, status: 'running', review: { rounds: 0 } })
    expect(run.stages['1'].generation ?? 0).toBe(0)
    expect(run.active['1']).toBe('implementer')
    for (const field of ['checkError', 'failedTree', 'claim'] as const) expect(run.stages['1'][field], field).toBeUndefined()
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'returned', returned: [{ reason: 'failed', tree: fingerprint(task.worktree), check: { name: 'value', log: kept, results: 'results: Tests 1 failed (1)' } }] })

    writeValue(task)
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(implementerReceipts(task, 0)).toHaveLength(1)
    expect(checkRuns(task)).toEqual(['unsaved', 'unsaved'])
    expect(readFileSync(kept, 'utf8')).toMatch(/\nTests {2}1 failed \(1\)\n[\s\S]*\nerror: Check exited with 1\n$/)
    expect(readFileSync(join(task.runDir, '1-g0-r0-check-0.log'), 'utf8')).toMatch(/\nerror: none\n$/)
  }, 60_000)

  it('stops at the first failing command, as the stage loop\'s checks do', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE, { secondCheck: 'true' })
    const { handle } = await bound(task)
    expect(await refusalOf(complete(task, handle))).toContain('check "value"')
    expect(checkRuns(task)).toEqual(['unsaved'])
    expect(checkRuns(task, task.secondCounter)).toEqual([])
  }, 60_000)

  it('runs the checks again for a complete with the same result on the unchanged tree after a return, and counts it', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE)
    const { handle } = await bound(task)
    expect(await refusalOf(complete(task, handle))).toContain('Return 1 of 3.')
    expect(await refusalOf(complete(task, handle))).toContain('Return 2 of 3.')
    expect(checkRuns(task)).toHaveLength(2)
    expect(readHandInRecord(task.path)?.returned.map(entry => entry.check?.log)).toEqual([1, 2].map(number => join(task.runDir, `1-g0-r0-check-0.log.returned-${number}`)))
  }, 60_000)

  it('hands back three failures and saves the fourth without running the checks again, opening repair round 1 with the check failure', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE)
    const { handle } = await bound(task)
    for (const number of [1, 2, 3]) expect(await refusalOf(complete(task, handle))).toContain(`Return ${number} of 3.`)
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    const continuation = await complete(task, handle) as { status: string; next: { role: string; round: number }; reason: string }
    const log = join(task.runDir, '1-g0-r0-check-0.log')
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'implementer', round: 1 }, reason: `Check "value" failed; evidence: ${log}` })
    expect(checkRuns(task)).toHaveLength(4)
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'failed', failure: { error: `Check "value" failed; evidence: ${log}`, check: 0, log } })
    expect(stageEntry(task)).toMatchObject({ review: { rounds: 1 }, checkError: `Check "value" failed; evidence: ${log}`, failedTree: fingerprint(task.worktree) })
  }, 90_000)

  it('saves at once a failure that names no command, an owned file changed outside the worktree', async () => {
    const task = await stageTask('test -f value.txt')
    const { handle } = await bound(task)
    writeValue(task)
    writeFileSync(join(task.root, 'value.txt'), 'stray\n')
    const continuation = await complete(task, handle) as { status: string; next: { role: string; round: number }; reason: string }
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'implementer', round: 1 } })
    expect(continuation.reason).toContain(`Implementer changed owned files outside its worktree: ${join(realpathSync(task.root), 'value.txt')}`)
    expect(checkRuns(task)).toEqual([])
    expect(readHandInRecord(task.path)?.state).toBe('failed')
  }, 60_000)

  it('saves at once a repair round\'s hand-in of the tree its round failed on, and the stage blocks', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE)
    startWorker(task.path)
    completeWorker(task.path, JSON.stringify(implemented))
    expect(await advanceNativeRequest(task.path, plugin, task.profile, () => {})).toMatchObject({ status: 'next', next: { role: 'implementer', round: 1 } })
    const repair = requestPaths(task.runDir).find(path => !existsSync(`${path}.complete`))
    if (!repair) throw new Error('No repair request was dispatched')
    const { handle } = await bound(task, repair)
    const continuation = await complete(task, handle) as { status: string; reason: string }
    expect(continuation).toMatchObject({ status: 'blocked', reason: expect.stringContaining('Repair round 1 changed nothing and the checks still fail') })
    expect(checkRuns(task)).toHaveLength(2)
  }, 60_000)
})

describe('the stage loop and a recorded hand-in outcome', () => {
  async function savedThroughStageLoop(task: StageTask) {
    completeWorker(task.path, JSON.stringify(implemented))
    return await advanceNativeRequest(task.path, plugin, task.profile, () => {})
  }

  it('runs the checks for a request with no record, as for any saved result', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    expect(await savedThroughStageLoop(task)).toMatchObject({ status: 'next', next: { role: 'correctness' } })
    expect(checkRuns(task)).toEqual(['saved'])
  }, 60_000)

  it('runs the checks again when the tree changed after a recorded pass', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    const outcome = await runHandIn(task.path, implemented, QUIET)
    if (outcome.outcome !== 'passed') throw new Error(`Expected a pass, not ${outcome.outcome}`)
    await outcome.releaseClaim()
    writeValue(task, '2\n')
    expect(await savedThroughStageLoop(task)).toMatchObject({ status: 'next', next: { role: 'correctness' } })
    expect(checkRuns(task)).toEqual(['unsaved', 'saved'])
  }, 60_000)

  it('runs the checks again when the tree changed after a recorded failure', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE)
    startWorker(task.path)
    const outcome = await runHandIn(task.path, implemented, QUIET)
    if (outcome.outcome !== 'failed') throw new Error(`Expected a saved failure, not ${outcome.outcome}`)
    await outcome.releaseClaim()
    writeValue(task)
    expect(await savedThroughStageLoop(task)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(checkRuns(task)).toEqual(['unsaved', 'saved'])
  }, 60_000)

  it('runs the checks for a pass recorded by hand without passed logs for its tree', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    writeHandInRecord(task.path, { version: 1, owner: { token: 'f'.repeat(32), pid: exitedProcessId() }, tree: fingerprint(task.worktree), result: implemented, state: 'passed', returned: [] })
    expect(await savedThroughStageLoop(task)).toMatchObject({ status: 'next', next: { role: 'correctness' } })
    expect(checkRuns(task)).toEqual(['saved'])
  }, 60_000)

  it('answers not applicable, running nothing, for a reviewer\'s request', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    const continuation = await savedThroughStageLoop(task)
    const reviewer = join(task.runDir, 'requests', `${continuation.next?.id}.json`)
    startWorker(reviewer)
    expect(await runHandIn(reviewer, reviewed, QUIET)).toEqual({ outcome: 'not applicable' })
    expect(checkRuns(task)).toEqual(['saved'])
    expect(readHandInRecord(reviewer)).toBeUndefined()
  }, 60_000)

  it('saves a complete:false result with no check run, and the stage blocks on it', async () => {
    const task = await stageTask('test -f value.txt')
    const { handle } = await bound(task)
    const continuation = await complete(task, handle, { complete: false, summary: 'The brief conflicts with plan.ts' })
    expect(continuation).toMatchObject({ status: 'blocked', reason: 'Implementer blocked: The brief conflicts with plan.ts' })
    expect(checkRuns(task)).toEqual([])
    expect(readHandInRecord(task.path)).toBeUndefined()
  }, 60_000)

  it('clears the check failure an earlier round left once a repair round\'s hand-in passes', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE)
    startWorker(task.path)
    expect(await savedThroughStageLoop(task)).toMatchObject({ next: { role: 'implementer', round: 1 } })
    expect(stageEntry(task).checkError).toBeDefined()
    const repair = requestPaths(task.runDir).find(path => !existsSync(`${path}.complete`))
    if (!repair) throw new Error('No repair request was dispatched')
    const { handle } = await bound(task, repair)
    writeValue(task)
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 1 } })
    expect(stageEntry(task).checkError).toBeUndefined()
    expect(stageEntry(task).checksPassed).toBe(true)
    expect(checkRuns(task)).toEqual(['saved', 'saved'])
  }, 60_000)
})

describe('the checks a hand-in could not settle', () => {
  it('runs an exit 75 once in the hand-in and then up to 50 times in the stage loop before the stage blocks on its environment', async () => {
    const task = await stageTask('exit 75')
    const { handle } = await bound(task)
    writeValue(task)
    const continuation = await complete(task, handle, implemented, { ...QUIET, environmentRetryDelayMs: () => 0 })
    expect(continuation).toMatchObject({ status: 'blocked', reason: expect.stringContaining('reported an environment failure 50 times') })
    expect(checkRuns(task)).toEqual(['unsaved', ...Array<string>(50).fill('saved')])
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'unchecked', failure: { environment: true } })
    expect(stageEntry(task)).toMatchObject({ status: 'blocked', environmentBlocked: true })
  }, 90_000)

  async function blockedThroughSavedResult(check: string, options: CheckRunOptions, exclusive = false) {
    const task = await stageTask(check, { exclusive })
    startWorker(task.path)
    writeValue(task)
    completeWorker(task.path, JSON.stringify(implemented))
    await advanceNativeRequest(task.path, plugin, task.profile, options.provision, { hostLock: options.hostLock })
    const { error, environmentBlocked } = stageEntry(task)
    return { error, environmentBlocked }
  }

  it('saves a provisioning failure and blocks the stage with the text and environment flag a saved result gets', async () => {
    const failingProvision: CheckRunOptions = { provision() { throw new Error('The package registry is unreachable') } }
    const expected = await blockedThroughSavedResult('test -f value.txt', failingProvision)
    expect(expected).toEqual({ error: 'The package registry is unreachable', environmentBlocked: true })
    const task = await stageTask('test -f value.txt')
    const { handle } = await bound(task)
    writeValue(task)
    expect(await complete(task, handle, implemented, failingProvision)).toMatchObject({ status: 'blocked', reason: expected.error })
    expect(stageEntry(task)).toMatchObject(expected)
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'unchecked', failure: { error: expected.error, environment: true } })
    expect(checkRuns(task)).toEqual([])
  }, 90_000)

  it('saves a host lock failure and blocks the stage with the text and environment flag a saved result gets', async () => {
    const noProcessTable = (directory: string): CheckRunOptions => ({ ...QUIET, hostLock: { directory, listProcesses: () => { throw new Error('ps is unavailable') } } })
    const expected = await blockedThroughSavedResult('test -f value.txt', noProcessTable(temporaryDirectory('downbeat-locks-')), true)
    expect(expected).toEqual({ error: 'Check value cannot take the host\'s vitest lock: ps is unavailable', environmentBlocked: true })
    const task = await stageTask('test -f value.txt', { exclusive: true })
    const { handle } = await bound(task)
    writeValue(task)
    expect(await complete(task, handle, implemented, noProcessTable(temporaryDirectory('downbeat-locks-')))).toMatchObject({ status: 'blocked', reason: expected.error })
    expect(stageEntry(task)).toMatchObject(expected)
    expect(checkRuns(task)).toEqual([])
  }, 90_000)

  it('hands back a check that writes into an owned file on every run three times, then saves it, and the stage loop blocks it', async () => {
    const task = await stageTask('date +%s%N >> value.txt')
    const { handle } = await bound(task)
    writeValue(task)
    for (const number of [1, 2, 3]) expect(await refusalOf(complete(task, handle))).toBe(changedErrorText(number))
    const continuation = await complete(task, handle) as { status: string; reason: string }
    expect(continuation).toMatchObject({ status: 'blocked', reason: expect.stringContaining('Check "value" changed the source revision') })
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'unchecked', returned: [{ reason: 'changed' }, { reason: 'changed' }, { reason: 'changed' }] })
    expect(checkRuns(task)).toEqual(['unsaved', 'unsaved', 'unsaved', 'unsaved', 'saved'])
  }, 90_000)

  it('answers NOTHING SAVED and takes its claim back off when the journal cannot be written whole, then runs on the next complete', async () => {
    const task = await stageTask('test -f value.txt')
    const { handle } = await bound(task)
    writeValue(task)
    const report = join(task.runDir, 'report.md')
    rmSync(report)
    mkdirSync(report)
    const message = await refusalOf(complete(task, handle))
    expect(message.split('\n')[0], 'a hand-in that saved nothing answered without NOTHING SAVED').toMatch(/^NOT CHECKED, NOTHING SAVED: the checks could not start: EISDIR/)
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    expect(stageEntry(task).claim, 'a hand-in that never ran left its claim in the journal').toBeUndefined()
    expect(checkRuns(task)).toEqual([])
    rmSync(report, { recursive: true })
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(checkRuns(task)).toEqual(['unsaved'])
  }, 60_000)

  // Fails the journal write that would take the claim back off, after report.md failed, so run.json keeps the claim.
  const CLAIM_REMOVAL_FAILS = [
    "import { createRequire, syncBuiltinESMExports } from 'node:module'",
    "const fs = createRequire(import.meta.url)('node:fs')",
    'const rename = fs.renameSync',
    'let hasReportFailed = false',
    'fs.renameSync = function (from, to, ...rest) {',
    "  if (hasReportFailed && String(to).endsWith('/run.json')) {",
    '    hasReportFailed = false',
    "    throw Object.assign(new Error('EIO: i/o error, rename run.json'), { code: 'EIO' })",
    '  }',
    '  try { return rename.call(this, from, to, ...rest) }',
    "  catch (error) { if (String(to).endsWith('/report.md')) hasReportFailed = true; throw error }",
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
  const HANDS_IN_TWICE = [
    "import { readFileSync, rmSync } from 'node:fs'",
    "import { join } from 'node:path'",
    'const [modulePath, requestPath, runDir] = process.argv.slice(2)',
    'const { runHandIn } = await import(modulePath)',
    'const result = JSON.parse(process.env.DOWNBEAT_TEST_RESULT)',
    'const first = await runHandIn(requestPath, result, { provision() {} })',
    "const claim = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).stages['1'].claim ?? null",
    "rmSync(join(runDir, 'report.md'), { recursive: true })",
    'const second = await runHandIn(requestPath, result, { provision() {} })',
    "if ('releaseClaim' in second) await second.releaseClaim()",
    'process.stdout.write(JSON.stringify({ first, claim, second: second.outcome, pid: process.pid }))',
  ].join('\n')

  it('runs the checks on the next hand-in in the same process when the journal kept the claim of a run that never started', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    const report = join(task.runDir, 'report.md')
    rmSync(report)
    mkdirSync(report)
    const directory = temporaryDirectory('downbeat-hand-in-abandoned-claim-')
    const [failure, handIn] = [join(directory, 'claim-removal-fails.mjs'), join(directory, 'hands-in-twice.mjs')]
    writeFileSync(failure, CLAIM_REMOVAL_FAILS)
    writeFileSync(handIn, HANDS_IN_TWICE)
    const answer = execFileSync(process.execPath, ['--import', TSX_LOADER, '--import', pathToFileURL(failure).href, handIn, pathToFileURL(resolve('runner.ts')).href, task.path, task.runDir], {
      encoding: 'utf8', env: { ...process.env, DOWNBEAT_TEST_RESULT: JSON.stringify(implemented) }, timeout: 40_000,
    })
    const { first, claim, second, pid } = JSON.parse(answer)
    expect(first.outcome).toBe('not checked')
    expect(first.error.split('\n')[0]).toMatch(/^NOT CHECKED, NOTHING SAVED: the checks could not start: EISDIR/)
    expect(claim, 'the journal did not keep the claim of the run that never started').toMatchObject({ pid })
    expect(second, 'a later hand-in in the same process did not take back its own abandoned claim').toBe('passed')
    expect(checkRuns(task)).toEqual(['unsaved'])
    expect(stageEntry(task).claim).toBeUndefined()
  }, 60_000)

  it('answers NOTHING SAVED, with nothing counted and the claim released, when the checks ran but their verdict could not be recorded', async () => {
    const support = temporaryDirectory('downbeat-hand-in-unrecorded-')
    const marker = join(support, 'record-blocked')
    const task = await stageTask(`if [ ! -e ${marker} ]; then touch ${marker}; for f in ../../../../.downbeat/runs/*/requests/*.json.handin; do rm "$f"; mkdir "$f"; done; fi; test -f value.txt`)
    const { handle } = await bound(task)
    writeValue(task)
    const message = await refusalOf(complete(task, handle))
    expect(message.split('\n')[0], 'a run whose verdict was not recorded answered without NOTHING SAVED').toMatch(/^NOT CHECKED, NOTHING SAVED: the checks ran, but their verdict could not be recorded: /)
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    expect(stageEntry(task).claim).toBeUndefined()
    expect(checkRuns(task)).toEqual(['unsaved'])
    rmSync(handInRecordPath(task.path), { recursive: true })
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(checkRuns(task)).toEqual(['unsaved', 'unsaved'])
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'passed', returned: [] })
  }, 60_000)

  it('passes on the next hand-in a check that wrote fixed content into an owned file once', async () => {
    const task = await stageTask("printf 'fixed\\n' > value.txt")
    const { handle } = await bound(task)
    writeValue(task)
    expect(await refusalOf(complete(task, handle))).toBe(changedErrorText(1))
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(checkRuns(task)).toEqual(['unsaved', 'unsaved'])
  }, 60_000)
})

describe('a hand-in that meets a busy run lock', () => {
  const RELEASED_RUN_LOCK_RAW_ERROR = 'a run lock released mid-acquire reached the session as a raw error'
  const UNREADABLE_RUN_LOCK_RAW_ERROR = 'a run lock that cannot be read reached the session as a raw error'
  const RUN_LOCK_TOGGLE_MS = 3000
  const RUN_LOCK_TOGGLER = [
    "import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs'",
    'const [lockPath, durationMs] = process.argv.slice(2)',
    "writeSync(1, 'toggling\\n')",
    'const end = Date.now() + Number(durationMs)',
    'while (Date.now() < end) {',
    '  let descriptor',
    "  try { descriptor = openSync(lockPath, 'wx', 0o600) } catch { continue }",
    '  writeSync(descriptor, String(process.pid))',
    '  closeSync(descriptor)',
    '  unlinkSync(lockPath)',
    '}',
  ].join('\n')

  function observingCheck(observed: string): string {
    return `cp ../../../../.downbeat/runs/*/requests/*.json.handin ${join(observed, 'record')}; cp ../../../../.downbeat/runs/*/run.json ${join(observed, 'journal')}; test -f value.txt`
  }

  async function outcomeWithoutRawError(call: Promise<HandInOutcome>, failure = RELEASED_RUN_LOCK_RAW_ERROR): Promise<HandInOutcome> {
    try { return await call }
    catch (error) { return expect.unreachable(`${failure}: ${error instanceof Error ? error.message : String(error)}`) }
  }

  function expectClaimedRunningRecordAtCheck(observed: string): void {
    const record = JSON.parse(readFileSync(join(observed, 'record'), 'utf8')) as HandInRecord
    expect(record.state).toBe('running')
    expect(parseJournal(readFileSync(join(observed, 'journal'), 'utf8')).stages['1'].claim?.token).toBe(record.owner.token)
  }

  function nextEventLoopTurn(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve))
  }

  function toggledRunLock(task: StageTask, script: string): { hasExited(): boolean; started: Promise<void> } {
    writeFileSync(script, RUN_LOCK_TOGGLER)
    const toggler = spawn(process.execPath, [script, join(task.runDir, 'runner.lock'), String(RUN_LOCK_TOGGLE_MS)], { stdio: ['ignore', 'pipe', 'inherit'] })
    children.push(toggler)
    const exit = settlement(new Promise(done => toggler.once('exit', done)))
    const started = new Promise<void>((done, reject) => {
      toggler.stdout.once('data', () => done())
      toggler.once('error', reject)
    })
    return { hasExited: () => exit.isSettled, started }
  }

  it('waits out a run lock whose holder let go after the lock was found taken, then runs the checks once', async () => {
    const observed = temporaryDirectory('downbeat-hand-in-observed-')
    const task = await stageTask(observingCheck(observed))
    startWorker(task.path)
    writeValue(task)
    const lock = join(task.runDir, 'runner.lock')
    symlinkSync(join(observed, 'released-holder'), lock)
    const call = runHandIn(task.path, implemented, QUIET)
    rmSync(lock)
    const outcome = await outcomeWithoutRawError(call)
    expect(outcome.outcome).toBe('passed')
    if ('releaseClaim' in outcome) await outcome.releaseClaim()
    expect(checkRuns(task)).toEqual(['unsaved'])
    expectClaimedRunningRecordAtCheck(observed)
    expect(stageEntry(task).claim).toBeUndefined()
  }, 60_000)

  it('never answers with a raw lock error while another process takes and lets go of the run lock in a tight loop, and runs the checks once', async () => {
    const observed = temporaryDirectory('downbeat-hand-in-observed-')
    const task = await stageTask(observingCheck(observed))
    startWorker(task.path)
    writeValue(task)
    const toggler = toggledRunLock(task, join(observed, 'toggle-run-lock.mjs'))
    await toggler.started
    const outcomes: string[] = []
    while (!toggler.hasExited()) {
      const outcome = await outcomeWithoutRawError(runHandIn(task.path, implemented, QUIET))
      outcomes.push(outcome.outcome)
      if ('releaseClaim' in outcome) await outcome.releaseClaim()
      // A call that finds the lock free waits on no timer, so without this turn the toggler's exit is never seen.
      await nextEventLoopTurn()
    }
    expect(new Set(outcomes)).toEqual(new Set(['passed']))
    expect(checkRuns(task)).toEqual(['unsaved'])
    expectClaimedRunningRecordAtCheck(observed)
    expect(stageEntry(task).claim).toBeUndefined()
  }, 120_000)

  it('answers not checked, with nothing written and no check run, when the run lock stays held for 60 s', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    writeFileSync(join(task.runDir, 'runner.lock'), String(process.pid))
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const call = runHandIn(task.path, implemented, QUIET)
      const answering = settlement(call)
      await vi.advanceTimersByTimeAsync(59_000)
      expect(answering.isSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await call).toEqual({ outcome: 'not checked', error: notCheckedError(`Run is already owned by process ${process.pid}`) })
    } finally { vi.useRealTimers() }
    expect(readHandInRecord(task.path)).toBeUndefined()
    expect(stageEntry(task).claim).toBeUndefined()
    expect(checkRuns(task)).toEqual([])
  }, 60_000)

  it('answers not checked at once, never with a raw error, when the run lock cannot be read', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    mkdirSync(join(task.runDir, 'runner.lock'))
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    let outcome: HandInOutcome
    try {
      const call = outcomeWithoutRawError(runHandIn(task.path, implemented, QUIET), UNREADABLE_RUN_LOCK_RAW_ERROR)
      const answering = settlement(call)
      await vi.advanceTimersByTimeAsync(0)
      expect(answering.isSettled).toBe(true)
      outcome = await call
    } finally { vi.useRealTimers() }
    expect(outcome).toEqual({ outcome: 'not checked', error: notCheckedError('EISDIR: illegal operation on a directory, read') })
    expect(readHandInRecord(task.path)).toBeUndefined()
    expect(checkRuns(task)).toEqual([])
  }, 60_000)
})

describe('a hand-in beside another complete, a rebind and a controller pass', () => {
  async function adapter(task: StageTask): Promise<Client> {
    const client = new Client({ name: 'hand-in-fixture', version: '1' })
    clients.push(client)
    const env = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined))
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', TSX_LOADER, resolve('worker-mcp.ts'), 'implementer', task.profile], stderr: 'pipe', env }))
    return client
  }

  function answer(response: unknown): { value?: unknown; error?: string } {
    const result = CallToolResultSchema.parse(response)
    const text = result.content.find(block => block.type === 'text')
    if (text?.type !== 'text') throw new Error('The tool answered no text')
    return result.isError ? { error: text.text } : { value: JSON.parse(text.text) }
  }

  const gatedCheck = (task: { support: string }) => `until [ -e ${join(task.support, 'go')} ]; do sleep 0.1; done`

  it('makes a second adapter\'s complete and a rebind wait, then answers both from the saved result, and a pass meanwhile changes nothing', async () => {
    const support = temporaryDirectory('downbeat-hand-in-gate-')
    const task = await stageTask(`${gatedCheck({ support })}; test -f value.txt`)
    const { handle } = await bound(task)
    writeValue(task)
    const [second, rebinder] = await Promise.all([adapter(task), adapter(task)])
    const first = complete(task, handle)
    await until(() => checkRuns(task).length === 1, 'the hand-in runs its check')
    const before = stageEntry(task)
    expect(before.claim?.token).toBe(readHandInRecord(task.path)?.owner.token)
    await expect(advanceStage(task.runDir, '1', quietHost(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))).rejects.toBeInstanceOf(DispatchPending)
    expect((await execute(task.runDir, quietHost(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))).status).toBe('running')
    expect(stageEntry(task)).toEqual(before)
    expect(status(task.runDir).active['1']).toBe('implementer')
    const retried = second.callTool({ name: 'complete', arguments: { handle, result: implemented } }, undefined, { timeout: 60_000 })
    const rebind = rebinder.callTool({ name: 'bind', arguments: { requestPath: task.path } }, undefined, { timeout: 60_000 })
    const [retrying, rebinding] = [settlement(retried), settlement(rebind)]
    await delay(1500)
    expect([retrying.isSettled, rebinding.isSettled]).toEqual([false, false])
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    writeFileSync(join(support, 'go'), '')
    const continuation = await first
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(answer(await retried)).toEqual({ value: continuation })
    expect(answer(await rebind)).toEqual({ value: continuation })
    expect(checkRuns(task)).toEqual(['unsaved'])
  }, 90_000)

  it('answers a serial request\'s waiting complete with the completion and its waiting rebind with a refusal', async () => {
    const support = temporaryDirectory('downbeat-hand-in-gate-')
    const task = await stageTask(`${gatedCheck({ support })}; test -f value.txt`, { engine: 'serial' })
    const { handle } = await bound(task)
    writeValue(task)
    const [second, rebinder] = await Promise.all([adapter(task), adapter(task)])
    const first = complete(task, handle)
    await until(() => checkRuns(task).length === 1, 'the hand-in runs its check')
    const retried = second.callTool({ name: 'complete', arguments: { handle, result: implemented } }, undefined, { timeout: 60_000 })
    const rebind = rebinder.callTool({ name: 'bind', arguments: { requestPath: task.path } }, undefined, { timeout: 60_000 })
    const [retrying, rebinding] = [settlement(retried), settlement(rebind)]
    await delay(1500)
    expect([retrying.isSettled, rebinding.isSettled]).toEqual([false, false])
    writeFileSync(join(support, 'go'), '')
    const completion = { completed: readRequest(task.path).id }
    expect(await first).toEqual(completion)
    expect(answer(await retried)).toEqual({ value: completion })
    expect(answer(await rebind)).toEqual({ error: 'Worker request is completed, stopped or superseded' })
    expect(checkRuns(task)).toEqual(['unsaved'])
  }, 90_000)

  it('gives a complete that waited on a run handed back on the same tree that run\'s error, without a run', async () => {
    const support = temporaryDirectory('downbeat-hand-in-gate-')
    const task = await stageTask(`${gatedCheck({ support })}; ${FAILS_WITHOUT_VALUE}`)
    const { handle } = await bound(task)
    const [second, rebinder] = await Promise.all([adapter(task), adapter(task)])
    const first = refusalOf(complete(task, handle))
    await until(() => checkRuns(task).length === 1, 'the hand-in runs its check')
    const retried = second.callTool({ name: 'complete', arguments: { handle, result: implemented } }, undefined, { timeout: 60_000 })
    const rebind = rebinder.callTool({ name: 'bind', arguments: { requestPath: task.path } }, undefined, { timeout: 60_000 })
    const rebinding = settlement(rebind)
    await delay(1500)
    expect(rebinding.isSettled).toBe(false)
    writeFileSync(join(support, 'go'), '')
    const message = await first
    expect(message).toContain('Return 1 of 3.')
    expect(answer(await retried)).toEqual({ error: message })
    expect(answer(await rebind).value).toMatchObject({ handle, worktree: task.worktree })
    expect(checkRuns(task)).toHaveLength(1)
    expect(readHandInRecord(task.path)?.returned).toHaveLength(1)
  }, 90_000)

  const FINISHING_STEP = [
    'const [modulePath, runDir] = process.argv.slice(2)',
    'const { finishOrphanedHandIns } = await import(modulePath)',
    'process.stdout.write(JSON.stringify(await finishOrphanedHandIns(runDir)))',
  ].join('\n')

  function lockHolder(path: string): number | undefined {
    try { return Number(JSON.parse(readFileSync(handInLockPath(path), 'utf8')).pid) } catch { return undefined }
  }

  it('runs the checks for a complete that waited only on a controller pass\'s finishing step, which handed nothing back', async () => {
    const support = temporaryDirectory('downbeat-hand-in-flaky-')
    const marker = join(support, 'failed-once')
    const task = await stageTask(`test -e ${marker} || { touch ${marker}; exit 1; }`)
    const { handle } = await bound(task)
    expect(await refusalOf(complete(task, handle))).toContain('Return 1 of 3.')
    const runLock = join(task.runDir, 'runner.lock')
    writeFileSync(runLock, String(process.pid))
    const script = join(support, 'finishing-step.mjs')
    writeFileSync(script, FINISHING_STEP)
    const step = spawn(process.execPath, ['--import', TSX_LOADER, script, pathToFileURL(resolve('infra-retry.ts')).href, task.runDir], { stdio: ['ignore', 'pipe', 'inherit'] })
    children.push(step)
    let finishes = ''
    step.stdout.setEncoding('utf8').on('data', chunk => { finishes += chunk })
    const stepEnded = new Promise(done => step.once('exit', done))
    await until(() => lockHolder(task.path) === step.pid, 'the finishing step holds the hand-in lock')
    const retried = complete(task, handle)
    const retrying = settlement(retried)
    await stepEnded
    expect(JSON.parse(finishes)).toEqual([{ stage: '1', request: readRequest(task.path).id, outcome: 'deferred', error: `Run is already owned by process ${process.pid}` }])
    expect(retrying.isSettled, 'a complete that waited on a holder that handed nothing back was answered without a run').toBe(false)
    rmSync(runLock)
    expect(await retried, 'a complete that only waited on a lock holder that returned nothing ran no checks').toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(checkRuns(task)).toEqual(['unsaved', 'unsaved'])
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'passed', returned: [expect.objectContaining({ reason: 'failed' })] })
  }, 90_000)

  const QUICK_HOLDER = [
    'const [modulePath, requestPath, durationMs] = process.argv.slice(2)',
    'const { takeHandInLockNow } = await import(modulePath)',
    "process.stdout.write('holding\\n')",
    'const end = Date.now() + Number(durationMs)',
    'while (Date.now() < end) {',
    '  const lock = takeHandInLockNow(requestPath)',
    '  if (!lock) continue',
    '  const until = Date.now() + 3',
    '  while (Date.now() < until) {}',
    '  lock.release()',
    '}',
  ].join('\n')

  it('replays no return its holder did not make, whether that holder kept the lock for seconds or for milliseconds, and runs the checks', async () => {
    const task = await stageTask(FAILS_WITHOUT_VALUE)
    const { handle } = await bound(task)
    expect(await refusalOf(complete(task, handle))).toContain('Return 1 of 3.')
    const sleeper = liveSleeper()
    writeFileSync(handInLockPath(task.path), JSON.stringify({ token: 'sleeping-holder', pid: sleeper, pidStart: processStartTime(sleeper) }))
    const second = refusalOf(complete(task, handle))
    const waiting = settlement(second)
    await delay(600)
    expect(waiting.isSettled).toBe(false)
    process.kill(sleeper, 'SIGKILL')
    expect(await second, 'a waiter replayed a return its holder did not produce').toContain('Return 2 of 3.')
    expect(checkRuns(task)).toHaveLength(2)

    const support = temporaryDirectory('downbeat-hand-in-quick-holder-')
    const script = join(support, 'quick-holder.mjs')
    writeFileSync(script, QUICK_HOLDER)
    const holder = spawn(process.execPath, ['--import', TSX_LOADER, script, pathToFileURL(resolve('hand-in.ts')).href, task.path, '3000'], { stdio: ['ignore', 'pipe', 'inherit'] })
    children.push(holder)
    const holderEnded = new Promise(done => holder.once('exit', done))
    await new Promise(done => holder.stdout.once('data', done))
    expect(await refusalOf(complete(task, handle)), 'a waiter replayed a return a holder of a few milliseconds did not produce').toContain('Return 3 of 3.')
    expect(checkRuns(task)).toHaveLength(3)
    await holderEnded
  }, 90_000)

  it('saves a waiting complete:false result once the run it waited on is handed back on the same tree, running no check for it', async () => {
    const support = temporaryDirectory('downbeat-hand-in-gate-')
    const task = await stageTask(`${gatedCheck({ support })}; ${FAILS_WITHOUT_VALUE}`)
    const { handle } = await bound(task)
    const second = await adapter(task)
    const first = refusalOf(complete(task, handle))
    await until(() => checkRuns(task).length === 1, 'the hand-in runs its check')
    const conflict = { complete: false, summary: 'The check also fails at DIFF BASE' }
    const reported = second.callTool({ name: 'complete', arguments: { handle, result: conflict } }, undefined, { timeout: 60_000 })
    const reporting = settlement(reported)
    await delay(1500)
    expect(reporting.isSettled).toBe(false)
    writeFileSync(join(support, 'go'), '')
    expect(await first).toContain('Return 1 of 3.')
    expect(answer(await reported), 'a waiting conflict report was refused with the run it waited on').toEqual({ value: expect.objectContaining({ status: 'blocked', reason: 'Implementer blocked: The check also fails at DIFF BASE' }) })
    expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(conflict)
    expect(checkRuns(task)).toHaveLength(1)
  }, 90_000)

  it('saves without a run the result of a run that settled and whose owner died before the save', async () => {
    const task = await stageTask('test -f value.txt')
    const { handle } = await bound(task)
    writeValue(task)
    const outcome = await runHandIn(task.path, implemented, QUIET)
    if (outcome.outcome !== 'passed') throw new Error(`Expected a pass, not ${outcome.outcome}`)
    const settled = readHandInRecord(task.path)
    if (!settled) throw new Error('The run wrote no record')
    const deadOwner = { token: settled.owner.token, pid: exitedProcessId() }
    writeHandInRecord(task.path, { ...settled, owner: deadOwner })
    editJournal(task.runDir, run => { run.stages['1'].claim = deadOwner })
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(checkRuns(task)).toEqual(['unsaved'])
    expect(stageEntry(task).claim).toBeUndefined()
  }, 60_000)

  it('releases the lock after a result the save would refuse, so the session\'s next complete runs at once', async () => {
    const task = await stageTask('test -f value.txt')
    const { handle } = await bound(task)
    writeValue(task)
    await expect(complete(task, handle, { complete: true })).rejects.toThrow()
    expect(existsSync(handInLockPath(task.path))).toBe(false)
    expect(checkRuns(task)).toEqual([])
    const startedAt = Date.now()
    expect(await complete(task, handle)).toMatchObject({ status: 'next' })
    expect(Date.now() - startedAt).toBeLessThan(15_000)
    expect(checkRuns(task)).toEqual(['unsaved'])
  }, 60_000)
})

describe('a hand-in whose session stops during its run', () => {
  async function stoppedDuringRun(check: string) {
    const support = temporaryDirectory('downbeat-hand-in-gate-')
    const task = await stageTask(`until [ -e ${join(support, 'go')} ]; do sleep 0.1; done; ${check}`)
    const { handle, owner } = await bound(task)
    const completion = complete(task, handle)
    await until(() => checkRuns(task).length === 1, 'the hand-in runs its check')
    await stopSupervisedWorker(owner, { kind: 'SubagentStop', agentId: 'fixture', at: new Date().toISOString() })
    expect(existsSync(`${task.path}.ended`)).toBe(true)
    writeFileSync(join(support, 'go'), '')
    return { task, continuation: await completion }
  }

  it('saves a passing run in this process and the stage goes on as for an uninterrupted hand-in', async () => {
    const { task, continuation } = await stoppedDuringRun('true')
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(existsSync(`${task.path}.complete`)).toBe(true)
    expect((status(task.runDir).events ?? []).filter(event => event.kind === 'reconcile')).toEqual([])
    expect(checkRuns(task)).toEqual(['unsaved'])
  }, 60_000)

  it('saves a failing run as failed and opens repair round 1 with the check failure, with no reconcile', async () => {
    const { task, continuation } = await stoppedDuringRun(FAILS_WITHOUT_VALUE)
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'implementer', round: 1 }, reason: `Check "value" failed; evidence: ${join(task.runDir, '1-g0-r0-check-0.log')}` })
    expect(readHandInRecord(task.path)).toMatchObject({ state: 'failed', returned: [] })
    expect((status(task.runDir).events ?? []).filter(event => event.kind === 'reconcile')).toEqual([])
    expect(checkRuns(task)).toEqual(['unsaved'])
  }, 60_000)
})

describe('a hand-in whose owner died', () => {
  function deadOwnerRecord(task: StageTask, token: string): HandInRecord {
    return { version: 1, owner: { token, pid: exitedProcessId() }, tree: fingerprint(task.worktree), result: implemented, state: 'running', returned: [] }
  }

  it('lets the next pass release the dead claim with the fixed reason and wait for the worker, which reconcile then records as stopped', async () => {
    const task = await stageTask('test -f value.txt')
    const { owner } = await bound(task)
    writeValue(task)
    const record = deadOwnerRecord(task, 'c'.repeat(32))
    writeHandInRecord(task.path, record)
    const claim = { token: record.owner.token, pid: record.owner.pid, checkPid: exitedProcessId() }
    editJournal(task.runDir, run => { run.stages['1'].claim = claim })
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await expect(advanceStage(task.runDir, '1', quietHost(transport))).rejects.toBeInstanceOf(DispatchPending)
    const run = status(task.runDir)
    expect(run.stages['1'].claim).toBeUndefined()
    expect(run.events?.filter(event => event.kind === 'claim-released').map(event => event.reason)).toEqual([staleHandInClaimReason(claimLiveness(claim).reason)])
    expect(run.stages['1']).toMatchObject({ status: 'running', requestId: readRequest(task.path).id })
    expect(transport.batch()).toMatchObject({ waiting: [readRequest(task.path).id] })

    await stopSupervisedWorker(owner, { kind: 'SubagentStop', agentId: 'fixture', at: new Date().toISOString() })
    const reconciled = execFileSync(process.execPath, ['--import', TSX_LOADER, resolve('downbeat.ts'), 'reconcile', task.runDir, '1'], { input: 'The worker stopped during its hand-in', encoding: 'utf8', env: process.env })
    expect(JSON.parse(reconciled)).toBeDefined()
    expect(status(task.runDir).events?.filter(event => event.kind === 'reconcile')).toEqual([expect.objectContaining({ stage: '1', cause: 'worker-stopped' })])
  }, 60_000)

  it('keeps a dead claim whose token no hand-in record names while a worker is pending', async () => {
    const task = await stageTask('test -f value.txt')
    await bound(task)
    writeHandInRecord(task.path, deadOwnerRecord(task, 'c'.repeat(32)))
    const claim = { token: 'b'.repeat(32), pid: exitedProcessId() }
    editJournal(task.runDir, run => { run.stages['1'].claim = claim })
    await expect(advanceStage(task.runDir, '1', quietHost(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))).rejects.toThrow('has a durable controller claim')
    expect(stageEntry(task).claim).toEqual(claim)
  }, 60_000)

  it('kills a returning session\'s own abandoned check group before it runs the checks again', async () => {
    const task = await stageTask(HOLDING_CHECK)
    const { handle } = await bound(task)
    writeValue(task)
    const record = deadOwnerRecord(task, 'c'.repeat(32))
    writeHandInRecord(task.path, record)
    const group = await abandonedCheck(task)
    editJournal(task.runDir, run => { run.stages['1'].claim = { token: record.owner.token, pid: record.owner.pid, checkPid: group } })
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(isProcessGroupRunning(group)).toBe(false)
    expect(checkRuns(task)).toEqual(['unsaved', 'unsaved'])
    expect(status(task.runDir).events?.some(event => event.kind === 'claim-released' && event.reason.startsWith('Stale hand-in claim released'))).toBe(true)
  }, 60_000)

  it('leaves running a process group the dead claim names when it runs no check of the hand-in, and runs the checks at once', async () => {
    const task = await stageTask('test -f value.txt')
    const { handle } = await bound(task)
    writeValue(task)
    const record = deadOwnerRecord(task, 'c'.repeat(32))
    writeHandInRecord(task.path, record)
    const group = startedGroup('sleep', ['60'], task.support)
    editJournal(task.runDir, run => { run.stages['1'].claim = { token: record.owner.token, pid: record.owner.pid, checkPid: group } })
    expect(await complete(task, handle)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    expect(isProcessGroupRunning(group), 'an unrelated process group was killed').toBe(true)
    expect(checkRuns(task)).toEqual(['unsaved'])
    const released = status(task.runDir).events?.filter(event => event.kind === 'claim-released').map(event => event.reason)
    expect(released).toEqual([expect.stringMatching(new RegExp(`^Stale hand-in claim released: .*process group ${group} `))])
  }, 60_000)
})

describe('every reader of a dead hand-in claim', () => {
  function deadClaimRecord(task: StageTask): HandInRecord {
    const record: HandInRecord = { version: 1, owner: { token: 'c'.repeat(32), pid: exitedProcessId() }, tree: fingerprint(task.worktree), result: implemented, state: 'running', returned: [] }
    writeHandInRecord(task.path, record)
    return record
  }

  async function endedGroup(group: number): Promise<void> {
    killGroup(group)
    await until(() => !isProcessGroupRunning(group), `process group ${group} ended`)
  }

  it('lets clear-claim, reconcile and a stop retirement act once its process group runs no check of the hand-in, never while it does', async () => {
    const task = await stageTask(HOLDING_CHECK)
    await bound(task)
    const { owner } = deadClaimRecord(task)
    const claimNaming = (checkPid: number) => editJournal(task.runDir, run => { run.stages['1'].claim = { token: owner.token, pid: owner.pid, checkPid } })
    const stop = { stage: '1', requests: [task.path], cause: 'infra-network', attempt: 1, cap: 3, message: 'The workers lost the network' } as const
    const check = await abandonedCheck(task)
    claimNaming(check)
    expect(() => clearClaim(task.runDir, '1', 'The host killed the hand-in')).toThrow('Controller or check process is still alive')
    expect(() => reconcileRun(task.runDir, '1', 'The host killed the hand-in')).toThrow('Controller or check process is still alive')
    expect(blockInfraStop(task.runDir, stop)).toBeUndefined()
    await endedGroup(check)
    const unrelated = startedGroup('sleep', ['60'], task.support)
    claimNaming(unrelated)
    expect(() => clearClaim(task.runDir, '1', 'The host killed the hand-in')).toThrow('A worker is still recorded against this stage')
    expect(() => reconcileRun(task.runDir, '1', 'The host killed the hand-in')).toThrow('Supervisor death is not proof the coding agent stopped')
    expect(blockInfraStop(task.runDir, stop)?.stages['1']).toMatchObject({ status: 'blocked' })
    expect(isProcessGroupRunning(unrelated), 'a reader signalled an unrelated process group').toBe(true)
  }, 60_000)

  // No run reaches a passed stage that still holds a hand-in claim, since dispatch releases a dead one first; the merge
  // judges one as every other reader does all the same.
  it('lets a pass merge its passed stage once its process group runs no check of the hand-in, never while it does', async () => {
    const task = await stageTask(HOLDING_CHECK)
    const { owner } = deadClaimRecord(task)
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: task.worktree, encoding: 'utf8' }).trim()
    const passedWithClaimNaming = (checkPid: number) => editJournal(task.runDir, run => {
      run.stages['1'] = { ...run.stages['1'], status: 'passed', head, checksPassed: true, checkedTree: fingerprint(task.worktree), review: { ...run.stages['1'].review, status: 'passed', open: [] }, claim: { token: owner.token, pid: owner.pid, checkPid } }
      delete run.active['1']
    })
    const host = quietHost(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow'))
    const check = await abandonedCheck(task)
    passedWithClaimNaming(check)
    await execute(task.runDir, host)
    expect(stageEntry(task)).toMatchObject({ status: 'passed', claim: { checkPid: check } })
    await endedGroup(check)
    const unrelated = startedGroup('sleep', ['60'], task.support)
    passedWithClaimNaming(unrelated)
    await execute(task.runDir, host)
    expect(stageEntry(task).status).toBe('merged')
    expect(status(task.runDir).events?.filter(event => event.kind === 'claim-released').map(event => event.reason)).toEqual([expect.stringMatching(new RegExp(`^Stale controller claim released before merge: .*process group ${unrelated} runs, but no check of this hand-in`))])
    expect(isProcessGroupRunning(unrelated), 'a pass signalled an unrelated process group').toBe(true)
  }, 60_000)
})

describe('what a hand-in leaves as it was', () => {
  it('lets downbeat.ts worker-complete save a result without running a check', async () => {
    const task = await stageTask('test -f value.txt')
    startWorker(task.path)
    writeValue(task)
    const saved = execFileSync(process.execPath, ['--import', TSX_LOADER, resolve('downbeat.ts'), 'worker-complete', task.path], { input: JSON.stringify(implemented), encoding: 'utf8', env: process.env })
    expect(JSON.parse(saved)).toEqual({ completed: readRequest(task.path).id })
    expect(Object.keys(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')))).toEqual(['result', 'treeHash', 'durationMs'])
    expect(checkRuns(task)).toEqual([])
    expect(readHandInRecord(task.path)).toBeUndefined()
  }, 60_000)
})
