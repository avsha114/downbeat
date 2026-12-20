// Reads a run's report.md for the deck: the run's estimated cost from its total
// cost line, the worker-usage estimate summed per stage, and the text itself for
// the Report tab. Every plugin copy that saves the journal re-renders report.md,
// so its layout drifts by version: a layout this does not know gives no cost,
// never an error. report.ts writes table cells and lists through literal(),
// which escapes characters as numeric entities (`&#95;` for `_`).
import type { DownbeatProgressCost as Cost } from './types.ts'

/** The most of report.md the Report tab keeps. */
export const REPORT_CHARS = 60_000

export type ReportReading = { report: { text: string; bytes: number; isTruncated: boolean }; cost?: Cost }

export function readReport(text: string, bytes: number): ReportReading {
  const cost = costOf(text)
  const isTruncated = text.length > REPORT_CHARS
  return {
    report: { text: isTruncated ? text.slice(0, REPORT_CHARS) : text, bytes, isTruncated },
    ...(cost ? { cost } : {}),
  }
}

/**
 * The named character references decoded besides numeric ones, derived from Python's html.entities.html5: every name
 * written with its `;` whose expansion is one character deck/redact.ts reads specially, that is ASCII punctuation, a
 * guillemet, a typographic quote, or a blank or soft blank (a tab, a blank a terminal draws as a space, or a spacing
 * diacritic NFKC writes as a space carrying a combining mark). Names are case-sensitive, as in HTML5.
 */
export const NAMED_CHARACTER_REFERENCES: ReadonlyMap<string, string> = new Map(Object.entries({
  excl: '!', QUOT: '"', quot: '"', num: '#', dollar: '$', percnt: '%', AMP: '&', amp: '&', apos: "'", lpar: '(',
  rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';', LT: '<',
  lt: '<', equals: '=', GT: '>', gt: '>', quest: '?', commat: '@', lbrack: '[', lsqb: '[', bsol: '\\', rbrack: ']',
  rsqb: ']', Hat: '^', UnderBar: '_', lowbar: '_', DiacriticalGrave: '`', grave: '`', lbrace: '{', lcub: '{',
  VerticalLine: '|', verbar: '|', vert: '|', rbrace: '}', rcub: '}',
  laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›',
  OpenCurlyQuote: '‘', lsquo: '‘', CloseCurlyQuote: '’', rsquo: '’', rsquor: '’', OpenCurlyDoubleQuote: '“',
  ldquo: '“', CloseCurlyDoubleQuote: '”', rdquo: '”', rdquor: '”',
  Tab: '\t', NonBreakingSpace: '\u{a0}', nbsp: '\u{a0}', Dot: '\u{a8}', DoubleDot: '\u{a8}', die: '\u{a8}',
  uml: '\u{a8}', macr: '\u{af}', strns: '\u{af}', DiacriticalAcute: '\u{b4}', acute: '\u{b4}', Cedilla: '\u{b8}',
  cedil: '\u{b8}', Breve: '\u{2d8}', breve: '\u{2d8}', DiacriticalDot: '\u{2d9}', dot: '\u{2d9}', ring: '\u{2da}',
  ogon: '\u{2db}', DiacriticalTilde: '\u{2dc}', tilde: '\u{2dc}', DiacriticalDoubleAcute: '\u{2dd}', dblac: '\u{2dd}',
  ensp: '\u{2002}', emsp: '\u{2003}', emsp13: '\u{2004}', emsp14: '\u{2005}', numsp: '\u{2007}', puncsp: '\u{2008}',
  ThinSpace: '\u{2009}', thinsp: '\u{2009}', VeryThinSpace: '\u{200a}', hairsp: '\u{200a}', OverBar: '\u{203e}',
  oline: '\u{203e}', MediumSpace: '\u{205f}',
}))

/** A character reference ending in `;`: a decimal code point in group 1, a hexadecimal one in group 2, or a name in group 3. */
const CHARACTER_REFERENCE = /&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|([A-Za-z][A-Za-z0-9]{0,31}));/g

/** `text` with its numeric references and NAMED_CHARACTER_REFERENCES decoded in one pass: any other reference stays as written. */
export function decodeEntities(text: string): string {
  return text.replace(CHARACTER_REFERENCE, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED_CHARACTER_REFERENCES.get(name) ?? whole
    const code = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? '', 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

const PRICED = /estimated list-price cost: \$(\d+(?:\.\d+)?) for (\d+) of (\d+) dispatches \(Anthropic list prices retrieved (\d{4}-\d{2}-\d{2})/
const UNAVAILABLE = /estimated list-price cost: unavailable/

/** The total cost line in either form report.ts writes, with the per-stage sums; undefined for any other. */
export function costOf(text: string): Cost | undefined {
  const line = text.split('\n').find(candidate => /^Dispatches: \d+;/.test(candidate))
  if (line === undefined) return undefined
  const decoded = decodeEntities(line)
  const dispatches = Number(/^Dispatches: (\d+);/.exec(decoded)?.[1])
  const byStage = stageCosts(text)
  const priced = PRICED.exec(decoded)
  if (priced) {
    return { estimatedUsd: Number(priced[1]), priced: Number(priced[2]), dispatches: Number(priced[3]), isUnavailable: false, retrieved: priced[4] ?? '', byStage }
  }
  if (UNAVAILABLE.test(decoded)) return { dispatches, isUnavailable: true, byStage }
  return undefined
}

const WORKER_ROW = /^(.+) \/ ([^/]+) \/ (\d+)$/
const USD_CELL = /^\$(\d+(?:\.\d+)?)( \+ unpriced)?$/

/**
 * The `## Worker usage` table's Est. USD cells summed by stage. Rows carry no generation and may repeat, so every row
 * counts; a stage with an `unpriced` cell is partial.
 */
export function stageCosts(text: string): Cost['byStage'] {
  const byStage: Cost['byStage'] = {}
  const lines = text.split('\n')
  const section = lines.indexOf('## Worker usage')
  if (section < 0) return byStage
  const header = lines.findIndex((line, index) => index > section && line.startsWith('| Stage / role / round |'))
  if (header < 0 || lines.slice(section + 1, header).some(line => line.startsWith('## '))) return byStage
  for (const line of lines.slice(header + 1)) {
    if (!line.startsWith('|')) break
    if (/^\|[-:| ]+\|$/.test(line)) continue
    const cells = line.slice(1, line.endsWith('|') ? -1 : undefined).split('|').map(cell => cell.trim())
    const stage = WORKER_ROW.exec(decodeEntities(cells[0] ?? ''))?.[1]
    if (stage === undefined) continue
    const usd = USD_CELL.exec(cells.at(-1) ?? '')
    const sum = byStage[stage] ?? { usd: 0, isPartial: false }
    if (usd) sum.usd += Number(usd[1])
    if (!usd || usd[2] !== undefined) sum.isPartial = true
    byStage[stage] = sum
  }
  for (const sum of Object.values(byStage)) sum.usd = Math.round(sum.usd * 10_000) / 10_000
  return byStage
}
