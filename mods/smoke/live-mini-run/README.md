# Live mini-run: the deck's workers on a real run

The deck smoke (`../deck-smoke.py --group workers`) proves the worker observers against a stand-in API on an isolated
profile. This kit is the paid check on a real profile: a two-stage Downbeat run on Opus at low effort, with the deck open,
one worker restarted by hand, and a checker that reads what the session logged. It is the live evidence that on a
managed profile, where the built-in `cc-plugin-sec-default` is seated, the deck still attributes every worker to its
request, a restarted one included.

What is here:

- `plan.yaml`: a documentation-only plan. Stage 1 writes `notes/a.md`, stage 2 writes `notes/b.md`, each check greps its
  note and the integration gate greps both. Opus at low effort everywhere, correctness review only, no MCP server. Five
  workers in all: two implementers, two correctness reviewers and the integration gate's correctness reviewer, plus
  the attempt you restart. Stage 1's implementer first runs `perl -e 'sleep 90'` with Bash in its worktree, on purpose, so a
  restart lands while it is bound and unfinished; low-effort workers otherwise finish in about 12 seconds. The brief
  names that command because Claude Code's Bash tool refuses a bare `sleep 90` (`Blocked: standalone sleep 90`).
- `check-live.py`: reads the session's debug log and the run directory and prints PASS or FAIL per claim.

## Safety

- Run it only in a new scratch repository made for this run, never in a real project or in this plugin's checkout.
- The managed profile's `downbeat-dev` install is replaced by the run's branch head for the length of the run: step 2
  records the installed copy and backs up its content, and step 10 puts that content back and prints `restored` only
  when the install matches the backup file for file. An install that is a link is backed up and restored through the
  folder it points to, which every profile linking that folder shares, and the link is put back as it was. Nothing
  else in the profile changes; keep every Claude Code session of that profile, and of any profile sharing a linked
  install, closed while the install is swapped.
- Spend cap: $20. The Report tab (`4`) and `report.md` show the run's estimated list-price cost, which counts the
  workers' usage; the parent session's own turns come on top. If the estimate passes $20, stop (step 8) and report it.
- No merge: the run ends at `awaiting-merge` in the scratch repository. Do not run `/finalize-plan` for it.
- The debug log holds the session's debug output, so keep it with the run's evidence and delete it when done.

## Steps

1. Make the scratch repository, with an empty `notes/` directory and the plan committed:

   ```sh
   scratch=$(mktemp -d "${TMPDIR:-/tmp}/deck-mini-run.XXXXXX") && cd "$scratch"
   git init -q && mkdir -p notes docs/dev/mini/plans && touch notes/.gitkeep
   cp <plugin checkout>/mods/smoke/live-mini-run/plan.yaml docs/dev/mini/plans/deck-live-mini-run.yaml
   git add . && git commit -qm "Scratch repository for the deck's live mini-run"
   ```

   `<plugin checkout>` is this repository, checked out at the run's branch head.

2. Record the installed `downbeat-dev` and back it up, with no session of the profile running. The managed profile is a
   Team or Enterprise login (or one under managed settings); its `CLAUDE_CONFIG_DIR` is `profile` below, such as
   `~/.claude-team`, and a skills-folder install (plugin id `downbeat-dev@skills-dir`) lives in its `skills` folder:

   ```sh
   profile=~/.claude-team && install="$profile/skills/downbeat-dev"
   install_link=$(readlink "$install" || true) && installed=$(cd "$install" && pwd -P)
   { grep '"version"' "$installed/.claude-plugin/plugin.json"; printf 'link: %s\nfolder: %s\n' "${install_link:-none}" "$installed"; } > "$scratch.downbeat-dev.before"
   cp -Rp "$installed" "$scratch.downbeat-dev.backup"
   ```

   `$install_link` is what the install links to (empty when it is a folder) and `$installed` the folder that holds its
   files, the link's target for a link. `$scratch.downbeat-dev.before` records the version, the link and the folder for
   the report; `$scratch.downbeat-dev.backup` is a copy of the folder's content, never of the link, and step 10 restores
   from it and checks against it. Keep this shell open until step 10, which uses these variables.

3. Install `downbeat-dev` from the run's branch head your usual way into that profile, with its `scripts/node_modules`
   in place, and leave its `deck` option on.

4. Check the plan from the scratch repository with the installed copy:

   ```sh
   (cd "$install/scripts" && ./node_modules/.bin/tsx downbeat.ts validate "$scratch/docs/dev/mini/plans/deck-live-mini-run.yaml")
   ```

   It prints `{"valid":true,"name":"deck-live-mini-run","stages":2}`.

5. Start Claude Code on the managed profile from the scratch repository, in the fullscreen renderer, writing a debug
   log of its own beside the scratch repository:

   ```sh
   cd "$scratch"
   CLAUDE_CONFIG_DIR="$profile" claude --settings '{"tui":"fullscreen"}' --debug-file "$scratch.debug.log"
   ```

   The terminal needs at least 110 columns for the deck to dock beside the transcript, and 160 for the Workers tab to
   show what each running worker did last (`↳ <preview>`, from 71 body columns). `--debug-file` appends to an
   existing file, so each run gets a new path; `$scratch` is new for every run. Once the session starts, the debug log
   holds `cc-plugin-sec-default: admitted`, which shows the profile seats that built-in plugin; without it the run
   proves nothing about managed profiles.

   Keep the parent on the `opus` alias, as `/orchestrate` asks.

