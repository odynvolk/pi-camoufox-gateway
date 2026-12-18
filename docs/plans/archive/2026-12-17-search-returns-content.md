# Plan: `camoufox_search` returns content — 1.1, replacing `resolve`

> Status: done

Branch: `feat/search-returns-content`
Date: 2026-12-17
Baseline: `1d3b808` (542 tests passing, `tsc --noEmit` clean)
Upstream item: `docs/improvements/2026-10-18-functionality.md` → `### 1.1 Search that returns content, not just pointers`
Requirements: `docs/brainstorms/2026-12-17-search-returns-content.md` (approved 2026-12-17)
Breaking change: **`resolve: true` is removed** — author decision, small user base.
Review: **strict** — fresh-eyes reviewer verdict *ship-with-edits*; 1 critical, 4 high, 5 medium, 3 low —
all folded in below (C1 single-flight pins re-specified; H2 destination-key warm **author-approved**;
H1 refusal field kept; H3 sweep extended; H4 cache-hit twin pins; M thin disclosure, nullish matrix,
cache-line wording, measure gate ownership, coherence rule; L disclosure strings, onProgress, codes).

## Problem summary

`camoufox_search` returns pointers only; evaluating each result costs a full extra call **and** a fresh
navigation. Turn count is the dominant cost of a research question. Content mode closes the gap: one
call returns the top results *with* attributed, budgeted text so the model spends its expensive
`read` calls aimed, not sprayed.

Jina's s.jina.ai is prior art only — no external service. Only the already-wired `/tabs/open` +
`/tabs/{id}/snapshot` (verified against `tests/fixtures/openapi.json`, 36 paths); no new gateway
surface, so no source-driven check beyond the fixture is needed.

## Decisions

1. **Reuse, not re-implementation (option A, author-chosen).** A content visit is
   `readTool({ client, config, cache, userId }).read({ url, maxChars, signal })` — one call per result,
   bounded-concurrent. What comes free: open → settle → snapshot, destination classify
   (`assertReadsAsPage` at all arrival sites), wall detection, address guard at both ends, single-flight
   dedup, tab close in `finally`, and the store into the url-keyed read cache. What search adds: the
   pool, the budget param, degradation, formatting, and the **destination-key warm** (decision 6).
   *Anti-drift mitigation for two call patterns of the same fetch:* the contract suite in U6.
2. **`resolve` is refused, not ignored or aliased.** The schema keeps the `resolve` slot
   (`Type.Optional(Type.Boolean())`) and `SearchParams`/`SearchToolArgs` keep `resolve?: boolean`
   as the refusal's read — solely so a stale call reaches the repo's refusal idiom: pre-flight
   `unsupported`, zero gateway calls, message naming that `resolve` is removed, that visited results
   now report their destination automatically, and that `content: true` is the way to ask for more.
   `resolve: true` and `resolve: false` are both refused (a boolean that only works as `false` is a
   trap); `resolve: null` is absence, per the repo-wide nullish rule. Dropping the key entirely would
   answer with a generic schema error — the posture is *refused rather than rounded*, and rounding here
   means answering a cost-bearing ask with the wrong tool.
3. **Top 5, 2000 chars, capped not rounded.** Content is fetched for `min(n, 5)` results (the s.jina.ai
   shape); results 6–10 stay pointers. `perResultMaxChars` defaults to `search.defaultPerResultMaxChars`
   (2000, a config key like `read.defaultMaxChars` — the no-config-default rule gates *enabling* content,
   not the budget's default), is refused pre-flight unless a positive integer (the `maxChars` idiom:
   name the argument, `describeArgument`, remedy), and is **capped** at `read.maxCharsCeiling`. Search
   pre-caps, so `read`'s own `cappedAt` is unreachable — **both disclosures are search's own strings**,
   kept distinct: a budget cut ("cut at the per-result budget of N, M chars more remain") vs a policy
   cap ("per-result budget capped at the read.maxCharsCeiling of N"), each naming the limit that fired.
