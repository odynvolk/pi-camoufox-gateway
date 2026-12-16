# Requirements — region-scoped read (ledger 1.2)

**Source:** `docs/improvements/2026-10-18-functionality.md` → `### 1.2 Scope read to a content region`
**Date:** 2026-12-13
**Status:** approved for planning (01→02 gate pending user sign-off)

## Problem

`camoufox_read` returns the whole accessibility tree: nav, footer, cookie banner, and article alike.
On a measured 97,780-char page the article may be ~20% of it, so the 12,000-char default budget is
largely spent on chrome. The model either pays for chrome or asks for an oversized read.

## Goals

- `camoufox_read(url, { region: "article" })` returns the content region, not page chrome.
- The default budget stays small *and* stays useful — the honest answer to "the model will just ask for 500k".
- Provenance is unchanged: what is returned is still the transcript of the page at that url.

## Non-goals

- Raw `expression` exposure — the ledger's actively-refused endpoint posture is unchanged; we call
  `POST /tabs/{id}/evaluate` with our own hard-coded template only.
- Model-supplied CSS selectors for region (unlike `waitFor`, which keeps its own posture).
- Scoped `schema`/x-ref extraction — refused in v1, semantics undefined while refs come from the full tree.
- Upstream first-class region scoping — not blocked on it, not waiting for it.
- Screenshots, LLM-in-the-path, address-guard changes.

## Approach options

| Route | Tradeoff |
| --- | --- |
| A — slice the existing snapshot between anchors | No new endpoint, cheap; imprecise — the a11y tree has no DOM structure markers, and precision is the whole point |
| B — fixed internal expression template via `POST /tabs/{id}/evaluate` | Precise DOM scoping; consumes a 10th endpoint, adds an evaluate failure class; model-facing surface stays a closed token |
| C — ask upstream for first-class region scoping | Cleanest contract, but blocks the feature on an external repo |

## Recommended direction

**Route B, decided in dialog.** A hard-coded internal expression template (resolving `article`,
`[role=main]`, `main`) is sent to `/evaluate` by the tool alone; the model only ever sends the closed
token `region: "article"` in v1. This deletes the form-control/credential attack class (`input[value]`,
`document.cookie`) rather than policing it — there is no selector parsing on user input to get wrong.

Behavior contract:

- **No match → degrade with a note**: full page returned, note says scoping did not happen (the
  `waitFor` skipped/refused posture).
- **Evaluate failure/hang → same posture**: degrade with a note, once, no retry pile-on.
- **Cache key gains `region`** (url + offset + region) — otherwise a cached full page answers a scoped request.
- **`maxChars` budgets the region text** — that is the point of the feature.
- **`region` + `schema` → refused** in v1, with a message that says why and what to do instead.

## Success criteria

- A fixture-backed test shows chrome excluded and article text present for `region: "article"`.
- Posture tests: scoped hit, no-match note, evaluate-failure note, `region`+`schema` refusal,
  cache-key separation (scoped miss after full-page hit and vice versa).
- The existing OpenAPI fixture-conformance test gates the new `/evaluate` endpoint consumption.
- `README.md` documents `region`; ledger 1.2 closed in place per the ledger's own convention.
- Full suite green, `tsc --noEmit` clean.

## Domain vocabulary

- **Region** — a closed-token content scope for `read`; v1 has exactly one token, `article`.
- **Expression template** — a fixed piece of JS owned by this repo, sent to `/evaluate`; never
  constructed from model input.
- **Degrade with a note** — return the useful fallback plus an explicit field/note stating the
  enhancement did not happen; the repo's established `waitFor` posture.

## Premise challenge (recorded)

Ledger open question 3 notes there is no failure-code usage data, so budget-vs-scoping is a measured
guess; the ~20%-of-97,780-chars measurement grounds the specific claim, and the degrade-with-note path
keeps the guess falsifiable. Rejected alternatives: `innerText` default (existing refused non-goal),
upstream-only request (blocks the feature).
