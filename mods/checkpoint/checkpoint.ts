// The checkpoint mod: serves the compaction requests `downbeat.ts checkpoint` writes for the /orchestrate parent at a
// settled boundary (compacts when the context is at or above the request's floor, then submits its resume prompt),
// and adds the bound run's state instructions to a manual or automatic compaction of the main conversation. A
// heartbeat per session and install tells that install's checkpoint that a mod is there to serve it; without one the
// parent continues in the same turn. The heartbeat also carries the account's rate-limit windows, which the quota
// guard in scripts/quota.ts reads. Uses only events and nouns that reach a user-tier mod: no classic.*, prompt.* or settings hooks.
import type { EngineInterface, On, SessionRateLimit, SessionUsage, Timer } from 'claude-code'
import {
  boundRunDir, enrichInstructions, heartbeat, HEARTBEAT_REFRESH_MS, isoTime, isServable, isUnmergedRun, parseRequest, profileFrom, sessionFile,
  shouldCompact, withOutcome, type CompactRequest, type Outcome, type SessionFileKind,
} from './protocol.ts'
import { statusLine } from '../status-line.ts'

/** Compaction rejects while a turn runs, so a request is served just after the turn that wrote it ends. */
const SERVE_DELAY_MS = 750
const TURN_STARTS_KEPT = 20
// The status line is led by the plugin's name.
const RESUME_FAILED = 'checkpoint resume failed; type continue'

let isInteractive = false
let heartbeatTimer: Timer | undefined
/** The windows the last heartbeat carried; the ending session's heartbeat keeps them, as they hold until they reset. */
let rateLimits: SessionRateLimit[] | undefined
/**
 * Every heartbeat write waits for the one before it. $.fs.write truncates and writes in place, so two overlapping
 * writes of one file can leave the tail of the longer behind the shorter, and a file that never parses again.
 */
let heartbeatWrites: Promise<void> = Promise.resolve()
/** When this module was loaded: a reload mid-turn misses that turn's start, which then counts from here. */
let loadedAt: number | undefined
const turnStarts = new Map<string, number>()

async function profileDir($: EngineInterface): Promise<string | undefined> {
  return profileFrom(await $.env.get('CLAUDE_CONFIG_DIR'), await $.env.get('HOME'))
}

// The heartbeat is keyed by this install's name, so a second install in the session keeps its own.
async function sessionPath($: EngineInterface, kind: SessionFileKind, sessionId?: string): Promise<string | undefined> {
  const profile = await profileDir($)
  return profile ? sessionFile(profile, sessionId ?? await $.session.id(), kind, $.plugin.name) : undefined
}

/** This mod's part of the plugin's one status line (../status-line.ts), pinned when the line changes. */
function showStatus($: EngineInterface, text: string | undefined): void {
  const changed = statusLine('checkpoint', text)
  if (changed) $.ui.status(changed.text)
}

function queueHeartbeat(write: () => Promise<void>): Promise<void> {
  const queued = heartbeatWrites.then(write)
  heartbeatWrites = queued.catch(() => undefined)
  return queued
}

// The session id is read again on every write: a /clear goes on under a new one. A measurement passes its own figures;
// otherwise the figures are read when the write's turn comes, so the last write carries the newest.
function writeHeartbeat($: EngineInterface, usage?: Pick<SessionUsage, 'context' | 'rateLimits'>): Promise<void> {
  return queueHeartbeat(async () => {
    const path = await sessionPath($, 'mod')
    if (!path) return
    const { context, rateLimits: windows } = usage ?? await $.session.usage()
    rateLimits = windows
    await $.fs.write(path, heartbeat({ plugin: $.plugin.name, interactive: isInteractive, at: await $.clock.now(), contextTokens: context.tokens, rateLimits: windows }))
  })
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 300)

async function recordOutcome($: EngineInterface, path: string, outcome: Outcome): Promise<void> {
  const text = withOutcome(await $.fs.read(path), outcome)
  if (text) await $.fs.write(path, text)
}

async function compactFor($: EngineInterface, path: string, request: CompactRequest, outcome: Outcome): Promise<void> {
  // Taken before anything else, so the request is served once; a failed write still lets this serve go on.
  outcome.takenAt = isoTime(await $.clock.now())
  await recordOutcome($, path, outcome).catch(() => undefined)
  // An unreadable context counts as unmeasured, which compacts.
  const tokens = await $.session.usage().then(usage => usage.context.tokens, () => undefined)
  if (tokens !== undefined) outcome.contextTokens = tokens
  if (!shouldCompact(tokens, request.minParentTokens)) Object.assign(outcome, { compacted: false, skip: `context ${tokens} tokens is below minParentTokens ${request.minParentTokens}` })
  else {
    try {
      const result = await $.session.compact({ instructions: request.instructions })
      if (result.skip !== undefined) Object.assign(outcome, { compacted: false, skip: result.skip })
      else Object.assign(outcome, { compacted: true, tokensBefore: result.tokensBefore, tokensAfter: result.tokensAfter })
    } catch (error) {
      Object.assign(outcome, { compacted: false, error: errorText(error) })
    }
  }
  await recordOutcome($, path, outcome).catch(() => undefined)
}

