import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Ajv } from 'ajv'
import { afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { sessionsDirectory } from './checkpoint.js'
import { fixturePlan } from './fixtures.js'
import { nativeTransport } from './native.js'
import { continuationSchema } from './pipeline.js'
import { acquireRunLock } from './journal.js'
import { DEFAULT_QUOTA_POLICY, decideQuota, quotaGate, quotaOf, quotaOverlay, quotaPolicy, quotaReadings, quotaReport, recordQuotaStop, sdkQuotaGate, type RateReading, type RateWindow } from './quota.js'
import { MAX_REPAIR_ROUNDS } from './review.js'
import { execute, prepare, reconcileRun, recordCheckpoint, status } from './runner.js'
import { readRequest, startWorker } from './workflow.js'
import { setupWorkers } from './worker-setup.js'
import { bindSupervisedWorker, hasStartTrace, stopSupervisedWorker, type Supervisor } from './worker-owner.js'

const plugin = resolve('..')
const roots: string[] = []
/** Requests a test bound: their `.supervisor` records are stopped even when bind returned no handle. */
const bound: string[] = []
const children: Array<{ kill(): void }> = []
afterEach(async () => {
  for (const child of children.splice(0)) child.kill()
  const owners = bound.splice(0).filter(path => existsSync(`${path}.supervisor`)).map(path => JSON.parse(readFileSync(`${path}.supervisor`, 'utf8')) as Supervisor)
  await Promise.allSettled(owners.map(owner => stopSupervisedWorker(owner, { kind: 'test-cleanup' })))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const NOW = Date.parse('2026-10-04T09:00:00.000Z')
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()
const window = (kind: string, percentUsed: number, resetsIn?: number, now = NOW): RateWindow => ({ kind, percentUsed, ...(resetsIn === undefined ? {} : { resetsAt: iso(now + resetsIn) }) })
const decide = (readings: RateWindow[], policy = DEFAULT_QUOTA_POLICY) => decideQuota(readings, policy, NOW)
/** The windows of readings, without the source each one names. */
const windowsOf = (readings: RateReading[]): RateWindow[] => readings.map(({ source, ...window }) => window)
const SESSION = '0f5e4c2a-1111-4222-8333-444455556666'
const weeklyStop = () => ({ rateLimits: [window('seven_day', 96, 72 * HOUR, Date.now())] })

function profileDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-quota-profile-')); roots.push(root)
  return root
}
/** One session's heartbeat as the checkpoint mod writes it; `rateLimits` absent unless given. */
function heartbeat(profile: string, session: string, fields: Record<string, unknown>, at = Date.now()): string {
  mkdirSync(sessionsDirectory(profile), { recursive: true })
  const path = join(sessionsDirectory(profile), `${session}.downbeat.mod.json`)
  writeFileSync(path, JSON.stringify({ protocol: 1, plugin: 'downbeat', interactive: true, at: iso(at), ...fields }))
  return path
}
function run(plan = fixturePlan()) {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-quota-')); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'initial')
  const profile = join(root, 'profile')
  mkdirSync(profile)
  // Definitions installed before the first dispatch, so a batch is not held back for their registration.
  setupWorkers(plugin, profile)
  return { root, profile, ...prepare(join(root, 'plan.yaml'), root) }
}
const requests = (runDir: string) => readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file))
const host = (transport: ReturnType<typeof nativeTransport>) => ({ transport, provision() {}, progress() {} })
const cli = (task: { root: string; profile: string }, session: string, ...args: string[]) => spawnSync(join(plugin, 'scripts', 'node_modules', '.bin', 'tsx'), [join(plugin, 'scripts', 'downbeat.ts'), ...args], { cwd: task.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: session } })
function twoStages() {
  const plan = fixturePlan(); plan.coreReviewer.mcp = []
  plan.stages.push({ ...structuredClone(plan.stages[0]), id: 'second', files: ['two.txt'] })
  return plan
}

