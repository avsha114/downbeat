// The deck in a kit test: mounting its pane and the detail pane at a size, the band above the prompt and the prompt hint at given props
// over what the engine draws beneath them, the transcript's tool rows, results and messages over the engine's own
// drawing of them, the rows a terminal draws for a drawn tree and their widths, and the checks every drawing must
// pass: no row wider than the body, only whitelisted glyphs in the deck's own chrome, no control, bidi or zero-width
// character anywhere, no URL a terminal would open, no Button newer than the 2.1.292 floor, and hotkeys from the
// site's key table alone; the rows of the run file a drawing shows, which the deck wraps as its own rows and every
// check holds, and lines that put a URL scheme where a long word wraps; and a drawing's nodes as the engine counts them
// against its bound.
// Not a test file, so `claude plugin test` loads it only through the tests that import it.
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderElement, RenderPropsOf, RenderSurface, RenderViewport } from 'claude-code'
import { BAND_KEYS, DECK_KEYS, DETAIL_KEYS, isActiveKey, type DeckKeyEntry } from '../../deck/keys.ts'
import { displayWidth, isChromeCharacter, type PanePlacement } from '../../deck/layout.ts'
import { isDrawn, type Drawn } from './world.ts'

export const DECK_PANE = 'downbeat-deck'
export const DETAIL_PANE = 'downbeat-detail'

export type DeckSize = { bodyColumns: number; bodyRows: number; placement: PanePlacement; isFocused?: boolean }

/** The detail pane as a surface draws it at `size`. */
export function mountDetail($: Engine, size: DeckSize, surface: RenderSurface = 'terminal') {
  return $.ui.mount({ plugin: 'downbeat', surface, component: 'Pane', requestId: DETAIL_PANE, props: { ...deckProps(size), title: 'Downbeat › stage' } })
}

/** The sizes the deck is drawn at in the layout matrix, by the layout each one picks. */
export const DECK_SIZES = {
  'dock 57': { bodyColumns: 57, bodyRows: 34, placement: 'dock' },
  'dock 71': { bodyColumns: 71, bodyRows: 34, placement: 'dock' },
  'wide 110': { bodyColumns: 110, bodyRows: 24, placement: 'dock' },
  'wide 126': { bodyColumns: 126, bodyRows: 24, placement: 'dock' },
  'inline 126x13 (mini)': { bodyColumns: 126, bodyRows: 13, placement: 'inline' },
  'inline 126x30': { bodyColumns: 126, bodyRows: 30, placement: 'inline' },
  'too narrow 38': { bodyColumns: 38, bodyRows: 34, placement: 'dock' },
} as const satisfies Record<string, DeckSize>

/**
 * The Pane props a surface hands the hooks at `size`. A placement the declarations of the Claude Code under test do
 * not name goes as it is, as a surface of a release that names it hands it.
 */
export function deckProps(size: DeckSize): RenderPropsOf['Pane'] {
  return {
    title: 'Downbeat',
    isFocused: size.isFocused ?? false,
    bodyColumns: size.bodyColumns,
    placement: size.placement as RenderPropsOf['Pane']['placement'],
    scroll: { offset: 0, bodyRows: size.bodyRows },
    view: {},
  }
}

/** The deck pane as a surface draws it at `size`. */
export function mountDeck($: Engine, size: DeckSize, surface: RenderSurface = 'terminal') {
  return $.ui.mount({ plugin: 'downbeat', surface, component: 'Pane', requestId: DECK_PANE, props: deckProps(size) })
}

/** The band's body columns at 130x40 (the engine keeps five of each column for its `[-]`), by what it sits beside. */
export const BAND_COLUMNS = {
  'fullscreen 130, no pane': 125,
  'beside a 57-column dock': 67,
  'beside a 71-column dock': 83,
  'the least the row draws at': 41,
} as const satisfies Record<string, number>

export type BandSize = {
  bodyColumns: number
  hasSurvey?: boolean
  isCollapsed?: boolean
  isWorking?: boolean
  maxRows?: number
}

