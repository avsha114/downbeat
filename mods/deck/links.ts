// Keeps model-written URLs from working on screen: a string drawn as Text has every URL in it defanged
// (`https://evil.example/x` draws as `https[:]//evil[.]example/x`), so neither the terminal nor a click opens it.
// Callers sanitize first (lib/text.ts safeText): stripping a zero-width character after the defang could join a
// defanged URL back together. Pure: no element table and no `$`.

/** Format characters safeText keeps that a terminal may draw as nothing: soft hyphen, fillers, selectors and tags. */
const INVISIBLE_FORMAT_CHARACTERS = /[\u{00ad}\u{034f}\u{115f}\u{1160}\u{17b4}\u{17b5}\u{180b}-\u{180f}\u{3164}\u{fe00}-\u{fe0f}\u{ffa0}\u{e0000}-\u{e0fff}]/gu

/** Schemes a terminal or a browser opens without slashes after the colon. */
export const BARE_SCHEMES: readonly string[] = [
  'http', 'https', 'ftp', 'ftps', 'ws', 'wss', 'file', 'mailto', 'javascript', 'vbscript', 'data', 'tel', 'sms', 'news', 'magnet',
  'ssh', 'sftp', 'git', 'irc', 'xmpp', 'gemini', 'gopher', 'ipfs', 'ipns', 'about', 'blob',
]
const BARE_SCHEME_NAMES: ReadonlySet<string> = new Set(BARE_SCHEMES)
const LONGEST_BARE_SCHEME = Math.max(...BARE_SCHEMES.map(scheme => scheme.length))
/** A scheme's name is the whole run of these characters right before its colon. */
const SCHEME_NAME_CHARACTER = /[a-z0-9+.-]/i
const SLASH = /[/\\]/
const NON_SPACE = /\S/
const HOST_CHARACTER = /[^\s/\\?#<>"'`[\]()]/
/** The most slashes read between a defanged colon and the host after it. */
const MOST_SLASHES_BEFORE_A_HOST = 4
const WWW = 'www'

/** Where the text drawn so far ends: outside a host, in the slashes after a defanged colon, or in a host. */
type HostPlace = { kind: 'outside' } | { kind: 'slashes'; count: number } | { kind: 'host' }

const OUTSIDE_A_HOST: HostPlace = { kind: 'outside' }
const IN_A_HOST: HostPlace = { kind: 'host' }
const AFTER_A_DEFANGED_COLON: HostPlace = { kind: 'slashes', count: 0 }

/**
 * `text` with every URL in it defanged: the colon before a slash, the colon after each bare scheme, and the dots of
 * each host after a defanged colon or after `www` bracketed. Each character is read against the text already drawn, so
 * a scheme a bracketed dot sets apart is defanged in the same pass, and defanging the result again changes nothing.
 */
export function inertText(text: string): string {
  const visible = text.replace(INVISIBLE_FORMAT_CHARACTERS, '')
  const drawn: string[] = []
  let place = OUTSIDE_A_HOST
  for (let index = 0; index < visible.length; index += 1) {
    const character = visible.charAt(index)
    const following = visible.charAt(index + 1)
    place = placeAfter(place, character)
    if (character === '.' && place.kind === 'outside' && endsWithWww(drawn)) place = IN_A_HOST
    if (isDefanged(character, following, place, drawn)) drawBracketed(drawn, character, following)
    else drawn.push(character)
    if (endsWithDefangedColon(drawn)) place = AFTER_A_DEFANGED_COLON
  }
  return drawn.join('')
}

function placeAfter(place: HostPlace, character: string): HostPlace {
  if (place.kind === 'outside') return place
  if (place.kind === 'slashes' && place.count < MOST_SLASHES_BEFORE_A_HOST && SLASH.test(character)) return { kind: 'slashes', count: place.count + 1 }
  return HOST_CHARACTER.test(character) ? IN_A_HOST : OUTSIDE_A_HOST
}

function isDefanged(character: string, following: string, place: HostPlace, drawn: readonly string[]): boolean {
  if (character === '.') return place.kind === 'host'
  if (character !== ':') return false
  return SLASH.test(following) || (NON_SPACE.test(following) && endsWithBareScheme(drawn))
}

/** Draws `character` bracketed; a `]` already after it closes the bracket, so `javascript:]` draws as `javascript[:]`. */
function drawBracketed(drawn: string[], character: string, following: string): void {
  drawn.push('[', character)
  if (following !== ']') drawn.push(']')
}

function endsWithBareScheme(drawn: readonly string[]): boolean {
  let start = drawn.length
  while (start > 0 && drawn.length - start <= LONGEST_BARE_SCHEME && SCHEME_NAME_CHARACTER.test(drawn[start - 1] ?? '')) start -= 1
  return BARE_SCHEME_NAMES.has(drawn.slice(start).join('').toLowerCase())
}

function endsWithWww(drawn: readonly string[]): boolean {
  return drawn.slice(-WWW.length).join('').toLowerCase() === WWW
}

function endsWithDefangedColon(drawn: readonly string[]): boolean {
  return drawn.at(-1) === ']' && drawn.at(-2) === ':' && drawn.at(-3) === '['
}
