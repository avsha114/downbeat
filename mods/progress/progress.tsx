// The progress mod: a status line and the Downbeat Deck pane (/downbeat-deck) over the Downbeat v2
// runs of the session's checkout, its main checkout and their registered worktrees, the run the
// session is bound to first, and prompt completion of the plan and run arguments of downbeat's
// commands. Reads run directories, plan files and the session binding with $.fs alone (list, read,
// stat), during scans, and the check log the detail pane opens on its press: completion answers each keystroke from
// the last scan, and no render hook reads a file. The check log's tail is redacted (../deck/redact.ts) when it is read;
// every other run text is kept as read and redacted where the deck, a toast or the `text` answer draws it, through the
// deck's cleaners (../deck/view.tsx). Never writes into
// them, never runs a process. The deck's actions only fill the prompt or the clipboard. With several downbeat installs
// in the session one draws the pane and the status line (../deck/election.ts); its claim file in the profile is the
// only file this mod writes. That install also toasts each run transition that needs the person, once
// (../deck/attention.ts), remembering what it saw in the plugin's store across reloads, and raises one native
// notification a scan for those that wait on the person, worded without any run's free text. Typing /orchestrate in a
// wide fullscreen session opens the pane beside the transcript without taking the keyboard. A fault in any of this is
// logged to debug and never stops a hook from passing its event on, so the checkpoint mod sharing the module keeps
// working. While this install draws, the band above the prompt carries a row for the run with a Button that opens
// the deck, which then takes over from the status line's progress part, and the prompt hint names the run's next
// command; both only draw. Unless the plugin option `folds` is off, that install also draws Downbeat's bookkeeping rows
// in the terminal's transcript as one dim line each (../calm/folds.ts), changing the drawing alone, never what the
// model reads. With the deck enabled, every install of an interactive session also observes the Downbeat Workflow
// workers this process runs (../workers/overlay.ts): each spawn, tool call and run end is passed on untouched, and only
// the worker's request, the session observing it, times and previews (tool names, basenames and programs, redacted when
// drawn) are kept, in memory and in the plugin's store. A press on a stage, a finding, a worker, a check log, the
// report or questions.md opens it in a second pane, downbeat-detail (../deck/detail-pane.tsx), beside the deck; a
// stage's finding, check log and worker rows open that item in the same pane, and its back key returns to the stage.
// Back from anything the deck opened closes the pane and gives the keyboard to the deck again. That pane follows the
// deck's rules: only the drawing install draws it, a fault draws one row, its redraws for new data share the deck's
// floor, and it keeps its run's detail when the deck's focus moves to another run.
import type {
  AgentSpawnInput, AgentSpawnResult, CommandRunInput, CommandRunResult, ElementTable, EngineInterface, On, PluginOptions, PromptAutocompleteInput,
  PromptAutocompleteResult, RenderElement, RenderPropsOf, RenderSurface, Timer, ToolCallInput, TurnCompleteInput, UiOpenResult,
} from 'claude-code'
import type { DownbeatProgressPlan, DownbeatProgressRunDetail, DownbeatProgressSnapshot, DownbeatProgressStageMeta } from './types.ts'
import { profileFrom, sessionFile } from '../checkpoint/protocol.ts'
import { statusLine } from '../status-line.ts'
import { argumentSlot, suggestions } from './complete.ts'
import { boundRunDir, Scanner } from './scan.ts'
import { shownRuns, statusText, textSummary, visibleRuns } from './summary.ts'
import { cleanSnapshot, deckSignature, failedDeck, plainRunText, renderSignedDeck, type DeckActions, type DeckModel, type DeckPane } from '../deck/view.tsx'
import {
  focusedRun, initialDeckState, initialDetailState, neighbourRun, neighbourStage, patchedDetailState, patchedState,
  type DeckNotice, type DeckStatePatch, type DetailStatePatch, type DetailTarget, type ItemTarget,
} from '../deck/state.ts'
import {
  DETAIL_INLINE_ROWS, detailPaneTitle, detailSignature, failedDetail, renderSignedDetail, worktreeCopyOffer, type DetailActions, type DetailModel,
} from '../deck/detail-pane.tsx'
import { checkLogTailOf, isReadableLogSize, isTailOf, itemCopyOffer, itemPath, type CheckLogTail, type LogFile } from '../deck/detail-items.tsx'
import {
  copyNotice, copyOffer, dialogCopyNotice, failureNotice, fillKind, fillNotice, fillOffer, NOTICE_MS, pressStep, replyFill, type FillAction, type FillPress,
  type Offer, type ReplyPress,
} from '../deck/actions.ts'
import {
  CLAIM_REFRESH_MS, claimDirectory, claimFileText, claimPath, electionOf, installOfClaimFile, isFreshClaim, lastSeenAfterRead, nextElectionSessions,
  parseClaimFile, type Election, type ElectionSessions,
} from '../deck/election.ts'
import {
  ATTENTION_STORE_KEY, ATTENTION_TOAST_MS, attentionMarks, attentionNotificationText, attentionStep, attentionStoreValue, attentionToastTexts,
  seenOfSession,
} from '../deck/attention.ts'
import { bandLine, drawBand, nextActionTail } from '../deck/band.tsx'
import type { Line } from '../deck/layout.ts'
import {
  drawFold, FOLDS_STORE_KEY, FoldedCalls, foldsSetting, headerText, helperCallFold, isFoldsSettingChanged, isSettledRow, downbeatNotification,
  notificationText, resultText, resumeStateCall, workflowCall, type FoldedCall, type FoldPlaces, type ToolRow,
} from '../calm/folds.ts'
import {
  attributionLine, endLine, isAgentId, downbeatBind, downbeatSpawn, overlayOf, WorkerOverlay, WORKERS_STORE_KEY, type DownbeatBind,
} from '../workers/overlay.ts'

const PANE = 'downbeat-deck'
/** The second pane: one stage drilled into. */
const DETAIL_PANE = 'downbeat-detail'
const COMMANDS = ['downbeat-deck', 'downbeat-runs'] as const
/** Pane shown: rescan the active runs this often. */
const PANE_MS = 5_000
/** Status line only. */
const STATUS_MS = 15_000
/** List every checkout's run directories again this often. */
const DISCOVER_MS = 30_000
/** Turn completions come in bursts while Workflow workers run: rescan at most this often for them. */
const TURN_FLOOR_MS = 1_000
/** A prompt that starts with a downbeat command taking a plan or run argument, and has reached its arguments. */
const COMPLETED_COMMAND = /^\/(?:[^\s/:]+:)?(?:orchestrate|finalize-plan|review|qa|ship)\s/
const ORCHESTRATE = 'orchestrate'
/** /orchestrate as it runs: bare, as a user-level alias arrives, or under the prefix of the plugin that carries it. */
const ORCHESTRATE_COMMAND = /^(?:[^\s/:]+:)?orchestrate$/
/** From this terminal width a fullscreen session docks a pane beside the transcript; below it, an asked open lands inline. */
const DOCK_FROM_COLUMNS = 110
/** Redraws for new run data come at most this often; a person's own change redraws at once. */
const DATA_REDRAW_FLOOR_MS = 1_000
/** What /downbeat-deck answers when the deck it opened does not hold the keyboard: how the person gives it the keys. */
const KEYS_HINT = 'ctrl+x Tab gives it the keys'
/** What `y` in the detail pane says while the run it would copy from is not read yet. */
const STILL_READING: DeckNotice = { text: 'Still reading the run: press y again once it shows.', tone: 'info' }
/** The session.end reasons after which this process goes on under a new session id: a /clear and a resume. */
const SESSION_SWITCH = /^(?:clear|resume)$/
/** Every other session.end reason: the process is leaving the session for good. */
const SESSION_EXIT = /^(?!(?:clear|resume)$)/
/** A Bash call that may run downbeat.ts; the fold still proves the whole command. */
const HELPER_SCRIPT = /\/scripts\/downbeat\.ts/
/** A Write that may save a run's resume state; the fold still proves the whole path. */
const RESUME_STATE_PATH = /\/resume-state\.md$/
/** How many folded calls are kept for their results and notifications. */
const FOLDED_CALLS_MOST = 512
/** Worker debug lines waiting for the workers tick at most; a tick writes them every DATA_REDRAW_FLOOR_MS. */
const PENDING_WORKER_LINES_MOST = 256

const EMPTY: DownbeatProgressSnapshot = { scannedAt: 0, root: '', checkouts: [], runs: [], problems: [] }

/** What one surface last drew, or was last asked to draw, at the pane size it last drew. */
type DrawnDeck = { pane: DeckPane; signature: string }
/** Where a redraw is asked for before any surface has drawn the deck, as for a pane the engine kept through a reload. */
const UNDRAWN = 'undrawn'
/** The size an undrawn deck is measured at: a fullscreen dock's body at 130 columns. */
const UNDRAWN_PANE: DeckPane = { bodyColumns: 57, bodyRows: 34, placement: 'dock', isFocused: false }

/** What the band last drew on one surface, at the props it drew with. */
type DrawnBand = { bodyColumns: number; hasSurvey: boolean; signature: string }
/** The prompt hint's tail one surface last drew; undefined when it drew none. */
type DrawnHint = { isWorking: boolean; tail: string | undefined }
/** What each surface last drew of one pane, UNDRAWN until a surface draws it. */
type PaneDrawings = Map<RenderSurface | typeof UNDRAWN, DrawnDeck>
/** A worker's bind proving its request, as the tool.call hook saw it before passing it on, and when it was made. */
type PendingBind = { bind: DownbeatBind; at: number }
/** What the tool.call hook reads of what `next` answered: whether the call was denied or answered an error. */
type CallAnswer = { deny?: string; isError?: boolean }
/** The data drawings a scan may change: the deck's, the detail pane's, the band's and the hint's, by surface. */
type DataDrawings = {
  decks: PaneDrawings
  details: PaneDrawings
  bands: Map<RenderSurface, DrawnBand>
  hints: Map<RenderSurface, DrawnHint>
}

