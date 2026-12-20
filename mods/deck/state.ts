// What the deck remembers between drawings: the tab, the run in focus, whether dormant runs are listed, the key list,
// the findings filter, the notice of the last action and a press waiting for its second. The hooks module keeps one
// DeckState and the view changes it only through a patch, so a later tab adds a field here without touching the hooks
// module. The detail pane keeps its own state the same way: what it shows (a stage, a finding, a worker, an agent no
// request holds, a check log, report.md or questions.md), the stage an item was opened from, and the notice of its last
// action.
import type { DownbeatProgressFinding as Finding, DownbeatProgressRun as Run, DownbeatProgressSnapshot as Snapshot } from '../progress/types.ts'
import type { DeckTab, DetailTab } from './keys.ts'
import { visibleRuns } from '../progress/summary.ts'

export type DeckNotice = { text: string; tone: 'info' | 'warning' }

/** The one severity the Findings tab lists; every severity while absent. */
export type FindingsFilter = Finding['severity']

/**
 * A fill that waits for the same key's second press on the same run before it replaces the person's draft; a reply's
 * waits for a second reply to the same question, `questionId` absent for a reply to the whole file.
 */
export type PendingFill = { keyId: 'resume' | 'finalize' | 'reply'; runId: string; questionId?: string; atMs: number }

export type DeckState = {
  tab: DeckTab
  /** The id of the run the deck shows; the first visible run when empty or no longer listed. */
  focusRun: string
  showDormant: boolean
  isKeyHelpShown: boolean
  findingsFilter?: FindingsFilter
  notice?: DeckNotice
  pendingFill?: PendingFill
}

export type DeckStatePatch = Partial<DeckState>

export function initialDeckState(): DeckState {
  return { tab: 'run', focusRun: '', showDormant: false, isKeyHelpShown: false }
}

/** The state with `patch` applied; a field the patch sets to undefined is cleared. */
export function patchedState(state: DeckState, patch: DeckStatePatch): DeckState {
  const next: DeckState = { ...state, ...patch }
  if ('findingsFilter' in patch && patch.findingsFilter === undefined) delete next.findingsFilter
  if ('notice' in patch && patch.notice === undefined) delete next.notice
  if ('pendingFill' in patch && patch.pendingFill === undefined) delete next.pendingFill
  return next
}

/** The run the deck shows: the one in focus while it is listed, else the first run listed. */
export function focusedRun(snapshot: Snapshot, state: DeckState): Run | undefined {
  const runs = visibleRuns(snapshot, state.showDormant)
  return runs.find(run => run.id === state.focusRun) ?? runs[0]
}

/** The run `step` places away from the focused one among the listed runs, wrapping at both ends. */
export function neighbourRun(runs: readonly Run[], focused: Run | undefined, step: 1 | -1): Run | undefined {
  if (runs.length === 0) return undefined
  const index = focused ? runs.findIndex(run => run.id === focused.id) : -1
  return runs[(Math.max(0, index) + step + runs.length) % runs.length]
}

/** A stage of a run, on one of its sub-tabs. */
export type StageTarget = { kind: 'stage'; runId: string; stageId: string; tab: DetailTab }

/** A finding of the run's ledger, by its stage, id and the reviewer that raised it. */
export type FindingTarget = { kind: 'finding'; runId: string; stage: string; findingId: string; reviewer: string }

/** The worker card of one request; `agentId` marks the attempt the press came from. */
export type WorkerTarget = { kind: 'worker'; runId: string; requestId: string; agentId?: string }

/** One check log of the run, by its path as the deck draws it. */
export type CheckLogTarget = { kind: 'checkLog'; runId: string; path: string }

/** The run's report.md. */
export type ReportTarget = { kind: 'report'; runId: string }

/** The card of one agent of the run that no request of it holds, by its agent id. */
export type AgentTarget = { kind: 'agent'; runId: string; agentId: string }

/** The run's questions.md. */
export type QuestionsTarget = { kind: 'questions'; runId: string }

/** Anything the detail pane shows apart from a stage. */
export type ItemTarget = FindingTarget | WorkerTarget | CheckLogTarget | ReportTarget | AgentTarget | QuestionsTarget

/** What the detail pane shows: a stage of a run on one of its sub-tabs, or one item of the run; every id as drawn. */
export type DetailTarget = StageTarget | ItemTarget

export type DetailState = {
  /** Absent until a press opens the pane, and once it closed. */
  target?: DetailTarget
  /** The stage whose sub-tab row opened the item shown, which `b` goes back to; absent for an item the deck opened. */
  returnStage?: StageTarget
  notice?: DeckNotice
}

export type DetailStatePatch = Partial<DetailState>

export function initialDetailState(): DetailState {
  return {}
}

/** The detail state with `patch` applied; a field the patch sets to undefined is cleared. */
export function patchedDetailState(state: DetailState, patch: DetailStatePatch): DetailState {
  const next: DetailState = { ...state, ...patch }
  if ('target' in patch && patch.target === undefined) delete next.target
  if ('returnStage' in patch && patch.returnStage === undefined) delete next.returnStage
  if ('notice' in patch && patch.notice === undefined) delete next.notice
  return next
}

/** The stage `step` places away from `stageId` among `stageIds`, wrapping at both ends; the first when it is not listed. */
export function neighbourStage(stageIds: readonly string[], stageId: string, step: 1 | -1): string | undefined {
  if (stageIds.length === 0) return undefined
  const index = stageIds.indexOf(stageId)
  if (index < 0) return stageIds[0]
  return stageIds[(index + step + stageIds.length) % stageIds.length]
}
