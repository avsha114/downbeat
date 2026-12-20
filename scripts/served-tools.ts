import { isWorkerUsage } from './transcript-evidence.js'
import { READ_TOOLS, WRITE_TOOLS } from './transport.js'

/** The two kinds of downbeat worker definition. */
export type WorkerDefinitionKind = 'implementer' | 'reviewer'

/** A dispatch receipt as far as served-tool warnings read it. */
export interface ServedToolsReceipt { stage: string; role: string; round: number; usage: unknown }

/** Tools Claude Code adds to every worker's requests itself, never warned about. */
export const CLAUDE_CODE_TOOLS: readonly string[] = ['StructuredOutput', 'advisor']

const DOWNBEAT_VERBS = ['bind', 'call', 'complete'] as const
const TOOL_SEARCH = 'ToolSearch'

const kindOf = (role: string): WorkerDefinitionKind => role === 'implementer' ? 'implementer' : 'reviewer'
const builtinToolsOf = (kind: WorkerDefinitionKind): readonly string[] => kind === 'implementer' ? WRITE_TOOLS : READ_TOOLS
const downbeatToolName = (server: string, kind: WorkerDefinitionKind, verb: string) => `mcp__${server}_v2_${kind}__${verb}`

/** The tools a worker definition of `kind` lists, in the order worker setup writes them; `server` is the worker identity's server. */
export function definitionTools(kind: WorkerDefinitionKind, server: string): string[] {
  return [...builtinToolsOf(kind), ...DOWNBEAT_VERBS.map(verb => downbeatToolName(server, kind, verb))]
}

function recordedToolsOf(usage: unknown): string[] | undefined {
  if (!isWorkerUsage(usage)) return undefined
  const tools: unknown = usage.servedTools
  if (!Array.isArray(tools) || !tools.length) return undefined
  return tools.every((tool): tool is string => typeof tool === 'string' && tool.length > 0) ? tools : undefined
}

/** Each receipt whose transcript recorded the tools its API requests offered, with that list. */
export function receiptsWithServedTools<Receipt extends ServedToolsReceipt>(receipts: ReadonlyArray<Receipt>): Array<{ receipt: Receipt; tools: string[] }> {
  return receipts.flatMap(receipt => {
    const tools = recordedToolsOf(receipt.usage)
    return tools ? [{ receipt, tools }] : []
  })
}

/** `<stage> / <role> / <round>`, the label a dispatch carries in warnings and report rows. */
export function dispatchLabel(receipt: ServedToolsReceipt): string {
  return `${receipt.stage} / ${receipt.role} / ${receipt.round}`
}

function ownServerOf(tools: readonly string[], kind: WorkerDefinitionKind): string | undefined {
  const verb = new RegExp(`^mcp__(downbeat_worker_[a-f0-9]{12})_v2_${kind}__(?:${DOWNBEAT_VERBS.join('|')})$`)
  for (const tool of tools) {
    const server = verb.exec(tool)?.[1]
    if (server) return server
  }
  return undefined
}

interface DispatchTools { label: string; extras: string[]; missingVerbs: string[]; missingBuiltins: string[] }

function compareWithDefinition(receipt: ServedToolsReceipt, tools: readonly string[]): DispatchTools {
  const kind = kindOf(receipt.role)
  const builtins = builtinToolsOf(kind)
  const server = ownServerOf(tools, kind)
  const ownVerbs = server ? DOWNBEAT_VERBS.map(verb => downbeatToolName(server, kind, verb)) : []
  const extras = tools.filter(tool => !builtins.includes(tool) && !CLAUDE_CODE_TOOLS.includes(tool) && !ownVerbs.includes(tool))
  const missingVerbs = tools.includes(TOOL_SEARCH) ? [] : DOWNBEAT_VERBS.filter((verb, index) => !server || !tools.includes(ownVerbs[index]))
  const missingBuiltins = builtins.filter(tool => !tools.includes(tool))
  return { label: dispatchLabel(receipt), extras, missingVerbs, missingBuiltins }
}

function dispatchWarnings({ label, extras, missingVerbs }: DispatchTools): string[] {
  return [
    ...(extras.length ? [`${label}: offered tools outside its definition: ${extras.join(', ')}`] : []),
    ...(missingVerbs.length ? [`${label}: not offered its downbeat tools: ${missingVerbs.join(', ')}`] : []),
  ]
}

// Every current Claude Code build leaves the same built-ins out, so one line per distinct missing set keeps the warning
// to a line per run instead of a line per dispatch.
function missingBuiltinWarnings(dispatches: readonly DispatchTools[]): string[] {
  const groups = new Map<string, number>()
  for (const { missingBuiltins } of dispatches) {
    if (!missingBuiltins.length) continue
    const key = missingBuiltins.join(', ')
    groups.set(key, (groups.get(key) ?? 0) + 1)
  }
  return [...groups].map(([tools, missing]) => `${tools}: listed in the worker definitions but not offered to ${missing} of ${dispatches.length} dispatches with recorded tools`)
}

/**
 * Warnings for every dispatch whose transcript recorded the tools it was offered and whose tools differ from its role's
 * worker definition: tools outside the definition, missing downbeat tools, and missing built-ins grouped across the run.
 * Each distinct warning appears once.
 */
export function servedToolWarnings(receipts: ReadonlyArray<ServedToolsReceipt>): string[] {
  const dispatches = receiptsWithServedTools(receipts).map(({ receipt, tools }) => compareWithDefinition(receipt, tools))
  return [...new Set([...dispatches.flatMap(dispatchWarnings), ...missingBuiltinWarnings(dispatches)])]
}
