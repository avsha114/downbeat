import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse, stringify } from 'yaml'
import { writeAtomicFile } from './atomic-file.js'
import { isObject } from './lib/checkpoint-protocol.js'
import type { ProtectedRoots } from '../hooks/path-guard.mjs'
import { INSTRUCTIONS_END, PATH_GUARD_FAILED, READ_TOOLS, TREE_REWRITE, TREE_REWRITE_REASON, WORKER_MAX_TURNS, WRITE_TOOLS, exclusivePrefix, shellWords, unwrappedVitestReason, vitestLine, workerDiscipline, workerProtectedRoots } from './transport.js'

// The hook's deny reason names the wrapped command where this placeholder stands.
const WRAPPED_COMMAND_SLOT = '{{command}}'
/** The tools whose calls the worker hook judges. */
export const WORKER_GUARDED_TOOLS = 'Bash|Write|Edit'
/** The start of the deny reason for a call whose hook input the worker guard could not read. */
export const WORKER_GUARD_UNREADABLE = 'The worker guard could not read this tool call, so it refused it.'
/** How long the worker hook waits for its path guard to load before it refuses the call. */
export const WORKER_PATH_GUARD_MS = 5000
const PATH_GUARD_TIMED_OUT = `The worker path guard did not decide within ${WORKER_PATH_GUARD_MS / 1000} s, so it refused this call.`
/** How long the worker hook waits for its vitest analysis before it allows a Bash call. */
export const WORKER_VITEST_ANALYSIS_MS = 5000
// Plain JavaScript, so the hook that runs before every Bash, Write and Edit call starts without the TypeScript loader.
// Claude Code refuses the call when the hook cannot run or fails, so the guard denies input it cannot read and exits 0.
// A path guard that cannot load, throws or does not load within its deadline refuses the call; no timer can interrupt
// its decision, which refuses a call it cannot judge within its own limits. Only a Bash call meets the git check before
// it and the vitest analysis after it, and that analysis allows the command when it cannot load, fails or outlasts its
// own deadline, as the plugin's own vitest guard does. Output is written synchronously, so a deadline that exits never
// cuts a decision short. The protected roots come from setup in the hook's arguments, because a definition
// hook's environment does not carry the CLAUDE_CODE_EXECPATH that names the release the session runs. The exclusive
// wrapper's prefix comes from setup too, the same bytes the VITEST line and the vitest deny text name.
const WORKER_TOOL_GUARD = String.raw`const fs=require("node:fs");const [treeRewrite,treeRewriteReason,pathGuard,roots,exclusivePrefix,vitestGuard,unwrappedVitest]=process.argv.slice(1);const deny=reason=>fs.writeSync(1,JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:reason}}));const describe=error=>error instanceof Error?error.message:String(error);let input="";process.stdin.on("data",chunk=>input+=chunk).on("end",()=>{let call;let tool;let command;try{call=JSON.parse(input);if(typeof call!=="object"||call===null||Array.isArray(call))throw new Error("the hook input is not a JSON object");tool=call.tool_name;command=tool==="Bash"?String(call.tool_input?.command??""):"";if(tool==="Bash"&&new RegExp(treeRewrite).test(command))return deny(treeRewriteReason)}catch(error){return deny(${JSON.stringify(WORKER_GUARD_UNREADABLE)}+" "+describe(error))}const cwd=typeof call.cwd==="string"&&require("node:path").isAbsolute(call.cwd)?call.cwd:process.cwd();const pathDeadline=setTimeout(()=>{deny(${JSON.stringify(PATH_GUARD_TIMED_OUT)});process.exit(0)},${WORKER_PATH_GUARD_MS});import(pathGuard).then(guard=>guard.protectedPathDenial({tool,input:call.tool_input,cwd,home:process.env.HOME,loadRoots:()=>JSON.parse(roots),exclusivePrefix,env:process.env})).then(reason=>{clearTimeout(pathDeadline);if(reason)deny(reason);else if(tool==="Bash")analyzeVitest(command,cwd)},error=>{clearTimeout(pathDeadline);deny(${JSON.stringify(PATH_GUARD_FAILED)}+" "+describe(error))})});function analyzeVitest(command,cwd){const deadline=setTimeout(()=>process.exit(0),${WORKER_VITEST_ANALYSIS_MS});import(vitestGuard).then(guard=>{clearTimeout(deadline);if(guard.analyzeBash(command,cwd).hits.length)deny(unwrappedVitest.replace(${JSON.stringify(WRAPPED_COMMAND_SLOT)},()=>"'"+command.replace(/'/g,"'\\''")+"'"))}).catch(()=>{clearTimeout(deadline)})}`