4. **Per-result degradation; `aborted` alone propagates.** A failed visit degrades that result to its
   pointer line plus a reason naming the exact `GatewayError.code` the visit threw — `read`'s vocabulary
   verbatim, no new codes: `consent_wall`, `empty_page`, `parse_error`, `navigation_failed`,
   `non_html_resource`, `timeout`, `host_blocked`, `private_network`, `destination_unreported`, …
   (there is no bare `wall` and no `blocked_url` — the guard's actual codes are
   `host_blocked`/`private_network`, per U4; tests assert the exact strings).
   `code === "aborted"` is the caller-cancel channel and
   re-throws, so cleanup runs with each read's own quiet-close (cf.
   `cleanup-must-not-inherit-the-aborted-signal`).
5. **Provenance names the destination, never the wrapper.** Each content block prints the destination
   url the visit returned (`outcome.url`), and `url`/`host`/`resolvable` are written **in one statement**
   at *both* visit-answer branches — the fresh open and the cache-hit twin (`host = resultHost(url)`,
   `resolvable: false`); the degraded twin leaves all three untouched (`resolvable` stays, it is still a
   wrapper). This is the derived-field rule, and the cache-hit branch is where the C.4 defect lived.
   Pointer lines keep wrappers raw, marked — the resolve-only ask is gone by design, and `read` follows
   a wrapper transparently.
6. **The destination-key warm (author-approved, review H2).** `pageCacheKey` keys on the *requested*
   url, so a wrapper visit stored under the wrapper would miss the model's natural follow-up
   `read(destination)` — for exactly the wrapper population this feature serves. A content visit that
   stores therefore also `cache.set` the same page under the **destination** key, gated by `read`'s own
   `storable` rule and using `read`'s `pageCacheKey` posture; `read`'s `warmFullPage` is the precedent
   for a legitimate second write site. One extra `cache.set` per storable wrapper visit. Review F1
   refinement: the copy **carries the source's age** (`set`'s internal `ageMs` — the layer that owns
   dating owns it), so warm-on-hit can neither re-date the page nor let the copy outlive the fetch;
   the age a follow-up `read` prints is the page's, always.
7. **No read knobs cross.** `region`/`schema`/`fresh`/`maxAgeMs` stay unnameable on search; the content
   call passes only `{ url, maxChars, signal }`, so `key` is always defined (schema/waitForer are the
   key-nullers) and every visit is cache-eligible. Malformed result urls cannot throw un-coded:
   `assertAllowed` → `parseHttpUrl` refuses as `unsupported` before `new URL()` is reached.
8. **Content blocks carry no age claim.** A visit answered from the ≤10-min read cache presents its
   text with no freshness or age wording — a shared hit cannot vouch for fetch time (single-flight
   artifact corollary); the honest age story lives in the follow-up `read`'s `fromCache` line (U5 pins
   it). The SERP line in content mode is scoped to what it means: "(the results page was served from
   cache; N result(s) attempted)" — the SERP being cached never means the visits were free, and
   *attempted* is the honest verb: a guard-refused visit opened no tab and may not count as navigated
   (review F4).
9. **onProgress: aggregate note leads, per-visit notes forward.** `reading N result(s)` (suppressed when
   zero results — "a count of nothing would be a promise of work not coming", existing posture) leads,
   then each visit's own opening/still-rendering notes forward to `params.onProgress` (sequential
   `onUpdate` events; multi-second visits do not go silent), mirroring the retired
   "resolving N url(s)" posture.
10. **The pool moves, `resolve.ts` dies.** `mapWithConcurrency` (deadline-free here; `read` carries its
    own budgets) is copied into `src/tools/search.ts` as the content-fetch pool — 3 at a time, rank
    order preserved by index, exactly as `resolveUrls` kept it. `src/resolve.ts`, its `url:${wrapper}`
    cache entries, `resolved`/`resolveError` fields, and `resolveUrls` all go.
11. **Refusal order** mirrors read's grouping: empty query → `n` shape → `resolve` removed → `content`
    shape → `perResultMaxChars` shape → engine refusal → SERP cache → navigation. All pre-flight
    refusals assert `calls.length === 0`.

## Implementation units

