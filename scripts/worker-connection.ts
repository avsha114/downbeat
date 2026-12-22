import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { Ajv } from 'ajv'
import { Ajv2019 } from 'ajv/dist/2019.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { writeAtomicFile } from './atomic-file.js'
import { completeWorker, readRequest, startWorker, type Request } from './workflow.js'
import { INSTRUCTIONS_END, McpGrantRefusal, grantedMcpServers, mismatchedMcpServers, requestMcpGrants, workerPrompt, workerTools } from './transport.js'
import { configuredRunMcp, status } from './runner.js'
import { IMPLEMENTATION_SCHEMA } from './implementation.js'
import { CHECKS_AT_COMPLETE, isHandInRequest } from './hand-in.js'
import { REVIEW_SCHEMA } from './review.js'

// A server's tool schemas name their JSON Schema dialect; the default validator loads only draft-07's meta-schema.
function argumentValidator(schema: Tool['inputSchema']) {
  const dialect = typeof schema.$schema === 'string' ? schema.$schema.replace(/#$/, '') : undefined
  if (dialect === 'https://json-schema.org/draft/2020-12/schema') return new Ajv2020({ strict: false })
  if (dialect === 'https://json-schema.org/draft/2019-09/schema') return new Ajv2019({ strict: false })
  return new Ajv({ strict: false })
}

const GIT_READ_TIMEOUT_MS = 10_000
const ERROR_LINE_LIMIT = 200
const SHORT_COMMIT_LENGTH = 12

/**
 * The paragraph that opens a worker's bind instructions: the worktree, its checked-out branch, and that the git status
 * shown at session start describes the parent session's checkout. Never throws; a branch it cannot read is named so.
 */
export function checkoutNotice(worktree: string): string {
  return `YOUR CHECKOUT: worktree ${worktree}, branch ${checkedOutBranch(worktree)}. The git status Claude Code showed when this session started (branch, status, recent commits) describes the checkout the parent session started in, not this worktree; read git state only with \`git -C ${worktree}\`.`
}

// Both git reads share one timeout, so the notice never delays a bind by more than that.
function checkedOutBranch(worktree: string): string {
  const deadline = Date.now() + GIT_READ_TIMEOUT_MS
  const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.max(1, deadline - Date.now()) }).trim()
  try { return git('symbolic-ref', '--quiet', '--short', 'HEAD') }
  catch (branchError) {
    try { return `none (detached HEAD at ${git('rev-parse', '--verify', '--quiet', 'HEAD').slice(0, SHORT_COMMIT_LENGTH)})` }
    catch { return `unknown (${firstErrorLine(branchError)})` }
  }
}

/** The bind line naming the request's own scratch directory, inside the session scratchpad the worker's system prompt names. */
export function scratchLine(requestId: string): string {
  return `SCRATCH: put temporary files in downbeat-${requestId}/ inside the session scratchpad your system prompt names, creating that directory on first use and never writing in the scratchpad's root. If your system prompt names no scratchpad, use a directory from \`mktemp -d\`.`
}

/**
 * The instructions bind returns for `request`: the checkout notice, the SCRATCH line, for a hand-in request the CHECKS AT
 * COMPLETE line, then the worker prompt and the end marker.
 */
export function bindInstructions(pluginRoot: string, profileDir: string, request: Request): string {
  const handInLines = isHandInRequest(request) ? [CHECKS_AT_COMPLETE] : []
  const prompt = workerPrompt(pluginRoot, request.dispatch, profileDir, { projectInstructions: true })
  return [checkoutNotice(request.dispatch.worktree), scratchLine(request.id), ...handInLines, prompt, INSTRUCTIONS_END].join('\n\n')
}

type BindRefusal = (request: Request, reason: string) => Error

/**
 * The configured entry of each server the request grants, after each one it recorded was compared with it. A grant reads
 * the configuration through the request's controller run; no grant reads none.
 * @throws the Error `refuse` builds, naming each server whose recorded entry the configuration no longer grants or holds.
 */