export function bandProps(size: BandSize): RenderPropsOf['AbovePrompt'] {
  const maxRows = size.maxRows ?? 15
  return {
    hasSurvey: size.hasSurvey ?? false,
    isCollapsed: size.isCollapsed ?? false,
    isWorking: size.isWorking ?? false,
    maxRows,
    bodyColumns: size.bodyColumns,
    scroll: { offset: 0, bodyRows: maxRows - 1 },
    view: {},
  }
}

/** The band above the prompt as a surface draws it at `size`. */
export function mountBand($: Engine, size: BandSize, surface: 'terminal' | 'desktop' = 'terminal') {
  return $.ui.mount({ plugin: 'downbeat', surface, component: 'AbovePrompt', props: bandProps(size) })
}

export type HintState = { isDraft?: boolean; isWorking?: boolean; hint?: string; tail?: string }

export const ENGINE_HINT = '? for shortcuts'

export function hintProps(state: HintState = {}): RenderPropsOf['PromptHint'] {
  return { isDraft: state.isDraft ?? false, isWorking: state.isWorking ?? false, hint: state.hint ?? ENGINE_HINT, ...(state.tail === undefined ? {} : { tail: state.tail }) }
}

/** The prompt hint as a surface draws it in `state`. */
export function mountHint($: Engine, state: HintState = {}, surface: 'terminal' | 'desktop' = 'terminal') {
  return $.ui.mount({ plugin: 'downbeat', surface, component: 'PromptHint', props: hintProps(state) })
}

/** What the engine's own band draws when no hook beneath draws one: nothing, no row at all. */
export const ENGINE_BAND: RenderElement = { type: 'Box', props: { flexDirection: 'column' }, children: [] }

/**
 * Answers the band and the prompt hint beneath the plugin, as the engine and any plugin loaded after it do: the band
 * with `band` (the engine's empty one unless given), the hint with its line and its tail. Returns the hint props that
 * reached beneath, in order.
 */
export function engineBeneath(on: On, band: RenderElement = ENGINE_BAND): Array<RenderPropsOf['PromptHint']> {
  const hints: Array<RenderPropsOf['PromptHint']> = []
  on('ui.render', { component: 'AbovePrompt' }, () => band)
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    hints.push(e.props)
    return { type: 'Text', props: {}, children: [e.props.tail === undefined ? e.props.hint : `${e.props.hint} · ${e.props.tail}`] }
  })
  return hints
}

/** A 130x40 terminal on its main screen, where the classic renderer draws each downbeat.ts call on its own. */
export const CLASSIC_VIEWPORT: RenderViewport = { columns: 130, rows: 40, isFullscreen: false }
export const FULLSCREEN_VIEWPORT: RenderViewport = { columns: 130, rows: 40, isFullscreen: true }

/** The transcript rows a fold may redraw. */
export type TranscriptComponent = 'ToolUse' | 'ToolResult' | 'UserMessage'

/** What the engine draws for a transcript row: one Text naming its component and every prop it received. */
export function engineRow(component: TranscriptComponent, props: unknown): RenderElement {
  return { type: 'Text', props: {}, children: [`${component} ${JSON.stringify(props)}`] }
}

/** The plugin `claude plugin test` names a test file's own hooks after: they answer beneath downbeat. */
const BENEATH_PLUGIN = 'test'

/**
 * Asserts `drawn` is exactly `tree` as the hooks beneath drew it. From Claude Code 2.1.299 `claude plugin test` stamps
 * each mod's Box or Text root with `part: { plugin }` naming the mod that drew it; releases before 2.1.299 stamp
 * nothing. So the stamp is expected exactly when `drawn` carries one, and it must then name the hooks beneath:
 * a row downbeat redrew in the same shape carries downbeat's name and fails.
 */
export function expectBeneath(drawn: unknown, tree: RenderElement, message?: string): void {
  const isStamped = isDrawn(drawn) && 'part' in drawn
  expect(drawn, message).toEqual(isStamped ? { ...tree, part: { plugin: BENEATH_PLUGIN } } : tree)
}

