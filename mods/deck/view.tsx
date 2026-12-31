// The Downbeat Deck pane: a header, a tab bar, the tab's body, a notice and a footer of actions, drawn from the progress
// mod's snapshot, the focused run's detail and the deck's state. A tab whose body runs long (Workers, Findings, Report,
// Log, Questions) draws it below the notice and the footer, and the engine scrolls it; report.md and questions.md
// follow as plain rows wrapped to the width. Seated full, over the surface's whole window, the deck lays out as a dock
// of that size does. As a widget, the small form of a minimized pane, which a press may not reach, it draws the mini
// without its footer, each Button left in a row as its label. Pure: the hooks module hands in the element table, the
// model and the actions it closes over; the module keeps only the run files it last cleaned, the rows it wrapped them
// to, and the texts its two string cleaners last cleaned with what they made of each.
// Every string run data carries passes through the cleaners below once, before any part of the deck or the detail pane
// draws it: ids, names and paths through plainRunText (safeText, then the URL defang); every free text a person, a
// model or a tool wrote through redactedRunText, its secrets redacted first; and report.md and questions.md through
// plainDocumentLines: their character references decoded, each line with its tabs expanded made safe to draw, every
// secret of the whole text redacted, then the URLs of each line defanged, in that order; a question's title is read
// only from the cleaned line its heading is on, and a heading outside the kept text has no title and is marked past
// the cut. The toasts and the `text` answer of the hooks module draw the snapshot through the same cleaners
// (cleanSnapshot).
import type { ElementTable, RenderElement, RenderSurface } from 'claude-code'
import type {
  DownbeatProgressCheckLog as CheckLog,
  DownbeatProgressCost as Cost,
  DownbeatProgressDispatch as Dispatch,
  DownbeatProgressEvent as Event,
  DownbeatProgressFinding as Finding,
  DownbeatProgressPlanCheck as PlanCheck,
  DownbeatProgressPlanDetail as PlanDetail,
  DownbeatProgressQuestion as Question,
  DownbeatProgressQuestions as Questions,
  DownbeatProgressRequest as RequestRecord,
  DownbeatProgressRun as Run,
  DownbeatProgressRunDetail as RunDetail,
  DownbeatProgressSnapshot as Snapshot,
  DownbeatProgressStage as Stage,
  DownbeatProgressStageMeta as StageMeta,
  DownbeatProgressStopRecord as StopRecord,
} from '../progress/types.ts'
import { isFinalizable, isResumable, type FillAction, type ReplyPress } from './actions.ts'
import { focusedRun, type DeckNotice, type DeckState, type DeckStatePatch, type DetailTarget } from './state.ts'
import { activeTabs, DECK_KEYS, isActiveKey, keyEntry, siteKeyEntry, tabKeyId, type DeckTab } from './keys.ts'
import {
  clip, clipMiddle, displayWidth, fitLine, fitSections, fixedSection, isGlance, keyButton, line, packLines, panel, pickLayout, ROOMY_FROM_COLUMNS, safeText,
  SPACE_COLUMNS, spacedWords, text, unpressable, wrapText, type Line, type PanePlacement, type Section, type Span, type TextRange, type TextSpan,
} from './layout.ts'
import { colorOf } from './theme.ts'
import { logoFit, logoLines } from './logo.ts'
import { visibleRuns } from '../progress/summary.ts'
import { runOpening, runTab } from './run-tab.tsx'
import { runsHeader, runsTab } from './runs-tab.tsx'
import { miniDeck, tooNarrowDeck } from './mini.tsx'
import { findingsBadge, findingsTab } from './findings-tab.tsx'
import { reportTab } from './report-tab.tsx'
import { logTab } from './log-tab.tsx'
import { questionsTab } from './questions-tab.tsx'
import { workersBadge, workersTab } from './workers-tab.tsx'
import { inertText } from './links.ts'
import { REDACTED, redactedLine, redactSecrets } from './redact.ts'
import { decodeEntities } from '../progress/report-file.ts'
import { readQuestions } from '../progress/questions-file.ts'
import type { WorkerAgent, WorkerAttemptsSource, WorkerEnd, WorkerOverlayView } from '../workers/overlay.ts'

export type DeckPane = { bodyColumns: number; bodyRows: number; placement: PanePlacement; isFocused: boolean }

export type DeckModel = {
  snapshot: Snapshot
  /** The focused run's detail as last loaded; drawn only while it belongs to the focused run. */
  detail?: RunDetail
  /** The workers this process saw; only the focused run's agents and those it could not place are drawn. */
  workers?: WorkerOverlayView
  state: DeckState
  pane: DeckPane
  /** The command this install answers, for the hints that name it. */
  commandName: string
}

export type DeckActions = {
  update: (patch: DeckStatePatch) => void
  /**
   * Focuses the run `step` places from the focused one among the runs listed when pressed, which a rescan may have
   * reordered since the deck last drew.
   */
  focusNeighbour: (step: 1 | -1) => void
  refresh: () => void
  close: () => void
  fill: (action: FillAction, runId: string, surface: RenderSurface) => void
  /** Fills the prompt with an answer to a question of the run, as `press` names it; never sends it. */
  reply: (runId: string, press: ReplyPress, surface: RenderSurface) => void
  copy: (runId: string, surface: RenderSurface) => void
  /** Opens the detail pane on `target`, with the keyboard. */
  open: (target: DetailTarget) => void
  /** Shows a notice for a while, as an action's own notice shows. */
  notify: (notice: DeckNotice) => void
  log: (text: string) => void
}

/** report.md or questions.md as the deck draws it: its lines as plainDocumentLines cleans them, and those lines joined. */
export type DrawnFile = { text: string; lines: readonly string[] }

/**
 * A question as the deck draws it. `isPastCut` marks one whose heading questions.md's kept text does not hold, which
 * has no title to draw; a heading that holds no title has none either, and no mark.
 */
export type DrawnQuestion = Question & { isPastCut?: boolean }

/** questions.md as the deck draws it: its drawn lines, and its questions with titles read from those lines. */
export type DrawnQuestions = Omit<Questions, 'items'> & DrawnFile & { items: DrawnQuestion[] }

/** A run's detail with every string cleaned, report.md and questions.md carrying their drawn lines (cleanRunDetail). */
export type DrawnRunDetail = RunDetail & { report?: NonNullable<RunDetail['report']> & DrawnFile; questions?: DrawnQuestions }

/**
 * What the deck draws from, every string sanitized: the listed runs, the one in focus, its detail and the overlay's
 * agents of that run with those it could not place.
 */
export type DeckData = { snapshot: Snapshot; runs: Run[]; focused?: Run; detail?: DrawnRunDetail; workers?: WorkerAttemptsSource; now: number }

export type DeckContext = {
  data: DeckData
  state: DeckState
  pane: DeckPane
  layout: 'dock' | 'wide' | 'mini'
  width: number
  /** Whether the body is wide enough for the roomier header spacing and table columns. */
  isRoomy: boolean
  commandName: string
  actions: DeckActions
}

/** The context of a tab drawn for a run in focus. */
export type FocusedContext = DeckContext & { data: DeckData & { focused: Run } }

/** What Open opens on a tab: the item that needs the person, or, when none does, what a press says instead. */
export type TabOpening = { target: DetailTarget } | { none: string }

