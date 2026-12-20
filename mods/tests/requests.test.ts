// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The request records behind the Workers tab:
// the parsers of each request-folder file, the state and end rules over a request's markers, and every string of a
// record or stage entry made inert before the deck draws it, its free text redacted and its ids and paths as written.
import { describe, expect, test } from 'claude-code/testing'
import type { DownbeatProgressRequest, DownbeatProgressRunDetail, DownbeatProgressStageMeta } from '../progress/types.ts'
import {
  parsedCancellation, parsedCompletion, parsedRequestMeta, parsedStartedMark, parsedStopRecord, requestRecord, requestRecords, requestState,
  type Markers, type RequestMeta, type RequestReadings,
} from '../progress/requests.ts'
import { cleanRunDetail, plainRunText } from '../deck/view.tsx'
import { REDACTED } from '../deck/redact.ts'

const T = 1_791_000_000_000
const META: RequestMeta = { stage: '3', role: 'security', round: 1, generation: 2, model: 'opus', effort: 'high' }
const SUBAGENT_STOP = { kind: 'SubagentStop', agentId: 'a1111111111110107', models: ['claude-opus-5-5'], efforts: ['xhigh'], at: T + 9_000, transcript: '/home/dev/a.jsonl' }

const MARKER_KEYS = ['started', 'complete', 'ended', 'workerStopped', 'cancelled', 'advance'] as const

/** Markers modified at the given offsets after T, the latest of them the last touch. */
function markersAt(offsets: Partial<Record<(typeof MARKER_KEYS)[number], number>>): Markers {
  const marker: Markers = { lastTouch: T }
  for (const key of MARKER_KEYS) {
    const offset = offsets[key]
    if (offset === undefined) continue
    marker[key] = T + offset
    marker.lastTouch = Math.max(marker.lastTouch, T + offset)
  }
  return marker
}

function recordFrom(marker: Markers, readings: RequestReadings): DownbeatProgressRequest {
  const record = requestRecord('a'.repeat(32), marker, { meta: META, ...readings })
  if (!record) throw new Error('no record built')
  return record
}

