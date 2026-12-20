import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { evidenceFromLines, interruptionOf, locateWorkerTranscripts, providerLimitFromLines, readProviderLimit, readTranscriptEvidence, readWorkerEnding, recordlessWorkflowLocator, workerEnding, type WorkerEndingContext } from './transcript-evidence.js'
import { liveSession } from './worker-lifecycle.js'

const transcript = resolve('fixtures/worker-transcript.jsonl')
const fixtureLines = () => readFileSync(transcript, 'utf8').split('\n')
const assistant = (id: string, usage: object, message: object = {}) => JSON.stringify({ type: 'assistant', version: '2.1.287', message: { id, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'x' }], usage, ...message } })
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe('worker usage read from a transcript', () => {
  it('keeps the last record of each API message, bills advisor and fallback legs at their own model and lists refused legs apart', () => {
    const { usage, models, versions } = evidenceFromLines(fixtureLines())
    // msg_a's last record, msg_b's top level with its message legs' cache-write split, and msg_e's interim record.
    const sonnet = { inputTokens: 2 + 4 + 1, outputTokens: 186 + 417 + 3, cacheReadTokens: 99_446 + 50_000, cacheWrite5mTokens: 25_168 + 1_468, cacheWrite1hTokens: 4_778, messages: 3 }
    const opus48 = { inputTokens: 2, outputTokens: 241, cacheReadTokens: 41_444, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, messages: 1 }
    const advisor = { inputTokens: 53_793, outputTokens: 12_252, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, messages: 1 }
    expect(usage).toEqual({
      source: 'transcript', transcripts: 1, messages: 4, outputIncompleteMessages: 1,
      inputTokens: 53_802, outputTokens: 13_099, cacheReadTokens: 190_890, cacheWrite5mTokens: 26_636, cacheWrite1hTokens: 4_778,
      byModel: { 'claude-sonnet-5': sonnet, 'claude-opus-4-8': opus48 },
      advisor: { 'claude-opus-5-5': advisor },
      refused: { 'claude-fable-5': { inputTokens: 2, outputTokens: 200, cacheReadTokens: 40_776, cacheWrite5mTokens: 0, cacheWrite1hTokens: 1_404, messages: 1 } },
    })
    expect(models).toEqual(['claude-sonnet-5', 'claude-opus-4-8'])
    expect(versions).toEqual(['2.1.287'])
  })

  it('ignores synthetic and malformed records', () => {
    const synthetic = JSON.stringify({ type: 'assistant', message: { id: 'msg_s', model: '<synthetic>', content: [], usage: { input_tokens: 9, output_tokens: 9 } } })
    expect(evidenceFromLines(['not json', '', '[1]', synthetic]).usage).toMatchObject({ messages: 0, inputTokens: 0, outputTokens: 0, byModel: {} })
    expect(evidenceFromLines([synthetic]).models).toEqual([])
  })

  it('records the distinct efforts of serving records in first-seen order, ignoring synthetic, invalid and user records', () => {
    const served = (id: string, model: string, effort: unknown) => JSON.stringify({ ...JSON.parse(assistant(id, { input_tokens: 1, output_tokens: 1 }, { model })), effort })
    const synthetic = JSON.stringify({ type: 'assistant', effort: 'low', message: { id: 'm4', model: '<synthetic>', content: [], usage: { input_tokens: 0, output_tokens: 0 } } })
    const user = JSON.stringify({ type: 'user', effort: 'medium', message: { content: 'next' } })
    const lines = [served('m1', 'claude-opus-5-5', 'xhigh'), served('m2', 'claude-opus-4-8', 'high'), served('m3', 'claude-opus-5-5', 'xhigh'), synthetic, served('m5', 'claude-opus-5-5', 42), user]
    expect(evidenceFromLines(lines).efforts).toEqual(['xhigh', 'high'])
  })

  it('reads a string perTurnEffort before effort and falls through a null one', () => {
    const record = (perTurnEffort: unknown, effort: string) => JSON.stringify({ ...JSON.parse(assistant('m1', { input_tokens: 1, output_tokens: 1 })), perTurnEffort, effort })
    expect(evidenceFromLines([record('medium', 'xhigh')]).efforts).toEqual(['medium'])
    expect(evidenceFromLines([record(null, 'high')]).efforts).toEqual(['high'])
    expect(evidenceFromLines(fixtureLines()).efforts).toEqual([])
  })

  it('takes the cache-write split from the message legs when the top level disagrees, and counts an unsplit write as five-minute', () => {
    const disagreeing = assistant('msg_split', {
      input_tokens: 4, output_tokens: 417, cache_read_input_tokens: 0, cache_creation_input_tokens: 6_246, cache_creation: { ephemeral_5m_input_tokens: 4_778, ephemeral_1h_input_tokens: 0 },
      iterations: [
        { type: 'message', input_tokens: 2, output_tokens: 77, cache_creation_input_tokens: 4_778, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 4_778 } },
        { type: 'message', input_tokens: 2, output_tokens: 340, cache_creation_input_tokens: 1_468, cache_creation: { ephemeral_5m_input_tokens: 1_468, ephemeral_1h_input_tokens: 0 } },
      ],
    })
    expect(evidenceFromLines([disagreeing]).usage).toMatchObject({ cacheWrite5mTokens: 1_468, cacheWrite1hTokens: 4_778 })
    expect(evidenceFromLines([assistant('msg_unsplit', { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 300 })]).usage).toMatchObject({ cacheWrite5mTokens: 300, cacheWrite1hTokens: 0 })
  })

  it('does not charge a final fallback leg that was refused again, and bills an unrecognized leg at its own model', () => {
    const refusedTwice = assistant('msg_r', {
      input_tokens: 3, output_tokens: 30, iterations: [
        { type: 'message', model: 'claude-fable-5-1', input_tokens: 1, output_tokens: 10 },
        { type: 'fallback_message', model: 'claude-opus-5-5', input_tokens: 2, output_tokens: 20 },
        { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 3, output_tokens: 30 },
      ],
    }, { model: 'claude-opus-5', stop_reason: 'refusal' })
    const { usage } = evidenceFromLines([refusedTwice, assistant('msg_c', { input_tokens: 1, output_tokens: 1, iterations: [{ type: 'message', input_tokens: 1, output_tokens: 1 }, { type: 'compaction', model: 'claude-sonnet-5-5', input_tokens: 500, output_tokens: 50 }] })])
    expect(Object.keys(usage.byModel)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5'])
    expect(usage.byModel['claude-sonnet-5-5']).toMatchObject({ inputTokens: 500, outputTokens: 50 })
    expect(Object.keys(usage.refused!)).toEqual(['claude-fable-5-1', 'claude-opus-5'])
    expect(usage).toMatchObject({ inputTokens: 2 + 1 + 500, outputTokens: 20 + 1 + 50 })
  })

  it('records server fallback blocks and client fallback records in either field style, each once', () => {
    const fallbacks = [
      { from: 'claude-fable-5', to: 'claude-opus-4-8' },
      { from: 'claude-opus-5-5', to: 'claude-opus-5', category: 'cyber' },
      { from: 'claude-sonnet-5-5', to: 'claude-sonnet-5', category: 'bio' },
    ]
    expect(evidenceFromLines(fixtureLines()).fallbacks).toEqual(fallbacks)
    const repeated = [
      JSON.stringify({ type: 'system', subtype: 'model_refusal_fallback', scope: 'local', original_model: 'claude-opus-5-5', fallback_model: 'claude-opus-5', api_refusal_category: 'cyber' }),
      assistant('msg_f', { input_tokens: 1, output_tokens: 1 }, { content: [{ type: 'fallback', from: { model: 'claude-fable-5' }, to: { model: 'claude-opus-4-8' } }] }),
    ]
    expect(evidenceFromLines([...fixtureLines(), ...repeated]).fallbacks).toEqual(fallbacks)
  })

  it('counts fast-mode and US-only inference messages', () => {
    const lines = [assistant('msg_fast', { input_tokens: 1, output_tokens: 1, speed: 'fast' }), assistant('msg_us', { input_tokens: 1, output_tokens: 1, inference_geo: 'us' }), assistant('msg_std', { input_tokens: 1, output_tokens: 1, speed: 'standard', inference_geo: 'not_available' })]
    expect(evidenceFromLines(lines).usage.nonStandardMessages).toBe(2)
  })

  it('sums several transcripts and returns nothing unless every one is readable and together they hold a model message', () => {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-transcript-')); directories.push(directory)
    const second = join(directory, 'second.jsonl')
    writeFileSync(second, `${assistant('msg_z', { input_tokens: 10, output_tokens: 20 })}\n`)
    expect(readTranscriptEvidence([transcript, second])?.usage).toMatchObject({ transcripts: 2, messages: 5, inputTokens: 53_812, outputTokens: 13_119 })
    expect(readTranscriptEvidence([transcript, join(directory, 'missing.jsonl')])).toBeUndefined()
    writeFileSync(join(directory, 'empty.jsonl'), '')
    expect(readTranscriptEvidence([join(directory, 'empty.jsonl')])).toBeUndefined()
    expect(readTranscriptEvidence([transcript, join(directory, 'empty.jsonl')])?.usage).toMatchObject({ transcripts: 2, messages: 4, inputTokens: 53_802, outputTokens: 13_099 })
    expect(readTranscriptEvidence([])).toBeUndefined()
  })
})