Each unit: RED (failing test first, seen red on unshipped code) → GREEN (minimal code) → green suite + `tsc`.

### U1 — refuse the removed `resolve` (`src/camoufox-gateway.ts`, `src/tools/search.ts`, `src/extension.ts`, `tests/search-tool.test.mjs`, `tests/live.mjs`)

- RED: `resolve: true` and `resolve: false` (alone and alongside `content: true`) refuse `unsupported`
  before any call (`calls.length === 0`); message names `content: true` and automatic destinations.
  `resolve: null` is absence and runs pointers (nullish matrix in U3 covers the rest).
- GREEN: keep the schema slot **and** `resolve?: boolean` on `SearchParams`/`SearchToolArgs` as the
  refusal's read; delete the derived `const resolve = …`, the `resolveUrls` call, and the
  `resolving N url(s)` note.
- RED→GREEN: `SearchResultSchema`/`searchResult` drop `resolved`/`resolveError`; the `[url unresolved]`
  pointer suffix stays (Premise 3) keyed off `resolvable` alone.
- RED: `tests/live.mjs` — retire the "live: resolve turns wrappers into final urls" case and replace it
  with a live content-mode check (`content: true` returns attributed text; live suite must not rot
  silently on a param `npm test` cannot see).

### U2 — content mode happy path (`src/tools/search.ts`, `src/camoufox-gateway.ts`, `tests/search-tool.test.mjs`, `tests/camoufox-gateway.test.mjs`)

- RED (fake gateway `pageContents`): `content: true` visits top `min(n,5)` — call-log shows exactly
  those `openTab`s, rank order preserved under the pool (index-pinned, concurrency 3), results 6–10
  carry no content; each content block prints its **destination** url (fixture where the open
  redirects: content names the destination, the wrapper never appears); default budget applied per
  result with **both** disclosure strings pinned separately (budget cut vs policy cap, decision 3).
- RED (derived-field twin, review H4): a warmed second content search — visits answered from the page
  cache — still reports `url: destination`, `host` recomputed off the destination, `resolvable: false`,
  all in one write; the degraded twin leaves `url`/`host`/`resolvable` untouched (still a wrapper,
  still `resolvable: true`).
- RED (thin disclosure, review M): a `snapshotScripts` one-frame thin page (below `read.settleMinChars`)
  appears as a content block carrying a thin note (`contentThin` → the block says the page never rose
  above a skeleton, reusing `read`'s thin wording) — never an undisclosed skeleton.
- RED: SERP-from-cache line in content mode reads "(the results page was served from cache; N result(s)
  attempted)" (review F4: attempted, not visited — a guard-refused visit opened no tab); `onProgress`: aggregate `reading N result(s)` leads and is suppressed at zero results,
  per-visit notes forward.
- GREEN: copy `mapWithConcurrency` into `search.ts`; per result, `readTool(deps).read({ url, maxChars,
  signal })` in the pool; destination-key warm (decision 6) via the shared cache with `storable` gating;
  `formatResults` gains the content block; `SearchOutcome`/`SearchOutputSchema`/`searchResult` grow
  per-result fields (`content?`, `contentTruncated?`, `contentCappedAt?`, `contentThin?`,
  `visitError?: { code, message }`).
- GREEN: the schema `resolve` slot's description becomes the removal note ("removed — use content")
  so a stale caller sees the truth in the tool's own contract (U1 note; U2 already edits this schema).
- GREEN: fill the live-mode TODO `tests/live.mjs` holds at the retired resolve case's position
  (U1 left it pinned): `content: true` live returns attributed text.
- RED (`tests/camoufox-gateway.test.mjs`): the pinned parameter-object list gains `content`,
  `perResultMaxChars` (and `resolve` remains — the refusal slot); the "descriptions come from the
  core" regex drops its `/resolve:true/` anchor; the two new parameters satisfy the file's own
  conventions (numeric param declares `Type.Integer`, description names the default and
  `read.maxCharsCeiling`, no quoted numbers).
- Exit: every visited fixture url registered in the fake's `pageContents`, then `npm run test:measure`
  re-run with numbers re-published if they moved (the committed-measurement pin).
