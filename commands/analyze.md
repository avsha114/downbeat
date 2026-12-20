---
description: Read-only planning assistance for readiness, dependencies, existing behavior or Downbeat harness evaluation.
argument-hint: readiness|dependencies|specs|harness <target and question>
allowed-tools: Read, Grep, Glob, Bash, Agent
---

Resolve the requested mode and exact target checkout/plan. Do not implement changes, execute a plan, install packages, reconcile a run or modify user profiles. If the target is ambiguous, ask for it before dispatch.

- `readiness`: read `runtime/plan-readiness.md` under the installed plugin root and apply it to the named plan. This is a planning check, not an agent panel for formatting.
- `dependencies`: dispatch `role-dependency-analyst` Agent (`subagent_type: role-dependency-analyst`) with checkout, source/target versions and question.
- `specs`: dispatch `role-spec-miner` Agent (`subagent_type: role-spec-miner`) with checkout and bounded capability, not an entire monorepo.
- `harness`: dispatch `role-harness-evaluator` Agent (`subagent_type: role-harness-evaluator`) with baseline/candidate revisions and cases/artifacts. Live model experiments need separate authorization.

Wait for the selected analyst's result (`run_in_background: false` where the Agent tool offers it); a task handle or launch notice is not one. Return its conclusions and uncertainties; do not interpret advisory output as approval to execute a repair or as a stage-review receipt. For root-cause investigation use `/debug --diagnose <symptom and target>`.
