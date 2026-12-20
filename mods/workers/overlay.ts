// The worker telemetry map: each Downbeat Workflow worker this Claude Code process runs, joined to the Downbeat request
// it serves by the request path of a bind call answered without error (every attempt, a retry included) and by the one
// its spawn's prompt names; with when it was first seen, the model its spawn was answered with, what it last did as a
// short preview, when it was last active and how its run ended. One join numbers each request's agents in the order
// first seen, for the debug log and the deck alike. A tool's input never leaves previewOf: the overlay keeps the tool's
// name and a file's basename or a program's name, nothing else of it. What it keeps (a spawn's label and model, tool
// names, basenames and programs, end reasons and models) is made safe to draw, the label keeping its lines, and kept
// whole word by word, never redacted here: the deck redacts it where it draws it (../deck/view.tsx), then clips what it
// draws, and draws a spawn's model only as its family's word (./rows.ts). Bounded to WORKER_AGENTS_KEPT agents, live
// ones before ended ones, then the most recently active; its store value survives a module reload. The store is one
// file every process of the profile writes: each stored agent names the session that observed it, a sync takes in the
// agents other sessions stored and writes this session's own over them, and after a reload the session's stored agents
// are its own again. The deck reads the overlay at a time: an agent with no end that another session observed, or that
// no request of the run holds, draws running only while it was active within QUIET_FROM_MS. Pure: the progress mod
// hands in each event's fields, the session id and the time, and reads and writes the store.
import { isObject } from '../../scripts/lib/checkpoint-protocol.ts'
import { clip, cutBetweenWords, isRunId, REQUEST_FILE, safeLines, safeText } from '../lib/text.ts'

/** The `$.store` key the overlay's copy lives under. */
export const WORKERS_STORE_KEY = 'workers'
/** Agents kept at most; past it an ended one goes before a live one, the least recently active first. */
export const WORKER_AGENTS_KEPT = 512
/** Previews kept per agent, newest first. */
export const WORKER_PREVIEWS_KEPT = 3
/** The store value drops each agent not active for this long. */
export const WORKER_KEPT_MS = 24 * 60 * 60_000
/** A tool's name standing alone as its preview is cut to this many columns; it comes from the tool, not its input. */
export const PREVIEW_MOST_COLUMNS = 40
/**
 * An agent with no end and no activity for this long is quiet: flagged quiet while it is this session's own attempt at
 * a request, and no longer drawn running otherwise.
 */
export const QUIET_FROM_MS = 5 * 60_000

const WORKERS_SCHEMA = 1
/** A kept label, preview, end reason or model holds at most this many characters, more than a row draws of it. */
const KEPT_TEXT_MOST_CHARACTERS = 120

/** Control, format (bidi and zero-width among them), surrogate, private-use and unassigned characters, and line breaks. */
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/u
/** An agent id as the engine mints it: printable ASCII with no space, so a debug line names it as one word. */
const AGENT_ID = /^[\x21-\x7e]{1,128}$/
/** A session id as the engine mints it, held to the same printable shape. */
const SESSION_ID = AGENT_ID
const WORKER_AGENT_TYPE = /^downbeat-worker-[0-9a-f]{12}-(?:implementer|reviewer)-v2$/
const WORKER_TOOL = /^mcp__downbeat_worker_[0-9a-f]{12}_v2_(?:implementer|reviewer)__(bind|call|complete)$/
/** Downbeat's worker prompt starts by naming the request file, then a space. */
const BIND_PROMPT = /^Bind request ([^ ]+) /
const CALL_NAME = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/
const FILE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
/**
 * The start of a Bash command: the `NAME=value` words before its program, then the program's word. Words split on the
 * shell's own blanks only (space, tab, newline), never on other Unicode spaces the shell keeps inside a word.
 */
const COMMAND_START = /^[ \t\n]*((?:[A-Za-z_][A-Za-z0-9_]*=[^ \t\n]*[ \t\n]+)*)([^ \t\n]*)/
const COMMAND_BLANKS = /[ \t\n]+/
/** An assignment whose value opens no quote, escape, substitution or other command, so the next word is the program. */
const PLAIN_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=[^'"\\`$(){};&|<>]*$/
const PROGRAM_WORD = /^[A-Za-z0-9._/+-]+$/

/** A Downbeat request file a path proves: `<runDir>/requests/<32 hex>.json`, its run directory `<dir>/.downbeat/runs/<runId>`. */
export type DownbeatRequest = { runDir: string; runId: string; requestId: string }
/** A Downbeat Workflow worker's spawn: its cleaned label, and the request its prompt proves when it proves one. */
export type DownbeatSpawn = { label: string; request?: DownbeatRequest }
/** A worker's bind call that proves its request. */
export type DownbeatBind = { agentId: string; request: DownbeatRequest }
/** The fields of an `agent.spawn` event the classifier reads. */
export type SpawnFacts = { workflow?: unknown; subagentType: string; prompt: string; description: string }
/** What a spawn's `next` answered: the started agent's id and the model it runs on, or a refusal. */
export type SpawnOutcome = { agentId?: string; deny?: string; model?: string }
/** What a worker turn's usage reports; each count may be missing. */
export type TurnUsageFacts = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  model?: string
}

