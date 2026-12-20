import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { processStartedAt } from './lib/process.js'
import { readRequest } from './workflow.js'
import { readSupervisor, stopSupervisedWorker } from './worker-owner.js'
import { isServingModel, servedEffortOf } from './served-model.js'
import { bindReader, interruptionOf, readProviderLimit, workflowRunSessions, type BoundWorkflowSession } from './transcript-evidence.js'

async function readWorkerTranscript(path: string) {
  const binds = bindReader()
  const models = new Set<string>()
  const versions = new Set<string>()
  const efforts = new Set<string>()
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of lines) {
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (typeof message.version === 'string') versions.add(message.version)
    if (message.type === 'assistant' && isServingModel(message.message?.model)) {
      models.add(message.message.model)
      const effort = servedEffortOf(message)
      if (effort) efforts.add(effort)
    }
    binds.read(message)
  }
  return { bound: binds.bound, models: [...models], versions: [...versions], efforts: [...efforts] }
}

export async function stoppedWorkerHook(profileDir: string, role: string, input: unknown) {
  if (!input || typeof input !== 'object' || !('hook_event_name' in input) || input.hook_event_name !== 'SubagentStop' || !('agent_transcript_path' in input) || typeof input.agent_transcript_path !== 'string' || !('agent_id' in input) || typeof input.agent_id !== 'string') return
  const { bound, models, versions, efforts } = await readWorkerTranscript(input.agent_transcript_path)
  for (const [handle, path] of bound) {
    const record = readSupervisor(profileDir, role, handle)
    if (record.path !== path) throw new Error('Stopped worker transcript names a different request')
    await stopSupervisedWorker(record, { kind: 'SubagentStop', agentId: input.agent_id, transcript: input.agent_transcript_path, models, versions, efforts, at: new Date().toISOString() })
  }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function startedAfter(started: number | undefined, journalWrittenAt: number): boolean {
  return started !== undefined && Number.isFinite(journalWrittenAt) && started > journalWrittenAt
}

type ProcessStart = (pid: number) => number | undefined

interface SessionEntry { pid: number; sessionId: string }

const SESSION_FILE = /^(\d+)\.json$/

function listDirectory(directory: string): string[] {
  try { return readdirSync(directory) } catch { return [] }
}

function isReadableDirectory(path: string): boolean {
  try { readdirSync(path); return true } catch { return false }
}

function sessionEntryOf(value: unknown): SessionEntry | undefined {
  if (typeof value !== 'object' || value === null || !('pid' in value) || !('sessionId' in value)) return undefined
  const { pid, sessionId } = value
  return typeof pid === 'number' && Number.isInteger(pid) && pid >= 2 && typeof sessionId === 'string' ? { pid, sessionId } : undefined
}

function readSessionEntry(path: string): SessionEntry | undefined {
  try { return sessionEntryOf(JSON.parse(readFileSync(path, 'utf8'))) } catch { return undefined }
}

// Undefined when the sessions directory exists but cannot be read; an absent one holds no session.
function sessionFileNames(directory: string): string[] | undefined {
  try { return readdirSync(directory).filter(name => SESSION_FILE.test(name)) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined }
}

function isNamedProcessAlive(sessionFile: string): boolean {
  const pid = Number(SESSION_FILE.exec(basename(sessionFile))?.[1])
  return pid >= 2 && isProcessAlive(pid)
}

// A session file that cannot be read as one while the process it is named for lives might belong to this session.
function mayRunSessionFrom(path: string, workflow: BoundWorkflowSession, startedAt: ProcessStart): boolean {
  const entry = readSessionEntry(path)
  if (!entry) return isNamedProcessAlive(path)
  return entry.sessionId === workflow.sessionId && isProcessAlive(entry.pid) && !startedAfter(startedAt(entry.pid), workflow.journalWrittenAt)
}

function mayRunSessionIn(profileDir: string, workflow: BoundWorkflowSession, startedAt: ProcessStart): boolean {
  const directory = join(profileDir, 'sessions')
  const names = sessionFileNames(directory)
  return names === undefined || names.some(name => mayRunSessionFrom(join(directory, name), workflow, startedAt))
}

// Profiles can share one projects store through links, and each keeps its own session processes. They are looked for
// beside the profile and at the store's own profile.
function otherStoreProfiles(profileDir: string): string[] {
  const store = realPath(join(profileDir, 'projects'))
  if (!store) return []
  const parent = dirname(resolve(profileDir))
  const candidates = new Set([...listDirectory(parent).map(name => realPath(join(parent, name))), dirname(store)])
  candidates.delete(realPath(profileDir))
  return [...candidates].filter((candidate): candidate is string => candidate !== undefined && realPath(join(candidate, 'projects')) === store)
}

// The worker's owner records the profile it was bound from, which is the profile of the Claude Code process that ran
// the worker, wherever that profile lives.
function recordedWorkerProfile(requestPath: string): string | undefined {
  let record: unknown
  try { record = JSON.parse(readFileSync(`${requestPath}.supervisor`, 'utf8')) } catch { return undefined }
  const profileDir = typeof record === 'object' && record !== null && 'profileDir' in record ? record.profileDir : undefined
  return typeof profileDir === 'string' && isAbsolute(profileDir) && isReadableDirectory(profileDir) ? profileDir : undefined
}

/**
 * Whether a live process of the Workflow's parent session may be running it. Searched are the profile that ran the
 * agent, as the bound request's supervisor record names it, this profile, and the profiles beside this one or owning
 * the projects store it shares. A process that started after the journal's last write is a later resume of the
 * session, not the one running the Workflow. Whatever cannot be read counts as live: a missing or unusable supervisor
 * record, a sessions directory that exists but cannot be listed, a session file of a live process that cannot be
 * parsed, and a process whose start time cannot be read.
 */
export function liveSession(profileDir: string, workflow: BoundWorkflowSession, startedAt: ProcessStart = processStartedAt): boolean {
  const recordedProfile = recordedWorkerProfile(workflow.requestPath)
  if (!recordedProfile) return true
  const profiles = new Set([resolve(recordedProfile), resolve(profileDir), ...otherStoreProfiles(profileDir)])
  return [...profiles].some(profile => mayRunSessionIn(profile, workflow, startedAt))
}

// Claude Code writes a Workflow's record only when the Workflow ends, and ends a turn refused for an account limit
// before the SubagentStop hook. A parent session that exits mid-Workflow leaves such a worker with neither, so its
// own transcript, the Workflow's journal and the absence of a live session are the evidence.
export async function abandonedWorkflowEvidence(profileDir: string, path: string, handle: string, transcriptPath: string) {
  const projects = realpathSync(join(profileDir, 'projects'))
  const transcript = realpathSync(transcriptPath)
  const [slug, session, subagents, workflows, runId, file, ...extra] = relative(projects, transcript).split(sep)
  const agentId = file?.match(/^agent-([A-Za-z0-9]+)\.jsonl$/)?.[1]
  if (extra.length || slug === '..' || subagents !== 'subagents' || workflows !== 'workflows' || !agentId || !/^[A-Za-z0-9_-]+$/.test(runId ?? '') || !/^[A-Za-z0-9-]+$/.test(session ?? '')) throw new Error('Evidence is not a Workflow worker transcript of this profile')
  if (existsSync(join(projects, slug, session, 'workflows', `${runId}.json`))) throw new Error('This Workflow ended with a record; give worker-stop that record instead')
  const adopter = workflowRunSessions(projects, runId).find(holder => holder !== join(projects, slug, session))
  if (adopter) throw new Error(`Session ${basename(adopter)} took over this Workflow; give worker-stop the record it writes when the Workflow ends`)
  const journal = join(dirname(transcript), 'journal.jsonl')
  const entries = readFileSync(journal, 'utf8').split('\n')
    .flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
    .filter(entry => entry?.agentId === agentId)
  if (!entries.some(entry => entry.type === 'started') || entries.some(entry => entry.type !== 'started')) throw new Error('The Workflow journal does not show this worker started and never finished')
  if (liveSession(profileDir, { sessionId: session, journalWrittenAt: statSync(journal).mtimeMs, requestPath: path })) throw new Error('The session that ran this Workflow is still running; wait for the Workflow to end')
  const worker = await readWorkerTranscript(transcript)
  if (worker.bound.get(handle) !== realpathSync(path)) throw new Error('Worker transcript does not bind this exact request')
  const limit = readProviderLimit([transcript])
  if (!limit) throw new Error('Worker transcript does not end on an account limit')
  return { kind: 'AbandonedWorkflow', agentId, transcript, limit, models: worker.models, versions: worker.versions, efforts: worker.efforts }
}

const RECORD_ROUTE_REFUSAL = 'Workflow evidence must be the record Claude Code wrote for the Workflow, <profile>/projects/<project>/<session>/workflows/wf_<run>.json of this profile, named without `..` or a symlink. A Workflow whose parent session exited has no record: give worker-stop the worker\'s own transcript instead, <profile>/projects/<project>/<session>/subagents/workflows/<runId>/agent-<id>.jsonl'

function realPath(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/).includes('..')
}

