import { existsSync, readFileSync } from 'node:fs'

export interface ModelFallback { from: string; to: string; category?: string }
export interface ServedModel { models: string[]; claudeCodeVersion?: string; source: 'transcript'; fallbacks?: ModelFallback[]; efforts?: string[] }
interface ServedReceipt { stage: string; role: string; model?: string; effort?: string; served?: ServedModel }
interface RoundReceipt extends ServedReceipt { round: number }

// Claude Code itself lowers these requested levels to high for a model without them, a settings or organization cap,
// or a request sent without thinking.
export const CAPABILITY_CLAMP: Readonly<Record<string, string>> = { xhigh: 'high', max: 'high' }

// Claude Code labels synthetic messages, such as API errors, with a placeholder model that served nothing.
export function isServingModel(model: unknown): model is string {
  return typeof model === 'string' && model.length > 0 && model !== '<synthetic>'
}

// Context-window suffixes such as [1m], cloud-provider prefixes or revisions, and a trailing date stamp naming a
// snapshot of the release all name the same model.
export function canonicalModel(model: string): string {
  return model.replace(/\[[0-9]+m\]$/i, '').replace(/^(?:[a-z0-9-]+\.)?anthropic\./, '').replace(/-v\d+(?::\d+)?$/, '').replace(/-\d{8}$/, '')
}

// A family alias resolves to a release named claude-<family>-<version>; any other request names one model.
export function servesRequestedModel(requested: string, served: string): boolean {
  const [family, model] = [canonicalModel(requested), canonicalModel(served)]
  return /^[a-z]+$/.test(family) ? model.startsWith(`claude-${family}-`) : model === family
}

export function isServedEffort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z]{1,16}$/.test(value)
}

// Claude Code's own effective-effort reader prefers perTurnEffort; a null one defers to effort.
export function servedEffortOf(record: unknown): string | undefined {
  if (!record || typeof record !== 'object') return undefined
  const perTurnEffort = 'perTurnEffort' in record ? record.perTurnEffort : undefined
  const effort = typeof perTurnEffort === 'string' ? perTurnEffort : 'effort' in record ? record.effort : undefined
  return isServedEffort(effort) ? effort : undefined
}

// The SubagentStop hook records the models and Claude Code versions it read from the worker's transcript.
// A missing or unreadable record means the served model is unknown, never that the run is invalid.
export function servedFromStopEvidence(requestPath: string): ServedModel | undefined {
  if (!existsSync(`${requestPath}.worker-stopped`)) return undefined
  let evidence: unknown
  try { evidence = JSON.parse(readFileSync(`${requestPath}.worker-stopped`, 'utf8')) } catch { return undefined }
  if (!evidence || typeof evidence !== 'object' || !('models' in evidence)) return undefined
  const { models } = evidence
  if (!Array.isArray(models) || !models.length || !models.every(isServingModel)) return undefined
  const versions = 'versions' in evidence && Array.isArray(evidence.versions) ? evidence.versions : []
  const version = versions.at(-1)
  const efforts = 'efforts' in evidence ? evidence.efforts : undefined
  const hasEfforts = Array.isArray(efforts) && efforts.length > 0 && efforts.every(isServedEffort)
  return { models, ...(typeof version === 'string' ? { claudeCodeVersion: version } : {}), source: 'transcript', ...(hasEfforts ? { efforts } : {}) }
}

// Release numbers after claude-<family>-, e.g. claude-opus-5-5 -> [5, 5].
function releaseNumbers(model: string, family: string): number[] | undefined {
  const canonical = canonicalModel(model)
  const release = canonical.slice(`claude-${family}-`.length)
  return canonical.startsWith(`claude-${family}-`) && /^\d+(?:-\d+)*$/.test(release) ? release.split('-').map(Number) : undefined
}

function compareReleases(a: number[], b: number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference) return difference
  }
  return 0
}

export function servedModelWarnings(receipts: ServedReceipt[]): string[] {
  const newest = new Map<string, { model: string; release: number[] }>()
  for (const receipt of receipts) {
    const family = receipt.model && canonicalModel(receipt.model)
    if (!receipt.served || !family || !/^[a-z]+$/.test(family)) continue
    for (const model of receipt.served.models) {
      const release = releaseNumbers(model, family)
      const current = newest.get(family)
      if (release && (!current || compareReleases(release, current.release) > 0)) newest.set(family, { model, release })
    }
  }
  return receipts.flatMap(receipt => {
    if (!receipt.served || !receipt.model) return []
    const requested = receipt.model
    const family = canonicalModel(requested)
    const label = `${receipt.stage} / ${receipt.role}`
    const fallbacks = receipt.served.fallbacks ?? []
    // A refusal fallback away from the requested model already names the model that took over.
    const explained = (model: string) => fallbacks.some(fallback => canonicalModel(fallback.to) === canonicalModel(model) && servesRequestedModel(requested, fallback.from))
    const substituted = receipt.served.models.filter(model => !servesRequestedModel(requested, model) && !explained(model))
    const latest = newest.get(family)
    const [only] = receipt.served.models
    const release = receipt.served.models.length === 1 ? releaseNumbers(only, family) : undefined
    const older = Boolean(latest && release && compareReleases(release, latest.release) < 0)
    return [
      ...(substituted.length ? [`${label}: requested ${requested} but ${substituted.join(', ')} served it`] : []),
      ...fallbacks.map(fallback => `${label}: ${fallback.from} fell back to ${fallback.to}${fallback.category ? ` (${fallback.category} refusal)` : ''}`),
      ...(!fallbacks.length && older ? [`${label}: ${only} served ${requested} while ${latest!.model} served other workers in this run`] : []),
      ...(!substituted.length && !fallbacks.length && receipt.served.models.length > 1 ? [`${label}: served by several models (${receipt.served.models.join(', ')})`] : []),
    ]
  })
}

interface ServedEffortFindings { warnings: string[]; notes: string[] }

function classifyServedEfforts(receipts: RoundReceipt[]): ServedEffortFindings {
  const warnings = new Set<string>()
  const notes = new Set<string>()
  for (const receipt of receipts) {
    const requested = receipt.effort
    const served = receipt.served?.efforts ?? []
    if (!requested || !served.length) continue
    const clamped = CAPABILITY_CLAMP[requested]
    const label = `${receipt.stage} / ${receipt.role} / ${receipt.round}`
    const unexpected = served.filter(effort => effort !== requested && effort !== clamped)
    if (unexpected.length) warnings.add(`${label}: requested ${requested} effort but ran at ${unexpected.join(', ')}`)
    else if (clamped && served.includes(clamped)) notes.add(`${label}: requested ${requested} effort, ran at ${clamped} (Claude Code lowers xhigh and max to high for a model without them, a settings or organization cap, or a request without thinking)`)
  }
  return { warnings: [...warnings], notes: [...notes] }
}

export function servedEffortWarnings(receipts: RoundReceipt[]): string[] {
  return classifyServedEfforts(receipts).warnings
}

export function servedEffortNotes(receipts: RoundReceipt[]): string[] {
  return classifyServedEfforts(receipts).notes
}