/** How a worker's run ended: `inputTokens` counts every input token, cached or not, its responses read. */
export type WorkerEnd = { reason: string; durationMs: number; at: number; inputTokens?: number; outputTokens?: number; model?: string }

/** One agent as the overlay knows it; times are milliseconds since the epoch. */
export type WorkerAgent = {
  readonly agentId: string
  readonly requestId?: string
  readonly runDir?: string
  readonly label?: string
  readonly spawnedAt?: number
  /** The model its spawn was answered with, as the engine resolved it or a hook named it. */
  readonly spawnModel?: string
  readonly boundAt?: number
  readonly lastActiveAt: number
  readonly previews: readonly string[]
  readonly ended?: Readonly<WorkerEnd>
  /** The session that observed the agent, as the store names it; this session's own agents get its id when written. */
  readonly sessionId?: string
  /**
   * Set on the copies the overlay hands the deck at a time (WorkerOverlay.viewAt) when the deck may not draw the agent
   * running: it has no end and was not active within QUIET_FROM_MS of that time, and either no request of the run
   * holds it or this session did not observe it.
   */
  readonly isStale?: boolean
}
/** An agent that bound or was spawned for a request, numbered from 1 in the order the overlay first saw each. */
export type WorkerAttempt = WorkerAgent & { readonly attempt: number }
/** An agent newly joined to its request by its bind or its spawn. */
export type WorkerAttribution = { agentId: string; requestId: string; attempt: number; via: 'bind' | 'spawn' }

/** One run's workers: each request's attempts, and, first seen first, the agents of the run no request of it holds. */
export type WorkerAttemptsSource = {
  attempts(requestId: string): WorkerAttempt[]
  unattributed(): WorkerAgent[]
}

/** What the deck reads of the overlay. */
export type WorkerOverlayView = {
  attempts(requestId: string): WorkerAttempt[]
  agent(agentId: string): WorkerAgent | undefined
  agents(): WorkerAgent[]
  runWorkers(runId: string, requestIds: ReadonlySet<string>): WorkerAttemptsSource
}

export type StoredWorker = Omit<WorkerAgent, 'agentId' | 'previews' | 'ended' | 'isStale'> & { previews: string[]; ended?: WorkerEnd }
/** The value under WORKERS_STORE_KEY. */
export type WorkersStore = { schema: typeof WORKERS_SCHEMA; agents: Record<string, StoredWorker> }

/**
 * One sync of the overlay with the store: the value to write over what the store holds, the overlay's revision that
 * value holds, whether that write is needed, and whether the sync changed what the overlay holds of other sessions.
 */
export type WorkersSync = { value: WorkersStore; revision: number; isWriteNeeded: boolean; isRefreshed: boolean }

type AgentEntry = {
  agentId: string
  requestId?: string
  runDir?: string
  label?: string
  spawnedAt?: number
  spawnModel?: string
  boundAt?: number
  lastActiveAt: number
  previews: string[]
  ended?: WorkerEnd
  sessionId?: string
}

type WorkerTool = 'bind' | 'call' | 'complete'

/** What a bind shows of itself, as previewOf draws it. */
const BIND_PREVIEW: WorkerTool = 'bind'

/**
 * A preview, end reason or model the overlay keeps: made safe to draw on one row and cut to KEPT_TEXT_MOST_CHARACTERS
 * between words, so the deck never draws part of a secret too short for it to redact.
 */
const keptText = (text: string): string => cutBetweenWords(safeText(text), KEPT_TEXT_MOST_CHARACTERS)

/** A spawn's label as the overlay keeps it: as keptText keeps a text, but with its lines, which the deck redacts by. */
const keptLabel = (text: string): string => cutBetweenWords(safeLines(text), KEPT_TEXT_MOST_CHARACTERS)

/** A spawn's model as the overlay keeps it: a string as keptText keeps it, unless nothing of it is left; else none. */
function keptModel(model: unknown): string | undefined {
  if (typeof model !== 'string') return undefined
  const kept = keptText(model)
  return kept === '' ? undefined : kept
}

export const isAgentId = (value: unknown): value is string => typeof value === 'string' && AGENT_ID.test(value)

const isSessionId = (value: unknown): value is string => typeof value === 'string' && SESSION_ID.test(value)

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const isCount = (value: unknown): value is number => isTime(value) && value >= 0

function assertTime(at: number): void {
  if (!isTime(at)) throw new RangeError(`not a time: ${String(at)}`)
}