/**
 * What each tab supplies: its header row, its body for the dock and wide layouts, and its rows for the mini. A
 * `fitted` body (the default) is fitted between the tab bar and the notice; a `scrolled` one is drawn whole below the
 * footer, and its `document`, the drawn lines of a run file, after it as rows wrapped to the width. `opening` is what
 * Open opens there; a tab without one opens as the Run tab does.
 */
export type TabDrawing = {
  header: (context: FocusedContext) => Line
  body: (context: FocusedContext) => Section[]
  mini: (context: FocusedContext) => Line[]
  flow?: 'fitted' | 'scrolled'
  document?: (context: FocusedContext) => readonly string[] | undefined
  opening?: (context: FocusedContext) => TabOpening
}

/**
 * What the deck draws: its lines, one per terminal row and each at most the body's width, then the rows of any run file
 * it shows, wrapped to that width (documentRows).
 */
export type DeckDrawing = { lines: Line[]; document?: readonly Line[] | undefined }

const TAB_DRAWINGS: Partial<Record<DeckTab, TabDrawing>> = {
  run: runTab, workers: workersTab, findings: findingsTab, report: reportTab, log: logTab, runs: runsTab, questions: questionsTab,
}
const WARNING: TextSpan['color'] = colorOf('attention')
const FOCUS_HINT = 'ctrl+x tab: keys'
/** The word every tab's header opens with. */
const DECK_NAME = 'DOWNBEAT'
/** Below this many body rows the banner leaves its rows to the tab's body. */
const BANNER_FROM_ROWS = 44
const NOTICE_MOST_ROWS = 2
const FOOTER_GAP = 2
/** The least gap between two tab Buttons: each starts with its `n:` hotkey, so one column still tells them apart. */
const TAB_GAP_LEAST = 1
/** Tabs whose Button draws its short label at every width, so a dock wide enough for the full labels gains few columns. */
const ALWAYS_SHORT_TABS: ReadonlySet<DeckTab> = new Set(['questions'])
const RULE = '─'
const WHITE_SPACE = /\s/
/** The most rows the key list gives one key's help. */
const KEY_HELP_MOST_ROWS = 8
const KEY_HELP_GAP = '  '
/** Every hotkey is one character, as the key table holds them. */
const HOTKEY_COLUMNS = 1
/** The columns a panel's border and padding take from its width. */
const PANEL_INSET = 4
const LINE_BREAKS = /\r\n?|\n/
const LINE_BREAK = '\n'
/** The line break that ends a run file's last line, which starts no line of its own. */
const FINAL_LINE_BREAK = /(?:\r\n?|\n)$/
const TAB_STOP = 8
const LEADING_SPACES = /^ */
/** What starts each row a wrapped line draws after its first, under the line's indentation. */
const CONTINUATION = '↳ '
/** Text a URL may go on with, read after a row's start so that a scheme whose colon ends the row counts. */
const URL_TEXT = 'x'
/** A character after which inertText reads no URL scheme and with which none starts: a row's start read inside its word. */
const IN_WORD = '.'
/**
 * The most nodes a run file's rows draw as. The engine refuses a pane tree of more than 20,000 nodes, a string a Text
 * holds counting as one, and the deck's own rows and the row saying the rest is not drawn take what is left.
 */
const DOCUMENT_MOST_NODES = 15_000
/** The nodes a Text draws as: the element and the string it holds. */
const TEXT_NODES = 2
/** The run files kept cleaned: report.md and questions.md of the deck's run and of the detail pane's, with room to spare. */
const DRAWN_FILES_KEPT = 8
/** The widths a run file's rows are kept at: the deck's and the detail pane's, with room for a resize. */
const WIDTHS_KEPT = 4
/**
 * The characters, of the texts given and of their cleaned forms together, that each string cleaner keeps in each of its
 * two generations at most. The strings of a run of nine stages and a hundred requests, the brief of each stage opened,
 * come to about half of it; a run that passes it has texts cleaned again at each drawing, and draws the same.
 */
const CLEANED_CHARACTERS_KEPT = 1_000_000
const drawnFiles = new Map<string, DrawnFile>()
const wrappedFiles = new WeakMap<readonly string[], Map<number, readonly Line[]>>()
const headingTitlesByFile = new WeakMap<DrawnFile, ReadonlyMap<string, string>>()
/** The title of a question whose heading lies outside questions.md's kept text. */
const NO_TITLE = ''

/** The deck as drawn, and its signature: two drawings sign alike exactly when they draw the same rows and document. */
export type SignedDeck = { element: RenderElement; signature: string }

/** Actions for a drawing that is only signed, never shown: no control in it can be pressed. */
const UNPRESSABLE_ACTIONS: DeckActions = {
  update: () => {}, focusNeighbour: () => {}, refresh: () => {}, close: () => {}, fill: () => {}, reply: () => {}, copy: () => {}, open: () => {}, notify: () => {},
  log: () => {},
}

export function renderDeck(elements: ElementTable, model: DeckModel, actions: DeckActions): RenderElement {
  return renderSignedDeck(elements, model, actions).element
}

/** The deck drawn with the surface's elements, signed as `deckSignature` signs the same model. */
export function renderSignedDeck(elements: ElementTable, model: DeckModel, actions: DeckActions): SignedDeck {
  const drawing = fittedDrawing(model, actions)
  return { element: drawDeck(elements, drawing), signature: drawingSignature(drawing) }
}

/**
 * What the deck would draw for `model`, as `renderSignedDeck` signs it, without drawing any element: every label,
 * the relative times included, every style and the document.
 */
export function deckSignature(model: DeckModel): string {
  return drawingSignature(fittedDrawing(model, UNPRESSABLE_ACTIONS))
}

/** The one row a pane shows instead of a deck whose drawing threw. */
export function failedDeck(elements: ElementTable, error: unknown, commandName: string): RenderElement {
  const { Text } = elements
  const message = plainRunText(error instanceof Error ? error.message : String(error))
  return (
    <Text wrap="truncate-end" {...(WARNING ? { color: WARNING } : {})}>
      {`Downbeat deck could not be drawn: ${message}. /${commandName} text still works.`}
    </Text>
  )
}

/** The deck's rows cut to the pane's width; a widget draws each Button left in them as its label. */
function fittedDrawing(model: DeckModel, actions: DeckActions): DeckDrawing {
  const drawing = deckDrawing(model, actions)
  const lines = isGlance(model.pane) ? drawing.lines.map(unpressable) : drawing.lines
  return { ...drawing, lines: lines.map(row => fitLine(row, model.pane.bodyColumns)) }
}

/** A drawing's rows and document as text; a Button's handler, which draws nothing, is left out. */
export function drawingSignature(drawing: DeckDrawing): string {
  return JSON.stringify(drawing)
}

function deckDrawing(model: DeckModel, actions: DeckActions): DeckDrawing {
  const width = model.pane.bodyColumns
  const layout = pickLayout(model.pane)
  const prepared = attempt(() => deckData(model))
  if (!prepared.isDone) return { lines: fallbackLines(model, actions, prepared.error) }
  const data = prepared.value
  if (layout === 'too-narrow') return { lines: tooNarrowDeck(data, model.pane, model.commandName) }
  const context: DeckContext = { data, state: model.state, pane: model.pane, layout, width, isRoomy: width >= ROOMY_FROM_COLUMNS, commandName: model.commandName, actions }
  return layout === 'mini' ? { lines: miniLines(context) } : fullDrawing(context)
}

