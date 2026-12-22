import { assertStagePlan, stagePlanHash } from './stage-contract.js'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Ajv } from 'ajv'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { createAtomicFile } from './atomic-file.js'
import { parseReview, validateClosures } from './review.js'
import { parseImplementation } from './implementation.js'
import { PERSISTED_ROUND_CEILING, acquireRunLock, parseJournal, runDirectory } from './journal.js'
import type { Run } from './runner.js'
import type { Dispatch } from './transport.js'

export interface Request { id: string; dispatch: Dispatch; beforeHash: string; agentType: string; catalog?: Record<string, McpServerConfig>; engine?: 'workflow' | 'serial' }
interface Completion { result: unknown; treeHash: string; durationMs: number }
const validateRequest = new Ajv().compile<Request>({
  type: 'object', required: ['id', 'dispatch', 'beforeHash', 'agentType'], additionalProperties: false,
  properties: {
    engine: { enum: ['workflow', 'serial'] },
    id: { type: 'string', pattern: '^[a-f0-9]{32}$' }, beforeHash: { type: 'string' }, agentType: { type: 'string' }, catalog: { type: 'object' },
    dispatch: { type: 'object', additionalProperties: false, required: ['role', 'model', 'effort', 'worktree', 'prompt', 'mcp'], properties: {
      // Persisted request: bound by the storage ceiling, not the repair-round policy budget.
      controller: { type: 'object', additionalProperties: false, required: ['runDir', 'stage', 'planHash', 'generation', 'round'], properties: { runDir: { type: 'string' }, stage: { type: 'string' }, planHash: { type: 'string', pattern: '^[a-f0-9]{64}$' }, generation: { type: 'integer', minimum: 0 }, round: { type: 'integer', minimum: 0, maximum: PERSISTED_ROUND_CEILING }, head: { type: 'string', pattern: '^[a-f0-9]{40}$' } } },
      ...Object.fromEntries(['role', 'model', 'effort', 'worktree', 'prompt'].map(key => [key, { type: 'string' }])),
      mcp: { type: 'array', items: { type: 'string' } }, files: { type: 'array', items: { type: 'string' } }, modelReason: { type: 'string' },
    } },
  },
})
const validateCompletion = new Ajv().compile<Completion>({
  type: 'object', additionalProperties: false, required: ['result', 'treeHash', 'durationMs'],
  properties: { result: {}, treeHash: { type: 'string' }, durationMs: { type: 'number', minimum: 0 } },
})
const digest = (source: string | Buffer) => createHash('sha256').update(source).digest('hex')
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
const serverName = (request: Request, name: string) => `downbeat_${name}_${request.id.slice(0, 12)}`

export function fingerprint(worktree: string): string {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, maxBuffer: 16 * 1024 * 1024 })
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean)
  const contents = untracked.map(file => {
    const path = join(worktree, file)
    const entry = lstatSync(path)
    // Git lists an untracked nested repository as its directory; its own HEAD and status stand in for the contents.
    if (entry.isDirectory()) return `${file}:${digest(nestedRepositoryState(path))}`
    return `${file}:${digest(entry.isSymbolicLink() ? readlinkSync(path) : readFileSync(path))}`
  })
  return digest(Buffer.concat([git('rev-parse', 'HEAD'), git('diff', '--binary', 'HEAD', '--'), Buffer.from(JSON.stringify(contents))]))
}

function nestedRepositoryState(directory: string): string {
  const git = (...args: string[]) => { try { return execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 }) } catch { return '' } }
  return `${git('rev-parse', 'HEAD')}\0${git('status', '--porcelain=v1', '-z')}`
}

export function readRequest(path: string): Request {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!validateRequest(value) || resolve(path) !== join(dirname(resolve(path)), `${value.id}.json`)) throw new Error('Invalid Workflow request')
  if (digest(JSON.stringify(value.dispatch)).slice(0, 32) !== value.id) throw new Error('Workflow request identity changed')
  if (!/^downbeat-worker-[a-f0-9]{12}-(implementer|reviewer)-v2$/.test(value.agentType)) throw new Error('Workflow agent identity changed')
  return value
}

export function startWorker(path: string): object {
  const request = readRequest(path)
  const release = request.dispatch.controller ? acquireRunLock(request.dispatch.controller.runDir, 5000) : undefined
  try {
    if (existsSync(`${path}.cancelled`)) throw new Error('Worker request was superseded')
    if (existsSync(`${path}.complete`) || existsSync(`${path}.ended`)) throw new Error('Worker request is completed or stopped')
    assertRequestCurrent(path, request)
    if (fingerprint(request.dispatch.worktree) !== request.beforeHash) throw new Error('Worktree changed before worker start')
    writeFileSync(`${path}.started`, String(Date.now()), { flag: 'wx', mode: 0o600 })
    return { started: request.id, worktree: request.dispatch.worktree }
  } finally { release?.() }
}

