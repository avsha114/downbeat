// d=$(sh mods/test-dir.sh) && claude plugin test "$d". Everything beneath the plugin is answered by the
// kit's checkpoint world (kit/world.ts): the files from a map, the clock and environment from the kit's mocks, and the
// session, prompt and status calls by recording them.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { SessionRateLimit } from 'claude-code'
import {
  HOME, NEXT_SID, NOW, SID,
  CHECKPOINT_BINDING as BINDING, CHECKPOINT_HEARTBEAT as HEARTBEAT, CHECKPOINT_REQUEST as REQUEST, CHECKPOINT_SESSIONS as SESSIONS,
  MIN_PARENT_TOKENS as FLOOR, RESUME_PROMPT as RESUME, RUN_STATE, SERVED_AT as servedAt, TRANSCRIPT,
  boundRunFiles as boundRun, checkpointRequest as request, checkpointTurn, checkpointWorld as world, heartbeatWriteCount as heartbeatWrites,
  isoTime as iso, requestOutcome as outcomeOf, startCheckpointSession as start,
} from './kit/world.ts'

describe('heartbeat', () => {
  test('writes protocol, plugin, version, interactivity, time and context tokens under the profile', async ($, on) => {
    const w = world(on, { tokens: 120_000 })
    await start($)
    expect(JSON.parse(w.files[HEARTBEAT]!)).toEqual({ protocol: 1, plugin: 'downbeat', interactive: true, at: iso(NOW), contextTokens: 120_000, rateLimits: [] })
  })

  test('falls back to ~/.claude when CLAUDE_CONFIG_DIR is unset', async ($, on) => {
    const w = world(on, { env: { HOME } })
    await start($)
    expect(w.files[`${HOME}/.claude/downbeat/sessions/${SID}.downbeat.mod.json`]).toBeDefined()
  })

  test('refreshes every 30 seconds while the session lives and says ended when it ends', async ($, on) => {
    const w = world(on)
    await start($)
    await w.clock.advance(30_000)
    expect(JSON.parse(w.files[HEARTBEAT]!).at).toBe(iso(NOW + 30_000))
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SID, resume: { id: SID } })
    expect(JSON.parse(w.files[HEARTBEAT]!)).toMatchObject({ ended: true, at: iso(NOW + 30_000) })
    const written = heartbeatWrites(w)
    await w.clock.advance(90_000)
    expect(heartbeatWrites(w)).toBe(written)
  })

  for (const [reason, label] of [['clear', 'a /clear'], ['resume', 'an in-process resume']] as const) {
    test(`ends the old session's heartbeat on ${label} and keeps refreshing for the session that goes on`, async ($, on) => {
      const w = world(on)
      await start($)
      await $.session.end({ reason, sessionId: SID, resume: { id: SID } })
      expect(JSON.parse(w.files[HEARTBEAT]!)).toMatchObject({ ended: true, at: iso(NOW) })
      w.session.id = NEXT_SID
      await w.clock.advance(30_000)
      expect(JSON.parse(w.files[HEARTBEAT]!)).toMatchObject({ ended: true, at: iso(NOW) })
      expect(JSON.parse(w.files[`${SESSIONS}/${NEXT_SID}.downbeat.mod.json`]!)).toEqual({ protocol: 1, plugin: 'downbeat', interactive: true, at: iso(NOW + 30_000), contextTokens: 400_000, rateLimits: [] })
    })
  }

  test('retries a first heartbeat write that fails on the next refresh', async ($, on) => {
    const w = world(on)
    w.failing.writes.add(HEARTBEAT)
    await start($)
    expect(w.files[HEARTBEAT]).toBeUndefined()
    await w.clock.advance(30_000)
    expect(JSON.parse(w.files[HEARTBEAT]!)).toMatchObject({ interactive: true, at: iso(NOW + 30_000) })
  })

  test('stays inert headless: one non-interactive heartbeat, no timer and no compaction', async ($, on) => {
    const w = world(on)
    await start($, false)
    expect(JSON.parse(w.files[HEARTBEAT]!)).toMatchObject({ interactive: false })
    await w.clock.advance(90_000)
    expect(heartbeatWrites(w)).toBe(1)
    await checkpointTurn($, w)
    expect(w.compactions).toEqual([])
    expect(w.submitted).toEqual([])
    expect(outcomeOf(w)).toBeUndefined()
  })

  test('writes nothing without a profile directory', async ($, on) => {
    const w = world(on, { env: {} })
    await start($)
    await w.clock.advance(60_000)
    expect(w.writes).toEqual([])
  })
})

