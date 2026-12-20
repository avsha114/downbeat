---
name: subagent-driven-development
description: Execute a Downbeat plan with isolated Workflow workers, durable results and bounded review.
---

Use `commands/orchestrate.md` from the Downbeat plugin root. Let the deterministic controller read the plan, create worktrees, select the planned panel, run checks and enforce the repair budget. The parent invokes generated Workflow scripts by path and receives compact acknowledgments. Worker tool lists and inline MCP configurations belong to their scoped agent definitions. Workers cannot load skills: `runtime/implementer.md` and `runtime/reviewer.md` are their contract, and any other required method belongs in the plan.

Do not build another execution loop inside this skill. One implementer, one core correctness/tests reviewer, and specialists selected for concrete stage risks are the review model. The repair budget is the limit; unresolved major defects block with evidence. Preserve rare comments and the repository's coding conventions.

A decision that a later gate (a paid check, an owner review) may revert is revertable by construction. Inside a Downbeat plan, give it its own stage; that stage's commit is the revert unit. In an ad-hoc shared or dirty tree, implement it last and snapshot the files it touches just before. If another writer edits one of them after the snapshot, mirror that edit into the snapshot. Then build the patch as diff(snapshot, live), with created files diffed from `/dev/null`, and prove it reverses exactly. `FILES` are the existing files it touches and `NEW` the files it creates, relative to the tree's root, where the block runs. `SNAP`, `COPY` and `PATCH` are absolute paths outside any repository:

```bash
mkdir -p "$SNAP" && rsync -aR "${FILES[@]}" "$SNAP"/     # just before implementing the decision
{ for f in "${FILES[@]}"; do diff -u --label "a/$f" --label "b/$f" "$SNAP/$f" "$f"; done
  for f in "${NEW[@]}"; do diff -u --label /dev/null --label "b/$f" /dev/null "$f"; done; } > "$PATCH"
git apply -R --check "$PATCH" && echo "reverse applies on the live tree"
mkdir -p "$COPY" && rsync -aR "${FILES[@]}" "${NEW[@]}" "$COPY"/
(cd "$COPY" && git apply -R) < "$PATCH" && diff -r "$SNAP" "$COPY" && echo "reversed copy = snapshot, byte for byte"
```

Hand over the patch path with both proof lines.

To commit only your own hunks in such a tree, stage by hunk, never by file. `git apply --cached "$PATCH"` fails wherever the patch's context carries the other writer's edits, because the index holds HEAD. Instead, snapshot each file as above, with `--ignore-existing`, into `BASE`, a fresh directory beside `SNAP`, before you first edit it, and mirror other writers' later edits into it as into `SNAP`: the revert snapshot covers only the decision, and an unmirrored edit is staged as yours. With nothing else staged and `FILES` and `NEW` listing all your files (reset them to the decision's before re-running the revert proof), merge your edits since `BASE` onto HEAD and stage that. A file where your hunk touches another writer's is reported; resolve its `.own` file by hand, then run the `update-index` line for it:

```bash
for f in "${FILES[@]}"; do
  git cat-file --filters "HEAD:$f" > "$BASE/$f.head"
  git merge-file -p "$BASE/$f.head" "$BASE/$f" "$f" > "$BASE/$f.own" || { echo "$f: resolve $BASE/$f.own by hand"; continue; }
  git update-index --cacheinfo "$(git ls-files -s -- "$f" | cut -d' ' -f1),$(git hash-object -w --path="$f" "$BASE/$f.own"),$f"
done
git add -- "${NEW[@]}"; git diff --cached                     # read back before committing
```

In a tree whose files already carry formatter drift, format only the lines you changed: whole-file formatting buries the change and breaks the revert patch. Snapshot each file into `BASE` before editing, as above, run the project's formatter to stdout into `"$BASE/$FILE.fmt"`, then keep the formatter's output only where it overlaps your own lines. Format created files whole. Format before the revert snapshot too, or its patch carries your earlier lines. Afterwards, `diff "$BASE/$FILE" "$FILE"` must show only your lines:

```bash
python3 - "$BASE/$FILE" "$FILE" "$BASE/$FILE.fmt" <<'PY'
import difflib, sys
before, cur, fmt = (open(p, newline='').read().splitlines(True) for p in sys.argv[1:])
own = {j for tag, _, _, j1, j2 in difflib.SequenceMatcher(None, before, cur).get_opcodes() if tag != 'equal' for j in range(j1, j2)}
out = []
for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, cur, fmt).get_opcodes():
    if tag == 'replace' and i2 - i1 == j2 - j1: out += [fmt[j1 + k] if i1 + k in own else cur[i1 + k] for k in range(i2 - i1)]
    else: out += fmt[j1:j2] if tag != 'equal' and own & set(range(i1, i2)) else cur[i1:i2]
open(sys.argv[2], 'w').writelines(out)
PY
```