describe('the request-folder parsers', () => {
  test('reads a start time, reconcile\'s cancelled-before-start, and nothing from a .started still being written', () => {
    expect(parsedStartedMark(`${T}\n`)).toEqual({ startedMs: T, isCancelledBeforeStart: false })
    expect(parsedStartedMark('cancelled-before-start')).toEqual({ isCancelledBeforeStart: true })
    expect([parsedStartedMark(''), parsedStartedMark('cancelled-bef'), parsedStartedMark('17919x')]).toEqual([undefined, undefined, undefined])
  })

  test('reads a request file\'s stage, role, round, generation and planned model and effort', () => {
    const request = { id: 'a'.repeat(32), dispatch: { role: 'security', model: 'opus', effort: 'high', controller: { stage: '3', round: 1, generation: 2, runDir: '/r' } } }
    expect(parsedRequestMeta(JSON.stringify(request))).toEqual(META)
    expect(parsedRequestMeta(JSON.stringify({ dispatch: { role: 'implementer', model: '', controller: {} } }))).toEqual({ stage: '?', role: 'implementer', round: 0, generation: 0 })
  })

  test('reads a request file that names no worker as null and one still being written as nothing', () => {
    expect([parsedRequestMeta('{"dispatch":{}}'), parsedRequestMeta('[]'), parsedRequestMeta('null')]).toEqual([null, null, null])
    expect(parsedRequestMeta('{"id": "aaaa')).toBeUndefined()
  })

  test('reads a completion\'s duration and a reviewer verdict, and no duration that is no count of milliseconds', () => {
    expect(parsedCompletion(JSON.stringify({ result: { complete: true, findings: [{ id: 'S-1', severity: 'major' }] }, treeHash: 't', durationMs: 250_927 })))
      .toEqual({ durationMs: 250_927, verdict: 'changes' })
    expect(parsedCompletion(JSON.stringify({ result: { complete: true, findings: [] }, durationMs: '9' }))).toEqual({ verdict: 'pass' })
    expect(parsedCompletion(JSON.stringify({ durationMs: -1 }))).toEqual({ verdict: null })
    expect(parsedCompletion('{"result": {"compl')).toBeUndefined()
  })

  test('reads a cancellation\'s reason and time, and nothing from one still being written', () => {
    expect(parsedCancellation(JSON.stringify({ reason: 'superseded', at: '2026-10-15T07:25:10.284Z' }))).toEqual({ reason: 'superseded', atMs: Date.parse('2026-10-15T07:25:10.284Z') })
    expect(parsedCancellation(JSON.stringify({ reason: '', at: 'yesterday' }))).toEqual({})
    expect(parsedCancellation('"superseded"')).toEqual({})
    expect(parsedCancellation('{"reason":')).toBeUndefined()
  })

  test('reads a stop record\'s kind, agent, served models and efforts, time and transcript, and never its handle', () => {
    const record = { ...SUBAGENT_STOP, at: new Date(T + 9_000).toISOString(), versions: ['2.1.299'], handle: 'f'.repeat(48) }
    expect(parsedStopRecord(JSON.stringify(record))).toStrictEqual(SUBAGENT_STOP)
    expect(parsedStopRecord(JSON.stringify({ kind: 'Workflow', evidencePath: '/w.json', at: 'soon', handle: 'h' }))).toStrictEqual({ kind: 'Workflow', models: [], efforts: [] })
    expect(parsedStopRecord(JSON.stringify({ kind: 'SubagentStop', models: ['m', 7], efforts: 'high' }))).toStrictEqual({ kind: 'SubagentStop', models: ['m'], efforts: [] })
  })

  test('reads a stop record that names no kind as null and one still being written as nothing', () => {
    expect([parsedStopRecord('{"agentId":"a1"}'), parsedStopRecord('{"kind":""}'), parsedStopRecord('[1]')]).toEqual([null, null, null])
    expect(parsedStopRecord('{"kind":"SubagentSt')).toBeUndefined()
  })
})

describe('the request state rule', () => {
  const stop = { kind: 'SubagentStop', models: [], efforts: [] }
  const started = { startedMs: T, isCancelledBeforeStart: false }
  const cases: Array<[string, Markers | undefined, RequestReadings, string]> = [
    ['no markers', undefined, {}, 'queued'],
    ['a request file alone', markersAt({}), {}, 'queued'],
    ['a cancellation before .started', markersAt({ cancelled: 1 }), {}, 'queued'],
    ['a start', markersAt({ started: 1 }), { started }, 'running'],
    ['a start not read yet', markersAt({ started: 1 }), {}, 'running'],
    ['a completion and a cancellation', markersAt({ started: 1, complete: 2, cancelled: 3 }), { started }, 'cancelled'],
    ['a completion', markersAt({ started: 1, complete: 2, ended: 3, workerStopped: 3 }), { started, stop }, 'completed'],
    ['cancelled-before-start', markersAt({ started: 1 }), { started: { isCancelledBeforeStart: true } }, 'cancelled'],
    ['an .ended', markersAt({ started: 1, ended: 2 }), { started }, 'stopped'],
    ['a SubagentStop record', markersAt({ started: 1, workerStopped: 2 }), { started, stop }, 'stopped'],
    ['a Workflow record', markersAt({ started: 1, workerStopped: 2 }), { started, stop: { ...stop, kind: 'Workflow' } }, 'stopped'],
    ['an AbandonedWorkflow record', markersAt({ started: 1, workerStopped: 2 }), { started, stop: { ...stop, kind: 'AbandonedWorkflow' } }, 'stopped'],
    ['an InfraStop record', markersAt({ started: 1, workerStopped: 2 }), { started, stop: { ...stop, kind: 'InfraStop' } }, 'stopped'],
    ['an unread stop record', markersAt({ started: 1, workerStopped: 2 }), { started }, 'running'],
    ['a stop record of another kind', markersAt({ started: 1, workerStopped: 2 }), { started, stop: { ...stop, kind: 'HearsayStop' } }, 'running'],
    ['a stop record naming no kind', markersAt({ started: 1, workerStopped: 2 }), { started, stop: null }, 'running'],
  ]
  for (const [name, marker, readings, state] of cases) {
    test(`reads ${name} as ${state}`, () => {
      expect(requestState(marker, readings.started, readings.stop)).toBe(state)
    })
  }
})

