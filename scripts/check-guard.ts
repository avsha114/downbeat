import { analyzeBash, cappedCommand, guardSettings, uncappedReason } from '../hooks/vitest-guard.mjs'
import type { Check, Plan } from './plan.js'

// Plan checks run in shells downbeat spawns itself, which no PreToolUse hook sees, so the vitest guard's analysis
// runs here instead. A check runs at the top of a checkout of the repository, so its directories resolve there.
export function uncappedChecks(plan: Plan, repository: string, cap: number): string[] {
  const owned: { owner: string; check: Check }[] = [
    ...plan.stages.flatMap(stage => stage.checks.map(check => ({ owner: `Stage ${stage.id}`, check }))),
    ...(plan.integration?.checks ?? []).map(check => ({ owner: 'Integration', check })),
  ]
  return owned.flatMap(({ owner, check }) => {
    const hit = analyzeBash(check.command, repository, { limit: cap }).hits.find(candidate => candidate.capped === false)
    if (!hit) return []
    const started = hit.via ? `\`${hit.via}\` runs \`${hit.words.join(' ')}\`` : `\`${hit.words.join(' ')}\``
    // A runner flag such as `pnpm -C sub` moves vitest away from the directory the command was typed in.
    const there = hit.shellDir === null || hit.shellDir === hit.dir ? 'there' : `in ${hit.shellDir}`
    return [`${owner} check ${check.name} runs vitest with no worker cap: ${started} in ${hit.dir} (${uncappedReason(hit, cap)}); run \`${cappedCommand(hit, cap)}\` ${there} instead`]
  })
}

/** Whether a check takes the host's vitest slot: it declares `exclusive: true`, or its command starts vitest, capped or not. */
export function needsHostLock(check: Pick<Check, 'command' | 'exclusive'>, worktree: string): boolean {
  return check.exclusive === true || analyzeBash(check.command, worktree).hits.length > 0
}

export function assertCappedChecks(plan: Plan, repository: string, environment: NodeJS.ProcessEnv = process.env): void {
  const settings = guardSettings(repository, environment)
  if (!settings.enabled) return
  const uncapped = uncappedChecks(plan, repository, settings.maxWorkers)
  if (uncapped.length) throw new Error(uncapped.join('\n'))
}