/** An absolute path's segments, or undefined when it is relative or holds an empty, `.` or `..` segment. */
function plainSegments(path: string): string[] | undefined {
  if (!path.startsWith('/')) return undefined
  const segments = path.slice(1).split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..') ? segments : undefined
}

/** The id of the request whose own file `fileName` names, and none for a marker file. */
function requestIdOfFile(fileName: string): string | undefined {
  const [, requestId, marker] = REQUEST_FILE.exec(fileName) ?? []
  return marker === undefined ? requestId : undefined
}

/** The request a printable, plain, absolute `<dir>/.downbeat/runs/<runId>/requests/<32 hex>.json` path proves. */
export function downbeatRequestPath(text: string): DownbeatRequest | undefined {
  if (UNPRINTABLE.test(text)) return undefined
  const segments = plainSegments(text)
  if (!segments || segments.length < 5) return undefined
  const [downbeatDirectory, runsDirectory, runId, requestsDirectory, fileName] = segments.slice(-5)
  const requestId = fileName === undefined ? undefined : requestIdOfFile(fileName)
  if (downbeatDirectory !== '.downbeat' || runsDirectory !== 'runs' || requestsDirectory !== 'requests') return undefined
  if (runId === undefined || !isRunId(runId) || fileName === undefined || requestId === undefined) return undefined
  return { runDir: text.slice(0, -`/requests/${fileName}`.length), runId, requestId }
}

/** Which of a Downbeat worker's own MCP tools `tool` names, if one. */
function workerToolOf(tool: string): WorkerTool | undefined {
  const name = WORKER_TOOL.exec(tool)?.[1]
  return name === 'bind' || name === 'call' || name === 'complete' ? name : undefined
}

/** The request a worker's bind call proves, read from the `requestPath` argument alone. */
function bindRequestOf(tool: string, input: unknown): DownbeatRequest | undefined {
  if (workerToolOf(tool) !== 'bind' || !isObject(input) || typeof input.requestPath !== 'string') return undefined
  return downbeatRequestPath(input.requestPath)
}

/**
 * A Downbeat worker's spawn: a Workflow agent of a Downbeat worker type. Its request is proven when the prompt starts
 * `Bind request <path> ` with a proven request path; a spawn proving none is still a Downbeat worker, unattributed.
 */
export function downbeatSpawn(e: SpawnFacts): DownbeatSpawn | undefined {
  if (!isObject(e.workflow) || !WORKER_AGENT_TYPE.test(e.subagentType)) return undefined
  const path = BIND_PROMPT.exec(e.prompt)?.[1]
  const request = path === undefined ? undefined : downbeatRequestPath(path)
  return { label: keptLabel(e.description), ...(request ? { request } : {}) }
}

/** A worker's bind call, from a worker loop, naming a proven request path. */
export function downbeatBind(e: unknown): DownbeatBind | undefined {
  if (!isObject(e) || typeof e.tool !== 'string' || !isAgentId(e.agentId)) return undefined
  const request = bindRequestOf(e.tool, e)
  return request && { agentId: e.agentId, request }
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  return typeof value === 'string' ? value : undefined
}

/** The last segment of a path, split at either slash. */
function fileNameOf(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/** The basename of the program a Bash command runs, when its words before it are plain assignments and its own are plain. */
function programOf(command: string): string | undefined {
  const [, assignments = '', word = ''] = COMMAND_START.exec(command) ?? []
  const areAssignmentsPlain = assignments.split(COMMAND_BLANKS).every(assignment => assignment === '' || PLAIN_ASSIGNMENT.test(assignment))
  if (!areAssignmentsPlain || !PROGRAM_WORD.test(word)) return undefined
  return fileNameOf(word)
}

const withDetail = (head: string, detail: string | undefined): string => detail ? `${head} ${detail}` : head

function rawPreview(tool: string, input: Record<string, unknown>): string {
  if (FILE_TOOLS.has(tool)) return withDetail(tool, fileNameOf(stringField(input, 'file_path') ?? stringField(input, 'notebook_path')))
  if (tool === 'Bash') {
    const command = stringField(input, 'command')
    return withDetail(tool, command === undefined ? undefined : programOf(command))
  }
  const workerTool = workerToolOf(tool)
  if (workerTool !== 'call') return workerTool ?? clip(safeText(tool), PREVIEW_MOST_COLUMNS)
  const name = stringField(input, 'name')
  return withDetail('call', name !== undefined && CALL_NAME.test(name) ? name : undefined)
}

/**
 * What a tool call shows of itself: a file tool's name and the file's basename, Bash and its program's basename, a
 * worker's MCP call and the `<server>/<tool>` it calls, a worker's bind or complete by that word, any other tool by its
 * name cut to PREVIEW_MOST_COLUMNS; made safe to draw and kept whole word by word. Reads nothing else of the input.
 */
export function previewOf(tool: string, input: unknown): string {
  return keptText(rawPreview(tool, isObject(input) ? input : {}))
}

/** The debug line of an attribution, ids only. */
export const attributionLine = (attribution: WorkerAttribution): string =>
  `downbeat worker ${attribution.agentId} bound ${attribution.requestId} attempt ${attribution.attempt} via ${attribution.via}`

/** The debug line of a worker's end, ids only. */
export const endLine = (agentId: string, end: WorkerEnd): string => `downbeat worker ${agentId} ended ${end.reason}`

function inputTokensOf(usage: TurnUsageFacts): number | undefined {
  const counts = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens]
  return counts.every(isCount) ? counts.reduce((sum, count) => sum + count, 0) : undefined
}

