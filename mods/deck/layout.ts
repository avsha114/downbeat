// How the deck lays itself out: the layout a pane's size calls for, the line model every part of the deck draws
// (text spans and Buttons, one terminal row each), and the text helpers behind it: the width function, the sanitizer
// for run data and clipping by columns of ../lib/text.ts, padding by columns, panels drawn with box glyphs, and the
// glyphs the deck's own chrome may use. Pure: no element table and no `$`.
import type { ThemeKey, UiPressArgument } from 'claude-code'
import { siteKeyEntry, type BandKeyId, type DeckKeyId, type DetailKeyId, type KeyId } from './keys.ts'
import { clip, displayWidth } from '../lib/text.ts'

export { clip, clipMiddle, displayWidth, safeText } from '../lib/text.ts'

export type DeckLayout = 'too-narrow' | 'mini' | 'dock' | 'wide'

/**
 * Where a surface seats a pane, as Claude Code names it: docked beside the transcript, inline above the prompt, as a
 * widget, the small form of a minimized pane, or full, over the surface's whole window.
 */
export type PanePlacement = 'dock' | 'inline' | 'widget' | 'full'

export type PaneSize = { bodyColumns: number; bodyRows: number; placement: PanePlacement }

/** Below this many body columns the deck draws the two-row fallback. */
const TOO_NARROW_BELOW = 40
/** An inline pane shorter than this draws the mini. */
export const MINI_BELOW_ROWS = 20
export const MINI_MOST_ROWS = 8
const WIDE_FROM_COLUMNS = 110
const WIDE_FROM_ROWS = 20
/** From this many body columns a dock spaces its header with two blanks and draws its wider table columns. */
export const ROOMY_FROM_COLUMNS = 64

/**
 * The layout a pane's size calls for. A widget draws the mini at any height, as an inline pane does below
 * MINI_BELOW_ROWS; a pane seated full lays out as a dock of its size does.
 */
export function pickLayout(size: PaneSize): DeckLayout {
  if (size.bodyColumns < TOO_NARROW_BELOW) return 'too-narrow'
  if (size.placement === 'widget') return 'mini'
  if (size.placement === 'inline' && size.bodyRows < MINI_BELOW_ROWS) return 'mini'
  if (size.bodyColumns >= WIDE_FROM_COLUMNS && size.bodyRows >= WIDE_FROM_ROWS) return 'wide'
  return 'dock'
}

/** Whether a pane is drawn to be read at a glance: a widget, which a press may not reach, draws no control. */
export function isGlance(size: PaneSize): boolean {
  return size.placement === 'widget'
}

/** The pane that shows what a mini leaves out: a taller one, or the expanded one of a widget, a mini at any height. */
export function fullerPane(size: PaneSize): string {
  return isGlance(size) ? 'the expanded pane' : 'a taller pane'
}

/** What the person does with a pane too narrow to draw: widens it, or expands a widget. */
export function widening(size: PaneSize): string {
  return isGlance(size) ? 'Expand' : 'Widen'
}

/**
 * Every glyph beyond printable ASCII that the deck itself draws: its chrome and the quotes of the «redacted» mark.
 * Claude Code draws each of them one column wide; add only glyphs it draws narrow.
 */
export const CHROME_GLYPHS: ReadonlySet<string> = new Set([...'✓✗▸▶◦○◐◌◉◆▪▫⋯·…─│╭╮╰╯┬┴↓↑←→↳▰▮░▀▄∙‹«»'])

const PRINTABLE_ASCII = /^[\x20-\x7e]$/

export function isChromeCharacter(character: string): boolean {
  return PRINTABLE_ASCII.test(character) || CHROME_GLYPHS.has(character)
}

const SPACE = ' '
/** The columns the space between two words takes. */
export const SPACE_COLUMNS = displayWidth(SPACE)

/** A stretch of a text, a word or a row: where it starts and ends in the text, and the columns it takes. */
export type TextRange = { start: number; end: number; columns: number }

/** `text`'s words, broken at each space, each measured once. */
export function spacedWords(text: string): TextRange[] {
  const words: TextRange[] = []
  let start = 0
  for (const word of text.split(SPACE)) {
    words.push({ start, end: start + word.length, columns: displayWidth(word) })
    start += word.length + SPACE.length
  }
  return words
}

/** `text` broken at spaces into at most `maxRows` rows of `width` columns, the last clipped when the text runs on. */
export function wrapText(text: string, width: number, maxRows: number): string[] {
  const rows: string[] = []
  let current: TextRange = { start: 0, end: 0, columns: 0 }
  for (const word of spacedWords(text)) {
    const joinedColumns = current.columns + SPACE_COLUMNS + word.columns
    if (current.end === current.start) {
      current = word
    } else if (joinedColumns > width) {
      rows.push(text.slice(current.start, current.end))
      current = word
    } else {
      current = { start: current.start, end: word.end, columns: joinedColumns }
    }
  }
  rows.push(text.slice(current.start, current.end))
  if (rows.length <= maxRows) return rows.map(row => clip(row, width))
  const kept = rows.slice(0, maxRows)
  const last = `${kept.pop() ?? ''} ${rows.slice(maxRows).join(' ')}`
  return [...kept.map(row => clip(row, width)), clip(last, width)]
}

