import type { Options, McpServerConfig, HookCallback } from '@anthropic-ai/claude-agent-sdk'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { protectedPathDenial, type GuardedCall, type ProtectedRoots } from '../hooks/path-guard.mjs'
import { analyzeBash } from '../hooks/vitest-guard.mjs'
import { EXCLUSIVE_DEFAULT_LIMIT_SECONDS, EXCLUSIVE_DEFAULT_WAIT_SECONDS, EXCLUSIVE_LIMIT_EXIT, EXCLUSIVE_LIMIT_VARIABLE, EXCLUSIVE_MAX_LIMIT_SECONDS, EXCLUSIVE_MAX_WAIT_SECONDS, EXCLUSIVE_WAIT_EXPIRED_EXIT } from './host-lock.js'
import type { ModelChoice, Plan } from './plan.js'
import type { RuntimeConfig } from './runtime-config.js'
import { REVIEW_SCHEMA, type Owner } from './review.js'
import { IMPLEMENTATION_SCHEMA } from './implementation.js'
import type { ServedModel } from './served-model.js'
import { claudeExecutable, claudeInstallRoots, type ClaudeExecutable } from './claude-executable.js'

// Ceiling on a single worker's tool-call turns, shared by Workflow workers and /review's SDK sessions so they cannot drift.
// It bounds a runaway loop, not the work: a reviewer reading a large integration diff legitimately
// spends turns, and a worker that hits the ceiling loses its uncommitted reasoning rather than
// banking a partial result. Documented in runtime/plan-authoring.md.
export const WORKER_MAX_TURNS = 400

export interface Dispatch extends ModelChoice {
  controller?: { runDir: string; stage: string; planHash: string; generation: number; round: number; head?: string }
  role: 'implementer' | Owner
  worktree: string
  files?: string[]
  // Standalone review jobs whose own module replaces the role guide (refuters, gap-hunt, spec readiness). Orchestrated
  // requests never set it, so their identities are unchanged.
  roleGuide?: false
  prompt: string
  mcp: string[]
}
export interface Receipt {
  result: unknown
  session: string
  costUsd: number | null
  usage: unknown
  model?: string
  effort?: ModelChoice['effort']
  modelReason?: string
  durationMs: number
  served?: ServedModel
}
export class DispatchPending extends Error {}
export interface Transport {
  concurrency?: number
  resumable?: boolean
  pipeline?: boolean
  dispatch(request: Dispatch): Promise<Receipt>
}
export const READ_TOOLS = ['Read', 'Grep', 'Glob', 'Bash']
export const WRITE_TOOLS = [...READ_TOOLS, 'Write', 'Edit']
// Bind's instructions end with this line, so a worker can tell when a hook or an output limit altered them.
export const INSTRUCTIONS_END = 'END OF DOWNBEAT INSTRUCTIONS'
// Every worktree shares refs/stash, so a stash pop can restore the user's stash; reset, checkout(-index), restore, clean,
// worktree remove, read-tree -u --reset and a forced switch discard unrecorded edits, however git's flags are bundled or
// abbreviated; unforced, worktree remove still deletes ignored files, run journals among them, and nested worktrees.
// Matched where a shell command, keyword, xargs, exec, command, time, env or nice runs git, behind environment
// assignments and the env, nice, nohup, sudo, timeout and rtk wrappers, each named bare or by an unquoted path, with
// their options (env's lone `-` among them) and values (timeout's duration among them), with git written as a path,
// \git, "git" or 'git', and across backslash-newline continuations between words, so a search for the words still runs. A
// continuation before git or a wrapper ends a line, which anchors anyway. Words, options and wrappers never split the
// same text two ways, so no command backtracks exponentially: a word never ends in a continuation, a wrapper's path
// holds no `=` and starts with no `-`, unlike an assignment or an option, a lone `-` is followed by a gap and an
// option's `-` is not, a wrapper's option never takes as its argument an assignment, the next wrapper or a value, which
// the wrapper takes itself, and a value is never an assignment or a wrapper.
const GAP = String.raw`(?:\s|\\\n)`
const WORD = String.raw`(?:[^\s\\]|\\[^\n])+`
const ASSIGNMENT = String.raw`[A-Za-z_]\w*=\S*`
// rtk runs git itself or through proxy, run, err, test or summary, the subcommands hooks/vitest-guard.mjs also strips.
const WRAPPER_NAME = String.raw`(?:(?!-)[^\s="']*\/)?(?:env|nice|nohup|sudo|timeout|rtk(?:${GAP}+(?:proxy|run|err|test|summary))?)`
// A value starts with a digit, `.`, `+`, `$`, a quote or inf and is no assignment and no wrapper path such as ./bin/sudo:
// a number such as a duration (infinity among them), a variable or a quoted word.
const VALUE = String.raw`(?!${WRAPPER_NAME}${GAP})(?:[\d.+$"']|[iI][nN][fF](?!\w*=))`
// An option and, perhaps, its argument: a word that starts with no `-` and none of notArgument.
const option = (...notArgument: string[]) => String.raw`${GAP}+-${WORD}(?:${GAP}+(?!${['-', ...notArgument].join('|')})${WORD})?`
const WRAPPER_OPTION = option(ASSIGNMENT, `${WRAPPER_NAME}${GAP}`, VALUE)
const WRAPPER = String.raw`${WRAPPER_NAME}(?:${WRAPPER_OPTION}|${GAP}+-|${GAP}+(?=${VALUE})${WORD})*\s+`
const REST_OF_COMMAND = String.raw`(?:[^;&|\n]|\\\n)*`
export const TREE_REWRITE = new RegExp(String.raw`(?:^|[;&|(\`\n{!]|\b(?:do|then|else|xargs|exec|command|time|env|nice))\s*(?:${ASSIGNMENT}\s+|${WRAPPER})*(?:\\|(?<quote>["']?))(?:\S*\/)?git\k<quote>(?:${option()})*${GAP}+(?:stash|reset|checkout|restore|clean|switch(?=${REST_OF_COMMAND}\s(?:-[dmq]*f|--force(?![\w-])|--di))|worktree(?=${GAP}+remove\b)|read-tree(?=${REST_OF_COMMAND}\s-[imnqv]*u)(?=${REST_OF_COMMAND}\s--res))\b`)
export const TREE_REWRITE_REASON = 'git stash, reset, checkout, checkout-index, restore, clean, worktree remove, read-tree -u --reset and a forced switch are denied: refs/stash is shared by every worktree, and the others discard unrecorded edits. For a base comparison, copy files with `git show <DIFF BASE>:<path>` into a directory outside the worktree and run only the failing tests against them.'