describe('worker transcript location', () => {
  const id = 'b'.repeat(32)
  function layout() {
    const root = mkdtempSync(join(tmpdir(), 'downbeat-locate-')); directories.push(root)
    const runDir = join(root, 'run'); const profile = join(root, 'profile')
    const session = join(profile, 'projects', 'project', '0f5e4c2a-1111-4222-8333-444455556666')
    mkdirSync(join(runDir, 'requests'), { recursive: true }); mkdirSync(join(session, 'subagents'), { recursive: true })
    writeFileSync(join(runDir, 'parent-sessions.json'), JSON.stringify(['0f5e4c2a-1111-4222-8333-444455556666']))
    return { runDir, profile, session, request: join(runDir, 'requests', `${id}.json`) }
  }

  it('finds a serial worker by the request path in its prompt only once its connection ended', () => {
    const { runDir, profile, session, request } = layout()
    const serial = join(session, 'subagents', 'agent-s1.jsonl')
    writeFileSync(serial, `${JSON.stringify({ type: 'user', message: { content: `Bind request /moved/run/requests/${id}.json with your scoped MCP bind tool.` } })}\n`)
    writeFileSync(join(session, 'subagents', 'agent-other.jsonl'), `${JSON.stringify({ type: 'user', message: { content: `Bind request /moved/run/requests/${'c'.repeat(32)}.json with your scoped MCP bind tool.` } })}\n`)
    expect(locateWorkerTranscripts(runDir, id, profile)).toBeUndefined()
    writeFileSync(`${request}.ended`, '{}')
    expect(locateWorkerTranscripts(runDir, id, profile)).toEqual([serial])
    expect(locateWorkerTranscripts(runDir, id)).toBeUndefined()
  })

  it('prefers the transcript the stop hook recorded over the parent session\'s Workflow records', () => {
    const { runDir, profile, session, request } = layout()
    writeFileSync(join(runDir, 'workflow-a1b2.js'), '')
    const agentTranscript = join(session, 'subagents', 'workflows', 'wf_x', 'agent-w1.jsonl')
    mkdirSync(dirname(agentTranscript), { recursive: true }); writeFileSync(agentTranscript, `${assistant('msg_w', { input_tokens: 1, output_tokens: 1 })}\n`)
    mkdirSync(join(session, 'workflows'))
    const promptPreview = `Bind request /moved/run/requests/${id}.json with your scoped MCP bind tool.`
    writeFileSync(join(session, 'workflows', 'wf_x.json'), JSON.stringify({ runId: 'wf_x', scriptPath: '/moved/run/workflow-a1b2.js', workflowProgress: [{ type: 'workflow_agent', agentId: 'w1', state: 'done', promptPreview }] }))
    writeFileSync(`${request}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', transcript }))
    expect(locateWorkerTranscripts(runDir, id, profile)).toEqual([transcript])
    writeFileSync(`${request}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', transcript: join(runDir, 'gone.jsonl') }))
    expect(locateWorkerTranscripts(runDir, id)).toBeUndefined()
    expect(locateWorkerTranscripts(runDir, id, profile)).toEqual([agentTranscript])
  })
})

describe('the account limit that ended a worker', () => {
  const at = (minute: number) => `2026-10-04T07:${String(minute).padStart(2, '0')}:00.000Z`
  const work = (minute: number) => JSON.stringify({ type: 'assistant', timestamp: at(minute), message: { id: `msg_${minute}`, model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${minute}`, name: 'Read', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } })
  const toolResult = (minute: number) => JSON.stringify({ type: 'user', timestamp: at(minute), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${minute}`, content: 'ok' }] } })
  const notice = JSON.stringify({ type: 'attachment', attachment: { type: 'total_tokens_reminder', text: 'tokens left' } })
  // The shape of the record Claude Code 2.1.289 wrote as the last turn of each Workflow agent the weekly limit stopped.
  const weekly = "You've hit your weekly limit · resets Oct 7 at 3am (UTC)"
  const apiError = (minute: number, text: string, fields: Record<string, unknown>) => JSON.stringify({
    type: 'assistant', timestamp: at(minute), isSidechain: true,
    message: { id: `synthetic-${minute}`, model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', stop_sequence: '', type: 'message', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text }] },
    isApiErrorMessage: true, version: '2.1.289', ...fields,
  })
  const limit = (minute: number) => apiError(minute, weekly, { error: 'rate_limit', apiErrorStatus: 429, quotaLimits: { status: 'rejected', resetsAt: 1791342000, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'seven_day', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false } })

  it('reads the window and reset of the limit a transcript ends on, past the notices written after the last turn', () => {
    expect(providerLimitFromLines([work(1), toolResult(2), limit(3), notice, ''])).toEqual({ kind: 'seven_day', resetsAt: '2026-10-07T03:00:00.000Z', message: weekly, at: at(3) })
  })

  it('counts a model or credit limit that names no window as a provider limit too', () => {
    const credits = apiError(4, "You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.", { error: 'rate_limit', apiError: 'model_requires_usage_credits', apiErrorStatus: 429 })
    expect(providerLimitFromLines([work(1), credits])).toEqual({ message: "You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.", at: at(4) })
  })

  it('is no provider limit when the worker went on after the limit, or ended on another error or a normal turn', () => {
    expect(providerLimitFromLines([work(1), limit(2), toolResult(3), work(4)])).toBeUndefined()
    expect(providerLimitFromLines([work(1), limit(2), toolResult(3)])).toBeUndefined()
    expect(providerLimitFromLines([work(1), apiError(2, 'API Error: 529 Overloaded.', { error: 'server_error', apiErrorStatus: 529 })])).toBeUndefined()
    expect(providerLimitFromLines([work(1), apiError(2, weekly, { error: 'rate_limit', isApiErrorMessage: false })])).toBeUndefined()
    expect(providerLimitFromLines([limit(1), work(2)])).toBeUndefined()
    expect(providerLimitFromLines([notice, 'not json'])).toBeUndefined()
  })

  it('lets the transcript whose last turn came last decide, and reads nothing from a transcript it cannot open', () => {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-limit-')); directories.push(directory)
    const file = (name: string, lines: string[]) => { const path = join(directory, name); writeFileSync(path, `${lines.join('\n')}\n`); return path }
    const limited = file('limited.jsonl', [work(1), limit(5)])
    const earlier = file('earlier.jsonl', [work(2), toolResult(3)])
    const later = file('later.jsonl', [work(6), toolResult(7)])
    expect(readProviderLimit([earlier, limited])).toMatchObject({ kind: 'seven_day', at: at(5) })
    expect(readProviderLimit([limited, earlier])).toMatchObject({ kind: 'seven_day' })
    expect(readProviderLimit([limited, later])).toBeUndefined()
    expect(readProviderLimit([limited, join(directory, 'missing.jsonl')])).toBeUndefined()
    // Without an order the records establish, the locator's order does: a later agent ended the worker.
    const undated = (line: string) => JSON.stringify({ ...JSON.parse(line), timestamp: undefined })
    const stoppedUndated = file('stopped-undated.jsonl', [undated(limit(1))])
    const workedUndated = file('worked-undated.jsonl', [undated(work(1))])
    expect(readProviderLimit([workedUndated, stoppedUndated])).toMatchObject({ kind: 'seven_day' })
    expect(readProviderLimit([stoppedUndated, workedUndated])).toBeUndefined()
    expect(readProviderLimit([])).toBeUndefined()
  })
})

