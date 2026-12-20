// SessionStart (compact) hook. After any compaction it re-injects a bounded excerpt of the unmerged run this
// session is bound to (<profile>/downbeat/sessions/<sid>.run.json, written by downbeat.ts), led by a notice when the bound
// install or Claude Code changed version since the resume state's commands were last validated, and records in the
// binding that the parent re-reads its rules now. It prints nothing in subagents, for other sources, for unbound
// sessions and on any error, so it can never block a session.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
// Claude Code moves a context field over 10,000 characters to a file and injects only a preview of it.
const CONTEXT_LIMIT = 8000
const RECORD_COUNT = 3
const CONSTRAINTS_HEADING = /^## STANDING CONSTRAINTS\s*$/
const RECORDS_HEADING = '## Checkpoint records'
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Copies of lib/checkpoint-protocol.ts: a record names the install and the Claude Code release that wrote it, a
// binding's rules those the resume state's commands were last validated under.
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VERSION = /^[^\s,\]]+$/
const RECORD_VERSIONS = /^- \S+ checkpoint \S+ \[([A-Za-z0-9][A-Za-z0-9._-]*) ([^\s,\]]+)(?:, Claude Code ([^\s,\]]+))?\]:/

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}

function readText(path) {
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}

// Lenient on purpose: any version-2 journal that is neither merged nor abandoned still belongs to an orchestrator,
// whatever release wrote it.
function isResumableRun(runDir) {
  const run = readJson(join(runDir, 'run.json'))
  return isObject(run) && run.version === 2 && run.status !== 'merged' && run.status !== 'abandoned'
}

function boundRun(input, profileDir) {
  if (!isObject(input) || input.source !== 'compact' || input.agent_id != null) return undefined
  const sessionId = input.session_id
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return undefined
  const bindingPath = join(profileDir, 'downbeat', 'sessions', `${sessionId}.run.json`)
  const binding = readJson(bindingPath)
  if (!isObject(binding) || typeof binding.runDir !== 'string' || !isAbsolute(binding.runDir)) return undefined
  if (!isResumableRun(binding.runDir)) return undefined
  const pluginRoot = typeof binding.pluginRoot === 'string' && isAbsolute(binding.pluginRoot) ? binding.pluginRoot : PLUGIN_ROOT
  return { sessionId, runDir: binding.runDir, pluginRoot, binding, bindingPath }
}

