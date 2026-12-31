# Changelog

## 1.1.2 - Widget panes and steadier mod tests (2026-12-31)

- Deck: as a widget, the desktop app's small form of a minimized pane, the deck and the detail pane draw their mini at any height, with no controls, and say that the expanded pane shows the rest.
- Actions: when an app was asked to take a copy or a fill and none answered, the deck says that the clipboard or the prompt may hold the text, not that another plugin refused it.
- Deck: recently cleaned run texts are kept from one scan to the next, and redaction skips the patterns a text cannot match, so a scan or redraw of a large run costs less.
- Mods: they type-check against Claude Code 2.1.358.
- Mod tests: an assertion on elapsed time compares times read in the same run, not a fixed number of milliseconds, so it depends less on the speed and load of the machine. `mods/kit-check.sh` counts a failure whose message starts `elapsed time:` as a wall-clock failure, and when a run has no other kind it runs each red file again alone.
- This changelog. A version notice on resume names it.

## 1.1.1 - Atomic worker records (2026-12-22)

- Workers: leases and completions are written atomically. A reader never meets a half-written file, which on a busy machine could fail a worker's bind with `Unexpected end of JSON input`.

## 1.1.0 - Deck banner and current list prices (2026-12-21)

- Deck: in a pane at least 44 rows tall the deck draws the Downbeat banner above its header.
- Report: the estimated cost has list prices for Opus 5.6, Sonnet 5.6 and Fable 5.2.
- Docs: a shorter README with a quick start. The full reference is `docs/reference.md`.
- A plugin directory icon.

## 1.0.0 - First release (2026-12-20)

- Planning and orchestration commands, isolated worker agents, risk-selected review with bounded repairs, and two mods: checkpoint, and progress, which draws the deck.
