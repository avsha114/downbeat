import { Ajv } from 'ajv'
import { SPECIALISTS, type Journey, type Reviewer, type Specialist } from './plan.js'

export interface Finding {
  id: string
  severity: 'blocker' | 'major' | 'minor'
  file: string
  description: string
  evidence: string
  fixedWhen: string
}
export interface Review {
  complete: boolean
  findings: Finding[]
  resolved: string[]
  summary: string
  journeys?: Array<{ id: string; status: 'passed' | 'failed' | 'blocked'; evidence: string }>
}
/** Who owns a finding: a panel reviewer, or the gap-hunt critic a plan's gate may run once (runtime/gap-hunt.md). */
export type Owner = Reviewer | 'gap-hunt'
export interface OwnedFinding<R extends Owner = Reviewer> extends Finding { reviewer: R }
export interface ReviewState<R extends Owner = Reviewer> {
  rounds: number
  open: OwnedFinding<R>[]
  notes: OwnedFinding<R>[]
  reviewers: R[]
  status: 'review' | 'repair' | 'passed' | 'blocked'
  reason: string
  /** The tree the last review saw, as a commit, serving repair round `round`; absent before any review-driven repair, when its snapshot failed and after the stage was rebased. */
  roundBase?: { round: number; commit: string }
}
// Policy budget for code repairs, enforced by the review loop. Persisted journals and
// requests must NOT bound their round counters by this constant: raising it would otherwise
// leave every run recorded under the old value unreadable, and lowering it would make every
// run recorded under the higher value unloadable. See journal.ts and workflow.ts.
export const MAX_REPAIR_ROUNDS = 5
// The repair rounds a plan gate keeps after the round its gap-hunt ran in: one to repair the hunt's findings and one to
// repair what that repair broke. The hunt runs only once the panel passes, so it would otherwise get what the panel left.
export const GAP_HUNT_REPAIR_ROUNDS = 2
export const REVIEW_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['complete', 'findings', 'resolved', 'summary'],
  properties: {
    complete: { type: 'boolean' }, summary: { type: 'string' },
    journeys: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'status', 'evidence'], properties: {
      id: { type: 'string', minLength: 1 }, status: { enum: ['passed', 'failed', 'blocked'] }, evidence: { type: 'string', minLength: 1 },
    } } },
    resolved: {
      type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1 },
      description: 'IDs from OPEN FINDINGS that you own and this re-review verified fixed; empty on an initial review. Resolve one only after probing one sibling shape per repaired rule (the rest of an enumerated class, a cap plus one, extra tokens between anchors, inputs that normalise into a list member); when a sibling fails, keep the finding open under its ID with that probe as evidence.',
    },
    findings: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['id', 'severity', 'file', 'description', 'evidence', 'fixedWhen'],
      properties: {
        ...Object.fromEntries(['id', 'file', 'description', 'evidence'].map(key => [key, { type: 'string', minLength: 1 }])),
        severity: { enum: ['blocker', 'major', 'minor'] },
        fixedWhen: {
          type: 'string', minLength: 1,
          description: 'Measured on the artifact actually loaded or observed. For runtime behavior: a value the runtime returns or a binary at an absolute path, never a declaration or manifest name; a not-found clause forbids resolver search (npx, PATH); a falsification clause names the failing test, with the diagnostic as its own assertion message, within a stated time. States the invariant and what must stay true; when the code does work (a printed command, a call, wiring), requires that the work still happen, so deletion cannot satisfy it. No placeholders.',
        },
      },
    } },
  },
}
const validate = new Ajv({ allErrors: true }).compile<Review>(REVIEW_SCHEMA)

export function parseReview(value: unknown): Review {
  if (!validate(value)) throw new Error(`Invalid review: ${new Ajv().errorsText(validate.errors)}`)
  const ids = value.findings.map(finding => finding.id)
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate finding IDs')
  if (value.resolved.some(id => ids.includes(id))) throw new Error('A finding cannot be both open and resolved')
  return value
}

export function initialReview<R extends Owner>(reviewers: R[]): ReviewState<R> {
  return { rounds: 0, open: [], notes: [], reviewers, status: 'review', reason: '' }
}