describe('a request record', () => {
  const started = { startedMs: T + 1_000, isCancelledBeforeStart: false }

  test('names the worker its request file planned, its start and its last touch', () => {
    const record = recordFrom(markersAt({ started: 1_000, advance: 5_000 }), { started })
    expect(record).toStrictEqual({
      id: 'a'.repeat(32), stage: '3', role: 'security', round: 1, generation: 2, planned: { model: 'opus', effort: 'high' }, state: 'running', startedMs: T + 1_000, lastTouchMs: T + 5_000,
    })
  })

  test('ends a completed request at its start plus its duration', () => {
    const record = recordFrom(markersAt({ started: 1_000, complete: 9_000 }), { started, completion: { durationMs: 7_500, verdict: null } })
    expect(record).toMatchObject({ state: 'completed', end: 'complete', endedMs: T + 8_500 })
  })

  test('ends a completed request at its .complete marker when its duration or start time is no number', () => {
    const noDuration = recordFrom(markersAt({ started: 1_000, complete: 9_000 }), { started, completion: { verdict: null } })
    const noStartMarker = recordFrom(markersAt({ complete: 9_000 }), { completion: { durationMs: 7_500, verdict: null } })
    const neverStarted = recordFrom(markersAt({ started: 1_000, complete: 9_000 }), { started: { isCancelledBeforeStart: true }, completion: { durationMs: 7_500, verdict: null } })
    expect([noDuration.endedMs, noStartMarker.endedMs, neverStarted.endedMs]).toEqual([T + 9_000, T + 9_000, T + 9_000])
  })

  test('leaves a completed request\'s end time out until its completion and its start have read', () => {
    const completionUnread = recordFrom(markersAt({ started: 1_000, complete: 9_000 }), { started })
    const startUnread = recordFrom(markersAt({ started: 1_000, complete: 9_000 }), { completion: { durationMs: 7_500, verdict: null } })
    for (const record of [completionUnread, startUnread]) {
      expect(record).toMatchObject({ state: 'completed', end: 'complete' })
      expect(record).not.toHaveProperty('endedMs')
    }
  })

  test('ends a cancelled request at its cancellation\'s time, else at its marker, with its reason', () => {
    const marker = markersAt({ started: 1_000, cancelled: 6_000, ended: 7_000 })
    expect(recordFrom(marker, { started, cancellation: { reason: 'superseded', atMs: T + 5_500 } })).toMatchObject({ state: 'cancelled', end: 'cancelled', endedMs: T + 5_500, cancelReason: 'superseded' })
    expect(recordFrom(marker, { started, cancellation: {} })).toMatchObject({ end: 'cancelled', endedMs: T + 6_000 })
    const unread = recordFrom(marker, { started })
    expect(unread).toMatchObject({ state: 'cancelled', end: 'cancelled' })
    expect(unread).not.toHaveProperty('endedMs')
    expect(unread).not.toHaveProperty('cancelReason')
  })

  test('takes a completion over a cancellation as the end', () => {
    const record = recordFrom(markersAt({ started: 1_000, complete: 3_000, cancelled: 4_000 }), { started, completion: { durationMs: 1_500, verdict: null }, cancellation: { atMs: T + 4_000 } })
    expect(record).toMatchObject({ state: 'cancelled', end: 'complete', endedMs: T + 2_500 })
  })

  test('ends a stopped request at its stop record\'s time, else at the record\'s marker, before its .ended', () => {
    const marker = markersAt({ started: 1_000, workerStopped: 9_500, ended: 9_800 })
    expect(recordFrom(marker, { started, stop: SUBAGENT_STOP })).toMatchObject({ state: 'stopped', end: 'stopped', endedMs: T + 9_000, stop: SUBAGENT_STOP })
    const untimed = { kind: 'Workflow', models: [], efforts: [] }
    expect(recordFrom(marker, { started, stop: untimed })).toMatchObject({ end: 'stopped', endedMs: T + 9_500, stop: untimed })
  })

  test('ends a request stopped by an abandoned Workflow or an infrastructure stop at the record\'s time, with or without an .ended', () => {
    const abandoned = { kind: 'AbandonedWorkflow', agentId: 'a1', models: ['m'], efforts: ['low'], at: T + 9_200 }
    const infra = { kind: 'InfraStop', models: [], efforts: [], at: T + 9_300 }
    for (const marker of [markersAt({ started: 1_000, workerStopped: 9_500, ended: 9_800 }), markersAt({ started: 1_000, workerStopped: 9_500 })]) {
      expect(recordFrom(marker, { started, stop: abandoned })).toMatchObject({ state: 'stopped', end: 'stopped', endedMs: T + 9_200, stop: abandoned })
      expect(recordFrom(marker, { started, stop: infra })).toMatchObject({ state: 'stopped', end: 'stopped', endedMs: T + 9_300, stop: infra })
    }
  })

  test('ends a request at its .ended when its stop record proves no stop, and gives no end while that record is unread', () => {
    const marker = markersAt({ started: 1_000, workerStopped: 9_500, ended: 9_800 })
    const hearsay = { kind: 'HearsayStop', agentId: 'a1', models: ['m'], efforts: ['low'] }
    expect(recordFrom(marker, { started, stop: hearsay })).toMatchObject({ state: 'stopped', end: 'ended', endedMs: T + 9_800, stop: hearsay })
    expect(recordFrom(marker, { started, stop: null })).toMatchObject({ end: 'ended', endedMs: T + 9_800 })
    expect(recordFrom(marker, { started })).not.toHaveProperty('stop')
    const unread = recordFrom(marker, { started })
    expect([unread.state, unread.end, unread.endedMs]).toEqual(['stopped', undefined, undefined])
  })

  test('ends a request with only an .ended at that marker, and leaves a running one without an end', () => {
    expect(recordFrom(markersAt({ started: 1_000, ended: 4_000 }), { started })).toMatchObject({ state: 'stopped', end: 'ended', endedMs: T + 4_000 })
    const running = recordFrom(markersAt({ started: 1_000 }), { started })
    expect([running.state, running.end, running.endedMs]).toEqual(['running', undefined, undefined])
  })

  test('shows the state its markers give while none of its markers has read', () => {
    const record = recordFrom(markersAt({ started: 1_000, complete: 3_000, ended: 3_100, workerStopped: 3_000 }), {})
    expect(record).toStrictEqual({ id: 'a'.repeat(32), stage: '3', role: 'security', round: 1, generation: 2, planned: { model: 'opus', effort: 'high' }, state: 'completed', end: 'complete', lastTouchMs: T + 3_100 })
  })

  test('builds no record while the request file has not read whole as a dispatch', () => {
    expect(requestRecord('a'.repeat(32), markersAt({ started: 1 }), {})).toBeUndefined()
    expect(requestRecord('a'.repeat(32), markersAt({ started: 1 }), { meta: null })).toBeUndefined()
  })
})