function confirmedMcpServers(request: Request, pluginRoot: string, profileDir: string, refuse: BindRefusal): Record<string, McpServerConfig> {
  const scope = request.dispatch.controller
  const configuration = () => {
    if (!scope) throw refuse(request, `it grants MCP servers (${request.dispatch.mcp.join(', ')}) but names no controller run whose configuration could confirm them`)
    return configuredRunMcp(status(scope.runDir), pluginRoot, profileDir)
  }
  let configured: Record<string, McpServerConfig>
  try { configured = grantedMcpServers(requestMcpGrants(request.id, request.dispatch), configuration) }
  catch (error) {
    if (error instanceof McpGrantRefusal) throw refuse(request, error.message)
    throw error
  }
  const mismatched = mismatchedMcpServers(request.catalog, configured)
  if (mismatched.length) throw refuse(request, mismatchReason(mismatched))
  return configured
}

/**
 * The servers to start for `claimed`, the request as read after this worker claimed it, whose entries no pass rewrites
 * any more. They are `confirmed` unless a pass rewrote them after bind compared them, and then they are compared with the
 * configuration again.
 * @throws Error naming the recovery when a rewritten entry no longer matches the configuration.
 */
function claimedMcpServers(claimed: Request, confirmed: Record<string, McpServerConfig>, pluginRoot: string, profileDir: string): Record<string, McpServerConfig> {
  if (!mismatchedMcpServers(claimed.catalog, confirmed).length) return confirmed
  return confirmedMcpServers(claimed, pluginRoot, profileDir, claimedRefusal)
}

function mismatchReason(servers: readonly string[]): string {
  const subject = servers.length === 1 ? `the entry it records for MCP server ${servers[0]} differs` : `the entries it records for MCP servers ${servers.join(', ')} differ`
  return `${subject} from this configuration's`
}

function unstartedRefusal(request: Request, reason: string): Error {
  const scope = request.dispatch.controller
  const recovery = scope ? ` It stays unstarted: run \`downbeat.ts reconcile ${scope.runDir} ${scope.stage}\` so the stage dispatches again under this configuration, or restore the configuration it recorded and bind again.` : ''
  return new Error(`Request ${request.id} was not started: ${reason}.${recovery}`)
}

function claimedRefusal(request: Request, reason: string): Error {
  const scope = request.dispatch.controller
  const recovery = scope ? ` Once this worker has stopped, run \`downbeat.ts reconcile ${scope.runDir} ${scope.stage}\` so the stage dispatches again under this configuration.` : ''
  return new Error(`Request ${request.id} was claimed but started no server: a pass rewrote its MCP entries while it was binding, and ${reason}.${recovery}`)
}

function firstErrorLine(error: unknown): string {
  const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : ''
  const message = error instanceof Error ? error.message : String(error)
  const line = [stderr, message].flatMap(text => text.split('\n')).map(text => text.trim()).find(Boolean) ?? 'no error message'
  return line.slice(0, ERROR_LINE_LIMIT)
}

export class WorkerConnection {
  private path?: string
  private request?: Request
  private finished = false
  private clients = new Map<string, Client>()
  private tools = new Map<string, Tool>()
  constructor(private pluginRoot: string, private profileDir: string, private role: string) {}