export function workerIdentity(pluginRoot: string, profileDir: string) {
  const manifest = JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin/plugin.json'), 'utf8'))
  if (typeof manifest.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(manifest.name)) throw new Error('Invalid plugin name for worker setup')
  const id = createHash('sha256').update(`${manifest.name}\0${resolve(profileDir)}`).digest('hex').slice(0, 12)
  return { prefix: `downbeat-worker-${id}`, server: `downbeat_worker_${id}` }
}

const WORKER_KINDS = ['implementer', 'reviewer'] as const
type WorkerKind = typeof WORKER_KINDS[number]
/** The effort a worker definition applies only when its call carries none, or Claude Code drops the call's effort. */
export const WORKER_DEFAULT_EFFORT = 'xhigh'
// The file names setup may own in a profile's agents directory: a worker prefix, a role and any suffix.
const DEFINITION_FILE = /^downbeat-worker-[a-f0-9]{12}-(implementer|reviewer)(-[a-z0-9]+)*\.md$/

const workerKind = (role: string): WorkerKind => role === 'implementer' ? 'implementer' : 'reviewer'

export function workerAgentType(pluginRoot: string, profileDir: string, role: string) {
  return `${workerIdentity(pluginRoot, profileDir).prefix}-${workerKind(role)}-v2`
}

interface DefinitionTemplate { pluginRoot: string; profileDir: string; node: string; server: string; roots: ProtectedRoots }

function workerDefinition({ pluginRoot, profileDir, node, server, roots }: DefinitionTemplate, kind: WorkerKind, agentType: string) {
  const scopedServer = `${server}_v2_${kind}`
  const loader = join(pluginRoot, 'scripts/node_modules/tsx/dist/loader.mjs')
  const hook = shellWords(node, '--import', loader, join(pluginRoot, 'scripts/worker-stop.ts'), kind, profileDir)
  const pathGuard = pathToFileURL(join(pluginRoot, 'hooks/path-guard.mjs')).href
  const vitestGuard = pathToFileURL(join(pluginRoot, 'hooks/vitest-guard.mjs')).href
  const wrapper = exclusivePrefix(node, pluginRoot, kind)
  const unwrappedVitest = unwrappedVitestReason(`${wrapper} bash -c ${WRAPPED_COMMAND_SLOT}`)
  const guard = shellWords(node, '-e', WORKER_TOOL_GUARD, TREE_REWRITE.source, TREE_REWRITE_REASON, pathGuard, JSON.stringify(roots), wrapper, vitestGuard, unwrappedVitest)
  const content = `---\n${stringify({
    name: agentType, description: `Downbeat ${kind}; use only for an explicit Downbeat request file.`,
    tools: [...(kind === 'implementer' ? WRITE_TOOLS : READ_TOOLS), ...['bind', 'call', 'complete'].map(tool => `mcp__${scopedServer}__${tool}`)],
    disallowedTools: ['Agent', 'Task', 'Workflow', 'Skill', 'SendMessage'], model: 'inherit', effort: WORKER_DEFAULT_EFFORT, maxTurns: WORKER_MAX_TURNS, omitClaudeMd: true,
    mcpServers: [{ [scopedServer]: { type: 'stdio', command: node, args: ['--import', loader, join(pluginRoot, 'scripts/worker-mcp.ts'), kind, profileDir] } }],
    hooks: { PreToolUse: [{ matcher: WORKER_GUARDED_TOOLS, hooks: [{ type: 'command', command: guard, timeout: 15, onFailure: 'block' }] }], Stop: [{ hooks: [{ type: 'command', command: hook, timeout: 15 }] }] },
  })}---\n\nBind the supplied absolute request path before reading or editing source. If bind's result lacks \`instructions\` ending with \`${INSTRUCTIONS_END}\`, Read \`<request path>.instructions.md\`: it starts with your handle, worktree and granted tools. The adapter may be shared, so never bind another job or use another handle; if it reconnects, bind the same request to recover your handle. Use absolute source paths under the returned worktree and explicitly cd there in shell commands. If Claude Code refuses a Bash, Write or Edit call because this agent's hook timed out or failed, or the guard could not read the call, run it again; after three such refusals in a row, stop retrying and report it in your result. Never retry a denial that names a protected path. This session runs without the parent's CLAUDE.md files, skills or MCP servers: use call for granted MCP tools, and rule out this isolation before reporting a capability missing from Claude Code. Persist the full result with complete. For Workflow, return its controller-issued continuation unchanged using StructuredOutput; serial workers return a short acknowledgment. Do not invent next requests, advance a different stage or commit.\n\n${vitestLine(wrapper)}\n`
  return `${content}\n${workerDiscipline(pluginRoot)}`
}

