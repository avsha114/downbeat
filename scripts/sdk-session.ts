import { query, type Options, type SDKMessage, type SDKRateLimitInfo, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { isObject, milliseconds, rateWindows, type RateWindow } from './lib/checkpoint-protocol.js'
import { isServingModel, type ModelFallback } from './served-model.js'

export const SDK_TIMEOUT_MS = 20 * 60 * 1000
export const SDK_MAX_CONTINUATIONS = 2
const WARNING_MS = 2 * 60 * 1000

export interface SdkAttempt {
  session: string
  stopReason: string | null
  subtype: string
  numTurns: number
  costUsd: number
  usage: unknown
  modelUsage: unknown
}
interface SdkExecution { continuations: number; models: string[]; attempts: SdkAttempt[] }
export interface SdkEvent {
  type: string
  elapsedMs: number
  session?: string
  model?: string
  text?: string
  tool?: string
  attempt?: SdkAttempt
  errors?: string[]
  terminalReason?: unknown
  /** The account's rate-limit windows a `rate-limit` event reports, in the checkpoint heartbeat's units. */
  rateLimits?: RateWindow[]
}

const percent = (fraction: number) => Math.round(fraction * 10_000) / 100
const resetTime = (seconds: unknown) => typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? { resetsAt: new Date(seconds * 1000).toISOString() } : {}

/**
 * The windows one SDK rate_limit_event reports, as percent used with an ISO reset. Its top level is the window that
 * limits the session, with utilization as a fraction (above 1 past a cap) and the reset in epoch seconds; a rejected
 * window is used up whatever its utilization says. Claude Code 2.1.289 also sends `unifiedWindows`, every window it
 * tracks, which the SDK types leave out. One reading per window instance is kept, the highest.
 */
export function rateLimitWindows(info: SDKRateLimitInfo): RateWindow[] {
  const candidates: unknown[] = []
  const { rateLimitType, utilization } = info
  if (rateLimitType && (info.status === 'rejected' || (typeof utilization === 'number' && Number.isFinite(utilization)))) {
    const used = typeof utilization === 'number' && Number.isFinite(utilization) ? percent(utilization) : 0
    candidates.push({ kind: rateLimitType, percentUsed: info.status === 'rejected' ? Math.max(100, used) : used, ...resetTime(info.resetsAt) })
  }
  const unified = (info as { unifiedWindows?: unknown }).unifiedWindows
  if (isObject(unified)) {
    for (const [kind, window] of Object.entries(unified)) {
      if (isObject(window) && typeof window.utilization === 'number' && Number.isFinite(window.utilization)) candidates.push({ kind, percentUsed: percent(window.utilization), ...resetTime(window.resetsAt) })
    }
  }
  const instances = new Map<string, RateWindow>()
  for (const window of rateWindows(candidates)) {
    const key = `${window.kind}@${window.resetsAt ?? ''}`
    const known = instances.get(key)
    if (!known || window.percentUsed > known.percentUsed) instances.set(key, window)
  }
  return [...instances.values()]
}

/**
 * The newest reading of each window kind the SDK children of one process reported. Their traffic never
 * reaches a session heartbeat, so a gate weighs these beside the heartbeats'. Within one window instance use only
 * rises; a later reset time is a newer instance.
 */
export class SdkRateLimits {
  private readonly latest = new Map<string, RateWindow>()
  record(event: SdkEvent): void {
    if (event.type !== 'rate-limit') return
    for (const window of event.rateLimits ?? []) {
      const known = this.latest.get(window.kind)
      const before = milliseconds(known?.resetsAt)
      const after = milliseconds(window.resetsAt)
      const newer = !known || before === undefined || after === undefined ? true : after === before ? window.percentUsed > known.percentUsed : after > before
      if (newer) this.latest.set(window.kind, window)
    }
  }
  windows(): RateWindow[] { return [...this.latest.values()] }
}

export async function runSdkSession(prompt: string, options: Options, validate: (value: unknown) => unknown, onEvent?: (event: SdkEvent) => void) {
  const started = Date.now()
  const deadline = started + SDK_TIMEOUT_MS
  const maxTurns = options.maxTurns!
  const abort = options.abortController!
  const attempts: SdkAttempt[] = []
  const models = new Set<string>()
  const fallbacks: ModelFallback[] = []
  let claudeCodeVersion: string | undefined
  let turns = 0
  let resume: string | undefined
  let lastSignal = started
  const emit = (event: Omit<SdkEvent, 'elapsedMs'>) => onEvent?.({ ...event, elapsedMs: Date.now() - started })
  // This text also arrives after tool results, where orders read like injected instructions; it states facts only.
  const timing = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    return `Worker elapsed ${Math.floor((Date.now() - started) / 1000)}s / ${SDK_TIMEOUT_MS / 1000}s; ${remaining}s remain before the SDK deadline.${remaining <= WARNING_MS / 1000 ? ' The final two minutes have begun.' : ''}`
  }
  const timingHook: NonNullable<Options['hooks']>['PostToolUse'] = [{ hooks: [async () => {
    if (Date.now() - lastSignal < 60_000) return {}
    lastSignal = Date.now()
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: timing() } }
  }] }]
  const timer = setTimeout(() => abort.abort(), SDK_TIMEOUT_MS)
  const heartbeat = setInterval(() => emit({ type: 'heartbeat', text: timing() }), 60_000)
  let nextPrompt = `${prompt}\n\nSDK execution deadline: ${new Date(deadline).toISOString()}. ${timing()} Downbeat timing notices after tool results report the time left. In the final two minutes, persist the required result: if acceptance is unfinished, an incomplete result lists completed checks and exact remaining work.`
  try {
    for (let continuation = 0; continuation <= SDK_MAX_CONTINUATIONS; continuation++) {
      if (abort.signal.aborted || Date.now() >= deadline) throw new Error('SDK worker deadline exceeded')
      const stream = query({ prompt: nextPrompt, options: {
        ...options, ...(resume ? { resume } : {}), maxTurns: maxTurns - turns,
        hooks: { ...options.hooks, PostToolUse: [...(options.hooks?.PostToolUse ?? []), ...timingHook] },
      } })
      let result: SDKResultMessage | undefined
      const activeTasks = new Set<string>()
      try {
        for await (const message of stream) {
          observe(message)
          if (message.type === 'system' && message.subtype === 'task_started' && !message.ambient && !message.skip_transcript) activeTasks.add(message.task_id)
          if (message.type === 'system' && message.subtype === 'task_notification') activeTasks.delete(message.task_id)
          if (message.type !== 'result') continue
          if (abort.signal.aborted || Date.now() >= deadline) throw new Error('SDK worker deadline exceeded')
          if (activeTasks.size) {
            emit({ type: 'waiting', text: `Waiting for ${activeTasks.size} worker task(s) to settle before accepting a result.` })
            continue
          }
          result = message
          break
        }
        if (!result) throw new Error(activeTasks.size ? 'SDK worker ended with background work still active; inspect its session before recovery' : 'SDK worker returned no final result')
        const attempt: SdkAttempt = { session: result.session_id, stopReason: result.stop_reason ?? null, subtype: result.subtype, numTurns: result.num_turns, costUsd: result.total_cost_usd, usage: result.usage, modelUsage: result.modelUsage ?? {} }
        attempts.push(attempt)
        emit({ type: 'result', session: result.session_id, attempt, terminalReason: result.terminal_reason, ...('errors' in result ? { errors: result.errors } : {}) })
        if (result.subtype !== 'success' || result.is_error || (result.stop_reason && !['end_turn', 'tool_use'].includes(result.stop_reason)) || (result.terminal_reason && result.terminal_reason !== 'completed')) {
          const details = 'errors' in result ? result.errors.join('; ') : result.result
          throw new Error(`SDK worker ${result.subtype}; stop=${result.stop_reason ?? 'unknown'}; terminal=${result.terminal_reason ?? 'unknown'}; ${details?.slice(0, 2000) ?? ''}`)
        }
        if (resume && result.session_id !== resume) throw new Error('SDK continuation returned a different session')
        if (result.num_turns + turns > maxTurns) throw new Error('SDK worker exceeded its shared turn budget')
        if (result.structured_output !== undefined) {
          validate(result.structured_output)
          return {
            result: result.structured_output, session: result.session_id,
            costUsd: attempts.reduce((sum, entry) => sum + entry.costUsd, 0),
            usage: attempts.length === 1 ? result.usage : { sessions: attempts.map(entry => entry.usage) },
            durationMs: Date.now() - started,
            sdk: { continuations: continuation, models: [...models], attempts } satisfies SdkExecution,
            served: { models: [...models], ...(claudeCodeVersion ? { claudeCodeVersion } : {}), source: 'sdk-stream' as const, ...(fallbacks.length ? { fallbacks } : {}) },
          }
        }
        if (result.stop_reason !== 'end_turn') throw new Error(`Cannot continue SDK worker after stop=${result.stop_reason ?? 'unknown'}`)
        if (!Number.isInteger(result.num_turns) || result.num_turns < 1 || !result.session_id) throw new Error('Cannot continue SDK worker without session and turn accounting')
        turns += result.num_turns
        if (turns >= maxTurns) throw new Error('SDK worker turn budget exhausted without a structured result')
        if (continuation === SDK_MAX_CONTINUATIONS) throw new Error('SDK worker stopped without a structured result after two continuations')
        resume = result.session_id
        nextPrompt = `No structured completion was submitted. Continue the remaining acceptance items and required checks in this same worktree. If blocked or partial, submit the required incomplete result with the concrete blocker and remaining work. Do not repeat completed work or change scope. ${timing()} Remaining model turns: ${maxTurns - turns}.`
        emit({ type: 'continuation', session: resume, text: `Continuing unfinished worker (${continuation + 1}/${SDK_MAX_CONTINUATIONS}); ${maxTurns - turns} model turns remain.` })
      } finally { stream.close() }
    }
    throw new Error('SDK worker continuation limit exceeded')
  } catch (error) {
    const failure = abort.signal.aborted ? new Error('SDK worker deadline exceeded; inspect retained work and diagnostics before recovery') : error
    emit({ type: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    throw failure
  } finally { clearTimeout(timer); clearInterval(heartbeat) }

  function observe(message: SDKMessage) {
    if (message.type === 'system' && message.subtype === 'init') claudeCodeVersion = message.claude_code_version
    if (message.type === 'rate_limit_event') {
      const rateLimits = rateLimitWindows(message.rate_limit_info)
      if (rateLimits.length) emit({ type: 'rate-limit', session: message.session_id, rateLimits, text: `Rate limit ${message.rate_limit_info.status}: ${rateLimits.map(window => `${window.kind} ${window.percentUsed}%`).join(', ')}` })
    }
    if (message.type === 'system' && message.subtype === 'model_refusal_fallback' && message.scope !== 'local') {
      fallbacks.push({ from: message.original_model, to: message.fallback_model, ...(message.api_refusal_category ? { category: message.api_refusal_category } : {}) })
      emit({ type: 'fallback', session: message.session_id, model: message.fallback_model, text: `${message.original_model} refused (${message.api_refusal_category ?? 'uncategorized'}); the session continues on ${message.fallback_model}` })
    }
    if (message.type === 'assistant') {
      if (message.parent_tool_use_id === null && isServingModel(message.message.model)) models.add(message.message.model)
      for (const block of message.message.content) {
        if (block.type === 'text') emit({ type: 'progress', session: message.session_id, model: message.message.model, text: block.text.slice(0, 2000) })
        if (block.type === 'tool_use') emit({ type: 'tool', session: message.session_id, tool: block.name })
      }
    } else if (message.type === 'system' && ['task_started', 'task_notification', 'task_progress'].includes(message.subtype)) {
      emit({ type: message.subtype, session: message.session_id, ...('summary' in message && message.summary ? { text: message.summary.slice(0, 2000) } : {}) })
    }
  }
}
