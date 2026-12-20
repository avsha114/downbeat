// The world beneath the downbeat mods in a kit test: the file system from an
// in-memory map, the clock from mock.clock, the environment from mock.env, and
// the ui/command/session calls the plugin passes on, recorded, its toasts and notifications among them, and
// its panes kept as the engine keeps them, with which one is shown and which holds the keyboard;
// the store from mock.store, each attention and workers value written recorded, and
// what another process of the profile writes there between the plugin's own calls; the
// worker spawns and tool calls that reached the bottom, each spawn answered from a
// queue the test fills and each call of a tool the test names answered as it says; the
// root the kit loaded the plugin from; and the checkpoint
// world, which records what the checkpoint mod compacts and submits. Not a test
// file, so `claude plugin test` loads it only through the tests that import it.
import { mock } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type {
  AgentSpawnInput, AgentSpawnResult, On, PaneOpenArgs, PromptAutocompleteSuggestion, SessionRateLimit, ToolCallInput, UiNotifyResult, UiPane,
} from 'claude-code'
import { ATTENTION_STORE_KEY } from '../../deck/attention.ts'
import { WORKERS_STORE_KEY } from '../../workers/overlay.ts'

export const NOW = Date.parse('2026-10-02T09:00:00Z')
export const ROOT = '/repo'
export const HOME = '/home/dev'
export const SID = '0f2c9a4e-5b7d-4e1a-9c3b-6d8e2f1a7b90'

export type File = { text: string; mtimeMs: number; size?: number }
/** Files by absolute path; a directory is every path prefix of a file. */
export type Files = Record<string, File>

export type WorldOptions = {
  listed?: Array<{ name: string; plugin?: string }>
  root?: string
  env?: Record<string, string>
  closeDenied?: string
  panesDenied?: string
  openDenied?: string
  prior?: PromptAutocompleteSuggestion[]
  /** What the plugin's store holds at the start, as a reload of the module finds it. */
  store?: Record<string, unknown>
  /** While set, read at each call so a test may set it later, `$.clock.now()` answers this instead of the time. */
  clockTime?: number
  /** While set, read at each call so a test may set it later, how the hook beneath answers `$.ui.notify`. */
  notifyFault?: NotifyFault
}

/**
 * The engine's keyboard over the plugin's panes: which pane holds it, if any. `isFocusRefused`, read at each open, makes
 * the surface refuse every `focus` request, as text in the composer or a dialog does. `release` gives the keys back to
 * the prompt, as Escape does; `give` hands them to an open pane, as ctrl+x Tab does.
 */
export type PaneKeyboard = { focusedId?: string; isFocusRefused: boolean; release: () => void; give: (id: string) => void }

/**
 * Keeps `panes` as the engine does: an open grants its `focus` request only while no pane holds the keyboard and the
 * surface does not refuse it; a pane opened while another holds the keyboard is seated behind that one, as a tab; the
 * pane holding the keyboard is the one shown; closing it frees the keyboard and shows the last pane left. Returns the
 * keyboard and what an open and an allowed close do to the list. A test may still set or delete a pane by hand, as the
 * engine keeping one through a reload or dropping one unasked does.
 */
function paneKeyboard(panes: Map<string, UiPane>) {
  let shownId: string | undefined
  const keyboard: PaneKeyboard = {
    isFocusRefused: false,
    release: () => {
      delete keyboard.focusedId
      sync()
    },
    give: id => {
      if (!panes.has(id)) return
      keyboard.focusedId = id
      shownId = id
      sync()
    },
  }
  function sync(): void {
    if (keyboard.focusedId !== undefined && !panes.has(keyboard.focusedId)) delete keyboard.focusedId
    if (shownId === undefined || !panes.has(shownId)) shownId = [...panes.keys()].at(-1)
    for (const [id, pane] of panes) panes.set(id, { ...pane, isShown: id === shownId, isFocused: id === keyboard.focusedId })
  }
  return {
    keyboard,
    opened: (open: PaneOpenArgs): void => {
      const isNew = !panes.has(open.id)
      panes.set(open.id, { id: open.id, title: open.title ?? open.id, isShown: false, isFocused: false, isPlaced: true })
      if (open.focus === true && !keyboard.isFocusRefused && keyboard.focusedId === undefined) return keyboard.give(open.id)
      if (isNew && keyboard.focusedId === undefined) shownId = open.id
      sync()
    },
    closed: (id: string): void => {
      panes.delete(id)
      sync()
    },
  }
}

