// The session files downbeat.ts, the checkpoint mod (mods/checkpoint), the progress mod (mods/progress, which reads the
// run binding) and the SessionStart hook share under <profile>/downbeat/sessions, one set per Claude Code session:
//   <sid>.run.json           {runDir, pluginRoot, at, rules?}, written when a dispatching command runs in a
//                            Claude Code session; rules is the install and Claude Code release the resume state's commands
//                            were last validated under: a fresh binding, or a rebind of one without rules, takes the latest
//                            record's when it is pluginRoot's install, else that install's, and the hook and the resumed
//                            checkpoint set pluginRoot's after each compaction; absent when pluginRoot's install names no version
//   <sid>.<plugin>.mod.json  that install's mod heartbeat {protocol, plugin, interactive, at, contextTokens?, rateLimits?, ended?};
//                            rateLimits is the account's rate-limit windows ([] without a reading), absent before the mod read usage
//   <sid>.compact.json       a compaction request {protocol, plugin, runDir, pluginRoot, boundary, requestedAt,
//                            minParentTokens, instructions, resumePrompt}; the mod adds `outcome`, the resumed
//                            checkpoint adds `consumedAt`
// `plugin` is the manifest name of the downbeat install that wrote the file; two installs in one session each load the
// mod, so each keeps its own heartbeat and serves only its own requests. A name unfit for a file name keys nothing:
// that heartbeat is <sid>.mod.json.
// Times downbeat writes are ISO strings; a mod time may be an ISO string or epoch milliseconds. No imports: the
// hooks module imports this file too, and it runs with no Node.
export const CHECKPOINT_PROTOCOL = 1
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** The mod rewrites its heartbeat this often while its session lives. */
export const HEARTBEAT_REFRESH_MS = 30_000
/** downbeat.ts trusts a heartbeat this old, so a few missed refreshes still count as a live mod. */
export const HEARTBEAT_MAX_AGE_MS = 120_000

export type SessionFileKind = 'run' | 'mod' | 'compact'

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export function milliseconds(value: unknown): number | undefined {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) ? time : undefined
}

/** One account rate-limit window as Claude Code reports it: `five_hour`, `seven_day`, a gateway's `spend_limit`. */
export interface RateWindow { kind: string; percentUsed: number; resetsAt?: string }
const RATE_KIND = /^[A-Za-z0-9_.-]{1,64}$/

/** The well-formed windows of a rateLimits value; a malformed entry is dropped, and use past 100 is kept. */
export function rateWindows(value: unknown): RateWindow[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry: unknown): RateWindow[] => {
    if (!isObject(entry) || typeof entry.kind !== 'string' || !RATE_KIND.test(entry.kind)) return []
    const { percentUsed, resetsAt } = entry
    if (typeof percentUsed !== 'number' || !Number.isFinite(percentUsed) || percentUsed < 0) return []
    if (resetsAt !== undefined && (typeof resetsAt !== 'string' || milliseconds(resetsAt) === undefined)) return []
    return [{ kind: entry.kind, percentUsed, ...(typeof resetsAt === 'string' ? { resetsAt } : {}) }]
  })
}

/** `plugin`, the install's manifest name, keys the heartbeat only: the run binding and the request are the session's. */
export function sessionFileName(sessionId: string, kind: SessionFileKind, plugin?: string): string {
  return kind === 'mod' && plugin !== undefined && PLUGIN_NAME.test(plugin) ? `${sessionId}.${plugin}.mod.json` : `${sessionId}.${kind}.json`
}

/** The install (manifest name and version) and the Claude Code release behind a checkpoint record or a binding's rules. */
export interface RecordVersions { plugin: string; version: string; claudeCode?: string }

// A record reads `- <at> checkpoint <mode> [<plugin> <version>, Claude Code <release>]: <reason>`; hooks/resume-context.mjs
// parses it and a binding's rules with copies of RECORD_VERSIONS, rulesVersions and versionNotice.
const VERSION = /^[^\s,\]]+$/
const RECORD_VERSIONS = /^- \S+ checkpoint \S+ \[([A-Za-z0-9][A-Za-z0-9._-]*) ([^\s,\]]+)(?:, Claude Code ([^\s,\]]+))?\]:/

/** Claude Code exports `AI_AGENT=claude-code_<major>-<minor>-<patch>_<surface>` to the processes it starts. */
export function claudeCodeVersion(agent: string | undefined): string | undefined {
  const match = /^claude-code[_/](\d+)[-.](\d+)[-.](\d+)/.exec(agent ?? '')
  return match ? match.slice(1, 4).join('.') : undefined
}

/** None without a manifest version; an unusable manifest name reads as downbeat. */
export function installVersions(manifest: unknown, agent: string | undefined): RecordVersions | undefined {
  if (!isObject(manifest) || typeof manifest.version !== 'string' || !VERSION.test(manifest.version)) return undefined
  const claudeCode = claudeCodeVersion(agent)
  return { plugin: typeof manifest.name === 'string' && PLUGIN_NAME.test(manifest.name) ? manifest.name : 'downbeat', version: manifest.version, ...(claudeCode ? { claudeCode } : {}) }
}

export function versionsLabel(versions: RecordVersions): string {
  return `[${versions.plugin} ${versions.version}${versions.claudeCode ? `, Claude Code ${versions.claudeCode}` : ''}]`
}

export function recordVersions(record: string | undefined): RecordVersions | undefined {
  const [, plugin, version, claudeCode] = RECORD_VERSIONS.exec(record ?? '') ?? []
  return plugin && version ? { plugin, version, ...(claudeCode ? { claudeCode } : {}) } : undefined
}

/** A session binding's `rules`; none when they are absent or name no plugin and version. */
export function rulesVersions(binding: unknown): RecordVersions | undefined {
  const rules = isObject(binding) ? binding.rules : undefined
  if (!isObject(rules) || typeof rules.plugin !== 'string' || typeof rules.version !== 'string') return undefined
  return { plugin: rules.plugin, version: rules.version, ...(typeof rules.claudeCode === 'string' ? { claudeCode: rules.claudeCode } : {}) }
}

/**
 * Silent for versions from another install or none; a Claude Code release unknown on either side is not compared.
 * `changelog` is the running install's CHANGELOG.md, when it has one.
 */
export function versionNotice(recorded: RecordVersions | undefined, current: RecordVersions | undefined, changelog?: string): string | undefined {
  if (!recorded || !current || recorded.plugin !== current.plugin) return undefined
  const downbeat = recorded.version !== current.version
  const claudeCode = recorded.claudeCode !== undefined && current.claudeCode !== undefined && recorded.claudeCode !== current.claudeCode
  if (!downbeat && !claudeCode) return undefined
  const changes = [...(downbeat ? [`downbeat ${recorded.version} → ${current.version}`] : []), ...(claudeCode ? [`Claude Code ${recorded.claudeCode} → ${current.claudeCode}`] : [])]
  const sources = [...(downbeat ? [changelog ?? 'downbeat\'s CHANGELOG.md'] : []), ...(claudeCode ? ['the Claude Code release notes'] : [])]
  return `Versions changed: ${changes.join(', ')}. Before running any command recorded in resume-state.md, read the entries in between in ${sources.join(' and ')}, then re-validate the command.`
}

export function runStateInstructions(runDir: string): string {
  return `Run state is authoritative in ${runDir}/resume-state.md and downbeat.ts status, so do not restate stage status, worker receipts or file contents. Keep owner instructions, decisions and open questions; drop tool output.`
}
