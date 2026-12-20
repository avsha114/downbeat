# Plan review

Review the plan or spec as a contract (`runtime/stage-contracts.md`). `validate` passed a YAML plan: never report schema, shared-file, dependency-ID, risk-coverage, model-policy or stageOnly issues. Verify premises (entry points, callers, types, persistence, checks) against code.

- Acceptance: each item has a check that fails when it is violated; hedged or unobservable items are untestable.
- Boundaries: each changed interface states empty, limit, malformed, duplicate and concurrent input, the error shape callers see, and config defaults, ranges and absence.
- Negative requirements: every "must not", threat or forbidden state has a check that fails when its protection is removed; a "grep finds no X" gate must not match strings the plan mandates.
- Reversibility: each persisted, published or external change states its rollback or why it is forward-only; migrations state expand/contract order under concurrent writes.
- Scope: work not traced to the objective, objective parts no stage delivers, decisions left to the implementer.
- Interfaces callers rely on (signatures, responses, flags, formats) are stated literally.

A specialist asks whether briefs, acceptance and checks prevent or detect its risk's failure path. Severity: blocker = a stage cannot be implemented or verified as written, or prescribes an unsafe operation; major = a gap that lets a defect pass acceptance; minor = an improvement. `file` is the plan or spec; `evidence` names the stage or section. No wording or formatting findings.
