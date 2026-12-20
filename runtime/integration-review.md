# Integration review and browser journeys

Every multi-stage plan explicitly declares its final cross-stage risks and panel. The runner and Workflow use the same contract. Correctness always runs. No specialist is selected merely because it ran on a stage, and no specialist is restricted to stage-only review. Explain both selected risks and meaningful exclusions in the brief. The plan schema ties each selected risk to exactly one reviewer.

A single-stage plan has no separate integration pass: put its reviewers, checks and journeys on that stage. Validation rejects final verification work that would not run. An empty integration placeholder is harmless but unnecessary.

```yaml
integration:
  brief: |
    Verify the workspace-selection → item creation → item list path on the combined branch.
    Check error recovery and consistent authorization across the boundaries.
    No schema/backfill change is present, so data-migration is excluded.
    Start the repository's documented isolated test server and seed disposable
    workspace fixtures before browser verification; stop if that setup is unavailable.
  risks: [security, failure-recovery, user-experience]
  reviewers:
    - {role: security, reason: Cross-stage workspace authorization, model: opus, effort: xhigh, mcp: []}
    - {role: failure-recovery, reason: A failed save must remain recoverable, model: opus, effort: high, mcp: []}
    - {role: user-experience, reason: Verify the complete user journey, model: opus, effort: medium, mcp: [playwright]}
  checks:
    - {name: Integrated regression tests, command: npm run test:integration, timeoutSec: 120}
  journeys:
    - id: workspace-switch
      url: http://127.0.0.1:3000/items
      steps:
        - Select fixture workspace A and create a fixture item.
        - Switch to fixture workspace B, then return to A.
      expected:
        - Each workspace shows only its own items.
        - Returning to A preserves the created item's correct status.
```

This is a shape example: investigate and replace commands, fixtures and MCP names with real repository capabilities. Apply `plan-authoring.md`'s Opus/effort policy to the integration panel. Browser MCP must exist in the grantable catalog; no grants are inherited from another reviewer. The integration repair implementer uses the core reviewer's model/effort and its own grants, not the union of specialist permissions. For this security-sensitive example, set the plan's core reviewer to Opus xhigh so integration repairs retain that reasoning level.

Stages may also declare `journeys` with the same structure. A journey requires a user-experience reviewer, a loopback URL without embedded credentials, nonempty steps and expected observations, and a unique ID within that stage. An expected observation of transient state (in-flight work, a spinner, live counters) needs a step that opens its observer or starts capture before the action that begins that state. Confirm localhost uses isolated data: loopback alone is not evidence of isolation. Remote testing needs a separately approved workflow; do not tunnel production to evade the guard.

The user-experience reviewer returns structured journey outcomes and evidence, including limitations. Every planned journey must be accounted for; blocked, skipped, missing and failed acceptance journeys cannot yield a clean pass. Journeys re-run after repairs even when another specialist owned the original finding. Test-generation/repair belongs to implementers, never reviewers. Artifacts are outside the source worktree and contain no credentials.

Additional integration checks run after all producer stages, along with the deduplicated stage checks. A verification-only finding still uses the normal ownership and repair budget. Declare `integration.files` for test helpers or fixtures only the integration repair edits; a failing gate check naming one adds it. Amend an unfinished integration contract with `downbeat.ts amend`; completed stages, open finding owners, acceptance and exhausted budgets remain protected.