// What the deck draws lives here, not in $.state: a $.state reference must spell the plugin's
// name, which differs between installs. A reload starts from EMPTY and session.start rescans.
let snapshot = EMPTY
let deckState = initialDeckState()
/** The focused run's detail, loaded with each scan while the deck is shown. */
let detail: DownbeatProgressRunDetail | undefined
let scanner: Scanner | undefined
let timer: Timer | undefined
let isBusy = false
/** A discovery pass asked for while a scan or a detail load was under way, run as soon as it ends. */
let isDiscoveryQueued = false
let isPaneShown = false
let lastScan = 0
let lastDiscover = 0
let bound: string | undefined
let command: string | undefined
/** The session root the last scan ran from; empty until one finished. */
let sessionRoot = ''
let plans: DownbeatProgressPlan[] = []
let discoveryProblems: string[] = []
/** By surface, so a change one pane size shows and another clips still redraws; UNDRAWN until a surface draws. */
let drawnDecks: PaneDrawings = new Map()
/** The detail pane's state: the stage it shows and its notice, kept like the deck's. */
let detailState = initialDetailState()
let isDetailShown = false
/** The detail of the detail pane's run while it is not the deck's focused run, loaded with each scan while shown. */
let targetDetail: DownbeatProgressRunDetail | undefined
/** The redacted tail of the check log the detail pane shows; dropped once the pane shows anything else. */
let checkLogTail: CheckLogTail | undefined
let drawnDetails: PaneDrawings = new Map()
let drawnBands = new Map<RenderSurface, DrawnBand>()
let drawnHints = new Map<RenderSurface, DrawnHint>()
/** Set the first time the band draws the run row: from then on the row, not the status line, shows the run. */
let hasBandDrawn = false
let lastDataRedrawAt: number | undefined
/**
 * When a data redraw held back by the floor is due, its timer then redrawing the latest data; once past, or more than a
 * floor ahead as after the clock went back, a later scan redraws even if that timer never fired.
 */
let dataRedrawDueAt: number | undefined
/** The wait for that data redraw, so a newer wait replaces it rather than running beside it. */
let dataRedrawTimer: Timer | undefined

let isDeckEnabled = true
/** Until the first election this install counts as the only one. */
let election: Election = { owner: undefined, isDrawing: true, showsProgressStatus: true }
let electionSessions: ElectionSessions | undefined
/** When a /clear or resume ended the session the election last read, until the election reads the new id. */
let sessionSwitchedAt: number | undefined
/** When each other install was last seen claiming the session, so a torn or unreadable claim file changes nothing. */
const lastSeenClaims = new Map<string, number>()
let claimTimer: Timer | undefined
let isClaiming = false
/**
 * The attention keys this session has seen; undefined until the store or a scan set them, so the first scan is a
 * baseline that toasts nothing.
 */
let attentionSeen: ReadonlySet<string> | undefined
/** Set once an interactive session with the deck enabled started the deck: a headless session never toasts. */
let isAttentionWatched = false
/** The session id the store last held attentionSeen under; a /clear or resume changes the id, and the next scan stores it again. */
let attentionStoredFor: string | undefined
let isFoldsEnabled = true
/** The Workflow launches and resume-state writes a fold proved, for their results and completion notifications. */
const foldedCalls = new FoldedCalls(FOLDED_CALLS_MOST)
/** This process's Downbeat Workflow workers joined to their requests; a reload takes them back from the store. */
const workers = new WorkerOverlay()
/** Set once an interactive session with the deck enabled started the deck: a headless session records no worker. */
let isWorkersWatched = false
let workersTimer: Timer | undefined
/** Set when the overlay changed while the pane was shown, until the workers tick asks for a redraw. */
let isWorkersRedrawDue = false
/** Set while a sync with the store waits to start: it reads the overlay as it is when it runs. */
let isWorkersSyncQueued = false
/**
 * Set when the last sync needed a write, done or held back by the write floor, so the next workers tick syncs again:
 * to write it, or to see the store still holds what it wrote.
 */
let isWorkersSyncDue = false
/** When this process last wrote the overlay to the store. */
let lastWorkersWriteAt: number | undefined
/** The wait for the write floor to pass, set while a write the floor held back waits for it. */
let workersFloorTimer: Timer | undefined
/** When that wait is due. */
let workersFloorSyncDueAt: number | undefined
/** Attribution and end lines waiting for the workers tick, so that a hook calls nothing but the clock. */
const pendingWorkerLines: string[] = []

/** A queue whose each write waits for the one before it to settle. */
function writeQueue(): (write: () => Promise<void>) => Promise<void> {
  let writes: Promise<void> = Promise.resolve()
  return write => {
    const queued = writes.then(write)
    writes = queued.catch(() => undefined)
    return queued
  }
}

/** Every claim write waits for the one before it: $.fs.write truncates and writes in place. */
const queueClaimWrite = writeQueue()
/** Every attention store write reads the value the one before it wrote. */
const queueAttentionWrite = writeQueue()
/** Every workers store load and sync reads the value the one before it wrote, or another process of the profile wrote since. */
const queueWorkersStoreCall = writeQueue()

async function profileDir($: EngineInterface): Promise<string | undefined> {
  return profileFrom(await $.env.get('CLAUDE_CONFIG_DIR'), await $.env.get('HOME'))
}

/** The run directory the session's run binding names; downbeat.ts writes it (scripts/lib/checkpoint-protocol.ts). */
async function sessionBinding($: EngineInterface): Promise<string | undefined> {
  const profile = await profileDir($)
  const path = profile && sessionFile(profile, await $.session.id(), 'run')
  if (!path) return undefined
  return boundRunDir(await $.fs.read(path).catch(() => ''))
}

/**
 * This mod's part of the plugin's one status line (../status-line.ts), pinned when the line changes; left empty while
 * another install draws.
 */
function showStatus($: EngineInterface, text: string | undefined): void {
  const changed = statusLine('progress', election.showsProgressStatus ? text : undefined)
  if (changed) $.ui.status(changed.text)
}

