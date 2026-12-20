---
description: Review a finished Downbeat run and, with the user's authorization, merge it into its parent branch and release its worktrees.
argument-hint: <run-dir> | <run-id>
allowed-tools: Read, Bash(npx tsx:*), Bash(rtk npx tsx:*), Bash(git:*), Bash(rtk git:*), Bash(node:*), AskUserQuestion
---

`<PLUGIN_ROOT>` is `${CLAUDE_PLUGIN_ROOT}`, or the explicit checkout plugin directory.

A `<run-id>` names `.downbeat/runs/<run-id>` in the main checkout (the first `git worktree list` entry).

1. Run `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" status "<run-dir>"`. `ready`, `running` or `blocked`: stop and name `/orchestrate --resume <run-dir>`, which owns recovery, or, for a run a successor plan superseded, `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" abandon "<run-dir>"` with the reason on stdin followed by `/cleanup`. `abandoned`: stop, report the status JSON's `abandonReason` and name `/cleanup`, which releases its worktrees and branches. An invalid journal: report the helper's error and stop; never edit run.json here. `merged`: go to step 4.
2. `awaiting-merge`: read `<run-dir>/report.md`, plus `questions.md` and `decisions.md` when present. Summarize the stages, non-blocking notes (security first), served-model, served-effort and served-tool warnings, implementer suggestions, recovery history and `git diff --stat <base> <reviewed>` from the report's Base and Reviewed revisions.
3. Merging into the parent branch is the user's decision. Read `runtime/decisions.md`. When the step-1 `siblingRuns` (other runs awaiting merge into the same parent) is non-empty, list each with its overlap count and `overlappingFiles` (its `reason` when `null`), and suggest merging the smaller or more foundational run first, since shared files can conflict. Then ask once unless this invocation already authorized the merge. Run `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" merge "<run-dir>"`. Report a refusal (dirty tree, moved parent, changed plan branch) verbatim and never work around it.
4. Report `released` from the step-3 merge JSON, or the step-1 status JSON for an already-merged run: the `removed` count and each `retained` target with Git's reason. When `retained` is non-empty, show the `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" sweep` preview; pass `--apply` only when the user asks.
