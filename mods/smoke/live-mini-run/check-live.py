#!/usr/bin/env python3
"""Checks the owner's live mini-run: did the deck's worker observers attribute every live worker to its request?

    python3 -I mods/smoke/live-mini-run/check-live.py <debug-log> <run-dir>
    python3 -I mods/smoke/live-mini-run/check-live.py --self-test

Reads the debug log the session wrote (`claude --debug-file <debug-log>`) and the run directory Downbeat wrote
(`<repository>/.downbeat/runs/<run-id>`), and prints PASS or FAIL per claim with its evidence:

- every request whose `.started` holds a start time has at least one attribution line
  (`downbeat worker <agent> bound <request> attempt <n> via bind|spawn`);
- the run holds at least one SubagentStop record (`<request>.json.worker-stopped`), and the agent of each is among
  that request's attributed agents;
- at least one of the run's requests was retried: two or more agents are attributed to it and at least two of them
  have a `via bind` line, since only a bind that returned without an error logs one (the retry from /workflows);
- at least four of the run's requests were attributed;
- report.md's estimated list-price cost covers every dispatch (`for N of N dispatches`), names no unpriced model and is
  at most $20.

Attribution lines for requests that are not request files of the run directory, such as an earlier session's lines
in a reused debug log, count toward no claim. Exits 0 only when every claim holds. Reads only the two paths it is given
and writes nothing. `--self-test` builds synthetic cases in a temporary directory, removed afterwards, and exits 0
only when the passing case passes every claim, the failing case fails every claim, and each case built to break one
claim (no SubagentStop record, a retry whose second agent never bound, a partly priced or unpriced report) fails that
claim and holds the others.
"""

from __future__ import annotations

import html
import json
import re
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ATTRIBUTION = re.compile(r"downbeat worker (\S+) bound ([0-9a-f]{32}) attempt (\d+) via (bind|spawn)")
REQUEST_FILE = re.compile(r"([0-9a-f]{32})\.json")
START_TIME = re.compile(r"\d{1,16}")
ESTIMATE = re.compile(r"estimated list-price cost: \$(\d+(?:\.\d+)?) for (\d+) of (\d+) dispatches")
UNPRICED = re.compile(r"; unpriced: ([^)\n]*)")
ESTIMATE_LINE = "estimated list-price cost:"
SPEND_CAP_USD = 20.0
LEAST_ATTRIBUTED_REQUESTS = 4
LEAST_BOUND_AGENTS_OF_RETRIED = 2

STARTED = "started"
STOPS = "stops"
RETRY = "retry"
COVERAGE = "coverage"
COST = "cost"


@dataclass
class Claim:
    key: str
    title: str
    is_holding: bool
    detail: str


@dataclass
class Estimate:
    """What report.md says the run cost: the dollar figure, how many dispatches it covers of how many, the unpriced models."""

    usd: float
    covered: int
    dispatches: int
    unpriced: str | None


RequestAgents = dict[str, dict[str, set[str]]]


def attributed_agents(debug_text: str) -> RequestAgents:
    """Each attributed request's agents, each with the joins (`bind`, `spawn`) its lines name; two installs that both
    observe log the same line twice, counted once."""
    agents: RequestAgents = {}
    for agent_id, request_id, _, via in ATTRIBUTION.findall(debug_text):
        agents.setdefault(request_id, {}).setdefault(agent_id, set()).add(via)
    return agents


def run_attributions(debug_text: str, run_dir: Path) -> RequestAgents:
    """The attributed agents of the run's own requests only."""
    run_requests = set(request_ids(run_dir))
    return {request_id: agents for request_id, agents in attributed_agents(debug_text).items() if request_id in run_requests}


def request_ids(run_dir: Path) -> list[str]:
    requests = run_dir / "requests"
    if not requests.is_dir():
        return []
    return sorted(match.group(1) for path in requests.iterdir() if (match := REQUEST_FILE.fullmatch(path.name)))


