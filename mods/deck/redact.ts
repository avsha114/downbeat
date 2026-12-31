// Secret-shaped values in run text a person reads on screen: every free text the deck and the detail pane draw, which
// view.tsx's cleaners redact as they draw it, report.md and questions.md, redacted whole once their character
// references are decoded, and a check log's tail, redacted whole as it is read. Each value is replaced where it stands
// by «redacted» and the text around it stays. The text is first read as a terminal draws it: escape sequences,
// controls, bidi, zero-width and other invisible characters dropped, compatibility forms (fullwidth letters, ligatures)
// folded and every other character that may draw as a blank read as one, a space carrying combining marks, as NFKC
// writes a spacing diacritic such as `´`, among them, so none of them can hide a secret from its shape. Every shape is
// matched within one line; a value a line break sets apart from its scheme or key is found by reading the lines in
// order, each line once, a line break JSON or repr escapes inside a line counting as one there. A credential key ending
// its line with no separator above a line a definition list's `:` starts is that definition's term, and the definition
// its value. That value starts after the block markers leading its line, a definition's `:`, a list item's bullet, `•`
// among them, or its number or letter, a task's box, a block quote's `>` or a run of them, a heading's `#` run or a
// table row's `|`, and a line of block markers alone, a code fence, a line of HTML tags or of an alert's `[!NOTE]`
// alone, a setext underline or a thematic break between it and its key, each read behind any block quote prefix, leaves
// it to the line below. A list item's number or letter, a block quote's `>` glued to the block marker after it, a done
// task's box, a fence's info string, a line of tags or an alert's marker, and any such line a block quote's `>` is
// glued to there may be the value itself, and are redacted too, on every reading of the line, as are block markers a
// soft blank joins to what follows, since a soft blank ends no bare value, an Authorization value then read from them
// too, and what a comment after a block scalar header there holds, as a table row's or a nested block quote's heading
// may write the value. A line passing a value on whose own text ends in a scheme, a header or a key leaves the line
// below both values, and a block scalar's line ending in a key, or passing such a value on as a value's line would,
// leaves the first line outside the block that key's value. A private key's BEGIN or END line whose first dash, read as
// the `-` a diff prints before a removed line, indents it deeper than a block's or a quoted value's key lies inside
// that value, what an END marker there is followed by redacted, and such an END line holding a carried value is a
// removed line of a diff. Each credential value is bounded once, forward from its key, and ends: a bare value at the
// next space or tab; a quoted value at its closing quote, or, when a word character or a quote stands right after that
// quote and no credential key starts there or right after a quote opening one, as `"hunter1"token: x` writes it, at the
// next space or tab after it; a quoted value left open at the blanks before the next key, a user flag with no password
// among them, or, when a mark (`«redacted»`) starts it, as a value redacted up to a blank reads again, at the next
// space or tab; a value in the Markdown or box-drawn table cell after its key's cell at that cell's end, a block scalar
// header's `|` before a comment closing the key's cell too when a `|` after it closes the next; and a value in the list
// element after a quoted credential flag at that element's closing quote. A word ending in `=` at the start of a value,
// as base64 padding ends one, stays in that value even when it holds a credential word, and on the line below its key
// it is that key's value when nothing follows it there. A run of `*` or `_`, or of `~`, that emphasis or strikethrough
// writes around a key, before its separator or between a colon and the blank after it ends neither the key nor its
// value, nor do up to three inline HTML elements closing there, as `<b>Password:</b>` writes one, and a `_` sets a
// token apart as a blank does. A flag is no credential flag's value, a `--no-` flag names no credential, a credential
// flag alone above a line indented deeper, as help text prints it, leaves that line nothing, and a user flag's value
// that is a URL or a path holds no password. A quote with a word character on either side, as `it's` writes an
// apostrophe, neither opens nor closes a value. Every key redacts its own value, a key inside another key's value too,
// a key inside another key's quoted value up to that value's closing quote at most, and none shortens a value bounded
// before it. A key or a flag glued to a word character, `.` or `-` before it is none, inside a value or not:
// `abc-token=x` holds the one key `abc-token`, and `x-u` no user flag. Token shapes and credential keys are read on the
// same text and their redactions joined, so neither hides the other's secret. Text holding no secret comes back exactly
// as given, and a redacted text redacts to itself. What redaction is known to leave drawn, or to redact beyond a
// secret, is named in KNOWN_RESIDUAL_RULES. Pure.
import { terminalEscapeSequences } from '../lib/text.ts'

/** What stands where a secret's value was. */
export const REDACTED = '«redacted»'

/**
 * The known residuals of redaction: what it leaves drawn, or redacts beyond a secret, each by the rule that
 * KNOWN_RESIDUALS of tests/redact.test.ts pins with the texts it draws today.
 */
export const KNOWN_RESIDUAL_RULES: readonly string[] = [
  'a continuation line of a quoted value whose own quotes pair',
  'a key cell with no separator',
  '`-p` before a password',
  'a user flag ending its line',
  'CSV-doubled quotes around a credential',
  'a key inside a quoted value no credential key opens',
  'a `name:version` after `-U`',
  'a token shape inside guillemets',
  'a run of more than three `*` or `_`, of more than two `~`, or of `~` between them, around a key or its separator',
  'more than three inline HTML elements, or another element, closing on a key or its separator',
  'emphasis closing right after `=` before a blank',
  'a masked value glued to its key\'s colon at a line end',
  'prose a soft blank joins after `authorization:`',
  'guillemets reversed or spaced around a key',
  'an Arabic ligature NFKC writes with spaces',
  'a glued quote closing a value on a line below',
  'a mark starting a quote left open',
  'a closing quote glued to an outer quote',
  'a second string literal after a blank',
  'a glued string of another quote kind holding a blank',
  'a quoted user value glued to more text',
  'a credential flag\'s value shaped like a flag',
  'a soft blank after a flag-shaped value',
  'a user value whose user part holds `/`',
  'help text read as a one-row field',
  'a block marker or a fence a row joins after a key or a scheme',
  'a carried value line naming a key of its own',
  'a comment line between a key and its value',
  'a word of other symbols before a value below its key',
  'a block marker or a comment\'s `#` after a key or a scheme on its line',
  'a block marker a soft blank joins to what follows, below a key or a header',
  'a comment after a block scalar header below its key',
  'a quoted value carried onto a BEGIN line',
  'a private key that is a value on one side of a diff',
  'a list item\'s or block quote\'s marker shifting a quoted continuation or block scalar',
  'an END line at the indentation of its block\'s or quoted value\'s key',
  'a key ending a block scalar\'s line inside an escaped line',
  'a box-drawing delimiter inside a `|` cell',
  'argument lists and flag cells beyond a quoted credential flag',
  'a credential flag before a flag a backtick or a quote ends',
  'a scheme glued to its credential by a colon',
  'a secret written with a backslash escape',
  'a key, its separator or a token spelled with named or numeric character references outside a run file, behind an `&` written as a reference, or outside the decoded set',
  'emphasis, strikethrough or code markers inside a token or a key\'s name',
]

/**
 * A family of secrets: a pattern every match of the shape holds a match of, case ignored, the pattern finding each
 * secret, what of a match to redact, at its place in the text matched, and where to search for the next match when not
 * from the character after the start of this one.
 */
type SecretShape = { name: string; word: string; pattern: RegExp; redactions: (match: RegExpExecArray) => Redaction[]; nextSearchStart?: (match: RegExpExecArray) => number }

/** A text of printable ASCII, tabs, line breaks and the quotes of a mark, which a terminal draws as written. */
const TEXT_DRAWN_AS_WRITTEN = /^[\x20-\x7e\t\n\r«»]*$/
/**
 * A terminal's escape sequences, as lib/text.ts's safeText drops them, except that a string sequence left unterminated
 * stops at a tab or a line break, so none hides or joins a value across one.
 */
const ESCAPE_SEQUENCES = terminalEscapeSequences('\t\n\r')
/** Breaks a terminal draws within a line: safeText draws each run of them as one space. */
const BREAKS_WITHIN_A_LINE = /[\v\f\u0085\u2028\u2029]+/g
/** The C0 and C1 controls other than a tab and the line breaks, once the breaks within a line are spaces. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g
/** Format characters a terminal may draw as nothing: bidi and zero-width ones among them. */
const INVISIBLE_CHARACTERS = /[\p{Cf}\u{034f}\u{115f}\u{1160}\u{17b4}\u{17b5}\u{180b}-\u{180f}\u{3164}\u{fe00}-\u{fe0f}\u{ffa0}\u{e0000}-\u{e0fff}]/gu
/**
 * Characters a terminal may draw as an empty cell other than a space, a tab or a line break: white space such as
 * U+00A0 NO-BREAK SPACE, U+1680 OGHAM SPACE MARK and U+3000 IDEOGRAPHIC SPACE; U+2800 BRAILLE PATTERN BLANK; U+FFFC
 * OBJECT REPLACEMENT CHARACTER; and unassigned and private-use code points, which a font fallback may draw blank.
 */
const BLANKS_DRAWN_AS_SPACE = /[^\S\t\n\r ]|[\u{2800}\u{fffc}\p{Cn}\p{Co}]/gu
/**
 * What stands for each of BLANKS_DRAWN_AS_SPACE while a text is read, and a space once it is drawn: a blank before a
 * value, but no end to a bare value, so a password holding one stays whole. NFKC keeps it as it is.
 */
const SOFT_BLANK = '\u1680'
const SOFT_BLANKS = /\u1680/g
/**
 * A space or a SOFT_BLANK carrying combining marks, as NFKC writes a spacing diacritic such as `´`, `¨` or `¸`: a
 * terminal draws it as one glyph, which joins the characters on either side of it, so it is read as a SOFT_BLANK.
 */
const BLANKS_CARRYING_MARKS = /[ \u1680]\p{M}+/gu
/** A blank before a value: a space, a tab or a SOFT_BLANK. */
const BLANK = String.raw`[ \t\u1680]`
const BLANK_RUNS = new RegExp(`${BLANK}+`, 'g')
const LINE_BREAK_RUNS = /[\t\n\r\v\f\u0085\u2028\u2029]+/g
const LINE_BREAKS = /\r\n?|\n/
const BACKTICK = '`'
/** The most backslashes escaping a quote, as JSON nested sixteen deep in JSON escapes it. */
const MOST_QUOTE_ESCAPES = 16
/** A quote as code and logs write one: plain, or escaped by backslashes as JSON nested in JSON escapes it. */
const QUOTE = String.raw`\\{0,${MOST_QUOTE_ESCAPES}}["'${BACKTICK}]`
const OPTIONAL_QUOTE = String.raw`\\{0,${MOST_QUOTE_ESCAPES}}["'${BACKTICK}]?`
/** Where a line ends right after a scheme or separator: blanks, at most one quote closing or opening a string. */
const LINE_END = String.raw`${BLANK}*(?:${QUOTE}${BLANK}*)?$`
/** A backslash ending a line, as a shell or Python line continuation writes it: no value, which the next line holds. */
const LINE_CONTINUATION = String.raw`\\${BLANK}*`
/** Where a line leaves what follows a scheme or separator to the next line: its end, or a line continuation. */
const LINE_END_OR_CONTINUATION = String.raw`${BLANK}*(?:${QUOTE}${BLANK}*)?(?:${LINE_CONTINUATION})?$`
/** A line break JSON or repr escapes inside a line, `\n` or `\r\n`, its backslashes doubled as JSON nested in JSON doubles them. */
const ESCAPED_LINE_BREAK = String.raw`\\{1,${MOST_QUOTE_ESCAPES}}(?:r\\{1,${MOST_QUOTE_ESCAPES}})?n`
const TOKEN68_CHARACTERS = String.raw`[A-Za-z0-9\-._~+/]+`
/** A credential after a scheme word: RFC 6750's b64token, running on through SOFT_BLANKs between its characters. */
const TOKEN68 = String.raw`${TOKEN68_CHARACTERS}(?:\u1680+${TOKEN68_CHARACTERS})*=*`
/**
 * What a quote opening a credential after a scheme word holds, as `Bearer "…"` writes it: up to a space, a tab, a quote
 * or the backslashes escaping one, a run of backslashes escaping none part of it.
 */
const QUOTED_CREDENTIAL = String.raw`(?:[^ \t\n\r"'${BACKTICK}\\]|\\+(?![\\"'${BACKTICK}]))+`
/** The authentication schemes of IANA's registry and common vendor ones, which a header value keeps in view. */
const KNOWN_SCHEMES = 'apikey|api-key|aws4-hmac-sha256|basic|bearer|bot|concealed|digest|dpop|gnap|hawk|hoba|jwt|key|mac|mutual|negotiate|ntlm|oauth|privatetoken|scram-sha-1|scram-sha-256|sso-key|ssws|token|vapid'
const KNOWN_AUTHORIZATION_SCHEME = new RegExp(`^(?:${KNOWN_SCHEMES})$`, 'i')
/** A word that reads as a credential, not a scheme or prose: 12 characters or more holding letters and digits, or a hex or padded base64 run that long. */
const TOKEN_LIKE_WORD = /^(?=\S{12})(?:(?=\S*[A-Za-z])(?=\S*\d)\S+|[\dA-Fa-f]+|[\w+/-]+={1,2})$/
const SCHEME_WORD = String.raw`[A-Za-z][\w-]*`
// A `_` before a token, or after one of fixed length, sets it apart as a blank does: emphasis and snake_case names
// write one there.
const TOKEN_START = '(?<![A-Za-z0-9])'
const TOKEN_END = '(?![A-Za-z0-9])'
const JWT_CHARACTER = '[A-Za-z0-9_-]'
const JWT = String.raw`eyJ${JWT_CHARACTER}{4,}\.${JWT_CHARACTER}{4,}\.${JWT_CHARACTER}*`
// A JWT is searched for once from the start of each run of its characters, the run's characters up to a `_` before its
// `eyJ` kept drawn: searched for after each `_`, a run of `_eyJ` holding no `.` would be read to its end once for each.
const JWT_IN_ITS_RUN = String.raw`(?<!${JWT_CHARACTER})(?=${JWT_CHARACTER}*\.${JWT_CHARACTER}{4,}\.)((?:${JWT_CHARACTER}*?_)??)${JWT}`
// A scheme or a header name starts a word, or follows the run of `_` that emphasis writes before one, as in
// `__Bearer …__`; `use_bearer` and `merge_authorization` name neither.
const SCHEME_OR_HEADER_START = '(?<![A-Za-z0-9])(?<![A-Za-z0-9]_{1,3})'
/**
 * A credential key's name: a word naming a credential, any `[\w.-]` characters before it and at most 64 after it, then
 * no letter, digit, `.` or `-`, as nothing following a name starts with one: a pattern reading a long word then drops
 * each shorter part of it at once, without trying a separator after it.
 */
const CREDENTIAL_NAME = String.raw`[\w.-]*(?:password|passwd|pwd|secret|token|api[_-]?key)[\w.-]{0,64}(?![A-Za-z0-9.-])`
/** Where a credential key's bare name or a flag starts: after any character but a word character, `.` or `-`, as in `{token:`, `(token:` or `$token =`. */
const KEY_BOUNDARY = String.raw`(?<![\w.-])`
/**
 * A credential key: its name after a key boundary, or in paired typographic quotes or guillemets, which set it apart from
 * any word before them.
 */
const CREDENTIAL_KEY = String.raw`(?:“${CREDENTIAL_NAME}”|‘${CREDENTIAL_NAME}’|«${CREDENTIAL_NAME}»|‹${CREDENTIAL_NAME}›|${KEY_BOUNDARY}${CREDENTIAL_NAME})`
const EMPHASIS_RUN = String.raw`(?:[*_]{1,3}~{0,2}|~{1,2}[*_]{0,3})`
/** The inline HTML elements a key or its separator may be wrapped in, as `<b>Password:</b>` writes one. */
const INLINE_ELEMENT_NAMES = 'b|strong|em|i|u|s|del|ins|mark|code|kbd|samp|var|small|span'
/** Up to three inline elements closing, as `</b>` or `</em></b>` write them: every pattern holding it ignores case. */
const CLOSING_INLINE_ELEMENTS = String.raw`(?:<\/(?:${INLINE_ELEMENT_NAMES})>){1,3}`
/** What may close on a key or on its separator: a run of emphasis or strikethrough, or inline elements. */
const KEY_CLOSING = String.raw`(?:${EMPHASIS_RUN}|${CLOSING_INLINE_ELEMENTS})`
/**
 * After a key, any emphasis or inline elements closing on it and its closing quote if quoted, then `:` as YAML, JSON
 * and logs write it, and any emphasis or inline elements closing on it before a blank: the one separator a tag, an
 * anchor or a block scalar may follow.
 */
const COLON_SEPARATOR = String.raw`${KEY_CLOSING}?${OPTIONAL_QUOTE}${BLANK}*:(?!=)(?:${KEY_CLOSING}(?=${BLANK}|$))?`
/**
 * After a key, any emphasis or inline elements closing on it and its closing quote if quoted, then `=`, `:=`, `=>` or
 * a URL-escaped `:` or `=`, and any inline elements closing on it before a blank: what follows is the value as written.
 */
