// The checkpoint mod's side of the session-file protocol in scripts/lib/checkpoint-protocol.ts. Pure functions
// only: the hooks module does the reading and writing through $.
import { CHECKPOINT_PROTOCOL, isObject, milliseconds, rateWindows, runStateInstructions, SESSION_ID, sessionFileName, type SessionFileKind } from '../../scripts/lib/checkpoint-protocol.ts'

export { HEARTBEAT_REFRESH_MS } from '../../scripts/lib/checkpoint-protocol.ts'
export type { SessionFileKind }
const REQUEST_MAX_AGE_MS = 30 * 60_000

export interface CompactRequest {
  /** The downbeat install whose checkpoint wrote it; absent when that install names none. */
  plugin?: string
  runDir: string
  requestedAt: number
  minParentTokens: number
  instructions: string
  resumePrompt: string
  isConsumed: boolean
  isTaken: boolean
}

export interface Outcome {
  takenAt?: string
  contextTokens?: number
  compacted?: boolean
  tokensBefore?: number
  tokensAfter?: number
  skip?: string
  error?: string
  submittedAt?: string
  submitError?: string
}

/** `rateLimits` as the engine reports them; written as `[]` when it has no reading, and left out when not given. */
export interface HeartbeatFields { plugin: string; interactive: boolean; at: number; contextTokens?: number; rateLimits?: readonly unknown[]; ended?: boolean }

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

export const isoTime = (ms: number): string => new Date(ms).toISOString()

/** The Claude Code profile directory: CLAUDE_CONFIG_DIR when set, else ~/.claude. */
export function profileFrom(configDir: string | undefined, home: string | undefined): string | undefined {
  return configDir || (home ? `${home}/.claude` : undefined)
}

export function sessionsDir(profile: string): string {
  return `${profile.replace(/\/+$/, '')}/downbeat/sessions`
}

/** The session's file of that kind, or undefined for an id that could escape the directory; `plugin` keys a heartbeat. */
export function sessionFile(profile: string, sessionId: string, kind: SessionFileKind, plugin?: string): string | undefined {
  return SESSION_ID.test(sessionId) ? `${sessionsDir(profile)}/${sessionFileName(sessionId, kind, plugin)}` : undefined
}

export function heartbeat(fields: HeartbeatFields): string {
  const tokens = fields.contextTokens
  return JSON.stringify({
    protocol: CHECKPOINT_PROTOCOL, plugin: fields.plugin, interactive: fields.interactive, at: isoTime(fields.at),
    ...(typeof tokens === 'number' && Number.isFinite(tokens) ? { contextTokens: tokens } : {}),
    ...(fields.rateLimits !== undefined ? { rateLimits: rateWindows(fields.rateLimits) } : {}),
    ...(fields.ended ? { ended: true } : {}),
  })
}

export function parseRequest(text: string): CompactRequest | undefined {
  const value = parseObject(text)
  if (!value || value.protocol !== CHECKPOINT_PROTOCOL) return undefined
  const { runDir, instructions, resumePrompt, minParentTokens } = value
  const requestedAt = milliseconds(value.requestedAt)
  if (typeof runDir !== 'string' || typeof instructions !== 'string' || typeof resumePrompt !== 'string' || !resumePrompt.trim() || requestedAt === undefined) return undefined
  const outcome = isObject(value.outcome) ? value.outcome : {}
  return {
    ...(typeof value.plugin === 'string' ? { plugin: value.plugin } : {}),
    runDir, requestedAt, instructions, resumePrompt,
    minParentTokens: typeof minParentTokens === 'number' && Number.isFinite(minParentTokens) ? minParentTokens : 0,
    isConsumed: value.consumedAt !== undefined,
    isTaken: outcome.takenAt !== undefined,
  }
}

// A request belongs to the turn that wrote it: serving one from an earlier turn would compact and resume a parent
// that has moved on since.
// Two downbeat installs in one session each load this mod; a request is served by the install that wrote it.
export function isServable(request: CompactRequest, plugin: string, turnStartedAt: number | undefined, now: number): boolean {
  if (turnStartedAt === undefined || request.isConsumed || request.isTaken) return false
  if (request.plugin !== undefined && request.plugin !== plugin) return false
  return request.requestedAt >= turnStartedAt && now - request.requestedAt < REQUEST_MAX_AGE_MS
}

/** An unmeasured context compacts, as a measured one at or above the floor does. */
export function shouldCompact(tokens: number | undefined, floor: number): boolean {
  return tokens === undefined || tokens >= floor
}

/** The request text with `outcome` merged in; every other field, `consumedAt` included, kept as it stands. */
export function withOutcome(text: string, outcome: Outcome): string | undefined {
  const value = parseObject(text)
  if (!value) return undefined
  return JSON.stringify({ ...value, outcome: { ...(isObject(value.outcome) ? value.outcome : {}), ...outcome } }, null, 2)
}

/** The run directory a session binding names, when it names an absolute one. */
export function boundRunDir(text: string): string | undefined {
  const runDir = parseObject(text)?.runDir
  return typeof runDir === 'string' && runDir.startsWith('/') ? runDir.replace(/\/+$/, '') : undefined
}

// Lenient on purpose: any version-2 journal that is neither merged nor abandoned still belongs to an orchestrator,
// whatever release wrote it.
export function isUnmergedRun(journalText: string): boolean {
  const run = parseObject(journalText)
  return run !== undefined && run.version === 2 && run.status !== 'merged' && run.status !== 'abandoned'
}

/** What the person typed after /compact, if anything, followed by the run-state instructions, added once. */
export function enrichInstructions(existing: string | undefined, runDir: string): string {
  const added = runStateInstructions(runDir)
  const typed = existing?.trim() ?? ''
  if (!typed) return added
  return typed.includes(added) ? typed : `${typed}\n\n${added}`
}