/** A toast the plugin raised. */
export type Toast = { text: string; timeoutMs?: number }

/** Records each toast the plugin raises; `fault`, read at each toast, refuses it. */
function recordsToasts(on: On, toasts: Toast[], fault: () => string | undefined): void {
  on('ui.toast', ($, e) => {
    const message = fault()
    if (message) return { deny: message }
    toasts.push({ text: e.text, ...(e.timeoutMs === undefined ? {} : { timeoutMs: e.timeoutMs }) })
    return { value: undefined }
  })
}

/** A notification the plugin raised, as `$.ui.notify` passed it on. */
export type Notification = { text: string; title?: string }

/** Why a notification was not sent, as UiNotifyResult closes the set. */
export type NotSentReason = Extract<UiNotifyResult, { isSent: false }>['reason']

/**
 * How the hook beneath answers a notification instead of sending it: a hook's refusal, a hook that throws (which the
 * engine skips, so the call rejects from the bottom of the kit's chain), or no channel sending it, with the reason.
 */
export type NotifyFault = { deny: string } | { throws: string } | { notSent: NotSentReason }

/** What the channel answers when nothing is wrong. */
const SENT: UiNotifyResult = { isSent: true, channel: 'terminal_bell' }

/** Records each notification the plugin raises, then answers it as `fault`, read at each call, says. */
function recordsNotifications(on: On, notifications: Notification[], fault: () => NotifyFault | undefined): void {
  on('ui.notify', ($, e) => {
    notifications.push({ text: e.text, ...(e.title === undefined ? {} : { title: e.title }) })
    const answer = fault()
    if (answer === undefined) return { value: SENT }
    if ('deny' in answer) return { deny: answer.deny }
    if ('throws' in answer) throw new Error(answer.throws)
    return { value: { isSent: false, reason: answer.notSent } }
  })
}

/** What reached the store under one key: each read, and each value written, in order. */
export type StoreRecord = { reads: number; written: unknown[] }
/** What reached the store under ATTENTION_STORE_KEY. */
export type AttentionStoreRecord = StoreRecord

/** Faults of one store key, read at each call: a set message refuses the call, which then rejects with it. */
type StoreFaults = { get?: string | undefined; set?: string | undefined }

/** The JSON text another process of the profile last wrote to the store, by key, until the plugin writes that key. */
type WrittenElsewhere = Map<string, string>

/**
 * Records every read and write of `key` above mock.store, where a fault refuses the call before mock.store answers it.
 * A value another process of the profile wrote under `key` answers each read until the plugin writes the key itself,
 * as the one store file every process of a profile shares does.
 */
function recordsStoreKey(on: On, key: string, record: StoreRecord, faults: () => StoreFaults, writtenElsewhere: WrittenElsewhere): void {
  on('store.get', { key }, ($, e, next) => {
    record.reads += 1
    const message = faults().get
    if (message) return { deny: message }
    const text = writtenElsewhere.get(key)
    return text === undefined ? next(e) : { value: JSON.parse(text) }
  })
  on('store.set', { key }, ($, e, next) => {
    const message = faults().set
    if (message) return { deny: message }
    record.written.push(e.value)
    writtenElsewhere.delete(key)
    return next(e)
  })
}

/** The records of the two keys the progress mod stores under. */
type StoreRecords = { attention: StoreRecord; workers: StoreRecord }
type StoreKeyFaults = { attention?: StoreFaults; workers?: StoreFaults }

/**
 * Answers the store from memory holding `entries` and what other processes of the profile wrote meanwhile, recording
 * every read and write of the attention and workers keys.
 */
