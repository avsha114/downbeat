// Dispatch rows and wave receipts. A receipt is the controller's record of one
// finished dispatch; it carries no timestamps, so a row's start comes from its
// request's `.started` marker, joined through the receipt's session id. Usage and
// served models are back-filled late, and many runs never get them: a row lacks
// what its receipt lacks, and a wave receipt built over such rows is partial.
import type {
  DownbeatProgressCost as Cost,
  DownbeatProgressDispatch as Dispatch,
  DownbeatProgressWave as Wave,
  DownbeatProgressWaveReceipt as WaveReceipt,
} from './types.ts'
import { reviewVerdict } from './ledger.ts'

/** The parts of a receipt a dispatch row reads, as they may stand in any journal. */
export type DispatchReceipt = {
  stage?: unknown
  role?: unknown
  round?: unknown
  generation?: unknown
  result?: unknown
  session?: unknown
  durationMs?: unknown
  usage?: unknown
  model?: unknown
  effort?: unknown
  served?: unknown
  filed?: unknown
}

export type PlannedChoice = { model?: string; effort?: string }

const SESSION = /^(?:workflow|serial)-request:([0-9a-f]{32})$/

/** The request a receipt's session names: `workflow-request:<id>` or `serial-request:<id>`. */
export function requestIdOf(session: unknown): string | undefined {
  return typeof session === 'string' ? SESSION.exec(session)?.[1] : undefined
}

/**
 * One row per receipt, in journal order. `startedAt` answers a request's numeric `.started` time when known;
 * `requested` the model and effort its request file planned, for a receipt that names none.
 */
export function dispatchRows(
  receipts: readonly DispatchReceipt[],
  startedAt: (requestId: string) => number | undefined,
  requested: (requestId: string) => PlannedChoice | undefined,
): Dispatch[] {
  const rows: Dispatch[] = []
  for (const receipt of receipts) {
    if (typeof receipt?.stage !== 'string' || typeof receipt.role !== 'string') continue
    const requestId = requestIdOf(receipt.session)
    const fromRequest = requestId ? requested(requestId) : undefined
    const model = textOf(receipt.model) ?? fromRequest?.model
    const effort = textOf(receipt.effort) ?? fromRequest?.effort
    const startedMs = requestId ? startedAt(requestId) : undefined
    const durationMs = typeof receipt.durationMs === 'number' && Number.isFinite(receipt.durationMs) && receipt.durationMs >= 0 ? receipt.durationMs : undefined
    const tokens = tokensOf(receipt.usage)
    const verdict = receipt.role === 'implementer' ? null : reviewVerdict(receipt.result)
    rows.push({
      stage: receipt.stage,
      role: receipt.role,
      round: typeof receipt.round === 'number' ? receipt.round : 0,
      generation: typeof receipt.generation === 'number' ? receipt.generation : 0,
      ...(requestId ? { requestId } : {}),
      planned: { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) },
      served: servedOf(receipt.served),
      ...(startedMs !== undefined ? { startedMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(tokens ? { tokens } : {}),
      ...(verdict ? { verdict } : {}),
      isFiled: receipt.filed !== false,
    })
  }
  return rows
}

/**
 * One receipt per wave, aligned with `waves`; undefined for a wave none of whose stages has a finished dispatch. Wall
 * time spans the earliest start to the latest end of the rows that have both; busy time and tokens sum over the rows
 * that have them; the cost sums the report's per-stage estimate.
 */
export function waveReceipts(waves: readonly Pick<Wave, 'stages'>[], rows: readonly Dispatch[], cost: Cost | undefined): Array<WaveReceipt | undefined> {
  return waves.map(wave => {
    const members = rows.filter(row => wave.stages.includes(row.stage))
    if (members.length === 0) return undefined
    const timed = members.flatMap(row => row.startedMs !== undefined && row.durationMs !== undefined ? [{ start: row.startedMs, end: row.startedMs + row.durationMs }] : [])
    const durations = members.flatMap(row => row.durationMs !== undefined ? [row.durationMs] : [])
    const measured = members.flatMap(row => row.tokens ? [row.tokens] : [])
    const priced = wave.stages.flatMap(stage => cost?.byStage[stage] ? [cost.byStage[stage]] : [])
    const isPartial = timed.length < members.length || measured.length < members.length || priced.length < wave.stages.length || priced.some(sum => sum.isPartial)
    const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0)
    return {
      workers: members.length,
      ...(timed.length > 0 ? { wallMs: Math.max(...timed.map(span => span.end)) - Math.min(...timed.map(span => span.start)) } : {}),
      ...(durations.length > 0 ? { busyMs: sum(durations) } : {}),
      ...(measured.length > 0 ? { tokensIn: sum(measured.map(tokens => tokens.input + tokens.cacheRead + tokens.cacheWrite)), tokensOut: sum(measured.map(tokens => tokens.output)) } : {}),
      ...(priced.length > 0 ? { usd: Math.round(sum(priced.map(stage => stage.usd)) * 10_000) / 10_000 } : {}),
      isPartial,
    }
  })
}

const textOf = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

const textsOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function servedOf(value: unknown): Dispatch['served'] {
  const served = value && typeof value === 'object' ? value as { models?: unknown; efforts?: unknown } : {}
  return { models: textsOf(served.models), efforts: textsOf(served.efforts) }
}

/** Token counts from transcript-evidence.ts WorkerUsage, when the receipt's usage was back-filled. */
function tokensOf(value: unknown): Dispatch['tokens'] {
  if (!value || typeof value !== 'object') return undefined
  const usage = value as Record<string, unknown>
  const count = (field: string): number | undefined => typeof usage[field] === 'number' && Number.isFinite(usage[field]) ? usage[field] as number : undefined
  const input = count('inputTokens')
  const output = count('outputTokens')
  const cacheRead = count('cacheReadTokens')
  const write5m = count('cacheWrite5mTokens')
  const write1h = count('cacheWrite1hTokens')
  if (input === undefined || output === undefined || cacheRead === undefined || write5m === undefined || write1h === undefined) return undefined
  return { input, output, cacheRead, cacheWrite: write5m + write1h }
}
