import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { estimatedRunCost, estimateUsageCost, LIST_PRICES, priceFor } from './list-prices.js'
import { evidenceFromLines } from './transcript-evidence.js'

const tokens = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, messages: 1 })

describe('list-price estimates', () => {
  it('pins the per-million-token list prices and where they came from', () => {
    const row = (input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number) => ({ input, cacheWrite5m, cacheWrite1h, cacheRead, output })
    expect(LIST_PRICES).toEqual({
      source: 'https://platform.claude.com/docs/en/about-claude/pricing',
      retrieved: '2026-12-21',
      models: {
        'claude-fable-5-2': row(8, 10, 16, 0.2, 40),
        'claude-fable-5-1': row(10, 12.5, 20, 0.25, 50),
        'claude-fable-5': row(10, 12.5, 20, 1, 50),
        'claude-opus-5-6': row(4, 5, 8, 0.2, 20),
        'claude-opus-5-5': row(4, 5, 8, 0.2, 20),
        'claude-opus-5': row(5, 6.25, 10, 0.5, 25),
        'claude-opus-4-8': row(5, 6.25, 10, 0.5, 25),
        'claude-sonnet-5-6': row(2, 2.5, 4, 0.1, 10),
        'claude-sonnet-5-5': row(2, 2.5, 4, 0.1, 10),
        'claude-sonnet-5': row(2, 2.5, 4, 0.2, 10),
        'claude-haiku-4-5': row(1, 1.25, 2, 0.1, 5),
      },
    })
  })

  it('prices context-window, snapshot and cloud-provider names of a model as that model', () => {
    expect(priceFor('claude-opus-5-5[1m]')).toBe(LIST_PRICES.models['claude-opus-5-5'])
    expect(priceFor('claude-haiku-4-5-20251001')).toBe(LIST_PRICES.models['claude-haiku-4-5'])
    expect(priceFor('us.anthropic.claude-sonnet-5-v1:0')).toBe(LIST_PRICES.models['claude-sonnet-5'])
    expect(priceFor('claude-opus-5-5-preview')).toBeUndefined()
    expect(priceFor('toString')).toBeUndefined()
  })

  it('lists a model without a list price as unpriced instead of pricing it at zero', () => {
    expect(estimateUsageCost({ byModel: { 'claude-opus-9': tokens(1_000_000, 0) }, advisor: { 'claude-opus-5-5': tokens(1_000_000, 1_000_000) } })).toEqual({ usd: 24, unpriced: ['claude-opus-9'] })
  })

  it('estimates the fixture worker at the hand-computed list price, advisor included and refused legs excluded', () => {
    const { usage } = evidenceFromLines(readFileSync(resolve('fixtures/worker-transcript.jsonl'), 'utf8').split('\n'))
    // Sonnet 5: 7 x 2 + 26,636 x 2.5 + 4,778 x 4 + 149,446 x 0.2 + 606 x 10 = 121,665.2
    // Opus 5.5 advisor: 53,793 x 4 + 12,252 x 20 = 460,212; Opus 4.8: 2 x 5 + 41,444 x 0.5 + 241 x 25 = 26,757
    const cost = estimateUsageCost(usage)
    expect(cost.unpriced).toEqual([])
    expect(cost.usd).toBeCloseTo((121_665.2 + 460_212 + 26_757) / 1_000_000, 10)
  })

  it('covers only the receipts that carry transcript usage', () => {
    const { usage } = evidenceFromLines(readFileSync(resolve('fixtures/worker-transcript.jsonl'), 'utf8').split('\n'))
    const receipts = [{ usage }, { usage: { input_tokens: 100, output_tokens: 50 } }, { usage: null }]
    expect(estimatedRunCost({ receipts })).toEqual({ usd: estimateUsageCost(usage).usd, covered: 1, dispatches: 3, unpriced: [] })
  })
})