describe('rate limits', () => {
  const SEVEN_DAY = { kind: 'seven_day', percentUsed: 91, resetsAt: '2026-10-07T03:00:00.000Z' }
  const FIVE_HOUR = { kind: 'five_hour', percentUsed: 92, resetsAt: '2026-10-02T12:30:00.000Z' }
  const measure = ($: Engine, rateLimits: SessionRateLimit[], changed: Array<'context' | 'rateLimits' | 'cost'>, tokens = 410_000) =>
    $.session.measure({ context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) }, rateLimits, changed })

  test('the heartbeat carries the account rate-limit windows and drops a malformed one', async ($, on) => {
    const w = world(on, { rateLimits: [SEVEN_DAY, { kind: '../escape', percentUsed: 99 }, { kind: 'five_hour', percentUsed: Number.NaN }, { kind: 'spend_limit', percentUsed: 103.5 }] })
    await start($)
    expect(JSON.parse(w.files[HEARTBEAT]!).rateLimits).toEqual([SEVEN_DAY, { kind: 'spend_limit', percentUsed: 103.5 }])
  })

  test('a window that moved a point is published at once with the measurement figures, and nothing else writes early', async ($, on) => {
    const w = world(on)
    await start($)
    const written = heartbeatWrites(w)
    await w.clock.advance(5_000)
    await measure($, [FIVE_HOUR, SEVEN_DAY], ['rateLimits', 'cost'])
    expect(heartbeatWrites(w)).toBe(written + 1)
    expect(JSON.parse(w.files[HEARTBEAT]!)).toEqual({ protocol: 1, plugin: 'downbeat', interactive: true, at: iso(NOW + 5_000), contextTokens: 410_000, rateLimits: [FIVE_HOUR, SEVEN_DAY] })
    await measure($, [FIVE_HOUR, SEVEN_DAY], ['context', 'cost'], 420_000)
    expect(heartbeatWrites(w)).toBe(written + 1)
  })

  test('a headless session publishes its windows on every move, with no timer', async ($, on) => {
    const w = world(on)
    await start($, false)
    await measure($, [SEVEN_DAY], ['context', 'rateLimits', 'cost'])
    expect(JSON.parse(w.files[HEARTBEAT]!)).toMatchObject({ interactive: false, rateLimits: [SEVEN_DAY] })
    await w.clock.advance(90_000)
    expect(heartbeatWrites(w)).toBe(2)
  })

  test('heartbeat writes never overlap: a measurement during a slow refresh write lands after it, so the newest reading stays', async ($, on) => {
    const w = world(on, { rateLimits: [{ ...SEVEN_DAY, percentUsed: 90 }] })
    await start($)
    let release = () => {}
    w.disk.hold = new Promise<void>(resolve => { release = resolve })
    // The refresh reads 90 % and starts its write, which the disk holds.
    await w.clock.advance(30_000)
    const measured = measure($, [SEVEN_DAY], ['rateLimits'])
    // Real time for a write that does not wait its turn to reach the disk: the kit's host has timers, which the mod
    // types do not declare.
    await new Promise<void>(resolve => (globalThis as unknown as { setTimeout(callback: () => void, ms: number): unknown }).setTimeout(resolve, 50))
    expect(JSON.parse(w.files[HEARTBEAT]!).at).toBe(iso(NOW))
    release()
    await measured
    expect(JSON.parse(w.files[HEARTBEAT]!)).toMatchObject({ at: iso(NOW + 30_000), rateLimits: [SEVEN_DAY] })
  })

  test('the ended heartbeat keeps the last windows read, which hold until they reset', async ($, on) => {
    const w = world(on, { rateLimits: [SEVEN_DAY] })
    await start($)
    await measure($, [FIVE_HOUR, SEVEN_DAY], ['rateLimits'])
    w.rateLimits = []
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SID, resume: { id: SID } })
    expect(JSON.parse(w.files[HEARTBEAT]!)).toEqual({ protocol: 1, plugin: 'downbeat', interactive: true, at: iso(NOW), ended: true, rateLimits: [FIVE_HOUR, SEVEN_DAY] })
  })
})