function recordedStore(
  on: On, entries: Record<string, unknown>, records: StoreRecords, faults: () => StoreKeyFaults = () => ({}), writtenElsewhere: WrittenElsewhere = new Map(),
): void {
  recordsStoreKey(on, ATTENTION_STORE_KEY, records.attention, () => faults().attention ?? {}, writtenElsewhere)
  recordsStoreKey(on, WORKERS_STORE_KEY, records.workers, () => faults().workers ?? {}, writtenElsewhere)
  mock.store(on, entries)
}

/**
 * Counts each `$.clock.now()` with `onRead`, and answers `time()` instead of mock.clock while it is defined; registered
 * before mock.clock, so above it.
 */
function clockNowAbove(on: On, time: () => number | undefined, onRead: () => void = () => undefined): void {
  on('clock.now', {}, ($, e, next) => {
    onRead()
    const answer = time()
    return answer === undefined ? next(e) : { value: answer }
  })
}

/**
 * What a tool answers from beneath in place of the input that reached it: a result, as a worker's MCP server answers a
 * bind with a handle or a saved continuation; an error, as it refuses a bind; or a deny.
 */
export type ToolAnswer = { result: unknown } | { isError: true; result: unknown } | { deny: string }

/**
 * The worker events that reached the bottom of the chain, as they arrived; the answers queued for the next spawns; and
 * the answer each tool named in `toolAnswers` gives every call of it.
 */
export type WorkerBottom = { spawned: AgentSpawnInput[]; toolCalls: ToolCallInput[]; queuedSpawns: AgentSpawnResult[]; toolAnswers: Map<string, ToolAnswer> }

/** What a tool call that reached the bottom answers: the input as it arrived there, or the answer its tool was given. */
type BottomToolResult = { result: { reached: ToolCallInput } } | ToolAnswer

/**
 * Answers each spawn with the next queued answer, or refuses it when none is queued, and each tool call with its tool's
 * answer in `toolAnswers`, else with the input that reached it, so a test sees both what arrived and that the answer
 * came from beneath.
 */
function answersWorkers(on: On, bottom: WorkerBottom): void {
  on('agent.spawn', ($, e) => {
    bottom.spawned.push(e)
    return bottom.queuedSpawns.shift() ?? { deny: 'no agent was queued for this spawn' }
  })
  on('tool.call', ($, e): BottomToolResult => {
    bottom.toolCalls.push(e)
    return bottom.toolAnswers.get(e.tool) ?? { result: { reached: e } }
  })
}

const workerBottom = (): WorkerBottom => ({ spawned: [], toolCalls: [], queuedSpawns: [], toolAnswers: new Map() })

type Listed = { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number }

export const notFound = (path: string): string => `ENOENT: no such file or directory, '${path}'`

function directoriesOf(files: Files): Set<string> {
  const directories = new Set<string>()
  for (const path of Object.keys(files)) for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) directories.add(path.slice(0, at))
  return directories
}

function listingOf(files: Files, directories: Set<string>, path: string): Listed[] {
  const names = new Map<string, 'file' | 'dir'>()
  for (const candidate of [...Object.keys(files), ...directories]) {
    if (!candidate.startsWith(`${path}/`)) continue
    const rest = candidate.slice(path.length + 1)
    const name = rest.split('/')[0]!
    names.set(name, rest.includes('/') || directories.has(`${path}/${name}`) ? 'dir' : 'file')
  }
  return [...names].map(([name, kind]) => {
    const file = files[`${path}/${name}`]
    return { name, kind, size: kind === 'file' ? file?.size ?? file?.text.length ?? 0 : 0, mtimeMs: kind === 'file' ? file?.mtimeMs ?? 0 : 0 }
  })
}

/**
 * The scanner's three file calls over `files`, failing with ENOENT as `$.fs` does; each read and list path is
 * recorded in `record` when given. `files` may change between calls.
 */