// A hunt that already ran only re-checks; a first hunt reads these sections beside its guide and brief.
export const GAP_HUNT_RECHECK = 'Do your open findings (reviewer gap-hunt) still hold? Verify only; search for no new gaps.'
export function huntSections(panelFindings: object[], panel: Reviewer[], skipped: Array<{ role: Specialist; reason: string }> = []): string[] {
  const unselected = (Object.keys(SPECIALISTS) as Specialist[]).filter(role => !panel.includes(role)).map(role => {
    const skip = skipped.find(entry => entry.role === role)
    return `${role}: ${SPECIALISTS[role]}${skip ? ` Skipped: ${skip.reason}` : ' Not selected.'}`
  })
  return [`PANEL FINDINGS (never re-report):\n${JSON.stringify(panelFindings)}`, `UNSELECTED RISKS:\n${unselected.join('\n') || 'none'}`]
}

export function validateJourneyReview(journeys: Journey[] | undefined, role: Owner, report: Review): void {
  if (role !== 'user-experience' || !journeys?.length || !report.complete) return
  const results = report.journeys ?? []
  if (results.length !== journeys.length || new Set(results.map(result => result.id)).size !== results.length || journeys.some(journey => !results.some(result => result.id === journey.id))) throw new Error('Journey verification must account for every planned journey exactly once')
  if (results.some(result => result.status === 'blocked')) throw new Error('Blocked or skipped journeys cannot be reported as complete')
  if (results.some(result => result.status === 'failed') && !report.findings.some(finding => finding.severity !== 'minor')) throw new Error('Failed acceptance journeys require a blocking finding')
}

// Closure rules against the open findings a reviewer was dispatched with. completeWorker runs them too, so the
// reviewer can correct its result instead of blocking the stage.
export function validateClosures(open: OwnedFinding<Owner>[], reviewer: string, report: Review): void {
  // Another owner's ID is a cross-reference: it is ignored and does not transfer ownership.
  for (const id of report.resolved) if (!open.some(finding => finding.id === id)) throw new Error(`${reviewer} resolved an unknown finding: ${id}`)
  for (const finding of report.findings) if (finding.severity === 'minor' && open.some(prior => prior.id === finding.id && prior.reviewer === reviewer)) throw new Error(`Resolve ${finding.id} with evidence instead of downgrading it`)
}

export function collectReviews<R extends Owner>(state: ReviewState<R>, reports: Map<R, Review>, cap = MAX_REPAIR_ROUNDS): ReviewState<R> {
  if (state.status !== 'review') throw new Error(`Cannot collect reviews in ${state.status}`)
  if (reports.size !== state.reviewers.length || state.reviewers.some(role => !reports.has(role))) throw new Error('Review panel is incomplete')
  const open = [...state.open]
  const notes = [...state.notes]
  let repeated = false
  for (const [reviewer, report] of reports) {
    parseReview(report)
    if (!report.complete) return { ...state, status: 'blocked', reason: `${reviewer} could not complete review: ${report.summary}` }
    validateClosures(state.open, reviewer, report)
    for (const id of report.resolved) {
      const index = open.findIndex(finding => finding.id === id && finding.reviewer === reviewer)
      if (index >= 0) open.splice(index, 1)
    }
    for (const finding of report.findings) {
      const index = open.findIndex(prior => prior.id === finding.id && prior.reviewer === reviewer)
      if (index >= 0) {
        repeated = true
        open[index] = { ...finding, reviewer }
      } else if (finding.severity === 'minor') {
        if (!notes.some(note => note.id === finding.id && note.reviewer === reviewer)) notes.push({ ...finding, reviewer })
      } else open.push({ ...finding, reviewer })
    }
  }
  if (state.rounds > 0 && state.open.some(prior => open.some(finding => finding.id === prior.id && finding.reviewer === prior.reviewer))) repeated = true
  if (open.length === 0) return { ...state, open, notes, status: 'passed', reason: '' }
  if (repeated || state.rounds >= cap) return { ...state, open, notes, status: 'blocked', reason: repeated ? 'A repair did not resolve its finding; revise the approach before retrying' : 'Repair budget exhausted' }
  return { ...state, open, notes, status: 'repair', reason: '' }
}

export function beginRepair<R extends Owner>(state: ReviewState<R>, cap = MAX_REPAIR_ROUNDS): ReviewState<R | 'correctness'> {
  if (state.status !== 'repair' || state.rounds >= cap) throw new Error('No repair is available')
  return { ...state, rounds: state.rounds + 1, reviewers: [...new Set<R | 'correctness'>(['correctness', ...state.open.map(finding => finding.reviewer)])], status: 'review' }
}