function fullDrawing(context: DeckContext): DeckDrawing {
  const header = guarded(context, 'The header', () => bannerHeader(context, headerLine(context)))
  const bar = attempt(() => tabBar(context))
  const tabBarRows = bar.isDone ? bar.value.rows : failedPart(context, 'The tab bar', bar.error)
  const notice = noticeLines(context)
  const footer = guarded(context, 'The footer', () => footerLines(context, bar.isDone && !bar.value.hasKeys))
  const scrolled = scrolledTab(context)
  if (scrolled) {
    const body = scrolledBody(context, scrolled)
    return { ...body, lines: [...header, ...tabBarRows, ...notice, ...footer, line(RULE.repeat(context.width), { isDim: true }), ...body.lines] }
  }
  const room = context.pane.bodyRows - header.length - tabBarRows.length - notice.length - footer.length
  const body = guarded(context, tabLabel(context.state.tab), () => fitSections(bodySections(context), room))
  return { lines: [...header, ...tabBarRows, ...body, ...notice, ...footer] }
}

type ScrolledTab = { drawing: TabDrawing; context: FocusedContext }

/** The shown tab when its body scrolls below the controls; never while the key list or the empty deck shows. */
function scrolledTab(context: DeckContext): ScrolledTab | undefined {
  const { focused } = context.data
  const drawing = TAB_DRAWINGS[context.state.tab]
  if (context.state.isKeyHelpShown || !focused || drawing?.flow !== 'scrolled') return undefined
  return { drawing, context: { ...context, data: { ...context.data, focused } } }
}

/** A scrolled tab's whole body and its document's rows, or one warning row when either throws. */
function scrolledBody(context: DeckContext, tab: ScrolledTab): DeckDrawing {
  const drawn = attempt((): DeckDrawing => {
    const document = tab.drawing.document?.(tab.context)
    return {
      lines: tab.drawing.body(tab.context).flatMap(section => section.lines(section.count)),
      ...(document ? { document: documentRows(document, context.width) } : {}),
    }
  })
  return drawn.isDone ? drawn.value : { lines: failedPart(context, tabLabel(context.state.tab), drawn.error) }
}

function miniLines(context: DeckContext): Line[] {
  const content = guarded(context, tabLabel(context.state.tab), () => {
    const { focused } = context.data
    const drawing = TAB_DRAWINGS[context.state.tab]
    if (!focused) return emptyLines(context)
    if (!drawing) return [line(`${tabLabel(context.state.tab)} is not drawn yet.`, { isDim: true })]
    return drawing.mini({ ...context, data: { ...context.data, focused } })
  })
  return guarded(context, 'The mini deck', () => {
    if (isGlance(context.pane)) return miniDeck(context, { content, notice: noticeLines(context), required: [], optional: [] })
    const footer = footerButtons(context)
    const tabs = tabButtons(context, false, 'every')
    return miniDeck(context, {
      content,
      notice: noticeLines(context),
      required: [...tabs, ...footer.switching, footer.dormant, footer.close, ...focusHint(context)],
      optional: [...footer.actions, footer.refresh, footer.keys],
    })
  })
}

/** The header row, under the banner when the pane has the rows for it; the banner's wordmark then names the deck. */
function bannerHeader(context: DeckContext, header: Line): Line[] {
  if (context.pane.bodyRows < BANNER_FROM_ROWS) return [header]
  const banner = logoLines(context.width)
  if (banner.length === 0) return [header]
  return [...banner, logoFit(context.width) === 'wordmark' ? withoutDeckName(header) : header]
}

/** `header` without the DOWNBEAT that opens it and the gap after it. */
function withoutDeckName(header: Line): Line {
  const [first, ...rest] = header
  if (first?.kind !== 'text' || first.text !== DECK_NAME) return header
  const [next, ...after] = rest
  if (next?.kind !== 'text') return rest
  const trimmed = next.text.trimStart()
  return trimmed ? [{ ...next, text: trimmed }, ...after] : after
}

function headerLine(context: DeckContext): Line {
  const { focused } = context.data
  const drawing = TAB_DRAWINGS[context.state.tab]
  if (focused && drawing) return drawing.header({ ...context, data: { ...context.data, focused } })
  return runsHeader(context)
}

function bodySections(context: DeckContext): Section[] {
  if (context.state.isKeyHelpShown) return [fixedSection(keyHelpLines(context))]
  const { focused } = context.data
  const drawing = TAB_DRAWINGS[context.state.tab]
  if (!focused) return [fixedSection(emptyLines(context))]
  if (!drawing) return [fixedSection([line(`${tabLabel(context.state.tab)} is not drawn yet.`, { isDim: true })])]
  return drawing.body({ ...context, data: { ...context.data, focused } })
}

function tabLabel(tab: DeckTab): string {
  return keyEntry(tabKeyId(tab)).label
}

/** The tab bar's rows, and whether they hold the key list's Button or leave it to the footer. */
type TabBar = { rows: Line[]; hasKeys: boolean }

/**
 * The tab Buttons on one row, as `oneRowTabBar` fits them; when none of its choices fits one row, the short labels with
 * every badge and the key list's Button on as many rows as they take.
 */
function tabBar(context: DeckContext): TabBar {
  const { keys } = footerButtons(context)
  return oneRowTabBar(context, keys) ?? { rows: packLines([...tabButtons(context, true, 'every'), keys], context.width, FOOTER_GAP), hasKeys: true }
}

/**
 * The tab Buttons on one row with every badge: the full labels with the key list's Button `keys` after them, two columns
 * apart and then one, then the full labels alone with `keys` left to the footer, then the short labels the same two
 * ways, so keeping the full labels outranks keeping `keys` in the bar. Where none of these fits, the short labels one
 * column apart without the Workers and Runs counts, the Findings severity kept and `keys` in the footer; undefined when
 * even that does not fit.
 */
function oneRowTabBar(context: DeckContext, keys: Line): TabBar | undefined {
  for (const isShort of [false, true]) {
    const buttons = tabButtons(context, isShort, 'every')
    const fitting = oneRowOf(context, buttons, [keys]) ?? oneRowOf(context, buttons, [])
    if (fitting) return fitting
  }
  const withoutCounts = packLines(tabButtons(context, true, 'severity'), context.width, TAB_GAP_LEAST)
  return withoutCounts.length <= 1 ? { rows: withoutCounts, hasKeys: false } : undefined
}

/** The tab Buttons and `trailing` on one row, two columns apart and then one; undefined when neither fits. */
function oneRowOf(context: DeckContext, buttons: readonly Line[], trailing: readonly Line[]): TabBar | undefined {
  for (const gap of [FOOTER_GAP, TAB_GAP_LEAST]) {
    const rows = packLines([...buttons, ...trailing], context.width, gap)
    if (rows.length <= 1) return { rows, hasKeys: trailing.length > 0 }
  }
  return undefined
}

/** The badges the tab Buttons carry: every one, or the Findings severity alone without the Workers and Runs counts. */
type TabBadges = 'every' | 'severity'

function tabButtons(context: DeckContext, isShort: boolean, badges: TabBadges): Line[] {
  return activeTabs().map(entry => [tabButton(context, entry.tab, isShort, badges)])
}

