// The generators of the redaction fuzz, shared by redact.test.ts and smoke/redact-fuzz.mjs: seeded numbers, lines of
// credential keys, separators, values and gaps, each with the markers its values start with, and random texts of keys,
// separators, quotes, escapes, blanks, marks, token shapes, flags, inline HTML elements, list item markers and
// character references, a secret marked by RANDOM_TEXT_SECRET_MARKER from time to time among them.
import { REDACTED } from '../../deck/redact.ts'
import { decodeEntities } from '../../progress/report-file.ts'
import { BRAILLE_PATTERN_BLANK, IDEOGRAPHIC_SPACE, NO_BREAK_SPACE, OGHAM_SPACE_MARK } from './crafted.ts'

const R = REDACTED

/** A generator of numbers in [0, 1) that gives the same numbers for the same seed. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const GENERATED_KEY_OPENINGS = ['', '', '{', '(', '$', '"', '\'', '`', '\\"', '“', '‘', '«', '‹', '|', ';', ',', '<b>', '<STRONG>', '<em><code>']
/** The credential key names the generators write: lowercase, uppercase and mixed case, joined by `_` or `-`. */
export const GENERATED_KEY_NAMES: readonly string[] = ['password', 'token', 'pwd', 'api_key', 'DB_PASSWORD', 'abcPwD12', 'my-token']
/** Each credential key spelling the generators write: every key name bare and in guillemets. */
export const GENERATED_KEY_SPELLINGS: readonly string[] = GENERATED_KEY_NAMES.flatMap(name => [name, `«${name}»`, `‹${name}›`])
const GENERATED_SEPARATORS = [':', ': ', '=', '==', ' = ', ':=', '%3D', '\t:\t', `:${NO_BREAK_SPACE}`, `=${BRAILLE_PATTERN_BLANK}`]
const GENERATED_FLAGS = ['-u ', '--user ', '--user=', '--token ', '--password=']
/** The quote or the inline elements closing a key that each quoting or element opening opens. */
const GENERATED_KEY_CLOSINGS: Readonly<Record<string, string>> = {
  '"': '"', '\'': '\'', '`': '`', '\\"': '\\"', '“': '”', '‘': '’', '«': '»', '‹': '›', '<b>': '</b>', '<STRONG>': '</STRONG>', '<em><code>': '</code></em>',
}
/** The openings of inline elements, which may close on a key's separator instead of on the key. */
const GENERATED_ELEMENT_OPENINGS: ReadonlySet<string> = new Set(['<b>', '<STRONG>', '<em><code>'])
/** Separators inline elements may close on, a blank between them and the value. */
const GENERATED_SEPARATORS_BEFORE_A_CLOSING = [':', '=', '==', ':=', '%3D']
const GENERATED_BLANKS_AFTER_A_CLOSING = [' ', '\t', NO_BREAK_SPACE]
/** What ends a key's line when its value stands below it: a separator, or none after a definition list's term. */
const GENERATED_SEPARATORS_ENDING_A_LINE = [':', '=', ': ', '']
/** The members of a line of syntax alone the generators write, or none: HTML tags alone and alerts' markers. */
const GENERATED_SYNTAX_MEMBERS_OR_NONE = ['', '', '', '<details>', '</summary>', '<br/>', '<br />', '<details open>', '<br /><hr />', '[!NOTE]', '[!TIP]', '[!warning]']
/** Every spelling of a block quote prefix the generators write: none, then one to three `>`, glued, set apart by blanks, or both. */
const GENERATED_BLOCK_QUOTE_PREFIXES = ['', '>', '> ', '>  ', '>>', '> >', '>> ', '> > ', '>  >', '>>>', '> > >', '> >>', '>> >']
/** What may lead a value on the line below its key: nothing, a list item's letter, roman numeral or number, or a block marker. */
const GENERATED_VALUE_LINE_MARKERS = ['', '', 'a) ', 'B. ', 'iv. ', 'XIV) ', '1. ', '* ', '> ']
const GENERATED_BARE_PIECES = [
  'a', 'пароль', '!@#', '$$', '==', '%3D', ',', ';', '&', ':', ')', '}', 'pwd=', 'token:', R, NO_BREAK_SPACE, '\\"', '"', '\'', '“', '!', '#', '|', '\u{b4}', '»',
  '&lowbar;', '&quot;', '&nbsp;', '&raquo;', '&lt;/b&gt;',
]
const GENERATED_QUOTES = ['"', '\'', '`', '\\"', '\\\\"']
const GENERATED_QUOTED_PIECES = ['a', 'b c', 'пароль', '!@#', ' ', '\t', ',', 'token: x', 'pwd=', '\\"', '\\\'', R, NO_BREAK_SPACE, '=', ':', ')', '&lowbar;', '&nbsp;']
/** A value's pieces but those reading as a key, which on the line below a key make that line a key line of its own. */
const piecesNamingNoKey = (pieces: readonly string[]): string[] => pieces.filter(piece => !/[:=]$|: /.test(piece))
const GENERATED_BARE_PIECES_BELOW = piecesNamingNoKey(GENERATED_BARE_PIECES)
const GENERATED_QUOTED_PIECES_BELOW = piecesNamingNoKey(GENERATED_QUOTED_PIECES)
const GENERATED_GAPS = ['', ' ', '\t', ',', ', ', ';', '&', NO_BREAK_SPACE, BRAILLE_PATTERN_BLANK, ')', '}{', '|', '\u{b4}', '&comma; ', '&nbsp;', '&semi;']
/** Gaps after a value on the line below its key: a key glued to that value would make its line a key line of its own. */
const GENERATED_GAPS_AFTER_A_VALUE_BELOW = GENERATED_GAPS.filter(gap => gap !== '')
const GENERATED_ENDINGS = ['', '', ' next', ',x', ' token: y', '}']
/** Lines leaving their value to the line below, so the generated line starts with that value, and lines leaving nothing. */
const GENERATED_LINES_BEFORE = [
  '', '', 'x\n\n', 'password:\n', 'E   password:\nE   ', 'Authorization: Bearer\n', 'Bearer\n', 'token: |\n', '+  password: |\n+    ', 'password: "\n',
  'secret: !!str\n  ', '   password:\n-    old\n?    ^\n+    ', 'password: \\\n  ', 'password: "abc\n  ', 'password: |\\n  ', 'password:\n  |\n    ',
  'password:\nx Authorization: Bearer\n  ', 'password:\nx Authorization: Custom\n  ', '   password:\n+    new\n-    ', 'password: |\n  x\\n',
  'x "password: |\\n  y"\n  ', 'password\n: ', 'password:\na) ', 'password:\n<details>\n\n', 'password:\n> [!NOTE]\n> ', 'password:\n><details>\n> ',
  'password:\n>><br/>\n>> ', 'password:\n>1. ',
]
/**
 * The line before that leaves the generated line inside a block scalar written within an escaped line: a key ending
 * that line leaves the line below nothing, a known residual, so no key there ends its line.
 */
