import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { parseUtcProcessStart, processStartedAt } from './lib/process.js'
import { nativeTransport } from './native.js'
import { retireInfraStops } from './infra-retry.js'
import { execute, prepare, reconcileRun } from './runner.js'
import { readRequest } from './workflow.js'
import { readSupervisor, stopSupervisedWorker, type Supervisor } from './worker-owner.js'
import { liveSession, stoppedWorkerHook, stopWorkerFromWorkflow } from './worker-lifecycle.js'
import { workerIdentity } from './worker-setup.js'

const plugin = resolve('..')
const CONFIG_FILE = 'orchestrate-plan.config.json'
const TEST_CATALOG = 'test-mcp-catalog.json'
const fixtureServer = { type: 'stdio' as const, command: process.execPath, args: [resolve('fixtures/mcp-server.mjs')], env: {} }
const staleFixtureServer = { ...fixtureServer, args: [...fixtureServer.args, '--stale'] }
const SUPERVISOR_CLOCK = resolve('fixtures/supervisor-clock.mjs')
/**
 * A copy of this plugin whose configuration grants the fixture server. The worker adapter and its supervisors read the
 * configuration of the plugin they run from, so the scripts are copied rather than linked; their packages are linked.
 */
function pluginGrantingFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-owner-plugin-'))
  for (const entry of readdirSync(plugin)) if (entry !== CONFIG_FILE && entry !== 'scripts') symlinkSync(join(plugin, entry), join(root, entry))
  cpSync(join(plugin, 'scripts'), join(root, 'scripts'), { recursive: true, filter: source => basename(source) !== 'node_modules' && !source.endsWith('.test.ts') })
  symlinkSync(join(plugin, 'scripts', 'node_modules'), join(root, 'scripts', 'node_modules'))
  const shipped = JSON.parse(readFileSync(join(plugin, CONFIG_FILE), 'utf8'))
  writeFileSync(join(root, TEST_CATALOG), JSON.stringify({ fixture: fixtureServer }))
  writeFileSync(join(root, CONFIG_FILE), JSON.stringify({ ...shipped, mcp: { catalog: TEST_CATALOG, grantable: ['fixture'] } }))
  return root
}
let grantingPlugin = ''
beforeAll(() => { grantingPlugin = pluginGrantingFixture() })
afterAll(() => { rmSync(grantingPlugin, { recursive: true, force: true }) })
const roots: string[] = []
const clients: Client[] = []
const owners: Supervisor[] = []
afterEach(async () => {
  await Promise.allSettled(owners.splice(0).map(owner => stopSupervisedWorker(owner, { kind: 'test-cleanup' })))
  await Promise.allSettled(clients.splice(0).map(client => client.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(engine: 'workflow' | 'serial' = 'workflow') {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-owner-')); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  const plan = fixturePlan(); plan.coreReviewer.mcp = ['fixture']; plan.stages[0].implementer.mcp = ['fixture']
  plan.stages.push({ ...structuredClone(plan.stages[0]), id: 'second', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'fixture')
  const profile = join(root, 'profile')
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  const catalog = { fixture: fixtureServer }
  const transport = nativeTransport(runDir, plugin, profile, catalog, engine)
  await execute(runDir, { transport, provision() {}, progress() {} })
  const paths = readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file))
  return { root, runDir, profile, paths, catalog }
}

/** `preload` is a module every process the adapter starts imports first, its worker supervisors included. */
async function adapter(profile: string, role = 'implementer', preload?: string) {
  const client = new Client({ name: 'shared-claude-fixture', version: '1' })
  clients.push(client)
  const env = preload ? {
    ...Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined)),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${JSON.stringify(preload)}`,
  } : undefined
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', resolve('node_modules/tsx/dist/loader.mjs'), join(grantingPlugin, 'scripts', 'worker-mcp.ts'), role, profile], stderr: 'pipe', env }))
  return client
}
function unpack(result: CallToolResult) {
  const text = result.content.find(block => block.type === 'text')
  if (result.isError || text?.type !== 'text') throw new Error(text?.type === 'text' ? text.text : 'Missing text')
  return JSON.parse(text.text)
}
async function bind(client: Client, profile: string, path: string, role = 'implementer') {
  const result = unpack(await client.callTool({ name: 'bind', arguments: { requestPath: path } }) as CallToolResult)
  if (!owners.some(owner => owner.handle === result.handle)) owners.push(readSupervisor(profile, role, result.handle))
  return result
}
async function identity(client: Client, handle: string) {
  return unpack(await client.callTool({ name: 'call', arguments: { handle, name: 'fixture/identity', arguments: {} } }) as CallToolResult)
}
async function ended(owner: Supervisor) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (existsSync(`${owner.path}.ended`)) return
    await delay(50)
  }
  throw new Error('Worker owner did not clean up')
}

it('isolates concurrent identical agents through ONE shared MCP adapter and survives adapter replacement', async () => {
  const task = await fixture()
  expect(new Set(task.paths.map(path => readRequest(path).agentType)).size).toBe(1)
  const client = await adapter(task.profile)
  const bound = await Promise.all(task.paths.map(path => bind(client, task.profile, path)))
  expect(new Set(bound.map(result => result.supervisorPid)).size).toBe(2)
  expect(new Set(bound.map(result => result.processes[0].pid)).size).toBe(2)
  for (const item of bound) expect(await identity(client, item.handle)).toEqual({ pid: item.processes[0].pid, cwd: item.worktree })
  await client.close()
  const replacement = await adapter(task.profile)
  for (const [index, item] of bound.entries()) {
    const restored = await bind(replacement, task.profile, task.paths[index])
    expect(restored.handle).toBe(item.handle)
    expect(restored.supervisorPid).toBe(item.supervisorPid)
    expect(await identity(replacement, item.handle)).toEqual({ pid: item.processes[0].pid, cwd: item.worktree })
  }
  const result = { complete: true, summary: 'Verified isolated worktree' }
  writeFileSync(join(bound[0].worktree, bound[0].worktree.endsWith('-second') ? 'two.txt' : 'value.txt'), '1\n')
  const continuation = unpack(await replacement.callTool({ name: 'complete', arguments: { handle: bound[0].handle, result } }) as CallToolResult)
  expect(continuation).toMatchObject({ completed: bound[0].request, status: 'next', next: { role: 'correctness', round: 0 } })
  await ended(readSupervisor(task.profile, 'implementer', bound[0].handle))
  expect(() => process.kill(bound[0].processes[0].pid, 0)).toThrow()
  expect(await identity(replacement, bound[1].handle)).toEqual({ pid: bound[1].processes[0].pid, cwd: bound[1].worktree })
  expect(unpack(await replacement.callTool({ name: 'complete', arguments: { handle: bound[0].handle, result } }) as CallToolResult)).toEqual(continuation)
  expect((await replacement.callTool({ name: 'complete', arguments: { handle: bound[0].handle, result: { ...result, summary: 'Different' } } })).isError).toBe(true)
  expect((await replacement.callTool({ name: 'call', arguments: { name: 'fixture/identity', arguments: {} } })).isError).toBe(true)
  expect((await replacement.callTool({ name: 'call', arguments: { handle: '0'.repeat(48), name: 'fixture/identity', arguments: {} } })).isError).toBe(true)
}, 30000)

it('keeps role and profile grants separate even when a handle is supplied explicitly', async () => {
  const task = await fixture('serial')
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  const reviewer = await adapter(task.profile, 'reviewer')
  expect((await reviewer.callTool({ name: 'bind', arguments: { requestPath: task.paths[0] } })).isError).toBe(true)
  expect((await reviewer.callTool({ name: 'call', arguments: { handle: bound.handle, name: 'fixture/identity', arguments: {} } })).isError).toBe(true)
  const other = await adapter(join(task.root, 'other-profile'))
  expect((await other.callTool({ name: 'call', arguments: { handle: bound.handle, name: 'fixture/identity', arguments: {} } })).isError).toBe(true)
  expect((await client.callTool({ name: 'call', arguments: { handle: bound.handle, name: 'fixture/identity', arguments: { unexpected: true } } })).isError).toBe(true)
  expect((await client.callTool({ name: 'call', arguments: { handle: bound.handle, name: 'retired-server/any_tool', arguments: {} } })).isError).toBe(true)
}, 30000)

it('keeps a quiet worker alive past an hour-long timer, including adapter loss, and accepts its result', async () => {
  const task = await fixture('serial')
  const client = await adapter(task.profile, 'implementer', SUPERVISOR_CLOCK)
  const bound = await bind(client, task.profile, task.paths[0])
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  await delay(1300)
  expect(existsSync(`${owner.path}.test-hour-elapsed`)).toBe(true)
  expect(existsSync(`${owner.path}.ended`)).toBe(false)
  expect(await identity(client, bound.handle)).toEqual({ pid: bound.processes[0].pid, cwd: bound.worktree })
  await client.close()
  await delay(1300)
  expect(existsSync(`${owner.path}.ended`)).toBe(false)
  const replacement = await adapter(task.profile, 'implementer', SUPERVISOR_CLOCK)
  const restored = await bind(replacement, task.profile, task.paths[0])
  expect(restored.handle).toBe(bound.handle)
  expect(restored.supervisorPid).toBe(bound.supervisorPid)
  const result = { complete: true, summary: 'Completed after a long quiet interval' }
  writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
  expect(unpack(await replacement.callTool({ name: 'complete', arguments: { handle: bound.handle, result } }) as CallToolResult)).toEqual({ completed: bound.request })
  await ended(owner)
  expect(JSON.parse(readFileSync(`${owner.path}.complete`, 'utf8')).result).toEqual(result)
  expect(() => process.kill(bound.processes[0].pid, 0)).toThrow()
}, 30000)

it('requires matching stop evidence and cleans up after a lost stop RPC without affecting a sibling', async () => {
  const task = await fixture()
  const client = await adapter(task.profile)
  const bound = await Promise.all(task.paths.map(path => bind(client, task.profile, path)))
  const owner = readSupervisor(task.profile, 'implementer', bound[0].handle)
  for (const evidence of ['{', JSON.stringify({ handle: bound[1].handle })]) {
    writeFileSync(`${owner.path}.worker-stopped`, evidence)
    await delay(1100)
    expect(existsSync(`${owner.path}.ended`)).toBe(false)
    expect(await identity(client, owner.handle)).toEqual({ pid: bound[0].processes[0].pid, cwd: bound[0].worktree })
  }
  await stopSupervisedWorker({ ...owner, endpoint: join(task.root, 'missing.sock') }, { kind: 'Workflow', evidencePath: 'verified-terminal-record' })
    .catch(error => { expect(error.code).toBe('ENOENT') })
  await ended(owner)
  expect(JSON.parse(readFileSync(`${owner.path}.ended`, 'utf8')).completed).toBe(false)
  expect(existsSync(`${owner.path}.complete`)).toBe(false)
  expect(() => process.kill(bound[0].processes[0].pid, 0)).toThrow()
  expect(await identity(client, bound[1].handle)).toEqual({ pid: bound[1].processes[0].pid, cwd: bound[1].worktree })
}, 30000)

it('closes a cancelled owner and its upstream clients', async () => {
  const task = await fixture('serial')
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  writeFileSync(`${owner.path}.cancelled`, JSON.stringify({ reason: 'Cancellation fixture' }))
  await ended(owner)
  expect(existsSync(`${owner.path}.complete`)).toBe(false)
  expect(() => process.kill(bound.processes[0].pid, 0)).toThrow()
}, 30000)

it('stops only the request proven by a SubagentStop transcript, recording its serving efforts, and preserves the sibling', async () => {
  const task = await fixture()
  const client = await adapter(task.profile)
  const bound = await Promise.all(task.paths.map(path => bind(client, task.profile, path)))
  const owner = readSupervisor(task.profile, 'implementer', bound[0].handle)
  const transcript = join(task.root, 'agent-fixture.jsonl')
  const server = `${workerIdentity(plugin, task.profile).server}_v2_implementer`
  writeFileSync(transcript, [
    { type: 'assistant', version: '2.1.285', effort: 'xhigh', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'bind-1', name: `mcp__${server}__bind`, input: { requestPath: owner.path } }] } },
    { type: 'user', version: '2.1.285', message: { content: [{ type: 'tool_result', tool_use_id: 'bind-1', content: [{ type: 'text', text: JSON.stringify(bound[0]) }] }] } },
    { type: 'assistant', version: '2.1.285', perTurnEffort: 'medium', effort: 'xhigh', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Working' }] } },
    { type: 'assistant', version: '2.1.285', perTurnEffort: null, effort: 'high', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done' }] } },
    { type: 'assistant', version: '2.1.285', effort: 'low', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API error' }] } },
  ].map(message => JSON.stringify(message)).join('\n'))
  await stoppedWorkerHook(task.profile, 'implementer', { hook_event_name: 'SubagentStop', agent_id: 'fixture', agent_transcript_path: transcript })
  await ended(owner)
  expect(JSON.parse(readFileSync(`${owner.path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'SubagentStop', models: ['claude-opus-5-5'], versions: ['2.1.285'], efforts: ['xhigh', 'medium', 'high'] })
  expect(await identity(client, bound[1].handle)).toEqual({ pid: bound[1].processes[0].pid, cwd: bound[1].worktree })
}, 30000)

