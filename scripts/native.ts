import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { writeAtomicFile } from './atomic-file.js'
import { DispatchPending, mismatchedMcpServers, parseMcpConfig, type Dispatch, type Transport } from './transport.js'
import { fingerprint, readRequest, type Request } from './workflow.js'
import { parseImplementation } from './implementation.js'
import { parseReview } from './review.js'
import { acquireRunLock } from './journal.js'
import { setupWorkers, workerAgentType, WORKER_DEFAULT_EFFORT } from './worker-setup.js'
import { claudeCodeVersion } from './lib/checkpoint-protocol.js'
import { compareVersions } from './claude-executable.js'
import { parsePlan } from './plan.js'
import { parseJournal } from './journal.js'
import { pipelineItem, pipelineScript } from './pipeline.js'
import { heldRetry, hunted, type HeldRetry, type Run } from './runner.js'
import { quotaGate, quotaReport, recordQuotaStop, type QuotaDecision } from './quota.js'
import { limitStoppedLocator, recordedAgentLocator, recordlessWorkflowLocator } from './transcript-evidence.js'
import { liveSession } from './worker-lifecycle.js'
import { pidLiveness, processStartedAt } from './lib/process.js'

// `catalog` holds the configuration of every server the run grants; a request records only the ones its dispatch names.
// `quota` decides the controller's quota gate, read at most once per transport; the default reads the run's own layers.
// `gapHunt` is the setting the controller pass resolved, which plans the gate's gap-hunt route. `now` is the clock the
// batch holds retries by. `sessionId` is the parent session the pass runs in: a script the batch writes keeps its
// request claimed while that session may run it.
export function nativeTransport(runDir: string, pluginRoot: string, profileDir: string, catalog: Record<string, McpServerConfig>, engine: 'workflow' | 'serial', options: { concurrency?: number; continuation?: boolean; quota?: () => QuotaDecision; gapHunt?: boolean; now?: () => number; sessionId?: string } = {}) {
  const setup = options.continuation ? { registrationChanged: false } : setupWorkers(pluginRoot, profileDir)
  const pending: Array<{ request: Request; path: string }> = []
  const waiting: string[] = []
  const directory = join(runDir, 'requests')
  mkdirSync(directory, { recursive: true })
  let decision: QuotaDecision | undefined
  const quota = (): QuotaDecision => decision ??= (options.quota ?? (() => quotaGate({ pluginRoot, profileDir, runDir })))()
  const transport: Transport & { batch(): object; quota(): QuotaDecision } = {
    quota,
    resumable: true, pipeline: engine === 'workflow', concurrency: engine === 'serial' ? 1 : options.concurrency ?? 2,
    async dispatch(dispatch: Dispatch) {
      if (engine === 'serial' && !['sonnet', 'opus', 'haiku', 'fable'].includes(dispatch.model)) throw new Error('Native Agent supports model aliases sonnet, opus, haiku or fable; use Workflow for full model IDs')
      const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
      const path = join(directory, `${id}.json`)
      for (const file of readdirSync(directory).filter(file => file.endsWith('.json'))) {
        const priorPath = join(directory, file)
        if (priorPath === path || !existsSync(`${priorPath}.started`) || existsSync(`${priorPath}.complete`) || existsSync(`${priorPath}.cancelled`)) continue
        const prior = readRequest(priorPath)
        if (prior.dispatch.worktree === dispatch.worktree) throw new Error(`Prior worker ${prior.id} has no completion; reconcile before redispatch`)
      }
      const servers = grantedEntries(dispatch, catalog)
      let request: Request
      if (existsSync(path)) request = requestRecordingServers(runDir, path, servers)
      else {
        request = { id, dispatch, beforeHash: fingerprint(dispatch.worktree), agentType: workerAgentType(pluginRoot, profileDir, dispatch.role), catalog: servers, engine }
        writeAtomicFile(path, JSON.stringify(request))
      }
      if (existsSync(`${path}.delivery-failures`) && JSON.parse(readFileSync(`${path}.delivery-failures`, 'utf8')).length >= 2) throw new Error('Native delivery failed twice; fix the infrastructure and reconcile the unstarted request')
      if (existsSync(`${path}.cancelled`)) throw new Error(`Request ${id} was superseded; reconcile the controller before resuming`)
      if (existsSync(`${path}.complete`)) {
        const receipt = JSON.parse(readFileSync(`${path}.complete`, 'utf8'))
        if (!Number.isFinite(receipt.durationMs) || receipt.durationMs < 0) throw new Error('Invalid completion duration')
        if (receipt.treeHash !== fingerprint(dispatch.worktree)) throw new Error('Worktree changed after worker completion')
        if (dispatch.role === 'implementer') parseImplementation(receipt.result)
        else { parseReview(receipt.result); if (receipt.treeHash !== request.beforeHash) throw new Error('Reviewer modified the worktree') }
        return { result: receipt.result, session: `${engine}-request:${id}`, costUsd: null, usage: null, durationMs: receipt.durationMs }
      }
      if (existsSync(`${path}.started`)) {
        if (existsSync(`${path}.ended`)) throw new Error(`Worker ${id} exited without completion; reconcile its retained work`)
        waiting.push(id)
      } else if (!pending.some(job => job.request.id === id)) pending.push({ request, path })
      throw new DispatchPending('Waiting for native worker completion')
    },
    batch() {
      // Claimed workers that an account limit stopped without their stop hook stay claimed until worker-stop records
      // it; they are named apart from the ones that may still be running.
      const located = waiting.length ? limitStoppedLocator(runDir, profileDir) : undefined
      const limitStopped = located ? waiting.flatMap(id => {
        const stopped = located(id)
        return stopped ? [{ id, request: join(directory, `${id}.json`), records: stopped.records, limit: stopped.limit }] : []
      }) : []
      const unstarted = pending.filter(({ path }) => !existsSync(`${path}.started`) && !existsSync(`${path}.cancelled`))
      const queued = claimedByRunningWorkflows(runDir, profileDir, unstarted)
      const offerable = unstarted.filter(({ request }) => !queued.includes(request.id))
      const now = options.now?.() ?? Date.now()
      // A stage whose latest reconciliation set a retry time, after an infrastructure failure or until a limit's reset,
      // starts no worker before it, and is reported apart from the requests a quota stop holds.
      const retryOf = retryHold(runDir, now)
      const retrying = offerable.flatMap(({ request }) => retryOf(request) ?? [])
      const available = offerable.filter(({ request }) => !retryOf(request))
      const claimed = { waiting, ...(queued.length ? { queued } : {}), ...(limitStopped.length ? { limitStopped } : {}), ...(retrying.length ? { retrying } : {}) }
      // A Claude Code turn resolves agent types from the definitions it started with, so Workflow or Agent calls in
      // the turn whose setup rewrote them start workers on the old ones. The next run, from a later turn, dispatches.
      if (setup.registrationChanged) return { engine, registrationChanged: true, ...claimed }
      // At a quota stop no worker starts: the requests stay written and unstarted, the batch record is left as it
      // was, and the next controller pass offers the same ids. Claimed workers keep running and stay in `waiting`.
      const gate = available.length ? quota() : undefined
      if (gate?.state === 'stop') {
        try { recordQuotaStop(runDir, gate) }
        catch (error) { process.stderr.write(`downbeat: quota stop not recorded in the journal: ${error instanceof Error ? error.message : String(error)}\n`) }
        return { engine, registrationChanged: false, ...claimed, held: available.map(({ request }) => request.id), quota: quotaReport(gate) }
      }
      const jobs = available.map(({ request, path }) => ({ id: request.id, prompt: `Bind request ${path} with your scoped MCP bind tool; its instructions are your assigned task. Execute them and persist the result with complete. Return only a short acknowledgment.`, options: { agentType: workerAgentType(pluginRoot, profileDir, request.dispatch.role), model: request.dispatch.model, effort: request.dispatch.effort, label: request.dispatch.prompt.match(/STAGE: (.*)/)?.[1]?.slice(0, 100) ?? request.dispatch.role } }))
      if (available.length) writeAtomicFile(join(runDir, 'native-batch.json'), JSON.stringify(available.map(job => basename(job.path))))
      if (engine === 'serial') {
        const agents = jobs.map(job => ({ subagent_type: job.options.agentType, prompt: job.prompt, model: job.options.model, effort: job.options.effort, description: job.options.label }))
        const warning = serialEffortWarning(process.env.AI_AGENT, agents.map(entry => entry.effort))
        if (warning) process.stderr.write(`${warning}\n`)
        return { engine, registrationChanged: setup.registrationChanged, ...claimed, agents }
      }
      if (!jobs.length) return { engine, registrationChanged: setup.registrationChanged, ...claimed }
      const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
      const plan = parsePlan(readFileSync(join(runDir, run.planRevision ?? 'plan.yaml'), 'utf8'))
      // One Workflow per stage lifecycle, so a stage that finishes frees its slot for the stages it unblocks while the
      // others run on. `scriptPath` names the first for parents that launch only one.
      const offer = options.sessionId ? { sessionId: options.sessionId, offeredAt: now, ...sessionTranscript(profileDir, options.sessionId) } : undefined
      const scriptPaths = available.map(({ request, path }) => {
        const item = pipelineItem(request, plan, pluginRoot, profileDir, options.gapHunt === true || run.stages[request.dispatch.controller!.stage]?.review.reviewers.includes('gap-hunt') || hunted(run, request.dispatch.controller!.stage) !== undefined)
        const hash = `${createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 12)}-${randomBytes(4).toString('hex')}`
        const scriptPath = join(runDir, `workflow-${hash}.js`)
        writeAtomicFile(scriptPath, pipelineScript(`downbeat-${hash}`, runDir, [item], run.concurrency ?? 2))
        if (offer) writeAtomicFile(`${path}${OFFER_SUFFIX}`, JSON.stringify({ ...offer, script: basename(scriptPath) } satisfies ScriptOffer))
        return scriptPath
      })
      return { engine, scriptPaths, scriptPath: scriptPaths[0], registrationChanged: setup.registrationChanged, ...claimed }
    },
  }
  return transport
}