// The profile's projects directory may itself link elsewhere (profiles sharing one store), so a path through it is
// expected at that directory's real path; any other link on the way leaves the expected path different from the real one.
function expectedRealPath(profileDir: string, projects: string, path: string): string {
  const withinProjects = relative(resolve(profileDir, 'projects'), resolve(path))
  const isOutside = withinProjects === '..' || withinProjects.startsWith(`..${sep}`) || isAbsolute(withinProjects)
  return isOutside ? resolve(path) : join(projects, withinProjects)
}

function workflowRecordPath(profileDir: string, evidencePath: string): string {
  const projects = realPath(join(profileDir, 'projects'))
  const real = realPath(evidencePath)
  if (!projects || !real || hasParentSegment(evidencePath) || real !== expectedRealPath(profileDir, projects, evidencePath)) throw new Error(RECORD_ROUTE_REFUSAL)
  const [slug, session, workflows, file, ...extra] = relative(projects, real).split(sep)
  const isRecordPath = !extra.length && Boolean(slug) && slug !== '..' && /^[A-Za-z0-9-]+$/.test(session ?? '') && workflows === 'workflows' && /^wf_[A-Za-z0-9_-]+\.json$/.test(file ?? '')
  if (!isRecordPath) throw new Error(RECORD_ROUTE_REFUSAL)
  return real
}

