import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { writeAtomicFile } from './atomic-file.js'
import { recordCheckpoint, status, type CheckpointMode, type Run } from './runner.js'
import { resolvedConfig } from './runtime-config.js'
import type { QuotaDecision } from './quota.js'
import { CHECKPOINT_PROTOCOL, HEARTBEAT_MAX_AGE_MS, installVersions, isObject, milliseconds, rateWindows, recordVersions, rulesVersions, runStateInstructions, SESSION_ID, sessionFileName, versionNotice, versionsLabel, type RateWindow, type RecordVersions, type SessionFileKind } from './lib/checkpoint-protocol.js'

// The session files under <profile>/downbeat/sessions are described in lib/checkpoint-protocol.ts.
const SESSION_FILE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const SESSION_FILE = /\.(?:run|mod|compact)\.json$/
const CONSTRAINTS_HEADING = /^## STANDING CONSTRAINTS\s*$/m
const RECORDS_HEADING = '## Checkpoint records'
// A mod write may not be atomic: a heartbeat that fails to parse this soon after its last write is read once more.
const REWRITE_WINDOW_MS = 5_000
const REWRITE_PAUSE_MS = 50

/** `rateLimits` is absent from a heartbeat the mod wrote before it read usage. */
export interface Heartbeat { interactive: boolean; contextTokens?: number; rateLimits?: RateWindow[] }
/** A heartbeat in the profile's session directory: `live` while it is fresh and its session has not ended; `at` as written. */
export interface SessionHeartbeat extends Heartbeat { file: string; live: boolean; at?: string }
/** `quota` is the quota guard's decision for this boundary, read only when a compaction would be requested. */
export interface CheckpointOptions { pluginRoot: string; profileDir: string; sessionId?: string; resumed?: boolean; now?: number; quota?: () => QuotaDecision }
export interface CheckpointResult { mode: CheckpointMode; endTurn: boolean; reason: string; resumeState: string; versionNotice?: string }
interface Decision { mode: CheckpointMode; reason: string; request?: Record<string, unknown>; consumed?: Record<string, unknown> }

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}

function readText(path: string): string {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function readSettledJson(path: string, retryPause: () => void): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { /* read once more below if it was being written */ }
  try { if (Date.now() - statSync(path).mtimeMs > REWRITE_WINDOW_MS) return undefined } catch { return undefined }
  retryPause()
  return readJson(path)
}

// Records are single lines, so text a mod recorded cannot break the resume-state layout.
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}

export function sessionsDirectory(profileDir: string): string {
  return join(profileDir, 'downbeat', 'sessions')
}

function sessionFile(profileDir: string, sessionId: string, kind: SessionFileKind, plugin?: string): string {
  return join(sessionsDirectory(profileDir), sessionFileName(sessionId, kind, plugin))
}

function pruneSessionFiles(directory: string, now: number): void {
  for (const name of readdirSync(directory).filter(name => SESSION_FILE.test(name))) {
    try { if (statSync(join(directory, name)).mtimeMs < now - SESSION_FILE_RETENTION_MS) unlinkSync(join(directory, name)) }
    catch { /* another session pruned it first */ }
  }
}

function installed(pluginRoot: string): RecordVersions | undefined {
  return installVersions(readJson(join(pluginRoot, '.claude-plugin', 'plugin.json')), process.env.AI_AGENT)
}

export function bindSession(profileDir: string, sessionId: string, runDir: string, pluginRoot: string, now = Date.now()): void {
  if (!SESSION_ID.test(sessionId)) throw new Error(`Invalid session id ${JSON.stringify(sessionId)}`)
  const directory = sessionsDirectory(profileDir)
  mkdirSync(directory, { recursive: true })
  pruneSessionFiles(directory, now)
  const binding = sessionFile(profileDir, sessionId, 'run')
  const previous = readJson(binding)
  const current = installed(pluginRoot)
  // A fresh binding, of a run or of the run to another install, starts from the install the run's latest record names,
  // which wrote its resume state, when that is this one, and else from this install, whose rules /orchestrate just
  // loaded; a rebind keeps what compactions recorded since, and starts like a fresh one from a binding that names none.
  const rebind = isObject(previous) && typeof previous.runDir === 'string' && resolve(previous.runDir) === resolve(runDir)
  const latest = recordVersions(latestRecord(readText(join(runDir, 'resume-state.md'))))
  const rules = rebind && rulesVersions(previous)?.plugin === current?.plugin ? previous.rules
    : latest && latest.plugin === current?.plugin ? latest : current
  writeAtomicFile(binding, JSON.stringify({ runDir, pluginRoot, at: new Date(now).toISOString(), ...(rules !== undefined ? { rules } : {}) }))
  const parents = join(runDir, 'parent-sessions.json')
  const recorded = readJson(parents)
  const sessions = Array.isArray(recorded) ? recorded.filter((value): value is string => typeof value === 'string') : []
  // The session that last ran a dispatching command is kept last: the quota guard asks it whether it is interactive.
  if (sessions.at(-1) !== sessionId) writeAtomicFile(parents, JSON.stringify([...sessions.filter(session => session !== sessionId), sessionId]))
}

