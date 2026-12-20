// The findings ledger: every review finding a run's journal holds, by the rule that
// produced it. The journal keeps only open findings and minor notes (review.ts
// collectReviews splices a resolved finding out), so pending and resolved ones
// come from the reviewer receipts. Finding ids are unique only per stage and
// reviewer, so every comparison keys on all three.
import type { DownbeatProgressFinding as Finding } from './types.ts'

/** The parts of a journal stage the ledger reads, as they may stand in any journal. */
export type LedgerStage = { review?: { open?: unknown; notes?: unknown } }
/** The parts of a receipt the ledger reads; its owner is `role`. */
export type LedgerReceipt = { stage?: unknown; role?: unknown; round?: unknown; result?: unknown; filed?: unknown }

type Raised = Omit<Finding, 'stage' | 'reviewer' | 'state' | 'round'>

const SEVERITIES = new Set<string>(['blocker', 'major', 'minor'])

const keyOf = (stage: string, reviewer: string, id: string): string => JSON.stringify([stage, reviewer, id])

/**
 * The ledger and how many recorded findings it could not read. Order: by stage as the journal lists them, then open,
 * pending, resolved and notes.
 */
export function findingsLedger(stages: Readonly<Record<string, LedgerStage>>, receipts: readonly LedgerReceipt[]): { findings: Finding[]; unreadable: number } {
  let unreadable = 0
  const byStage = new Map<string, { open: Finding[]; pending: Finding[]; resolved: Finding[]; notes: Finding[] }>()
  const bucket = (stage: string) => {
    const lists = byStage.get(stage) ?? { open: [], pending: [], resolved: [], notes: [] }
    byStage.set(stage, lists)
    return lists
  }
  const openKeys = new Set<string>()
  for (const [stage, entry] of Object.entries(stages)) {
    const lists = bucket(stage)
    for (const [recorded, state, target] of [[entry?.review?.open, 'open', lists.open], [entry?.review?.notes, 'note', lists.notes]] as const) {
      for (const item of Array.isArray(recorded) ? recorded : []) {
        const finding = raisedFinding(item)
        const reviewer = item && typeof item === 'object' ? (item as { reviewer?: unknown }).reviewer : undefined
        if (!finding || typeof reviewer !== 'string') {
          unreadable += 1
          continue
        }
        if (state === 'open') openKeys.add(keyOf(stage, reviewer, finding.id))
        target.push({ stage, ...finding, reviewer, state })
      }
    }
  }

  const reviews = reviewerReports(receipts)
  for (const report of reviews) {
    if (report.isFiled) continue
    for (const finding of report.findings) {
      if (openKeys.has(keyOf(report.stage, report.role, finding.id))) continue
      bucket(report.stage).pending.push({ stage: report.stage, ...finding, reviewer: report.role, state: 'pending', round: report.round })
    }
  }
  unreadable += reviews.reduce((sum, report) => sum + report.unreadable, 0)

  const latest = new Map<string, { finding: Finding; isResolved: boolean }>()
  const filed = reviews.filter(report => report.isFiled)
  for (const stage of new Set(filed.map(report => report.stage))) {
    const ordered = filed.filter(report => report.stage === stage).sort((left, right) => left.round - right.round)
    for (const report of ordered) {
      for (const id of report.resolved) {
        const raised = latest.get(keyOf(stage, report.role, id))
        if (raised) raised.isResolved = true
      }
      for (const finding of report.findings) {
        if (finding.severity === 'minor') continue
        latest.set(keyOf(stage, report.role, finding.id), { finding: { stage, ...finding, reviewer: report.role, state: 'resolved', round: report.round }, isResolved: false })
      }
    }
  }
  for (const [key, { finding, isResolved }] of latest) {
    if (isResolved && !openKeys.has(key)) bucket(finding.stage).resolved.push(finding)
  }

  const findings = [...byStage.values()].flatMap(lists => [...lists.open, ...lists.pending, ...lists.resolved, ...lists.notes])
  return { findings, unreadable }
}

type ReviewerReport = { stage: string; role: string; round: number; isFiled: boolean; findings: Raised[]; resolved: string[]; unreadable: number }

/**
 * The complete reviewer reports among the receipts, in journal order. A receipt that records no `filed` counts as
 * filed, as runner.ts filedReview reads it.
 */
function reviewerReports(receipts: readonly LedgerReceipt[]): ReviewerReport[] {
  const reports: ReviewerReport[] = []
  for (const receipt of receipts) {
    if (typeof receipt?.stage !== 'string' || typeof receipt.role !== 'string' || receipt.role === 'implementer') continue
    const result = receipt.result && typeof receipt.result === 'object' ? receipt.result as { complete?: unknown; findings?: unknown; resolved?: unknown } : undefined
    if (result?.complete !== true) continue
    const findings: Raised[] = []
    let unreadable = 0
    for (const item of Array.isArray(result.findings) ? result.findings : []) {
      const finding = raisedFinding(item)
      if (finding) findings.push(finding)
      else unreadable += 1
    }
    const resolved = Array.isArray(result.resolved) ? result.resolved.filter((id): id is string => typeof id === 'string') : []
    const round = typeof receipt.round === 'number' ? receipt.round : 0
    reports.push({ stage: receipt.stage, role: receipt.role, round, isFiled: receipt.filed !== false, findings, resolved, unreadable })
  }
  return reports
}

function raisedFinding(value: unknown): Raised | undefined {
  if (!value || typeof value !== 'object') return undefined
  const finding = value as Record<string, unknown>
  if (typeof finding.id !== 'string' || typeof finding.severity !== 'string' || !SEVERITIES.has(finding.severity)) return undefined
  const text = (field: string): string => typeof finding[field] === 'string' ? finding[field] as string : ''
  return {
    id: finding.id,
    severity: finding.severity as Finding['severity'],
    file: text('file'),
    description: text('description'),
    evidence: text('evidence'),
    fixedWhen: text('fixedWhen'),
  }
}

/** A reviewer's report as review.ts parseReview reads it: incomplete, changes requested (a blocker or major finding), or pass. */
export function reviewVerdict(result: unknown): 'pass' | 'changes' | 'incomplete' | null {
  if (!result || typeof result !== 'object') return null
  const report = result as { complete?: unknown; findings?: unknown }
  if (report.complete !== true) return 'incomplete'
  const findings = Array.isArray(report.findings) ? report.findings : []
  return findings.some(finding => finding && typeof finding === 'object' && ['blocker', 'major'].includes((finding as { severity?: string }).severity ?? '')) ? 'changes' : 'pass'
}
