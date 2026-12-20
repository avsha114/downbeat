# Plan readiness

Can every stage be implemented without inventing unrecorded product or interface decisions? Check actual artifacts; a missing document category matters only if required decisions are absent.

- Trace intent → acceptance → stages and back; surface orphan work, missing requirements and contradictory decisions.
- Verify entry points, callers, types, configuration and persistence against code. Separate facts from assumptions.
- Check ownership, producer dependencies, interfaces, environment prerequisites and executable checks; a signature or value set several stages use sits in a contracts stage they depend on; each acceptance item has listed tests. Avoid unused infrastructure deferred to another stage.
- Challenge unsupported premises and consider existing or smaller solutions. Scope expansion requires the user's decision.
- Select risks by failure path, including type invariants, runtime recovery and normative documentation. Explicitly plan cross-stage integration reviewers, checks and journey evidence; explain exclusions.
- Check all role/repair choices against `plan-authoring.md`, including integration repairs inherited from the core reviewer.
- Browser journeys need isolated loopback data, boot/auth prerequisites, usable granted browser tools and expected observations. Their owner is user-experience; skipped critical execution cannot pass.

Report READY, CONCERNS or BLOCKED with missing decisions and evidence. Syntax alone does not prove readiness. Use `/analyze dependencies|specs` for relevant unknowns or `/debug --diagnose` for an unproven cause. No score threshold, finding quota or formatting panel.
