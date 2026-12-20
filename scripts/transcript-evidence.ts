import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { canonicalModel, isServingModel, servedEffortOf, type ModelFallback } from './served-model.js'
import { contextReader, type Compaction } from './transcript-context.js'

export interface TokenCounts { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWrite5mTokens: number; cacheWrite1hTokens: number }
export interface ModelTokens extends TokenCounts { messages: number }
export interface WorkerUsage extends TokenCounts {
  source: 'transcript'
  transcripts: number
  messages: number
  byModel: Record<string, ModelTokens>
  advisor?: Record<string, ModelTokens>
  refused?: Record<string, ModelTokens>
  outputIncompleteMessages?: number
  nonStandardMessages?: number
  compactions?: Compaction[]
  servedTools?: string[]
}
export interface TranscriptEvidence { usage: WorkerUsage; models: string[]; versions: string[]; fallbacks: ModelFallback[]; efforts: string[] }

type Fields = Record<string, unknown>
interface Leg { kind: 'billed' | 'advisor' | 'refused'; model: string; counts: TokenCounts }
/** One Workflow agent that bound a request: its transcript, whether it ended, and the Workflow record naming it. */
export interface BoundAgent { transcript: string; terminal: boolean; record: string }

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens'] as const
const TERMINAL_AGENT_STATES = ['done', 'error', 'stopped']

function fields(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined
}

function tokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function noTokens(): TokenCounts {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }
}

function addTokens(target: TokenCounts, counts: TokenCounts): void {
  for (const field of TOKEN_FIELDS) target[field] += counts[field]
}

export function isWorkerUsage(value: unknown): value is WorkerUsage {
  const usage = fields(value)
  return usage?.source === 'transcript' && Boolean(fields(usage.byModel))
}

// Whatever of the cache write the split does not place in the 1-hour tier was written for 5 minutes, which is also the
// tier of a write recorded without any split.
function counts(usage: Fields): TokenCounts {
  const written = tokens(usage.cache_creation_input_tokens)
  const hour = Math.min(written, tokens(fields(usage.cache_creation)?.ephemeral_1h_input_tokens))
  return { inputTokens: tokens(usage.input_tokens), outputTokens: tokens(usage.output_tokens), cacheReadTokens: tokens(usage.cache_read_input_tokens), cacheWrite5mTokens: written - hour, cacheWrite1hTokens: hour }
}

// Top-level usage covers only the turn's own `message` legs. Advisor and other legs are billed beside it at their own
// model. After a server-side refusal fallback the top level repeats the last fallback leg: the fallback legs are
// charged, except a last one that was refused again, and the refused original legs never are.
function messageLegs(model: string, stopReason: unknown, usage: Fields): Leg[] {
  const iterations = (Array.isArray(usage.iterations) ? usage.iterations : []).map(fields).filter((leg): leg is Fields => Boolean(leg))
  const leg = (kind: Leg['kind'], entry: Fields): Leg => ({ kind, model: isServingModel(entry.model) ? entry.model : model, counts: counts(entry) })
  const fallbacks = iterations.filter(entry => entry.type === 'fallback_message')
  const own = iterations.filter(entry => entry.type === 'message')
  const legs: Leg[] = fallbacks.length
    ? [...own.map(entry => leg('refused', entry)), ...fallbacks.map((entry, index) => leg(index === fallbacks.length - 1 && stopReason === 'refusal' ? 'refused' : 'billed', entry))]
    : [{ kind: 'billed', model, counts: { ...counts(usage), ...(own.length ? splitOf(own) : {}) } }]
  for (const entry of iterations) {
    if (entry.type === 'advisor_message') legs.push(leg('advisor', entry))
    else if (entry.type !== 'message' && entry.type !== 'fallback_message') legs.push(leg('billed', entry))
  }
  return legs
}

// The top-level 5-minute/1-hour split can disagree with the cache-write total on advisor turns; the legs' splits sum.
function splitOf(legs: Fields[]): Pick<TokenCounts, 'cacheWrite5mTokens' | 'cacheWrite1hTokens'> {
  const split = { cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }
  for (const leg of legs.map(counts)) { split.cacheWrite5mTokens += leg.cacheWrite5mTokens; split.cacheWrite1hTokens += leg.cacheWrite1hTokens }
  return split
}