/**
 * The entry of each server the dispatch grants. A server the pass resolved no entry for, as one an amendment granted
 * while the pass ran, is left out: bind refuses the request until a later pass rewrites it with the configured entry.
 */
function grantedEntries(dispatch: Dispatch, catalog: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  return Object.fromEntries(dispatch.mcp.filter(name => Object.hasOwn(catalog, name)).map(name => [name, parseMcpConfig(catalog[name])]))
}

const REWRITE_LOCK_WAIT_MS = 5000

/**
 * The request at `path`, rewritten with `servers` first when no worker has started it and the entries it records for
 * them differ. Its id hashes only the dispatch, so a configuration change never moves it to a new path, and bind refuses
 * an entry the configuration no longer holds. startWorker claims a request under the run lock, so one it claimed is never
 * rewritten.
 */
function requestRecordingServers(runDir: string, path: string, servers: Record<string, McpServerConfig>): Request {
  const recorded = readRequest(path)
  if (isStartedOrCancelled(path) || !mismatchedMcpServers(recorded.catalog, servers).length) return recorded
  const release = acquireRunLock(runDir, REWRITE_LOCK_WAIT_MS)
  try {
    const current = readRequest(path)
    if (isStartedOrCancelled(path) || !mismatchedMcpServers(current.catalog, servers).length) return current
    const rewritten = { ...current, catalog: servers }
    writeAtomicFile(path, JSON.stringify(rewritten))
    return rewritten
  } finally { release() }
}

