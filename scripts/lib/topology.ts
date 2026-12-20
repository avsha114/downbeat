export interface TopologyStage {
  id: string
  dependsOn: string[]
  files: string[]
}

export interface Demotion {
  stage: string
  reason: string
}

export interface PhaseResult {
  phases: string[][]
  demotions: Demotion[]
}

/** A stage's place in its lifecycle as the scheduler sees it; a claimed stage counts as running. */
export type StageProgress = 'pending' | 'running' | 'passed' | 'merged' | 'blocked'

export interface WaitingStage {
  stage: string
  reason: string
}

export interface StageReadiness {
  /** The pending stages to start now, at most `slots` of them: the longest chain of dependents first, then plan order. */
  start: string[]
  /** Every other pending stage in plan order, with why it waits. */
  waiting: WaitingStage[]
}

/**
 * Chooses the pending stages to start now: each has every own dependency merged and shares no file with a running or
 * passed-but-unmerged stage, and at most `slots` start. The stage heading the longest chain of dependents is chosen
 * first, since the stages of a chain run one after another; plan order decides between equal chains. Chains are
 * counted in stages, so a long stage with few dependents can start after shorter stages on longer chains. A stage
 * missing from `progress` has not started. Every other pending stage is listed in `waiting` with the reason; running,
 * passed, merged and blocked stages are in neither list. `retried` names the blocked stages the caller is starting
 * again now: their dependents still wait for them and still count in a chain.
 */
export function readyStages(stages: TopologyStage[], progress: Readonly<Record<string, StageProgress | undefined>>, slots: number, retried: ReadonlySet<string> = new Set()): StageReadiness {
  const progressOf = (id: string): StageProgress => progress[id] ?? 'pending'
  const occupying = stages.filter(stage => ['running', 'passed'].includes(progressOf(stage.id)))
  const pending = stages.filter(candidate => progressOf(candidate.id) === 'pending')
  const chainLengths = dependentChainLengths(stages, id => progressOf(id) === 'blocked' && !retried.has(id))
  const longestChainFirst = [...pending].sort((earlier, later) => chainLengths.get(later.id)! - chainLengths.get(earlier.id)!)
  const start: string[] = []
  const reasons = new Map<string, string>()
  for (const stage of longestChainFirst) {
    const reason = dependencyWait(stage, progressOf) ?? fileWait(stage, occupying) ?? (start.length >= slots ? 'waits for a free lifecycle slot' : undefined)
    if (reason) { reasons.set(stage.id, reason); continue }
    start.push(stage.id)
    occupying.push(stage)
  }
  const waiting = pending.flatMap(stage => { const reason = reasons.get(stage.id); return reason === undefined ? [] : [{ stage: stage.id, reason }] })
  return { start, waiting }
}

/**
 * How many stages the longest chain of dependents that starts at each stage holds, the stage itself included. The
 * count is of stages, not of expected time. A dependent held behind a blocked stage, directly or through other stages,
 * adds nothing: it cannot start until that stage moves again. A dependency on an unknown stage adds nothing either, and
 * a dependency cycle, which plan validation rejects, ends where it closes.
 */
function dependentChainLengths(stages: TopologyStage[], isStopped: (id: string) => boolean): Map<string, number> {
  const dependents = new Map<string, string[]>(stages.map(stage => [stage.id, []]))
  for (const stage of stages) for (const dependency of stage.dependsOn) dependents.get(dependency)?.push(stage.id)
  const held = new Set<string>()
  const behindBlocked = stages.filter(stage => stage.dependsOn.some(isStopped)).map(stage => stage.id)
  while (behindBlocked.length) {
    const id = behindBlocked.pop()!
    if (held.has(id)) continue
    held.add(id)
    behindBlocked.push(...dependents.get(id)!)
  }
  const lengths = new Map<string, number>()
  const onPath = new Set<string>()
  const lengthFrom = (id: string): number => {
    const known = lengths.get(id)
    if (known !== undefined) return known
    if (onPath.has(id)) return 0
    onPath.add(id)
    const length = 1 + Math.max(0, ...dependents.get(id)!.filter(dependent => !held.has(dependent)).map(lengthFrom))
    onPath.delete(id)
    lengths.set(id, length)
    return length
  }
  for (const stage of stages) lengthFrom(stage.id)
  return lengths
}

