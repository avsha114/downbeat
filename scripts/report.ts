import type { CheckWait, Run, StageRun } from './runner.js'
import { abandonReason, infraRetryCap, isInfraCause, stageInfraRetries } from './journal.js'
import { pidLiveness } from './lib/process.js'
import { servedEffortNotes, servedEffortWarnings, servedModelWarnings } from './served-model.js'
import { estimatedRunCost, estimateUsageCost, LIST_PRICES } from './list-prices.js'
import { dispatchLabel, receiptsWithServedTools, servedToolWarnings } from './served-tools.js'
import { isWorkerUsage, type ModelTokens, type TokenCounts, type WorkerUsage } from './transcript-evidence.js'

export function literal(value: string): string {
  return value.replace(/[&<>|\\\r\n`\[\]*_]/g, character => /[\r\n]/.test(character) ? ' ' : `&#${character.charCodeAt(0)};`)
}

/** Tabs, line breaks and spaces: the blanks a reason is cut between. Every other blank belongs to the word it is in. */
const WORD_BREAK = /[\t\n\v\f\r \u0085\u2028\u2029]/

/**
 * `text` cut to at most `most` characters and an ellipsis, between words: at the last blank at or before the limit, so
 * a word the cut would split is left out whole, and a first word that alone runs past the limit leaves only the
 * ellipsis. report.md is written before any redaction and the deck redacts it only as it draws the Report tab, so a cut
 * inside a word could leave a fragment of a secret too short to recognise. Mirrors cutBetweenWords in
 * mods/lib/text.ts, which scripts/ does not import, except that it never cuts inside a word.
 */
export function cutReason(text: string, most: number): string {
  if (text.length <= most) return text
  const kept = text.slice(0, most)
  if (WORD_BREAK.test(text.charAt(most))) return `${kept.trimEnd()}…`
  let lastBreak = kept.length - 1
  while (lastBreak >= 0 && !WORD_BREAK.test(kept.charAt(lastBreak))) lastBreak -= 1
  return `${kept.slice(0, Math.max(lastBreak, 0)).trimEnd()}…`
}

function costLine(run: Run): string {
  const dispatches = run.receipts.length
  const estimate = estimatedRunCost(run)
  const unpriced = estimate.unpriced.length ? `; unpriced: ${literal(estimate.unpriced.join(', '))}` : ''
  return `Dispatches: ${dispatches}; estimated list-price cost: ${estimate.covered ? `$${estimate.usd.toFixed(4)} for ${estimate.covered} of ${dispatches} dispatches (Anthropic list prices retrieved ${LIST_PRICES.retrieved}; not an invoice${unpriced})` : 'unavailable'}`
}

/**
 * One line saying why a stage's check is not running: whose vitest lock it waits for, which foreign runs, or its next
 * retry after exit 75. Undefined when the stage records no wait, or when the controller that recorded it is gone, since
 * a dead controller's wait is no longer happening, whatever process group its claim's check number names.
 */
export function stageWaitLine(stage: Pick<StageRun, 'claim' | 'checkWait'>, now = Date.now()): string | undefined {
  if (!stage.checkWait || !stage.claim || !pidLiveness(stage.claim.pid, stage.claim.pidStart, 'Controller process').alive) return undefined
  return checkWaitLine(stage.checkWait, now)
}

function checkWaitLine(wait: CheckWait, now: number): string {
  if (wait.reason === 'exit-75') return `environment exit, retry ${wait.attempts ?? '?'}/${wait.limit ?? '?'} at ${wait.retryAt ?? 'an unrecorded time'}`
  const waited = duration(now - Date.parse(wait.since))
  if (wait.reason === 'foreign') return `waiting for foreign vitest (pids ${(wait.foreign ?? []).join(', ')}) for ${waited}`
  const group = wait.holder?.pgid === undefined ? '' : ` (process group ${wait.holder.pgid})`
  return `vitest lock held by ${wait.holder ? `${wait.holder.runId}/${wait.holder.stage}` : 'another run'} for ${waited}${group}`
}

/** `retry <n>/<cap> (<cause>)`, with ` at <time>` when the retry waits; a cause without a cap reads `unbounded`. */
export function infraRetryText(attempt: number, cap: number | null, cause: string, retryAt?: string): string {
  return `retry ${attempt}/${cap ?? 'unbounded'} (${cause})${retryAt ? ` at ${retryAt}` : ''}`
}

function attemptCell(event: NonNullable<Run['events']>[number]): string {
  if (event.attempt === undefined || !isInfraCause(event.cause)) return '—'
  return `${event.attempt}/${infraRetryCap(event.cause) ?? 'unbounded'}`
}

function infraRetryLines(run: Run): string[] {
  const lines = Object.keys(run.stages).flatMap(id => {
    const retries = stageInfraRetries(run.events, id)
    return retries ? [`- Infra retries, stage ${literal(id)}: ${literal(infraRetryText(retries.count, retries.cap, retries.lastCause, retries.retryAt))}`] : []
  })
  return lines.length ? ['', ...lines] : []
}

function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

function count(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function tokenCells(tokens: TokenCounts): string {
  return `${count(tokens.inputTokens)} | ${count(tokens.cacheReadTokens)} | ${count(tokens.cacheWrite5mTokens)} / ${count(tokens.cacheWrite1hTokens)} | ${count(tokens.outputTokens)}`
}

function dollars(cost: { usd: number; unpriced: string[] }): string {
  if (cost.unpriced.length && !cost.usd) return 'unpriced'
  return `$${cost.usd.toFixed(4)}${cost.unpriced.length ? ' + unpriced' : ''}`
}

function workerUsageLines(run: Run): string[] {
  const measured = run.receipts.flatMap(receipt => isWorkerUsage(receipt.usage) ? [{ receipt, usage: receipt.usage }] : [])
  if (!measured.length) return []
  const lines = ['', '## Worker usage', '', `Read from the worker transcripts of ${measured.length} of ${run.receipts.length} dispatches.`, '', '| Stage / role / round | Served | Input | Cache read | Cache write 5m / 1h | Output | Est. USD |', '|---|---|---:|---:|---:|---:|---:|']
  const models = new Map<string, { model: string; tokens: ModelTokens; charged: boolean }>()
  const total: TokenCounts = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }
  let messages = 0
  let incomplete = 0
  let nonStandard = 0
  for (const { receipt, usage } of measured) {
    lines.push(`| ${literal(receipt.stage)} / ${literal(receipt.role)} / ${receipt.round} | ${literal((receipt.served?.models ?? Object.keys(usage.byModel)).join(', '))} | ${tokenCells(usage)} | ${dollars(estimateUsageCost(usage))} |`)
    for (const field of Object.keys(total) as Array<keyof TokenCounts>) total[field] += usage[field]
    incomplete += usage.outputIncompleteMessages ?? 0
    nonStandard += usage.nonStandardMessages ?? 0
    const buckets: Array<[WorkerUsage['byModel'] | undefined, string, boolean]> = [[usage.byModel, '', true], [usage.advisor, ' (advisor)', true], [usage.refused, ' (refused)', false]]
    for (const [bucket, suffix, charged] of buckets) {
      for (const [model, tokens] of Object.entries(bucket ?? {})) {
        const entry = models.get(`${model}${suffix}`) ?? { model, charged, tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, messages: 0 } }
        for (const field of Object.keys(entry.tokens) as Array<keyof ModelTokens>) entry.tokens[field] += tokens[field]
        if (charged) messages += tokens.messages
        models.set(`${model}${suffix}`, entry)
      }
    }
  }
  lines.push('', '| Model | Messages | Input | Cache read | Cache write 5m / 1h | Output | Est. USD |', '|---|---:|---:|---:|---:|---:|---:|')
  for (const [label, { model, tokens, charged }] of models) {
    lines.push(`| ${literal(label)} | ${count(tokens.messages)} | ${tokenCells(tokens)} | ${charged ? dollars(estimateUsageCost({ byModel: { [model]: tokens } })) : 'not charged'} |`)
  }
  lines.push(`| Total | ${count(messages)} | ${tokenCells(total)} | ${dollars(estimatedRunCost(run))} |`)
  const notes = [
    ...(incomplete ? [`- Messages whose final usage was never written, so their output is undercounted: ${incomplete}.`] : []),
    ...(nonStandard ? [`- Messages served in fast mode or with US-only inference, estimated at standard rates: ${nonStandard}.`] : []),
    ...measured.flatMap(({ receipt, usage }) => compactionNotes(receipt, usage)),
  ]
  if (notes.length) lines.push('', ...notes)
  return lines
}

function compactionItem(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('trigger' in value) || typeof value.trigger !== 'string') return undefined
  const preTokens = 'preTokens' in value ? value.preTokens : undefined
  const size = typeof preTokens === 'number' && Number.isFinite(preTokens) && preTokens > 0 ? `${count(preTokens)} tokens` : 'an unrecorded size'
  return `${value.trigger} at ${size}`
}

