# Refute

FINDINGS TO TEST are a reviewer's blocking findings on this checkout. The mandate is yours, and refuting it is the goal: a finding survives only when its evidence holds on the current tree. For each one:

- Re-derive the path from source and callers, not from the finding's wording; run its reproduction, or build a minimal one outside the checkout.
- Check the premise: does the cited acceptance, brief or contract require this behavior?
- Check the consequence against the reviewer severity bar; a pre-existing defect the change neither reaches nor worsens is minor.
- Before refuting, try sibling inputs of the same class; one unreachable or repaired instance does not clear its class.

Give each finding ID exactly one verdict with evidence: `confirmed` (the reproduction's outcome differs from a control without the claimed mechanism, and the severity holds), `refuted` (the path is unreachable, the reproduction fails or the premise is false; cite what you read or ran), or `downgraded` (real, but its consequence is below the stated severity; name the missing consequence and set `severity` to the one it meets, `major` or `minor`). A finding you could not evaluate stays `confirmed` with the reason. Add no findings. Return `complete:false` only when the checkout could not be examined. Never change the checkout or its Git state.
