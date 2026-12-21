<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-terminal.png">
    <img src="assets/banner.png" alt="Downbeat" width="640">
  </picture>
</p>

<p align="center">
  <a href="https://code.claude.com/docs/en/plugins/overview"><img alt="Claude Code plugin" src="https://img.shields.io/badge/Claude_Code-plugin-a9ebc6?style=flat-square&labelColor=10231c&logo=claude&logoColor=white"></a>
  <a href=".claude-plugin/plugin.json"><img alt="Version" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Favsha114%2Fdownbeat%2Fmain%2F.claude-plugin%2Fplugin.json&query=%24.version&label=version&style=flat-square&color=a9ebc6&labelColor=10231c"></a>
  <img alt="Requires Claude Code 2.1.275+" src="https://img.shields.io/badge/requires-Claude_Code_2.1.275%2B-a9ebc6?style=flat-square&labelColor=10231c">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-a9ebc6?style=flat-square&labelColor=10231c&logo=typescript&logoColor=white">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/avsha114/downbeat?style=flat-square&color=a9ebc6&labelColor=10231c"></a>
  <a href="https://github.com/avsha114/downbeat/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/avsha114/downbeat?style=flat-square&color=a9ebc6&labelColor=10231c"></a>
  <a href="https://github.com/avsha114/downbeat/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/avsha114/downbeat?style=flat-square&color=a9ebc6&labelColor=10231c"></a>
</p>

<p align="center">
  <strong>Plan it. Run it in isolation. Review what matters.</strong><br>
  Plan-first orchestration for Claude Code: from feature idea to a reviewed, merge-ready branch.
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#installation">Installation</a> •
  <a href="#quick-start">Quick start</a> •
  <a href="#commands">Commands</a> •
  <a href="#how-it-works">How it works</a> •
  <a href="#configuration">Configuration</a> •
  <a href="docs/reference.md">Reference</a>
</p>

---

## Features

- **Readable plans.** Every stage names its files, acceptance criteria, checks, worker model and effort. No hidden plans.
- **Isolated workers.** Each stage runs in its own git worktree with its own worker. A path guard blocks writes outside it, and workers get MCP servers only when the plan grants them.
- **Review aimed at real risks.** A core correctness reviewer always runs. Specialists (security, architecture, UX, …) join only when the plan names that risk.
- **Bounded repairs.** Failed checks or review findings get a fixed number of repair rounds. When the approach is wrong, the run stops instead of looping.
- **Durable runs.** Every run keeps a journal on disk. Resume after a crash, compaction or a closed terminal with `--resume`.
- **You decide when to merge.** A run ends at `awaiting-merge` with a report. Nothing lands on your branch without your OK.
- **Live progress.** The Deck pane shows stages, workers, findings and logs while the run works.

## Installation

Inside Claude Code:

```
/plugin install downbeat --marketplace avsha114/downbeat
/setup
```

Or from a shell:

```sh
claude plugin install downbeat --marketplace avsha114/downbeat
```

`/setup` installs the plugin's dependencies and its worker definitions in your Claude profile. Run it again after every update.

**Requirements:** Claude Code 2.1.275 or later, Git, Bash, Node.js and npm.

<details>
<summary>Uninstall</summary>

Run `/setup --remove` in every profile where you ran `/setup`, then:

```
/plugin uninstall downbeat
```

</details>

## Quick start

```sh
# 1. Write a plan: Downbeat reads the code and drafts a YAML plan
/plan-dev add rate limiting to the public API

# 2. Run it: one worktree and worker per stage, checks and review included
/orchestrate docs/dev/rate-limiting/plans/2026-12-21-plan-1-rate-limiting.yaml

# 3. Read the report and merge
/finalize-plan <run-id>
```

For a large feature, start with `/plan-epic <feature>`. It splits the work into several plans with dependencies, and `/finalize-epic` closes the epic when every plan has merged.

If a run stops (blocked stage, crash, closed terminal), continue it with:

```
/orchestrate --resume .downbeat/runs/<run-id>
```

> [!TIP]
> Commands may show up namespaced as `/downbeat:<command>` if another plugin uses the same name.

## Commands

### Plan

| Command | What it does |
|---|---|
| `/plan-epic <feature>` | Split a large feature into an epic of scoped plans with dependencies and acceptance criteria. |
| `/plan-dev <subject>` | Read the code and write an executable YAML plan. |
| `/analyze <mode> <target>` | Read-only checks before a run: `readiness`, `dependencies`, `specs` or `harness`. |

### Run and close

| Command | What it does |
|---|---|
| `/orchestrate <plan.yaml>` | Run a plan. `--resume <run-dir>` continues a run, `--engine=serial` runs workers one at a time. |
| `/finalize-plan <run-id>` | Review a finished run's report and merge it with your approval. |
| `/finalize-epic <feature>` | Close an epic once all its plans have merged and the integration branch passes a smoke test. |
| `/cleanup` | Preview leftover worktrees and branches. `--apply` removes them. |

