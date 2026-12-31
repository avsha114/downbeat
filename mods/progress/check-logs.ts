// The check-log index: every `<stage>-g<generation>-r<round>-check-<index>.log` in
// a run directory, named through the plan's checks and classified by its last
// line. runner.ts writes a log once its check ends (`command: …`, `cwd: …`, the
// output, then `error: none` or `error: <message>`); a re-run of the same stage,
// generation and round overwrites it. A log is read only to classify it, at most
// a fixed number of new reads per scan, and again only when its size or
// modification time changed.
import type { DownbeatProgressCheckLog as CheckLog, DownbeatProgressPlanCheck as PlanCheck, DownbeatProgressPlanDetail as PlanDetail } from './types.ts'

export const CHECK_LOG = /^(.+)-g(\d+)-r(\d+)-check-(\d+)\.log$/
/** New log reads one scan may spend; the rest stay unread until a later scan. */
export const CHECK_LOG_READS_PER_SCAN = 8

export type LogEntry = { name: string; size: number; mtimeMs: number }
export type LogReading = { status: CheckLog['status']; command?: string; message?: string }

/**
 * `text` as a string of its own: one cut out of a longer text keeps the whole of that text in memory, and the index and
 * the deck hold a log's command and message long after its text is read.
 */
const ownCopy = (text: string): string => JSON.parse(JSON.stringify(text)) as string

/** A log's outcome from its text: unread when the result line is not written yet. */
export function classifyCheckLog(text: string): LogReading {
  const command = (/^command: ([\s\S]*?)\ncwd: /.exec(text) ?? /^command: (.*)$/m.exec(text))?.[1]
  const lines = text.replace(/\n+$/, '').split('\n')
  const last = lines.at(-1) ?? ''
  const withCommand = command !== undefined ? { command: ownCopy(command) } : {}
  if (lines.length < 2 || !last.startsWith('error: ')) return { status: 'unread', ...withCommand }
  const message = last.slice('error: '.length)
  return message === 'none' ? { status: 'pass', ...withCommand } : { status: 'fail', ...withCommand, message: ownCopy(message) }
}

/**
 * Each stage's checks by log index. A stage's logs follow its own `checks`; the `_integration` gate's follow plan.ts
 * gateChecks: every stage check that is not stageOnly, then the integration checks, one per command, each at the
 * position its command first appears and named by its last appearance.
 */
export function checksByStage(plan: PlanDetail | undefined): Map<string, PlanCheck[]> {
  const byStage = new Map<string, PlanCheck[]>()
  if (!plan) return byStage
  for (const stage of plan.stages) byStage.set(stage.id, stage.checks)
  const gate = [...plan.stages.flatMap(stage => stage.checks.filter(check => !check.stageOnly)), ...(plan.integration?.checks ?? [])]
  byStage.set('_integration', [...new Map(gate.map(check => [check.command, check])).values()])
  return byStage
}

type Cached = LogEntry & LogReading

export class CheckLogIndex {
  private readonly cache = new Map<string, Cached>()
  private readonly read: (path: string) => Promise<string>
  private readonly maxBytes: number
  constructor(read: (path: string) => Promise<string>, maxBytes: number) {
    this.read = read
    this.maxBytes = maxBytes
  }

  /** Drops what is cached for a run's logs, except those `kept`. */
  forget(runDir: string, kept: ReadonlySet<string> = new Set()): void {
    for (const path of this.cache.keys()) if (path.startsWith(`${runDir}/`) && !kept.has(path)) this.cache.delete(path)
  }

  /**
   * The run's check logs, ordered by stage, generation, round and index. Reads the newest unclassified logs first,
   * at most `reads` of them; never throws.
   */
  async logs(runDir: string, entries: readonly LogEntry[], plan: PlanDetail | undefined, reads = CHECK_LOG_READS_PER_SCAN): Promise<{ logs: CheckLog[]; problems: string[] }> {
    const problems: string[] = []
    const found = entries.flatMap(entry => {
      const match = CHECK_LOG.exec(entry.name)
      return match ? [{ entry, stage: match[1] ?? '', generation: Number(match[2]), round: Number(match[3]), index: Number(match[4]) }] : []
    })
    const listed = new Set(found.map(log => join(runDir, log.entry.name)))
    this.forget(runDir, listed)
    let budget = reads
    for (const { entry } of [...found].sort((left, right) => right.entry.mtimeMs - left.entry.mtimeMs)) {
      const path = join(runDir, entry.name)
      const cached = this.cache.get(path)
      if (cached && cached.size === entry.size && cached.mtimeMs === entry.mtimeMs) continue
      if (entry.size > this.maxBytes) {
        problems.push(`${entry.name} is ${entry.size} bytes, over the ${this.maxBytes}-byte read limit`)
        continue
      }
      if (budget <= 0) continue
      budget -= 1
      try {
        this.cache.set(path, { ...entry, ...classifyCheckLog(await this.read(path)) })
      } catch (error) {
        problems.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const checks = checksByStage(plan)
    const stageOrder = plan?.stages.map(stage => stage.id) ?? []
    const rank = (stage: string) => {
      const at = stage === '_integration' ? stageOrder.length : stageOrder.indexOf(stage)
      return at < 0 ? stageOrder.length + 1 : at
    }
    found.sort((left, right) => rank(left.stage) - rank(right.stage) || compare(left.stage, right.stage) || left.generation - right.generation || left.round - right.round || left.index - right.index)
    const logs = found.map(({ entry, stage, generation, round, index }): CheckLog => {
      const path = join(runDir, entry.name)
      const cached = this.cache.get(path)
      const reading = cached && cached.size === entry.size && cached.mtimeMs === entry.mtimeMs ? cached : undefined
      if (reading && reading.status === 'unread') problems.push(`${entry.name} has no result line yet`)
      const planned = checks.get(stage)?.[index]
      // A log written under an earlier plan revision may sit at a position that now holds another check.
      const name = planned && (reading?.command === undefined || reading.command === planned.command) ? planned.name : undefined
      return {
        stage, generation, round, index,
        ...(name !== undefined ? { name } : {}),
        ...(reading?.command !== undefined ? { command: reading.command } : {}),
        status: reading?.status ?? 'unread',
        ...(reading?.message !== undefined ? { message: reading.message } : {}),
        mtimeMs: entry.mtimeMs,
        path,
      }
    })
    return { logs, problems }
  }
}

const join = (directory: string, name: string): string => `${directory.replace(/\/+$/, '')}/${name}`

const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
