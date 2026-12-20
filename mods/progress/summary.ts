// Plain-text summaries of a snapshot: the status line, the deck's run line, /downbeat-deck text, and the time,
// token and cost wording the deck draws.
import type {
  DownbeatProgressCheckWait as CheckWait,
  DownbeatProgressClaim as Claim,
  DownbeatProgressInfraCause as InfraCause,
  DownbeatProgressInfraRetry as InfraRetry,
  DownbeatProgressRun as RunView,
  DownbeatProgressSnapshot as Snapshot,
  DownbeatProgressStage as StageView,
} from './types.ts'
import { LIMITS } from './scan.ts'

const minutesSince = (now: number, at: number): number => Math.max(0, Math.round((now - at) / 60_000))

/** How long since `at`, as a span: "<1m", "5m", "3h", "2d". */
export function ago(now: number, at: number | undefined): string {
  if (!at) return '—'
  const minutes = minutesSince(now, at)
  if (minutes < 1) return '<1m'
  if (minutes < 90) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`
}

/** When `at` was, as a phrase: "just now", "5m ago". */
export function since(now: number, at: number | undefined): string {
  if (!at) return '—'
  return minutesSince(now, at) < 1 ? 'just now' : `${ago(now, at)} ago`
}

export function clock(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** A span of time to the nearest minute, as `ago` rounds: "<1m", "45m", "1h12m", "2d3h". */
export function duration(ms: number): string {
  const minutes = Math.round(Math.max(0, ms) / 60_000)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h${minutes % 60 > 0 ? `${minutes % 60}m` : ''}`
  return `${Math.floor(hours / 24)}d${hours % 24 > 0 ? `${hours % 24}h` : ''}`
}

/** A token count as people read one: "950", "182k", "3.1M". */
export function tokenCount(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens))
  if (tokens < 999_500) return `${Math.round(tokens / 1_000)}k`
  return `${(tokens / 1_000_000).toFixed(1)}M`
}

export function dollars(usd: number): string {
  return `$${usd.toFixed(2)}`
}

export function visibleRuns(snap: Snapshot, showDormant: boolean): RunView[] {
  return snap.runs.filter(run => showDormant || run.liveness !== 'dormant')
}

export function currentWave(run: RunView): number {
  const index = run.waves.findIndex(wave => wave.status !== 'merged')
  return index < 0 ? run.waves.length : index + 1
}

export function claimText(claim: Claim, now: number): string {
  if (claim.kind === 'controller') return `${claim.stage}: controller claim, pid ${claim.pid ?? '?'}`
  const state = claim.state === 'running' ? `running ${ago(now, claim.sinceMs)}, last write ${since(now, claim.lastTouchMs)}`
    : claim.state === 'completed' ? 'completed, waiting for the controller to record it'
    : claim.state === 'stopped' ? 'stopped without result: reconcile'
    : claim.state === 'cancelled' ? 'cancelled' : 'queued, not started'
  return `${claim.stage}: ${claim.role ?? 'worker'} ${state}`
}

const INFRA_CAUSE_LABEL: Record<InfraCause, string> = { 'infra-network': 'network', 'infra-auth': 'auth', 'parent-exit': 'parent exit', 'provider-limit': 'usage limit' }

const nextAt = (now: number, at: number | undefined): string => at !== undefined && at > now ? `, next ${clock(at)}` : ''

function checkWaitText(wait: CheckWait, now: number): string {
  if (wait.reason === 'exit-75') return `waiting: env retry ${wait.attempts ?? '?'}/${wait.limit ?? '?'}${nextAt(now, wait.retryAtMs)}`
  if (wait.reason === 'foreign') return `waiting: foreign vitest pids ${(wait.foreign ?? []).join(', ') || '?'} ${ago(now, wait.sinceMs)}`
  return `waiting: vitest lock held by ${wait.holder ?? 'another run'} ${ago(now, wait.sinceMs)}`
}

function infraRetryText(retry: InfraRetry, now: number): string {
  return `retry ${retry.attempt}${retry.cap === null ? '' : `/${retry.cap}`} ${INFRA_CAUSE_LABEL[retry.cause]}${nextAt(now, retry.retryAtMs)}`
}

