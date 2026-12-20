// Downbeat's bookkeeping rows in the transcript, each drawn as one calm line: a plain downbeat.ts helper call of this
// install's own root, a Downbeat Workflow launch and its completion notification, a resume-state.md write. Each
// classifier proves its row from the row alone and answers undefined for anything it cannot prove, which then draws
// as the engine draws it. A folded row names its run by id only where the run lies in the session's checkouts, else
// by its directory. Only the drawing changes, never what the model reads. Pure: the hooks module hands in the row's
// props, this install's root, the session's places and the element table, and keeps the calls a fold proved.
import type { ElementTable, RenderElement, RenderPropsOf } from 'claude-code'
import { isObject } from '../../scripts/lib/checkpoint-protocol.ts'
import { isRunId } from '../lib/text.ts'
import { clipMiddle, displayWidth, line } from '../deck/layout.ts'
import { drawLine, plainRunText } from '../deck/view.tsx'

const HELPER_SUBCOMMANDS = ['validate', 'prepare', 'run', 'checkpoint', 'status'] as const
/** The subcommands whose first argument is a plan path rather than a run directory. */
const PLAN_SUBCOMMANDS: ReadonlySet<string> = new Set(['validate', 'prepare'])

export type HelperSubcommand = typeof HELPER_SUBCOMMANDS[number]
/** A downbeat.ts call a fold proved: its subcommand and its first argument as typed. */
export type HelperCall = { subcommand: HelperSubcommand; target: string }

/** Where the session's own runs lie: the session root and the checkouts of the last scan, both empty before it. */
export type FoldPlaces = { sessionRoot: string; checkouts: readonly string[] }

/** A file directly inside a run directory, as its path proves it. */
export type RunFile = { runId: string; runDir: string }
export type ResumeStateWrite = RunFile & { lineCount: number }

/** A call whose result or notification folds by its tool_use_id, with the place its row named. */
export type FoldedCall = { kind: 'workflow'; place: string } | { kind: 'resume-state'; place: string; lineCount: number }
export type FoldedCallLookup = { get: (toolUseId: string) => FoldedCall | undefined }

export type ToolRow = Pick<RenderPropsOf['ToolUse'], 'tool_use_id' | 'input' | 'isRunning' | 'isErrored' | 'isInterrupted'>
export type NotificationRow = Pick<RenderPropsOf['UserMessage'], 'text' | 'origin' | 'isExpanded' | 'task'>
/** A Downbeat Workflow's completion notification a fold proved, with the place its launch named, if one was drawn. */
export type DownbeatNotification = { place: string | undefined }

/** One shell word as downbeat's commands spell it, bare or in double quotes, then the spaces before the next one or the end. */
const SHELL_WORD = /(?:"([A-Za-z0-9._/@+,=:~ -]*)"|([A-Za-z0-9._/@+,=:~-]+))(?: +|$)/y
const WORKFLOW_SCRIPT = /^workflow-[0-9a-f]+(?:-[0-9a-f]+)*\.js$/
const RESUME_STATE = 'resume-state.md'
/** Control, format (bidi and zero-width among them), surrogate, private-use and unassigned characters, and line breaks. */
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/u
/** scripts/pipeline.ts's Workflow description. */
export const DOWNBEAT_WORKFLOW_DESCRIPTION = 'Advance a Downbeat stage lifecycle through durable implementation, review and verification gates.'
/** The description as a completed Downbeat Workflow's notification summarizes it. */
export const DOWNBEAT_WORKFLOW_SUMMARY = `Dynamic workflow "${DOWNBEAT_WORKFLOW_DESCRIPTION}" completed`
const COMPLETED = 'completed'
/** A path drawn as typed is cut in the middle to at least this many columns, its start and end both shown. */
const PATH_MOST_COLUMNS = 64
const FOLD_MARK = '▪'
/** A folded result sits under its folded header, as the engine's result gutter does. */
const RESULT_INDENT = '  '

/** The words of `command` when every one is bare or double-quoted with no character a shell would act on. */
function shellWords(command: string): string[] | undefined {
  if (command.endsWith(' ')) return undefined
  const words: string[] = []
  for (let at = 0; at < command.length; at = SHELL_WORD.lastIndex) {
    SHELL_WORD.lastIndex = at
    const match = SHELL_WORD.exec(command)
    if (!match) return undefined
    const [, quoted, bare] = match
    words.push(quoted ?? bare ?? '')
  }
  return words
}