### Review and quality

| Command | What it does |
|---|---|
| `/review [code\|spec\|full] [target]` | Review a diff, a plan stage or a spec outside a run, with the same reviewers. |
| `/qa [--url=URL]` | Audit a running web app in a real browser. Findings ranked blocker, major, minor. `--fix` fixes them. |
| `/debug <bug>` | Find the root cause before any fix. `--diagnose` stops after diagnosis. |

### Utilities

| Command | What it does |
|---|---|
| `/research <topic>` | Web research that ends in a decision memo with citations. |
| `/learn "<note>"` | Save a project note (gotcha, decision, pattern) for later sessions. |
| `/ship` | Release: checks, version bump, changelog, tag, push and PR. |
| `/setup` | Install or update worker definitions. `--remove` before uninstalling. |

## How it works

```
/plan-epic ──▶ /plan-dev ──▶ /orchestrate ──▶ /finalize-plan
 (optional)    YAML plan     isolated run      you merge
```

1. **Plan.** `/plan-dev` investigates your code and writes a plan to `docs/dev/<feature>/plans/`. Each stage lists its files, brief, acceptance criteria, check commands and reviewers.
2. **Prepare.** `/orchestrate` validates the plan, needs a clean checkout, and creates a run under `.downbeat/runs/<run-id>/`. Git ignores it locally.
3. **Execute.** Each stage starts once its dependencies have merged, in its own worktree:
   **implement → run checks → review → repair (bounded)**.
   Independent stages run in parallel.
4. **Integrate.** An integration review checks the stages together.
5. **Report.** `report.md` lists results, findings, the models that served each worker and estimated cost. The run waits for `/finalize-plan`.

A plan looks like this:

```yaml
downbeat: 2
name: rate-limiting
objective: Limit public API requests per client.
constraints: [Keep the public API unchanged.]
coreReviewer: { model: opus, effort: xhigh, mcp: [] }
integration:
  brief: Check the limiter and its middleware together.
  risks: []
  reviewers: []
stages:
  - id: '1'
    title: Add token-bucket limiter
    dependsOn: []
    files: [src/limiter.ts, src/limiter.test.ts]
    brief: |
      Implement a token bucket keyed by client id.
    acceptance: [Requests over the limit get 429 with Retry-After.]
    risks: [security]
    implementer: { model: opus, effort: xhigh, mcp: [] }
    reviewers:
      - role: security
        reason: Client ids come from request headers and can be spoofed.
        model: opus
        effort: xhigh
        mcp: []
    checks:
      - { name: Unit tests, command: npm test -- limiter, timeoutSec: 120 }
```

See [plan authoring](runtime/plan-authoring.md) for the full format.

## The Deck

In a fullscreen session at least 110 columns wide, `/orchestrate` opens the **Downbeat Deck** beside the transcript. Its tabs show the run, the workers, findings, the report, check logs and open questions. A status row above the prompt tracks the active run, and toasts tell you when a stage blocks or a run is ready to merge.

| Key | Action |
|---|---|
| `s` | Resume the focused run |
| `g` | Finalize a run awaiting merge |
| `a` | Answer a run's question |
| `y` | Copy the run directory path |

## Configuration

**Plugin options** (set with `/config`):

| Option | Default | What it controls |
|---|---|---|
| `deck` | `on` | The Deck pane, status row, prompt hint and toasts |
| `folds` | `on` | Folds Downbeat's bookkeeping rows in the transcript to one dim line each |

**Settings files.** Base branch, the MCP servers workers may use, QA paths and more. Later files override earlier ones:

1. Plugin default: [`orchestrate-plan.config.json`](orchestrate-plan.config.json)
2. User: `~/.claude/orchestrate-plan.config.json`
3. Project: `.claude/orchestrate-plan.config.json`

The schema is in [`orchestrate-plan.config.schema.json`](orchestrate-plan.config.schema.json).

**Personal conventions.** Put coding conventions in `~/.claude/code-conventions.md` and every worker gets them. Keep the file short: workers load all of it.

## Documentation

| Document | Covers |
|---|---|
| [Reference](docs/reference.md) | Isolation, MCP grants, review, recovery, the Deck and internals in full detail |
| [Plan authoring](runtime/plan-authoring.md) | Plan format, models and effort rules |
| [Stage contracts](runtime/stage-contracts.md) | What a stage must specify |
| [Recovery](runtime/recovery.md) | Blocked, interrupted and moved runs |

## Development

```sh
cd scripts && npm ci && cd ..
npm --prefix scripts test                                          # unit tests
scripts/node_modules/.bin/tsc --noEmit -p scripts/tsconfig.json    # type-check scripts
sh mods/typecheck.sh                                               # type-check mods
```

To run Downbeat from a checkout, start Claude Code with `claude --plugin-dir .`. See [Development](docs/reference.md#development) in the reference for the mod test kit and smoke runs.

## License

[MIT](LICENSE) © avsha114
