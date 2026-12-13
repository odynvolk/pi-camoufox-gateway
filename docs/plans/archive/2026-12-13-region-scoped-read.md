# Plan: `camoufox_read` gains `region: "article"` — the content region, not the chrome

> Status: executing

**Branch:** `feat/read-region-scoping`
**Date:** 2026-12-13
**Requirements:** `docs/brainstorms/2026-12-13-region-scoped-read.md` (approved, 01→02 gate passed)
**Ledger:** `docs/improvements/2026-10-18-functionality.md` → 1.2 (close in place)
**Review:** Strict Review run 2026-12-13 (isolated reviewer session + planning pass) — revise-then-ship;
findings 1–11 folded in as noted at the bottom. Premises signed by the user: region is cached (keyed like
offset), and scoped DOM text is accepted with its whitespace difference from the a11y tree, documented.
**Baseline:** main @ `7a8553e` (v0.3.0), 478 pass / 0 fail, `tsc --noEmit` clean

## Problem summary

`camoufox_read` returns the whole accessibility tree: nav, footer, and cookie banner compete with the
article for the 12,000-char default. Measured on a 97,780-char page the article may be ~20% of it. The
model either pays for chrome or asks for an oversized read. The feature: `region?: "article"` returns the
DOM content region, via a **hard-coded internal expression template** over `POST /tabs/{tabId}/evaluate`
(route B). The model never supplies a selector or an expression; `region` is a closed token.

Contract locked in brainstorm: closed token `article` in v1; miss/failure/route-missing degrade to the
full page **with an explicit note**; `region` joins the read cache key; `maxChars` budgets the region
text; `region` + `schema` is refused.

## Relevant learnings

- `docs/solutions/architecture/single-flight-cache-has-two-read-paths.md` — a per-call policy must live in
  the cache's **own** lookup path; test the shared path by side effect (`opens(fake)`), kill each policy
  with a named mutation; a shared hit carries facts about the stored value, never per-call claims.
- `docs/solutions/architecture/derived-field-must-be-written-with-its-source.md` — the region note is a
  fact written with the value it describes, at the write site, never supplied by a fixture.
- `docs/solutions/integration/cleanup-must-not-inherit-the-aborted-signal.md` — the *abort* is sacred;
  everything else about a post-success enhancement call is degradable (see the propagate list, U3).
- `docs/improvements/2026-10-18-code.md` → B.11 (live) — a POST without an explicit `retry` inherits the
  default budget; a hung gateway costs 2× `timeoutMs`. `evaluate` ships `retry: "never"`, the `waitFor`
  argument verbatim: we degrade anyway; a retry only doubles the latency.
- ADR-0002 posture: skip-never-evict in the cache bound — untouched here; the region key must not disturb it.

## Scope boundaries

**In:** one closed token `article`; one new client method `evaluate` (10th endpoint); notes; cache-key
component; refusals of `region`+`schema` and unknown tokens; fake route + knobs; README; ledger 1.2 closed
in place **and** its "Deliberately leave alone" raw-evaluate bullet amended; ADR-0004.

**Out (brainstorm, binding):** raw `expression` model-facing; model-supplied selectors; scoped
`schema`/x-ref extraction; upstream scoping; more tokens; any `config.read.*` knob; screenshots; LLM-in-path.

## Architecture decisions