const ASSIGNMENT_SEPARATOR = String.raw`${KEY_CLOSING}?${OPTIONAL_QUOTE}${BLANK}*(?::=|=>|={1,3}|%3[ad])(?:${CLOSING_INLINE_ELEMENTS}(?=${BLANK}|$))?`
/** After a key, any separator code and configs write. */
const SEPARATOR = String.raw`(?:${COLON_SEPARATOR}|${ASSIGNMENT_SEPARATOR})`
/** A command-line flag naming a credential: `--token`, `--db-password`; a `--no-` flag, as `--no-token`, turns one off and names none. */
const CREDENTIAL_FLAG_NAME = String.raw`--(?!no-)[\w.-]*(?:password|passwd|token|secret|api[_-]?key)(?![\w.-])`
/** A credential flag, then the blanks before its value: `--token abc`, `--db-password hunter2`. */
const CREDENTIAL_FLAG = String.raw`${CREDENTIAL_FLAG_NAME}${BLANK}+`
/** The user flag of curl and docker, whose value is `user:password`. */
const USER_FLAG = String.raw`(?:-u${BLANK}+|--user(?:${BLANK}+|=))`
/**
 * A credential flag quoted as an element of a list, as a Python repr or JSON writes an argument list, then `,` with any
 * blanks around it, up to the quote opening the next element, which is its value: `['--token', 'abc']`,
 * `["--password", "x y"]`.
 */
const LISTED_CREDENTIAL_FLAG = String.raw`(?<=(?<flagQuote>["'${BACKTICK}]))${CREDENTIAL_FLAG_NAME}\\{0,${MOST_QUOTE_ESCAPES}}\k<flagQuote>${BLANK}*,${BLANK}*(?=${QUOTE})`
/**
 * A flag, which a credential flag before it never takes for its value: `-` and a letter, or `--`, a letter and the rest
 * of its name, with or without `=` and a value.
 */
const FLAG = String.raw`(?:-[A-Za-z]|--[A-Za-z][\w.-]*(?:=[^\s"'${BACKTICK}\\]*)?)`
/** An Authorization or Proxy-Authorization header's name and separator. */
const AUTHORIZATION_NAME = String.raw`${SCHEME_OR_HEADER_START}(?:proxy-)?authorization${SEPARATOR}`
/** An Authorization or Proxy-Authorization header up to its value, the value's opening quote included. */
const AUTHORIZATION_HEAD = String.raw`${AUTHORIZATION_NAME}${BLANK}*${OPTIONAL_QUOTE}`
/** YAML's node properties before a block scalar header: a tag `!…` or `!!…` and an anchor `&…`, in either order. */
const NODE_PROPERTIES = String.raw`(?:[!&]\S{0,128}${BLANK}+){0,2}`
const PROPERTY_WORDS = /[^ \t\u1680]+/g
/** YAML's `|` or `>` with its chomping and indentation indicators, ending its line or followed by a comment. */
const BLOCK_SCALAR_HEADER = String.raw`[|>](?:[+-][1-9]?|[1-9][+-]?)?${BLANK}*(?:#|$|${ESCAPED_LINE_BREAK})`
const HEADER_VALUE_CHARACTERS = String.raw`(?:(?!${AUTHORIZATION_NAME})[^\s"'${BACKTICK}])+`
/**
 * A word of an Authorization value, running on through SOFT_BLANKs between its characters, which ends before another
 * header's name: that header's value is its own.
 */
const HEADER_VALUE = String.raw`${HEADER_VALUE_CHARACTERS}(?:\u1680+${HEADER_VALUE_CHARACTERS})*`
/** An Authorization value's first word: a known scheme a blank ends, a SOFT_BLANK after it setting the credential apart, or any word. */
const HEADER_FIRST_WORD = String.raw`(?:(?:${KNOWN_SCHEMES})(?=${BLANK})|${HEADER_VALUE})`
/** Between an Authorization value's two words: blanks, then any quote opening the second, as `Bearer "…"` writes it. */
const BLANKS_BEFORE_SECOND_WORD = String.raw`${BLANK}+(?:${QUOTE})?`

/** A match after its fixed prefix, group 1, which stays drawn so the person still sees what kind of secret stood there. */
const afterPrefix = (match: RegExpExecArray): Redaction[] => [{ start: match.index + (match[1] ?? '').length, end: match.index + match[0].length }]

// For a shape whose rest takes in every character of its prefix, a match starting inside another ends where that one
// does and redacts nothing more, and searching each again would cost a run of prefixes time quadratic in its length.
const matchEnd = (match: RegExpExecArray): number => match.index + match[0].length

/** A URL's userinfo, group 2 after the scheme: the password where it holds one, else the whole userinfo, which is then a token. */
function userinfoRedactions(match: RegExpExecArray): Redaction[] {
  const infoStart = match.index + (match[1] ?? '').length
  const info = match[2] ?? ''
  const colon = info.indexOf(':')
  return [{ start: colon < 0 ? infoStart : infoStart + colon + 1, end: infoStart + info.length }]
}

const isTokenLikeJoined = (word: string): boolean => TOKEN_LIKE_WORD.test(word.replace(SOFT_BLANKS, ''))

/**
 * Whether a word reads as a credential, read joined across the SOFT_BLANKs in it or as any part they set apart; a word
 * holding a mark has had its secret redacted already, as in `pwd1=«redacted»`.
 */
const isTokenLike = (word: string): boolean => !word.includes(REDACTED) && (isTokenLikeJoined(word) || word.split(SOFT_BLANKS).some(part => TOKEN_LIKE_WORD.test(part)))

/** An Authorization header's value after its head, group 1: its first word, the blanks and any quote after it and its second word. */
function headerRedactions(match: RegExpExecArray): Redaction[] {
  const [, head = '', first = '', blanks, second = ''] = match
  return headerValueRedactions(match.index + head.length, first, blanks, withoutClosingEscapes(second, match.input, match.index + match[0].length))
}

/**
 * An Authorization value's second word, ending at `end` in `text`, without the backslashes that escape a quote right
 * after it, as `\"…\"` closes: they belong to that closing quote, which stays drawn as written.
 */
function withoutClosingEscapes(word: string, text: string, end: number): string {
  if (!QUOTE_CHARACTERS.has(text[end] ?? '')) return word
  const kept = runStart(word, word.length, 0, isBackslash)
  return kept === 0 ? word : word.slice(0, kept)
}

/**
 * What of an Authorization value starting at `firstStart` is its credential. A value of one word is the credential,
 * unless it holds a mark and so was redacted already. Before a second word a known scheme stays drawn and the word
 * after it is redacted; any other first word may be prose (`Merge authorization: when this run ends`), so each of the
 * two words is redacted only when it reads as a credential.
 */
function headerValueRedactions(firstStart: number, first: string, blanks: string | undefined, second: string): Redaction[] {
  const firstWord = { start: firstStart, end: firstStart + first.length }
  if (blanks === undefined) return first.includes(REDACTED) ? [] : [firstWord]
  const secondStart = firstWord.end + blanks.length
  const secondWord = { start: secondStart, end: secondStart + second.length }
  if (KNOWN_AUTHORIZATION_SCHEME.test(first)) return [secondWord]
  return [...(isTokenLike(first) ? [firstWord] : []), ...(isTokenLike(second) ? [secondWord] : [])]
}

/**
 * Where to search for the next scheme after a match of a scheme and its credential: at the last part of the match that
 * SOFT_BLANKs set apart, or the character after the match's start. A scheme word inside an earlier part takes the rest
 * of the same credential for its own and redacts nothing more, and searching each such part again would cost a line of
 * them time quadratic in its length.
 */
function lastJoinedPartStart(match: RegExpExecArray): number {
  return match.index + Math.max(1, match[0].lastIndexOf(SOFT_BLANK) + 1)
}

/** Each word of a value's node properties redacted: a word that reads as a tag or an anchor may be the credential itself. */
const redactedProperties = (properties: string): string => properties.replace(PROPERTY_WORDS, REDACTED)

/** A block scalar header with the words read as its tag or anchor redacted, its indicator kept. */
function redactedBlockHeader(_: string, head = '', properties = '', indicator = ''): string {
  return `${head}${redactedProperties(properties)}${indicator}`
}

/**
 * Every shape, each read on the same text as the others and the credential keys: where two redact the same characters,
 * or meet, they are drawn as one mark. No character a shape matches is a line break, so each match lies within one
 * line. Every repeat is bounded, or no other unbounded repeat over the same characters stands next to it unless a
 * lookahead has read where their run ends first, and a shape whose rest takes in its prefix searches on from the end
 * of its last match: the hooks module redacts logs of up to 4 MiB, and a crafted line must cost time linear in its
 * length. A known scheme alone at the end of an Authorization line, and a block scalar header after a credential key,
 * are left to redactedLines, which knows what the lines below hold. Credential keys' values are left to
 * credentialRedactionsOf, which reads every key of a line before it bounds each value forward from its key.
 */
const SECRET_SHAPES: readonly SecretShape[] = [
  {
    name: 'authorization',
    word: 'authorization',
    pattern: new RegExp(String.raw`(${AUTHORIZATION_HEAD})(?!(?:${KNOWN_SCHEMES})?${LINE_END_OR_CONTINUATION})(${HEADER_FIRST_WORD})(?:(${BLANKS_BEFORE_SECOND_WORD})(${HEADER_VALUE}))?`, 'gim'),
    redactions: headerRedactions,
  },
  { name: 'bearer', word: 'bearer', pattern: new RegExp(String.raw`${SCHEME_OR_HEADER_START}(bearer${BLANK}+)${TOKEN68}`, 'gi'), redactions: afterPrefix, nextSearchStart: lastJoinedPartStart },
  { name: 'apikey-scheme', word: 'apikey', pattern: new RegExp(String.raw`${SCHEME_OR_HEADER_START}(apikey${BLANK}+)${TOKEN68}`, 'gi'), redactions: afterPrefix, nextSearchStart: lastJoinedPartStart },
  { name: 'quoted-scheme-credential', word: 'bearer|apikey', pattern: new RegExp(String.raw`${SCHEME_OR_HEADER_START}((?:bearer|apikey)${BLANK}+${QUOTE})${QUOTED_CREDENTIAL}`, 'gi'), redactions: afterPrefix },
  { name: 'url-userinfo', word: String.raw`:\/\/`, pattern: new RegExp(String.raw`((?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/)([^\s\/?#"'${BACKTICK}<>]+)@`, 'gi'), redactions: userinfoRedactions },
  { name: 'anthropic-key', word: 'sk-ant-', pattern: new RegExp(String.raw`${TOKEN_START}(sk-ant-)[A-Za-z0-9_-]{3,}`, 'g'), redactions: afterPrefix, nextSearchStart: matchEnd },
  { name: 'stripe-live-key', word: '_live_', pattern: new RegExp(String.raw`${TOKEN_START}((?:sk|rk|tsk)_live_)[A-Za-z0-9]{3,}`, 'g'), redactions: afterPrefix },
  { name: 'google-api-key', word: 'AIza', pattern: new RegExp(String.raw`${TOKEN_START}(AIza)[0-9A-Za-z_-]{12,}`, 'g'), redactions: afterPrefix, nextSearchStart: matchEnd },
  { name: 'github-token', word: 'gh[pousr]_', pattern: new RegExp(String.raw`${TOKEN_START}(gh[pousr]_)[A-Za-z0-9]{10,}`, 'g'), redactions: afterPrefix },
  { name: 'github-fine-grained-token', word: 'github_pat_', pattern: new RegExp(String.raw`${TOKEN_START}(github_pat_)[A-Za-z0-9_]{10,}`, 'g'), redactions: afterPrefix, nextSearchStart: matchEnd },
  { name: 'slack-token', word: 'xox[abpr]-', pattern: new RegExp(String.raw`${TOKEN_START}(xox[abpr]-)[A-Za-z0-9-]{6,}`, 'g'), redactions: afterPrefix, nextSearchStart: matchEnd },
  { name: 'aws-access-key', word: 'AKIA|ASIA', pattern: new RegExp(String.raw`${TOKEN_START}(AKIA|ASIA)[0-9A-Z]{16}${TOKEN_END}`, 'g'), redactions: afterPrefix },
  { name: 'jwt', word: 'eyJ', pattern: new RegExp(JWT_IN_ITS_RUN, 'g'), redactions: afterPrefix },
]

/** A word of any secret shape: a text without one holds no match of any shape, so no shape's pattern reads it. */
const SECRET_SHAPE_WORD = new RegExp(SECRET_SHAPES.map(shape => shape.word).join('|'), 'i')
/** A word naming a credential, or a user flag: a line without one holds no credential key. */
const CREDENTIAL_WORD = /passw|pwd|secret|token|api[_-]?key|-u\b|--user\b/i
/**
 * Each credential key of a line with its separator: group 1 is set for `:`, group 2 for a credential flag, group 3 for a
 * user flag and group 4 for a credential flag quoted as an element of a list.
 */
const CREDENTIAL_KEYS = new RegExp(String.raw`${CREDENTIAL_KEY}(?:(${COLON_SEPARATOR})|${ASSIGNMENT_SEPARATOR})|${KEY_BOUNDARY}(?:(${CREDENTIAL_FLAG})|(${USER_FLAG})|(${LISTED_CREDENTIAL_FLAG}))`, 'gi')
/** A flag standing where a bare value would, a blank or the line's end after it. */
const FLAG_WORD = new RegExp(String.raw`${FLAG}(?=${BLANK}|$)`, 'y')
/** A flag quoted as an element of a list, standing where the next element would. */
const FLAG_ELEMENT = new RegExp(String.raw`${QUOTE}${FLAG}${QUOTE}`, 'y')
/**
 * A user flag's value that is a URL, its first colon starting `://`, or `[:]//` as links.ts's defang writes it, or a
 * path, a `/` standing before its first colon.
 */
const URL_OR_PATH_USER_VALUE = /[^\s:/]*(?::\/\/|(?<=\[):\]\/\/|\/)/y
const SCHEME_SLASHES = /:\/\/|(?<=\[):\]\/\//y
/** A tag `!…`/`!!…` or an anchor `&…` that a blank ends. */
const NODE_PROPERTY_WORD = /[!&]\S{0,128}(?=[ \t\u1680])/y
/** YAML gives a node one tag and one anchor. */
const MOST_NODE_PROPERTIES = 2
const BLOCK_SCALAR_HEADER_AT = new RegExp(BLOCK_SCALAR_HEADER, 'y')
const ESCAPED_LINE_BREAK_AT = new RegExp(ESCAPED_LINE_BREAK, 'y')
/** A quote opening a value: the backslashes escaping it in group 1, the quote in group 2. */
const OPENING_QUOTE = new RegExp(String.raw`(\\{0,${MOST_QUOTE_ESCAPES}})(["'${BACKTICK}])`, 'y')
const QUOTE_CHARACTERS: ReadonlySet<string> = new Set(['"', '\'', BACKTICK])
/** A character a word holds: a letter, a digit or `_`, in any script. */
const WORD_CHARACTER = /[\p{L}\p{N}_]/u
/** A character that may open a key, as `{`, `(`, `$` or a quote do; a mark's `«` and `»` never do. */
const OPENING_CHARACTER = /[^\s\w.«»-]/
/** What opens a key before its name: opening characters and inline elements opening, as `**` or `<b>` write them. */
const KEY_OPENING_RUN_AT = new RegExp(String.raw`(?:<(?:${INLINE_ELEMENT_NAMES})>|${OPENING_CHARACTER.source})*`, 'iy')
/** An inline element opening at the end of a text. */
const OPENING_INLINE_ELEMENT_ENDING = new RegExp(String.raw`<(?:${INLINE_ELEMENT_NAMES})>$`, 'i')
const LONGEST_OPENING_INLINE_ELEMENT = '<strong>'.length
/** What delimits a table cell: a `|` no backslash escapes, as Markdown writes one, or a box-drawn table's `│`, `┃` or `║`. */
const CELL_DELIMITERS = /(?<!\\)\||[│┃║]/g
const CELL_DELIMITER_AT = new RegExp(CELL_DELIMITERS.source, 'y')

/**
 * How a credential key's value follows it: after `:`, where YAML node properties may lead it and a block scalar header
 * leaves it to the lines below; after `=` or another assignment as written; after a credential flag as written, unless
 * a flag stands there; after a user flag, as `user:password`, only its password a secret, unless the value is a URL or
 * a path; as the next element of a list after a credential flag quoted as an element, unless that element is a flag; or
 * on the line below its key, where node properties may lead it.
 */
type ValueSeparator = 'colon' | 'assignment' | 'flag' | 'user' | 'element' | 'line-break'

/**
 * A credential key of a line: where it starts, where the text after its separator starts, where the word its value
 * starts begins once the blanks after the separator end, and how its value follows.
 */
type CredentialKey = { start: number; valueStart: number; valueWordStart: number; separator: ValueSeparator }

/**
 * What one reading of a line and its keys finds before any value is bounded, so that each value is bounded forward from
 * its own start: where the blanks ending the line start; where each space or tab, each colon, each `/`, and each table
 * cell delimiter, as CELL_DELIMITERS reads them, stands; where each
 * word that a credential key opens after a blank starts, its opening characters included; where the blanks start before
 * each of those words that bounds a quote left open, being no key's value word; where each credential key starts; each
 * quote that may close a value and each apostrophe, listed under its character and the count of backslashes escaping
 * it; and each key's value start and value word start, in order.
 */
type LineReading = {
  line: string
  textEnd: number
  spaceAndTabPositions: readonly number[]
  colonPositions: readonly number[]
  slashPositions: readonly number[]
  cellDelimiterPositions: readonly number[]
  keyWordStarts: readonly number[]
  blanksBeforeBoundingKeyWords: readonly number[]
  keyStarts: readonly number[]
  quotesByEscape: ReadonlyMap<string, readonly number[]>
  apostrophesByEscape: ReadonlyMap<string, readonly number[]>
  valueStarts: readonly number[]
  valueWordStarts: readonly number[]
}

/** A word a credential key opens after a blank: where it starts, its opening characters included, and where the blanks before it start. */
type KeyWord = { start: number; blankStart: number }

/** The characters of a line from `start` up to `end`, drawn as one REDACTED. */
type Redaction = { start: number; end: number }

