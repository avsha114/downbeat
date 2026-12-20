---
name: brainstorming
description: Use before any creative work - creating features, building components, adding functionality, or modifying behavior. Explores user intent, requirements and design before implementation.
---

# Brainstorming Ideas Into Designs

Turn ideas into fully formed designs and specs through collaborative dialogue: understand project context, ask questions one at a time, present the design, get approval.

<HARD-GATE>
Do NOT invoke any implementation skill, write any code, scaffold any project, or take any implementation action until you have presented a design and the user has approved it. This applies to EVERY project regardless of perceived simplicity.
</HARD-GATE>

**No project is "too simple to need a design."** A todo list, a single-function utility, a config change — all go through this. The design can be a few sentences, but you MUST present it and get approval. "Simple" projects are where unexamined assumptions cause the most wasted work.

## Checklist

Create a task for each item, complete in order:

1. **Explore project context** — files, docs, recent commits
2. **Ask clarifying questions** — one at a time; purpose, constraints, success criteria
3. **Propose 2-3 approaches** — trade-offs plus your recommendation
4. **Present design** — sections scaled to complexity, approval after each section
5. **Write design doc** — save and commit (default `docs/dev/<feature>/specs/YYYY-MM-DD-<feature>-design.md`, `docs/dev/standalone/specs/` for standalone work; user preferences override)
6. **Spec self-review** — placeholders, contradictions, ambiguity, scope
7. **User reviews written spec** — before proceeding
8. **Transition** — `/plan-epic <feature>` when the design needs several independently useful plans, else the writing-plans skill

**The terminal state is `/plan-epic` or writing-plans.** Nothing else follows brainstorming.

## The Process

**Understanding the idea:**

- Check current project state first (files, docs, recent commits)
- Before detailed questions, assess scope: if the request describes multiple independent subsystems, flag it immediately. Help the user decompose into sub-projects (what pieces, how related, what order). Sub-projects of one feature form an epic: design it here, then `/plan-epic` turns the committed design doc into scoped plans. Unrelated sub-projects each get their own brainstorm, starting with the first.
- Ask questions one at a time. Only one question per message; break multi-part topics into separate questions.
- Prefer multiple choice when possible; open-ended is fine too.
- When the user arrives with a design sketch, audit it against repo and prior-art evidence first and present per-element verdicts (keep / correct, cited); ask only the decisions that survive as open — one at a time still governs those.

**Exploring approaches:**

- Propose 2-3 approaches with trade-offs
- Lead with your recommended option and explain why, citing project-local evidence; say explicitly when an option is literally what the user asked for, and offer the menu only as confirmation of the argued default
- If a prior doc frames an all-or-nothing choice from one aggregate number, split it by the dimension that could hide a subgroup before trusting it — the split usually exposes a partial option
- Before adding persisted state for a value that "was never recorded", check whether an artifact already produced encodes it (metadata, headers); recover only from an immutable pristine ancestor, never the defective path's own output, and refuse or mark pending when recovery fails rather than guess. Recovery beats new state: no migration, and it cannot disagree with what the user sees.

**Presenting the design:**

- Scale each section to its complexity: a few sentences if straightforward, up to 200-300 words if nuanced
- Ask after each section whether it looks right so far
- Cover: architecture, components, data flow, error handling, testing
- Go back and clarify when something doesn't make sense

**Design for isolation and clarity:**

- Break the system into units with one clear purpose each, well-defined interfaces, independently understandable and testable
- For each unit: what does it do, how do you use it, what does it depend on?
- If someone can't understand a unit without reading its internals, or can't change internals without breaking consumers, the boundaries need work
- Large files are a signal of doing too much

**Working in existing codebases:**

- Explore current structure before proposing changes. Follow existing patterns.
- When a brief says "read Z before designing", report what reading Z did to the design — confirmed / inverted / narrowed — with a file:line per claim; citing Z without the delta is not grounding.
- Include targeted improvements where existing problems affect the work; don't propose unrelated refactoring.

## After the Design

**Spec self-review** (after writing the doc, fix issues inline, no re-review):

1. **Placeholder scan:** any TBD/TODO/vague requirements? Fix.
2. **Internal consistency:** sections contradict? Architecture matches features?
3. **Scope check:** focused enough for a single plan, or needs decomposition?
4. **Ambiguity check:** any requirement readable two ways? Pick one, make explicit.

**User review gate:**

> "Spec written and committed to `<path>`. Please review it and let me know if you want to make any changes before we start writing out the implementation plan."

Wait for response. Changes requested → make them, re-run self-review. Proceed only on approval, then transition (step 8).

## Key Principles

- **One question at a time** — don't overwhelm
- **Multiple choice preferred** — easier to answer
- **YAGNI ruthlessly** — remove unnecessary features from all designs
- **Explore alternatives** — always 2-3 approaches before settling
- **Incremental validation** — approval per section before moving on