function workerEnd(reason: string, durationMs: number, usage: TurnUsageFacts | undefined, at: number): WorkerEnd {
  const inputTokens = usage && inputTokensOf(usage)
  const outputTokens = usage?.output_tokens
  const model = usage?.model
  return {
    reason: keptText(reason),
    durationMs: isCount(durationMs) ? durationMs : 0,
    at,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(isCount(outputTokens) ? { outputTokens } : {}),
    ...(typeof model === 'string' ? { model: keptText(model) } : {}),
  }
}

const earliest = (first: number | undefined, second: number | undefined): number | undefined =>
  first === undefined ? second : second === undefined ? first : Math.min(first, second)

/** When the overlay first saw the agent: its spawn or its bind, whichever came first, else its last activity. */
export function firstSeenAt(agent: WorkerAgent): number {
  return earliest(agent.spawnedAt, agent.boundAt) ?? agent.lastActiveAt
}

const byFirstSeen = (first: WorkerAgent, second: WorkerAgent): number => firstSeenAt(first) - firstSeenAt(second)

/** The cap's ranking: live agents before ended ones, then the most recently active first; ties keep their order. */
function capRanking(first: WorkerAgent, second: WorkerAgent): number {
  const endedFirst = Number(first.ended !== undefined) - Number(second.ended !== undefined)
  return endedFirst === 0 ? second.lastActiveAt - first.lastActiveAt : endedFirst
}

/** At most WORKER_AGENTS_KEPT of `agents`, those the cap ranks first, in their order. */
function withinCap<Agent extends WorkerAgent>(agents: readonly Agent[]): Agent[] {
  if (agents.length <= WORKER_AGENTS_KEPT) return [...agents]
  const kept = new Set([...agents].sort(capRanking).slice(0, WORKER_AGENTS_KEPT))
  return agents.filter(agent => kept.has(agent))
}

/** The agent to drop at the cap: the one the cap ranks last, never `kept`. */
function evictedAgentId(agents: ReadonlyMap<string, AgentEntry>, kept: string): string | undefined {
  return [...agents.values()].filter(agent => agent.agentId !== kept).sort(capRanking).at(-1)?.agentId
}

function copyOf(agent: WorkerAgent): AgentEntry {
  return { ...agent, previews: [...agent.previews], ...(agent.ended ? { ended: { ...agent.ended } } : {}) }
}

const isSameStored = (first: WorkerAgent, second: WorkerAgent): boolean => JSON.stringify(storedWorker(first)) === JSON.stringify(storedWorker(second))

const isNewerThan = (stored: WorkerAgent, current: WorkerAgent): boolean =>
  stored.lastActiveAt > current.lastActiveAt || (stored.ended !== undefined && current.ended === undefined)

const hasGoneQuiet = (agent: WorkerAgent, now: number): boolean => agent.ended === undefined && now - agent.lastActiveAt >= QUIET_FROM_MS

const withStale = <Agent extends WorkerAgent>(agent: Agent, isStale: boolean): Agent => isStale ? { ...agent, isStale } : agent

/**
 * The join of agents to requests: the agents whose request `isJoined` takes, grouped by that request as its attempts,
 * numbered from 1 in the order first seen.
 */
function attemptsByRequest(agents: Iterable<WorkerAgent>, isJoined: (requestId: string) => boolean): Map<string, WorkerAttempt[]> {
  const joined = new Map<string, WorkerAgent[]>()
  for (const agent of agents) {
    const requestId = agent.requestId
    if (requestId === undefined || !isJoined(requestId)) continue
    const forRequest = joined.get(requestId)
    if (forRequest) forRequest.push(agent)
    else joined.set(requestId, [agent])
  }
  return new Map([...joined].map(([requestId, forRequest]) => [
    requestId,
    forRequest.sort(byFirstSeen).map((agent, index): WorkerAttempt => ({ ...copyOf(agent), attempt: index + 1 })),
  ]))
}

const runIdOf = (runDir: string): string => runDir.slice(runDir.lastIndexOf('/') + 1)