function isStartedOrCancelled(path: string): boolean {
  return existsSync(`${path}.started`) || existsSync(`${path}.cancelled`)
}

/**
 * The unstarted requests that a Workflow which may still run binds itself, so no pass offers them in another script:
 * each is the next worker a continuation handed that Workflow's item, or may yet hand it, or the first worker of a
 * script that a pass wrote and its parent session launched.
 */
function claimedByRunningWorkflows(runDir: string, profileDir: string, unstarted: ReadonlyArray<{ request: Request; path: string }>): string[] {
  if (!unstarted.length) return []
  const handingOf = continuationHandoffs(runDir, unstarted.map(({ request }) => request))
  const evidence = workflowEvidence(runDir, profileDir)
  return unstarted.filter(({ request, path }) => {
    const handing = handingOf.get(request.id)
    if (handing !== undefined && isHandedToRunningItem(evidence, handing, request.id)) return true
    const offer = readScriptOffer(`${path}${OFFER_SUFFIX}`)
    return offer !== undefined && isOfferedToRunningWorkflow(evidence, profileDir, offer, request.id)
  }).map(({ request }) => request.id)
}

interface WorkflowEvidence {
  /** Whether a Workflow record of a parent session names an agent of the request that has not stopped. */
  hasRecordedAgentRunning(requestId: string): boolean
  /** Whether a Workflow with no record has an agent that bound the request, in a session that may still run it. */
  hasRecordlessAgentRunning(requestId: string): boolean
}

