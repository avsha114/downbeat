---
description: Advisory read-only review of a diff, a plan stage or a spec by a risk-selected reviewer panel.
argument-hint: "[code|full] [--base <ref>] [--plan <yaml> [--stage <id>|--integration]] [--gap-hunt] [--no-refute] | spec <plan.yaml|spec.md> | --resume <review-dir>"
---

Let `M` be `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts"`, where PLUGIN_ROOT is `${CLAUDE_PLUGIN_ROOT}`. If its dependencies are missing, run `(cd "<PLUGIN_ROOT>/scripts" && npm i)` once. Never read role guides, reviewer prompts or transcripts; findings stay on disk.

1. Run `M review-scope` with the given `--base`, `--plan`/`--stage`/`--integration`, or `--spec <path>` for `spec`. The default base is the `baseBranch` merge-base, covering committed, uncommitted and untracked work; `--base HEAD` covers uncommitted work only. Print `baseSha`, file count and `lineCount`. If still ambiguous (nothing changed, several candidate specs), read `runtime/decisions.md`, then ask once, batched. For spec, a failed `validation` is the result: report its error and stop.
2. Panel. With `--plan` the saved stage or integration panel runs verbatim, models included; send none. Otherwise run `M roles`: correctness always, plus a specialist only for a concrete failure path in the target, with a FOCUS `reason` naming it. Spec: correctness is the readiness reviewer, plus exactly the `spec.risks` roles (a Markdown spec: only security, data-migration or api-contract risks it describes). `full`: put every unselected risk in `skipped` with its reason. Every entry takes `model: opus`, an `effort` from low to xhigh chosen by difficulty (security xhigh, never max) and a `modelReason`; Sonnet only at low/medium for prose that is not a prompt, spec or other normative contract (`proseOnly` is necessary, not sufficient).
3. Run with Bash `run_in_background: true` and `timeout: 7200000`, then wait for its completion notice without polling. Long reviews benefit from `CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP=1` in Claude Code's own environment.

   ```
   M review-run <<'JSON'
   {"mode":"code","scope":<scope>,"panel":[{"role":"correctness","model":"opus","effort":"high","modelReason":"…"},{"role":"security","reason":"…","model":"opus","effort":"xhigh","modelReason":"…"}],"skipped":[{"role":"performance","reason":"…"}]}
   JSON
   ```

   `scope` is step 1's JSON unchanged. `full` or `--gap-hunt` adds `"gapHunt":true`; `--no-refute` adds `"refute":false`. `--resume <dir>` sends only `{"resume":"<dir>"}`; after a repair, correctness and open-finding owners re-review, else only unfinished work runs.
4. Print `verdict`, `counts`, `open` and the `report` path, and say it is advisory, not a stage-review receipt. Unless `--no-refute`, blocking findings not in `unrefuted` faced a refuter. `INCOMPLETE` lists why in `incomplete`; `--resume` re-runs those. Have the user inspect or restore any `checkoutChanged` files. To apply findings, check each against the code first, fix what holds, re-run every gate, then `--resume`. Apply `runtime/learn.md` to any `recurring` entries.
