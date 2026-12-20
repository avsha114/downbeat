// The key tables, one per site: the deck pane's, the detail pane's and the band's above the prompt. Each holds every
// hotkey of its site with the control it presses, the label its Button draws, what it acts on and the plan that owns
// it. Buttons take their hotkeys from here alone. A reserved entry holds its key for the plan that will draw it and is
// never drawn before then. The band is shared by every plugin and pressed only once it holds the focus, so its keys
// are letters.

export type DeckTab = 'run' | 'workers' | 'findings' | 'report' | 'log' | 'runs' | 'questions'

/** The parts of a stage the detail pane shows one at a time. */
export type DetailTab = 'brief' | 'review' | 'findings' | 'checks' | 'workers' | 'timeline'

/**
 * What a key acts on: a tab of the deck, the run in focus, an action for that run, the pane, the findings list, the
 * band above the prompt, or the detail pane.
 */
export type KeyScope = 'tab' | 'run' | 'action' | 'pane' | 'findings' | 'band' | 'detail'

/** `active`: drawn now. `reserved`: a later plan owns it. */
export type KeyAvailability = 'active' | 'reserved'

export type DeckKeyEntry = {
  id: string
  hotkey: string
  label: string
  /**
   * The label a tab draws when the tab bar would not fit on one row with every full label, or at every width for a tab
   * the deck's tab bar keeps short.
   */
  shortLabel?: string
  help: string
  scope: KeyScope
  owner: 'plan 1' | 'plan 2' | 'plan 3' | 'plan 4'
  availability: KeyAvailability
  tab?: DeckTab
  /** The part of a stage the detail pane shows on this key. */
  detailTab?: DetailTab
}

export const DECK_KEYS = [
  { id: 'tab-run', hotkey: '1', label: 'Run', help: 'the run: waves, stages, workers, attention', scope: 'tab', owner: 'plan 1', availability: 'active', tab: 'run' },
  { id: 'tab-workers', hotkey: '2', label: 'Workers', shortLabel: 'Wkr', help: 'workers and reviewers with time lanes and flags', scope: 'tab', owner: 'plan 3', availability: 'active', tab: 'workers' },
  { id: 'tab-findings', hotkey: '3', label: 'Findings', shortLabel: 'Find', help: 'the findings ledger', scope: 'tab', owner: 'plan 1', availability: 'active', tab: 'findings' },
  { id: 'tab-report', hotkey: '4', label: 'Report', shortLabel: 'Rep', help: 'report.md and the estimated cost', scope: 'tab', owner: 'plan 1', availability: 'active', tab: 'report' },
  { id: 'tab-log', hotkey: '5', label: 'Log', help: 'events, problems and check logs', scope: 'tab', owner: 'plan 1', availability: 'active', tab: 'log' },
  { id: 'tab-runs', hotkey: '6', label: 'Runs', help: 'every run in this session\'s checkouts', scope: 'tab', owner: 'plan 1', availability: 'active', tab: 'runs' },
  { id: 'tab-questions', hotkey: '7', label: 'Questions', shortLabel: 'Qs', help: 'the questions queued in questions.md, each with a Reply', scope: 'tab', owner: 'plan 4', availability: 'active', tab: 'questions' },
  { id: 'previous-run', hotkey: 'j', label: 'Prev', help: 'focus the previous run', scope: 'run', owner: 'plan 1', availability: 'active' },
  { id: 'next-run', hotkey: 'l', label: 'Next', help: 'focus the next run', scope: 'run', owner: 'plan 1', availability: 'active' },
  { id: 'dormant', hotkey: 'd', label: 'Dormant', help: 'list or hide dormant runs', scope: 'run', owner: 'plan 1', availability: 'active' },
  { id: 'refresh', hotkey: 'r', label: 'Refresh', help: 'scan every checkout again now', scope: 'pane', owner: 'plan 1', availability: 'active' },
  { id: 'resume', hotkey: 's', label: 'Resume…', help: 'fill the prompt with /orchestrate --resume for this run', scope: 'action', owner: 'plan 1', availability: 'active' },
  { id: 'finalize', hotkey: 'g', label: 'Finalize…', help: 'fill the prompt with /finalize-plan for this run', scope: 'action', owner: 'plan 1', availability: 'active' },
  { id: 'answer', hotkey: 'a', label: 'Answer…', help: 'fill the prompt with an answer to the newest queued question of this run', scope: 'action', owner: 'plan 4', availability: 'active' },
  { id: 'copy', hotkey: 'y', label: 'Copy', help: 'copy the run directory\'s path', scope: 'action', owner: 'plan 1', availability: 'active' },
  { id: 'keys', hotkey: 'k', label: 'Keys', help: 'show or hide this key list', scope: 'pane', owner: 'plan 1', availability: 'active' },
  { id: 'close', hotkey: 'x', label: 'Close', help: 'close the deck', scope: 'pane', owner: 'plan 1', availability: 'active' },
  { id: 'open', hotkey: 'o', label: 'Open', help: 'open what needs you. Findings: the first open finding of the highest severity; Workers: the first flagged worker; Log: the newest failed check; Questions: questions.md; any other tab: the stage blocked, else in repair, else running', scope: 'run', owner: 'plan 3', availability: 'active' },
  { id: 'filter-blockers', hotkey: 'b', label: 'Blockers', help: 'Findings: blockers only; again for all', scope: 'findings', owner: 'plan 1', availability: 'active' },
  { id: 'filter-majors', hotkey: 'm', label: 'Majors', help: 'Findings: majors only; again for all', scope: 'findings', owner: 'plan 1', availability: 'active' },
  { id: 'filter-minors', hotkey: 'n', label: 'Minors', help: 'Findings: minors only; again for all', scope: 'findings', owner: 'plan 1', availability: 'active' },
] as const satisfies readonly DeckKeyEntry[]

