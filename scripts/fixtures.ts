import type { Plan } from './plan.js'

export function fixturePlan(): Plan {
  return { downbeat: 2, name: 'fixture', objective: 'Write a working value file', constraints: [], coreReviewer: { model: 'opus', effort: 'high' }, integration: { brief: 'Verify the combined value files; no specialist risk crosses stages.', risks: [], reviewers: [] }, stages: [{
    id: '1', title: 'Write value', dependsOn: [], files: ['value.txt'], brief: 'Create value.txt containing the numeral 1 and a newline.', acceptance: ['value.txt contains 1'], risks: [], implementer: { model: 'opus', effort: 'high', mcp: [] }, reviewers: [], checks: [{ name: 'value exists', command: 'test -f value.txt', timeoutSec: 5 }],
  }] }
}