describe('the quota decision', () => {
  it('stays unknown without a reading and off when the owner disabled the guard', () => {
    expect(decide([])).toMatchObject({ state: 'unknown' })
    expect(decide([window('seven_day', 99, 72 * HOUR)], { ...DEFAULT_QUOTA_POLICY, enabled: false })).toMatchObject({ state: 'off' })
  })

  it('warns from warnAt and stops from stopAt, both inclusive, on a window that resets more than 24 h away', () => {
    expect(decide([window('seven_day', 84.9, 72 * HOUR)])).toMatchObject({ state: 'ok' })
    expect(decide([window('seven_day', 85, 72 * HOUR)])).toMatchObject({ state: 'warn', window: { kind: 'seven_day', percentUsed: 85 } })
    expect(decide([window('seven_day', 94.9, 72 * HOUR)])).toMatchObject({ state: 'warn' })
    const stop = decide([window('seven_day', 95, 72 * HOUR)])
    expect(stop).toMatchObject({ state: 'stop', window: { kind: 'seven_day', percentUsed: 95, resetsAt: iso(NOW + 72 * HOUR) }, stopAt: 95 })
    expect(stop.reason).toBe(`Quota stop: seven_day window at 95% (guards.quota.stopAt 95), resets ${iso(NOW + 72 * HOUR)}, more than 24 h away. No new worker starts before then; resume the run with /orchestrate --resume after it resets.`)
  })

  it('leaves a window that resets within 24 h to Claude Code\'s own usage-limit wait, unless nativeWait is off', () => {
    const near = decide([window('five_hour', 99, 2 * HOUR)])
    expect(near).toMatchObject({ state: 'warn', window: { kind: 'five_hour', percentUsed: 99 } })
    expect(near.reason).toContain('within 24 h')
    expect(decide([window('five_hour', 99, 24 * HOUR)])).toMatchObject({ state: 'warn' })
    expect(decide([window('five_hour', 99, 24 * HOUR + 1)])).toMatchObject({ state: 'stop' })
    expect(decide([window('five_hour', 99, 2 * HOUR)], { ...DEFAULT_QUOTA_POLICY, nativeWait: false })).toMatchObject({ state: 'stop', window: { kind: 'five_hour' } })
  })

  it('stops on a window over stopAt whose reset time is unknown, a spend limit past 100 included', () => {
    const stop = decide([window('spend_limit', 103)])
    expect(stop).toMatchObject({ state: 'stop', window: { kind: 'spend_limit', percentUsed: 103 } })
    expect(stop.reason).toContain('resets at an unknown time')
  })

  it('binds the stop to the window over stopAt that resets last, since every one of them must reset', () => {
    expect(decide([window('five_hour', 99, 2 * HOUR), window('seven_day', 96, 72 * HOUR)])).toMatchObject({ state: 'stop', window: { kind: 'seven_day', percentUsed: 96 } })
    expect(decide([window('five_hour', 99, 30 * HOUR), window('seven_day', 96, 72 * HOUR), window('seven_day_opus', 40, 100 * HOUR)])).toMatchObject({ state: 'stop', window: { kind: 'seven_day' } })
  })

  it('warns on the highest window, wherever it sits in the readings', () => {
    expect(decide([window('five_hour', 40, 2 * HOUR), window('seven_day', 90, 72 * HOUR)])).toMatchObject({ state: 'warn', window: { kind: 'seven_day', percentUsed: 90 } })
    expect(decide([window('seven_day', 90, 72 * HOUR), window('five_hour', 40, 2 * HOUR)])).toMatchObject({ state: 'warn', window: { kind: 'seven_day' } })
  })

  it('stops on a gateway spend limit or an unknown kind whenever it resets, since Claude Code waits out only subscription windows', () => {
    const spend = decide([window('spend_limit', 101, 10 * HOUR)])
    expect(spend).toMatchObject({ state: 'stop', window: { kind: 'spend_limit', percentUsed: 101 } })
    expect(spend.reason).toContain(`resets ${iso(NOW + 10 * HOUR)}, and Claude Code will not wait for it: it does not wait out a spend_limit limit.`)
    expect(decide([window('overage', 99, 10 * HOUR)])).toMatchObject({ state: 'stop' })
    expect(decide([window('seven_day_opus', 99, 10 * HOUR)])).toMatchObject({ state: 'warn' })
    expect(decide([window('five_hour', 99, 2 * HOUR), window('spend_limit', 96, 20 * HOUR)])).toMatchObject({ state: 'stop', window: { kind: 'spend_limit' } })
  })

  it('reads only the current instance of a kind: a later reset of the same kind supersedes an earlier one', () => {
    expect(decide([window('seven_day', 97, 10 * HOUR), window('seven_day', 96, 30 * HOUR)])).toMatchObject({ state: 'stop', window: { percentUsed: 96, resetsAt: iso(NOW + 30 * HOUR) } })
    expect(decide([window('seven_day', 96, 72 * HOUR), window('seven_day', 10, 160 * HOUR), window('five_hour', 3, 4 * HOUR)])).toMatchObject({ state: 'ok' })
  })

  it('names the reading that decided a stop', () => {
    const stop = decideQuota([{ ...window('seven_day', 96, 72 * HOUR), source: 'heartbeat s.downbeat.mod.json written 2026-10-04T08:59:00.000Z' }], DEFAULT_QUOTA_POLICY, NOW)
    expect(stop.reason).toMatch(/after it resets\. Read from heartbeat s\.downbeat\.mod\.json written 2026-10-04T08:59:00\.000Z\.$/)
    expect(quotaReport(stop)).toMatchObject({ source: 'heartbeat s.downbeat.mod.json written 2026-10-04T08:59:00.000Z' })
  })

  it('reads the highest use within one window instance, and drops an instance that has reset', () => {
    expect(decide([window('seven_day', 80, 72 * HOUR), window('seven_day', 96, 72 * HOUR)])).toMatchObject({ state: 'stop', window: { percentUsed: 96 } })
    // The same instant in another spelling is the same window instance.
    expect(decide([{ kind: 'seven_day', percentUsed: 96, resetsAt: '2026-10-07T09:00:00Z' }, { kind: 'seven_day', percentUsed: 80, resetsAt: '2026-10-07T09:00:00.000Z' }])).toMatchObject({ state: 'stop', window: { percentUsed: 96 } })
    expect(decide([window('seven_day', 99, 0), window('seven_day', 10, 168 * HOUR)])).toMatchObject({ state: 'ok' })
    expect(decide([window('seven_day', 99, -HOUR)])).toMatchObject({ state: 'ok', reason: 'every rate-limit window read has reset since' })
  })

  it('reads its thresholds from guards.quota, falling back per setting to the shipped defaults', () => {
    expect(DEFAULT_QUOTA_POLICY).toEqual({ enabled: true, warnAt: 85, stopAt: 95, nativeWait: true })
    expect(quotaPolicy({})).toEqual(DEFAULT_QUOTA_POLICY)
    expect(quotaPolicy({ guards: { quota: { enabled: false, warnAt: 70, stopAt: 'high', nativeWait: false } } })).toEqual({ enabled: false, warnAt: 70, stopAt: 95, nativeWait: false })
    expect(quotaPolicy({ guards: { quota: { warnAt: Number.NaN, stopAt: 90, enabled: 'no' } } })).toEqual({ ...DEFAULT_QUOTA_POLICY, stopAt: 90 })
    // A layer's values are not type-checked when it is read, so a falsy number must not turn the guard off.
    expect(quotaPolicy({ guards: { quota: { enabled: 0, nativeWait: 0 } } })).toEqual(DEFAULT_QUOTA_POLICY)
  })
})

