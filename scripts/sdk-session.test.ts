import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { parseImplementation } from './implementation.js'
import { renderReport } from './report.js'
import { sdkDispatcher, type ReviewJob } from './review-standalone.js'
import { parseReview } from './review.js'
import { prepare, status, type Run } from './runner.js'
import { childOptions, type Dispatch } from './transport.js'
import { rateLimitWindows, runSdkSession, SDK_MAX_CONTINUATIONS, SDK_TIMEOUT_MS, SdkRateLimits, type SdkEvent } from './sdk-session.js'
import { completeWorker, fingerprint, startWorker } from './workflow.js'

process.env.DOWNBEAT_CLAUDE_EXECUTABLE = 'bundled'
const mock = vi.hoisted(() => ({ query: vi.fn(), closes: 0 }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mock.query }))
const request: Dispatch = { role: 'correctness', model: 'opus', effort: 'high', worktree: '/tmp/worker', prompt: 'Review both acceptance items.', mcp: [] }
const job: ReviewJob = { label: 'correctness', dispatch: request, prompt: request.prompt, validate: parseReview }
const complete = { complete: true, findings: [], resolved: [], summary: 'Both items reviewed and checked.' }
function result(extra: Record<string, unknown> = {}) {
  return { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', terminal_reason: 'completed', session_id: 'same-session', num_turns: 3, total_cost_usd: 0.2, duration_ms: 100, usage: { input_tokens: 10 }, modelUsage: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 5 } }, ...extra }
}
function stream(messages: unknown[]) {
  return { close() { mock.closes++ }, async *[Symbol.asyncIterator]() { yield* messages } }
}
function repositoryWithPlan(): string {
  const repository = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-sdk-journal-')))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(repository, 'plan.yaml'), stringify(fixturePlan()))
  git('add', '.'); git('commit', '-m', 'initial')
  return repository
}

function review(events: SdkEvent[] = []) { return sdkDispatcher(resolve('..'))(job, { onEvent: event => events.push(event) }) }
afterEach(() => { mock.query.mockReset(); mock.closes = 0; vi.useRealTimers() })

describe('SDK reviewer sessions', () => {
  it('records the served model, Claude Code version and refusal fallback, never a synthetic placeholder', async () => {
    const events: SdkEvent[] = []
    mock.query.mockReturnValueOnce(stream([
      { type: 'system', subtype: 'init', model: 'claude-opus-5-5', claude_code_version: '2.1.285', session_id: 'same-session' },
      { type: 'assistant', parent_tool_use_id: null, session_id: 'same-session', message: { model: '<synthetic>', content: [] } },
      { type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', scope: 'session', original_model: 'claude-opus-5-5', fallback_model: 'claude-opus-4-8', request_id: null, api_refusal_category: 'cyber', session_id: 'same-session' },
      { type: 'assistant', parent_tool_use_id: null, session_id: 'same-session', message: { model: 'claude-opus-4-8', content: [] } },
      result({ structured_output: complete }),
    ]))
    const receipt = await review(events)
    expect(receipt.served).toEqual({ models: ['claude-opus-4-8'], claudeCodeVersion: '2.1.285', source: 'sdk-stream', fallbacks: [{ from: 'claude-opus-5-5', to: 'claude-opus-4-8', category: 'cyber' }] })
    expect(receipt).toMatchObject({ sdk: { models: ['claude-opus-4-8'] } })
    expect(events.find(event => event.type === 'fallback')?.text).toBe('claude-opus-5-5 refused (cyber); the session continues on claude-opus-4-8')
    const [{ prompt }] = mock.query.mock.calls.map(([input]) => input)
    expect(prompt).toContain('In the final two minutes, persist the required result')
  })

  it('records a null stop reason, no continuation and no observed model for a session that reports none', async () => {
    mock.query.mockReturnValue(stream([result({ stop_reason: undefined, modelUsage: undefined, structured_output: complete })]))
    expect(await review()).toMatchObject({ sdk: { continuations: 0, models: [], attempts: [{ stopReason: null, modelUsage: {} }] }, served: { models: [], source: 'sdk-stream' } })
  })

  it('resumes only the same unfinished session with stable instructions and shared accounting', async () => {
    const events: SdkEvent[] = []
    mock.query.mockReturnValueOnce(stream([result()])).mockReturnValueOnce(stream([
      { type: 'assistant', parent_tool_use_id: null, session_id: 'same-session', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Both callers now use the new behavior.' }, { type: 'tool_use', name: 'Bash' }] } },
      result({ stop_reason: 'tool_use', structured_output: complete, num_turns: 4 }),
    ]))
    const receipt = await review(events)
    const [first, second] = mock.query.mock.calls.map(([input]) => input)
    expect(first.options.resume).toBeUndefined()
    expect(second.options.resume).toBe('same-session')
    expect(second.options.abortController).toBe(first.options.abortController)
    expect(second.options.systemPrompt).toBe(first.options.systemPrompt)
    expect(second.options.systemPrompt).toContain('a progress summary, milestone or offer to continue is not completion')
    expect(first.prompt).toContain('SDK execution deadline:')
    expect(second.options.maxTurns).toBe(first.options.maxTurns - 3)
    expect(second.options.cwd).toBe(first.options.cwd)
    expect(receipt).toMatchObject({ result: complete, costUsd: 0.4, sdk: { continuations: 1, models: ['claude-opus-5-5'], attempts: [{ numTurns: 3, modelUsage: result().modelUsage }, { numTurns: 4 }] } })
    expect(events.map(event => event.type)).toEqual(['result', 'continuation', 'progress', 'tool', 'result'])
    expect(mock.closes).toBe(2)
  })

  it('appends the deadline to the job\'s prompt', async () => {
    mock.query.mockReturnValueOnce(stream([result({ structured_output: complete })]))
    await review()
    expect(mock.query.mock.calls[0][0].prompt.startsWith(`${request.prompt}\n\nSDK execution deadline:`)).toBe(true)
  })

  it('preserves a reviewer\'s incomplete report without automatic continuation', async () => {
    const incomplete = { complete: false, findings: [], resolved: [], summary: 'Concrete missing prerequisite; retained what was reviewed.' }
    mock.query.mockReturnValue(stream([result({ structured_output: incomplete })]))
    expect((await review()).result).toEqual(incomplete)
    expect(mock.query).toHaveBeenCalledTimes(1)
  })

  it('rejects a contradictory report instead of retrying or declaring completion', async () => {
    const finding = { id: 'C1', severity: 'major', file: 'a.ts', description: 'Defect', evidence: 'Path', fixedWhen: 'Fixed' }
    mock.query.mockReturnValue(stream([result({ structured_output: { ...complete, findings: [finding], resolved: ['C1'] } })]))
    await expect(review()).rejects.toThrow('both open and resolved')
    expect(mock.query).toHaveBeenCalledTimes(1)
  })

  it.each([
    { stop_reason: 'refusal', result: 'A concrete refusal category' },
    { subtype: 'error_max_turns', is_error: true, errors: ['Turn limit reached'] },
    { stop_reason: 'max_tokens', result: 'Output truncated' },
    { terminal_reason: 'budget_exhausted', result: 'Budget exhausted' },
  ])('retains terminal evidence without retrying $stop_reason $subtype $terminal_reason', async terminal => {
    const events: SdkEvent[] = []
    mock.query.mockReturnValue(stream([result(terminal)]))
    await expect(review(events)).rejects.toThrow('SDK worker')
    expect(mock.query).toHaveBeenCalledTimes(1)
    expect(events[0]).toMatchObject({ type: 'result', attempt: { stopReason: terminal.stop_reason ?? 'end_turn', modelUsage: result().modelUsage } })
    if (terminal.errors) expect(events[0].errors).toEqual(terminal.errors)
    expect(events.at(-1)?.type).toBe('error')
  })

  it('bounds early-stop continuations independently of the repair budget', async () => {
    mock.query.mockImplementation(() => stream([result()]))
    await expect(review()).rejects.toThrow('after two continuations')
    expect(mock.query).toHaveBeenCalledTimes(SDK_MAX_CONTINUATIONS + 1)
    expect(mock.query.mock.calls.map(([input]) => input.options.maxTurns)).toEqual([400, 397, 394])
    expect(mock.closes).toBe(SDK_MAX_CONTINUATIONS + 1)
  })

  it('does not reset exhausted or unknown turn accounting', async () => {
    mock.query.mockReturnValueOnce(stream([result({ num_turns: 399 })])).mockReturnValueOnce(stream([result({ num_turns: 1 })]))
    await expect(review()).rejects.toThrow('turn budget exhausted')
    expect(mock.query).toHaveBeenCalledTimes(2)
    mock.query.mockReset().mockReturnValue(stream([result({ num_turns: undefined })]))
    await expect(review()).rejects.toThrow('turn accounting')
    expect(mock.query).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ session_id: 'new-session', structured_output: complete }, 'different session'],
    [{ num_turns: 398, structured_output: complete }, 'shared turn budget'],
  ])('rejects a continuation that loses session or budget identity', async (changed, error) => {
    mock.query.mockReturnValueOnce(stream([result()])).mockReturnValueOnce(stream([result(changed)]))
    await expect(review()).rejects.toThrow(error)
    expect(mock.query).toHaveBeenCalledTimes(2)
    expect(mock.closes).toBe(2)
  })

  it('waits for background tasks and a subsequent model result before accepting completion', async () => {
    mock.query.mockReturnValue(stream([
      { type: 'system', subtype: 'task_started', task_id: 'check', session_id: 'same-session' },
      result({ structured_output: complete }),
      { type: 'system', subtype: 'task_notification', task_id: 'check', status: 'completed', session_id: 'same-session', summary: 'Check output is ready.' },
      result({ structured_output: { ...complete, summary: 'Inspected the finished check.' }, num_turns: 5 }),
    ]))
    expect((await review()).result).toMatchObject({ summary: 'Inspected the finished check.' })
    expect(mock.query).toHaveBeenCalledTimes(1)
  })

  it('does not accept a result while a background task remains unresolved', async () => {
    mock.query.mockReturnValue(stream([{ type: 'system', subtype: 'task_started', task_id: 'check' }, result({ structured_output: complete })]))
    await expect(review()).rejects.toThrow('background work still active')
    expect(mock.query).toHaveBeenCalledTimes(1)
  })

  it('warns through a tool hook near the deadline and keeps the role\'s tool guard', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const signals: unknown[] = []
    mock.query.mockImplementation(({ options }) => ({ close() {}, async *[Symbol.asyncIterator]() {
      vi.setSystemTime(Date.now() + SDK_TIMEOUT_MS - 60_000)
      for (const group of options.hooks.PostToolUse) for (const hook of group.hooks) signals.push(await hook({ hook_event_name: 'PostToolUse' }, 'tool-1', { signal: options.abortController.signal }))
      yield result({ structured_output: { ...complete, complete: false, summary: 'One item done; remaining caller documented.' } })
    } }))
    const receipt = await review()
    expect(signals).toEqual([{ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.stringContaining('60s remain') } }])
    expect(mock.query.mock.calls[0][0].options.hooks.PreToolUse).toHaveLength(1)
    expect(receipt.result).toMatchObject({ complete: false })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('runs its timing hook after a session\'s own tool hooks, without replacing them', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const onTool = vi.fn(async () => ({}))
    const signals: unknown[] = []
    mock.query.mockImplementation(({ options }) => ({ close() {}, async *[Symbol.asyncIterator]() {
      vi.setSystemTime(Date.now() + SDK_TIMEOUT_MS - 60_000)
      for (const group of options.hooks.PostToolUse) for (const hook of group.hooks) signals.push(await hook({ hook_event_name: 'PostToolUse' }, 'tool-1', { signal: options.abortController.signal }))
      yield result({ structured_output: complete })
    } }))
    await runSdkSession(request.prompt, { ...childOptions(request, {}, new AbortController()), hooks: { PostToolUse: [{ hooks: [onTool] }] } }, parseReview)
    expect(onTool).toHaveBeenCalledTimes(1)
    expect(signals).toEqual([{}, { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.stringContaining('60s remain') } }])
  })

  it('enforces one wall-clock deadline across resumed queries and clears all timers', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    mock.query.mockReturnValueOnce(stream([result()])).mockImplementationOnce(({ options }) => ({ close() { mock.closes++ }, async *[Symbol.asyncIterator]() {
      await new Promise<void>(resolve => options.abortController.signal.addEventListener('abort', () => resolve()))
      throw new Error('aborted')
    } }))
    const pending = expect(review()).rejects.toThrow('deadline exceeded')
    await vi.advanceTimersByTimeAsync(SDK_TIMEOUT_MS)
    await pending
    expect(mock.query).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the status an implementer result reports', () => {
  const implementerRequest: Dispatch = { ...request, role: 'implementer', prompt: 'Implement both acceptance items.' }
  const runImplementer = () => runSdkSession(implementerRequest.prompt, childOptions(implementerRequest, {}, new AbortController()), parseImplementation)

  it('refuses a status that contradicts complete and accepts one that agrees with it', () => {
    expect(() => parseImplementation({ complete: true, status: 'partial', summary: 'Unfinished' })).toThrow('Implementation status contradicts complete')
    expect(() => parseImplementation({ complete: false, status: 'complete', summary: 'Finished' })).toThrow('Implementation status contradicts complete')
    expect(parseImplementation({ complete: false, status: 'scope-change', summary: 'Needs a contract change' }).status).toBe('scope-change')
    expect(parseImplementation({ complete: true, status: 'complete', summary: 'Finished' }).status).toBe('complete')
    expect(parseImplementation({ complete: false, summary: 'Needs a contract change' }).status).toBeUndefined()
  })

  it.each(['partial', 'blocked', 'scope-change'])('preserves an explicit %s without automatic continuation', async status => {
    mock.query.mockReturnValue(stream([result({ structured_output: { complete: false, status, summary: 'Concrete missing prerequisite; retained completed edits.' } })]))
    expect((await runImplementer()).result).toMatchObject({ complete: false, status })
    expect(mock.query).toHaveBeenCalledTimes(1)
  })

  it('rejects a contradictory result instead of retrying or declaring completion', async () => {
    mock.query.mockReturnValue(stream([result({ structured_output: { complete: true, status: 'partial', summary: 'Unfinished' } })]))
    await expect(runImplementer()).rejects.toThrow('contradicts')
    expect(mock.query).toHaveBeenCalledTimes(1)
  })

  it('leaves a worker uncompleted on a contradictory result and records an explicit scope-change', () => {
    const worktree = repositoryWithPlan()
    const requests = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-implementer-status-')))
    try {
      const dispatch = { ...implementerRequest, worktree }
      const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
      const path = join(requests, `${id}.json`)
      writeFileSync(path, JSON.stringify({ id, dispatch, beforeHash: fingerprint(worktree), agentType: 'downbeat-worker-000000000000-implementer-v2' }))
      startWorker(path)
      expect(() => completeWorker(path, JSON.stringify({ complete: true, status: 'blocked', summary: 'Unfinished' }))).toThrow('Implementation status contradicts complete')
      expect(existsSync(`${path}.complete`)).toBe(false)
      completeWorker(path, JSON.stringify({ complete: false, status: 'scope-change', summary: 'Needs a contract change' }))
      expect(JSON.parse(readFileSync(`${path}.complete`, 'utf8')).result.status).toBe('scope-change')
    } finally { for (const directory of [worktree, requests]) rmSync(directory, { force: true, recursive: true }) }
  })
})

