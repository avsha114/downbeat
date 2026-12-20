---
name: qa
description: Browser quality audit of a running app, or verification of a v2 plan's journeys, with blocker/major/minor findings. Optional --fix through /debug.
argument-hint: "[--url=URL] [--journeys=PLAN.yaml] [--fix] [--baseline=DIR]"
allowed-tools: Read, Write, Bash, Skill, Agent, AskUserQuestion, mcp__chrome-devtools__*, mcp__plugin_chrome-devtools-mcp_chrome-devtools__*, mcp__playwright__*, mcp__plugin_playwright_playwright__*
---

# /qa

Resolve `${CLAUDE_PLUGIN_ROOT}`; `runtime/` paths are under it. Read `qa.reportDir`, `qa.screenshotDir`, `qa.regressionDir` and `qa.flowsConfig` from `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" config` (if it cannot run, read `orchestrate-plan.config.json` in `<PLUGIN_ROOT>`, `${CLAUDE_CONFIG_DIR:-~/.claude}`, then `<repo>/.claude`; later wins). Read `runtime/decisions.md` before asking the user anything.

- `--url=URL`: target base URL, default `http://localhost:3000`.
- `--journeys=PLAN.yaml`: pass the version-2 plan's integration journeys, or its sole stage's journeys, as `JOURNEYS`, with the plan's isolated-target setup. Require a nonempty list; never substitute a crawl.
- `--baseline=DIR`: baseline screenshots, default `qa/baselines/`.
- `--fix`: repair blocker and major findings (step 4).

1. `curl -fsS <url>`. If the app is down, ask whether to start its documented dev server or abort. A real browser profile or any nonlocal mutation needs the user's explicit approval of the target and actions; relay it in the dispatch.
2. Dispatch `role-qa-driver` (`subagent_type: role-qa-driver`) with BASE_URL, SITEMAP_SOURCE (`qa.flowsConfig` when present), REPORT_DIR, SCREENSHOT_DIR, BASELINE_DIR, and with `--journeys` also JOURNEYS and JOURNEY_RULES=`<PLUGIN_ROOT>/runtime/specialists/user-experience.md`. It returns review JSON with journeys and the report path; wait for it (`run_in_background: false` where the Agent tool offers it), since a task handle or launch notice is not that result.
3. The audit passes only when `complete` is true, no blocker remains and every requested journey passed. Per-category counts are descriptive; there is no score.
4. `--fix`: for each blocker, then each major, invoke `/debug` through the Skill tool with the finding's description, evidence and `fixedWhen`, constrained to add its regression test as a Playwright spec under `qa.regressionDir` when the defect is browser-visible. /debug owns root cause, fix, test and commit. Then dispatch the driver once more with the prior findings as PRIOR_FINDINGS for a full re-audit, and append `## Fixes applied` (finding, commit, regression test) to the report. Report what is still open; do not loop.
5. After verified fixes, apply `runtime/learn.md`.
6. Print blocker/major/minor counts, journey outcomes, proposed baselines for the user to promote and the report path.

Notes:
- A login-gated app needs a `login` step at the start of every flow in `qa.flowsConfig`.
- A DOM-level pass (jsdom, unit tests) asserts structure, not computed style or layout, so it cannot sign off a change touching markup or CSS: audit in the browser and inspect the screenshot before delivery. When the app is expensive to boot, point `--url` at a throwaway static harness serving only the changed files.
- Before/after and A/B comparisons: compare two commits in ONE working copy — a second checkout reproduces tracked files only; if unavoidable, replicate untracked inputs (data dirs, binaries, build outputs) first. Verify exposure from per-unit telemetry (call counts per variant) before reading outcomes, and attribute total, passed, failed AND skipped each to a named cause — a changed skip count signals a missing environment input.