export function memoryFiles(files: Files, record?: { reads: string[]; lists: string[] }) {
  return {
    list: async (path: string): Promise<readonly Listed[]> => {
      record?.lists.push(path)
      const directories = directoriesOf(files)
      if (!directories.has(path)) throw new Error(notFound(path))
      return listingOf(files, directories, path)
    },
    read: async (path: string): Promise<string> => {
      record?.reads.push(path)
      const file = files[path]
      if (!file) throw new Error(notFound(path))
      return file.text
    },
    stat: async (path: string): Promise<{ kind: 'file' | 'dir' | 'other' }> => {
      if (files[path]) return { kind: 'file' }
      if (directoriesOf(files).has(path)) return { kind: 'dir' }
      throw new Error(notFound(path))
    },
  }
}

/**
 * Answers everything beneath the plugin and records what it shows; returns the record. `files` may change later, and
 * a write lands in it. `panes` is the engine's list of open panes: an open adds one, an allowed close removes it, and
 * a test that deletes one without a close is the engine dropping it unasked; `keyboard` says which pane holds the keys,
 * as paneKeyboard keeps them, and lets a test refuse focus or move the keys. `closeDenied` makes every close a hook's
 * refusal; `panesDenied` and `openDenied`, read at each call so a test may set them later, make the engine refuse to
 * list the panes or to open one. `opened` names each pane opened, `openRequests` holds what each open asked for.
 * `prior` is the typeahead rows another install of downbeat adds beneath this one. `session.id` is the id the engine
 * answers, which a test may change as a /clear does. `toasts` holds each toast raised, `stored` what reached the store
 * under ATTENTION_STORE_KEY and `workersStored` under WORKERS_STORE_KEY, both of which `options.store` may fill at the
 * start, and `writeAsAnotherProcess` writes either key as another Claude Code process of the profile does.
 * `notifications` holds each notification raised, answered as `options.notifyFault` says, else sent. `workers`
 * holds the spawns and tool calls that reached the bottom; a test queues each spawn's answer there, and sets there what
 * a tool answers. `clockReads` counts the plugin's `$.clock.now()` calls.
 */
