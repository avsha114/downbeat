#!/bin/sh
# Prints the path of a Claude Code binary whose `--version` reports <version>, so a smoke or kit run can pin the release
# it tests instead of using whichever `claude` comes first on PATH.
#   sh mods/claude-bin.sh <version>
#   d=$(sh mods/test-dir.sh) && "$(sh mods/claude-bin.sh 2.1.316)" plugin test "$d"
# With DOWNBEAT_CLAUDE set, that binary is the only candidate. Otherwise each `claude` on PATH is a candidate, in PATH
# order, except in a relative PATH entry, an entry whose path names cmux (terminal wrapper shims that add their own
# hooks and settings) and an npx cache: nothing is downloaded or run through npx. Each candidate's `--version` runs
# with a fresh temporary CLAUDE_CONFIG_DIR and HOME, removed afterwards, so no profile is read.
# Exits 0 printing the binary's path; 2 without a version; 3 when no candidate reports <version>, naming each
# candidate and what it reported.
set -eu
# Messages go through printf '%s\n': the echo of some sh builds expands backslashes in the paths they name.

version=${1:-}
if [ -z "$version" ] || [ "$#" -ne 1 ]; then
  printf '%s\n' "claude-bin: name one Claude Code version, as in \`sh mods/claude-bin.sh 2.1.316\`" >&2
  exit 2
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/downbeat-claude-bin.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 130' INT TERM

seen=''
candidate_report=''

# Whether a binary lies in an npx cache, by its own path or the one its link names.
is_npx_cache() {
  case "$1" in */_npx/*) return 0 ;; esac
  link=$(readlink "$1" 2>/dev/null) || link=''
  case "$link" in */_npx/*) return 0 ;; esac
  return 1
}

# The first word of what a binary's `--version` prints, run in an empty profile and home.
reported_version() {
  mkdir -p "$scratch/home" "$scratch/config"
  output=$(HOME="$scratch/home" CLAUDE_CONFIG_DIR="$scratch/config" DISABLE_AUTOUPDATER=1 "$1" --version 2>/dev/null </dev/null) || output=''
  printf '%s\n' "$output" | awk 'NR == 1 { print $1 }'
}

# Prints a candidate and stops when it reports the wanted version; otherwise records what it reported.
consider() {
  candidate=$1
  case "
$seen
" in *"
$candidate
"*) return 0 ;; esac
  seen="$seen
$candidate"
  if [ ! -f "$candidate" ] || [ ! -x "$candidate" ]; then
    candidate_report="$candidate_report
  $candidate: not an executable file"
    return 0
  fi
  if is_npx_cache "$candidate"; then
    candidate_report="$candidate_report
  $candidate: skipped, an npx cache"
    return 0
  fi
  reported=$(reported_version "$candidate")
  if [ "$reported" = "$version" ]; then
    printf '%s\n' "$candidate"
    exit 0
  fi
  candidate_report="$candidate_report
  $candidate: ${reported:-no version}"
}

if [ -n "${DOWNBEAT_CLAUDE:-}" ]; then
  consider "$DOWNBEAT_CLAUDE"
else
  set -f
  saved_ifs=$IFS
  IFS=:
  for directory in $PATH; do
    IFS=$saved_ifs
    case "$directory" in
      /*) ;;
      *) continue ;;
    esac
    case "$directory" in *cmux*) continue ;; esac
    if [ -e "$directory/claude" ]; then consider "$directory/claude"; fi
  done
  IFS=$saved_ifs
  set +f
fi

where=${DOWNBEAT_CLAUDE:+DOWNBEAT_CLAUDE}
printf '%s\n' "claude-bin: no Claude Code $version among ${where:-the claude binaries on PATH}:${candidate_report:-
  none found}" >&2
exit 3