/** The Button of one tab: the shown tab bracketed, with what it counts after its label. */
function tabButton(context: DeckContext, tab: DeckTab, isShort: boolean, badges: TabBadges): Span {
  const id = tabKeyId(tab)
  const entry = keyEntry(id)
  const isShown = context.state.tab === tab && !context.state.isKeyHelpShown
  const badge = tabBadge(context, tab, badges)
  const isShortLabel = isShort || ALWAYS_SHORT_TABS.has(tab)
  const label = `${isShortLabel ? entry.shortLabel ?? entry.label : entry.label}${badge ? `·${badge}` : ''}`
  return keyButton(id, () => context.actions.update({ tab, isKeyHelpShown: false }), { label: isShown ? `[${label}]` : label, isDim: !isShown })
}

/**
 * What a tab's label counts: the live workers for Workers, as the Workers mini counts them, the runs listed for Runs,
 * the blockers and majors open for Findings; with `severity` badges, the Findings badge alone.
 */
function tabBadge(context: DeckContext, tab: DeckTab, badges: TabBadges): string {
  if (tab === 'findings') return findingsBadge(context.data.detail)
  if (badges === 'severity') return ''
  if (tab === 'workers') return workersBadge(context.data.detail, context.data.workers)
  if (tab === 'runs') return context.data.runs.length > 0 ? String(context.data.runs.length) : ''
  return ''
}

type FooterButtons = { actions: Line[]; switching: Line[]; dormant: Line; refresh: Line; close: Line; keys: Line }

/**
 * The deck's control Buttons outside the tab bar: the run actions while a run is in focus (dim where the run's status
 * does not take them; a press says why), Open, Answer on the Questions tab, Prev and Next while more than one run is
 * listed, Dormant, Refresh, Close and the key list.
 */
function footerButtons(context: DeckContext): FooterButtons {
  const { actions, data, state } = context
  const { focused } = data
  return {
    actions: focused ? [
      ...openButtons(context, focused),
      ...answerButtons(context, focused),
      [keyButton('resume', press => actions.fill('resume', focused.id, press.surface), { isDim: !isResumable(focused) })],
      [keyButton('finalize', press => actions.fill('finalize', focused.id, press.surface), { isDim: !isFinalizable(focused) })],
      [keyButton('copy', press => actions.copy(focused.id, press.surface))],
    ] : [],
    switching: data.runs.length > 1 ? [
      [keyButton('previous-run', () => actions.focusNeighbour(-1))],
      [keyButton('next-run', () => actions.focusNeighbour(1))],
    ] : [],
    dormant: [keyButton('dormant', () => {
      actions.update({ showDormant: !state.showDormant })
      actions.refresh()
    }, { label: state.showDormant ? 'Hide dormant' : keyEntry('dormant').label })],
    refresh: [keyButton('refresh', () => actions.refresh())],
    close: [keyButton('close', () => actions.close())],
    keys: [keyButton('keys', () => actions.update({ isKeyHelpShown: !state.isKeyHelpShown }), { isDim: !state.isKeyHelpShown })],
  }
}

/**
 * Open: it opens what needs the person on the shown tab in the detail pane, and draws dim when nothing does, where a
 * press says how else to open something; not drawn while the key list shows.
 */
function openButtons(context: DeckContext, focused: Run): Line[] {
  if (context.state.isKeyHelpShown) return []
  const opening = (TAB_DRAWINGS[context.state.tab]?.opening ?? runOpening)({ ...context, data: { ...context.data, focused } })
  if ('target' in opening) return [[keyButton('open', () => context.actions.open(opening.target))]]
  return [[keyButton('open', () => context.actions.notify({ text: opening.none, tone: 'info' }), { isDim: true })]]
}

/**
 * Answer, on the Questions tab: it fills the prompt with an answer to the run's newest question, and draws dim while the
 * run has no questions.md that holds anything, where a press says so; not drawn while the key list shows.
 */
function answerButtons(context: DeckContext, focused: Run): Line[] {
  if (context.state.tab !== 'questions' || context.state.isKeyHelpShown) return []
  const answer = keyButton('answer', press => context.actions.reply(focused.id, { from: 'answer-key' }, press.surface), { isDim: !focused.questions })
  return [[answer]]
}

function footerLines(context: DeckContext, isKeysInFooter: boolean): Line[] {
  const footer = footerButtons(context)
  const keys = isKeysInFooter ? [footer.keys] : []
  return packLines([...footer.actions, ...footer.switching, footer.dormant, footer.refresh, footer.close, ...keys, ...focusHint(context)], context.width, FOOTER_GAP)
}

/** `ctrl+x tab: keys` while the pane does not hold the keyboard, so no hotkey is pressed in vain. */
function focusHint(context: DeckContext): Line[] {
  return context.pane.isFocused ? [] : [line(FOCUS_HINT, { isDim: true })]
}

/** The notice the last action left, on up to two rows (one in the mini), sanitized like run data since it may quote a path. */
function noticeLines(context: DeckContext): Line[] {
  const { notice } = context.state
  if (!notice) return []
  const isWarning = notice.tone === 'warning'
  const rows = wrapText(`${isWarning ? '!' : '✓'} ${plainRunText(notice.text)}`, context.width, context.layout === 'mini' ? 1 : NOTICE_MOST_ROWS)
  return rows.map(row => line(row, isWarning ? { color: WARNING } : {}))
}

/**
 * What an empty deck says: still scanning, or where it looked, the dormant runs it hides, with the key that lists them
 * where one is drawn, and every scan problem.
 */
function emptyLines(context: DeckContext): Line[] {
  const { snapshot } = context.data
  if (snapshot.scannedAt === 0) return [line('Scanning for Downbeat runs…', { isDim: true })]
  const checkouts = snapshot.checkouts.length
  const dormant = snapshot.runs.filter(run => run.liveness === 'dormant').length
  const looked = `Looked in .downbeat/runs of ${checkouts} checkout${checkouts === 1 ? '' : 's'} under ${snapshot.root || 'the session root'}.`
  return [
    line('No active Downbeat runs.'),
    line(clipMiddle(looked, context.width), { isDim: true }),
    dormant > 0
      ? line(`${dormant} dormant run${dormant === 1 ? '' : 's'}${isGlance(context.pane) ? '.' : '; press d to list them.'}`, { isDim: true })
      : line('/orchestrate starts a run; it shows here within seconds.', { isDim: true }),
    ...snapshot.problems.map(problem => line(`! ${problem}`, { color: WARNING })),
  ]
}

/** Each active key, its label and what it does, the help wrapped under itself on up to KEY_HELP_MOST_ROWS rows. */
function keyHelpLines(context: DeckContext): Line[] {
  const labelWidth = Math.max(...DECK_KEYS.map(entry => entry.label.length))
  const helpIndent = ' '.repeat(HOTKEY_COLUMNS + KEY_HELP_GAP.length + labelWidth + KEY_HELP_GAP.length)
  const helpWidth = Math.max(1, context.width - PANEL_INSET - helpIndent.length)
  const rows: Line[] = DECK_KEYS.filter(isActiveKey).flatMap(entry => wrapText(entry.help, helpWidth, KEY_HELP_MOST_ROWS).map((help, index): Line => index === 0
    ? [text(`${entry.hotkey}${KEY_HELP_GAP}`, { isBold: true }), text(`${entry.label.padEnd(labelWidth)}${KEY_HELP_GAP}`), text(help, { isDim: true })]
    : [text(helpIndent), text(help, { isDim: true })]))
  rows.push(
    line('Enter presses the control in focus; Tab and the arrows move between controls.', { isDim: true }),
    line('Esc gives the keys back to the prompt; ctrl+x tab gives them to the deck again.', { isDim: true }),
    line('In fullscreen a click presses a control too.', { isDim: true }),
  )
  return panel('KEYS · k hides this', context.width, rows)
}