// Each index is read once per pass, and only when a claimed request needs it.
function workflowEvidence(runDir: string, profileDir: string): WorkflowEvidence {
  let recorded: ReturnType<typeof recordedAgentLocator> | undefined
  let recordless: ReturnType<typeof recordlessWorkflowLocator> | undefined
  return {
    hasRecordedAgentRunning: requestId => (recorded ??= recordedAgentLocator(runDir, profileDir))(requestId).some(agent => !agent.terminal),
    hasRecordlessAgentRunning: requestId => (recordless ??= recordlessWorkflowLocator(runDir, profileDir))(requestId).some(agent => liveSession(profileDir, agent)),
  }
}

/**
 * Whether the Workflow whose item a continuation handed `next` may still run. Running evidence decides even beside an
 * ended record: a Workflow that ended without binding the handing request, such as one refused at bind, leaves a record
 * naming it while the record-less Workflow that bound it later still runs.
 */
function isHandedToRunningItem(evidence: WorkflowEvidence, handing: string, next: string): boolean {
  return evidence.hasRecordedAgentRunning(handing) || evidence.hasRecordedAgentRunning(next) || evidence.hasRecordlessAgentRunning(handing)
}

const OFFER_SUFFIX = '.offered'

/** What a pass recorded on writing a request into a Workflow script as its item's first worker. */
interface ScriptOffer {
  /** The script's file name in the run directory. */
  script: string
  /** The parent session the pass ran in, which received the script. */
  sessionId: string
  /** When the pass wrote the script, in epoch ms. */
  offeredAt: number
  /** The parent session's transcript and its length then; the session's launch of the script is written after it. */
  transcript?: { path: string; length: number }
}

/**
 * Whether the Workflow of the script a request was last offered in may still bind it. A record for the script means
 * that Workflow ended, unless a recorded agent of the request has not stopped. With no record it may run while a process
 * of the session that received the script, started before the offer, lives, unless that session's transcript shows the
 * script never launched.
 */
function isOfferedToRunningWorkflow(evidence: WorkflowEvidence, profileDir: string, offer: ScriptOffer, requestId: string): boolean {
  if (evidence.hasRecordedAgentRunning(requestId)) return true
  if (hasScriptRecord(profileDir, offer)) return false
  return parentSessionMayRun(profileDir, offer) && !isLaunchRefuted(offer)
}