describe('a worker the parent session interrupted', () => {
  const work = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } })
  const toolResult = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })
  const userText = (text: string, timestamp?: string) => JSON.stringify({ type: 'user', isSidechain: true, ...(timestamp ? { timestamp } : {}), message: { role: 'user', content: [{ type: 'text', text }] } })
  const notice = JSON.stringify({ type: 'attachment', attachment: { type: 'total_tokens_reminder', text: 'tokens left' } })

  it('ends on the interruption marker Claude Code writes as the last user turn, past notices written after it, at that turn\'s time', () => {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-interrupt-')); directories.push(directory)
    const file = (name: string, lines: string[]) => { const path = join(directory, name); writeFileSync(path, `${lines.join('\n')}\n`); return path }
    // The last record Claude Code 2.1.322 wrote for a Workflow agent whose Workflow the parent stopped with TaskStop.
    expect(interruptionOf(file('stopped.jsonl', [work, toolResult, userText('[Request interrupted by user]', '2026-11-12T18:14:41.446Z')]))).toEqual({ at: Date.parse('2026-11-12T18:14:41.446Z') })
    expect(interruptionOf(file('tool-use.jsonl', [work, userText('[Request interrupted by user for tool use]'), notice]))).toEqual({})
    expect(interruptionOf(file('went-on.jsonl', [userText('[Request interrupted by user]'), work]))).toBeUndefined()
    expect(interruptionOf(file('tool-result.jsonl', [work, toolResult]))).toBeUndefined()
    expect(interruptionOf(file('quoted.jsonl', [work, userText('The user wrote [Request interrupted by user] earlier')]))).toBeUndefined()
    const said = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
    expect(interruptionOf(file('said.jsonl', [work, said]))).toBeUndefined()
    expect(interruptionOf(join(directory, 'missing.jsonl'))).toBeUndefined()
  })
})

