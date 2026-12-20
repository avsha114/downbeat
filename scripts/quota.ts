// The account rate-limit guard. The checkpoint mod's heartbeats carry the account's rate-limit windows, and every
// place that starts paid work asks one decision first: the controller's batch (nativeTransport.batch), a stage's
// continuation, a worker's bind and the parent checkpoint's compaction. The guard never stops a worker that is
// already running, and it fails open: without a reading, or with an input it cannot read, dispatch is not gated.
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { writeAtomicFile } from './atomic-file.js'
import { readSessionHeartbeats, sessionsDirectory, type SessionHeartbeat } from './checkpoint.js'
import { acquireRunLock, parseJournal } from './journal.js'
import { isObject, milliseconds, SESSION_ID, type RateWindow } from './lib/checkpoint-protocol.js'
import type { Continuation } from './pipeline.js'
import { renderReport } from './report.js'
import { resolvedConfig } from './runtime-config.js'
import type { Dispatch } from './transport.js'

export type { RateWindow }
/** A window reading and where it came from: a heartbeat file and its time, or an SDK worker's stream. */
export interface RateReading extends RateWindow { source?: string }
/** `noWait` says why Claude Code will not wait out a limit when `nativeWait` is false. */
export interface QuotaPolicy { enabled: boolean; warnAt: number; stopAt: number; nativeWait: boolean; noWait?: string }
/** `window` is the window that decided a warning or a stop; `reason` is the sentence the parent relays. */
export type QuotaDecision =
  | { state: 'off' | 'unknown' | 'ok'; reason: string }
  | { state: 'warn'; reason: string; window: RateReading; stopAt: number }
  | QuotaStop
export interface QuotaStop { state: 'stop'; reason: string; window: RateReading; stopAt: number }
export interface QuotaContext {
  pluginRoot: string
  profileDir: string
  /** The repository whose project layer applies; without it, the run journal in `runDir` names it. */
  repository?: string
  runDir?: string
  /** The session that runs the run's Workflows; without it, the last session that dispatched for `runDir`. */
  sessionId?: string
  now?: number
  /** Readings from another source, such as an SDK child's stream, weighed with the heartbeats'. */
  readings?: RateWindow[]
}

export const DEFAULT_QUOTA_POLICY: QuotaPolicy = { enabled: true, warnAt: 85, stopAt: 95, nativeWait: true }
// Claude Code 2.1.289 pauses a Workflow whose agent hits a usage limit and re-runs the agent after the reset when the
// autoContinueAtUsageLimit setting is on and the reset is at most this far away (at most twice per run). A limit that
// resets later fails the agent "too far out to wait for", so only that case is the guard's to stop. The pause also
// needs an interactive session that is not in the background, and it waits only on a subscription window's
// rejection: a gateway's spend_limit, or any kind it does not know, is never waited out.
export const NATIVE_WAIT_MS = 24 * 60 * 60 * 1000
const WAITED_KINDS = /^(?:five_hour|seven_day(?:_[a-z0-9_]+)?)$/
const HEADLESS = 'the session running the Workflow is not interactive'