  async bind(path: string) {
    if (this.path) throw new Error('This worker is already bound to a request')
    const request = readRequest(path)
    if ((request.dispatch.role === 'implementer' ? 'implementer' : 'reviewer') !== this.role) throw new Error('Request does not match worker role')
    if (existsSync(`${path}.cancelled`)) throw new Error('Request was superseded')
    // Confirming the servers and composing every instruction source come before the request is claimed, so a refusal or
    // a failed read leaves it retryable. Worker definitions omit CLAUDE.md files, so the stage worktree's project
    // instructions are embedded here.
    const confirmed = confirmedMcpServers(request, this.pluginRoot, this.profileDir, unstartedRefusal)
    const instructions = bindInstructions(this.pluginRoot, this.profileDir, request)
    startWorker(path)
    this.path = path
    // The binding process polls for the lease and parses it as soon as it exists, so it must never appear half written.
    // startWorker's exclusive claim already leaves this process its only writer.
    writeAtomicFile(`${path}.lease`, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    const claimed = readRequest(path)
    this.request = claimed
    const servers = claimedMcpServers(claimed, confirmed, this.pluginRoot, this.profileDir)
    const identities: Array<{ server: string; pid?: number | null }> = []
    try {
      for (const [name, config] of Object.entries(servers)) {
        const client = new Client({ name: 'downbeat-worker', version: '1.0.0' })
        this.clients.set(name, client)
        const transport = !('type' in config) || config.type === 'stdio'
          ? new StdioClientTransport({ command: config.command, args: config.args, cwd: request.dispatch.worktree, env: { ...Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined)), ...config.env }, stderr: 'pipe' })
          : config.type === 'http' ? new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } })
          : config.type === 'sse' ? new SSEClientTransport(new URL(config.url), { requestInit: { headers: config.headers } })
          : undefined
        if (!transport) throw new Error(`Unsupported scoped MCP transport for ${name}`)
        if (transport instanceof StdioClientTransport) transport.stderr?.on('data', chunk => appendFileSync(`${path}.mcp-${name}.log`, chunk, { mode: 0o600 }))
        await client.connect(transport, { timeout: 30000 })
        identities.push({ server: name, ...(transport instanceof StdioClientTransport ? { pid: transport.pid } : {}) })
        const allowed = workerTools(request.dispatch)
        let cursor: string | undefined
        do {
          const page = await client.listTools({ cursor })
          for (const tool of page.tools) if (allowed.includes(`mcp__${name}__${tool.name}`) || allowed.includes(`mcp__${name}__*`)) this.tools.set(`${name}/${tool.name}`, tool)
          cursor = page.nextCursor
        } while (cursor)
      }
      return { request: request.id, worktree: request.dispatch.worktree, processes: identities, instructions, resultSchema: request.dispatch.role === 'implementer' ? IMPLEMENTATION_SCHEMA : REVIEW_SCHEMA, tools: [...this.tools].map(([name, tool]) => ({ name, description: tool.description, inputSchema: tool.inputSchema })) }
    } catch (error) {
      await this.closeClients()
      throw error
    }
  }

  private bound() {
    if (!this.path || !this.request || this.finished || existsSync(`${this.path}.cancelled`)) throw new Error('Worker is unbound, completed or superseded')
    return { path: this.path, request: this.request }
  }
  async call(name: string, args: Record<string, unknown>) {
    const { path } = this.bound()
    const tool = this.tools.get(name)
    if (!tool) throw new Error(`Tool ${name} is outside this request's grants`)
    if (!argumentValidator(tool.inputSchema).validate(tool.inputSchema, args)) throw new Error(`Invalid arguments for ${name}`)
    const server = name.slice(0, name.indexOf('/'))
    const result = await this.clients.get(server)!.callTool({ name: tool.name, arguments: args }, undefined, { timeout: 120000 })
    if (!result.isError) writeFileSync(`${path}.mcp-${server}`, JSON.stringify({ tool: name }), { mode: 0o600 })
    return result
  }
  complete(result: unknown) {
    const { path } = this.bound()
    const receipt = completeWorker(path, JSON.stringify(result))
    this.finished = true
    return receipt
  }
  private async closeClients() { await Promise.allSettled([...this.clients.values()].map(client => client.close())); this.clients.clear() }
  async close() {
    await this.closeClients()
    if (this.path) writeFileSync(`${this.path}.ended`, JSON.stringify({ pid: process.pid, completed: this.finished }), { mode: 0o600 })
  }
}
