---
name: research
description: Methodical tech research. WebSearch + WebFetch → citations → decision memo in the research directory.
argument-hint: "<topic>"
allowed-tools: Read, Write, Edit, WebSearch, WebFetch, Agent, Skill, AskUserQuestion, Bash(git:*), Bash(rtk git:*), Bash(npx tsx:*), Bash(rtk npx tsx:*)
---

# /research

Resolve `${CLAUDE_PLUGIN_ROOT}`. `<researchDir>` is `docs.researchDirPattern` from `npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" config` (if it cannot run, read `orchestrate-plan.config.json` in `<PLUGIN_ROOT>`, `${CLAUDE_CONFIG_DIR:-~/.claude}`, then `<repo>/.claude`; later wins). Research is single-shot: ask nothing in flight. Only for a highly ambiguous topic, read `runtime/decisions.md` and ask one clarifying question first.

## Argument resolution

- `<topic>`: required free-form text; if it has several on-disk incarnations, name the analyzed one in the first status line.
- Detect current year for fresh search queries.

## Flow

### Phase 1 — SCAN
Run:
1. WebSearch with query `<topic> <current-year>`.
2. WebSearch with query `<topic> official docs site:<best-guess-vendor-domain>` (if vendor known).
3. WebSearch with query `<topic> "RFC" OR "proposal" OR "issue"` for community signals.

Collect top 5 unique URLs across all queries, shortlisting through the cheapest layer that answers the field for all candidates at once (registry/API JSON) before any page fetch. When a search operator or domain filter returns nothing, confirm the tool honours it before calling the source empty; fall back to fetching the source's feed/API directly.

### Phase 2 — EXTRACT
For each URL: `WebFetch(url, prompt="Extract: title, publication date, author, top 5 key claims, any benchmark numbers. For a rank or superlative claim (dominant, most common, primary) quote the source's own results table or figure with its full distribution, not the abstract; for a cannot/immune-to claim quote the passage or code describing the data path that would carry the failure")` for prose only; anything cited verbatim or positionally (file:line, a theorem, a terms/licence/pricing link) is fetched raw (raw.githubusercontent.com, the PDF, arXiv `/html/<id>` unversioned) and read locally, since WebFetch paraphrases. Repo URLs record the SHA read plus whether path and identifier survive at HEAD; a source frozen or superseded there never evidences current state. To show that a docs site mirrors repo source you have locally, check it once, not page by page: fetch its `/llms-full.txt` (else `/llms.txt`) raw, cut it at each page's title-plus-`URL:` header, and word-diff each page against its source file with `git diff --no-index --word-diff=porcelain --word-diff-regex='[[:alnum:]]+' <source.mdx> <page.txt>`, which ignores markup, bullets and emphasis. Only frontmatter, the page header and heading anchors should differ; quote matching pages from the local source.

If a URL fails to fetch, take the one fallback its failure signature maps to (**Fetch fallbacks** below) before dropping it — never retry the same fetch; if total <3 successful fetches, run another WebSearch round. For every candidate that is a dependency (library, model, dataset), also fetch its registry record for the licence of code, weights AND training data ("no licence declared" is a blocker, never a blank) and state in one sentence when it returns nothing (its abstain condition); append both to that source's `content` — disqualifiers are cheaper to check than qualifiers.

### Phase 3 — SYNTHESIZE
Dispatch `role-research-synth` (`subagent_type: role-research-synth`) with `{TOPIC, CONTEXT, SOURCES, DESTINATION}`, where DESTINATION is `<researchDir>/YYYY-MM-DD-<topic-slug>.md`, and wait for its result (`run_in_background: false` where the Agent tool offers it); a task handle or launch notice is not one.

Capability/compatibility verdicts cite the shipped artifact (type definitions, response schema) or an executed probe appended to SOURCES, never only a changelog line, feature page, or an HTTP 200 from a file host.

### Phase 3.5 — REFUTE
For each entry under the memo's `## Critical claims`, WebFetch one primary source not already in SOURCES (changelog, registry, licence/pricing page, spec) with `prompt="Does this page confirm or contradict: <claim>? Quote the deciding line."` and set its status to `CONFIRMED [M]`, `DRIFTED: <relocated citation> [M]`, `PARTIALLY-TRUE: <fix> [M]`, `FALSE: <fix> [M]` (append the source to `## Sources`) or `UNVERIFIABLE`. A correction that changes the recommendation carries the same ⚠️ marker into `## Recommendation`. A memo saved with any `PENDING` status is a violation.

### Phase 4 — DECIDE
The memo role-research-synth wrote to DESTINATION, with the Phase 3.5 statuses applied, IS the decision memo.

**Delivery mode.** Method and destination are separable: when invoked headless under a caller's output contract (a structured result, "no report files"), apply Phases 1–4 in full and emit the memo through that contract, skipping the file write and Phase 5. Skipping the method because the destination does not fit is the violation.

**Published copies.** When the memo is also published as an artifact, record the artifact URL and exact published filename in the memo header (beside **Date:**) and in the project memory entry, so the next session updates rather than re-creates it. When the delivery target cannot be re-read for an in-place update, say so, finish the content at the source file, and ask the owner; never work around access controls.

### Phase 5 — COMMIT
Run:
```bash
git add "<DESTINATION>" && git commit -m "research: <topic>"
```

## Output

Print:
- File path of the decision memo.
- Recommendation (one paragraph from the memo).
- Source count + freshness check (any stale?).

**Handoff contract.** The memo is the next session's entry point (usually `/plan-dev`), so before printing: (a) every path it references is durable — anything under a scratchpad or `/tmp` is copied into the repo (ignored by version control if needed) and the durable path recorded; (b) a memo it supersedes gets `**Superseded by:** <path>` in its header, never left standing; (c) decisions-in-force live only under `## Recommendation` and `## Risks + open questions`; (d) a sensitive artifact (personal data, secrets, non-publishable data) carries its handling constraint beside its recorded path. An ephemeral pointer or an un-amended superseded memo is the violation.

## Fetch fallbacks

A blocked source fails in a recognisable way; each signature has one cheap next step, taken once:

- **403 / bot-block** → refetch through a read-through text proxy (`r.jina.ai/<url>`).
- **429, or a source with a structured mirror** (forum threads with a public items API) → fetch its API/feed, the same layer Phase 1 falls back to.
- **Hard-blocked canonical page** (Q&A sites, paywalled blogs) → WebSearch two or three of the content's distinctive literals in quotes (constants, kernel sizes, API names) to find a gist/blog mirror carrying the same text.
- **Repo wiki/tree pages** → fetch the raw file; code beats rendered prose for exact parameters.
- **JS-challenge HTML** (security checkpoint page) → every rung above will fail; mark the source inaccessible at once.