const LINE_BEFORE_INSIDE_AN_ESCAPED_BLOCK = 'password: |\\n  '

/** The seed redact.test.ts generates its lines from. */
export const SUITE_GENERATED_LINE_SEED = 20_261_020

export type GeneratedLine = { text: string; markers: string[] }

type Pick = (choices: readonly string[]) => string

/**
 * A line of one to three credential keys or flags, each value starting with a marker no other part holds, followed by
 * pieces that end words, quotes, escapes, drawn blanks, spacing diacritics, marks, character references and words that
 * read as keys, at times below a line that leaves its value to it. A key may stand in quotes or inline elements, and may
 * end its line, its value on the line below, behind a list item's marker there, after a line of syntax alone behind any
 * block quote prefix, or after a definition list's `:`. A marker counts only where its key is a key: a bare name or flag
 * right after a word character, `.` or `-`, as written or once a run file's character references are decoded, is part
 * of that word.
 */
export function generatedLine(random: () => number): GeneratedLine {
  const pick: Pick = choices => choices[Math.floor(random() * choices.length)] ?? ''
  const pieces = (choices: readonly string[], most: number): string => Array.from({ length: Math.floor(random() * (most + 1)) }, () => pick(choices)).join('')
  const lineBefore = pick(GENERATED_LINES_BEFORE)
  let text = `${lineBefore}${pick(['', 'x ', 'curl ', 'E   '])}`
  const markers: string[] = []
  const keyCount = 1 + Math.floor(random() * 3)
  for (let keyIndex = 0; keyIndex < keyCount; keyIndex += 1) {
    const marker = `Zq${keyIndex}w`
    const isFlag = random() < 0.15
    const isValueBelow = !isFlag && lineBefore !== LINE_BEFORE_INSIDE_AN_ESCAPED_BLOCK && random() < 0.15
    const head = isFlag ? pick(GENERATED_FLAGS) : isValueBelow ? keyAboveItsValue(pick) : keyBeforeItsValue(random, pick)
    const secret = isFlag && head.includes('-u') ? `bob:${marker}` : marker
    const quote = pick(GENERATED_QUOTES)
    const quotedPieces = isValueBelow ? GENERATED_QUOTED_PIECES_BELOW : GENERATED_QUOTED_PIECES
    const barePieces = isValueBelow ? GENERATED_BARE_PIECES_BELOW : GENERATED_BARE_PIECES
    const value = random() < 0.35 ? `${quote}${secret}${pieces(quotedPieces, 2)}${quote}` : `${secret}${pieces(barePieces, 3)}`
    if (isKeyAfter(text, head)) markers.push(marker)
    const gap = keyIndex < keyCount - 1 ? pick(isValueBelow ? GENERATED_GAPS_AFTER_A_VALUE_BELOW : GENERATED_GAPS) : ''
    text += `${head}${value}${gap}`
  }
  return { text: `${text}${pick(GENERATED_ENDINGS)}`, markers }
}