async function serve($: EngineInterface, path: string, requestedAt: number): Promise<void> {
  const request = parseRequest(await $.fs.read(path))
  if (!request || request.requestedAt !== requestedAt || request.isTaken || request.isConsumed) return
  const outcome: Outcome = {}
  // The parent ended its turn for this request, so once it is taken the resume prompt is always tried.
  try {
    await compactFor($, path, request, outcome)
  } finally {
    try {
      const submitted = await $.prompt.submit({ text: request.resumePrompt })
      if (submitted.drop !== undefined) outcome.submitError = `dropped: ${submitted.drop}`
      else outcome.submittedAt = isoTime(await $.clock.now())
    } catch (error) {
      outcome.submitError = errorText(error)
    }
    if (outcome.submitError !== undefined) showStatus($, RESUME_FAILED)
    await recordOutcome($, path, outcome)
  }
}

async function scheduleServe($: EngineInterface, turnId: string): Promise<void> {
  const path = await sessionPath($, 'compact')
  if (!path) return
  const request = parseRequest(await $.fs.read(path))
  if (!request || !isServable(request, $.plugin.name, turnStarts.get(turnId) ?? loadedAt, await $.clock.now())) return
  $.clock.after(SERVE_DELAY_MS, () => { void serve($, path, request.requestedAt).catch(() => undefined) })
}

/** The run this session is bound to, while its journal says it is not merged. */
async function boundRun($: EngineInterface): Promise<string | undefined> {
  const path = await sessionPath($, 'run')
  if (!path) return undefined
  const runDir = boundRunDir(await $.fs.read(path))
  return runDir && isUnmergedRun(await $.fs.read(`${runDir}/run.json`)) ? runDir : undefined
}

export function registerCheckpoint(on: On): void {
  on('session.start', async ($, e, next) => {
    isInteractive = e.isInteractive
    heartbeatTimer?.cancel()
    heartbeatTimer = undefined
    try {
      loadedAt = await $.clock.now()
      // Without a profile directory the mod stays inert, and the checkpoint falls back.
      if (await profileDir($)) {
        // The timer starts first, so a first write that fails is retried on its next tick.
        if (isInteractive) heartbeatTimer = $.clock.every(HEARTBEAT_REFRESH_MS, () => { void writeHeartbeat($).catch(() => undefined) })
        await writeHeartbeat($).catch(() => undefined)
      }
    } catch { /* no heartbeat: the checkpoint falls back */ }
    return next(e)
  })

  // The ending session's heartbeat says so at once. A /clear or an in-process resume goes on under another session
  // id, which the timer reads on every tick, so it keeps running for that session.
  on('session.end', async ($, e, next) => {
    if (e.reason !== 'clear' && e.reason !== 'resume') {
      heartbeatTimer?.cancel()
      heartbeatTimer = undefined
    }
    await queueHeartbeat(async () => {
      const path = await sessionPath($, 'mod', e.sessionId)
      if (path) await $.fs.write(path, heartbeat({ plugin: $.plugin.name, interactive: isInteractive, at: await $.clock.now(), ended: true, rateLimits }))
    }).catch(() => { /* an unrefreshed heartbeat goes stale on its own */ })
    return next(e)
  })

  // A rate-limit window moved a whole point, appeared or left: published now rather than on the next refresh, so the
  // quota guard reads it. Claude Code 2.1.289 raises this for Workflow workers' responses too, with the parent idle,
  // and in a headless session, which has no refresh timer.
  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    if (e.changed.includes('rateLimits')) await writeHeartbeat($, e).catch(() => undefined)
    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    turnStarts.set(e.turnId, await $.clock.now())
    for (const turnId of turnStarts.keys()) {
      if (turnStarts.size <= TURN_STARTS_KEPT) break
      turnStarts.delete(turnId)
    }
    // A failed-resume notice stands until the next turn starts; the progress line then shows again.
    showStatus($, undefined)
    return next(e)
  })

  // The progress mod hooks every turn.complete; this one is matched, as a module hooks an event once unmatched.
  on('turn.complete', { reason: 'answer', isAborted: false }, async ($, e, next) => {
    const result = await next(e)
    if (isInteractive && e.agentId === undefined) await scheduleServe($, e.turnId).catch(() => undefined)
    return result
  })

  // A compaction computed ahead of time stands in for the automatic one that follows, so it gets the same instructions.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || (e.trigger !== 'manual' && e.trigger !== 'auto' && e.trigger !== 'precompute')) return next(e)
    const runDir = await boundRun($).catch(() => undefined)
    return next(runDir ? { ...e, instructions: enrichInstructions(e.instructions, runDir) } : e)
  })
}