// Claude Code writes one record per content block, all sharing the API message id; only the last carries the final
// usage. A message whose last record has neither a stop reason nor iterations never had its final usage written.
export function evidenceFromLines(lines: Iterable<string>): TranscriptEvidence {
  const final = new Map<string, { model: string; stopReason: unknown; usage: Fields }>()
  const models: string[] = []
  const versions: string[] = []
  const efforts: string[] = []
  const fallbacks: ModelFallback[] = []
  const context = contextReader()
  const addFallback = (from: unknown, to: unknown, category: unknown) => {
    if (!isServingModel(from) || !isServingModel(to)) return
    const fallback: ModelFallback = { from, to, ...(typeof category === 'string' && category ? { category } : {}) }
    if (!fallbacks.some(known => known.from === from && known.to === to && known.category === fallback.category)) fallbacks.push(fallback)
  }
  for (const line of lines) {
    let record: Fields | undefined
    try { record = fields(JSON.parse(line)) } catch { continue }
    if (!record) continue
    context.read(record)
    if (typeof record.version === 'string' && !versions.includes(record.version)) versions.push(record.version)
    if (record.type === 'system' && record.subtype === 'model_refusal_fallback') addFallback(record.originalModel ?? record.original_model, record.fallbackModel ?? record.fallback_model, record.apiRefusalCategory ?? record.api_refusal_category)
    const message = record.type === 'assistant' ? fields(record.message) : undefined
    const usage = fields(message?.usage)
    if (!message || !usage || !isServingModel(message.model) || typeof message.id !== 'string') continue
    if (!models.includes(message.model)) models.push(message.model)
    const effort = servedEffortOf(record)
    if (effort && !efforts.includes(effort)) efforts.push(effort)
    for (const block of Array.isArray(message.content) ? message.content.map(fields) : []) {
      if (block?.type === 'fallback') addFallback(fields(block.from)?.model, fields(block.to)?.model, fields(block.trigger)?.category)
    }
    final.set(message.id, { model: message.model, stopReason: message.stop_reason, usage })
  }
  const usage: WorkerUsage = { source: 'transcript', transcripts: 1, messages: final.size, ...noTokens(), byModel: {} }
  let outputIncomplete = 0
  let nonStandard = 0
  for (const { model, stopReason, usage: reported } of final.values()) {
    if (!stopReason && !(Array.isArray(reported.iterations) && reported.iterations.length)) outputIncomplete++
    if (reported.speed === 'fast' || reported.inference_geo === 'us') nonStandard++
    for (const leg of messageLegs(model, stopReason, reported)) {
      const bucket = leg.kind === 'billed' ? usage.byModel : (usage[leg.kind] ??= {})
      const entry = bucket[canonicalModel(leg.model)] ??= { ...noTokens(), messages: 0 }
      addTokens(entry, leg.counts)
      entry.messages++
      if (leg.kind !== 'refused') addTokens(usage, leg.counts)
    }
  }
  if (outputIncomplete) usage.outputIncompleteMessages = outputIncomplete
  if (nonStandard) usage.nonStandardMessages = nonStandard
  Object.assign(usage, context.records())
  return { usage, models, versions, fallbacks, efforts }
}

function* linesOf(sources: string[]): Generator<string> {
  for (const source of sources) yield* source.split('\n')
}

// One worker can span several transcripts when more than one agent bound its request; message ids never repeat across
// them. Nothing is returned unless every transcript is readable and together they hold a model message, so partial
// usage is never recorded as final. One of them may hold none: an agent can fail before its first response.
export function readTranscriptEvidence(paths: string[]): TranscriptEvidence | undefined {
  if (!paths.length) return undefined
  let sources: string[]
  try { sources = paths.map(path => readFileSync(path, 'utf8')) } catch { return undefined }
  const evidence = evidenceFromLines(linesOf(sources))
  if (!evidence.usage.messages) return undefined
  evidence.usage.transcripts = paths.length
  return evidence
}

/** The account limit that ended a worker: the window and reset when the API named them, and Claude Code's message. */
export interface ProviderLimit { kind?: string; resetsAt?: string; message: string; at?: string }