describe('the readings', () => {
  it('reads every heartbeat in the profile, ended and old ones too, naming each reading\'s heartbeat', () => {
    const profile = profileDir()
    expect(quotaReadings(profile, NOW)).toEqual({ readings: [], reason: `no checkpoint mod heartbeat in ${sessionsDirectory(profile)}` })
    heartbeat(profile, 'earlier', {}, NOW - 5_000)
    expect(quotaReadings(profile, NOW).reason).toBe('no heartbeat carries rate-limit windows: the checkpoint mod wrote each before its first usage reading')
    heartbeat(profile, 'fresh', { rateLimits: [] }, NOW - 5_000)
    expect(quotaReadings(profile, NOW).readings).toEqual([])
    expect(quotaReadings(profile, NOW).reason).toContain('no heartbeat carries a rate-limit reading')
    heartbeat(profile, 'closed', { ended: true, rateLimits: [window('seven_day', 96, 72 * HOUR)] }, NOW - 48 * HOUR)
    heartbeat(profile, 'older', { rateLimits: [window('seven_day', 80, 72 * HOUR), window('five_hour', 70, -HOUR)] }, NOW - 6 * HOUR)
    const { readings } = quotaReadings(profile, NOW)
    expect(windowsOf(readings)).toEqual(expect.arrayContaining([window('seven_day', 96, 72 * HOUR), window('seven_day', 80, 72 * HOUR)]))
    expect(readings).toContainEqual({ ...window('seven_day', 96, 72 * HOUR), source: `heartbeat closed.downbeat.mod.json written ${iso(NOW - 48 * HOUR)}` })
    expect(decideQuota(readings, DEFAULT_QUOTA_POLICY, NOW)).toMatchObject({ state: 'stop', window: { percentUsed: 96 } })
  })

  it('leaves out a window without a reset time, which an idle session would otherwise pin', () => {
    const profile = profileDir()
    heartbeat(profile, 'idle', { rateLimits: [window('spend_limit', 100)] }, NOW - 1_000)
    heartbeat(profile, 'driving', { rateLimits: [window('spend_limit', 20)] }, NOW - 1_000)
    expect(quotaReadings(profile, NOW)).toEqual({ readings: [], reason: 'no heartbeat window has a reset time, and a window without one is not weighed' })
  })

  it('says how many heartbeats it could not read, rather than that there are none', () => {
    const profile = profileDir()
    const path = heartbeat(profile, 'torn', {}, NOW)
    writeFileSync(path, '{"protocol":1}{"tail":true}')
    const old = new Date(Date.now() - 60_000)
    utimesSync(path, old, old)
    expect(quotaReadings(profile, NOW)).toEqual({ readings: [], reason: `1 heartbeat in ${sessionsDirectory(profile)} could not be read` })
    heartbeat(profile, 'fresh', { rateLimits: [] }, NOW)
    expect(quotaReadings(profile, NOW).reason).toMatch(/no heartbeat carries a rate-limit reading .*; 1 heartbeat in .* could not be read$/)
  })

  it('ignores another protocol, malformed windows and files that are not heartbeats', () => {
    const profile = profileDir()
    heartbeat(profile, 'future', { protocol: 2, rateLimits: [window('seven_day', 99, HOUR * 72)] }, NOW)
    heartbeat(profile, 'mixed', { rateLimits: [{ kind: 'seven_day', percentUsed: 'many' }, { kind: '../x', percentUsed: 99 }, { kind: 'five_hour', percentUsed: 99, resetsAt: 'soon' }, window('seven_day', 50, 72 * HOUR)] }, NOW)
    writeFileSync(join(sessionsDirectory(profile), 'mixed.compact.json'), JSON.stringify({ rateLimits: [window('seven_day', 99, 72 * HOUR)] }))
    expect(windowsOf(quotaReadings(profile, NOW).readings)).toEqual([window('seven_day', 50, 72 * HOUR)])
  })

  it('retries once a heartbeat that fails to parse while it is being rewritten, and not one that is merely corrupt', () => {
    const profile = profileDir()
    const path = heartbeat(profile, 'busy', {}, NOW)
    writeFileSync(path, '{"protocol":1,"plu')
    let pauses = 0
    const rewrite = () => { pauses++; heartbeat(profile, 'busy', { rateLimits: [window('seven_day', 97, 72 * HOUR)] }, NOW) }
    expect(windowsOf(quotaReadings(profile, NOW, { pause: rewrite }).readings)).toEqual([window('seven_day', 97, 72 * HOUR)])
    expect(pauses).toBe(1)
    writeFileSync(path, '{"protocol":1,"plu')
    const old = new Date(Date.now() - 60_000)
    utimesSync(path, old, old)
    expect(quotaReadings(profile, NOW, { pause: rewrite }).readings).toEqual([])
    expect(pauses).toBe(1)
  })
})

