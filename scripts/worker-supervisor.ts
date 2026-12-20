import { createServer, type Socket } from 'node:net'
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WorkerConnection } from './worker-connection.js'
import { fingerprint } from './workflow.js'
import { hasWorkerStopEvidence, newWorkerHandle, supervisorDirectory, type Supervisor } from './worker-owner.js'
import { writeAtomicFile } from './atomic-file.js'

const [role, profileDir, path] = process.argv.slice(2)
if (!['implementer', 'reviewer'].includes(role) || !profileDir || !path) throw new Error('Expected worker role, profile and request path')
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const worker = new WorkerConnection(pluginRoot, profileDir, role)
const handle = newWorkerHandle()
const directory = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'downbeat-'))
if (directory) chmodSync(directory, 0o700)
const endpoint = directory ? join(directory, 'worker.sock') : `\\\\.\\pipe\\downbeat-${handle}`
const record: Supervisor = { version: 1, handle, path, profileDir, role, endpoint, pid: process.pid }
const sockets = new Set<Socket>()
let closing: Promise<void> | undefined
let queue = Promise.resolve()
let bound: Awaited<ReturnType<WorkerConnection['bind']>>
const server = createServer(socket => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  socket.on('error', () => socket.destroy())
  socket.setEncoding('utf8')
  socket.setTimeout(150000, () => socket.destroy())
  let input = ''
  socket.on('data', chunk => {
    input += chunk
    if (input.length > 32 * 1024 * 1024) { socket.destroy(); return }
    if (!input.includes('\n')) return
    socket.removeAllListeners('data')
    queue = queue.then(async () => {
      let terminal = false
      try {
        const request = JSON.parse(input.slice(0, input.indexOf('\n')))
        if (request.handle !== handle) throw new Error('Invalid worker handle')
        if (closing) throw new Error('Worker owner is stopping')
        if (existsSync(`${path}.cancelled`)) throw new Error('Worker request was superseded')
        let result: unknown
        if (request.method === 'describe') result = { ...bound, handle, supervisorPid: process.pid }
        else if (request.method === 'call' && typeof request.args?.name === 'string' && request.args.arguments && typeof request.args.arguments === 'object' && !Array.isArray(request.args.arguments)) result = await worker.call(request.args.name, request.args.arguments)
        else if (request.method === 'complete') {
          // A save for a tree named by the caller, as a controller pass saving a recorded hand-in names it, is refused
          // once the worktree is another tree.
          if (typeof request.args?.tree === 'string' && fingerprint(bound.worktree) !== request.args.tree) throw new Error('Worktree changed since the result was handed in')
          result = worker.complete(request.args?.result); terminal = true
        }
        else if (request.method === 'stop') {
          if (!hasWorkerStopEvidence(record)) throw new Error('Stopping requires terminal worker evidence')
          result = { stopped: bound.request }; terminal = true
        } else throw new Error('Invalid supervisor operation')
        socket.end(`${JSON.stringify({ result })}\n`)
      } catch (error) { socket.end(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`) }
      if (terminal) await close()
    }).catch(error => { process.stderr.write(`${String(error)}\n`); void close() })
  })
})
// Age, MCP silence and adapter disconnects cannot establish that a coding worker stopped.
const lifecycle = setInterval(() => {
  if (existsSync(`${path}.cancelled`) || hasWorkerStopEvidence(record)) void close()
}, 1000)
function close() {
  closing ??= (async () => {
    clearInterval(lifecycle)
    server.close()
    await worker.close()
    for (const socket of sockets) socket.destroy()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })()
  return closing
}
process.on('SIGTERM', () => { void close() })
process.on('SIGINT', () => { void close() })
try {
  bound = await worker.bind(path)
  record.upstreams = bound.processes
  await new Promise<void>((ready, reject) => { server.once('error', reject); server.listen(endpoint, ready) })
  writeAtomicFile(join(supervisorDirectory(profileDir), `${handle}.json`), JSON.stringify(record))
  writeAtomicFile(`${path}.supervisor`, JSON.stringify(record))
} catch (error) { process.stderr.write(`${String(error)}\n`); await close(); process.exitCode = 1 }