**ADR-0004 — A closed token over `/evaluate` is not an `evaluate` exposure**
(`docs/adr/0004-closed-token-over-evaluate-is-not-an-evaluate-exposure.md`; 0003 exists, so the number is
right). The ADR must state plainly: the client method accepts any expression **by design** — the transport
cannot constrain itself; what holds is the **runtime guard at the tool boundary** plus the **pinned-template
call-recording test** (TypeBox literals are prose; `search.ts`'s own comment makes this point). Any second
call site of `client.evaluate` requires amending the ADR. The ledger's raw-`evaluate` refusal stays standing
— amended to cite the ADR, not contradicted (U5).

**Stored shape of a region entry (decided now, per review finding 3):** a region read stores a region
`SnapshotResult`: `text`/`totalChars` computed over the **region text** (pagination markers —
`truncated`/`hasMore`/`nextOffset` — therefore address region coordinates), `url` = the settled destination
(not the request url), refs count explicit (region text carries none). `outcomeFrom`/`extractText` need no
special case because the stored value is already the pagination coordinate system.

**Store rule (decided now, per review findings 3+4):** a region entry is storable iff (a) the underlying
full snapshot passes today's `storable` bar, and (b) the template returned a non-empty string — the settle
loop already proved the page finished rendering, so a genuinely short complete article caches (thinness is
not re-judged against `read.settleMinChars` for region text). A **degraded** region read (miss, error,
route-missing, timeout) returns the full page with the note but is **never stored** under the region key —
mirroring `src/cache.ts`'s "Failures are never stored."

**Region+`waitFor`:** works (both notes may appear) but is **not cached**, because `waitFor` keeps its
cache-disabling role — its temporal effect is not a key component.

**Source-driven check:** before U1, verify `POST /tabs/{tabId}/evaluate`'s shapes against the upstream
README **and** `tests/fixtures/openapi.json`: body `required: ["userId","expression"]`, response
`{ ok, result }` with `result` **untyped** — which is why U2's no-match shape is `{ok:true, result:null}`,
and why 409 ("page navigated while evaluating") and 503 ("session expired") need named postures. No fixture
edit needed; the conformance test gates the new `ENDPOINTS` entry.

## Implementation units

### U1 — gateway client: `evaluate` method

**Goal:** `client.evaluate({ userId, tabId, expression, signal })` — `POST /tabs/{tabId}/evaluate`,
waitFor-shaped degradation, explicit `retry: "never"`.

**Files:** `src/gateway.ts` (ENDPOINTS entry + method), `tests/gateway.test.mjs`, `tests/request-contract.test.mjs`

**Patterns:** copy `waitFor` (~L569–607), **not** `extract` (B.11). `tolerateNotOk: true` so an engine's
`{ok:false}` reason is caller-inspected, never routed through `gatewayBodyError`'s `/consent|captcha/i`
wall match (B.8-family mislabel prevention).

**Test scenarios (RED first):**
1. contract-body test exercises `client.evaluate` against the fixture: body exactly `{userId, expression}`.
2. hung gateway costs **1×** `timeoutMs` (mutation: drop `retry: "never"` → red).
3. `{ok:false}` body resolves for caller inspection; no throw, no wall mislabel.
4. route missing (404 `Cannot POST`) → `skipped`-style degrade; `retry: "never"` respected.
5. 409, 503, and `gateway_unreachable` → caller-inspect degrade shapes, **one attempt** (`calls` count 1);
   the contract's "caller should retry" advice is knowingly traded for the degrade — we hold the page.
6. aborted signal aborts.

**Verification:** `NODE_ENV=test node --test tests/gateway.test.mjs tests/request-contract.test.mjs && npm run typecheck`
**Dependencies:** none. (Parallel-safe with U2.)

### U2 — fake gateway: `/evaluate` route

**Goal:** the fake answers `POST /evaluate` with registered per-url region content and the knobs posture
tests drive. The G.6/G.7 no-invention rule applies to this endpoint: **the fake never invents region
content**, and it never fakes a gateway state the real server cannot produce.

**Files:** `tests/helpers/fake_gateway.mjs`, `tests/fake-gateway.test.mjs`

**Patterns:** `tabMatch`'s `sub === "/wait"` arm; `state` knobs mirror the wait family → `evaluateRoute`,
`evaluateMisses`, `evaluateError`, `evaluateHangsForMs`; per-url region content in a Map beside
`pageContents`.

**Test scenarios (RED first):**
1. registered url + the article template → `{ok:true, result:"<article text>"}`.
2. **unregistered url → `{ok:true, result:null}`** — the honest no-match (fixture `result` is untyped; a
   live `?.innerText` miss is null, not a 404). The 404 `Cannot POST` shape is reachable **only** via
   `evaluateRoute: false`, so "route missing" and "this page has no region" stay distinct observables.
3. `evaluateMisses` → `{ok:true, result:null}`; error/hang knobs → their documented shapes.
4. calls recorded for `record()` assertions.

**Verification:** `NODE_ENV=test node --test tests/fake-gateway.test.mjs`
**Dependencies:** none. (Parallel-safe with U1.)

### U3 — read tool: `region` param, refusals, post-settle evaluate, notes

**Goal:** `read(url, { region: "article" })` returns region text under the normal budget; every miss path
degrades to the full page with a note; bad combinations refused before any navigation.

**Files:** `src/tools/read.ts`, `src/extension.ts`, `src/camoufox-gateway.ts`, `tests/read-tool.test.mjs`

**Patterns:** refusal guards beside `assertSchemaUsable`/`assertMaxAgeUsable` (pre-fetch,
`GatewayError("unsupported", …)` naming the arg via `describeArgument`, message giving **why and the
remedy** — the `fresh`+`maxAgeMs` idiom); closed-token runtime guard like `search.ts`'s engine check (the
guard holds, not the TypeBox literal); notes as conditional spreads in `outcomeFrom` + `renderRead` lines
like `waitNote`; `Type.Literal("article")` in `ReadSchema`, new fields in `ReadOutputSchema`/`readResult`
following `...(details.X === undefined ? {} : { X })`.