const RUNNING_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Quotes each word for a POSIX shell and joins them with spaces. */
export function shellWords(...words: string[]): string {
  return words.map(word => `'${word.replace(/'/g, `'\\''`)}'`).join(' ')
}

/** `downbeat.ts exclusive` as `node` runs it from `pluginRoot` for `role`, through the `--` that precedes the command. */
export function exclusivePrefix(node: string, pluginRoot: string, role: string): string {
  return shellWords(node, '--import', join(pluginRoot, 'scripts/node_modules/tsx/dist/loader.mjs'), join(pluginRoot, 'scripts/downbeat.ts'), 'exclusive', '--role', role, '--')
}

/** The wrapper prefix /review's SDK workers run vitest behind: this process's node and plugin root, for `role`. */
export function sdkExclusivePrefix(role: string): string {
  return exclusivePrefix(process.execPath, RUNNING_PLUGIN_ROOT, role)
}

// The Bash tool's largest timeout; a call that reaches it is moved to the background and keeps running.
const BASH_MAX_TIMEOUT_MS = 600000

/** The worker instruction to run vitest behind `prefix`, an exclusivePrefix, from its first vitest call. */
export function vitestLine(prefix: string): string {
  return `VITEST: from your first vitest call, run it as \`${prefix} bash -c '<command>'\`, with the vitest command in place of <command> and each ' in it written as '\\'', and give that Bash call a timeout of ${BASH_MAX_TIMEOUT_MS}.`
}

/** The VITEST line for /review's SDK workers, built from the inputs their tool guard names the wrapper with. */
export function sdkVitestLine(role: string): string {
  return vitestLine(sdkExclusivePrefix(role))
}

/** Why a Bash command that starts vitest outside the wrapper is denied; `wrapped` is that command run through the wrapper. */
export function unwrappedVitestReason(wrapped: string): string {
  return `vitest runs only under the host's vitest lock, which serializes it with gate checks and other vitest runs. Run \`${wrapped}\` instead: it waits up to ${EXCLUSIVE_DEFAULT_WAIT_SECONDS} s for the lock (\`--wait <seconds>\` before \`--\`, at most ${EXCLUSIVE_MAX_WAIT_SECONDS}), runs the command in this directory and exits with its status. Exit ${EXCLUSIVE_WAIT_EXPIRED_EXIT} means the lock stayed busy: retry in a minute or run a narrower test. Give that Bash call a timeout of ${BASH_MAX_TIMEOUT_MS}. Waiting and running share one limit of ${EXCLUSIVE_DEFAULT_LIMIT_SECONDS} s, which ${EXCLUSIVE_LIMIT_VARIABLE}=<seconds> before the command changes (1 to ${EXCLUSIVE_MAX_LIMIT_SECONDS}); at the limit the wrapper ends the command's process group and exits ${EXCLUSIVE_LIMIT_EXIT}. If the call is still moved to the background, wait for it to finish before running vitest again or calling complete.`
}

/** Whether `command`, typed in `cwd`, starts vitest other than through `downbeat.ts exclusive`, whose arguments the analysis does not follow. */
export function startsUnwrappedVitest(command: string, cwd: string): boolean {
  return analyzeBash(command, cwd).hits.length > 0
}

/** An MCP server name and the place that grants it: a plan role such as `stage 2 reviewer security`, or `request <id>`. */
export interface McpGrant { name: string; source: string }

const GRANT_RULE = 'an omitted or empty mcp grants no server; a named server needs an mcp.grantable entry and a catalog entry'

/** Thrown by grantedMcpServers; `refused` holds the first grant of each name the configuration does not grant. */
export class McpGrantRefusal extends Error {
  constructor(readonly refused: readonly McpGrant[]) {
    super(refusalMessage(refused))
  }
}

function refusalMessage(refused: readonly McpGrant[]): string {
  const subject = refused.length === 1 ? `MCP server ${describeGrants(refused)} is` : `MCP servers ${describeGrants(refused)} are`
  return `${subject} not granted by this configuration: ${GRANT_RULE}`
}

/** Each grant as `<name> (<source>)`, comma-separated. */
export function describeGrants(grants: readonly McpGrant[]): string {
  return grants.map(grant => `${grant.name} (${grant.source})`).join(', ')
}

/** Every server a plan's roles name, each with its role; an omitted mcp grants none. */
export function planMcpGrants(plan: Plan): McpGrant[] {
  const granted = (source: string, mcp: string[] | undefined): McpGrant[] => (mcp ?? []).map(name => ({ name, source }))
  return [
    ...granted('core reviewer', plan.coreReviewer.mcp),
    ...plan.stages.flatMap(stage => [
      ...granted(`stage ${stage.id} implementer`, stage.implementer.mcp),
      ...stage.reviewers.flatMap(reviewer => granted(`stage ${stage.id} reviewer ${reviewer.role}`, reviewer.mcp)),
    ]),
    ...(plan.integration?.reviewers.flatMap(reviewer => granted(`integration reviewer ${reviewer.role}`, reviewer.mcp)) ?? []),
  ]
}

/** Every server a request's dispatch names, each with the request as its source. */
export function requestMcpGrants(requestId: string, dispatch: Pick<Dispatch, 'mcp'>): McpGrant[] {
  return dispatch.mcp.map(name => ({ name, source: `request ${requestId}` }))
}

function firstGrantOfEachName(grants: readonly McpGrant[]): McpGrant[] {
  const first = new Map<string, McpGrant>()
  for (const grant of grants) if (!first.has(grant.name)) first.set(grant.name, grant)
  return [...first.values()]
}

/** The `mcp` block of the runtime configuration, or a function that loads it once a grant needs it. */
export type McpConfiguration = RuntimeConfig['mcp'] | (() => RuntimeConfig['mcp'])

/**
 * The configuration of each distinct server `grants` name, from the `mcp` block of the runtime configuration. With no
 * grant it reads no configuration.
 * @throws McpGrantRefusal naming every server missing from `mcp.grantable` or from its catalog, with its first source.
 */
export function grantedMcpServers(grants: readonly McpGrant[], configuration: McpConfiguration): Record<string, McpServerConfig> {
  const distinct = firstGrantOfEachName(grants)
  if (!distinct.length) return {}
  const mcp = typeof configuration === 'function' ? configuration() : configuration
  const grantable = mcp?.grantable ?? []
  const catalog = mcp?.catalog ?? {}
  const refused = distinct.filter(grant => !grantable.includes(grant.name) || !Object.hasOwn(catalog, grant.name))
  if (refused.length) throw new McpGrantRefusal(refused)
  return Object.fromEntries(distinct.map(grant => [grant.name, parseMcpConfig(catalog[grant.name])]))
}

/** The start of the deny reason for a call whose path guard failed to load or threw. */
export const PATH_GUARD_FAILED = 'The worker path guard failed, so it refused this call.'

/**
 * What the path guard protects for a worker: the Claude Code install found from `environment` together with the
 * `recordedInstall` paths found earlier, `profileDirs` and `pluginRoot`. HOME's own profiles are added when a call is
 * judged.
 */
export function workerProtectedRoots(pluginRoot: string, profileDirs: readonly string[], environment: NodeJS.ProcessEnv = process.env, recordedInstall: readonly string[] = []): ProtectedRoots {
  return { install: claudeInstallRoots(environment, recordedInstall), profile: profileDirs.map(directory => resolve(directory)), plugin: [resolve(pluginRoot)] }
}

function guardedPathDenial(call: GuardedCall): string | undefined {
  try { return protectedPathDenial(call) } catch (error) {
    return `${PATH_GUARD_FAILED} ${error instanceof Error ? error.message : String(error)}`
  }
}

/** The SDK worker's PreToolUse hook; `environment` supplies HOME, CLAUDE_CONFIG_DIR and the install the path guard protects. */
export function toolGuard(request: Dispatch, environment: NodeJS.ProcessEnv = process.env): HookCallback {
  const builtins = request.role === 'implementer' ? WRITE_TOOLS : READ_TOOLS
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })
  let roots: ProtectedRoots | undefined
  const loadRoots = () => roots ??= workerProtectedRoots(RUNNING_PLUGIN_ROOT, environment.CLAUDE_CONFIG_DIR ? [environment.CLAUDE_CONFIG_DIR] : [], environment)
  const wrapper = sdkExclusivePrefix(request.role)
  return async input => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const tool = input.tool_name
    const allowed = tool === 'StructuredOutput' || builtins.includes(tool) || request.mcp.some(server => tool.startsWith(`mcp__${server}__`))
    if (!allowed) return deny(`Tool ${tool} is outside this role's explicit grants`)
    const command = tool === 'Bash' ? String((input.tool_input as { command?: unknown } | undefined)?.command ?? '') : ''
    if (tool === 'Bash' && TREE_REWRITE.test(command)) return deny(TREE_REWRITE_REASON)
    const cwd = isAbsolute(input.cwd) ? input.cwd : request.worktree
    const protectedPath = guardedPathDenial({ tool, input: input.tool_input, cwd, home: environment.HOME, loadRoots, exclusivePrefix: wrapper, env: environment })
    if (protectedPath) return deny(protectedPath)
    if (tool === 'Bash' && startsUnwrappedVitest(command, cwd)) return deny(unwrappedVitestReason(`${wrapper} bash -c ${shellWords(command)}`))
    return {}
  }
}