describe('serving a checkpoint request', () => {
  test('compacts at or above the floor with the request instructions, submits the resume prompt and records both', async ($, on) => {
    const w = world(on, { tokens: 400_000 })
    await start($)
    await checkpointTurn($, w)
    expect(w.compactions).toEqual([{ trigger: 'plugin', instructions: RUN_STATE }])
    expect(w.submitted).toEqual([RESUME])
    expect(outcomeOf(w)).toEqual({ takenAt: iso(servedAt), contextTokens: 400_000, compacted: true, tokensBefore: 400_000, tokensAfter: 30_000, submittedAt: iso(servedAt) })
    expect(w.statuses).toEqual([])
  })

  test('waits for the turn to settle before compacting', async ($, on) => {
    const w = world(on)
    await start($)
    await $.turn.start({ text: 'continue the run', turnId: 'turn-1' })
    w.files[REQUEST] = request(NOW + 1_000)
    await w.clock.advance(5_000)
    await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId: 'turn-1', reason: 'answer' })
    expect(w.compactions).toEqual([])
    await w.clock.advance(750)
    expect(w.compactions).toHaveLength(1)
  })

  test('below the floor submits the resume prompt without compacting', async ($, on) => {
    const w = world(on, { tokens: 200_000 })
    await start($)
    await checkpointTurn($, w)
    expect(w.compactions).toEqual([])
    expect(w.submitted).toEqual([RESUME])
    expect(outcomeOf(w)).toEqual({ takenAt: iso(servedAt), contextTokens: 200_000, compacted: false, skip: `context 200000 tokens is below minParentTokens ${FLOOR}`, submittedAt: iso(servedAt) })
  })

  test('ignores a request written before the turn started', async ($, on) => {
    const w = world(on)
    await start($)
    await checkpointTurn($, w, { offset: -60_000 })
    expect(w.compactions).toEqual([])
    expect(w.submitted).toEqual([])
    expect(outcomeOf(w)).toBeUndefined()
  })

  test('ignores a request 30 minutes old when its turn completes', async ($, on) => {
    const w = world(on)
    await start($)
    await $.turn.start({ text: 'continue the run', turnId: 'turn-1' })
    w.files[REQUEST] = request(NOW + 1_000)
    await w.clock.advance(30 * 60_000 + 1_000)
    await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 30 * 60_000, isAborted: false, turnId: 'turn-1', reason: 'answer' })
    await w.clock.advance(1_000)
    expect(w.compactions).toEqual([])
    expect(w.submitted).toEqual([])
  })

  test('ignores a subagent turn completion', async ($, on) => {
    const w = world(on)
    await start($)
    await checkpointTurn($, w, { agentId: 'agent-7' })
    expect(w.compactions).toEqual([])
    expect(w.submitted).toEqual([])
  })

  test('leaves a request another downbeat install wrote to that install, and serves its own', async ($, on) => {
    const w = world(on)
    await start($)
    await $.turn.start({ text: 'continue the run', turnId: 'turn-1' })
    w.files[REQUEST] = JSON.stringify({ ...JSON.parse(request(w.clock.now() + 1_000)), plugin: 'downbeat-dev' })
    await w.clock.advance(5_000)
    await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId: 'turn-1', reason: 'answer' })
    await w.clock.advance(1_000)
    expect(w.submitted).toEqual([])
    await $.turn.start({ text: 'continue the run', turnId: 'turn-2' })
    w.files[REQUEST] = JSON.stringify({ ...JSON.parse(request(w.clock.now() + 1_000)), plugin: 'downbeat' })
    await w.clock.advance(5_000)
    await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId: 'turn-2', reason: 'answer' })
    await w.clock.advance(1_000)
    expect(w.submitted).toEqual([RESUME])
  })

  test('serves a request once', async ($, on) => {
    const w = world(on)
    await start($)
    await checkpointTurn($, w)
    await $.turn.complete({ answer: 'again', durationMs: 1, isAborted: false, turnId: 'turn-1', reason: 'answer' })
    await w.clock.advance(1_000)
    expect(w.compactions).toHaveLength(1)
    expect(w.submitted).toHaveLength(1)
  })

  test('a rejected compaction still submits the resume prompt and records the error', async ($, on) => {
    const w = world(on, { compactFails: true })
    await start($)
    await checkpointTurn($, w)
    expect(w.submitted).toEqual([RESUME])
    expect(outcomeOf(w)).toEqual({ takenAt: iso(servedAt), contextTokens: 400_000, compacted: false, error: expect.any(String), submittedAt: iso(servedAt) })
  })

  test('an unreadable context compacts and still submits the resume prompt', async ($, on) => {
    const w = world(on)
    await start($)
    w.failing.usage = true
    await checkpointTurn($, w)
    expect(w.compactions).toEqual([{ trigger: 'plugin', instructions: RUN_STATE }])
    expect(w.submitted).toEqual([RESUME])
    expect(outcomeOf(w)).toEqual({ takenAt: iso(servedAt), compacted: true, tokensBefore: 400_000, tokensAfter: 30_000, submittedAt: iso(servedAt) })
  })

  test('a request whose taken mark cannot be written is still compacted and resumed', async ($, on) => {
    const w = world(on)
    await start($)
    w.failing.writes.add(REQUEST)
    await checkpointTurn($, w)
    expect(w.compactions).toHaveLength(1)
    expect(w.submitted).toEqual([RESUME])
    expect(outcomeOf(w)).toMatchObject({ takenAt: iso(servedAt), compacted: true, submittedAt: iso(servedAt) })
  })

  test('serves a request from a turn that was already running when the module loaded, never one written before it', async ($, on) => {
    const w = world(on)
    await start($)
    const complete = (turnId: string) => $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId, reason: 'answer' })
    w.files[REQUEST] = request(NOW - 1_000)
    await w.clock.advance(5_000)
    await complete('turn-before-load')
    await w.clock.advance(1_000)
    expect(w.submitted).toEqual([])
    w.files[REQUEST] = request(w.clock.now())
    await complete('turn-across-load')
    await w.clock.advance(1_000)
    expect(w.submitted).toEqual([RESUME])
  })

  test('a dropped resume prompt is recorded and shown on the status line until the next turn', async ($, on) => {
    const w = world(on, { submitDrop: 'a hook refused it' })
    await start($)
    await checkpointTurn($, w)
    expect(outcomeOf(w)).toMatchObject({ compacted: true, submitError: 'dropped: a hook refused it' })
    expect(w.statuses).toEqual(['checkpoint resume failed; type continue'])
    await $.turn.start({ text: 'continue', turnId: 'turn-2' })
    expect(w.statuses).toEqual(['checkpoint resume failed; type continue', undefined])
  })

  test('a subagent turn start leaves the failed-resume notice in place; the next main-loop turn clears it', async ($, on) => {
    const w = world(on, { submitDrop: 'a hook refused it' })
    await start($)
    await checkpointTurn($, w)
    expect(w.statuses).toEqual(['checkpoint resume failed; type continue'])
    await $.turn.start({ text: '', turnId: 'worker-1', agentId: 'agent-7' })
    expect(w.statuses).toEqual(['checkpoint resume failed; type continue'])
    await $.turn.start({ text: 'continue', turnId: 'turn-2' })
    expect(w.statuses).toEqual(['checkpoint resume failed; type continue', undefined])
  })

  for (const [label, requestOffset, isServed] of [['refuses a request written before the main turn started', -5_000, false], ['serves a request written during the main turn', 1_000, true]] as const) {
    test(`after 25 subagent turn starts it still ${label}`, async ($, on) => {
      const w = world(on)
      await start($)
      await w.clock.advance(10_000)
      w.files[REQUEST] = request(w.clock.now() + requestOffset)
      await $.turn.start({ text: 'continue the run', turnId: 'turn-1' })
      for (let index = 1; index <= 25; index += 1) await $.turn.start({ text: '', turnId: `worker-${index}`, agentId: `agent-${index}` })
      await w.clock.advance(5_000)
      await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId: 'turn-1', reason: 'answer' })
      await w.clock.advance(750)
      if (isServed) {
        expect(w.compactions).toHaveLength(1)
        expect(w.submitted).toEqual([RESUME])
        return
      }
      expect(w.compactions).toEqual([])
      expect(w.submitted).toEqual([])
      expect(outcomeOf(w)).toBeUndefined()
    })
  }
})

