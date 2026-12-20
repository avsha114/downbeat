// d=$(sh mods/test-dir.sh) && claude plugin test "$d". Several downbeat installs in one session: the kit
// loads the one plugin folder, named downbeat, and every other install is its claim file under <profile>/downbeat-deck.
// Which install draws the deck and the run status line, what a losing or deck-off install answers, the claim file this
// install keeps, and the plugin option `deck`.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { HOME, SID, start, world, type Files, type WorldOptions } from './kit/world.ts'
import { loadRun, REAL_RUNS } from './kit/fixtures.ts'
import { DECK_PANE, DECK_SIZES, drawnRows, mountDeck } from './kit/render.ts'
import {
  CLAIM_FRESH_MS, CLAIM_KEPT_MS, CLAIM_REFRESH_MS, claimFileText, electionOf, lastSeenAfterRead, nextElectionSessions, parseClaimFile,
} from '../deck/election.ts'

const SECOND = 1_000
const HOUR = 3_600_000
const NEXT_SID = '7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d'
const OTHER_SID = '1d2c3b4a-5f6e-4d7c-8b9a-0f1e2d3c4b5a'
const PROFILE = `${HOME}/.claude`
const HEARTBEAT = `${PROFILE}/downbeat/sessions/${SID}.downbeat.mod.json`
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const DEV_OWNS_REPLY = 'Downbeat deck is drawn by downbeat-dev: use /downbeat-deck'
const OFF_REPLY = 'Downbeat deck is off (plugin option deck); /downbeat-deck text prints run status'
const DEV_COMMAND = [{ name: 'downbeat-deck', plugin: 'downbeat-dev' }]

const claimFileOf = (installName: string, profile = PROFILE) => `${profile}/downbeat-deck/${installName}.json`

type ClaimDraft = { at: number; ended?: boolean }

function claimText(sessions: Record<string, ClaimDraft>): string {
  const entries = Object.entries(sessions).map(([sessionId, claim]) => [sessionId, { at: new Date(claim.at).toISOString(), ...(claim.ended ? { ended: true } : {}) }])
  return JSON.stringify({ schema: 1, sessions: Object.fromEntries(entries) })
}

type Claims = (now: number) => Record<string, string>

/** A session over a live run, started once `claims` put the other installs' claim files in place at the run's time. */
async function startedWith($: Engine, on: On, claims: Claims, options: WorldOptions & { isInteractive?: boolean; profile?: string } = {}) {
  const run = loadRun(REAL_RUNS.cc)
  const files: Files = run.files
  const started = world(on, files, options)
  await started.clock.set(run.now)
  for (const [installName, text] of Object.entries(claims(run.now))) files[claimFileOf(installName, options.profile)] = { text, mtimeMs: run.now }
  await start($, started.clock, options.isInteractive ?? true)
  return { ...started, files, now: run.now }
}

const command = ($: Engine, name: string, args = '') => $.command.run({ command: name, args, ...COMPOSER })

type Seen = { statuses: Array<string | undefined>; opened: string[] }

const isStatusShown = (seen: Seen): boolean => seen.statuses.at(-1) !== undefined
const isSilent = (seen: Seen): boolean => seen.statuses.every(text => text === undefined) && seen.opened.length === 0

const devClaim: Claims = now => ({ 'downbeat-dev': claimText({ [SID]: { at: now } }) })

/** What the drawing install beneath this one draws into the pane id every install shares. */
const DECK_BENEATH = 'DOWNBEAT deck drawn by downbeat-dev'

function drawsBeneath(on: On): void {
  on('ui.render', { component: 'Pane', requestId: DECK_PANE }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{DECK_BENEATH}</Text>
  })
}

async function drawnPaneRows($: Engine): Promise<string[]> {
  const ui = await mountDeck($, DECK_SIZES['dock 57'])
  const rows = drawnRows(await ui.drawn())
  await ui.unmount()
  return rows
}