/**
 * A stretch of a value to redact, and what ends the value it starts when the text is read again with it a mark: a
 * blank, as for a bare value, a tag or an anchor, a quoted value running on past its closing quote, or what a quote
 * left open holds, which then holds the mark alone; the closing quote, as for what a quote closed on its line holds; or
 * the delimiter closing a table cell, as for what the cell after a key's cell holds.
 */
type ValueStretch = Redaction & { endsAt: 'blank' | 'quote' | 'cell' }

/** A key's value as its line holds it, if it does, and the stretches of it to redact. */
type KeyValue = { value: ValueStretch | undefined; stretches: ValueStretch[] }

/**
 * A stretch ended no later than the closing quote of the innermost credential's quoted value its start lies in, and
 * where the content of that quoted value ends, if its start lies in one.
 */
type EnclosedStretch = ValueStretch & { enclosingQuoteEnd: number | undefined }

/**
 * A mark being drawn over stretches that overlap or touch, and how its value would be read again: as a word, to the next
 * blank, when a stretch read so starts it, it starts within a key's value word or it covers the closing quote of the
 * quoted stretches starting it; as what a quote holds, up to the earliest content end of the quoted stretches starting
 * it; as what a table cell holds, up to the earliest content end of the cell stretches starting it; and, read any way,
 * no further than the closing quote of the credential's quoted value its start lies in.
 */
type Mark = Redaction & {
  isReadAsWord: boolean
  quoteContentEnd: number | undefined
  cellContentEnd: number | undefined
  enclosingQuoteEnd: number | undefined
}

