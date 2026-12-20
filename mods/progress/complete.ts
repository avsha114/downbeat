// Completes the plan and run arguments of downbeat's slash commands in the prompt box, from the plans and runs the
// progress mod last scanned. Pure, with no file access, so it can answer every keystroke.
import type { PromptAutocompleteSuggestion } from 'claude-code'
import type { DownbeatProgressPlan as Plan, DownbeatProgressRun as Run } from './types.ts'

/** The argument the token at the cursor stands for: a plan file written after `prefix`, or a run to resume or finalize. */
export type ArgumentSlot = { kind: 'plan'; prefix: string } | { kind: 'resume' | 'finalize' }

const COMMAND_ARGUMENTS = /^\/(?:([^\s/:]+):)?(orchestrate|finalize-plan|review|qa|ship)(\s[\s\S]*)$/
const SUGGESTION_LIMIT = 8
const RESUMABLE_STATUSES: ReadonlySet<Run['status']> = new Set(['ready', 'running', 'blocked', 'unknown'])
const FINALIZABLE_STATUSES: ReadonlySet<Run['status']> = new Set(['awaiting-merge', 'merged', 'unknown'])
const WORD_STARTS_AFTER = new Set(['/', '.', '-', '_'])
const WHITESPACE = /\s/
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/
const PLAN_ARGUMENT: ArgumentSlot = { kind: 'plan', prefix: '' }

/**
 * The argument slot of the token that starts at `start` in `text`, when `text` is one of downbeat's commands, bare or
 * under this install's `plugin` name, and the token stands where that command takes a plan or a run.
 */
export function argumentSlot(text: string, start: number, token: string, plugin: string): ArgumentSlot | undefined {
  const match = COMMAND_ARGUMENTS.exec(text.slice(0, start))
  if (!match) return undefined
  const [, commandPlugin, command, rest = ''] = match
  if (commandPlugin !== undefined && commandPlugin !== plugin) return undefined
  const earlierWords = rest.split(/\s+/).filter(word => word !== '')
  switch (command) {
    case 'orchestrate':
      return orchestrateSlot(earlierWords, token)
    case 'finalize-plan':
      return earlierWords.length === 0 && !token.startsWith('-') ? { kind: 'finalize' } : undefined
    case 'review':
      return reviewSlot(earlierWords)
    case 'qa':
      return flagValueSlot(token, '--journeys=')
    case 'ship':
      return flagValueSlot(token, '--qa=')
    default:
      return undefined
  }
}

function orchestrateSlot(earlierWords: readonly string[], token: string): ArgumentSlot | undefined {
  if (earlierWords.at(-1) === '--resume') return { kind: 'resume' }
  const isPlanNext = earlierWords.every(word => word === '--auto' || word.startsWith('--engine='))
  return isPlanNext && !token.startsWith('-') ? PLAN_ARGUMENT : undefined
}

// `--plan` is a flag of the code and full forms only: `spec <plan>` and `--resume <review-dir>` take no flags.
function reviewSlot(earlierWords: readonly string[]): ArgumentSlot | undefined {
  if (earlierWords[0] === 'spec') return earlierWords.length === 1 ? PLAN_ARGUMENT : undefined
  if (earlierWords.includes('--resume')) return undefined
  return earlierWords.at(-1) === '--plan' ? PLAN_ARGUMENT : undefined
}

function flagValueSlot(token: string, flag: string): ArgumentSlot | undefined {
  return token.startsWith(flag) ? { kind: 'plan', prefix: flag } : undefined
}

/**
 * The rows for `slot`, at most eight: plan files with their name and run status, or runs with their status and
 * merged count. Paths inside `root` are written relative to it.
 */
export function suggestions(slot: ArgumentSlot, token: string, root: string, plans: readonly Plan[], runs: readonly Run[]): PromptAutocompleteSuggestion[] {
  const prefix = slot.kind === 'plan' ? slot.prefix : ''
  const needle = token.slice(prefix.length).toLowerCase()
  const rows = slot.kind === 'plan' ? planRows(prefix, needle, root, plans, runs) : runRows(slot.kind, needle, root, runs)
  return rows.filter(row => row.text !== token && isWritable(row.text)).slice(0, SUGGESTION_LIMIT)
}

function planRows(prefix: string, needle: string, root: string, plans: readonly Plan[], runs: readonly Run[]): PromptAutocompleteSuggestion[] {
  return plans
    .map(plan => ({ plan, path: shownPath(plan.path, root) }))
    .filter(({ plan, path }) => isMatch(needle, [path, plan.name]))
    .map(({ plan, path }) => {
      const run = runs.find(candidate => candidate.plan === plan.name)
      return { text: `${prefix}${path}`, label: path, description: `${plan.name} · ${run ? `run ${run.status}` : 'no run'}` }
    })
}

function runRows(kind: 'resume' | 'finalize', needle: string, root: string, runs: readonly Run[]): PromptAutocompleteSuggestion[] {
  const statuses = kind === 'resume' ? RESUMABLE_STATUSES : FINALIZABLE_STATUSES
  return runs
    .filter(run => statuses.has(run.status))
    .map(run => ({ run, path: shownPath(run.runDir, root) }))
    .filter(({ run, path }) => isMatch(needle, [path, run.id]))
    .map(({ run, path }) => ({ text: path, label: run.id, description: runDescription(run) }))
}

function runDescription(run: Run): string {
  const state = run.status === 'unknown' ? 'dormant · status not read' : `${run.status} · ${run.merged}/${run.total} merged`
  return run.isBound ? `${state} · this session` : state
}

function shownPath(path: string, root: string): string {
  const inside = root.endsWith('/') ? root : `${root}/`
  return path.startsWith(inside) ? path.slice(inside.length) : path
}

/** Whether the needle is empty, begins a candidate, or begins a word inside one. */
function isMatch(needle: string, candidates: readonly string[]): boolean {
  if (needle === '') return true
  return candidates.some(candidate => {
    const text = candidate.toLowerCase()
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
      if (at === 0 || WORD_STARTS_AFTER.has(text[at - 1] ?? '')) return true
    }
    return false
  })
}

/** A row the prompt box can take as one argument: no whitespace splits it and no control character hides in it. */
function isWritable(text: string): boolean {
  return !WHITESPACE.test(text) && !CONTROL_CHARACTER.test(text)
}