/**
 * The call when `command` is exactly `npx tsx <root>/scripts/downbeat.ts <subcommand> <argument>…` for this install's
 * `root`, the script bare or double-quoted, the subcommand validate, prepare, run, checkpoint or status.
 */
export function downbeatCall(command: string, root: string): HelperCall | undefined {
  if (!root.startsWith('/')) return undefined
  const words = shellWords(command)
  if (!words) return undefined
  const [launcher, runner, script, subcommandWord, target] = words
  if (launcher !== 'npx' || runner !== 'tsx' || script !== `${root}/scripts/downbeat.ts`) return undefined
  const subcommand = HELPER_SUBCOMMANDS.find(name => name === subcommandWord)
  if (subcommand === undefined || target === undefined || target === '') return undefined
  return { subcommand, target }
}

/** The command a Bash call's input runs, when it holds one. */
export function commandOf(input: unknown): string | undefined {
  return isObject(input) && typeof input.command === 'string' ? input.command : undefined
}

/** An absolute path's segments, or undefined when it is relative or holds an empty, `.` or `..` segment. */
function plainSegments(path: string): string[] | undefined {
  if (!path.startsWith('/')) return undefined
  const segments = path.slice(1).split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..') ? segments : undefined
}

/** The run id a run directory's segments end in: `.downbeat`, `runs` and an id `isRunId` accepts. */
function runIdOf(segments: readonly string[]): string | undefined {
  const [downbeatDirectory, runsDirectory, runId] = segments.slice(-3)
  if (segments.length < 3 || downbeatDirectory !== '.downbeat' || runsDirectory !== 'runs' || runId === undefined) return undefined
  return isRunId(runId) ? runId : undefined
}

/** The run a file directly inside its run directory belongs to, when the file's printable, plain, absolute path proves it. */
function runFileOf(path: string, isFileName: (name: string) => boolean): RunFile | undefined {
  if (UNPRINTABLE.test(path)) return undefined
  const segments = plainSegments(path)
  const fileName = segments?.at(-1)
  if (!segments || fileName === undefined || !isFileName(fileName)) return undefined
  const runId = runIdOf(segments.slice(0, -1))
  return runId === undefined ? undefined : { runId, runDir: path.slice(0, -fileName.length - 1) }
}

/** The run a Workflow launch's input names, when it is exactly `{scriptPath: "<runDir>/workflow-<hex>[-<hex>…].js"}`. */
export function workflowLaunch(input: unknown): RunFile | undefined {
  if (!isObject(input) || Object.keys(input).length !== 1 || typeof input.scriptPath !== 'string') return undefined
  return runFileOf(input.scriptPath, name => WORKFLOW_SCRIPT.test(name))
}

function lineCount(content: string): number {
  if (content === '') return 0
  return content.split('\n').length - (content.endsWith('\n') ? 1 : 0)
}

/** The run a Write's input saves the resume state of, when its file_path is exactly `<runDir>/resume-state.md`. */
export function resumeStateWrite(input: unknown): ResumeStateWrite | undefined {
  if (!isObject(input) || typeof input.file_path !== 'string' || typeof input.content !== 'string') return undefined
  const runFile = runFileOf(input.file_path, name => name === RESUME_STATE)
  return runFile && { ...runFile, lineCount: lineCount(input.content) }
}

function isWithinPlaces(path: string, places: FoldPlaces): boolean {
  return [places.sessionRoot, ...places.checkouts].some(place => {
    if (!place.startsWith('/')) return false
    return path.startsWith(place.endsWith('/') ? place : `${place}/`)
  })
}

/** A path drawn as typed and middle-clipped, wide enough that a run id at its end stays whole. */
function clippedPath(path: string, runId?: string): string {
  const endColumns = runId === undefined ? 0 : displayWidth(`/${runId}`)
  return clipMiddle(plainRunText(path), Math.max(PATH_MOST_COLUMNS, 2 * endColumns + 1))
}

/**
 * What a folded row names for the run directory `dir`: its run id when it is a plain absolute `.downbeat/runs/<runId>`
 * path under the session root or one of the scanned checkouts, else the directory itself, middle-clipped.
 */
export function foldedPlace(dir: string, places: FoldPlaces): string {
  const segments = plainSegments(dir)
  const runId = segments && runIdOf(segments)
  if (runId !== undefined && isWithinPlaces(dir, places)) return runId
  return clippedPath(dir, runId)
}

/** Whether the row's call ended and ended well: a running, errored or interrupted row never folds. */
export function isSettledRow(row: ToolRow): boolean {
  return !row.isRunning && !row.isErrored && !row.isInterrupted
}