describe('how a worker ended', () => {
  // Shapes of the last records Claude Code 2.1.266 to 2.1.296 wrote for workers that ended on each failure.
  const synthetic = (text: string, fields: Record<string, unknown>) => JSON.stringify({
    isSidechain: true, type: 'assistant', timestamp: '2026-10-14T13:03:09.194Z',
    message: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', stop_sequence: '', type: 'message', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text }] },
    isApiErrorMessage: true, userType: 'external', entrypoint: 'cli', version: '2.1.296', ...fields,
  })
  const unreachable = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"
  const overloaded = 'API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com.'
  const orgDisabled = 'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access'
  const endings = {
    enotfound: synthetic(unreachable, { error: 'server_error' }),
    overloaded: synthetic(overloaded, { error: 'server_error', apiErrorStatus: 529 }),
    orgDisabled: synthetic(orgDisabled, { error: 'oauth_org_not_allowed', apiErrorStatus: 403, apiErrorCode: 'oauth_not_allowed_for_organization' }),
    loginExpired: synthetic('Login expired · Please run /login', { error: 'authentication_failed', apiErrorStatus: 401 }),
    sessionLimit: synthetic("You've hit your session limit · resets 11:20pm (UTC)", { error: 'rate_limit', apiErrorStatus: 429, quotaLimits: { status: 'rejected', resetsAt: 1788996000, rateLimitType: 'five_hour' } }),
    promptTooLong: synthetic('Prompt is too long', { error: 'invalid_request', apiErrorStatus: 400 }),
  }
  const work = JSON.stringify({ type: 'assistant', timestamp: '2026-10-14T13:00:00.000Z', message: { id: 'msg_w', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } })
  const toolResult = JSON.stringify({ type: 'user', timestamp: '2026-10-14T13:00:05.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })
  const endTurn = JSON.stringify({ type: 'assistant', timestamp: '2026-10-14T13:00:09.000Z', message: { id: 'msg_e', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }], usage: { input_tokens: 1, output_tokens: 1 } } })
  const notice = JSON.stringify({ type: 'attachment', attachment: { type: 'total_tokens_reminder', text: 'tokens left' } })
  const abandoned: WorkerEndingContext = { hasWorkflowRecord: false, journalEntryTypes: ['started'], isSessionLive: false }
  const recorded: WorkerEndingContext = { ...abandoned, hasWorkflowRecord: true }

  it('admits network, authentication and account-limit failures Claude Code reported as the last turn', () => {
    expect(workerEnding([work, toolResult, endings.enotfound, notice], recorded)).toEqual({ class: 'network', message: unreachable })
    expect(workerEnding([work, endings.overloaded], recorded)).toEqual({ class: 'network', message: overloaded, status: 529 })
    expect(workerEnding([work, endings.orgDisabled], recorded)).toEqual({ class: 'auth', message: orgDisabled, status: 403 })
    expect(workerEnding([work, endings.loginExpired], abandoned)).toEqual({ class: 'auth', message: 'Login expired · Please run /login', status: 401 })
    expect(workerEnding([work, endings.sessionLimit], recorded)).toEqual({ class: 'provider-limit', message: "You've hit your session limit · resets 11:20pm (UTC)", resetsAt: '2026-09-09T23:20:00.000Z', status: 429 })
  })

  it('takes a tool result as the last turn for a parent exit only while the record-less Workflow shows the agent started and no session runs it', () => {
    expect(workerEnding([work, toolResult, notice], abandoned)).toMatchObject({ class: 'parent-exit' })
    expect(workerEnding([work, toolResult], { ...abandoned, journalEntryTypes: ['started', 'started'] })).toMatchObject({ class: 'parent-exit' })
    expect(workerEnding([work, toolResult], recorded)).toMatchObject({ class: 'other' })
    expect(workerEnding([work, toolResult], { ...abandoned, isSessionLive: true })).toMatchObject({ class: 'other' })
    expect(workerEnding([work, toolResult], { ...abandoned, journalEntryTypes: ['started', 'result'] })).toMatchObject({ class: 'other' })
    expect(workerEnding([work, toolResult], { ...abandoned, journalEntryTypes: ['started', 'failed'] })).toMatchObject({ class: 'other' })
    expect(workerEnding([work, toolResult], { ...abandoned, journalEntryTypes: [] })).toMatchObject({ class: 'other' })
  })

  it('takes a tool use left without its result as a parent exit only under the same abandonment proof', () => {
    expect(workerEnding([work], abandoned)).toMatchObject({ class: 'parent-exit' })
    expect(workerEnding([work, toolResult, work, notice], abandoned)).toMatchObject({ class: 'parent-exit' })
    expect(workerEnding([work], recorded)).toMatchObject({ class: 'other' })
    expect(workerEnding([work], { ...abandoned, isSessionLive: true })).toMatchObject({ class: 'other' })
    expect(workerEnding([work], { ...abandoned, journalEntryTypes: ['started', 'result'] })).toMatchObject({ class: 'other' })
    expect(workerEnding([work], { ...abandoned, journalEntryTypes: [] })).toMatchObject({ class: 'other' })
    expect(workerEnding([work, toolResult, endTurn], abandoned)).toMatchObject({ class: 'other' })
  })

  it('leaves every other ending to the worker, a normal, empty or refused one included', () => {
    expect(workerEnding([work, endings.promptTooLong], abandoned)).toEqual({ class: 'other', message: 'API error invalid_request: Prompt is too long', status: 400 })
    expect(workerEnding([work, toolResult, endTurn], abandoned)).toEqual({ class: 'other', message: 'The last turn ended on end_turn' })
    expect(workerEnding([], abandoned)).toMatchObject({ class: 'other' })
    expect(workerEnding(['', 'not json', notice], abandoned)).toMatchObject({ class: 'other' })
  })

  it('does not admit an infrastructure-shaped record that Claude Code did not write as the final synthetic turn', () => {
    const asModel = JSON.stringify({ ...JSON.parse(endings.enotfound), message: { ...JSON.parse(endings.enotfound).message, model: 'claude-opus-5-5' } })
    const unflagged = JSON.stringify({ ...JSON.parse(endings.enotfound), isApiErrorMessage: 'true' })
    const asUser = JSON.stringify({ ...JSON.parse(endings.orgDisabled), type: 'user' })
    const unknownError = synthetic('API Error: something else', { error: 'unknown' })
    for (const last of [asModel, unflagged, asUser, unknownError]) expect(workerEnding([work, last], abandoned).class).toBe('other')
    expect(workerEnding([work, endings.enotfound, toolResult, endTurn], abandoned).class).toBe('other')
    expect(workerEnding([work, endings.loginExpired, toolResult], recorded).class).toBe('other')
  })

  it('decides by the transcript whose last turn came last, with its own context, and is other when one cannot be read', () => {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-ending-')); directories.push(directory)
    const file = (name: string, lines: string[]) => { const path = join(directory, name); writeFileSync(path, `${lines.join('\n')}\n`); return path }
    const network = file('network.jsonl', [work, endings.enotfound])
    const exited = file('exited.jsonl', [work, JSON.stringify({ ...JSON.parse(toolResult), timestamp: '2026-10-14T14:00:00.000Z' })])
    expect(readWorkerEnding([{ transcript: network, context: recorded }, { transcript: exited, context: abandoned }])).toMatchObject({ class: 'parent-exit' })
    expect(readWorkerEnding([{ transcript: exited, context: recorded }, { transcript: network, context: abandoned }])).toMatchObject({ class: 'other' })
    expect(readWorkerEnding([{ transcript: network, context: recorded }])).toEqual({ class: 'network', message: unreachable })
    expect(readWorkerEnding([{ transcript: network, context: recorded }, { transcript: join(directory, 'missing.jsonl'), context: recorded }])).toMatchObject({ class: 'other', message: expect.stringContaining('cannot be read') })
    expect(readWorkerEnding([{ transcript: file('empty.jsonl', []), context: abandoned }])).toMatchObject({ class: 'other' })
    expect(readWorkerEnding([])).toMatchObject({ class: 'other' })
  })
})