describe('the gate', () => {
  it('never throws: a malformed configuration layer or an unreadable journal reads as unknown', () => {
    const task = run()
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 99, 72 * HOUR, Date.now())] })
    expect(quotaGate({ pluginRoot: plugin, profileDir: task.profile, repository: task.root })).toMatchObject({ state: 'stop' })
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), '{"guards": {')
    const broken = quotaGate({ pluginRoot: plugin, profileDir: task.profile, repository: task.root })
    expect(broken).toEqual({ state: 'unknown', reason: expect.stringContaining('not valid JSON') })
    expect(quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: join(task.root, 'missing') })).toMatchObject({ state: 'unknown' })
  })

  it('applies the user and project layers, the project last', () => {
    const task = run()
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 60, 72 * HOUR, Date.now())] })
    expect(quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })).toMatchObject({ state: 'ok' })
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), JSON.stringify({ guards: { quota: { stopAt: 50 } } }))
    expect(quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })).toMatchObject({ state: 'stop', stopAt: 50 })
    mkdirSync(join(task.root, '.claude'))
    writeFileSync(join(task.root, '.claude', 'orchestrate-plan.config.json'), JSON.stringify({ guards: { quota: { enabled: false } } }))
    expect(quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })).toMatchObject({ state: 'off' })
  })

  it('stops a window Claude Code would wait out when the session running the Workflow is headless', () => {
    const task = run()
    const fiveHour = { rateLimits: [window('five_hour', 97, 2 * HOUR, Date.now())] }
    heartbeat(task.profile, 'headless-parent', { ...fiveHour, interactive: false })
    heartbeat(task.profile, SESSION, { rateLimits: [] })
    const gate = (sessionId?: string) => quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir, sessionId })
    // A session that has no heartbeat, or none named, keeps the configured wait.
    expect(gate()).toMatchObject({ state: 'warn', window: { kind: 'five_hour' } })
    expect(gate('no-heartbeat-session')).toMatchObject({ state: 'warn' })
    expect(gate(SESSION)).toMatchObject({ state: 'warn' })
    const headless = gate('headless-parent')
    expect(headless).toMatchObject({ state: 'stop', window: { kind: 'five_hour', percentUsed: 97 } })
    expect(headless.reason).toContain('and Claude Code will not wait for it: the session running the Workflow is not interactive.')
    // Without a named session, the one that last ran a dispatching command for the run is asked.
    writeFileSync(join(task.runDir, 'parent-sessions.json'), JSON.stringify(['headless-parent', SESSION]))
    expect(gate()).toMatchObject({ state: 'warn' })
    writeFileSync(join(task.runDir, 'parent-sessions.json'), JSON.stringify([SESSION, 'headless-parent']))
    expect(gate()).toMatchObject({ state: 'stop' })
    expect(gate('../escape')).toMatchObject({ state: 'stop' })
  })

  it('reads ok once every window a heartbeat carried has reset, and names a stale heartbeat it stops on', () => {
    const task = run()
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 99, -60_000, Date.now())] })
    expect(quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })).toEqual({ state: 'ok', reason: 'every rate-limit window read has reset since' })
    const at = Date.now() - 20 * HOUR
    heartbeat(task.profile, 'old-ended', { ended: true, rateLimits: [window('seven_day', 96, 72 * HOUR, Date.now())] }, at)
    const stop = quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })
    expect(stop).toMatchObject({ state: 'stop', window: { source: `heartbeat old-ended.downbeat.mod.json written ${iso(at)}` } })
    expect(stop.reason).toContain(`Read from heartbeat old-ended.downbeat.mod.json written ${iso(at)}.`)
    // A later instance of the same kind, read by the live session, proves the ended session's is over.
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 10, 160 * HOUR, Date.now())] })
    expect(quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })).toMatchObject({ state: 'ok' })
  })

  it('records one quota-stop event per window instance under the run lock', () => {
    const task = run()
    const stop = decide([window('seven_day', 96, 72 * HOUR)])
    expect(recordQuotaStop(task.runDir, stop, NOW)).toBe(true)
    expect(recordQuotaStop(task.runDir, decide([window('seven_day', 97, 72 * HOUR)]), NOW + 1_000)).toBe(false)
    expect(status(task.runDir).events).toEqual([{ kind: 'quota-stop', window: 'seven_day', resetsAt: iso(NOW + 72 * HOUR), reason: stop.reason.replace(/^Quota stop: /, ''), at: iso(NOW) }])
    expect(recordQuotaStop(task.runDir, decide([window('seven_day', 96, 168 * HOUR)]), NOW + 2_000)).toBe(true)
    expect(status(task.runDir).events?.map(event => event.kind)).toEqual(['quota-stop', 'quota-stop'])
    expect(readFileSync(join(task.runDir, 'report.md'), 'utf8')).toContain('| quota-stop |')
  })

  it('records the same stop once across the parent checkpoints between controller passes', () => {
    const task = run()
    const stop = decide([window('seven_day', 96, 72 * HOUR)])
    recordCheckpoint(task.runDir, { mode: 'below-floor', reason: stop.reason })
    expect(recordQuotaStop(task.runDir, stop, NOW)).toBe(true)
    recordCheckpoint(task.runDir, { mode: 'resumed', reason: 'resume consumed' })
    expect(recordQuotaStop(task.runDir, stop, NOW + 1_000)).toBe(false)
    expect(status(task.runDir).events?.map(event => event.kind)).toEqual(['checkpoint', 'quota-stop', 'checkpoint'])
  })

  it('records a stop on another window kind with the same reset', () => {
    const task = run()
    expect(recordQuotaStop(task.runDir, decide([window('five_hour', 99, 30 * HOUR)]), NOW)).toBe(true)
    expect(recordQuotaStop(task.runDir, decide([window('seven_day', 99, 30 * HOUR)]), NOW)).toBe(true)
    expect(status(task.runDir).events?.map(event => event.window)).toEqual(['five_hour', 'seven_day'])
  })

  it('appends only while it holds the run lock', () => {
    const task = run()
    const release = acquireRunLock(task.runDir)
    try { expect(() => recordQuotaStop(task.runDir, decide([window('seven_day', 99, 72 * HOUR)]), NOW, 0)).toThrow('already owned') }
    finally { release() }
    expect(status(task.runDir).events ?? []).toEqual([])
  })
})