def marker_text(run_dir: Path, request_id: str, suffix: str) -> str | None:
    path = run_dir / "requests" / f"{request_id}.json.{suffix}"
    return path.read_text(errors="replace") if path.is_file() else None


def started_requests(run_dir: Path) -> list[str]:
    """The requests whose `.started` marker holds a start time, not reconcile's `cancelled-before-start`."""
    return [request_id for request_id in request_ids(run_dir) if START_TIME.fullmatch((marker_text(run_dir, request_id, "started") or "").strip())]


def subagent_stops(run_dir: Path) -> list[tuple[str, str]]:
    """(request, agent) of every stop record of kind SubagentStop that names an agent."""
    stops = []
    for request_id in request_ids(run_dir):
        text = marker_text(run_dir, request_id, "worker-stopped")
        try:
            record = json.loads(text) if text is not None else None
        except ValueError:
            record = None
        if isinstance(record, dict) and record.get("kind") == "SubagentStop" and isinstance(record.get("agentId"), str):
            stops.append((request_id, record["agentId"]))
    return stops


def estimate_line(run_dir: Path) -> str | None:
    report = run_dir / "report.md"
    if not report.is_file():
        return None
    return next((line for line in report.read_text(errors="replace").splitlines() if ESTIMATE_LINE in line), None)


def estimate_of(line: str) -> Estimate | None:
    found = ESTIMATE.search(line)
    if found is None:
        return None
    unpriced = UNPRICED.search(line)
    return Estimate(float(found.group(1)), int(found.group(2)), int(found.group(3)), html.unescape(unpriced.group(1)).strip() if unpriced else None)


def short(request_id: str) -> str:
    return request_id[:8]


def bound_agents(agents: dict[str, set[str]]) -> list[str]:
    return [agent_id for agent_id, joins in agents.items() if "bind" in joins]


def started_claim(run_dir: Path, agents: RequestAgents) -> Claim:
    started = started_requests(run_dir)
    missing = [short(request_id) for request_id in started if request_id not in agents]
    detail = f"{len(started)} started, unattributed: {missing}" if missing else f"all {len(started)} started requests attributed"
    return Claim(STARTED, "every started request has an attribution line", bool(started) and not missing, detail if started else "no request has a start time")


def stop_claim(run_dir: Path, agents: RequestAgents) -> Claim:
    title = "the run has SubagentStop records and each one's agent is among its request's attributed agents"
    stops = subagent_stops(run_dir)
    if not stops:
        return Claim(STOPS, title, False, "no SubagentStop record names an agent, so no stop ties an agent to its request")
    strangers = [f"{short(request_id)}:{agent_id}" for request_id, agent_id in stops if agent_id not in agents.get(request_id, {})]
    detail = f"{len(stops)} SubagentStop records, agent not attributed to its request: {strangers}" if strangers else f"all {len(stops)} SubagentStop agents attributed to their request"
    return Claim(STOPS, title, not strangers, detail)


def retry_claim(agents: RequestAgents) -> Claim:
    title = f"a request has {LEAST_BOUND_AGENTS_OF_RETRIED} or more agents that bound it"
    retried = {short(request_id): len(bound_agents(found)) for request_id, found in agents.items() if len(bound_agents(found)) >= LEAST_BOUND_AGENTS_OF_RETRIED}
    if retried:
        return Claim(RETRY, title, True, f"requests bound by two or more agents: {retried}")
    unbound = {short(request_id): f"{len(found)} agents, {len(bound_agents(found))} bound" for request_id, found in agents.items() if len(found) >= LEAST_BOUND_AGENTS_OF_RETRIED}
    detail = f"no request was bound by two agents; with two or more agents but fewer binds: {unbound}" if unbound else "no request was attributed to two agents"
    return Claim(RETRY, title, False, detail)


def coverage_claim(agents: RequestAgents) -> Claim:
    return Claim(COVERAGE, f"at least {LEAST_ATTRIBUTED_REQUESTS} requests were attributed", len(agents) >= LEAST_ATTRIBUTED_REQUESTS, f"{len(agents)} requests attributed")