/** A word every line that leaves a value to the lines below holds: no other line needs reading for what follows it. */
const CARRY_WORDS = /authorization|bearer|apikey|passw|pwd|secret|token|api[_-]?key|private key|-u\b|--user\b/i
const PRIVATE_KEY_BEGIN = /-{3,8}BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-{3,8}/i
const PRIVATE_KEY_END = /-{3,8}END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-{3,8}/i
const PRIVATE_KEY_BEGINS = new RegExp(PRIVATE_KEY_BEGIN.source, 'gi')
const PRIVATE_KEY_ENDS = new RegExp(PRIVATE_KEY_END.source, 'gi')
/** A credential key whose value is a YAML block scalar, the lines below; its groups are the key and separator, the node properties and the indicator. */
const CREDENTIAL_BLOCK_SCALAR_SOURCE = String.raw`(${CREDENTIAL_KEY}${SEPARATOR}${BLANK}*)(${NODE_PROPERTIES})(${BLOCK_SCALAR_HEADER})`
const CREDENTIAL_BLOCK_SCALAR = new RegExp(CREDENTIAL_BLOCK_SCALAR_SOURCE, 'i')
const CREDENTIAL_BLOCK_SCALARS = new RegExp(CREDENTIAL_BLOCK_SCALAR_SOURCE, 'gi')
/** A block scalar header alone on a line's text, after the node properties in group 1, as a value on the line below its key. */
const BLOCK_SCALAR_HEADER_ALONE = new RegExp(String.raw`^(${NODE_PROPERTIES})${BLOCK_SCALAR_HEADER}`)
/** An Authorization header whose value is one scheme word ending its line, the head in group 1 and the word in group 2. */
const AUTHORIZATION_SCHEME_ENDING_LINE = new RegExp(String.raw`(${AUTHORIZATION_HEAD})(${SCHEME_WORD})${LINE_END_OR_CONTINUATION}`, 'i')
const AUTHORIZATION_ENDING_LINE = new RegExp(String.raw`${AUTHORIZATION_NAME}${LINE_END_OR_CONTINUATION}`, 'i')
const CREDENTIAL_KEY_ENDING_LINE = new RegExp(String.raw`${CREDENTIAL_KEY}${SEPARATOR}${LINE_END_OR_CONTINUATION}`, 'i')
/** A definition list's term naming a credential: a key ending its line, no separator, any emphasis closing on it. */
const CREDENTIAL_TERM_ENDING_LINE = new RegExp(String.raw`${CREDENTIAL_KEY}${KEY_CLOSING}?${OPTIONAL_QUOTE}${BLANK}*$`, 'i')
/** A definition list's `:` and the blanks after it, before the definition's first character. */
const DEFINITION_MARKER_AT = new RegExp(String.raw`:${BLANK}+(?=\S)`, 'y')
/** A credential key after `:` whose value is YAML node properties alone, a tag or an anchor ending the line, as before a plain scalar on the lines below. */
const CREDENTIAL_KEY_ENDING_IN_NODE_PROPERTIES = new RegExp(String.raw`${CREDENTIAL_KEY}${COLON_SEPARATOR}${BLANK}*[!&]\S{0,128}(?:${BLANK}+[!&]\S{0,128})?${LINE_END_OR_CONTINUATION}`, 'i')
/** A credential or user flag whose value a line continuation leaves to the next line, group 1 set for a credential flag. */
const CONTINUED_CREDENTIAL_FLAG = new RegExp(String.raw`${KEY_BOUNDARY}(?:(${CREDENTIAL_FLAG})|${USER_FLAG})${LINE_CONTINUATION}$`, 'i')
/** A credential flag ending its line, as a wrapped command line leaves it: its value is the next line's first word. */
const CREDENTIAL_FLAG_ENDING_LINE = new RegExp(String.raw`${KEY_BOUNDARY}${CREDENTIAL_FLAG_NAME}${BLANK}*$`, 'i')
/** A credential flag alone on its line, only indentation before it, as help text lists a flag above its description. */
const CREDENTIAL_FLAG_ALONE = new RegExp(String.raw`^${BLANK}*${CREDENTIAL_FLAG_NAME}${BLANK}*$`, 'i')
/** A line whose first word after its markers is a flag, a diff marker's `-` glued to that word read as part of it. */
const LINE_STARTING_WITH_A_FLAG = new RegExp(String.raw`^(?:[E>](?=${BLANK}|$))?${BLANK}*(?:[+-]${BLANK}+)?${FLAG}(?=${BLANK}|$)`)
const SCHEME_ENDING_LINE = new RegExp(String.raw`${SCHEME_OR_HEADER_START}(?:bearer|apikey)${LINE_END_OR_CONTINUATION}`, 'i')
/** A line's text that is a line continuation alone: the value it stands for is on the next line. */
const LINE_CONTINUATION_ALONE = new RegExp(String.raw`^${LINE_CONTINUATION}$`)
const QUOTE_CHARACTER = /["'`]/
const QUOTE_CHARACTERS_OF_A_LINE = new RegExp(QUOTE_CHARACTER.source, 'g')
/** The line breaks JSON or repr escapes inside a line, each in a group so that splitting a line at them keeps them. */
const ESCAPED_LINE_BREAKS = new RegExp(`(${ESCAPED_LINE_BREAK})`)
/**
 * What a printer puts before a line: pytest's `E` or `>` marker and blanks, in group 1, then a diff marker (`+`, `-`,
 * or difflib's `? `, in group 2) and the blanks after it. The markers stay drawn; a value line's value starts after them.
 */
const LINE_MARKERS = /^((?:[E>](?=[ \t\u1680]|$))?[ \t\u1680]*)(?:([+-]|\?(?=[ \t\u1680]))[ \t\u1680]*)?/
// At most the five dashes PEM writes: the first of six is the `-` a diff prints before a removed BEGIN or END line.
const PRIVATE_KEY_MARKER_AT = /-{3,5}(?:BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-{3,8}/iy
const PRIVATE_KEY_END_MARKER_AT = /-{3,5}END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-{3,8}/iy
/** A line difflib prints below a changed line: its markers, then only the `^`, `+` and `-` pointing at what changed. */
const DIFF_HINT_LINE = /^(?:[E>](?=[ \t\u1680]|$))?[ \t\u1680]*\?[ \t\u1680][ \t\u1680^+-]*$/
/** An ordered list item's letter, or its roman numeral from i to xxxix in either case. */
const LIST_ITEM_LETTERS = String.raw`[A-Za-z]|(?=[ivx]{2})x{0,3}(?:ix|iv|v?i{0,3})|(?=[IVX]{2})X{0,3}(?:IX|IV|V?I{0,3})`
// A block marker glued to the word after it is no marker: that word, the marker in it, is the value. A run of block
// quote `>` before a blank is nested block quotes' markers, as `>> ` writes them. A run of `>` glued to another block
// marker, in group 1, as `>1. ` or `>* ` writes one, opens it, and the two are one word that may be the value itself. An
// ordered list item's number or letter and a done task's box, in group 2, may be the value itself, as a sentence ends a
// numeric password. The blanks after a marker are group 3.
const BLOCK_MARKER_AT = new RegExp(String.raw`(?:>+|(>*)(?:[*+•◦▪‣⁃-]|#+|\||\[ \]|((?:\d+|${LIST_ITEM_LETTERS})[.)]|\[[xX]\])))(?:(${BLANK}+)|$)`, 'y')
const SOFT_BLANK_RUN = /^\u1680+$/
// A diff marker takes the first `-` or `+` of a run of them, so a run of either, of any length, is a break.
const SETEXT_UNDERLINE_OR_THEMATIC_BREAK = /^(?:=+|-+|\++|([*_])(?:[ \t\u1680]*\1){2,})[ \t\u1680]*$/
// A backtick or a tilde anywhere after a fence's own run makes the line inline code or strikethrough, no fence. One
// class reads the rest of the line, so a run of blanks there is read once.
const FENCE = /^(?:`{3,}|~{3,})[^`~]*$/
/**
 * An HTML tag: `<details>`, `</summary>`, `<br/>`, or one with attributes, as `<details open>` or `<br />` write it. A
 * `/` after a blank is read as an attribute, so each tag matches one way only and a line of tags is read in linear time.
 */
const HTML_TAG = String.raw`<\/?[A-Za-z][\w-]*(?:${BLANK}[^<>]*|\/)?>`
/** A line's text after its block markers and its block quote prefix that is syntax alone: HTML tags alone, or an alert's `[!NOTE]`. */
const SYNTAX_ALONE = new RegExp(String.raw`^(?:(?:${HTML_TAG}${BLANK}*)+|\[![A-Za-z]+\]${BLANK}*)$`)
/**
 * A block quote prefix: every `>` leading a text, glued to what follows it or set apart by blanks, as `>`, `> >` or `>>`
 * write it. CommonMark reads `><details>` and `>[!NOTE]` as `> <details>` and `> [!NOTE]`.
 */
const BLOCK_QUOTE_PREFIX = new RegExp(String.raw`^(?:>${BLANK}*)*`)
/**
 * A line's text, after its markers, that names a key rather than holding a value: a credential key after any opening
 * characters (`token:`, `(token:`, `"token":`) with a value after it unless its separator is `:`, or a header. A word
 * ending in `=` and nothing after it is a value, as base64 padding ends one, even when it holds a credential word.
 */
const KEY_TEXT = new RegExp(String.raw`^(?:[^\s\w.-]*${CREDENTIAL_KEY}${SEPARATOR}(?:(?<!=)|(?!=*${LINE_END}))|${OPTIONAL_QUOTE}[A-Za-z_][\w.-]{0,128}${OPTIONAL_QUOTE}${BLANK}*:(?![^\s"'${BACKTICK}\\]))`, 'i')
const HEADER_VALUE_AT_START = new RegExp(String.raw`^(${OPTIONAL_QUOTE})(${HEADER_FIRST_WORD})(?:(${BLANKS_BEFORE_SECOND_WORD})(${HEADER_VALUE}))?`, 'i')
const SCHEME_ALONE = new RegExp(String.raw`^(${OPTIONAL_QUOTE})(${SCHEME_WORD})${LINE_END_OR_CONTINUATION}`)

type ValueKind = 'credential' | 'header' | 'assignment'

/** The markers of a diff's two sides: `-` for the lines a change removes, `+` for the lines it adds. */
type DiffSide = '+' | '-'

/**
 * Where a block or quoted value lies: on the lines indented deeper than its key's line, measured from `keyIndentation`.
 * A value within its key's line lies on the lines JSON or repr escapes inside that line, and ends with it. Any other
 * value lies on the lines below its key's line, each read whole: a line an escaped line break continues is part of the
 * line before it, so its indentation, which the escape sets apart from the line's, measures nothing.
 */
type IndentedValue = { keyIndentation: number; isWithinKeyLine: boolean }

/**
 * What a line leaves the lines below it: nothing; a value expected on the next line that holds one, after a scheme word
 * (`credential`), an Authorization header (`header`) or a credential key (`assignment`), also read as a second of them
 * when two readings of the line leave it; such a value that one side of a diff's change held, whose counterpart the
 * first line of the other side may hold too; the rest of a quoted value its key's line left open, up to the same quote
 * escaped the same way; a YAML block scalar's lines, up to the END line of a private key a line of the block left open
 * however the lines before it are indented, and the value a key ending the block's last line leaves the line after
 * it; or a private key's body up to its END line, and the counterpart of a value that one side of a diff's change held
 * on the BEGIN line.
 */
type Carry =
  | { kind: 'none' }
  | ValueCarry
  | ReplacedValueCarry
  | IndentedValue & { kind: 'quoted'; quote: string; escapes: number }
  | IndentedValue & { kind: 'block'; hasLines: boolean; isPrivateKeyOpen: boolean; valueBelow?: ValueKind }
  | PrivateKeyCarry

type ValueCarry = { kind: ValueKind; alsoKind?: ValueKind }

type ReplacedValueCarry = { kind: 'replaced-value'; valueKind: ValueKind; awaitedSide: DiffSide }
type PrivateKeyCarry = { kind: 'private-key'; valueToCome?: ReplacedValueCarry; block?: BlockCarry }

/** A carry any line may be read for: every one but a private key's body, whose lines are read on their own. */
type CarryOutsidePrivateKey = Exclude<Carry, { kind: 'private-key' }>
type QuotedCarry = Extract<Carry, { kind: 'quoted' }>
type BlockCarry = Extract<Carry, { kind: 'block' }>

/** The lines drawn for one line read, none for a private key's body, and what that line leaves the next. */
type Step = { drawn: string[]; carry: Carry }

/**
 * A text's lines as the state machine reads them, split at its line breaks and at each line break JSON or repr escapes
 * inside a line, and the line break after each: `\n` for a line break, the escaped line break as written, nothing after
 * the last line.
 */
type TextLines = readonly string[] & { readonly lineBreaks: readonly string[] }

/**
 * Where a quote that a line leaves open may close, for a text's lines. For each line, the first line below it, among
 * those that may hold a value, where a quoted value it opens ends unclosed, or the count of lines: within the line, at
 * the end of the line or a line of it indented no deeper or naming a key of its own; over the lines below, at a line
 * indented no deeper than its own or naming a key of its own. And, under each quote's character and the count of
 * backslashes escaping it, the lines that close that quote when a line above left it open, in order: those on which it
 * is left unpaired, standing an odd number of times, and whose quotes, read on the line alone, do not pair among
 * themselves, as a dict repr's `{'user': 'bob'}`, a frame's `('logs in')` or `"it's done"` pair.
 */
type QuoteClosings = {
  valueEndsWithinLine: readonly number[]
  valueEndsOverLines: readonly number[]
  linesByQuote: ReadonlyMap<string, readonly number[]>
}

/** A line whose quoted value, if it opens one, has not yet ended unclosed, and the indentation measuring that value. */
type OpenValue = { index: number; indentation: number }

const NO_CARRY: Extract<Carry, { kind: 'none' }> = { kind: 'none' }
const PRIVATE_KEY_BODY: PrivateKeyCarry = { kind: 'private-key' }

/** What every secret shape redacts in `text`, in no order. */
function secretShapeRedactions(text: string): Redaction[] {
  const redactions: Redaction[] = []
  if (!SECRET_SHAPE_WORD.test(text)) return redactions
  for (const shape of SECRET_SHAPES) {
    for (const match of overlappingMatchesOf(shape, text)) redactions.push(...shape.redactions(match))
  }
  return redactions
}

const redactedSecretShapes = (text: string): string => withRedactions(text, joinedRedactions(secretShapeRedactions(text)))

/**
 * A text with every secret shape and the value of every credential key redacted, both read on the same text, so
 * neither hides the other's secret: a token shape may cover a key, as a Bearer token covers `password=`, and a key's
 * value may cover a scheme, as `--token Bearer` does.
 */
const redactedShapesAndKeys = (text: string): string => withRedactions(text, joinedRedactions([...secretShapeRedactions(text), ...credentialRedactionsOf(text)]))

/** What the credential keys of each line of `text` redact, at their places in `text`. */
function credentialRedactionsOf(text: string): Redaction[] {
  if (!CREDENTIAL_WORD.test(text)) return []
  const redactions: Redaction[] = []
  let lineStart = 0
  for (const line of text.split('\n')) {
    for (const { start, end } of credentialRedactionsOfLine(line)) redactions.push({ start: lineStart + start, end: lineStart + end })
    lineStart += line.length + 1
  }
  return redactions
}

function credentialRedactionsOfLine(line: string): Redaction[] {
  if (!CREDENTIAL_WORD.test(line)) return []
  const keys = credentialKeysOf(line)
  return keys.length === 0 ? [] : credentialRedactions(line, keys)
}

/** Redactions in order, those that overlap or meet drawn as one. */
function joinedRedactions(redactions: readonly Redaction[]): Redaction[] {
  const joined: Redaction[] = []
  for (const { start, end } of redactions.toSorted((first, second) => first.start - second.start)) {
    const last = joined.at(-1)
    if (last !== undefined && start <= last.end) last.end = Math.max(last.end, end)
    else joined.push({ start, end })
  }
  return joined
}

/**
 * A line below its key, its value starting after the line's markers: the first word there is the value, and each
 * credential key the line names redacts its own value too, a flag whose first dash reads as a diff marker included.
 * The secret shapes are read on the same line, so a value that is a scheme, as `Bearer` is, hides no token after it.
 */
function carriedValueRedactions(line: string, valueStart: number): Redaction[] {
  const carried: CredentialKey = { start: valueStart, valueStart, valueWordStart: blankRunEnd(line, valueStart, line.length), separator: 'line-break' }
  return joinedRedactions([...credentialRedactions(line, [carried, ...credentialKeysOf(line)]), ...secretShapeRedactions(line)])
}

function credentialKeysOf(line: string): CredentialKey[] {
  return matchesOf(CREDENTIAL_KEYS, line).map(match => {
    const valueStart = match.index + match[0].length
    return { start: match.index, valueStart, valueWordStart: blankRunEnd(line, valueStart, line.length), separator: separatorOf(match) }
  })
}

function separatorOf(match: RegExpExecArray): ValueSeparator {
  if (match[1] !== undefined) return 'colon'
  if (match[2] !== undefined) return 'flag'
  if (match[3] !== undefined) return 'user'
  return match[4] === undefined ? 'assignment' : 'element'
}

/**
 * What to redact for a line's credential keys: each key's own value, bounded forward from that key by the same rule
 * wherever the key stands, inside another key's value or not, so no key shortens a value bounded before it. A value
 * starting inside another credential's quoted value stops at that value's closing quote at the latest.
 */
function credentialRedactions(line: string, keys: readonly CredentialKey[]): Redaction[] {
  const reading = lineReadingOf(line, keys)
  const values = keys.map(key => keyValueOf(reading, key))
  const quotedValues = values.flatMap(({ value }) => value?.endsAt === 'quote' ? [value] : [])
  return markedRedactions(reading, stretchesStoppedAtTheirQuotes(values.flatMap(({ stretches }) => stretches), quotedValues))
}

const byStart = (first: Redaction, second: Redaction): number => first.start - second.start

/**
 * The stretches in order of their start, each ended no later than the closing quote of the innermost of `quotedValues`
 * its start lies in, as the value of `API_KEY` stops in `{"secret": "API_KEY=abc", "x": 1}`. A quoted value starting
 * inside another stops at that one's closing quote too, so each lies inside those holding its start.
 */
function stretchesStoppedAtTheirQuotes(stretches: readonly ValueStretch[], quotedValues: readonly Redaction[]): EnclosedStretch[] {
  const values = quotedValues.toSorted(byStart)
  const enclosing: Redaction[] = []
  let nextValue = 0
  return stretches.toSorted(byStart).map(stretch => {
    for (let value = values[nextValue]; value !== undefined && value.start <= stretch.start; value = values[nextValue]) {
      enterQuotedValue(enclosing, value)
      nextValue += 1
    }
    leaveQuotedValuesEndingBy(enclosing, stretch.start)
    const enclosingQuoteEnd = enclosing.at(-1)?.end
    return { ...stretch, end: enclosingQuoteEnd === undefined ? stretch.end : Math.min(stretch.end, enclosingQuoteEnd), enclosingQuoteEnd }
  })
}

/** Adds a quoted value to the ones enclosing what follows, ended no later than the innermost one holding its start. */
function enterQuotedValue(enclosing: Redaction[], value: Redaction): void {
  leaveQuotedValuesEndingBy(enclosing, value.start)
  const outer = enclosing.at(-1)
  enclosing.push({ start: value.start, end: outer === undefined ? value.end : Math.min(value.end, outer.end) })
}

/** Drops each innermost quoted value that ends by `position`: each lies inside the one before it, so the first kept keeps every one before it. */
function leaveQuotedValuesEndingBy(enclosing: Redaction[], position: number): void {
  for (let innermost = enclosing.at(-1); innermost !== undefined && innermost.end <= position; innermost = enclosing.at(-1)) enclosing.pop()
}

/**
 * The marks to draw over stretches in order of their start: stretches that overlap or touch drawn as one, each mark then
 * running on to where its value would end if the text were read again with the mark in it, so that redacting the
 * redacted text changes nothing.
 */
function markedRedactions(reading: LineReading, stretches: readonly EnclosedStretch[]): Redaction[] {
  const marks: Mark[] = []
  for (const stretch of stretches) {
    const last = marks.at(-1)
    const mark = last !== undefined && stretch.start <= last.end ? last : startedMark(reading, stretch)
    if (mark !== last) marks.push(mark)
    if (stretch.start === mark.start) addReading(mark, stretch)
    mark.end = rereadEnd(reading, mark, Math.max(mark.end, stretch.end))
  }
  return marks.map(({ start, end }) => ({ start, end }))
}

/**
 * A mark starting where `stretch` starts, read again as a word when it starts within the blanks and word leading a
 * key's value, and no further than the closing quote enclosing that start.
 */
function startedMark(reading: LineReading, { start, enclosingQuoteEnd }: EnclosedStretch): Mark {
  return { start, end: start, isReadAsWord: isWithinValueLead(reading, start), quoteContentEnd: undefined, cellContentEnd: undefined, enclosingQuoteEnd }
}

function addReading(mark: Mark, stretch: ValueStretch): void {
  if (stretch.endsAt === 'blank') mark.isReadAsWord = true
  else if (stretch.endsAt === 'quote') mark.quoteContentEnd = Math.min(mark.quoteContentEnd ?? stretch.end, stretch.end)
  else mark.cellContentEnd = Math.min(mark.cellContentEnd ?? stretch.end, stretch.end)
}

/** Whether `position` lies between a key's separator and the start of the word its value starts, both ends included. */
function isWithinValueLead(reading: LineReading, position: number): boolean {
  const keyIndex = indexOfFirstAfter(reading.valueStarts, position) - 1
  return keyIndex >= 0 && (reading.valueWordStarts[keyIndex] ?? -1) >= position
}

/**
 * Where a mark ending at `end` ends once read again: at the next blank when it is read as a word, or once it covers a
 * quote's closing quote, as a quote left open holding a mark alone ends; once it covers a table cell's closing
 * delimiter, at the blanks before the next one, as the cell it then holds ends; and, from within the credential's
 * quoted value holding its start, no further than that value's closing quote.
 */
function rereadEnd(reading: LineReading, mark: Mark, end: number): number {
  for (let current = end; ;) {
    const isClosingQuoteCovered = mark.quoteContentEnd !== undefined && current > mark.quoteContentEnd
    const wordEnd = mark.isReadAsWord || isClosingQuoteCovered ? wordEndAt(reading, current) : current
    const isCellPassed = mark.cellContentEnd !== undefined && wordEnd > mark.cellContentEnd
    const valueEnd = isCellPassed ? cellContentEndAt(reading, wordEnd) : wordEnd
    const nextEnd = stoppedAtEnclosingQuote(mark, current, valueEnd)
    if (nextEnd === current) return current
    current = nextEnd
  }
}

/** Where a mark ending at `current` is read on to `end`, no further than the quote enclosing its start unless it ends past it already. */
function stoppedAtEnclosingQuote({ enclosingQuoteEnd }: Mark, current: number, end: number): number {
  return enclosingQuoteEnd !== undefined && current <= enclosingQuoteEnd ? Math.min(end, enclosingQuoteEnd) : end
}

/** Where a table cell's content holding `position` ends: at the blanks before the next cell delimiter, or the line's end. */
function cellContentEndAt(reading: LineReading, position: number): number {
  if (position >= reading.textEnd) return position
  const delimiter = firstAtOrAfter(reading.cellDelimiterPositions, position) ?? reading.textEnd
  return blankRunStart(reading.line, delimiter, position)
}

/** Where the word holding `position` ends: `position` itself when a blank or the line's end stands there. */
function wordEndAt(reading: LineReading, position: number): number {
  if (position >= reading.textEnd || isBlank(reading.line[position])) return position
  return spaceOrTabAfter(reading, position)
}

/** The first space or tab at or after `position`, or where the blanks ending the line start when none comes before them. */
const spaceOrTabAfter = (reading: LineReading, position: number): number =>
  Math.min(firstAtOrAfter(reading.spaceAndTabPositions, position) ?? reading.textEnd, reading.textEnd)

/**
 * A key's value and the stretches of it to redact: the words read as a tag or an anchor, then the value, or for a user
 * flag the password after the value's first colon. None for a block scalar header, whose value is the lines below,
 * unless its `|` may close the key's table cell before a comment, for a flag standing where a credential flag's value
 * would, and no value where the value stands on the next line. A key ending a table cell, as `| password: | … |` and
 * `| --token | … |` write it, has the next cell's content for its value, as nextCellContent reads it.
 */
function keyValueOf(reading: LineReading, key: CredentialKey): KeyValue {
  const { line, textEnd } = reading
  const properties = hasNodeProperties(key.separator) ? nodePropertyWords(reading, key.valueWordStart) : []
  const lastProperty = properties.at(-1)
  const valueStart = lastProperty === undefined ? key.valueWordStart : blankRunEnd(line, lastProperty.end, textEnd)
  const blockScalarHeader = key.separator === 'colon' ? matchAt(BLOCK_SCALAR_HEADER_AT, line, valueStart) : null
  if (blockScalarHeader) return { value: undefined, stretches: isCommentInACell(reading, valueStart, blockScalarHeader[0]) ? nextCellContent(reading, valueStart) : [] }
  if (lastProperty === undefined && isCellDelimiterAt(reading, valueStart, key)) return { value: undefined, stretches: nextCellContent(reading, valueStart) }
  if (isFlagAt(line, valueStart, key.separator)) return { value: undefined, stretches: [] }
  if (isValueOnTheNextLine(reading, valueStart, key.separator)) return { value: undefined, stretches: properties }
  const value = valueAt(reading, valueStart)
  const secret = value !== undefined && key.separator === 'user' ? passwordOfUserValue(reading, value) : value
  return { value, stretches: secret === undefined ? properties : [...properties, secret] }
}

const hasNodeProperties = (separator: ValueSeparator): boolean => separator === 'colon' || separator === 'line-break'

// A `|` and a blank before a comment, with a cell delimiter after it on the line, may close the key's table cell instead
// of starting a block scalar: the comment is then the next cell's content, which holds the value.
function isCommentInACell(reading: LineReading, headerStart: number, header: string): boolean {
  if (!header.endsWith('#') || !isBlank(reading.line[headerStart + 1]) || !isAmongPositions(reading.cellDelimiterPositions, headerStart)) return false
  return firstAtOrAfter(reading.cellDelimiterPositions, headerStart + 1) !== undefined
}

/**
 * Whether a cell delimiter, a blank after it, stands where the value after a key's `:` or `=` starts, or after a
 * credential flag that its own cell holds alone, as `| --token | abc |` writes it.
 */
function isCellDelimiterAt(reading: LineReading, start: number, key: CredentialKey): boolean {
  if (!isAmongPositions(reading.cellDelimiterPositions, start) || !isBlank(reading.line[start + 1])) return false
  if (key.separator === 'colon' || key.separator === 'assignment') return true
  return key.separator === 'flag' && isAmongPositions(reading.cellDelimiterPositions, blankRunStart(reading.line, key.start, 0) - 1)
}

/** Whether a flag stands where a credential flag's value starts: bare after a flag, or as the next element of a list. */
function isFlagAt(line: string, start: number, separator: ValueSeparator): boolean {
  if (separator === 'flag') return matchAt(FLAG_WORD, line, start) !== null
  return separator === 'element' && matchAt(FLAG_ELEMENT, line, start) !== null
}

/**
 * The value after a cell delimiter standing where a key's value starts. With a delimiter after it on the line, it
 * closes the key's cell and the value is what the next cell holds, its blanks left out, up to that delimiter. With
 * none, it delimits no cell: it is the value, or a block scalar indicator a row joined to its lines, and the word after
 * it may be the credential, so both are redacted.
 */
function nextCellContent(reading: LineReading, delimiter: number): ValueStretch[] {
  const contentStart = blankRunEnd(reading.line, delimiter + 1, reading.textEnd)
  if (firstAtOrAfter(reading.cellDelimiterPositions, contentStart) === undefined) {
    const word = valueAt(reading, contentStart)
    return [{ start: delimiter, end: delimiter + 1, endsAt: 'blank' }, ...(word === undefined ? [] : [word])]
  }
  const contentEnd = cellContentEndAt(reading, contentStart)
  return contentEnd > contentStart ? [{ start: contentStart, end: contentEnd, endsAt: 'cell' }] : []
}

/**
 * Whether the value starting at `start` stands on the next line: after a line continuation, which the line reading
 * carries on for every key, or, after a key's `:` or `=`, after a line break JSON escapes, which ends the key's line there.
 */
function isValueOnTheNextLine(reading: LineReading, start: number, separator: ValueSeparator): boolean {
  if (reading.line[start] !== '\\') return false
  if (start + 1 === reading.textEnd) return true
  return (separator === 'colon' || separator === 'assignment') && matchAt(ESCAPED_LINE_BREAK_AT, reading.line, start) !== null
}

/**
 * The part of a `user:password` value after its first colon, if any, and none for a value that is a URL, its first
 * colon starting `://` or the defanged `[:]//`, or a path, a `/` standing before that colon, as `pip install -U https://…`
 * and `git add -u src/a.ts:12:3` write them.
 */
function passwordOfUserValue(reading: LineReading, value: ValueStretch): ValueStretch | undefined {
  const colon = firstAtOrAfter(reading.colonPositions, value.start)
  if (colon === undefined || colon + 1 >= value.end) return undefined
  if (matchAt(SCHEME_SLASHES, reading.line, colon) !== null || firstBefore(reading.slashPositions, value.start, colon) !== undefined) return undefined
  return { ...value, start: colon + 1 }
}

/**
 * The words at `start` YAML reads as a value's tag and anchor: each `!…` or `&…` word that blanks and more text follow,
 * unless that text is a word a credential key opens, which leaves the word before it the value.
 */
function nodePropertyWords(reading: LineReading, start: number): ValueStretch[] {
  const words: ValueStretch[] = []
  let position = start
  while (words.length < MOST_NODE_PROPERTIES) {
    const word = matchAt(NODE_PROPERTY_WORD, reading.line, position)
    if (!word) return words
    const end = position + word[0].length
    const next = blankRunEnd(reading.line, end, reading.textEnd)
    if (next >= reading.textEnd || firstAtOrAfter(reading.keyWordStarts, next) === next) return words
    words.push({ start: position, end, endsAt: 'blank' })
    position = next
  }
  return words
}

/** The value at `start`: what a quote opening it holds, or a bare value, which runs to the next space or tab. */
function valueAt(reading: LineReading, start: number): ValueStretch | undefined {
  if (start >= reading.textEnd) return undefined
  const opening = matchAt(OPENING_QUOTE, reading.line, start)
  if (opening) return quotedValueAt(reading, start + opening[0].length, opening[2] ?? '', (opening[1] ?? '').length)
  return { start, end: spaceOrTabAfter(reading, start), endsAt: 'blank' }
}

/**
 * What the quote opening a value holds, up to the blanks ahead of the next key word bounding it at most. When the same
 * quote escaped by as many backslashes, an apostrophe aside, stands before those blanks and the value holds something
 * before it, the value is closed there, as closedValueAt reads it. Otherwise a mark starting the value is all it holds,
 * as a value redacted up to a blank reads again; a value glued to more text at an apostrophe, as `'abc'def` writes it,
 * runs on from there to the next space or tab; and any other runs on to those blanks or the end of the line, as a quote
 * left open does. A quote escaped otherwise, as `\"` inside `"…"`, is part of the value.
 */
function quotedValueAt(reading: LineReading, contentStart: number, quote: string, escapes: number): ValueStretch | undefined {
  const contentLimit = firstAtOrAfter(reading.blanksBeforeBoundingKeyWords, contentStart) ?? reading.textEnd
  const group = quoteGroup(quote, escapes)
  const closingQuote = firstBefore(reading.quotesByEscape.get(group), contentStart, contentLimit)
  if (closingQuote !== undefined && closingQuote - escapes > contentStart) return closedValueAt(reading, contentStart, closingQuote, escapes, contentLimit)
  const end = closingQuote === undefined ? openValueEnd(reading, contentStart, group, contentLimit) : contentLimit
  return end > contentStart ? { start: contentStart, end, endsAt: 'blank' } : undefined
}

/**
 * What a quote closed on its line holds: up to its closing quote, unless a word character or a quote stands right after
 * that quote, as `"abc"def` and `"abc"'def'` glue more text to the value, which then runs on to the next space or tab,
 * up to `contentLimit` at most. A credential key starting right after the closing quote, or right after the quote
 * opening that key, ends the value at the closing quote, as `"hunter1"token: x` and `'hunter1'"token": x` write it.
 */
function closedValueAt(reading: LineReading, contentStart: number, closingQuote: number, escapes: number, contentLimit: number): ValueStretch {
  if (isValueEndAt(reading, closingQuote)) return { start: contentStart, end: closingQuote - escapes, endsAt: 'quote' }
  return { start: contentStart, end: Math.min(spaceOrTabAfter(reading, closingQuote), contentLimit), endsAt: 'blank' }
}

/** Whether a closing quote ends its value, as closedValueAt reads it. */
function isValueEndAt({ line, keyStarts }: LineReading, closingQuote: number): boolean {
  const after = closingQuote + 1
  const openingQuote = matchAt(OPENING_QUOTE, line, after)
  if (!openingQuote && !isWordCharacter(line[after])) return true
  return isAmongPositions(keyStarts, openingQuote ? after + openingQuote[0].length : after)
}

/**
 * Where a value ends whose quote, `group`, no quote closes before `contentLimit`: past a mark starting it at the next
 * space or tab; past the first apostrophe it holds at the next space or tab; else at `contentLimit`. Neither runs past
 * `contentLimit`.
 */
function openValueEnd(reading: LineReading, contentStart: number, group: string, contentLimit: number): number {
  const wordStart = reading.line.startsWith(REDACTED, contentStart) ? contentStart : firstBefore(reading.apostrophesByEscape.get(group), contentStart, contentLimit)
  return wordStart === undefined ? contentLimit : Math.min(spaceOrTabAfter(reading, wordStart), contentLimit)
}

/** The first of the ascending `positions` at or after `start` and before `limit`, if any. */
function firstBefore(positions: readonly number[] | undefined, start: number, limit: number): number | undefined {
  const position = firstAtOrAfter(positions ?? [], start)
  return position !== undefined && position < limit ? position : undefined
}

/** Whether `position` is among the ascending `positions`. */
const isAmongPositions = (positions: readonly number[], position: number): boolean => firstAtOrAfter(positions, position) === position

const quoteGroup = (quote: string, escapes: number): string => `${escapes}${quote}`

/** The index of the first of the ascending `positions` after `position`, or their count when none is. */
function indexOfFirstAfter(positions: readonly number[], position: number): number {
  let low = 0
  let high = positions.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if ((positions[middle] ?? position) <= position) low = middle + 1
    else high = middle
  }
  return low
}

/** The first of the ascending `positions` at or after `position`, if any. */
const firstAtOrAfter = (positions: readonly number[], position: number): number | undefined => positions[indexOfFirstAfter(positions, position - 1)]

function lineReadingOf(line: string, keys: readonly CredentialKey[]): LineReading {
  const valueWordStarts = keys.map(key => key.valueWordStart)
  const keyWords = keyWordsAfterBlanks(line, keys.map(key => key.start))
  const isValueWord = new Set(valueWordStarts)
  const boundingKeyWords = keyWords.filter(word => !isValueWord.has(word.start))
  const keyStarts = keys.flatMap(key => key.separator === 'line-break' ? [] : [key.start])
  const quotes = quotesByEscapeOf(line, position => isAmongPositions(keyStarts, position))
  return {
    line,
    textEnd: blankRunStart(line, line.length, 0),
    spaceAndTabPositions: spaceAndTabPositionsOf(line),
    colonPositions: positionsOfCharacter(line, ':'),
    slashPositions: positionsOfCharacter(line, '/'),
    cellDelimiterPositions: cellDelimiterPositionsOf(line),
    keyWordStarts: keyWords.map(word => word.start),
    blanksBeforeBoundingKeyWords: boundingKeyWords.map(word => word.blankStart),
    keyStarts,
    quotesByEscape: quotes.closing,
    apostrophesByEscape: quotes.apostrophes,
    valueStarts: keys.map(key => key.valueStart),
    valueWordStarts,
  }
}

const SPACE_CODE = ' '.charCodeAt(0)
const TAB_CODE = '\t'.charCodeAt(0)

/** Where each space or tab of `line` stands, in order. */
function spaceAndTabPositionsOf(line: string): number[] {
  const positions: number[] = []
  for (let position = 0; position < line.length; position += 1) {
    const code = line.charCodeAt(position)
    if (code === SPACE_CODE || code === TAB_CODE) positions.push(position)
  }
  return positions
}

/** Where each `character` of `line` stands, in order. */
function positionsOfCharacter(line: string, character: string): number[] {
  const positions: number[] = []
  for (let position = line.indexOf(character); position !== -1; position = line.indexOf(character, position + 1)) positions.push(position)
  return positions
}

/** Where each table cell delimiter of `line` stands, as CELL_DELIMITERS reads them, in order. */
const cellDelimiterPositionsOf = (line: string): number[] => matchesOf(CELL_DELIMITERS, line).map(delimiter => delimiter.index)

/**
 * Where the table cell delimiter stands that opens the cell a word at `wordStart` starts, only blanks between them, as
 * `| --token` writes it, if one stands there at or after `floor`.
 */
function cellOpeningBefore(line: string, wordStart: number, floor: number): number | undefined {
  const delimiter = blankRunStart(line, wordStart, floor) - 1
  return delimiter >= floor && matchAt(CELL_DELIMITER_AT, line, delimiter) !== null ? delimiter : undefined
}

/**
 * Each word after a blank whose opening characters and elements run up to a credential key: where it starts and where
 * the blanks before it start, in order.
 */
function keyWordsAfterBlanks(line: string, keyStarts: readonly number[]): KeyWord[] {
  const keyWords: KeyWord[] = []
  for (const blanks of matchesOf(BLANK_RUNS, line)) {
    const start = blanks.index + blanks[0].length
    const keyStart = firstAtOrAfter(keyStarts, start)
    if (keyStart !== undefined && keyStart <= keyOpeningRunEnd(line, start)) keyWords.push({ start, blankStart: blanks.index })
  }
  return keyWords
}

/** Where the run of opening characters and inline elements opening at `start` ends. */
const keyOpeningRunEnd = (line: string, start: number): number => start + (matchAt(KEY_OPENING_RUN_AT, line, start)?.[0].length ?? 0)

/** Where the run of opening characters and opening inline elements ending at `end` starts, `floor` at the earliest. */
function keyOpeningRunStart(line: string, end: number, floor: number): number {
  let start = end
  while (start > floor) {
    const element = OPENING_INLINE_ELEMENT_ENDING.exec(line.slice(Math.max(floor, start - LONGEST_OPENING_INLINE_ELEMENT), start))
    if (element !== null) start -= element[0].length
    else if (isOpeningCharacter(line[start - 1])) start -= 1
    else return start
  }
  return start
}

/**
 * Each quote of a line, listed in order under its character and the count of backslashes right before it: those that
 * may close a value, and apart from them the apostrophes, as isApostropheAt reads them with `isKeyStart`.
 */
function quotesByEscapeOf(line: string, isKeyStart: (position: number) => boolean): { closing: Map<string, number[]>; apostrophes: Map<string, number[]> } {
  const closing = new Map<string, number[]>()
  const apostrophes = new Map<string, number[]>()
  for (const position of quoteCharacterPositionsOf(line)) {
    const group = quoteGroupAt(line, position)
    if (group !== undefined) addUnderGroup(isApostropheAt(line, position, isKeyStart) ? apostrophes : closing, group, position)
  }
  return { closing, apostrophes }
}

/** Where each quote character of `line` stands, escaped or not, in order. */
function quoteCharacterPositionsOf(line: string): number[] {
  const positions: number[] = []
  QUOTE_CHARACTERS_OF_A_LINE.lastIndex = 0
  while (QUOTE_CHARACTERS_OF_A_LINE.test(line)) positions.push(QUOTE_CHARACTERS_OF_A_LINE.lastIndex - 1)
  return positions
}

/**
 * Whether the quote at `position` is an apostrophe, or a point gluing a value to more text: a word character stands on
 * either side of it, the backslashes escaping it aside, as in `it's` or `"abc"def`. It neither opens nor closes a quote,
 * unless a credential key starts right after it, as in `"hunter1"token: x`, which makes it a closing quote.
 */
function isApostropheAt(line: string, position: number, isKeyStart: (position: number) => boolean): boolean {
  const before = line[runStart(line, position, 0, isBackslash) - 1]
  return isWordCharacter(before) && isWordCharacter(line[position + 1]) && !isKeyStart(position + 1)
}

/** Whether a credential key of `line` starts at a position, the line's keys read the first time it is asked. */
function keyStartTestOf(line: string): (position: number) => boolean {
  let keyStarts: readonly number[] | undefined
  return position => {
    keyStarts ??= CREDENTIAL_WORD.test(line) ? credentialKeysOf(line).map(key => key.start) : []
    return isAmongPositions(keyStarts, position)
  }
}

/** The quote at `position` as its character and the count of backslashes right before it, if one escaped at most MOST_QUOTE_ESCAPES times stands there. */
function quoteGroupAt(line: string, position: number): string | undefined {
  const character = line[position] ?? ''
  if (!QUOTE_CHARACTERS.has(character)) return undefined
  const escapes = position - runStart(line, position, 0, isBackslash)
  return escapes > MOST_QUOTE_ESCAPES ? undefined : quoteGroup(character, escapes)
}

/** Every match of the global `pattern`, which matches no empty text, in `text`, in order. */
function matchesOf(pattern: RegExp, text: string): RegExpExecArray[] {
  const matches: RegExpExecArray[] = []
  pattern.lastIndex = 0
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) matches.push(match)
  return matches
}