const ENDED_WORKFLOW_STATUSES = ['completed', 'failed', 'stopped']
const ENDED_AGENT_STATES = ['done', 'error', 'stopped']
const WORKFLOW_EVIDENCE_REFUSAL = 'Workflow evidence does not establish that this exact request stopped'

interface RecordedAgent { type?: string; agentId?: string; state?: string; promptPreview?: string }

// Claude Code records a Workflow its parent session stopped as `killed` and leaves each agent that was running in the
// state it last reported. Such an agent counts as stopped only when its own transcript, beside the record, binds this
// request's owner and ends on Claude Code's interruption marker. Returns those transcripts with the latest interruption
// time, undefined when the time of one is unknown, or undefined as a whole when one agent fails.
async function interruptedAgents(recordPath: string, runId: unknown, agents: readonly RecordedAgent[], path: string, handle: string): Promise<{ transcripts: string[]; at?: number } | undefined> {
  if (typeof runId !== 'string' || !/^wf_[A-Za-z0-9_-]+$/.test(runId) || `${runId}.json` !== basename(recordPath)) return undefined
  const transcripts: string[] = []
  let at: number | undefined = -Infinity
  for (const agent of agents.filter(agent => !ENDED_AGENT_STATES.includes(agent.state ?? ''))) {
    if (typeof agent.agentId !== 'string' || !/^[A-Za-z0-9]+$/.test(agent.agentId)) return undefined
    const transcript = join(dirname(dirname(recordPath)), 'subagents', 'workflows', runId, `agent-${agent.agentId}.jsonl`)
    const interruption = existsSync(transcript) ? interruptionOf(transcript) : undefined
    if (!interruption) return undefined
    if ((await readWorkerTranscript(transcript)).bound.get(handle) !== realpathSync(path)) return undefined
    transcripts.push(transcript)
    at = interruption.at === undefined || at === undefined ? undefined : Math.max(at, interruption.at)
  }
  return { transcripts, ...(at !== undefined && Number.isFinite(at) ? { at } : {}) }
}