function dependencyWait(stage: TopologyStage, progressOf: (id: string) => StageProgress): string | undefined {
  const unmerged = stage.dependsOn.find(dependency => progressOf(dependency) !== 'merged')
  if (unmerged === undefined) return undefined
  const dependencyProgress = progressOf(unmerged)
  return dependencyProgress === 'blocked' ? `dependency "${unmerged}" is blocked` : `waits for dependency "${unmerged}" (${dependencyProgress}) to merge`
}

function fileWait(stage: TopologyStage, occupying: readonly TopologyStage[]): string | undefined {
  const stagesById = new Map(occupying.map(other => [other.id, other]))
  const conflict = findFileConflict(stage.files, occupying.map(other => other.id), stagesById)
  return conflict ? `shares "${conflict.file}" with stage "${conflict.withId}", which has not merged` : undefined
}

/** Every stage id with each stage after all of its dependencies, in plan order within a dependency level. */
export function dependencyOrder(stages: TopologyStage[]): string[] {
  return buildPhases(stages).phases.flat()
}

export function buildPhases(stages: TopologyStage[]): PhaseResult {
  const stagesById = new Map(stages.map((s) => [s.id, s]))
  const levels = computeLevels(stages, stagesById)

  const buckets: string[][] = []
  for (const stage of stages) {
    const level = levels.get(stage.id)!
    ;(buckets[level] ??= []).push(stage.id)
  }

  const phases: string[][] = []
  const demotions: Demotion[] = []
  for (const bucket of buckets) {
    if (!bucket) continue
    const demoted = demoteBucket(bucket, stagesById)
    phases.push(...demoted.subphases)
    demotions.push(...demoted.demotions)
  }

  return { phases, demotions }
}

function computeLevels(stages: TopologyStage[], stagesById: Map<string, TopologyStage>): Map<string, number> {
  const levels = new Map<string, number>()
  const path: string[] = []
  const onPath = new Set<string>()

  function computeLevel(id: string): number {
    const cached = levels.get(id)
    if (cached !== undefined) return cached
    if (onPath.has(id)) {
      const cycleStart = path.indexOf(id)
      const cycle = [...path.slice(cycleStart), id]
      throw new Error(`Dependency cycle detected among stages: ${cycle.join(' -> ')}`)
    }

    const stage = stagesById.get(id)!
    path.push(id)
    onPath.add(id)
    let maxDepLevel = -1
    for (const dep of stage.dependsOn) {
      if (!stagesById.has(dep)) {
        throw new Error(`Stage "${id}" depends on unknown stage "${dep}"`)
      }
      maxDepLevel = Math.max(maxDepLevel, computeLevel(dep))
    }
    path.pop()
    onPath.delete(id)

    const level = maxDepLevel + 1
    levels.set(id, level)
    return level
  }

  for (const stage of stages) computeLevel(stage.id)
  return levels
}

function demoteBucket(
  bucketIds: string[],
  stagesById: Map<string, TopologyStage>,
): { subphases: string[][]; demotions: Demotion[] } {
  const subphases: string[][] = []
  const demotions: Demotion[] = []

  for (const id of bucketIds) {
    const files = stagesById.get(id)!.files
    let targetIndex = -1
    let lastConflict: { file: string; withId: string } | null = null

    for (let i = 0; i < subphases.length; i++) {
      const conflict = findFileConflict(files, subphases[i]!, stagesById)
      if (conflict === null) {
        targetIndex = i
        break
      }
      lastConflict = conflict
    }

    if (targetIndex === -1) {
      targetIndex = subphases.length
      subphases.push([])
    }
    subphases[targetIndex]!.push(id)

    if (targetIndex > 0 && lastConflict) {
      demotions.push({
        stage: id,
        reason: `stage "${id}" demoted to sub-phase ${targetIndex} of its phase due to file overlap on "${lastConflict.file}" with stage "${lastConflict.withId}"`,
      })
    }
  }

  return { subphases, demotions }
}

// files:[] means no known file footprint and never conflicts -- not "the empty set matches every other empty set".
function findFileConflict(
  files: string[],
  subphaseIds: string[],
  stagesById: Map<string, TopologyStage>,
): { file: string; withId: string } | null {
  if (files.length === 0) return null
  for (const otherId of subphaseIds) {
    const otherFiles = stagesById.get(otherId)!.files
    if (otherFiles.length === 0) continue
    const shared = files.find((f) => otherFiles.includes(f))
    if (shared !== undefined) return { file: shared, withId: otherId }
  }
  return null
}