/**
 * Whether a run's Workers tab lists `agent` apart from its requests: no request proves it, or its request path names the
 * run but none of `requestIds`.
 */
function isUnplacedIn(agent: WorkerAgent, runId: string, requestIds: ReadonlySet<string>): boolean {
  if (agent.requestId === undefined) return true
  return !requestIds.has(agent.requestId) && agent.runDir !== undefined && runIdOf(agent.runDir) === runId
}

/** An agent seen both before a reload, as `stored`, and since, as `current`: what was seen since wins. */
function mergedAgent(stored: AgentEntry, current: AgentEntry): AgentEntry {
  const attribution = current.requestId === undefined ? stored : current
  const spawnedAt = earliest(stored.spawnedAt, current.spawnedAt)
  const boundAt = earliest(stored.boundAt, current.boundAt)
  const label = current.label ?? stored.label
  const spawnModel = current.spawnModel ?? stored.spawnModel
  const ended = current.ended ?? stored.ended
  return {
    agentId: current.agentId,
    ...(attribution.requestId === undefined || attribution.runDir === undefined ? {} : { requestId: attribution.requestId, runDir: attribution.runDir }),
    ...(label === undefined ? {} : { label }),
    ...(spawnedAt === undefined ? {} : { spawnedAt }),
    ...(spawnModel === undefined ? {} : { spawnModel }),
    ...(boundAt === undefined ? {} : { boundAt }),
    lastActiveAt: Math.max(stored.lastActiveAt, current.lastActiveAt),
    previews: [...current.previews, ...stored.previews].slice(0, WORKER_PREVIEWS_KEPT),
    ...(ended ? { ended } : {}),
  }
}

/** The Downbeat workers seen in this process, by agent id in the order first seen. */
export class WorkerOverlay implements WorkerOverlayView {
  private agentsById = new Map<string, AgentEntry>()
  /** This session's own agents: those whose events this overlay noted, and those a store value held under its id. */
  private readonly observedAgentIds = new Set<string>()
  private changes = 0
  private storedChanges = 0

  /** An overlay holding `agents`, at most WORKER_AGENTS_KEPT of them, those the cap ranks first. */
  constructor(agents: readonly WorkerAgent[] = []) {
    for (const agent of withinCap(agents)) this.agentsById.set(agent.agentId, copyOf(agent))
  }

  /** Whether anything changed since the value at the revision last marked stored. */
  get isChanged(): boolean {
    return this.changes > this.storedChanges
  }

  /** A count that grows with every change. */
  get revision(): number {
    return this.changes
  }

  /** The store now holds the overlay as it was at `revision`. */
  markStored(revision: number): void {
    this.storedChanges = Math.max(this.storedChanges, revision)
  }

  /**
   * Whether the agent is this session's own: this overlay noted an event of it, or a store value held it under this
   * session's id; rather than a copy of another session's agent.
   */
  isObserved(agentId: string): boolean {
    return this.observedAgentIds.has(agentId)
  }

  /** Notes a Downbeat worker's spawn once `next` answered it; returns the attribution when it joins the agent to its request. */
  noteSpawn(spawn: DownbeatSpawn, outcome: SpawnOutcome, at: number): WorkerAttribution | undefined {
    const agentId = outcome.agentId
    if (outcome.deny !== undefined || !isAgentId(agentId)) return undefined
    assertTime(at)
    const agent = this.agentsById.get(agentId) ?? this.added(agentId, at)
    const isFirstSpawn = agent.spawnedAt === undefined
    agent.spawnedAt = earliest(agent.spawnedAt, at)
    agent.label ??= spawn.label
    agent.spawnModel ??= keptModel(outcome.model)
    this.markObserved(agent, at)
    const request = spawn.request
    if (!request || !isFirstSpawn) return undefined
    if (agent.requestId === undefined) {
      agent.requestId = request.requestId
      agent.runDir = request.runDir
    }
    return agent.requestId === request.requestId ? this.attributed(agentId, request.requestId, 'spawn') : undefined
  }

  /**
   * Whether noteToolCall, or noteBind once the call is answered without error, would keep anything of this call: a
   * known agent's call, or a bind proving its request.
   */
  isRecordedCall(agentId: string, tool: string, input: unknown): boolean {
    return isAgentId(agentId) && (this.agentsById.has(agentId) || bindRequestOf(tool, input) !== undefined)
  }

  /**
   * Notes a tool call of a worker loop as it starts: a known agent's call, a bind among them, is its latest activity,
   * its preview and its time. A call of an unknown agent is ignored. Returns whether the call was noted.
   */
  noteToolCall(agentId: string, tool: string, input: unknown, at: number): boolean {
    const agent = this.agentsById.get(agentId)
    if (!agent) return false
    assertTime(at)
    this.noteActivity(agent, previewOf(tool, input), at)
    return true
  }

