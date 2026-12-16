---
isolation: fresh-session
---

# Review: OCR-findings fix round — content-type classification (`698313c..d4af1c5`)

- **Scope:** 8 commits on `feat/content-type-classification` above the reviewed classifier feature
  (`1cea68e..698313c`); plan `docs/plans/2026-12-16-content-type-classification.md`; prior review
  `docs/plans/reviews/2026-12-16-content-type-classification-strict-review.md`.
- **Reviewer:** reviewer subagent, fresh session, read-only. Read in full: `src/tools/read.ts`,
  `src/gateway.ts`, `src/net-policy.ts`, `src/cache.ts`, `src/errors.ts`, `src/config.ts`,
  `src/extension.ts`, `src/camoufox-gateway.ts`, `tests/read-tool.test.mjs`, the formatError half of
  `tests/session.test.mjs`, `tests/helpers/fake_gateway.mjs`, `tests/improvement-refs.test.mjs`,
  README, improvements docs.
- **Verification:** static only in-session — this session had no shell. Supervisor ran the three
  commands after the review and before triage: `NODE_ENV=test npm test` → **541/541 pass**,
  `npx tsc --noEmit` → **clean**, `npm run test:measure` → **--check: all 3 places state the
  reading above**. Statically verified by the reviewer: measure trio agrees at 541/56/0 (script
  header, fixture txt, code.md G.6); all five §2.3 anchor fragments resolve (`read.ts:339`,
  `read.ts:693`, `config.ts:30`, `errors.ts:38`, `extension.ts` branch); cited files exist.

## Findings

### Blocker

- None.

### High

**H1 — The cache-hit classifier throw is misattributable: it refuses a url the caller never
sent and drops the provenance the diff itself mandates.** (P1)
- **Where:** `src/tools/read.ts:794` — `assertReadsAsPage(stored.url);` (one-arg call inside the
  peek-hit branch, after `assertDestinationAllowed(stored.url)` at `:793`).
- **Evidence:** `assertReadsAsPage`'s own doc (`read.ts:355-359`) states the invariant: "`requested`
  names the url the caller sent when the refused one is where a redirect landed, so the message never
  credits the destination to a caller who never asked for it." The cache-hit call site has that fact
  (`params.url`) and does not pass it. Reachable with current code, not only via a direct `cache.set`:
  the fake's `redirectAfterOpen` (`tests/helpers/fake_gateway.mjs:55`, `:264-269`) — the same
  mechanism the host guard's own test uses (`tests/read-tool.test.mjs` "a page that moves after the
  tab opened is refused before any text is returned", ~:852-875) — moves the tab between `openTab`
  resolving and the first `/snapshot`. `navigate()` classifies only `tab.url` (`read.ts:595`), so a
  destination like `https://x.test/report.pdf` is never suffix-classified; the thick snapshot passes
  `storable` (`read.ts:685`) and is written with `url: "…/report.pdf"` under the caller's key
  (`read.ts:857-864`, `:896`, `:899-910`, `:771-775`). Every subsequent plain read of the
  perfectly-readable `/download` url then throws, for up to `cache.pageMs`:
  `https://x.test/report.pdf is a pdf, and camoufox_read reads pages, not files — nothing was
  opened`, `details: { url, suffix }` — naming only a url the caller never typed, no `requested`,
  while the redirect branch at the sibling call site (`read.ts:595`) says both. The cache-hit test's
  comment ("an entry the read paths themselves could no longer produce",
  `tests/read-tool.test.mjs:~535`) is false as stated.
- **Smallest fix:** pass the caller's url — `assertReadsAsPage(stored.url, params.url)` — and add a
  stored-destination wording to the message builder (do NOT reuse `… redirects to … — the tab was
  closed`, which this call cannot evidence; something like
  `` `${requested} has a stored page at ${url}, which is a ${suffix}, … — nothing was opened` ``).
  Add the twin test: `redirectAfterOpen` → `…/report.pdf`, read twice, assert the second refusal's
  message and `details.requested` name the caller's url. Update the `:~535` comment.

### Moderate

**M1 — "Write sites derive from an already-vetted open" is false for the classifier: they store
`snapshot.url`, which is suffix-classified nowhere.** (P2)
- **Where:** `src/tools/read.ts:771-775` (`warmFullPage`), `:857-864` (produce write), `:896`,
  `:899-910` (fresh writes); `:768` comment "`client.snapshot` already vetted the destination";
  `src/gateway.ts` `snapshot()` (`if (result.url) assertTabUrlAllowed(result.url, …, "destination")`).