function readScriptOffer(path: string): ScriptOffer | undefined {
  const offer = readJsonOrUndefined(path)
  if (!isJsonObject(offer) || typeof offer.script !== 'string' || typeof offer.sessionId !== 'string' || typeof offer.offeredAt !== 'number') return undefined
  const transcript = transcriptPosition(offer.transcript)
  return { script: offer.script, sessionId: offer.sessionId, offeredAt: offer.offeredAt, ...(transcript ? { transcript } : {}) }
}

function transcriptPosition(value: unknown): ScriptOffer['transcript'] {
  return isJsonObject(value) && typeof value.path === 'string' && typeof value.length === 'number' ? { path: value.path, length: value.length } : undefined
}

/** The session's transcript and its current length, when the profile holds it. */
function sessionTranscript(profileDir: string, sessionId: string): Pick<ScriptOffer, 'transcript'> {
  const projects = join(profileDir, 'projects')
  for (const slug of entriesOrNone(projects)) {
    const path = join(projects, slug, `${sessionId}.jsonl`)
    if (existsSync(path)) return { transcript: { path, length: statSync(path).size } }
  }
  return {}
}

const WORKFLOW_RECORD = /^wf_.+\.json$/

/** Whether the offering session holds a Workflow record of the script; Claude Code writes one when a Workflow ends. */
function hasScriptRecord(profileDir: string, offer: ScriptOffer): boolean {
  const projects = join(profileDir, 'projects')
  return entriesOrNone(projects).some(slug => {
    const records = join(projects, slug, offer.sessionId, 'workflows')
    return entriesOrNone(records).some(name => WORKFLOW_RECORD.test(name) && recordedScript(join(records, name)) === offer.script)
  })
}

function recordedScript(path: string): string | undefined {
  const record = readJsonOrUndefined(path)
  return isJsonObject(record) && typeof record.scriptPath === 'string' ? basename(record.scriptPath) : undefined
}

const SESSION_PROCESS_FILE = /^\d+\.json$/

/**
 * Whether a live process of the session that received the offer may run its script. A process that started after the
 * offer is a later resume of the session, which never launched it. A sessions directory that cannot be listed counts as
 * live.
 */
function parentSessionMayRun(profileDir: string, offer: ScriptOffer): boolean {
  const directory = join(profileDir, 'sessions')
  const names = sessionProcessFiles(directory)
  if (names === undefined) return true
  return names.some(name => {
    const entry = sessionProcessOf(readJsonOrUndefined(join(directory, name)))
    if (entry?.sessionId !== offer.sessionId || !pidLiveness(entry.pid, undefined, 'Parent session process').alive) return false
    const startedAt = processStartedAt(entry.pid)
    return startedAt === undefined || startedAt <= offer.offeredAt
  })
}

// Undefined when the directory exists but cannot be listed; an absent one holds no session.
function sessionProcessFiles(directory: string): string[] | undefined {
  try { return readdirSync(directory).filter(name => SESSION_PROCESS_FILE.test(name)) }
  catch (error) { return error instanceof Error && 'code' in error && error.code === 'ENOENT' ? [] : undefined }
}

function sessionProcessOf(value: unknown): { pid: number; sessionId: string } | undefined {
  if (!isJsonObject(value) || typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid < 2 || typeof value.sessionId !== 'string') return undefined
  return { pid: value.pid, sessionId: value.sessionId }
}

/**
 * Whether the parent session's transcript, from the offer on, shows the script never launched: no Workflow call names
 * it, or each one that does failed. An unknown or unreadable transcript refutes nothing.
 */
function isLaunchRefuted(offer: ScriptOffer): boolean {
  if (!offer.transcript) return false
  const appended = textAfter(offer.transcript.path, offer.transcript.length)
  if (appended === undefined) return false
  const launches = new Map<string, boolean>()
  for (const block of appended.split('\n').flatMap(contentBlocks)) {
    if (isWorkflowCallOf(block, offer.script)) launches.set(String(block.id), true)
    else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && launches.has(block.tool_use_id) && block.is_error === true) launches.set(block.tool_use_id, false)
  }
  return ![...launches.values()].includes(true)
}