**Placement (load-bearing):** evaluate runs **after the settle loop** — a skeleton's `<article>` is not
the article. Template semantics, fixed now: priority `article` → `[role=main]` → `main`, first non-empty
match in document order; whitespace-only counts as **miss**; result text is plain DOM text (no markdown
reconstruction), and its whitespace may differ from the a11y-tree rendering of the same page — README says so.

**Propagate vs degrade (decided, per review finding 2):** propagate **only `aborted`**. The snapshot is
already in hand when evaluate runs (unlike `waitFor`, whose list is right for *its* order), so `timeout`,
`gateway_error`, route-missing, `gateway_unreachable`, `tab_not_found` (the `dropsTabAfterSnapshot` race),
409 and 503 all degrade to the page already fetched. Name the reason beside the list so the next reader
doesn't "fix" it back to `waitFor`'s.

**Test scenarios (RED first):**
1. scoped hit: article text under budget; one `/evaluate` in `calls` carrying the repo's pinned template
   constant; chrome fixture text absent.
2. `result: null` (registered-but-missing), `result: ""`, and non-string `result` → full page + miss note.
3. `evaluateError` / `evaluateHangsForMs` → full page + note, **one** evaluate call, no retry.
4. `evaluateRoute: false` → note says not performed; page returned.
5. `tab_not_found` after snapshot (`dropsTabAfterSnapshot`) → full page + note, **not** a throw.
6. aborted mid-evaluate → abort surfaces, not a degrade.
7. `region` + `schema` → `unsupported`; message names both, gives why and the remedy; **zero** navigations.
8. `region: "bogus"`, `"Article"`, `"article "` → `unsupported` naming the arg; nothing fetched.
9. short-but-complete article → **cached** (store rule (a)/(b)); page genuinely empty (full snapshot thin)
   → not cached, thin posture as today.

**Verification:** `NODE_ENV=test node --test tests/read-tool.test.mjs && npm run typecheck`
**Dependencies:** U1, U2.

### U4 — cache: `region` joins the key, separation proven

**Goal:** `pageCacheKey` gains a region segment (`read:${href}:${offset}:${region ?? "full"}` — sentinel
written **once**, inside the key function); scoped reads cache and replay; degraded results never store.

**Files:** `src/tools/read.ts` (key function + store sites), `tests/read-tool.test.mjs`

**Patterns:** `offset` is the precedent — one `key` variable feeds `peek`/`run`/`set`, so single-flight
separation is by construction; test by side effect (`opens(fake)`), never by return value alone; the region
note travels with the stored value (fact about the store, like F.3's replayed `resolveError`); per-call
claims (`pageAgeMs`, `settledInMs`, `refetched`) stay behind `fromCache`/`producedHere`.

**Test scenarios (RED first):**
1. same url: `region:"article"` then full → **2 opens**, distinct texts, no poisoning either direction.
2. same url + region twice → second `fromCache: true`, **0** extra opens, **0** extra `/evaluate`s.
3. a scoped read issued **after a degraded scoped read** navigates and re-attempts the evaluate
   (`opens` +1, `calls` shows it) — the degrade was never stored. Mutation gate: store the degraded page →
   named test red.
4. single-flight: a scoped sharer sees **exactly the stored value's note** (no note-stripping — a sharer
   handed a degraded full page must not read it as scoped text), and asserts **no** `pageAgeMs` /
   `settledInMs` / `refetched` claims.