// A worker's last turn is its last assistant or user record; Claude Code appends attachments and system notes after it.
function terminalTurn(lines: Iterable<string>): Fields | undefined {
  let last: Fields | undefined
  for (const line of lines) {
    let record: Fields | undefined
    try { record = fields(JSON.parse(line)) } catch { continue }
    if (record?.type === 'assistant' || record?.type === 'user') last = record
  }
  return last
}

function firstTextOf(record: Fields): string {
  const content = fields(record.message)?.content
  const text = Array.isArray(content) ? content.map(fields).find(block => block?.type === 'text' && typeof block.text === 'string')?.text : undefined
  return typeof text === 'string' ? text.slice(0, 500) : ''
}

// Claude Code ends a turn the API refused for a usage, rate or credit limit with a synthetic API-error message whose
// `error` is `rate_limit`; `quotaLimits` names the window and its reset in epoch seconds when the limit has one.
function providerLimitOf(record: Fields): ProviderLimit | undefined {
  if (record.isApiErrorMessage !== true || record.error !== 'rate_limit') return undefined
  const quota = fields(record.quotaLimits)
  const kind = typeof quota?.rateLimitType === 'string' && quota.rateLimitType ? quota.rateLimitType : undefined
  const seconds = quota?.resetsAt
  const resetsAt = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined
  return { ...(kind ? { kind } : {}), ...(resetsAt ? { resetsAt } : {}), message: firstTextOf(record), ...(typeof record.timestamp === 'string' ? { at: record.timestamp } : {}) }
}

export function providerLimitFromLines(lines: Iterable<string>): ProviderLimit | undefined {
  const turn = terminalTurn(lines)
  return turn && providerLimitOf(turn)
}

// One worker can span several transcripts when an agent reconnected to its request; the one whose last turn came last
// ended it, or the later one in `paths` when the turns carry no order. Throws when a transcript cannot be read.
function lastEndingTurn(paths: readonly string[]): { turn: Fields; index: number; time: number } | undefined {
  let ending: { turn: Fields; index: number; time: number } | undefined
  for (const [index, path] of paths.entries()) {
    const turn = terminalTurn(readFileSync(path, 'utf8').split('\n'))
    if (!turn) continue
    const time = typeof turn.timestamp === 'string' && Number.isFinite(Date.parse(turn.timestamp)) ? Date.parse(turn.timestamp) : -Infinity
    if (!ending || time >= ending.time) ending = { turn, index, time }
  }
  return ending
}

// A transcript that cannot be read leaves the ending unknown.
export function readProviderLimit(paths: string[]): ProviderLimit | undefined {
  let ending: { turn: Fields } | undefined
  try { ending = lastEndingTurn(paths) } catch { return undefined }
  return ending && providerLimitOf(ending.turn)
}

// Claude Code ends an agent whose Workflow the parent session stopped with a user turn opening on this marker:
// `[Request interrupted by user]`, or `[Request interrupted by user for tool use]` while a tool call was pending.
const INTERRUPTION_MARKER = '[Request interrupted by user'

/**
 * The interruption a transcript ends on, with its time in epoch ms when the turn carries one: undefined unless the last
 * turn is Claude Code's interruption marker, and when the transcript cannot be read.
 */
export function interruptionOf(path: string): { at?: number } | undefined {
  let turn: Fields | undefined
  try { turn = terminalTurn(readFileSync(path, 'utf8').split('\n')) } catch { return undefined }
  if (turn?.type !== 'user' || !firstTextOf(turn).startsWith(INTERRUPTION_MARKER)) return undefined
  const at = typeof turn.timestamp === 'string' ? Date.parse(turn.timestamp) : NaN
  return Number.isFinite(at) ? { at } : {}
}

/** How a worker ended: an account limit, a network or authentication failure, its parent session's exit, or anything else. */
export type WorkerEndingClass = 'provider-limit' | 'network' | 'auth' | 'parent-exit' | 'other'

/** A worker's ending, with the message that ended it, a limit's reset, and the API's HTTP status when it named one. */
export interface WorkerEnding { class: WorkerEndingClass; message: string; resetsAt?: string; status?: number }

/** What the Workflow that ran a worker shows about it; only a parent exit depends on it. */
export interface WorkerEndingContext {
  /** Claude Code wrote the Workflow's record, which it does once the Workflow ends. */
  hasWorkflowRecord: boolean
  /** The types of the agent's entries in the Workflow journal, in order. */
  journalEntryTypes: readonly string[]
  /** A session process that may be running the Workflow is alive, as `liveSession` in worker-lifecycle.ts decides. */
  isSessionLive: boolean
}