/** Lines that tell what failed instead of drawing a part that threw, and the frame around them still draws. */
function guarded(context: DeckContext, part: string, draw: () => Line[]): Line[] {
  const drawn = attempt(draw)
  return drawn.isDone ? drawn.value : failedPart(context, part, drawn.error)
}

function failedPart(context: DeckContext, part: string, error: unknown): Line[] {
  const message = plainRunText(error instanceof Error ? error.message : String(error))
  context.actions.log(`${part} could not be drawn: ${message}`)
  return [line(`${part} could not be drawn: ${message}`, { color: WARNING })]
}

function fallbackLines(model: DeckModel, actions: DeckActions, error: unknown): Line[] {
  const message = plainRunText(error instanceof Error ? error.message : String(error))
  const label = tabLabel(model.state.tab)
  actions.log(`${label} could not be drawn: ${message}`)
  if (isGlance(model.pane)) return [[text('DOWNBEAT', { isBold: true })], line(`${label} could not be drawn: ${message}`, { color: WARNING })]
  const keys: Line[] = [
    [keyButton('dormant', () => {
      actions.update({ showDormant: !model.state.showDormant })
      actions.refresh()
    })],
    [keyButton('refresh', () => actions.refresh())],
    [keyButton('close', () => actions.close())],
  ]
  return [
    [text('DOWNBEAT', { isBold: true })],
    ...packLines(activeTabs().map(entry => [keyButton(tabKeyId(entry.tab), () => actions.update({ tab: entry.tab }), { isDim: entry.tab !== model.state.tab })]), model.pane.bodyColumns, FOOTER_GAP),
    line(`${label} could not be drawn: ${message}`, { color: WARNING }),
    ...packLines(keys, model.pane.bodyColumns, FOOTER_GAP),
  ]
}

type Attempt<T> = { isDone: true; value: T } | { isDone: false; error: unknown }

function attempt<T>(work: () => T): Attempt<T> {
  try {
    return { isDone: true, value: work() }
  } catch (error) {
    return { isDone: false, error }
  }
}

/**
 * `clean` answering from memory for a text it cleaned before: a run's snapshot and detail hold the same strings from
 * one scan to the next, and every drawing and every signature cleans them all. Texts are kept with their cleaned forms
 * in two generations of at most `mostCharacters` characters each: a text met again moves to the newer one, the older is
 * dropped once the newer is full, and a text that alone passes the bound is cleaned at every call.
 */
export function rememberingCleaner(clean: (value: string) => string, mostCharacters: number): (value: string) => string {
  let newer = new Map<string, string>()
  let older = new Map<string, string>()
  let newerCharacters = 0
  return value => {
    const known = newer.get(value)
    if (known !== undefined) return known
    const cleaned = older.get(value) ?? clean(value)
    const characters = value.length + cleaned.length
    if (characters > mostCharacters) return cleaned
    if (newerCharacters + characters > mostCharacters) {
      older = newer
      newer = new Map()
      newerCharacters = 0
    }
    newer.set(value, cleaned)
    newerCharacters += characters
    return cleaned
  }
}

const rememberedPlainText = rememberingCleaner(value => inertText(safeText(value)), CLEANED_CHARACTERS_KEPT)
const rememberedRedactedText = rememberingCleaner(value => plainRunText(redactedLine(value)), CLEANED_CHARACTERS_KEPT)

/** Run data drawn as Text: made safe to draw on one row, then every URL in it defanged, in that order. */
export function plainRunText(value: string): string {
  return rememberedPlainText(value)
}

/**
 * Free run text drawn as Text, the deck's one redacting cleaner: what a person, a model or a tool wrote (an event, an
 * error, a reason, a finding, a check's command, a worker's label or preview) with every secret redacted, then made
 * plain as plainRunText makes it. Ids, names and paths are drawn through plainRunText alone.
 */
export function redactedRunText(value: string): string {
  return rememberedRedactedText(value)
}

/** A run file's text as the scan read it, and whether the read cut it short. */
export type RunFileText = { text: string; isTruncated: boolean }

/**
 * A run file (report.md, questions.md) as the deck draws it, one string per line in file order, the deck's one
 * cleaner for it: less the word its cut fell in when the read cut it short, its character references decoded, each
 * line with its tabs expanded made safe to draw as safeText makes it, so the redaction reads the very characters each
 * row draws, every secret of the whole text redacted, so a secret held across lines is seen whole, then every URL in
 * each line defanged. A decoded line break ends a line; nothing a line holds draws as a link.
 */
export function plainDocumentLines(document: RunFileText): string[] {
  const fileLines = decodeEntities(keptText(document)).replace(FINAL_LINE_BREAK, '').split(LINE_BREAKS)
  const drawnText = fileLines.map(fileLine => safeText(expandedTabs(fileLine))).join(LINE_BREAK)
  return redactSecrets(drawnText).split(LINE_BREAK).map(inertText)
}

/** A text cut short at no particular place, less the word its cut fell in: no part of a secret the cut split stays. */
function withoutCutWord(text: string): string {
  let end = text.length
  while (end > 0 && !WHITE_SPACE.test(text.charAt(end - 1))) end -= 1
  return text.slice(0, end)
}

function keptText(document: RunFileText): string {
  return document.isTruncated ? withoutCutWord(document.text) : document.text
}

/** `value` with each tab replaced by the spaces that reach the next tab stop. */
export function expandedTabs(value: string): string {
  const [first = '', ...afterTabs] = value.split('\t')
  let expanded = first
  let column = displayWidth(first)
  for (const part of afterTabs) {
    const spaces = TAB_STOP - (column % TAB_STOP)
    expanded += `${' '.repeat(spaces)}${part}`
    column += spaces + displayWidth(part)
  }
  return expanded
}

/** A run file as plainDocumentLines draws it, cleaned once for every drawing of the same kept text. */
function drawnFile(document: RunFileText): DrawnFile {
  return remembered(drawnFiles, keptText(document), DRAWN_FILES_KEPT, () => {
    const lines = plainDocumentLines(document)
    return { text: lines.join(LINE_BREAK), lines }
  })
}

/**
 * A run file's drawn lines as rows of `width` columns, in file order: each line's indentation kept up to half the
 * width, the rows it wraps onto marked under it, a blank line one empty row. Where the rows would draw as more than
 * DOCUMENT_MOST_NODES nodes, the rows that fit end on one saying from which line the rest is not drawn. The rows are
 * kept for the lines at the widths they were last drawn at.
 */
