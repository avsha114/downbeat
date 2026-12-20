import type { Plan, ModelChoice } from './plan.js'
import type { Request } from './workflow.js'
import { workerAgentType } from './worker-setup.js'
import { GAP_HUNT_REPAIR_ROUNDS, MAX_REPAIR_ROUNDS } from './review.js'
import { gateStage, integrationStage } from './integration.js'
import { NOTHING_SAVED } from './hand-in.js'

export interface Continuation {
  stage: string
  completed: string
  planHash: string
  generation: number
  status: 'next' | 'passed' | 'blocked' | 'waiting' | 'quota'
  next: { id: string; role: string; round: number } | null
  reason: string
}

// `rounds` bounds the repair round a continuation may name.
export const continuationSchema = (rounds: number) => ({
  type: 'object', additionalProperties: false,
  required: ['stage', 'completed', 'planHash', 'generation', 'status', 'next', 'reason'],
  properties: {
    stage: { type: 'string' }, completed: { type: 'string', pattern: '^[a-f0-9]{32}$' },
    planHash: { type: 'string', pattern: '^[a-f0-9]{64}$' }, generation: { type: 'integer', minimum: 0 },
    status: { enum: ['next', 'passed', 'blocked', 'waiting', 'quota'] }, reason: { type: 'string' },
    next: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['id', 'role', 'round'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{32}$' }, role: { type: 'string' }, round: { type: 'integer', minimum: 0, maximum: rounds } } }] },
  },
})

export function pipelineItem(request: Request, plan: Plan, pluginRoot: string, profileDir: string, gapHunt = false) {
  const scope = request.dispatch.controller!
  const stage = scope.stage === '_integration' ? integrationStage(plan) : plan.stages.find(stage => stage.id === scope.stage)
  // With gapHunt on in the parent's pass, or while the gate's review names gap-hunt (its hunt is pending or owns an open
  // finding, which only its own re-review closes), or once it has hunted, the gate's gap-hunt runs on the core reviewer's
  // choice and can join any of its rounds as an owner, and the item allows the repair rounds the hunt keeps. A
  // continuation that reads the setting on later meets an unplanned role, and the next pass plans it.
  const gate = gapHunt && scope.stage === gateStage(plan)
  const rounds = MAX_REPAIR_ROUNDS + (gate ? GAP_HUNT_REPAIR_ROUNDS : 0)
  const routes: Record<string, object> = {}
  const route = (role: string, choice: ModelChoice, repair = false) => {
    routes[`${role}:${repair ? 'repair' : 'initial'}`] = {
      agentType: workerAgentType(pluginRoot, profileDir, role), model: choice.model, effort: choice.effort,
      phase: role === 'implementer' ? 'Implement' : scope.stage === '_integration' ? 'Verify' : 'Review',
      label: `${scope.stage}: ${role}${repair ? ' repair' : ''}`, schema: continuationSchema(rounds),
    }
  }
  const implementer = stage?.implementer ?? plan.coreReviewer
  route('implementer', implementer)
  route('implementer', stage?.implementer.repair ?? implementer, true)
  route('correctness', plan.coreReviewer)
  if (!stage) throw new Error(`Unknown pipeline stage ${scope.stage}`)
  const reviewers = stage.reviewers
  for (const reviewer of reviewers) route(reviewer.role, reviewer)
  if (gate) route('gap-hunt', plan.coreReviewer)
  return { stage: scope.stage, planHash: scope.planHash, generation: scope.generation, next: { id: request.id, role: request.dispatch.role, round: scope.round }, routes, limit: (rounds + 1) * (2 + reviewers.length + (gate ? 1 : 0)), ...(gate ? { rounds } : {}) }
}

export function pipelineScript(name: string, runDir: string, items: ReturnType<typeof pipelineItem>[], concurrency: number): string {
  const meta = { name, description: 'Advance a Downbeat stage lifecycle through durable implementation, review and verification gates.', phases: [{ title: 'Implement' }, { title: 'Review' }, { title: 'Verify' }] }
  return `export const meta = ${JSON.stringify(meta)};
const items = ${JSON.stringify(items)};
let occupied = 0;
const waiters = [];
async function enter() {
  if (occupied < ${concurrency}) { occupied++; return; }
  await new Promise(resolve => waiters.push(resolve));
}
function leave() { const next = waiters.shift(); if (next) next(); else occupied--; }
// Set by the first quota continuation: from then on no item starts another worker, and a queued item takes no slot.
let quotaStop = null;
const stopped = item => ({ stage: item.stage, status: 'incomplete', reason: quotaStop });
const results = await pipeline(items, async item => {
  if (quotaStop) return stopped(item);
  await enter();
  try {
    let next = item.next;
    const seen = new Set();
    for (let step = 0; step < item.limit; step++) {
      // Before every worker, the first included, and inside try, so the slot is always released.
      if (quotaStop) return stopped(item);
      if (!next || !/^[a-f0-9]{32}$/.test(next.id) || seen.has(next.id)) throw new Error('Invalid or repeated continuation');
      seen.add(next.id);
      const route = item.routes[next.role + ':' + (next.role === 'implementer' && next.round > 0 ? 'repair' : 'initial')];
      if (!route) throw new Error('Unplanned worker role');
      const path = ${JSON.stringify(`${runDir}/requests/`)} + next.id + '.json';
      const result = await agent('Bind request ' + path + ' with your scoped MCP bind tool; its instructions are your assigned task. Execute them and persist the result with complete. If bind or complete returns a controller continuation, return it unchanged as structured output. If complete returns an error whose first line contains ${NOTHING_SAVED}, nothing was saved: do what the error says and call complete again. On any other error from complete, stop; never invent a continuation.', route);
      if (!result || result.stage !== item.stage || result.completed !== next.id || result.planHash !== item.planHash || result.generation !== item.generation) throw new Error('Missing or mismatched controller handoff');
      if (result.status === 'passed' && result.next === null) { log(item.stage + ': deterministic verification passed; journal remains authoritative'); return result; }
      if (result.status === 'quota') { quotaStop = result.reason || 'Quota stop'; log(item.stage + ': ' + quotaStop); return stopped(item); }
      if (result.status !== 'next' || !result.next) return { stage: item.stage, status: 'incomplete', reason: result.reason || 'No authorized continuation' };
      if (result.next.round < next.round || result.next.round > (item.rounds ?? ${MAX_REPAIR_ROUNDS})) throw new Error('Invalid repair counter');
      if (result.next.round > next.round) log(item.stage + ': repair round ' + result.next.round + ' dispatched' + (result.reason ? ' after ' + result.reason : ' after review findings'));
      next = result.next;
    }
    throw new Error('Stage dispatch bound exhausted');
  } catch (error) { return { stage: item.stage, status: 'incomplete', reason: String(error) }; }
  finally { leave(); }
});
return { results, incomplete: results.filter(result => !result || result.status !== 'passed').length, next: 'Run the Downbeat controller to validate journal evidence, merge this stage once its own dependencies have merged and start the stages that are ready; never relaunch a Workflow that is still running. After interruption generate a new continuation Workflow; do not replay this script.' };
`
}
