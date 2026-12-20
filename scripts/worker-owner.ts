import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { acceptedCompletion, completeWorker, fingerprint, readRequest, type Request } from './workflow.js'
import { advanceNativeRequest } from './native-continuation.js'
import type { Continuation } from './pipeline.js'
import { runHandIn, waitedForStageClaim, type CheckRunOptions } from './runner.js'
import { pidLiveness } from './lib/process.js'
import { isHandInRequest, readHandInRecord, returnedError, takeHandInLock, waitWhileHandInHeld } from './hand-in.js'
import { workerAgentType } from './worker-setup.js'
import { writeAtomicFile } from './atomic-file.js'
import { quotaContinuation, quotaGate } from './quota.js'

export interface Supervisor {
  version: 1
  handle: string
  path: string
  profileDir: string
  role: string
  endpoint: string
  pid: number
  upstreams?: Array<{ server: string; pid?: number | null }>
}

export function supervisorDirectory(profileDir: string): string {
  const directory = join(resolve(profileDir), 'downbeat', 'workers-v1')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!lstatSync(directory).isDirectory()) throw new Error('Worker registry must be a plain directory')
  return directory
}

export function readSupervisor(profileDir: string, role: string, handle: string): Supervisor {
  if (!/^[a-f0-9]{48}$/.test(handle)) throw new Error('Invalid worker handle')
  const record: Supervisor = JSON.parse(readFileSync(join(supervisorDirectory(profileDir), `${handle}.json`), 'utf8'))
  if (record.version !== 1 || record.handle !== handle || record.profileDir !== resolve(profileDir) || record.role !== role || !Number.isInteger(record.pid) || record.pid < 2) throw new Error('Worker handle does not belong to this profile and role')
  if (!isDeepStrictEqual(record, JSON.parse(readFileSync(`${record.path}.supervisor`, 'utf8')))) throw new Error('Worker supervisor identity changed')
  readRequest(record.path)
  return record
}

export function supervisorRpc(record: Supervisor, method: string, args: object = {}): Promise<unknown> {
  return new Promise((resolveResult, reject) => {
    const socket = createConnection(record.endpoint)
    let response = ''
    let settled = false
    const finish = (error?: Error, result?: unknown) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (error) reject(error)
      else resolveResult(result)
    }
    socket.setEncoding('utf8')
    socket.setTimeout(150000, () => finish(new Error('Worker supervisor timed out; inspect the existing request before retrying')))
    socket.on('error', error => finish(error))
    socket.on('close', () => finish(new Error('Worker supervisor disconnected; inspect its durable result')))
    socket.on('connect', () => socket.write(`${JSON.stringify({ handle: record.handle, method, args })}\n`))
    socket.on('data', chunk => {
      response += chunk
      if (response.length > 32 * 1024 * 1024) return finish(new Error('Worker response exceeds 32 MiB'))
      if (!response.includes('\n')) return
      try {
        const message = JSON.parse(response.slice(0, response.indexOf('\n')))
        if (message.error) finish(new Error(String(message.error)))
        else finish(undefined, message.result)
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))) }
    })
  })
}

/** Whether a worker start left any trace for the request, a supervisor launched but not yet bound included. */
export function hasStartTrace(path: string): boolean {
  return ['.started', '.supervisor', '.lease', '.supervisor.log'].some(suffix => existsSync(`${path}${suffix}`))
}

function isCompletedWorkflowRequest(path: string, request: Request): boolean {
  return request.engine === 'workflow' && existsSync(`${path}.complete`) && !existsSync(`${path}.cancelled`)
}

const SUPERVISOR_STOP_WAIT_MS = 10_000
const SUPERVISOR_STOP_POLL_MS = 25

type StageScope = { runDir: string; stage: string }