export function workerServers(request: Dispatch, catalog: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  return Object.fromEntries(request.mcp.map((name): [string, McpServerConfig] => {
    if (!Object.hasOwn(catalog, name)) throw new Error(`No MCP configuration for ${name}`)
    return [name, catalog[name]]
  }))
}

export function workerTools(request: Dispatch): string[] {
  return [...(request.role === 'implementer' ? WRITE_TOOLS : READ_TOOLS), ...request.mcp.map(name => `mcp__${name}__*`)]
}

export function workerPrompt(pluginRoot: string, request: Dispatch, profileDir?: string, options: { projectInstructions?: boolean } = {}): string {
  const sources = [join(pluginRoot, 'runtime', 'engineering.md'), join(pluginRoot, 'runtime', request.role === 'implementer' ? 'implementer.md' : 'reviewer.md')]
  const guide = join(pluginRoot, 'runtime', 'specialists', `${request.role}.md`)
  if (request.role !== 'implementer' && request.roleGuide !== false && existsSync(guide)) sources.push(guide)
  if (request.role === 'implementer' && (request.controller?.round || request.controller?.generation)) sources.push(join(pluginRoot, 'runtime', 'implementer-repair.md'))
  if (request.files?.some(file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file))) sources.push(join(pluginRoot, 'runtime', 'conventions', 'javascript-typescript.md'))
  const conventions = profileDir ? join(profileDir, 'code-conventions.md') : undefined
  if (conventions && isFile(conventions)) sources.push(conventions)
  const instructions = sources.map(path => `INSTRUCTION SOURCE: ${path}\n${readFileSync(path, 'utf8').trim()}`).join('\n\n')
  const project = options.projectInstructions ? projectInstructions(request.worktree) : ''
  const mcp = request.mcp.length ? `Before reporting completion, execute a relevant read-only tool from every granted MCP server (${request.mcp.join(', ')}). Completion requires successful scoped tool receipts. If a required server is unavailable, return complete:false with the concrete error.` : ''
  return [instructions, project, mcp, request.prompt].filter(Boolean).join('\n\n')
}