/**
 * Every match of a shape's global pattern in `text`, in order, each searched for from where the shape's
 * nextSearchStart puts it after the one before it, by default the character after that one's start: a scheme a shape
 * takes for the credential of the scheme before it, as `Bearer Bearer abc` writes it, still starts a match of its own.
 */
function overlappingMatchesOf({ pattern, nextSearchStart }: SecretShape, text: string): RegExpExecArray[] {
  const matches: RegExpExecArray[] = []
  pattern.lastIndex = 0
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    matches.push(match)
    pattern.lastIndex = nextSearchStart?.(match) ?? match.index + 1
  }
  return matches
}

/** The match of the sticky `pattern` starting exactly at `position`, if any. */
function matchAt(pattern: RegExp, text: string, position: number): RegExpExecArray | null {
  pattern.lastIndex = position
  return pattern.exec(text)
}

const isBlank = (character: string | undefined): boolean => character === ' ' || character === '\t' || character === SOFT_BLANK

const isBackslash = (character: string | undefined): boolean => character === '\\'

const isWordCharacter = (character: string | undefined): boolean => character !== undefined && WORD_CHARACTER.test(character)

const isOpeningCharacter = (character: string | undefined): boolean => character !== undefined && OPENING_CHARACTER.test(character)

/** Where the blanks at `position` end, at `end` at most. */
const blankRunEnd = (line: string, position: number, end: number): number => runEnd(line, position, end, isBlank)

const blankRunStart = (line: string, end: number, floor: number): number => runStart(line, end, floor, isBlank)

/** Where the run of characters `isInRun` takes that starts at `start` ends, at `ceiling` at the latest. */
function runEnd(line: string, start: number, ceiling: number, isInRun: (character: string | undefined) => boolean): number {
  let end = start
  while (end < ceiling && isInRun(line[end])) end += 1
  return end
}

/** Where the run of characters `isInRun` takes that ends at `end` starts, at `floor` at the earliest. */
function runStart(line: string, end: number, floor: number, isInRun: (character: string | undefined) => boolean): number {
  let start = end
  while (start > floor && isInRun(line[start - 1])) start -= 1
  return start
}

/** `line` with each redaction, in order and apart, drawn as REDACTED. */
function withRedactions(line: string, redactions: readonly Redaction[]): string {
  if (redactions.length === 0) return line
  const parts: string[] = []
  let keptFrom = 0
  for (const { start, end } of redactions) {
    parts.push(line.slice(keptFrom, start), REDACTED)
    keptFrom = end
  }
  parts.push(line.slice(keptFrom))
  return parts.join('')
}

type LineMarkers = { markers: string; diffMarker: string | undefined }

const NO_LINE_MARKERS: LineMarkers = { markers: '', diffMarker: undefined }

// A dash that starts a private key's BEGIN or END marker is no diff marker, so the key it opens or closes is read.
function lineMarkersOf(line: string): LineMarkers {
  const match = line === '' ? null : LINE_MARKERS.exec(line)
  if (match === null) return NO_LINE_MARKERS
  const [markers, beforeDiffMarker = '', diffMarker] = match
  if (diffMarker === '-' && matchAt(PRIVATE_KEY_MARKER_AT, line, beforeDiffMarker.length) !== null) return { markers: beforeDiffMarker, diffMarker: undefined }
  return { markers, diffMarker }
}

const markersOf = (line: string): string => lineMarkersOf(line).markers

const diffMarkerOf = (line: string): string | undefined => lineMarkersOf(line).diffMarker

// An END marker's first dash, which lineMarkersOf reads as the marker's own, may also be the `-` a diff prints before a
// removed line: a line either reading puts inside a block or a quoted value, or on a diff's side, lies there.
function isEndMarkerDashADiffMarker(line: string, { markers, diffMarker }: LineMarkers = lineMarkersOf(line)): boolean {
  return diffMarker === undefined && line[markers.length] === '-' && matchAt(PRIVATE_KEY_END_MARKER_AT, line, markers.length) !== null
}

/** Whether a line holds nothing a value could be: markers and blanks alone, or a diff's hint line. */
const holdsNoValue = (line: string): boolean => markersOf(line).length === line.length || DIFF_HINT_LINE.test(line)

// What of a line other than its value may be the value itself, in order and apart: each block marker holding a digit
// or a letter, as a list item's number or letter and a done task's box do, and each a block quote's `>` is glued to;
// each run of block markers a SOFT_BLANK joins to what follows, since a soft blank ends no bare value; a code fence's
// info string; the syntax a line holds alone; a line passing the value on behind a block quote's `>` glued to it; and
// what a comment after a block scalar header holds. A line of block markers alone, and a code fence, a line of syntax
// alone, a setext underline or a thematic break behind any block quote prefix, passes the value on to the line below.
// Where the first marker a soft blank joins starts, the value is read from there too.
type CarriedValueReading = {
  valueStart: number
  possibleValues: readonly Redaction[]
  passesValueOn: boolean
  joinedValueStart: number | undefined
}

type MarkedValueLine = { line: string; valueStart: number }

// A block scalar header alone below a key is the value's header, its `|` or `>` no table row's or block quote's marker;
// below a scheme or a header, which take no block scalar, it is one.
function carriedValueReadingOf(line: string, kind: ValueKind): CarriedValueReading {
  const markersEnd = valueLineMarkersEndOf(line)
  const blockScalar = kind === 'assignment' ? BLOCK_SCALAR_HEADER_ALONE.exec(line.slice(markersEnd)) : null
  if (blockScalar) return { valueStart: markersEnd, possibleValues: commentValuesOf(line, markersEnd + blockScalar[0].length), passesValueOn: false, joinedValueStart: undefined }
  const { end, possibleValues, joinedValueStart } = blockMarkersFrom(line, markersEnd)
  const syntaxValues = valuesOfSyntaxPassingTheValueOn(line, end)
  if (syntaxValues !== undefined) return { valueStart: line.length, possibleValues: joinedRedactions([...possibleValues, ...syntaxValues]), passesValueOn: true, joinedValueStart }
  const text = line.slice(end)
  const blockScalarAfterMarkers = kind === 'assignment' ? BLOCK_SCALAR_HEADER_ALONE.exec(text) : null
  const commentValues = blockScalarAfterMarkers ? commentValuesOf(line, end + blockScalarAfterMarkers[0].length) : []
  return { valueStart: end, possibleValues: joinedRedactions([...possibleValues, ...commentValues]), passesValueOn: text === '' || SETEXT_UNDERLINE_OR_THEMATIC_BREAK.test(text), joinedValueStart }
}

/**
 * What of the text of `line` from `start`, after its block markers, may be the value when that text passes the value on
 * to the line below: a code fence, a line of syntax alone, or a setext underline or a thematic break behind a block
 * quote prefix glued to it, each read after that prefix. A line of syntax alone, or any of them behind such a prefix, is
 * redacted whole, so a value written as syntax is never drawn; a fence's info string otherwise. Undefined for any other
 * text.
 */
function valuesOfSyntaxPassingTheValueOn(line: string, start: number): Redaction[] | undefined {
  const text = line.slice(start)
  const prefixLength = BLOCK_QUOTE_PREFIX.exec(text)?.[0].length ?? 0
  const rest = text.slice(prefixLength)
  const isBehindAPrefix = prefixLength > 0
  if (FENCE.test(rest)) return isBehindAPrefix ? textAfterBlanksOf(line, start) : infoStringOf(line, start)
  if (SYNTAX_ALONE.test(rest) || (isBehindAPrefix && SETEXT_UNDERLINE_OR_THEMATIC_BREAK.test(rest))) return textAfterBlanksOf(line, start)
  return undefined
}

type BlockMarkers = { end: number; possibleValues: Redaction[]; joinedValueStart: number | undefined }

// A run of markers a soft blank joins runs on to the first marker a space or a tab ends, as a bare value would.
function blockMarkersFrom(line: string, start: number): BlockMarkers {
  const possibleValues: Redaction[] = []
  let joinedValueStart: number | undefined
  let joinedRunStart: number | undefined
  let markerEnd = start
  let end = start
  for (let marker = matchAt(BLOCK_MARKER_AT, line, end); marker !== null; marker = matchAt(BLOCK_MARKER_AT, line, end)) {
    const [written, gluedBlockQuotes = '', markerThatMayBeTheValue, blanks = ''] = marker
    markerEnd = end + written.length - blanks.length
    if (gluedBlockQuotes !== '') possibleValues.push({ start: end, end: markerEnd })
    const markerStart = end + gluedBlockQuotes.length
    if (markerThatMayBeTheValue !== undefined) possibleValues.push({ start: markerStart, end: markerStart + markerThatMayBeTheValue.length })
    if (SOFT_BLANK_RUN.test(blanks)) {
      joinedRunStart ??= end
      joinedValueStart ??= end
    } else if (joinedRunStart !== undefined) {
      possibleValues.push({ start: joinedRunStart, end: markerEnd })
      joinedRunStart = undefined
    }
    end += written.length
  }
  if (joinedRunStart !== undefined) possibleValues.push({ start: joinedRunStart, end: markerEnd })
  return { end, possibleValues: joinedRedactions(possibleValues), joinedValueStart }
}

// A comment after a block scalar header alone below its key may be a Markdown table row's or a nested block quote's
// heading holding the value: its markers and its value are read as a value line's are.
function commentValuesOf(line: string, headerEnd: number): Redaction[] {
  const commentStart = headerEnd - 1
  if (line[commentStart] !== '#') return []
  const { end, possibleValues } = blockMarkersFrom(line, commentStart)
  if (end === line.length || !isValueLine(line, line.slice(end))) return possibleValues
  return joinedRedactions([...possibleValues, ...carriedValueRedactions(line, end)])
}