export function documentRows(lines: readonly string[], width: number): readonly Line[] {
  const byWidth = wrappedFiles.get(lines) ?? new Map<number, readonly Line[]>()
  wrappedFiles.set(lines, byWidth)
  return remembered(byWidth, width, WIDTHS_KEPT, () => rowsWithinNodeBound(lines, width))
}

function rowsWithinNodeBound(lines: readonly string[], width: number): Line[] {
  const rows: Line[] = []
  let nodes = 0
  for (const [index, drawn] of lines.entries()) {
    for (const row of indentedLineRows(drawn, width, Number.MAX_SAFE_INTEGER)) {
      nodes += drawnNodeCount(row)
      if (nodes > DOCUMENT_MOST_NODES) return [...rows, restNotDrawnLine(index + 1, width)]
      rows.push(row)
    }
  }
  return rows
}

/** `… the rest of the file, from line 7501, is not drawn`, one Text clipped to the row. */
function restNotDrawnLine(lineNumber: number, width: number): Line {
  return line(clip(`… the rest of the file, from line ${lineNumber}, is not drawn`, width), { isDim: true })
}

/**
 * A line already made plain as at most `mostRows` rows of `width` columns, the last clipped when the line runs on: its
 * indentation kept up to half the width, each row after the first marked under it, a word wider than a row split
 * across rows where no row it wraps onto starts a URL scheme, a blank line one empty row.
 */
export function indentedLineRows(drawn: string, width: number, mostRows: number): Line[] {
  const indentColumns = Math.min(LEADING_SPACES.exec(drawn)?.[0].length ?? 0, Math.floor(width / 2))
  const indent = ' '.repeat(indentColumns)
  const body = drawn.trim()
  if (body === '') return [[]]
  const firstWidth = Math.max(1, width - indentColumns)
  const [first = '', ...rest] = wrappedRows(body, firstWidth, Math.max(1, firstWidth - CONTINUATION.length), mostRows)
  return [line(`${indent}${first}`), ...rest.map((row): Line => [text(`${indent}${CONTINUATION}`, { isDim: true }), text(row)])]
}

/**
 * `body` broken at spaces into rows, the first at most `firstWidth` columns and each later one `restWidth`; at most
 * `mostRows` rows, the last then holding the rest of the body from where that row starts, clipped.
 */
function wrappedRows(body: string, firstWidth: number, restWidth: number, mostRows: number): string[] {
  const rows = bodyRows(body, firstWidth, restWidth)
  if (rows.length <= mostRows) return rows.map(row => row.text)
  const kept = rows.slice(0, mostRows - 1).map(row => row.text)
  const restStart = rows[kept.length]?.start ?? body.length
  return [...kept, clip(body.slice(restStart), mostRows === 1 ? firstWidth : restWidth)]
}

type BodyRow = { text: string; start: number }

function bodyRows(body: string, firstWidth: number, restWidth: number): BodyRow[] {
  const rows: BodyRow[] = []
  const nextRowWidth = (): number => rows.length === 0 ? firstWidth : restWidth
  const finished = (row: TextRange): BodyRow => ({ text: body.slice(row.start, row.end), start: row.start })
  let current: TextRange = { start: 0, end: 0, columns: 0 }
  for (const word of spacedWords(body)) {
    const isRowStart = current.end === current.start
    const columns = isRowStart ? word.columns : current.columns + SPACE_COLUMNS + word.columns
    if (columns <= nextRowWidth()) {
      current = { start: isRowStart ? word.start : current.start, end: word.end, columns }
      continue
    }
    if (!isRowStart) rows.push(finished(current))
    const pieces = piecesOf(body.slice(word.start, word.end), word.start, nextRowWidth(), restWidth)
    const lastPiece = pieces.pop() ?? { text: '', start: word.start }
    rows.push(...pieces)
    current = { start: lastPiece.start, end: word.end, columns: displayWidth(lastPiece.text) }
  }
  rows.push(finished(current))
  return rows
}

function piecesOf(word: string, start: number, firstWidth: number, restWidth: number): BodyRow[] {
  if (word === '') return [{ text: '', start }]
  const characters = [...word]
  const pieces: BodyRow[] = []
  let first = 0
  let pieceStart = start
  while (first < characters.length) {
    const end = pieceEnd(characters, first, pieces.length === 0 ? firstWidth : restWidth, restWidth)
    const text = characters.slice(first, end).join('')
    pieces.push({ text, start: pieceStart })
    pieceStart += text.length
    first = end
  }
  return pieces
}

/**
 * Where the piece of `characters` from `first` ends: after as many characters as fit in `width` columns, then moved
 * back while the row of `restWidth` columns the rest of the word wraps onto would start a URL scheme, as long as the
 * piece keeps a character.
 */
function pieceEnd(characters: readonly string[], first: number, width: number, restWidth: number): number {
  const fitted = fittedEnd(characters, first, width)
  if (fitted === characters.length) return fitted
  for (let end = fitted; end > first; end -= 1) {
    const rowStart = characters.slice(end, fittedEnd(characters, end, restWidth)).join('')
    if (!startsUrlScheme(rowStart)) return end
  }
  return fitted
}

function fittedEnd(characters: readonly string[], first: number, width: number): number {
  let end = first
  let columns = 0
  while (end < characters.length) {
    columns += displayWidth(characters[end] ?? '')
    if (end > first && columns > width) break
    end += 1
  }
  return end
}

/**
 * Whether a row cut from inside a word, starting `rowStart`, starts a URL scheme that inertText left as it is inside
 * the word: it reads no scheme right after a letter, a digit, `+`, `.` or `-`, and the cut leaves that character on the
 * row before. A colon that ends the row counts, as the URL may go on on the next row.
 */
function startsUrlScheme(rowStart: string): boolean {
  const probe = `${rowStart}${URL_TEXT}`
  return inertText(probe) !== inertText(`${IN_WORD}${probe}`).slice(IN_WORD.length)
}

/** `cache`'s value for `key`, from `compute` when it holds none; the cache keeps the `most` keys used last. */
export function remembered<Key, Value>(cache: Map<Key, Value>, key: Key, most: number, compute: () => Value): Value {
  const value = cache.get(key) ?? compute()
  cache.delete(key)
  cache.set(key, value)
  for (const oldest of cache.keys()) {
    if (cache.size <= most) break
    cache.delete(oldest)
  }
  return value
}

/** A run's detail as the deck draws it: every string cleaned, report.md and questions.md as their drawn lines. */
export function cleanRunDetail(detail: RunDetail): DrawnRunDetail {
  const { cost, plan, report, questions, findings, dispatches, checksRunning, stages, ...rest } = detail
  return {
    ...rest,
    runDir: plainRunText(detail.runDir),
    events: detail.events.map(cleanEvent),
    ...(findings ? { findings: findings.map(cleanFinding) } : {}),
    ...(dispatches ? { dispatches: dispatches.map(cleanDispatch) } : {}),
    requests: detail.requests.map(cleanRequest),
    ...(stages ? { stages: Object.fromEntries(Object.entries(stages).map(([id, meta]) => [plainRunText(id), cleanStageMeta(meta)])) } : {}),
    checkLogs: detail.checkLogs.map(cleanCheckLog),
    ...(checksRunning ? { checksRunning: checksRunning.map(plainRunText) } : {}),
    problems: detail.problems.map(redactedRunText),
    ...(cost ? { cost: cleanCost(cost) } : {}),
    ...(report ? { report: { ...report, ...drawnFile(report) } } : {}),
    ...(questions ? { questions: cleanQuestions(questions) } : {}),
    ...(plan ? { plan: cleanPlan(plan) } : {}),
  }
}

