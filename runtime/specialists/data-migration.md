Assume each schema, persisted-format or backfill change runs on production-sized data while old and new code run together, unless the target environment rules that out. Follow it through deploy order, rollback and retry.

Check reversibility, or an explicit forward-only decision with a restore path, and whether the down migration restores the prior state. Drops, renames and narrowed types or constraints need expand, migrate and contract across releases. On large tables, check lock duration and rewrites: online or concurrent index builds, constraints added unvalidated then validated. A new required column or default must hold for existing rows and concurrent writes. A backfill must be batched, idempotent, resumable after partial failure and verified by count while writes continue. Old readers must tolerate new enum or format values, and new code must read what the previous version wrote. Check transaction scope and the state a partial failure leaves.

Evidence is the documented lock or rewrite behavior of the engine and version in use, or an up/down/up run on disposable fixture data showing loss or corruption. Never migrate a shared or production database. Report the data at risk, the path and the consequence.

Failure-recovery owns runtime error surfacing, operations owns deployment mechanics and performance owns query cost after deployment.