// The parent re-reads its rules after every compaction; a failed write leaves the next one comparing as this one did.
// Like scripts/atomic-file.ts, the temporary file has an unguessable name and is never opened through a link.
function recordRules({ binding, bindingPath }, versions) {
  const temporary = join(dirname(bindingPath), `.${basename(bindingPath)}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(temporary, JSON.stringify({ ...binding, rules: versions }), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, bindingPath)
  } catch { /* the excerpt still goes out */ }
}

function trimBlankLines(lines) {
  let start = 0
  let end = lines.length
  while (start < end && !lines[start].trim()) start++
  while (end > start && !lines[end - 1].trim()) end--
  return lines.slice(start, end)
}

function section(lines, isHeading) {
  const heading = lines.findIndex(isHeading)
  if (heading < 0) return undefined
  const next = lines.findIndex((line, index) => index > heading && line.startsWith('## '))
  return trimBlankLines(lines.slice(heading, next < 0 ? lines.length : next))
}

function resumeStateParts(source) {
  const lines = source.split(/\r?\n/)
  const firstSection = lines.findIndex(line => line.startsWith('## '))
  const header = trimBlankLines(lines.slice(0, firstSection < 0 ? lines.length : firstSection))
  const constraints = section(lines, line => CONSTRAINTS_HEADING.test(line))
  const records = (section(lines, line => line.trim() === RECORDS_HEADING) ?? []).filter(line => line.startsWith('- ')).slice(-RECORD_COUNT)
  return { header, constraints, records }
}

function recordVersions(record) {
  const match = RECORD_VERSIONS.exec(record ?? '')
  return match ? { plugin: match[1], version: match[2], claudeCode: match[3] } : undefined
}

function rulesVersions({ rules }) {
  if (!isObject(rules) || typeof rules.plugin !== 'string' || typeof rules.version !== 'string') return undefined
  return { plugin: rules.plugin, version: rules.version, claudeCode: typeof rules.claudeCode === 'string' ? rules.claudeCode : undefined }
}

// The bound install, and the Claude Code release that runs the hook (it exports AI_AGENT=claude-code_<x-y-z>_<surface>).
function currentVersions(pluginRoot) {
  const manifest = readJson(join(pluginRoot, '.claude-plugin', 'plugin.json'))
  if (!isObject(manifest) || typeof manifest.version !== 'string' || !VERSION.test(manifest.version)) return undefined
  const release = /^claude-code[_/](\d+)[-.](\d+)[-.](\d+)/.exec(process.env.AI_AGENT ?? '')
  return { plugin: typeof manifest.name === 'string' && PLUGIN_NAME.test(manifest.name) ? manifest.name : 'downbeat', version: manifest.version, claudeCode: release?.slice(1, 4).join('.') }
}

// Silent for versions from another install or none; a Claude Code release unknown on either side is not compared.
// `changelog` is the bound install's CHANGELOG.md, when it has one.
function versionNotice(recorded, current, changelog) {
  if (!recorded || !current || recorded.plugin !== current.plugin) return undefined
  const downbeat = recorded.version !== current.version
  const claudeCode = recorded.claudeCode !== undefined && current.claudeCode !== undefined && recorded.claudeCode !== current.claudeCode
  if (!downbeat && !claudeCode) return undefined
  const changes = [...(downbeat ? [`downbeat ${recorded.version} → ${current.version}`] : []), ...(claudeCode ? [`Claude Code ${recorded.claudeCode} → ${current.claudeCode}`] : [])]
  const sources = [...(downbeat ? [changelog ?? 'downbeat\'s CHANGELOG.md'] : []), ...(claudeCode ? ['the Claude Code release notes'] : [])]
  return `Versions changed: ${changes.join(', ')}. Before running any command recorded in resume-state.md, read the entries in between in ${sources.join(' and ')}, then re-validate the command.`
}

// Over the limit, the checkpoint records go first, then the header; the constraints are quoted whole or not at all.
// The opening, which a version notice leads, always stays.
function excerpt(opening, { header, constraints, records }, pointer) {
  const blocks = [header.join('\n'), constraints?.join('\n'), records.length ? [`${RECORDS_HEADING} (latest ${records.length})`, '', ...records].join('\n') : undefined]
  const candidates = [blocks, [blocks[0], blocks[1]], [blocks[1]]]
  for (const candidate of candidates) {
    const text = [opening, ...candidate.filter(Boolean), pointer].join('\n\n')
    if (text.length <= CONTEXT_LIMIT) return text
  }
  return [opening, pointer].join('\n\n')
}

function resumeContext(input, profileDir) {
  const bound = boundRun(input, profileDir)
  if (!bound) return undefined
  const { sessionId, runDir, pluginRoot } = bound
  const opening = `DOWNBEAT RESUME STATE (session ${sessionId}, run ${runDir})`
  const statusCommand = `\`npx tsx "${join(pluginRoot, 'scripts', 'downbeat.ts')}" status "${runDir}"\``
  // Compaction re-attaches /orchestrate, if at all, as it was invoked (stale after an in-place update), and only
  // sometimes the files read beside it (2.1.287-2.1.289).
  const rules = `re-read with the Read tool ${join(pluginRoot, 'commands', 'orchestrate.md')}, ${join(pluginRoot, 'runtime', 'parent-checkpoint.md')} and any runtime module you were following, before dispatch.`
  const resumeStatePath = join(runDir, 'resume-state.md')
  const source = readText(resumeStatePath)
  const parts = source === undefined ? undefined : resumeStateParts(source)
  // A binding that names no rules has the latest record stand in.
  const loaded = rulesVersions(bound.binding) ?? recordVersions(parts?.records.at(-1))
  const current = currentVersions(pluginRoot)
  if (loaded && current && loaded.plugin === current.plugin) recordRules(bound, current)
  if (!parts) return [opening, `Run state is authoritative in ${statusCommand}; read it, and ${rules}`].join('\n\n')
  const changelog = join(pluginRoot, 'CHANGELOG.md')
  const notice = versionNotice(loaded, current, existsSync(changelog) ? changelog : undefined)
  return excerpt([notice, opening].filter(Boolean).join('\n\n'), parts, `Run state is authoritative in ${resumeStatePath} and ${statusCommand}; read both, and ${rules}`)
}

try {
  const profileDir = process.env.CLAUDE_CONFIG_DIR ?? resolve(process.env.HOME ?? '', '.claude')
  const context = resumeContext(JSON.parse(readFileSync(0, 'utf8')), profileDir)
  if (context) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }))
} catch { /* a hook failure must never block the session */ }