/** Where a value line's markers end: after a printer's markers, then after a definition list's `:` and its blanks. */
function valueLineMarkersEndOf(line: string): number {
  const markersEnd = markersOf(line).length
  const definitionMarker = matchAt(DEFINITION_MARKER_AT, line, markersEnd)
  return definitionMarker === null ? markersEnd : markersEnd + definitionMarker[0].length
}

function infoStringOf(line: string, fenceStart: number): Redaction[] {
  const fenceCharacter = line[fenceStart]
  const fenceEnd = runEnd(line, fenceStart, line.length, character => character === fenceCharacter)
  return textAfterBlanksOf(line, fenceEnd)
}

/** What of `line` stands after `start` and the blanks there, its trailing blanks left out. */
function textAfterBlanksOf(line: string, start: number): Redaction[] {
  const textStart = blankRunEnd(line, start, line.length)
  const textEnd = blankRunStart(line, line.length, textStart)
  return textEnd > textStart ? [{ start: textStart, end: textEnd }] : []
}

// No possible value spans a value's start: each lies among the markers before it, or in a comment after it.
function markedValueLineOf(line: string, { valueStart, possibleValues }: CarriedValueReading): MarkedValueLine {
  const before = possibleValues.filter(({ end }) => end <= valueStart)
  const head = withRedactions(line.slice(0, valueStart), before)
  const rest = withRedactions(line.slice(valueStart), possibleValues.slice(before.length).map(({ start, end }) => ({ start: start - valueStart, end: end - valueStart })))
  return { line: `${head}${rest}`, valueStart: head.length }
}

function passesCredentialOnAsWritten(line: string): boolean {
  const { passesValueOn, possibleValues } = carriedValueReadingOf(line, 'credential')
  return passesValueOn && possibleValues.length === 0
}

/**
 * Whether a line a value is expected on holds one: neither a private key's BEGIN line nor a key of its own. A key a
 * secret shape covers, as the Anthropic key shape covers `sk-ant-abc123token=`, is part of that secret, so the line is
 * read as the shapes leave it. A mark holds word characters, so the shapes never make a key of text that names none.
 */
const isValueLine = (line: string, text: string): boolean =>
  !PRIVATE_KEY_BEGIN.test(line) && (!KEY_TEXT.test(text) || !KEY_TEXT.test(redactedSecretShapes(text)))

/** The lines of a text whose physical lines are `physicalLines`, as the state machine reads them. */
function logicalLinesOf(physicalLines: readonly string[]): TextLines {
  const lines: string[] = []
  const lineBreaks: string[] = []
  for (const physicalLine of physicalLines) {
    const parts = physicalLine.includes('\\') ? physicalLine.split(ESCAPED_LINE_BREAKS) : [physicalLine]
    for (let index = 0; index < parts.length; index += 2) {
      lines.push(parts[index] ?? '')
      lineBreaks.push(parts[index + 1] ?? '\n')
    }
  }
  lineBreaks[lineBreaks.length - 1] = ''
  return Object.assign(lines, { lineBreaks })
}

/** Whether line `index` continues the line above it past a line break JSON or repr escapes. */
const continuesLineAbove = (lines: TextLines, index: number): boolean => index > 0 && lines.lineBreaks[index - 1] !== '\n'

/** Whether a line break JSON or repr escapes ends line `index`, so the line below it continues the same line. */
const isContinuedBelow = (lines: TextLines, index: number): boolean => index + 1 < lines.length && continuesLineAbove(lines, index + 1)

/**
 * The lines of a text, each followed by its line break, with every value a line break sets apart from its scheme or key
 * redacted, each line read once in order. A line drawn as none, as a private key's body is, takes its line break with
 * it: the line drawn before it ends with that line break instead.
 */
function redactedLines(lines: TextLines): string {
  const parts: string[] = []
  let carry: Carry = NO_CARRY
  lines.forEach((_, index) => {
    const step = lineStep(lines, index, carry)
    const lineBreak = lines.lineBreaks[index] ?? ''
    if (step.drawn.length === 0 && parts.length > 0) parts[parts.length - 1] = lineBreak
    for (const drawnLine of step.drawn) parts.push(drawnLine, lineBreak)
    carry = step.carry
  })
  return parts.join('')
}

/** A line read for what the line above left it, a line holding no value passing that on, or else read as any line is. */
function lineStep(lines: TextLines, index: number, carryAbove: Carry): Step {
  const line = lines[index] ?? ''
  if (carryAbove.kind === 'private-key') return privateKeyBodyStep(lines, index, line, carryAbove)
  const carry = carryReaching(lines, index, carryAbove)
  if (carry.kind !== 'none' && holdsNoValue(line)) return { drawn: [line], carry }
  return carriedLineStep(lines, index, carry) ?? keyLineStep(lines, index, line)
}

/** What of a carry reaches line `index`: a block or quoted value within its key's line ends where a line break starts a line. */
function carryReaching(lines: TextLines, index: number, carry: CarryOutsidePrivateKey): CarryOutsidePrivateKey {
  const isEndedWithKeyLine = (carry.kind === 'block' || carry.kind === 'quoted') && carry.isWithinKeyLine
  return isEndedWithKeyLine && !continuesLineAbove(lines, index) ? NO_CARRY : carry
}

/** A line read for what the line above left it; undefined when it takes none of it and is read as any line is. */
function carriedLineStep(lines: TextLines, index: number, carry: CarryOutsidePrivateKey): Step | undefined {
  switch (carry.kind) {
    case 'none': return undefined
    case 'block': return blockLineStep(lines, index, carry)
    case 'quoted': return quotedLineStep(lines, index, carry)
    case 'replaced-value': return replacedValueLineStep(lines, index, carry)
    default: return valueLineStep(lines, index, carry.kind, carry.alsoKind)
  }
}

/**
 * A line read as a key line, drawn from `writtenLine`: the line as written, or as a carry left it once it took its
 * value. Its private keys are redacted first, and the rest is read as the line they leave. What it leaves the next line
 * when it ends where a value is expected.
 */
function keyLineStep(lines: TextLines, index: number, writtenLine: string): Step {
  if (!CARRY_WORDS.test(writtenLine)) return { drawn: [writtenLine], carry: NO_CARRY }
  const privateKeys = privateKeysOfLine(writtenLine)
  if (privateKeys?.isOpen) return openPrivateKeyStep(lines, index, privateKeys.drawn)
  const line = privateKeys?.drawn ?? writtenLine
  const blockScalar = CREDENTIAL_BLOCK_SCALAR.exec(line)
  if (blockScalar) return blockHeaderStep(lines, index, line, blockScalar[2] ?? '')
  const scheme = AUTHORIZATION_SCHEME_ENDING_LINE.exec(line)
  if (scheme) return schemeAloneStep(lines, index, line, scheme.index + (scheme[1] ?? '').length, scheme[2] ?? '')
  const carry = carryOf(lines, index, line)
  return { drawn: [carry.kind === 'quoted' ? withOpenQuoteRedactedFromItsApostrophe(line) : line], carry }
}

function carryOf(lines: TextLines, index: number, line: string): Carry {
  if (AUTHORIZATION_ENDING_LINE.test(line)) return { kind: 'header' }
  if (CREDENTIAL_KEY_ENDING_LINE.test(line) || isTermAboveItsDefinition(lines, index, line)) return { kind: 'assignment' }
  if (isContinuedFlagValueBelow(lines, index, line) || isEndingFlagValueBelow(lines, index, line)) return { kind: 'assignment' }
  if (isNodePropertiesAboveTheirValue(lines, index, line)) return { kind: 'assignment' }
  return openQuoteCarryOf(lines, index, line) ?? (SCHEME_ENDING_LINE.test(line) ? { kind: 'credential' } : NO_CARRY)
}

/**
 * Whether line `index` ends in a credential key with no separator above a line starting with a definition list's `:`,
 * as a definition list writes a term above its definition: the definition is the key's value.
 */
const isTermAboveItsDefinition = (lines: TextLines, index: number, line: string): boolean => termAboveItsDefinitionStart(lines, index, line) !== undefined

/**
 * Where the credential key ending line `index` as a definition list's term starts, when the line below starts with a
 * definition's `:`. A term holds no blank, so only the line's last word is read.
 */
function termAboveItsDefinitionStart(lines: TextLines, index: number, line: string): number | undefined {
  const lastWordStart = runStart(line, blankRunStart(line, line.length, 0), 0, isNotBlank)
  const term = CREDENTIAL_TERM_ENDING_LINE.exec(line.slice(lastWordStart))
  if (term === null || !startsWithDefinitionMarker(nextFilledLine(lines, index) ?? '')) return undefined
  return lastWordStart + term.index
}

const isNotBlank = (character: string | undefined): boolean => !isBlank(character)

const startsWithDefinitionMarker = (line: string): boolean => matchAt(DEFINITION_MARKER_AT, line, markersOf(line).length) !== null

/**
 * Whether a credential or user flag that a line continuation ends line `index` with leaves its value to the next line:
 * unless that line's first word is a flag, after a credential flag, or a URL or a path, after a user flag.
 */
function isContinuedFlagValueBelow(lines: TextLines, index: number, line: string): boolean {
  const continued = CONTINUED_CREDENTIAL_FLAG.exec(line)
  if (!continued) return false
  return continued[1] === undefined ? !isUrlOrPathBelow(lines, index) : !isFlagBelow(lines, index)
}

/**
 * Whether a credential flag ending line `index` leaves its value to the next line: unless that line's first word is a
 * flag, or the flag stands alone above a line indented deeper, as help text describes a flag on the lines below it.
 */
function isEndingFlagValueBelow(lines: TextLines, index: number, line: string): boolean {
  return CREDENTIAL_FLAG_ENDING_LINE.test(line) && !isFlagBelow(lines, index) && !isFlagAboveItsDescription(lines, index, line)
}

/** Whether the next line below `index` that may hold a value starts with a flag. */
const isFlagBelow = (lines: TextLines, index: number): boolean => LINE_STARTING_WITH_A_FLAG.test(nextFilledLine(lines, index) ?? '')

/** Whether the first word of the next line below `index` that may hold a value, after its markers and any opening quote, is a URL or a path. */
function isUrlOrPathBelow(lines: TextLines, index: number): boolean {
  const below = nextFilledLine(lines, index)
  if (below === undefined) return false
  const valueStart = markersOf(below).length
  const opening = matchAt(OPENING_QUOTE, below, valueStart)
  return matchAt(URL_OR_PATH_USER_VALUE, below, valueStart + (opening?.[0].length ?? 0)) !== null
}

/** Whether a credential flag stands alone on line `index`, only indentation before it, above a line indented deeper. */
function isFlagAboveItsDescription(lines: TextLines, index: number, line: string): boolean {
  if (!CREDENTIAL_FLAG_ALONE.test(line)) return false
  const below = nextFilledLine(lines, index)
  return below !== undefined && indentationOf(below) > indentationOf(line)
}

const indentationOf = (line: string): number => blankRunEnd(line, 0, line.length)

/** Whether a line ends in a credential key's YAML node properties, a tag or an anchor, above their value indented deeper. */
const isNodePropertiesAboveTheirValue = (lines: TextLines, index: number, line: string): boolean =>
  CREDENTIAL_KEY_ENDING_IN_NODE_PROPERTIES.test(line) && isIndentedDeeperBelow(lines, index, markersOf(line).length)

/**
 * The rest of the quoted value of a line's last credential key, when the line opens that quote and never closes it,
 * and a line below closes it before the value ends unclosed: a quote no line closes is a word's apostrophe or a quote cut
 * short, as a log line's `token='abc` above a stack trace is, and leaves the lines below as written. A line whose quotes
 * pair among themselves, as a frame's `at it ('logs in')` does, closes none.
 */
function openQuoteCarryOf(lines: TextLines, index: number, line: string): QuotedCarry | undefined {
  const opening = quoteLeftOpenOn(line)
  if (opening === undefined) return undefined
  const value = indentedValueOf(lines, index)
  if (!isQuoteClosedBelow(lines, index, opening.quote, opening.escapes, value)) return undefined
  return { kind: 'quoted', quote: opening.quote, escapes: opening.escapes, ...value }
}

/** The quote opening the value of a line's last credential key, escaped by `escapes` backslashes, and where what it holds starts. */
type OpeningQuote = { quote: string; escapes: number; contentStart: number }

/** The quote opening the value of a line's last credential key, when the line never closes it, an apostrophe closing none. */
function quoteLeftOpenOn(line: string): OpeningQuote | undefined {
  if (!QUOTE_CHARACTER.test(line)) return undefined
  const key = credentialKeysOf(line).at(-1)
  if (key === undefined) return undefined
  const valueStart = key.separator === 'colon' ? startAfterNodeProperties(line, key.valueWordStart) : key.valueWordStart
  const match = matchAt(OPENING_QUOTE, line, valueStart)
  if (!match) return undefined
  const opening = { quote: match[2] ?? '', escapes: (match[1] ?? '').length, contentStart: valueStart + match[0].length }
  return closingQuoteAt(line, opening.contentStart, opening.quote, opening.escapes) === undefined ? opening : undefined
}

/**
 * A line whose last credential key's quote the lines below close, drawn with what that quote holds redacted from its
 * first apostrophe to the line's end: read alone, the line would end a value glued to more text at an apostrophe at the
 * next space or tab, but this value runs on to the lines below.
 */
function withOpenQuoteRedactedFromItsApostrophe(line: string): string {
  const opening = quoteLeftOpenOn(line)
  if (opening === undefined) return line
  const isKeyStart = keyStartTestOf(line)
  const apostrophe = quoteAt(line, opening, position => isApostropheAt(line, position, isKeyStart))
  return apostrophe === undefined ? line : withStretchRedacted(line, apostrophe, blankRunStart(line, line.length, apostrophe))
}

/** Where a block or quoted value that line `index` opens lies, as IndentedValue describes it. */
function indentedValueOf(lines: TextLines, index: number): IndentedValue {
  const isWithinKeyLine = isContinuedBelow(lines, index)
  const measuredLine = isWithinKeyLine ? index : firstLineOfItsLine(lines, index)
  return { keyIndentation: markersOf(lines[measuredLine] ?? '').length, isWithinKeyLine }
}

/** The first of the lines the escaped line breaks inside one line set apart that line `index` is one of. */
function firstLineOfItsLine(lines: TextLines, index: number): number {
  let first = index
  while (continuesLineAbove(lines, first)) first -= 1
  return first
}

/**
 * Whether line `index` lies inside a block or quoted value: indented deeper than the value's key, or, when the value is
 * not within its key's line, continuing the line above it past an escaped line break, as part of that line.
 */
function isInsideValue(lines: TextLines, index: number, value: IndentedValue): boolean {
  if (!value.isWithinKeyLine && continuesLineAbove(lines, index)) return true
  return depthBelowKeyOf(lines[index] ?? '') > value.keyIndentation
}

function depthBelowKeyOf(line: string, lineMarkers: LineMarkers = lineMarkersOf(line)): number {
  return lineMarkers.markers.length + (isEndMarkerDashADiffMarker(line, lineMarkers) ? 1 : 0)
}

/** Whether the first line below `index` that may hold a value lies inside the block or quoted value line `index` opens. */
function isValueInsideBelow(lines: TextLines, index: number, value: IndentedValue): boolean {
  for (let below = index + 1; below < lines.length; below += 1) {
    if (value.isWithinKeyLine && !continuesLineAbove(lines, below)) return false
    if (!holdsNoValue(lines[below] ?? '')) return isInsideValue(lines, below, value)
  }
  return false
}

/**
 * Whether a line below `index` closes `quote` escaped by `escapes` backslashes before the quoted value that line `index`
 * opens ends unclosed, as QuoteClosings reads which lines close it and where the value ends, within its key's line or
 * over the lines below.
 */
function isQuoteClosedBelow(lines: TextLines, index: number, quote: string, escapes: number, value: IndentedValue): boolean {
  const { valueEndsWithinLine, valueEndsOverLines, linesByQuote } = quoteClosingsOf(lines)
  const valueEnd = (value.isWithinKeyLine ? valueEndsWithinLine : valueEndsOverLines)[index] ?? lines.length
  const closingLine = firstAtOrAfter(linesByQuote.get(quoteGroup(quote, escapes)) ?? [], index + 1)
  return closingLine !== undefined && closingLine < valueEnd
}

/** Whether line `index` closes the quote a carry holds open, as QuoteClosings reads the lines closing it. */
function isQuoteClosedOn(lines: TextLines, index: number, carry: QuotedCarry): boolean {
  const closingLines = quoteClosingsOf(lines).linesByQuote.get(quoteGroup(carry.quote, carry.escapes)) ?? []
  return firstAtOrAfter(closingLines, index) === index
}

/**
 * Each text's quote closings, read on the first quote a line of it leaves open: one reading of every line, so that a
 * text of quotes left open costs time linear in its length however many lines each may close on.
 */
const quoteClosingsByText = new WeakMap<TextLines, QuoteClosings>()

function quoteClosingsOf(lines: TextLines): QuoteClosings {
  const known = quoteClosingsByText.get(lines)
  if (known !== undefined) return known
  const closings = readQuoteClosings(lines)
  quoteClosingsByText.set(lines, closings)
  return closings
}

/**
 * The quote closings of a text's lines, read in order once. A line break, not an escaped one, ends every value within a
 * line. Each line that may hold a value ends the open values above it measured as deep as it or deeper, or all of them
 * when it names a key: a line an escaped line break continues ends those within its line, measured by their own
 * indentations; any other line ends those over the lines below, measured by the indentations of the lines holding them.
 */
