// The deck's two small forms: the inline mini (at most eight rows), the default for an inline pane, and the
// two-row fallback below forty columns. The mini keeps every run reachable: its footer always draws Run and Runs,
// Dormant, Close and, with more than one run listed, Prev and Next; the shown tab supplies the rows between. A widget
// draws the mini too, with no footer and no key named in a tab's rows: a press may not reach it.
import type { DeckContext, DeckData, DeckPane } from './view.tsx'
import { line, MINI_MOST_ROWS, moreLine, packLines, text, widening, type Line } from './layout.ts'
import { costText, elapsedText, livenessSpans, stageCounts, waveText } from './run-tab.tsx'
import { runLine } from '../progress/summary.ts'

/** What the frame hands the mini: the tab's rows, the notice, and the footer's Buttons by how much they matter. */
export type MiniParts = { content: readonly Line[]; notice: readonly Line[]; required: readonly Line[]; optional: readonly Line[] }

const FOOTER_GAP = 2
const FOOTER_MOST_ROWS = 2

export function miniDeck(context: DeckContext, parts: MiniParts): Line[] {
  const most = Math.max(1, Math.min(MINI_MOST_ROWS, context.pane.bodyRows))
  const requiredRows = packLines(parts.required, context.width, FOOTER_GAP).length
  const footer = packLines([...parts.required, ...parts.optional], context.width, FOOTER_GAP, Math.max(FOOTER_MOST_ROWS, requiredRows))
  const room = most - 1 - parts.notice.length - footer.length
  return [miniSummary(context), ...fittedContent(parts.content, room), ...parts.notice, ...footer]
}

function fittedContent(content: readonly Line[], room: number): Line[] {
  if (content.length <= room) return [...content]
  if (room <= 0) return []
  return [...content.slice(0, room - 1), moreLine(content.length - (room - 1))]
}

/** `DOWNBEAT cc-292 · ◉ live W2/3 · ✓2 ▸2 ◦1 · ~$18.79 · 1h12m`. */
function miniSummary(context: DeckContext): Line {
  const { focused, detail, now, snapshot } = context.data
  if (snapshot.scannedAt === 0) return [text('DOWNBEAT', { isBold: true }), text(' · scanning…', { isDim: true })]
  if (!focused) return [text('DOWNBEAT', { isBold: true }), text(' · no active runs', { isDim: true })]
  const tail = [stageCounts(focused), costText(detail), elapsedText(focused, now)].filter(part => part !== '')
  return [
    text('DOWNBEAT ', { isBold: true }),
    text(focused.plan, { isBold: true }),
    text(' · '),
    ...livenessSpans(focused),
    text(`${waveText(focused) ? ` ${waveText(focused)}` : ''}${tail.map(part => ` · ${part}`).join('')}`),
  ]
}

/** Below forty columns: the run line of the run in focus, and how to see more. */
export function tooNarrowDeck(data: DeckData, pane: DeckPane, commandName: string): Line[] {
  const { focused, now, snapshot } = data
  const first = snapshot.scannedAt === 0 ? 'Scanning for Downbeat runs…'
    : focused ? `${focused.plan}: ${runLine(focused, now)}`
    : 'No active Downbeat runs.'
  return [line(first), line(`${widening(pane)}, or /${commandName} text`, { isDim: true })]
}