it('stops the request whose bind result Claude Code saved to a plain-text file over the MCP token cap', async () => {
  const task = await fixture()
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  const transcript = join(task.root, 'agent-fixture.jsonl')
  const server = `${workerIdentity(plugin, task.profile).server}_v2_implementer`
  const write = (saved: string) => {
    mkdirSync(dirname(saved), { recursive: true }); writeFileSync(saved, JSON.stringify(bound))
    const content = `Error: result (77,323 characters across 1 line) exceeds maximum allowed tokens. Output has been saved to ${saved}.\nFormat: Plain text\n- For targeted searches (find a string): use grep on the file directly.\n`
    writeFileSync(transcript, [
      { type: 'assistant', version: '2.1.296', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'bind-1', name: `mcp__${server}__bind`, input: { requestPath: owner.path } }] } },
      { type: 'user', version: '2.1.296', message: { content: [{ type: 'tool_result', tool_use_id: 'bind-1', content }] } },
      { type: 'user', version: '2.1.296', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    ].map(message => JSON.stringify(message)).join('\n'))
  }
  const stop = () => stoppedWorkerHook(task.profile, 'implementer', { hook_event_name: 'SubagentStop', agent_id: 'fixture', agent_transcript_path: transcript })

  write(join(task.root, 'tool-results', 'mcp-another_server-bind-1791925420338.txt'))
  await stop()
  write(join(task.root, 'elsewhere', `mcp-${server}-bind-1791925420338.txt`))
  await stop()
  expect(existsSync(`${owner.path}.worker-stopped`)).toBe(false)

  write(join(task.root, 'tool-results', `mcp-${server}-bind-1791925420338.txt`))
  await stop()
  await ended(owner)
  expect(JSON.parse(readFileSync(`${owner.path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'SubagentStop', handle: bound.handle, versions: ['2.1.296'] })
}, 30000)

it('requires exact terminal evidence for recovery, then closes the owner before reconciliation', async () => {
  const task = await fixture('serial')
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  expect(() => reconcileRun(task.runDir, '1', 'Worker stopped')).toThrow('not proof')
  const evidence = join(task.profile, 'projects', 'p', 's', 'workflows', 'wf_x.json')
  mkdirSync(dirname(evidence), { recursive: true })
  const request = readRequest(task.paths[0])
  writeFileSync(evidence, JSON.stringify({ status: 'completed', workflowProgress: [{ type: 'workflow_agent', agentType: request.agentType, state: 'done', promptPreview: 'Another request' }] }))
  await expect(stopWorkerFromWorkflow(task.profile, task.paths[0], evidence)).rejects.toThrow('exact request')
  writeFileSync(evidence, JSON.stringify({ status: 'completed', workflowProgress: [{ type: 'workflow_agent', agentType: request.agentType, state: 'done', promptPreview: `Bind request ${task.paths[0]} with your scoped MCP bind tool` }] }))
  await stopWorkerFromWorkflow(task.profile, task.paths[0], evidence)
  await ended(owners[0])
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(bound.supervisorPid, 0); await delay(20) } catch { break }
  }
  expect(reconcileRun(task.runDir, '1', 'Worker stopped without a result').status).toBe('ready')
  expect((await client.callTool({ name: 'call', arguments: { handle: bound.handle, name: 'fixture/identity', arguments: {} } })).isError).toBe(true)
}, 30000)

const RECORD_ROUTE_REFUSAL = "give worker-stop the worker's own transcript instead"

function terminalRecordOf(requestPath: string) {
  return JSON.stringify({ status: 'completed', workflowProgress: [{ type: 'workflow_agent', state: 'done', promptPreview: `Bind request ${requestPath} with your scoped MCP bind tool` }] })
}

function writeFile(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content)
  return path
}

it('takes Workflow stop evidence only from a record at its real path in this profile and names the transcript route otherwise', async () => {
  const task = await fixture('serial')
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  const record = terminalRecordOf(task.paths[0])
  const realRoot = realpathSync(task.root)
  const workflows = join(task.profile, 'projects', 'p', 's', 'workflows')
  const accepted = writeFile(join(workflows, 'wf_x.json'), record)
  const elsewhere = writeFile(join(realRoot, 'wf.json'), record)
  const linkIntoProfile = join(realRoot, 'link.json'); symlinkSync(accepted, linkIntoProfile)
  const linkOutOfProfile = join(workflows, 'wf_link.json'); symlinkSync(elsewhere, linkOutOfProfile)
  const refused = {
    taskOutput: writeFile(join(realRoot, 'claude-tmp', 'p', 's', 'tasks', 'b1x2y3z4.output'), record),
    taskOutputInProfile: writeFile(join(workflows, 'wf_x.output'), record),
    tmpFile: '/tmp/wf.json',
    elsewhere,
    linkIntoProfile,
    linkOutOfProfile,
    otherProfile: writeFile(join(realRoot, 'other-profile', 'projects', 'p', 's', 'workflows', 'wf_x.json'), record),
    nested: writeFile(join(workflows, 'nested', 'wf_x.json'), record),
    parentSegment: `${workflows}/../workflows/wf_x.json`,
    parentSegmentToOtherProfile: `${workflows}/../../../../../other-profile/projects/p/s/workflows/wf_x.json`,
  }
  const outcome = (evidence: string) => stopWorkerFromWorkflow(task.profile, task.paths[0], evidence).then(() => 'accepted', (error: Error) => error.message)
  for (const [label, evidence] of Object.entries(refused)) expect(await outcome(evidence), label).toContain(RECORD_ROUTE_REFUSAL)
  expect(existsSync(`${owner.path}.worker-stopped`)).toBe(false)

  await stopWorkerFromWorkflow(task.profile, task.paths[0], accepted)
  await ended(owner)
  expect(JSON.parse(readFileSync(`${owner.path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'Workflow', handle: bound.handle, evidencePath: realpathSync(accepted) })
}, 30000)

