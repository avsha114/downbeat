---
name: debug
description: Smart bug router. Classifies UI vs backend, picks CDM or DAP. Enforces Iron Law (no fix without proven root cause).
argument-hint: "[--diagnose] <bug description and target>"
allowed-tools: Read, Write, Edit, Bash, Skill, Agent, AskUserQuestion, mcp__chrome-devtools__*, mcp__plugin_chrome-devtools-mcp_chrome-devtools__*, mcp__playwright__*, mcp__plugin_playwright_playwright__*
---

# /debug

Smart router with methodology gate. Resolve `${CLAUDE_PLUGIN_ROOT}` as `<PLUGIN_ROOT>`; `runtime/` paths are under it. Read `runtime/decisions.md` before asking the user anything.

## Diagnosis-only mode

When `--diagnose` is supplied, dispatch `role-root-cause-investigator` Agent (`subagent_type: role-root-cause-investigator`) with the target checkout/run, symptom and evidence paths, and wait for its result (`run_in_background: false` where the Agent tool offers it); a task handle or launch notice is not one. Return its reproduction, tested hypotheses, supported cause or uncertainty, proposed repair scope and missing prerequisites. Then STOP: do not enter implementation, commit, learn-writing or reconciliation flows below. This mode never resets Downbeat budgets or closes another reviewer's findings.

If the target is a Downbeat run or stage worktree, use `--diagnose` and follow `runtime/recovery.md`: fixes go through the run's repair, amendment or a successor plan, never direct edits.

## Known gotchas

Before Step 1, read `<dir>/INDEX.md`, where `<dir>` is `docs.learningsDirPattern` from `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" config` (if it cannot run, read `orchestrate-plan.config.json` in `<PLUGIN_ROOT>`, `${CLAUDE_CONFIG_DIR:-~/.claude}`, then `<repo>/.claude`; later wins); skip silently when absent. Keep the five entries best matching the named files or domain words, recent first, as `## Known gotchas`: title and file link each.

## Step 1: Classify

| Keywords | Classification |
|---|---|
| page, click, render, 404 page, CSS, layout, browser, console, button, form, scroll, hover | UI |
| migration, API error, script, build, test fails, stack trace, server, daemon, queue, cron | BACKEND |

If both or neither match, ask: UI bug (browser, click, layout) or BACKEND bug (server, migration, script)?

## Step 2: Investigate in four phases

### Phase 1 — INVESTIGATE
- Read the symptom files / error message / page; prove provenance before mechanism — a recorded field names which implementation, config, code path and input produced the artifact.
- `git log -p --follow <file>` to trace recent changes; `git blame` the suspect lines.
- Exhaust the run's residue (checkpoints, DB rows, per-record reason fields) before reproducing; a reproduction must match the real call's launcher, cwd, env and cache state and agree with one real-run observable.
- UI: open the browser, navigate to the failing page, take a snapshot, list console messages. BACKEND: read logs, reproduce with the project's test command or `curl`.
- Names quoted from a prior run's report (suite shorthands, job ids, paths): read the record of the run that produced the report first (its run directory, log or transcript) — it holds the authoritative spellings and paths; filesystem grep for a shorthand is the fallback.
- Extraction/ETL pipeline bug: build the oracle from the source input (sensitive fields stripped) before reading artifacts — the pipeline's own outputs cannot be the oracle.

### Phase 2 — ANALYZE
- List evidence-supported competing hypotheses without a minimum count, each with the predicted observation if true and a one-line test that could falsify it. If evidence is insufficient, state what is missing; do not invent hypotheses to fill a quota.
- A recalled failure signature ("symptom X = cause Y, do Z") enters this list as ONE hypothesis, never as the diagnosis: before Phase 3 runs a state-changing remedy it prescribes, look up what the observable it keys on actually means (where progress is recorded) and let that decide.
- A mechanism named by the bug report is one hypothesis, never the frame: a damaged field the accused code has no statement to write refutes it before any test.
- Behaviour impossible per the code as read: suspect the bytes before the logic. Scan the suspect file for non-printable characters (NUL, BOM, zero-width, NBSP) before generating more hypotheses; a "binary file matches" warning from grep/rg on a text source is evidence, investigate it immediately.

### Phase 3 — TEST
- UI → a chrome-devtools browser (navigate, click, snapshot, console messages, evaluate script); without one, reproduce with Playwright. BACKEND → the `debugging-code` skill (DAP breakpoints, structured stepping). Neither tool available → stop with installation instructions.
- Run each hypothesis's test and record CONFIRMED, REFUTED or INCONCLUSIVE; stop at the first CONFIRMED.
- All refuted → return to evidence collection. After three investigation passes without a supported cause, report the unresolved hypotheses and missing evidence to the user; do not attempt a speculative fix.

### Phase 4 — IMPLEMENT
Only when a root cause is CONFIRMED:
- Write the minimal fix targeting the root cause (not symptom patches).
- Symptom patches in disguise: restating a rule the upstream component already broke (enforce it deterministically downstream) and re-raising a limit already raised once (type the exhaustion and route the retry to the layer owning the budget).
- Add a regression test that fails before the fix and passes after; run it and see RED → GREEN.
- Commit: atomic, one logical fix per commit.
- Apply `runtime/learn.md`.

Fixes follow `${CLAUDE_CONFIG_DIR:-~/.claude}/code-conventions.md`: the fix is code, a test or a doc — never a comment explaining the bug, and never a comment recording the investigation.

## Iron Law

**NO fix without root cause proven.** If you find yourself patching a symptom because the root cause is unclear, stop and report root-cause-unproven with the evidence.

A symptom patch (urgent production fire) needs the user's explicit consent, a follow-up ticket and a code comment linking that ticket. Never decide one yourself.