/**
 * questions.md as the deck draws it. A question's title comes only from the cleaned document: a heading it does not
 * hold (past the cut, or one whose id the cut fell in) keeps its id with no title, never a title cleaned on its own,
 * and is marked past the cut.
 */
function cleanQuestions(questions: Questions): DrawnQuestions {
  const file = drawnFile(questions)
  const titles = headingTitles(keptText(questions), file)
  return { ...questions, ...file, items: questions.items.map(item => drawnQuestion(item.id, titles.get(item.id))) }
}

function drawnQuestion(id: string, heldTitle: string | undefined): DrawnQuestion {
  const drawnId = plainRunText(id)
  return heldTitle === undefined ? { id: drawnId, title: NO_TITLE, isPastCut: true } : { id: drawnId, title: heldTitle }
}

/**
 * The titles of the questions whose headings questions.md's kept text holds, by question id: each read from the drawn
 * lines by the reader's own rules, so a title draws as its heading row does, or «redacted» where the drawn lines no
 * longer read that heading, as when the redaction took its whole line. Read once for every drawing of the same lines.
 */
function headingTitles(kept: string, file: DrawnFile): ReadonlyMap<string, string> {
  const known = headingTitlesByFile.get(file)
  if (known) return known
  const drawnTitles = new Map(questionHeadingsOf(file.text).map(item => [item.id, item.title]))
  const titles = new Map(questionHeadingsOf(kept).map(item => [item.id, drawnTitles.get(item.id) ?? REDACTED]))
  headingTitlesByFile.set(file, titles)
  return titles
}

const questionHeadingsOf = (text: string): Question[] => readQuestions(text, text.length).items

/** The model's run data with every string made inert, the runs the deck lists, the run in focus and its detail. */
function deckData(model: DeckModel): DeckData {
  const raw = focusedRun(model.snapshot, model.state)
  const snapshot = cleanSnapshot(model.snapshot)
  const runs = visibleRuns(snapshot, model.state.showDormant)
  const focused = raw ? runs.find(run => run.id === raw.id) : undefined
  const rawDetail = raw && model.detail && model.detail.runDir === raw.runDir ? model.detail : undefined
  const detail = raw && rawDetail ? cleanRunDetail(rawDetail) : undefined
  const workers = raw && rawDetail && model.workers ? focusedWorkers(model.workers, raw.id, rawDetail) : undefined
  return { snapshot, runs, now: snapshot.scannedAt, ...(focused ? { focused } : {}), ...(detail ? { detail } : {}), ...(workers ? { workers } : {}) }
}

/** The overlay's join of the focused run, its requests' attempts and the agents it could not place, every string made inert. */
export function focusedWorkers(overlay: WorkerOverlayView, runId: string, detail: RunDetail): WorkerAttemptsSource {
  const workers = overlay.runWorkers(runId, new Set(detail.requests.map(request => request.id)))
  const unattributed = workers.unattributed().map(cleanAgent)
  return { attempts: requestId => workers.attempts(requestId).map(cleanAgent), unattributed: () => [...unattributed] }
}

function cleanAgent<Agent extends WorkerAgent>(agent: Agent): Agent {
  const { requestId, runDir, label, ended } = agent
  return {
    ...agent,
    agentId: plainRunText(agent.agentId),
    ...(requestId !== undefined ? { requestId: plainRunText(requestId) } : {}),
    ...(runDir !== undefined ? { runDir: plainRunText(runDir) } : {}),
    ...(label !== undefined ? { label: redactedRunText(label) } : {}),
    previews: agent.previews.map(redactedRunText),
    ...(ended ? { ended: cleanEnd(ended) } : {}),
  }
}

function cleanEnd(end: WorkerEnd): WorkerEnd {
  return { ...end, reason: redactedRunText(end.reason), ...(end.model !== undefined ? { model: plainRunText(end.model) } : {}) }
}

/** The snapshot as the deck draws it: ids, names and paths made plain, and every free text redacted, then made plain. */
export function cleanSnapshot(snapshot: Snapshot): Snapshot {
  return {
    ...snapshot,
    root: plainRunText(snapshot.root),
    checkouts: snapshot.checkouts.map(plainRunText),
    runs: snapshot.runs.map(cleanRun),
    ...(snapshot.unreadRunIds ? { unreadRunIds: snapshot.unreadRunIds.map(plainRunText) } : {}),
    problems: snapshot.problems.map(redactedRunText),
    ...(snapshot.mainCheckout !== undefined ? { mainCheckout: plainRunText(snapshot.mainCheckout) } : {}),
  }
}

export function cleanRun(run: Run): Run {
  return {
    ...run,
    plan: plainRunText(run.plan),
    checkout: plainRunText(run.checkout),
    runDir: plainRunText(run.runDir),
    waves: run.waves.map(wave => ({ ...wave, stages: wave.stages.map(plainRunText) })),
    stages: run.stages.map(cleanStage),
    claims: run.claims.map(claim => ({
      ...claim,
      stage: plainRunText(claim.stage),
      ...(claim.role !== undefined ? { role: plainRunText(claim.role) } : {}),
      ...(claim.model !== undefined ? { model: plainRunText(claim.model) } : {}),
      ...(claim.effort !== undefined ? { effort: plainRunText(claim.effort) } : {}),
    })),
    events: run.events.map(cleanEvent),
    ...(run.checkpoint ? { checkpoint: { ...run.checkpoint, mode: plainRunText(run.checkpoint.mode) } } : {}),
    ...(run.error !== undefined ? { error: redactedRunText(run.error) } : {}),
    ...(run.questions ? { questions: { ...run.questions, ids: run.questions.ids.map(plainRunText) } } : {}),
  }
}

function cleanStage(stage: Stage): Stage {
  return {
    ...stage,
    id: plainRunText(stage.id),
    title: redactedRunText(stage.title),
    panel: stage.panel.map(plainRunText),
    ...(stage.error !== undefined ? { error: redactedRunText(stage.error) } : {}),
  }
}

function cleanEvent(event: Event): Event {
  return { ...event, text: redactedRunText(event.text), ...(event.stage !== undefined ? { stage: plainRunText(event.stage) } : {}) }
}

function cleanFinding(finding: Finding): Finding {
  return {
    ...finding,
    stage: plainRunText(finding.stage),
    id: plainRunText(finding.id),
    file: plainRunText(finding.file),
    description: redactedRunText(finding.description),
    evidence: redactedRunText(finding.evidence),
    fixedWhen: redactedRunText(finding.fixedWhen),
    reviewer: plainRunText(finding.reviewer),
  }
}

function cleanDispatch(dispatch: Dispatch): Dispatch {
  return {
    ...dispatch,
    stage: plainRunText(dispatch.stage),
    role: plainRunText(dispatch.role),
    ...(dispatch.requestId !== undefined ? { requestId: plainRunText(dispatch.requestId) } : {}),
    planned: {
      ...(dispatch.planned.model !== undefined ? { model: plainRunText(dispatch.planned.model) } : {}),
      ...(dispatch.planned.effort !== undefined ? { effort: plainRunText(dispatch.planned.effort) } : {}),
    },
    served: { models: dispatch.served.models.map(plainRunText), efforts: dispatch.served.efforts.map(plainRunText) },
  }
}

