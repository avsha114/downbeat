import { gateChecks, planFiles, type Plan, type Stage } from './plan.js'

// The stage whose passing panel ends the plan's review: the integration pass, or the sole stage of a single-stage plan,
// which carries the plan's reviewers, checks and journeys itself.
export function gateStage(plan: Plan): string {
  return plan.stages.length > 1 ? '_integration' : plan.stages[0].id
}

export function integrationStage(plan: Plan): Stage {
  const reviewers = plan.integration?.reviewers ?? []
  return {
    id: '_integration', title: 'Verify integrated behavior', dependsOn: [],
    files: planFiles(plan),
    brief: plan.integration?.brief ?? 'Inspect the integrated execution paths, shared interfaces, and cross-stage regressions. Review only integration responsibility; do not reopen unrelated stylistic discovery. Repair any demonstrated integration defect within the owned files.',
    acceptance: plan.stages.flatMap(stage => stage.acceptance),
    risks: reviewers.map(reviewer => reviewer.role), implementer: plan.coreReviewer, reviewers,
    checks: gateChecks(plan),
    ...(plan.integration?.journeys ? { journeys: plan.integration.journeys } : {}),
  }
}