const isDefinitionPath = (path: string, directory: string, prefix: string) => dirname(path) === directory && basename(path).startsWith(`${prefix}-`) && DEFINITION_FILE.test(basename(path))

/** The contents an interrupted pass may have left in each file it was writing; empty when no pass was interrupted. */
function pendingWrites(path: string, directory: string, prefix: string): Record<string, string[]> {
  let text: string
  // A pass that completes removes the record, also while another pass runs.
  try { text = readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const recorded = parseJsonOrUndefined(text)
  if (!isObject(recorded)) return {}
  return Object.fromEntries(Object.entries(recorded).filter((entry): entry is [string, string[]] => isDefinitionPath(entry[0], directory, prefix)
    && Array.isArray(entry[1]) && entry[1].every(content => typeof content === 'string')))
}

function parseYamlOrUndefined(text: string): unknown {
  try { return parse(text) } catch { return undefined }
}

function parseJsonOrUndefined(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function guardCommandOf(definition: string): string | undefined {
  const frontmatter = parseYamlOrUndefined(definition.split('---')[1] ?? '')
  const entries = isObject(frontmatter) && isObject(frontmatter.hooks) ? frontmatter.hooks.PreToolUse : undefined
  const entry = Array.isArray(entries) ? entries[0] : undefined
  const hook = isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks[0] : undefined
  return isObject(hook) && typeof hook.command === 'string' ? hook.command : undefined
}

// The words of a command that shellWords quoted.
function quotedWords(command: string): string[] {
  return (command.match(/(?:'[^']*'|\\')+/g) ?? []).map(word => word.replace(/'([^']*)'|\\'/g, (_quoted, inner: string | undefined) => inner ?? "'"))
}

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function installRootsIn(word: string): string[] {
  const roots = parseJsonOrUndefined(word)
  return isObject(roots) && isStringList(roots.install) && isStringList(roots.profile) && isStringList(roots.plugin) ? roots.install : []
}

/**
 * The install paths the owned definitions pass their path guard. Setup keeps them, so sessions that share a profile
 * but run different installs settle on one definition that protects every install, rather than rewrite it in turn.
 */
function recordedInstallRoots(owned: Record<string, string>): string[] {
  return Object.values(owned).flatMap(definition => quotedWords(guardCommandOf(definition) ?? '').flatMap(installRootsIn))
}