/** A worker transcript with what its Workflow shows about the agent that wrote it. */
export interface WorkerTranscript { transcript: string; context: WorkerEndingContext }

const AUTH_ERRORS: readonly string[] = ['oauth_org_not_allowed', 'authentication_failed']
const NETWORK_ERROR = 'server_error'
const SYNTHETIC_MODEL = '<synthetic>'
const noTurnEnding = (): WorkerEnding => ({ class: 'other', message: 'The transcript holds no turn' })

function apiErrorStatusOf(record: Fields): Pick<WorkerEnding, 'status'> {
  const status = record.apiErrorStatus
  return typeof status === 'number' && Number.isInteger(status) ? { status } : {}
}

// Claude Code ends a turn whose API request failed for good with a synthetic assistant message naming the error.
function syntheticApiErrorOf(record: Fields): string | undefined {
  const isSynthetic = record.type === 'assistant' && record.isApiErrorMessage === true && fields(record.message)?.model === SYNTHETIC_MODEL
  return isSynthetic && typeof record.error === 'string' ? record.error : undefined
}

function isToolResultTurn(record: Fields): boolean {
  const content = fields(record.message)?.content
  return record.type === 'user' && Array.isArray(content) && content.some(block => fields(block)?.type === 'tool_result')
}

// The parent session runs a worker's tools, so one that exited mid-call leaves the tool use without its result.
function isPendingToolUseTurn(record: Fields): boolean {
  const message = fields(record.message)
  const content = message?.content
  return record.type === 'assistant' && record.isApiErrorMessage !== true && message?.stop_reason === 'tool_use' && Array.isArray(content) && content.some(block => fields(block)?.type === 'tool_use')
}

function isAbandonedByParent(context: WorkerEndingContext): boolean {
  const types = context.journalEntryTypes
  return !context.hasWorkflowRecord && !context.isSessionLive && types.length > 0 && types.every(type => type === 'started')
}

function otherEndingMessage(record: Fields): string {
  if (record.isApiErrorMessage === true) return `API error ${String(record.error)}: ${firstTextOf(record)}`
  if (record.type === 'assistant') return `The last turn ended on ${String(fields(record.message)?.stop_reason ?? 'no stop reason')}`
  return 'The last record is a user turn without proof that the parent session exited'
}

function endingOf(turn: Fields, context: WorkerEndingContext): WorkerEnding {
  const limit = providerLimitOf(turn)
  if (limit) return { class: 'provider-limit', message: limit.message, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}), ...apiErrorStatusOf(turn) }
  const apiError = syntheticApiErrorOf(turn)
  if (apiError === NETWORK_ERROR) return { class: 'network', message: firstTextOf(turn), ...apiErrorStatusOf(turn) }
  if (apiError && AUTH_ERRORS.includes(apiError)) return { class: 'auth', message: firstTextOf(turn), ...apiErrorStatusOf(turn) }
  if (isToolResultTurn(turn) && isAbandonedByParent(context)) return { class: 'parent-exit', message: 'The parent session exited while the worker waited on a tool result: its Workflow has no record and its journal shows it started only' }
  if (isPendingToolUseTurn(turn) && isAbandonedByParent(context)) return { class: 'parent-exit', message: 'The parent session exited while it ran the worker\'s tool call: its Workflow has no record and its journal shows it started only' }
  return { class: 'other', message: otherEndingMessage(turn), ...apiErrorStatusOf(turn) }
}

/**
 * Classifies how a worker's transcript ends, admitting only endings that prove an infrastructure failure: an account
 * limit, a network or authentication failure Claude Code reported as its last turn, or a parent exit, which takes a tool
 * result as the last turn and a context showing a record-less Workflow, a journal with this agent started only and no
 * live session. Anything else, a normal or empty ending included, is `other`.
 */
export function workerEnding(lines: Iterable<string>, context: WorkerEndingContext): WorkerEnding {
  const turn = terminalTurn(lines)
  return turn ? endingOf(turn, context) : noTurnEnding()
}

