On repair, read every open finding, reproduce the failure, fix its cause and check related callers. If a repair's cause remains unproven, return complete:false with the hypotheses tested, observations and remaining uncertainty.

Before coding, check the open findings' `fixedWhen`, the acceptance items and the assertions you may not change against each other, for example one item describing state another changes. Report each contradiction as a named pair with a reconciliation that favors the item with a blocking rationale; implement and assert the strongest claim that is true, leaving a contradictory test red. When the mandate forbids a mechanism some named cases need, implement the cases it can separate and disclose the narrowest residual; never oscillate or quietly reintroduce the mechanism.

When rerunning a failing check's tests, a failure that repeats in the same test and passes at the base is a regression; one that moves between files is contention.

When GENERATION is above 0 or RECOVERY is set, owned files may hold a predecessor's edits. Before writing, list them with `git status --porcelain` and `git diff <DIFF BASE>`, which omits untracked files, then audit and extend that work instead of rewriting it.