- **Evidence:** all four writes store `page.snapshot`/`page.full`, whose `url` is the gateway-reported
  snapshot destination; the classifier gate runs only against `tab.url` (`read.ts:595`). The client's
  destination check covers hosts, not the vocabulary. The `redirectAfterOpen`-to-file race therefore
  writes a suffix-bearing entry (see H1). Sharers of an in-flight navigation get the produce value
  through `src/cache.ts:126-128` (`await existing`) with neither `assertDestinationAllowed` nor
  `assertReadsAsPage` — hosts are still covered by the producer's `client.snapshot`, suffixes are
  covered nowhere. Impact is bounded: the serving path (peek hit) re-checks, and the producer/sharer
  behave exactly as pre-feature (the lying-extension read succeeds); no security exposure.
- **Smallest fix:** classify the destination at the same moment the host policy does — after the
  settle snapshot in `navigate()` (`read.ts:~620`, next to the wall check), `assertReadsAsPage(snapshot.url, params.url)`
  — so no write site can carry an unclassified url; alternatively (smaller, doc-only) correct the
  `:768` comment to say the destination is vetted *for the address policy* and re-classified on the
  cache hit, and pin the chosen behavior with the `redirectAfterOpen → report.pdf` test from H1.

**M2 — The frozen §2.3 shipped note now mis-states the shipped feature.** (P2, docs)
- **Where:** `docs/improvements/2026-10-18-functionality.md:229-242` (~).
- **Evidence:** (a) "`documents, archives, media, images and fonts only`" (`:242`) — false:
  `NON_HTML_SUFFIXES` (`src/config.ts:30-96`) refuses executables too (`exe, dmg, msi, iso, bin,
  jar, apk, deb, rpm, pkg, cab, class, img`); the README (`:94-98`) already says "executables" and
  the prior review recorded them present, so the "only" was inaccurate when written and is a live
  ledger claim today. (b) The note frames classification as pre-tab only ("refuses it beside
  `assertAllowed`, before the cache and before a tab: nothing opens…", `:236-238`) — unit 2 of this
  round added the redirect-destination classification (tab opened, then refused), which the ledger
  never mentions. (c) The commit range "`1cea68e`..`15e600c`" (`:230`) no longer covers the branch's
  feature work (8 commits since, to `d4af1c5`). (d) "`details` carries `{ url, suffix }`" (`~:247`)
  is incomplete against the redirect throw's `{ url, suffix, requested }` (`read.ts:368`). Note the
  note's "reads the **pathname alone** … a host that names a file is a host" (`:234-235`) was *false*
  at the commits it cites (prior review F2: raw-url split) and became true only via unit 1 — the
  freeze preserved a note that was wrong at writing time and is right by accident of the fix round.
- **Smallest fix:** one prose pass: add "executables", one sentence naming the redirect-destination
  classification, extend the commit range. The freeze rationale (protect cited fragments) does not
  apply: none of the anchored fragments (`function claimedSuffix(url: string): NonHtmlSuffix |
  undefined {`, `assertReadsAsPage(params.url ?? "")`, `export const NON_HTML_SUFFIXES`,
  `| "non_html_resource"`, `if (gatewayError.code === "non_html_resource") {`) needs to move, and
  `tests/improvement-refs.test.mjs` stays green.

### Low

**L1 — "the tab was closed" claims the success of a best-effort close, stated before it runs.**
`read.ts:367` builds the redirect message before unwinding; the close is `closeTabQuietly`
(`read.ts:669`), which swallows every failure (`gateway.ts` `closeTabQuietly`) — with the gateway
down at that moment the tab is still open on it until session teardown. No other `navigate()` throw
makes a close claim. Fix: word it as intent ("the tab is closed before anything else is asked of it")
or drop the clause; the tab-close fact is already pinned by the test's DELETE count, not the prose.

**L2 — `READ_DESCRIPTION`'s "without being opened" is scoped ambiguously now.**
`src/extension.ts` `READ_DESCRIPTION`: "Urls naming a file … are refused as `non_html_resource`
without being opened". True for caller-named file urls; the redirect branch (this round) opens the
tab first. The README bullet makes the two-way split explicitly (`README.md:94-101`); the one-line
model-facing sentence does not. Fix: "… are refused as `non_html_resource` without being opened; a
url that redirects to such a file is refused at the destination."

**L3 — Cache-hit test does not pin its own provenance shape.** `tests/read-tool.test.mjs:~532-546`
asserts `details.url`/`details.suffix` but never asserts anything about `requested` or whether the
message mentions the caller's url — which is how H1 stayed invisible. Fix with H1's twin test.

## The three asks (verdicts with evidence)

1. **Placement of `assertReadsAsPage(tab.url, params.url)` — equivalent, no leak window.**
   `openTab` resolves at `read.ts:588`; only the synchronous `let waitNote` separates it from
   `try {` (`:590`), so the `finally` (`:668-670`) is armed before the assert (`:595`) can throw;
   `closeTabQuietly` swallows everything, so the classifier error is never masked. `openTab` cannot
   resolve with an unvetted/unparseable destination — it checks `result.url` and closes the tab
   itself first (`gateway.ts:410-415`), so `claimedSuffix`'s `new URL` is safe for `tab.url` for the
   same reason it is safe for `params.url` (comment at `read.ts:337-338` holds for both call sites).
   Same `finally` the wall throw rides (`read.ts:~631`); pinned: one open, one DELETE, zero
   snapshots (`tests/read-tool.test.mjs:523-529`).
2. **Cache-hit re-validation — claim refuted; see M1/H1.** Vetted: `tab.url` (`read.ts:595`).
   Stored: `snapshot.url` (all four write sites). Never suffix-classified in between. Host policy
   IS airtight for writes (client-enforced on every snapshot); the vocabulary is not.
3. **`details.requested` — sound minimalism; no README contract broken; real gap is the cache-hit
   branch (H1).** README documents `structuredContent` keys only, and failed calls carry just the
   frame + `error` there (`src/camoufox-gateway.ts` `failure()`); no README row promises `details`
   fields. Consumers pin exactly what shipped: pre-flight `deepEqual { url, suffix }` (intentional
   absence), redirect `requested` pin (`read-tool.test.mjs:520`), formatting survival
   (`tests/session.test.mjs`, "non_html_resource says the file is not a page…").

## All seven OCR fixes verified landed and pinned

1. Defeat shapes: `read.ts:339-353` (trailing slash strip, one-pass `decodeURIComponent`, `;` cut
   before the dot rule, raw-on-malformed) — pinned `tests/read-tool.test.mjs:480-504` incl.
   `whitepaper%.pdf`.
2. Redirect destination + cache-hit re-check: `read.ts:595`, `:794` — pinned `:506-530`, `:532-546`
   (provenance gap in H1 aside).
3. Advice-line truth: `extension.ts` `formatError` branch ("The honest claim is about this tool, not
   about browsers") — pinned, including the death of the false "downloads it rather than renders it"
   sentence (`tests/session.test.mjs` non_html_resource test).
4. Details survive formatting: same session test (`details.suffix`/`details.url`).
5. Vocabulary: `config.ts:30-96`, 78 suffixes; excluded renderable-text formats absent and pinned;
   `ts` exclusion commented; loop derives urls from the list itself (`read-tool.test.mjs:~459-472`).
6. `READ_DESCRIPTION` pre-empt clause present (`extension.ts`); see L2 for its one loose edge.
7. Must-not-refuse loops fail by name (`${url} must not be refused: ${out.message}`), prove real
   gateway traffic, and carry boundary pins (`report.pdf.html`, `whitepaper.pdfx`, `download.zip`
   host, `/.pdf` dotfile — closing prior-review F2/F3).

## Correct and clean (non-findings)

- No guard loosened anywhere in the range; `assertAllowed`→classify ordering and pre-cache placement
  intact (`read.ts:689-693`).
- `openTab` failure paths are leak-free before `navigate()` ever sees a tab (`gateway.ts`
  destination-check close, `reconcileStrayTabs` on ambiguous opens).
- Measure trio mutually consistent (541/56/0) across the three gate locations; improvement-refs
  anchors all resolve; commits Conventional on the feature branch.

## Review summary

- **blocker 0 / high 1 (H1) / moderate 2 (M1, M2) / low 3 (L1–L3)**
- **Merge verdict: OK with notes** — H1 is a pre-release one-liner plus a twin test; run
  `NODE_ENV=test npm test`, `npx tsc --noEmit`, `npm run test:measure` before merging.