5. `maxChars` under the region text → `truncated: true` and the reported `nextOffset` continues the
   **region** (coordinate check); continuation at that offset returns the rest of the region, still
   `fromCache`.
6. `region` + `waitFor` → works, both notes may appear, never cached (repeat = 1 more open).
7. `region` + `fresh` replaces only the region-key entry — the full-page entry still answers a plain read.
8. mutation gates: keying before token normalization, or writing the sentinel at a second site → named tests red.

**Verification:** `NODE_ENV=test node --test tests/read-tool.test.mjs tests/cache.test.mjs`
**Dependencies:** U3 (serializes — same files).

### U5 — docs: README, ADR-0004, ledger 1.2 closed and its refusal bullet amended

**Goal:** documented behavior, an ADR that settles the evaluate posture, and a ledger that cannot
contradict itself.

**Files:** `README.md`, `docs/adr/0004-closed-token-over-evaluate-is-not-an-evaluate-exposure.md` (new),
`docs/improvements/2026-10-18-functionality.md`, `src/extension.ts` (`READ_DESCRIPTION`),
`tests/improvement-refs.test.mjs` (guard, if refs move)

**Patterns:** README signature line gains `region?`; cache bullet gains region's key claim; the
"Requests carrying `waitFor` or `schema` always navigate" sentence meets region (+`waitFor` uncached);
structured-results table meets region fields; README states region text is DOM text and may differ in
whitespace from an unscoped a11y-tree read. `READ_DESCRIPTION` — the text the model actually reads — names
`region`. Ledger 1.2 closes **in place** (heading kept, `### 1.2 — closed: …`, evidence + route-B rationale
preserved). The "Deliberately leave alone" bullet **amended, not deleted**: raw `evaluate` stays refused;
the client's internal use is governed by ADR-0004. ADR body: expression-any-by-design, guard-pins-it,
second call site amends the ADR.

**Verification:** `NODE_ENV=test node --test tests/improvement-refs.test.mjs && NODE_ENV=test npm test`
**Dependencies:** U3, U4.

## Verification strategy

- Per unit: the commands above, RED before GREEN, each unit ending green and committed
  (Conventional Commits on the branch, never on main).
- Full gate before review: `NODE_ENV=test npm test` (expect >478, 0 fail), `npm run typecheck`,
  `npm run test:measure` exit 0 — **check the pinned counts** (478/53/0 across fixture, ledger, script
  header — verified matching at review time); new read cases may legitimately move them; update pins
  deliberately, per `docs/solutions/testing/committed-measurement-must-be-pinned-to-a-run.md`, never silently.
- Mutation proofs named in U1 (retry budget), U3 (degrade swallow), U4 (stored degrade, sentinel drift)
  run and recorded in the PR body.
- Review: `isolated_review` against `main` (04-review), after which the plan moves to archive as `done`.

## Review log — Strict Review, 2026-12-13

Findings folded in: (1) real no-match shape `{ok:true, result:null}`; 404 only via knob — U2. (2) propagate
list is `aborted` only post-settle — U3. (3) stored region shape + pagination coordinates specified —
Architecture decisions. (4) degraded results never stored + re-attempt test — U3/U4. (5) ledger refusal
bullet amended alongside ADR-0004 — U5. (6) 409/503/unreachable named postures — U1. (7) sharer sees the
stored note — U4.4. (8) region+waitFor/continuation/fresh combinations — U4. (9) refusal message quality —
U3.7. (10) `READ_DESCRIPTION` + README sentences — U5. (11) ADR-0004 numbering verified (0003 exists).
User-signed premises: region cached; DOM-text accepted and documented.