describe('one drawing install', () => {
  test('stays silent while downbeat-dev claims the session, and its command names downbeat-dev', async ($, on) => {
    const { seen } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    expect(seen.registered).toEqual(['downbeat-runs'])
    expect((await command($, 'downbeat-runs')).text).toBe(DEV_OWNS_REPLY)
    expect((await command($, 'downbeat-runs', 'close')).text).toBe(DEV_OWNS_REPLY)
    expect((await command($, 'downbeat-runs', 'text')).text).toMatch(/^cc-2-1-292-alignment/)
    expect(isSilent(seen)).toBe(true)
  })

  test('draws while only downbeat-zeta claims the session', async ($, on) => {
    const { seen } = await startedWith($, on, now => ({ 'downbeat-zeta': claimText({ [SID]: { at: now } }) }))
    expect(isStatusShown(seen)).toBe(true)
    expect((await command($, 'downbeat-deck')).text).toBe('Downbeat deck opened.')
    expect(seen.opened).toEqual(['downbeat-deck'])
  })

  test('leaves the deck to downbeat-dev alone among downbeat-dev, downbeat and downbeat-zeta', async ($, on) => {
    const { seen } = await startedWith($, on, now => ({
      'downbeat-dev': claimText({ [SID]: { at: now } }),
      'downbeat-zeta': claimText({ [SID]: { at: now } }),
    }), { listed: DEV_COMMAND })
    expect(isSilent(seen)).toBe(true)
    expect((await command($, 'downbeat-runs')).text).toBe(DEV_OWNS_REPLY)
    const installs = ['downbeat-dev', 'downbeat', 'downbeat-zeta']
    const drawing = installs.filter(self => electionOf(installs.filter(other => other !== self), self, true).isDrawing)
    expect(drawing).toEqual(['downbeat-dev'])
  })

  const notCounted: Array<[string, Claims]> = [
    ['a stale downbeat-dev claim', now => ({ 'downbeat-dev': claimText({ [SID]: { at: now - CLAIM_FRESH_MS - SECOND } }) })],
    ['an ended downbeat-dev claim', now => ({ 'downbeat-dev': claimText({ [SID]: { at: now, ended: true } }) })],
    ['a downbeat-dev claim on another session only', now => ({ 'downbeat-dev': claimText({ [OTHER_SID]: { at: now } }) })],
  ]
  for (const [label, claims] of notCounted) {
    test(`draws over ${label}`, async ($, on) => {
      const { seen } = await startedWith($, on, claims)
      expect(isStatusShown(seen)).toBe(true)
      expect((await command($, 'downbeat-deck')).text).toBe('Downbeat deck opened.')
    })
  }

  test('takes the deck over within one claim tick once the owner\'s claim ages past 90 s', async ($, on) => {
    const { seen, clock, now } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    await clock.advance(CLAIM_FRESH_MS - 5 * SECOND)
    expect(isSilent(seen)).toBe(true)
    await clock.set(now + CLAIM_FRESH_MS + CLAIM_REFRESH_MS)
    expect(isStatusShown(seen)).toBe(true)
    expect((await command($, 'downbeat-runs')).text).toBe('Downbeat deck opened.')
  })

  test('takes the deck over within one claim tick once the owner marks the session ended', async ($, on) => {
    const { seen, clock, files } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    await clock.advance(10 * SECOND)
    files[claimFileOf('downbeat-dev')] = { text: claimText({ [SID]: { at: clock.now(), ended: true } }), mtimeMs: clock.now() }
    expect(isSilent(seen)).toBe(true)
    await clock.advance(CLAIM_REFRESH_MS)
    expect(isStatusShown(seen)).toBe(true)
    expect((await command($, 'downbeat-runs')).text).toBe('Downbeat deck opened.')
  })

  test('closes its open pane and clears its status line once downbeat-dev claims the session', async ($, on) => {
    const { seen, clock, files, panes } = await startedWith($, on, () => ({}))
    expect((await command($, 'downbeat-deck')).text).toBe('Downbeat deck opened.')
    expect(isStatusShown(seen)).toBe(true)
    files[claimFileOf('downbeat-dev')] = { text: claimText({ [SID]: { at: clock.now() } }), mtimeMs: clock.now() }
    await clock.advance(CLAIM_REFRESH_MS)
    expect(seen.closed).toEqual(['downbeat-deck'])
    expect([...panes.keys()]).toEqual([])
    expect(seen.statuses.at(-1)).toBeUndefined()
  })

  test('stays silent over a torn claim file read fresh before, until 90 s pass', async ($, on) => {
    const { seen, clock, files, now } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    files[claimFileOf('downbeat-dev')] = { text: '{"schema":1,"sessions":{"0f2c9a4e-', mtimeMs: now }
    await clock.set(now + CLAIM_FRESH_MS - 5 * SECOND)
    expect(isSilent(seen)).toBe(true)
    expect((await command($, 'downbeat-runs')).text).toBe(DEV_OWNS_REPLY)
    await clock.set(now + CLAIM_FRESH_MS + CLAIM_REFRESH_MS)
    expect(isStatusShown(seen)).toBe(true)
  })

  test('keeps the owner through a reload of the module', async ($, on) => {
    const { seen, clock } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    await start($, clock)
    expect(isSilent(seen)).toBe(true)
    expect((await command($, 'downbeat-runs')).text).toBe(DEV_OWNS_REPLY)
  })

  test('keeps drawing through a reload of the module when it owns the deck', async ($, on) => {
    const { seen, clock } = await startedWith($, on, () => ({}))
    await start($, clock)
    expect(isStatusShown(seen)).toBe(true)
    expect((await command($, 'downbeat-deck')).text).toBe('Downbeat deck opened.')
  })

  test('keeps the owner through a /clear that goes on under a new session id', async ($, on) => {
    const { seen, clock, files, session } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    const devFile = claimFileOf('downbeat-dev')
    await $.session.end({ reason: 'clear', sessionId: SID, resume: { id: SID } })
    session.id = NEXT_SID
    // downbeat-dev's own claim tick reaches the new id 25 s later, then refreshes it every 30 s; the command 10 s in
    // runs an election before either install claimed the new id.
    for (let elapsed = 5 * SECOND; elapsed <= 4 * CLAIM_REFRESH_MS; elapsed += 5 * SECOND) {
      await clock.advance(5 * SECOND)
      if (elapsed >= 25 * SECOND && (elapsed - 25 * SECOND) % CLAIM_REFRESH_MS === 0) {
        files[devFile] = { text: claimText({ [SID]: { at: clock.now() - elapsed }, [NEXT_SID]: { at: clock.now() } }), mtimeMs: clock.now() }
      }
      if (elapsed === 10 * SECOND) expect((await command($, 'downbeat-runs')).text).toBe(DEV_OWNS_REPLY)
      expect(isSilent(seen)).toBe(true)
    }
    const own = parseClaimFile(files[claimFileOf('downbeat')]?.text ?? '')
    expect(own?.get(NEXT_SID)?.isEnded).toBe(false)
    expect(own?.get(SID)?.isEnded).toBe(false)
  })

  test('keeps the owner through a resume onto a session downbeat-dev ended hours before', async ($, on) => {
    const { seen, clock, session } = await startedWith($, on, now => ({
      'downbeat-dev': claimText({ [SID]: { at: now }, [NEXT_SID]: { at: now - 2 * HOUR, ended: true } }),
    }), { listed: DEV_COMMAND })
    await $.session.end({ reason: 'resume', sessionId: SID, resume: { id: SID } })
    session.id = NEXT_SID
    for (let elapsed = 5 * SECOND; elapsed < CLAIM_FRESH_MS; elapsed += 5 * SECOND) {
      await clock.advance(5 * SECOND)
      const staleEndedEntry = `at ${elapsed / SECOND} s after the resume, with downbeat-dev's entry for the resumed session ended 2 h before`
      expect((await command($, 'downbeat-runs')).text, staleEndedEntry).toBe(DEV_OWNS_REPLY)
      expect(seen.opened, staleEndedEntry).toEqual([])
      expect(seen.statuses.filter(text => text !== undefined), staleEndedEntry).toEqual([])
    }
  })

  test('keeps the owner through a resume onto a session another process ended after the last sighting', async ($, on) => {
    const { seen, clock, files, session, now } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    await clock.advance(10 * SECOND)
    files[claimFileOf('downbeat-dev')] = { text: claimText({ [SID]: { at: now }, [NEXT_SID]: { at: clock.now(), ended: true } }), mtimeMs: clock.now() }
    await clock.advance(5 * SECOND)
    await $.session.end({ reason: 'resume', sessionId: SID, resume: { id: SID } })
    session.id = NEXT_SID
    for (let elapsed = 16 * SECOND; elapsed < CLAIM_FRESH_MS; elapsed += 5 * SECOND) {
      await clock.set(now + elapsed)
      const endedBeforeResume = `at ${elapsed / SECOND} s, with downbeat-dev's entry for the resumed session ended 10 s in, 5 s before the resume`
      expect((await command($, 'downbeat-runs')).text, endedBeforeResume).toBe(DEV_OWNS_REPLY)
      expect(seen.opened, endedBeforeResume).toEqual([])
      expect(seen.statuses.filter(text => text !== undefined), endedBeforeResume).toEqual([])
    }
  })

  const switches: Array<[string, 'resume' | 'clear']> = [['a resume', 'resume'], ['a /clear', 'clear']]
  for (const [label, reason] of switches) {
    test(`takes the deck over within one claim tick once the owner marks the session ended after ${label}`, async ($, on) => {
      const { seen, clock, files, session, now } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
      await clock.advance(5 * SECOND)
      await $.session.end({ reason, sessionId: SID, resume: { id: SID } })
      session.id = NEXT_SID
      await clock.advance(5 * SECOND)
      files[claimFileOf('downbeat-dev')] = { text: claimText({ [SID]: { at: now }, [NEXT_SID]: { at: clock.now(), ended: true } }), mtimeMs: clock.now() }
      expect(isSilent(seen)).toBe(true)
      await clock.advance(CLAIM_REFRESH_MS)
      expect(isStatusShown(seen)).toBe(true)
      expect((await command($, 'downbeat-runs')).text).toBe('Downbeat deck opened.')
    })
  }

  test('passes the shared pane\'s drawing on to downbeat-dev\'s deck beneath while downbeat-dev draws', async ($, on) => {
    drawsBeneath(on)
    await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    expect(await drawnPaneRows($)).toEqual([DECK_BENEATH])
  })

  test('draws its own deck over the hook beneath once it owns the deck', async ($, on) => {
    drawsBeneath(on)
    await startedWith($, on, () => ({}))
    const rows = await drawnPaneRows($)
    expect(rows[0]).toMatch(/^DOWNBEAT/)
    expect(rows).not.toContain(DECK_BENEATH)
  })

  test('claims nothing and draws nothing in a headless session', async ($, on) => {
    const { seen, clock } = await startedWith($, on, () => ({}), { isInteractive: false })
    await clock.advance(2 * CLAIM_REFRESH_MS)
    await $.session.end({ reason: 'other', sessionId: SID, resume: { id: SID } })
    expect(seen.writes.filter(path => path.startsWith(`${PROFILE}/downbeat-deck/`))).toEqual([])
    expect(isSilent(seen)).toBe(true)
  })
})

