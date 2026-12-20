---
description: Design a high-level epic with scoped plan goals, dependencies and acceptance.
argument-hint: <feature>
---

Design the feature with the user, using the current planning model. An epic allocates responsibility among plans; implementation details belong in each plan when its prerequisites are available.

Inspect enough source to understand the existing system, its interfaces and the proposed change. Discuss meaningful product and architecture alternatives. Do not run implementation or reviewer panels during this command. Load no orchestration modules. Read `runtime/epic-authoring.md` from the installed `${CLAUDE_PLUGIN_ROOT}` for the compact template.

If a `docs/dev/<feature>/specs/*-<feature>-design.md` exists, such as one brainstorming committed, read it and extend it in place to the template, reopening only the decisions it leaves open; never write a second design doc for the feature. Otherwise write `docs/dev/<feature>/specs/YYYY-MM-DD-<feature>-design.md`. Define outcomes, scope boundaries, decisions, shared interfaces, risks, a plan split and acceptance. Each plan row owns a coherent outcome with explicit prerequisites, exclusions and a way to verify it. Keep future plans at that level; research and write their detailed contracts just before execution.

Separate durable decisions from hypotheses. Verify a hypothesis before turning it into a binding implementation requirement. Prefer observed user behavior and integration checks to prose byte pins, named test titles, prescribed proof rituals or universal coverage percentages. Security requirements remain explicit and must be allocated to an owning plan.

Review the epic for gaps and contradictory ownership. Report the decisions, scoped plans and open product questions. End with `/plan-dev <feature> 1`; each plan is prepared from the integration branch, and once every plan has merged `/finalize-epic <feature>` closes the epic. Never automatically draft every plan or start execution.
