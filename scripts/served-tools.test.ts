import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { definitionTools, servedToolWarnings, type ServedToolsReceipt } from './served-tools.js'
import { setupWorkers, workerAgentType, workerIdentity } from './worker-setup.js'

const SERVER = 'downbeat_worker_a1b2c3d4e5f6'
const implementerVerb = (verb: string) => `mcp__${SERVER}_v2_implementer__${verb}`
const reviewerVerb = (verb: string) => `mcp__${SERVER}_v2_reviewer__${verb}`
const FOREIGN_BIND = 'mcp__downbeat_worker_0f0f0f0f0f0f_v2_implementer__bind'
const IMPLEMENTER_VERBS = ['bind', 'call', 'complete'].map(implementerVerb)
const REVIEWER_VERBS = ['bind', 'call', 'complete'].map(reviewerVerb)
const SERVED_IMPLEMENTER_TOOLS = ['Read', 'Bash', 'Write', 'Edit', 'StructuredOutput', ...IMPLEMENTER_VERBS, 'advisor']
const SERVED_REVIEWER_TOOLS = ['Read', 'Bash', 'StructuredOutput', ...REVIEWER_VERBS, 'advisor', 'Agent']

const transcriptUsage = (servedTools?: string[]) => ({
  source: 'transcript', transcripts: 1, messages: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, byModel: {},
  ...(servedTools ? { servedTools } : {}),
})

function dispatch(label: string, usage: unknown): ServedToolsReceipt {
  const [stage, role, round] = label.split('/')
  return { stage, role, round: Number(round), usage }
}

const offered = (label: string, tools: string[]) => dispatch(label, transcriptUsage(tools))

describe('served tool warnings', () => {
  it('warns once that Grep and Glob were not offered while ignoring Claude Code\'s own tools', () => {
    expect(servedToolWarnings([offered('1/implementer/0', SERVED_IMPLEMENTER_TOOLS)]))
      .toEqual(['Grep, Glob: listed in the worker definitions but not offered to 1 of 1 dispatches with recorded tools'])
  })

  it('has nothing to warn about when the offered tools match the definition', () => {
    expect(servedToolWarnings([offered('1/implementer/0', ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', ...IMPLEMENTER_VERBS])])).toEqual([])
  })

  it('names extras and missing downbeat tools per dispatch and groups missing built-ins across the run', () => {
    const receipts = [
      offered('1/implementer/0', SERVED_IMPLEMENTER_TOOLS),
      offered('1/correctness/0', SERVED_REVIEWER_TOOLS),
      offered('2/security/0', ['Read', 'Grep', 'Bash', reviewerVerb('bind'), reviewerVerb('call')]),
      dispatch('2/implementer/0', null),
      offered('1/correctness/0', SERVED_REVIEWER_TOOLS),
    ]
    expect(servedToolWarnings(receipts)).toEqual([
      '1 / correctness / 0: offered tools outside its definition: Agent',
      '2 / security / 0: not offered its downbeat tools: complete',
      'Grep, Glob: listed in the worker definitions but not offered to 3 of 4 dispatches with recorded tools',
      'Glob: listed in the worker definitions but not offered to 1 of 4 dispatches with recorded tools',
    ])
  })

  it('judges a reviewer against the reviewer definition, so implementer tools are extras and its own verbs are missing', () => {
    expect(servedToolWarnings([offered('3/correctness/0', ['Read', 'Grep', 'Glob', 'Bash', 'Write', ...IMPLEMENTER_VERBS])])).toEqual([
      `3 / correctness / 0: offered tools outside its definition: Write, ${IMPLEMENTER_VERBS.join(', ')}`,
      '3 / correctness / 0: not offered its downbeat tools: bind, call, complete',
    ])
  })

  it('treats another worker server\'s downbeat tool as outside the definition', () => {
    expect(servedToolWarnings([offered('4/implementer/0', ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', ...IMPLEMENTER_VERBS, FOREIGN_BIND])]))
      .toEqual([`4 / implementer / 0: offered tools outside its definition: ${FOREIGN_BIND}`])
  })

  it('does not report missing downbeat tools when ToolSearch may defer them', () => {
    expect(servedToolWarnings([offered('5/implementer/0', ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', 'ToolSearch'])]))
      .toEqual(['5 / implementer / 0: offered tools outside its definition: ToolSearch'])
  })

  it('neither warns about nor counts dispatches without recorded tools', () => {
    const sdkUsage = { input_tokens: 100, output_tokens: 50 }
    expect(servedToolWarnings([dispatch('6/implementer/0', null), dispatch('6/correctness/0', sdkUsage), dispatch('6/security/0', transcriptUsage())])).toEqual([])
    expect(servedToolWarnings([dispatch('6/implementer/0', null), dispatch('6/correctness/0', transcriptUsage()), offered('6/implementer/1', SERVED_IMPLEMENTER_TOOLS)]))
      .toEqual(['Grep, Glob: listed in the worker definitions but not offered to 1 of 1 dispatches with recorded tools'])
  })
})

describe('definition tools', () => {
  const plugin = resolve('..')
  const profiles: string[] = []
  const agent = process.env.AI_AGENT
  beforeEach(() => { process.env.AI_AGENT = 'claude-code_2-1-292_agent' })
  afterEach(() => {
    for (const profile of profiles.splice(0)) rmSync(profile, { recursive: true, force: true })
    if (agent === undefined) delete process.env.AI_AGENT; else process.env.AI_AGENT = agent
  })

  it('match the tools of the worker definitions setup generates, for both kinds', () => {
    const profile = mkdtempSync(join(tmpdir(), 'downbeat-served-tools-')); profiles.push(profile)
    setupWorkers(plugin, profile)
    const { server } = workerIdentity(plugin, profile)
    for (const kind of ['implementer', 'reviewer'] as const) {
      const definition = readFileSync(join(profile, 'agents', `${workerAgentType(plugin, profile, kind)}.md`), 'utf8')
      expect(parse(definition.split('---')[1]).tools).toEqual(definitionTools(kind, server))
    }
  })
})
