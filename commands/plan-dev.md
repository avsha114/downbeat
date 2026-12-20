---
description: Draft an executable plan with Opus workers, task-selected effort, and risk-selected reviewers.
argument-hint: "<subject> [plan-number] [--auto]"
---

Draft one plan; do not execute it. Resolve `${CLAUDE_PLUGIN_ROOT}` and read `runtime/plan-authoring.md`. Get risk questions with `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" roles`. Install missing helper dependencies with `npm i` in the plugin's scripts directory only when needed. Load no unrelated role.

For an epic, verify the selected goal, dependencies and handoff against code. For standalone work, establish objective and boundaries with the user; an input document's split into several plans routes to `/plan-epic` or becomes this plan's stages. Investigate entry points, callers, types, failure behavior, persistence and actual check commands using the strong planning model. Read `runtime/decisions.md` before asking anything: ask only unresolved product/architectural choices, an input document's open decisions included, in one batch (`--auto`: forecast them all upfront); decide routine details in the brief.

Write `docs/dev/<feature>/plans/YYYY-MM-DD-plan-<n>-<slug>.yaml` or `docs/dev/standalone/plans/YYYY-MM-DD-<slug>.yaml`. Core correctness always runs; select specialists by failure paths, not panel size.

Read `runtime/plan-readiness.md` and apply it. Run `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" validate "<plan-path>"` and fix errors. Summarize goals, stage/integration panels and uncertainty; end with `/orchestrate <plan-path>`.
