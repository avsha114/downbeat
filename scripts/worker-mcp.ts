import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type ServerNotification, type ServerRequest } from '@modelcontextprotocol/sdk/types.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IMPLEMENTATION_SCHEMA } from './implementation.js'
import { REVIEW_SCHEMA } from './review.js'
import { NOTHING_SAVED } from './hand-in.js'
import { bindSupervisedWorker, callSupervisedWorker } from './worker-owner.js'

const [role, profileDir] = process.argv.slice(2)
if (!['implementer', 'reviewer'].includes(role) || !profileDir) throw new Error('Expected worker role and profile directory')
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PROGRESS_INTERVAL_MS = 60_000
const progressIntervalMs = positiveInteger(process.env.DOWNBEAT_WORKER_PROGRESS_INTERVAL_MS) ?? DEFAULT_PROGRESS_INTERVAL_MS

function positiveInteger(value: string | undefined): number | undefined {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

// Claude Code aborts a tool call that sends neither a result nor a progress notification for
// CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT, and `complete`, or a `bind` that returns a completed request's continuation,
// lasts as long as the stage's checks and their waits.
async function reportingProgress<T>(extra: Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, '_meta' | 'sendNotification' | 'signal'>, toolName: 'bind' | 'complete', work: Promise<T>): Promise<T> {
  const progressToken = extra._meta?.progressToken
  if (progressToken === undefined) return work
  let progress = 0
  const timer = setInterval(() => {
    progress += 1
    void extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress, message: `${toolName} is still running or waiting for the stage checks` } })
      .catch(error => {
        clearInterval(timer)
        process.stderr.write(`downbeat worker: progress notification failed, so no more are sent for this call: ${error instanceof Error ? error.message : String(error)}\n`)
      })
  }, progressIntervalMs)
  const stopReporting = () => clearInterval(timer)
  extra.signal.addEventListener('abort', stopReporting, { once: true })
  try { return await work }
  finally {
    stopReporting()
    extra.signal.removeEventListener('abort', stopReporting)
  }
}

const server = new Server({ name: `downbeat-worker-${role}`, version: '2.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
  { name: 'bind', description: 'Start or reconnect to the owner of your assigned request. Returns its handle, instructions, worktree and granted tools. Keep the handle for every call.', inputSchema: { type: 'object', properties: { requestPath: { type: 'string' } }, required: ['requestPath'], additionalProperties: false } },
  { name: 'call', description: 'Call a granted upstream tool using your request handle and the server/tool name returned by bind.', inputSchema: { type: 'object', properties: { handle: { type: 'string' }, name: { type: 'string' }, arguments: { type: 'object' } }, required: ['handle', 'name', 'arguments'], additionalProperties: false } },
  { name: 'complete', description: `Persist your result and advance only this request. Workflow returns a controller continuation to copy unchanged into StructuredOutput. May wait for deterministic checks. For an implementer whose instructions carry CHECKS AT COMPLETE, the stage checks run before the result is saved, and a failing check is returned as an error with nothing saved. Use complete:false when partial or blocked. An identical retry after a saved result is safe; after an error whose first line contains ${NOTHING_SAVED}, another call runs the checks again.`, inputSchema: { type: 'object', properties: { handle: { type: 'string' }, result: role === 'implementer' ? IMPLEMENTATION_SCHEMA : REVIEW_SCHEMA }, required: ['handle', 'result'], additionalProperties: false } },
] }))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  try {
    const args = request.params.arguments ?? {}
    let result: unknown
    if (request.params.name === 'bind' && typeof args.requestPath === 'string') result = await reportingProgress(extra, 'bind', bindSupervisedWorker(pluginRoot, profileDir, role, resolve(args.requestPath)))
    else if (request.params.name === 'call' && typeof args.handle === 'string' && typeof args.name === 'string' && typeof args.arguments === 'object' && args.arguments !== null && !Array.isArray(args.arguments)) return await callSupervisedWorker(pluginRoot, profileDir, role, args.handle, 'call', args) as CallToolResult
    else if (request.params.name === 'complete' && typeof args.handle === 'string') result = await reportingProgress(extra, 'complete', callSupervisedWorker(pluginRoot, profileDir, role, args.handle, 'complete', args))
    else throw new Error('Invalid worker tool arguments')
    return { content: [{ type: 'text', text: JSON.stringify(result) }] }
  } catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } }
})
let closing = false
async function close() { if (closing) return; closing = true; await server.close() }
process.on('SIGTERM', () => { void close().finally(() => process.exit()) })
process.on('SIGINT', () => { void close().finally(() => process.exit()) })
process.stdin.on('end', () => { void close() })
await server.connect(new StdioServerTransport())