/**
 * Installs one worker definition per role, and removes any other definition the profile's receipt or the record of an
 * interrupted pass lists. `environment` supplies the HOME, PATH and CLAUDE_CODE_EXECPATH the Claude Code install the
 * worker hook protects is found from; the install paths the owned definitions already protect stay protected.
 */
export function setupWorkers(pluginRoot: string, profileDir: string, remove = false, environment: NodeJS.ProcessEnv = process.env) {
  const { prefix, server } = workerIdentity(pluginRoot, profileDir)
  const directory = join(profileDir, 'agents')
  const receipt = join(profileDir, 'downbeat', `${prefix}.json`)
  const owned: Record<string, string> = existsSync(receipt) ? JSON.parse(readFileSync(receipt, 'utf8')) : {}
  const previous = Object.values(owned)[0]
  const previousServers = previous ? parse(previous.split('---')[1]).mcpServers?.[0] : undefined
  const previousCommand = previousServers && Object.values(previousServers).find((value): value is { command: string } => typeof value === 'object' && value !== null && 'command' in value && typeof value.command === 'string')?.command
  const node = previousCommand && existsSync(previousCommand) ? previousCommand : process.execPath
  const template: DefinitionTemplate = { pluginRoot, profileDir, node, server, roots: workerProtectedRoots(pluginRoot, [profileDir], environment, recordedInstallRoots(owned)) }
  const updated: Record<string, string> = {}
  const changed: string[] = []
  mkdirSync(directory, { recursive: true })
  mkdirSync(join(profileDir, 'downbeat'), { recursive: true })
  const agents = WORKER_KINDS.map(kind => workerAgentType(pluginRoot, profileDir, kind))
  for (const [index, kind] of WORKER_KINDS.entries()) updated[join(directory, `${agents[index]}.md`)] = workerDefinition(template, kind, agents[index])
  // Until its receipt is written, a pass keeps a record of every content it may have left in the files it writes, so a
  // later pass recognises what an interrupted one wrote as its own rather than as a user edit.
  const pendingPath = join(profileDir, 'downbeat', `${prefix}.pending.json`)
  const pending = pendingWrites(pendingPath, directory, prefix)
  const paths = new Set([...Object.keys(owned), ...Object.keys(updated), ...Object.keys(pending)])
  const contents = new Map<string, string>()
  for (const path of paths) {
    if (!isDefinitionPath(path, directory, prefix)) throw new Error('Invalid worker ownership ledger')
    if (!existsSync(path)) continue
    const content = lstatSync(path).isFile() ? readFileSync(path, 'utf8') : undefined
    if (content === undefined || (content !== owned[path] && content !== updated[path] && !pending[path]?.includes(content))) throw new Error(`Worker definition has user edits: ${path}`)
    contents.set(path, content)
  }
  const writes = remove ? [] : [...paths].filter(path => updated[path] !== undefined && contents.get(path) !== updated[path])
  if (writes.length) writeAtomicFile(pendingPath, JSON.stringify({ ...pending, ...Object.fromEntries(writes.map(path => [path, [...new Set([...(pending[path] ?? []), updated[path]])]])) }))
  for (const path of paths) {
    const current = contents.get(path)
    if (remove || !updated[path]) {
      if (current !== undefined) { unlinkSync(path); changed.push(path) }
    } else if (current !== updated[path]) { writeAtomicFile(path, updated[path]); changed.push(path) }
  }
  if (remove) { if (existsSync(receipt)) unlinkSync(receipt) }
  else writeAtomicFile(receipt, JSON.stringify(updated))
  rmSync(pendingPath, { force: true })
  // Disk changes do not establish whether the calling session needs a reload. Claude watches existing user-agent
  // directories and reloads their definitions, but only a turn that starts afterwards dispatches with them.
  return { agents, changed, registrationChanged: changed.length > 0, server }
}