  /**
   * Notes a bind answered without error, made at `at`: it joins the agent to the request it proves, a retry's
   * included, and an agent the overlay did not know comes in with the bind as its activity. Returns the attribution
   * when it joins the agent.
   */
  noteBind(bind: DownbeatBind, at: number): WorkerAttribution | undefined {
    assertTime(at)
    const known = this.agentsById.get(bind.agentId)
    const agent = known ?? this.added(bind.agentId, at)
    if (known) this.markObserved(agent, at)
    else this.noteActivity(agent, BIND_PREVIEW, at)
    return this.bound(agent, bind.request, at)
  }

  /** Notes how a known worker's run ended; returns the end, or undefined for an agent it does not know. */
  noteTurnEnd(agentId: string, reason: string, durationMs: number, usage: TurnUsageFacts | undefined, at: number): WorkerEnd | undefined {
    const agent = this.agentsById.get(agentId)
    if (!agent) return undefined
    assertTime(at)
    agent.ended = workerEnd(reason, durationMs, usage, at)
    this.markObserved(agent, at)
    return agent.ended
  }

  /**
   * Takes in the agents `loaded` from the store that were active within WORKER_KEPT_MS of `now`, those seen since
   * winning; those it holds under `sessionId` are this session's own again.
   */
  adopt(loaded: WorkerOverlay, now: number, sessionId: string): void {
    assertTime(now)
    const merged = new Map<string, AgentEntry>()
    for (const stored of loaded.agentsById.values()) {
      if (now - stored.lastActiveAt > WORKER_KEPT_MS) continue
      const current = this.agentsById.get(stored.agentId)
      merged.set(stored.agentId, current ? mergedAgent(stored, current) : copyOf(stored))
      if (stored.sessionId === sessionId) this.observedAgentIds.add(stored.agentId)
    }
    for (const current of this.agentsById.values()) if (!merged.has(current.agentId)) merged.set(current.agentId, current)
    this.keepWithinCap(merged)
    this.changes += 1
  }

  /**
   * Syncs with `stored`, the value the store holds at `now`, read under session `sessionId` (refreshFrom), then gives
   * the value to write over it: this session's agents as this overlay has them, under its id, and every other agent
   * as the store holds it, else as this overlay does. The write is needed when the overlay changed since the revision
   * last marked stored, or when the store lacks one of this session's agents that value holds, or holds another copy.
   */
  syncWith(stored: unknown, sessionId: string, now: number): WorkersSync {
    assertTime(now)
    const loaded = overlayOf(stored)
    const isRefreshed = loaded !== undefined && this.refreshFrom(loaded, sessionId, now)
    const value = mergedStoreValue(loaded, this, sessionId, now)
    return { value, revision: this.changes, isWriteNeeded: this.isChanged || !this.isHeldBy(loaded, value), isRefreshed }
  }

  /** The overlay as the deck reads it at `now`: each agent of a run's join says whether it went stale by then. */
  viewAt(now: number): WorkerOverlayView {
    return {
      attempts: requestId => this.attempts(requestId),
      agent: agentId => this.agent(agentId),
      agents: () => this.agents(),
      runWorkers: (runId, requestIds) => this.runWorkers(runId, requestIds, now),
    }
  }

  /** The request's attempts, numbered by the join. */
  attempts(requestId: string): WorkerAttempt[] {
    return attemptsByRequest(this.agentsById.values(), joinedId => joinedId === requestId).get(requestId) ?? []
  }

  /**
   * One run's workers from the join: the attempts at each of `requestIds`, numbered as `attempts` numbers them, and,
   * first seen first, the agents the run's requests do not hold: those whose request path names the run, and those no
   * request proves. Read at `now`, an agent with no end and no activity within QUIET_FROM_MS is marked stale when
   * no request of the run holds it or, holding one, this session did not observe it.
   */
  runWorkers(runId: string, requestIds: ReadonlySet<string>, now?: number): WorkerAttemptsSource {
    const isQuietAt = (agent: WorkerAgent): boolean => now !== undefined && hasGoneQuiet(agent, now)
    const joined = attemptsByRequest(this.agentsById.values(), requestId => requestIds.has(requestId))
    const attempts = new Map([...joined].map(([requestId, forRequest]) => [
      requestId,
      forRequest.map(attempt => withStale(attempt, !this.isObserved(attempt.agentId) && isQuietAt(attempt))),
    ]))
    const unattributed = [...this.agentsById.values()].filter(agent => isUnplacedIn(agent, runId, requestIds)).sort(byFirstSeen)
      .map(agent => withStale(copyOf(agent), isQuietAt(agent)))
    return { attempts: requestId => [...(attempts.get(requestId) ?? [])], unattributed: () => [...unattributed] }
  }

  agent(agentId: string): WorkerAgent | undefined {
    const agent = this.agentsById.get(agentId)
    return agent && copyOf(agent)
  }