describe('a run\'s request records', () => {
  test('lists the records oldest start first, one with no start at its last touch, and counts those not read', () => {
    const markers = new Map<string, Markers>([
      ['1'.repeat(32), markersAt({ started: 5_000 })],
      ['2'.repeat(32), markersAt({ started: 1_000, complete: 2_000 })],
      ['3'.repeat(32), markersAt({ cancelled: 3_000 })],
      ['4'.repeat(32), markersAt({ started: 4_000 })],
      ['5'.repeat(32), markersAt({ started: 6_000 })],
    ])
    const readings: Record<string, RequestReadings> = {
      ['1'.repeat(32)]: { meta: META, started: { startedMs: T + 5_000, isCancelledBeforeStart: false } },
      ['2'.repeat(32)]: { meta: META, started: { startedMs: T + 1_000, isCancelledBeforeStart: false } },
      ['3'.repeat(32)]: { meta: META },
      ['4'.repeat(32)]: { meta: null },
    }
    const { requests, unread } = requestRecords(markers, id => readings[id] ?? {})
    expect(requests.map(request => request.id[0])).toEqual(['2', '3', '1'])
    expect(unread).toBe(2)
  })
})

describe('request records and stage entries drawn through cleanRunDetail', () => {
  const HOSTILE = '\u001b[31mx\u0007\u{202e}y\u{200b}z https://evil.example/a'
  const HIDDEN_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u
  const WORKING_URL = /[a-z][a-z0-9+.-]*:\/\/|(?<![a-z0-9+.-])(?:https?|file|javascript|vbscript|data|mailto):(?![\s[])|www\.[a-z0-9]/i

  const request: DownbeatProgressRequest = {
    id: HOSTILE, stage: HOSTILE, role: HOSTILE, round: 0, generation: 0, planned: { model: HOSTILE, effort: HOSTILE }, state: 'stopped', end: 'stopped', lastTouchMs: T,
    stop: { kind: HOSTILE, agentId: HOSTILE, models: [HOSTILE], efforts: [HOSTILE], at: T, transcript: HOSTILE }, cancelReason: HOSTILE,
  }
  const stage: DownbeatProgressStageMeta = { worktree: HOSTILE, branch: HOSTILE, base: HOSTILE, head: HOSTILE, rounds: 1, reviewers: [HOSTILE], reviewStatus: HOSTILE, reason: HOSTILE }
  const detail: DownbeatProgressRunDetail = { runDir: '/r', events: [], checkLogs: [], waveReceipts: [], requests: [request], unreadRequests: 0, stages: { [HOSTILE]: stage }, problems: [] }
  const cleaned = cleanRunDetail(detail)

  /** Each value is free of control, bidi and zero-width characters, holds no working URL, and kept its visible text. */
  function expectInert(values: ReadonlyArray<string | undefined>): void {
    expect(values.length).toBeGreaterThan(0)
    for (const value of values) {
      expect(value).toBeDefined()
      expect(HIDDEN_CHARACTER.test(value ?? ''), JSON.stringify(value)).toBe(false)
      expect(WORKING_URL.test(value ?? ''), JSON.stringify(value)).toBe(false)
      expect(value).toBe(plainRunText(HOSTILE))
      expect(value).toContain('evil[.]example')
    }
  }

  const [drawn] = cleaned.requests
  const drawnStage = Object.values(cleaned.stages ?? {})[0]

  test('makes a request\'s id, stage and role inert', () => expectInert([drawn?.id, drawn?.stage, drawn?.role]))

  test('makes a request\'s planned model and effort inert', () => expectInert([drawn?.planned.model, drawn?.planned.effort]))

  test('makes a stop record\'s kind, agent, served models and efforts and transcript inert', () => {
    expectInert([drawn?.stop?.kind, drawn?.stop?.agentId, ...drawn?.stop?.models ?? [], ...drawn?.stop?.efforts ?? [], drawn?.stop?.transcript])
  })

  test('makes a request\'s cancel reason inert', () => expectInert([drawn?.cancelReason]))

  test('makes a stage entry\'s id, worktree, branch and commits inert', () => {
    expectInert([...Object.keys(cleaned.stages ?? {}), drawnStage?.worktree, drawnStage?.branch, drawnStage?.base, drawnStage?.head])
  })

  test('makes a stage entry\'s reviewers, review status and reason inert', () => {
    expectInert([...drawnStage?.reviewers ?? [], drawnStage?.reviewStatus, drawnStage?.reason])
  })

  test('keeps a record\'s numbers, state and end as they were', () => {
    expect(drawn).toMatchObject({ round: 0, generation: 0, state: 'stopped', end: 'stopped', lastTouchMs: T, stop: { at: T } })
    expect([drawnStage?.rounds, cleaned.unreadRequests]).toEqual([1, 0])
  })
})

describe('request records and stage entries holding credentials, drawn through cleanRunDetail', () => {
  const PLANTED = 'sk-ant-api03-PLANTEDsecret0 ghp_PLANTED0123456789abcdef password=PlantedPw9'
  const PLANTED_DRAWN = `sk-ant-${REDACTED} ghp_${REDACTED} password=${REDACTED}`
  const SECRETS = ['PLANTEDsecret0', 'PLANTED0123456789abcdef', 'PlantedPw9']
  const CREDENTIAL_LOOKING_ID = 'token=abc123def'
  const CREDENTIAL_LOOKING_AGENT = 'password=hunter2'
  const CREDENTIAL_LOOKING_TRANSCRIPT = '/home/dev/password=hunter2/agent.jsonl'
  const CREDENTIAL_LOOKING_WORKTREE = '/repo/.worktrees/token=abc123/stage-01-1'

  const request: DownbeatProgressRequest = {
    id: CREDENTIAL_LOOKING_ID, stage: '3', role: 'security', round: 0, generation: 0, planned: { model: 'opus', effort: 'high' }, state: 'stopped', end: 'stopped',
    lastTouchMs: T, cancelReason: `superseded: ${PLANTED}`,
    stop: { kind: `Stop ${PLANTED}`, agentId: CREDENTIAL_LOOKING_AGENT, models: [PLANTED], efforts: [PLANTED], at: T, transcript: CREDENTIAL_LOOKING_TRANSCRIPT },
  }
  const stage: DownbeatProgressStageMeta = { worktree: CREDENTIAL_LOOKING_WORKTREE, reviewers: ['security'], reason: `blocked: ${PLANTED}` }
  const detail: DownbeatProgressRunDetail = { runDir: '/r', events: [], checkLogs: [], waveReceipts: [], requests: [request], unreadRequests: 0, stages: { '3': stage }, problems: [] }
  const cleaned = cleanRunDetail(detail)
  const [drawn] = cleaned.requests
  const drawnStage = cleaned.stages?.['3']

  test('redacts a cancel reason, a stop record\'s kind, served models and efforts, and a stage entry\'s reason', () => {
    expect([drawn?.cancelReason, drawn?.stop?.kind, ...drawn?.stop?.models ?? [], ...drawn?.stop?.efforts ?? [], drawnStage?.reason]).toEqual([
      `superseded: ${PLANTED_DRAWN}`, `Stop ${PLANTED_DRAWN}`, PLANTED_DRAWN, PLANTED_DRAWN, `blocked: ${PLANTED_DRAWN}`,
    ])
    const shown = JSON.stringify(cleaned)
    for (const secret of SECRETS) expect(shown, secret).not.toContain(secret)
  })

  test('keeps a request id, an agent id, a transcript and a worktree path holding a credential-looking word as written', () => {
    expect([drawn?.id, drawn?.stop?.agentId, drawn?.stop?.transcript, drawnStage?.worktree]).toEqual([
      CREDENTIAL_LOOKING_ID, CREDENTIAL_LOOKING_AGENT, CREDENTIAL_LOOKING_TRANSCRIPT, CREDENTIAL_LOOKING_WORKTREE,
    ])
  })
})