/** The ending of a worker that may span several transcripts, decided by the one whose last turn came last; `other` when one cannot be read. */
export function readWorkerEnding(transcripts: readonly WorkerTranscript[]): WorkerEnding {
  return readDecidedEnding(transcripts).ending
}

/** A worker's ending with the transcript whose last turn decided it and that turn's time in epoch ms, when it has one. */
export interface DecidedEnding { ending: WorkerEnding; transcript?: string; endedAt?: number }

/** `readWorkerEnding`, with what decided it; no transcript when none holds a turn or one cannot be read. */
export function readDecidedEnding(transcripts: readonly WorkerTranscript[]): DecidedEnding {
  let ending: { turn: Fields; index: number; time: number } | undefined
  try { ending = lastEndingTurn(transcripts.map(({ transcript }) => transcript)) }
  catch (error) { return { ending: { class: 'other', message: `A worker transcript cannot be read: ${error instanceof Error ? error.message : String(error)}` } } }
  if (!ending) return { ending: noTurnEnding() }
  const decider = transcripts[ending.index]
  return { ending: endingOf(ending.turn, decider.context), transcript: decider.transcript, ...(Number.isFinite(ending.time) ? { endedAt: ending.time } : {}) }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}

function realPath(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}

function pathExists(path: string): boolean {
  try { lstatSync(path); return true } catch { return false }
}

function list(directory: string): string[] {
  try { return readdirSync(directory) } catch { return [] }
}

function firstLines(path: string, count: number, limit = 1 << 20): string {
  let descriptor: number
  try { descriptor = openSync(path, 'r') } catch { return '' }
  try {
    const buffer = Buffer.alloc(limit)
    let length = 0
    let newlines = 0
    while (length < limit && newlines < count) {
      const read = readSync(descriptor, buffer, length, Math.min(65536, limit - length), length)
      if (!read) break
      for (let index = length; index < length + read; index++) if (buffer[index] === 10) newlines++
      length += read
    }
    return buffer.subarray(0, length).toString('utf8').split('\n').slice(0, count).join('\n')
  } finally { closeSync(descriptor) }
}

function boundRequests(text: string): string[] {
  return [...text.matchAll(/\/requests\/([a-f0-9]{32})\.json with /g)].map(match => match[1])
}

const WORKER_BIND_TOOL = /^mcp__(downbeat_worker_[a-f0-9]{12}_v2_(?:implementer|reviewer))__bind$/

// Claude Code saves a tool result too large to keep inline to a file and leaves a pointer: a <persisted-output> block
// naming <tool call id>.json, or, for an MCP result over its token cap (2.1.296), an error naming the plain-text
// mcp-<server>-<tool>-<epoch ms>.txt.
function persistedResult(content: string, toolUseId: string, server: string): string | undefined {
  const saved = content.match(/^<persisted-output>\nOutput too large [^\n]*\. Full output saved to: ([^\n]+)\n/)?.[1]
  if (saved) {
    if (basename(saved) !== `${toolUseId}.json` || basename(dirname(saved)) !== 'tool-results') return undefined
    try { return JSON.parse(readFileSync(saved, 'utf8')).find((item: { type: string }) => item.type === 'text')?.text } catch { return undefined }
  }
  const text = content.match(/^Error: result \([^)\n]*\) exceeds maximum allowed tokens\. Output has been saved to ([^\n]+\.txt)\.\n/)?.[1]
  if (!text || !new RegExp(`^mcp-${server}-bind-\\d+\\.txt$`).test(basename(text)) || basename(dirname(text)) !== 'tool-results') return undefined
  try { return readFileSync(text, 'utf8') } catch { return undefined }
}

interface BindCall { path: string; server: string }

function bindCallOf(block: Fields): (BindCall & { id: string }) | undefined {
  const server = block.type === 'tool_use' && typeof block.name === 'string' ? WORKER_BIND_TOOL.exec(block.name)?.[1] : undefined
  const requestPath = fields(block.input)?.requestPath
  if (!server || typeof block.id !== 'string' || typeof requestPath !== 'string') return undefined
  const path = realPath(requestPath)
  return path ? { id: block.id, path, server } : undefined
}

function resultTextOf(block: Fields): string | undefined {
  if (typeof block.content === 'string') return block.content
  const text = Array.isArray(block.content) ? block.content.map(fields).find(item => item?.type === 'text')?.text : undefined
  return typeof text === 'string' ? text : undefined
}

