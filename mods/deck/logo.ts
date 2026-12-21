// The deck's banner: the conductor and the downbeat wordmark in pixel art, drawn two pixels to a row with half
// blocks, the upper pixel in the cell's colour and the lower in its background. A blank pixel takes no colour, so the
// theme's own background shows through it.
import { text, type HexColor, type Line, type TextSpan } from './layout.ts'

/** One character per pixel, keyed in PALETTE; the conductor fills columns 0-16 and the wordmark columns 20-59. */
const PIXELS: readonly string[] = [
  '................R...........................................',
  '....WWWWWW.....R............................................',
  '..WWWWWWWWWW..R.............................................',
  '.WWWWWWWWWWWW.S.............................................',
  '.WWSSSSSSSSWW.MM.......M.................M...............M..',
  '.WWSDSSSSDSWW.MM.......M.................M...............M..',
  'S.WSSSSSSSSW.MMM.....MMM..MM..M...M.MMM..MMM...MM...MM..MMM.',
  'MM..SSSSSS..MMM.....M..M.M..M.M...M.M..M.M..M.M..M....M..M..',
  'MMMMMWRRWMMMMM......M..M.M..M.M.M.M.M..M.M..M.MMMM..MMM..M..',
  '.MMMMMWWMMMMM.......M..M.M..M.M.M.M.M..M.M..M.M....M..M..M..',
  '....MMMMMM...........MMM..MM...M.M..M..M.MMM...MMM..MMM...MM',
  '...MMMMMMMM.................................................',
  '...MMM..MMM.................................................',
  '...MM....MM.................................................',
  '..MMM....MMM................................................',
]

/** The pixels' colours; `.`, the blank pixel, has none. */
const PALETTE: Readonly<Record<string, HexColor>> = {
  M: '#a9ebc6',
  W: '#ffffff',
  S: '#f3b08a',
  R: '#e5341f',
  D: '#10231c',
}

const CONDUCTOR_COLUMNS = 17
const WORDMARK_COLUMNS = 60
/** Blank columns before the art, and the least after it. */
const INSET = 2
/** A blank pixel row above the baton's tip, so the rows pair up evenly and the conductor's feet end the last row. */
const TOP_MARGIN_ROWS = 1

/** The banner's height in rows, and its least width with the wordmark and with the conductor alone. */
export const LOGO_ROWS = Math.ceil((PIXELS.length + TOP_MARGIN_ROWS) / 2)
export const LOGO_WITH_WORDMARK_COLUMNS = INSET + WORDMARK_COLUMNS + INSET
export const LOGO_CONDUCTOR_COLUMNS = INSET + CONDUCTOR_COLUMNS + INSET

/** Whether the banner fits with the wordmark, with the conductor alone, or not at all, in `width` columns. */
export type LogoFit = 'wordmark' | 'conductor' | 'none'

export function logoFit(width: number): LogoFit {
  if (width >= LOGO_WITH_WORDMARK_COLUMNS) return 'wordmark'
  if (width >= LOGO_CONDUCTOR_COLUMNS) return 'conductor'
  return 'none'
}

/** The banner's rows, `width` columns wide, the wordmark beside the conductor when it fits; none when neither fits. */
export function logoLines(width: number): Line[] {
  const fit = logoFit(width)
  if (fit === 'none') return []
  const columns = fit === 'wordmark' ? WORDMARK_COLUMNS : CONDUCTOR_COLUMNS
  const rows = [...Array<string>(TOP_MARGIN_ROWS).fill('.'.repeat(WORDMARK_COLUMNS)), ...PIXELS]
  const lines: Line[] = []
  for (let row = 0; row < rows.length; row += 2) {
    const upper = rows[row] ?? ''
    const lower = rows[row + 1] ?? '.'.repeat(WORDMARK_COLUMNS)
    const cells = Array.from({ length: columns }, (_, column) => halfBlock(upper[column], lower[column]))
    lines.push([blank(INSET), ...cells, blank(width - INSET - columns)])
  }
  return lines
}

/**
 * One cell holding two pixels: a space on their colour when both match, the upper half block when the upper has a
 * colour, on the lower's when it has one too, and the lower half block when only the lower has one.
 */
function halfBlock(upper: string | undefined, lower: string | undefined): TextSpan {
  const top = colorOf(upper)
  const bottom = colorOf(lower)
  if (top === bottom) return top ? text(' ', { backgroundColor: top }) : text(' ')
  if (!top) return text('▄', { color: bottom })
  return bottom ? text('▀', { color: top, backgroundColor: bottom }) : text('▀', { color: top })
}

function blank(columns: number): TextSpan {
  return text(' '.repeat(Math.max(0, columns)))
}

function colorOf(pixel: string | undefined): HexColor | undefined {
  return PALETTE[pixel ?? '.']
}