export function quotaPolicy(config: Record<string, unknown>): QuotaPolicy {
  const block = isObject(config.guards) && isObject(config.guards.quota) ? config.guards.quota : {}
  const flag = (key: 'enabled' | 'nativeWait'): boolean => {
    const value = block[key]
    return typeof value === 'boolean' ? value : DEFAULT_QUOTA_POLICY[key]
  }
  const percent = (key: 'warnAt' | 'stopAt'): number => {
    const value = block[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_QUOTA_POLICY[key]
  }
  return { enabled: flag('enabled'), warnAt: percent('warnAt'), stopAt: percent('stopAt'), nativeWait: flag('nativeWait') }
}

const resetTime = (window: RateWindow): number => milliseconds(window.resetsAt) ?? Infinity
const percent = (value: number): string => `${Number(value.toFixed(1))}%`

/**
 * The current instance of each window kind, read at its highest use. An account has one window of a kind at a time,
 * so an instance that resets before another reading of its kind has been superseded (an early reset, a plan change,
 * another login), and an instance that has reset by `now` is over. Use only rises within one instance, so its highest
 * reading is its newest, whichever session or source reported it.
 */
export function currentWindows(readings: readonly RateReading[], now: number): RateReading[] {
  const current = new Map<string, RateReading>()
  for (const reading of readings) {
    const resets = resetTime(reading)
    if (resets <= now) continue
    const known = current.get(reading.kind)
    if (!known || resets > resetTime(known) || (resets === resetTime(known) && reading.percentUsed > known.percentUsed)) current.set(reading.kind, reading)
  }
  return [...current.values()]
}

const readFrom = (window: RateReading): string => window.source ? ` Read from ${window.source}.` : ''

export function decideQuota(readings: readonly RateReading[], policy: QuotaPolicy, now: number): QuotaDecision {
  if (!policy.enabled) return { state: 'off', reason: 'guards.quota.enabled is false' }
  if (!readings.length) return { state: 'unknown', reason: 'no rate-limit reading' }
  const windows = currentWindows(readings, now)
  if (!windows.length) return { state: 'ok', reason: 'every rate-limit window read has reset since' }
  const over = windows.filter(window => window.percentUsed >= policy.stopAt)
  if (over.length) {
    // Every window over stopAt must reset before work can go on, so the one that resets last binds the stop.
    const binding = over.reduce((last, window) => resetTime(window) > resetTime(last) || (resetTime(window) === resetTime(last) && window.percentUsed > last.percentUsed) ? window : last)
    const isFar = resetTime(binding) - now > NATIVE_WAIT_MS
    const unwaited = over.find(window => !WAITED_KINDS.test(window.kind))
    const facts = `${binding.kind} window at ${percent(binding.percentUsed)} (guards.quota.stopAt ${policy.stopAt})`
    if (isFar || !policy.nativeWait || unwaited) {
      const noWait = unwaited ? `it does not wait out a ${unwaited.kind} limit` : policy.noWait ?? 'guards.quota.nativeWait is false'
      const when = binding.resetsAt === undefined ? 'resets at an unknown time' : isFar ? `resets ${binding.resetsAt}, more than 24 h away` : `resets ${binding.resetsAt}, and Claude Code will not wait for it: ${noWait}`
      return { state: 'stop', reason: `Quota stop: ${facts}, ${when}. No new worker starts before then; resume the run with /orchestrate --resume after it resets.${readFrom(binding)}`, window: binding, stopAt: policy.stopAt }
    }
    return { state: 'warn', reason: `Quota warning: ${facts}, resets ${binding.resetsAt} within 24 h; with autoContinueAtUsageLimit on, Claude Code pauses an interactive session's worker that reaches the limit and re-runs it after the reset.`, window: binding, stopAt: policy.stopAt }
  }
  const top = windows.reduce((high, window) => window.percentUsed > high.percentUsed ? window : high)
  if (top.percentUsed >= policy.warnAt) return { state: 'warn', reason: `Quota warning: ${top.kind} window at ${percent(top.percentUsed)} (guards.quota.warnAt ${policy.warnAt}); new workers stop at ${policy.stopAt}% when that window resets more than 24 h away.`, window: top, stopAt: policy.stopAt }
  return { state: 'ok', reason: windows.map(window => `${window.kind} ${percent(window.percentUsed)}`).join(', ') }
}

/**
 * The windows the profile's heartbeats report, each with its heartbeat as the source. Rate limits are per account and
 * a profile is one account, so every session's heartbeat counts, ended and old ones too: a reset time bounds how long
 * a reading holds, and decideQuota drops the windows that have reset. A window without a reset time (a gateway's
 * spend limit) is left out: nothing bounds how old an idle session's reading of it is, and its use falls when the cap
 * is raised, so no session's reading can be preferred to another's.
 */
export function quotaReadings(profileDir: string, now: number, options: { pause?: () => void } = {}): { readings: RateReading[]; reason?: string } {
  const { heartbeats, unreadable } = readSessionHeartbeats(profileDir, now, options)
  return heartbeatReadings(profileDir, heartbeats, unreadable)
}

function heartbeatReadings(profileDir: string, heartbeats: readonly SessionHeartbeat[], unreadable: readonly string[]): { readings: RateReading[]; reason?: string } {
  const unread = unreadable.length ? `${unreadable.length} heartbeat${unreadable.length === 1 ? '' : 's'} in ${sessionsDirectory(profileDir)} could not be read` : ''
  if (!heartbeats.length) return { readings: [], reason: unread || `no checkpoint mod heartbeat in ${sessionsDirectory(profileDir)}` }
  const readings = heartbeats.flatMap(heartbeat => (heartbeat.rateLimits ?? []).filter(window => window.resetsAt !== undefined).map(window => ({ ...window, source: `heartbeat ${basename(heartbeat.file)}${heartbeat.at ? ` written ${heartbeat.at}` : ''}` })))
  if (readings.length) return { readings }
  const and = unread ? `; ${unread}` : ''
  if (heartbeats.every(heartbeat => heartbeat.rateLimits === undefined)) return { readings, reason: `no heartbeat carries rate-limit windows: the checkpoint mod wrote each before its first usage reading${and}` }
  if (heartbeats.some(heartbeat => heartbeat.rateLimits?.length)) return { readings, reason: `no heartbeat window has a reset time, and a window without one is not weighed${and}` }
  return { readings, reason: `no heartbeat carries a rate-limit reading (a headless session before its first measurement, an API-key account, or no response yet)${and}` }
}

function journalRepository(runDir: string | undefined): string {
  if (!runDir) throw new Error('no repository or run directory names the configuration layers')
  return parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8')).repository
}

// bindSession keeps the session that last ran a dispatching command last.
function lastParentSession(runDir: string | undefined): string | undefined {
  if (!runDir) return undefined
  try {
    const sessions: unknown = JSON.parse(readFileSync(join(runDir, 'parent-sessions.json'), 'utf8'))
    return Array.isArray(sessions) ? sessions.filter((session): session is string => typeof session === 'string' && SESSION_ID.test(session)).at(-1) : undefined
  } catch { return undefined }
}

/** Whether the session's own heartbeats say it is interactive; undefined when it has none. */
function isInteractiveSession(heartbeats: readonly SessionHeartbeat[], sessionId: string): boolean | undefined {
  const own = heartbeats.filter(heartbeat => basename(heartbeat.file).startsWith(`${sessionId}.`))
  return own.length ? own.some(heartbeat => heartbeat.interactive) : undefined
}

/**
 * The decision for one place that starts paid work. Never throws: an input it cannot read makes it unknown. Claude
 * Code waits out a limit only for a Workflow of an interactive session, so when the session that runs the run's
 * Workflows says in its heartbeat that it is headless, nativeWait is off; a session without a heartbeat keeps the
 * configured value. A background session is not told apart in the heartbeat.
 */
export function quotaGate(context: QuotaContext): QuotaDecision {
  try {
    const now = context.now ?? Date.now()
    const repository = context.repository ?? journalRepository(context.runDir)
    let policy = quotaPolicy(resolvedConfig(repository, join(context.pluginRoot, 'scripts'), context.profileDir))
    if (!policy.enabled) return decideQuota([], policy, now)
    const { heartbeats, unreadable } = readSessionHeartbeats(context.profileDir, now)
    const session = context.sessionId && SESSION_ID.test(context.sessionId) ? context.sessionId : lastParentSession(context.runDir)
    if (policy.nativeWait && session && isInteractiveSession(heartbeats, session) === false) policy = { ...policy, nativeWait: false, noWait: HEADLESS }
    const { readings, reason } = heartbeatReadings(context.profileDir, heartbeats, unreadable)
    const all: RateReading[] = [...readings, ...(context.readings ?? []).map(window => ({ ...window, source: 'an SDK worker\'s stream' }))]
    return all.length ? decideQuota(all, policy, now) : { state: 'unknown', reason: reason ?? 'no rate-limit reading' }
  } catch (error) {
    return { state: 'unknown', reason: `the quota guard could not read its inputs: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * The quota decision for a worker the Agent SDK starts. Claude Code waits out a usage limit only in an interactive
 * session: the Workflow pause and the autoContinueAtUsageLimit wait both require one, and an SDK child is headless,
 * so it fails at the limit. A window at or over stopAt therefore stops SDK work whenever it resets.
 */
export function sdkQuotaGate(context: QuotaContext): QuotaDecision {
  const decision = quotaGate(context)
  // decideQuota warns on a window at or over stopAt only to leave it to that wait.
  if (decision.state !== 'warn' || decision.window.percentUsed < decision.stopAt) return decision
  return decideQuota([decision.window], { enabled: true, warnAt: decision.stopAt, stopAt: decision.stopAt, nativeWait: false, noWait: 'an SDK worker runs headless, and Claude Code waits for a reset only in an interactive session' }, context.now ?? Date.now())
}

/** The `quota` object of a controller output. */
export function quotaReport(decision: QuotaDecision): Record<string, unknown> {
  if (decision.state !== 'warn' && decision.state !== 'stop') return { state: decision.state, sentence: decision.reason }
  const { window } = decision
  return { state: decision.state, window: window.kind, percentUsed: window.percentUsed, stopAt: decision.stopAt, ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}), ...(window.source ? { source: window.source } : {}), sentence: decision.reason }
}

const workers = (count: number): string => `${count} claimed worker${count === 1 ? '' : 's'}`

/**
 * What the decision adds to a controller pass's output. A stop that held requests back reports the pass blocked on
 * quota; a stop beside a real blocker, or with nothing to hold, rides along as `quota`. `limitStopped` are the claimed
 * requests whose workers an account limit stopped without their stop hook; the rest of `waiting` have no completion.
 */
export function quotaOverlay(decision: QuotaDecision, held: readonly string[], waiting: readonly string[] = [], limitStopped: readonly string[] = []): Record<string, unknown> {
  if (decision.state === 'warn') return { quotaWarning: decision.reason }
  if (decision.state !== 'stop') return {}
  if (!held.length) return { quota: quotaReport(decision) }
  const pending = waiting.filter(id => !limitStopped.includes(id)).length
  const open = pending ? ` ${workers(pending)} ${pending === 1 ? 'has' : 'have'} no completion yet (workflow.waiting): wait for ${pending === 1 ? 'it' : 'them'}, or recover ${pending === 1 ? 'it if it' : 'any that'} stopped without one (runtime/recovery.md).` : ''
  const stopped = limitStopped.length ? ` ${workers(limitStopped.length)} ${limitStopped.length === 1 ? 'was' : 'were'} stopped by an account limit without the stop hook running (workflow.limitStopped): run downbeat.ts worker-stop <request> <terminal Workflow record> for each, then reconcile after resetsAt.` : ''
  return { status: 'blocked', blockedOn: 'quota', quota: quotaReport(decision), error: `${decision.reason}${open}${stopped}` }
}

/** The decision a transport's own gate acted on, when it exposes one as `quota()`. */
export function quotaOf(transport: object): QuotaDecision | undefined {
  const quota = (transport as { quota?: unknown }).quota
  return typeof quota === 'function' ? quota.call(transport) as QuotaDecision : undefined
}

/** The continuation a refused worker returns unchanged, so its Workflow starts nothing more. */
export function quotaContinuation(requestId: string, scope: NonNullable<Dispatch['controller']>, decision: QuotaStop): Continuation {
  return { stage: scope.stage, completed: requestId, planHash: scope.planHash, generation: scope.generation, status: 'quota', next: null, reason: `${decision.reason} No worker was started for this request; return this continuation unchanged as structured output and end.` }
}

interface QuotaStopEvent { kind: 'quota-stop'; window: string; resetsAt?: string; reason: string; at: string }

/**
 * Records the stop in the journal, once per window instance in a row, so `status`, report.md and the progress pane
 * show why a running run starts nothing. Returns whether it appended an event.
 */
export function recordQuotaStop(runDir: string, decision: QuotaDecision, now = Date.now(), lockWaitMs = 5000): boolean {
  if (decision.state !== 'stop') return false
  const release = acquireRunLock(runDir, lockWaitMs)
  try {
    const path = join(runDir, 'run.json')
    const run = parseJournal(readFileSync(path, 'utf8'))
    // Every controller pass at a stop follows a parent checkpoint, which records its own event; those are not a change.
    const last = [...run.events ?? []].reverse().find(event => event.kind !== 'checkpoint') as Partial<QuotaStopEvent> | undefined
    if (last?.kind === 'quota-stop' && last.window === decision.window.kind && milliseconds(last.resetsAt) === milliseconds(decision.window.resetsAt)) return false
    const event: QuotaStopEvent = { kind: 'quota-stop', window: decision.window.kind, ...(decision.window.resetsAt ? { resetsAt: decision.window.resetsAt } : {}), reason: decision.reason.replace(/^Quota stop: /, ''), at: new Date(now).toISOString() }
    run.events = [...(run.events ?? []), event]
    writeAtomicFile(path, JSON.stringify(run, null, 2))
    writeAtomicFile(join(runDir, 'report.md'), renderReport(run))
    return true
  } finally { release() }
}