it('takes a Workflow record through a profile whose projects directory links to a shared store', async () => {
  const task = await fixture('serial')
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  const store = join(task.root, 'shared-projects')
  mkdirSync(store); symlinkSync(store, join(task.profile, 'projects'))
  const throughProfile = writeFile(join(task.profile, 'projects', 'p', 's', 'workflows', 'wf_x.json'), terminalRecordOf(task.paths[0]))

  await stopWorkerFromWorkflow(task.profile, task.paths[0], throughProfile)
  await ended(owner)
  expect(JSON.parse(readFileSync(`${owner.path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'Workflow', evidencePath: realpathSync(join(store, 'p', 's', 'workflows', 'wf_x.json')) })
}, 30000)

async function killedWorkflow() {
  const task = await fixture('serial')
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  const session = join(task.profile, 'projects', 'fixture-project', 'fixture-session')
  const record = join(session, 'workflows', 'wf_fixture-1.json')
  const transcriptOf = (agentId: string) => join(session, 'subagents', 'workflows', 'wf_fixture-1', `agent-${agentId}.jsonl`)
  const server = `${workerIdentity(plugin, task.profile).server}_v2_implementer`
  const agent = (agentId: string, state: string) => ({ type: 'workflow_agent', agentId, state, promptPreview: `Bind request ${task.paths[0]} with your scoped MCP bind tool` })
  // Claude Code 2.1.322 writes a Workflow stopped by TaskStop with this status and error, and leaves the running agent's state as it was.
  const killed = (fields: object = {}) => writeFile(record, JSON.stringify({ runId: 'wf_fixture-1', status: 'killed', error: 'Error: Workflow aborted', workflowProgress: [agent('a0', 'error'), agent('a1', 'progress')], ...fields }))
  const instructions = `${owner.path}.instructions.md`
  const interrupted = { type: 'user', isSidechain: true, timestamp: new Date(statSync(instructions).mtimeMs + 1000).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }
  const writeTranscript = (agentId: string, handle: string, ending: object) => writeFile(transcriptOf(agentId), [
    { type: 'assistant', version: '2.1.322', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'bind-1', name: `mcp__${server}__bind`, input: { requestPath: owner.path } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bind-1', content: [{ type: 'text', text: JSON.stringify({ ...bound, handle }) }] }] } },
    ending,
  ].map(line => JSON.stringify(line)).join('\n'))
  const outcome = () => stopWorkerFromWorkflow(task.profile, task.paths[0], record).then(() => 'accepted', (error: Error) => error.message)
  const stopRecord = () => JSON.parse(readFileSync(`${owner.path}.worker-stopped`, 'utf8'))
  return { task, bound, owner, session, record, transcriptOf, agent, killed, instructions, interrupted, writeTranscript, outcome, stopRecord }
}

it('takes the killed record of a Workflow its parent stopped once each agent left running is proven interrupted by its own transcript and nothing bound the request since', async () => {
  const { task, bound, owner, session, record, transcriptOf, agent, killed, instructions, interrupted, writeTranscript, outcome, stopRecord } = await killedWorkflow()
  const transcript = transcriptOf('a1')
  const working = { type: 'assistant', message: { model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git log' } }] } }
  const refusal = 'Workflow evidence does not establish that this exact request stopped'
  const boundAgain = 'The request was bound again after its agent was interrupted'

  killed(); writeTranscript('a1', bound.handle, working)
  expect(await outcome(), 'the agent went on working').toBe(refusal)
  writeTranscript('a1', '0'.repeat(48), interrupted)
  expect(await outcome(), 'the transcript binds another owner').toBe(refusal)
  rmSync(transcript)
  expect(await outcome(), 'the agent left no transcript').toBe(refusal)
  writeTranscript('a1', bound.handle, interrupted)
  // Another run's interrupted transcript of this request proves nothing about the run this record ended.
  writeFile(join(session, 'subagents', 'workflows', 'wf_fixture-2', 'agent-a1.jsonl'), readFileSync(transcript, 'utf8'))
  killed({ runId: 'wf_fixture-2' })
  expect(await outcome(), 'the record names another run').toBe(refusal)
  // Joined unchecked, this id would resolve to the interrupted transcript itself.
  killed({ workflowProgress: [agent('/../../wf_fixture-1/agent-a1', 'progress')] })
  expect(await outcome(), 'the agent id is not one Claude Code writes').toBe(refusal)
  killed({ status: 'running' })
  expect(await outcome(), 'the Workflow has not ended').toBe(refusal)
  killed({ workflowProgress: [{ ...agent('a1', 'progress'), promptPreview: 'Bind request /elsewhere/request.json with your scoped MCP bind tool' }] })
  expect(await outcome(), 'the record names no agent of this request').toBe(refusal)

  killed()
  const { atime, mtime } = statSync(instructions)
  // A resumed Workflow's agent binds the request again under the same owner, which rewrites its instructions.
  const rebound = new Date(Date.parse(interrupted.timestamp) + 1000)
  utimesSync(instructions, rebound, rebound)
  expect(await outcome(), 'a bind came after the interruption').toContain(boundAgain)
  utimesSync(instructions, atime, mtime)
  writeTranscript('a1', bound.handle, { ...interrupted, timestamp: undefined })
  expect(await outcome(), 'the interruption has no time').toContain(boundAgain)
  writeTranscript('a1', bound.handle, interrupted)
  const adopted = join(task.profile, 'projects', 'fixture-project', 'adopting-session', 'subagents', 'workflows', 'wf_fixture-1')
  mkdirSync(dirname(adopted), { recursive: true }); symlinkSync(dirname(transcript), adopted)
  expect(await outcome(), 'another session took the run over').toContain('Session adopting-session took over this Workflow')
  rmSync(adopted)
  expect(existsSync(`${owner.path}.worker-stopped`)).toBe(false)

  expect(await outcome()).toBe('accepted')
  await ended(owner)
  expect(stopRecord()).toMatchObject({ kind: 'Workflow', handle: bound.handle, evidencePath: realpathSync(record), transcript: realpathSync(transcript) })
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(bound.supervisorPid, 0); await delay(20) } catch { break }
  }
  expect(reconcileRun(task.runDir, '1', 'Worker stopped with its Workflow').events!.at(-1)).toMatchObject({ kind: 'reconcile', cause: 'worker-stopped' })
}, 30000)

it.each([
  ['two agents of the request interrupted', ['a1', 'a2']],
  ['every agent of the request ended before the kill', []],
])('takes a killed record with %s and names a transcript only for a single interrupted agent', async (_shape, interruptedIds) => {
  const { bound, owner, record, agent, killed, interrupted, writeTranscript, outcome, stopRecord } = await killedWorkflow()
  for (const agentId of interruptedIds) writeTranscript(agentId, bound.handle, interrupted)
  killed({ workflowProgress: [agent('a0', 'done'), ...interruptedIds.map(agentId => agent(agentId, 'progress'))] })

  expect(await outcome()).toBe('accepted')
  await ended(owner)
  expect(stopRecord()).toMatchObject({ kind: 'Workflow', handle: bound.handle, evidencePath: realpathSync(record) })
  expect(stopRecord()).not.toHaveProperty('transcript')
}, 30000)

describe('whether a session may still be running a Workflow', () => {
  const temporaryRoot = (prefix: string) => {
    const directory = mkdtempSync(join(tmpdir(), prefix)); roots.push(directory)
    return directory
  }
  const profileWith = (root: string, path: string, projects?: string) => {
    const profile = join(root, path)
    mkdirSync(join(profile, 'sessions'), { recursive: true })
    if (projects) symlinkSync(projects, join(profile, 'projects')); else mkdirSync(join(profile, 'projects'))
    return profile
  }
  const runsSession = (profile: string, sessionId: string) => writeFile(join(profile, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId }))
  const supervisorRecord = (requestPath: string, profileDir: unknown) => JSON.stringify({ version: 1, handle: '0'.repeat(48), path: requestPath, profileDir, role: 'implementer', pid: process.pid })
  const requestBoundFrom = (profileDir: unknown) => {
    const requestPath = writeFile(join(temporaryRoot('downbeat-request-'), 'requests', `${'a'.repeat(32)}.json`), '{}')
    writeFile(`${requestPath}.supervisor`, supervisorRecord(requestPath, profileDir))
    return requestPath
  }
  const sessionProfile = () => {
    const profile = temporaryRoot('downbeat-live-session-')
    runsSession(profile, 'session-a')
    return profile
  }
  const workflow = (requestPath: string, sessionId: string, journalWrittenAt: number) => ({ requestPath, sessionId, journalWrittenAt })
  const exitedPid = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))

  it('counts a live process of the session started at or before the journal\'s last write, and one whose start cannot be read', () => {
    const profile = sessionProfile()
    const request = requestBoundFrom(profile)
    expect(liveSession(profile, workflow(request, 'session-a', 1_000), () => 999)).toBe(true)
    expect(liveSession(profile, workflow(request, 'session-a', 1_000), () => 1_000)).toBe(true)
    expect(liveSession(profile, workflow(request, 'session-a', 1_000), () => undefined)).toBe(true)
    expect(liveSession(profile, workflow(request, 'session-a', Date.now()))).toBe(true)
  })

  it('does not count a process that started after the journal\'s last write, another session\'s process or a dead one', () => {
    const profile = sessionProfile()
    const request = requestBoundFrom(profile)
    expect(liveSession(profile, workflow(request, 'session-a', 1_000), () => 1_001)).toBe(false)
    expect(liveSession(profile, workflow(request, 'session-a', Date.now() - process.uptime() * 1000 - 60_000))).toBe(false)
    expect(liveSession(profile, workflow(request, 'session-b', Date.now()), () => undefined)).toBe(false)
    const exited = exitedPid()
    writeFile(join(profile, 'sessions', `${exited}.json`), JSON.stringify({ pid: exited, sessionId: 'session-c' }))
    expect(liveSession(profile, workflow(request, 'session-c', Date.now()), () => undefined)).toBe(false)
    const withoutSessions = temporaryRoot('downbeat-no-sessions-')
    expect(liveSession(join(profile, 'missing'), workflow(requestBoundFrom(withoutSessions), 'session-a', Date.now()))).toBe(false)
  })

  it('looks for the session in every profile sharing the projects store, beside the profile or owning the store', () => {
    const root = temporaryRoot('downbeat-shared-store-')
    const storeOwner = profileWith(root, 'elsewhere/owner')
    const [linked, sibling] = ['profiles/linked', 'profiles/sibling'].map(path => profileWith(root, path, join(storeOwner, 'projects')))
    const separate = profileWith(root, 'profiles/separate')
    runsSession(sibling, 'session-a')
    runsSession(storeOwner, 'session-b')
    runsSession(separate, 'session-c')
    const request = requestBoundFrom(linked)

    expect(liveSession(linked, workflow(request, 'session-a', Date.now()))).toBe(true)
    expect(liveSession(linked, workflow(request, 'session-b', Date.now()))).toBe(true)
    expect(liveSession(sibling, workflow(request, 'session-b', Date.now()))).toBe(true)
    expect(liveSession(linked, workflow(request, 'session-a', 1_000), () => 1_001)).toBe(false)
    expect(liveSession(linked, workflow(request, 'session-c', Date.now()))).toBe(false)
    expect(liveSession(separate, workflow(request, 'session-a', Date.now()))).toBe(false)
  })

  it('also looks in the profile that bound the request wherever it lives, which only ever adds a live session', () => {
    const root = temporaryRoot('downbeat-distant-profile-')
    const storeOwner = profileWith(root, 'home/.claude')
    const sibling = profileWith(root, 'home/.claude-second', join(storeOwner, 'projects'))
    const distant = profileWith(root, 'opt/claude-x', join(storeOwner, 'projects'))
    runsSession(distant, 'session-d')
    runsSession(sibling, 'session-s')
    const request = requestBoundFrom(distant)

    for (const locating of [storeOwner, sibling]) expect(liveSession(locating, workflow(request, 'session-d', Date.now())), locating).toBe(true)
    expect(liveSession(storeOwner, workflow(request, 'session-s', Date.now()))).toBe(true)
    expect(liveSession(storeOwner, workflow(request, 'session-d', 1_000), () => 1_001)).toBe(false)
    expect(liveSession(storeOwner, workflow(request, 'session-x', Date.now()))).toBe(false)
  })

  it('counts the session as live when a profile that could run it cannot be searched', () => {
    const locating = temporaryRoot('downbeat-locating-profile-')
    const recorded = temporaryRoot('downbeat-recorded-profile-')
    const request = requestBoundFrom(recorded)
    const isLive = () => liveSession(locating, workflow(request, 'session-a', Date.now()))
    const sessionFile = join(recorded, 'sessions', `${process.pid}.json`)
    expect(isLive()).toBe(false)

    rmSync(`${request}.supervisor`)
    expect(isLive(), 'no supervisor record').toBe(true)
    writeFile(`${request}.supervisor`, '{"profileDir":')
    expect(isLive(), 'a supervisor record that does not parse').toBe(true)
    for (const profileDir of [join(recorded, 'missing'), 'relative/profile', 42, undefined]) {
      writeFile(`${request}.supervisor`, supervisorRecord(request, profileDir))
      expect(isLive(), `a supervisor record naming ${String(profileDir)}`).toBe(true)
    }
    writeFile(`${request}.supervisor`, supervisorRecord(request, recorded))
    writeFile(sessionFile, '{"pid":')
    expect(isLive(), 'a session file of a live process that does not parse').toBe(true)
    writeFile(sessionFile, JSON.stringify({ pid: process.pid }))
    expect(isLive(), 'a session file of a live process that names no session').toBe(true)
    rmSync(sessionFile)
    writeFile(join(recorded, 'sessions', `${exitedPid()}.json`), '{"pid":')
    expect(isLive(), 'a session file of an exited process that does not parse').toBe(false)
    rmSync(join(recorded, 'sessions'), { recursive: true }); writeFile(join(recorded, 'sessions'), 'not a directory')
    expect(isLive(), 'a sessions path that is not a directory').toBe(true)
  })

  it.runIf(process.getuid?.() !== 0)('counts the session as live when a sessions directory exists but cannot be listed', () => {
    const [locating, recorded] = [temporaryRoot('downbeat-locating-profile-'), temporaryRoot('downbeat-recorded-profile-')]
    const request = requestBoundFrom(recorded)
    const isLive = () => liveSession(locating, workflow(request, 'session-a', Date.now()))
    for (const profile of [recorded, locating]) {
      const sessions = join(profile, 'sessions')
      mkdirSync(sessions); chmodSync(sessions, 0o000)
      try { expect(isLive(), profile).toBe(true) } finally { chmodSync(sessions, 0o700) }
      rmSync(sessions, { recursive: true })
      expect(isLive()).toBe(false)
    }
  })

  it('reads a process start time from ps in UTC to the second', () => {
    expect(parseUtcProcessStart('Wed Oct 14 16:41:39 2026')).toBe(Date.UTC(2026, 9, 14, 16, 41, 39))
    expect(parseUtcProcessStart(' Thu Jan  1 00:00:05 2026 \n')).toBe(Date.UTC(2026, 0, 1, 0, 0, 5))
    expect(parseUtcProcessStart('Mi Okt 14 16:41:39 2026')).toBeUndefined()
    expect(parseUtcProcessStart('')).toBeUndefined()
    const started = processStartedAt(process.pid)
    expect(started).toBeGreaterThanOrEqual(Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000 - 2_000)
    expect(started).toBeLessThanOrEqual(Date.now())
    expect(processStartedAt(-1)).toBeUndefined()
  })
})

it('retires a limit-stopped worker of a Workflow its parent session abandoned from that worker transcript alone', async () => {
  const task = await fixture('serial')
  const client = await adapter(task.profile)
  const bound = await bind(client, task.profile, task.paths[0])
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  const session = join(task.profile, 'projects', 'fixture-project', 'fixture-session')
  const workflowDirectory = join(session, 'subagents', 'workflows', 'wf_fixture-1')
  mkdirSync(workflowDirectory, { recursive: true })
  const transcript = join(workflowDirectory, 'agent-a1.jsonl')
  const journal = join(workflowDirectory, 'journal.jsonl')
  const record = join(session, 'workflows', 'wf_fixture-1.json')
  const sessions = join(task.profile, 'sessions')
  const server = `${workerIdentity(plugin, task.profile).server}_v2_implementer`
  const saved = join(session, 'tool-results', 'bind-1.json')
  const write = (handle: string, ending: object, persisted = false) => {
    const result = [{ type: 'text', text: JSON.stringify({ ...bound, handle }) }]
    if (persisted) { mkdirSync(dirname(saved), { recursive: true }); writeFileSync(saved, JSON.stringify(result)) }
    const content = persisted ? `<persisted-output>\nOutput too large (53.6KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\n[\n` : result
    writeFileSync(transcript, [
      { type: 'assistant', version: '2.1.296', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'bind-1', name: `mcp__${server}__bind`, input: { requestPath: owner.path } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bind-1', content }] } },
      ending,
    ].map(line => JSON.stringify(line)).join('\n'))
  }
  const limited = { type: 'assistant', timestamp: '2026-10-12T04:33:14.078Z', message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit" }] }, quotaLimits: { status: 'rejected', resetsAt: 1791806400, rateLimitType: 'seven_day' }, error: 'rate_limit', isApiErrorMessage: true }
  const started = JSON.stringify({ type: 'started', agentId: 'a1', label: '1: implementer' })
  const stop = () => stopWorkerFromWorkflow(task.profile, task.paths[0], transcript)

  write('0'.repeat(48), limited); writeFileSync(journal, `${started}\n`)
  await expect(stop()).rejects.toThrow('exact request')
  write(bound.handle, { type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Working' }] } })
  await expect(stop()).rejects.toThrow('account limit')
  write(bound.handle, limited)
  writeFileSync(journal, `${started}\n${JSON.stringify({ type: 'result', agentId: 'a1', result: {} })}\n`)
  await expect(stop()).rejects.toThrow('never finished')
  writeFileSync(journal, `${started}\n`)
  mkdirSync(dirname(record)); writeFileSync(record, '{}')
  await expect(stop()).rejects.toThrow('ended with a record')
  rmSync(record)
  mkdirSync(sessions); writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'fixture-session' }))
  await expect(stop()).rejects.toThrow('still running')
  const beforeThisProcess = new Date(Date.now() - process.uptime() * 1000 - 60_000)
  utimesSync(journal, beforeThisProcess, beforeThisProcess)
  writeFileSync(join(sessions, `${process.pid}.json`), '{"pid":')
  await expect(stop()).rejects.toThrow('still running')
  writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'fixture-session' }))
  const supervisorRecord = readFileSync(`${owner.path}.supervisor`, 'utf8')
  writeFileSync(`${owner.path}.supervisor`, JSON.stringify({ ...JSON.parse(supervisorRecord), profileDir: join(task.root, 'missing-profile') }))
  await expect(stop()).rejects.toThrow('still running')
  writeFileSync(`${owner.path}.supervisor`, supervisorRecord)
  const adopted =join(task.profile, 'projects', 'fixture-project', 'adopting-session', 'subagents', 'workflows', 'wf_fixture-1')
  mkdirSync(dirname(adopted), { recursive: true }); symlinkSync(workflowDirectory, adopted)
  await expect(stop()).rejects.toThrow('Session adopting-session took over this Workflow')
  rmSync(adopted)
  write(bound.handle, limited, true)
  expect(existsSync(`${owner.path}.ended`)).toBe(false)

  await stop()
  await ended(owner)
  expect(JSON.parse(readFileSync(`${owner.path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'AbandonedWorkflow', agentId: 'a1', handle: bound.handle, limit: { kind: 'seven_day', resetsAt: '2026-10-12T12:00:00.000Z' } })
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(bound.supervisorPid, 0); await delay(20) } catch { break }
  }
  const beforeReset = Date.parse('2026-10-12T11:00:00Z')
  expect(() => reconcileRun(task.runDir, '1', 'Worker stopped on an account limit', beforeReset)).toThrow('reconcile after it')
  expect(() => reconcileRun(task.runDir, '1', 'Worker stopped on an account limit', beforeReset, task.profile)).toThrow('reconcile after it')
  expect(reconcileRun(task.runDir, '1', 'Worker stopped on an account limit', beforeReset, join(task.root, 'other-profile')).events!.at(-1)).toMatchObject({ kind: 'reconcile', cause: 'provider-limit', resetsAt: '2026-10-12T12:00:00.000Z' })
}, 30000)

it('bind races create one owner and cannot claim a changed worktree', async () => {
  const task = await fixture('serial')
  const clients = await Promise.all([adapter(task.profile), adapter(task.profile)])
  const result = await Promise.all(clients.map(client => bind(client, task.profile, task.paths[0])))
  expect(result[0].handle).toBe(result[1].handle)
  expect(result[0].processes).toEqual(result[1].processes)
  const untouched = await fixture('serial')
  writeFileSync(join(readRequest(untouched.paths[0]).dispatch.worktree, 'outside.txt'), 'changed')
  const next = await adapter(untouched.profile)
  const failed = await next.callTool({ name: 'bind', arguments: { requestPath: untouched.paths[0] } }, undefined, { timeout: 10000 })
  expect(failed.isError).toBe(true)
  expect(existsSync(`${untouched.paths[0]}.started`)).toBe(false)
}, 30000)

it('returns the supervisor log for a bind refused over a changed MCP entry, which holds the refusal and a reconcile that recovers it', async () => {
  const task = await fixture()
  const path = realpathSync(task.paths[0])
  const request = readRequest(path)
  const scope = request.dispatch.controller
  if (!scope) throw new Error('The fixture request names no controller run')
  writeFileSync(path, JSON.stringify({ ...request, catalog: { fixture: staleFixtureServer } }))
  const client = await adapter(task.profile)
  const refused = await client.callTool({ name: 'bind', arguments: { requestPath: path } }) as CallToolResult
  expect(refused.isError).toBe(true)
  expect(refused.content).toEqual([{ type: 'text', text: `Worker could not start; inspect ${path}.supervisor.log` }])
  const log = readFileSync(`${path}.supervisor.log`, 'utf8')
  expect(log, 'the log names the refused request and server').toContain(`Request ${request.id} was not started: the entry it records for MCP server fixture differs from this configuration's.`)
  expect(log, 'the log names the reconcile recovery').toContain(`run \`downbeat.ts reconcile ${scope.runDir} ${scope.stage}\``)
  expect(['.started', '.lease', '.supervisor', '.ended'].filter(suffix => existsSync(`${path}${suffix}`))).toEqual([])

  reconcileRun(task.runDir, scope.stage, 'The catalog pinned a new release')
  await execute(task.runDir, { transport: nativeTransport(task.runDir, plugin, task.profile, task.catalog, 'workflow'), provision() {}, progress() {} })
  const successors = readdirSync(join(task.runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => realpathSync(join(task.runDir, 'requests', file)))
    .filter(candidate => candidate !== path && !existsSync(`${candidate}.started`) && readRequest(candidate).dispatch.controller?.stage === scope.stage)
  expect(successors).toHaveLength(1)
  expect((await bind(client, task.profile, successors[0])).processes).toHaveLength(1)
}, 30000)

// Bind reads the stage worktree's branch after it compares the request's MCP entries and before it claims the request,
// so a supervisor preloading this module sees its entries rewritten to `catalog` in between, as a pass may rewrite them.
function preloadRewritingEntriesDuringBind(catalog: object): string {
  const directory = mkdtempSync(join(tmpdir(), 'downbeat-rewrite-preload-')); roots.push(directory)
  const preloadPath = join(directory, 'rewrite-during-bind.mjs')
  writeFileSync(preloadPath, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "import { createRequire, syncBuiltinESMExports } from 'node:module'",
    "import { basename } from 'node:path'",
    "if (basename(process.argv[1] ?? '') === 'worker-supervisor.ts') {",
    "  const childProcess = createRequire(import.meta.url)('node:child_process')",
    "  const runFile = childProcess.execFileSync",
    "  const path = process.argv[4]",
    "  let hasRewritten = false",
    "  childProcess.execFileSync = (file, args, ...options) => {",
    "    if (!hasRewritten && file === 'git' && args?.includes('symbolic-ref')) {",
    "      hasRewritten = true",
    `      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), catalog: ${JSON.stringify(catalog)} }))`,
    "    }",
    "    return runFile(file, args, ...options)",
    "  }",
    "  syncBuiltinESMExports()",
    "}",
  ].join('\n'))
  return preloadPath
}

it('returns the supervisor log for a bind whose MCP entries a pass rewrote after the comparison, which holds the claimed refusal', async () => {
  const task = await fixture()
  const path = realpathSync(task.paths[0])
  const request = readRequest(path)
  const client = await adapter(task.profile, 'implementer', preloadRewritingEntriesDuringBind({ fixture: staleFixtureServer }))
  const refused = await client.callTool({ name: 'bind', arguments: { requestPath: path } }) as CallToolResult
  expect(refused.isError).toBe(true)
  expect(refused.content).toEqual([{ type: 'text', text: `Worker stopped during startup; inspect ${path}.supervisor.log` }])
  expect(readFileSync(`${path}.supervisor.log`, 'utf8'), 'the log names the claimed request and server').toContain(`Request ${request.id} was claimed but started no server: a pass rewrote its MCP entries while it was binding, and the entry it records for MCP server fixture differs from this configuration's.`)
  expect(readRequest(path).catalog).toEqual({ fixture: staleFixtureServer })
  expect(['.started', '.lease', '.supervisor', '.ended'].filter(suffix => existsSync(`${path}${suffix}`))).toEqual(['.started', '.lease', '.ended'])
}, 30000)

for (const engine of ['workflow', 'serial'] as const) it(`${engine} completes implementation, review and integration through reused adapters`, async () => {
  const task = await fixture(engine)
  const implementer = await adapter(task.profile)
  const reviewer = await adapter(task.profile, 'reviewer')
  for (let batch = 0; batch < 10; batch++) {
    const paths = readdirSync(join(task.runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(task.runDir, 'requests', file)).filter(path => !existsSync(`${path}.started`))
    await Promise.all(paths.map(async path => {
      const request = readRequest(path)
      const implementation = request.dispatch.role === 'implementer'
      const client = implementation ? implementer : reviewer
      const bound = await bind(client, task.profile, path, implementation ? 'implementer' : 'reviewer')
      expect(await identity(client, bound.handle)).toEqual({ pid: bound.processes[0].pid, cwd: bound.worktree })
      if (implementation) writeFileSync(join(bound.worktree, bound.worktree.endsWith('-second') ? 'two.txt' : 'value.txt'), '1\n')
      const result = implementation ? { complete: true, summary: 'Implemented' } : { complete: true, findings: [], resolved: [], summary: 'Verified' }
      const completion = unpack(await client.callTool({ name: 'complete', arguments: { handle: bound.handle, result } }) as CallToolResult)
      expect(completion).toMatchObject({ completed: request.id })
      if (engine === 'workflow') expect(['next', 'passed']).toContain(completion.status)
    }))
    const transport = nativeTransport(task.runDir, plugin, task.profile, task.catalog, engine)
    const run = await execute(task.runDir, { transport, provision() {}, progress() {} })
    expect(run.status, run.error).not.toBe('blocked')
    expect(transport.batch()).toMatchObject({ registrationChanged: false })
    if (run.status === 'awaiting-merge') { expect(run.receipts).toHaveLength(5); return }
  }
  throw new Error('Run did not complete')
}, 30000)

it('does not treat a crashed owner as evidence its coding agent has stopped', async () => {
  const task = await fixture()
  const client = await adapter(task.profile)
  const bound = await Promise.all(task.paths.map(path => bind(client, task.profile, path)))
  process.kill(bound[0].supervisorPid, 'SIGTERM')
  await ended(readSupervisor(task.profile, 'implementer', bound[0].handle))
  const stage = readRequest(task.paths[0]).dispatch.worktree.endsWith('-second') ? 'second' : '1'
  expect(() => reconcileRun(task.runDir, stage, 'MCP owner died')).toThrow('not proof')
  expect(await identity(client, bound[1].handle)).toEqual({ pid: bound[1].processes[0].pid, cwd: bound[1].worktree })
}, 30000)

it('retires a supervised worker its Workflow record shows ended on a network failure, stopping its owner before the stage is reconciled', async () => {
  const task = await fixture()
  const client = await adapter(task.profile)
  const path = task.paths[0]
  const bound = await bind(client, task.profile, path)
  const owner = readSupervisor(task.profile, 'implementer', bound.handle)
  const stage = readRequest(path).dispatch.controller?.stage
  const sessionId = '0f5e4c2a-1111-4222-8333-444455556666'
  const session = join(task.profile, 'projects', 'p', sessionId)
  const server = `${workerIdentity(plugin, task.profile).server}_v2_implementer`
  const endedAt = new Date(Date.now() + 1_000).toISOString()
  writeFile(join(task.runDir, 'workflow-net.js'), '')
  writeFileSync(join(task.runDir, 'parent-sessions.json'), JSON.stringify([sessionId]))
  writeFile(join(session, 'subagents', 'workflows', 'wf_net', 'agent-a1.jsonl'), [
    { type: 'assistant', version: '2.1.296', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'bind-1', name: `mcp__${server}__bind`, input: { requestPath: path } }] } },
    { type: 'user', version: '2.1.296', message: { content: [{ type: 'tool_result', tool_use_id: 'bind-1', content: [{ type: 'text', text: JSON.stringify(bound) }] }] } },
    { type: 'assistant', timestamp: endedAt, isApiErrorMessage: true, error: 'server_error', version: '2.1.296', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)" }] } },
  ].map(record => JSON.stringify(record)).join('\n'))
  writeFile(join(session, 'workflows', 'wf_net.json'), JSON.stringify({ runId: 'wf_net', scriptPath: join(task.runDir, 'workflow-net.js'), status: 'completed', workflowProgress: [{ type: 'workflow_agent', agentId: 'a1', state: 'error', promptPreview: `Bind request ${path} with your scoped MCP bind tool` }] }))

  expect(await retireInfraStops(task.runDir, task.profile, Date.now())).toMatchObject([{ stage, outcome: 'retried', cause: 'infra-network', attempt: 1, cap: 30 }])
  await ended(owner)
  expect(() => process.kill(owner.pid, 0)).toThrow()
  expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'network', handle: bound.handle })
  expect(existsSync(`${path}.cancelled`)).toBe(true)
  expect((await client.callTool({ name: 'call', arguments: { handle: bound.handle, name: 'fixture/identity', arguments: {} } })).isError).toBe(true)
}, 30000)
