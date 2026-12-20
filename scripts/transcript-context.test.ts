import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { contextReader } from './transcript-context.js'
import { evidenceFromLines, readTranscriptEvidence } from './transcript-evidence.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const fixtureLines = () => readFileSync(resolve('fixtures/worker-transcript.jsonl'), 'utf8').split('\n')

function compactBoundary(compactMetadata?: object, subtype = 'compact_boundary', type = 'system') {
  return { type, subtype, content: 'Conversation compacted', ...(compactMetadata ? { compactMetadata } : {}), timestamp: '2026-11-01T10:00:00.000Z' }
}

const tool = (name: string) => ({ name, description: `${name} tool`, input_schema: { type: 'object' }, eager_input_streaming: true })
const ADVISOR = { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5-5', defer_loading: false }

function requestShape(tools: unknown[]) {
  return { agentId: 'a1', sessionId: 's1', shape: { system: [], tools }, shapeHash: 'hash', timestamp: '2026-11-01T10:00:00.000Z', type: 'api-request-shape', version: '2.1.316' }
}

function recordsOf(...records: unknown[]) {
  const reader = contextReader()
  for (const record of records) reader.read(record)
  return reader.records()
}

describe('reading compactions from a worker transcript', () => {
  it('records the trigger and pre-compaction size of a compact boundary', () => {
    expect(recordsOf(compactBoundary({ trigger: 'auto', preTokens: 376382, postTokens: 12000 }))).toEqual({ compactions: [{ trigger: 'auto', preTokens: 376382 }] })
  })

  it('records an unknown trigger when the boundary carries no compaction metadata', () => {
    expect(recordsOf(compactBoundary())).toEqual({ compactions: [{ trigger: 'unknown' }] })
  })

  it('omits a pre-compaction size that is not a positive finite number', () => {
    expect(recordsOf(compactBoundary({ trigger: 'manual', preTokens: '376382' }), compactBoundary({ trigger: 'auto', preTokens: -1 }), compactBoundary({ trigger: '', preTokens: null })))
      .toEqual({ compactions: [{ trigger: 'manual' }, { trigger: 'auto' }, { trigger: 'unknown' }] })
  })

  it('does not count a microcompact boundary or a compact boundary subtype on a non-system record', () => {
    expect(recordsOf(compactBoundary({ trigger: 'auto', preTokens: 1000 }, 'microcompact_boundary'))).toEqual({})
    expect(recordsOf(compactBoundary({ trigger: 'auto', preTokens: 1000 }, 'compact_boundary', 'user'), compactBoundary({ trigger: 'auto' }, 'compact_boundary', 'assistant'))).toEqual({})
  })
})

describe('reading served tools from a worker transcript', () => {
  it('unites the tool names of every request shape in first-seen order, from objects and bare strings', () => {
    const first = requestShape([tool('Read'), tool('Bash'), tool('StructuredOutput'), ADVISOR])
    const second = requestShape([tool('Bash'), 'Write', tool('Read'), 'Edit'])
    expect(recordsOf(first, second)).toEqual({ servedTools: ['Read', 'Bash', 'StructuredOutput', 'advisor', 'Write', 'Edit'] })
  })

  it('skips tool entries without a usable name', () => {
    expect(recordsOf(requestShape([42, null, { type: 'x' }, '', { name: '' }, tool('Read')]))).toEqual({ servedTools: ['Read'] })
    expect(recordsOf(requestShape([42, null, { type: 'x' }]), { type: 'api-request-shape', shape: { tools: 'Read' } }, { type: 'api-request-shape' })).toEqual({})
  })

  it('returns no keys when nothing was read', () => {
    expect(recordsOf()).toEqual({})
    expect(recordsOf(null, 42, 'text', [], { type: 'assistant' })).toEqual({})
  })
})

describe('context records in worker evidence', () => {
  it('adds compactions and served tools to the usage of a transcript that records them', () => {
    const lines = [...fixtureLines(), JSON.stringify(compactBoundary({ trigger: 'auto', preTokens: 376382 })), JSON.stringify(requestShape([tool('Read'), ADVISOR]))]
    const { usage } = evidenceFromLines(lines)
    expect(usage.compactions).toEqual([{ trigger: 'auto', preTokens: 376382 }])
    expect(usage.servedTools).toEqual(['Read', 'advisor'])
  })

  it('adds neither key to the usage of a transcript without those records', () => {
    const { usage } = evidenceFromLines(fixtureLines())
    expect(usage).not.toHaveProperty('compactions')
    expect(usage).not.toHaveProperty('servedTools')
  })

  it('collects compactions and served tools across all of a worker\'s transcripts', () => {
    const root = mkdtempSync(join(tmpdir(), 'downbeat-transcript-context-')); roots.push(root)
    const first = join(root, 'agent-first.jsonl')
    const second = join(root, 'agent-second.jsonl')
    writeFileSync(first, [...fixtureLines(), JSON.stringify(compactBoundary({ trigger: 'auto', preTokens: 376382 })), JSON.stringify(requestShape([tool('Read'), tool('Bash')]))].join('\n'))
    writeFileSync(second, [JSON.stringify(compactBoundary({ trigger: 'manual' })), JSON.stringify(requestShape([tool('Bash'), tool('Write')]))].join('\n'))
    const evidence = readTranscriptEvidence([first, second])
    expect(evidence?.usage.compactions).toEqual([{ trigger: 'auto', preTokens: 376382 }, { trigger: 'manual' }])
    expect(evidence?.usage.servedTools).toEqual(['Read', 'Bash', 'Write'])
  })
})
