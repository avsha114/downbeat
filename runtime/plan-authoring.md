# Detailed plan contract

Plans are YAML, `downbeat: 2`. Use literal file paths, no globs. The schema rejects unknown fields, missing checks, duplicate stage IDs, invalid dependencies and missing specialist coverage. `scripts/downbeat.ts roles` prints the selectable risks and their questions.

Multi-stage plans require `integration: {brief, risks, reviewers}` with an independently selected panel. Reviewer fields match stages; an empty panel means correctness only and needs a brief rationale. Integration `checks` supplement stage checks, which re-run unless `stageOnly` ([check scope](check-scope.md)). Read [integration and journeys](integration-review.md).

```yaml
downbeat: 2
name: fix-session-expiry
objective: Expired sessions cannot access authenticated endpoints.
constraints:
  - Preserve the public response shape and existing clock abstraction.
coreReviewer:
  model: opus
  effort: xhigh
stages:
  - id: '1'
    title: Reject expired sessions at the authentication boundary
    dependsOn: []
    files:
      - src/auth/session.ts
      - test/auth/session.test.ts
    brief: |
      Replace this example with investigated repository facts and exact contracts.
      Name the entry point and callers, intended signatures, success behavior,
      error behavior, boundary cases and the wiring that activates the change.
      Identify what remains unchanged and any hypotheses the implementer must verify.
      Give representative input/output examples, not a copy of the implementation.
    acceptance:
      - An expired session receives the existing unauthorized response.
      - A valid session still reaches its route handler.
    risks: [security]
    implementer:
      model: opus
      effort: xhigh
      modelReason: Authentication boundary with adversarial cases and caller integration.
      mcp: []
    reviewers:
      - role: security
        reason: The authentication decision changes at a trust boundary.
        model: opus
        effort: xhigh
        mcp: []
    checks:
      - name: Authentication regression tests
        command: npm test -- test/auth/session.test.ts
        timeoutSec: 120
```

Every role, including core review, declares `model`/`effort` and has independent `mcp` grants: an omitted or empty `mcp` grants no server, and a named server must be in `mcp.grantable` with a catalog entry. No role inherits another role's grants or the parent's model.

Briefs resolve interfaces, observed behavior, success/error/boundary examples, compatibility and actual verification before implementation. Include concurrency/cancellation details when that risk exists. Stage `files`, briefs and acceptance follow `runtime/stage-contracts.md`.

Each stage delivers behavior checked in its own worktree, with tests alongside code. A decision a later gate (a paid A/B, owner review) may revert gets its own stage, whose commit is the unit of revert. Consumers depend on their contract producers. When several stages use a signature, type or value set (enum, registry, schema, event kind) the plan adds or changes, a first contracts stage defines it with tests or a type check that pin it, and every stage using it depends on that stage; a contract one stage both defines and uses stays there. Shared file ownership requires a dependency; independent stages cannot share files. Avoid unused infrastructure awaiting a later stage’s first test.

At most two independent stages run simultaneously; among ready stages the longest chain of dependents, counted in stages, starts first and plan order breaks ties. Stage CHECKS run inside `complete` (check-scope.md). Failed checks and findings share the repair budget; a no-change repair with failing checks or a surviving unresolved finding stops for a revised approach. Never mint extra rounds. Minor observations do not block. Multi-stage integration uses the same bounded repair rule.

Follow repository conventions for tools, interfaces and comments. Test observable behavior using real repository commands. Each brief lists the tests its stage adds or changes: per acceptance item, the test file and each case with its input and expected outcome. For an important guard, describe one passing input and one failing input whose outcome changes when the guard breaks.

Plans use Opus for implementers, repairs, core correctness and stage/integration specialists. Choose effort per role (never max):

- low: easy mechanical edits, established patterns, narrow fixes with direct checks.
- medium: ordinary features/fixes with bounded interactions and edge cases.
- high: difficult cross-module work, migrations, concurrency or recovery with understood invariants.
- xhigh: security (authorization, isolation, privacy, cryptography) or exceptional complexity: novel algorithms, distributed invariants, delicate races/recovery.

Security implementation, repairs and review use xhigh. Core effort covers the hardest correctness/security obligation across stages/integration because integration repairs inherit it. Other specialists use their own task's effort.

Documentation-only prose writing/review may use Sonnet low/medium; justify the exception. Mixed code/docs, executable examples/config and normative or security contracts require Opus. A Markdown extension alone does not qualify.

Split oversized stages before raising effort. Record `modelReason` for each role's model/effort; specialist `reason` tells that reviewer what to check and is shown to the implementer. Name models only by family alias (`opus`, `sonnet`) for each family's latest release; `validate` enforces the mechanical rules. The parent's model/effort remains the user's session choice. Never retune saved contracts silently.

Optional implementer `repair: {model: opus, effort: high, modelReason: "..."}` raises effort under the same policy, retaining grants and the repair budget. Otherwise repairs inherit the original choice. Workers have 400 turns; explicit incomplete results stop. Persist completed checks and remaining work before limits.

Investigate the complete call path when enumerating files, including routers, registration and dependency injection. A needed file outside the contract is a scope-change result before editing it. For each check, distinguish stage-local failures from prerequisites: a full-project check requiring changes from another stage declares `requires: [producer-id]`; the validator rejects it unless that producer is in `dependsOn`. The controller does not infer dependencies from prose or ignore failing checks.