export function assertRequestCurrent(path: string, request = readRequest(path)): void {
  const scope = request.dispatch.controller
  if (!scope) return
  const run = parseJournal(readFileSync(join(scope.runDir, 'run.json'), 'utf8'))
  assertStagePlan(scope.runDir, run, scope.stage, scope.planHash)
  const entry = run.stages[scope.stage]
  if (resolve(scope.runDir) !== runDirectory(run) || resolve(path) !== join(resolve(scope.runDir), 'requests', `${request.id}.json`) || stagePlanHash(run, scope.stage) !== scope.planHash || !entry || entry.worktree !== request.dispatch.worktree || entry.requestId !== request.id || (entry.generation ?? 0) !== scope.generation || entry.review.rounds !== scope.round || entry.status !== 'running' || run.active[scope.stage] !== request.dispatch.role) throw new Error('Stale or unauthorized controller request')
  if (scope.head && entry.workerHead && scope.head !== entry.workerHead) throw new Error('Worker Git revision no longer belongs to the controller')
  const lifecycles = boundLifecycleWorktrees(scope.runDir, run)
  lifecycles.add(entry.worktree)
  if (lifecycles.size > (run.concurrency ?? 2)) throw new Error('Downbeat concurrency budget is occupied; wait for existing work')
}

/**
 * The worktrees of the stage lifecycles that hold one of the run's concurrency slots at bind: a controller claim, a
 * started worker, or a running stage that has accepted a worker's result and waits to bind its next one. A running stage
 * that has bound no worker yet takes its slot with its first bind.
 */
function boundLifecycleWorktrees(runDir: string, run: Run): Set<string> {
  const lifecycles = occupiedWorktrees(runDir, run)
  for (const [id, entry] of Object.entries(run.stages)) {
    if (entry.status === 'running' && run.receipts.some(receipt => receipt.stage === id)) lifecycles.add(entry.worktree)
  }
  return lifecycles
}

export function occupiedWorktrees(runDir: string, run: Run): Set<string> {
  const busy = new Set(Object.values(run.stages).filter(stage => stage.claim).map(stage => stage.worktree))
  const directory = join(runDir, 'requests')
  for (const name of (existsSync(directory) ? readdirSync(directory) : []).filter(name => name.endsWith('.json'))) {
    const prior = join(directory, name)
    if (existsSync(`${prior}.started`) && !existsSync(`${prior}.complete`) && !existsSync(`${prior}.cancelled`)) busy.add(readRequest(prior).dispatch.worktree)
  }
  return busy
}

/** What an accepted completion carries to its write: the request, the parsed result and the worker's start time. */
export interface AcceptedCompletion { request: Request; result: unknown; start: number }

/**
 * Refuses a result as completeWorker refuses it before it writes `.complete`: a superseded request, a Git head or branch
 * the worker changed, a missing start receipt, a result of the wrong shape or a granted server with no tool receipt.
 * Writes nothing.
 */
export function acceptedCompletion(path: string, source: string): AcceptedCompletion {
  const request = readRequest(path)
  const scope = request.dispatch.controller
  const entry = scope && parseJournal(readFileSync(join(scope.runDir, 'run.json'), 'utf8')).stages[scope.stage]
  if (scope?.head) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: request.dispatch.worktree, encoding: 'utf8' }).trim()
    if (!entry || git('rev-parse', 'HEAD') !== scope.head || git('symbolic-ref', '--short', 'HEAD') !== entry.branch) throw new Error('Worker changed Git history or branch; only the controller may commit')
  }
  if (existsSync(`${path}.cancelled`)) throw new Error('Worker request was superseded')
  const start = Number(readFileSync(`${path}.started`, 'utf8'))
  if (!Number.isFinite(start) || start <= 0) throw new Error('Worker has no valid start receipt')
  const result: unknown = JSON.parse(source)
  const report = request.dispatch.role === 'implementer' ? parseImplementation(result) : parseReview(result)
  if (entry && report.complete && 'resolved' in report) validateClosures(entry.review.open, request.dispatch.role, report)
  if (report.complete) for (const name of request.dispatch.mcp) {
    if (!existsSync(`${path}.mcp-${name}`)) throw new Error(`No successful tool receipt from the scoped ${name} server`)
  }
  return { request, result, start }
}

export function completeWorker(path: string, source: string): object {
  const { request, result, start } = acceptedCompletion(path, source)
  const treeHash = fingerprint(request.dispatch.worktree)
  if (request.dispatch.role !== 'implementer' && treeHash !== request.beforeHash) throw new Error('Reviewer modified the worktree')
  // Other processes parse the completion as soon as it exists, and a second save must fail with EEXIST, not replace it.
  createAtomicFile(`${path}.complete`, JSON.stringify({ result, treeHash, durationMs: Math.max(0, Date.now() - start) }))
  return { completed: request.id }
}
