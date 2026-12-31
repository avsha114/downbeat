#!/bin/sh
# The one way a plan runs the mod kit: runs it whole on a copy of this plugin, and names every test that failed on any
# run, green or red. The kit starts one child per file in parallel, so a wall-clock test can fail only beside the
# others. A run whose every failure is a wall-clock test is judged again by running each red file alone; any other
# failure, a file that did not load, or a log this script cannot read is red with no retry. A wall-clock failure is a
# test the kit stopped at its time limit, an assertion on elapsed time, whose first error line starts `elapsed time:`
# after the error's name, as mods/tests/kit/timing.ts writes it, or any failure in the group `a long line built to make
# a pattern backtrack`.
#   sh mods/kit-check.sh
# Exits 0 when green, 1 when red or a copy cannot be made, 75 when `claude` is not on PATH. A signal that ends it exits
# 128 + its number, or 1 for USR1, USR2, VTALRM and XCPU, whose numbers are not the same on every system.
set -eu

MAX_ALONE_ATTEMPTS=3
LOG_TAIL_LINES=30

plugin=$(cd "$(dirname "$0")/.." && pwd -P)
scratch=''
kit_pid=''

# A repeat signal must not end this function: the shell does not run the EXIT trap again, so the removal would be lost.
cleanup() {
  trap '' HUP INT QUIT TERM PIPE ALRM USR1 USR2 VTALRM XCPU
  if [ -n "$kit_pid" ]; then
    kill "$kit_pid" 2>/dev/null || true
    wait "$kit_pid" 2>/dev/null || true
  fi
  if [ -n "$scratch" ]; then rm -rf "$scratch"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 131' QUIT
trap 'exit 143' TERM
trap 'exit 141' PIPE
trap 'exit 142' ALRM
trap 'exit 1' USR1 USR2 VTALRM XCPU

red() {
  printf '%s\n' "kit red: $1"
  exit 1
}

# Waits in the background so that a signal interrupts the wait instead of waiting out a kit run of several minutes.
run_kit() {
  claude plugin test "$1" >"$2" 2>&1 </dev/null &
  kit_pid=$!
  kit_status=0
  wait "$kit_pid" || kit_status=$?
  kit_pid=''
}

# Reads a kit log into <log>.report, the failures grouped by file; <log>.red_files, one `<tests reported> <path>` line
# for each file with a failure; and <log>.facts, one line: summary_is_valid, summary_pass, summary_fail, fail_lines,
# real_failures, wall_clock_failures. The byte locale keeps awk from refusing a log that is not valid UTF-8.
parse_log() {
  LC_ALL=C REPORT_FILE="$1.report" RED_FILES_FILE="$1.red_files" FACTS_FILE="$1.facts" awk '
    function reset_summary() {
      pass_at = fail_at = ran_at = 0
      summary_pass = summary_fail = ran_total = 0
      summary_is_repeated = 0
    }
    function file_index(path) {
      if (!(path in index_of_file)) {
        index_of_file[path] = ++file_count
        path_of_file[file_count] = path
      }
      return index_of_file[path]
    }
    function title_of(fail_line, title) {
      title = substr(fail_line, length("(fail) ") + 1)
      sub(/ \[[0-9.]+ ?m?s\]$/, "", title)
      return title
    }
    function is_wall_clock(number, title) {
      if (file_of_failure[number] == 0) return 0
      title = title_of(line_of_failure[number])
      if (title == "the file did not load") return 0
      if (index(title, "a long line built to make a pattern backtrack > ") == 1) return 1
      if (first_error[number] ~ /^([A-Za-z]+: )?elapsed time: /) return 1
      return first_error[number] ~ /^(Error: )?timed out after [0-9]+ ms$/
    }
    function print_failures_of(file_number, number) {
      for (number = 1; number <= failure_count; number++) {
        if (file_of_failure[number] != file_number) continue
        print "  " line_of_failure[number] > report_file
        if (first_error[number] != "") print "    " first_error[number] > report_file
      }
    }
    BEGIN {
      report_file = ENVIRON["REPORT_FILE"]
      red_files_file = ENVIRON["RED_FILES_FILE"]
      facts_file = ENVIRON["FACTS_FILE"]
      current_file = 0
      failure_count = 0
      awaiting_first_error = 0
      reset_summary()
      printf "" > report_file
      printf "" > red_files_file
    }
    awaiting_first_error && /^[ \t]*$/ { next }
    awaiting_first_error && /^[ \t]/ {
      line = $0
      sub(/^[ \t]+/, "", line)
      first_error[failure_count] = line
      awaiting_first_error = 0
      next
    }
    { awaiting_first_error = 0 }
    /^[^ \t(].*\.test\.tsx?:$/ {
      current_file = file_index(substr($0, 1, length($0) - 1))
      reset_summary()
      next
    }
    /^\(pass\) / {
      tests_reported[current_file]++
      reset_summary()
      next
    }
    /^\(fail\) / {
      failure_count++
      line_of_failure[failure_count] = $0
      file_of_failure[failure_count] = current_file
      tests_reported[current_file]++
      failures_in_file[current_file]++
      awaiting_first_error = 1
      reset_summary()
      next
    }
    /^ *[0-9]+ pass$/ {
      if (pass_at) summary_is_repeated = 1
      pass_at = NR
      summary_pass = $1 + 0
      next
    }
    /^ *[0-9]+ fail$/ {
      if (fail_at) summary_is_repeated = 1
      fail_at = NR
      summary_fail = $1 + 0
      next
    }
    /^Ran [0-9]+ tests? across [0-9]+ files?\./ {
      if (ran_at) summary_is_repeated = 1
      ran_at = NR
      ran_total = $2 + 0
      next
    }
    END {
      summary_is_valid = pass_at && fail_at && ran_at && pass_at < fail_at && fail_at < ran_at &&
        !summary_is_repeated && ran_total >= summary_pass + summary_fail
      real_failures = wall_clock_failures = 0
      for (number = 1; number <= failure_count; number++) {
        if (is_wall_clock(number)) wall_clock_failures++
        else real_failures++
      }
      if (failures_in_file[0]) {
        print "(failed outside any file heading):" > report_file
        print_failures_of(0)
      }
      for (file_number = 1; file_number <= file_count; file_number++) {
        if (!failures_in_file[file_number]) continue
        print path_of_file[file_number] ":" > report_file
        print_failures_of(file_number)
        print tests_reported[file_number], path_of_file[file_number] > red_files_file
      }
      print summary_is_valid, summary_pass, summary_fail, failure_count, real_failures, wall_clock_failures > facts_file
    }
  ' "$1"
}

read_facts() {
  if ! parse_log "$1"; then red "could not read the kit log"; fi
  if ! read -r summary_is_valid summary_pass summary_fail fail_lines real_failures wall_clock_failures <"$1.facts"; then
    red "could not read the kit log"
  fi
  cat "$1.report"
}

log_is_readable() {
  [ "$summary_is_valid" -eq 1 ] && [ "$fail_lines" -eq "$summary_fail" ]
}

print_log_tail() {
  printf '%s\n' "--- last $LOG_TAIL_LINES lines of the log"
  tail -n "$LOG_TAIL_LINES" "$1"
}

make_copy() {
  if ! copy=$(sh "$plugin/mods/test-dir.sh" "$1") || [ -z "$copy" ]; then
    red "could not copy $plugin"
  fi
}

# Deletes every other test file from the copy, then proves one is left: a heading naming no file of the copy fails here.
isolate_test_file() {
  (cd "$copy" && find . -name '*.test.ts*' ! -path "./$1" -delete)
  remaining_test_files=$(cd "$copy" && find . -name '*.test.ts*' | wc -l)
  [ -f "$copy/$1" ] && [ "$remaining_test_files" -eq 1 ]
}

# Sets alone_outcome: passed, retryable when every failure was a wall-clock test, or a sentence saying why it stopped.
run_file_alone() {
  file=$1
  tests_expected=$2
  alone_dir=$scratch/alone
  alone_log=$scratch/alone.log
  rm -rf "$alone_dir"
  make_copy "$alone_dir"
  if ! isolate_test_file "$file"; then red "the kit log names $file, which the copy cannot run alone"; fi
  run_kit "$copy" "$alone_log"
  rm -rf "$alone_dir"
  read_facts "$alone_log"
  if ! { [ "$kit_status" -eq 0 ] || [ "$kit_status" -eq 1 ]; }; then
    alone_outcome="the kit exited $kit_status"
  elif ! log_is_readable; then
    alone_outcome='its log has no readable summary, or its failures differ from the summary'
  elif [ "$real_failures" -gt 0 ]; then
    alone_outcome="$real_failures failure(s) are not wall-clock tests"
  elif [ "$kit_status" -eq 1 ] && [ "$fail_lines" -gt 0 ]; then
    alone_outcome=retryable
  elif [ "$kit_status" -ne 0 ] || [ "$summary_fail" -ne 0 ]; then
    alone_outcome="the kit exited $kit_status with $summary_fail failure(s)"
  elif [ "$summary_pass" -ne "$tests_expected" ]; then
    alone_outcome="$summary_pass test(s) passed where the whole run reported $tests_expected"
  else
    alone_outcome=passed
  fi
}

# Stops the script red unless the file passes within its attempts.
require_file_passes_alone() {
  attempt=1
  while [ "$attempt" -le "$MAX_ALONE_ATTEMPTS" ]; do
    printf '%s\n' "kit-check: $1 alone, attempt $attempt of $MAX_ALONE_ATTEMPTS"
    run_file_alone "$1" "$2"
    case $alone_outcome in
      passed) return 0 ;;
      retryable) ;;
      *)
        print_log_tail "$alone_log"
        red "$1 alone: $alone_outcome"
        ;;
    esac
    attempt=$((attempt + 1))
  done
  print_log_tail "$alone_log"
  red "$1 failed alone on all $MAX_ALONE_ATTEMPTS attempts"
}