function readQuoteClosings(lines: TextLines): QuoteClosings {
  const valueEndsWithinLine = Array.from(lines, () => lines.length)
  const valueEndsOverLines = Array.from(lines, () => lines.length)
  const linesByQuote = new Map<string, number[]>()
  const openWithinLine: OpenValue[] = []
  const openOverLines: OpenValue[] = []
  let lineIndentation = 0
  lines.forEach((line, index) => {
    const isContinuation = continuesLineAbove(lines, index)
    if (!isContinuation) {
      endOpenValues(openWithinLine, valueEndsWithinLine, index, () => true)
      lineIndentation = markersOf(line).length
    }
    if (holdsNoValue(line)) return
    const lineMarkers = lineMarkersOf(line)
    const indentation = lineMarkers.markers.length
    const isKeyLine = !isValueLine(line, line.slice(indentation))
    const depth = depthBelowKeyOf(line, lineMarkers)
    const isEnded = (open: OpenValue): boolean => isKeyLine || open.indentation >= depth
    if (isContinuation) endOpenValues(openWithinLine, valueEndsWithinLine, index, isEnded)
    else endOpenValues(openOverLines, valueEndsOverLines, index, isEnded)
    openWithinLine.push({ index, indentation })
    openOverLines.push({ index, indentation: lineIndentation })
    for (const group of closingQuoteGroupsOf(line)) addUnderGroup(linesByQuote, group, index)
  })
  return { valueEndsWithinLine, valueEndsOverLines, linesByQuote }
}

/**
 * Ends at line `index` each open value, from the last, that `isEnded` takes: the open values' indentations rise from the
 * first to the last, so the first one kept keeps every one before it.
 */
function endOpenValues(openValues: OpenValue[], valueEnds: number[], index: number, isEnded: (open: OpenValue) => boolean): void {
  for (let open = openValues.at(-1); open !== undefined && isEnded(open); open = openValues.at(-1)) {
    valueEnds[open.index] = index
    openValues.pop()
  }
}

/** Adds `entry` to those listed under a quote's `group`. */
function addUnderGroup(byGroup: Map<string, number[]>, group: string, entry: number): void {
  const entries = byGroup.get(group)
  if (entries === undefined) byGroup.set(group, [entry])
  else entries.push(entry)
}

/**
 * The quotes a line closes when a line above left one of them open, as QuoteClosings reads them: none when the line's
 * quotes pair among themselves, else each standing on it an odd number of times.
 */
function closingQuoteGroupsOf(line: string): string[] {
  if (!QUOTE_CHARACTER.test(line)) return []
  const groups = quoteGroupsOf(line)
  return arePairedAmongThemselves(groups) ? [] : groupsStandingOddTimes(groups)
}

/** Each quote of a line but its apostrophes, in order, as its character and the count of backslashes right before it. */
function quoteGroupsOf(line: string): string[] {
  const isKeyStart = keyStartTestOf(line)
  const groups: string[] = []
  for (const position of quoteCharacterPositionsOf(line)) {
    const group = quoteGroupAt(line, position)
    if (group !== undefined && !isApostropheAt(line, position, isKeyStart)) groups.push(group)
  }
  return groups
}

/**
 * Whether quotes read in order pair among themselves: each quote outside a pair opens one, which the next quote of the
 * same character and escapes closes, any other quote between them part of what the pair holds.
 */
function arePairedAmongThemselves(groups: readonly string[]): boolean {
  let openGroup: string | undefined
  for (const group of groups) {
    if (openGroup === undefined) openGroup = group
    else if (group === openGroup) openGroup = undefined
  }
  return openGroup === undefined
}

/** The quotes standing an odd number of times among `groups`, each once. */
function groupsStandingOddTimes(groups: readonly string[]): string[] {
  const oddGroups = new Set<string>()
  for (const group of groups) if (!oddGroups.delete(group)) oddGroups.add(group)
  return [...oddGroups]
}

/** Where the text after the YAML node properties at `start` starts. */
function startAfterNodeProperties(line: string, start: number): number {
  let position = start
  for (let count = 0; count < MOST_NODE_PROPERTIES; count += 1) {
    const word = matchAt(NODE_PROPERTY_WORD, line, position)
    if (!word) return position
    position = blankRunEnd(line, position + word[0].length, line.length)
  }
  return position
}

/** Where the first `quote` at or after `start` stands that exactly `escapes` backslashes after `start` escape and that is no apostrophe, if any. */
function closingQuoteAt(line: string, start: number, quote: string, escapes: number): number | undefined {
  const isKeyStart = keyStartTestOf(line)
  return quoteAt(line, { quote, escapes, contentStart: start }, position => !isApostropheAt(line, position, isKeyStart))
}

/** Where the first quote of `opening`'s kind at or after where what it holds starts, escaped by exactly as many backslashes after that start, stands that `isWanted` takes, if any. */
function quoteAt(line: string, { quote, escapes, contentStart }: OpeningQuote, isWanted: (position: number) => boolean): number | undefined {
  for (let position = line.indexOf(quote, contentStart); position >= 0; position = line.indexOf(quote, position + 1)) {
    if (position - runStart(line, position, contentStart, isBackslash) === escapes && isWanted(position)) return position
  }
  return undefined
}

/**
 * A header whose value is a scheme word alone at the end of its line. When the next line that may hold a value holds
 * one, it is the credential: a known scheme stays drawn, and a word that names none is redacted too, since it may be
 * the credential itself. Otherwise the word is the header's value and is redacted.
 */
function schemeAloneStep(lines: TextLines, index: number, line: string, schemeStart: number, scheme: string): Step {
  const isCredentialBelow = hasValueBelow(lines, index)
  const shownScheme = isCredentialBelow && KNOWN_AUTHORIZATION_SCHEME.test(scheme) ? scheme : REDACTED
  return { drawn: [`${line.slice(0, schemeStart)}${shownScheme}${line.slice(schemeStart + scheme.length)}`], carry: isCredentialBelow ? { kind: 'credential' } : NO_CARRY }
}

/** The first line below `index` that may hold a value, if any. */
function nextFilledLine(lines: TextLines, index: number): string | undefined {
  for (let below = index + 1; below < lines.length; below += 1) {
    const line = lines[below] ?? ''
    if (!holdsNoValue(line)) return line
  }
  return undefined
}

function hasValueBelow(lines: TextLines, index: number): boolean {
  const { firstBelow, holdsValueByLine } = valueLinesBelowOf(lines)
  const below = firstValueLineBelow(lines, firstBelow, index)
  return below < lines.length && holdsValueAt(lines, holdsValueByLine, below)
}

type ValueLinesBelow = { firstBelow: Map<number, number>; holdsValueByLine: Map<number, boolean> }

// Each line of a text is walked past once and read for a value once: a line passing a value on can end in a scheme of
// its own, as a fence line ending in `Authorization: Bearer` does, and a run of them walked again from each would cost
// time quadratic in its length.
const valueLinesBelowByText = new WeakMap<TextLines, ValueLinesBelow>()

function valueLinesBelowOf(lines: TextLines): ValueLinesBelow {
  const known = valueLinesBelowByText.get(lines)
  if (known !== undefined) return known
  const valueLines = { firstBelow: new Map<number, number>(), holdsValueByLine: new Map<number, boolean>() }
  valueLinesBelowByText.set(lines, valueLines)
  return valueLines
}

function firstValueLineBelow(lines: TextLines, firstBelow: Map<number, number>, index: number): number {
  const walked: number[] = []
  let lineIndex = index
  while (!firstBelow.has(lineIndex) && lineIndex + 1 < lines.length && isPassedOver(lines[lineIndex + 1] ?? '')) {
    walked.push(lineIndex)
    lineIndex += 1
  }
  const found = firstBelow.get(lineIndex) ?? lineIndex + 1
  for (const walkedIndex of [...walked, lineIndex]) firstBelow.set(walkedIndex, found)
  return found
}

const isPassedOver = (line: string): boolean => holdsNoValue(line) || passesCredentialOnAsWritten(line)

function holdsValueAt(lines: TextLines, holdsValueByLine: Map<number, boolean>, index: number): boolean {
  const known = holdsValueByLine.get(index)
  if (known !== undefined) return known
  const holds = holdsCredential(lineBeforePrivateKey(lines[index] ?? ''))
  holdsValueByLine.set(index, holds)
  return holds
}

// A block marker or a fence's info string that may be the credential holds it, whatever the rest of the line holds.
function holdsCredential(line: string): boolean {
  const reading = carriedValueReadingOf(line, 'credential')
  return reading.possibleValues.length > 0 || holdsValueAsRead(line, reading)
}

function holdsValueAsRead(line: string, { valueStart, passesValueOn }: CarriedValueReading): boolean {
  return !passesValueOn && !DIFF_HINT_LINE.test(line) && isValueLine(line, line.slice(valueStart))
}

function lineBeforePrivateKey(line: string): string {
  const begin = PRIVATE_KEY_BEGIN.exec(line)
  return begin === null ? line : line.slice(0, begin.index)
}

/** Whether the next line below `index` that may hold a value is indented deeper than `indentation`. */
function isIndentedDeeperBelow(lines: TextLines, index: number, indentation: number): boolean {
  const below = nextFilledLine(lines, index)
  return below !== undefined && markersOf(below).length > indentation
}

/**
 * A credential key's block scalar header. When the next line that may hold a value lies inside the block, that line
 * starts the value and the header stays drawn. Otherwise words read as a tag or an anchor may be the value itself: they
 * are redacted and leave the line below nothing, as a Markdown table row's cell ending in `|` leaves the next row nothing.
 */
function blockHeaderStep(lines: TextLines, index: number, line: string, properties: string): Step {
  const block: BlockCarry = { kind: 'block', ...indentedValueOf(lines, index), hasLines: false, isPrivateKeyOpen: false }
  if (properties === '' || isValueInsideBelow(lines, index, block)) return { drawn: [line], carry: block }
  return { drawn: [line.replace(CREDENTIAL_BLOCK_SCALARS, redactedBlockHeader)], carry: isPrivateKeyInsideBelow(lines, index, block) ? block : NO_CARRY }
}

/**
 * A block scalar header alone on the line below its credential key, after `indentation` characters of markers and
 * blanks: the block's lines are those inside it as it lies below this line. With none, node properties before it may be
 * the value itself and are redacted.
 */
function blockIndicatorStep(lines: TextLines, index: number, line: string, indentation: number, properties: string): Step {
  const block: BlockCarry = { kind: 'block', ...indentedValueOf(lines, index), hasLines: false, isPrivateKeyOpen: false }
  if (properties === '' || isValueInsideBelow(lines, index, block)) return { drawn: [line], carry: block }
  const drawn = `${line.slice(0, indentation)}${redactedProperties(properties)}${line.slice(indentation + properties.length)}`
  return { drawn: [drawn], carry: isPrivateKeyInsideBelow(lines, index, block) ? block : NO_CARRY }
}

// A private key's BEGIN line, its first dash read as the `-` a diff prints before a removed line, may lie inside a
// block that holds no line otherwise: the block then holds the key.
function isPrivateKeyInsideBelow(lines: TextLines, index: number, block: BlockCarry): boolean {
  const below = nextFilledLine(lines, index)
  return below !== undefined && isPrivateKeyLineInsideByItsDash(below, block)
}

/**
 * A line a value is expected on: its value redacted after its markers and Markdown block markers when it holds one, a
 * line continuation alone, block markers alone, a code fence, a setext underline or a thematic break passing the value
 * on and a block scalar header alone leaving it to the block below. Whatever the line holds, what before the value's
 * start may be the value itself is redacted. A line naming a key of its own, or holding nothing before a private key's
 * BEGIN marker, is then read as any line is. A value before a BEGIN marker ends at that marker.
 */
function valueLineStep(lines: TextLines, index: number, kind: ValueKind, alsoKind?: ValueKind): Step {
  const line = lines[index] ?? ''
  const valueLine = lineBeforePrivateKey(line)
  const reading = carriedValueReadingOf(valueLine, kind)
  const marked = markedValueLineOf(valueLine, reading)
  const privateKey = line.slice(valueLine.length)
  const kinds = alsoKind === undefined ? [kind] : [kind, alsoKind]
  if (privateKey === '' && reading.passesValueOn) return { drawn: [marked.line], carry: { kind, alsoKind: alsoKind ?? kindOfOwnValueBelow(lines, index, kind) } }
  if (!holdsValueAsRead(valueLine, reading)) return keyLineStep(lines, index, `${marked.line}${privateKey}`)
  if (privateKey !== '') return valueBeforePrivateKeyStep(lines, index, kind, drawnValueLineOf(valueLine, reading, kinds), privateKey)
  const text = line.slice(reading.valueStart)
  if (LINE_CONTINUATION_ALONE.test(text)) return { drawn: [marked.line], carry: { kind, alsoKind } }
  const blockScalar = kind === 'assignment' ? BLOCK_SCALAR_HEADER_ALONE.exec(text) : null
  if (blockScalar) return blockIndicatorStep(lines, index, marked.line, marked.valueStart, blockScalar[1] ?? '')
  const scheme = kind === 'header' && alsoKind === undefined && reading.joinedValueStart === undefined ? SCHEME_ALONE.exec(text) : null
  if (scheme) return schemeAloneStep(lines, index, marked.line, marked.valueStart + (scheme[1] ?? '').length, scheme[2] ?? '')
  return consumedValueStep(lines, index, drawnValueLineOf(valueLine, reading, kinds), kind)
}

// A line passing a value on whose own text ends in a scheme, a header or a key, as a fence's info string may, leaves the
// line below that value too.
function kindOfOwnValueBelow(lines: TextLines, index: number, kind: ValueKind): ValueKind | undefined {
  const ownKind = valueKindOf(carryOfRedactedEnding(lines, index))
  return ownKind === kind ? undefined : ownKind
}

function valueKindOf(carry: Carry): ValueKind | undefined {
  return carry.kind === 'credential' || carry.kind === 'header' || carry.kind === 'assignment' ? carry.kind : undefined
}

// A value line is drawn with what each kind of value it holds redacts. An Authorization value is read from the value's
// start and from the first block marker a soft blank joins to what follows, which may start its first word.
function drawnValueLineOf(valueLine: string, reading: CarriedValueReading, kinds: readonly ValueKind[]): string {
  const redactions = kinds.flatMap(kind => kind === 'header' ? headerValueRedactionsOf(valueLine, reading) : carriedValueRedactionsOf(valueLine, reading))
  return withRedactions(valueLine, joinedRedactions([...reading.possibleValues, ...redactions]))
}

function headerValueRedactionsOf(valueLine: string, { valueStart, joinedValueStart }: CarriedValueReading): Redaction[] {
  const starts = joinedValueStart === undefined ? [valueStart] : [valueStart, joinedValueStart]
  return starts.flatMap(start => headerValueRedactionsFrom(valueLine, start))
}

// A carried value is read on its line with what before its start may be the value drawn as marks, as the line is drawn,
// and its redactions are then placed on the line as written.
function carriedValueRedactionsOf(valueLine: string, { valueStart, possibleValues }: CarriedValueReading): Redaction[] {
  const head = withRedactions(valueLine.slice(0, valueStart), possibleValues.filter(({ end }) => end <= valueStart))
  const shift = head.length - valueStart
  return carriedValueRedactions(`${head}${valueLine.slice(valueStart)}`, head.length)
    .filter(({ start }) => start >= head.length)
    .map(({ start, end }) => ({ start: start - shift, end: end - shift }))
}

// A diff side whose value line opens a private key leaves the key's body that value's counterpart, which the first line
// of the other side after the END line may hold.
function valueBeforePrivateKeyStep(lines: TextLines, index: number, kind: ValueKind, drawnValue: string, privateKey: string): Step {
  const step = consumedValueStep(lines, index, `${drawnValue}${privateKey}`, kind)
  const side = diffSideOf(lines[index] ?? '')
  if (step.carry.kind !== 'private-key' || side === undefined) return step
  return { drawn: step.drawn, carry: { ...step.carry, valueToCome: { kind: 'replaced-value', valueKind: kind, awaitedSide: otherSideOf(side) } } }
}

/**
 * A line whose value a carry took, drawn as `drawnLine`, read again as a key line for what it leaves the next line; an
 * ending that redacting its value redacted too is read from the line as written. A line of one side of a diff that
 * leaves nothing leaves the value to come: the first line of the other side may hold the credential's counterpart, as
 * the `+` line replacing a `-` line does, or the `-` line below a shorter `+` block that difflib prints first.
 */
function consumedValueStep(lines: TextLines, index: number, drawnLine: string, kind: ValueKind): Step {
  const step = keyLineStep(lines, index, drawnLine)
  if (step.carry.kind !== 'none') return step
  const endingCarry = carryOfRedactedEnding(lines, index)
  if (endingCarry.kind !== 'none') return { drawn: step.drawn, carry: endingCarry }
  const side = diffSideOf(drawnLine) ?? diffSideOf(lines[index] ?? '')
  if (side === undefined) return step
  return { drawn: step.drawn, carry: { kind: 'replaced-value', valueKind: kind, awaitedSide: otherSideOf(side) } }
}

/**
 * What a line a carry took the value of leaves the next line through an ending that redacting its value redacts on
 * the same reading, read from the line as written: a word no known scheme names alone after an Authorization header,
 * or what the line leaves the next as a key line, the value it took being a scheme word, a credential key or a
 * credential flag that ends it, or a credential key's YAML node properties.
 */
function carryOfRedactedEnding(lines: TextLines, index: number): Carry {
  const line = lines[index] ?? ''
  if (!CARRY_WORDS.test(line)) return NO_CARRY
  if (AUTHORIZATION_SCHEME_ENDING_LINE.test(line)) return hasValueBelow(lines, index) ? { kind: 'credential' } : NO_CARRY
  return carryOf(lines, index, line)
}