/** The status line's progress part: the run line until the band has drawn its row in this session. */
function progressStatus(now: number): string | undefined {
  return hasBandDrawn ? undefined : statusText(snapshot, now)
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Whether `floor` has passed since `mark`; a reading behind the mark, as after the clock went back, counts as past it. */
function isFloorPassed(now: number, mark: number, floor: number): boolean {
  return now < mark || now - mark >= floor
}

/** How long from `now` until `floor` has passed since `mark`: 0 with no mark, once it has passed, or behind the mark. */
function floorWait(now: number, mark: number | undefined, floor: number): number {
  return mark === undefined || isFloorPassed(now, mark, floor) ? 0 : mark + floor - now
}

/**
 * Whether a wait due at `dueAt` is still ahead of `now`; one due more than `floor` ahead, as after the clock went back,
 * counts as due.
 */
function isWaitAhead(now: number, dueAt: number | undefined, floor: number): boolean {
  return dueAt !== undefined && now < dueAt && dueAt - now <= floor
}

function logFailure($: EngineInterface, part: string, error: unknown): void {
  $.ui.log(`${part} failed: ${reason(error)}`, { to: 'debug' })
}

function deckModel(pane: DeckPane): DeckModel {
  return { snapshot, ...(detail ? { detail } : {}), workers: workers.viewAt(snapshot.scannedAt), state: deckState, pane, commandName: command ?? COMMANDS[0] }
}

/** The detail of the detail pane's run: its own while one was loaded, else the deck's focused detail when it is that run's. */
function shownTargetDetail(): DownbeatProgressRunDetail | undefined {
  const run = detailState.target && snapshot.runs.find(candidate => candidate.id === detailState.target?.runId)
  if (!run) return undefined
  return [targetDetail, detail].find(candidate => candidate?.runDir === run.runDir)
}

/** The kept tail while the detail pane shows the check log it was read from. */
function shownCheckLogTail(): CheckLogTail | undefined {
  const target = detailState.target
  if (target?.kind !== 'checkLog' || !checkLogTail) return undefined
  return plainRunText(checkLogTail.path) === target.path ? checkLogTail : undefined
}

function detailModel(pane: DeckPane): DetailModel {
  const shown = shownTargetDetail()
  const tail = shownCheckLogTail()
  return {
    snapshot, ...(shown ? { detail: shown } : {}), workers: workers.viewAt(snapshot.scannedAt), ...(tail ? { checkLogTail: tail } : {}), state: detailState, pane,
    commandName: command ?? COMMANDS[0],
  }
}

/** A drawing's signature at `pane`; one that throws signs as its failure, so it is not retried unchanged. */
function signedOrFailure(sign: () => string): string {
  try {
    return sign()
  } catch (error) {
    return `failed: ${reason(error)}`
  }
}

/** What the deck would draw at `pane` now. */
const signatureAt = (pane: DeckPane): string => signedOrFailure(() => deckSignature(deckModel(pane)))

/** What the detail pane would draw at `pane` now. */
const detailSignatureAt = (pane: DeckPane): string => signedOrFailure(() => detailSignature(detailModel(pane)))

/** Every surface that drew a pane, or the undrawn pane while none has, with what `signature` says it would draw now. */
function currentDrawings(drawn: PaneDrawings, signature: (pane: DeckPane) => string): PaneDrawings {
  const surfaces = drawn.size > 0 ? [...drawn] : [[UNDRAWN, { pane: UNDRAWN_PANE }] as const]
  return new Map(surfaces.map(([surface, { pane }]) => [surface, { pane, signature: signature(pane) }]))
}

/** Whether redrawing would change what any surface shows of a pane, or what it was last asked to show undrawn. */
function isDrawingChanged(drawn: PaneDrawings, current: PaneDrawings): boolean {
  return [...current].some(([surface, next]) => drawn.get(surface)?.signature !== next.signature)
}

/** The band's run row now at `bodyColumns`, its Button calling `openDeck`; undefined where the band yields. */
function currentBandRow(bodyColumns: number, hasSurvey: boolean, openDeck: () => void): Line | undefined {
  return hasSurvey ? undefined : bandLine(shownRuns(snapshot, snapshot.scannedAt), bodyColumns, openDeck)
}

/** A band row as text, its Button's handler left out; two rows sign alike exactly when they draw alike. */
const bandSignature = (row: Line | undefined): string => row ? JSON.stringify(row) : 'yields'

function hintTail($: EngineInterface, isWorking: boolean): string | undefined {
  if (isWorking) return undefined
  return nextActionTail(snapshot, snapshot.scannedAt, { sessionRoot, pluginName: $.plugin.name })
}

/** Every data drawing as it would draw now: the pane's while it is shown, the band's and the hint's where they drew. */
function currentDataDrawings($: EngineInterface): DataDrawings {
  const bands = new Map([...drawnBands].map(([surface, band]) => [surface, { ...band, signature: bandSignature(currentBandRow(band.bodyColumns, band.hasSurvey, () => undefined)) }]))
  const hints = new Map([...drawnHints].map(([surface, hint]) => [surface, { ...hint, tail: hintTail($, hint.isWorking) }]))
  return {
    decks: isPaneShown ? currentDrawings(drawnDecks, signatureAt) : new Map(),
    details: isDetailShown ? currentDrawings(drawnDetails, detailSignatureAt) : new Map(),
    bands,
    hints,
  }
}

function isDataDrawingChanged(current: DataDrawings): boolean {
  return (isPaneShown && isDrawingChanged(drawnDecks, current.decks))
    || (isDetailShown && isDrawingChanged(drawnDetails, current.details))
    || [...current.bands].some(([surface, band]) => drawnBands.get(surface)?.signature !== band.signature)
    || [...current.hints].some(([surface, hint]) => drawnHints.get(surface)?.tail !== hint.tail)
}

function keepDataDrawings(current: DataDrawings): void {
  if (isPaneShown) drawnDecks = current.decks
  if (isDetailShown) drawnDetails = current.details
  drawnBands = current.bands
  drawnHints = current.hints
}

/** Whether anything that draws run data is on screen: a pane, the band's row or the hint's tail. */
const isDataShown = (): boolean => isPaneShown || isDetailShown || drawnBands.size > 0 || drawnHints.size > 0

/** Whether either pane is open, so the run is rescanned at the pane's pace. */
const isAnyPaneShown = (): boolean => isPaneShown || isDetailShown

/** A person's own change (a press, a tab, the focused run, a notice): redrawn at once. */
function redraw($: EngineInterface): void {
  if (!isPaneShown) return
  drawnDecks = currentDrawings(drawnDecks, signatureAt)
  $.ui.invalidate('ui.render')
}

/** A person's own change in the detail pane (a sub-tab, a stage, a notice): redrawn at once. */
function redrawDetail($: EngineInterface): void {
  if (!isDetailShown) return
  drawnDetails = currentDrawings(drawnDetails, detailSignatureAt)
  $.ui.invalidate('ui.render')
}

/**
 * New run data, after a scan or a detail load: redrawn only when what the deck, the band or the hint draws changed,
 * the deck's relative times included, and at most once every DATA_REDRAW_FLOOR_MS for all three together; a change
 * inside the floor is redrawn once it passes.
 */
async function redrawForData($: EngineInterface): Promise<void> {
  if (!isDataShown()) return
  const now = await $.clock.now()
  if (!isDataShown() || isWaitAhead(now, dataRedrawDueAt, DATA_REDRAW_FLOOR_MS)) return
  const current = currentDataDrawings($)
  if (!isDataDrawingChanged(current)) return
  const wait = floorWait(now, lastDataRedrawAt, DATA_REDRAW_FLOOR_MS)
  if (wait > 0) return queueDataRedraw($, wait, now + wait)
  lastDataRedrawAt = now
  keepDataDrawings(current)
  $.ui.invalidate('ui.render')
}

function queueDataRedraw($: EngineInterface, wait: number, dueAt: number): void {
  dataRedrawTimer?.cancel()
  dataRedrawTimer = $.clock.after(wait, () => {
    dataRedrawTimer = undefined
    dataRedrawDueAt = undefined
    void redrawForData($).catch(error => logFailure($, 'redraw', error))
  })
  dataRedrawDueAt = dueAt
}

/** The pane is gone: nothing to redraw until it opens again. */
function forgetPane(): void {
  isPaneShown = false
  drawnDecks = new Map()
}

/** The detail pane is gone: nothing to redraw or load for it, and no stage to show, until a press opens it again. */
function forgetDetailPane(): void {
  isDetailShown = false
  drawnDetails = new Map()
  targetDetail = undefined
  checkLogTail = undefined
  detailState = initialDetailState()
}

/** Whether the engine still lists the pane `id`, in front or as a tab behind another; true when it cannot say. */
async function isPaneListed($: EngineInterface, id: string = PANE): Promise<boolean> {
  try {
    return (await $.ui.panes()).some(pane => pane.id === id)
  } catch {
    return true
  }
}

/** On 2.1.289 a close from this plugin's own Button skips its own ui.close hook: clear the flag once the close went through. */
async function closePane($: EngineInterface): Promise<void> {
  await $.ui.close({ id: PANE })
  forgetPane()
}

async function closeDetailPane($: EngineInterface): Promise<void> {
  await $.ui.close({ id: DETAIL_PANE })
  forgetDetailPane()
}

async function closeDetailPaneLogged($: EngineInterface): Promise<void> {
  if (!isDetailShown && !(await isPaneListed($, DETAIL_PANE))) return
  await closeDetailPane($).catch(error => logFailure($, 'detail close', error))
}

/** Sets this install's entry for the session in its claim file, read again on every write as a /clear changes it. */
function writeClaim($: EngineInterface, isEnded: boolean, sessionId?: string): Promise<void> {
  return queueClaimWrite(async () => {
    const profile = await profileDir($)
    const path = profile && claimPath(profile, $.plugin.name)
    if (!path) return
    const now = await $.clock.now()
    const existing = await $.fs.read(path).catch(() => undefined)
    await $.fs.write(path, claimFileText(existing, sessionId ?? await $.session.id(), { at: now, isEnded }, now))
  })
}

async function listedClaimInstalls($: EngineInterface, directory: string): Promise<string[]> {
  const entries = await $.fs.list(directory).catch(() => [])
  return entries.flatMap(entry => {
    const installName = entry.kind === 'file' ? installOfClaimFile(entry.name) : undefined
    return installName ? [installName] : []
  })
}

/** The other installs with a fresh claim on the session: those listed now, and those seen before whose file is gone. */
async function freshInstalls($: EngineInterface, profile: string, sessions: ElectionSessions, now: number): Promise<string[]> {
  const others = new Set([...await listedClaimInstalls($, claimDirectory(profile)), ...lastSeenClaims.keys()])
  others.delete($.plugin.name)
  for (const installName of others) {
    const path = claimPath(profile, installName)
    const claims = path ? await $.fs.read(path).then(parseClaimFile, () => undefined) : undefined
    const lastSeen = lastSeenAfterRead(lastSeenClaims.get(installName), claims, sessions, now)
    if (lastSeen !== undefined && isFreshClaim(lastSeen, now)) lastSeenClaims.set(installName, lastSeen)
    else lastSeenClaims.delete(installName)
  }
  return [...lastSeenClaims.keys()]
}

/** Runs the election again; an install that lost it, or has its deck off, closes its pane. */
async function elect($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const sessions = nextElectionSessions(electionSessions, await $.session.id(), now, sessionSwitchedAt)
  if (sessions.current !== electionSessions?.current) sessionSwitchedAt = undefined
  electionSessions = sessions
  const profile = await profileDir($)
  const before = election
  election = electionOf(profile ? await freshInstalls($, profile, sessions, now) : [], $.plugin.name, isDeckEnabled)
  if (election.showsProgressStatus !== before.showsProgressStatus) showStatus($, progressStatus(now))
  if (election.isDrawing !== before.isDrawing) $.ui.invalidate('ui.render')
  if (!election.isDrawing) await closeOwnPanes($)
}

/** Closes the detail pane and the deck wherever this install shows them or the engine still lists them. */
async function closeOwnPanes($: EngineInterface): Promise<void> {
  await closeDetailPaneLogged($)
  if (isPaneShown || await isPaneListed($)) await closePane($)
}

/** Refreshes this install's claim when its deck is enabled, then runs the election again. */
async function claimTick($: EngineInterface): Promise<void> {
  if (isClaiming) await writeClaim($, false).catch(error => $.ui.log(`claim failed: ${reason(error)}`, { to: 'debug' }))
  await elect($).catch(error => $.ui.log(`election failed: ${reason(error)}`, { to: 'debug' }))
}

/** The session ended for good, not under a new id: its claim says so, and the claim timer stops. */
async function endClaim($: EngineInterface, sessionId: string): Promise<void> {
  claimTimer?.cancel()
  claimTimer = undefined
  if (!isClaiming) return
  isClaiming = false
  await writeClaim($, true, sessionId).catch(error => $.ui.log(`claim failed: ${reason(error)}`, { to: 'debug' }))
}

const isOtherInstallDrawing = ($: EngineInterface): boolean => election.owner !== undefined && election.owner !== $.plugin.name

/** What an install that does not draw answers: the install that draws and its command, or that its deck is off. */
async function notDrawingReply($: EngineInterface): Promise<string> {
  const owner = election.owner
  if (owner === undefined || owner === $.plugin.name) return `Downbeat deck is off (plugin option deck); /${command ?? COMMANDS[0]} text prints run status`
  const listed = await $.command.list().catch(() => [])
  const ownerCommand = listed.find(entry => entry.plugin === owner && COMMANDS.some(name => name === entry.name))
  return ownerCommand ? `Downbeat deck is drawn by ${owner}: use /${ownerCommand.name}` : `Downbeat deck is drawn by ${owner}`
}

async function refresh($: EngineInterface, mode: 'tick' | 'now' | 'discover'): Promise<void> {
  if (isBusy) {
    if (mode === 'discover') isDiscoveryQueued = true
    return
  }
  isBusy = true
  try {
    const now = await $.clock.now()
    const discover = mode === 'discover' || isFloorPassed(now, lastDiscover, DISCOVER_MS)
    if (mode === 'tick' && !discover && !isFloorPassed(now, lastScan, isAnyPaneShown() ? PANE_MS : STATUS_MS)) return
    if (mode === 'now' && !discover && !isFloorPassed(now, lastScan, TURN_FLOOR_MS)) return
    if (discover) await elect($).catch(error => $.ui.log(`election failed: ${reason(error)}`, { to: 'debug' }))
    scanner ??= new Scanner({ list: path => $.fs.list(path), read: path => $.fs.read(path), stat: path => $.fs.stat(path) })
    // A pane whose drawing threw is closed with origin unload, and the ui.close hook below never hears of it. Only
    // ever clear the flag here, so a close that lands while the engine answers is not undone. A tab behind another
    // pane still counts: the engine keeps its last drawing until an invalidate drops it, so it would come back stale.
    if (discover && isPaneShown && !(await isPaneListed($))) forgetPane()
    if (discover && isDetailShown && !(await isPaneListed($, DETAIL_PANE))) forgetDetailPane()
    if (discover) bound = await sessionBinding($).catch(() => undefined)
    const root = await $.session.root()
    snapshot = withDiscoveryProblems(await scanner.scan(root, now, discover, deckState.showDormant, bound), discover)
    sessionRoot = root
    if (discover) plans = await scanner.planFiles(snapshot.root)
    lastScan = now
    if (discover) lastDiscover = now
    if (isPaneShown) replaceFocusedDetail(await focusedDetail(scanner, now))
    if (isDetailShown) targetDetail = await ownTargetDetail(scanner, now)
    if (isDetailShown) await loadCheckLogTail($).catch(error => logFailure($, 'check log', error))
    showStatus($, progressStatus(now))
    await noteAttention($).catch(error => logFailure($, 'attention', error))
    queueWorkersSync($)
    await redrawForData($).catch(error => logFailure($, 'redraw', error))
  } catch (error) {
    $.ui.log(`scan failed: ${reason(error)}`, { to: 'debug' })
  } finally {
    endBusy($)
  }
}

/**
 * After a scan: the transitions that need the person, toasted once each by the install that draws, which also raises
 * one native notification for those that wait on the person; one that does not draw keeps what it saw current, so
 * winning later announces nothing old. What was seen is stored when it changed or when the session id did.
 */
async function noteAttention($: EngineInterface): Promise<void> {
  if (!isAttentionWatched) return
  const commandName = command ?? COMMANDS[0]
  const marks = attentionMarks(cleanSnapshot(snapshot), { pluginName: $.plugin.name, sessionRoot, commandName })
  const step = attentionStep(attentionSeen, marks, snapshot.runs)
  const isSeenChanged = !isSameKeys(attentionSeen, step.seen)
  attentionSeen = step.seen
  if (election.isDrawing) {
    for (const text of attentionToastTexts(step.toasts, commandName)) raiseToast($, text)
    const notice = attentionNotificationText(step.toasts, commandName)
    if (notice !== undefined) void raiseNotification($, notice).catch(() => undefined)
  }
  if (!isSeenChanged && attentionStoredFor === await $.session.id()) return
  void queueAttentionWrite(() => storeAttention($)).catch(error => logFailure($, 'attention store', error))
}

function isSameKeys(before: ReadonlySet<string> | undefined, after: ReadonlySet<string>): boolean {
  return before !== undefined && before.size === after.size && [...after].every(key => before.has(key))
}

function raiseToast($: EngineInterface, text: string): void {
  try {
    $.ui.toast(text, { timeoutMs: ATTENTION_TOAST_MS })
  } catch (error) {
    logFailure($, 'attention toast', error)
  }
}

/**
 * Sends `text` once through the person's notification channel, logging to debug why it was not sent or failed. Claude
 * Code declares the notify call from 2.1.295; on 2.1.292 to 2.1.294 it fails, which is logged like any other failure.
 */
async function raiseNotification($: EngineInterface, text: string): Promise<void> {
  try {
    const sent = await $.ui.notify(text)
    if (!sent.isSent) $.ui.log(`attention notification not sent: ${sent.reason}`, { to: 'debug' })
  } catch (error) {
    logFailure($, 'attention notification', error)
  }
}

/** Writes what was seen under the session id read now, so a /clear carries it over to the new id. */
async function storeAttention($: EngineInterface): Promise<void> {
  const seen = attentionSeen
  if (!seen) return
  const sessionId = await $.session.id()
  const now = await $.clock.now()
  attentionStoredFor = undefined
  await $.store.set(ATTENTION_STORE_KEY, attentionStoreValue(await $.store.get(ATTENTION_STORE_KEY), sessionId, seen, now))
  attentionStoredFor = sessionId
}

/** What the session saw before a reload of this module; a session the store holds nothing for starts from a baseline. */
async function loadAttention($: EngineInterface): Promise<void> {
  if (attentionSeen) return
  const sessionId = await $.session.id()
  attentionSeen = seenOfSession(await $.store.get(ATTENTION_STORE_KEY), sessionId)
  if (attentionSeen) attentionStoredFor = sessionId
}

/** Starts recording workers and the workers tick, then takes the store's copy back in, merged with what arrived meanwhile. */
async function watchWorkers($: EngineInterface): Promise<void> {
  isWorkersWatched = true
  workersTimer?.cancel()
  workersTimer = $.clock.every(DATA_REDRAW_FLOOR_MS, () => workersTick($))
  await queueWorkersStoreCall(() => loadWorkers($)).catch(error => logFailure($, 'workers load', error))
}

/**
 * The overlay as the store kept it before a reload of this module, or before this process started; the agents it
 * holds under this session's id are this session's own again.
 */
async function loadWorkers($: EngineInterface): Promise<void> {
  const loaded = overlayOf(await $.store.get(WORKERS_STORE_KEY))
  if (loaded) workers.adopt(loaded, await $.clock.now(), await $.session.id())
}

/** The session is over for good: no more workers are recorded, the lines still waiting are written, and the overlay is stored. */
async function stopWatchingWorkers($: EngineInterface): Promise<void> {
  if (!isWorkersWatched) return
  isWorkersWatched = false
  workersTimer?.cancel()
  workersTimer = undefined
  cancelWorkersFloorSync()
  writeWorkerLines($)
  await queueWorkersStoreCall(() => syncWorkers($, { isEnding: true })).catch(error => logFailure($, 'workers store', error))
}

/** Queues one sync with the store unless one waits to start already. */
function queueWorkersSync($: EngineInterface): void {
  if (!isWorkersWatched || isWorkersSyncQueued) return
  isWorkersSyncQueued = true
  void queueWorkersStoreCall(() => syncWorkers($)).catch(error => logFailure($, 'workers store', error))
}

/**
 * Syncs the overlay with the store every process of the profile writes: takes in what other sessions stored, then
 * writes this session's agents over it when the overlay changed or the store no longer holds them as written, at most
 * once every DATA_REDRAW_FLOOR_MS unless the session is ending; a write the floor holds back is made once it passes.
 */
async function syncWorkers($: EngineInterface, { isEnding } = { isEnding: false }): Promise<void> {
  isWorkersSyncQueued = false
  const stored = await $.store.get(WORKERS_STORE_KEY)
  const sessionId = await $.session.id()
  const now = await $.clock.now()
  const sync = workers.syncWith(stored, sessionId, now)
  if (sync.isRefreshed) noteWorkersChange()
  isWorkersSyncDue = sync.isWriteNeeded
  if (!sync.isWriteNeeded) return
  const writeWait = workersWriteFloorWait(now)
  if (writeWait > 0 && !isEnding) {
    syncWhenFloorPasses($, now, writeWait)
    return
  }
  lastWorkersWriteAt = now
  await $.store.set(WORKERS_STORE_KEY, sync.value)
  workers.markStored(sync.revision)
}

/**
 * How long from `now` until DATA_REDRAW_FLOOR_MS has passed since this process last wrote the overlay; 0 once it has,
 * or when the clock went back behind that write.
 */
function workersWriteFloorWait(now: number): number {
  return floorWait(now, lastWorkersWriteAt, DATA_REDRAW_FLOOR_MS)
}

/**
 * Syncs again the moment the write floor passes, so a change the floor held back is stored then rather than at a
 * workers tick up to a second later; a reload inside that second would lose it. A wait still due comes first; one
 * past its time without running, as when the engine refused it, or due more than a floor ahead, as after the clock
 * went back, gives way to a new one.
 */
function syncWhenFloorPasses($: EngineInterface, now: number, wait: number): void {
  if (isWaitAhead(now, workersFloorSyncDueAt, DATA_REDRAW_FLOOR_MS)) return
  cancelWorkersFloorSync()
  workersFloorSyncDueAt = now + wait
  workersFloorTimer = $.clock.after(wait, () => {
    workersFloorTimer = undefined
    workersFloorSyncDueAt = undefined
    queueWorkersSync($)
  })
}

function cancelWorkersFloorSync(): void {
  workersFloorTimer?.cancel()
  workersFloorTimer = undefined
  workersFloorSyncDueAt = undefined
}

function queueWorkerLine(line: string): void {
  if (pendingWorkerLines.length < PENDING_WORKER_LINES_MOST) pendingWorkerLines.push(line)
}

function writeWorkerLines($: EngineInterface): void {
  for (const line of pendingWorkerLines.splice(0)) $.ui.log(line, { to: 'debug' })
}

/** The overlay changed: a shown pane is redrawn by the next workers tick. */
function noteWorkersChange(): void {
  if (isAnyPaneShown()) isWorkersRedrawDue = true
}

/**
 * Every DATA_REDRAW_FLOOR_MS: writes the waiting worker lines, syncs with the store when the overlay changed or the
 * last sync asked for another, and asks once for a redraw when the overlay changed while the pane was shown.
 */
function workersTick($: EngineInterface): void {
  writeWorkerLines($)
  if (workers.isChanged || isWorkersSyncDue) queueWorkersSync($)
  if (!isWorkersRedrawDue) return
  isWorkersRedrawDue = false
  void redrawForData($).catch(error => logFailure($, 'redraw', error))
}

/** A Workflow agent started: a Downbeat worker's is kept, joined to the request its prompt proves, if it proves one. */
async function noteWorkerSpawn($: EngineInterface, e: AgentSpawnInput, outcome: AgentSpawnResult): Promise<void> {
  const spawn = downbeatSpawn(e)
  if (!spawn || outcome.deny !== undefined || !isAgentId(outcome.agentId)) return
  const attribution = workers.noteSpawn(spawn, outcome, await $.clock.now())
  if (attribution) queueWorkerLine(attributionLine(attribution))
  noteWorkersChange()
}

/**
 * A tool call of a worker loop as it starts: any call of a known worker is its latest activity. Returns the bind it
 * makes when it proves its request, with the time it was made, which counts only once it is answered without error.
 */
async function noteWorkerCall($: EngineInterface, agentId: string, e: ToolCallInput): Promise<PendingBind | undefined> {
  if (!workers.isRecordedCall(agentId, e.tool, e)) return undefined
  const at = await $.clock.now()
  if (workers.noteToolCall(agentId, e.tool, e, at)) noteWorkersChange()
  const bind = downbeatBind(e)
  return bind && { bind, at }
}

/** A worker's bind came back: answered without error, it joins the agent to its request; refused, it joins nothing. */
function noteWorkerBindAnswer($: EngineInterface, pending: PendingBind, answer: CallAnswer): void {
  if (!isWorkersWatched || answer.deny !== undefined || answer.isError === true) return
  try {
    const attribution = workers.noteBind(pending.bind, pending.at)
    if (attribution) queueWorkerLine(attributionLine(attribution))
    noteWorkersChange()
  } catch (error) {
    logFailure($, 'worker call', error)
  }
}

async function noteWorkerEnd($: EngineInterface, agentId: string, e: TurnCompleteInput): Promise<void> {
  if (!workers.agent(agentId)) return
  const end = workers.noteTurnEnd(agentId, e.reason, e.durationMs, e.usage, await $.clock.now())
  if (end) queueWorkerLine(endLine(agentId, end))
  noteWorkersChange()
}

/** The detail pane may draw from the detail replaced: it keeps it as its own until its run's detail loads. */
function replaceFocusedDetail(next: DownbeatProgressRunDetail | undefined): void {
  if (next?.runDir !== detail?.runDir) targetDetail = shownTargetDetail()
  detail = next
}

/** Ends a scan or a detail load, then runs the discovery pass a press asked for meanwhile. */
function endBusy($: EngineInterface): void {
  isBusy = false
  if (!isDiscoveryQueued) return
  isDiscoveryQueued = false
  void refresh($, 'discover')
}

/**
 * The snapshot with the scan problems of the last discovery pass: a rescan between discovery passes reads only the
 * runs it already knows, so a run that failed to read stays a problem until the next discovery reads it again.
 */
function withDiscoveryProblems(scanned: DownbeatProgressSnapshot, isDiscovery: boolean): DownbeatProgressSnapshot {
  if (isDiscovery) {
    discoveryProblems = scanned.problems
    return scanned
  }
  return { ...scanned, problems: [...new Set([...scanned.problems, ...discoveryProblems])] }
}

/** The scanner's detail of the run the deck shows, read as the scan at `now` listed it. */
async function focusedDetail(reader: Scanner, now: number): Promise<DownbeatProgressRunDetail | undefined> {
  const run = focusedRun(snapshot, deckState)
  return run ? reader.detail(run, now) : undefined
}

/**
 * The scanner's detail of the detail pane's run, read as the scan at `now` listed it; none while the deck shows that
 * run and so loads its detail itself, or once the run is gone.
 */
async function ownTargetDetail(reader: Scanner, now: number): Promise<DownbeatProgressRunDetail | undefined> {
  const run = detailState.target && snapshot.runs.find(candidate => candidate.id === detailState.target?.runId)
  if (!run || (isPaneShown && focusedRun(snapshot, deckState)?.id === run.id)) return undefined
  return reader.detail(run, now)
}

/** Whether a value read from run data is the one the detail pane draws as `drawn`. */
const isDrawnAs = (value: string, drawn: string): boolean => plainRunText(value) === drawn

/** The path of what an item target names, as the run directory and its files name it. */
function shownItemPath(target: ItemTarget): string | undefined {
  const run = snapshot.runs.find(candidate => candidate.id === target.runId)
  return run && itemPath(target, run, shownTargetDetail(), isDrawnAs)
}

/**
 * While the detail pane shows a check log: stats it, and reads it only when its size or modification time changed
 * since the tail kept and `$.fs.read` takes its size, keeping the redacted tail for that log alone. Any other target
 * drops the tail. Called from a press and a scan, never from a render hook.
 */
async function loadCheckLogTail($: EngineInterface): Promise<void> {
  const target = detailState.target
  if (target?.kind !== 'checkLog') {
    checkLogTail = undefined
    return
  }
  const path = shownItemPath(target)
  if (path === undefined) return
  const tail = await nextCheckLogTail($, path, checkLogTail?.path === path ? checkLogTail : undefined)
  if (detailState.target === target) checkLogTail = tail
}

/** The tail of the log at `path` now: `kept` while the file is unchanged, else what a stat and a read give. */
async function nextCheckLogTail($: EngineInterface, path: string, kept: CheckLogTail | undefined): Promise<CheckLogTail> {
  let file: LogFile
  try {
    file = await $.fs.stat(path)
  } catch (error) {
    return { kind: 'unreadable', path, reason: reason(error) }
  }
  if (kept && isTailOf(kept, file)) return kept
  if (!isReadableLogSize(file.size)) return { kind: 'too-large', path, size: file.size, mtimeMs: file.mtimeMs }
  try {
    return checkLogTailOf(path, file, await $.fs.read(path))
  } catch (error) {
    return { kind: 'unreadable', path, reason: reason(error), size: file.size, mtimeMs: file.mtimeMs }
  }
}

/** Loads the detail of the run the detail pane just turned to, unless a scan is under way, which loads it itself. */
async function loadTargetDetail($: EngineInterface): Promise<void> {
  if (isBusy || !scanner || !isDetailShown) return
  isBusy = true
  try {
    targetDetail = await ownTargetDetail(scanner, lastScan)
    await redrawForData($)
  } catch (error) {
    $.ui.log(`detail failed: ${reason(error)}`, { to: 'debug' })
  } finally {
    endBusy($)
  }
}

/** Loads the detail of a run the person just focused, unless a scan is under way, which loads it itself. */
async function loadDetail($: EngineInterface): Promise<void> {
  if (isBusy || !scanner || !isPaneShown) return
  isBusy = true
  try {
    replaceFocusedDetail(await focusedDetail(scanner, lastScan))
    await redrawForData($)
  } catch (error) {
    $.ui.log(`detail failed: ${reason(error)}`, { to: 'debug' })
  } finally {
    endBusy($)
  }
}

async function runCommand($: EngineInterface, e: CommandRunInput): Promise<CommandRunResult> {
  const arg = e.args.trim()
  if (arg !== 'text') await elect($).catch(error => $.ui.log(`election failed: ${reason(error)}`, { to: 'debug' }))
  if (arg !== 'text' && isOtherInstallDrawing($)) return { text: await notDrawingReply($) }
  if (arg === 'close') {
    await closeDetailPaneLogged($)
    await closePane($)
    return { text: 'Downbeat progress pane closed.' }
  }
  await refresh($, 'discover')
  if (arg === 'text') return { text: textSummary(cleanSnapshot(snapshot), await $.clock.now()) }
  if (!election.isDrawing) return { text: await notDrawingReply($) }
  const opened = await openDeckWithKeys($)
  if (!opened.isPlaced) return { text: `Downbeat deck is waiting: ${opened.reason}` }
  return { text: await isDeckFocused($) ? 'Downbeat deck opened.' : `Downbeat deck opened; ${KEYS_HINT}.` }
}

/** The engine focuses a pane only as it opens it, so a deck open without the keyboard closes and opens again. */
async function openDeckWithKeys($: EngineInterface): Promise<UiOpenResult> {
  if (await isDeckOpenWithoutKeys($)) await closePane($)
  return openDeck($)
}

async function isDeckOpenWithoutKeys($: EngineInterface): Promise<boolean> {
  try {
    return (await $.ui.panes()).some(pane => pane.id === PANE && !pane.isFocused)
  } catch {
    return false
  }
}

/** Opens the deck with the keyboard, as a person asked for it, and loads the focused run's detail once it is placed. */
async function openDeck($: EngineInterface): Promise<UiOpenResult> {
  const opened = await $.ui.open({ id: PANE, title: 'Downbeat', focus: true })
  isPaneShown = opened.isPlaced
  if (opened.isPlaced) await loadDetail($)
  return opened
}

/** Whether the pane `id` holds the keyboard; false when the engine cannot say. */
async function isPaneFocused($: EngineInterface, id: string): Promise<boolean> {
  try {
    return (await $.ui.panes()).some(pane => pane.id === id && pane.isFocused)
  } catch {
    return false
  }
}

/** Whether the deck holds the keyboard; when the engine cannot say, whether this install shows it. */
async function isDeckFocused($: EngineInterface): Promise<boolean> {
  try {
    return (await $.ui.panes()).some(pane => pane.id === PANE && pane.isFocused)
  } catch {
    return isPaneShown
  }
}

/**
 * The engine grants a pane's focus request only while no pane holds the keyboard, and seats a pane opened meanwhile
 * behind the one holding it: a deck holding the keyboard closes and opens again without it, as a tab.
 */
async function releaseDeckKeys($: EngineInterface): Promise<void> {
  if (!await isDeckFocused($)) return
  await closePane($)
  isPaneShown = (await $.ui.open({ id: PANE, title: 'Downbeat' })).isPlaced
}

/**
 * Opens the detail pane on `target` with the keyboard, as the press behind it asked, and tall enough inline to draw in
 * full; loads its run's detail once it is placed; a pane left waiting is drawn, and so counted shown, when the engine
 * places it. The open goes before the deck gives up the keyboard, while the press behind it still makes it asked:
 * Claude Code places an asked open at any width but an unasked one only from 144 columns (110 for an id once asked),
 * so an open after the release waited unplaced beside a docked deck narrower than that. A deck holding the keyboard
 * refuses the open's focus and seats the pane behind it, so once the deck gave the keyboard up the pane asks again.
 */
async function openDetail($: EngineInterface, target: DetailTarget): Promise<void> {
  if (detailState.target?.runId !== target.runId) targetDetail = undefined
  detailState = patchedDetailState(detailState, { target, returnStage: undefined, notice: undefined })
  if (!shownCheckLogTail()) checkLogTail = undefined
  const open = { id: DETAIL_PANE, title: detailPaneTitle(target), rows: DETAIL_INLINE_ROWS, focus: true as const }
  const opened = await $.ui.open(open)
  isDetailShown = opened.isPlaced
  await releaseDeckKeys($).catch(error => logFailure($, 'deck keyboard release', error))
  if (!opened.isPlaced) {
    $.ui.log(`detail open waits: ${opened.reason}`, { to: 'debug' })
    return
  }
  if (!await isPaneFocused($, DETAIL_PANE)) await $.ui.open(open).catch(error => logFailure($, 'detail focus', error))
  redrawDetail($)
  await loadTargetDetail($)
  if (target.kind !== 'checkLog') return
  await loadCheckLogTail($).catch(error => logFailure($, 'check log', error))
  redrawDetail($)
}

async function goBack($: EngineInterface): Promise<void> {
  const stage = detailState.returnStage
  if (stage) return showInDetail($, { target: stage, returnStage: undefined })
  await closeDetailPane($)
  await openDeck($)
}

function updateDetail($: EngineInterface, patch: DetailStatePatch): void {
  detailState = patchedDetailState(detailState, patch)
  redrawDetail($)
}

/** The engine reads each open's inline rows anew, so the retitle asks for them again. */
async function showInDetail($: EngineInterface, patch: DetailStatePatch & { target: DetailTarget }): Promise<void> {
  updateDetail($, { ...patch, notice: undefined })
  if (!shownCheckLogTail()) checkLogTail = undefined
  await $.ui.open({ id: DETAIL_PANE, title: detailPaneTitle(patch.target), rows: DETAIL_INLINE_ROWS }).catch(error => logFailure($, 'detail retitle', error))
  if (patch.target.kind !== 'checkLog') return
  await loadCheckLogTail($).catch(error => logFailure($, 'check log', error))
  redrawDetail($)
}

async function openFromStage($: EngineInterface, target: ItemTarget): Promise<void> {
  const stage = detailState.target
  if (stage?.kind !== 'stage') return
  await showInDetail($, { target, returnStage: stage })
}

/** Prev and Next in the detail pane, against the run's stages as listed now; the pane's title follows the stage. */
function stepStage($: EngineInterface, step: 1 | -1): void {
  const target = detailState.target
  if (target?.kind !== 'stage') return
  const run = snapshot.runs.find(candidate => candidate.id === target.runId)
  const stageId = run && neighbourStage(run.stages.map(stage => plainRunText(stage.id)), target.stageId, step)
  if (stageId === undefined) return
  void showInDetail($, { target: { ...target, stageId } }).catch(error => logFailure($, 'stage step', error))
}

/** Shows a detail action's notice, and takes it down NOTICE_MS later unless another replaced it. */
function showDetailNotice($: EngineInterface, notice: DeckNotice): void {
  updateDetail($, { notice })
  $.clock.after(NOTICE_MS, () => {
    if (detailState.notice === notice) updateDetail($, { notice: undefined })
  })
}

/** The run.json entry of the detail pane's stage, found by the id the pane draws. */
function shownStageMeta(stageId: string): DownbeatProgressStageMeta | undefined {
  const stages = shownTargetDetail()?.stages ?? {}
  return Object.entries(stages).find(([id]) => plainRunText(id) === stageId)?.[1]
}

/** What `y` copies for what the detail pane shows, the stage's worktree or the item's path, or why it copies nothing. */
function shownCopyOffer(target: DetailTarget): Offer {
  if (!shownTargetDetail()) return { isOffered: false, notice: STILL_READING }
  if (target.kind === 'stage') return worktreeCopyOffer(shownStageMeta(target.stageId)?.worktree)
  return itemCopyOffer(target, shownItemPath(target))
}

async function copyShownPath($: EngineInterface, surface: RenderSurface): Promise<void> {
  const target = detailState.target
  if (!target) return
  const offer = shownCopyOffer(target)
  if (!offer.isOffered) return showDetailNotice($, offer.notice)
  showDetailNotice($, copyNotice(await $.ui.copy({ text: offer.text, surface }), offer.text))
}

/** What the detail pane's controls do, closed over this module's state. */
function detailActions($: EngineInterface): DetailActions {
  return {
    show: target => updateDetail($, { target }),
    open: target => void openFromStage($, target).catch(error => {
      $.ui.log(`item open failed: ${reason(error)}`, { to: 'debug' })
      showDetailNotice($, failureNotice('Open', error))
    }),
    step: step => stepStage($, step),
    back: () => void goBack($).catch(error => $.ui.log(`back failed: ${reason(error)}`, { to: 'debug' })),
    copy: surface => void copyShownPath($, surface).catch(error => {
      $.ui.log(`copy failed: ${reason(error)}`, { to: 'debug' })
      showDetailNotice($, failureNotice('Copy', error))
    }),
    log: text => $.ui.log(text, { to: 'debug' }),
  }
}

/** The band's Button: the deck opens as /downbeat-deck opens it; a refusal goes to the debug log. */
async function openDeckFromBand($: EngineInterface): Promise<void> {
  const opened = await openDeck($)
  if (!opened.isPlaced) $.ui.log(`band deck open waits: ${opened.reason}`, { to: 'debug' })
}

/** This install's command, answered whatever fails on the way: a failure is the command's output, never a rejection. */
async function answerCommand($: EngineInterface, e: CommandRunInput): Promise<CommandRunResult> {
  try {
    return await runCommand($, e)
  } catch (error) {
    logFailure($, `/${e.command}`, error)
    return { text: `Downbeat deck could not do that: ${reason(error)}` }
  }
}

/** A person typed the command at the prompt, in a fullscreen session wide enough to dock the deck beside it. */
function isTypedInDockingRoom(e: CommandRunInput): boolean {
  return e.origin.kind === 'composer' && e.presentation.isFullscreen && e.presentation.columns >= DOCK_FROM_COLUMNS
}

/** Whether the command is downbeat's /orchestrate: bare, under this install's prefix, or under a plugin that lists one. */
async function isDownbeatOrchestrate($: EngineInterface, commandName: string): Promise<boolean> {
  const prefixEnd = commandName.indexOf(':')
  if (prefixEnd < 0) return true
  const pluginName = commandName.slice(0, prefixEnd)
  if (pluginName === $.plugin.name) return true
  const listed = await $.command.list()
  return listed.some(entry => entry.plugin === pluginName && (entry.name === ORCHESTRATE || entry.name === commandName))
}

/** Opens the deck docked and without the keyboard when a person types /orchestrate where it fits and this install draws. */
async function openForOrchestrate($: EngineInterface, e: CommandRunInput): Promise<void> {
  if (!isTypedInDockingRoom(e) || !election.isDrawing) return
  if (!(await isDownbeatOrchestrate($, e.command))) return
  const opened = await $.ui.open({ id: PANE, title: 'Downbeat' })
  isPaneShown = opened.isPlaced
  if (opened.isPlaced) void loadDetail($)
}

/** Registers /downbeat-deck, or /downbeat-runs while another plugin holds that name. */
async function registerOwnCommand($: EngineInterface): Promise<void> {
  const listed = await $.command.list()
  const free = COMMANDS.find(name => !listed.some(listedCommand => listedCommand.name === name && listedCommand.plugin !== $.plugin.name))
  if (free) command = (await $.command.register({ name: free, description: 'Show active Downbeat runs: waves, claims, review verdicts, recent events', argumentHint: '[text|close]', immediate: true })).command
}

/** A detail pane the engine kept through a reload of this module: the stage it showed is gone with the module's memory. */
async function closeDetailKeptThroughReload($: EngineInterface): Promise<void> {
  if (detailState.target) return
  const isKept = await $.ui.panes().then(list => list.some(pane => pane.id === DETAIL_PANE), () => false)
  if (isKept) await closeDetailPane($)
}

/** Picks up a pane the engine still shows from before a reload, claims the session, and starts the rescans. */
async function startDeck($: EngineInterface): Promise<void> {
  if (isDeckEnabled) await loadAttention($).catch(error => logFailure($, 'attention load', error))
  isAttentionWatched = isDeckEnabled
  if (isDeckEnabled) await watchWorkers($).catch(error => logFailure($, 'workers start', error))
  isPaneShown = await $.ui.panes().then(list => list.some(pane => pane.id === PANE), () => false)
  await closeDetailKeptThroughReload($).catch(error => logFailure($, 'detail close', error))
  isClaiming = isDeckEnabled
  claimTimer?.cancel()
  claimTimer = $.clock.every(CLAIM_REFRESH_MS, () => void claimTick($))
  await claimTick($)
  timer?.cancel()
  timer = $.clock.every(PANE_MS, () => void refresh($, 'tick'))
  $.clock.after(250, () => void refresh($, 'discover'))
}

/** The rows beneath, then this install's plan and run rows the ones beneath did not already offer. */
function completed($: EngineInterface, e: PromptAutocompleteInput, prior: PromptAutocompleteResult): PromptAutocompleteResult {
  if (!sessionRoot) return prior
  const slot = argumentSlot(e.text, e.start, e.token, $.plugin.name)
  if (!slot) return prior
  const taken = new Set(prior.suggestions.map(row => row.text))
  const rows = suggestions(slot, e.token, sessionRoot, plans, snapshot.runs).filter(row => !taken.has(row.text))
  return rows.length === 0 ? prior : { suggestions: [...prior.suggestions, ...rows] }
}

/** The deck this install draws into the pane on `surface`. */
function paneDrawing($: EngineInterface, elements: ElementTable, surface: RenderSurface, props: RenderPropsOf['Pane']): RenderElement {
  isPaneShown = true
  return drawnDeck($, elements, surface, { bodyColumns: props.bodyColumns, bodyRows: props.scroll.bodyRows, placement: props.placement, isFocused: props.isFocused })
}

/** Draws the deck and keeps its signature for `surface`; when the drawing throws, keeps what its data would draw. */
function drawnDeck($: EngineInterface, elements: ElementTable, surface: RenderSurface, pane: DeckPane): RenderElement {
  drawnDecks.delete(UNDRAWN)
  try {
    const signed = renderSignedDeck(elements, deckModel(pane), deckActions($))
    drawnDecks.set(surface, { pane, signature: signed.signature })
    return signed.element
  } catch (error) {
    drawnDecks.set(surface, { pane, signature: signatureAt(pane) })
    throw error
  }
}

/** The stage this install draws into the detail pane on `surface`. */
function detailPaneDrawing($: EngineInterface, elements: ElementTable, surface: RenderSurface, props: RenderPropsOf['Pane']): RenderElement {
  isDetailShown = true
  return drawnDetail($, elements, surface, { bodyColumns: props.bodyColumns, bodyRows: props.scroll.bodyRows, placement: props.placement, isFocused: props.isFocused })
}

/** Draws the detail and keeps its signature for `surface`; when the drawing throws, keeps what its data would draw. */
function drawnDetail($: EngineInterface, elements: ElementTable, surface: RenderSurface, pane: DeckPane): RenderElement {
  drawnDetails.delete(UNDRAWN)
  try {
    const signed = renderSignedDetail(elements, detailModel(pane), detailActions($))
    drawnDetails.set(surface, { pane, signature: signed.signature })
    return signed.element
  } catch (error) {
    drawnDetails.set(surface, { pane, signature: detailSignatureAt(pane) })
    throw error
  }
}

/**
 * The band's run row on `surface`, or undefined where the band yields (a survey, no run shown, too narrow); keeps
 * what it would draw for data redraws.
 */
function bandRow($: EngineInterface, surface: RenderSurface, props: RenderPropsOf['AbovePrompt']): Line | undefined {
  const row = currentBandRow(props.bodyColumns, props.hasSurvey, () => pressBandDeck($))
  drawnBands.set(surface, { bodyColumns: props.bodyColumns, hasSurvey: props.hasSurvey, signature: bandSignature(row) })
  return row
}

function pressBandDeck($: EngineInterface): void {
  void openDeckFromBand($).catch(error => logFailure($, 'band deck open', error))
}

/** The hint's tail this install adds on `surface`, kept for data redraws; undefined adds none. */
function hintDrawing($: EngineInterface, surface: RenderSurface, props: RenderPropsOf['PromptHint']): string | undefined {
  const tail = hintTail($, props.isWorking)
  drawnHints.set(surface, { isWorking: props.isWorking, tail })
  if (tail === undefined) return undefined
  return props.tail ? `${props.tail} · ${tail}` : tail
}

/** Whether this install folds rows drawn on `surface`: its folds are on, it draws, and the surface is the terminal. */
function mayFold(surface: RenderSurface): boolean {
  return isFoldsEnabled && election.isDrawing && surface === 'terminal'
}

/** Where the session's own runs lie, as the last scan found them; empty before the first. */
function foldPlaces(): FoldPlaces {
  return { sessionRoot: snapshot.root, checkouts: snapshot.checkouts }
}

/**
 * Keeps a Workflow launch or a resume-state write the classifier proves, running or not, for its result and its
 * notification; forgets one that errored or was interrupted. Returns the row's folded header where one may draw.
 */
function rememberedCallFold(surface: RenderSurface, row: ToolRow, classify: (input: unknown, places: FoldPlaces) => FoldedCall | undefined): string | undefined {
  if (!isFoldsEnabled) return undefined
  const call = row.isErrored || row.isInterrupted ? undefined : classify(row.input, foldPlaces())
  if (!call) {
    foldedCalls.forget(row.tool_use_id)
    return undefined
  }
  foldedCalls.remember(row.tool_use_id, call)
  return mayFold(surface) && isSettledRow(row) ? headerText(call) : undefined
}

/** A reload that turned the folds or the deck on or off redraws the transcript's rows once, then keeps the setting. */
async function noteFoldsSetting($: EngineInterface): Promise<void> {
  const current = foldsSetting(isDeckEnabled, isFoldsEnabled)
  if (!isFoldsSettingChanged(await $.store.get(FOLDS_STORE_KEY), current)) return
  $.ui.invalidate('ui.render')
  await $.store.set(FOLDS_STORE_KEY, current)
}

function updateDeck($: EngineInterface, patch: DeckStatePatch): void {
  const focusBefore = focusedRun(snapshot, deckState)?.id
  deckState = patchedState(deckState, patch)
  redraw($)
  if (focusedRun(snapshot, deckState)?.id !== focusBefore) void loadDetail($)
}

/** Prev and Next, against the runs listed now rather than as the deck last drew them. */
function focusNeighbour($: EngineInterface, step: 1 | -1): void {
  const neighbour = neighbourRun(visibleRuns(snapshot, deckState.showDormant), focusedRun(snapshot, deckState), step)
  updateDeck($, { focusRun: neighbour?.id ?? '' })
}

/** Shows an action's notice, and takes it down NOTICE_MS later unless another replaced it. */
function showNotice($: EngineInterface, notice: DeckNotice): void {
  updateDeck($, { notice })
  $.clock.after(NOTICE_MS, () => {
    if (deckState.notice === notice) updateDeck($, { notice: undefined })
  })
}

/** A resume or finalize press: offers the command for the run, then fills the prompt with it as fillPrompt does. */
async function fillCommand($: EngineInterface, action: FillAction, runId: string, surface: RenderSurface): Promise<void> {
  const run = snapshot.runs.find(candidate => candidate.id === runId)
  if (!run) return showNotice($, { text: 'That run is no longer listed.', tone: 'warning' })
  const offer = fillOffer(action, run, { sessionRoot, pluginName: $.plugin.name })
  if (!offer.isOffered) return showNotice($, offer.notice)
  await fillPrompt($, { action, runId }, offer.text, surface)
}

/**
 * A Reply Button or `a`: offers the reply for the question the press names, or for `a` the run's newest as listed now,
 * then fills the prompt with it as fillPrompt does. The reply is never sent.
 */
async function fillReply($: EngineInterface, runId: string, press: ReplyPress, surface: RenderSurface): Promise<void> {
  const run = snapshot.runs.find(candidate => candidate.id === runId)
  if (!run) return showNotice($, { text: 'That run is no longer listed.', tone: 'warning' })
  const reply = replyFill(run, press)
  if (!reply.isOffered) return showNotice($, reply.notice)
  const { questionId, again } = reply
  await fillPrompt($, { action: 'reply', runId, ...(questionId !== undefined ? { questionId } : {}), again }, reply.text, surface)
}

/**
 * Reads the person's draft and fills the prompt with `text` in replace mode only when it is empty or the same press
 * comes again within the second-press window; behind a dialog it copies `text` instead.
 */
async function fillPrompt($: EngineInterface, press: FillPress, text: string, surface: RenderSurface): Promise<void> {
  const now = await $.clock.now()
  const { text: draft } = await $.prompt.read()
  const step = pressStep({ ...press, draft, text, pending: deckState.pendingFill, now })
  if (step.kind === 'confirm') {
    deckState = patchedState(deckState, { pendingFill: step.pending })
    return showNotice($, step.notice)
  }
  if (step.kind === 'already-filled') return showNotice($, step.notice)
  deckState = patchedState(deckState, { pendingFill: undefined })
  const kind = fillKind(press.action)
  const filled = await $.prompt.fill({ text, mode: 'replace' })
  if (filled.isFilled || filled.refusal !== 'dialog') return showNotice($, fillNotice(filled, text, kind))
  showNotice($, dialogCopyNotice(await $.ui.copy({ text, surface }), kind))
}

async function copyRunDir($: EngineInterface, runId: string, surface: RenderSurface): Promise<void> {
  const run = snapshot.runs.find(candidate => candidate.id === runId)
  if (!run) return showNotice($, { text: 'That run is no longer listed.', tone: 'warning' })
  const offer = copyOffer(run)
  if (!offer.isOffered) return showNotice($, offer.notice)
  showNotice($, copyNotice(await $.ui.copy({ text: offer.text, surface }), offer.text))
}

/** What the deck's controls do, closed over this module's state. */
function deckActions($: EngineInterface): DeckActions {
  return {
    update: patch => updateDeck($, patch),
    focusNeighbour: step => focusNeighbour($, step),
    refresh: () => void refresh($, 'discover'),
    // A hook may refuse the close, which rejects; before 2.1.289 a handler's unhandled rejection could end a
    // supervised or background session. The refusal goes to the debug log instead.
    close: () => void closePane($).catch(error => $.ui.log(`close refused: ${reason(error)}`, { to: 'debug' })),
    fill: (action, runId, surface) => void fillCommand($, action, runId, surface).catch(error => {
      $.ui.log(`${action} failed: ${reason(error)}`, { to: 'debug' })
      showNotice($, failureNotice(action === 'resume' ? 'Resume' : 'Finalize', error))
    }),
    reply: (runId, press, surface) => void fillReply($, runId, press, surface).catch(error => {
      $.ui.log(`reply failed: ${reason(error)}`, { to: 'debug' })
      showNotice($, failureNotice('Reply', error))
    }),
    copy: (runId, surface) => void copyRunDir($, runId, surface).catch(error => {
      $.ui.log(`copy failed: ${reason(error)}`, { to: 'debug' })
      showNotice($, failureNotice('Copy', error))
    }),
    open: target => void openDetail($, target).catch(error => {
      $.ui.log(`detail open failed: ${reason(error)}`, { to: 'debug' })
      showNotice($, failureNotice('Open', error))
    }),
    notify: notice => showNotice($, notice),
    log: text => $.ui.log(text, { to: 'debug' }),
  }
}

// The checkpoint mod hooks session.start and session.end unmatched; a module hooks an event once that way, so
// these carry the matchers that say which sessions this mod acts on.
export function registerProgress(on: On, options: PluginOptions): void {
  isDeckEnabled = options.deck !== 'off'
  isFoldsEnabled = options.folds !== 'off'
  election = { owner: undefined, isDrawing: isDeckEnabled, showsProgressStatus: true }
  // Fires at session start and again at every reload of this module, which drops the old timers. A headless session
  // never reaches it, so it claims nothing and draws nothing.
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    await registerOwnCommand($).catch(error => logFailure($, 'command registration', error))
    await startDeck($).catch(error => logFailure($, 'deck start', error))
    await noteFoldsSetting($).catch(error => logFailure($, 'folds setting', error))
    return next(e)
  })

  on('session.end', { reason: SESSION_EXIT }, async ($, e, next) => {
    try {
      timer?.cancel()
      timer = undefined
      await stopWatchingWorkers($)
      showStatus($, undefined)
      await endClaim($, e.sessionId)
    } catch (error) {
      logFailure($, 'deck end', error)
    }
    return next(e)
  })

  // A /clear or a resume goes on in this process under a new session id, with no session.start: the rescans and the
  // claim timer keep running, and the claim timer reads the new id on every tick.
  on('session.end', { reason: SESSION_SWITCH }, async ($, e, next) => {
    try {
      sessionSwitchedAt = await $.clock.now()
    } catch (error) {
      logFailure($, 'session switch', error)
    }
    return next(e)
  })

  // A Workflow worker's or the main loop's turn ending is when run files move: look soon. A known worker's run ended.
  on('turn.complete', async ($, e, next) => {
    try {
      if (timer) $.clock.after(400, () => void refresh($, 'now'))
    } catch (error) {
      logFailure($, 'rescan after a turn', error)
    }
    if (isWorkersWatched && e.agentId !== undefined) await noteWorkerEnd($, e.agentId, e).catch(error => logFailure($, 'worker end', error))
    return next(e)
  })

  // The worker observers, registered only with the deck enabled: each passes its event on as it came and answers what
  // `next` answered, whatever its recording meets; a fault in recording goes to the debug log. One that fails after it
  // called `next` is left absent, so what `next` answered stands and nothing beneath runs twice.
  if (isDeckEnabled) {
    on('agent.spawn', async ($, e, next) => {
      const outcome = await next(e)
      if (isWorkersWatched && e.workflow) await noteWorkerSpawn($, e, outcome).catch(error => logFailure($, 'worker spawn', error))
      return outcome
    }).catch(($, e, next) => next.called ? undefined : next(e))

    on('tool.call', async ($, e, next) => {
      const agentId = e.agentId
      const pendingBind = isWorkersWatched && agentId !== undefined
        ? await noteWorkerCall($, agentId, e).catch(error => void logFailure($, 'worker call', error))
        : undefined
      const answer = await next(e)
      if (pendingBind) noteWorkerBindAnswer($, pendingBind, answer)
      return answer
    }).catch(($, e, next) => next.called ? undefined : next(e))
  }

  // Another install of downbeat in the same session holds the other name; each serves its own.
  on('command.run', { command: 'downbeat-deck' }, ($, e, next) => command === e.command ? answerCommand($, e) : next(e))
  on('command.run', { command: 'downbeat-runs' }, ($, e, next) => command === e.command ? answerCommand($, e) : next(e))

  // Only the open waits, and the command then runs with its input as typed, whether the open went through or not.
  on('command.run', { command: ORCHESTRATE_COMMAND }, async ($, e, next) => {
    await openForOrchestrate($, e).catch(error => logFailure($, 'deck open', error))
    return next(e)
  })

  // Typing a command's plan or run argument: rows from the last scan, after any a second install of downbeat added.
  on('prompt.autocomplete', { text: COMPLETED_COMMAND }, async ($, e, next) => {
    const prior = await next(e)
    try {
      return completed($, e, prior)
    } catch (error) {
      logFailure($, 'completion', error)
      return prior
    }
  })

  // A hook beneath may refuse the close and keep the pane open.
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const closed = await next(e)
    if (closed.deny === undefined) forgetPane()
    return closed
  })

  on('ui.close', { id: DETAIL_PANE }, async ($, e, next) => {
    const closed = await next(e)
    if (closed.deny === undefined) forgetDetailPane()
    return closed
  }).catch(($, e, next) => next.called ? undefined : next(e))

  // The band above the prompt: this install's run row on top of whatever the hooks beneath drew. Only draws.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!election.isDrawing) {
      drawnBands.delete(e.surface)
      return next(e)
    }
    let row: Line | undefined
    try {
      row = bandRow($, e.surface, e.props)
    } catch (error) {
      logFailure($, 'band drawing', error)
    }
    const beneath = await next(e)
    if (!row) return beneath
    try {
      const drawn = drawBand($.ui.resolve(e), row, beneath)
      hasBandDrawn = true
      return drawn
    } catch (error) {
      logFailure($, 'band drawing', error)
      return beneath
    }
  })

  // The prompt hint: the run's next command added dim after the engine's line, which is never rewritten.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (!election.isDrawing) {
      drawnHints.delete(e.surface)
      return next(e)
    }
    let tail: string | undefined
    try {
      tail = hintDrawing($, e.surface, e.props)
    } catch (error) {
      logFailure($, 'hint drawing', error)
    }
    return tail === undefined ? next(e) : next({ ...e, props: { ...e.props, tail } })
  })

  // Every downbeat install hooks this one pane id: an install that does not draw leaves the drawing to the one that does.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (!election.isDrawing) return next(e)
    const elements = $.ui.resolve(e)
    try {
      return paneDrawing($, elements, e.surface, e.props)
    } catch (error) {
      logFailure($, 'deck drawing', error)
      return failedDeck(elements, error, command ?? COMMANDS[0])
    }
  })

  // The detail pane: drawn, like the deck, by the drawing install alone.
  on('ui.render', { component: 'Pane', requestId: DETAIL_PANE }, async ($, e, next) => {
    if (!election.isDrawing) return next(e)
    const elements = $.ui.resolve(e)
    try {
      return detailPaneDrawing($, elements, e.surface, e.props)
    } catch (error) {
      logFailure($, 'detail drawing', error)
      return failedDetail(elements, error, command ?? COMMANDS[0])
    }
  }).catch(($, e, next) => next.called ? undefined : next(e))

  // The transcript's Downbeat bookkeeping rows, each drawn as one dim line where a fold proves it; every other row, and
  // every row whose fold fails, draws as the engine draws it. A downbeat.ts row stands alone in the main view of the
  // classic renderer only: fullscreen groups it, and its ctrl+o transcript stays whole.
  on('ui.render', { component: 'ToolUse', props: { tool: 'Bash', input: { command: HELPER_SCRIPT } } }, async ($, e, next) => {
    try {
      const fold = mayFold(e.surface) && e.viewport?.isFullscreen === false ? helperCallFold(e.props, $.plugin.root, foldPlaces()) : undefined
      if (fold !== undefined) return drawFold($.ui.resolve(e), fold)
    } catch (error) {
      logFailure($, 'fold', error)
    }
    return next(e)
  })

  on('ui.render', { component: 'ToolUse', props: { tool: 'Workflow' } }, async ($, e, next) => {
    try {
      const fold = rememberedCallFold(e.surface, e.props, workflowCall)
      if (fold !== undefined) return drawFold($.ui.resolve(e), fold)
    } catch (error) {
      logFailure($, 'fold', error)
    }
    return next(e)
  })

  on('ui.render', { component: 'ToolUse', props: { tool: 'Write', input: { file_path: RESUME_STATE_PATH } } }, async ($, e, next) => {
    try {
      const fold = rememberedCallFold(e.surface, e.props, resumeStateCall)
      if (fold !== undefined) return drawFold($.ui.resolve(e), fold)
    } catch (error) {
      logFailure($, 'fold', error)
    }
    return next(e)
  })

  // A result carries no input: it folds only as the result of a resume-state write its header proved.
  on('ui.render', { component: 'ToolResult', props: { tool: 'Write' } }, async ($, e, next) => {
    try {
      const call = mayFold(e.surface) && !e.props.isErrored ? foldedCalls.get(e.props.tool_use_id) : undefined
      const fold = call && resultText(call)
      if (fold !== undefined) return drawFold($.ui.resolve(e), fold)
    } catch (error) {
      logFailure($, 'fold', error)
    }
    return next(e)
  })

  // A collapsed notification of a completed Downbeat Workflow: its text redrawn, the engine keeping its bullet and duration.
  on('ui.render', { component: 'UserMessage', props: { origin: { kind: 'task-notification' } } }, async ($, e, next) => {
    let text: string | undefined
    try {
      const notification = mayFold(e.surface) ? downbeatNotification(e.props, foldedCalls) : undefined
      text = notification && notificationText(notification)
    } catch (error) {
      logFailure($, 'fold', error)
    }
    return text === undefined ? next(e) : next({ ...e, props: { ...e.props, text } })
  })
}