describe('claim file', () => {
  test('claims the session at start and every 30 s, and marks it ended when the session ends', async ($, on) => {
    const { seen, clock, files, now } = await startedWith($, on, () => ({}))
    const own = claimFileOf('downbeat')
    const claimOf = () => parseClaimFile(files[own]?.text ?? '')?.get(SID)
    expect(claimOf()).toEqual({ at: now, isEnded: false })
    await clock.advance(CLAIM_REFRESH_MS)
    expect(claimOf()).toEqual({ at: now + CLAIM_REFRESH_MS, isEnded: false })
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SID, resume: { id: SID } })
    expect(claimOf()?.isEnded).toBe(true)
    const writes = seen.writes.filter(path => path === own).length
    await clock.advance(2 * CLAIM_REFRESH_MS)
    expect(seen.writes.filter(path => path === own).length).toBe(writes)
  })

  test('keeps another session\'s fresh entry and drops one 25 h old', async ($, on) => {
    const { files, now } = await startedWith($, on, now => ({
      downbeat: claimText({ [OTHER_SID]: { at: now - 5 * SECOND }, [NEXT_SID]: { at: now - 25 * HOUR } }),
    }))
    const sessions = parseClaimFile(files[claimFileOf('downbeat')]?.text ?? '')
    expect(sessions && [...sessions.keys()].sort()).toEqual([OTHER_SID, SID].sort())
    expect(sessions?.get(OTHER_SID)).toEqual({ at: now - 5 * SECOND, isEnded: false })
  })

  test('drops entries older than a day on every write', () => {
    const now = Date.parse('2026-10-02T09:00:00Z')
    const text = claimFileText(claimText({ [OTHER_SID]: { at: now - CLAIM_KEPT_MS - SECOND }, [NEXT_SID]: { at: now - CLAIM_KEPT_MS } }), SID, { at: now, isEnded: false }, now)
    expect(JSON.parse(text)).toEqual({ schema: 1, sessions: { [NEXT_SID]: { at: new Date(now - CLAIM_KEPT_MS).toISOString() }, [SID]: { at: new Date(now).toISOString() } } })
  })

  test('writes its claim under CLAUDE_CONFIG_DIR with the trailing slash removed, and reads the others there', async ($, on) => {
    const profile = '/profiles/work'
    const { seen } = await startedWith($, on, devClaim, { env: { CLAUDE_CONFIG_DIR: `${profile}/`, HOME }, profile, listed: DEV_COMMAND })
    expect(seen.writes).toContain(claimFileOf('downbeat', profile))
    expect(seen.writes.filter(path => path.includes('//'))).toEqual([])
    expect(isSilent(seen)).toBe(true)
  })

  test('remembers a fresh sighting across a torn read and an older end mark, forgets one ended since, and never moves back', () => {
    const now = Date.parse('2026-10-02T09:00:00Z')
    const sessions = { current: SID }
    expect(lastSeenAfterRead(now - 10 * SECOND, undefined, sessions, now)).toBe(now - 10 * SECOND)
    expect(lastSeenAfterRead(now - 10 * SECOND, parseClaimFile(claimText({ [SID]: { at: now, ended: true } })), sessions, now)).toBeUndefined()
    expect(lastSeenAfterRead(now - 10 * SECOND, parseClaimFile(claimText({ [SID]: { at: now - 10 * SECOND, ended: true } })), sessions, now)).toBeUndefined()
    expect(lastSeenAfterRead(now - 10 * SECOND, parseClaimFile(claimText({ [SID]: { at: now - 2 * HOUR, ended: true } })), sessions, now)).toBe(now - 10 * SECOND)
    const resumed = { current: NEXT_SID, previous: SID, changedAt: now }
    expect(lastSeenAfterRead(undefined, parseClaimFile(claimText({ [SID]: { at: now }, [NEXT_SID]: { at: now - 2 * HOUR, ended: true } })), resumed, now)).toBe(now)
    expect(lastSeenAfterRead(now - 10 * SECOND, parseClaimFile(claimText({ [SID]: { at: now - 40 * SECOND } })), sessions, now)).toBe(now - 10 * SECOND)
    expect(lastSeenAfterRead(undefined, parseClaimFile(claimText({ [OTHER_SID]: { at: now } })), sessions, now)).toBeUndefined()
    expect(parseClaimFile('{"schema":1,"sess')).toBeUndefined()
  })

  test('forgets a sighting over an end mark on the session written since the switch to it, never one written before', () => {
    const now = Date.parse('2026-10-02T09:00:00Z')
    const switchedAt = now - 5 * SECOND
    const resumed = nextElectionSessions({ current: SID }, NEXT_SID, now, switchedAt)
    expect(resumed).toEqual({ current: NEXT_SID, previous: SID, changedAt: switchedAt })
    const endedAt = (at: number) => parseClaimFile(claimText({ [SID]: { at: now - 15 * SECOND }, [NEXT_SID]: { at, ended: true } }))
    expect(lastSeenAfterRead(undefined, endedAt(now - 10 * SECOND), resumed, now)).toBe(now - 15 * SECOND)
    expect(lastSeenAfterRead(undefined, endedAt(switchedAt), resumed, now)).toBeUndefined()
    expect(lastSeenAfterRead(undefined, endedAt(now), resumed, now)).toBeUndefined()
    expect(nextElectionSessions({ current: SID }, NEXT_SID, now)).toEqual({ current: NEXT_SID, previous: SID, changedAt: now })
    expect(nextElectionSessions(resumed, NEXT_SID, now + SECOND, now)).toBe(resumed)
  })

  test('reads the previous session id for 90 s after it changed', () => {
    const changedAt = Date.parse('2026-10-02T09:00:00Z')
    const claims = parseClaimFile(claimText({ [SID]: { at: changedAt } }))
    const sessions = { current: NEXT_SID, previous: SID, changedAt }
    expect(lastSeenAfterRead(undefined, claims, sessions, changedAt + CLAIM_FRESH_MS - SECOND)).toBe(changedAt)
    expect(lastSeenAfterRead(undefined, claims, sessions, changedAt + CLAIM_FRESH_MS)).toBeUndefined()
  })
})