6. Type `/downbeat-dev:orchestrate --auto docs/dev/mini/plans/deck-live-mini-run.yaml`. Typed at the prompt in a
   fullscreen session at least 110 columns wide, it opens the deck docked beside the transcript; `/downbeat-deck` opens
   it with the keyboard, Esc gives the keys back to the prompt and ctrl+x Tab gives them to the deck again.

7. Restart stage 1's implementer during its 90-second wait (its Bash call `perl -e 'sleep 90'`): open `/workflows`, pick the running Downbeat workflow, open
   its Implement phase and press `r` on the running agent (a finished agent has no restart key, so do it before the
   wait ends). The restart is a new agent under the label `1: implementer (retry 1)` that binds the same request again
   and waits again. On the deck's Workers tab (`2`) that request's row then shows `retry 1`; `o` on the Run tab (`1`)
   opens the stage that needs you in the detail pane, where `5` lists the stage's workers and `b` goes back. A bind of
   a request whose first attempt already completed returns that attempt's saved controller continuation, which the
   worker hands back unchanged, so a restart that lands after completion still ends the stage's Workflow with its real
   status.

8. Watch the Report tab (`4`). If the estimate passes $20, stop: Esc interrupts the parent, `/workflows` stops the
   running workflow, and report the estimate and the run directory.

9. When the run reaches `awaiting-merge` (or you stopped it), quit Claude Code and run the checker from the plugin
   checkout:

   ```sh
   python3 -I mods/smoke/live-mini-run/check-live.py "$scratch.debug.log" "$scratch/.downbeat/runs/<run-id>"
   ```

   `<run-id>` is `deck-live-mini-run-<12 hex digits>`, the only directory under `$scratch/.downbeat/runs/`.

10. Put the backed-up install back, with no session of the profile running, and check it against the backup:

    ```sh
    if [ -e "$install" ] || [ -L "$install" ]; then mv "$install" "$scratch.downbeat-dev.tested"; fi
    if [ -n "$install_link" ]; then
      if [ -e "$installed" ]; then mv "$installed" "$scratch.downbeat-dev.tested-target"; fi
      cp -Rp "$scratch.downbeat-dev.backup" "$installed" && ln -s "$install_link" "$install"
    else
      cp -Rp "$scratch.downbeat-dev.backup" "$install"
    fi
    diff -rq --no-dereference "$scratch.downbeat-dev.backup/" "$install/" && [ "$(readlink "$install" || true)" = "$install_link" ] && echo restored
    ```

    The tested install moves aside to `$scratch.downbeat-dev.tested` (and, for a link, the folder it pointed to to
    `$scratch.downbeat-dev.tested-target`), the backup's content is copied back into place and, for a link, the link is
    made again. It prints `restored` only when every file and link under the install matches the backup and the install
    is again the link, or the folder, it was; otherwise `diff` names what differs and nothing prints `restored`. The
    version is no proof, since the branch head and a release can both read the same version. Delete
    `$scratch.downbeat-dev.tested`, `$scratch.downbeat-dev.tested-target` and `$scratch.downbeat-dev.backup` once the
    evidence is reported.

## What the checker claims

Each claim prints PASS or FAIL with its evidence, and the checker exits 0 only when all five hold:

- every request whose `.started` holds a start time has at least one attribution line,
  `downbeat worker <agent> bound <request> attempt <n> via bind|spawn`, in the debug log;
- the run holds at least one SubagentStop record (`<request>.json.worker-stopped`), and the agent of each is among
  that request's attributed agents; a run with none fails, since nothing then ties an agent to its request;
- at least one of the run's requests was retried: two or more agents are attributed to it and at least two of them have
  a `via bind` line (the restart of step 7);
- at least four of the run's requests were attributed;
- `report.md`'s estimated list-price cost covers every dispatch (`for N of N dispatches`), names no unpriced model and
  is at most $20.

Two installs that both observe (a `downbeat` beside `downbeat-dev`) log each attribution once each; the checker counts an
agent once per request. Lines for requests that are not request files of `<run-dir>`, such as another run's, count
toward no claim. `python3 -I mods/smoke/live-mini-run/check-live.py --self-test` checks the checker itself: a passing
case, a case failing every claim, and one case per way a run can look right without being so (no SubagentStop record, a
retry whose second agent never bound, a report pricing 4 of 5 dispatches, a report naming an unpriced model), each of
which must fail its claim alone.

Report the checker's output, the run directory and the debug log's path. Each attribution line names the join that
placed the worker: `via spawn` (its `agent.spawn` prompt) or `via bind` (its bind call, logged only when the bind
returned without an error, whether it returned a handle or a saved continuation); a restart from `/workflows` raises no
`agent.spawn`, so its attempt shows `via bind` only, and a refused bind logs nothing.
