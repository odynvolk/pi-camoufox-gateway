# Plan: `camoufox_read` says what a document is — content-type classification

> Status: done

Branch: `feat/content-type-classification`
Date: 2026-12-16
Baseline: `1beebc7` (530 tests passing, `tsc --noEmit` clean)
Upstream item: `docs/improvements/2026-10-18-functionality.md` → `### 2.3 Content-type awareness — PDFs first`, **classify half only**
Review: **strict** — `docs/plans/reviews/2026-12-16-content-type-classification-strict-review.md` (F1–F3, all fixed)
and `docs/plans/reviews/2026-12-16-content-type-classification-ocr-fixes-review.md` (H1, M1–M2, L1–L3 — the latter
round also folded in 7 OpenCodeReview findings).

## Problem summary

A research agent pointed at a PDF gets `empty_page` (or, in the doc's phrasing, a misclassified failure) —
the tool has no concept of "this is not a document-shaped page". The error is not just missing; it is
**wrong**: it says the page failed to load when nothing failed.

The gateway offers no content-type signal to classify with. Verified against
`tests/fixtures/openapi.json` (36 paths): zero occurrences of a content-type/mediaType field in any
response; `OpenTabResult` is `{ tabId, targetId?, url, title? }`, `SnapshotResult` has no mime field. The
only signal available at the right moment is the url itself — and it is in hand in `run()` before a tab is
opened, at the same position as the `blocked_url` pre-flight guard.

So the classify half is: a closed, case-insensitive **url-suffix vocabulary**, checked pre-navigation,
throwing a new `non_html_resource` code that names the suffix it matched. The extract half
(`fetch-current-resource`, `/downloads`) stays gated on the fixture — absent from 1.14.0, out of scope.

## Decisions

1. **Pre-navigation refusal, not failure-time upgrade.** A classified url never opens a tab: no settle
   burn on a snapshot whose blankness would be *polled* (`wallWorthWaitingOn` polls `empty_page`). The
   rare lying extension (a `.pdf` path serving HTML) loses a read it would have gotten; that loss is
   vanishing, and it is not the common case the doc's `allowedHosts` counter-argument protects — PDF reads
   do not work today anyway.
2. **The vocabulary excludes everything a browser renders as readable text.** `csv`, `json`, `txt`,
   `xml`, `md` and the like are NOT classified: a directly-served text document snapshots as readable
   text today, and refusing it would turn a working (if lossy) read into a refusal. What is classified:
   documents (pdf, office), archives, media, images, fonts, executables — things whose browser rendering
   carries no text.
3. **Closed vocabulary in `src/config.ts`, one source**, the `REGION_NAMES` posture: `as const` →
   derived union → runtime guard and any model-facing wording all read the same list. No config key —
   a knob would be a policy the caller didn't ask for, and an overridable list reintroduces the
   closed-token problem the region guard exists to avoid.
4. **Order of refusals:** `assertAllowed` (security) → classification (what the target *is*) →
   request-shape refusals (`maxChars`, `offset`, region, schema, `maxAgeMs`). The url-target decisions
   stay grouped after the address guard.
5. **New code `non_html_resource`**, retryable false, `details: { url, suffix }` — machine facts on
   `details`, the honest sentence in the message, per the wall-throw precedent (`read.ts` wall throw).
   Not in `DIAGNOSED_CODES`: a classified url proves a working gateway — same exclusion logic as that
   list's existing comment.

## Implementation units

### U1 — vocabulary + classifier (`src/config.ts`, `src/tools/read.ts`)

- `export const NON_HTML_SUFFIXES = [...] as const` in `config.ts` beside `REGION_NAMES`, with the
  one-source comment posture; derived type export.
- Classifier in `read.ts` next to the other pre-flight asserts: strip query/hash, take the last path
  segment, match `segment.slice(segment.lastIndexOf(".") + 1)` lowercased against the vocabulary — a
  segment with no dot (`/pdf` as a directory) never matches, and a segment that *is* `.<suffix>` with no
  stem still matches.
- New assert in `run()` after `assertAllowed`, before the cache lookup and `openTab`: throws
  `GatewayError("non_html_resource", …)` with `details: { url, suffix }`. Message names the matched
  suffix, states the tool reads pages, and makes no promise about future extraction.

### U2 — code wiring (`src/errors.ts`, `src/extension.ts`, `README.md`)

- `non_html_resource` in the `GatewayErrorCode` union.
- A `formatError` advice branch in the repo's per-code voice (cf. "parse_error says whose fault it
  probably is"), and a README Error codes table row.
- A comment at `DIAGNOSED_CODES` (or the code) recording why it is not diagnosed.

### U3 — tests (`tests/read-tool.test.mjs`, `tests/session.test.mjs`)

Sentence-style, pre-flight-zero-calls pattern (`calls.length === 0` after the throw):

1. a pdf url is classified before the gateway is touched;
2. every suffix in the vocabulary classifies (pinned loop over `NON_HTML_SUFFIXES`);
3. case-insensitivity, and query/hash do not hide the suffix;
4. `/pdf` (no dot) and the renderable text formats (`.csv`, `.json`, `.txt`, `.md`) read normally;
5. `details` carries the matched suffix and url;
6. the `formatError` advice line renders for the new code.

### U4 — docs (`README.md` tool docs, improvements doc §2.3)

- README: mention the classification where `camoufox_read` is described (one or two sentences, error-code
  pointer).
- Improvements doc §2.3 → `### 2.3 — closed: …` **in place**, classify-half shipped / extract-half-open,
  naming branch, plan path, and commits (fills in after U1–U3 land).
- `tests/improvement-refs.test.mjs` must stay green — it verifies doc-cited code fragments; do not
  re-word any cited fragment in the touched files (grep the improvements doc for citations of
  `read.ts`/`config.ts` before editing).

## Out of scope, each with the reason

- **Extract half** — `fetch-current-resource`/`downloads` absent from the recorded 1.14.0 fixture; the
  fixture-conformance test is the gate. Stays open in §2.3.
- **`search`'s resolve path** — `resolveUrls` opens tabs to destinations; classifying mid-resolve muddies
  "we never resolve urls the caller did not ask to see". Read tool only.
- **Gateway-version sniffing** in the message — the client must not claim what a gateway it hasn't
  version-checked can do.
- **Content-type sniffing of snapshot text** — the rendered node is a *rendering*, not the response
  (the JSON-in-a-`text:`-node lesson in "Deliberately leave alone"); a suffix is a claim about the url,
  and the message says exactly that.