function isWorkflowCallOf(block: JsonObject, script: string): boolean {
  const { input } = block
  return block.type === 'tool_use' && block.name === 'Workflow' && typeof block.id === 'string' && isJsonObject(input) && typeof input.scriptPath === 'string' && basename(input.scriptPath) === script
}

// A line that is not a transcript record, such as the tail of one written while the offer was recorded, holds none.
function contentBlocks(line: string): JsonObject[] {
  const record = parseJsonOrUndefined(line)
  const message = isJsonObject(record) ? record.message : undefined
  const content = isJsonObject(message) ? message.content : undefined
  return Array.isArray(content) ? content.filter(isJsonObject) : []
}

// A transcript only grows, so one shorter than the recorded length was replaced and tells nothing.
function textAfter(path: string, offset: number): string | undefined {
  const descriptor = openForReadingOrNone(path)
  if (descriptor === undefined) return undefined
  try {
    const length = fstatSync(descriptor).size - offset
    if (length < 0) return undefined
    const buffer = Buffer.alloc(length)
    let filled = 0
    while (filled < length) {
      const count = readSync(descriptor, buffer, filled, length - filled, offset + filled)
      if (!count) break
      filled += count
    }
    return buffer.subarray(0, filled).toString('utf8')
  } finally { closeSync(descriptor) }
}

// A transcript that is gone or unreadable is no evidence either way.
function openForReadingOrNone(path: string): number | undefined {
  try { return openSync(path, 'r') } catch { return undefined }
}