/** Whether `head` starts a key after `text`, as written and as a run file decodes it: not glued to a word before it. */
const isKeyAfter = (text: string, head: string): boolean => !/^[\w.-]/.test(head) || ![text, decodeEntities(text)].some(written => /[\w.-]$/.test(written))

/** A key and its separator before its value: in any opening quote or inline elements, which may close after the separator. */
function keyBeforeItsValue(random: () => number, pick: Pick): string {
  const opening = pick(GENERATED_KEY_OPENINGS)
  const name = pick(GENERATED_KEY_NAMES)
  const closing = GENERATED_KEY_CLOSINGS[opening] ?? ''
  if (GENERATED_ELEMENT_OPENINGS.has(opening) && random() < 0.5) {
    return `${opening}${name}${pick(GENERATED_SEPARATORS_BEFORE_A_CLOSING)}${closing}${pick(GENERATED_BLANKS_AFTER_A_CLOSING)}`
  }
  return `${opening}${name}${closing}${pick(GENERATED_SEPARATORS)}`
}

/**
 * A key ending its line, then what leads its value on the line below: any line of syntax alone and a list item's or a
 * block marker, or, for a key with no separator, a definition list's `:`.
 */
function keyAboveItsValue(pick: Pick): string {
  const opening = pick(GENERATED_KEY_OPENINGS)
  const key = `${opening}${pick(GENERATED_KEY_NAMES)}${GENERATED_KEY_CLOSINGS[opening] ?? ''}`
  const separator = pick(GENERATED_SEPARATORS_ENDING_A_LINE)
  if (separator === '') return `${key}\n${pick(['', '  '])}: `
  return `${key}${separator}\n${linesBetween(pick)}${pick(GENERATED_VALUE_LINE_MARKERS)}`
}

/**
 * What may stand between a key ending its line and its value: nothing, or a line of syntax alone behind any block quote
 * prefix, then at times a blank line, and the prefix again before the value, set apart from it by a blank or glued to it.
 */
function linesBetween(pick: Pick): string {
  const member = pick(GENERATED_SYNTAX_MEMBERS_OR_NONE)
  if (member === '') return ''
  const prefix = pick(GENERATED_BLOCK_QUOTE_PREFIXES)
  const valueLeads = prefix === '' ? [''] : [`${prefix.trimEnd()} `, prefix.trimEnd()]
  return `${prefix}${member}\n${pick(['', '\n'])}${pick(valueLeads)}`
}