- Verify against `tests/fixtures/openapi.json` that no endpoint beyond the two wired is touched.

### U3 — budget validation + config key + nullish matrix (`src/config.ts`, `src/tools/search.ts`, `tests/search-tool.test.mjs`, `tests/config.test.mjs`)

- RED: `perResultMaxChars` of `"1,000"` / `0` / `-5` / `2.5` refused pre-flight, `unsupported`, naming
  the argument (same `describeArgument` posture as the `n` refusal); above `read.maxCharsCeiling` runs
  capped with the cap disclosure; default 2000 when absent.
- RED (nullish matrix): `content: false` runs pointers (explicit no works), `content: null` is absence,
  `content: "yes"` / `0` / `1` refuse `unsupported` naming the argument; `resolve: null` is absence.
- GREEN: `search.defaultPerResultMaxChars: 2000` added to the type, `DEFAULT_CONFIG`, and
  `mergeOntoDefaults` together (`SECTION_FIELDS` validates unknown keys for free);
  `assertFiniteNumber` on merge **plus an `assertCoherent` rule** refusing
  `search.defaultPerResultMaxChars > read.maxCharsCeiling` — the `read.defaultMaxChars` sibling exists
  for exactly this silent-cap reason — with a `tests/config.test.mjs` RED.

### U4 — degradation, abort, guard (`tests/search-tool.test.mjs`)

- RED (mixed-outcome acceptance fixture): 5 visited with one consent wall, one `.pdf`, one timeout
  (`hangUrls`) → 2 content blocks + 3 pointer lines each naming its **exact** code (`consent_wall`,
  `non_html_resource`, `timeout`); no error raised; fake `trackTabLeaks` green.
- RED: `non_html_resource` at the **destination** (fake `redirectAfterOpen` → `report.pdf`) degrades
  that result, reason naming both urls per the provenance rule (requested + destination).
- RED: `blockedHosts` / internal-address result → degraded pointer naming the guard's exact code; the
  call log proves no tab opened at the blocked destination.
- RED: a stale-SERP dead url (SERP from cache, page since removed) degrades as `navigation_failed` —
  coherent by construction, pinned anyway.
- RED: abort mid-fetch propagates (`aborted`), queued items fail fast on the dead signal, in-flight
  tabs closed via each read's own `finally` (no signal inheritance).
- GREEN: per-result catch → `visitError`; re-throw iff `code === "aborted"`.

### U5 — cache sharing (`tests/search-tool.test.mjs`)

- RED (single-flight, re-specified per review C1 — the two *reachable* properties; same-url results
  cannot exist, `organicResults` dedupes): (a) a content visit of url X racing a concurrent
  `camoufox_read(X)` on the shared cache costs **one** `openCalls(fake)`; (b) a second content search
  of the same SERP inside `cache.pageMs` costs **zero** new opens.
- RED (the headline win, decision 6): after a content visit of a **wrapper**, follow-up
  `read(destination)` is a cache hit — `fromCache` + age reported, no second navigation; and the
  wrapper key itself still serves `read(wrapper)` — both keys carry the page.
- RED: a thin/degraded visit stores **nothing under either key** (delegates to `read`'s `storable`;
  pinned through the search path since the requirement claims the cache win).
- RED: content blocks printed from a cache answer carry no age/freshness wording (decision 8); the
  follow-up `read` does.

### U6 — contract suite across both tools (`tests/search-content-contract.test.mjs`, new)

- Table-driven: the same fixtures (`page-*.txt`, `wall-consent.txt`, redirect-to-pdf, blocked hosts,
  thin `snapshotScripts` page) run through `camoufox_read` and content-mode `camoufox_search` on
  **one shared fake + cache**; per-fixture rows pin: same failure code, same destination attributed,
  same stored/not-stored verdict for both keys.
- One row per arrival site from the guard-coverage lesson — request url, open-reported,
  snapshot-reported, cache-stored — the rows are the checklist.
- No fixture may supply a derived field (`host`) the code is supposed to compute.