describe('the served block of a journal receipt', () => {
  const recordedReceipt: Run['receipts'][number] = {
    stage: '1', role: 'implementer', round: 0, model: 'opus', effort: 'high', session: 'recorded-session', result: { complete: true, summary: 'Done' }, costUsd: null, usage: null, durationMs: 100, treeHash: 'recorded-tree',
    served: { models: ['claude-opus-5-5'], source: 'transcript' },
  }
  const withServed = (changes: Record<string, unknown>) => ({ served: { ...recordedReceipt.served, ...changes } })
  const servedRow = ({ label = '1', requested = 'opus / high', models = 'claude-opus-5-5', efforts = 'unknown', version = 'unknown' } = {}) => `| ${label} / implementer / 0 | ${requested} | ${models} | ${efforts} | ${version} |`
  const SERVED_TABLE_HEADER = '| Stage / role / round | Requested | Served | Served effort | Claude Code |'
  const FALLBACK = { from: 'claude-opus-5-5', to: 'claude-opus-4-8' }
  const fallbackWarning = (cause = '') => `- Warning: 1 / implementer: claude-opus-5-5 fell back to claude-opus-4-8${cause}`

  interface RecordedAlternative { alternative: string; changes: Record<string, unknown>; rendered: string[]; absent?: string[] }
  const alternatives: RecordedAlternative[] = [
    { alternative: 'no requested model', changes: { model: undefined }, rendered: [servedRow({ requested: 'unknown / high' })] },
    { alternative: 'no requested effort', changes: { effort: undefined }, rendered: [servedRow({ requested: 'opus / unknown' })] },
    { alternative: 'a requested model the report escapes', changes: { model: 'opus[1m]' }, rendered: [servedRow({ requested: 'opus&#91;1m&#93; / high' })] },
    { alternative: 'a stage name the report escapes', changes: { stage: 'stage_one' }, rendered: [servedRow({ label: 'stage&#95;one' })] },
    { alternative: 'no served block', changes: { served: undefined }, rendered: ['## Served models'], absent: [SERVED_TABLE_HEADER] },
    { alternative: 'no served models', changes: withServed({ models: [] }), rendered: [servedRow({ models: 'unavailable' })] },
    { alternative: 'one served model', changes: withServed({ models: ['claude-opus-4-8'] }), rendered: [servedRow({ models: 'claude-opus-4-8' })] },
    { alternative: 'several served models', changes: withServed({ models: ['claude-opus-5-5', 'claude-opus-4-8'] }), rendered: [servedRow({ models: 'claude-opus-5-5, claude-opus-4-8' }), '- Warning: 1 / implementer: served by several models (claude-opus-5-5, claude-opus-4-8)'] },
    { alternative: 'a Claude Code version', changes: withServed({ claudeCodeVersion: '2.1.285' }), rendered: [servedRow({ version: '2.1.285' })] },
    { alternative: 'no Claude Code version', changes: withServed({ claudeCodeVersion: undefined }), rendered: [servedRow()] },
    { alternative: 'no fallback list', changes: withServed({ fallbacks: undefined }), rendered: [servedRow()], absent: [fallbackWarning()] },
    { alternative: 'an empty fallback list', changes: withServed({ fallbacks: [] }), rendered: [servedRow()], absent: [fallbackWarning()] },
    { alternative: 'a fallback with a refusal category', changes: withServed({ fallbacks: [{ ...FALLBACK, category: 'cyber' }] }), rendered: [fallbackWarning(' (cyber refusal)')] },
    { alternative: 'a fallback without a refusal category', changes: withServed({ fallbacks: [FALLBACK] }), rendered: [fallbackWarning()] },
    { alternative: 'several fallbacks', changes: withServed({ fallbacks: [FALLBACK, { from: 'claude-opus-4-8', to: 'claude-opus-4-7' }] }), rendered: [fallbackWarning(), '- Warning: 1 / implementer: claude-opus-4-8 fell back to claude-opus-4-7'] },
    { alternative: 'no served efforts list', changes: withServed({ efforts: undefined }), rendered: [servedRow()] },
    { alternative: 'an empty served efforts list', changes: withServed({ efforts: [] }), rendered: [servedRow({ efforts: '' })] },
    { alternative: 'one served effort', changes: withServed({ efforts: ['high'] }), rendered: [servedRow({ efforts: 'high' })] },
    { alternative: 'several served efforts', changes: withServed({ efforts: ['high', 'medium'] }), rendered: [servedRow({ efforts: 'high, medium' }), '- Warning: 1 / implementer / 0: requested high effort but ran at medium'] },
  ]

  let repository = ''
  let runDir = ''
  let prepared: Run
  beforeAll(() => {
    repository = repositoryWithPlan()
    ;({ runDir, run: prepared } = prepare(join(repository, 'plan.yaml'), repository))
  })
  afterAll(() => { rmSync(repository, { force: true, recursive: true }) })

  for (const { alternative, changes, rendered, absent = [] } of alternatives) {
    it(`reads back and renders ${alternative}`, () => {
      const receipt = { ...recordedReceipt, ...changes }
      writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...prepared, receipts: [receipt] }, null, 2))

      const run = status(runDir)

      expect(run.receipts).toEqual([receipt])
      const lines = renderReport(run).split('\n')
      expect(lines).toEqual(expect.arrayContaining(rendered))
      for (const line of absent) expect(lines).not.toContain(line)
    })
  }
})