describe('the gate on SDK workers', () => {
  it('stops at a heartbeat window over stopAt and allows the worker once that window reset', () => {
    const task = run()
    const context = { pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir }
    const weekly = window('seven_day', 96, 72 * HOUR, Date.now())
    heartbeat(task.profile, 'live', { rateLimits: [weekly] })
    expect(sdkQuotaGate(context)).toMatchObject({ state: 'stop', window: weekly, stopAt: 95 })
    heartbeat(task.profile, 'live', { rateLimits: [{ ...weekly, resetsAt: iso(Date.now() - HOUR) }] })
    expect(sdkQuotaGate(context).state).not.toBe('stop')
  })

  it('stops on a window an SDK child reported, one Claude Code would wait out for an interactive worker', () => {
    const task = run()
    const fiveHour = window('five_hour', 97, 2 * HOUR, Date.now())
    const context = { pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir, readings: [fiveHour] }
    expect(quotaGate(context)).toMatchObject({ state: 'warn' })
    expect(sdkQuotaGate(context)).toMatchObject({ state: 'stop', window: fiveHour, reason: expect.stringContaining('five_hour window at 97%') })
    expect(sdkQuotaGate(context).reason).toContain('Claude Code will not wait for it: an SDK worker runs headless, and Claude Code waits for a reset only in an interactive session')
    expect(sdkQuotaGate({ ...context, readings: [{ ...fiveHour, percentUsed: 90 }] })).toMatchObject({ state: 'warn', reason: expect.stringContaining('warnAt 85') })
  })

  it('fails open on a configuration layer it cannot read', () => {
    const task = run()
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 99, 72 * HOUR, Date.now())] })
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), '{ "guards": ')
    expect(sdkQuotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })).toMatchObject({ state: 'unknown' })
  })
})

describe('the controller output', () => {
  const stop = decide([window('seven_day', 96, 72 * HOUR)])
  it('reports a pass that held requests back as blocked on quota, and tells claimed workers without a completion apart from ones a limit stopped', () => {
    expect(quotaOverlay(stop, ['a'.repeat(32)])).toEqual({ status: 'blocked', blockedOn: 'quota', error: stop.reason, quota: { state: 'stop', window: 'seven_day', percentUsed: 96, stopAt: 95, resetsAt: iso(NOW + 72 * HOUR), sentence: stop.reason } })
    expect(quotaOverlay(stop, ['a'.repeat(32)], ['b'.repeat(32), 'c'.repeat(32)]).error).toBe(`${stop.reason} 2 claimed workers have no completion yet (workflow.waiting): wait for them, or recover any that stopped without one (runtime/recovery.md).`)
    expect(quotaOverlay(stop, ['a'.repeat(32)], ['b'.repeat(32), 'c'.repeat(32)], ['c'.repeat(32)]).error).toBe(`${stop.reason} 1 claimed worker has no completion yet (workflow.waiting): wait for it, or recover it if it stopped without one (runtime/recovery.md). 1 claimed worker was stopped by an account limit without the stop hook running (workflow.limitStopped): run downbeat.ts worker-stop <request> <terminal Workflow record> for each, then reconcile after resetsAt.`)
  })

  it('carries a stop beside another outcome without changing it, a warning as one field, and nothing else', () => {
    expect(quotaOverlay(stop, [])).toEqual({ quota: expect.objectContaining({ state: 'stop', sentence: stop.reason }) })
    const warning = decide([window('seven_day', 90, 72 * HOUR)])
    expect(quotaOverlay(warning, ['a'.repeat(32)])).toEqual({ quotaWarning: warning.reason })
    expect(quotaOverlay(decide([]), ['a'.repeat(32)])).toEqual({})
    expect(quotaOverlay(decide([window('seven_day', 10, 72 * HOUR)]), [])).toEqual({})
  })

  it('reads the decision a transport\'s gate acted on from that transport', () => {
    expect(quotaOf({ quota: () => stop })).toBe(stop)
    expect(quotaOf({ dispatch() {} })).toBeUndefined()
  })

  it('tells the parent what a top-level quota block means, apart from a stage\'s blockedOn', () => {
    const recovery = readFileSync(join(plugin, 'runtime', 'recovery.md'), 'utf8')
    expect(recovery).toContain('A top-level `blockedOn: quota`, unlike a stage\'s `blockedOn`')
    expect(recovery).toContain('If a worker died during a quota stop, reconcile it only after `resetsAt`.')
    expect(recovery).toContain('never raise or disable `guards.quota` yourself')
  })
})