  /** Every agent, in the order first seen. */
  agents(): WorkerAgent[] {
    return [...this.agentsById.values()].map(copyOf)
  }

  /**
   * Takes in what `loaded`, read from the store at `now`, holds that was active within WORKER_KEPT_MS: each agent of
   * another session as stored there; one stored under `sessionId` that this overlay lacks or holds an older copy of,
   * which is this session's own; never an older copy of one of its own. Returns whether it changed anything.
   */
  private refreshFrom(loaded: WorkerOverlay, sessionId: string, now: number): boolean {
    let isRefreshed = false
    for (const stored of loaded.agentsById.values()) {
      if (now - stored.lastActiveAt > WORKER_KEPT_MS) continue
      const isOwn = this.isObserved(stored.agentId) || stored.sessionId === sessionId
      const current = this.agentsById.get(stored.agentId)
      if (isOwn) this.observedAgentIds.add(stored.agentId)
      if (current && (isSameStored(current, stored) || (isOwn && !isNewerThan(stored, current)))) continue
      this.agentsById.set(stored.agentId, copyOf(stored))
      isRefreshed = true
    }
    if (this.agentsById.size > WORKER_AGENTS_KEPT) this.keepWithinCap(this.agentsById)
    return isRefreshed
  }

  /** Whether `loaded` holds each of this session's agents in `value` as `value` holds it. */
  private isHeldBy(loaded: WorkerOverlay | undefined, value: WorkersStore): boolean {
    return Object.entries(value.agents).every(([agentId, written]) => {
      if (!this.isObserved(agentId)) return true
      const held = loaded?.agentsById.get(agentId)
      return held !== undefined && JSON.stringify(storedWorker(held)) === JSON.stringify(written)
    })
  }

  /** Holds the agents of `agents` the cap ranks first, in their order; an agent dropped is no longer this session's own. */
  private keepWithinCap(agents: ReadonlyMap<string, AgentEntry>): void {
    this.agentsById = new Map(withinCap([...agents.values()]).map(agent => [agent.agentId, agent]))
    for (const agentId of this.observedAgentIds) if (!this.agentsById.has(agentId)) this.observedAgentIds.delete(agentId)
  }

  private added(agentId: string, at: number): AgentEntry {
    const agent: AgentEntry = { agentId, lastActiveAt: at, previews: [] }
    this.agentsById.set(agentId, agent)
    if (this.agentsById.size <= WORKER_AGENTS_KEPT) return agent
    const evicted = evictedAgentId(this.agentsById, agentId)
    if (evicted === undefined) return agent
    this.agentsById.delete(evicted)
    this.observedAgentIds.delete(evicted)
    return agent
  }

  private noteActivity(agent: AgentEntry, preview: string, at: number): void {
    agent.previews = [preview, ...agent.previews].slice(0, WORKER_PREVIEWS_KEPT)
    this.markObserved(agent, at)
  }

  /** The agent's event at `at` was noted here: the agent is this process's own and was active then. */
  private markObserved(agent: AgentEntry, at: number): void {
    agent.lastActiveAt = Math.max(agent.lastActiveAt, at)
    this.observedAgentIds.add(agent.agentId)
    this.changes += 1
  }

  /** A bind joins the agent to its request, a request its spawn named otherwise included; binding it again joins nothing. */
  private bound(agent: AgentEntry, request: DownbeatRequest, at: number): WorkerAttribution | undefined {
    if (agent.requestId === request.requestId && agent.boundAt !== undefined) return undefined
    agent.requestId = request.requestId
    agent.runDir = request.runDir
    agent.boundAt = at
    return this.attributed(agent.agentId, request.requestId, 'bind')
  }

  private attributed(agentId: string, requestId: string, via: WorkerAttribution['via']): WorkerAttribution {
    const attempt = this.attempts(requestId).findIndex(attempt => attempt.agentId === agentId) + 1
    return { agentId, requestId, attempt, via }
  }
}

function storedEnd(value: unknown): WorkerEnd | undefined {
  if (!isObject(value) || typeof value.reason !== 'string' || !isCount(value.durationMs) || !isTime(value.at)) return undefined
  const { inputTokens, outputTokens, model } = value
  if ((inputTokens !== undefined && !isCount(inputTokens)) || (outputTokens !== undefined && !isCount(outputTokens))) return undefined
  if (model !== undefined && typeof model !== 'string') return undefined
  return {
    reason: keptText(value.reason),
    durationMs: value.durationMs,
    at: value.at,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(model === undefined ? {} : { model: keptText(model) }),
  }
}

/** The request a stored run directory and request id prove together as a request path. */
function storedRequest(requestId: unknown, runDir: unknown): DownbeatRequest | undefined {
  if (typeof requestId !== 'string' || typeof runDir !== 'string') return undefined
  const request = downbeatRequestPath(`${runDir}/requests/${requestId}.json`)
  return request?.runDir === runDir ? request : undefined
}

