// The crafted texts of the redaction tests, read as inputs by redact.test.ts and timed by redact-growth.test.ts and
// redact-budgets.test.ts: the crafted classes built to make a pattern or a line by line reading backtrack, each for any
// size, inline elements, lines of syntax alone, block quote markers, list item letters, definition lists and character
// references among them, the blanks and escapes they are built of, a line of JSON pairs ending in a secret, and the
// plain readers of run text.
import { REDACTED, redactedLine, redactSecrets } from '../../deck/redact.ts'
import { plainDocumentLines } from '../../deck/view.tsx'

/** A crafted class: what it holds, and its text built for `size` characters. */
export type CraftedClass = readonly [what: string, build: (size: number) => string]

/** A blank JavaScript's `\s` matches that NFKC keeps as it is, and a terminal draws as a space. */
export const OGHAM_SPACE_MARK = '\u{1680}'
/** A character no `\s` matches that a terminal draws as a space. */
export const BRAILLE_PATTERN_BLANK = '\u{2800}'
/** Blanks NFKC turns into a space. */
export const NO_BREAK_SPACE = '\u{a0}'
export const IDEOGRAPHIC_SPACE = '\u{3000}'


export const backslashes = (count: number): string => '\\'.repeat(count)

export const FENCE = '```'

export const MEBIBYTE = 1024 * 1024

/** `size` characters of 64-character lines, each `lineText` padded with spaces. */
const linesOf = (lineText: string, size: number): string => `${lineText.padEnd(63)}\n`.repeat(size / 64)
/** `size` characters of 64-character lines, each of `lineTexts` in turn padded with spaces. */
const linesEachOf = (lineTexts: readonly string[], size: number): string => lineTexts.map(lineText => `${lineText.padEnd(63)}\n`).join('').repeat(size / (64 * lineTexts.length))
const spaces = (count: number): string => ' '.repeat(count)
const tabs = (count: number): string => '\t'.repeat(count)

/** One line of each kind built to make a pattern backtrack, each built for any size, that holds no secret. */
export const CRAFTED: readonly CraftedClass[] = [
  ['dotted words, read as a URL scheme', size => 'a.'.repeat(size / 2)],
  ['dash-joined words', size => 'aB-'.repeat(size / 3)],
  ['one key word repeated', size => 'token'.repeat(size / 5)],
  ['dashes, read as a PEM boundary', size => '-'.repeat(size)],
  ['JWT headers joined by dashes', size => 'eyJ-'.repeat(size / 4)],
  ['words in typographic quotes', size => '“token” '.repeat(size / 8)],
  ['user flags with no password', size => '-u a '.repeat(size / 5)],
  ['backslashes before a quote', size => `password ${backslashes(size)}"`],
  ['user flags joined by no-break spaces', size => `-u${NO_BREAK_SPACE}`.repeat(size / 3)],
  ['long user flags joined by no-break spaces', size => `--user${NO_BREAK_SPACE}`.repeat(size / 7)],
  ['long user flags joined by `=`', size => '--user='.repeat(size / 7)],
  ['Authorization heads one after another', size => 'Authorization: '.repeat(size / 15)],
  ['spacing diacritics', size => '\u{b4}'.repeat(size)],
  ['words in guillemets', size => '«token» '.repeat(size / 8)],
  ['words in single guillemets', size => '‹token› '.repeat(size / 8)],
  ['credential flags each before a short flag', size => '--token -x '.repeat(size / 11)],
  ['`--no-` flags one after another', size => '--no-token '.repeat(size / 11)],
  ['credential flags each before a long flag holding `=`', size => '--token --a.b=c '.repeat(size / 16)],
  ['user flags before paths', size => '-U a/b:c '.repeat(size / 9)],
  ['quoted credential flags each before a flag, as a list', size => '\'--token\', \'--verbose\', '.repeat(size / 24)],
  ['star runs between key names and no separator', size => 'password***'.repeat(size / 11)],
  ['a run of `_` between a key name and its colon', size => `token${'_'.repeat(size)}:`],
  ['underscores alone', size => '_'.repeat(size)],
  ['token prefixes between underscores', size => '_ghp_'.repeat(size / 5)],
  ['JWT headers joined by underscores', size => '_eyJ'.repeat(size / 4)],
  ['JWT headers each after a word and an underscore', size => 'x_eyJ'.repeat(size / 5)],
  ['strikethrough runs between key names and no separator', size => 'password~~~'.repeat(size / 11)],
  ['scheme words inside snake_case names, on one line', size => 'a_bearer x '.repeat(size / 11)],
  ['header names inside snake_case names, on one line', size => 'a__authorization: x '.repeat(size / 20)],
  ['inline elements closing after key names and no separator', size => 'password</b></i></u>'.repeat(size / 20)],
  ['inline elements opening before one key name', size => `${'<b>'.repeat(size / 3)}token`],
  ['alert markers one after another', size => '> [!NOTE] '.repeat(size / 10)],
  ['list item letters one after another', size => 'a) '.repeat(size / 3)],
  ['roman numerals one after another', size => 'xxxviii. '.repeat(size / 9)],
  ['named references one after another', size => '&lowbar;'.repeat(size / 8)],
  ['block quote markers glued to tags one after another', size => '><details>'.repeat(size / 10)],
  ['block quote markers glued to list item numbers one after another', size => '>1. '.repeat(size / 4)],
  ['an ampersand before a long name', size => `&${'a'.repeat(size - 1)}`],
]