// An earlier attempt's `complete`, or another controller, may still hold the stage claim while it runs the stage checks.
// The answer once it lets go, not the `waiting` the claim causes, is what the Workflow needs, so `waiting` stands only
// once no claim with a live controller was waited for.
async function settledContinuation(path: string, scope: StageScope, pluginRoot: string, profileDir: string, options: CheckRunOptions): Promise<Continuation> {
  const advance = () => advanceNativeRequest(path, pluginRoot, profileDir, options.provision, { hostLock: options.hostLock, environmentRetryDelayMs: options.environmentRetryDelayMs })
  let continuation = await advance()
  let shouldAskAgain = continuation.status === 'waiting'
  while (shouldAskAgain) {
    const hasWaited = await waitedForStageClaim(scope.runDir, scope.stage)
    continuation = await advance()
    shouldAskAgain = continuation.status === 'waiting' && hasWaited
  }
  return continuation
}

/**
 * Starts or reconnects to the worker of a request. A bind that lands while a hand-in of the request runs its checks waits
 * for it, then answers as for any completed request when the hand-in saved its result. `options` replaces production
 * host values for the stage pass of a completed Workflow request's continuation.
 */
export async function bindSupervisedWorker(pluginRoot: string, profileDir: string, role: string, source: string, options: CheckRunOptions = {}) {
  const path = realpathSync(source)
  const request = readRequest(path)
  if ((request.dispatch.role === 'implementer' ? 'implementer' : 'reviewer') !== role) throw new Error('Request does not match worker role')
  if (request.agentType !== workerAgentType(pluginRoot, profileDir, request.dispatch.role)) throw new Error('Request does not belong to this worker profile')
  const scope = request.dispatch.controller
  if (!scope && !existsSync(`${path}.started`)) throw new Error('Unstarted request names no controller scope; reconcile its stage before binding')
  await waitWhileHandInHeld(path)
  if (scope && isCompletedWorkflowRequest(path, request)) return await settledContinuation(path, scope, pluginRoot, profileDir, options)
  if (existsSync(`${path}.cancelled`) || existsSync(`${path}.complete`) || existsSync(`${path}.ended`)) throw new Error('Worker request is completed, stopped or superseded')
  // A new start is paid work. At a quota stop the request stays unstarted and the worker returns a ready continuation,
  // so its Workflow starts nothing more. A reconnect is never refused.
  if (scope && !hasStartTrace(path)) {
    const quota = quotaGate({ pluginRoot, profileDir, runDir: scope.runDir })
    if (quota.state === 'stop') return quotaContinuation(request.id, scope, quota)
  }
  let launchError: Error | undefined
  if (!existsSync(`${path}.started`)) {
    const log = openSync(`${path}.supervisor.log`, 'a', 0o600)
    try {
      const child = spawn(process.execPath, ['--import', join(pluginRoot, 'scripts/node_modules/tsx/dist/loader.mjs'), join(pluginRoot, 'scripts/worker-supervisor.ts'), role, resolve(profileDir), path], { detached: true, stdio: ['ignore', log, log], cwd: pluginRoot })
      child.on('error', error => { launchError = error })
      child.on('exit', code => { if (code && !existsSync(`${path}.started`)) launchError = new Error(`Worker could not start; inspect ${path}.supervisor.log`) })
      child.unref()
    } finally { closeSync(log) }
  }
  const deadline = Date.now() + 90000
  do {
    if (existsSync(`${path}.supervisor`)) {
      const record = JSON.parse(readFileSync(`${path}.supervisor`, 'utf8'))
      const owner = readSupervisor(profileDir, role, record.handle)
      if (owner.path !== path) throw new Error('Worker supervisor request changed')
      const bound = await supervisorRpc(owner, 'describe') as { handle: string; worktree: string; tools: unknown[]; instructions: string }
      // A hook can replace this whole result, and re-binding returns the same replacement, so the file the worker falls
      // back to carries what call and complete need. The handle is no secret: any bind of this request returns it.
      writeAtomicFile(`${path}.instructions.md`, `${JSON.stringify({ handle: bound.handle, worktree: bound.worktree, tools: bound.tools }, null, 2)}\n\n${bound.instructions}`)
      return bound
    }
    if (launchError) throw launchError
    if (existsSync(`${path}.ended`) || existsSync(`${path}.cancelled`)) throw new Error(`Worker stopped during startup; inspect ${path}.supervisor.log`)
    if (existsSync(`${path}.lease`)) {
      const lease = JSON.parse(readFileSync(`${path}.lease`, 'utf8'))
      try { process.kill(lease.pid, 0) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') throw new Error('Worker owner exited during startup; reconcile before redispatch'); throw error }
    }
    await delay(50)
  } while (Date.now() < deadline)
  throw new Error(`Worker startup is unresolved; inspect ${path}.supervisor.log before retrying`)
}

/**
 * Calls a granted tool, or completes the request, through its supervisor. `complete` on a hand-in request runs the
 * stage's checks first (completedHandIn). `options` replaces production host values for those checks and for the stage
 * pass of a Workflow continuation.
 */
export async function callSupervisedWorker(pluginRoot: string, profileDir: string, role: string, handle: string, method: 'call' | 'complete', args: Record<string, unknown>, options: CheckRunOptions = {}) {
  const record = readSupervisor(profileDir, role, handle)
  if (existsSync(`${record.path}.cancelled`)) throw new Error('Worker request was superseded')
  if (method === 'complete' && existsSync(`${record.path}.complete`)) return await savedCompletionAnswer(pluginRoot, profileDir, record, args, options)
  if (method === 'complete' && isHandInRequest(readRequest(record.path))) return await completedHandIn(pluginRoot, profileDir, record, args, options)
  if (existsSync(`${record.path}.ended`) || existsSync(`${record.path}.complete`)) throw new Error('Worker request is completed or stopped')
  const result = await supervisorRpc(record, method, args)
  const request = readRequest(record.path)
  if (method === 'complete' && request.engine === 'workflow' && request.dispatch.controller) return await settledContinuation(record.path, request.dispatch.controller, pluginRoot, profileDir, options)
  return result
}

async function savedCompletionAnswer(pluginRoot: string, profileDir: string, record: Supervisor, args: Record<string, unknown>, options: CheckRunOptions) {
  const receipt = JSON.parse(readFileSync(`${record.path}.complete`, 'utf8'))
  if (!isDeepStrictEqual(receipt.result, args.result)) throw new Error('Completion retry differs from the saved result or worktree')
  const request = readRequest(record.path)
  if (request.engine === 'workflow' && request.dispatch.controller) return await settledContinuation(record.path, request.dispatch.controller, pluginRoot, profileDir, options)
  if (receipt.treeHash !== fingerprint(request.dispatch.worktree)) throw new Error('Completion retry differs from the saved result or worktree')
  return { completed: readRequest(record.path).id }
}

/**
 * `complete` on a hand-in request, under the request's hand-in lock. A call that waited for another hand-in starts again
 * from the saved result, or, with `complete: true`, meets the error of a run handed back on this tree while it waited. A
 * `complete: true` result is saved only after the stage's checks ran on its tree and settled, or when the run does not
 * apply; a run handed back, or one whose checks could not start, throws its error with nothing saved.
 */
async function completedHandIn(pluginRoot: string, profileDir: string, record: Supervisor, args: Record<string, unknown>, options: CheckRunOptions) {
  const { lock, heldSince } = await takeHandInLock(record.path)
  try {
    if (heldSince !== undefined) {
      if (existsSync(`${record.path}.cancelled`)) throw new Error('Worker request was superseded')
      if (existsSync(`${record.path}.complete`)) return await savedCompletionAnswer(pluginRoot, profileDir, record, args, options)
      if (isCompleteResult(args.result)) throwReturnOnSameTree(record.path, heldSince)
    }
    if (existsSync(`${record.path}.ended`)) throw new Error('Worker request is completed or stopped')
    if (!isCompleteResult(args.result)) return await savedAnswer(pluginRoot, profileDir, record, args, options)
    acceptedCompletion(record.path, JSON.stringify(args.result))
    const outcome = await runHandIn(record.path, args.result, options)
    if (outcome.outcome === 'returned' || outcome.outcome === 'not checked') throw new Error(outcome.error)
    if (outcome.outcome === 'not applicable') return await savedAnswer(pluginRoot, profileDir, record, args, options)
    let saving: Saving
    try { saving = await savedResult(record, args) }
    finally { await outcome.releaseClaim() }
    return await answerAfterSaving(saving, pluginRoot, profileDir, record, args, options)
  } finally { lock.release() }
}

function isCompleteResult(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'complete' in result && result.complete === true
}

// Running the checks again on the tree a run was handed back on while this call waited would repeat that run. A return
// made before the holder this call waited for took the lock was answered already, and that holder may have run nothing
// (a controller pass that only judged the record, or a call refused before its run), so the checks run.
function throwReturnOnSameTree(path: string, heldSince: number): void {
  const handIn = readHandInRecord(path)
  const last = handIn?.state === 'returned' ? handIn.returned.at(-1) : undefined
  if (!handIn || !last || Date.parse(last.at) < Math.floor(heldSince)) return
  if (last.tree === fingerprint(readRequest(path).dispatch.worktree)) throw new Error(returnedError(last, handIn.returned.length))
}

type Saving = 'saved' | 'saved before'

async function savedAnswer(pluginRoot: string, profileDir: string, record: Supervisor, args: Record<string, unknown>, options: CheckRunOptions) {
  if (existsSync(`${record.path}.complete`)) return await savedCompletionAnswer(pluginRoot, profileDir, record, args, options)
  return await answerAfterSaving(await savedResult(record, args), pluginRoot, profileDir, record, args, options)
}

async function answerAfterSaving(saving: Saving, pluginRoot: string, profileDir: string, record: Supervisor, args: Record<string, unknown>, options: CheckRunOptions) {
  if (saving === 'saved before') return await savedCompletionAnswer(pluginRoot, profileDir, record, args, options)
  const request = readRequest(record.path)
  if (request.engine === 'workflow' && request.dispatch.controller) return await settledContinuation(record.path, request.dispatch.controller, pluginRoot, profileDir, options)
  return { completed: request.id }
}

/**
 * Saves the result through the supervisor. A supervisor stopped meanwhile, as the Stop hook stops it when the session
 * ends, cannot save it, so once it is gone the result is saved in this process as `downbeat.ts worker-complete` saves it.
 */
async function savedResult(record: Supervisor, args: Record<string, unknown>): Promise<Saving> {
  try {
    await supervisorRpc(record, 'complete', args)
    return 'saved'
  } catch (error) {
    if (existsSync(`${record.path}.complete`)) return 'saved before'
    if (hasWorkerStopEvidence(record)) await waitForSupervisorStop(record)
    if (!isSupervisorGone(record)) throw error
    return savedInProcess(record, args)
  }
}

async function waitForSupervisorStop(record: Supervisor): Promise<void> {
  const deadline = Date.now() + SUPERVISOR_STOP_WAIT_MS
  while (!isSupervisorGone(record) && Date.now() < deadline) await delay(SUPERVISOR_STOP_POLL_MS)
}

// A supervisor writes `.ended` once it has closed and serves no request after it.
function isSupervisorGone(record: Supervisor): boolean {
  return existsSync(`${record.path}.ended`) || !pidLiveness(record.pid, undefined, 'Worker supervisor').alive
}

function savedInProcess(record: Supervisor, args: Record<string, unknown>): Saving {
  try {
    completeWorker(record.path, JSON.stringify(args.result))
    return 'saved'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'saved before'
    throw error
  }
}

export function hasWorkerStopEvidence(record: Pick<Supervisor, 'path' | 'handle'>): boolean {
  try { return JSON.parse(readFileSync(`${record.path}.worker-stopped`, 'utf8'))?.handle === record.handle }
  catch { return false }
}

export async function stopSupervisedWorker(record: Supervisor, evidence: object) {
  writeAtomicFile(`${record.path}.worker-stopped`, JSON.stringify({ ...evidence, handle: record.handle }))
  if (!existsSync(`${record.path}.ended`)) {
    try { await supervisorRpc(record, 'stop') }
    catch (error) {
      try { process.kill(record.pid, 0) }
      catch (status) { if ((status as NodeJS.ErrnoException).code === 'ESRCH') return; throw status }
      if (!existsSync(`${record.path}.ended`)) throw error
    }
  }
  const deadline = Date.now() + 10000
  do {
    try { process.kill(record.pid, 0) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw error }
    await delay(25)
  } while (Date.now() < deadline)
  throw new Error('Worker owner is still shutting down; wait before reconciliation')
}

export const newWorkerHandle = () => randomBytes(24).toString('hex')