const IMPORT_HOPS = 4
const IMPORT = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n((?:.*\r?\n)*?)---[ \t]*(?:\r?\n|$)/
const INSTRUCTION_BYTES = 4 * 1024 * 1024

// Workers run with omitClaudeMd, which drops the root instruction files and the unscoped rules; nested CLAUDE.md files
// and path-scoped rules still load when a worker touches their scope. Imports follow Claude Code: none inside code,
// four hops past the root file. Only files inside the worktree are embedded, so personal files stay out of workers.
function projectInstructions(worktree: string): string {
  const claudeFiles = [join(worktree, 'CLAUDE.md'), join(worktree, '.claude', 'CLAUDE.md')].filter(isFile)
  const roots = claudeFiles.length ? claudeFiles : [join(worktree, 'AGENTS.md')].filter(isFile)
  const inside = insideWorktree(worktree)
  const seen = new Set(roots.map(realPath))
  const blocks: string[] = []
  const embed = (path: string, text: string, hops: number, importer?: string) => {
    blocks.push(`PROJECT INSTRUCTION SOURCE: ${path}${importer ? ` (imported by ${importer})` : ''}\n${text.trim()}`)
    if (hops === IMPORT_HOPS) return
    for (const token of importTokens(text)) {
      const target = resolve(dirname(path), token.startsWith('~/') ? join(homedir(), token.slice(2)) : token)
      if (!isFile(target) || seen.has(realPath(target))) continue
      seen.add(realPath(target))
      if (!inside(target)) { blocks.push(`PROJECT INSTRUCTION SOURCE: ${token} not embedded (outside the worktree)`); continue }
      const imported = instructionText(target)
      if (imported !== undefined) embed(target, imported, hops + 1, path)
    }
  }
  for (const path of roots) {
    if (!inside(path)) { blocks.push(`PROJECT INSTRUCTION SOURCE: ${path} not embedded (outside the worktree)`); continue }
    const text = instructionText(path)
    if (text !== undefined) embed(path, text, 0)
  }
  for (const path of ruleFiles(worktree)) {
    const body = seen.has(realPath(path)) ? undefined : unscopedRule(instructionText(path))
    if (body === undefined) continue
    seen.add(realPath(path))
    blocks.push(inside(path) ? `PROJECT INSTRUCTION SOURCE: ${path}\n${body.trim()}` : `PROJECT INSTRUCTION SOURCE: ${path} not embedded (outside the worktree)`)
  }
  return blocks.length ? blocks.join('\n\n') : `PROJECT INSTRUCTIONS: none at ${worktree}`
}