describe('compaction instructions', () => {
  test('a manual /compact in a session bound to an unmerged run gets the run-state instructions appended', async ($, on) => {
    const w = world(on, { files: boundRun('running') })
    await start($)
    await $.session.compact({ trigger: 'manual', instructions: 'keep the API naming notes', messages: TRANSCRIPT })
    expect(w.compactions).toEqual([{ trigger: 'manual', instructions: `keep the API naming notes\n\n${RUN_STATE}` }])
  })

  test('an automatic compaction without typed instructions gets the run-state instructions alone', async ($, on) => {
    const w = world(on, { files: boundRun('running') })
    await start($)
    await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT })
    expect(w.compactions).toEqual([{ trigger: 'auto', instructions: RUN_STATE }])
  })

  test('a subagent compaction, an unbound session and a merged run are left untouched', async ($, on) => {
    const w = world(on, { files: boundRun('running') })
    await start($)
    await $.session.compact({ trigger: 'auto', agentId: 'agent-7', instructions: 'subagent notes', messages: TRANSCRIPT })
    delete w.files[BINDING]
    await $.session.compact({ trigger: 'manual', instructions: 'unbound', messages: TRANSCRIPT })
    Object.assign(w.files, boundRun('merged'))
    await $.session.compact({ trigger: 'manual', messages: TRANSCRIPT })
    expect(w.compactions).toEqual([
      { trigger: 'auto', instructions: 'subagent notes', agentId: 'agent-7' },
      { trigger: 'manual', instructions: 'unbound' },
      { trigger: 'manual' },
    ])
  })

  test('a session bound to an abandoned run compacts without the run-state instructions', async ($, on) => {
    const w = world(on, { files: boundRun('abandoned') })
    await start($)
    await $.session.compact({ trigger: 'manual', instructions: 'keep the API naming notes', messages: TRANSCRIPT })
    await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT })
    expect(w.compactions).toEqual([{ trigger: 'manual', instructions: 'keep the API naming notes' }, { trigger: 'auto' }])
  })

  test('a compaction computed ahead of time gets the run-state instructions, and one another plugin asks for is left untouched', async ($, on) => {
    const w = world(on, { files: boundRun('running') })
    await start($)
    await $.session.compact({ trigger: 'precompute', messages: TRANSCRIPT })
    await $.session.compact({ trigger: 'plugin', instructions: 'another plugin', messages: TRANSCRIPT })
    expect(w.compactions).toEqual([{ trigger: 'precompute', instructions: RUN_STATE }, { trigger: 'plugin', instructions: 'another plugin' }])
  })
})