def cost_claim(run_dir: Path) -> Claim:
    title = f"report.md prices every dispatch and estimates at most ${SPEND_CAP_USD:.0f}"
    line = estimate_line(run_dir)
    estimate = estimate_of(line) if line is not None else None
    if estimate is None:
        return Claim(COST, title, False, f"report.md names no estimated list-price cost: {line.strip() if line else 'no estimate line'}")
    problems = []
    if estimate.covered < estimate.dispatches:
        problems.append(f"{estimate.dispatches - estimate.covered} of {estimate.dispatches} dispatches not priced")
    if estimate.unpriced:
        problems.append(f"unpriced: {estimate.unpriced}")
    if estimate.usd > SPEND_CAP_USD:
        problems.append(f"over ${SPEND_CAP_USD:.0f}")
    detail = f"report.md estimates ${estimate.usd:.4f} for {estimate.covered} of {estimate.dispatches} dispatches"
    return Claim(COST, title, not problems, f"{detail}; {'; '.join(problems)}" if problems else detail)


def claims_of(debug_text: str, run_dir: Path) -> list[Claim]:
    agents = run_attributions(debug_text, run_dir)
    return [started_claim(run_dir, agents), stop_claim(run_dir, agents), retry_claim(agents), coverage_claim(agents), cost_claim(run_dir)]


def print_claims(claims: list[Claim], prefix: str = "") -> None:
    for claim in claims:
        print(f"{prefix}{'PASS' if claim.is_holding else 'FAIL'} {claim.title}: {claim.detail}", flush=True)


def check(debug_log: Path, run_dir: Path) -> int:
    if not debug_log.is_file() or not run_dir.is_dir():
        print(f"FAIL inputs: need an existing debug log and run directory, got {debug_log} and {run_dir}", flush=True)
        return 1
    claims = claims_of(debug_log.read_text(errors="replace"), run_dir)
    print_claims(claims)
    is_passed = all(claim.is_holding for claim in claims)
    print("PASS live mini-run" if is_passed else "FAIL live mini-run", flush=True)
    return 0 if is_passed else 1


def write_request(run_dir: Path, request_id: str, markers: dict[str, str]) -> None:
    requests = run_dir / "requests"
    requests.mkdir(parents=True, exist_ok=True)
    (requests / f"{request_id}.json").write_text(json.dumps({"id": request_id, "dispatch": {"role": "implementer"}}))
    for suffix, text in markers.items():
        (requests / f"{request_id}.json.{suffix}").write_text(text)


def attribution_line(agent_id: str, request_id: str, attempt: int, via: str) -> str:
    return f"2026-10-19T10:00:00.000Z [DEBUG] [downbeat-dev] $.ui.log (to debug): downbeat worker {agent_id} bound {request_id} attempt {attempt} via {via}"


def synthetic_id(digit: str) -> str:
    """A request id of one repeated hex digit, so each synthetic request's short form differs."""
    return digit * 32


def stop_record(agent_id: str) -> str:
    return json.dumps({"kind": "SubagentStop", "agentId": agent_id, "transcript": "/t.jsonl", "models": ["claude-opus-5-5"], "efforts": ["low"], "at": "2026-10-19T10:05:00.000Z"})


def report_text(usd: float, covered: int = 5, unpriced: str = "") -> str:
    unpriced_tail = f"; unpriced: {unpriced}" if unpriced else ""
    return (
        f"# Report\n\nDispatches: 5; estimated list-price cost: ${usd:.4f} for {covered} of 5 dispatches "
        f"(Anthropic list prices retrieved 2026-10-02; not an invoice{unpriced_tail})\n"
    )


