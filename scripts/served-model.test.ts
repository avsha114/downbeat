import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isServedEffort, servedEffortNotes, servedEffortOf, servedEffortWarnings, servedFromStopEvidence, servedModelWarnings, servesRequestedModel } from './served-model.js'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe('served model evidence', () => {
  it('matches a family alias to any release of that family and a full ID to that model only', () => {
    expect(servesRequestedModel('opus', 'claude-opus-5-5')).toBe(true)
    expect(servesRequestedModel('opus', 'claude-opus-4-8')).toBe(true)
    expect(servesRequestedModel('opus', 'claude-sonnet-5-5')).toBe(false)
    expect(servesRequestedModel('opus', 'claude-opus')).toBe(false)
    expect(servesRequestedModel('opus[1m]', 'claude-opus-5-5')).toBe(true)
    expect(servesRequestedModel('claude-opus-5-5[1m]', 'claude-opus-5-5')).toBe(true)
    expect(servesRequestedModel('opus', 'us.anthropic.claude-opus-5-5-v1:0')).toBe(true)
    expect(servesRequestedModel('claude-opus-5-5', 'claude-opus-5')).toBe(false)
    expect(servesRequestedModel('claude-haiku-4-5', 'claude-haiku-4-5-20251001')).toBe(true)
  })

  it('flags a worker served an older release of its family than other workers in the same run', () => {
    const receipt = (role: string, model: string) => ({ stage: '1', role, model: 'opus', served: { models: [model], source: 'transcript' as const } })
    expect(servedModelWarnings([receipt('implementer', 'claude-opus-5'), receipt('correctness', 'claude-opus-5-5')])).toEqual(['1 / implementer: claude-opus-5 served opus while claude-opus-5-5 served other workers in this run'])
    expect(servedModelWarnings([receipt('implementer', 'claude-opus-5-5'), receipt('correctness', 'claude-opus-5-5')])).toEqual([])
    expect(servedModelWarnings([receipt('implementer', 'claude-opus-4-5'), receipt('correctness', 'claude-opus-4-5-20251101')])).toEqual([])
    const sonnet = (role: string, model: string) => ({ ...receipt(role, model), model: 'sonnet' })
    expect(servedModelWarnings([sonnet('implementer', 'claude-sonnet-4-20250514'), sonnet('correctness', 'claude-sonnet-4-5-20250929')])).toEqual(['1 / implementer: claude-sonnet-4-20250514 served sonnet while claude-sonnet-4-5-20250929 served other workers in this run'])
  })

  it('warns about another family, a refusal fallback and a worker served by several models', () => {
    const receipt = (models: string[], fallbacks?: Array<{ from: string; to: string; category?: string }>) => ({ stage: '1', role: 'implementer', model: 'opus', served: { models, source: 'transcript' as const, ...(fallbacks ? { fallbacks } : {}) } })
    expect(servedModelWarnings([receipt(['claude-opus-5-5'])])).toEqual([])
    expect(servedModelWarnings([receipt(['claude-sonnet-5'])])).toEqual(['1 / implementer: requested opus but claude-sonnet-5 served it'])
    expect(servedModelWarnings([receipt(['claude-opus-4-8'], [{ from: 'claude-opus-5-5', to: 'claude-opus-4-8', category: 'cyber' }])])).toEqual(['1 / implementer: claude-opus-5-5 fell back to claude-opus-4-8 (cyber refusal)'])
    expect(servedModelWarnings([receipt(['claude-opus-5-5', 'claude-opus-4-8'])])).toEqual(['1 / implementer: served by several models (claude-opus-5-5, claude-opus-4-8)'])
    expect(servedModelWarnings([{ stage: '1', role: 'implementer', model: 'opus' }])).toEqual([])
  })

  it('reports a substitution a refusal fallback from the requested model explains once, as that fallback', () => {
    const receipt = (models: string[], fallbacks: Array<{ from: string; to: string; category?: string }>) => ({ stage: '1', role: 'implementer', model: 'opus', served: { models, source: 'transcript' as const, fallbacks } })
    expect(servedModelWarnings([receipt(['claude-opus-5-5', 'claude-sonnet-5-5[1m]'], [{ from: 'claude-opus-5-5', to: 'claude-sonnet-5-5', category: 'bio' }])])).toEqual(['1 / implementer: claude-opus-5-5 fell back to claude-sonnet-5-5 (bio refusal)'])
    expect(servedModelWarnings([receipt(['claude-sonnet-5'], [{ from: 'claude-fable-5', to: 'claude-sonnet-5' }])])).toEqual(['1 / implementer: requested opus but claude-sonnet-5 served it', '1 / implementer: claude-fable-5 fell back to claude-sonnet-5'])
  })

  it('reads the models and last Claude Code version the stop hook recorded, and nothing without models', () => {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-served-')); directories.push(directory)
    const path = join(directory, 'request.json')
    expect(servedFromStopEvidence(path)).toBeUndefined()
    writeFileSync(`${path}.worker-stopped`, JSON.stringify({ kind: 'Workflow', handle: 'h' }))
    expect(servedFromStopEvidence(path)).toBeUndefined()
    writeFileSync(`${path}.worker-stopped`, '{ truncated')
    expect(servedFromStopEvidence(path)).toBeUndefined()
    writeFileSync(`${path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'h', models: ['claude-opus-5-5'], versions: ['2.1.284', '2.1.285'] }))
    expect(servedFromStopEvidence(path)).toEqual({ models: ['claude-opus-5-5'], claudeCodeVersion: '2.1.285', source: 'transcript' })
  })

  it('reads the served efforts the stop hook recorded only when every one is an effort word', () => {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-served-')); directories.push(directory)
    const path = join(directory, 'request.json')
    const stopRecord = (extra: object) => writeFileSync(`${path}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'h', models: ['claude-opus-5-5'], versions: ['2.1.292'], ...extra }))
    const withoutEfforts = { models: ['claude-opus-5-5'], claudeCodeVersion: '2.1.292', source: 'transcript' }
    stopRecord({ efforts: ['xhigh', 'high'] })
    expect(servedFromStopEvidence(path)).toEqual({ ...withoutEfforts, efforts: ['xhigh', 'high'] })
    for (const efforts of [[42], 'xhigh', [], ['xhigh', 'X-HIGH']]) {
      stopRecord({ efforts })
      expect(servedFromStopEvidence(path)).toEqual(withoutEfforts)
    }
    stopRecord({})
    expect(servedFromStopEvidence(path)).toEqual(withoutEfforts)
  })
})