### U7 — delete the resolve path (`src/resolve.ts` deleted, `src/camoufox-gateway.ts`, `src/gateway.ts`, `src/net-policy.ts`, `tests/resolve.test.mjs`)

- GREEN-by-removal: `resolveUrls`, `ResolveContext`, `ResolvableResult`, the `url:` cache namespace and
  its 600s/30s TTLs, `resolveError` in every wire type; `tests/resolve.test.mjs` retires — its
  still-true pins (pool order, concurrency, host recompute-on-write **including the three-branch
  `resolvable` pins** — fresh open clears, cache-hit clears, cached refusal keeps) re-homed to U2's
  REDs; count the pins before deleting so none vanishes silently. `scripts/verify-host-live.mjs` runs
  a dead `resolve: true` leg and prints `r.resolved` (U1 note) — retire that leg here too.
- Stale comments naming the dead path go here: `src/gateway.ts` (`urlPolicy` doc mentions
  "`resolve: true` opens urls…"), `src/net-policy.ts` header, `src/camoufox-gateway.ts`
  (`getExtension` "including search-result url resolution").
- RED: the `url:` cache namespace is unreachable (no writer remains).

### U8 — docs and ledger (`README.md`, `src/extension.ts`, `CONTEXT.md`, improvements ledger, `tests/camoufox-gateway.test.mjs`)

- README search section (11–73): signature drops `resolve?`, gains `content?`, `perResultMaxChars?`;
  bullets for opt-in, top-5, budget/cap (both disclosures), degradation with exact codes, destination
  provenance, cache warmth (both keys, no age claim on blocks), and the removal note (what `resolve`
  did, what replaces it). Error-codes table unchanged (no new codes).
- README **config table**: the `blockedHosts` row says "incl. `resolve: true` and redirects" — rewrite
  to name content-mode visits and redirects (outside the 11–73 range; reviewer-flagged leak).
- `SEARCH_DESCRIPTION` (`extension.ts` 104–113): teach the model *when* — selection ask vs url-list
  ask — replacing the `resolve:true` sentence; per-call opt-in stated. The
  `tests/camoufox-gateway.test.mjs` description-contract REDs land in U2; U8 keeps them green.
- `CONTEXT.md`: the `Resolve` entry (line 61) retires or rewrites to the content-fetch pool;
  **`Address guard` entry** — "read, both search engines and `resolve` inherit it" — reworded to name
  the content visits (reviewer-flagged leak); `goto URL` stands (wrappers exist; navigated-past now).
- Ledger: §1.1 gets its shipped note (the §2.3 note is the model — including what was *not* taken:
  region snippets and prefetch deferred, resolve removed not deprecated); **§2.5 and §2.7 cite
  "`resolve.ts` already does bounded concurrent tabs"** — the note names the successor (the content-fetch
  pool in `search.ts`) so those citations don't point at a deleted file.

## Verification

- `NODE_ENV=test npm test` — full suite green (baseline 542 + new).
- `npx tsc --noEmit` clean.
- `npm run test:measure` — the committed-measurement gate (`--check` is baked into the script),
  numbers re-published if new visits moved them.
- Every pre-flight refusal test asserts zero gateway calls.

## Out of scope, each with the reason

- **Region-scoped snippets / offset prefetch (option C)** — speculative budget spend; region+schema
  already refuse each other in `read`, and prefetching continuations nobody re-requests is unearned cost.
- **`region`/`schema`/`fresh`/`maxAgeMs` on search** — brainstorm non-goal; every crossed knob
  multiplies the refusal matrix for no turn-count win.
- **Config default for enabling content mode** — a default visits pages nobody asked for; policy lives
  with the ask (`maxAgeMs` precedent).
- **Deprecation alias for `resolve`** — author chose a clean break; an alias would charge the old ask
  the new (larger) cost silently.
- **New error codes** — the visit throws codes `read` already speaks; degradation names them verbatim.
- **Per-result timeout knob** — `read`'s budgets (settle, waitFor, client timeouts) already bound a
  visit; a second deadline would compete with them (the resolve path's `withDeadline` existed to
  reconcile an abandoned `openTab`, which `read`'s own signal handling already covers).
