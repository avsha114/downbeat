import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { integrationStage } from './integration.js'
import { parsePlan, type Plan } from './plan.js'
import type { Run } from './runner.js'

// A stage pins the full immutable plan snapshot that defines its contract; one without a pin has the run's revision.
export function stagePlanHash(run: Run, stage: string): string {
  return run.stages[stage]?.contractPlanHash ?? run.planHash
}

export function assertStagePlan(runDir: string, run: Run, stage: string, expected: string): void {
  if (stagePlanHash(run, stage) !== expected) throw new Error('Stale stage contract revision')
  const hash = (source: string) => createHash('sha256').update(source).digest('hex')
  const current = readFileSync(join(runDir, run.planRevision ?? 'plan.yaml'), 'utf8')
  if (hash(current) !== run.planHash) throw new Error('Controller plan snapshot changed before worker binding')
  const revision = join(runDir, `plan-revision-${expected}.yaml`)
  const source = expected === run.planHash ? current : readFileSync(existsSync(revision) ? revision : join(runDir, 'plan.yaml'), 'utf8')
  if (hash(source) !== expected) throw new Error('Stage contract snapshot changed')
  if (expected === run.planHash) return
  const contract = (plan: Plan) => ({ name: plan.name, objective: plan.objective, constraints: plan.constraints, coreReviewer: plan.coreReviewer,
    stage: stage === '_integration' ? integrationStage(plan) : plan.stages.find(entry => entry.id === stage) })
  if (JSON.stringify(contract(parsePlan(source))) !== JSON.stringify(contract(parsePlan(current)))) throw new Error('Stage contract differs from current plan')
}