describe('served effort evidence', () => {
  it('accepts only a short lowercase word as a served effort', () => {
    expect(isServedEffort('xhigh')).toBe(true)
    expect(isServedEffort('ultra')).toBe(true)
    for (const value of ['XHIGH', '', 'x-high', 'a'.repeat(17), 42, undefined, null]) expect(isServedEffort(value)).toBe(false)
  })

  it('prefers a string perTurnEffort over effort, and falls through a null one', () => {
    expect(servedEffortOf({ perTurnEffort: 'medium', effort: 'xhigh' })).toBe('medium')
    expect(servedEffortOf({ perTurnEffort: null, effort: 'high' })).toBe('high')
    expect(servedEffortOf({ effort: 'low' })).toBe('low')
    expect(servedEffortOf({ perTurnEffort: 'MEDIUM', effort: 'high' })).toBeUndefined()
    expect(servedEffortOf({ effort: 42 })).toBeUndefined()
    expect(servedEffortOf({})).toBeUndefined()
    expect(servedEffortOf(null)).toBeUndefined()
  })

  const receipt = (effort: string | undefined, efforts: string[] | undefined) => ({ stage: '1', role: 'implementer', round: 0, model: 'opus', ...(effort ? { effort } : {}), served: { models: ['claude-opus-5-5'], source: 'transcript' as const, ...(efforts ? { efforts } : {}) } })
  const clampNote = (requested: string) => `1 / implementer / 0: requested ${requested} effort, ran at high (Claude Code lowers xhigh and max to high for a model without them, a settings or organization cap, or a request without thinking)`

  it('warns when a worker ran above or below its requested effort', () => {
    expect(servedEffortWarnings([receipt('high', ['xhigh'])])).toEqual(['1 / implementer / 0: requested high effort but ran at xhigh'])
    expect(servedEffortNotes([receipt('high', ['xhigh'])])).toEqual([])
    expect(servedEffortWarnings([receipt('max', ['xhigh'])])).toEqual(['1 / implementer / 0: requested max effort but ran at xhigh'])
    expect(servedEffortWarnings([receipt('medium', ['medium', 'low'])])).toEqual(['1 / implementer / 0: requested medium effort but ran at low'])
    expect(servedEffortWarnings([receipt('xhigh', ['medium'])])).toEqual(['1 / implementer / 0: requested xhigh effort but ran at medium'])
  })

  it('notes Claude Code lowering xhigh or max to high instead of warning', () => {
    expect(servedEffortWarnings([receipt('xhigh', ['high'])])).toEqual([])
    expect(servedEffortNotes([receipt('xhigh', ['high'])])).toEqual([clampNote('xhigh')])
    expect(servedEffortNotes([receipt('max', ['high'])])).toEqual([clampNote('max')])
    expect(servedEffortWarnings([receipt('xhigh', ['xhigh', 'high'])])).toEqual([])
    expect(servedEffortNotes([receipt('xhigh', ['xhigh', 'high'])])).toEqual([clampNote('xhigh')])
  })

  it('gives only the warning when a lowered effort also ran at an unexpected one', () => {
    expect(servedEffortWarnings([receipt('xhigh', ['high', 'medium'])])).toEqual(['1 / implementer / 0: requested xhigh effort but ran at medium'])
    expect(servedEffortNotes([receipt('xhigh', ['high', 'medium'])])).toEqual([])
  })

  it('reports an identical mismatch once and says nothing without both a requested and a served effort', () => {
    expect(servedEffortWarnings([receipt('high', ['low']), receipt('high', ['low'])])).toEqual(['1 / implementer / 0: requested high effort but ran at low'])
    for (const quiet of [receipt('xhigh', ['xhigh']), receipt('high', undefined), receipt(undefined, ['low'])]) {
      expect(servedEffortWarnings([quiet])).toEqual([])
      expect(servedEffortNotes([quiet])).toEqual([])
    }
  })
})