// The mod refreshes its heartbeat every 30 seconds while its session lives, so an older or ended one is not live.
function heartbeatFields(value: unknown, now: number): (Heartbeat & { live: boolean; at?: string }) | undefined {
  if (!isObject(value) || value.protocol !== CHECKPOINT_PROTOCOL) return undefined
  const at = milliseconds(value.at)
  const tokens = value.contextTokens
  return {
    live: value.ended !== true && at !== undefined && Math.abs(now - at) <= HEARTBEAT_MAX_AGE_MS,
    ...(at !== undefined ? { at: new Date(at).toISOString() } : {}),
    interactive: value.interactive === true,
    ...(typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0 ? { contextTokens: tokens } : {}),
    ...(value.rateLimits !== undefined ? { rateLimits: rateWindows(value.rateLimits) } : {}),
  }
}

// A stale or ended heartbeat serves nobody. `plugin` is the install's manifest name: another install's mod in the
// same session never serves this one's request.
export function readHeartbeat(profileDir: string, sessionId: string, now: number, plugin?: string): Heartbeat | undefined {
  const heartbeat = heartbeatFields(readJson(sessionFile(profileDir, sessionId, 'mod', plugin)), now)
  if (!heartbeat?.live) return undefined
  const { live, at, ...fields } = heartbeat
  return fields
}

/**
 * Every heartbeat of every session and install in the profile, live or not, and the heartbeat files that could not be
 * read as one; `pause` waits before a re-read.
 */
export function readSessionHeartbeats(profileDir: string, now: number, options: { pause?: () => void } = {}): { heartbeats: SessionHeartbeat[]; unreadable: string[] } {
  const directory = sessionsDirectory(profileDir)
  let names: string[]
  try { names = readdirSync(directory).filter(name => name.endsWith('.mod.json')) } catch { return { heartbeats: [], unreadable: [] } }
  const heartbeats: SessionHeartbeat[] = []
  const unreadable: string[] = []
  for (const name of names) {
    const file = join(directory, name)
    const heartbeat = heartbeatFields(readSettledJson(file, options.pause ?? (() => pause(REWRITE_PAUSE_MS))), now)
    if (heartbeat) heartbeats.push({ file, ...heartbeat })
    else unreadable.push(file)
  }
  return { heartbeats, unreadable }
}

export function sessionHeartbeats(profileDir: string, now: number, options: { pause?: () => void } = {}): SessionHeartbeat[] {
  return readSessionHeartbeats(profileDir, now, options).heartbeats
}

function readResumeState(path: string): string {
  if (!existsSync(path)) throw new Error(`checkpoint write failed: ${path} does not exist`)
  const source = readFileSync(path, 'utf8')
  if (!CONSTRAINTS_HEADING.test(source)) throw new Error(`checkpoint write failed: ${path} has no ## STANDING CONSTRAINTS section`)
  return source
}

