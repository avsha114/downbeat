# Changelog

## 1.1.1 - Atomic worker records (2026-12-22)

- Workers: leases and completions are written atomically. A reader never meets a half-written file, which on a busy machine could fail a worker's bind with `Unexpected end of JSON input`.

## 1.1.0 - Deck banner and current list prices (2026-12-21)

- Deck: in a pane at least 44 rows tall the deck draws the Downbeat banner above its header.
- Report: the estimated cost has list prices for Opus 5.6, Sonnet 5.6 and Fable 5.2.
- Docs: a shorter README with a quick start. The full reference is `docs/reference.md`.
- A plugin directory icon.

## 1.0.0 - First release (2026-12-20)

- Planning and orchestration commands, isolated worker agents, risk-selected review with bounded repairs, and two mods: checkpoint, and progress, which draws the deck.