/** Answers the transcript rows beneath the plugin as the engine does, with engineRow. */
export function engineRowsBeneath(on: On): void {
  on('ui.render', { component: 'ToolUse' }, ($, e) => engineRow('ToolUse', e.props))
  on('ui.render', { component: 'ToolResult' }, ($, e) => engineRow('ToolResult', e.props))
  on('ui.render', { component: 'UserMessage' }, ($, e) => engineRow('UserMessage', e.props))
}

/** How a tool call ended, or that it still runs; unsaid, it resolved without an error. */
export type ToolCallState = { isRunning?: boolean; isErrored?: boolean; isInterrupted?: boolean; output?: unknown }

export function toolUseProps(toolUseId: string, tool: string, input: unknown, state: ToolCallState = {}): RenderPropsOf['ToolUse'] {
  return {
    tool_use_id: toolUseId, tool, input, isRunning: state.isRunning ?? false, isErrored: state.isErrored ?? false, isInterrupted: state.isInterrupted ?? false,
    ...(state.output === undefined ? {} : { output: state.output }),
  }
}

export function toolResultProps(toolUseId: string, tool: string, output: unknown, isErrored = false): RenderPropsOf['ToolResult'] {
  return { tool_use_id: toolUseId, tool, output, isErrored }
}

/** Where a transcript row is drawn: the terminal unless said, and what the surface measured, absent when unsaid. */
export type RowSite = { surface?: RenderSurface; viewport?: RenderViewport }

/** A transcript row as a surface draws it: a tool call's row, its result block, or a user-role message. */
export function mountRow<C extends TranscriptComponent>($: Engine, component: C, props: RenderPropsOf[C], requestId: string, site: RowSite) {
  return $.ui.mount({ plugin: 'downbeat', surface: site.surface ?? 'terminal', component, props, requestId, ...(site.viewport ? { viewport: site.viewport } : {}) })
}

/** A drawn tree without the handle each drawing gives a Button's press, so two drawings that show the same compare equal. */
export const shownTree = (drawn: unknown): unknown => JSON.parse(JSON.stringify(drawn, (key, value: unknown) => key === 'press' ? undefined : value))

const childrenOf = (node: Drawn): unknown[] => node.children ?? []
const stringsOf = (node: Drawn): string => childrenOf(node).map(child => typeof child === 'string' ? child : isDrawn(child) ? stringsOf(child) : '').join('')

function isRow(node: Drawn): boolean {
  return node.type === 'Box' && node.props?.flexDirection === 'row'
}

function gapOf(node: Drawn): number {
  return Number(node.props?.columnGap ?? node.props?.gap ?? 0)
}

/** A Button as the terminal draws it: `k: label` plain with a hotkey, the label alone plain without, else `[ label ]`. */
export function buttonText(node: Drawn): string {
  const label = String(node.props?.label ?? '')
  if (node.props?.plain !== true) return `[ ${label} ]`
  return typeof node.props?.hotkey === 'string' ? `${node.props.hotkey}: ${label}` : label
}

/** The rows a terminal draws for a tree whose rows are a Text, a Button or a row Box of them, stacked by column Boxes. */
export function drawnRows(node: unknown): string[] {
  if (typeof node === 'string') return [node]
  if (!isDrawn(node)) return []
  if (node.type === 'Text') return [stringsOf(node)]
  if (node.type === 'Button') return [buttonText(node)]
  if (isRow(node)) return [childrenOf(node).map(child => drawnRows(child).join('')).join(' '.repeat(gapOf(node)))]
  const margin = Array.from({ length: Number(node.props?.marginTop ?? 0) }, () => '')
  return [...margin, ...childrenOf(node).flatMap(drawnRows)]
}

/**
 * Columns a node takes: a Text its string's width, a Button its label plus its drawn marks, a row Box its children and
 * gaps, a column Box its widest child.
 */
