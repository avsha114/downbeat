#!/usr/bin/env python3
"""Live smoke of the Downbeat Deck in real Claude Code sessions driven through a pseudo-terminal.

Run from anywhere with the Python 3 standard library alone:

    python3 -I mods/smoke/deck-smoke.py [--group deck|ambient|workers] [--claude-version <version>] [--keep]

`deck` runs the deck's scenarios (auto-open, keys, clicks, the fill, a queued question's toast and its one native
notification, its Questions tab and the answer `a` fills, the detail pane inline in the classic renderer on short
terminals and beside the docked deck at 130 columns, the alias, two installs, the off switch with no notification),
`ambient` the surfaces drawn while the person types (the band row, the toast and its one notification, the hint, the
transcript folds) and `workers` live Workflow workers (each bind that returned attributed with its attempt, each first
attempt's spawn, a retry, a refused bind attributed nowhere, the Workers tab with a reviewer spawned on sonnet for an
opus request flagged, the stage drill-down, the observers' overhead); with no `--group` every group runs, each under
its own time budget and with its own summary.

Each scenario starts the installed `claude` (with `--claude-version`, the binary of that release `mods/claude-bin.sh`
finds) in a fresh temporary profile (CLAUDE_CONFIG_DIR, HOME, and TMPDIR and CLAUDE_CODE_TMPDIR inside that home, so
Workflow task output stays out of the shared /tmp/claude-<uid>) with a dummy API key and an API base URL on 127.0.0.1,
so no request reaches a model and no real profile is read or written: an unreachable port, or for `workers` this
script's own stand-in for the Messages API, which answers from the scripted `CALL <tool> {json}` lines of each
conversation's first prompt. It prints PASS or FAIL per scenario with its evidence,
keeps the raw terminal bytes, the reconstructed screens, the debug logs and the stand-in's request logs under the
temporary directory it prints, removes the temporary profiles and projects, fails a group that leaves a process
running or an entry for its projects in /tmp/claude-<uid>, and exits 0 only when every scenario of every group it ran
passes. A session whose hooks module never loads fails as an environment block, not a deck failure. When every group
it ran passed, it then deletes the stand-in's request logs (each `api-requests.jsonl`, tens of megabytes) under that
directory and keeps every screen and evidence text; a run with a failed group, or with `--keep`, keeps everything. Its
last line names the directory and what it kept.

Every helper process the smoke starts is this script under a subcommand, since `python3 -I` puts no script directory
on the import path: `--serve-api <port> <log-dir>` is the Messages API stand-in and `--serve-mcp <run-dir>` the stub
worker MCP server the workers' agent definitions declare.
"""

from __future__ import annotations

import argparse
import base64
import codecs
import fcntl
import http.server
import json
import os
import pty
import re
import secrets
import select
import shutil
import signal
import statistics
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unicodedata
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

PLUGIN_DIR = Path(__file__).resolve().parents[2]
TEST_DIR_SCRIPT = PLUGIN_DIR / "mods" / "test-dir.sh"
CLAUDE_BIN_SCRIPT = PLUGIN_DIR / "mods" / "claude-bin.sh"
SMOKE_SCRIPT = Path(__file__).resolve()
UNREACHABLE_API = "http://127.0.0.1:9"
DEFAULT_CLAUDE_TEMP_ROOT = Path("/tmp")
PANE_ID = "downbeat-deck"
PLAN_NAME = "deck-smoke"
SECOND_INSTALL = "downbeat-dev"
OFF_LINE = "Downbeat deck is off (plugin option deck)"
ENVIRONMENT_BLOCK = "environment: the hooks module did not load (rollout flag, network or build)"
FILL_REFUSED = "fill refused while the deck holds the keys"
QUOTA_WARNING = "five_hour window at 92%"
ERRORED_STATUS_TEXT = "downbeat status: run.json does not read"
COMPOUND_STATUS = "compound-call-result"
DECISIONS_LINE = "- D1: the smoke keeps decisions.md whole"
RESUME_STATE_TEXT = "# Resume state\n\nWave 2 of 4: stage 2 in implementation.\nSTANDING CONSTRAINTS: none.\n"
CLOSING_PROSE = "The deck smoke's turn ends here."
WORKFLOW_DESCRIPTION = "Advance a Downbeat stage lifecycle through durable implementation, review and verification gates."
TRANSCRIPT_MODEL = "claude-opus-5-5"

INHERITED_PREFIXES_DROPPED = ("CLAUDE", "ANTHROPIC_", "CMUX", "GHOSTTY", "TERM_PROGRAM")
DA1_REPLY = "\x1b[?62;22c"
STARTUP_SECONDS = 60
STEP_SECONDS = 20
SHUTDOWN_GRACE_SECONDS = 5
TOTAL_SECONDS = 8 * 60
SETTLE_SECONDS = 3
TRUST_ATTEMPTS = 5
KEY_DELAY_SECONDS = 0.03
DOCKED_BODY_COLUMNS = {130: 57, 160: 71}
# The classic renderer's detail scenarios run at 160 columns; the docked one at 130, between the dock's 110-column floor
# and the 144 columns Claude Code needs to seat an unasked pane, where only an asked open of the detail pane is placed.
DETAIL_CLASSIC_COLUMNS = 160
DETAIL_DOCKED_SIZE = (130, 40)
DETAIL_FULL_ROWS = 20
DETAIL_MINI_MOST_ROWS = 8
DETAIL_MINI_HINT = re.compile(r"^↓\d+ more · a taller pane shows all$")
BAND_ROW = re.compile(rf"▪ downbeat +{re.escape(PLAN_NAME)}\b.*\bd: deck\b")
FOLD_LINE = re.compile(r"▪ downbeat (?:validate|prepare|run|checkpoint|status|Workflow|resume state) |▪ saved \d+ lines?$")
ENGINE_NOTIFICATION = 'Dynamic workflow "Advance a Downbeat stage lifecycle'
TOAST_RAISED = re.compile(r"\$\.ui\.toast(?: \([^)]*\))?: (?:stacked|shown as)[^\n]*")
# Claude Code logs one line for each notification it handles, whether a channel sent it or why none did.
NOTIFY_HANDLED = re.compile(r"\$\.ui\.notify \(([^)]*)\): (\d+) chars: ")
BLOCKED_TOAST = f"{PLAN_NAME}: stage 2 blocked"
QUESTION_TOAST_TEXT = f"{PLAN_NAME}: question Q1 queued in questions.md · 7 Questions"
# The toast box wraps its text; the words before the wrap identify the question's toast on screen.
QUESTION_TOAST = f"{PLAN_NAME}: question Q1 queued"
QUESTION_SECRET = "hunter2"
QUESTIONS_HEADING = "# Deferred questions"
QUESTION_HEADING = "## Q1 (CRITICAL) should the deck smoke keep its answer?"
QUESTION_URL = "https://evil.example/x"
QUESTION_LINK = f"[x]({QUESTION_URL})"
# questions.md draws as its own lines: the link's text as written, its URL defanged.
QUESTION_LINK_DRAWN = "[x](https[:]//evil[.]example/x)"
QUESTIONS_TEXT = f"{QUESTIONS_HEADING}\n\n{QUESTION_HEADING}\n\npassword: {QUESTION_SECRET}\n\nSee {QUESTION_LINK}.\n"
REDACTED_MARK = "«redacted»"
PROMPT_CLEAR_MOST_KEYS = 200
SCAN_WAIT_SECONDS = 25
PANE_SCAN_SECONDS = 5
TOAST_SECONDS = 10
STATUS_CLEARED = "$.ui.status (downbeat): (cleared)"
SHELL_COUNT_LINE = re.compile(r"\b[Rr]an \d+ shell commands?\b")
HINT_SIZE = (160, 40)
FOLDS_SIZE = (130, 80)

ESCAPE_SEQUENCE = re.compile(
    r"\x1b\[(?P<csi_params>[0-?]*)(?P<csi_inter>[ -/]*)(?P<csi_final>[@-~])"
    r"|\x1b\](?P<osc>[^\x07\x1b]*)(?:\x07|\x1b\\)"
    r"|\x1b[P_^X][^\x1b]*\x1b\\"
    r"|\x1b[()*+#%][ -~]"
    r"|\x1b(?P<esc_final>[0-9:;<=>?@A-OQ-WYZ\\`a-~])"
)
PRINTABLE_RUN = re.compile(r"[^\x00-\x1f\x7f\x1b]+")
LONGEST_PENDING_ESCAPE = 8192


def compact(text: str) -> str:
    """Text with every space and line break removed, as screen text is matched."""
    return re.sub(r"\s+", "", text)


def character_width(character: str) -> int:
    if unicodedata.combining(character) or unicodedata.category(character) in ("Mn", "Me", "Cf"):
        return 0
    if 0xFE00 <= ord(character) <= 0xFE0F:
        return 0
    return 2 if unicodedata.east_asian_width(character) in ("W", "F") else 1