const PLUGIN_ROOT_LINE = /^-\s*plugin root:\s*`?([^`]+?)`?\s*$/i

function sameDirectory(left: string, right: string): boolean {
  try { return realpathSync(left) === realpathSync(right) } catch { return false }
}

// The session line belongs to the header, before the first section; records go at the end of their own section.
// The parent writes the plugin root as Claude Code spelled it, often through a profile's skills symlink, while this
// helper, the resume prompt and the compaction hook name the resolved directory: a header line naming the same
// directory takes that one spelling, and one naming another install is left for the parent to notice.
function withCheckpointRecord(source: string, sessionId: string | undefined, record: string, pluginRoot: string): string {
  const lines = source.replace(/\s+$/, '').split('\n')
  const firstSection = lines.findIndex(line => line.startsWith('## '))
  const rootLine = lines.slice(0, firstSection).findIndex(line => PLUGIN_ROOT_LINE.test(line))
  const recordedRoot = rootLine >= 0 ? PLUGIN_ROOT_LINE.exec(lines[rootLine])?.[1] : undefined
  if (recordedRoot && recordedRoot !== pluginRoot && sameDirectory(recordedRoot, pluginRoot)) lines[rootLine] = lines[rootLine].replace(recordedRoot, pluginRoot)
  if (sessionId) {
    const existing = lines.slice(0, firstSection).findIndex(line => line.startsWith('- session: '))
    let at = firstSection
    while (at > 0 && !lines[at - 1].trim()) at--
    if (existing >= 0) lines[existing] = `- session: ${sessionId}`
    else lines.splice(at, 0, `- session: ${sessionId}`)
  }
  const heading = lines.findIndex(line => line.trim() === RECORDS_HEADING)
  if (heading < 0) lines.push('', RECORDS_HEADING, '', record)
  else {
    const next = lines.findIndex((line, index) => index > heading && line.startsWith('## '))
    let end = next < 0 ? lines.length : next
    while (end > heading + 1 && !lines[end - 1].trim()) end--
    lines.splice(end, 0, ...(end === heading + 1 ? ['', record] : [record]))
  }
  return `${lines.join('\n')}\n`
}

function latestRecord(source: string): string | undefined {
  const lines = source.split(/\r?\n/)
  const heading = lines.findIndex(line => line.trim() === RECORDS_HEADING)
  if (heading < 0) return undefined
  const next = lines.findIndex((line, index) => index > heading && line.startsWith('## '))
  return lines.slice(heading + 1, next < 0 ? lines.length : next).filter(line => line.startsWith('- ')).at(-1)
}

function outcomeText(outcome: unknown): string {
  if (!isObject(outcome)) return 'the checkpoint mod recorded no outcome'
  const count = (value: unknown) => typeof value === 'number' ? String(value) : '?'
  const compaction = typeof outcome.error === 'string' ? `compaction error: ${outcome.error}`
    : outcome.compacted === true ? `compacted ${count(outcome.tokensBefore)}->${count(outcome.tokensAfter)}`
      : outcome.skip !== undefined && outcome.skip !== false ? `skipped${typeof outcome.skip === 'string' ? ` (${outcome.skip})` : ''}`
        : 'not compacted'
  return typeof outcome.submitError === 'string' ? `${compaction}; resume submit error: ${outcome.submitError}` : compaction
}

// A resumed checkpoint only reports and consumes the request that led here; it never asks for another compaction.
function resumedDecision(runDir: string, profileDir: string, sessionId: string | undefined, at: string): Decision {
  const request = sessionId && readJson(sessionFile(profileDir, sessionId, 'compact'))
  if (!isObject(request) || typeof request.runDir !== 'string' || resolve(request.runDir) !== resolve(runDir)) return { mode: 'resumed', reason: 'resume consumed; no compaction request recorded for this session and run' }
  return { mode: 'resumed', reason: oneLine(`resume consumed; ${outcomeText(request.outcome)}`), consumed: { ...request, consumedAt: request.consumedAt ?? at } }
}

// The install's manifest name: the mod of that install serves the request, another install's mod leaves it.
function pluginName(pluginRoot: string): string | undefined {
  const manifest = readJson(join(pluginRoot, '.claude-plugin', 'plugin.json'))
  return isObject(manifest) && typeof manifest.name === 'string' ? manifest.name : undefined
}

function compactionRequest(runDir: string, pluginRoot: string, plugin: string | undefined, run: Run, floor: number, at: string): Record<string, unknown> {
  const dispatches = run.receipts.length
  return {
    protocol: CHECKPOINT_PROTOCOL, ...(plugin ? { plugin } : {}), runDir, pluginRoot, boundary: `after ${dispatches} dispatch${dispatches === 1 ? '' : 'es'}; run ${run.status}`, requestedAt: at, minParentTokens: floor,
    instructions: runStateInstructions(runDir),
    resumePrompt: `Resume orchestrate at ${runDir}. FIRST read ${runDir}/resume-state.md, especially STANDING CONSTRAINTS, before dispatch. Read ${pluginRoot}/commands/orchestrate.md and ${pluginRoot}/runtime/parent-checkpoint.md, then run its checkpoint step with --resumed: this checkpoint is consumed, so do not request another compaction until another execution completes.`,
  }
}

function decide(runDir: string, options: CheckpointOptions, sessionId: string | undefined, now: number, at: string): Decision {
  if (options.resumed) return resumedDecision(runDir, options.profileDir, sessionId, at)
  const run = status(runDir)
  const config = resolvedConfig(run.repository, join(options.pluginRoot, 'scripts'), options.profileDir)
  const settings = isObject(config.parentCompaction) ? config.parentCompaction : {}
  if (config.parentCompaction === false || settings.enabled === false) return { mode: 'disabled', reason: 'parentCompaction is disabled' }
  if (!options.sessionId) return { mode: 'fallback', reason: 'CLAUDE_CODE_SESSION_ID is not set' }
  if (!sessionId) return { mode: 'fallback', reason: 'CLAUDE_CODE_SESSION_ID is not a session id' }
  const plugin = pluginName(options.pluginRoot)
  const heartbeat = readHeartbeat(options.profileDir, sessionId, now, plugin)
  if (!heartbeat) return { mode: 'fallback', reason: existsSync(sessionFile(options.profileDir, sessionId, 'mod', plugin)) ? 'stale or ended checkpoint mod heartbeat' : 'no checkpoint mod heartbeat' }
  if (!heartbeat.interactive) return { mode: 'fallback', reason: 'the checkpoint mod heartbeat reports a non-interactive session' }
  const floor = typeof settings.minParentTokens === 'number' ? settings.minParentTokens : 0
  const tokens = heartbeat.contextTokens
  if (tokens !== undefined && tokens < floor) return { mode: 'below-floor', reason: `context ${tokens} tokens is below parentCompaction.minParentTokens ${floor}` }
  // A compaction is a paid call. At a quota stop the parent skips it and goes straight to the controller pass that
  // reports the stop, rather than spending what is left of the window on a summary.
  const quota = options.quota?.()
  if (quota?.state === 'stop') return { mode: 'below-floor', reason: quota.reason }
  return { mode: 'mod', reason: `compaction requested at ${tokens === undefined ? 'an unmeasured context' : `context ${tokens} tokens`}`, request: compactionRequest(runDir, options.pluginRoot, plugin, run, floor, at) }
}

// The parent's settled-boundary checkpoint. The journal event is written first, so a run lock that is still held
// leaves no request or record behind.
export function checkpoint(runDir: string, options: CheckpointOptions): CheckpointResult {
  const now = options.now ?? Date.now()
  const at = new Date(now).toISOString()
  const resumeState = join(runDir, 'resume-state.md')
  const source = readResumeState(resumeState)
  const sessionId = options.sessionId && SESSION_ID.test(options.sessionId) ? options.sessionId : undefined
  const { mode, reason, request, consumed } = decide(runDir, options, sessionId, now, at)
  // A resumed parent may run under a release that removed or changed a command the resume state names, last validated
  // under the binding's rules; a binding that names none has the latest record stand in.
  const versions = installed(options.pluginRoot)
  const changelog = join(resolve(options.pluginRoot), 'CHANGELOG.md')
  const bindingPath = options.resumed && sessionId ? sessionFile(options.profileDir, sessionId, 'run') : undefined
  const binding = bindingPath ? readJson(bindingPath) : undefined
  const loaded = options.resumed ? rulesVersions(binding) ?? recordVersions(latestRecord(source)) : undefined
  const notice = versionNotice(loaded, versions, existsSync(changelog) ? changelog : undefined)
  recordCheckpoint(runDir, { mode, reason, at })
  if (sessionId && (request || consumed)) {
    mkdirSync(sessionsDirectory(options.profileDir), { recursive: true })
    writeAtomicFile(sessionFile(options.profileDir, sessionId, 'compact'), JSON.stringify(request ?? consumed, null, 2))
  }
  // The resume prompt had the parent re-read this install's rules.
  if (bindingPath && isObject(binding) && versions && loaded?.plugin === versions.plugin) writeAtomicFile(bindingPath, JSON.stringify({ ...binding, rules: versions }))
  writeAtomicFile(resumeState, withCheckpointRecord(source, sessionId, `- ${at} checkpoint ${mode}${versions ? ` ${versionsLabel(versions)}` : ''}: ${reason}`, options.pluginRoot))
  return { mode, endTurn: mode === 'mod', reason, resumeState, ...(notice ? { versionNotice: notice } : {}) }
}