describe('the controller gate', () => {
  it('holds every available request at a stop, with no script and no batch record, and releases the same ids after the reset', async () => {
    const plan = fixturePlan(); plan.coreReviewer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: 'second', files: ['two.txt'] })
    const task = run(plan)
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 96, 72 * HOUR, Date.now())] })
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await execute(task.runDir, host(transport))
    const held = transport.batch() as { held?: string[]; scriptPath?: string; waiting: string[]; quota?: object }
    const ids = requests(task.runDir).map(path => readRequest(path).id).sort()
    expect(held).toMatchObject({ engine: 'workflow', waiting: [], quota: { state: 'stop', window: 'seven_day', percentUsed: 96, stopAt: 95 } })
    expect([...held.held!].sort()).toEqual(ids)
    expect(held.scriptPath).toBeUndefined()
    expect(existsSync(join(task.runDir, 'native-batch.json'))).toBe(false)
    expect(readdirSync(task.runDir).filter(file => file.startsWith('workflow-'))).toEqual([])
    expect(requests(task.runDir).some(path => existsSync(`${path}.started`))).toBe(false)
    expect(status(task.runDir).status).toBe('running')
    expect(status(task.runDir).events?.map(event => event.kind)).toEqual(['quota-stop'])
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 96, -1_000, Date.now())] })
    const next = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await execute(task.runDir, host(next))
    const released = next.batch() as { held?: string[]; scriptPath?: string }
    expect(released.held).toBeUndefined()
    expect(JSON.parse(readFileSync(join(task.runDir, 'native-batch.json'), 'utf8')).map((file: string) => file.replace('.json', '')).sort()).toEqual(ids)
    expect(existsSync(released.scriptPath!)).toBe(true)
  })

  it('holds nothing when every request is already claimed, and serial runs are held the same way', async () => {
    const task = run()
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 99, 72 * HOUR, Date.now())] })
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')
    await execute(task.runDir, host(transport))
    expect(transport.batch()).toMatchObject({ engine: 'serial', held: [readRequest(requests(task.runDir)[0]).id], quota: { state: 'stop' } })
    expect((transport.batch() as { agents?: unknown }).agents).toBeUndefined()
    startWorker(requests(task.runDir)[0])
    const claimed = nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')
    await execute(task.runDir, host(claimed))
    expect(claimed.batch()).toEqual({ engine: 'serial', registrationChanged: false, waiting: [readRequest(requests(task.runDir)[0]).id], agents: [] })
  })

  it('reports blocked on quota through downbeat.ts, keeps the run running, and dispatches the same requests once the window allows', () => {
    const task = run()
    const cli = () => spawnSync(join(plugin, 'scripts', 'node_modules', '.bin', 'tsx'), [join(plugin, 'scripts', 'downbeat.ts'), 'run', task.runDir], { cwd: task.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: '' } })
    const first = cli()
    expect(first.status, first.stderr).toBe(0)
    expect(first.stderr).toContain('downbeat: quota unknown (no checkpoint mod heartbeat in ')
    const script = JSON.parse(first.stdout).workflow.scriptPath
    const batch = readFileSync(join(task.runDir, 'native-batch.json'), 'utf8')
    const batchTime = statSync(join(task.runDir, 'native-batch.json')).mtimeMs
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 96, 72 * HOUR, Date.now())] })
    const stopped = cli()
    expect(stopped.status).toBe(1)
    const output = JSON.parse(stopped.stdout)
    expect(output).toMatchObject({ status: 'blocked', blockedOn: 'quota', quota: { state: 'stop', window: 'seven_day', percentUsed: 96, stopAt: 95 }, workflow: { waiting: [], held: [readRequest(requests(task.runDir)[0]).id] } })
    expect(output.error).toMatch(/^Quota stop: seven_day window at 96%/)
    expect(output.workflow.scriptPath).toBeUndefined()
    expect(readFileSync(join(task.runDir, 'native-batch.json'), 'utf8')).toBe(batch)
    expect(statSync(join(task.runDir, 'native-batch.json')).mtimeMs).toBe(batchTime)
    expect(readdirSync(task.runDir).filter(file => file.startsWith('workflow-'))).toEqual([script.split('/').at(-1)])
    expect(status(task.runDir).status).toBe('running')
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 90, 72 * HOUR, Date.now())] })
    const resumed = cli()
    expect(resumed.status, resumed.stderr).toBe(0)
    const again = JSON.parse(resumed.stdout)
    expect(again).toMatchObject({ status: 'running', quotaWarning: expect.stringMatching(/^Quota warning: seven_day window at 90%/) })
    expect(readFileSync(join(task.runDir, 'native-batch.json'), 'utf8')).toBe(batch)
    expect(existsSync(again.workflow.scriptPath)).toBe(true)
  })

  it('reads the gate once per controller pass, so the batch and the output agree', async () => {
    const task = run()
    let reads = 0
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { quota: () => (reads++, decide([window('seven_day', 96, 72 * HOUR)])) })
    await execute(task.runDir, host(transport))
    expect(transport.batch()).toMatchObject({ held: [expect.any(String)] })
    expect(transport.quota()).toMatchObject({ state: 'stop' })
    expect(reads).toBe(1)
  })

  it('keeps claimed workers in waiting beside the held requests, and names the ones an account limit stopped without their stop hook', async () => {
    const task = run(twoStages())
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const [claimed, other] = requests(task.runDir)
    const claimedId = readRequest(claimed).id
    // Its worker bound: a live supervisor holds the lease, and nothing recorded a stop.
    startWorker(claimed)
    const supervisor = spawn('sleep', ['120'], { stdio: 'ignore' }); children.push(supervisor)
    writeFileSync(`${claimed}.lease`, JSON.stringify({ pid: supervisor.pid, startedAt: Date.now() }))
    writeFileSync(`${claimed}.supervisor`, JSON.stringify({ version: 1, handle: 'h'.repeat(48), path: claimed, profileDir: task.profile, role: 'implementer', endpoint: 'gone', pid: supervisor.pid }))
    heartbeat(task.profile, 'live', weeklyStop())
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await execute(task.runDir, host(transport))
    expect(transport.batch()).toEqual({ engine: 'workflow', registrationChanged: false, waiting: [claimedId], held: [readRequest(other).id], quota: expect.objectContaining({ state: 'stop' }) })
    const pending = cli(task, '', 'run', task.runDir)
    expect(pending.status).toBe(1)
    const output = JSON.parse(pending.stdout)
    expect(output).toMatchObject({ status: 'blocked', blockedOn: 'quota', workflow: { waiting: [claimedId], held: [readRequest(other).id] } })
    expect(output.workflow.limitStopped).toBeUndefined()
    expect(output.error).toContain('1 claimed worker has no completion yet (workflow.waiting): wait for it, or recover it if it stopped without one')
    // Then the Workflow record shows its agent failed, and its transcript ends on the weekly limit: Claude Code ran no
    // SubagentStop hook for it, so the request is still claimed.
    const sessionDir = join(task.profile, 'projects', 'project', SESSION)
    const transcript = join(sessionDir, 'subagents', 'workflows', 'wf_q', 'agent-w1.jsonl')
    const record = join(sessionDir, 'workflows', 'wf_q.json')
    mkdirSync(join(sessionDir, 'subagents', 'workflows', 'wf_q'), { recursive: true }); mkdirSync(join(sessionDir, 'workflows'))
    const resetsAt = Math.floor(Date.now() / 1000) + 72 * 3600
    writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', timestamp: iso(Date.now()), message: { id: 'synthetic', model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've hit your weekly limit" }], usage: { input_tokens: 0, output_tokens: 0 } }, quotaLimits: { status: 'rejected', resetsAt, rateLimitType: 'seven_day' }, error: 'rate_limit', isApiErrorMessage: true })}\n`)
    writeFileSync(join(task.runDir, 'workflow-q1.js'), '')
    writeFileSync(join(task.runDir, 'parent-sessions.json'), JSON.stringify([SESSION]))
    writeFileSync(record, JSON.stringify({ runId: 'wf_q', status: 'completed', scriptPath: join(task.runDir, 'workflow-q1.js'), workflowProgress: [{ type: 'workflow_agent', agentId: 'w1', state: 'error', promptPreview: `Bind request ${claimed} with your scoped MCP bind tool.` }] }))
    const stopped = cli(task, '', 'run', task.runDir)
    expect(stopped.status).toBe(1)
    const limited = JSON.parse(stopped.stdout)
    expect(limited.workflow).toMatchObject({ waiting: [claimedId], limitStopped: [{ id: claimedId, request: claimed, records: [record], limit: { kind: 'seven_day', resetsAt: iso(resetsAt * 1000), message: "You've hit your weekly limit" } }] })
    expect(limited.error).not.toContain('no completion yet')
    expect(limited.error).toContain('1 claimed worker was stopped by an account limit without the stop hook running (workflow.limitStopped): run downbeat.ts worker-stop <request> <terminal Workflow record> for each, then reconcile after resetsAt.')
    // Reconciliation still needs the stop recorded first.
    expect(() => reconcileRun(task.runDir, readRequest(claimed).dispatch.controller!.stage, 'Worker died at the weekly limit')).toThrow('Supervisor death is not proof the coding agent stopped')
  }, 60_000)

  it('reports run-stage blocked on quota with exit 1, holding the stage\'s request', () => {
    const task = run()
    heartbeat(task.profile, 'live', weeklyStop())
    const out = cli(task, '', 'run-stage', task.runDir, '1')
    expect(out.status, out.stderr).toBe(1)
    expect(JSON.parse(out.stdout)).toMatchObject({ status: 'blocked', blockedOn: 'quota', quota: { state: 'stop' }, workflow: { waiting: [], held: [readRequest(requests(task.runDir)[0]).id] } })
  })

  it('attaches the stop to a real blocker without overriding it, from run and from run-stage', async () => {
    const task = run()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const [path] = requests(task.runDir)
    startWorker(path); writeFileSync(`${path}.ended`, '')
    heartbeat(task.profile, 'live', weeklyStop())
    const stage = cli(task, '', 'run-stage', task.runDir, '1')
    expect(stage.status).toBe(1)
    expect(stage.stderr).toContain('exited without completion')
    const staged = JSON.parse(stage.stdout)
    expect(staged).toMatchObject({ status: 'blocked', error: expect.stringContaining('exited without completion'), quota: { state: 'stop', window: 'seven_day' } })
    expect(staged.blockedOn).toBeUndefined()
    const out = cli(task, '', 'run', task.runDir)
    expect(out.status).toBe(1)
    const output = JSON.parse(out.stdout)
    expect(output.status).toBe('blocked')
    expect(output.blockedOn).toBeUndefined()
    expect(output.quota).toMatchObject({ state: 'stop', window: 'seven_day' })
  })

  it('keeps a sibling stage\'s blocker and exits 1 when run-stage holds another stage\'s request at a stop', async () => {
    const task = run(twoStages())
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const [first, second] = ['1', 'second'].map(stage => requests(task.runDir).find(path => readRequest(path).dispatch.controller?.stage === stage)!)
    startWorker(second); writeFileSync(`${second}.ended`, '')
    heartbeat(task.profile, 'live', weeklyStop())
    expect(cli(task, '', 'run-stage', task.runDir, 'second').stderr).toContain('exited without completion')
    const out = cli(task, '', 'run-stage', task.runDir, '1')
    expect(out.status).toBe(1)
    const output = JSON.parse(out.stdout)
    expect(output).toMatchObject({ status: 'blocked', error: expect.stringContaining('exited without completion'), quota: { state: 'stop', window: 'seven_day' }, workflow: { held: [readRequest(first).id] } })
    expect(output.blockedOn).toBeUndefined()
  }, 60_000)

  it('skips the parent compaction at a quota stop through downbeat.ts checkpoint', () => {
    const task = run()
    writeFileSync(join(task.runDir, 'resume-state.md'), '# Resume state\n\n## STANDING CONSTRAINTS\n- none\n')
    heartbeat(task.profile, SESSION, { contextTokens: 900_000, ...weeklyStop() })
    const out = cli(task, SESSION, 'checkpoint', task.runDir)
    expect(out.status, out.stderr).toBe(0)
    expect(JSON.parse(out.stdout)).toMatchObject({ mode: 'below-floor', endTurn: false, reason: expect.stringMatching(/^Quota stop: seven_day/) })
    expect(existsSync(join(sessionsDirectory(task.profile), `${SESSION}.compact.json`))).toBe(false)
  })
})