type JsonObject = Record<string, unknown>

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Text that is not JSON holds no evidence.
function parseJsonOrUndefined(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

// A file that is missing or unreadable holds no evidence.
function readJsonOrUndefined(path: string): unknown {
  if (!existsSync(path)) return undefined
  try { return parseJsonOrUndefined(readFileSync(path, 'utf8')) } catch { return undefined }
}

// A directory that is missing or unreadable holds no entries to search.
function entriesOrNone(directory: string): string[] {
  try { return readdirSync(directory) } catch { return [] }
}

const HANDOFF_LOCK_WAIT_MS = 5000

/**
 * For each request, the completed request whose continuation handed it over or may yet hand it over. A continuation
 * persists its answer under the run lock, so reading the answers under that lock leaves none to land between the reads.
 */
function continuationHandoffs(runDir: string, requests: readonly Request[]): Map<string, string> {
  const release = acquireRunLock(runDir, HANDOFF_LOCK_WAIT_MS)
  try {
    const handedBy = persistedHandoffs(join(runDir, 'requests'))
    const latestHandoff = latestWorkflowHandoff(runDir)
    const handingOf = new Map<string, string>()
    for (const request of requests) {
      const handing = handedBy.get(request.id) ?? latestHandoff(request)
      if (handing !== undefined) handingOf.set(request.id, handing)
    }
    return handingOf
  } finally { release() }
}

/** Each next request a persisted continuation named, mapped to the completed request that handed it over. */
function persistedHandoffs(directory: string): Map<string, string> {
  const handedBy = new Map<string, string>()
  for (const name of readdirSync(directory).filter(name => /^[a-f0-9]{32}\.json\.advance$/.test(name))) {
    const next = handedOverRequest(JSON.parse(readFileSync(join(directory, name), 'utf8')))
    if (next !== undefined) handedBy.set(next, name.slice(0, 32))
  }
  return handedBy
}

const WORKFLOW_RECEIPT_SESSION = /^workflow-request:([a-f0-9]{32})$/

/**
 * The latest worker of the request's stage revision that a Workflow completed, when its continuation's answer names
 * `request` or it has persisted none and may still hand `request` over. A pass can dispatch the next request after that
 * continuation released the stage and before it persisted its answer, or bank the completion before the continuation did.
 */
function latestWorkflowHandoff(runDir: string): (request: Request) => string | undefined {
  let run: Run | undefined
  return request => {
    const scope = request.dispatch.controller
    if (!scope) return undefined
    run ??= parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
    const latest = run.receipts.filter(receipt => receipt.stage === scope.stage && (receipt.generation ?? 0) === scope.generation).at(-1)
    const handing = latest && WORKFLOW_RECEIPT_SESSION.exec(latest.session)?.[1]
    if (!handing || handing === request.id) return undefined
    const path = join(runDir, 'requests', `${handing}.json`)
    if (!existsSync(path)) return undefined
    const answer = persistedAnswer(path)
    if (answer !== undefined && handedOverRequest(answer) !== request.id) return undefined
    const handingScope = readRequest(path).dispatch.controller
    return handingScope?.planHash === scope.planHash && handingScope.generation === scope.generation ? handing : undefined
  }
}

// Undefined while the request's continuation has persisted no answer.
function persistedAnswer(requestPath: string): unknown {
  try { return JSON.parse(readFileSync(`${requestPath}.advance`, 'utf8')) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function handedOverRequest(continuation: unknown): string | undefined {
  if (typeof continuation !== 'object' || continuation === null || !('status' in continuation) || continuation.status !== 'next' || !('next' in continuation)) return undefined
  const next = continuation.next
  return typeof next === 'object' && next !== null && 'id' in next && typeof next.id === 'string' ? next.id : undefined
}

// The run journal is read once, and only when some request is unstarted.
function retryHold(runDir: string, now: number): (request: Request) => HeldRetry | undefined {
  let run: Run | undefined
  return request => {
    const stage = request.dispatch.controller?.stage
    if (!stage) return undefined
    run ??= parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
    return heldRetry(run, stage, now)
  }
}

const SERIAL_EFFORT_RELEASE = '2.1.292'

/**
 * Claude Code releases before 2.1.292 drop the serial Agent call's effort, so such a worker runs at its definition's
 * default. `agent` is the AI_AGENT value naming the parent's release; `efforts` are the batch's planned efforts.
 */
export function serialEffortWarning(agent: string | undefined, efforts: readonly string[]): string | undefined {
  const differing = [...new Set(efforts.filter(effort => effort !== WORKER_DEFAULT_EFFORT))]
  if (!differing.length) return undefined
  const release = claudeCodeVersion(agent)
  if (release && compareVersions(release, SERIAL_EFFORT_RELEASE) >= 0) return undefined
  const planned = `the planned ${differing.join(', ')} effort`
  return release
    ? `downbeat: Claude Code ${release} is older than ${SERIAL_EFFORT_RELEASE} and drops the serial Agent effort, so these workers run at their definition's ${WORKER_DEFAULT_EFFORT} instead of ${planned}.`
    : `downbeat: AI_AGENT names no Claude Code release; releases before ${SERIAL_EFFORT_RELEASE} drop the serial Agent effort, so these workers may run at their definition's ${WORKER_DEFAULT_EFFORT} instead of ${planned}.`
}

export function recordDeliveryFailure(runDir: string, reason: string): object {
  if (!reason.trim()) throw new Error('Delivery failure requires the exact error')
  const release = acquireRunLock(runDir)
  try {
    const paths: unknown = JSON.parse(readFileSync(join(runDir, 'native-batch.json'), 'utf8'))
    if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string' || !/^[a-f0-9]{32}\.json$/.test(path))) throw new Error('Invalid native batch record')
    const requests = paths.map(path => join(runDir, 'requests', path))
    for (const path of requests) {
      readRequest(path)
      if (existsSync(`${path}.started`)) throw new Error('A worker already started; wait or reconcile its outcome before retrying delivery')
    }
    let attempts = 0
    for (const path of requests) {
      const file = `${path}.delivery-failures`
      const failures = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
      failures.push({ reason, at: new Date().toISOString() })
      writeAtomicFile(file, JSON.stringify(failures))
      attempts = Math.max(attempts, failures.length)
    }
    return { attempts, retryAllowed: attempts < 2 }
  } finally { release() }
}