class Screen:
    """A terminal screen rebuilt from the bytes a full-screen program writes: enough of a VT parser to read text."""

    def __init__(self, columns: int, rows: int) -> None:
        self.columns = columns
        self.rows = rows
        self.cells = self._blank_cells()
        self.scrollback: list[str] = []
        self.saved_main: list[list[str]] | None = None
        self.row = 0
        self.column = 0
        self.saved_cursor = (0, 0)
        self.scroll_top = 0
        self.scroll_bottom = rows - 1
        self.pending = ""
        self.replies: list[str] = []
        self.clipboard: list[str] = []

    def _blank_cells(self) -> list[list[str]]:
        return [[" "] * self.columns for _ in range(self.rows)]

    def lines(self) -> list[str]:
        return ["".join(row).rstrip() for row in self.cells]

    def text(self) -> str:
        return "\n".join(self.lines())

    def compact_text(self) -> str:
        return compact(self.text())

    def history_lines(self) -> list[str]:
        """The rows the main screen scrolled off its top, then the screen: what a classic transcript printed."""
        return self.scrollback + self.lines()

    def feed(self, text: str) -> None:
        buffer = self.pending + text
        self.pending = ""
        position = 0
        while position < len(buffer):
            character = buffer[position]
            if character == "\x1b":
                match = ESCAPE_SEQUENCE.match(buffer, position)
                if match is None:
                    if len(buffer) - position < LONGEST_PENDING_ESCAPE:
                        self.pending = buffer[position:]
                        return
                    position += 1
                    continue
                self._escape(match)
                position = match.end()
                continue
            if character < " " or character == "\x7f":
                self._control(character)
                position += 1
                continue
            printable_run = PRINTABLE_RUN.match(buffer, position)
            if printable_run is None:
                position += 1
                continue
            for printable in printable_run.group(0):
                self._put(printable)
            position = printable_run.end()

    def _put(self, character: str) -> None:
        width = character_width(character)
        if width == 0:
            return
        if self.column + width > self.columns:
            self.column = 0
            self._line_feed()
        row = self.cells[self.row]
        row[self.column] = character
        if width == 2:
            row[self.column + 1] = ""
        self.column += width

    def _control(self, character: str) -> None:
        if character == "\r":
            self.column = 0
        elif character in "\n\x0b\x0c":
            self._line_feed()
        elif character == "\b":
            self.column = max(0, self.column - 1)
        elif character == "\t":
            self.column = min(self.columns - 1, (self.column // 8 + 1) * 8)

    def _line_feed(self) -> None:
        if self.row == self.scroll_bottom:
            self._scroll_up(1)
        else:
            self.row = min(self.rows - 1, self.row + 1)

    def _scroll_up(self, count: int) -> None:
        for _ in range(count):
            removed = self.cells.pop(self.scroll_top)
            if self.scroll_top == 0 and self.saved_main is None:
                self.scrollback.append("".join(removed).rstrip())
            self.cells.insert(self.scroll_bottom, [" "] * self.columns)

    def _scroll_down(self, count: int) -> None:
        for _ in range(count):
            del self.cells[self.scroll_bottom]
            self.cells.insert(self.scroll_top, [" "] * self.columns)

    def _escape(self, match: re.Match[str]) -> None:
        if match.group("csi_final") is not None:
            self._csi(match.group("csi_params"), match.group("csi_inter"), match.group("csi_final"))
        elif match.group("osc") is not None:
            self._osc(match.group("osc"))
        elif match.group("esc_final") is not None:
            self._plain_escape(match.group("esc_final"))

    def _osc(self, body: str) -> None:
        if not body.startswith("52;"):
            return
        payload = body.split(";", 2)[-1]
        try:
            self.clipboard.append(base64.b64decode(payload).decode("utf-8", "replace"))
        except ValueError:
            return

    def _plain_escape(self, final: str) -> None:
        if final == "7":
            self.saved_cursor = (self.row, self.column)
        elif final == "8":
            self.row, self.column = self.saved_cursor
        elif final == "M":
            if self.row == self.scroll_top:
                self._scroll_down(1)
            else:
                self.row = max(0, self.row - 1)
        elif final == "D":
            self._line_feed()
        elif final == "E":
            self.column = 0
            self._line_feed()
        elif final == "c":
            self.cells = self._blank_cells()
            self.row = self.column = 0

    def _csi(self, raw_params: str, intermediate: str, final: str) -> None:
        private = raw_params[:1] if raw_params[:1] in "?<=>" else ""
        numbers = [int(part) if part.isdigit() else 0 for part in raw_params[len(private):].replace(":", ";").split(";")]
        first = numbers[0] if numbers else 0
        count = max(1, first)
        if intermediate:
            return
        if private == "?":
            self._private_mode(numbers, final)
            return
        if private:
            return
        if final == "c" and first == 0:
            self.replies.append(DA1_REPLY)
        elif final == "n" and first == 6:
            self.replies.append(f"\x1b[{self.row + 1};{self.column + 1}R")
        elif final == "A":
            self.row = max(0, self.row - count)
        elif final in "Be":
            self.row = min(self.rows - 1, self.row + count)
        elif final in "Ca":
            self.column = min(self.columns - 1, self.column + count)
        elif final == "D":
            self.column = max(0, self.column - count)
        elif final == "E":
            self.row, self.column = min(self.rows - 1, self.row + count), 0
        elif final == "F":
            self.row, self.column = max(0, self.row - count), 0
        elif final in "G`":
            self.column = min(self.columns - 1, count - 1)
        elif final == "d":
            self.row = min(self.rows - 1, count - 1)
        elif final in "Hf":
            row = numbers[0] if numbers and numbers[0] else 1
            column = numbers[1] if len(numbers) > 1 and numbers[1] else 1
            self.row, self.column = min(self.rows, row) - 1, min(self.columns, column) - 1
        elif final == "J":
            self._erase_display(first)
        elif final == "K":
            self._erase_line(first)
        elif final == "X":
            row = self.cells[self.row]
            for column in range(self.column, min(self.columns, self.column + count)):
                row[column] = " "
        elif final == "P":
            row = self.cells[self.row]
            del row[self.column:self.column + count]
            row.extend([" "] * (self.columns - len(row)))
        elif final == "@":
            row = self.cells[self.row]
            row[self.column:self.column] = [" "] * count
            del row[self.columns:]
        elif final in "LM":
            self._insert_or_delete_lines(final, count)
        elif final == "S":
            self._scroll_up(count)
        elif final == "T":
            self._scroll_down(count)
        elif final == "r":
            top = numbers[0] if numbers and numbers[0] else 1
            bottom = numbers[1] if len(numbers) > 1 and numbers[1] else self.rows
            self.scroll_top, self.scroll_bottom = top - 1, min(self.rows, bottom) - 1
            self.row = self.column = 0
        elif final == "s":
            self.saved_cursor = (self.row, self.column)
        elif final == "u":
            self.row, self.column = self.saved_cursor

    def _private_mode(self, numbers: list[int], final: str) -> None:
        if final not in "hl" or not {47, 1047, 1049} & set(numbers):
            return
        if final == "h" and self.saved_main is None:
            self.saved_main = self.cells
            self.cells = self._blank_cells()
        elif final == "l" and self.saved_main is not None:
            self.cells = self.saved_main
            self.saved_main = None

    def _erase_display(self, mode: int) -> None:
        if mode == 3:
            self.scrollback = []
        if mode in (2, 3):
            self.cells = self._blank_cells()
            return
        if mode == 0:
            self._erase_line(0)
            for row in range(self.row + 1, self.rows):
                self.cells[row] = [" "] * self.columns
        elif mode == 1:
            self._erase_line(1)
            for row in range(0, self.row):
                self.cells[row] = [" "] * self.columns

    def _erase_line(self, mode: int) -> None:
        row = self.cells[self.row]
        if mode == 0:
            start, end = self.column, self.columns
        elif mode == 1:
            start, end = 0, self.column + 1
        else:
            start, end = 0, self.columns
        for column in range(start, min(end, self.columns)):
            row[column] = " "

    def _insert_or_delete_lines(self, final: str, count: int) -> None:
        if not self.scroll_top <= self.row <= self.scroll_bottom:
            return
        for _ in range(count):
            if final == "L":
                del self.cells[self.scroll_bottom]
                self.cells.insert(self.row, [" "] * self.columns)
            else:
                del self.cells[self.row]
                self.cells.insert(self.scroll_bottom, [" "] * self.columns)

    def find(self, target: str) -> tuple[int, int] | None:
        """The row and cell column where `target` starts on screen, or None; wide characters hold two cells."""
        for row_index, row in enumerate(self.cells):
            column = "".join(cell or "\0" for cell in row).find(target)
            if column >= 0:
                return row_index, column
        return None


class ClaudeSession:
    """One interactive `claude` on a pseudo-terminal of a fixed size, with every byte it writes saved."""

    def __init__(self, name: str, command: list[str], environment: dict[str, str], cwd: Path, columns: int, rows: int, evidence: Path) -> None:
        self.name = name
        self.command = command
        self.environment = environment
        self.cwd = cwd
        self.columns = columns
        self.rows = rows
        self.screen = Screen(columns, rows)
        self.raw_path = evidence / f"{name}.raw"
        self.screen_path = evidence / f"{name}.screen.txt"
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.pid = 0
        self.fd = -1
        self.is_exited = False
        self.raw_file = self.raw_path.open("wb")
        self.started_at = 0.0
        self.exited_at = 0.0
        self.cpu_seconds = 0.0

    def start(self) -> None:
        window_size = struct.pack("HHHH", self.rows, self.columns, 0, 0)
        pid, fd = pty.fork()
        if pid == 0:
            try:
                fcntl.ioctl(0, termios.TIOCSWINSZ, window_size)
                os.chdir(self.cwd)
                os.execve(self.command[0], self.command, self.environment)
            finally:
                os._exit(127)
        self.pid, self.fd = pid, fd
        self.started_at = time.monotonic()
        fcntl.ioctl(fd, termios.TIOCSWINSZ, window_size)

    def pump(self, seconds: float) -> None:
        """Reads what the program writes for up to `seconds`, answering its terminal queries."""
        deadline = time.monotonic() + seconds
        while not self.is_exited:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            readable, _, _ = select.select([self.fd], [], [], min(remaining, 0.1))
            if not readable:
                continue
            try:
                chunk = os.read(self.fd, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                self._note_exit()
                return
            self.raw_file.write(chunk)
            self.screen.feed(self.decoder.decode(chunk))
            self._answer_queries()

    def _answer_queries(self) -> None:
        while self.screen.replies:
            self.write(self.screen.replies.pop(0))

    def _note_exit(self) -> None:
        """Reaps the program once it exited, keeping when it did and the CPU time wait4 reports for it."""
        if self.is_exited:
            return
        finished, _, usage = os.wait4(self.pid, os.WNOHANG)
        if finished != self.pid:
            return
        self.is_exited = True
        self.exited_at = time.monotonic()
        self.cpu_seconds = usage.ru_utime + usage.ru_stime

    @property
    def wall_seconds(self) -> float:
        """How long the program ran, from its start to when it was reaped."""
        return self.exited_at - self.started_at

    def wait_for(self, is_ready: Callable[[], bool], seconds: float = STEP_SECONDS) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if is_ready():
                return True
            self.pump(0.2)
        return is_ready()

    def write(self, text: str) -> None:
        os.write(self.fd, text.encode())

    def type_keys(self, text: str) -> None:
        for character in text:
            self.write(character)
            self.pump(KEY_DELAY_SECONDS)

    def click(self, row: int, column: int) -> None:
        """A left click at a zero-based screen cell, as SGR 1006 mouse reports."""
        self.write(f"\x1b[<0;{column + 1};{row + 1}M")
        self.pump(0.05)
        self.write(f"\x1b[<0;{column + 1};{row + 1}m")

    def save_screen(self) -> Path:
        self.screen_path.write_text(self.screen.text() + "\n")
        return self.screen_path

    def stop(self) -> None:
        """Ends the program this session started, reading its output until it exits, SIGKILL after a grace period."""
        if self.pid and not self.is_exited:
            self._signal(signal.SIGTERM)
            deadline = time.monotonic() + SHUTDOWN_GRACE_SECONDS
            while not self.is_exited and time.monotonic() < deadline:
                self.pump(0.2)
                self._note_exit()
            if not self.is_exited:
                self._signal(signal.SIGKILL)
                while not self.is_exited:
                    self.pump(0.2)
                    self._note_exit()
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1
        self.raw_file.close()

    def _signal(self, signal_number: int) -> None:
        try:
            os.kill(self.pid, signal_number)
        except ProcessLookupError:
            self._note_exit()


def resolve_claude(version: str | None = None) -> Path:
    """The installed claude, skipping terminal wrapper shims that would add their own hooks and settings; with a
    version, the binary `mods/claude-bin.sh` finds whose `--version` reports it."""
    if version is not None:
        return pinned_claude(version)
    search_path = os.pathsep.join(entry for entry in os.environ.get("PATH", "").split(os.pathsep) if "cmux" not in entry)
    found = shutil.which("claude", path=search_path)
    if found is None:
        raise SystemExit("environment: no claude on PATH")
    return Path(found).absolute()


def pinned_claude(version: str) -> Path:
    printed = subprocess.run(["sh", str(CLAUDE_BIN_SCRIPT), version], capture_output=True, text=True)
    if printed.returncode != 0:
        raise SystemExit(f"environment: {printed.stderr.strip() or f'no Claude Code {version} found'}")
    return Path(printed.stdout.strip()).absolute()


def isolated_environment(config_dir: Path, home: Path, api_base_url: str = UNREACHABLE_API) -> dict[str, str]:
    environment = {name: value for name, value in os.environ.items() if not name.startswith(INHERITED_PREFIXES_DROPPED)}
    environment.update({
        "HOME": str(home),
        "TMPDIR": str(home / "tmp"),
        "CLAUDE_CODE_TMPDIR": str(home / "tmp"),
        "CLAUDE_CONFIG_DIR": str(config_dir),
        "ANTHROPIC_API_KEY": "dummy",
        "ANTHROPIC_BASE_URL": api_base_url,
        "CLAUDE_CODE_MAX_RETRIES": "0",
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "TERM": "xterm-256color",
        "COLORTERM": "truecolor",
    })
    return environment


def seed_profile(config_dir: Path, home: Path) -> None:
    (home / "tmp").mkdir(parents=True, exist_ok=True)
    config_dir.mkdir(parents=True, exist_ok=True)
    onboarding = {"hasCompletedOnboarding": True, "customApiKeyResponses": {"approved": ["dummy"], "rejected": []}}
    (config_dir / ".claude.json").write_text(json.dumps(onboarding))


def copy_plugin(destination: Path) -> Path:
    printed = subprocess.run(["sh", str(TEST_DIR_SCRIPT), str(destination)], check=True, capture_output=True, text=True).stdout
    return Path(printed.strip())


def renamed_install(plugin_copy: Path, destination: Path, name: str) -> Path:
    """A copy of the plugin with its manifest name re-pinned, as a skills-folder install of downbeat-dev is."""
    shutil.copytree(plugin_copy, destination)
    manifest_path = destination / ".claude-plugin" / "plugin.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["name"] = name
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    return destination


@dataclass
class Project:
    root: Path
    run_id: str

    @property
    def run_dir_relative(self) -> str:
        return f".downbeat/runs/{self.run_id}"

    @property
    def run_dir(self) -> Path:
        return self.root / self.run_dir_relative

    def rewrite_run(self, run_status: str, stage_statuses: dict[str, str]) -> None:
        """Rewrites run.json as the controller would: the run's status, the named stages' and no dispatch active."""
        journal_path = self.run_dir / "run.json"
        journal = json.loads(journal_path.read_text())
        journal["status"] = run_status
        journal["active"] = {}
        for stage_id, status in stage_statuses.items():
            journal["stages"][stage_id] = stage_entry(journal["stages"][stage_id]["ordinal"], status)
        written = journal_path.with_name("run.json.tmp")
        written.write_text(json.dumps(journal, indent=2))
        os.replace(written, journal_path)


DECK_STAGES = (("1", "Read the run files", "[]"), ("2", "Draw the deck", "['1']"), ("3", "Document the deck", "['2']"))


def synthetic_plan(stages: tuple[tuple[str, str, str], ...] = DECK_STAGES) -> str:
    """A version-2 plan of `stages`, each its id, title and the YAML list of the stages it depends on."""
    lines = ["downbeat: 2", f"name: {PLAN_NAME}", "objective: >-", "  A synthetic live run the deck smoke draws.", "stages:"]
    for stage_id, title, depends_on in stages:
        lines += [f"  - id: '{stage_id}'", f"    title: {title}", f"    dependsOn: {depends_on}", "    files: []"]
    return "\n".join(lines) + "\n"


def stage_entry(ordinal: int, status: str, request_id: str | None = None) -> dict[str, object]:
    is_done = status in ("passed", "merged")
    review = {"rounds": 0, "status": "passed" if is_done else "review", "reviewers": [], "open": [], "notes": [], "reason": ""}
    entry: dict[str, object] = {"ordinal": ordinal, "status": status, "generation": 0, "implementationDone": is_done, "checksPassed": is_done, "review": review}
    if request_id:
        entry["requestId"] = request_id
    return entry


def create_project(root: Path, is_awaiting_merge: bool = False) -> Project:
    """A git checkout holding one version-2 run of three stages: live, the second with a running implementer, or every stage passed and awaiting merge."""
    run_id = f"{PLAN_NAME}-{secrets.token_hex(6)}"
    run_dir = root / ".downbeat" / "runs" / run_id
    (run_dir / "requests").mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    (run_dir / "plan.yaml").write_text(synthetic_plan())
    journal: dict[str, object] = {
        "version": 2, "storage": "runs", "id": run_id, "planHash": secrets.token_hex(32),
        "repository": str(root), "numberedStages": True, "concurrency": 2, "receipts": [], "events": [],
    }
    if is_awaiting_merge:
        journal.update({"status": "awaiting-merge", "active": {}, "stages": {"1": stage_entry(1, "merged"), "2": stage_entry(2, "passed"), "3": stage_entry(3, "passed")}})
    else:
        request_id = secrets.token_hex(16)
        journal.update({"status": "running", "active": {"2": "implementer"}, "stages": {"1": stage_entry(1, "merged"), "2": stage_entry(2, "running", request_id), "3": stage_entry(3, "pending")}})
        request = {"id": request_id, "dispatch": {"role": "implementer", "controller": {"runDir": str(run_dir), "stage": "2", "round": 0, "generation": 0}, "prompt": "ROLE: implementer"}}
        (run_dir / "requests" / f"{request_id}.json").write_text(json.dumps(request))
        (run_dir / "requests" / f"{request_id}.json.started").write_text(str(int(time.time() * 1000)))
    (run_dir / "run.json").write_text(json.dumps(journal, indent=2))
    return Project(root=root, run_id=run_id)


class TranscriptWriter:
    """A Claude Code session file built by hand: each entry names the one before it, as `claude --resume` reads them."""

    def __init__(self, cwd: Path, version: str) -> None:
        self.cwd = cwd
        self.version = version
        self.session_id = str(uuid.uuid4())
        self.entries: list[dict[str, object]] = []
        self.parent: str | None = None
        self.clock = time.time() - 3600

    def _entry(self, entry_type: str, message: dict[str, object], **extra: object) -> str:
        self.clock += 2
        entry_id = str(uuid.uuid4())
        timestamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(self.clock)) + ".000Z"
        self.entries.append({
            "parentUuid": self.parent, "isSidechain": False, "userType": "external", "cwd": str(self.cwd), "sessionId": self.session_id,
            "version": self.version, "gitBranch": "", "entrypoint": "cli", "type": entry_type, "message": message, "uuid": entry_id,
            "timestamp": timestamp, **extra,
        })
        self.parent = entry_id
        return entry_id

    def user_text(self, text: str) -> None:
        self._entry("user", {"role": "user", "content": text})

    def _assistant(self, content: list[dict[str, object]], stop_reason: str) -> str:
        usage = {"input_tokens": 10, "output_tokens": 10, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
        message = {"id": f"msg_{secrets.token_hex(12)}", "type": "message", "role": "assistant", "model": TRANSCRIPT_MODEL, "content": content, "stop_reason": stop_reason, "stop_sequence": None, "usage": usage}
        return self._entry("assistant", message, requestId=f"req_{secrets.token_hex(12)}")

    def assistant_text(self, text: str) -> None:
        self._assistant([{"type": "text", "text": text}], "end_turn")

    def tool_call(self, tool: str, tool_input: dict[str, object], result_text: str, result: object, is_error: bool = False) -> str:
        """A tool call and its result; returns the call's tool_use_id."""
        tool_use_id = f"toolu_{secrets.token_hex(12)}"
        call_uuid = self._assistant([{"type": "tool_use", "id": tool_use_id, "name": tool, "input": tool_input}], "tool_use")
        content = [{"tool_use_id": tool_use_id, "type": "tool_result", "content": result_text, "is_error": is_error}]
        self._entry("user", {"role": "user", "content": content}, toolUseResult=result, sourceToolAssistantUUID=call_uuid)
        return tool_use_id

    def bash(self, command: str, stdout: str) -> str:
        return self.tool_call("Bash", {"command": command, "description": "Advance the Downbeat run"}, stdout, {"stdout": stdout, "stderr": "", "interrupted": False, "isImage": False, "noOutputExpected": False})

    def failed_bash(self, command: str, stderr: str) -> str:
        output = f"Error: Exit code 1\n{stderr}"
        return self.tool_call("Bash", {"command": command, "description": "Read the Downbeat run's status"}, output, output, is_error=True)

    def workflow_completion(self, tool_use_id: str, task_id: str, output_file: Path) -> None:
        summary = f'Dynamic workflow "{WORKFLOW_DESCRIPTION}" completed'
        content = (
            f"<task-notification>\n<task-id>{task_id}</task-id>\n<tool-use-id>{tool_use_id}</tool-use-id>\n<output-file>{output_file}</output-file>\n"
            f"<status>completed</status>\n<summary>{summary}</summary>\n<result>{{\"status\":\"advanced\"}}</result>\n"
            "<usage>total_tokens: 1200\ntool_uses: 3\nduration_ms: 65000</usage>\n</task-notification>"
        )
        self._entry("user", {"role": "user", "content": content}, origin={"kind": "task-notification"}, promptSource="system", turnOrigin="task_notification")

    def save(self, config_dir: Path) -> Path:
        """Writes the session where Claude Code keeps the project's sessions, every character of the folder outside [A-Za-z0-9] a dash."""
        folder = config_dir / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(self.cwd))
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{self.session_id}.jsonl"
        path.write_text("".join(json.dumps(entry) + "\n" for entry in self.entries))
        return path


@dataclass
class FoldTranscript:
    """A session file of one Downbeat turn and the plugin root its downbeat.ts commands name."""

    session_id: str
    path: Path
    plugin_root: str


def helper_command(plugin_root: str, subcommand: str, argument: str) -> str:
    return f"npx tsx {plugin_root}/scripts/downbeat.ts {subcommand} {argument}"


def fold_transcript(workspace: Workspace, plugin_root: str, version: str) -> FoldTranscript:
    """A /orchestrate turn over the workspace's run: downbeat.ts run, checkpoint, an errored status and a compound call,
    a Workflow launch and its completion, an edit of decisions.md and a write of resume-state.md."""
    project = workspace.project
    run_dir = str(project.run_dir)
    writer = TranscriptWriter(project.root, version)
    writer.user_text(f"/downbeat:orchestrate --resume {project.run_dir_relative}")
    writer.assistant_text("Resuming the deck-smoke run.")
    run_result = json.dumps({"quotaWarning": QUOTA_WARNING, "status": "running", "stages": {"2": {"status": "running"}}}, indent=1)
    writer.bash(helper_command(plugin_root, "run", run_dir), run_result)
    writer.assistant_text("Checkpointing the run.")
    writer.bash(helper_command(plugin_root, "checkpoint", run_dir), json.dumps({"mode": "mod", "status": "requested"}, indent=1))
    writer.assistant_text("Reading the run's status.")
    writer.failed_bash(helper_command(plugin_root, "status", run_dir), f"{ERRORED_STATUS_TEXT}\n")
    writer.assistant_text("Running the controller from the checkout.")
    writer.bash(f"cd {project.root} && {helper_command(plugin_root, 'run', run_dir)}", json.dumps({"status": COMPOUND_STATUS}, indent=1))
    writer.assistant_text("Launching the Workflow.")
    script_path = f"{run_dir}/workflow-{secrets.token_hex(6)}.js"
    task_id = f"w{secrets.token_hex(4)}"
    launch = {"status": "async_launched", "taskId": task_id, "taskType": "local_workflow", "workflowName": f"downbeat-{secrets.token_hex(6)}", "runId": project.run_id, "summary": "Workflow launched", "transcriptDir": f"{run_dir}/workflow", "scriptPath": script_path}
    workflow_id = writer.tool_call("Workflow", {"scriptPath": script_path}, "Workflow launched in the background.", launch)
    writer.assistant_text("The Workflow runs; waiting for its notification.")
    writer.workflow_completion(workflow_id, task_id, project.run_dir / "workflow" / "output.json")
    decisions = f"{run_dir}/decisions.md"
    edit_result = {"filePath": decisions, "oldString": "- none yet", "newString": DECISIONS_LINE, "originalFile": "# Decisions\n\n- none yet\n", "structuredPatch": [{"oldStart": 3, "oldLines": 1, "newStart": 3, "newLines": 1, "lines": ["-- none yet", f"+{DECISIONS_LINE}"]}], "userModified": False, "replaceAll": False}
    writer.tool_call("Edit", {"file_path": decisions, "old_string": "- none yet", "new_string": DECISIONS_LINE, "replace_all": False}, f"The file {decisions} has been updated.", edit_result)
    resume_state = f"{run_dir}/resume-state.md"
    writer.tool_call("Write", {"file_path": resume_state, "content": RESUME_STATE_TEXT}, f"File created successfully at: {resume_state}", {"type": "create", "filePath": resume_state, "content": RESUME_STATE_TEXT, "structuredPatch": []})
    writer.assistant_text(CLOSING_PROSE)
    (project.run_dir / "decisions.md").write_text(f"# Decisions\n\n{DECISIONS_LINE}\n")
    (project.run_dir / "resume-state.md").write_text(RESUME_STATE_TEXT)
    return FoldTranscript(writer.session_id, writer.save(workspace.config_dir), plugin_root)


class EnvironmentBlock(Exception):
    """Claude Code started without loading the plugin's hooks module: nothing about the deck was tested."""


class ScenarioFailure(Exception):
    pass


@dataclass
class Workspace:
    """A session's private profile, home, project and evidence paths, all under the smoke's temporary directory."""

    name: str
    config_dir: Path
    home: Path
    project: Project
    evidence: Path

    @property
    def debug_log(self) -> Path:
        return self.evidence / f"{self.name}.debug.log"

    def debug_text(self) -> str:
        return self.debug_log.read_text(errors="replace") if self.debug_log.exists() else ""

    def session_id(self, install_name: str) -> str | None:
        """The session id read from the checkpoint heartbeat the install writes, `<sid>.<install>.mod.json`."""
        sessions = self.config_dir / "downbeat" / "sessions"
        suffix = f".{install_name}.mod.json"
        found = sorted(path.name[: -len(suffix)] for path in sessions.glob(f"*{suffix}")) if sessions.exists() else []
        return found[0] if found else None


@dataclass
class Outcome:
    scenario: str
    title: str
    is_passed: bool
    detail: str
    evidence: list[Path] = field(default_factory=list)


def composer_text(screen: Screen) -> str:
    """What the prompt box holds: the bottom-most line that starts with the prompt mark."""
    for line in reversed(screen.lines()):
        if line.startswith("❯"):
            return line[1:].strip()
    return ""


def submitted_prompts(screen: Screen) -> list[str]:
    """The prompts the transcript shows as sent: every line that starts with the prompt mark except the prompt box."""
    marked = [line for line in screen.lines() if line.startswith("❯")]
    return marked[:-1]


def pane_open_lines(debug_text: str, plugin_name: str | None = None) -> list[str]:
    plugin = re.escape(plugin_name) if plugin_name else r"\S+"
    return re.findall(rf"ui\.open {plugin} {PANE_ID} \([^)]*\): [^\n]*", debug_text)


def command_runs(debug_text: str, module_id: str) -> int:
    return len(re.findall(rf"hooks module [^\n]*\b{re.escape(module_id)}\b[^\n]* command\.run settled", debug_text))


def deck_body_columns(screen: Screen) -> int | None:
    """The docked deck's body width: from the column after the dock's frame edge to the screen's right edge."""
    found = screen.find("DOWNBEAT")
    if found is None:
        return None
    row, column = found
    if column == 0 or screen.cells[row][column - 1] != "│":
        return None
    return screen.columns - column


ALIAS_COMMAND = """---
description: The owner's user-level /orchestrate alias, as the deck smoke tests it.
---

Say that the deck smoke ran the /orchestrate alias.
"""


class Smoke:
    """Runs every scenario, each in fresh sessions, and keeps their evidence."""

    def __init__(self, claude: Path, root: Path, version: str) -> None:
        self.claude = claude
        self.version = version
        self.root = root
        self.evidence = root / "evidence"
        self.work = root / "work"
        self.evidence.mkdir(parents=True)
        self.work.mkdir()
        self.plugin = copy_plugin(self.work / "plugin")
        self.sessions: list[ClaudeSession] = []
        self.outcomes: list[Outcome] = []
        self.deadline = time.monotonic() + TOTAL_SECONDS

    def workspace(self, name: str, is_awaiting_merge: bool = False) -> Workspace:
        place = self.work / name
        workspace = Workspace(name, place / "config", place / "home", create_project(place / "project", is_awaiting_merge), self.evidence)
        seed_profile(workspace.config_dir, workspace.home)
        return workspace

    def workers_workspace(self, name: str, dispatches: tuple[tuple[str, str], ...]) -> tuple[Workspace, list[WorkerDispatch]]:
        """A workspace whose run holds a request file per dispatch and whose profile defines the stand-in worker agents."""
        place = self.work / name
        project, requests = create_workers_project(place / "project", dispatches)
        workspace = Workspace(name, place / "config", place / "home", project, self.evidence)
        seed_profile(workspace.config_dir, workspace.home)
        write_worker_agents(workspace.config_dir, project.run_dir)
        return workspace, requests

    def skills_folder_install(self, workspace: Workspace) -> Path:
        return renamed_install(self.plugin, workspace.config_dir / "skills" / SECOND_INSTALL, SECOND_INSTALL)

    def launch(self, workspace: Workspace, size: tuple[int, int], module_ids: list[str], plugin_dirs: list[Path], plugin_configs: dict[str, object] | None = None, is_fullscreen: bool = True, resumed_session: str | None = None, api_base_url: str = UNREACHABLE_API, permissions: list[str] | None = None) -> ClaudeSession:
        """Starts claude in the workspace, in the fullscreen renderer or the classic one, resuming a session file when
        named, against the API at `api_base_url` with the tools `permissions` allows, and waits for the run to show."""
        settings: dict[str, object] = {"tui": "fullscreen" if is_fullscreen else "default"}
        if plugin_configs:
            settings["pluginConfigs"] = plugin_configs
        if permissions:
            settings["permissions"] = {"allow": permissions}
        command = [str(self.claude)]
        for plugin_dir in plugin_dirs:
            command += ["--plugin-dir", str(plugin_dir)]
        command += ["--setting-sources", "user,local", "--settings", json.dumps(settings), "--debug-file", str(workspace.debug_log)]
        if resumed_session:
            command += ["--resume", resumed_session]
        columns, rows = size
        session = ClaudeSession(workspace.name, command, isolated_environment(workspace.config_dir, workspace.home, api_base_url), workspace.project.root, columns, rows, self.evidence)
        self.sessions.append(session)
        session.start()
        accept_workspace_trust(session)
        for module_id in module_ids:
            wait_for_module(session, workspace, module_id)
        session.wait_for(lambda: is_run_shown(session.screen))
        return session

    def run(self, scenario: str, title: str, body: Callable[[], tuple[str, list[Path]]]) -> None:
        if time.monotonic() > self.deadline:
            self.record(Outcome(scenario, title, False, "the smoke's time budget was spent before this scenario"))
            return
        try:
            detail, evidence = body()
            outcome = Outcome(scenario, title, True, detail, evidence)
        except EnvironmentBlock as block:
            outcome = Outcome(scenario, title, False, str(block), [self.evidence])
        except ScenarioFailure as failure:
            detail, evidence = failure.args
            outcome = Outcome(scenario, title, False, detail, evidence)
        self.record(outcome)

    def record(self, outcome: Outcome) -> None:
        self.outcomes.append(outcome)
        verdict = "PASS" if outcome.is_passed else "FAIL"
        print(f"{verdict} {outcome.scenario} {outcome.title}: {outcome.detail}", flush=True)
        for path in outcome.evidence:
            print(f"     evidence: {path}", flush=True)

    def stop_all(self) -> None:
        """Stops every session still running, keeping its last screen."""
        for session in self.sessions:
            if session.fd < 0:
                continue
            session.save_screen()
            session.stop()


def wait_for_module(session: ClaudeSession, workspace: Workspace, module_id: str) -> None:
    """Waits for the module's load line: a module that threw is the deck's failure, one never loaded the environment's."""
    loaded = f"hooks module {module_id} loaded"
    failed = re.compile(rf"hooks module {re.escape(module_id)} failed to load: ([^\n]*)")
    refused = re.compile(rf"hooks module {re.escape(module_id)} not loaded: ([^\n]*)")
    session.wait_for(lambda: loaded in workspace.debug_text() or bool(failed.search(workspace.debug_text()) or refused.search(workspace.debug_text())), STARTUP_SECONDS)
    debug_text = workspace.debug_text()
    failure = failed.search(debug_text)
    if failure:
        raise ScenarioFailure(f"the hooks module {module_id} failed to load: {failure.group(1)}", [workspace.debug_log])
    if loaded in debug_text:
        return
    refusal = refused.search(debug_text)
    reason = refusal.group(1) if refusal else f"no '{loaded}' line"
    raise EnvironmentBlock(f"{ENVIRONMENT_BLOCK}: {reason}; see {workspace.debug_log}")


def accept_workspace_trust(session: ClaudeSession) -> None:
    """Moves the trust prompt from its default `No, exit` to `Yes` and confirms it; hooks modules load only after."""
    if not session.wait_for(lambda: "❯No" in session.screen.compact_text() and "Itrustthisfolder" in session.screen.compact_text(), STARTUP_SECONDS):
        raise EnvironmentBlock(f"environment: claude drew no workspace trust prompt; screen in {session.save_screen()}")
    for _ in range(TRUST_ATTEMPTS):
        session.write("\x1b[B")
        if session.wait_for(lambda: "❯Yes" in session.screen.compact_text(), 2):
            break
    else:
        raise EnvironmentBlock(f"environment: the trust prompt did not move to Yes; screen in {session.save_screen()}")
    session.write("\r")
    session.wait_for(lambda: "Itrustthisfolder" not in session.screen.compact_text())


def expect(is_true: bool, detail: str, evidence: list[Path]) -> None:
    if not is_true:
        raise ScenarioFailure(detail, evidence)


def submit(session: ClaudeSession, text: str) -> None:
    session.type_keys(text)
    session.pump(0.4)
    session.write("\r")


def band_rows(screen: Screen) -> list[str]:
    """The band's run rows on screen: the wordmark, the plan name and, at the row's right end, the deck button."""
    return [line.strip() for line in screen.lines() if BAND_ROW.search(line)]


def progress_status_lines(screen: Screen) -> list[str]:
    """The plugin status lines that carry the run's progress, `<install>: downbeat <plan>: wave …`."""
    return [line.strip() for line in screen.lines() if f": downbeat {PLAN_NAME}: wave" in line]


def is_run_shown(screen: Screen) -> bool:
    """Whether the module scanned: the band row draws the run, or the status line does where no band row draws."""
    return bool(band_rows(screen) or progress_status_lines(screen))


def fold_lines(screen: Screen) -> list[str]:
    """The folded rows the transcript shows, scrolled-off classic rows included."""
    return [line.strip() for line in screen.history_lines() if FOLD_LINE.search(line)]


def has_engine_notification(screen: Screen) -> bool:
    """Whether the Workflow's completion notification is drawn the engine's way, its summary whole."""
    return any(ENGINE_NOTIFICATION in line for line in screen.history_lines())


def toast_raises(debug_text: str) -> list[str]:
    """The debug log's lines for toasts the engine drew: stacked in fullscreen, shown on the notification bar in classic."""
    return TOAST_RAISED.findall(debug_text)


def notifications_handled(debug_text: str) -> list[tuple[str, int]]:
    """The debug log's lines for the notifications the engine handled, as (plugin, characters), in order."""
    return [(plugin, int(characters)) for plugin, characters in NOTIFY_HANDLED.findall(debug_text)]


def is_blocked_toast_shown(screen: Screen) -> bool:
    return compact(BLOCKED_TOAST) in screen.compact_text()


def has_deck(session: ClaudeSession) -> bool:
    return f"DOWNBEAT{PLAN_NAME}" in session.screen.compact_text()


def capture(session: ClaudeSession, label: str) -> Path:
    path = session.screen_path.with_name(f"{session.name}-{label}.screen.txt")
    path.write_text(session.screen.text() + "\n")
    return path


def open_from_orchestrate(session: ClaudeSession, workspace: Workspace, typed: str, opener: str, columns: int) -> list[Path]:
    """Types an /orchestrate command and checks the deck opened docked, asked, without the keyboard."""
    submit(session, typed)
    placed = re.compile(rf"ui\.open {re.escape(opener)} {PANE_ID} \(asked, {columns} columns\): placed")
    session.wait_for(lambda: bool(placed.search(workspace.debug_text())) and has_deck(session))
    evidence = [capture(session, "docked"), workspace.debug_log]
    expect(bool(placed.search(workspace.debug_text())), f"no 'ui.open {opener} {PANE_ID} (asked, {columns} columns): placed' after {typed}", evidence)
    expect(has_deck(session), f"the screen shows no DOWNBEAT {PLAN_NAME} header after {typed}", evidence)
    return evidence


def check_body_columns(session: ClaudeSession, expected: int, evidence: list[Path]) -> None:
    measured = deck_body_columns(session.screen)
    expect(measured == expected, f"the docked deck has {measured} body columns, not {expected}", evidence)


def check_prompt_keeps_keyboard(session: ClaudeSession, evidence: list[Path]) -> None:
    session.type_keys("z")
    session.wait_for(lambda: composer_text(session.screen) == "z", 5)
    expect(composer_text(session.screen) == "z", f"a typed letter did not reach the prompt (it holds {composer_text(session.screen)!r})", evidence)
    session.write("\x7f")
    session.wait_for(lambda: composer_text(session.screen) == "", 5)


def scenarios_at_130(smoke: Smoke) -> None:
    """a, c, c2 and q share one 130x40 session: auto-open, then keys and clicks, the resume fill, then a queued question."""
    workspace = smoke.workspace("deck-130x40")
    holder: dict[str, ClaudeSession] = {}

    def auto_open() -> tuple[str, list[Path]]:
        holder["session"] = session = smoke.launch(workspace, (130, 40), ["downbeat@inline"], [smoke.plugin])
        evidence = open_from_orchestrate(session, workspace, "/downbeat:orchestrate", "downbeat", 130)
        check_body_columns(session, DOCKED_BODY_COLUMNS[130], evidence)
        check_prompt_keeps_keyboard(session, evidence)
        return f"asked and placed, docked with {DOCKED_BODY_COLUMNS[130]} body columns, the prompt kept the keyboard, DOWNBEAT {PLAN_NAME} drawn", evidence

    def keys_and_clicks() -> tuple[str, list[Path]]:
        session = session_or_skip(holder)
        submit(session, "/downbeat-deck")
        session.wait_for(lambda: "Downbeatdeckopened" in session.screen.compact_text())
        evidence = [capture(session, "focused"), workspace.debug_log]
        expect("Downbeatdeckopened" in session.screen.compact_text(), "/downbeat-deck did not answer 'Downbeat deck opened.'", evidence)
        press_tab(session, "6", "6:[Runs", "runs-key", evidence)
        press_tab(session, "1", "1:[Run]", "run-key", evidence)
        runs_label = session.screen.find("6: Runs")
        if runs_label is None:
            raise ScenarioFailure("the Run tab's tab bar shows no '6: Runs' label to click", evidence)
        session.click(runs_label[0], runs_label[1] + 3)
        session.wait_for(lambda: "6:[Runs" in session.screen.compact_text(), 5)
        evidence.append(capture(session, "runs-click"))
        expect("6:[Runs" in session.screen.compact_text(), f"a click on the Runs label at row {runs_label[0]}, column {runs_label[1] + 3} did not switch tabs", evidence)
        session.write("x")
        session.wait_for(lambda: "DOWNBEAT" not in session.screen.compact_text(), 5)
        evidence.append(capture(session, "closed"))
        expect("DOWNBEAT" not in session.screen.compact_text(), "x did not close the deck", evidence)
        return "6 drew the Runs tab, 1 the Run tab, a click on Runs switched tabs, x closed the deck", evidence

    def resume_fill() -> tuple[str, list[Path]]:
        session = session_or_skip(holder)
        expected = f"/downbeat:orchestrate --resume {workspace.project.run_dir_relative}"
        submit(session, "/downbeat-deck")
        session.wait_for(lambda: has_deck(session) and composer_text(session.screen) == "")
        session.pump(1)
        turns_before = session.screen.compact_text().count("APIError")
        session.write("s")
        session.wait_for(lambda: composer_text(session.screen) == expected or is_fill_refused(session), 5)
        session.pump(SETTLE_SECONDS)
        evidence = [capture(session, "resume-fill"), workspace.debug_log]
        expect(not is_fill_refused(session), f"{FILL_REFUSED}: the deck drew the dialog refusal notice", evidence)
        expect(composer_text(session.screen) == expected, f"the prompt holds {composer_text(session.screen)!r}, not {expected!r}", evidence)
        is_submitted = any("--resume" in line for line in submitted_prompts(session.screen))
        expect(not is_submitted and session.screen.compact_text().count("APIError") == turns_before, "a turn started after the fill", evidence)
        expect("Notfilled" not in session.screen.compact_text(), "the deck drew a refusal notice", evidence)
        return f"the prompt holds {expected!r}, no turn started, no refusal notice", evidence

    def question_answer() -> tuple[str, list[Path]]:
        session = session_or_skip(holder)
        expected = f"Answer to Q1 of {workspace.project.run_id}:"
        clear_prompt(session)
        evidence = [capture(session, "question-empty-prompt"), workspace.debug_log]
        expect(composer_text(session.screen) == "", f"the prompt still holds {composer_text(session.screen)!r} before the question is queued", evidence)
        runs_before = command_runs(workspace.debug_text(), "downbeat@inline")
        submit(session, "/downbeat-deck")
        session.wait_for(lambda: command_runs(workspace.debug_text(), "downbeat@inline") > runs_before and composer_text(session.screen) == "")
        session.pump(1)
        toasts_before = len(toast_raises(workspace.debug_text()))
        notifications_before = len(notifications_handled(workspace.debug_text()))
        write_questions(workspace.project)
        written_at = time.monotonic()
        is_toasted = session.wait_for(lambda: is_question_toast_shown(session.screen), 3 * PANE_SCAN_SECONDS)
        toasted_after = time.monotonic() - written_at
        evidence.append(capture(session, "question-toast"))
        expect(is_toasted, f"no toast showing {QUESTION_TOAST!r} within {3 * PANE_SCAN_SECONDS} s of writing questions.md", evidence)
        raised = toast_raises(workspace.debug_text())[toasts_before:]
        expect(len(raised) == 1, f"the debug log shows {len(raised)} toasts after questions.md was written, not one: {raised}", evidence)
        expect(f"$.ui.toast (downbeat): {QUESTION_TOAST_TEXT}" in workspace.debug_text(), f"no toast worded {QUESTION_TOAST_TEXT!r} in the debug log", evidence)
        session.wait_for(lambda: len(notifications_handled(workspace.debug_text())) > notifications_before, 5)
        notified = notifications_handled(workspace.debug_text())[notifications_before:]
        expected_notification = ("downbeat", len(QUESTION_TOAST_TEXT))
        expect(notified == [expected_notification], f"the debug log shows the notifications {notified} after questions.md was written, not one {expected_notification}", evidence)
        turns_before = session.screen.compact_text().count("APIError")
        press_tab(session, "7", "7:[Qs", "questions-key", evidence)
        session.wait_for(lambda: "ReplytoQ1" in session.screen.compact_text() and REDACTED_MARK in session.screen.text() and QUESTION_LINK_DRAWN in session.screen.text(), 5)
        evidence.append(capture(session, "questions-tab"))
        expect("ReplytoQ1" in session.screen.compact_text(), "the Questions tab draws no Reply to Q1 row", evidence)
        expect(REDACTED_MARK in session.screen.text(), f"the Questions tab draws no {REDACTED_MARK} where questions.md holds a password", evidence)
        expect(QUESTION_SECRET not in session.screen.text(), f"the Questions tab draws {QUESTION_SECRET!r}", evidence)
        expect(is_drawn_as_lines(session.screen), f"the Questions tab draws questions.md otherwise than as its lines: {QUESTIONS_HEADING!r}, a blank row, then {QUESTION_HEADING!r}", evidence)
        expect(QUESTION_LINK_DRAWN in session.screen.text(), f"the Questions tab draws no {QUESTION_LINK_DRAWN!r} where questions.md holds {QUESTION_LINK!r}", evidence)
        expect(QUESTION_URL not in session.screen.text(), f"the Questions tab draws {QUESTION_URL!r} working", evidence)
        session.write("a")
        session.wait_for(lambda: composer_text(session.screen) == expected or is_fill_refused(session), 5)
        session.pump(SETTLE_SECONDS)
        evidence.append(capture(session, "answer-fill"))
        expect(not is_fill_refused(session), f"{FILL_REFUSED}: the deck drew the dialog refusal notice", evidence)
        expect(composer_text(session.screen) == expected, f"the prompt holds {composer_text(session.screen)!r}, not {expected!r}", evidence)
        is_submitted = any("Answer to" in line for line in submitted_prompts(session.screen))
        expect(not is_submitted and session.screen.compact_text().count("APIError") == turns_before, "a turn started after the fill", evidence)
        expect("Notfilled" not in session.screen.compact_text(), "the deck drew a refusal notice", evidence)
        return f"one toast {QUESTION_TOAST_TEXT!r} {toasted_after:.0f} s after the write and one notification of {notified[0][1]} characters, 7 drew Reply to Q1 and questions.md as its lines with {REDACTED_MARK}, no {QUESTION_SECRET!r} and {QUESTION_LINK_DRAWN!r}, a filled {expected!r}, no turn started, no refusal notice", evidence

    smoke.run("a", "auto-open at 130x40", auto_open)
    smoke.run("c", "keys and clicks reach the focused deck", keys_and_clicks)
    smoke.run("c2", "s fills the prompt with the resume command", resume_fill)
    smoke.run("q", "a queued question toasts once, 7 draws it redacted, and a fills the answer", question_answer)


def session_or_skip(holder: dict[str, ClaudeSession]) -> ClaudeSession:
    session = holder.get("session")
    if session is None:
        raise ScenarioFailure("the session this scenario shares did not start", [])
    return session


def press_tab(session: ClaudeSession, key: str, drawn: str, label: str, evidence: list[Path]) -> None:
    session.write(key)
    session.wait_for(lambda: drawn in session.screen.compact_text(), 5)
    evidence.append(capture(session, label))
    expect(drawn in session.screen.compact_text(), f"pressing {key} did not draw {drawn!r}", evidence)


def is_drawn_as_lines(screen: Screen) -> bool:
    """Whether the screen draws questions.md's two headings as written, their `#` marks kept, one blank row apart."""
    rows = screen.lines()
    heading = next((index for index, row in enumerate(rows) if QUESTIONS_HEADING in row), None)
    question = next((index for index, row in enumerate(rows) if QUESTION_HEADING in row), None)
    return heading is not None and question is not None and question - heading == 2


def is_fill_refused(session: ClaudeSession) -> bool:
    return "thepromptisbehindadialog" in session.screen.compact_text() or "adialogholdstheprompt" in session.screen.compact_text()


def clear_prompt(session: ClaudeSession) -> None:
    """Gives the keys back to the prompt with Esc and deletes what the prompt holds, a character at a time."""
    session.write("\x1b")
    session.pump(0.5)
    for _ in range(PROMPT_CLEAR_MOST_KEYS):
        if composer_text(session.screen) == "":
            return
        session.type_keys("\x7f")


def write_questions(project: Project) -> None:
    """Writes questions.md into the run directory whole, as one rename, so no scan reads it half written."""
    written = project.run_dir / "questions.md.tmp"
    written.write_text(QUESTIONS_TEXT)
    os.replace(written, project.run_dir / "questions.md")


def is_question_toast_shown(screen: Screen) -> bool:
    return compact(QUESTION_TOAST) in screen.compact_text()


def scenario_at_160(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace = smoke.workspace("deck-160x45")
    session = smoke.launch(workspace, (160, 45), ["downbeat@inline"], [smoke.plugin])
    evidence = open_from_orchestrate(session, workspace, "/downbeat:orchestrate", "downbeat", 160)
    check_body_columns(session, DOCKED_BODY_COLUMNS[160], evidence)
    return f"asked and placed, docked with {DOCKED_BODY_COLUMNS[160]} body columns", evidence


def detail_box_rows(screen: Screen) -> list[str] | None:
    """The rows of the inline box Claude Code draws the detail pane in, inside its borders and below its tab row, which
    names `Downbeat › `; None while no such box is drawn."""
    lines = screen.lines()
    tab_row = next((index for index, line in enumerate(lines) if line.startswith("│") and DETAIL_TITLE in compact(line)), None)
    if tab_row is None:
        return None
    bottom = next((index for index in range(tab_row + 1, len(lines)) if lines[index].startswith("╰")), None)
    if bottom is None:
        return None
    return [line.strip().removeprefix("│").removesuffix("│").strip() for line in lines[tab_row + 1:bottom]]


def is_rule_row(row: str) -> bool:
    return bool(row) and set(row) == {"─"}


def scenario_detail_classic(smoke: Smoke, rows: int) -> tuple[str, list[Path]]:
    """In the classic renderer `o` on the deck's Run tab opens the running stage in the detail pane inline above the
    prompt, which asks for DETAIL_FULL_ROWS rows and picks its layout from the rows Claude Code grants: granted that
    many it draws the full layout, under its rule and in panels, else the mini of at most DETAIL_MINI_MOST_ROWS rows
    whose last body row says a taller pane shows the rows it leaves out. Which one drew records the grant."""
    workspace = smoke.workspace(f"detail-classic-{rows}")
    session = smoke.launch(workspace, (DETAIL_CLASSIC_COLUMNS, rows), ["downbeat@inline"], [smoke.plugin], is_fullscreen=False)
    submit(session, "/downbeat-deck")
    session.wait_for(lambda: has_deck(session) and "Downbeatdeckopened" in session.screen.compact_text())
    evidence = [capture(session, "deck"), workspace.debug_log]
    expect(has_deck(session), "/downbeat-deck drew no deck", evidence)
    session.write("o")
    session.wait_for(lambda: bool(detail_open_lines(workspace.debug_text())) and detail_box_rows(session.screen) is not None)
    session.pump(SETTLE_SECONDS)
    evidence.append(capture(session, "detail"))
    opened = detail_open_lines(workspace.debug_text())
    expect(any(line.endswith(": placed") for line in opened), f"o placed no {DETAIL_PANE_ID} pane: {opened}", evidence)
    body = detail_box_rows(session.screen)
    if body is None:
        raise ScenarioFailure(f"the screen shows no inline box with a {DETAIL_TITLE!r} tab", evidence)
    expect(f"{DETAIL_TITLE}2" in session.screen.compact_text(), "the detail pane does not show stage 2, the running stage, after o", evidence)
    hints = [row for row in body if DETAIL_MINI_HINT.search(row)]
    if any(is_rule_row(row) for row in body):
        expect(not hints and any(row.startswith("╭ BRIEF") for row in body), f"the pane drew its rule but not the full layout's BRIEF panel alone: {body}", evidence)
        drawn = f"the full layout in {len(body)} rows, so Claude Code granted it at least {DETAIL_FULL_ROWS}"
    else:
        expect(len(hints) == 1 and len(body) <= DETAIL_MINI_MOST_ROWS, f"the pane drew neither the full layout nor the mini with its hint row: {body}", evidence)
        drawn = f"the mini in {len(body)} rows, ending {hints[0]!r}, so Claude Code granted it fewer than {DETAIL_FULL_ROWS}"
    return f"o opened stage 2 inline ({opened[-1]}); in the {rows}-row terminal the pane drew {drawn}", evidence


def scenario_detail_docked(smoke: Smoke) -> tuple[str, list[Path]]:
    """In fullscreen at DETAIL_DOCKED_SIZE, with the deck docked and holding the keyboard, `o` opens the running stage in
    the detail pane asked and placed, though 130 columns are below the 144 an unasked pane needs, and the pane then
    holds the keyboard: `2` draws its Review sub-tab, not the deck's Workers tab."""
    columns, rows = DETAIL_DOCKED_SIZE
    workspace = smoke.workspace(f"detail-docked-{columns}x{rows}")
    session = smoke.launch(workspace, DETAIL_DOCKED_SIZE, ["downbeat@inline"], [smoke.plugin])
    submit(session, "/downbeat-deck")
    session.wait_for(lambda: has_deck(session) and "Downbeatdeckopened" in session.screen.compact_text())
    evidence = [capture(session, "deck"), workspace.debug_log]
    expect("Downbeatdeckopened." in session.screen.compact_text(), "/downbeat-deck did not answer 'Downbeat deck opened.': the deck does not hold the keyboard", evidence)
    session.write("o")
    placed = re.compile(rf"ui\.open downbeat {DETAIL_PANE_ID} \(asked, {columns} columns\): placed")
    session.wait_for(lambda: bool(placed.search(workspace.debug_text())) and f"{DETAIL_TITLE}2" in session.screen.compact_text())
    session.pump(SETTLE_SECONDS)
    evidence.append(capture(session, "detail"))
    opened = detail_open_lines(workspace.debug_text())
    expect(bool(placed.search(workspace.debug_text())), f"no 'ui.open downbeat {DETAIL_PANE_ID} (asked, {columns} columns): placed' after o: {opened}", evidence)
    expect("detail open waits" not in workspace.debug_text(), "the detail pane's open waited unplaced", evidence)
    expect(f"{DETAIL_TITLE}2" in session.screen.compact_text(), "the detail pane does not show stage 2, the running stage, after o", evidence)
    session.write("2")
    session.wait_for(lambda: "2:[Rev" in session.screen.compact_text(), 5)
    evidence.append(capture(session, "detail-review"))
    expect("2:[Rev" in session.screen.compact_text(), "2 did not draw the detail pane's Review sub-tab: the pane does not hold the keyboard", evidence)
    return f"o opened stage 2 beside the docked deck ({placed.search(workspace.debug_text()).group(0)}), and 2 drew its Review sub-tab", evidence


def expect_nothing_opens(session: ClaudeSession, workspace: Workspace, typed: str, module_id: str) -> list[Path]:
    """Types an /orchestrate command, waits for the module's command.run hook to settle, and checks no deck opened."""
    runs_before = command_runs(workspace.debug_text(), module_id)
    submit(session, typed)
    session.wait_for(lambda: command_runs(workspace.debug_text(), module_id) > runs_before)
    session.pump(SETTLE_SECONDS)
    evidence = [capture(session, "after-orchestrate"), workspace.debug_log]
    expect(command_runs(workspace.debug_text(), module_id) > runs_before, f"{module_id}'s command.run hook never settled for {typed}", evidence)
    opened = pane_open_lines(workspace.debug_text())
    expect(not opened, f"{typed} opened the deck: {opened}", evidence)
    expect("DOWNBEAT" not in session.screen.compact_text(), f"a deck is drawn after {typed}", evidence)
    return evidence


def scenario_too_narrow(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace = smoke.workspace("deck-100x40")
    session = smoke.launch(workspace, (100, 40), ["downbeat@inline"], [smoke.plugin])
    evidence = expect_nothing_opens(session, workspace, "/downbeat:orchestrate", "downbeat@inline")
    return f"no 'ui.open … {PANE_ID}' line and no pane below the 110-column dock threshold", evidence


def scenario_alias(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace = smoke.workspace("deck-alias")
    commands = workspace.config_dir / "commands"
    commands.mkdir(parents=True)
    (commands / "orchestrate.md").write_text(ALIAS_COMMAND)
    session = smoke.launch(workspace, (130, 40), ["downbeat@inline"], [smoke.plugin])
    evidence = open_from_orchestrate(session, workspace, "/orchestrate", "downbeat", 130)
    return "the user-level /orchestrate alias opened the deck, asked and placed", evidence


def scenario_two_installs(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace = smoke.workspace("deck-two-installs")
    smoke.skills_folder_install(workspace)
    session = smoke.launch(workspace, (130, 40), ["downbeat@inline", f"{SECOND_INSTALL}@skills-dir"], [smoke.plugin])
    session.wait_for(lambda: len(band_rows(session.screen)) == 1 and all(line.startswith(f"{SECOND_INSTALL}:") for line in progress_status_lines(session.screen)))
    session.pump(SETTLE_SECONDS)
    evidence = [capture(session, "ready"), workspace.debug_log]
    status_lines = progress_status_lines(session.screen)
    expect(all(line.startswith(f"{SECOND_INSTALL}:") for line in status_lines), f"the progress status lines are {status_lines}: downbeat, which does not draw, shows one", evidence)
    bands = band_rows(session.screen)
    expect(len(bands) == 1, f"the band draws {len(bands)} run rows, not one: {bands}", evidence)
    downbeat_command = registered_command(workspace.debug_text(), "downbeat")
    expect(downbeat_command is not None, "downbeat registered neither /downbeat-deck nor /downbeat-runs", evidence)
    submit(session, f"/{downbeat_command}")
    reply = f"Downbeatdeckisdrawnby{SECOND_INSTALL}"
    session.wait_for(lambda: reply in session.screen.compact_text())
    evidence.append(capture(session, "downbeat-reply"))
    expect(reply in session.screen.compact_text(), f"downbeat's /{downbeat_command} reply does not name {SECOND_INSTALL}", evidence)
    session_id = workspace.session_id("downbeat")
    claims = {name: claimed_sessions(workspace.config_dir, name) for name in ("downbeat", SECOND_INSTALL)}
    expect(session_id is not None and all(session_id in sessions for sessions in claims.values()), f"claim files for session {session_id}: {claims}", evidence)
    submit(session, "/downbeat:orchestrate")
    session.wait_for(lambda: bool(pane_open_lines(workspace.debug_text(), SECOND_INSTALL)) and has_deck(session))
    session.pump(SETTLE_SECONDS)
    evidence.append(capture(session, "deck"))
    expect(pane_open_lines(workspace.debug_text(), SECOND_INSTALL) != [], f"{SECOND_INSTALL} opened no deck for /downbeat:orchestrate", evidence)
    expect(pane_open_lines(workspace.debug_text(), "downbeat") == [], f"downbeat opened a deck too: {pane_open_lines(workspace.debug_text(), 'downbeat')}", evidence)
    decks = session.screen.compact_text().count(f"DOWNBEAT{PLAN_NAME}")
    expect(decks == 1, f"the screen draws {decks} decks, not one; the pane shows {pane_text(session.screen)!r}", evidence)
    return f"one band row, no status line of downbeat's, one deck drawn by {SECOND_INSTALL}, downbeat's /{downbeat_command} names {SECOND_INSTALL}, both claim files hold session {session_id}", evidence


def registered_command(debug_text: str, plugin_name: str) -> str | None:
    found = re.search(rf"\$\.command\.register \({re.escape(plugin_name)}\): /(downbeat-deck|downbeat-runs) listed", debug_text)
    return found.group(1) if found else None


def claimed_sessions(config_dir: Path, install_name: str) -> list[str]:
    path = config_dir / "downbeat-deck" / f"{install_name}.json"
    try:
        sessions = json.loads(path.read_text()).get("sessions", {})
    except (OSError, ValueError):
        return []
    return list(sessions) if isinstance(sessions, dict) else []


def pane_text(screen: Screen) -> str:
    """The text right of the dock's frame edge on the pane's first body row, where a drawing starts."""
    for line in screen.lines()[1:3]:
        if "│" in line:
            return line.split("│", 1)[1].strip()
    return ""


def deck_off(smoke: Smoke, workspace: Workspace, module_id: str, install_name: str, plugin_dirs: list[Path], plugin_root: Path, typed: str) -> tuple[str, list[Path]]:
    """With the install's deck option off, in a resumed Downbeat session: no band row and no fold while the status line
    carries the run, /orchestrate opens nothing, /downbeat-deck answers off, the heartbeat stays, and a blocked stage
    raises no toast and no notification."""
    transcript = fold_transcript(workspace, str(plugin_root), smoke.version)
    session = smoke.launch(workspace, (130, 40), [module_id], plugin_dirs, {module_id: {"options": {"deck": "off"}}}, resumed_session=transcript.session_id)
    session.wait_for(lambda: has_engine_notification(session.screen))
    evidence = [capture(session, "resumed"), workspace.debug_log]
    expect(has_engine_notification(session.screen), "the resumed session drew no Workflow notification, so the folds were not tested", evidence)
    expect(not fold_lines(session.screen), f"rows folded with the deck off: {fold_lines(session.screen)}", evidence)
    expect(not band_rows(session.screen), f"the band draws a run row with the deck off: {band_rows(session.screen)}", evidence)
    expect(bool(progress_status_lines(session.screen)), "the status line does not carry the run", evidence)
    evidence += expect_nothing_opens(session, workspace, typed, module_id)
    submit(session, "/downbeat-deck")
    session.wait_for(lambda: compact(OFF_LINE) in session.screen.compact_text())
    evidence.append(capture(session, "off-reply"))
    expect(compact(OFF_LINE) in session.screen.compact_text(), f"/downbeat-deck did not answer {OFF_LINE!r}", evidence)
    session_id = workspace.session_id(install_name)
    heartbeat = workspace.config_dir / "downbeat" / "sessions" / f"{session_id}.{install_name}.mod.json"
    expect(session_id is not None and heartbeat.is_file(), f"no checkpoint heartbeat {workspace.config_dir}/downbeat/sessions/<sid>.{install_name}.mod.json", evidence)
    expect_no_toast_for_blocked_stage(session, workspace, evidence)
    notified = notifications_handled(workspace.debug_text())
    expect(not notified, f"notifications were raised with the deck off: {notified}", evidence)
    loaded = re.search(rf"hooks module ({re.escape(install_name)}\S*) loaded", workspace.debug_text())
    plugin_id = loaded.group(1) if loaded else "?"
    return f"no band row, no fold, the status line carries the run; {typed} opened nothing, /downbeat-deck answered the off line, heartbeat {heartbeat.name} written, a blocked stage raised no toast and no notification; the debug log loads {plugin_id}", evidence


def expect_no_toast_for_blocked_stage(session: ClaudeSession, workspace: Workspace, evidence: list[Path]) -> None:
    """Blocks stage 2, waits for a scan to carry it to the status line, and checks that no toast was raised."""
    workspace.project.rewrite_run("blocked", {"2": "blocked"})
    session.wait_for(lambda: any("blockedat2" in compact(line) for line in progress_status_lines(session.screen)), SCAN_WAIT_SECONDS)
    session.pump(SETTLE_SECONDS)
    evidence.append(capture(session, "blocked"))
    expect(any("blockedat2" in compact(line) for line in progress_status_lines(session.screen)), "no scan carried the blocked stage to the status line", evidence)
    expect(not toast_raises(workspace.debug_text()), f"a toast was raised with the deck off: {toast_raises(workspace.debug_text())}", evidence)
    expect(not is_blocked_toast_shown(session.screen), "a blocked-stage toast is drawn with the deck off", evidence)


def scenario_deck_off(smoke: Smoke) -> tuple[str, list[Path]]:
    return deck_off(smoke, smoke.workspace("deck-off"), "downbeat@inline", "downbeat", [smoke.plugin], smoke.plugin, "/downbeat:orchestrate")


def scenario_owner_key(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace = smoke.workspace("deck-off-skills-dir")
    install = smoke.skills_folder_install(workspace)
    return deck_off(smoke, workspace, f"{SECOND_INSTALL}@skills-dir", SECOND_INSTALL, [], install, f"/{SECOND_INSTALL}:orchestrate")


def renderer_name(is_fullscreen: bool) -> str:
    return "fullscreen" if is_fullscreen else "classic"


def wait_for_band(session: ClaudeSession, workspace: Workspace) -> list[Path]:
    """Waits for the band's run row and checks that exactly one draws."""
    session.wait_for(lambda: bool(band_rows(session.screen)))
    evidence = [capture(session, "band"), workspace.debug_log]
    rows = band_rows(session.screen)
    expect(len(rows) == 1, f"the band draws {len(rows)} run rows, not one: {rows}", evidence)
    return evidence


def expect_status_line_retired(session: ClaudeSession, workspace: Workspace, evidence: list[Path]) -> None:
    """Waits for the scan after the band drew to clear the status line's progress part."""
    session.wait_for(lambda: not progress_status_lines(session.screen) and STATUS_CLEARED in workspace.debug_text(), SCAN_WAIT_SECONDS)
    evidence.append(capture(session, "status-retired"))
    expect(not progress_status_lines(session.screen), f"the progress status line stayed after the band drew: {progress_status_lines(session.screen)}", evidence)
    expect(STATUS_CLEARED in workspace.debug_text(), f"no {STATUS_CLEARED!r} line in the debug log", evidence)


def press_band_deck(session: ClaudeSession) -> None:
    """Focuses the band with ctrl+x then Tab and presses its `d`."""
    session.write("\x18")
    session.pump(0.3)
    session.write("\t")
    session.pump(0.5)
    session.write("d")


def expect_deck_opened(session: ClaudeSession, workspace: Workspace, columns: int, pressed: str, evidence: list[Path]) -> None:
    placed = re.compile(rf"ui\.open downbeat {PANE_ID} \(asked, {columns} columns\): placed")
    session.wait_for(lambda: bool(placed.search(workspace.debug_text())) and has_deck(session))
    evidence.append(capture(session, "deck"))
    expect(bool(placed.search(workspace.debug_text())), f"no 'ui.open downbeat {PANE_ID} (asked, {columns} columns): placed' after {pressed}", evidence)
    expect(has_deck(session), f"the screen shows no DOWNBEAT {PLAN_NAME} header after {pressed}", evidence)


def scenario_band_keyboard(smoke: Smoke, is_fullscreen: bool) -> tuple[str, list[Path]]:
    """The band's run row draws within a scan, the status line's progress part retires, and ctrl+x Tab then d opens the deck."""
    renderer = renderer_name(is_fullscreen)
    workspace = smoke.workspace(f"band-{renderer}")
    session = smoke.launch(workspace, (130, 40), ["downbeat@inline"], [smoke.plugin], is_fullscreen=is_fullscreen)
    evidence = wait_for_band(session, workspace)
    row = band_rows(session.screen)[0]
    expect_status_line_retired(session, workspace, evidence)
    press_band_deck(session)
    expect_deck_opened(session, workspace, 130, "ctrl+x Tab then d", evidence)
    if is_fullscreen:
        check_body_columns(session, DOCKED_BODY_COLUMNS[130], evidence)
    else:
        expect(deck_body_columns(session.screen) is None, "the classic renderer docked the deck instead of drawing it inline", evidence)
    placement = f"docked with {DOCKED_BODY_COLUMNS[130]} body columns" if is_fullscreen else "inline"
    return f"the band row {row!r} drew, the progress status line cleared at the next scan, ctrl+x Tab then d opened the deck asked and placed, {placement}", evidence


def scenario_band_click(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace = smoke.workspace("band-click")
    session = smoke.launch(workspace, (130, 40), ["downbeat@inline"], [smoke.plugin])
    evidence = wait_for_band(session, workspace)
    session.pump(SETTLE_SECONDS)
    button = session.screen.find("d: deck")
    if button is None:
        raise ScenarioFailure("the band row shows no 'd: deck' button to click", evidence)
    session.click(button[0], button[1] + 3)
    expect_deck_opened(session, workspace, 130, f"a click on the band's deck button at row {button[0]}, column {button[1] + 3}", evidence)
    return f"a click on the band's 'd: deck' at row {button[0]} opened the deck asked and placed", evidence


def scenario_toast(smoke: Smoke, is_fullscreen: bool) -> tuple[str, list[Path]]:
    """With the deck open (5-second rescans), blocking stage 2 raises one toast naming the plan and the stage, and no
    second, and the engine handles one notification of it, none before the block."""
    renderer = renderer_name(is_fullscreen)
    workspace = smoke.workspace(f"toast-{renderer}")
    session = smoke.launch(workspace, (130, 40), ["downbeat@inline"], [smoke.plugin], is_fullscreen=is_fullscreen)
    submit(session, "/downbeat-deck")
    session.wait_for(lambda: has_deck(session))
    session.pump(PANE_SCAN_SECONDS + 1)
    evidence = [capture(session, "baseline"), workspace.debug_log]
    expect(has_deck(session), "/downbeat-deck drew no deck", evidence)
    expect(not toast_raises(workspace.debug_text()), f"a toast was raised for the run as it was when the session started: {toast_raises(workspace.debug_text())}", evidence)
    expect(not notifications_handled(workspace.debug_text()), f"a notification was raised for the run as it was when the session started: {notifications_handled(workspace.debug_text())}", evidence)
    workspace.project.rewrite_run("blocked", {"2": "blocked"})
    is_shown = session.wait_for(lambda: is_blocked_toast_shown(session.screen), 3 * PANE_SCAN_SECONDS)
    evidence.append(capture(session, "toast"))
    expect(is_shown, f"no toast showing {BLOCKED_TOAST!r} within {3 * PANE_SCAN_SECONDS} s of blocking it", evidence)
    is_gone = session.wait_for(lambda: not is_blocked_toast_shown(session.screen), TOAST_SECONDS + PANE_SCAN_SECONDS)
    expect(is_gone, f"the toast stayed longer than its {TOAST_SECONDS} s", evidence)
    is_shown_again = session.wait_for(lambda: is_blocked_toast_shown(session.screen), 2 * PANE_SCAN_SECONDS + 1)
    evidence.append(capture(session, "after-scans"))
    raised = toast_raises(workspace.debug_text())
    expect(not is_shown_again, "a second toast for the blocked stage was drawn over the next two scans", evidence)
    expect(len(raised) == 1, f"the debug log shows {len(raised)} toasts, not one: {raised}", evidence)
    notified = notifications_handled(workspace.debug_text())
    expect(len(notified) == 1 and notified[0][0] == "downbeat", f"the debug log shows the notifications {notified}, not one of downbeat's", evidence)
    return f"one toast showing {BLOCKED_TOAST!r} ({raised[0]}), gone after its time, none again over two further scans; one notification of {notified[0][1]} characters", evidence


def hint_lines(screen: Screen) -> list[str]:
    return [line.rstrip() for line in screen.lines() if f"downbeat: {PLAN_NAME} awaits merge" in line]


def scenario_hint(smoke: Smoke, is_fullscreen: bool) -> tuple[str, list[Path]]:
    renderer = renderer_name(is_fullscreen)
    workspace = smoke.workspace(f"hint-{renderer}", is_awaiting_merge=True)
    session = smoke.launch(workspace, HINT_SIZE, ["downbeat@inline"], [smoke.plugin], is_fullscreen=is_fullscreen)
    finalize = f"/downbeat:finalize-plan {workspace.project.run_id}"
    session.wait_for(lambda: any(line.endswith(finalize) for line in hint_lines(session.screen)))
    evidence = [capture(session, "hint"), workspace.debug_log]
    lines = hint_lines(session.screen)
    expect(any(line.endswith(finalize) for line in lines), f"no hint line ends with {finalize!r}: {lines}", evidence)
    return f"the hint line ends with {finalize!r}: {lines[0].strip()!r}", evidence


def launch_folds(smoke: Smoke, name: str, is_fullscreen: bool, plugin_configs: dict[str, object] | None = None) -> tuple[Workspace, ClaudeSession, list[Path]]:
    """Resumes the Downbeat session file in a fresh session and waits until its last row is drawn."""
    workspace = smoke.workspace(name)
    transcript = fold_transcript(workspace, str(smoke.plugin), smoke.version)
    session_file = shutil.copy(transcript.path, smoke.evidence / f"{workspace.name}.session.jsonl")
    session = smoke.launch(workspace, FOLDS_SIZE, ["downbeat@inline"], [smoke.plugin], plugin_configs, is_fullscreen, transcript.session_id)
    session.wait_for(lambda: any(CLOSING_PROSE in line for line in session.screen.history_lines()))
    session.pump(SETTLE_SECONDS)
    evidence = [capture_history(session, "resumed"), workspace.debug_log, Path(session_file)]
    expect(any(CLOSING_PROSE in line for line in session.screen.history_lines()), "the resumed session did not draw its transcript", evidence)
    expect_engine_root(workspace, transcript, evidence)
    return workspace, session, evidence


def capture_history(session: ClaudeSession, label: str) -> Path:
    path = session.screen_path.with_name(f"{session.name}-{label}.screen.txt")
    path.write_text("\n".join(session.screen.history_lines()) + "\n")
    return path


def expect_engine_root(workspace: Workspace, transcript: FoldTranscript, evidence: list[Path]) -> None:
    """The plugin root the engine loaded must be the one the transcript's commands name, or no downbeat.ts row can fold."""
    loaded = re.search(r"Read hooks\.json for plugin downbeat \(enabled=true\): (\S+)/hooks/hooks\.json", workspace.debug_text())
    engine_root = loaded.group(1) if loaded else None
    expect(engine_root == transcript.plugin_root, f"plugin root mismatch, not a fold failure: the commands name {transcript.plugin_root}, the engine loaded {engine_root}", evidence)


def expect_matrix(checks: list[tuple[str, bool]], evidence: list[Path]) -> str:
    """Fails with every check that does not hold; returns the checks as one line."""
    failed = [label for label, is_holding in checks if not is_holding]
    expect(not failed, "; ".join(f"not so: {label}" for label in failed), evidence)
    return "; ".join(label for label, _ in checks)


def has_line(lines: list[str], *parts: str) -> bool:
    return any(all(part in line for part in parts) for line in lines)


def folded(lines: list[str], header: str, run_id: str) -> bool:
    """Whether a folded row starts with `header` and names the run, by id or by its directory, which ends in the id."""
    return any(line.strip().startswith(header) and line.rstrip().endswith(run_id) for line in lines)


def scenario_folds_classic(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace, session, evidence = launch_folds(smoke, "folds-classic", is_fullscreen=False)
    lines = session.screen.history_lines()
    run_id = workspace.project.run_id
    detail = expect_matrix([
        ("the run header folds", folded(lines, "▪ downbeat run ", run_id)),
        ("the checkpoint header folds", folded(lines, "▪ downbeat checkpoint ", run_id)),
        ("the engine draws the run result, quotaWarning included", has_line(lines, QUOTA_WARNING)),
        ("the errored status call draws in full", len([line for line in lines if "Bash(npx tsx" in line]) == 1 and has_line(lines, ERRORED_STATUS_TEXT) and not has_line(lines, "▪ downbeat status")),
        ("the compound call draws in full", has_line(lines, "Bash(cd ") and has_line(lines, COMPOUND_STATUS) and len([line for line in lines if "▪ downbeat run " in line]) == 1),
        ("the Workflow header folds", folded(lines, "▪ downbeat Workflow ", run_id)),
        ("the Workflow's notification folds", has_line(lines, "⏺ ▪ downbeat Workflow", "completed") and not has_engine_notification(session.screen)),
        ("the decisions.md edit draws in full", has_line(lines, "Update(", "decisions.md") and has_line(lines, DECISIONS_LINE)),
        ("the resume-state write folds header and result", folded(lines, "▪ downbeat resume state ", run_id) and has_line(lines, "▪ saved 4 lines") and not has_line(lines, "Write(")),
        ("prose draws", has_line(lines, CLOSING_PROSE)),
    ], evidence)
    return detail, evidence


def scenario_folds_fullscreen(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace, session, evidence = launch_folds(smoke, "folds-fullscreen", is_fullscreen=True)
    lines = session.screen.lines()
    run_id = workspace.project.run_id
    main_checks = [
        ("the engine groups the Bash calls into its count line", any(SHELL_COUNT_LINE.search(line) for line in lines)),
        ("no downbeat.ts header folds", not has_line(lines, "▪ downbeat run ") and not has_line(lines, "▪ downbeat checkpoint ")),
        ("the Workflow header folds", folded(lines, "▪ downbeat Workflow ", run_id)),
        ("the Workflow's notification folds", has_line(lines, "⏺ ▪ downbeat Workflow", "completed") and not has_engine_notification(session.screen)),
        ("the resume-state write folds", folded(lines, "▪ downbeat resume state ", run_id) and has_line(lines, "▪ saved 4 lines")),
    ]
    session.write("\x0f")
    session.wait_for(lambda: has_line(session.screen.lines(), "Showing detailed transcript"), 10)
    session.pump(SETTLE_SECONDS)
    evidence.append(capture(session, "ctrl-o"))
    detailed = session.screen.lines()
    detailed_checks = [
        ("ctrl+o shows the detailed transcript", has_line(detailed, "Showing detailed transcript")),
        ("in ctrl+o the run, checkpoint and status calls draw in full", len([line for line in detailed if "Bash(npx tsx" in line]) == 3 and not has_line(detailed, "▪ downbeat run ") and not has_line(detailed, "▪ downbeat checkpoint ")),
        ("in ctrl+o the run result draws, quotaWarning included", has_line(detailed, QUOTA_WARNING)),
    ]
    session.write("\x0f")
    return expect_matrix(main_checks + detailed_checks, evidence), evidence


def scenario_folds_off(smoke: Smoke) -> tuple[str, list[Path]]:
    workspace, session, evidence = launch_folds(smoke, "folds-off", is_fullscreen=False, plugin_configs={"downbeat@inline": {"options": {"folds": "off"}}})
    session.wait_for(lambda: bool(band_rows(session.screen)))
    evidence.append(capture(session, "band"))
    lines = session.screen.history_lines()
    detail = expect_matrix([
        ("no row folds", not fold_lines(session.screen)),
        ("the run, checkpoint and status calls draw in full", len([line for line in lines if "Bash(npx tsx" in line]) == 3),
        ("the Workflow's notification draws the engine's way", has_engine_notification(session.screen)),
        ("the resume-state write draws the engine's way", has_line(lines, "Write(", "resume-state.md")),
        ("the band still draws its row", len(band_rows(session.screen)) == 1),
    ], evidence)
    return detail, evidence


WORKER_SERVER_ID = "0123456789ab"
WORKER_KINDS = ("implementer", "reviewer")
WORKERS_STAGES = (("1", "Write the first note", "[]"), ("2", "Write the second note", "[]"))
LIVE_DISPATCHES = (("1", "implementer"), ("1", "correctness"), ("2", "implementer"), ("2", "correctness"))
RETRIED_DISPATCH = ("2", "implementer")
REFUSED_DISPATCH = ("1", "implementer")
# Requests plan PLANNED_MODEL; the Workflow spawns OFF_PLAN_DISPATCH's worker on OFF_PLAN_MODEL, the rest on the plan's.
PLANNED_MODEL = "opus"
OFF_PLAN_DISPATCH = ("1", "correctness")
OFF_PLAN_MODEL = "sonnet"
OFF_PLAN_FLAG = f"spawned {OFF_PLAN_MODEL} ≠ {PLANNED_MODEL}"
MODEL_MISMATCH = "≠"
STUB_REFUSAL = "Worker request is completed, stopped or superseded"
OVERHEAD_DISPATCHES = tuple((stage, role) for stage in ("1", "2") for role in ("implementer", "correctness", "implementer", "correctness"))
OVERHEAD_READS = 3
OVERHEAD_RUNS = 3
WORKERS_SIZE = (160, 45)
WORKFLOW_SECONDS = 120
API_START_SECONDS = 10
DETAIL_PANE_ID = "downbeat-detail"
DECK_FOCUS_HINT = "ctrl+x tab: keys"
DETAIL_TITLE = compact("Downbeat › ")
DETAIL_WORKERS_TITLE = re.compile(r"WORKERS · \d+ live · \d+ in all")
DOWNBEAT_BIND_TEMPLATE = (
    "Bind request {path} with your scoped MCP bind tool; its instructions are your assigned task. Execute them and persist the result with "
    "complete. If bind or complete returns a controller continuation, return it unchanged as structured output. If complete reports an "
    "error, stop; never invent a continuation."
)
WORKER_ATTRIBUTION = re.compile(r"downbeat worker (\S+) bound ([0-9a-f]{32}) attempt (\d+) via (bind|spawn)")
WORKER_LINE = re.compile(r"downbeat worker \S+ (?:bound|ended) ")
REQUEST_FILE_NAME = re.compile(r"([0-9a-f]{32})\.json")
CALL_LINE = re.compile(r"^[ \t]*CALL (\S+) (\{.*\})[ \t]*$", re.MULTILINE)
API_PORT_FILE = "api.port"
API_REQUEST_LOG = "api-requests.jsonl"
STAND_IN_USAGE = {"input_tokens": 10, "output_tokens": 5, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
STAND_IN_CLOSING = "Done."


def worker_kind(role: str) -> str:
    """The worker kind Downbeat gives a role: the implementer's own, every reviewer role the reviewer's."""
    return "implementer" if role == "implementer" else "reviewer"


def worker_server(kind: str) -> str:
    return f"downbeat_worker_{WORKER_SERVER_ID}_v2_{kind}"


def worker_agent_type(kind: str) -> str:
    return f"downbeat-worker-{WORKER_SERVER_ID}-{kind}-v2"


def worker_tool(kind: str, tool: str) -> str:
    return f"mcp__{worker_server(kind)}__{tool}"


def worker_permissions() -> list[str]:
    """The tools a workers session runs without asking: the Workflow, Read and each kind's stub worker server."""
    return ["Workflow", "Read", *(f"mcp__{worker_server(kind)}" for kind in WORKER_KINDS)]


@dataclass(frozen=True)
class WorkerDispatch:
    """One request file of a workers run: the stage and role it dispatches and where it lies."""

    stage: str
    role: str
    request_id: str
    request_path: Path

    @property
    def kind(self) -> str:
        return worker_kind(self.role)

    @property
    def label(self) -> str:
        """The label Downbeat gives the worker's agent, `<stage>: <role>`."""
        return f"{self.stage}: {self.role}"


def create_workers_project(root: Path, dispatches: tuple[tuple[str, str], ...]) -> tuple[Project, list[WorkerDispatch]]:
    """A git checkout holding one running version-2 run of two stages, with a request file per (stage, role) dispatch and no marker yet."""
    run_id = f"{PLAN_NAME}-{secrets.token_hex(6)}"
    run_dir = root / ".downbeat" / "runs" / run_id
    (run_dir / "requests").mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    (run_dir / "plan.yaml").write_text(synthetic_plan(WORKERS_STAGES))
    plan_hash = secrets.token_hex(32)
    requests = []
    for stage, role in dispatches:
        request_id = secrets.token_hex(16)
        request_path = run_dir / "requests" / f"{request_id}.json"
        controller = {"runDir": str(run_dir), "stage": stage, "planHash": plan_hash, "generation": 0, "round": 0}
        dispatch = {"role": role, "model": PLANNED_MODEL, "effort": "low", "controller": controller, "prompt": f"ROLE: {role}"}
        request_path.write_text(json.dumps({"id": request_id, "dispatch": dispatch, "agentType": worker_agent_type(worker_kind(role))}))
        requests.append(WorkerDispatch(stage, role, request_id, request_path))
    stages = {stage_id: stage_entry(ordinal, "running") for ordinal, (stage_id, _, _) in enumerate(WORKERS_STAGES, start=1)}
    journal = {
        "version": 2, "storage": "runs", "id": run_id, "planHash": plan_hash, "repository": str(root), "numberedStages": True,
        "concurrency": 2, "receipts": [], "events": [], "status": "running", "active": {stage_id: "implementer" for stage_id in stages}, "stages": stages,
    }
    (run_dir / "run.json").write_text(json.dumps(journal, indent=2))
    return Project(root=root, run_id=run_id), requests


def write_worker_agents(config_dir: Path, run_dir: Path) -> None:
    """Profile agent definitions of Downbeat's worker types, each declaring this script's stub worker server for `run_dir`."""
    agents = config_dir / "agents"
    agents.mkdir(parents=True, exist_ok=True)
    for kind in WORKER_KINDS:
        server = {"type": "stdio", "command": sys.executable, "args": ["-I", str(SMOKE_SCRIPT), "--serve-mcp", str(run_dir)]}
        tools = ["Read", worker_tool(kind, "bind"), worker_tool(kind, "complete")]
        frontmatter = [
            f"name: {worker_agent_type(kind)}",
            f"description: The deck smoke's stand-in Downbeat {kind}.",
            f"tools: {json.dumps(tools)}",
            "model: inherit",
            f"mcpServers: {json.dumps([{worker_server(kind): server}])}",
        ]
        (agents / f"{worker_agent_type(kind)}.md").write_text("---\n" + "\n".join(frontmatter) + "\n---\n\nMake the tool calls your prompt's CALL lines name, in order.\n")


ScriptedCall = tuple[str, dict[str, object]]


def worker_calls(dispatch: WorkerDispatch, reads: int = 0, is_completing: bool = True) -> list[ScriptedCall]:
    """A worker's tool calls: its bind, `reads` reads of the run's plan, then its complete unless it stalls."""
    path = str(dispatch.request_path)
    calls: list[ScriptedCall] = [(worker_tool(dispatch.kind, "bind"), {"requestPath": path})]
    calls += [("Read", {"file_path": str(dispatch.request_path.parents[1] / "plan.yaml")})] * reads
    if is_completing:
        calls.append((worker_tool(dispatch.kind, "complete"), {"handle": path, "result": {"complete": True, "summary": "deck smoke"}}))
    return calls


def call_lines(calls: list[ScriptedCall]) -> str:
    return "\n".join(f"CALL {name} {json.dumps(arguments)}" for name, arguments in calls)


def downbeat_prompt(dispatch: WorkerDispatch, calls: list[ScriptedCall]) -> str:
    """Downbeat's worker prompt for the request, then the calls the API stand-in plays back."""
    return DOWNBEAT_BIND_TEMPLATE.format(path=dispatch.request_path) + "\n" + call_lines(calls)


def workflow_agent(dispatch: WorkerDispatch, prompt: str, label: str, model: str = PLANNED_MODEL) -> dict[str, object]:
    """One agent() of the Workflow, given its model as Downbeat's pipeline gives each worker its request's."""
    phase = "Implement" if dispatch.role == "implementer" else "Review"
    options = {"agentType": worker_agent_type(dispatch.kind), "label": label, "phase": phase, "model": model, "effort": "low"}
    return {"prompt": prompt, "options": options}


def write_workflow(project: Project, agents: list[dict[str, object]]) -> Path:
    """A Workflow script beside the run's files, as Downbeat's are, running `agents` one after another, as the workers
    of one Downbeat stage run; agents run at once see their stub server calls end in `Connection closed`."""
    meta = {"name": f"{PLAN_NAME}-workers", "description": WORKFLOW_DESCRIPTION, "phases": [{"title": "Implement"}, {"title": "Review"}]}
    run = "const results = [];\nfor (const worker of workers) results.push(await agent(worker.prompt, worker.options));"
    script = f"export const meta = {json.dumps(meta)};\nconst workers = {json.dumps(agents)};\n{run}\nreturn {{ workers: results.length }};\n"
    path = project.run_dir / f"workflow-{secrets.token_hex(6)}-{secrets.token_hex(4)}.js"
    path.write_text(script)
    return path


def workflow_prompt(script: Path) -> str:
    """The parent's prompt: one CALL line the API stand-in answers with the Workflow call."""
    return f"CALL Workflow {json.dumps({'scriptPath': str(script)})}"


def live_workflow_agents(dispatches: list[WorkerDispatch]) -> list[dict[str, object]]:
    """The four workers in order, the retried implementer's first attempt stalling after its bind, its retry binding the
    same request again before the stage's reviewer, and a restart of stage 1's implementer after it completed, whose
    bind the stub refuses. Like a Workflow retry, the retry's and the restart's prompts name no request: only a bind
    joins them. Stage 1's reviewer is spawned on OFF_PLAN_MODEL while its request plans PLANNED_MODEL."""
    agents = []
    for dispatch in dispatches:
        key = (dispatch.stage, dispatch.role)
        is_retried = key == RETRIED_DISPATCH
        model = OFF_PLAN_MODEL if key == OFF_PLAN_DISPATCH else PLANNED_MODEL
        agents.append(workflow_agent(dispatch, downbeat_prompt(dispatch, worker_calls(dispatch, is_completing=not is_retried)), dispatch.label, model))
        if is_retried:
            retry_prompt = f"Retry the stalled worker.\n{call_lines(worker_calls(dispatch))}"
            agents.append(workflow_agent(dispatch, retry_prompt, f"{dispatch.label} (retry 1)"))
        if key == REFUSED_DISPATCH:
            restart_prompt = f"Restart the finished worker.\n{call_lines(worker_calls(dispatch, is_completing=False))}"
            agents.append(workflow_agent(dispatch, restart_prompt, f"{dispatch.label} (restarted)"))
    return agents


def is_completed(dispatch: WorkerDispatch) -> bool:
    return dispatch.request_path.with_name(f"{dispatch.request_path.name}.complete").exists()


def worker_attributions(debug_text: str) -> list[tuple[str, str, int, str]]:
    """The debug log's attribution lines as (agent, request, attempt, how), in order."""
    return [(agent, request, int(attempt), via) for agent, request, attempt, via in WORKER_ATTRIBUTION.findall(debug_text)]


def content_blocks(message: object) -> list[dict[str, object]]:
    content = message.get("content") if isinstance(message, dict) else None
    return [block for block in content if isinstance(block, dict)] if isinstance(content, list) else []


def message_text(message: object) -> str:
    """The text a message carries, its text blocks joined by line breaks."""
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return content
    return "\n".join(str(block.get("text", "")) for block in content_blocks(message) if block.get("type") == "text")


def request_messages(body: dict[str, object]) -> list[object]:
    messages = body.get("messages")
    return messages if isinstance(messages, list) else []


def bind_outcomes(bodies: list[dict[str, object]]) -> list[tuple[str, bool]]:
    """Each answered bind call as (request id, whether it was answered with an error), read once per call from the
    bodies the API stand-in logged, each of which repeats the conversation so far."""
    bound_requests: dict[str, str] = {}
    errors: dict[str, bool] = {}
    for body in bodies:
        for message in request_messages(body):
            for block in content_blocks(message):
                if block.get("type") == "tool_use" and str(block.get("name", "")).endswith("__bind"):
                    arguments = block.get("input")
                    found = REQUEST_FILE_NAME.search(str(arguments.get("requestPath", ""))) if isinstance(arguments, dict) else None
                    if found:
                        bound_requests[str(block.get("id"))] = found.group(1)
                elif block.get("type") == "tool_result":
                    errors[str(block.get("tool_use_id"))] = bool(block.get("is_error"))
    return [(request_id, errors[tool_use_id]) for tool_use_id, request_id in bound_requests.items() if tool_use_id in errors]


def bind_counts(bodies: list[dict[str, object]], is_error: bool) -> dict[str, int]:
    """How many bind calls were answered without an error, or with one, per request id."""
    counts: dict[str, int] = {}
    for request_id, was_error in bind_outcomes(bodies):
        if was_error == is_error:
            counts[request_id] = counts.get(request_id, 0) + 1
    return counts


class ApiStandIn:
    """This script's Messages API stand-in, run as a child process on 127.0.0.1 for the length of a `with` block."""

    def __init__(self, log_dir: Path) -> None:
        self.log_dir = log_dir
        self.base_url = ""
        self.process: subprocess.Popen[bytes] | None = None

    def __enter__(self) -> ApiStandIn:
        self.log_dir.mkdir(parents=True)
        with (self.log_dir / "api.stderr").open("wb") as stderr:
            self.process = subprocess.Popen([sys.executable, "-I", str(SMOKE_SCRIPT), "--serve-api", "0", str(self.log_dir)], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=stderr)
        try:
            self.base_url = f"http://127.0.0.1:{self._port()}"
        except EnvironmentBlock:
            self.stop()
            raise
        return self

    def __exit__(self, *_: object) -> None:
        self.stop()

    def _port(self) -> int:
        port_file = self.log_dir / API_PORT_FILE
        deadline = time.monotonic() + API_START_SECONDS
        while time.monotonic() < deadline:
            if port_file.exists():
                return int(port_file.read_text())
            if self.process is not None and self.process.poll() is not None:
                break
            time.sleep(0.1)
        raise EnvironmentBlock(f"environment: the API stand-in did not start; see {self.log_dir / 'api.stderr'}")

    def stop(self) -> None:
        """Closes the stand-in's stdin, on which it exits, and ends it by signal after a grace period."""
        process = self.process
        if process is None:
            return
        if process.stdin is not None and not process.stdin.closed:
            process.stdin.close()
        try:
            process.wait(SHUTDOWN_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()

    def bodies(self) -> list[dict[str, object]]:
        """The bodies of the Messages requests the stand-in answered, in order."""
        log = self.log_dir / API_REQUEST_LOG
        entries = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        return [entry["body"] for entry in entries if entry.get("path") == "/v1/messages" and isinstance(entry.get("body"), dict)]


def scripted_calls(body: dict[str, object]) -> list[ScriptedCall]:
    """The `CALL <tool> {json}` lines of the conversation's first user message, in order, each of a tool the request
    offers: a Workflow worker's first message relays the parent's request, its CALL Workflow line included, indented."""
    first = next((message for message in request_messages(body) if isinstance(message, dict) and message.get("role") == "user"), None)
    tools = offered_tools(body)
    calls: list[ScriptedCall] = []
    for match in CALL_LINE.finditer(message_text(first)):
        try:
            arguments = json.loads(match.group(2))
        except ValueError:
            continue
        if isinstance(arguments, dict) and match.group(1) in tools:
            calls.append((match.group(1), arguments))
    return calls


def tool_results_count(body: dict[str, object]) -> int:
    return sum(1 for message in request_messages(body) for block in content_blocks(message) if block.get("type") == "tool_result")


def offered_tools(body: dict[str, object]) -> set[str]:
    tools = body.get("tools")
    return {str(tool.get("name")) for tool in tools if isinstance(tool, dict)} if isinstance(tools, list) else set()


def answer_block(body: dict[str, object]) -> dict[str, object]:
    """The next scripted call while fewer tool results than calls exist, else a short text."""
    calls = scripted_calls(body)
    done = tool_results_count(body)
    if done < len(calls):
        name, arguments = calls[done]
        return {"type": "tool_use", "id": f"toolu_{secrets.token_hex(12)}", "name": name, "input": arguments}
    return {"type": "text", "text": STAND_IN_CLOSING}


def stop_reason_of(block: dict[str, object]) -> str:
    return "tool_use" if block["type"] == "tool_use" else "end_turn"


def server_sent_event(kind: str, data: dict[str, object]) -> str:
    return f"event: {kind}\ndata: {json.dumps({'type': kind, **data})}\n\n"


def streamed_answer(model: str, block: dict[str, object]) -> bytes:
    """The answer as the Messages API streams it: message_start, one content block, message_delta, message_stop."""
    message = {"id": f"msg_{secrets.token_hex(12)}", "type": "message", "role": "assistant", "model": model, "content": [], "stop_reason": None, "stop_sequence": None, "usage": STAND_IN_USAGE}
    if block["type"] == "tool_use":
        opening: dict[str, object] = {**block, "input": {}}
        delta: dict[str, object] = {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
    else:
        opening = {"type": "text", "text": ""}
        delta = {"type": "text_delta", "text": block["text"]}
    events = [
        server_sent_event("message_start", {"message": message}),
        server_sent_event("content_block_start", {"index": 0, "content_block": opening}),
        server_sent_event("content_block_delta", {"index": 0, "delta": delta}),
        server_sent_event("content_block_stop", {"index": 0}),
        server_sent_event("message_delta", {"delta": {"stop_reason": stop_reason_of(block), "stop_sequence": None}, "usage": {"output_tokens": STAND_IN_USAGE["output_tokens"]}}),
        server_sent_event("message_stop", {}),
    ]
    return "".join(events).encode()


def whole_answer(model: str, block: dict[str, object]) -> bytes:
    message = {"id": f"msg_{secrets.token_hex(12)}", "type": "message", "role": "assistant", "model": model, "content": [block], "stop_reason": stop_reason_of(block), "stop_sequence": None, "usage": STAND_IN_USAGE}
    return json.dumps(message).encode()


class ApiStandInServer(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port: int, request_log: Path) -> None:
        super().__init__(("127.0.0.1", port), ApiStandInHandler)
        self.request_log = request_log
        self.log_lock = threading.Lock()

    def log_body(self, path: str, raw: bytes) -> None:
        """Appends the request's path and body to the request log; headers are never kept."""
        try:
            body: object = json.loads(raw)
        except ValueError:
            body = raw.decode("utf-8", "replace")
        with self.log_lock, self.request_log.open("a") as log:
            log.write(json.dumps({"path": path, "body": body}) + "\n")


class ApiStandInHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: ApiStandInServer

    def do_POST(self) -> None:
        raw = self._body()
        path = self.path.split("?", 1)[0]
        self.server.log_body(path, raw)
        if path == "/v1/messages/count_tokens":
            self._reply(200, "application/json", json.dumps({"input_tokens": STAND_IN_USAGE["input_tokens"]}).encode())
            return
        try:
            body = json.loads(raw)
        except ValueError:
            body = None
        if path != "/v1/messages" or not isinstance(body, dict):
            self._reply(404, "application/json", b'{"type":"error","error":{"type":"not_found_error","message":"not served"}}')
            return
        block = answer_block(body)
        model = str(body.get("model", "stand-in"))
        if body.get("stream"):
            self._reply(200, "text/event-stream", streamed_answer(model, block))
        else:
            self._reply(200, "application/json", whole_answer(model, block))

    def do_GET(self) -> None:
        self._reply(404, "application/json", b'{"type":"error","error":{"type":"not_found_error","message":"not served"}}')

    def _body(self) -> bytes:
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            return self._chunked_body()
        return self.rfile.read(int(self.headers.get("Content-Length") or 0))

    def _chunked_body(self) -> bytes:
        parts = []
        while True:
            size = int(self.rfile.readline().split(b";", 1)[0].strip() or b"0", 16)
            if size == 0:
                self.rfile.readline()
                return b"".join(parts)
            parts.append(self.rfile.read(size))
            self.rfile.readline()

    def _reply(self, status: int, content_type: str, payload: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format: str, *args: object) -> None:
        return


def serve_api(port: int, log_dir: Path) -> int:
    """Answers Messages requests on 127.0.0.1 until its stdin closes, which happens when the smoke that started it ends."""
    log_dir.mkdir(parents=True, exist_ok=True)
    server = ApiStandInServer(port, log_dir / API_REQUEST_LOG)
    written = log_dir / f"{API_PORT_FILE}.tmp"
    written.write_text(str(server.server_address[1]))
    os.replace(written, log_dir / API_PORT_FILE)
    threading.Thread(target=shut_down_when_stdin_closes, args=(server,), daemon=True).start()
    server.serve_forever()
    server.server_close()
    return 0


def shut_down_when_stdin_closes(server: http.server.HTTPServer) -> None:
    sys.stdin.buffer.read()
    server.shutdown()


STUB_TOOLS = [
    {"name": "bind", "description": "Bind a Downbeat request file.", "inputSchema": {"type": "object", "properties": {"requestPath": {"type": "string"}}, "required": ["requestPath"]}},
    {"name": "complete", "description": "Complete the bound request.", "inputSchema": {"type": "object", "properties": {"handle": {"type": "string"}, "result": {"type": "object"}}, "required": ["handle"]}},
]


def stub_request_file(run_dir: Path, path_text: object) -> Path | None:
    """The request file a bind or complete names, only when it is an existing `<run_dir>/requests/<32 hex>.json`."""
    if not isinstance(path_text, str):
        return None
    path = Path(path_text)
    if path.parent != run_dir / "requests" or not REQUEST_FILE_NAME.fullmatch(path.name) or not path.is_file():
        return None
    return path


def marker(request: Path, suffix: str) -> Path:
    return request.with_name(f"{request.name}.{suffix}")


def stub_bind(run_dir: Path, arguments: dict[str, object]) -> tuple[str, bool]:
    """Writes the request's `.started` with the current milliseconds unless a bind already did, and answers its handle;
    refuses a request that already completed, with Downbeat's error for a completed request outside a Workflow."""
    request = stub_request_file(run_dir, arguments.get("requestPath"))
    if request is None:
        return "not a request file of this run", True
    if marker(request, "complete").exists():
        return STUB_REFUSAL, True
    try:
        descriptor = os.open(marker(request, "started"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    except FileExistsError:
        return json.dumps({"handle": str(request), "isRebound": True}), False
    with os.fdopen(descriptor, "w") as started:
        started.write(str(int(time.time() * 1000)))
    return json.dumps({"handle": str(request), "isRebound": False}), False


def stub_complete(run_dir: Path, arguments: dict[str, object]) -> tuple[str, bool]:
    """Writes the request's `.complete` with how long it ran since its `.started`."""
    request = stub_request_file(run_dir, arguments.get("handle"))
    if request is None or not marker(request, "started").exists():
        return "not a bound request of this run", True
    duration_ms = int(time.time() * 1000) - int(marker(request, "started").read_text())
    written = marker(request, "complete.tmp")
    written.write_text(json.dumps({"durationMs": duration_ms}))
    os.replace(written, marker(request, "complete"))
    return json.dumps({"completed": request.stem}), False


def stub_tool_result(run_dir: Path, params: dict[str, object]) -> dict[str, object]:
    arguments = params.get("arguments")
    arguments = arguments if isinstance(arguments, dict) else {}
    handlers = {"bind": stub_bind, "complete": stub_complete}
    handler = handlers.get(str(params.get("name")))
    text, is_error = handler(run_dir, arguments) if handler else (f"no tool {params.get('name')}", True)
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


def stub_reply(run_dir: Path, message: object) -> dict[str, object] | None:
    """The JSON-RPC reply to one message; none for a notification."""
    if not isinstance(message, dict) or "id" not in message:
        return None
    method = message.get("method")
    params = message.get("params")
    params = params if isinstance(params, dict) else {}
    if method == "initialize":
        result: dict[str, object] = {"protocolVersion": params.get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {}}, "serverInfo": {"name": "deck-smoke-worker", "version": "1"}}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": STUB_TOOLS}
    elif method == "tools/call":
        result = stub_tool_result(run_dir, params)
    else:
        return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": f"no method {method}"}}
    return {"jsonrpc": "2.0", "id": message["id"], "result": result}


def serve_mcp(run_dir: Path) -> int:
    """The stub worker MCP server on stdio, one JSON-RPC message per line, until its stdin closes."""
    for line in sys.stdin:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        reply = stub_reply(run_dir, message)
        if reply is not None:
            sys.stdout.write(json.dumps(reply) + "\n")
            sys.stdout.flush()
    return 0


def wait_for_workflow(session: ClaudeSession, dispatches: list[WorkerDispatch], is_settled: Callable[[], bool]) -> bool:
    """Waits until every request completed and `is_settled` holds."""
    return session.wait_for(lambda: all(is_completed(dispatch) for dispatch in dispatches) and is_settled(), WORKFLOW_SECONDS)


def dispatch_of(dispatches: list[WorkerDispatch], key: tuple[str, str]) -> WorkerDispatch:
    return next(dispatch for dispatch in dispatches if (dispatch.stage, dispatch.role) == key)


def expect_attributions(workspace: Workspace, api: ApiStandIn, dispatches: list[WorkerDispatch], evidence: list[Path]) -> str:
    """Each bind that returned has its own `via bind` attribution line, the retried request's at attempts 1 and 2; the
    bind the stub refused has none, and its agent no line at all."""
    bodies = api.bodies()
    binds = bind_counts(bodies, is_error=False)
    refusals = bind_counts(bodies, is_error=True)
    lines = worker_attributions(workspace.debug_text())
    bind_lines = [line for line in lines if line[3] == "bind"]
    attempts: dict[str, list[int]] = {}
    for _, request_id, attempt, _ in bind_lines:
        attempts.setdefault(request_id, []).append(attempt)
    retried = dispatch_of(dispatches, RETRIED_DISPATCH)
    refused = dispatch_of(dispatches, REFUSED_DISPATCH)
    expected_attempts = {dispatch.request_id: [1, 2] if dispatch is retried else [1] for dispatch in dispatches}
    lines_per_request = {request_id: len(found) for request_id, found in attempts.items()}
    expect(sum(binds.values()) == len(dispatches) + 1, f"{sum(binds.values())} binds returned, not {len(dispatches) + 1}: {binds}", evidence)
    expect(refusals == {refused.request_id: 1}, f"the binds answered with an error are {refusals}, not the one of request {refused.request_id[:8]} the stub refuses", evidence)
    expect(lines_per_request == binds, f"attribution lines per request {lines_per_request} do not match the binds that returned {binds}", evidence)
    expect({request_id: sorted(found) for request_id, found in attempts.items()} == expected_attempts, f"attempts per request {attempts}, not {expected_attempts}", evidence)
    agents = {agent for agent, _, _, _ in bind_lines}
    expect(len(agents) == len(bind_lines), f"{len(bind_lines)} bind lines name {len(agents)} agents", evidence)
    logged_agents = {agent for agent, _, _, _ in lines}
    expect(logged_agents == agents, f"attribution lines name agents {sorted(logged_agents - agents)} with no bind that returned: the refused bind's agent was attributed", evidence)
    return f"{len(bind_lines)} binds, each with its line `downbeat worker <agent> bound <request> attempt <n> via bind`, request {retried.request_id[:8]} at attempts 1 and 2, the refused bind of request {refused.request_id[:8]} with no line"


def expect_spawn_lines(workspace: Workspace, dispatches: list[WorkerDispatch], evidence: list[Path]) -> str:
    """Each first attempt, whose prompt names its request, has exactly one `attempt 1 via spawn` line, by the agent of
    the request's attempt 1 bind line; the retry, whose prompt names none, has none."""
    lines = worker_attributions(workspace.debug_text())
    first_binders = {request_id: agent for agent, request_id, attempt, via in lines if via == "bind" and attempt == 1}
    spawns: dict[str, list[tuple[str, int]]] = {}
    for agent, request_id, attempt, via in lines:
        if via == "spawn":
            spawns.setdefault(request_id, []).append((agent, attempt))
    unlike = [f"{dispatch.request_id[:8]}: {spawns.get(dispatch.request_id, [])}" for dispatch in dispatches if spawns.get(dispatch.request_id) != [(first_binders.get(dispatch.request_id), 1)]]
    expect(not unlike, f"requests without exactly one `attempt 1 via spawn` line by their first agent: {unlike}", evidence)
    retry_agents = {agent for agent, _, attempt, via in lines if via == "bind" and attempt == 2}
    spawned_retries = [agent for agent, _, _, via in lines if via == "spawn" and agent in retry_agents]
    expect(bool(retry_agents) and not spawned_retries, f"the retry agents {sorted(retry_agents)} have `via spawn` lines: {spawned_retries}", evidence)
    other_spawns = [request_id[:8] for request_id in spawns if request_id not in {dispatch.request_id for dispatch in dispatches}]
    expect(not other_spawns, f"spawn lines name requests of no dispatch: {other_spawns}", evidence)
    return f"each of the {len(dispatches)} first attempts with one `attempt 1 via spawn` line, the retry with none"


def has_deck_keys(session: ClaudeSession) -> bool:
    """Whether the deck is drawn holding the keyboard: its footer drops the hint that names the key giving it the keys."""
    return has_deck(session) and compact(DECK_FOCUS_HINT) not in session.screen.compact_text()


def reopen_deck_with_keys(session: ClaudeSession, evidence: list[Path]) -> None:
    """Closes the deck drawn beside the prompt and opens it again with `/downbeat-deck`, which gives it the keys."""
    submit(session, "/downbeat-deck close")
    session.wait_for(lambda: not has_deck(session), 5)
    submit(session, "/downbeat-deck")
    if not session.wait_for(lambda: has_deck_keys(session)):
        raise ScenarioFailure("/downbeat-deck did not open the deck with the keys", [*evidence, capture(session, "deck-keys")])


def expect_workers_tab(session: ClaudeSession, workspace: Workspace, evidence: list[Path]) -> str:
    """Gives the deck the keys, presses 2 and checks a panel per stage, `retry 1` on the retried implementer's row alone
    and the model mismatch flag on stage 1's reviewer's row alone."""
    reopen_deck_with_keys(session, evidence)
    session.write("2")
    session.wait_for(lambda: "retry1" in session.screen.compact_text(), 2 * PANE_SCAN_SECONDS)
    session.pump(SETTLE_SECONDS)
    evidence.append(capture(session, "workers-tab"))
    lines = session.screen.lines()
    titles = [f"{stage_id} {title} · 2 workers" for stage_id, title, _ in WORKERS_STAGES]
    missing = [title for title in titles if compact(title) not in session.screen.compact_text()]
    expect(not missing, f"the Workers tab shows no panel {missing}", evidence)
    retry_rows = [line for line in lines if "retry 1" in line]
    expect(len(retry_rows) == 1 and "implementer r0" in retry_rows[0], f"the rows flagged retry 1 are {retry_rows}, not the stage 2 implementer's alone", evidence)
    second_panel = next((index for index, line in enumerate(lines) if compact(titles[1]) in compact(line)), -1)
    retry_row = lines.index(retry_rows[0])
    expect(0 <= second_panel < retry_row, f"the retry 1 row (screen row {retry_row}) is not under the stage 2 panel (screen row {second_panel})", evidence)
    rows = [line for line in lines if re.search(r"(implementer|correctness) r0", line)]
    expect(len(rows) == len(LIVE_DISPATCHES), f"the Workers tab draws {len(rows)} worker rows, not {len(LIVE_DISPATCHES)}: {rows}", evidence)
    mismatch_rows = [line for line in lines if MODEL_MISMATCH in line]
    is_reviewer_flagged = len(mismatch_rows) == 1 and f"{OFF_PLAN_DISPATCH[1]} r0" in mismatch_rows[0] and OFF_PLAN_FLAG in mismatch_rows[0]
    expect(is_reviewer_flagged, f"the rows drawing {MODEL_MISMATCH} are {mismatch_rows}, not stage 1's reviewer's alone reading {OFF_PLAN_FLAG!r}", evidence)
    first_panel = next((index for index, line in enumerate(lines) if compact(titles[0]) in compact(line)), -1)
    mismatch_row = lines.index(mismatch_rows[0])
    expect(0 <= first_panel < mismatch_row < second_panel, f"the {OFF_PLAN_FLAG!r} row (screen row {mismatch_row}) is not in the stage 1 panel (screen rows {first_panel} to {second_panel})", evidence)
    return f"the Workers tab draws {len(rows)} rows in panels {titles}, `retry 1` on {retry_rows[0].strip(' │')!r}, {OFF_PLAN_FLAG!r} on {mismatch_rows[0].strip(' │')!r}"


def json_file_value(path: Path) -> object:
    """The JSON value a file holds, or None for a file that does not read as JSON."""
    try:
        return json.loads(path.read_text())
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def stored_spawn_models(config_dir: Path) -> dict[str, str]:
    """The spawn model of each worker the plugin's store holds under the profile, by its label or else its agent id."""
    models: dict[str, str] = {}
    for path in config_dir.rglob("*.json"):
        value = json_file_value(path)
        workers = value.get("workers") if isinstance(value, dict) else None
        agents = workers.get("agents") if isinstance(workers, dict) else None
        for agent_id, agent in (agents.items() if isinstance(agents, dict) else []):
            if isinstance(agent, dict) and isinstance(agent.get("spawnModel"), str):
                models[str(agent.get("label") or agent_id)] = agent["spawnModel"]
    return models


def detail_open_lines(debug_text: str) -> list[str]:
    return re.findall(rf"ui\.open \S+ {DETAIL_PANE_ID} \([^)]*\): [^\n]*", debug_text)


def expect_stage_drill_down(session: ClaudeSession, workspace: Workspace, evidence: list[Path]) -> str:
    """On the Run tab `o` opens the first running stage in the detail pane; `l` turns it to stage 2 and `5` lists its workers."""
    session.write("1")
    session.wait_for(lambda: "1:[Run]" in session.screen.compact_text(), 5)
    session.write("o")
    session.wait_for(lambda: bool(detail_open_lines(workspace.debug_text())) and f"{DETAIL_TITLE}1" in session.screen.compact_text())
    evidence.append(capture(session, "detail-stage-1"))
    expect(bool(detail_open_lines(workspace.debug_text())), f"o opened no {DETAIL_PANE_ID} pane", evidence)
    expect(f"{DETAIL_TITLE}1" in session.screen.compact_text(), "the detail pane does not show stage 1 after o", evidence)
    session.write("l")
    session.wait_for(lambda: f"{DETAIL_TITLE}2" in session.screen.compact_text(), 5)
    session.write("5")
    session.wait_for(lambda: bool(DETAIL_WORKERS_TITLE.search(session.screen.text())) and "retry1" in session.screen.compact_text(), 5)
    session.pump(SETTLE_SECONDS)
    evidence.append(capture(session, "detail-stage-2-workers"))
    expect(f"{DETAIL_TITLE}2" in session.screen.compact_text(), "l did not turn the detail pane to stage 2", evidence)
    workers_title = DETAIL_WORKERS_TITLE.search(session.screen.text())
    expect(workers_title is not None, "5 did not draw the stage's WORKERS list", evidence)
    retry_rows = [line for line in session.screen.lines() if "retry 1" in line and "implementer r0" in line]
    expect(bool(retry_rows), "the stage 2 workers list shows no implementer row flagged retry 1", evidence)
    session.write("b")
    session.wait_for(lambda: DETAIL_TITLE not in session.screen.compact_text(), 5)
    evidence.append(capture(session, "detail-closed"))
    expect(DETAIL_TITLE not in session.screen.compact_text() and has_deck(session), "b did not close the detail pane back to the deck", evidence)
    return f"o opened stage 1 in {DETAIL_PANE_ID} ({detail_open_lines(workspace.debug_text())[-1]}), l turned to stage 2, 5 listed {workers_title.group(0)!r} with the retried implementer, b closed it"


def scenario_workers_live(smoke: Smoke) -> tuple[str, list[Path]]:
    """Four Downbeat workers, a retry and a refused restart run in a Workflow against the API stand-in, with the deck open."""
    workspace, dispatches = smoke.workers_workspace("workers-live", LIVE_DISPATCHES)
    script = write_workflow(workspace.project, live_workflow_agents(dispatches))
    with ApiStandIn(smoke.evidence / "workers-live-api") as api:
        session = smoke.launch(workspace, WORKERS_SIZE, ["downbeat@inline"], [smoke.plugin], api_base_url=api.base_url, permissions=worker_permissions())
        submit(session, "/downbeat-deck")
        session.wait_for(lambda: has_deck(session) and "Downbeatdeckopened" in session.screen.compact_text())
        evidence = [capture(session, "deck"), workspace.debug_log, api.log_dir / API_REQUEST_LOG]
        expect(has_deck(session), "/downbeat-deck drew no deck", evidence)
        session.write("\x1b")
        session.pump(0.5)
        submit(session, workflow_prompt(script))
        expected_lines = len(dispatches) + 1
        is_done = wait_for_workflow(session, dispatches, lambda: len([line for line in worker_attributions(workspace.debug_text()) if line[3] == "bind"]) >= expected_lines)
        evidence.append(capture(session, "workflow-done"))
        expect(is_done, f"the Workflow did not complete every request with {expected_lines} bind lines within {WORKFLOW_SECONDS} s", evidence)
        attributed = expect_attributions(workspace, api, dispatches, evidence)
        spawned = expect_spawn_lines(workspace, dispatches, evidence)
        workers_tab = expect_workers_tab(session, workspace, evidence)
        drill_down = expect_stage_drill_down(session, workspace, evidence)
        spawn_models = stored_spawn_models(workspace.config_dir)
    return f"{attributed}; {spawned}; {workers_tab}; {drill_down}; stored spawn models {spawn_models}", evidence


@dataclass
class OverheadRun:
    mode: str
    wall_seconds: float
    cpu_seconds: float
    worker_lines: int


def overhead_run(smoke: Smoke, mode: str, index: int) -> OverheadRun:
    """One fresh session with the deck `mode` (on or off) running the overhead Workflow to its end, then quit."""
    workspace, dispatches = smoke.workers_workspace(f"overhead-deck-{mode}-{index}", OVERHEAD_DISPATCHES)
    agents = [workflow_agent(dispatch, downbeat_prompt(dispatch, worker_calls(dispatch, reads=OVERHEAD_READS)), dispatch.label) for dispatch in dispatches]
    script = write_workflow(workspace.project, agents)
    plugin_configs = {"downbeat@inline": {"options": {"deck": "off"}}} if mode == "off" else None
    with ApiStandIn(smoke.evidence / f"{workspace.name}-api") as api:
        session = smoke.launch(workspace, WORKERS_SIZE, ["downbeat@inline"], [smoke.plugin], plugin_configs, api_base_url=api.base_url, permissions=worker_permissions())
        submit(session, workflow_prompt(script))
        is_done = wait_for_workflow(session, dispatches, lambda: True)
        evidence = [capture(session, "workflow-done"), workspace.debug_log]
        session.save_screen()
        session.stop()
    expect(is_done, f"the deck-{mode} Workflow did not complete its {len(dispatches)} requests within {WORKFLOW_SECONDS} s", evidence)
    return OverheadRun(mode, session.wall_seconds, session.cpu_seconds, len(WORKER_LINE.findall(workspace.debug_text())))


def overhead_summary(runs: list[OverheadRun], mode: str) -> str:
    mine = [run for run in runs if run.mode == mode]
    walls = ", ".join(f"{run.wall_seconds:.1f}" for run in mine)
    cpus = ", ".join(f"{run.cpu_seconds:.1f}" for run in mine)
    return f"deck {mode}: wall {walls} s (median {statistics.median(run.wall_seconds for run in mine):.1f}), CPU {cpus} s (median {statistics.median(run.cpu_seconds for run in mine):.1f})"


def signed_tenths(seconds: float) -> str:
    """Seconds to a tenth with their sign, a difference that rounds to zero as +0.0."""
    return f"{round(seconds, 1) + 0.0:+.1f}"


def scenario_overhead(smoke: Smoke) -> tuple[str, list[Path]]:
    """The same Workflow of eight workers, five tool calls each, with the deck off and on, alternating, three runs each."""
    runs: list[OverheadRun] = []
    evidence = [smoke.evidence]
    for index in range(1, OVERHEAD_RUNS + 1):
        for mode in ("off", "on"):
            expect(time.monotonic() < smoke.deadline, f"the group's time budget was spent after {len(runs)} of {2 * OVERHEAD_RUNS} runs", evidence)
            run = overhead_run(smoke, mode, index)
            print(f"     overhead deck {mode} run {index}: wall {run.wall_seconds:.1f} s, CPU {run.cpu_seconds:.1f} s, {run.worker_lines} worker lines", flush=True)
            runs.append(run)
    off_lines = [run.worker_lines for run in runs if run.mode == "off"]
    on_lines = [run.worker_lines for run in runs if run.mode == "on"]
    expect(all(lines == 0 for lines in off_lines), f"with the deck off the observers wrote worker lines: {off_lines}", evidence)
    expect(all(lines >= len(OVERHEAD_DISPATCHES) for lines in on_lines), f"with the deck on the observers wrote fewer worker lines than workers: {on_lines}", evidence)
    medians = {mode: (statistics.median(run.wall_seconds for run in runs if run.mode == mode), statistics.median(run.cpu_seconds for run in runs if run.mode == mode)) for mode in ("off", "on")}
    difference = f"median difference on - off: wall {signed_tenths(medians['on'][0] - medians['off'][0])} s, CPU {signed_tenths(medians['on'][1] - medians['off'][1])} s"
    return f"{overhead_summary(runs, 'off')}; {overhead_summary(runs, 'on')}; {difference}", evidence


def leftover_processes(root: Path) -> list[str]:
    listing = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True, check=True).stdout
    return [line.strip() for line in listing.splitlines() if str(root) in line]


def leftover_shared_temp_entries(root: Path) -> list[str]:
    """Entries Claude Code left in its default per-user temporary root for projects under the smoke's directory."""
    shared_temp_root = DEFAULT_CLAUDE_TEMP_ROOT / f"claude-{os.getuid()}"
    if not shared_temp_root.is_dir():
        return []
    project_slug = re.sub(r"[^A-Za-z0-9]", "-", str(root))
    return sorted(str(entry) for entry in shared_temp_root.iterdir() if project_slug in entry.name)


def deleted_api_request_logs(root: Path) -> list[Path]:
    """Deletes the stand-in's request logs under `root`, never following a link out of it, and returns their paths."""
    logs = [
        Path(folder) / API_REQUEST_LOG
        for folder, _, files in os.walk(root, followlinks=False)
        if API_REQUEST_LOG in files
    ]
    deleted = [log for log in logs if log.is_file() and not log.is_symlink() and log.resolve().is_relative_to(root)]
    for log in deleted:
        log.unlink()
    return deleted


def prune_artifacts(root: Path, is_passed: bool, is_kept: bool) -> str:
    """Deletes a passing run's API request logs unless `--keep` asked for every artifact; returns the line saying what stays."""
    if not is_passed or is_kept:
        return f"artifacts: {root} (kept everything)"
    deleted = deleted_api_request_logs(root)
    logs = "API request log" if len(deleted) == 1 else "API request logs"
    return f"artifacts: {root} (kept every screen and evidence text; deleted {len(deleted)} {logs}, as every group passed)"


def claude_version(claude: Path, root: Path) -> str:
    config_dir, home = root / "version-check" / "config", root / "version-check" / "home"
    seed_profile(config_dir, home)
    printed = subprocess.run([str(claude), "--version"], capture_output=True, text=True, env=isolated_environment(config_dir, home), timeout=60)
    shutil.rmtree(root / "version-check")
    return printed.stdout.strip() or printed.stderr.strip()


def deck_steps(smoke: Smoke) -> list[Callable[[], None]]:
    """The deck's scenarios: its auto-open, keys, clicks and fill, the alias, two installs and the off switch."""
    return [
        lambda: scenarios_at_130(smoke),
        lambda: smoke.run("b", "auto-open at 160x45", lambda: scenario_at_160(smoke)),
        lambda: smoke.run("c3", "no deck below the dock threshold at 100x40", lambda: scenario_too_narrow(smoke)),
        lambda: smoke.run("c4", f"the detail pane inline in the classic renderer at {DETAIL_CLASSIC_COLUMNS}x24", lambda: scenario_detail_classic(smoke, 24)),
        lambda: smoke.run("c5", f"the detail pane inline in the classic renderer at {DETAIL_CLASSIC_COLUMNS}x30", lambda: scenario_detail_classic(smoke, 30)),
        lambda: smoke.run("c6", "the detail pane beside the docked deck, asked, fullscreen {}x{}".format(*DETAIL_DOCKED_SIZE), lambda: scenario_detail_docked(smoke)),
        lambda: smoke.run("d", "the user-level /orchestrate alias opens the deck", lambda: scenario_alias(smoke)),
        lambda: smoke.run("e", "two installs: one draws", lambda: scenario_two_installs(smoke)),
        lambda: smoke.run("f", "deck off for downbeat@inline", lambda: scenario_deck_off(smoke)),
        lambda: smoke.run("g", f"deck off for {SECOND_INSTALL}@skills-dir", lambda: scenario_owner_key(smoke)),
    ]


def ambient_steps(smoke: Smoke) -> list[Callable[[], None]]:
    """The surfaces drawn while the person types: the band row and its deck button, the toast, the hint and the folds."""
    return [
        lambda: smoke.run("h", "band row and its d by keyboard, fullscreen 130x40", lambda: scenario_band_keyboard(smoke, is_fullscreen=True)),
        lambda: smoke.run("h2", "a click on the band's deck button, fullscreen 130x40", lambda: scenario_band_click(smoke)),
        lambda: smoke.run("h3", "band row and its d by keyboard, classic 130x40", lambda: scenario_band_keyboard(smoke, is_fullscreen=False)),
        lambda: smoke.run("i", "one toast for a blocked stage, fullscreen", lambda: scenario_toast(smoke, is_fullscreen=True)),
        lambda: smoke.run("i2", "one toast for a blocked stage, classic", lambda: scenario_toast(smoke, is_fullscreen=False)),
        lambda: smoke.run("j", "the hint names the finalize command, fullscreen", lambda: scenario_hint(smoke, is_fullscreen=True)),
        lambda: smoke.run("j2", "the hint names the finalize command, classic", lambda: scenario_hint(smoke, is_fullscreen=False)),
        lambda: smoke.run("k", "folds in the classic renderer", lambda: scenario_folds_classic(smoke)),
        lambda: smoke.run("k2", "folds in fullscreen, whole in ctrl+o", lambda: scenario_folds_fullscreen(smoke)),
        lambda: smoke.run("k3", "folds off", lambda: scenario_folds_off(smoke)),
    ]


def workers_steps(smoke: Smoke) -> list[Callable[[], None]]:
    """Live Workflow workers against the API stand-in: attribution, the retry, the Workers tab, the drill-down, the overhead."""
    return [
        lambda: smoke.run("w", "live workers attributed per bind and spawn, a retry at attempt 2, a refused bind unattributed, the Workers tab and the stage drill-down", lambda: scenario_workers_live(smoke)),
        lambda: smoke.run("w2", "the observers' overhead: the same Workflow with the deck off and on, three runs each", lambda: scenario_overhead(smoke)),
    ]


GROUP_STEPS: dict[str, Callable[[Smoke], list[Callable[[], None]]]] = {"deck": deck_steps, "ambient": ambient_steps, "workers": workers_steps}


def run_group(group: str, claude: Path, root: Path, version: str) -> bool:
    """Runs one group's scenarios under its own time budget and prints its summary; True when every one passed."""
    smoke = Smoke(claude, root / group, version)
    print(f"group {group}: artifacts: {smoke.evidence}", flush=True)
    try:
        for step in GROUP_STEPS[group](smoke):
            step()
            smoke.stop_all()
    finally:
        smoke.stop_all()
        shutil.rmtree(smoke.work, ignore_errors=True)
    survivors = leftover_processes(smoke.root)
    if survivors:
        print(f"FAIL {group}: processes left running: {survivors}", flush=True)
    stray_entries = leftover_shared_temp_entries(smoke.root)
    if stray_entries:
        print(f"FAIL {group}: files left in the shared temporary root: {stray_entries}", flush=True)
    failed = [outcome.scenario for outcome in smoke.outcomes if not outcome.is_passed]
    print(f"group {group}: {len(smoke.outcomes) - len(failed)} passed, {len(failed)} failed{': ' + ', '.join(failed) if failed else ''}; artifacts: {smoke.evidence}", flush=True)
    return not failed and not survivors and not stray_entries


def parsed_arguments(arguments: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Live smoke of the Downbeat Deck in real Claude Code sessions.")
    chosen = parser.add_mutually_exclusive_group()
    chosen.add_argument("--group", choices=list(GROUP_STEPS), help="run one group of scenarios; with none, every group runs")
    chosen.add_argument("--serve-api", nargs=2, metavar=("PORT", "LOG_DIR"), help="serve the Messages API stand-in on 127.0.0.1 (port 0: any free one, written to LOG_DIR/api.port)")
    chosen.add_argument("--serve-mcp", metavar="RUN_DIR", help="serve the stub worker MCP server on stdio for the requests of RUN_DIR")
    parser.add_argument("--claude-version", metavar="VERSION", help="run the Claude Code binary whose --version reports VERSION, found by mods/claude-bin.sh")
    parser.add_argument("--keep", action="store_true", help=f"keep every artifact, the stand-in's {API_REQUEST_LOG} logs too, even when every group passes")
    return parser.parse_args(arguments)


def main(arguments: list[str]) -> int:
    options = parsed_arguments(arguments)
    if options.serve_api:
        port, log_dir = options.serve_api
        return serve_api(int(port), Path(log_dir))
    if options.serve_mcp:
        return serve_mcp(Path(options.serve_mcp))
    groups = [options.group] if options.group else list(GROUP_STEPS)
    claude = resolve_claude(options.claude_version)
    root = Path(tempfile.mkdtemp(prefix="downbeat-deck-smoke.")).resolve()
    version = claude_version(claude, root)
    print(f"claude: {claude}", flush=True)
    print(f"version: {version}", flush=True)
    print(f"artifacts: {root} ({'kept whole' if options.keep else f'its {API_REQUEST_LOG} logs deleted if every group passes'})", flush=True)
    version_number = re.search(r"\d+\.\d+\.\d+", version)
    results = [run_group(group, claude, root, version_number.group(0) if version_number else version) for group in groups]
    is_passed = all(results)
    print(prune_artifacts(root, is_passed, options.keep), flush=True)
    return 0 if is_passed else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