describe('account rate limits an SDK child reports', () => {
  const resets = 1791342000
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString()

  it('reports every window of a rate_limit_event in percent used with an ISO reset', async () => {
    const events: SdkEvent[] = []
    mock.query.mockReturnValueOnce(stream([
      { type: 'rate_limit_event', uuid: 'u1', session_id: 'same-session', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.96, resetsAt: resets, surpassedThreshold: 0.9,
        unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: resets - 172_800 }, seven_day: { utilization: 0.96, resetsAt: resets } } } },
      result({ structured_output: complete }),
    ]))
    await review(events)
    expect(events.filter(event => event.type === 'rate-limit')).toEqual([{ type: 'rate-limit', elapsedMs: expect.any(Number), session: 'same-session', text: 'Rate limit allowed_warning: seven_day 96%, five_hour 40%',
      rateLimits: [{ kind: 'seven_day', percentUsed: 96, resetsAt: iso(resets) }, { kind: 'five_hour', percentUsed: 40, resetsAt: iso(resets - 172_800) }] }])
  })

  it('reads a rejected window that carries no utilization as used up, and drops what it cannot read', () => {
    expect(rateLimitWindows({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: resets })).toEqual([{ kind: 'five_hour', percentUsed: 100, resetsAt: iso(resets) }])
    expect(rateLimitWindows({ status: 'rejected', rateLimitType: 'seven_day', utilization: 0.97 })).toEqual([{ kind: 'seven_day', percentUsed: 100 }])
    expect(rateLimitWindows({ status: 'allowed', rateLimitType: 'seven_day', utilization: 1.08, resetsAt: resets })).toEqual([{ kind: 'seven_day', percentUsed: 108, resetsAt: iso(resets) }])
    expect(rateLimitWindows({ status: 'allowed', utilization: 0.5, resetsAt: resets })).toEqual([])
    expect(rateLimitWindows({ status: 'allowed', rateLimitType: 'seven_day' })).toEqual([])
    expect(rateLimitWindows({ status: 'allowed', rateLimitType: 'seven_day', utilization: Number.NaN })).toEqual([])
    expect(rateLimitWindows({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.5, resetsAt: Number.NaN })).toEqual([{ kind: 'seven_day', percentUsed: 50 }])
    expect(rateLimitWindows({ status: 'allowed', unifiedWindows: { five_hour: { utilization: 'high', resetsAt: resets }, 'bad kind': { utilization: 0.5, resetsAt: resets }, seven_day: null } } as never)).toEqual([])
  })

  it('keeps the newest reading of each window kind the children reported', () => {
    const readings = new SdkRateLimits()
    const report = (kind: string, percentUsed: number, at: number) => readings.record({ type: 'rate-limit', elapsedMs: 0, rateLimits: [{ kind, percentUsed, resetsAt: iso(at) }] })
    report('seven_day', 90, resets)
    report('seven_day', 96, resets)
    report('seven_day', 93, resets)
    report('five_hour', 40, resets - 172_800)
    readings.record({ type: 'progress', elapsedMs: 0, rateLimits: [{ kind: 'five_hour', percentUsed: 99 }] })
    expect(readings.windows()).toEqual([{ kind: 'seven_day', percentUsed: 96, resetsAt: iso(resets) }, { kind: 'five_hour', percentUsed: 40, resetsAt: iso(resets - 172_800) }])
    report('seven_day', 2, resets + 604_800)
    report('seven_day', 97, resets)
    expect(readings.windows()).toEqual([{ kind: 'seven_day', percentUsed: 2, resetsAt: iso(resets + 604_800) }, { kind: 'five_hour', percentUsed: 40, resetsAt: iso(resets - 172_800) }])
    readings.record({ type: 'rate-limit', elapsedMs: 0, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }] })
    expect(readings.windows()[1]).toEqual({ kind: 'five_hour', percentUsed: 12 })
  })
})
