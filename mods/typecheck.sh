#!/bin/sh
# Type-checks the hooks module and its mods against the declarations one Claude Code release wrote, in a temporary
# copy of the plugin, so nothing lands in the checkout. Those declarations are gitignored and only loading the plugin
# as a mod writes them, so a stage worktree reads the main checkout's.
#   sh mods/typecheck.sh [<version>] [<plugin-dir>]
# <version> defaults to `claude --version`; <plugin-dir> to this plugin. DOWNBEAT_MOD_TYPES names the declarations
# folder to use instead of looking for one.
# Exits with tsc's status (0, 1 or 2); 3 when no declarations from <version> exist; 4 when the version or tsc is
# missing or the copy fails.
set -eu
# Messages go through printf '%s\n': the echo of some sh builds expands backslashes in the paths they name.

plugin=$(cd "$(dirname "$0")/.." && pwd -P)
version=${1:-}
target=${2:-$plugin}

if [ -z "$version" ]; then
  version=$( (claude --version 2>/dev/null || true) | awk 'NR == 1 { print $1 }')
fi
if [ -z "$version" ]; then
  printf '%s\n' "typecheck: name the Claude Code version; \`claude --version\` printed none" >&2
  exit 4
fi

tsc="$plugin/scripts/node_modules/.bin/tsc"
if [ ! -x "$tsc" ]; then
  printf '%s\n' "typecheck: no TypeScript compiler at $tsc; run npm i in $plugin/scripts" >&2
  exit 4
fi

wanted_header="// Written by Claude Code $version."

main_plugin=$plugin
main_checkout=$(git -C "$plugin" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p') || main_checkout=''
prefix=$(git -C "$plugin" rev-parse --show-prefix 2>/dev/null) || prefix=''
if [ -n "$main_checkout" ]; then
  main_plugin="$main_checkout/${prefix%/}"
  if [ -d "$main_plugin" ]; then main_plugin=$(cd "$main_plugin" && pwd -P); fi
fi

usable=''
candidate_report=''

# Records why a candidate folder is unusable, or takes it when its declarations come from the wanted release.
consider() {
  folder=$1
  if [ -n "$usable" ]; then return 0; fi
  declarations="$folder/claude-code/index.d.ts"
  header=''
  if [ -f "$declarations" ]; then header=$(head -n 1 "$declarations"); fi
  if [ -n "$header" ] && [ -f "$folder/tsconfig.json" ] && [ "$header" = "$wanted_header" ]; then
    usable=$folder
    return 0
  fi
  if [ -z "$header" ]; then state=missing
  elif [ ! -f "$folder/tsconfig.json" ]; then state="$header (no tsconfig.json)"
  else state=$header
  fi
  candidate_report="$candidate_report
  $folder: $state"
}

if [ -n "${DOWNBEAT_MOD_TYPES:-}" ]; then
  consider "$DOWNBEAT_MOD_TYPES"
else
  consider "$plugin/.claude-plugin/types"
  if [ "$main_plugin" != "$plugin" ]; then consider "$main_plugin/.claude-plugin/types"; fi
fi

# Single-quotes a value so that pasting it into a shell passes it as one argument.
shell_quoted() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

if [ -z "$usable" ]; then
  {
    printf '%s\n' "typecheck: no declarations written by Claude Code $version:$candidate_report"
    printf '%s\n' "To write them, start \`claude --plugin-dir $(shell_quoted "$main_plugin")\` once with Claude Code $version, quit it, and run this again."
  } >&2
  exit 3
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/downbeat-typecheck.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 130' INT TERM

copy_plugin() {
  copy=$(sh "$target/mods/test-dir.sh" "$scratch") &&
    mkdir -p "$copy/.claude-plugin" &&
    cp -R "$usable" "$copy/.claude-plugin/types"
}
if ! copy_plugin; then
  printf '%s\n' "typecheck: could not copy $target and its declarations into $scratch" >&2
  exit 4
fi

tsc_status=0
(cd "$copy" && "$tsc" --noEmit -p .) || tsc_status=$?
if [ "$tsc_status" -ne 0 ]; then exit "$tsc_status"; fi
printf '%s\n' "typecheck: mods pass against Claude Code $version declarations ($usable)"