function compactionNotes(receipt: Run['receipts'][number], usage: WorkerUsage): string[] {
  const recorded: unknown = usage.compactions
  const items = Array.isArray(recorded) ? recorded.map(compactionItem).filter((item): item is string => item !== undefined) : []
  return items.length ? [`- Context compactions, ${literal(dispatchLabel(receipt))}: ${items.length} (${literal(items.join('; '))}).`] : []
}

function servedToolsLines(run: Run): string[] {
  const recorded = receiptsWithServedTools(run.receipts)
  if (!recorded.length) return []
  const rows = new Map<string, { tools: string[]; labels: string[] }>()
  for (const { receipt, tools } of recorded) {
    const key = [...tools].sort().join('\0')
    const row = rows.get(key) ?? { tools, labels: [] }
    const label = dispatchLabel(receipt)
    if (!row.labels.includes(label)) row.labels.push(label)
    rows.set(key, row)
  }
  return [
    '', '## Served tools', '',
    `Recorded for ${recorded.length} of ${run.receipts.length} dispatches from the tool lists their API requests carried (Claude Code 2.1.300 and later). Each list is compared with its role's worker definition; StructuredOutput and advisor are Claude Code's own additions.`,
    '', '| Tools | Dispatches |', '|---|---|',
    ...[...rows.values()].map(({ tools, labels }) => `| ${literal(tools.join(', '))} | ${literal(labels.join(', '))} |`),
    ...servedToolWarnings(run.receipts).map(warning => `- Warning: ${literal(warning)}`),
  ]
}

