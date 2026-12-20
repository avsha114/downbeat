/** One context compaction a worker's transcript recorded: what triggered it and the context size before it, when known. */
export interface Compaction { trigger: string; preTokens?: number }

/** What a worker's transcript recorded about its context: each compaction, and every tool its API requests offered. */
export interface ContextRecords { compactions?: Compaction[]; servedTools?: string[] }

/** Reads a worker transcript record by record for its compactions and the tools its API requests offered. */
export interface ContextReader {
  read(record: unknown): void
  /** Only the keys that hold an entry. */
  records(): ContextRecords
}

type Fields = Record<string, unknown>

const UNKNOWN_TRIGGER = 'unknown'

function fields(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined
}

function compactionOf(record: Fields): Compaction {
  const metadata = fields(record.compactMetadata)
  const trigger = typeof metadata?.trigger === 'string' && metadata.trigger ? metadata.trigger : UNKNOWN_TRIGGER
  const preTokens = metadata?.preTokens
  return { trigger, ...(typeof preTokens === 'number' && Number.isFinite(preTokens) && preTokens > 0 ? { preTokens } : {}) }
}

function toolNameOf(tool: unknown): string | undefined {
  if (typeof tool === 'string') return tool || undefined
  const name = fields(tool)?.name
  return typeof name === 'string' && name ? name : undefined
}

function toolNamesOf(record: Fields): string[] {
  const tools = fields(record.shape)?.tools
  if (!Array.isArray(tools)) return []
  return tools.map(toolNameOf).filter((name): name is string => name !== undefined)
}

// Claude Code writes an `api-request-shape` record for each distinct request shape, again after every compaction, and a
// `compact_boundary` system record for each compaction; `microcompact_boundary` only clears old tool results.
export function contextReader(): ContextReader {
  const compactions: Compaction[] = []
  const servedTools: string[] = []
  const read = (value: unknown) => {
    const record = fields(value)
    if (record?.type === 'system' && record.subtype === 'compact_boundary') compactions.push(compactionOf(record))
    if (record?.type !== 'api-request-shape') return
    for (const name of toolNamesOf(record)) if (!servedTools.includes(name)) servedTools.push(name)
  }
  const records = (): ContextRecords => ({
    ...(compactions.length ? { compactions: [...compactions] } : {}),
    ...(servedTools.length ? { servedTools: [...servedTools] } : {}),
  })
  return { read, records }
}
