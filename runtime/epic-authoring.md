# Epic template

1. Outcome: who benefits, what changes, and what success looks like.
2. Scope: included behavior and explicit exclusions.
3. Decisions: chosen approach, relevant alternatives and their tradeoffs. Label unverified assumptions.
4. Shared interfaces: only contracts that cross plan boundaries and their owners.
5. Plans: number, scoped goal, dependencies, deliverable, acceptance, exclusions.
6. Integration branch: the branch every plan is prepared from and merges into.
7. Risks: security, data, compatibility, operations and other concrete risks, each assigned to a plan.
8. Acceptance: behavioral/integration evidence for the epic, plus any real performance or resource target and how it will be measured.
9. Status: delivered outcomes; each plan's YAML path, merged run id and integrated revision; remaining work, concerns and follow-ups; each `/finalize-epic` verdict with its findings' ids and severities.

Keep task sequences, exact file edits, per-stage panels and test recipes in the implementation plans. Do not prescribe the model or reviewer roster for every future stage. A later plan may adapt its internals when the shared contract and outcome remain satisfied; changing those outcomes requires an explicit decision.