/** `text` clipped to `width` columns and padded with spaces to exactly `width`. */
export function pad(text: string, width: number): string {
  const clipped = clip(text, width)
  return clipped + ' '.repeat(Math.max(0, width - displayWidth(clipped)))
}

/** `text` clipped to `width` columns and right-aligned in exactly `width`. */
export function padStart(text: string, width: number): string {
  const clipped = clip(text, width)
  return ' '.repeat(Math.max(0, width - displayWidth(clipped))) + clipped
}

/** A table cell `width` columns wide that always ends in a space, so neighbouring cells never touch. */
export function cell(text: string, width: number): string {
  if (width <= 1) return ' '.repeat(Math.max(0, width))
  return `${pad(text, width - 1)} `
}

/** A raw colour, `#` and six hex digits. Only the banner draws one: its pixels keep their colours on every theme. */
export type HexColor = `#${string}`

export type TextStyle = { color?: ThemeKey | HexColor; backgroundColor?: HexColor; isDim?: boolean; isBold?: boolean }

export type TextSpan = TextStyle & { kind: 'text'; text: string }

/**
 * A plain Button: one from a key table, the deck's, the detail pane's or the band's, carries that entry's hotkey and
 * draws `k: label`; one without a key draws its label alone.
 */
export type ButtonSpan = {
  kind: 'button'
  id: string
  label: string
  keyId?: KeyId
  isDim?: boolean
  isDismiss?: boolean
  onPress: (press: UiPressArgument) => void
}

export type Span = TextSpan | ButtonSpan

/** One terminal row of the deck. */
export type Line = readonly Span[]

export const text = (value: string, style: TextStyle = {}): TextSpan => ({ kind: 'text', text: value, ...style })

export const line = (value: string, style: TextStyle = {}): Line => [text(value, style)]

/** The line with each Button drawn as its label alone, which nothing presses. */
export function unpressable(spans: Line): Line {
  return spans.map(span => span.kind === 'button' ? text(span.label, span.isDim ? { isDim: true } : {}) : span)
}

/** What a plain Button adds to its label: the hotkey, a colon and a space. */
const HOTKEY_MARK_COLUMNS = 3

function spanWidth(span: Span): number {
  if (span.kind === 'text') return displayWidth(span.text)
  return displayWidth(span.label) + (span.keyId ? HOTKEY_MARK_COLUMNS : 0)
}

/** Columns a line takes, each Button's hotkey mark included. */
export function lineWidth(spans: Line): number {
  return spans.reduce((width, span) => width + spanWidth(span), 0)
}

/** The line cut to `width` columns: the text span that crosses the edge is clipped, and what follows it dropped. */
export function fitLine(spans: Line, width: number): Line {
  const kept: Span[] = []
  let used = 0
  for (const span of spans) {
    const spanColumns = spanWidth(span)
    if (used + spanColumns <= width) {
      kept.push(span)
      used += spanColumns
      continue
    }
    if (span.kind === 'text' && width - used > 0) kept.push({ ...span, text: clip(span.text, width - used) })
    break
  }
  return kept
}

/** The line cut or padded to exactly `width` columns. */
function padLine(spans: Line, width: number): Line {
  const fitted = fitLine(spans, width)
  const missing = width - lineWidth(fitted)
  return missing > 0 ? [...fitted, text(' '.repeat(missing))] : fitted
}

const PANEL_BORDER: TextStyle = { isDim: true }

/** `╭ TITLE ───── trailing ─╮`, exactly `width` columns; the trailing note goes first when the row is short. */
function panelTop(title: string, width: number, trailing = ''): string {
  const inner = width - 2
  const head = ` ${title} `
  const tail = trailing ? ` ${trailing} ─` : ''
  if (displayWidth(head) + displayWidth(tail) + 1 <= inner) {
    return `╭${head}${'─'.repeat(inner - displayWidth(head) - displayWidth(tail))}${tail}╮`
  }
  const shortHead = ` ${clip(title, Math.max(1, inner - 3))} `
  return `╭${shortHead}${'─'.repeat(Math.max(0, inner - displayWidth(shortHead)))}╮`
}

function panelBottom(width: number): string {
  return `╰${'─'.repeat(Math.max(0, width - 2))}╯`
}

/** One content line inside a panel `width` columns wide: `│ ` + the line padded to fit + ` │`. */
function panelRow(content: Line, width: number): Line {
  return [text('│ ', PANEL_BORDER), ...padLine(content, width - 4), text(' │', PANEL_BORDER)]
}

