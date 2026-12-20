// Which downbeat install draws the Downbeat Deck when several are loaded in one session. Every interactive install
// with its deck enabled keeps a claim file, <profile>/downbeat-deck/<install>.json, holding one entry per session it
// runs in; the installs claiming the current session elect the one that draws by rank. Pure: the progress mod reads
// and writes the files.
import { isObject, milliseconds } from '../../scripts/lib/checkpoint-protocol.ts'
import { isoTime } from '../checkpoint/protocol.ts'

const CLAIM_SCHEMA = 1
/** An install refreshes its claim, and runs the election again, this often. */
export const CLAIM_REFRESH_MS = 30_000
/** A claim this recent counts; the previous session id is read this long after the id changed. */
export const CLAIM_FRESH_MS = 90_000
/** Each write drops entries older than this, which bounds a claim file that nothing can delete. */
export const CLAIM_KEPT_MS = 24 * 60 * 60_000

const CLAIM_FILE_SUFFIX = '.json'
const INSTALL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export type SessionClaim = { at: number; isEnded: boolean }
export type ClaimSessions = ReadonlyMap<string, SessionClaim>

/**
 * The session the election reads, and the one before it while a /clear or resume is recent. `changedAt` is when this
 * install switched to the current session; unset for the session it started in.
 */
export type ElectionSessions = { current: string; previous?: string; changedAt?: number }

export type Election = {
  /** The install that draws; undefined when no install in the session has its deck enabled. */
  owner: string | undefined
  /** The surface gate: this install's deck is enabled and it won the election. */
  isDrawing: boolean
  /** Whether this install shows the progress part of its status line: it draws, or no install claims the session. */
  showsProgressStatus: boolean
}

const isInstallName = (name: string): boolean => INSTALL_NAME.test(name)

export function claimDirectory(profile: string): string {
  return `${profile.replace(/\/+$/, '')}/downbeat-deck`
}

/** The install's claim file, or undefined for a name that could leave the directory. */
export function claimPath(profile: string, installName: string): string | undefined {
  return isInstallName(installName) ? `${claimDirectory(profile)}/${installName}${CLAIM_FILE_SUFFIX}` : undefined
}

/** The install a file in the claim directory belongs to, or undefined for a file that is no claim. */
export function installOfClaimFile(fileName: string): string | undefined {
  if (!fileName.endsWith(CLAIM_FILE_SUFFIX)) return undefined
  const installName = fileName.slice(0, -CLAIM_FILE_SUFFIX.length)
  return isInstallName(installName) ? installName : undefined
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** A claim file's entries, read leniently; undefined when the text does not parse, as a torn write leaves it. */
export function parseClaimFile(text: string): ClaimSessions | undefined {
  const value = parseJson(text)
  if (!isObject(value)) return undefined
  const sessions = new Map<string, SessionClaim>()
  if (!isObject(value.sessions)) return sessions
  for (const [sessionId, entry] of Object.entries(value.sessions)) {
    if (!isObject(entry)) continue
    const at = milliseconds(entry.at)
    if (at !== undefined) sessions.set(sessionId, { at, isEnded: entry.ended === true })
  }
  return sessions
}

function prunedSessions(sessions: ClaimSessions, now: number): Map<string, SessionClaim> {
  return new Map([...sessions].filter(([, claim]) => now - claim.at <= CLAIM_KEPT_MS))
}

/** The claim file's next text: the session's entry set, every other session's entry kept unless older than a day. */
export function claimFileText(existingText: string | undefined, sessionId: string, claim: SessionClaim, now: number): string {
  const sessions = prunedSessions(parseClaimFile(existingText ?? '') ?? new Map(), now)
  sessions.set(sessionId, claim)
  const entries = [...sessions].map(([id, entry]) => [id, { at: isoTime(entry.at), ...(entry.isEnded ? { ended: true } : {}) }])
  return JSON.stringify({ schema: CLAIM_SCHEMA, sessions: Object.fromEntries(entries) })
}

export function isFreshClaim(at: number, now: number): boolean {
  return Math.abs(now - at) < CLAIM_FRESH_MS
}

/**
 * The sessions after the election read `sessionId` at `now`: a new id keeps the old one as previous, from `switchedAt`
 * when the session's end announced the switch, and from now when nothing did.
 */
export function nextElectionSessions(sessions: ElectionSessions | undefined, sessionId: string, now: number, switchedAt?: number): ElectionSessions {
  if (!sessions) return { current: sessionId }
  if (sessions.current === sessionId) return sessions
  return { current: sessionId, previous: sessions.current, changedAt: switchedAt ?? now }
}

function readSessionIds({ current, previous, changedAt }: ElectionSessions, now: number): string[] {
  const isPreviousRead = previous !== undefined && changedAt !== undefined && now - changedAt < CLAIM_FRESH_MS
  return isPreviousRead ? [current, previous] : [current]
}

/**
 * When another install was last seen claiming the session, after one read of its claim file: an unreadable or torn
 * file keeps what was seen before, an entry for the current session ended at or after both the last sighting and this
 * install's switch to that session forgets it (an end mark written before the switch, as a resume onto a session that
 * ended earlier finds, does not), and a lost update that shows an older entry never moves the time back.
 */
export function lastSeenAfterRead(seenBefore: number | undefined, claims: ClaimSessions | undefined, sessions: ElectionSessions, now: number): number | undefined {
  if (!claims) return seenBefore
  const seenTimes = readSessionIds(sessions, now)
    .map(sessionId => claims.get(sessionId))
    .filter((claim): claim is SessionClaim => claim !== undefined && !claim.isEnded && claim.at - now < CLAIM_FRESH_MS)
    .map(claim => claim.at)
  if (seenBefore !== undefined) seenTimes.push(seenBefore)
  if (seenTimes.length === 0) return undefined
  const lastSeen = Math.max(...seenTimes)
  const currentClaim = claims.get(sessions.current)
  const endNewsSince = Math.max(lastSeen, sessions.changedAt ?? lastSeen)
  const isEndedSinceSeenOnSession = currentClaim?.isEnded === true && currentClaim.at >= endNewsSince
  return isEndedSinceSeenOnSession ? undefined : lastSeen
}

/** A development install outranks a release one; installs of one kind rank by name. */
function outranks(name: string, other: string): boolean {
  const kind = (installName: string) => installName.endsWith('-dev') ? 0 : 1
  if (kind(name) !== kind(other)) return kind(name) < kind(other)
  return name < other
}

/** The election over the other installs with a fresh claim, and this install when its deck is enabled. */
export function electionOf(freshInstalls: readonly string[], self: string, isDeckEnabled: boolean): Election {
  const candidates = isDeckEnabled ? [...freshInstalls, self] : [...freshInstalls]
  const owner = candidates.reduce<string | undefined>((best, name) => best === undefined || outranks(name, best) ? name : best, undefined)
  const isDrawing = isDeckEnabled && owner === self
  return { owner, isDrawing, showsProgressStatus: isDrawing || owner === undefined }
}