const isOptionalTime = (value: unknown): value is number | undefined => value === undefined || isTime(value)

/**
 * One stored agent, its strings made safe again; undefined when any field is malformed or it was never spawned or bound.
 * A spawn model that is not a string leaves the agent without one, as an entry that stores none does.
 */
function storedAgent(agentId: string, entry: unknown): WorkerAgent | undefined {
  if (!isAgentId(agentId) || !isObject(entry) || !isTime(entry.lastActiveAt) || !Array.isArray(entry.previews)) return undefined
  const { label, spawnedAt, boundAt, previews, sessionId } = entry
  const spawnModel = keptModel(entry.spawnModel)
  if (!isOptionalTime(spawnedAt) || !isOptionalTime(boundAt) || (spawnedAt === undefined && boundAt === undefined)) return undefined
  if ((label !== undefined && typeof label !== 'string') || !previews.every(preview => typeof preview === 'string')) return undefined
  if (sessionId !== undefined && !isSessionId(sessionId)) return undefined
  const isUnattributed = entry.requestId === undefined && entry.runDir === undefined
  const request = storedRequest(entry.requestId, entry.runDir)
  const ended = entry.ended === undefined ? undefined : storedEnd(entry.ended)
  if ((!isUnattributed && !request) || (entry.ended !== undefined && !ended)) return undefined
  return {
    agentId,
    ...(request ? { requestId: request.requestId, runDir: request.runDir } : {}),
    ...(label === undefined ? {} : { label: keptLabel(label) }),
    ...(spawnedAt === undefined ? {} : { spawnedAt }),
    ...(spawnModel === undefined ? {} : { spawnModel }),
    ...(boundAt === undefined ? {} : { boundAt }),
    lastActiveAt: entry.lastActiveAt,
    previews: previews.slice(0, WORKER_PREVIEWS_KEPT).map(keptText),
    ...(ended ? { ended } : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

/** The overlay a store value holds, malformed entries left out; undefined for a missing, malformed or other-schema value. */
export function overlayOf(stored: unknown): WorkerOverlay | undefined {
  if (!isObject(stored) || stored.schema !== WORKERS_SCHEMA || !isObject(stored.agents)) return undefined
  return new WorkerOverlay(Object.entries(stored.agents).flatMap(([agentId, entry]) => {
    const agent = storedAgent(agentId, entry)
    return agent ? [agent] : []
  }))
}

function storedWorker(agent: WorkerAgent): StoredWorker {
  return {
    ...(agent.requestId === undefined || agent.runDir === undefined ? {} : { requestId: agent.requestId, runDir: agent.runDir }),
    ...(agent.label === undefined ? {} : { label: agent.label }),
    ...(agent.spawnedAt === undefined ? {} : { spawnedAt: agent.spawnedAt }),
    ...(agent.spawnModel === undefined ? {} : { spawnModel: agent.spawnModel }),
    ...(agent.boundAt === undefined ? {} : { boundAt: agent.boundAt }),
    lastActiveAt: agent.lastActiveAt,
    previews: [...agent.previews],
    ...(agent.ended ? { ended: { ...agent.ended } } : {}),
    ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
  }
}

/** The store value holding `agents` active within WORKER_KEPT_MS of `now`, at most WORKER_AGENTS_KEPT of them. */
function storeValueOf(agents: readonly WorkerAgent[], now: number): WorkersStore {
  const kept = withinCap(agents.filter(agent => now - agent.lastActiveAt <= WORKER_KEPT_MS))
  return { schema: WORKERS_SCHEMA, agents: Object.fromEntries(kept.map(agent => [agent.agentId, storedWorker(agent)])) }
}

/** The store's next value: the overlay's agents active within WORKER_KEPT_MS of `now`, at most WORKER_AGENTS_KEPT of them. */
export function overlayStoreValue(overlay: WorkerOverlayView, now: number): WorkersStore {
  return storeValueOf(overlay.agents(), now)
}

/**
 * The store's next value written over `loaded`, what it holds now, which another process of the profile may have
 * written since this one last read it: each of this session's agents is the overlay's, under `sessionId`; every other
 * one is `loaded`'s where it holds the agent and the overlay's copy where it does not; then as overlayStoreValue keeps
 * them.
 */
function mergedStoreValue(loaded: WorkerOverlay | undefined, overlay: WorkerOverlay, sessionId: string, now: number): WorkersStore {
  const merged = new Map((loaded?.agents() ?? []).map(agent => [agent.agentId, agent]))
  for (const agent of overlay.agents()) {
    if (overlay.isObserved(agent.agentId)) merged.set(agent.agentId, { ...agent, sessionId })
    else if (!merged.has(agent.agentId)) merged.set(agent.agentId, agent)
  }
  return storeValueOf([...merged.values()], now)
}