// A killed Workflow can be resumed, in this session or in one that takes the run over, and its agent then binds the
// request again under the same owner; every bind rewrites the request's instructions file. So the record proves the
// stop only while no session other than the record's holds the run and no bind came after the last interruption.
function assertNotResumed(recordPath: string, runId: string, path: string, interruptedAt: number | undefined, interrupted: boolean): void {
  const session = dirname(dirname(recordPath))
  const adopter = workflowRunSessions(dirname(dirname(session)), runId).find(holder => holder !== session)
  if (adopter) throw new Error(`Session ${basename(adopter)} took over this Workflow; give worker-stop the record it writes when the Workflow ends`)
  if (!interrupted) return
  let boundAt: number | undefined
  try { boundAt = statSync(`${path}.instructions.md`).mtimeMs } catch { boundAt = undefined }
  if (boundAt !== undefined && !(interruptedAt !== undefined && interruptedAt >= boundAt)) throw new Error('The request was bound again after its agent was interrupted, or the interruption has no time to place it before that bind; wait for the worker that bound it')
}

export async function stopWorkerFromWorkflow(profileDir: string, path: string, evidencePath: string) {
  if (!existsSync(`${path}.supervisor`)) throw new Error('Request has no supervised owner; use its engine recovery procedure')
  const request = readRequest(path)
  const supervisor = JSON.parse(readFileSync(`${path}.supervisor`, 'utf8'))
  const role = request.dispatch.role === 'implementer' ? 'implementer' : 'reviewer'
  if (evidencePath.endsWith('.jsonl')) {
    const evidence = await abandonedWorkflowEvidence(profileDir, path, supervisor.handle, evidencePath)
    await stopSupervisedWorker(readSupervisor(profileDir, role, supervisor.handle), { ...evidence, at: new Date().toISOString() })
    return
  }
  const recordPath = workflowRecordPath(profileDir, evidencePath)
  const evidence = JSON.parse(readFileSync(recordPath, 'utf8'))
  const workers: RecordedAgent[] | undefined = evidence.workflowProgress?.filter((worker: RecordedAgent) => worker.type === 'workflow_agent' && worker.promptPreview?.startsWith(`Bind request ${path} with `))
  if (!workers?.length) throw new Error(WORKFLOW_EVIDENCE_REFUSAL)
  let interrupted: string[] = []
  if (evidence.status === 'killed') {
    const found = await interruptedAgents(recordPath, evidence.runId, workers, path, supervisor.handle)
    if (!found) throw new Error(WORKFLOW_EVIDENCE_REFUSAL)
    assertNotResumed(recordPath, evidence.runId, path, found.at, found.transcripts.length > 0)
    interrupted = found.transcripts
  } else if (!ENDED_WORKFLOW_STATUSES.includes(evidence.status) || workers.some(worker => !ENDED_AGENT_STATES.includes(worker.state ?? ''))) {
    throw new Error(WORKFLOW_EVIDENCE_REFUSAL)
  }
  const record = readSupervisor(profileDir, role, supervisor.handle)
  // The stop record names an interrupted agent's transcript, as a stop hook's does, so its usage stays readable.
  await stopSupervisedWorker(record, { kind: 'Workflow', evidencePath: recordPath, ...(interrupted.length === 1 ? { transcript: interrupted[0] } : {}), at: new Date().toISOString() })
}