describe('deck off', () => {
  test('claims nothing, opens no pane and answers open with the off reply, keeping text, close and the heartbeat', { options: { deck: 'off' } }, async ($, on) => {
    const { seen, clock } = await startedWith($, on, () => ({}))
    await clock.advance(2 * CLAIM_REFRESH_MS)
    expect((await command($, 'downbeat-deck')).text).toBe(OFF_REPLY)
    expect((await command($, 'downbeat-deck', 'text')).text).toMatch(/^cc-2-1-292-alignment/)
    expect((await command($, 'downbeat-deck', 'close')).text).toBe('Downbeat progress pane closed.')
    expect(seen.opened).toEqual([])
    expect(seen.writes.filter(path => path.startsWith(`${PROFILE}/downbeat-deck/`))).toEqual([])
    expect(seen.writes).toContain(HEARTBEAT)
    expect(isStatusShown(seen)).toBe(true)
  })

  test('closes a pane left open before the deck was turned off', { options: { deck: 'off' } }, async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    const { seen, clock, panes } = world(on, run.files)
    panes.set('downbeat-deck', { id: 'downbeat-deck', title: 'Downbeat', isShown: true, isFocused: false, isPlaced: true })
    await clock.set(run.now)
    await start($, clock)
    expect(seen.closed).toEqual(['downbeat-deck'])
    expect([...panes.keys()]).toEqual([])
  })

  test('names the drawing install and leaves it the status line while downbeat-dev claims the session', { options: { deck: 'off' } }, async ($, on) => {
    const { seen } = await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    expect((await command($, 'downbeat-runs')).text).toBe(DEV_OWNS_REPLY)
    expect(isSilent(seen)).toBe(true)
  })

  test('passes the shared pane\'s drawing on to the deck beneath', { options: { deck: 'off' } }, async ($, on) => {
    drawsBeneath(on)
    await startedWith($, on, devClaim, { listed: DEV_COMMAND })
    expect(await drawnPaneRows($)).toEqual([DECK_BENEATH])
  })
})

describe('plugin option deck', () => {
  const drawnWith: Array<[string, Record<string, string | number | boolean>]> = [
    ['no value', {}],
    ['on', { deck: 'on' }],
    ['a value outside on and off', { deck: 'maybe' }],
    ['a number', { deck: 3 }],
    ['a boolean', { deck: false }],
  ]
  for (const [label, options] of drawnWith) {
    test(`loads the module and draws the deck with ${label}`, { options }, async ($, on) => {
      const { seen } = await startedWith($, on, () => ({}))
      expect(seen.writes).toContain(HEARTBEAT)
      expect((await command($, 'downbeat-deck')).text).toBe('Downbeat deck opened.')
    })
  }

  test('loads the module and keeps the checkpoint with off', { options: { deck: 'off' } }, async ($, on) => {
    const { seen } = await startedWith($, on, () => ({}))
    expect(seen.writes).toContain(HEARTBEAT)
    expect(seen.registered).toEqual(['downbeat-deck'])
    expect((await command($, 'downbeat-deck')).text).toBe(OFF_REPLY)
  })
})