// `@path` tokens as Claude Code reads them: a fragment is dropped, `\ ` escapes a space, and fenced code, code spans
// and HTML comments are skipped.
function importTokens(text: string): string[] {
  const lines: string[] = []
  let fence: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
    } else if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) fence = marker[1]
    else lines.push(line)
  }
  const prose = lines.join('\n').replace(/<!--[\s\S]*?-->/g, ' ').replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')
  return [...prose.matchAll(IMPORT)].map(match => match[1].split('#')[0].replaceAll('\\ ', ' ')).filter(token => token !== '/' && /^(?:~\/|\/|[\w.-])/.test(token))
}

// Every .md file below .claude/rules, ordered by its path there.
function ruleFiles(worktree: string): string[] {
  const directory = join(worktree, '.claude', 'rules')
  const files: string[] = []
  const visited = new Set<string>()
  const walk = (current: string) => {
    let names: string[]
    try { names = visited.has(realPath(current)) ? [] : readdirSync(current) } catch { return }
    visited.add(realPath(current))
    for (const name of names) {
      const path = join(current, name)
      const stat = pathStat(path)
      if (stat?.isDirectory()) walk(path)
      else if (stat?.isFile() && name.endsWith('.md')) files.push(path)
    }
  }
  if (pathStat(directory)?.isDirectory()) walk(directory)
  return files.map(path => [relative(directory, path), path]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, path]) => path)
}

