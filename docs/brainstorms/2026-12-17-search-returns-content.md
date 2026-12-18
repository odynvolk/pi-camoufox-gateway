# Requirements — search that returns content (ledger 1.1)

**Source:** `docs/improvements/2026-10-18-functionality.md` → `### 1.1 Search that returns content, not just pointers`
**Date:** 2026-12-17
**Status:** approved for planning (01→02 gate pending user sign-off)

## Problem

`camoufox_search` returns pointers only. Every result the model wants to evaluate costs a full
extra tool call **and** a fresh navigation — a different url is a different tab, and the cache keys
on url *and* offset, so a continuation is not a second read of a held page. Turn count is the
dominant cost of a research question, and this is where it's paid.

The `resolve: true` escape hatch addressed a different, narrower gap (Google `goto` wrappers,
`google.com/goto?url=…`, not locally decodable) at one page-load per wrapper. It is barely used,
and once a call visits results for content, destination attribution arrives for free: it is
subsumed. The author's decision (2026-12-17): **1.1 replaces `resolve`**, breaking change accepted.

## Goals

- One `camoufox_search(query, { content: true })` call returns the top results *with* readable text,
  so the model can pick the 1–2 pages worth a real `read` without spending a call per candidate.
- `resolve` is gone: no dual-running, no deprecation alias. A call still sending `resolve` is refused
  pre-flight, code `unsupported`, the message naming `content: true` and that destinations are now
  reported automatically for visited results.
- Content-mode results carry their **resolved destination url** — wrappers included — as provenance,
  so every block of returned text names the page it came from.
- A dead page never sinks the call: per-result failures degrade that result to a pointer with a
  reason drawn from `read`'s existing error vocabulary (`navigation_failed`, `non_html_resource`,
  `wall`, `timeout`, …). Only caller abort propagates.
- Visited pages land in `read`'s url-keyed cache, so the follow-up `read(url)` on a promising result
  is a cache hit and reports the page's age honestly.

## Non-goals

- **Not answering, selecting.** Content mode optimizes selection; deep reading stays `read`'s
  exclusive job. None of `read`'s knobs (`region`, `schema`, `fresh`, `maxAgeMs`) cross into search.
- **No config default.** Opt-in is per call only — the model passes `content: true` in the tool args.
  No config key may default it on: a default would let searches visit pages nobody asked for, which
  is the policy the §1.1 acceptance conditions refuse (`maxAgeMs`' no-config-key precedent).
  Teaching the model when to ask is the tool description's job.
- **No external services.** Jina's s.jina.ai is prior art, not a dependency. Only our own gateway's
  `/tabs/open` + `/tabs/{id}/snapshot`, both already wired.
- **No region-scoped snippets, no offset prefetch** (option C, deferred).
- **No clean-urls-only path.** The resolve-only ask ("unwrap them, no content") ceases to exist:
  plain pointer searches keep `goto` wrappers raw (honest, marked as wrappers, still navigable —
  `read` follows them and reports the final url).

## Approach options

- **A — minimal, "read in a loop".** Content mode calls `read`'s existing page-fetch internals
  (open → settle → snapshot → classify → attribute) per result, with `src/resolve.ts`'s
  bounded-concurrency pool and deadline reused as the fetch wrapper. Cheapest to build; two call
  patterns of the same fetch can drift.
- **B — shared page-visit unit.** Extract one module that owns "visit a page", both tools call it.
  Strongest anti-drift guarantee (the #34 lesson: a guard must run where the value arrives again).
  Costs an extraction refactor now.
- **C — ideal.** B plus region-scoped snippets and continuation prefetch. Speculative budget spend;
  deferred.

## Recommended direction

**A, chosen by the author (2026-12-17)**, with the drift risk answered by tests rather than by
structure: a table-driven **contract test suite** drives the same page fixtures through both
`camoufox_read` and content-mode `camoufox_search` and pins identical page-visit behavior —
settle posture, `non_html_resource` classification, destination provenance, address-guard
enforcement on every content navigation. If the two paths ever disagree about what a visit means,
the suite fails.

Parameter shape (decided in dialog):

- `content?: boolean` — opt-in per call; default `false`.
- `perResultMaxChars?: number` — integer, default **2000**; **capped, not rounded**, at
  `read.maxCharsCeiling` (40 000), in the `maxChars` idiom: malformed (non-positive-integer) values
  are refused `unsupported`, naming the argument; the output says which limit cut a result short.
- Content is fetched for the **top `min(n, 5)`** results (Jina's s.jina.ai shape); results beyond
  the 5th stay pointers. 5 × 2000 ≈ 2.5K tokens — a search affordable alongside its follow-up reads;
  a caller wanting depth asks `content: true, perResultMaxChars: 12000` explicitly.
- Per-result output names the visited **destination** url (wrapper-free) so provenance is explicit
  per block; degradations print the pointer line plus the reason code.
- `structuredContent` grows per-result fields for content/degradation state; the old `resolved` /
  `resolveError` fields retire with the resolve path.

## Success criteria

- `content: true` returns ≤ 5 content blocks + pointer lines, each block attributed to its
  destination url; the whole call fits one tool response and one turn.
- A `resolve: true` call is refused before any navigation, code `unsupported`, message naming
  `content: true`.
- Mixed-outcome fixture (one wall, one PDF, one timeout among 5): the call returns 2 contents +
  3 pointers with reasons, no error raised. Caller abort mid-fetch propagates, tabs closed.
- Contract suite pins read/search agreement on the same fixtures.
- Follow-up `read` on a content-searched url is a cache hit with age reported.
- Every content navigation passes the address guard at both ends, like every other navigation; a
  fixture proves a `blockedHosts`/internal destination is refused in content mode.
- `NODE_ENV=test npm test` green; `tsc --noEmit` clean; README + CONTEXT.md updated (Resolve entry
  retired/rewritten; `goto URL` stays — wrappers still exist, they're just navigated-past now);
  the improvements ledger marks 1.1 closed with a shipped note.

## Domain vocabulary

- **Content mode** — the opt-in `content: true` behavior: search visits top results and returns
  attributed text, replacing the resolve-only path.
- **Pointer (result)** — a search result returned as title/url/snippet only — the default, and the
  degradation shape for a failed visit.
- **Destination** — the url the gateway reports after navigation; content-mode provenance names it,
  never the wrapper.
- CONTEXT.md: the **Resolve** entry retires (or is rewritten to the content-fetch pool); **goto URL**
  stands unchanged.