export function measuredWidth(node: unknown): number {
  if (typeof node === 'string') return displayWidth(node)
  if (!isDrawn(node)) return 0
  if (node.type === 'Text') return displayWidth(stringsOf(node))
  if (node.type === 'Button') return displayWidth(buttonText(node))
  const widths = childrenOf(node).map(measuredWidth)
  if (isRow(node)) return widths.reduce((total, width) => total + width, 0) + gapOf(node) * Math.max(0, widths.length - 1)
  return Math.max(0, ...widths)
}

/** A row as the terminal draws it: its text and its columns. */
export type MeasuredRow = { text: string; width: number }

/** Each row a column Box stacks, with the width it measures. */
export function measuredRows(node: unknown): MeasuredRow[] {
  if (isDrawn(node) && node.type === 'Box' && !isRow(node)) return childrenOf(node).flatMap(measuredRows)
  return drawnRows(node).map(text => ({ text, width: measuredWidth(node) }))
}

/**
 * How panelRows finds and cuts a panel: `isExactTitle` matches only a top border whose title is `title` whole, not one
 * it merely starts; `isBordered` keeps the top and bottom borders in the rows returned.
 */
export type PanelRowsOptions = { isExactTitle?: boolean; isBordered?: boolean }

/** The rows inside the first panel whose top border starts `╭ <title>`, its borders left out; none when it is not drawn. */
export function panelRows(rows: readonly string[], title: string, options: PanelRowsOptions = {}): string[] {
  const head = `╭ ${title}${options.isExactTitle ? ' ' : ''}`
  const top = rows.findIndex(row => row.startsWith(head))
  const bottom = rows.findIndex((row, index) => index > top && row.startsWith('╰'))
  if (top < 0 || bottom < 0) return []
  return options.isBordered ? rows.slice(top, bottom + 1) : rows.slice(top + 1, bottom)
}

/** The titles of the panels drawn, top to bottom, as their top borders read them. */
export function panelTitles(rows: readonly string[]): string[] {
  return rows.flatMap(row => /^╭ (.*?) ─+.*╮$/.exec(row)?.[1] ?? [])
}

export function widthProblems(node: unknown, bodyColumns: number): string[] {
  return measuredRows(node).flatMap((row, index) => row.width > bodyColumns ? [`row ${index} is ${row.width} columns, wider than ${bodyColumns}: ${row.text}`] : [])
}

const HIDDEN_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u

export function codePointName(character: string): string {
  return `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`
}

/** Every control, bidi or zero-width character in a drawn row or Button label. */
export function hiddenCharacterProblems(node: unknown): string[] {
  return measuredRows(node).flatMap((row, index) => [...row.text].flatMap(character =>
    HIDDEN_CHARACTER.test(character) ? [`row ${index} holds ${codePointName(character)}: ${JSON.stringify(row.text)}`] : []))
}

/** Every character outside printable ASCII and the chrome whitelist that no run data holds. */
export function glyphProblems(node: unknown, dataCharacters: ReadonlySet<string>): string[] {
  return measuredRows(node).flatMap((row, index) => [...new Set(row.text)].flatMap(character => isChromeCharacter(character) || dataCharacters.has(character) ? [] : [`row ${index} draws ${character} (${codePointName(character)}), neither chrome nor run data: ${row.text}`]))
}

const BOX_DRAWING = /^[─-╿]/u

/**
 * Panel borders hold chrome alone: a row that starts with a box-drawing glyph other than `│` is a panel's top or
 * bottom border, every character of it chrome; a row that starts with `│` is a panel row, its two border glyphs chrome.
 */
export function borderProblems(node: unknown): string[] {
  return measuredRows(node).flatMap(({ text: row }, index) => {
    if (!BOX_DRAWING.test(row)) return []
    const border = row.startsWith('│') ? [row[0] ?? '', [...row].at(-1) ?? ''] : [...row]
    return [...new Set(border)].flatMap(character => isChromeCharacter(character) ? [] : [`panel border row ${index} draws ${character} (${codePointName(character)}), not a whitelisted glyph: ${row}`])
  })
}