describe('record-less Workflow location', () => {
  const server = 'downbeat_worker_0123456789ab_v2_implementer'
  const [first, second, foreign] = ['a', 'b', 'c'].map(letter => letter.repeat(32))

  function layout() {
    const root = mkdtempSync(join(tmpdir(), 'downbeat-recordless-')); directories.push(root)
    const runDir = join(root, 'run'); const profile = join(root, 'profile')
    const project = join(profile, 'projects', 'project')
    const session = join(project, '0f5e4c2a-1111-4222-8333-444455556666')
    mkdirSync(join(runDir, 'requests'), { recursive: true }); mkdirSync(join(root, 'other-run', 'requests'), { recursive: true })
    for (const id of [first, second]) writeFileSync(join(runDir, 'requests', `${id}.json`), '{}')
    writeFileSync(join(root, 'other-run', 'requests', `${foreign}.json`), '{}')
    writeFileSync(join(runDir, 'parent-sessions.json'), JSON.stringify([basename(session)]))
    return { root, runDir, profile, project, session }
  }

  function agentTranscript(path: string, requestPath: string, result: unknown, options: { padding?: number; isError?: boolean } = {}) {
    const records = [
      { type: 'user', message: { role: 'user', content: `[Workflow harness — computed task]\n  Bind request ${requestPath} with your scoped MCP bind tool; its instructions are your assigned task.` } },
      ...Array.from({ length: options.padding ?? 3 }, () => ({ type: 'attachment', attachment: { type: 'environment' } })),
      { type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'bind-1', name: `mcp__${server}__bind`, input: { requestPath } }] } },
      { type: 'attachment', attachment: { type: 'hook_success' } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bind-1', content: result, ...(options.isError ? { is_error: true } : {}) }] } },
      { type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } },
    ]
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, records.map(record => JSON.stringify(record)).join('\n'))
    return path
  }

  function run(session: string, runId: string, agents: Record<string, string[]>) {
    const directory = join(session, 'subagents', 'workflows', runId)
    mkdirSync(directory, { recursive: true })
    const journal = [{ type: 'launched' }, ...Object.entries(agents).flatMap(([agentId, types]) => types.map(type => ({ type, key: `k-${agentId}`, agentId, label: agentId })))]
    writeFileSync(join(directory, 'journal.jsonl'), journal.map(entry => JSON.stringify(entry)).join('\n'))
    return directory
  }

  const inline = (handle: string) => [{ type: 'text', text: JSON.stringify({ request: 'r', handle }) }]

  it('finds the agents whose first lines bind a request in a run with no record, inline or saved to a file', () => {
    const { runDir, profile, session } = layout()
    const request = (id: string) => join(runDir, 'requests', `${id}.json`)
    const open = run(session, 'wf_open', { a1: ['started'], a2: ['started'], a3: ['started', 'result'], a4: ['started'], a5: ['started'], a6: ['started'], a7: ['started'] })
    agentTranscript(join(open, 'agent-a1.jsonl'), request(first), inline('h1'))
    const saved = join(session, 'tool-results', 'bind-1.json')
    mkdirSync(dirname(saved), { recursive: true }); writeFileSync(saved, JSON.stringify(inline('h2')))
    agentTranscript(join(open, 'agent-a2.jsonl'), request(first), `<persisted-output>\nOutput too large (58.9KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\n[\n`)
    agentTranscript(join(open, 'agent-a3.jsonl'), request(second), inline('h3'))
    agentTranscript(join(open, 'agent-a4.jsonl'), request(first), inline('h4'), { isError: true })
    agentTranscript(join(open, 'agent-a5.jsonl'), request(first), inline('h5'), { padding: 80 })
    agentTranscript(join(open, 'agent-a6.jsonl'), join(runDir, '..', 'other-run', 'requests', `${foreign}.json`), inline('h6'))
    const text = join(session, 'tool-results', `mcp-${server}-bind-1791925420338.txt`)
    writeFileSync(text, JSON.stringify({ handle: 'h7' }))
    agentTranscript(join(open, 'agent-a7.jsonl'), request(second), `Error: result (77,323 characters across 1 line) exceeds maximum allowed tokens. Output has been saved to ${text}.\nFormat: Plain text\n`)

    const locate = recordlessWorkflowLocator(runDir, profile)
    const byAgent = (id: string) => locate(id).sort((left, right) => left.agentId.localeCompare(right.agentId))
    const journalWrittenAt = statSync(join(open, 'journal.jsonl')).mtimeMs
    const requestPath = realpathSync(request(first))
    expect(byAgent(first)).toEqual([
      { transcript: join(open, 'agent-a1.jsonl'), sessionId: basename(session), runId: 'wf_open', agentId: 'a1', handles: ['h1'], journalEntryTypes: ['started'], journalWrittenAt, requestPath },
      { transcript: join(open, 'agent-a2.jsonl'), sessionId: basename(session), runId: 'wf_open', agentId: 'a2', handles: ['h2'], journalEntryTypes: ['started'], journalWrittenAt, requestPath },
    ])
    expect(byAgent(second).map(agent => [agent.agentId, agent.handles, agent.journalEntryTypes])).toEqual([['a3', ['h3'], ['started', 'result']], ['a7', ['h7'], ['started']]])
    expect(locate(foreign)).toEqual([])
  })

  it('skips runs with a record, runs another session took over, runs without a journal and sessions this run never used', () => {
    const { runDir, profile, project, session } = layout()
    const request = join(runDir, 'requests', `${first}.json`)
    agentTranscript(join(run(session, 'wf_done', { d1: ['started'] }), 'agent-d1.jsonl'), request, inline('done'))
    mkdirSync(join(session, 'workflows')); writeFileSync(join(session, 'workflows', 'wf_done.json'), '{}')
    const adopted = run(session, 'wf_adopted', { t1: ['started'] })
    agentTranscript(join(adopted, 'agent-t1.jsonl'), request, inline('adopted'))
    mkdirSync(join(project, 'adopting-session', 'subagents', 'workflows'), { recursive: true }); symlinkSync(adopted, join(project, 'adopting-session', 'subagents', 'workflows', 'wf_adopted'))
    agentTranscript(join(session, 'subagents', 'workflows', 'wf_unjournaled', 'agent-u1.jsonl'), request, inline('unjournaled'))
    agentTranscript(join(run(join(project, 'unrelated-session'), 'wf_unrelated', { x1: ['started'] }), 'agent-x1.jsonl'), request, inline('unrelated'))
    expect(recordlessWorkflowLocator(runDir, profile)(first)).toEqual([])

    const open = run(session, 'wf_open', { o1: ['started'] })
    agentTranscript(join(open, 'agent-o1.jsonl'), realpathSync(request), inline('open'))
    expect(recordlessWorkflowLocator(runDir, profile)(first).map(agent => agent.handles)).toEqual([['open']])
  })

  it('classifies a located agent whose parent session exited as a parent exit, and the same agent once its run has a record as other', () => {
    const { runDir, profile, session } = layout()
    const open = run(session, 'wf_open', { a1: ['started'] })
    agentTranscript(join(open, 'agent-a1.jsonl'), join(runDir, 'requests', `${first}.json`), inline('h1'))
    const [agent] = recordlessWorkflowLocator(runDir, profile)(first)
    const context = { hasWorkflowRecord: false, journalEntryTypes: agent.journalEntryTypes, isSessionLive: false }
    expect(readWorkerEnding([{ transcript: agent.transcript, context }])).toMatchObject({ class: 'parent-exit' })
    expect(readWorkerEnding([{ transcript: agent.transcript, context: { ...context, hasWorkflowRecord: true } }])).toMatchObject({ class: 'other' })
  })

  const linkedProfile = (root: string, path: string, store: string) => {
    const linked = join(root, path)
    mkdirSync(join(linked, 'sessions'), { recursive: true }); symlinkSync(store, join(linked, 'projects'))
    return linked
  }
  const bindFrom = (requestPath: string, profileDir: string) =>
    writeFileSync(`${requestPath}.supervisor`, JSON.stringify({ version: 1, handle: '0'.repeat(48), path: requestPath, profileDir, role: 'implementer', pid: process.pid }))
  const runsSession = (profileDir: string, sessionId: string, pid = process.pid) => writeFileSync(join(profileDir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId }))
  const endingFrom = (runDir: string, profileDir: string) => {
    const [agent] = recordlessWorkflowLocator(runDir, profileDir)(first)
    const context = { hasWorkflowRecord: false, journalEntryTypes: agent.journalEntryTypes, isSessionLive: liveSession(profileDir, agent) }
    return readWorkerEnding([{ transcript: agent.transcript, context }]).class
  }
  const beforeThisProcess = () => new Date(Date.now() - process.uptime() * 1000 - 60_000)

  it('takes no parent exit for an agent whose session runs under another profile sharing the projects store', () => {
    const { root, runDir, profile, session } = layout()
    const [running, locating] = ['profile-a', 'profile-b'].map(name => linkedProfile(root, name, join(profile, 'projects')))
    const request = join(runDir, 'requests', `${first}.json`)
    const open = run(session, 'wf_live', { a1: ['started'] })
    agentTranscript(join(open, 'agent-a1.jsonl'), request, inline('h1'))
    bindFrom(request, locating)

    runsSession(running, basename(session))
    expect(endingFrom(runDir, locating), 'a worker of a live session in another profile sharing the projects store was classified parent-exit').toBe('other')
    expect(endingFrom(runDir, profile), 'a worker of a live session in a profile linking to this store was classified parent-exit').toBe('other')

    const journalWrittenAt = (time: Date) => utimesSync(join(open, 'journal.jsonl'), time, time)
    journalWrittenAt(beforeThisProcess())
    expect(endingFrom(runDir, locating), 'a session process of another profile started after the journal\'s last write').toBe('parent-exit')
    rmSync(join(running, 'sessions', `${process.pid}.json`))
    runsSession(locating, basename(session))
    expect(endingFrom(runDir, locating), 'a session process of this profile started after the journal\'s last write').toBe('parent-exit')

    rmSync(join(locating, 'sessions', `${process.pid}.json`))
    journalWrittenAt(new Date())
    const exited = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
    runsSession(locating, basename(session), exited)
    expect(endingFrom(runDir, locating), 'an exited session process of this profile').toBe('parent-exit')
  })

  it('takes no parent exit for an agent whose session runs under a profile outside the shared parent directory', () => {
    const { root, runDir, profile, session } = layout()
    const sibling = linkedProfile(root, 'profile-b', join(profile, 'projects'))
    const distant = linkedProfile(root, join('opt', 'claude-x'), join(profile, 'projects'))
    const request = join(runDir, 'requests', `${first}.json`)
    const open = run(session, 'wf_live', { a1: ['started'] })
    agentTranscript(join(open, 'agent-a1.jsonl'), request, inline('h1'))
    runsSession(distant, basename(session))
    bindFrom(request, distant)

    for (const locating of [profile, sibling]) {
      expect(endingFrom(runDir, locating), 'a worker of a live session in a profile outside the shared parent directory was classified parent-exit').toBe('other')
      const [agent] = recordlessWorkflowLocator(runDir, locating)(first)
      expect(liveSession(locating, agent), `the live session in ${distant}, located from ${locating}`).toBe(true)
    }

    utimesSync(join(open, 'journal.jsonl'), beforeThisProcess(), beforeThisProcess())
    expect(endingFrom(runDir, profile), 'a session process of the distant profile started after the journal\'s last write').toBe('parent-exit')
    rmSync(`${request}.supervisor`)
    expect(endingFrom(runDir, profile), 'a request without a supervisor record naming the profile that ran it').toBe('other')
  })
})