function bindResultOf(block: Fields, calls: Map<string, BindCall>): { handle: string; path: string } | undefined {
  if (block.type !== 'tool_result' || block.is_error || typeof block.tool_use_id !== 'string') return undefined
  const call = calls.get(block.tool_use_id)
  const inline = resultTextOf(block)
  if (!call || inline === undefined) return undefined
  const handle = fields(parseJson(persistedResult(inline, block.tool_use_id, call.server) ?? inline))?.handle
  return typeof handle === 'string' ? { handle, path: call.path } : undefined
}

/** Reads a worker transcript record by record for its successful downbeat bind calls, inline or saved to a file. */
export interface BindReader {
  read(record: unknown): void
  /** Each handle a bind returned, with the real path of the request it bound. */
  bound: Map<string, string>
}

export function bindReader(): BindReader {
  const calls = new Map<string, BindCall>()
  const bound = new Map<string, string>()
  const read = (record: unknown) => {
    const content = fields(fields(record)?.message)?.content
    if (!Array.isArray(content)) return
    for (const block of content.map(fields)) {
      if (!block) continue
      const call = bindCallOf(block)
      if (call) calls.set(call.id, call)
      const result = bindResultOf(block, calls)
      if (result) bound.set(result.handle, result.path)
    }
  }
  return { read, bound }
}

/** Each handle a transcript's downbeat bind calls returned, with the real path of the request it bound; none when it cannot be read. */
export function readTranscriptBinds(path: string): Map<string, string> {
  const reader = bindReader()
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return reader.bound }
  for (const line of text.split('\n')) reader.read(parseJson(line))
  return reader.bound
}

// Session ids are Claude Code UUIDs; anything else in the run's record is ignored rather than joined into a path.
function parentSessionDirectories(runDir: string, profileDir: string): string[] {
  const sessions = readJson(join(runDir, 'parent-sessions.json'))
  if (!Array.isArray(sessions)) return []
  const projects = join(profileDir, 'projects')
  const slugs = list(projects)
  return sessions.filter((session): session is string => typeof session === 'string' && /^[A-Za-z0-9-]+$/.test(session))
    .flatMap(session => slugs.map(slug => join(projects, slug, session)).filter(directory => existsSync(directory)))
}

// Workflow records keep the script path the run handed over. Run directories move with their worktrees, so a record
// belongs to this run when its script's file name is one this run generated; downbeat script names are unique.
function workflowAgents(runDir: string, sessions: string[]): Map<string, BoundAgent[]> {
  const scripts = new Set(list(runDir).filter(name => /^workflow-.+\.js$/.test(name)))
  const agents = new Map<string, BoundAgent[]>()
  for (const session of sessions) {
    for (const name of list(join(session, 'workflows')).filter(name => /^wf_.+\.json$/.test(name))) {
      const record = fields(readJson(join(session, 'workflows', name)))
      if (typeof record?.scriptPath !== 'string' || !scripts.has(basename(record.scriptPath)) || typeof record.runId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(record.runId) || !Array.isArray(record.workflowProgress)) continue
      for (const agent of record.workflowProgress.map(fields)) {
        if (agent?.type !== 'workflow_agent' || typeof agent.agentId !== 'string' || !/^[A-Za-z0-9]+$/.test(agent.agentId) || typeof agent.promptPreview !== 'string') continue
        for (const id of boundRequests(agent.promptPreview)) {
          const bound = agents.get(id) ?? []
          bound.push({ transcript: join(session, 'subagents', 'workflows', record.runId, `agent-${agent.agentId}.jsonl`), terminal: TERMINAL_AGENT_STATES.includes(String(agent.state)), record: join(session, 'workflows', name) })
          agents.set(id, bound)
        }
      }
    }
  }
  return agents
}

function serialTranscripts(sessions: string[]): Map<string, string[]> {
  const transcripts = new Map<string, string[]>()
  for (const session of sessions) {
    for (const name of list(join(session, 'subagents')).filter(name => /^agent-.+\.jsonl$/.test(name))) {
      const path = join(session, 'subagents', name)
      for (const id of new Set(boundRequests(firstLines(path, 3)))) transcripts.set(id, [...transcripts.get(id) ?? [], path])
    }
  }
  return transcripts
}

