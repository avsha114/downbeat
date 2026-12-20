# Specialist adoption

The goal is justified capabilities, not a maximum agent count. Runtime reviewers use the existing reusable reviewer definitions with role-scoped guidance: `correctness` and every `SPECIALISTS` risk have a guide at `runtime/specialists/<role>.md`, which `workerPrompt` composes after `reviewer.md`. A specialist joins a panel only for a named failure path. Standalone `/review` uses the same reviewer contract, guides, model policy and `REVIEW_SCHEMA` findings through the SDK engine; there are no separate review-panel agents. Four advisory roles have distinct read-only entry points and do not join normal execution automatically.

| Capability | Home | Boundary |
|---|---|---|
| Failure and recovery analysis | `failure-recovery` reviewer | Runtime partial failure, truthful status and recovery; operations owns deployment and observability. |
| Documentation accuracy | `documentation-contract` reviewer | Evidence-backed discrepancies between normative text and shipped behavior, not prose polishing. |
| Type design analysis | `architecture` reviewer | Express and enforce domain invariants at construction, mutation and serialization boundaries; no separate rating agent. |
| Browser journey verification | `user-experience` reviewer; `/qa --journeys=<plan.yaml>` | Isolated fixtures, explicit outcomes and evidence; implementers own test creation and repair. |
| Root-cause investigation | `/debug --diagnose` | Diagnose without editing, committing, reconciling or replenishing repair budgets. |
| Dependency diligence | `/analyze dependencies` | Current primary-source and local compatibility evidence; no installs or upgrades. |
| Existing-system specification mining | `/analyze specs` | Separate observed behavior, inferred intent and unresolved decisions; no invented requirements. |
| Harness evaluation | `/analyze harness` | Inspect receipts, routing, budgets and evaluation design; no unapproved paid/model runs. |
| Plan readiness | `/plan-dev`, `/analyze readiness` | Resolve material ambiguity and trace contracts to evidence; no extra worker for a routine checklist. |
| Standalone review | `/review` | Correctness plus risk-selected specialists on one immutable revision; read-only and advisory, never a stage-review receipt. |

Specialist reviews carry no mandatory minimum number of findings, global coverage percentage, unconditional severity, automatic test skipping or extra retry allowance. An explicit integration contract lets any selectable specialist review combined behavior, with independently declared model, effort and MCP grants.

## Validation boundaries

Deterministic tests cover panel selection, native continuation requests/receipts, final-only MCP grants, amendments and malformed/missing/failed journey outcomes. Synthetic journey receipts test enforcement, not actual browser behavior or specialist reasoning quality. Real application browser runs and comparative live-model evaluation remain separate work requiring a concrete target and appropriate authorization.

Prompt-budget tests bound planning context and the common-plus-selected-reviewer prompt.