// A rule's body without its frontmatter, or nothing for a rule scoped by `paths`. Frontmatter that does not parse
// scopes nothing, as in Claude Code.
function unscopedRule(text: string | undefined): string | undefined {
  const match = text === undefined ? null : FRONTMATTER.exec(text)
  if (!text || !match) return text
  let meta: unknown
  try { meta = parseYaml(match[1]) } catch { meta = undefined }
  return typeof meta === 'object' && meta !== null && Object.hasOwn(meta, 'paths') ? undefined : text.slice(match[0].length)
}

// Claude Code skips an instruction file over 4 MiB; a binary or unreadable file is no instruction either.
function instructionText(path: string): string | undefined {
  if ((pathStat(path)?.size ?? Infinity) > INSTRUCTION_BYTES) return undefined
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return undefined }
  return text.includes('\0') ? undefined : text
}

function insideWorktree(worktree: string): (path: string) => boolean {
  const root = realPath(worktree)
  return path => {
    const rest = relative(root, realPath(path))
    return !isAbsolute(rest) && rest.split(sep)[0] !== '..'
  }
}

function realPath(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function isFile(path: string): boolean {
  return pathStat(path)?.isFile() === true
}

// A path that cannot be resolved (too long, a symlink loop, no permission) is skipped like a missing one.
function pathStat(path: string): Stats | undefined {
  try { return statSync(path, { throwIfNoEntry: false }) } catch { return undefined }
}

export function workerDiscipline(pluginRoot: string): string {
  return readFileSync(join(pluginRoot, 'runtime', 'worker-discipline.md'), 'utf8')
}

export function childOptions(request: Dispatch, catalog: Record<string, McpServerConfig>, abortController: AbortController): Options {
  return {
    cwd: request.worktree, model: request.model, effort: request.effort,
    tools: request.role === 'implementer' ? WRITE_TOOLS : READ_TOOLS,
    allowedTools: workerTools(request),
    disallowedTools: ['Agent', 'Task', 'Workflow', 'SendMessage'],
    settingSources: ['project'], strictMcpConfig: true, mcpServers: workerServers(request, catalog),
    env: workerEnvironment(),
    permissionMode: 'acceptEdits', abortController, maxTurns: WORKER_MAX_TURNS,
    hooks: { PreToolUse: [{ hooks: [toolGuard(request)] }] },
    outputFormat: { type: 'json_schema', schema: request.role === 'implementer' ? IMPLEMENTATION_SCHEMA : REVIEW_SCHEMA },
  }
}

// The parent session's own entrypoint and binary path would otherwise describe the child to itself.
function workerEnvironment(): NodeJS.ProcessEnv {
  const { CLAUDE_CODE_ENTRYPOINT: _entrypoint, CLAUDE_CODE_EXECPATH: _executable, ...inherited } = process.env
  return { ...inherited, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
}

// Probing runs each candidate binary, so a process resolves the executable once. An update can remove the
// release it found during a long review; the lookup then repeats before the next job starts.
let installedExecutable: { value: ClaudeExecutable | undefined } | undefined

export function sdkExecutable(): ClaudeExecutable | undefined {
  if (installedExecutable?.value && !existsSync(installedExecutable.value.path)) installedExecutable = undefined
  installedExecutable ??= { value: claudeExecutable() }
  return installedExecutable.value
}

export function parseMcpConfig(value: unknown): McpServerConfig {
  if (typeof value !== 'object' || value === null) throw new Error('MCP configuration must be an object')
  if ('url' in value && typeof value.url === 'string' && 'type' in value && (value.type === 'http' || value.type === 'sse')) {
    const url = new URL(value.url)
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('MCP URL must use HTTP(S)')
    if ('headers' in value) {
      if (typeof value.headers !== 'object' || value.headers === null || Object.values(value.headers).some(header => typeof header !== 'string')) throw new Error('MCP headers must be strings')
      return { type: value.type, url: value.url, headers: Object.fromEntries(Object.entries(value.headers).map(([key, header]) => [key, String(header)])) }
    }
    return { type: value.type, url: value.url }
  }
  if ('command' in value && typeof value.command === 'string' && value.command.length > 0) {
    const args = 'args' in value ? value.args : []
    if (!Array.isArray(args) || !args.every((argument): argument is string => typeof argument === 'string')) throw new Error('MCP args must be strings')
    const env = 'env' in value ? value.env : {}
    if (typeof env !== 'object' || env === null || Object.values(env).some(item => typeof item !== 'string')) throw new Error('MCP environment values must be strings')
    return { type: 'stdio', command: value.command, args, env: Object.fromEntries(Object.entries(env).map(([key, item]) => [key, String(item)])) }
  }
  throw new Error('MCP configuration needs a stdio command or HTTP(S) URL')
}

/**
 * The servers of `configured` whose entry in `recorded` is missing, malformed or different, both sides read through
 * parseMcpConfig. Servers `recorded` holds beyond `configured` are not compared.
 */
export function mismatchedMcpServers(recorded: Readonly<Record<string, unknown>> | undefined, configured: Readonly<Record<string, McpServerConfig>>): string[] {
  return Object.keys(configured).filter(name => {
    const entry = recorded && Object.hasOwn(recorded, name) ? parsedMcpConfigOrUndefined(recorded[name]) : undefined
    return entry === undefined || !isDeepStrictEqual(entry, parseMcpConfig(configured[name]))
  })
}

// An entry parseMcpConfig rejects is no server configuration at all.
function parsedMcpConfigOrUndefined(value: unknown): McpServerConfig | undefined {
  try { return parseMcpConfig(value) } catch { return undefined }
}

/** A catalog entry that does not pin its server to one release. */
export interface McpPinViolation { server: string; reason: string }

const PINNING_RUNNER = 'npx'
const EXACT_PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@\d+\.\d+\.\d+$/

/**
 * Each catalog entry whose server release is not fixed. An HTTP or SSE entry names no package. A stdio entry passes
 * only when it runs npx and its first argument that is not an option is an exact `name@x.y.z` spec; any other command
 * is rejected, since its version cannot be read.
 */
export function unpinnedMcpServers(catalog: Readonly<Record<string, unknown>>): McpPinViolation[] {
  return Object.entries(catalog).flatMap(([server, entry]) => {
    const reason = pinViolation(entry)
    return reason === undefined ? [] : [{ server, reason }]
  })
}

function pinViolation(entry: unknown): string | undefined {
  const config = parsedMcpConfigOrUndefined(entry)
  if (config === undefined) return 'it is not an MCP server configuration'
  if (!('command' in config)) return undefined
  if (basename(config.command) !== PINNING_RUNNER) return `it runs ${config.command}, whose package version cannot be read; run the server through ${PINNING_RUNNER} with an exact name@x.y.z spec`
  const spec = config.args?.find(argument => !argument.startsWith('-'))
  if (spec === undefined) return `${PINNING_RUNNER} names no package`
  return EXACT_PACKAGE_SPEC.test(spec) ? undefined : `${PINNING_RUNNER} runs ${spec}, which is not an exact name@x.y.z spec`
}