/** The side of a diff a line's marker puts it on, if any. */
function diffSideOf(line: string): DiffSide | undefined {
  const marker = diffMarkerOf(line)
  if (marker === '+' || marker === '-') return marker
  return isEndMarkerDashADiffMarker(line) ? '-' : undefined
}

const otherSideOf = (side: DiffSide): DiffSide => side === '-' ? '+' : '-'

/**
 * A line after a line of one side of a diff that held a value: the first line of the other side is read for the
 * value's counterpart as that line was, and leaves no value to come after it. The other lines of the same side are read
 * as any line is, and keep the value to come unless one leaves a value of its own; any other line ends the change and is
 * read as any line is.
 */
function replacedValueLineStep(lines: TextLines, index: number, carry: ReplacedValueCarry): Step | undefined {
  const line = lines[index] ?? ''
  const side = diffSideOf(line)
  if (side === carry.awaitedSide) return withNoValueToCome(valueLineStep(lines, index, carry.valueKind))
  if (side === undefined) return undefined
  const step = keyLineStep(lines, index, line)
  return step.carry.kind === 'none' ? { drawn: step.drawn, carry } : step
}

/** A step that took the counterpart of a replaced value: the change it ends holds no third value. */
function withNoValueToCome(step: Step | undefined): Step | undefined {
  return step?.carry.kind === 'replaced-value' ? { drawn: step.drawn, carry: NO_CARRY } : step
}

// An Authorization value from `start` on the line below its header is read as it is on the header's own line, with
// the secret shapes and credential keys of that text, so a word it takes for its credential, as `DB_PASSWORD=`, hides
// no value. Its keys are read from the delimiter opening the value's table cell, if one does, so a credential flag
// that cell holds alone takes the next cell for its value.
function headerValueRedactionsFrom(line: string, start: number): Redaction[] {
  const text = line.slice(start)
  const keysStart = cellOpeningBefore(line, start, 0) ?? start
  return [
    ...redactionsPlacedAt(start, [...headerValueAtStartRedactions(text), ...secretShapeRedactions(text)]),
    ...redactionsPlacedAt(keysStart, credentialRedactionsOfLine(line.slice(keysStart))),
  ]
}

/** Redactions of a text starting at `offset` in a line, placed on that line. */
const redactionsPlacedAt = (offset: number, redactions: readonly Redaction[]): Redaction[] =>
  redactions.map(({ start, end }) => ({ start: offset + start, end: offset + end }))

/**
 * A line below a credential key whose quoted value that key's line left open: while it lies inside the value, its text
 * after its markers is redacted up to the closing quote when it is the line closing the value, or, as on one line, up
 * to the blanks before a word a credential key opens ahead of that quote, or that a definition list's term ending a
 * line the quote does not close opens, or before the table cell delimiter opening that word's cell; what follows is
 * then read as any line is. A line outside the value ends it and is read as any line is.
 */
function quotedLineStep(lines: TextLines, index: number, carry: QuotedCarry): Step | undefined {
  if (!isInsideValue(lines, index, carry)) return undefined
  const line = lines[index] ?? ''
  const valueStart = markersOf(line).length
  const closingQuote = isQuoteClosedOn(lines, index, carry) ? closingQuoteAt(line, valueStart, carry.quote, carry.escapes) : undefined
  const contentEnd = closingQuote === undefined ? line.length : closingQuote - carry.escapes
  const keyWordStart = firstKeyWordStart(line, valueStart, contentEnd) ?? (closingQuote === undefined ? termWordStart(lines, index, valueStart) : undefined)
  if (keyWordStart !== undefined) {
    const keyCellStart = cellOpeningBefore(line, keyWordStart, valueStart) ?? keyWordStart
    return keyLineStep(lines, index, withStretchRedacted(line, valueStart, blankRunStart(line, keyCellStart, valueStart)))
  }
  if (closingQuote === undefined) return { drawn: [withStretchRedacted(line, valueStart, line.length)], carry }
  return keyLineStep(lines, index, withStretchRedacted(line, valueStart, contentEnd))
}

/**
 * Where the first word that a credential key opens starts, its opening characters and elements included, when that key
 * starts before `end`, reaches past `start`, and its word starts at or before `start`, as a flag whose first dash reads
 * as a diff marker does, or after a blank.
 */
function firstKeyWordStart(line: string, start: number, end: number): number | undefined {
  for (const key of matchesOf(CREDENTIAL_KEYS, line)) {
    if (key.index >= end) return undefined
    if (key.index + key[0].length <= start) continue
    const wordStart = keyOpeningRunStart(line, key.index, 0)
    if (wordStart <= start || isBlank(line[wordStart - 1])) return wordStart
  }
  return undefined
}

/**
 * Where the word of a definition list's term ending line `index` above its definition starts, its opening characters
 * and elements included, when it starts at or before `start` or after a blank.
 */
function termWordStart(lines: TextLines, index: number, start: number): number | undefined {
  const line = lines[index] ?? ''
  const termStart = termAboveItsDefinitionStart(lines, index, line)
  if (termStart === undefined) return undefined
  const wordStart = keyOpeningRunStart(line, termStart, 0)
  return wordStart <= start || isBlank(line[wordStart - 1]) ? wordStart : undefined
}

/** `line` with its characters from `start` up to `end` drawn as one REDACTED, or as it is when none stand there. */
const withStretchRedacted = (line: string, start: number, end: number): string => end > start ? `${line.slice(0, start)}${REDACTED}${line.slice(end)}` : line

/** What of a header's value at the start of `text`, after an opening quote, is its credential. */
function headerValueAtStartRedactions(text: string): Redaction[] {
  const value = HEADER_VALUE_AT_START.exec(text)
  if (!value) return []
  const [, quote = '', first = '', blanks, second = ''] = value
  return headerValueRedactions(quote.length, first, blanks, withoutClosingEscapes(second, text, value[0].length))
}

/**
 * A line below a credential's block scalar header that may hold a value: redacted after its markers and indentation
 * when it lies inside the block, or a private key a line inside it left open has not yet ended. The block ends at the
 * first line outside it, which is then read as any line is, unless no line lay inside: that line is then the value, as
 * it is below a key alone.
 */
function blockLineStep(lines: TextLines, index: number, carry: BlockCarry): Step | undefined {
  const line = lines[index] ?? ''
  if (!carry.isPrivateKeyOpen && !isInsideValue(lines, index, carry)) return lineOutsideBlockStep(lines, index, line, carry)
  const isPrivateKeyOpen = isPrivateKeyOpenAfter(line, carry.isPrivateKeyOpen)
  const valueBelow = valueKindLeftBelow(lines, index, line) ?? valueKindPassedOn(line, carry.valueBelow)
  return { drawn: [`${markersOf(line)}${REDACTED}`], carry: { ...carry, hasLines: true, isPrivateKeyOpen, valueBelow } }
}

// A block's line naming a key that ends it is also read as a key line, as a Markdown list may write `- password:` below
// a block header: the first line outside the block is then that key's value.
function valueKindLeftBelow(lines: TextLines, index: number, line: string): ValueKind | undefined {
  return CARRY_WORDS.test(line) ? valueKindOf(carryOf(lines, index, line)) : undefined
}

/**
 * The kind of the value a block's line above left below, when `line` passes it on as a value's line would, as a line of
 * syntax alone or a fence does: the first line outside the block is then still that value.
 */
const valueKindPassedOn = (line: string, kind: ValueKind | undefined): ValueKind | undefined =>
  kind !== undefined && carriedValueReadingOf(line, kind).passesValueOn ? kind : undefined

// A private key's BEGIN line outside a block, its first dash read as the `-` a diff prints before a removed line, may
// lie inside it: a key it opens is read with the block going on from its END line, and a line opening none is the
// block's.
function lineOutsideBlockStep(lines: TextLines, index: number, line: string, carry: BlockCarry): Step | undefined {
  const valueKind = carry.hasLines ? carry.valueBelow : 'assignment'
  if (!isPrivateKeyLineInsideByItsDash(line, carry)) return valueKind === undefined ? undefined : valueLineStep(lines, index, valueKind)
  const step = valueKind === undefined ? keyLineStep(lines, index, line) : valueLineStep(lines, index, valueKind)
  const block: BlockCarry = { ...carry, hasLines: true }
  if (step.carry.kind === 'private-key') return { drawn: step.drawn, carry: { ...step.carry, block } }
  return { drawn: [`${markersOf(line)}${REDACTED}`], carry: block }
}

function isPrivateKeyLineInsideByItsDash(line: string, block: BlockCarry): boolean {
  const { markers, diffMarker } = lineMarkersOf(line)
  return diffMarker === undefined && matchAt(PRIVATE_KEY_MARKER_AT, line, markers.length) !== null && markers.length + 1 > block.keyIndentation
}

function isPrivateKeyOpenAfter(line: string, isOpenBefore: boolean): boolean {
  if (!isOpenBefore) return privateKeysOfLine(line)?.isOpen === true
  const end = PRIVATE_KEY_END.exec(line)
  return end === null || privateKeysOfLine(line.slice(end.index + end[0].length))?.isOpen === true
}

/**
 * A line's private keys, read in order from its first BEGIN marker: each key the line closes redacted up to its END
 * marker, and a BEGIN marker after an END marker starting a new key, as two keys written with no line break between
 * them do. Open when the line leaves its last key's body to the lines below, the line then drawn up to that key's BEGIN
 * marker. Undefined for a line holding no BEGIN marker. Each search starts where the one before it stopped, so the line
 * is read once.
 */
function privateKeysOfLine(line: string): { drawn: string; isOpen: boolean } | undefined {
  const parts: string[] = []
  let keptFrom = 0
  for (let begin = matchFrom(PRIVATE_KEY_BEGINS, line, 0); begin !== null; begin = matchFrom(PRIVATE_KEY_BEGINS, line, keptFrom + 1)) {
    const bodyStart = begin.index + begin[0].length
    parts.push(line.slice(keptFrom, bodyStart))
    const end = matchFrom(PRIVATE_KEY_ENDS, line, bodyStart)
    if (end === null) return { drawn: parts.join(''), isOpen: true }
    parts.push(REDACTED)
    keptFrom = end.index
  }
  if (parts.length === 0) return undefined
  parts.push(line.slice(keptFrom))
  return { drawn: parts.join(''), isOpen: false }
}

/**
 * A line whose last private key the lines below go on with, drawn as `head`, up to that key's BEGIN marker: the key
 * redacted to its END line, or to the end of the text when none follows, its body becoming one line holding the mark.
 */
function openPrivateKeyStep(lines: TextLines, index: number, head: string): Step {
  if (index === lines.length - 1) return { drawn: [`${head}${REDACTED}`], carry: NO_CARRY }
  return { drawn: [head, REDACTED], carry: PRIVATE_KEY_BODY }
}

/**
 * A line of a private key's body: drawn as none up to its END line, which is drawn from the END marker on and read as a
 * key line, so what follows the marker on that line, another key or a scheme or key ending the line, is read too. An
 * END line that leaves nothing leaves the counterpart of a value its BEGIN line's side of a diff held. An END line
 * inside the block a key lies in has what follows its marker redacted as that block's, and leaves the block.
 */
function privateKeyBodyStep(lines: TextLines, index: number, line: string, body: PrivateKeyCarry): Step {
  const end = PRIVATE_KEY_END.exec(line)
  if (!end) return { drawn: [], carry: body }
  if (body.block !== undefined && isInsideValue(lines, index, body.block)) {
    const endLine = line.slice(end.index)
    return { drawn: [endLineInsideBlockOf(endLine, end[0].length)], carry: { ...body.block, valueBelow: valueKindLeftBelow(lines, index, endLine) } }
  }
  const step = keyLineStep(lines, index, line.slice(end.index))
  return step.carry.kind === 'none' && body.valueToCome ? { drawn: step.drawn, carry: body.valueToCome } : step
}

// What follows the END marker on a line inside a block is the block's, but for the quotes and backslashes closing the
// line, as a JSON string holding the block closes.
function endLineInsideBlockOf(fromMarker: string, markerLength: number): string {
  const restStart = blankRunEnd(fromMarker, markerLength, fromMarker.length)
  const restEnd = runStart(fromMarker, fromMarker.length, restStart, isClosingTheLine)
  return withStretchRedacted(fromMarker, restStart, restEnd)
}

const isClosingTheLine = (character: string | undefined): boolean => isBlank(character) || isBackslash(character) || QUOTE_CHARACTERS.has(character ?? '')

/** The first match of the global `pattern` at or after `position`, if any. */
function matchFrom(pattern: RegExp, text: string, position: number): RegExpExecArray | null {
  pattern.lastIndex = position
  return pattern.exec(text)
}

/**
 * A text as a terminal draws it, its tabs and line breaks kept: escape sequences, controls and invisible characters
 * dropped, each run of other breaks within a line a space, each character that may draw blank a SOFT_BLANK,
 * compatibility forms folded to the characters they stand for, and each blank the folding leaves carrying combining
 * marks a SOFT_BLANK. Each pass reads the whole text once.
 */
function drawnText(text: string): string {
  if (TEXT_DRAWN_AS_WRITTEN.test(text)) return text
  return text
    .replace(ESCAPE_SEQUENCES, '')
    .replace(BREAKS_WITHIN_A_LINE, ' ')
    .replace(CONTROL_CHARACTERS, '')
    .replace(INVISIBLE_CHARACTERS, '')
    .replace(BLANKS_DRAWN_AS_SPACE, SOFT_BLANK)
    .normalize('NFKC')
    .replace(BLANKS_CARRYING_MARKS, SOFT_BLANK)
}

/** A text's lines: split at each `\n` when it holds no `\r`, which a plain search finds, else at each of LINE_BREAKS. */
const physicalLinesOf = (text: string): string[] => text.includes('\r') ? text.split(LINE_BREAKS) : text.split('\n')

/**
 * How many times a text is read before one still changing is settled. A reading only turns drawn text into marks, and
 * a mark may change how the next reading bounds a value: one covering a closing quote leaves that quote open.
 */
const MOST_REDACTION_PASSES = 3

/**
 * `text` with the value of every secret shape replaced by REDACTED: PEM private key blocks, Authorization values,
 * Bearer and ApiKey credentials, quoted or not, URL userinfo, credential assignments and flags (a YAML block scalar's
 * lines, a table's next cell and a list's next element among them), the password of a user flag, and the Anthropic,
 * Stripe, Google, GitHub, Slack, AWS and JWT token families. A credential may stand on the line after its scheme, key
 * or flag, or after a private key's END marker on its line, and before a BEGIN marker there, behind pytest's or a
 * diff's markers, on both sides of a diff's change in either order, after a line continuation or a line break JSON
 * escapes, or inside a quote its key's line left open, on the lines indented deeper up to the one closing it. A private
 * key may start right below a block scalar header, or inside the block with its body and END lines not indented. A key
 * may carry emphasis, strikethrough or inline HTML elements around it or its separator, as `**Password:** hunter2`,
 * `~~token:~~ abc` or `<b>Password:</b> hunter2` writes it, or end its line as a definition list's term above its
 * definition, and a token or a scheme may stand after a `_`, as `__sk-ant-…__` writes it. A credential on the line
 * after its scheme or key may follow Markdown's block markers or a definition's `:` there, and code fence, HTML tag,
 * alert marker, setext underline and thematic break lines between them behind any block quote prefix, as a report
 * writes `Password:`, then a fenced block holding the value; a list item's number or letter, a block quote's `>` glued
 * to it, a done task's box, a fence's info string, a line of tags or an alert's marker, or block markers a soft blank
 * joins to the value there, which may be the value itself, is redacted too, and so is what a comment after a block
 * scalar header there holds. Text holding none comes back unchanged; text holding one comes back in its drawn form,
 * every character a terminal would not draw already gone. Redacting the result again gives the same text: the text is
 * read again, at most MOST_REDACTION_PASSES times in all, until a reading changes nothing, and a text still changing on
 * the last reading is settled by redacting more.
 */
export function redactSecrets(text: string): string {
  let previous = text
  let current = redactedOnce(text)
  for (let pass = 1; pass < MOST_REDACTION_PASSES && current !== previous; pass += 1) {
    previous = current
    current = redactedOnce(current)
  }
  return current === previous ? current : settledByRedactingMore(previous, current)
}

function redactedOnce(text: string): string {
  const drawnLines = physicalLinesOf(drawnText(text))
  const redacted = redactedShapesAndKeys(redactedLines(logicalLinesOf(drawnLines)))
  if (redacted === drawnLines.join('\n')) return text
  return redacted.replace(SOFT_BLANKS, ' ')
}

/**
 * The text of the last reading, which changed the reading before it, settled so that no reading changes it: each line
 * the last reading changed drawn as one mark, or, when a reading would still change that, the whole text as one mark.
 */
function settledByRedactingMore(previous: string, current: string): string {
  const previousLines = previous.split('\n')
  const lines = current.split('\n')
  if (lines.length !== previousLines.length) return REDACTED
  const settled = lines.map((line, index) => line === previousLines[index] ? line : REDACTED).join('\n')
  return redactedOnce(settled) === settled ? settled : REDACTED
}

/**
 * A one-row field as the deck draws it: redacted as written, so a value its line breaks set apart is caught, then each
 * run of line breaks and tabs made one space and redacted again, so a value they hid from its key is caught too. A
 * redacted text holding no line break or tab is that row as it stands: redacting it again gives the same text.
 */
export function redactedLine(text: string): string {
  const redacted = redactSecrets(text)
  const row = redacted.replace(LINE_BREAK_RUNS, ' ')
  return row === redacted ? redacted : redactSecrets(row)
}