function helperPlace(call: HelperCall, places: FoldPlaces): string {
  if (PLAN_SUBCOMMANDS.has(call.subcommand) || !call.target.startsWith('/')) return clippedPath(call.target)
  return foldedPlace(call.target, places)
}

/** The folded header of a settled downbeat.ts call of `root`, or undefined to draw the row as the engine does. */
export function helperCallFold(row: ToolRow, root: string, places: FoldPlaces): string | undefined {
  if (!isSettledRow(row)) return undefined
  const command = commandOf(row.input)
  const call = command === undefined ? undefined : downbeatCall(command, root)
  return call && `${FOLD_MARK} downbeat ${call.subcommand} ${helperPlace(call, places)}`
}

export function workflowCall(input: unknown, places: FoldPlaces): FoldedCall | undefined {
  const launch = workflowLaunch(input)
  return launch && { kind: 'workflow', place: foldedPlace(launch.runDir, places) }
}

export function resumeStateCall(input: unknown, places: FoldPlaces): FoldedCall | undefined {
  const write = resumeStateWrite(input)
  return write && { kind: 'resume-state', place: foldedPlace(write.runDir, places), lineCount: write.lineCount }
}

export function headerText(call: FoldedCall): string {
  return call.kind === 'workflow' ? `${FOLD_MARK} downbeat Workflow ${call.place}` : `${FOLD_MARK} downbeat resume state ${call.place}`
}

/** The folded result of a call, for a resume-state write only: every other result draws as the engine draws it. */
export function resultText(call: FoldedCall): string | undefined {
  if (call.kind !== 'resume-state') return undefined
  return `${RESULT_INDENT}${FOLD_MARK} saved ${call.lineCount} ${call.lineCount === 1 ? 'line' : 'lines'}`
}

/**
 * A collapsed task notification of a completed Downbeat Workflow: its summary is Downbeat's, or its task names a
 * Workflow launch a fold proved, completed. Any other status never folds; `task` is never required.
 */
export function downbeatNotification(row: NotificationRow, launches: FoldedCallLookup): DownbeatNotification | undefined {
  if (row.origin.kind !== 'task-notification' || row.isExpanded) return undefined
  const status = row.task?.status
  if (status !== undefined && status !== COMPLETED) return undefined
  const toolUseId = row.task?.toolUseId
  const launch = toolUseId === undefined ? undefined : launches.get(toolUseId)
  const workflow = launch?.kind === 'workflow' ? launch : undefined
  if (row.text !== DOWNBEAT_WORKFLOW_SUMMARY && !(workflow && status === COMPLETED)) return undefined
  return { place: workflow?.place }
}

/** The text a folded notification draws; the engine adds its bullet and the task's duration. */
export function notificationText(notification: DownbeatNotification): string {
  const place = notification.place === undefined ? '' : ` ${notification.place}`
  return `${FOLD_MARK} downbeat Workflow${place} ${COMPLETED}`
}

/** The calls a fold proved, by tool_use_id, the oldest dropped past `most`. */
export class FoldedCalls implements FoldedCallLookup {
  private readonly calls = new Map<string, FoldedCall>()
  private readonly most: number

  constructor(most: number) {
    this.most = most
  }

  get(toolUseId: string): FoldedCall | undefined {
    return this.calls.get(toolUseId)
  }

  remember(toolUseId: string, call: FoldedCall): void {
    this.calls.delete(toolUseId)
    this.calls.set(toolUseId, call)
    for (const oldest of this.calls.keys()) {
      if (this.calls.size <= this.most) return
      this.calls.delete(oldest)
    }
  }

  forget(toolUseId: string): void {
    this.calls.delete(toolUseId)
  }
}

/** One dim row in place of the engine's drawing: no gutter, no Button, run data already made plain. */
export function drawFold(elements: ElementTable, text: string): RenderElement {
  return drawLine(elements, line(text, { isDim: true }), 'downbeat-fold')
}

/** Where the plugin's store keeps whether its options let it fold, so a reload that changes them redraws the rows once. */
export const FOLDS_STORE_KEY = 'folds'
export type FoldsSetting = 'on' | 'off'

export function foldsSetting(isDeckEnabled: boolean, isFoldsEnabled: boolean): FoldsSetting {
  return isDeckEnabled && isFoldsEnabled ? 'on' : 'off'
}

/** Whether rows drawn under the stored setting draw otherwise now; nothing stored stands for on, the default. */
export function isFoldsSettingChanged(stored: unknown, current: FoldsSetting): boolean {
  return (stored === 'off' ? 'off' : 'on') !== current
}