/**
 * Pieces of a random text, none holding a secret: keys, separators, quotes and guillemets, escapes, blanks and spacing
 * diacritics, marks, token shapes, schemes, headers, flags, list elements, line breaks and the indentation after them,
 * escaped line breaks, diff markers, table delimiters, YAML tags and block scalar headers, inline and block HTML tags,
 * an alert's marker, list item letters and character references.
 */
const RANDOM_TEXT_PIECES = [
  'password', 'token', 'pwd', 'api_key', 'DB_PASSWORD', 'my-token', 'Authorization', 'Proxy-Authorization', 'authorization',
  ':', ': ', '=', '==', ' = ', ':=', '=>', '%3D', '%3A', '\t:\t',
  '"', '\'', '`', '\\"', '\\\\"', '\\', '“', '”', '‘', '’', '‹', '›',
  ' ', ' ', '\t', '\n', NO_BREAK_SPACE, IDEOGRAPHIC_SPACE, BRAILLE_PATTERN_BLANK, OGHAM_SPACE_MARK, '\u{b4}', '\u{a8}',
  R, '«', '»',
  'sk-ant-abc123', 'ghp_abcdefghij12', 'eyJhbGciOi.eyJzdWIi.sig', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-123456', 'https://', '@host', 'bob:',
  '-u ', '--user ', '--user=', '--token ', '--password=', '--api-key ', '-p ', 'Bearer ', 'Basic ', 'ApiKey ',
  '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----',
  '|', '!', '&', '#', 'x', 'abc', ',', ';', '(', ')', '{', '}', '-', '/', '.',
  '\\n', '? ^', '+', '!!str', '>-',
  '--no-token ', '-U ', '-x ', '--verbose ', '--token', '[', ']', '\', \'', '", "', '\n      ', '│', '┃',
  '<b>', '</b>', '<details>', '<br />', '[!NOTE]', '>[!NOTE]', 'a) ', 'iv. ', '&laquo;', '&raquo;', '&lowbar;', '&colon;', '&nbsp;', '&lt;b&gt;',
]
/** What every secret of RANDOM_TEXT_SECRETS holds, and no piece of RANDOM_TEXT_PIECES does. */
export const RANDOM_TEXT_SECRET_MARKER = 'Zq'
/**
 * Pieces holding a secret: a key's value, quoted or not, a flag's, a user's password, a header's credential or a token,
 * a key in guillemets among them, a credential a soft blank or a spacing diacritic joins to the characters before it,
 * a flag's value in the table cell or list element after the flag's, a key's value in a box-drawn table, and keys
 * inline elements wrap.
 */
const RANDOM_TEXT_SECRETS = [
  'password=Zq1w', 'token: Zq1w', 'DB_PASSWORD="Zq 1w"', 'api_key: \'Zq1w\'', '"password": "Zq1w"', '--token Zq1w', '--password=Zq1w',
  '-u bob:Zq1w', '--user=bob:Zq1w', 'Authorization: Bearer Zq1wabc', 'Authorization: Zq1wAbcdef12345', 'Bearer Zq1wabc',
  'sk-ant-Zq1wabc', 'ghp_Zq1wabcdefgh', 'https://bob:Zq1w@host', 'xoxb-Zq1wabc', 'eyJZq1wab.eyJabcd.sig',
  '«password»: Zq1w', '‹token›=Zq1w', 'password: ab\u{b4}Zq1w', `Bearer abc${NO_BREAK_SPACE}Zq1w`, `Authorization: abcdef123456${NO_BREAK_SPACE}Zq1w`,
  '-U bob:Zq1w', '| --token | Zq1w |', '│ password: │ Zq1w │', '[\'--token\', \'Zq1w\']',
  '<b>password:</b> Zq1w', '<em>token</em>=Zq1w', '<STRONG>api_key</STRONG>: Zq1w',
]

/** A text of up to 24 random pieces, a secret from time to time among them, each secret set apart by a blank on either side. */
export function randomText(random: () => number): string {
  const pick = (choices: readonly string[]): string => choices[Math.floor(random() * choices.length)] ?? ''
  const pieceCount = 1 + Math.floor(random() * 24)
  return Array.from({ length: pieceCount }, () => random() < 0.15 ? ` ${pick(RANDOM_TEXT_SECRETS)} ` : pick(RANDOM_TEXT_PIECES)).join('')
}