/** What holds a stage up and clears without anyone acting: its check's wait, else its latest infrastructure retry. */
export function stageNote(stage: StageView, now: number): string | undefined {
  if (stage.checkWait) return checkWaitText(stage.checkWait, now)
  return stage.infraRetry && infraRetryText(stage.infraRetry, now)
}

function noteSuffix(stage: StageView, now: number): string {
  const note = stageNote(stage, now)
  return note ? ` · ${note}` : ''
}

function isHeld(stage: StageView, now: number): boolean {
  if (stage.status === 'blocked') return false
  return stage.checkWait !== undefined || (stage.infraRetry?.retryAtMs ?? 0) > now
}

/** The one-line summary the status line and the pane's run rows share. */
export function runLine(run: RunView, now: number): string {
  if (run.status === 'unknown' && run.liveness === 'dormant') return `dormant, last activity ${since(now, run.lastActivityMs)}`
  const running = run.claims.find(claim => claim.kind === 'dispatch' && claim.state === 'running')
  const stuck = run.claims.find(claim => claim.kind === 'dispatch' && (claim.state === 'stopped' || claim.state === 'completed'))
  const reviewing = run.stages.find(stage => stage.status === 'running' && stage.review === 'review' && stage.panel.length > 0)
  const blocked = run.stages.find(stage => stage.status === 'blocked')
  const held = run.stages.find(stage => isHeld(stage, now))
  const doing = held ? `${held.id} ${stageNote(held, now)}`
    : running ? `${running.stage} ${running.role} ${ago(now, running.sinceMs)}`
    : stuck ? `${stuck.stage} ${stuck.role} ${stuck.state === 'stopped' ? 'stopped without result: reconcile' : 'done, awaiting controller'}`
    : run.status === 'awaiting-merge' ? 'awaiting /finalize-plan'
    : run.status === 'merged' ? 'merged'
    : run.status === 'abandoned' ? 'abandoned'
    : blocked ? `blocked at ${blocked.id}`
    : reviewing ? `${reviewing.id} review ${reviewing.verdicts.pass + reviewing.verdicts.changes + reviewing.verdicts.incomplete}/${reviewing.panel.length}`
    : `${run.liveness}, ${ago(now, run.lastActivityMs)} quiet`
  return `wave ${Math.min(currentWave(run), run.waves.length)}/${run.waves.length} · ${run.merged}/${run.total} merged · ${doing}`
}

/**
 * The runs the status line and the band speak for, in snapshot order (the bound run first): every live or waiting
 * run, and every blocked or awaiting-merge run with activity within LIMITS.waitingMs.
 */
export function shownRuns(snap: Snapshot, now: number): RunView[] {
  return snap.runs.filter(run => run.liveness === 'live' || run.liveness === 'waiting'
    || ((run.liveness === 'blocked' || run.liveness === 'awaiting-merge') && now - run.lastActivityMs < LIMITS.waitingMs))
}

export function statusText(snap: Snapshot, now: number): string | undefined {
  const runs = shownRuns(snap, now)
  const lead = runs[0]
  if (!lead) return undefined
  const line = `downbeat ${lead.plan}: ${runLine(lead, now)}${runs.length > 1 ? ` (+${runs.length - 1} more)` : ''}`
  return line.length > 110 ? `${line.slice(0, 109)}…` : line
}

export function textSummary(snap: Snapshot, now: number): string {
  const runs = visibleRuns(snap, false)
  if (!runs.length) return `No active Downbeat runs under ${snap.root || 'this checkout'} (${snap.runs.length} dormant).`
  return runs.map(run => [
    `${run.plan} (${run.id}) ${run.status}, ${run.liveness}${run.checkpoint ? `, checkpoint ${run.checkpoint.mode}` : ''}: ${runLine(run, now)}`,
    ...run.stages.filter(stage => stage.status !== 'merged').map(stage => `  ${stage.id} ${stage.status}${stage.review ? ` review=${stage.review} r${stage.round}` : ''} pass=${stage.verdicts.pass} changes=${stage.verdicts.changes} pending=${stage.verdicts.pending} open=${stage.open.blocker}B/${stage.open.major}M${noteSuffix(stage, now)}`),
    ...run.claims.map(claim => `  claim ${claimText(claim, now)}`),
    ...(run.error ? [`  error: ${run.error}`] : []),
  ].join('\n')).join('\n')
}

