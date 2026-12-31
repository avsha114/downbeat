// The text helpers every mod shares and that import nothing: how many columns a string takes, the terminal escape
// sequences and the sanitizers that make run data safe to draw on one row or to keep with its lines, cutting by columns
// or between words, and the names Downbeat gives a run directory and the files of its requests folder. Pure.

/** East Asian Wide and Fullwidth code points, as sorted inclusive ranges: the ones a terminal draws two columns wide. */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e],
  [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x16fe4],
  [0x17000, 0x18aff], [0x1b000, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a], [0x1f200, 0x1f202], [0x1f210, 0x1f23b], [0x1f240, 0x1f248], [0x1f250, 0x1f251],
  [0x1f260, 0x1f265], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb], [0x1f90c, 0x1f9ff],
  [0x1fa70, 0x1faff], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
]

/** The first wide code point: every code point below it, the UTF-16 code units of ASCII and Latin text among them, is narrow. */
const FIRST_WIDE = WIDE_RANGES[0]?.[0] ?? 0
/** The first code point that takes two UTF-16 code units. */
const FIRST_ASTRAL = 0x10000
/** A range that holds no code point. */
const NO_RANGE: readonly [number, number] = [0, -1]

function isWideCodePoint(codePoint: number): boolean {
  if (codePoint < FIRST_WIDE) return false
  let low = 0
  let high = WIDE_RANGES.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    const range = WIDE_RANGES[middle] ?? NO_RANGE
    if (codePoint < range[0]) high = middle - 1
    else if (codePoint > range[1]) low = middle + 1
    else return true
  }
  return false
}

function characterWidth(character: string): number {
  return isWideCodePoint(character.codePointAt(0) ?? 0) ? 2 : 1
}

/**
 * Columns a string takes: two for each East Asian Wide or Fullwidth character, one for every other. Read by code
 * unit, a surrogate pair as its one code point, so a character below FIRST_WIDE costs one comparison.
 */
export function displayWidth(text: string): number {
  let width = 0
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (unit < FIRST_WIDE) {
      width += 1
      continue
    }
    const codePoint = text.codePointAt(index) ?? unit
    if (codePoint >= FIRST_ASTRAL) index += 1
    width += isWideCodePoint(codePoint) ? 2 : 1
  }
  return width
}

/**
 * A global pattern of a terminal's escape sequences: control sequences (ESC `[` and 0x9B), two-character escapes, and
 * string sequences (ESC `]`, `P`, `X`, `^`, `_` and 0x9D), each string sequence ending at its terminator or, left
 * unterminated, before the first of `stringSequenceStops` it reaches: plain characters, such as a tab and line breaks.
 */
export function terminalEscapeSequences(stringSequenceStops: string): RegExp {
  return new RegExp([
    String.raw`\u001b\[[0-?]*[ -/]*[@-~]`,
    String.raw`\u001b\][^\u0007\u001b${stringSequenceStops}]*(?:\u0007|\u001b\\)?`,
    String.raw`\u001b[PX^_][^\u001b${stringSequenceStops}]*(?:\u001b\\)?`,
    String.raw`\u001b[ -/]*[0-~]`,
    String.raw`\u009b[0-?]*[ -/]*[@-~]`,
    String.raw`\u009d[^\u0007\u009c${stringSequenceStops}]*(?:\u0007|\u009c)?`,
  ].join('|'), 'g')
}

/** The escape sequences safeText drops: a string sequence left unterminated runs on across tabs and line breaks. */
const ESCAPE_SEQUENCES = terminalEscapeSequences('')
const LINE_BREAK_RUNS = /[\t\n\r\v\f\u0085\u2028\u2029]+/g
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g
const INVISIBLE_CHARACTERS = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g

/**
 * Run data made safe to draw on one row: each run of tabs and line breaks becomes one space; terminal escape
 * sequences, the other C0 and C1 controls, bidi controls and zero-width characters go; everything else stays.
 */
