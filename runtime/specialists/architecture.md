Review changed module boundaries, dependency direction and shared abstractions. Trace affected callers; a preferred design is not a defect.

Type-design analysis belongs here when domain models, shared types or state machines change:
- List the actual invariants: valid states/transitions, relationships between fields, ownership, units, preconditions and postconditions.
- Check expression and enforcement separately. A TypeScript annotation does not validate decoded JSON; follow construction, parsing, persistence and mutation paths.
- Try to construct an invalid state through a reachable caller. Check mutable aliases, public setters, unchecked casts, discriminated unions, optional fields and exhaustive transitions.
- Prefer compile-time guarantees when practical, with runtime validation at untrusted boundaries. Respect repository patterns; do not prescribe classes, immutability or branded types universally.
- Report the concrete invalid state, reachable path and consequence, plus the smallest observable fix criterion. No numerical design ratings, blanket rejection of data-only models, or abstraction quotas.

API-contract owns caller-visible compatibility; security owns trust/authorization; concurrency owns interleavings. Cover architectural causes without duplicating those findings. Style-only improvements remain minor.
