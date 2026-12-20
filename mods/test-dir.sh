#!/bin/sh
# Prints a copy of this plugin without its vitest suites, for `claude plugin test`, which runs every *.test.ts and
# *.test.tsx under the folder it is given: scripts/ holds vitest files a hooks module environment cannot load.
#   d=$(sh mods/test-dir.sh) && claude plugin test "$d"
# (from the repo root: an empty path makes `claude plugin test` test the current folder)
# To run one test file, delete the copy's other test files; no test file imports another:
#   d=$(sh mods/test-dir.sh) && find "$d/mods/tests" -name '*.test.ts*' ! -name <file> -delete && claude plugin test "$d"
set -eu
plugin=$(cd "$(dirname "$0")/.." && pwd -P)
dest="${1:-$(mktemp -d "${TMPDIR:-/tmp}/downbeat-mods.XXXXXX")}/downbeat"
mkdir -p "$dest"
rsync -a --delete --exclude node_modules --exclude /.claude-plugin/types/ --include /mods/ --include '/mods/**' \
  --exclude /scripts/test/ --exclude /scripts/fixtures/ --exclude '*.test.ts' "$plugin/" "$dest/"
printf '%s\n' "$dest"