require_red_files_pass_alone() {
  wall_clock_total=$wall_clock_failures
  files_passed=''
  while read -r tests_reported red_file <&3; do
    require_file_passes_alone "$red_file" "$tests_reported"
    files_passed="${files_passed:+$files_passed, }$red_file"
  done 3<"$1"
  printf '%s\n' "kit green after load: $wall_clock_total wall-clock failure(s) in $files_passed passed alone"
}

if ! command -v claude >/dev/null 2>&1; then
  printf '%s\n' 'kit-check: claude is not on PATH' >&2
  exit 75
fi

if ! scratch=$(mktemp -d "${TMPDIR:-/tmp}/downbeat-kit-check.XXXXXX"); then
  scratch=''
  red "could not make a temporary directory"
fi

whole_dir=$scratch/whole
whole_log=$scratch/whole.log
make_copy "$whole_dir"
run_kit "$copy" "$whole_log"
rm -rf "$whole_dir"

read_facts "$whole_log"
print_log_tail "$whole_log"

if ! { [ "$kit_status" -eq 0 ] || [ "$kit_status" -eq 1 ]; }; then red "the kit exited $kit_status"; fi
if [ "$summary_is_valid" -ne 1 ]; then red 'the log has no readable summary'; fi
if [ "$fail_lines" -ne "$summary_fail" ]; then red "the log shows $fail_lines failure(s), its summary $summary_fail"; fi
if [ "$real_failures" -gt 0 ]; then red "$real_failures failure(s) are not wall-clock tests"; fi

if [ "$kit_status" -eq 0 ]; then
  if [ "$summary_fail" -ne 0 ]; then red "the kit exited 0 with $summary_fail failure(s)"; fi
  if [ "$summary_pass" -eq 0 ]; then red 'the kit ran no tests'; fi
  printf '%s\n' "kit green: $summary_pass passed"
  exit 0
fi

if [ "$fail_lines" -eq 0 ]; then red 'the kit exited 1 with no failed test'; fi
require_red_files_pass_alone "$whole_log.red_files"