export type DeckKeyId = (typeof DECK_KEYS)[number]['id']

export const BAND_KEYS = [
  { id: 'open-deck', hotkey: 'd', label: 'deck', help: 'open the Downbeat deck', scope: 'band', owner: 'plan 2', availability: 'active' },
] as const satisfies readonly DeckKeyEntry[]

export type BandKeyId = (typeof BAND_KEYS)[number]['id']

export const DETAIL_KEYS = [
  { id: 'detail-brief', hotkey: '1', label: 'Brief', help: 'the plan\'s brief, acceptance and the stage\'s branch', scope: 'detail', owner: 'plan 3', availability: 'active', detailTab: 'brief' },
  { id: 'detail-review', hotkey: '2', label: 'Review', shortLabel: 'Rev', help: 'review rounds and each reviewer\'s verdicts', scope: 'detail', owner: 'plan 3', availability: 'active', detailTab: 'review' },
  { id: 'detail-findings', hotkey: '3', label: 'Findings', shortLabel: 'Find', help: 'the stage\'s findings, open first', scope: 'detail', owner: 'plan 3', availability: 'active', detailTab: 'findings' },
  { id: 'detail-checks', hotkey: '4', label: 'Checks', shortLabel: 'Chk', help: 'the stage\'s check logs, the current round first', scope: 'detail', owner: 'plan 3', availability: 'active', detailTab: 'checks' },
  { id: 'detail-workers', hotkey: '5', label: 'Workers', shortLabel: 'Work', help: 'the stage\'s workers and reviewers', scope: 'detail', owner: 'plan 3', availability: 'active', detailTab: 'workers' },
  { id: 'detail-timeline', hotkey: '6', label: 'Timeline', shortLabel: 'Time', help: 'the stage\'s workers over its own time', scope: 'detail', owner: 'plan 3', availability: 'active', detailTab: 'timeline' },
  { id: 'back', hotkey: 'b', label: 'back', help: 'back to the stage this item was opened from, else close this pane and give the keys back to the deck', scope: 'detail', owner: 'plan 3', availability: 'active' },
  { id: 'previous-stage', hotkey: 'j', label: 'Prev', help: 'the previous stage in plan order', scope: 'detail', owner: 'plan 3', availability: 'active' },
  { id: 'next-stage', hotkey: 'l', label: 'Next', help: 'the next stage in plan order', scope: 'detail', owner: 'plan 3', availability: 'active' },
  { id: 'copy-worktree', hotkey: 'y', label: 'Copy path', help: 'copy the path of what the pane shows: the stage\'s worktree, the finding\'s file, the worker\'s transcript or request file, the check log, report.md or questions.md', scope: 'detail', owner: 'plan 3', availability: 'active' },
] as const satisfies readonly DeckKeyEntry[]

export type DetailKeyId = (typeof DETAIL_KEYS)[number]['id']

/** A key of any site's table. */
export type KeyId = DeckKeyId | BandKeyId | DetailKeyId

/** The entry of a key from the deck's table. */
export function keyEntry(id: DeckKeyId): DeckKeyEntry {
  return siteKeyEntry(id)
}

/** The entry of a key from the deck's table, the detail pane's or the band's. */
export function siteKeyEntry(id: KeyId): DeckKeyEntry {
  const entry = [...DECK_KEYS, ...DETAIL_KEYS, ...BAND_KEYS].find(candidate => candidate.id === id)
  if (!entry) throw new Error(`no key table has ${id}`)
  return entry
}

export function isActiveKey(entry: DeckKeyEntry): boolean {
  return entry.availability === 'active'
}

/** The tabs drawn now, in key order, with the entry that draws each. */
export function activeTabs(): Array<DeckKeyEntry & { tab: DeckTab }> {
  return DECK_KEYS.flatMap(entry => isActiveKey(entry) && 'tab' in entry ? [{ ...entry, tab: entry.tab }] : [])
}

export function tabKeyId(tab: DeckTab): DeckKeyId {
  const entry = DECK_KEYS.find(candidate => 'tab' in candidate && candidate.tab === tab)
  if (!entry) throw new Error(`the deck key table has no tab ${tab}`)
  return entry.id
}

/** The detail pane's sub-tabs, in key order, with the entry that draws each. */
export function detailTabs(): Array<DeckKeyEntry & { detailTab: DetailTab }> {
  return DETAIL_KEYS.flatMap(entry => 'detailTab' in entry ? [{ ...entry, detailTab: entry.detailTab }] : [])
}

export function detailTabKeyId(tab: DetailTab): DetailKeyId {
  const entry = DETAIL_KEYS.find(candidate => 'detailTab' in candidate && candidate.detailTab === tab)
  if (!entry) throw new Error(`the detail key table has no tab ${tab}`)
  return entry.id
}