/** The transcript a request's stop record names, when that file exists. */
export function stopHookTranscript(requestPath: string): string | undefined {
  const transcript = fields(readJson(`${requestPath}.worker-stopped`))?.transcript
  return typeof transcript === 'string' && existsSync(transcript) ? transcript : undefined
}

// Transcripts are named only once the worker has stopped: its stop hook's record names one, otherwise the parent
// session's Workflow records name every agent that bound the request, and a serial worker whose connection ended is
// found by the request path in its prompt. An agent still running means its transcript is not final yet. Workflow
// `tokens` counts only the last context, so it is never used. The index is read once per locator.
export function workerTranscriptLocator(runDir: string, profileDir?: string): (requestId: string) => string[] | undefined {
  return workerLocator(runDir, profileDir).transcripts
}

function workerLocator(runDir: string, profileDir?: string) {
  let sessions: string[] | undefined
  let workflow: Map<string, BoundAgent[]> | undefined
  let serial: Map<string, string[]> | undefined
  const agentsOf = (requestId: string): BoundAgent[] | undefined => {
    if (!profileDir) return undefined
    sessions ??= parentSessionDirectories(runDir, profileDir)
    workflow ??= workflowAgents(runDir, sessions)
    return workflow.get(requestId)
  }
  const transcripts = (requestId: string): string[] | undefined => {
    const requestPath = join(runDir, 'requests', `${requestId}.json`)
    const stopped = stopHookTranscript(requestPath)
    if (stopped) return [stopped]
    if (!profileDir) return undefined
    const agents = agentsOf(requestId)
    if (agents?.length) {
      if (agents.some(agent => !agent.terminal)) return undefined
      const present = [...new Set(agents.map(agent => agent.transcript))].filter(path => existsSync(path))
      return present.length ? present : undefined
    }
    if (!existsSync(`${requestPath}.ended`)) return undefined
    serial ??= serialTranscripts(sessions!)
    return serial.get(requestId)
  }
  return { transcripts, agentsOf }
}

/** The agents the Workflow records of this run's parent sessions name for a request, ended or not; read once per locator. */
export function recordedAgentLocator(runDir: string, profileDir: string): (requestId: string) => readonly BoundAgent[] {
  const locator = workerLocator(runDir, profileDir)
  return requestId => locator.agentsOf(requestId) ?? []
}

/** A claimed Workflow worker whose every agent ended on an account limit: the limit and the Workflow records naming it. */
export interface LimitStoppedWorker { limit: ProviderLimit; records: string[] }

// Claude Code 2.1.289 ends a turn the API refused for a limit before the Stop and SubagentStop hooks run, so a Workflow
// agent the limit stopped leaves no stop evidence, and its supervisor keeps the request claimed. Its Workflow records
// and its own last turn still prove it stopped and why.
export function limitStoppedLocator(runDir: string, profileDir: string): (requestId: string) => LimitStoppedWorker | undefined {
  const locator = workerLocator(runDir, profileDir)
  return requestId => {
    const agents = locator.agentsOf(requestId)
    if (!agents?.length) return undefined
    const transcripts = locator.transcripts(requestId)
    const limit = transcripts && readProviderLimit(transcripts)
    return limit ? { limit, records: [...new Set(agents.map(agent => agent.record))] } : undefined
  }
}

/** The parent session of a Workflow whose agent bound a request: what decides whether that session still runs it. */
export interface BoundWorkflowSession {
  /** The parent session that ran the Workflow. */
  sessionId: string
  /** When the Workflow's journal was last written, in epoch ms. */
  journalWrittenAt: number
  /** The request the agent bound; its `.supervisor` record names the profile whose Claude Code ran the agent. */
  requestPath: string
}

/** A Workflow agent that bound a request in a run with no record that no other session took over. */
export interface RecordlessWorkflowAgent extends BoundWorkflowSession {
  transcript: string
  runId: string
  agentId: string
  /** The handles the agent's bind calls for the request returned. */
  handles: string[]
  /** The types of the agent's entries in the run's journal, in order. */
  journalEntryTypes: string[]
}

const RUN_ID = /^[A-Za-z0-9_-]+$/
const AGENT_TRANSCRIPT = /^agent-([A-Za-z0-9]+)\.jsonl$/
const REQUEST_FILE = /^([a-f0-9]{32})\.json$/
const BIND_LINES = 64