/** What a terminal would still open: a scheme with its slashes, a scheme opened without them, or a www host. */
const WORKING_URL = /[a-z][a-z0-9+.-]*:\/\/|(?<![a-z0-9+.-])(?:https?|file|javascript|vbscript|data|mailto):(?![\s[])|www\.[a-z0-9]/gi

/** Every drawn row that holds a URL that still works. */
export function workingUrlProblems(node: unknown): string[] {
  return measuredRows(node).flatMap((row, index) => {
    const url = row.text.match(WORKING_URL)?.[0]
    return url === undefined ? [] : [`row ${index} holds a working URL at ${JSON.stringify(url)}: ${row.text}`]
  })
}

/** Schemes a terminal or a browser opens, with or without slashes after the colon. */
const URL_SCHEMES = ['mailto:', 'http:', 'https:', 'file:', 'javascript:', 'vbscript:', 'data:', 'magnet:', 'tel:', 'ssh:']
/** What a word may hold right before a scheme that opens nothing there: a letter, a dot, a hyphen, a plus or a digit. */
const BEFORE_A_SCHEME = ['x', '.', '-', '+', '7']
/** The columns the mark of a row a line wraps onto takes before its text. */
const CONTINUATION_COLUMNS = 2
export const WRAPPED_URL_PROBLEM = 'a wrapped row starts a working URL'

/**
 * Lines of one word each, longer than a row of `width` columns, that hold a URL scheme where the word wraps: each
 * scheme first on the row the word wraps onto, after each character a word may hold before it, then first on the row
 * after that one, and `ftp:` there after the `s` of `sftp:`. Every one of them draws inert as a whole line.
 */
export function schemesWhereWordsWrap(width: number): string[] {
  const secondRowEnd = 2 * width - CONTINUATION_COLUMNS
  return [
    ...URL_SCHEMES.flatMap(scheme => [
      ...BEFORE_A_SCHEME.map(before => `${'x'.repeat(width - before.length)}${before}${scheme}evil@evil.example`),
      `${'x'.repeat(secondRowEnd)}${scheme}evil@evil.example`,
    ]),
    `${'x'.repeat(width - 1)}sftp:evil@evil.example`,
  ]
}

export function buttonsOf(node: unknown): Drawn[] {
  return nodesOfType(node, 'Button')
}

/** Every element of `type` in a drawn tree, in tree order. */
export function nodesOfType(node: unknown, type: string): Drawn[] {
  if (!isDrawn(node)) return []
  return [...(node.type === type ? [node] : []), ...childrenOf(node).flatMap(child => nodesOfType(child, type))]
}

/**
 * The rows a drawing's document draws (report.md or questions.md below the deck's or the detail pane's own rows), top
 * to bottom: the rows of its column Box keyed `document`; none when it draws no document.
 */
export function drawnDocument(node: unknown): string[] {
  if (!isDrawn(node)) return []
  if (node.type === 'Box' && node.props?.key === 'document') return drawnRows(node)
  return childrenOf(node).flatMap(drawnDocument)
}

/** The engine refuses to draw a pane tree of more nodes than this. */
export const PANE_MOST_NODES = 20_000

/** The nodes of a drawn tree as the engine counts them against PANE_MOST_NODES: each element and each string it holds. */
export function nodeCount(node: unknown): number {
  if (!isDrawn(node)) return 1
  return childrenOf(node).reduce<number>((count, child) => count + nodeCount(child), 1)
}

/** Buttons that carry children, which Claude Code draws only from 2.1.295: the module's floor is 2.1.292. */
export function floorProblems(node: unknown): string[] {
  return buttonsOf(node).flatMap(button => childrenOf(button).length > 0 ? [`Button ${String(button.props?.key)} carries children, which need Claude Code 2.1.295`] : [])
}

/** Drawn hotkeys that are not the key table's active entry for their Button, or that two Buttons share. */
export function hotkeyProblems(node: unknown, table: readonly DeckKeyEntry[] = DECK_KEYS): string[] {
  const problems: string[] = []
  const seen = new Map<string, string>()
  for (const button of buttonsOf(node)) {
    const hotkey = button.props?.hotkey
    if (typeof hotkey !== 'string') continue
    const key = String(button.props?.key)
    const entry = table.find(candidate => candidate.id === key)
    if (!entry || !isActiveKey(entry) || entry.hotkey !== hotkey) problems.push(`Button ${key} draws hotkey ${hotkey}, which the key table does not give it`)
    const other = seen.get(hotkey)
    if (other !== undefined) problems.push(`hotkey ${hotkey} is drawn on both ${other} and ${key}`)
    seen.set(hotkey, key)
  }
  return problems
}

/** Hotkeys the table gives more than one entry, digits outside the keys that show a tab, and hotkeys a site refuses. */
export function keyTableProblems(table: readonly DeckKeyEntry[] = DECK_KEYS): string[] {
  const problems: string[] = []
  const owners = new Map<string, string[]>()
  for (const entry of table) owners.set(entry.hotkey, [...(owners.get(entry.hotkey) ?? []), entry.id])
  for (const [hotkey, ids] of owners) if (ids.length > 1) problems.push(`hotkey ${hotkey} is in the table ${ids.length} times: ${ids.join(', ')}`)
  for (const entry of table) {
    if (!/^[0-9a-z]$/.test(entry.hotkey)) problems.push(`hotkey ${entry.hotkey} of ${entry.id} is not one digit or one lowercase letter`)
    const isTabKey = entry.scope === 'tab' || entry.detailTab !== undefined
    if (/^[0-9]$/.test(entry.hotkey) && !isTabKey) problems.push(`digit ${entry.hotkey} of ${entry.id} is used outside the tabs`)
  }
  const ids = new Set<string>()
  for (const entry of table) {
    if (ids.has(entry.id)) problems.push(`id ${entry.id} is in the table twice`)
    ids.add(entry.id)
  }
  return problems
}

/** Every check a drawing of the deck must pass at `bodyColumns`, the run data the test loaded allowed as data. */
export function drawingProblems(node: unknown, bodyColumns: number, dataCharacters: ReadonlySet<string>): string[] {
  return [
    ...widthProblems(node, bodyColumns),
    ...hiddenCharacterProblems(node),
    ...workingUrlProblems(node),
    ...glyphProblems(node, dataCharacters),
    ...borderProblems(node),
    ...floorProblems(node),
    ...hotkeyProblems(node),
  ]
}

/** Every check a drawing of the detail pane must pass at `bodyColumns`, its hotkeys from the detail pane's own table. */
export function detailDrawingProblems(node: unknown, bodyColumns: number, dataCharacters: ReadonlySet<string>): string[] {
  return [
    ...widthProblems(node, bodyColumns),
    ...hiddenCharacterProblems(node),
    ...workingUrlProblems(node),
    ...glyphProblems(node, dataCharacters),
    ...borderProblems(node),
    ...floorProblems(node),
    ...hotkeyProblems(node, DETAIL_KEYS),
  ]
}

/** Every check a drawing of the band must pass at `bodyColumns`, its hotkeys from the band's own table. */
export function bandProblems(node: unknown, bodyColumns: number, dataCharacters: ReadonlySet<string>): string[] {
  return [
    ...widthProblems(node, bodyColumns),
    ...hiddenCharacterProblems(node),
    ...workingUrlProblems(node),
    ...glyphProblems(node, dataCharacters),
    ...floorProblems(node),
    ...hotkeyProblems(node, BAND_KEYS),
  ]
}

/** The characters beyond printable ASCII in the texts a test loads as run data. */
export function dataCharactersOf(texts: Iterable<string>): Set<string> {
  const characters = new Set<string>()
  for (const value of texts) for (const character of value) if (!isChromeCharacter(character)) characters.add(character)
  return characters
}