/** Texts of each kind built to make a pattern or the line by line reading backtrack, each built for any size. */
export const CRAFTED_LINES: readonly CraftedClass[] = [
  ['schemes alone on their lines', size => linesOf('Authorization: Bearer', size)],
  ['header values alone on their lines', size => linesOf('Authorization: x', size)],
  ['a header name after a scheme', size => `Authorization: Bearer\n${'a'.repeat(size)}:`],
  ['block scalar headers', size => linesOf('token: |', size)],
  ['tagged block scalar headers with nothing below', size => linesOf('token: &pw !!str |', size)],
  ['values behind tags and anchors', size => linesOf('password: &pw !a x', size)],
  ['marked values before a second credential key', size => linesOf('password: !Qx7#a token: x', size)],
  ['a marked value before one key word repeated', size => `password: !a ${'token'.repeat(size / 5)}`],
  ['a marked value before one key word repeated, then a separator', size => `password: !a ${'token'.repeat(size / 5)}: x`],
  ['blank lines after a block scalar header', size => `token: |\n${linesOf('', size)}`],
  ['blank lines after a scheme', size => `Authorization: Bearer\n${'\n'.repeat(size)}x`],
  ['one long block scalar', size => `token: |\n${linesOf(`  ${'a'.repeat(61)}`, size)}`],
  ['tagged values before keys a bracket opens, on one line', size => 'password: !Qx7#a (token: x) '.repeat(size / 28)],
  ['quotes left open before the next key, on one line', size => 'token: "a '.repeat(size / 10)],
  ['key-looking values, on one line', size => 'pwd= '.repeat(size / 5)],
  ['tag words before keys, on one line', size => 'password: !a !b '.repeat(size / 16)],
  ['opening characters before a key', size => `password: x ${'('.repeat(size)}token: y`],
  ['key-looking words inside one value', size => `password: ${'a+token='.repeat(size / 8)} next`],
  ['key-looking words inside one value after a long blank run', size => `password:${spaces(size / 2)}${'a+token='.repeat(size / 16)}`],
  ['a dotted key name before its separator', size => `${'a.'.repeat(size / 2)}token=x`],
  ['a long flag name', size => `--${'a'.repeat(size)}token x`],
  ['credential flags one after another', size => '--token '.repeat(size / 8)],
  ['quotes escaped at every depth before keys', size => Array.from({ length: size / 16 }, (_, index) => `pwd= ${backslashes(index % 17)}"`).join(' ')],
  ['escaped quotes inside one quoted value', size => `password: "${'\\"a'.repeat(size / 3)}`],
  ['Authorization headers before two plain words', size => linesOf('Authorization: when this', size)],
  ['padded tokens on the line after a scheme', size => 'Bearer\nabcPwDdef==\n'.repeat(size / 19)],
  ['non-ASCII two-character lines', size => `\u{e9}${NO_BREAK_SPACE}\n`.repeat(size / 3)],
  ['an escape sequence before alternating tabs', size => `\u{1b}[0m${'a\t'.repeat(size / 2)}`],
  ['quotes of every depth and kind left open before keys, on one line', size => Array.from({ length: size / 16 }, (_, index) => `pwd=${backslashes(index % 17)}${'"\'`'[index % 3]}a&`).join('')],
  ['credential flags whose values end in base64 padding', size => '--token pwd== '.repeat(size / 14)],
  ['marks before keys a bracket opens, on one line', size => `password: ${`${REDACTED}(token=`.repeat(size / 17)}`],
  ['keys a token shape covers, each on the line below a key', size => 'password:\nsk-ant-abc123token=xyz\n'.repeat(size / 32)],
  ['quoted user values led by a key, which a second reading redacts further, on one line', size => 'curl -u "pwd=:hunter2" https://host '.repeat(size / 36)],
  ['user values two marks reopen in turn, each line settled on the last reading', size => 'x -u "--api-key :=-u "Basic y\n'.repeat(size / 30)],
  ['diffs of a key, its old and new values and hint lines', size => linesEachOf(['   password:', '-    old', '?    ^', '+    new'], size)],
  ['removed lines after an old value', size => `   password:\n-    old\n${'-  x\n'.repeat(size / 5)}+    new`],
  ['hint lines after a scheme', size => `Authorization: Bearer\n${'?   ^\n'.repeat(size / 6)}+    x`],
  ['tags ending key lines', size => linesOf('secret: !!str', size)],
  ['tags ending key lines, each above an indented value', size => linesEachOf(['secret: !!str', '  x'], size)],
  ['line continuations after keys', size => linesOf('password: \\', size)],
  ['line continuations after flags, each above a value', size => linesEachOf(['--token \\', '  x'], size)],
  ['a long backslash run after a key', size => `password: ${backslashes(size)}`],
  ['quotes left open, each closed on the indented line below', size => linesEachOf(['password: "abc', '  def"'], size)],
  ['one quote left open above many indented lines, closed on the last', size => `password: "abc\n${linesOf('  x', size)}  "`],
  ['escaped quotes on an indented line closing a quote left open', size => `password: "abc\n  ${'\\"'.repeat(size / 2)}"`],
  ['keys on an indented line closing a quote left open', size => `password: "abc\n  ${'a token: '.repeat(size / 9)}"`],
  ['quotes left open above many indented lines that close none', size => `password: "abc\n${linesOf('  x', size)}`],
  ['a quote left open above many indented lines whose quotes pair among themselves, closed on the last', size => `password: 'abc\n${linesOf('  {\'user\': \'bob\'}', size)}  '`],
  ['a quote left open above many indented lines whose quotes pair among themselves around it, closing none', size => `password: 'abc\n${linesOf('  "it\'s done"', size)}`],
  ['a quote left open above one indented line of quotes pairing around it', size => `password: 'abc\n  ${'("it\'s") '.repeat(size / 9)}`],
  ['a quote left open above many indented lines of apostrophes, closing none', size => `password: 'abc\n${linesOf('  x\'y', size)}`],
  ['a quote left open above one indented line of apostrophes before key words', size => `password: 'abc\n  ${'x\'token '.repeat(size / 8)}`],
  ['quoted values glued to more text, on one line', size => 'pwd="a"b '.repeat(size / 9)],
  ['a quoted value holding apostrophes, on one line', size => `password: '${'x\'y '.repeat(size / 4)}`],
  ['keys inside quoted credentials, on one line', size => '{"secret": "pwd=a", '.repeat(size / 20)],
  ['escaped line breaks inside one line', size => `"${'password: |\\n  x\\n'.repeat(size / 18)}"`],
  ['escaped line breaks alone', size => '\\n'.repeat(size / 2)],
  ['value lines ending in a scheme', size => `password:\n${linesOf('x Authorization: Bearer', size)}`],
  ['table rows ending in tagged values and `|`', size => linesOf('| db | password: !Qx7#a |', size)],
  ['block scalar headers alone, each below a key', size => 'password:\n  |\n'.repeat(size / 15)],
  ['block scalar headers alone below one key', size => `password:\n${'  |\n'.repeat(size / 4)}`],
  ['diffs of a key, its new value first, then its old value', size => linesEachOf(['   password:', '+    new', '-    old', '-    other'], size)],
  ['added lines between a new value and its old value', size => `   password:\n+    new\n${'+  x\n'.repeat(size / 5)}-    old`],
  ['value lines ending in a scheme word no known scheme names', size => `password:\n${linesOf('x Authorization: Custom', size)}`],
  ['value lines ending in a tag, each above a deeper line', size => `password:\n${linesEachOf(['  x secret: !!str', '    y'], size)}`],
  ['quotes of every kind left open, each line deeper, above deeper lines and the line closing them', quotesOfEveryKindLeftOpenAbove],
  ['block lines holding escaped line breaks', size => `password: |\n${linesOf('  a\\nb\\nc', size)}`],
  ['block scalars inside escaped lines, each above a deeper line', size => linesEachOf(['x "password: |\\n  y"', '    z'], size)],
  ['quotes left open inside escaped lines', size => linesOf(`x ${'token: "a\\n  '.repeat(4)}`, size)],
  ['quoted credentials after schemes, on one line', size => 'Bearer "a" '.repeat(size / 11)],
  ['a scheme before a backslash run and a quote', size => `ApiKey "${backslashes(size)}x"`],
  ['a backslash run before the quote closing an Authorization value', size => `Authorization: Bearer \\"${backslashes(size)}"`],
  ['credential keys each before a table cell, on one line', size => '| password: '.repeat(size / 12)],
  ['keys inside a table cell whose values run past it, on one line', size => `| password: | ${'a token:b| '.repeat(size / 11)}`],
  ['escaped pipes inside a table cell after a key', size => `| password: | ${'a\\|'.repeat(size / 3)} |`],
  ['private keys written with no line break between them', size => '-----BEGIN PRIVATE KEY-----a-----END PRIVATE KEY-----'.repeat(size / 53)],
  ['private keys whose END lines end in a key', size => linesEachOf(['-----BEGIN PRIVATE KEY-----', 'MIIE', '-----END PRIVATE KEY----- password:', '  x'], size)],
  ['credential flags ending lines, each above a value', size => linesEachOf(['curl --token', 'x'], size)],
  ['credentials after schemes, each joined by a soft blank to the scheme after it', size => `Bearer a${NO_BREAK_SPACE}`.repeat(size / 9)],
  ['schemes and credentials soft blanks join into one word', size => `Bearer${NO_BREAK_SPACE}a${NO_BREAK_SPACE}`.repeat(size / 9)],
  ['ApiKey schemes and credentials soft blanks join into one word', size => `ApiKey${OGHAM_SPACE_MARK}a${OGHAM_SPACE_MARK}`.repeat(size / 9)],
  ['scheme words after dashes inside one credential soft blanks join', size => `Bearer ${`a${NO_BREAK_SPACE}-bearer${NO_BREAK_SPACE}`.repeat(size / 10)}`],
  ['Authorization values soft blanks join, one after another', size => `Authorization: a${NO_BREAK_SPACE}`.repeat(size / 17)],
  ['a value spacing diacritics join', size => `password: ${'a\u{b4}'.repeat(size / 2)} next`],
  ['keys in single guillemets, on one line', size => '‹token›=a '.repeat(size / 10)],
  ['user flags before `name:value`, on one line', size => '-U a:b '.repeat(size / 7)],
  ['user flags joined by no-break spaces before one path', size => `${`-u${NO_BREAK_SPACE}a/`.repeat(size / 5)}:b`],
  ['user flags joined by `=` before one URL', size => `${'--user='.repeat(size / 7)}https://x`],
  ['help-layout lines, each flag above its deeper description', size => linesEachOf(['  --token', '      The API token to use'], size)],
  ['flags alone on their lines, each above a line no deeper', size => linesEachOf(['  --token', '  abc'], size)],
  ['credential flags ending lines, each above a flag', size => linesEachOf(['curl --token', '--verbose'], size)],
  ['a credential flag ending a line above a long flag-shaped word', size => `curl --token\n--${'a'.repeat(size)}"`],
  ['a credential flag alone above many blank lines', size => `  --token\n${'\n'.repeat(size)}      x`],
  ['`--no-` flags ending lines, each above a word', size => linesEachOf(['run --no-token', 'next'], size)],
  ['user flags continued, each above a path', size => linesEachOf(['git add -u \\', '  src/a.ts:12:3'], size)],
  ['a user flag continued above a long word', size => `curl -u \\\n${'a'.repeat(size)}:b`],
  ['box-drawn table rows of a key and its value', size => linesOf('│ password: │ x │', size)],
  ['box-drawn delimiters after keys, on one line', size => '┃ password: '.repeat(size / 12)],
  ['table rows of a flag cell and its value', size => linesOf('| --token | x |', size)],
  ['flag cells, on one line', size => '║ --token '.repeat(size / 10)],
  ['quoted credential flags each before an element, as a list', size => '[\'--token\', \'a\', '.repeat(size / 16)],
  ['quoted credential flags each before an element left open, as a list', size => '"--token", "a '.repeat(size / 14)],
  ['block scalar headers, each above a private key', size => linesEachOf(['token: |', '-----BEGIN PRIVATE KEY-----', 'MIIE', '-----END PRIVATE KEY-----'], size)],
  ['values carried onto BEGIN lines', size => linesEachOf(['password:', 'x -----BEGIN PRIVATE KEY-----', 'MIIE', '-----END PRIVATE KEY-----'], size)],
  ['block lines opening a private key whose body is not indented', size => linesEachOf(['token: |', '  -----BEGIN PRIVATE KEY-----', 'MIIE', '-----END PRIVATE KEY-----'], size)],
  ['BEGIN markers one after another on a carried value line', size => `password:\n${'x -----BEGIN PRIVATE KEY-----'.repeat(size / 29)}`],
  ['dash lines below a block scalar header', size => `token: |\n${linesOf('-'.repeat(63), size)}`],
  ['keys emphasis wraps, on one line', size => '**password**: x '.repeat(size / 16)],
  ['keys emphasis closes after their colon, on one line', size => '**Token:** x '.repeat(size / 13)],
  ['underscore runs after colons, on one line', size => 'token:___'.repeat(size / 9)],
  ['keys emphasis closes after their colon, each ending its line above a value', size => linesEachOf(['- **Password:**', 'x'], size)],
  ['scheme words `_` emphasis opens, on one line', size => '__Bearer x '.repeat(size / 11)],
  ['header names `_` emphasis wraps, on one line', size => '__Authorization:__ x '.repeat(size / 21)],
  ['tokens underscores wrap, on one line', size => '__sk-ant-api03-x__ _ghp_abcdefghij_ '.repeat(size / 36)],
  ['Google key prefixes joined by underscores', size => '_AIza'.repeat(size / 5)],
  ['fine-grained GitHub prefixes each after a word', size => 'x_github_pat_'.repeat(size / 13)],
  ['Anthropic key prefixes each after a word and an underscore', size => 'x_sk-ant-'.repeat(size / 9)],
  ['Anthropic key prefixes one after another', size => 'sk-ant-'.repeat(size / 7)],
  ['Slack token prefixes one after another', size => 'xoxb-'.repeat(size / 5)],
  ['Stripe key prefixes one after another', size => 'sk_live_'.repeat(size / 8)],
  ['AWS key prefixes joined by underscores', size => '_AKIA'.repeat(size / 5)],
  ['URLs with userinfo, each joined to the next', size => 'https://a:b@'.repeat(size / 12)],
  ['keys strikethrough wraps, on one line', size => '~~token:~~ x '.repeat(size / 13)],
  ['tilde runs after colons, on one line', size => 'token:~~~'.repeat(size / 9)],
  ['fences below keys, each above a value', size => linesEachOf(['password:', FENCE, 'x', FENCE], size)],
  ['block markers below keys and schemes, each before a value', size => linesEachOf(['password:', '1. x', 'token:', '| x |', 'Bearer', '> * - [ ] ## x', 'Authorization:', '1) Bearer x'], size)],
  ['marker, fence, setext and thematic break lines below one key', size => `password:\n${linesEachOf([FENCE, '~~~ yaml', '===', '---', '***', '_ _ _', '+++', '> * - [ ] 1) #'], size)}x`],
  ['a run of `#`, bullets and blanks below a key', size => `password:\n${'# • '.repeat(size / 4)}x`],
  ['a run of `#`, then digits, below a key', size => `password:\n${'#'.repeat(size / 2)}${'1'.repeat(size / 2)} x`],
  ['spaced `_` below a key, then a word', size => `password:\n${'_ '.repeat(size / 2)}x`],
  ['a fence below a key, then a long info string ending in a backtick', size => `password:\n${FENCE}${'a'.repeat(size)} b\``],
  ['schemes alone, each above fence lines', size => linesEachOf(['Authorization: Bearer', FENCE, '', FENCE], size)],
  ['fence lines ending in a scheme', size => linesOf(`${FENCE} Authorization: Bearer`, size)],
  ['tilde fence lines ending in a scheme', size => linesOf('~~~ Authorization: Bearer', size)],
  ['fence lines ending in a word and a scheme', size => linesOf(`${FENCE} x Authorization: Bearer`, size)],
  ['tilde fence lines ending in a word and a scheme', size => linesOf('~~~ x Authorization: Bearer', size)],
  ['fence lines ending in a scheme and a line continuation', size => linesOf(`${FENCE} x Authorization: Bearer \\`, size)],
  ['tilde fence lines ending in an info string and a word no known scheme names', size => linesOf('~~~ yaml Authorization: Token', size)],
  ['fence lines written as character references, ending in a scheme', size => linesOf('&#96;&#96;&#96; Authorization: Bearer', size)],
  ['fence lines ending in a scheme above one key line', size => `${linesOf(`${FENCE} Authorization: Bearer`, size / 2)}a: ${'b'.repeat(size / 2)}`],
  ['a number ending in `.` below a key, then blanks', size => `password:\n1.${spaces(size)}`],
  ['list item numbers below a key, on one line', size => `password:\n${'1. '.repeat(size / 3)}`],
  ['done task boxes below a key, on one line', size => `password:\n${'[x] '.repeat(size / 4)}`],
  ['numbers ending in `)`, each before blanks, below a key, then a word', size => `password:\n${'12)   '.repeat(size / 6)}x`],
  ['numbers ending in `.` and lone markers below a key, on one line', size => `password:\n${'1. 1) - '.repeat(size / 8)}x`],
  ['keys, each above a number ending in `.` alone', size => linesEachOf(['password:', '123.'], size)],
  ['schemes, each above a number ending in `.` alone', size => linesEachOf(['Authorization: Bearer', '12.'], size)],
  ['keys, each above a number alone and a key ending in `=`', size => linesEachOf(['password:', '1.', 'API_KEY='], size)],
  ['a fence below a key, then an info string of many words', size => `password:\n${FENCE} ${'a '.repeat(size / 2)}`],
  ['a fence below a key, then blanks and a backtick', size => `password:\n${FENCE}${spaces(size)}\``],
  ['a tilde fence below a key, then blanks and a tilde', size => `password:\n~~~${spaces(size)}~`],
  ['a scheme above a fence, then blanks and a backtick', size => `Authorization: Bearer\n${FENCE}${spaces(size)}\``],
  ['markers a soft blank joins below a header, then a word', size => `Authorization:\n${`*${NO_BREAK_SPACE}`.repeat(size / 2)}x`],
  ['list item numbers a soft blank joins below a key, then a word', size => `password:\n${`1.${NO_BREAK_SPACE}`.repeat(size / 3)}x`],
  ['markers a soft blank joins, each on a line below a header', size => linesEachOf(['Authorization:', `1.${NO_BREAK_SPACE}hunter2pass -`], size)],
  ['block scalar headers before comments, each below a key', size => linesEachOf(['password:', '| # | x |'], size)],
  ['a block scalar header below a key, then a comment of many markers', size => `password:\n| ${'# '.repeat(size / 2)}x`],
  ['END lines below block scalar headers', size => linesEachOf(['token: |', '-----END PRIVATE KEY----- x'], size)],
  ['END lines at the key\'s indentation inside one quoted value', size => `password: "abc\n${linesOf('-----END PRIVATE KEY----- x', size)}"`],
  ['block lines ending in keys, each above a line outside the block', size => linesEachOf(['token: |', '  password:', 'x'], size)],
  ['one block of lines each ending in a key', size => `token: |\n${linesOf('  password:', size)}x`],
  ['fence lines ending in a scheme below a header', size => `Authorization:\n${linesOf(`${FENCE}Bearer`, size)}x y`],
  ['BEGIN lines below block headers holding lines', size => linesEachOf(['secret: >-', '> x', '-----BEGIN PRIVATE KEY-----', 'MIIE', '-----END PRIVATE KEY----- x'], size)],
  ['END lines on a removed side, each above an added line', size => linesEachOf(['password:', '-----END PRIVATE KEY----- x', '+ y'], size)],
  ['key lines whose block header comment a cell closes', size => linesOf('password: | # x |', size)],
  ['a key line whose block header comment holds many cells', size => `password: | # ${'a | '.repeat(size / 4)}`],
  ['tagged block headers, each above a BEGIN line', size => linesEachOf(['secret: !!binary |', '-----BEGIN PRIVATE KEY-----', 'MIIE', '-----END PRIVATE KEY----- x'], size)],
  ['END lines inside one block after one BEGIN line', size => `token: |\n-----BEGIN PRIVATE KEY-----\n${linesOf('-----END PRIVATE KEY----- x', size)}`],
  ['keys inline elements wrap, on one line', size => '<b><i><u>password</u></i></b>: x '.repeat(size / 34)],
  ['keys inline elements close after their colon, on one line', size => '<b>Password:</b> x '.repeat(size / 19)],
  ['inline elements opening before a key after a value, on one line', size => `password: x ${'<b>'.repeat(size / 3)}token: y`],
  ['inline elements opening before a key inside a quote left open', size => `password: "abc\n  ${'<b>'.repeat(size / 3)}token: y"`],
  ['tags alone, each between a key and its value', size => linesEachOf(['password:', '<details>', '', 'x'], size)],
  ['alert markers, each between a key and its value', size => linesEachOf(['password:', '> [!NOTE]', '> x'], size)],
  ['a line of tags below a key', size => `password:\n${'<br/>'.repeat(size / 5)}`],
  ['a line of tags below a key, then a word', size => `password:\n${'<br/> '.repeat(size / 6)}x`],
  ['a line of tags each closed by ` />` below a key, then a word', size => `password:\n${'<br />'.repeat(size / 6)}x`],
  ['a line of one-letter tags each closed by ` />` below a key, then a word', size => `password:\n${'<a />'.repeat(size / 5)}x`],
  ['block quote markers glued to an alert marker below a key, then a word', size => `password:\n${'>'.repeat(size)}[!NOTE] x`],
  ['a tag left open below a key, holding a long blank run', size => `password:\n<a ${spaces(size)}x`],
  ['a tag left open below a key, holding a long name', size => `password:\n<a${'b'.repeat(size)}`],
  ['an alert marker left open below a key', size => `password:\n> [!${'A'.repeat(size)}`],
  ['list item letters below a key, on one line', size => `password:\n${'a) '.repeat(size / 3)}x`],
  ['roman numerals below a key, on one line', size => `password:\n${'xxxviii. '.repeat(size / 9)}x`],
  ['keys, each above a list item letter alone', size => linesEachOf(['password:', 'iv.'], size)],
  ['definition list pairs of a credential term and its definition', size => linesEachOf(['password', ': x'], size)],
  ['credential terms, each above a line that is no definition', size => linesEachOf(['password', 'x'], size)],
  ['credential terms alone on their lines', size => linesOf('password', size)],
  ['a credential term above many blank lines, then a definition', size => `password\n${'\n'.repeat(size)}: x`],
  ['a credential term before a long blank run, above a definition', size => `password${spaces(size)}\n: x`],
  ['a long word ending in a credential term, above a definition', size => `${'a'.repeat(size)}password\n: x`],
  ['opening elements before a credential term, above a definition', size => `${'<b>'.repeat(size / 3)}password\n: x`],
  ['definitions, each below a key', size => linesEachOf(['password:', ': x'], size)],
  ['a definition marker before a long blank run below a key', size => `password:\n:${spaces(size)}x`],
  ['credential terms inside a quote left open, each above a definition', size => `password: "abc\n${linesEachOf(['  my-token', '  : "x"'], size)}  "`],
  ['named references spelling keys, on one line', size => '&laquo;password&raquo;&colon; x '.repeat(size / 32)],
  ['named references spelling tokens, on one line', size => 'ghp&lowbar;abcdefghij1234 '.repeat(size / 26)],
  ['numeric references spelling keys, on one line', size => '&#171;password&#187;&#58; x '.repeat(size / 28)],
  ['block quote markers glued to tags below a key, then a word', size => `password:\n${'>'.repeat(size)}<br/> x`],
  ['spaced and glued block quote markers before a tag below a key', size => `password:\n${'> >'.repeat(size / 3)}<details>\nx`],
  ['nested block quote markers before a value below a key', size => `password:\n${'>'.repeat(size)} x`],
  ['block quote markers glued to list item numbers below a key, on one line', size => `password:\n${'>1. '.repeat(size / 4)}x`],
  ['block quote markers glued to a fence below a key', size => `password:\n${'>'.repeat(size)}${FENCE}\nx`],
  ['a block quote marker glued to a long thematic break below a key', size => `password:\n>${'-'.repeat(size)}\nx`],
  ['tags alone, each a block line below a block line ending in a key', size => `token: |\n${linesEachOf(['  - password:', '  <details>'], size)}x`],
]

/** Each quote a value may open: a quote character escaped by up to sixteen backslashes, as JSON nested in JSON escapes it. */
const QUOTE_KINDS = ['"', '\'', '`'].flatMap(quote => Array.from({ length: 17 }, (_, escapes) => `${backslashes(escapes)}${quote}`))

/**
 * A line opening each kind of quote, each indented deeper than the line above it, then `size` characters of deeper
 * lines, then a line closing every quote: each quote left open closes only on that last line.
 */
function quotesOfEveryKindLeftOpenAbove(size: number): string {
  const openingLines = QUOTE_KINDS.map((quote, depth) => `${spaces(depth)}x token: ${quote}a\n`).join('')
  const deeperIndentation = spaces(QUOTE_KINDS.length + 8)
  return `${openingLines}${linesOf(`${deeperIndentation}y`, size)}${deeperIndentation}${QUOTE_KINDS.join(' ')}`
}

/** A scheme word, then a run of white space no line break ends, each built for `size` characters of white space. */
export const SCHEME_BEFORE_WHITE_SPACE: readonly CraftedClass[] = [
  ['`Bearer`, spaces and `#`', size => `Bearer${spaces(size)}#`],
  ['`Bearer`, spaces and `!`', size => `Bearer${spaces(size)}!`],
  ['`apikey`, spaces and `#`', size => `apikey${spaces(size)}#`],
  ['`ApiKey`, tabs and `!`', size => `ApiKey${tabs(size)}!`],
  ['`Authorization: Bearer`, tabs and `|`', size => `Authorization: Bearer${tabs(size)}|`],
  ['`Authorization: Bearer`, spaces and `!`', size => `Authorization: Bearer${spaces(size)}!`],
  ['`Authorization: Custom`, spaces and `"`', size => `Authorization: Custom${spaces(size)}"`],
  ['`Authorization: Custom`, spaces and `\'!`', size => `Authorization: Custom${spaces(size)}'!`],
  ['`bearer`, spaces, `\'`, spaces and `#`', size => `bearer${spaces(size / 2)}'${spaces(size / 2)}#`],
  ['`bearer`, spaces, `"`, spaces and `!`', size => `bearer${spaces(size / 2)}"${spaces(size / 2)}!`],
  ['`Authorization:`, spaces and `x`', size => `Authorization:${spaces(size)}x`],
  ['`password:`, spaces and `x`', size => `password:${spaces(size)}x`],
  ['`password: |`, spaces and `x`', size => `password: |${spaces(size)}x`],
  ['`password: !Qx7#a`, spaces and `x`', size => `password: !Qx7#a${spaces(size)}x`],
  ['`password: &pw`, tabs and `|`', size => `password: &pw${tabs(size)}|`],
  ['`password: &pw !!str`, spaces and `"`', size => `password: &pw !!str${spaces(size)}"`],
  ['`DB_PASSWORD=!Qx7#a`, spaces and `!`', size => `DB_PASSWORD=!Qx7#a${spaces(size)}!`],
  ['`password: !Qx7#a`, spaces and `token: x`', size => `password: !Qx7#a${spaces(size)}token: x`],
  ['`password: !Qx7#a token`, spaces and `x`', size => `password: !Qx7#a token${spaces(size)}x`],
  ['`password: &pw "token"`, tabs and `x`', size => `password: &pw "token"${tabs(size)}x`],
  ['`token: !a !b`, spaces and `password: x`', size => `token: !a !b${spaces(size)}password: x`],
  ['`auth scheme: bearer`, spaces and `|`', size => `auth scheme: bearer${spaces(size)}|`],
  ['`password: !Qx7#a`, spaces and `(token: x)`', size => `password: !Qx7#a${spaces(size)}(token: x)`],
  ['`password: "`, tabs and `{token: x}`', size => `password: "${tabs(size)}{token: x}`],
  ['`password: !a`, spaces, `$` and tabs before `token = x`', size => `password: !a${spaces(size / 2)}$${tabs(size / 2)}token = x`],
  ['`Bearer`, Ogham space marks and `!`', size => `Bearer${OGHAM_SPACE_MARK.repeat(size)}!`],
  ['`password:`, Braille pattern blanks and `x`', size => `password:${BRAILLE_PATTERN_BLANK.repeat(size)}x`],
  ['`Bearer`, object replacement characters and `!`', size => `Bearer${'\u{fffc}'.repeat(size)}!`],
  ['`password:`, unassigned code points and `x`', size => `password:${'\u{181a}'.repeat(size)}x`],
  ['`--token`, spaces and `x`', size => `--token${spaces(size)}x`],
  ['`-u`, spaces and `a:b`', size => `-u${spaces(size)}a:b`],
  ['`secret: !!str`, spaces and `x`', size => `secret: !!str${spaces(size)}x`],
  ['`password: !a`, spaces, `!b`, spaces and `x`', size => `password: !a${spaces(size / 2)}!b${spaces(size / 2)}x`],
  ['`password: \\`, spaces and `x`', size => `password: \\${spaces(size)}x`],
  ['`--token`, spaces, `\\`, spaces and `x`', size => `--token${spaces(size / 2)}\\${spaces(size / 2)}x`],
  ['`Authorization: Bearer`, tabs, `\\`, tabs and `|`', size => `Authorization: Bearer${tabs(size / 2)}\\${tabs(size / 2)}|`],
  ['`Authorization: Bearer`, spaces, `"`, spaces and `x`', size => `Authorization: Bearer${spaces(size / 2)}"${spaces(size / 2)}x`],
  ['`password: |`, spaces, `x` and `|`', size => `password: |${spaces(size)}x |`],
  ['`Bearer a`, Ogham space marks and `!`', size => `Bearer a${OGHAM_SPACE_MARK.repeat(size)}!`],
  ['`Authorization: a`, no-break spaces and `"`', size => `Authorization: a${NO_BREAK_SPACE.repeat(size)}"`],
  ['`Authorization: Bearer`, no-break spaces and `x`', size => `Authorization: Bearer${NO_BREAK_SPACE.repeat(size)}x`],
]

/** Every crafted class, each built for any size. */
export const CRAFTED_CLASSES: readonly CraftedClass[] = [...SCHEME_BEFORE_WHITE_SPACE, ...CRAFTED, ...CRAFTED_LINES]

/** A run file (report.md, questions.md) as the deck draws it, through its plain document cleaner: its drawn lines joined. */
export const drawnRunFile = (text: string): string => plainDocumentLines({ text, isTruncated: false }).join('\n')


export const LINE_SECRET = 'hunter2'

/** One line of JSON pairs, as a report quotes a payload, built for `size` characters and ending in a password. */
export const jsonLineEndingInASecret = (size: number): string => `${'{"k":"v",'.repeat(size / 9)} password: ${LINE_SECRET}`

/** Each plain reader of run text: a text, a one-row field and a run file the deck draws. */
export const PLAIN_READERS: ReadonlyArray<readonly [name: string, read: (text: string) => string]> = [
  ['redactSecrets', redactSecrets], ['redactedLine', redactedLine], ['the run file cleaner', drawnRunFile],
]