def mini_run(root: Path, name: str, has_stop_records: bool = True, is_retry_bound: bool = True, report: str = report_text(3.2)) -> tuple[str, Path]:
    """Five started requests, each attributed by its spawn and its bind; the first retried by a second agent, which
    binds it unless `is_retry_bound` is false (it is then joined by a spawn line alone); a SubagentStop record naming
    each request's first agent unless `has_stop_records` is false; `report` as report.md."""
    run_dir = root / name / ".downbeat" / "runs" / "deck-live-mini-run-0123456789ab"
    lines = []
    for digit in "12345":
        request_id = synthetic_id(digit)
        agent_id = f"a{digit * 16}"
        write_request(run_dir, request_id, {"started": "1792400000000", **({"worker-stopped": stop_record(agent_id)} if has_stop_records else {})})
        lines += [attribution_line(agent_id, request_id, 1, "spawn"), attribution_line(agent_id, request_id, 1, "bind")]
    lines.append(attribution_line("aretried000000001", synthetic_id("1"), 2, "bind" if is_retry_bound else "spawn"))
    run_dir.joinpath("report.md").write_text(report)
    return "\n".join(lines) + "\n", run_dir


def failing_case(root: Path) -> tuple[str, Path]:
    """A started request with no line, a stop record whose agent bound another request, no retry and three requests of
    the run attributed, $25; a request outside the run has two bound agents, which must count toward neither claim."""
    run_dir = root / "fail" / ".downbeat" / "runs" / "deck-live-mini-run-ba9876543210"
    lines = []
    for digit in "abc":
        request_id = synthetic_id(digit)
        write_request(run_dir, request_id, {"started": "1792400000000"})
        lines.append(attribution_line(f"a{digit * 16}", request_id, 1, "bind"))
    foreign_request_id = synthetic_id("d")
    lines += [attribution_line(f"a{'d' * 16}", foreign_request_id, 1, "bind"), attribution_line("aforeign000000002", foreign_request_id, 2, "bind")]
    write_request(run_dir, synthetic_id("f"), {"started": "1792400000000", "worker-stopped": stop_record(f"a{'a' * 16}")})
    run_dir.joinpath("report.md").write_text(report_text(25.0))
    return "\n".join(lines) + "\n", run_dir


SINGLE_CLAIM_CASES: list[tuple[str, str, Callable[[Path], tuple[str, Path]]]] = [
    ("no SubagentStop record", STOPS, lambda root: mini_run(root, "no-stops", has_stop_records=False)),
    ("a retry whose second agent never bound", RETRY, lambda root: mini_run(root, "retry-unbound", is_retry_bound=False)),
    ("a report pricing 4 of 5 dispatches", COST, lambda root: mini_run(root, "partly-covered", report=report_text(3.2, covered=4))),
    ("a report naming an unpriced model", COST, lambda root: mini_run(root, "unpriced", report=report_text(3.2, unpriced="claude-opus-9&#95;preview"))),
]


def is_single_failure(claims: list[Claim], failing_key: str) -> bool:
    return all(claim.is_holding == (claim.key != failing_key) for claim in claims)


def self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="check-live-self-test.") as directory:
        root = Path(directory)
        passing = claims_of(*mini_run(root, "pass"))
        failing = claims_of(*failing_case(root))
        single = [(label, key, claims_of(*build(root))) for label, key, build in SINGLE_CLAIM_CASES]
    print_claims(passing, "passing case: ")
    print_claims(failing, "failing case: ")
    for label, _, claims in single:
        print_claims(claims, f"{label}: ")
    wrong = [] if all(claim.is_holding for claim in passing) else ["the passing case"]
    wrong += [] if not any(claim.is_holding for claim in failing) else ["the failing case"]
    wrong += [label for label, key, claims in single if not is_single_failure(claims, key)]
    if wrong:
        print(f"FAIL self-test: a verdict is wrong for {', '.join(wrong)}", flush=True)
        return 1
    print("PASS self-test: the passing case passes every claim, the failing case fails every claim and each single-claim case fails its claim alone", flush=True)
    return 0


def main(arguments: list[str]) -> int:
    if arguments == ["--self-test"]:
        return self_test()
    if len(arguments) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    return check(Path(arguments[0]), Path(arguments[1]))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