describe('the bind gate', () => {
  it('counts any trace of a start, a supervisor launched but not yet bound included, as a reconnect', () => {
    const request = join(profileDir(), 'request.json')
    expect(hasStartTrace(request)).toBe(false)
    for (const suffix of ['.started', '.supervisor', '.lease', '.supervisor.log']) {
      writeFileSync(`${request}${suffix}`, '')
      expect(hasStartTrace(request), suffix).toBe(true)
      rmSync(`${request}${suffix}`)
    }
  })

  it('never refuses a bind once a supervisor was launched for the request, before it wrote .started', async () => {
    const task = run()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = requests(task.runDir)[0]
    writeFileSync(`${path}.supervisor.log`, '')
    heartbeat(task.profile, 'live', weeklyStop())
    bound.push(path)
    const result = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle?: string; status?: string }
    expect(result.status).toBeUndefined()
    expect(typeof result.handle).toBe('string')
  }, 60_000)

  it('refuses a new start at a stop with a ready continuation and leaves nothing behind, binds once the gate allows, and never refuses a reconnect', async () => {
    const task = run()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = requests(task.runDir)[0]
    const request = readRequest(path)
    heartbeat(task.profile, 'live', { rateLimits: [window('seven_day', 96, 72 * HOUR, Date.now())] })
    bound.push(path)
    const refused = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as Record<string, unknown>
    const scope = request.dispatch.controller!
    expect(refused).toEqual({ stage: scope.stage, completed: request.id, planHash: scope.planHash, generation: scope.generation, status: 'quota', next: null, reason: expect.stringMatching(/^Quota stop: seven_day window at 96%.*No worker was started for this request; return this continuation unchanged as structured output and end\.$/) })
    expect(new Ajv().validate(continuationSchema(MAX_REPAIR_ROUNDS), refused)).toBe(true)
    for (const suffix of ['.started', '.supervisor', '.lease', '.supervisor.log']) expect(existsSync(`${path}${suffix}`), suffix).toBe(false)
    // A configuration layer the owner is mid-way through editing never stops a bind.
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), '{"guards": {')
    const first = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string }
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), '{}')
    const reconnected = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string }
    expect(reconnected.handle).toBe(first.handle)
  }, 60_000)
})
