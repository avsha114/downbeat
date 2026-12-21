import { canonicalModel } from './served-model.js'
import { isWorkerUsage, type ModelTokens, type WorkerUsage } from './transcript-evidence.js'

/** USD per million tokens. */
export interface ModelPrice { input: number; cacheWrite5m: number; cacheWrite1h: number; cacheRead: number; output: number }
export interface PriceTable { source: string; retrieved: string; models: Record<string, ModelPrice> }
export interface RunCostEstimate { usd: number; covered: number; dispatches: number; unpriced: string[] }

const price = (input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number): ModelPrice => ({ input, cacheWrite5m, cacheWrite1h, cacheRead, output })

// Standard first-party rates. Batch, fast-mode, data-residency and negotiated pricing are not modelled, so an estimate
// is never an invoice. A configuration layer cannot carry this table: it keeps only the keys the plugin default
// declares, which would silently drop any model a user added.
export const LIST_PRICES: PriceTable = {
  source: 'https://platform.claude.com/docs/en/about-claude/pricing',
  retrieved: '2026-12-21',
  models: {
    'claude-fable-5-2': price(8, 10, 16, 0.2, 40),
    'claude-fable-5-1': price(10, 12.5, 20, 0.25, 50),
    'claude-fable-5': price(10, 12.5, 20, 1, 50),
    'claude-opus-5-6': price(4, 5, 8, 0.2, 20),
    'claude-opus-5-5': price(4, 5, 8, 0.2, 20),
    'claude-opus-5': price(5, 6.25, 10, 0.5, 25),
    'claude-opus-4-8': price(5, 6.25, 10, 0.5, 25),
    'claude-sonnet-5-6': price(2, 2.5, 4, 0.1, 10),
    'claude-sonnet-5-5': price(2, 2.5, 4, 0.1, 10),
    'claude-sonnet-5': price(2, 2.5, 4, 0.2, 10),
    'claude-haiku-4-5': price(1, 1.25, 2, 0.1, 5),
  },
}

export function priceFor(model: string, table: PriceTable = LIST_PRICES): ModelPrice | undefined {
  const key = canonicalModel(model)
  return Object.hasOwn(table.models, key) ? table.models[key] : undefined
}

function tokenCost(tokens: ModelTokens, rate: ModelPrice): number {
  return (tokens.inputTokens * rate.input + tokens.cacheWrite5mTokens * rate.cacheWrite5m + tokens.cacheWrite1hTokens * rate.cacheWrite1h + tokens.cacheReadTokens * rate.cacheRead + tokens.outputTokens * rate.output) / 1_000_000
}

// A model without a list price is reported, never priced at zero. Refused legs are not charged.
export function estimateUsageCost(usage: Pick<WorkerUsage, 'byModel' | 'advisor'>, table: PriceTable = LIST_PRICES): { usd: number; unpriced: string[] } {
  let usd = 0
  const unpriced: string[] = []
  for (const [model, tokens] of [...Object.entries(usage.byModel), ...Object.entries(usage.advisor ?? {})]) {
    const rate = priceFor(model, table)
    if (rate) usd += tokenCost(tokens, rate)
    else if (!unpriced.includes(model)) unpriced.push(model)
  }
  return { usd, unpriced }
}

export function estimatedRunCost(run: { receipts: ReadonlyArray<{ usage: unknown }> }, table: PriceTable = LIST_PRICES): RunCostEstimate {
  const estimate: RunCostEstimate = { usd: 0, covered: 0, dispatches: run.receipts.length, unpriced: [] }
  for (const receipt of run.receipts) {
    if (!isWorkerUsage(receipt.usage)) continue
    const cost = estimateUsageCost(receipt.usage, table)
    estimate.usd += cost.usd
    estimate.covered++
    for (const model of cost.unpriced) if (!estimate.unpriced.includes(model)) estimate.unpriced.push(model)
  }
  return estimate
}