export function world(on: On, files: Files, options: WorldOptions = {}) {
  const seen = {
    statuses: [] as Array<string | undefined>, opened: [] as string[], openRequests: [] as PaneOpenArgs[], closed: [] as string[], registered: [] as string[], reads: [] as string[],
    lists: [] as string[], writes: [] as string[], logs: [] as string[], paneQueries: 0, toasts: [] as Toast[], stored: { reads: 0, written: [] } as AttentionStoreRecord,
    workersStored: { reads: 0, written: [] } as StoreRecord, clockReads: 0, notifications: [] as Notification[],
  }
  const panes = new Map<string, UiPane>()
  const { keyboard, opened, closed } = paneKeyboard(panes)
  const session = { id: SID }
  const workers = workerBottom()
  const writtenElsewhere: WrittenElsewhere = new Map()
  const writeAsAnotherProcess = (key: string, value: unknown): void => {
    writtenElsewhere.set(key, JSON.stringify(value))
  }
  clockNowAbove(on, () => options.clockTime, () => { seen.clockReads += 1 })
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, options.env ?? { HOME })
  recordsToasts(on, seen.toasts, () => undefined)
  recordsNotifications(on, seen.notifications, () => options.notifyFault)
  recordedStore(on, options.store ?? {}, { attention: seen.stored, workers: seen.workersStored }, () => ({}), writtenElsewhere)
  answersWorkers(on, workers)
  const missing = (path: string) => ({ deny: notFound(path) })
  on('fs.stat', ($, e) => {
    const file = files[e.path]
    if (file) return { value: { kind: 'file' as const, size: file.size ?? file.text.length, mtimeMs: file.mtimeMs, isLink: false } }
    if (directoriesOf(files).has(e.path)) return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }
    return missing(e.path)
  })
  on('fs.list', ($, e) => {
    seen.lists.push(e.path)
    const directories = directoriesOf(files)
    if (!directories.has(e.path)) return missing(e.path)
    return { value: listingOf(files, directories, e.path).map(entry => ({ ...entry, isLink: false })) }
  })
  on('fs.read', ($, e) => {
    // The checkpoint mod shares the hooks module and reads its request at each turn's end.
    if (!e.path.endsWith('.compact.json')) seen.reads.push(e.path)
    const file = files[e.path]
    return file ? { value: file.text } : missing(e.path)
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('session.root', () => ({ value: options.root ?? ROOT }))
  on('session.id', () => ({ value: session.id }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('command.list', () => ({ value: (options.listed ?? []).map(command => ({ description: '', source: 'plugin' as const, ...command })) }))
  on('command.register', ($, e) => (seen.registered.push(e.name), { value: { command: e.name } }))
  on('ui.status', ($, e) => (seen.statuses.push(e.text), { value: undefined }))
  on('ui.open', ($, e) => {
    seen.openRequests.push({ ...e })
    if (options.openDenied) return { deny: options.openDenied }
    seen.opened.push(e.id)
    opened(e)
    return { value: { isPlaced: true as const } }
  })
  on('ui.close', ($, e) => {
    seen.closed.push(e.id)
    if (options.closeDenied) return { deny: options.closeDenied }
    closed(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => {
    seen.paneQueries += 1
    return options.panesDenied ? { deny: options.panesDenied } : { value: [...panes.values()] }
  })
  on('ui.log', ($, e) => (seen.logs.push(e.text), { value: undefined }))
  on('fs.write', ($, e) => {
    seen.writes.push(e.path)
    files[e.path] = { text: e.text, mtimeMs: clock.now() }
    return { value: undefined }
  })
  on('session.usage', () => ({ value: { startedAt: NOW, context: { tokens: 1_000, window: 1_000_000, percent: 0 }, rateLimits: [] } }))
  on('prompt.autocomplete', () => ({ suggestions: options.prior ?? [] }))
  return { seen, clock, panes, keyboard, session, workers, writeAsAnotherProcess }
}

/** The directory the kit loaded the plugin under test from, its `$.plugin.root`, known once the first call on `$` loads it. */
export function loadedPlugin(on: On): { root: string } {
  const plugin = { root: '' }
  on('plugin.register', ($, e, next) => {
    if (e.name === 'downbeat') plugin.root = e.root
    return next(e)
  })
  return plugin
}

export async function start($: Engine, clock: MockClock, isInteractive = true) {
  await $.session.start({ cwd: ROOT, surface: isInteractive ? 'terminal' : null, isInteractive })
  await clock.advance(300)
}

/** A main-loop turn ending, then the 400 ms the plugin waits before it looks again. */
export async function turnEnds($: Engine, clock: MockClock, turnId: string) {
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
  await clock.advance(400)
}

/** A node of a drawn tree, as a render hands it to the kit. */
export type Drawn = { type: string; props?: Record<string, unknown>; children?: unknown[] }
export const isDrawn = (node: unknown): node is Drawn => typeof node === 'object' && node !== null && 'type' in node

export const textOf = (node: unknown): string => typeof node === 'string' ? node
  : !isDrawn(node) ? '' : node.type === 'Button' ? String(node.props?.label ?? '') : (node.children ?? []).map(textOf).join(node.type === 'Box' ? ' ' : '')

/** The rows a terminal draws for a drawn tree: a Text or a row Box is one row, a column Box stacks its children below its top margin. */
export function rowsOf(node: unknown): string[] {
  if (!isDrawn(node)) return typeof node === 'string' ? [node] : []
  const margin = Array.from({ length: Number(node.props?.marginTop ?? 0) }, () => '')
  if (node.type === 'Box' && node.props?.flexDirection === 'column') return [...margin, ...(node.children ?? []).flatMap(rowsOf)]
  return [...margin, textOf(node)]
}

// The checkpoint world: the checkpoint mod under a profile CLAUDE_CONFIG_DIR names, its compactions and resume prompts
// recorded, beside the progress mod, which finds whatever run the files hold. `faults` makes the deck's own calls fail,
// so a test can show the checkpoint keeps working whatever the deck meets.

export const NEXT_SID = '7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d'
export const CHECKPOINT_PROFILE = `${HOME}/.claude-second`
export const CHECKPOINT_SESSIONS = `${CHECKPOINT_PROFILE}/downbeat/sessions`
export const CHECKPOINT_HEARTBEAT = `${CHECKPOINT_SESSIONS}/${SID}.downbeat.mod.json`
export const CHECKPOINT_REQUEST = `${CHECKPOINT_SESSIONS}/${SID}.compact.json`
export const CHECKPOINT_BINDING = `${CHECKPOINT_SESSIONS}/${SID}.run.json`
export const BOUND_RUN_DIR = `${ROOT}/.downbeat/runs/demo-plan-0123456789ab`
export const PLUGIN_ROOT = '/install/downbeat'
export const MIN_PARENT_TOKENS = 350_000
export const RUN_STATE = `Run state is authoritative in ${BOUND_RUN_DIR}/resume-state.md and downbeat.ts status, so do not restate stage status, worker receipts or file contents. Keep owner instructions, decisions and open questions; drop tool output.`
export const RESUME_PROMPT = `Resume orchestrate at ${BOUND_RUN_DIR}. FIRST read ${BOUND_RUN_DIR}/resume-state.md, especially STANDING CONSTRAINTS, before dispatch. Read ${PLUGIN_ROOT}/commands/orchestrate.md and ${PLUGIN_ROOT}/runtime/parent-checkpoint.md, then run its checkpoint step with --resumed: this checkpoint is consumed, so do not request another compaction until another execution completes.`
export const COMPACT_SUMMARY = { role: 'user' as const, text: 'Summary of the conversation so far.', toolUses: [] }
export const TRANSCRIPT = [{ role: 'user' as const, text: 'Run the plan.', toolUses: [] }, { role: 'assistant' as const, text: 'Dispatched wave 1.', toolUses: [] }]
/** When the checkpoint serves the request of a checkpointTurn that started at NOW: the turn ends 5 s in, serving waits 750 ms. */
export const SERVED_AT = NOW + 5_750

export const isoTime = (ms: number) => new Date(ms).toISOString()

/** A compaction request for the bound run, as `downbeat.ts checkpoint` writes it. */
export function checkpointRequest(requestedAt: number): string {
  return JSON.stringify({
    protocol: 1, runDir: BOUND_RUN_DIR, pluginRoot: PLUGIN_ROOT, boundary: 'after 3 dispatches; run running', requestedAt: isoTime(requestedAt),
    minParentTokens: MIN_PARENT_TOKENS, instructions: RUN_STATE, resumePrompt: RESUME_PROMPT,
  }, null, 2)
}

/** The session's binding to BOUND_RUN_DIR and a journal with `status`. */
export function boundRunFiles(status: string): Record<string, string> {
  return {
    [CHECKPOINT_BINDING]: JSON.stringify({ runDir: BOUND_RUN_DIR, pluginRoot: PLUGIN_ROOT, at: isoTime(NOW - 3_600_000) }),
    [`${BOUND_RUN_DIR}/run.json`]: JSON.stringify({ version: 2, id: 'demo-plan-0123456789ab', status, stages: {}, receipts: [] }),
  }
}

/** A deck call made to fail when its path matches. */
export type PathFault = { path: RegExp; message: string }

/** The deck's calls a test makes fail, each read at call time; unset, the call is answered. */
export type DeckFaults = {
  /** `$.command.list()` throws with this message. */
  commandList?: string
  /** `$.fs.list` throws for a matching path. */
  listing?: PathFault
  /** `$.ui.panes()` is refused with this reason. */
  panes?: string
  /** `$.ui.open()` is refused with this reason. */
  open?: string
  /** `$.fs.write` is refused for a matching path, every time. */
  writing?: PathFault
  /** `$.ui.toast` is refused with this message: the engine drops the failure and reports it, the plugin never sees it. */
  toast?: string
  /** `$.ui.notify` is answered so instead of sent. */
  notify?: NotifyFault
  /** `$.store.get` of the attention key is refused with this message. */
  storeGet?: string
  /** `$.store.set` of the attention key is refused with this message. */
  storeSet?: string
  /** `$.store.get` of the workers key is refused with this message. */
  workersStoreGet?: string
  /** `$.store.set` of the workers key is refused with this message. */
  workersStoreSet?: string
  /** `$.clock.now()` answers this instead of the time. */
  clockTime?: number
}

export type CheckpointWorldOptions = {
  files?: Record<string, string>
  env?: Record<string, string>
  tokens?: number
  compactFails?: boolean
  submitDrop?: string
  rateLimits?: unknown[]
  faults?: DeckFaults
  /** What the plugin's store holds at the start. */
  store?: Record<string, unknown>
}

/**
 * Answers everything beneath the plugin and records what reaches it. Files are text by path, each modified at NOW
 * until written; `failing` makes those checkpoint calls reject once, `faults` the deck's every time. Every command
 * that reaches the bottom runs and says so; worker spawns and tool calls are answered as world's are. The panes and
 * `keyboard` are kept as world keeps them, by paneKeyboard.
 */
export function checkpointWorld(on: On, options: CheckpointWorldOptions = {}) {
  const files: Record<string, string> = { ...options.files }
  const modified = new Map<string, number>()
  const panes = new Map<string, UiPane>()
  const { keyboard, opened, closed } = paneKeyboard(panes)
  const seen = {
    files,
    writes: [] as string[],
    compactions: [] as Array<{ trigger: string; instructions?: string; agentId?: string }>,
    submitted: [] as string[],
    statuses: [] as Array<string | undefined>,
    opened: [] as string[],
    commands: [] as string[],
    logs: [] as string[],
    session: { id: SID },
    rateLimits: (options.rateLimits ?? []) as SessionRateLimit[],
    failing: { usage: false, writes: new Set<string>() },
    faults: { ...options.faults },
    toasts: [] as Toast[],
    notifications: [] as Notification[],
    stored: { reads: 0, written: [] } as AttentionStoreRecord,
    workersStored: { reads: 0, written: [] } as StoreRecord,
    workers: workerBottom(),
    /** While `hold` is set, the next heartbeat write waits for it before it lands, as a slow disk would. */
    disk: { hold: undefined as Promise<void> | undefined },
  }
  clockNowAbove(on, () => seen.faults.clockTime)
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, options.env ?? { CLAUDE_CONFIG_DIR: CHECKPOINT_PROFILE, HOME })
  recordsToasts(on, seen.toasts, () => seen.faults.toast)
  recordsNotifications(on, seen.notifications, () => seen.faults.notify)
  recordedStore(on, options.store ?? {}, { attention: seen.stored, workers: seen.workersStored }, () => ({
    attention: { get: seen.faults.storeGet, set: seen.faults.storeSet },
    workers: { get: seen.faults.workersStoreGet, set: seen.faults.workersStoreSet },
  }))
  answersWorkers(on, seen.workers)
  const tokens = options.tokens ?? 400_000
  const fileListing = (): Files => Object.fromEntries(Object.entries(files).map(([path, text]) => [path, { text, mtimeMs: modified.get(path) ?? NOW }]))
  on('fs.read', ($, e) => {
    const text = files[e.path]
    return text === undefined ? { deny: `ENOENT: no such file, open '${e.path}'` } : { value: text }
  })
  on('fs.write', async ($, e) => {
    if (seen.faults.writing?.path.test(e.path)) return { deny: seen.faults.writing.message }
    if (seen.failing.writes.delete(e.path)) throw new Error(`EACCES: permission denied, open '${e.path}'`)
    const hold = e.path === CHECKPOINT_HEARTBEAT ? seen.disk.hold : undefined
    if (hold) { seen.disk.hold = undefined; await hold }
    files[e.path] = e.text
    modified.set(e.path, clock.now())
    seen.writes.push(e.path)
    return { value: undefined }
  })
  on('fs.list', ($, e) => {
    if (seen.faults.listing?.path.test(e.path)) throw new Error(seen.faults.listing.message)
    const listed = fileListing()
    const directories = directoriesOf(listed)
    if (!directories.has(e.path)) return { deny: `ENOENT: no such file or directory, scandir '${e.path}'` }
    return { value: listingOf(listed, directories, e.path).map(entry => ({ ...entry, isLink: false })) }
  })
  on('fs.stat', ($, e) => {
    const text = files[e.path]
    if (text !== undefined) return { value: { kind: 'file' as const, size: text.length, mtimeMs: modified.get(e.path) ?? NOW, isLink: false } }
    if (directoriesOf(fileListing()).has(e.path)) return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }
    return { deny: `ENOENT: no such file or directory, stat '${e.path}'` }
  })
  on('session.id', () => ({ value: seen.session.id }))
  on('session.usage', () => {
    if (seen.failing.usage) throw new Error('usage is unavailable')
    return { value: { startedAt: NOW, context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) }, rateLimits: seen.rateLimits } }
  })
  on('session.compact', ($, e) => {
    // The engine stamps a plugin's own $.session.compact with trigger 'plugin'; beneath the kit it arrives unstamped.
    seen.compactions.push({ trigger: e.trigger ?? 'plugin', ...(e.instructions === undefined ? {} : { instructions: e.instructions }), ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })
    // A hook that fails is skipped, so the call then rejects from the bottom of the kit's chain.
    if (options.compactFails) throw new Error('prompt is too long for the summarizer')
    return { messages: [COMPACT_SUMMARY], tokensBefore: tokens, tokensAfter: 30_000 }
  })
  on('prompt.submit', ($, e) => {
    seen.submitted.push(e.text)
    return options.submitDrop === undefined ? { text: e.text } : { drop: options.submitDrop }
  })
  on('ui.status', ($, e) => (seen.statuses.push(e.text), { value: undefined }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('command.run', ($, e) => (seen.commands.push(e.command), { text: `ran /${e.command}` }))
  on('command.list', () => {
    if (seen.faults.commandList) throw new Error(seen.faults.commandList)
    return { value: [] }
  })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('ui.panes', () => seen.faults.panes ? { deny: seen.faults.panes } : { value: [...panes.values()] })
  on('ui.open', ($, e) => {
    if (seen.faults.open) return { deny: seen.faults.open }
    seen.opened.push(e.id)
    opened(e)
    return { value: { isPlaced: true as const } }
  })
  on('ui.close', ($, e) => (closed(e.id), { value: undefined }))
  on('session.root', () => ({ value: ROOT }))
  on('ui.log', ($, e) => (seen.logs.push(e.text), { value: undefined }))
  return { ...seen, clock, keyboard }
}

export type CheckpointWorld = ReturnType<typeof checkpointWorld>

export const startCheckpointSession = ($: Engine, isInteractive = true) => $.session.start({ cwd: ROOT, surface: isInteractive ? 'terminal' : null, isInteractive })

/** One main-loop turn whose checkpoint writes a request `offset` ms after the turn starts; serving waits 750 ms. */
export async function checkpointTurn($: Engine, w: CheckpointWorld, options: { offset?: number; agentId?: string } = {}) {
  await $.turn.start({ text: 'continue the run', turnId: 'turn-1' })
  w.files[CHECKPOINT_REQUEST] = checkpointRequest(w.clock.now() + (options.offset ?? 1_000))
  await w.clock.advance(5_000)
  await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId: 'turn-1', reason: 'answer', ...(options.agentId ? { agentId: options.agentId } : {}) })
  await w.clock.advance(1_000)
}

/** What the checkpoint recorded in the request it served, if it served one. */
export const requestOutcome = (w: CheckpointWorld): unknown => (JSON.parse(w.files[CHECKPOINT_REQUEST]!) as { outcome?: unknown }).outcome
export const heartbeatWriteCount = (w: CheckpointWorld) => w.writes.filter(path => path.endsWith('.mod.json')).length