export function safeText(text: string): string {
  return text.replace(ESCAPE_SEQUENCES, '').replace(LINE_BREAK_RUNS, ' ').replace(CONTROL_CHARACTERS, '').replace(INVISIBLE_CHARACTERS, '')
}

const KEPT_BREAKS = /(\r\n?|[\t\n])/

/**
 * Run data made safe to keep with its lines: safeText's rules, except that tabs and line breaks stay, CR LF and CR
 * becoming LF.
 */
export function safeLines(text: string): string {
  return text.split(KEPT_BREAKS).map((part, index) => index % 2 === 0 ? safeText(part) : keptBreak(part)).join('')
}

const keptBreak = (separator: string): string => separator === '\t' ? '\t' : '\n'

/** Tabs, line breaks and spaces: the blanks a text is cut between. Every other blank belongs to the word it is in. */
const WORD_BREAK = /[\t\n\v\f\r \u0085\u2028\u2029]/

function lastWordBreakIn(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) if (WORD_BREAK.test(text.charAt(index))) return index
  return -1
}

/**
 * `text` without its leading and trailing blanks, cut to at most `most` characters with an ellipsis. The cut falls
 * between words: a word it would split is left out whole, a first word that alone runs past the cut too, which leaves
 * the ellipsis alone, so a reader that redacts the text when it draws it never draws part of a secret too short to
 * redact. Line breaks, indentation and every other blank stay as written, since the redaction reads a value by them.
 */
export function cutBetweenWords(text: string, most: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= most) return trimmed
  const kept = trimmed.slice(0, most - 1)
  const isCutAtWordBreak = WORD_BREAK.test(trimmed.charAt(most - 1))
  return `${(isCutAtWordBreak ? kept : beforeLastWordBreak(kept)).trimEnd()}…`
}

/** `text` up to its last word break, which leaves out the word after it, or nothing when it holds no word break. */
function beforeLastWordBreak(text: string): string {
  const lastBreak = lastWordBreakIn(text)
  return lastBreak < 0 ? '' : text.slice(0, lastBreak)
}

/** `text` cut to at most `width` columns, ending in an ellipsis when it was cut. */
export function clip(text: string, width: number): string {
  if (width <= 0) return ''
  if (displayWidth(text) <= width) return text
  return `${leadingColumns(text, width - 1)}…`
}

/** `text` cut to at most `width` columns by dropping its middle, so both ends stay readable. */
export function clipMiddle(text: string, width: number): string {
  if (displayWidth(text) <= width) return text
  if (width < 5) return clip(text, width)
  const tailWidth = Math.floor((width - 1) / 2)
  const head = leadingColumns(text, width - 1 - tailWidth)
  return `${head}…${trailingColumns(text, tailWidth)}`
}

function leadingColumns(text: string, width: number): string {
  let kept = ''
  let used = 0
  for (const character of text) {
    const next = characterWidth(character)
    if (used + next > width) break
    kept += character
    used += next
  }
  return kept
}

function trailingColumns(text: string, width: number): string {
  const characters = [...text]
  let kept = ''
  let used = 0
  for (let index = characters.length - 1; index >= 0; index--) {
    const character = characters[index] ?? ''
    const next = characterWidth(character)
    if (used + next > width) break
    kept = character + kept
    used += next
  }
  return kept
}

/** A Downbeat run id as its run directory is named: the plan name, a hyphen and 12 hex digits. */
export const RUN_ID = /^[a-z][a-z0-9-]{0,80}-[0-9a-f]{12}$/

/** Whether `value` is a Downbeat run id: RUN_ID. */
export function isRunId(value: string): boolean {
  return RUN_ID.test(value)
}

/**
 * The name of a file in a run's requests folder: a request's own `<32 hex>.json`, its id the first group, or one of its
 * markers, `<32 hex>.json.<marker>`, the marker the second group.
 */
export const REQUEST_FILE = /^([0-9a-f]{32})\.json(?:\.(.+))?$/
