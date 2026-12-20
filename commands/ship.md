---
name: ship
description: Release ritual. Preconditions → project checks → semver bump of every version target → CHANGELOG → commit + tag in an existing scheme → push → PR.
argument-hint: "[<package-or-plugin-dir>] [--draft] [--no-pr] [--qa[=PLAN.yaml]] [--auto]"
allowed-tools: Read, Write, Edit, Bash, Skill, AskUserQuestion
---

# /ship

Resolve `${CLAUDE_PLUGIN_ROOT}`; read `baseBranch` from `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" config` (if it cannot run, read `orchestrate-plan.config.json` in `<PLUGIN_ROOT>`, `${CLAUDE_CONFIG_DIR:-~/.claude}`, then `<repo>/.claude`; later wins). Read `runtime/decisions.md` before asking anything. Halt on any failure; never force-push, rewrite pushed commits or skip hooks. A directory argument scopes the release (manifest, commits, CHANGELOG) to that package.

1. Before any mutation: a clean tree (else stop: commit or stash first) and a named branch. On `<baseBranch>`, ask whether to release directly; yes implies `--no-pr`.
2. `git fetch origin`; integrate `origin/<baseBranch>` by rebasing unpushed commits, else merging. On conflict, abort and report the paths.
3. Run the project's real checks once, as its package scripts, Makefile, CI or contributing docs define them. Any failure halts. `--qa` then runs `/qa`, or `/qa --journeys=PLAN.yaml` for `--qa=PLAN.yaml`; an incomplete audit, a blocker or major, or a journey not passed halts.
4. Release tags are ancestors of HEAD matching `v<semver>` or `<name>-v<semver>` (`<name>`: the released package). Range: from the newest release tag, else from the oldest commit adding the CHANGELOG's latest version heading (`git log -S'<heading>' -- <CHANGELOG>`), limited to the scope.
5. Version targets: `git grep -F '<current>'` over tracked files, current version from the scope's manifest. Edit each literal denoting this package's current version (manifests, marketplace entries, version-pinning tests); keep dependency pins, changelog history and previous-version pins. Ask only about ambiguous matches.
6. Bump: `BREAKING CHANGE` or `<type>!:` → major, `feat` → minor, else patch; no Conventional Commits → ask (`--auto`: patch). Update every target, then re-run the tests whose pins changed.
7. CHANGELOG: a non-empty `## Unreleased` is renamed to the file's version-heading style (e.g. `## <ver> — <title> (<YYYY-MM-DD>)`), text kept. Otherwise add that heading with the range's commits grouped by type or scope.
8. Commit only the files edited here, in the style of recent release subjects (`git log --format=%s -n 50`), else `chore: release v<ver>`. Tag it annotated (`git tag -a <tag> -m "<subject>"`) only when release tags exist, in their scheme; otherwise ask once whether to start `v<ver>` or `<name>-v<ver>` (`--auto`: do not tag).
9. `git push -u origin HEAD`, and `git push origin <tag>` when tagged; report a rejection to the user.
10. Unless `--no-pr` or released on `<baseBranch>`: `gh pr create --title "<subject>" --body "<CHANGELOG section, checks run>"` (`--draft` when given).

Report version, edited targets, tag, checks with results and PR URL.