// Repairs never see earlier suggestions, so every implementation of a stage contributes, each suggestion once.
export function implementerSuggestions(run: Run): Array<{ stage: string; suggestion: string }> {
  const seen = new Set<string>()
  return run.receipts.flatMap(receipt => {
    const result = receipt.role === 'implementer' ? receipt.result : undefined
    const suggestions = result && typeof result === 'object' && 'suggestions' in result && Array.isArray(result.suggestions) ? result.suggestions : []
    return suggestions.filter((item): item is string => typeof item === 'string' && !seen.has(`${receipt.stage}\0${item}`) && Boolean(seen.add(`${receipt.stage}\0${item}`))).map(suggestion => ({ stage: receipt.stage, suggestion }))
  })
}

export function renderReport(run: Run): string {
  const lines = [
    `# Downbeat run ${literal(run.id)}`, '', `Status: **${run.status}**`,
    ...(run.status === 'abandoned' ? [`Abandoned: ${literal(abandonReason(run) ?? 'no reason recorded')}`] : []),
    `Plan SHA-256: ${run.planHash}`, `Base revision: ${run.parentHead}`,
    `Reviewed revision: ${run.integratedHead ?? 'not yet established'}`,
    `Plan branch: ${literal(run.branch)}`, `Plan worktree: ${literal(run.worktree)}`,
    costLine(run),
    '', '| Stage | Status | Repairs | Open | Checks |', '|---|---|---:|---:|---|',
  ]
  for (const [id, stage] of Object.entries(run.stages)) {
    const waiting = stageWaitLine(stage)
    const checks = waiting ? `waiting: ${literal(waiting)}` : stage.checksPassed ? 'passed' : 'not passed'
    lines.push(`| ${stage.ordinal ?? '—'}. ${literal(id)} | ${stage.status} | ${stage.review.rounds} | ${stage.review.open.length} | ${checks} |`)
  }
  const served = run.receipts.filter(receipt => receipt.served)
  lines.push('', '## Served models', '', `Recorded for ${served.length} of ${run.receipts.length} dispatches. Workflow workers are recorded after their transcripts close. Served effort is the effort the worker's requests carried, \`unknown\` when nothing recorded it; Claude Code's own lowering of xhigh and max to high is a note, not a warning.`)
  if (served.length) {
    lines.push('', '| Stage / role / round | Requested | Served | Served effort | Claude Code |', '|---|---|---|---|---|')
    for (const receipt of served) lines.push(`| ${literal(receipt.stage)} / ${literal(receipt.role)} / ${receipt.round} | ${literal(receipt.model ?? 'unknown')} / ${literal(receipt.effort ?? 'unknown')} | ${literal(receipt.served!.models.join(', ') || 'unavailable')} | ${literal(receipt.served!.efforts?.join(', ') ?? 'unknown')} | ${literal(receipt.served!.claudeCodeVersion ?? 'unknown')} |`)
  }
  for (const warning of servedModelWarnings(run.receipts)) lines.push(`- Warning: ${literal(warning)}`)
  for (const warning of servedEffortWarnings(run.receipts)) lines.push(`- Warning: ${literal(warning)}`)
  for (const note of servedEffortNotes(run.receipts)) lines.push(`- Note: ${literal(note)}`)
  lines.push(...servedToolsLines(run))
  lines.push(...workerUsageLines(run))
  const suggestions = implementerSuggestions(run)
  if (suggestions.length) {
    lines.push('', '## Implementer suggestions', '', 'Changes an implementer judged worthwhile but outside its brief, from every implementation of each stage. None were made.', '')
    for (const { stage, suggestion } of suggestions) lines.push(`- ${literal(stage)}: ${literal(suggestion)}`)
  }
  lines.push('', '## Findings and observations', '')
  for (const [id, stage] of Object.entries(run.stages)) {
    if (stage.error) lines.push(`- ${literal(id)}: ${literal(stage.error)}`)
    for (const finding of [...stage.review.open, ...stage.review.notes]) {
      lines.push(`- ${literal(id)} / ${finding.reviewer} / ${finding.severity}: ${literal(finding.description)} — ${literal(finding.file)}`)
      lines.push(`  Evidence: ${literal(finding.evidence)}. Fixed when: ${literal(finding.fixedWhen)}.`)
    }
  }
  // The journal holds its events as raw JSON, so this table is where an operator reads amendments,
  // reconciliations and released claims.
  const reason = (text: string) => literal(cutReason(text, 300))
  const recovery = (run.events ?? []).filter(event => event.kind !== 'checkpoint')
  if (recovery.length) {
    lines.push('', '## Recovery history', '', '| When | Event | Stage | Cause | Attempt | Reason |', '|---|---|---|---|---|---|')
    for (const event of recovery) {
      lines.push(`| ${literal(event.at)} | ${literal(event.kind)} | ${literal(event.stage ?? '—')} | ${literal(event.cause ?? '—')} | ${attemptCell(event)} | ${reason(event.reason)} |`)
    }
    lines.push(...infraRetryLines(run))
  }
  const checkpoints = (run.events ?? []).filter(event => event.kind === 'checkpoint')
  if (checkpoints.length) {
    lines.push('', '## Parent checkpoints', '', '| When | Mode | Reason |', '|---|---|---|')
    for (const event of checkpoints) lines.push(`| ${literal(event.at)} | ${literal(event.mode ?? '—')} | ${reason(event.reason)} |`)
    // One row at a time a missing heartbeat reads like policy; on every row it is a broken measurement, unless a working
    // heartbeat itself reported the non-interactive session that policy skips.
    if (checkpoints.length > 1 && !checkpoints[0].reason.includes('non-interactive') && checkpoints.every(event => event.mode === 'fallback' && event.reason === checkpoints[0].reason)) {
      lines.push('', `- Alarm: all ${checkpoints.length} parent checkpoints fell back for the same reason, so checkpoint compaction never ran: ${reason(checkpoints[0].reason)}. Check the checkpoint mod and its heartbeat before reading this as policy.`)
    }
  }
  if (run.error) lines.push('', `Run error: ${literal(run.error)}`)
  lines.push('', `Check outputs are retained in the run directory as stage/round check logs. Receipts are in run.json. Workflow and serial usage is read from each worker's transcript: the last record of every API message, advisor legs at their own model, and refused legs listed but not charged. The estimate prices that usage at Anthropic's standard list prices retrieved ${LIST_PRICES.retrieved} (no batch, fast-mode, data-residency or negotiated pricing); it is not an invoice.`, '')
  return lines.join('\n')
}
