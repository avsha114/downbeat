---
name: learn
description: Per-project repo memory. Save an observation (/learn "<observation>"), prune entries, or save a suggestion another command offered.
argument-hint: "\"<observation>\" [--tag=gotcha|decision|pattern|anti-pattern] | --prune"
allowed-tools: Read, Write, Edit, Bash(git:*), Bash(rtk git:*), Bash(npx tsx:*), Bash(rtk npx tsx:*), AskUserQuestion
---

Resolve `${CLAUDE_PLUGIN_ROOT}`. `<dir>` is `docs.learningsDirPattern` from `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" config` (if it cannot run, read `orchestrate-plan.config.json` in `<PLUGIN_ROOT>`, `${CLAUDE_CONFIG_DIR:-~/.claude}`, then `<repo>/.claude`; later wins).

## Save "<observation>"

1. Category, unless `--tag` sets it: `gotcha` (fails when, broke because), `decision` (chose X over Y because), `pattern` (the way to do X here), `anti-pattern` (never, avoid).
2. Title: the first 8-10 words, lowercased and kebab-cased. Tags: affected paths and domain words from the conversation.
3. A gotcha keeps the verbatim symptom separate from the cause and states a cause only once the result that would falsify it was produced (for a failing test over shared state: reset the state and run the suspect alone; an assertion message is a hypothesis); else `cause unknown`. Readers treat entries as facts nobody re-checks.
4. Append to `<dir>/YYYY-MM-DD.md` (new file: `# Learnings — YYYY-MM-DD`):
   ```markdown
   ## <title>

   **Category:** <category> · **Tags:** <tags> · **Date:** <ISO date>
   **Context:** <command and target where it came up>

   <observation>

   **Affected:** <paths>
   **Related:** <INDEX entries sharing a tag, if any>
   ```
5. In `<dir>/INDEX.md` (create with `# Learnings index`, `## By tag`, `## By date`), add `- <date> / <title> — <file>.md#<title>` under `### <tag>` for each tag and under `### <date>`.
6. `git add` the day file, INDEX.md and, when a suggestion updated it, `.caps.json`; commit `learn: <title>`.

## --prune

List INDEX entries with title, first line and date. Ask keep | remove | edit in batches of four, apply the answers, rebuild INDEX.md and commit `learn: prune <N> entries`.

Other commands draft suggestions with `runtime/learn.md` and invoke this save on y/edit.