interface RunJournal { entries: Fields[]; writtenAt: number }

/**
 * Every session directory under `projects` that holds Workflow run `runId`. A session that resumes another session's
 * run links the run's folder into its own and writes the run's record there.
 */
export function workflowRunSessions(projects: string, runId: string): string[] {
  return list(projects).flatMap(slug => list(join(projects, slug)).map(session => join(projects, slug, session)))
    .filter(session => pathExists(join(session, 'subagents', 'workflows', runId)))
}

function isRecordlessRun(projects: string, session: string, runId: string): boolean {
  if (existsSync(join(session, 'workflows', `${runId}.json`))) return false
  return workflowRunSessions(projects, runId).every(holder => holder === session)
}

// Read before its modification time, so a write landing in between makes the journal look newer, never older.
function readRunJournal(path: string): RunJournal | undefined {
  try {
    const entries = readFileSync(path, 'utf8').split('\n').map(line => fields(parseJson(line))).filter((entry): entry is Fields => Boolean(entry))
    return { entries, writtenAt: statSync(path).mtimeMs }
  } catch { return undefined }
}

function boundRequestHandles(transcript: string, requests: string): Map<string, string[]> {
  const reader = bindReader()
  for (const line of firstLines(transcript, BIND_LINES).split('\n')) reader.read(parseJson(line))
  const handles = new Map<string, string[]>()
  for (const [handle, path] of reader.bound) {
    const requestId = dirname(path) === requests ? REQUEST_FILE.exec(basename(path))?.[1] : undefined
    if (requestId) handles.set(requestId, [...handles.get(requestId) ?? [], handle])
  }
  return handles
}

function recordlessRunAgents(session: string, runId: string, journal: RunJournal, requests: string): [string, RecordlessWorkflowAgent][] {
  const directory = join(session, 'subagents', 'workflows', runId)
  return list(directory).flatMap(name => {
    const agentId = AGENT_TRANSCRIPT.exec(name)?.[1]
    if (!agentId) return []
    const transcript = join(directory, name)
    const journalEntryTypes = journal.entries.filter(entry => entry.agentId === agentId && typeof entry.type === 'string').map(entry => String(entry.type))
    return [...boundRequestHandles(transcript, requests)].map(([requestId, handles]): [string, RecordlessWorkflowAgent] => [requestId, {
      transcript, sessionId: basename(session), runId, agentId, handles, journalEntryTypes, journalWrittenAt: journal.writtenAt, requestPath: join(requests, `${requestId}.json`),
    }])
  })
}

function recordlessAgentIndex(runDir: string, profileDir: string): Map<string, RecordlessWorkflowAgent[]> {
  const located = new Map<string, RecordlessWorkflowAgent[]>()
  const requests = realPath(join(runDir, 'requests'))
  if (!requests) return located
  const projects = join(profileDir, 'projects')
  for (const session of parentSessionDirectories(runDir, profileDir)) {
    for (const runId of list(join(session, 'subagents', 'workflows')).filter(name => RUN_ID.test(name) && isRecordlessRun(projects, session, name))) {
      const journal = readRunJournal(join(session, 'subagents', 'workflows', runId, 'journal.jsonl'))
      for (const [requestId, agent] of journal ? recordlessRunAgents(session, runId, journal, requests) : []) located.set(requestId, [...located.get(requestId) ?? [], agent])
    }
  }
  return located
}

/**
 * Finds the agents of this run's parent sessions that bound a request in a Workflow run with no record, which is what a
 * parent session that exited mid-Workflow leaves: Claude Code writes the record only when the Workflow ends. An agent
 * counts when the first lines of its transcript hold a bind of the request, inline or saved to a file. The index is
 * read once per locator.
 */
export function recordlessWorkflowLocator(runDir: string, profileDir: string): (requestId: string) => RecordlessWorkflowAgent[] {
  let agents: Map<string, RecordlessWorkflowAgent[]> | undefined
  return requestId => (agents ??= recordlessAgentIndex(runDir, profileDir)).get(requestId) ?? []
}

export function locateWorkerTranscripts(runDir: string, requestId: string, profileDir?: string): string[] | undefined {
  return workerTranscriptLocator(runDir, profileDir)(requestId)
}