function cleanRequest(request: RequestRecord): RequestRecord {
  const { planned, stop, cancelReason } = request
  return {
    ...request,
    id: plainRunText(request.id),
    stage: plainRunText(request.stage),
    role: plainRunText(request.role),
    planned: {
      ...(planned.model !== undefined ? { model: plainRunText(planned.model) } : {}),
      ...(planned.effort !== undefined ? { effort: plainRunText(planned.effort) } : {}),
    },
    ...(stop ? { stop: cleanStopRecord(stop) } : {}),
    ...(cancelReason !== undefined ? { cancelReason: redactedRunText(cancelReason) } : {}),
  }
}

/** A stop record's agent and transcript path made plain; its kind, served models and efforts, written by a hook, redacted. */
function cleanStopRecord(stop: StopRecord): StopRecord {
  return {
    ...stop,
    kind: redactedRunText(stop.kind),
    models: stop.models.map(redactedRunText),
    efforts: stop.efforts.map(redactedRunText),
    ...(stop.agentId !== undefined ? { agentId: plainRunText(stop.agentId) } : {}),
    ...(stop.transcript !== undefined ? { transcript: plainRunText(stop.transcript) } : {}),
  }
}

function cleanStageMeta(meta: StageMeta): StageMeta {
  const { worktree, branch, base, head, reviewStatus, reason } = meta
  return {
    ...meta,
    ...(worktree !== undefined ? { worktree: plainRunText(worktree) } : {}),
    ...(branch !== undefined ? { branch: plainRunText(branch) } : {}),
    ...(base !== undefined ? { base: plainRunText(base) } : {}),
    ...(head !== undefined ? { head: plainRunText(head) } : {}),
    reviewers: meta.reviewers.map(plainRunText),
    ...(reviewStatus !== undefined ? { reviewStatus: plainRunText(reviewStatus) } : {}),
    ...(reason !== undefined ? { reason: redactedRunText(reason) } : {}),
  }
}

function cleanCheckLog(log: CheckLog): CheckLog {
  return {
    ...log,
    stage: plainRunText(log.stage),
    path: plainRunText(log.path),
    ...(log.name !== undefined ? { name: redactedRunText(log.name) } : {}),
    ...(log.command !== undefined ? { command: redactedRunText(log.command) } : {}),
    ...(log.message !== undefined ? { message: redactedRunText(log.message) } : {}),
  }
}

function cleanCost(cost: Cost): Cost {
  return {
    ...cost,
    ...(cost.retrieved !== undefined ? { retrieved: plainRunText(cost.retrieved) } : {}),
    byStage: Object.fromEntries(Object.entries(cost.byStage).map(([stage, sum]) => [plainRunText(stage), sum])),
  }
}

function cleanPlanCheck(check: PlanCheck): PlanCheck {
  return { ...check, name: redactedRunText(check.name), command: redactedRunText(check.command) }
}

function cleanPlan(plan: PlanDetail): PlanDetail {
  return {
    stages: plan.stages.map(stage => ({
      ...stage,
      id: plainRunText(stage.id),
      title: redactedRunText(stage.title),
      ...(stage.brief !== undefined ? { brief: redactedRunText(stage.brief) } : {}),
      acceptance: stage.acceptance.map(redactedRunText),
      files: stage.files.map(plainRunText),
      checks: stage.checks.map(cleanPlanCheck),
    })),
    ...(plan.integration ? {
      integration: {
        ...(plan.integration.brief !== undefined ? { brief: redactedRunText(plan.integration.brief) } : {}),
        checks: plan.integration.checks.map(cleanPlanCheck),
        ...(plan.integration.files !== undefined ? { files: plan.integration.files.map(plainRunText) } : {}),
      },
    } : {}),
  }
}

/**
 * The drawing as the surface's elements: one Text per run of equally styled text and a row Box where a line mixes,
 * its lines first, then its document's rows in a column Box keyed `document`.
 */
export function drawDeck(elements: ElementTable, drawing: DeckDrawing): RenderElement {
  const { Box } = elements
  const rows = drawing.lines.map((row, index) => drawLine(elements, row, `line-${index}`))
  if (drawing.document !== undefined) {
    const documentElements = drawing.document.map((row, index) => drawLine(elements, row, `document-${index}`))
    rows.push(<Box key="document" flexDirection="column">{documentElements}</Box>)
  }
  return <Box flexDirection="column">{rows}</Box>
}

/** One row of the line model as elements: a Text when it holds one style of text, else a row Box of Texts and Buttons. */
export function drawLine(elements: ElementTable, row: Line, key: string): RenderElement {
  const { Box, Text } = elements
  const spans = mergedSpans(row)
  const [only] = spans
  if (spans.length === 1 && only?.kind === 'text') return drawText(elements, only, key)
  if (spans.length === 0) return <Text key={key}> </Text>
  return <Box key={key} flexDirection="row">{spans.map((span, index) => span.kind === 'text' ? drawText(elements, span, `${key}-${index}`) : drawButton(elements, span))}</Box>
}

/** The nodes drawLine draws `row` as: one Text and its string, or a row Box with each Text, its string and each Button. */
function drawnNodeCount(row: Line): number {
  const spans = mergedSpans(row)
  const [only] = spans
  if (spans.length === 0 || (spans.length === 1 && only?.kind === 'text')) return TEXT_NODES
  return spans.reduce((nodes, span) => nodes + (span.kind === 'text' ? TEXT_NODES : 1), 1)
}

function drawText(elements: ElementTable, span: TextSpan, key: string): RenderElement {
  const { Text } = elements
  return (
    <Text key={key} wrap="truncate-end" {...(span.color ? { color: span.color } : {})} {...(span.backgroundColor ? { backgroundColor: span.backgroundColor } : {})} {...(span.isDim ? { dimColor: true } : {})} {...(span.isBold ? { bold: true } : {})}>
      {span.text}
    </Text>
  )
}

function drawButton(elements: ElementTable, span: Extract<Span, { kind: 'button' }>): RenderElement {
  const { Button } = elements
  const hotkey = span.keyId ? siteKeyEntry(span.keyId).hotkey : undefined
  return (
    <Button
      key={span.id}
      label={span.label}
      plain
      onPress={span.onPress}
      {...(hotkey ? { hotkey } : {})}
      {...(span.isDim ? { dimColor: true } : {})}
      {...(span.isDismiss ? { role: 'dismiss' as const } : {})}
    />
  )
}

/** Neighbouring text spans of one style joined, so a line draws with as few elements as its styles need. */
function mergedSpans(row: Line): Span[] {
  const merged: Span[] = []
  for (const span of row) {
    const previous = merged.at(-1)
    if (span.kind === 'text' && previous?.kind === 'text' && isSameStyle(previous, span)) merged[merged.length - 1] = { ...previous, text: previous.text + span.text }
    else merged.push(span)
  }
  return merged
}

function isSameStyle(first: TextSpan, second: TextSpan): boolean {
  return first.color === second.color && first.backgroundColor === second.backgroundColor && Boolean(first.isDim) === Boolean(second.isDim) && Boolean(first.isBold) === Boolean(second.isBold)
}