/** A panel's lines: its top border with the title, each content line, and its bottom border. */
export function panel(title: string, width: number, rows: readonly Line[], trailing = ''): Line[] {
  return [line(panelTop(title, width, trailing), PANEL_BORDER), ...rows.map(row => panelRow(row, width)), line(panelBottom(width), PANEL_BORDER)]
}

/** Lines laid side by side: each row of `left` padded to `leftWidth`, a gap, then the same row of `right`. */
export function sideBySide(left: readonly Line[], right: readonly Line[], leftWidth: number, gap: number): Line[] {
  const rows = Math.max(left.length, right.length)
  return Array.from({ length: rows }, (_, index) => [...padLine(left[index] ?? [], leftWidth), text(' '.repeat(gap)), ...(right[index] ?? [])])
}

/**
 * Items packed into rows at most `width` columns wide, `gap` columns apart, in order; an item wider than a row gets
 * a row of its own. At most `maxRows` rows: what does not fit is left out.
 */
export function packLines(items: readonly Line[], width: number, gap: number, maxRows = Infinity): Line[] {
  const rows: Span[][] = []
  let current: Span[] = []
  let used = 0
  for (const item of items) {
    const itemWidth = lineWidth(item)
    if (current.length > 0 && used + gap + itemWidth > width) {
      rows.push(current)
      current = []
      used = 0
    }
    if (rows.length >= maxRows) break
    if (current.length > 0) {
      current.push(text(' '.repeat(gap)))
      used += gap
    }
    current.push(...item)
    used += itemWidth
  }
  if (current.length > 0 && rows.length < maxRows) rows.push(current)
  return rows
}

/** A Button from the key table: its hotkey and label come from the entry; `label` overrides the label only. */
export function keyButton(id: DeckKeyId, onPress: (press: UiPressArgument) => void, options: { label?: string; isDim?: boolean } = {}): ButtonSpan {
  const entry = siteKeyEntry(id)
  return {
    kind: 'button',
    id,
    keyId: id,
    label: options.label ?? entry.label,
    ...(options.isDim ? { isDim: true } : {}),
    ...(entry.id === 'close' ? { isDismiss: true } : {}),
    onPress,
  }
}

/** A Button from the detail pane's key table: its hotkey and label come from the entry; `label` overrides the label only. */
export function detailKeyButton(id: DetailKeyId, onPress: (press: UiPressArgument) => void, options: { label?: string; isDim?: boolean } = {}): ButtonSpan {
  const entry = siteKeyEntry(id)
  return { kind: 'button', id, keyId: id, label: options.label ?? entry.label, ...(options.isDim ? { isDim: true } : {}), onPress }
}

/** A Button with no hotkey that draws `label` alone, as the first cell of a table row, so the row's text stays as drawn. */
export function rowButton(id: string, label: string, onPress: (press: UiPressArgument) => void): ButtonSpan {
  return { kind: 'button', id, label, onPress }
}

/** A Button from the band's key table, its hotkey and label from the entry. */
export function bandButton(id: BandKeyId, onPress: (press: UiPressArgument) => void): ButtonSpan {
  const entry = siteKeyEntry(id)
  return { kind: 'button', id, keyId: id, label: entry.label, onPress }
}

/**
 * A block of a tab body: `count` items, of which `lines(shown)` draws the first `shown` with whatever surrounds them
 * (a panel border, a `↓N more` row). The fitter hides items from the block with the highest `priority` number first,
 * never going below `minShown`; a block whose `lines(0)` is empty disappears.
 */
export type Section = { priority: number; count: number; minShown: number; lines: (shown: number) => Line[] }

/** A block that is drawn whole or not at all fitted: rows the fitter never hides. */
export function fixedSection(lines: readonly Line[]): Section {
  return { priority: 0, count: lines.length, minShown: lines.length, lines: () => [...lines] }
}

/** The sections' lines within `rows` rows, hiding items as each section allows; drawn whole when they cannot fit. */
export function fitSections(sections: readonly Section[], rows: number): Line[] {
  const shown = sections.map(section => section.count)
  const height = () => sections.reduce((total, section, index) => total + section.lines(shown[index] ?? 0).length, 0)
  while (height() > rows) {
    const index = shrinkableSection(sections, shown)
    if (index < 0) break
    shown[index] = (shown[index] ?? 0) - 1
  }
  return sections.flatMap((section, index) => section.lines(shown[index] ?? 0))
}

function shrinkableSection(sections: readonly Section[], shown: readonly number[]): number {
  let chosen = -1
  sections.forEach((section, index) => {
    if ((shown[index] ?? 0) <= section.minShown) return
    if (chosen < 0 || section.priority >= (sections[chosen]?.priority ?? 0)) chosen = index
  })
  return chosen
}

/** `↓N more`, the row that says how many items a block left out. */
export function moreLine(hidden: number, what = 'more'): Line {
  return line(`↓${hidden} ${what}`, { isDim: true })
}
