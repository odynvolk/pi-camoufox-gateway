---
title: Functionality improvements — close the gateway-capability gap
date: 2026-10-18
status: proposed
baseline_commit: 68d1e14
version: 0.1.1
tags: [functionality, roadmap, gateway-capabilities, search, read, context-budget, security]
---

# Functionality improvements

Capability and user-visible behaviour only. Code-quality findings live in
[2026-10-18-code.md](./2026-10-18-code.md).

**Shipped items are deleted rather than ticked, and their numbers stay as gaps.** Nothing is renumbered:
1.2 and the open questions below cite these labels, and a renumbered roadmap turns every one of those
citations into a reference at the wrong item. So Tier 1 has no 1.3, 1.4, 1.5 or 1.6, and Tier 2 has no
2.4 — its unshipped half became 2.6 rather than being deleted with the rest. 1.5 is the one gap that did
not ship: it closed on measurement, and what closed it is written up under "Deliberately leave alone"
instead of being deleted with it, because the sentence it was founded on is still upstream and still
true-sounding.

2.6 is the shipped item that stayed, and it stayed deliberately: closed **in place** — heading, label and
prose kept, `### X.n — closed: …`, the form
[2026-10-18-code.md](./2026-10-18-code.md) uses for every correctness item. Deleting it would have thrown
away the two things a reader cannot recover from the code — why the tolerance is milliseconds and not Jina's
seconds, and why the age is printed on a hit nobody asked for — and 2.7 below is filed under its name, so an
item with a successor citing it cannot be deleted and stay readable. 1.2 closed the same way when region
scoping shipped (2026-12-13), for the same kind of reason: its text is the `evaluate` refusal the feature
had to be reconciled with, and deleting the refusal would have left the shipped item's answer citing
nothing. 2.3 closed the same way when its classify half shipped (2026-12-16): the split itself — classify
from the url now, extract when the gateway can — is a decision the code does not record, and its unshipped
half is filed below as 2.8. 1.1 closed the same way when content mode shipped (2026-12-17): its ⚠️ block is
the acceptance contract the shipped feature honoured — opt-in, per-result budget, per-result url header,
guard unchanged — and open question 2 below cites the item by name, so deleting it would orphan the answer.
Tier 1 is now closed — 1.1 and 1.2, both closed in place; Tier 2 has no 2.4 and closed 2.3 and 2.6.

Evidence base: a full functional profile of `src/`, plus the gateway's own recorded OpenAPI
contract. "Reachable" below means *the gateway does this today and we simply don't call it* — a
stronger claim than "needs upstream work", and worth keeping the two separate.

## The finding that reframes the roadmap

**The gateway exposes 36 endpoints and 14 search macros. This client consumes 10 endpoints and no
macros.**

Recounted against `ENDPOINTS` and `tests/fixtures/openapi.json` when the navigate endpoint went away, not
copied forward from the last count — the endpoint half was last taken at `f39cf62`, which made it ten by
adding `evaluate` for region scoping, and a number this doc's own argument rests on is worth re-measuring
rather than inheriting:

| Claim | Evidence |
| --- | --- |
| 10 of 36 endpoints | `ENDPOINTS` — `src/gateway.ts` |
| 0 of 14 macros | `const SEARCH_URL` — `src/engines/google.ts` opens the results page directly; see [2026-10-27-google-direct-open-serp.md](../plans/2026-10-27-google-direct-open-serp.md) |
| `trace` / `sessionKey` / `listItemId` / `includeScreenshot` never sent | 0 occurrences anywhere in `src/` |
| Gateway surface is 36 paths, v1.14.0 | `tests/fixtures/openapi.json` (recorded from the live gateway) |

The recorded OpenAPI fixture is the authority here: it is not documentation that can drift, it is a
recording of the actual server. Our own fixture-conformance test already asserts against it.

**So the highest-leverage direction is not new capability. It is output-shape control** — let the
model ask for *less, and the right thing*, per call.

---

## Tier 1 — highest value, no gateway changes required

### 1.1 — closed: Search that returns content, not just pointers

**Outcome:** one search call returns ranked results *with* readable text, instead of 10 urls the
model must chase one at a time.

Each result today costs a full extra tool call **and** a fresh navigation, because a different url is a
different tab (`src/tools/read.ts` → `const tab = await client.openTab({ userId, url: params.url, signal: params.signal });`;
the cache below it keys on url *and* offset, so a continuation is not a second read of a held page). Turn
count is the dominant cost of a research question, and this is where it's paid.

Jina's search endpoint exists precisely for this gap:

> s.jina.ai … searches the web, fetches the top 5 results, visits each URL, and applies r.jina.ai to
> it. This is different from many `web search function-calling` … which often return only the title,
> URL, and description provided by the search engine API.
> — https://github.com/jina-ai/reader

**Scope:** medium. A bounded-concurrency tab pool already existed — src/resolve.ts ran it then, and
`src/tools/search.ts` runs it now as search's content-fetch pool; read already has the snapshot loop. Add a
per-result char budget and degrade to snippets on failure.
**Reachable:** yes — only `/tabs/open` + `/tabs/{id}/snapshot`, both already wired.

> ⚠️ **This is the prompt-injection amplifier.** Today, reading a page is an explicit act the model
> chose. This makes it implicit — content from pages nobody asked to read enters context in one
> shot. Accept only with: opt-in, per-result budget, per-result url header so provenance stays
> explicit, and the address guard unchanged.

**Shipped on `feat/search-returns-content` (2026-12-17)** — plan
`docs/plans/archive/2026-12-17-search-returns-content.md`, units U1–U8, commits `2f0162d`..HEAD on that
branch — as option A, "read in a loop": a content visit *is* `read`'s own page fetch
(`readTool(...).read({ url, maxChars, signal })`), so the address guard, destination classify, wall
detection, settle and the store into the url-keyed page cache are `read`'s and cannot become a second
implementation of fetching that drifts.

**What was not taken, each with the reason.** Option B (extract one module that owns "visit a page")
declined in favor of the table-driven contract suite in `tests/search-content-contract.test.mjs`, which
drives the same fixtures through both tools and pins one verdict per page — the drift answer is tests,
not structure. Option C (region-scoped snippets + continuation prefetch) deferred: speculative budget
spend. No deprecation alias for `resolve` — the param is *refused* `unsupported`, breaking change
accepted on a small user base; an alias would have charged the old ask the new, larger cost silently.
And no config key turns content mode on — the model asks per call, the `maxAgeMs` no-config-key
posture, because a default visits pages nobody asked for. One author-approved addition from the strict
review: a wrapper visit also warms the **destination** key in the page cache, because otherwise the
follow-up `read(destination)` — the call this feature exists to aim — misses precisely the wrapper
population it serves.

**The acceptance conditions above are met by construction, not by policy text.** Opt-in: per call, no
default can enable it. Per-result budget: `search.defaultPerResultMaxChars`, refused malformed and
capped — not rounded — at `read.maxCharsCeiling`, with the budget cut and the policy cap disclosed as
two different lines. Per-result url header: every block is attributed to the destination the visit
reached, the wrapper never printed for a visited result, while pointer-only output keeps wrappers raw
and marked. Address guard unchanged: the visit passes no knob that could route around it, and a guard
refusal degrades one result naming its exact `read` code (`consent_wall`, `non_html_resource`,
`host_blocked`, `private_network`, `destination_unreported`, …) while only `aborted` ends the call.

### 1.2 — closed: Scope `read` to a content region

**Outcome:** `camoufox_read(url, { region: "article" })` returns the article, not the nav, footer,
and cookie banner.

On a 97 780-char page (measured in the v1 plan) the article may be ~20% of it. The 12 000-char
default is largely spent on chrome. Scoping is the only way to keep the default small *without*
losing the answer — and it is the honest answer to "the model will just ask for 500k".

Prior art: Jina's `x-target-selector` ("returns content within the matched element instead of the
full page. Useful when automatic content extraction misses what you want"), and Chrome DevTools MCP,
which scopes snapshots to elements by uid
([tool-reference](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/tool-reference.md)).

**Scope:** small–medium. Two routes: slice our existing snapshot between anchors (cheap, imprecise),
or scope at the gateway.
**Reachable:** mixed — reachable today only via `POST /tabs/{id}/evaluate`, which we should *not*
expose. This is the one Tier-1 item with a genuine design fork: **either** accept a fixed internal
expression template, **or** ask upstream for first-class region scoping.

> ⚠️ Never expose raw `expression`. A validated CSS `region` only, and **refuse selectors matching
> form controls** — a selector can reach `input[value]` and `document.cookie`, which turns a read
> tool into a credential reader.

**Shipped on `feat/read-region-scoping` (2026-12-13)** — plan `docs/plans/archive/2026-12-13-region-scoped-read.md`,
units U1–U4, commits `f39cf62`..`f9c7374` — with the second fork taken: route B, a fixed internal expression
template over `POST /tabs/{tabId}/evaluate`. The warning above is honoured by construction rather than by
validation: `region` is a closed token held at runtime (`src/config.ts` → `export const REGION_NAMES`),
and the schema is `Type.Enum` over that same list rather than a separate literal, and the expression
behind it is one repo-owned constant
(`src/tools/read.ts` → `export const REGION_EXPRESSION`: `article` → `[role=main]` → `main`, the largest
non-empty match within each group, whitespace-only a miss) that no caller contributes a character to — and
`tests/read-tool.test.mjs` → `region 'article' returns the content region, none of the chrome, and only the pinned template`
records the call to prove it. `region` + `schema` is refused before anything is fetched,
code `unsupported`, naming both and the way out: refs come from the whole page, so a scoped read cannot
answer a schema.

**Every miss costs the scoping and not the read.** No match, an engine `{ok:false}`, a hang, a gateway with
no route, 409/503, a tab taken after the snapshot: the full page comes back with a `regionNote` naming which
it was, and only `aborted` propagates — `waitFor`'s posture, reused for the same reason. The evaluate runs
after the settle loop, because a skeleton's `<article>` is not the article.

**The cache key gained region beside offset** — scoped and whole-page entries are separate, a degraded
scoped read stores nothing (a failure in region clothing), and `region` + `waitFor` always navigates because
`waitFor` keeps its cache-disabling role. `maxChars` budgets the region text, and `offset` continues it in
region coordinates.

**The endpoint question is settled by**
`docs/adr/0004-closed-token-over-evaluate-is-not-an-evaluate-exposure.md`:
raw `evaluate` stays refused — the refusal in "Deliberately leave alone" stands — and the client's single
internal call site is what the ADR governs, a second call site amending it. The scoped text is DOM text and
may differ in whitespace and exclusions from an unscoped accessibility-tree read of the same page; the
README says so, per the premise signed 2026-12-13.

**Scope:** small–medium, as filed, and shipped so. **Reachable:** became reachable through the one endpoint
this doc refused to expose — refused to the model, used by the tool.

## Tier 2 — clear value, a real cost or caveat

### 2.1 Stable session identity → authenticated reading *(the structural one)*

The gateway already does the hard part:

> By default, camofox persists each user's cookies and localStorage to
> `~/.camofox/profiles/<hashed-userId>/storage_state.json`. Sessions survive browser restarts — log
> in once (via cookies or VNC), and subsequent sessions restore the authenticated state
> automatically.
> — https://github.com/jo-inc/camofox-browser, README §Session Persistence

**The blocker is entirely ours.** `gatewaySessionId()` returns `"pi-" + <pi session id>`
(`src/session.ts`), so the gateway's persistence namespace rotates on every pi session and is
never reused. We are throwing away a feature the gateway is already providing.

This matters because a large share of research surface sits behind a login — and because the escape
hatch we already ship, `allowPrivateHosts`, implies intranet use, which is almost always
authenticated. Today that combination is half-built.

Prior art: Stagehand's headline demo is exactly this ("Cookies persist in ./browser-data, so the next
run starts already signed in" — https://github.com/browserbase/stagehand).

**Scope:** medium — one identity key, a naming rule, docs. The gateway does everything else. **The
policy work is the real cost, not the code.**

> ⚠️ **Highest-risk item in this document.** Persistent identity + a model that reads arbitrary urls
> is the textbook prompt-injection → credential-exfiltration chain: an authenticated read of an
> attacker-influenced page, with the gateway's identity carrying session cookies to that origin.
> (OWASP LLM01 / LLM02 / LLM06 — https://genai.owasp.org/llm-top-10/.)
>
> Require all three before shipping:
> - identity **opt-in per project**, never global;
> - `blockedHosts` becomes load-bearing for *credential* scoping, not just content scoping;
> - the guard must govern **which identity is used**, not only the destination url.
>
> And do not expose cookie import as a tool — keep it gateway-side and human-driven.

### 2.2 Traces, not screenshots, as failure evidence

On `empty_page` / `parse_error`, a *human* should be able to see what the tab was looking at. Our
failure modes — wall misclassification, parse drift, client-rendered thinness — are exactly what a
Playwright trace answers (network + DOM + console + screenshots).

The gateway supports opt-in `trace: true` plus list/download/delete, and explains the choice:
"Why traces instead of video: Camoufox is Firefox-based, and Playwright's recordVideo is
Chromium-only."

**A real design consequence surfaces here.** `trace` and `sessionKey` exist only on `POST /tabs`,
while we use `POST /tabs/open`. **Choosing `/tabs/open` is what locks out `trace` and
`sessionKey`.** (`listItemId` *is* accepted by `/tabs/open`, so tab grouping is not lost — verified
against the fixture.)

On screenshots: keep them **out of the tool path**. Playwright MCP ships them only behind an
opt-in `--caps vision` — the deliberate signal that vision is not a default path for a text agent. A
base64 PNG in model-facing text is a context-window incident. Put screenshots in
`scripts/diagnose-wall.mjs`, where the audience is a human.

**Risk:** a trace contains page content *and* network traffic — everything the address guard tries to
control, now unbounded on disk. Needs a TTL story (gateway default: `CAMOFOX_TRACES_TTL_HOURS=24`).

### 2.3 — closed: Content-type awareness — PDFs first

Reading a PDF currently yields `empty_page` or `parse_error`. A research agent hits PDFs constantly,
and the tool has no concept of "this is not a document-shaped page".

**Split the work — the cheap half is available now:**
- **Classify** (client-side, today): recognise `.pdf` and non-HTML content types, and say so.
  Valuable on its own; stops the misleading error.
- **Extract** (needs a newer gateway): the gateway's answer is
  `GET /tabs/:id/downloads` ("captured downloads and saved current-resource PDFs") and
  `POST /tabs/:tabId/fetch-current-resource`, which saves an inline PDF "with its browser-session
  authentication as a download artifact".

> **Version caveat, verified:** `/youtube/transcript`, `/tabs/:tabId/fetch-current-resource`, and
> `GET|DELETE /sessions/:userId/storage_state` appear in the upstream README but are **absent from
> our recorded 1.14.0 fixture** (36 paths, none of these). This is the only Tier-2 item that is a
> genuine gateway-version dependency. Our fixture-conformance test is the right gate.

Note the posture change: a download means a file lands on the gateway host — a different risk
profile from returning text.

**Shipped on `feat/content-type-classification` (2026-12-16)** — plan `docs/plans/archive/2026-12-16-content-type-classification.md`,
units U1–U4 plus two review rounds (`docs/plans/reviews/2026-12-16-content-type-classification-strict-review.md`,
`docs/plans/reviews/2026-12-16-content-type-classification-ocr-fixes-review.md`), commits `1cea68e`..`acaec93` —
the classify half, and the split honoured: extract stays where
the version caveat put it. The signal is the url and nothing else, verified rather than assumed: the recorded
fixture has zero content-type fields in any response, so `POST /tabs/open` cannot answer "what did you fetch"
and the only moment a free answer exists is before the tab opens. `src/tools/read.ts` →
`function claimedSuffix(url: string): NonHtmlSuffix | undefined {` reads the **pathname alone** — a host that
names a file (`https://download.zip`) is a host, and query and hash cannot hide a suffix; an encoded dot, a
trailing slash and a path parameter do not hide one either — and
`src/tools/read.ts` → `assertReadsAsPage(params.url ?? "")` refuses it beside `assertAllowed`, before the
cache and before a tab: nothing opens, so nothing is settled-on, and `wallWorthWaitingOn` never polls a
blank PDF snapshot on the way to a wrong error.

**A wrapper that redirects into a file is refused at the destination, twice.** `assertReadsAsPage(tab.url, params.url)`
runs on the resolved destination `openTab` reports — before `waitFor` and before the settle budget — and
`if (snapshot.url) assertReadsAsPage(snapshot.url, params.url)` runs beside the wall check, at the same moment
the host policy re-checks the destination; that second one is what keeps a tab that *moves* after opening from
caching a suffix-bearing entry, so no write site can store what a read could never return. The three refusals
say three different true things — the caller's own url is refused unopened, a redirect names both urls, and a
stored destination says *has a stored page at* — and a destination the caller never sent always travels in
`details.requested`, the same provenance posture `assertDestinationAllowed` applies one line above it.

**The vocabulary is closed and excludes everything a browser renders as text** —
`src/config.ts` → `export const NON_HTML_SUFFIXES` in `REGION_NAMES`' one-source posture, documents, archives,
media, images, fonts and executables only. `csv`, `json`, `txt`, `xml`, `md` are deliberately absent: a directly-served text
document snapshots as readable text today, and refusing one would turn a working read into a refusal — the
lying-extension loss decision 1 accepts runs the other way for these. `svg` stayed in the classified group on
a deliberate call: a standalone svg is a drawing, and its occasional `<text>` is not the research surface;
the misleading `empty_page` is the worse trade. The refusal is a code, not a prose suffix on `empty_page`:
`src/errors.ts` → `| "non_html_resource"` says what the url named, `details` carries `{ url, suffix }` — plus
`requested` whenever the refused url is a destination the caller never sent — and
`src/extension.ts` → `if (gatewayError.code === "non_html_resource") {` advises where to go instead. It is
not in `DIAGNOSED_CODES` — a url-shaped refusal is decided before anything is sent, and a liveness probe
could only agree the gateway is fine. No config key: an overridable suffix list is the region guard's
closed-token problem invited back.

### 2.5 Multi-result reads — one call, several urls

`urls: [...]` returning N bounded pages under one shared budget. Turn count again, plus a *fairer*
budget: N pages sharing one ceiling is more predictable than N calls each taking 12 000 chars.

Batch-per-call is the direction the ecosystem is moving — Chrome DevTools MCP's `fill_form` says
"ALWAYS prefer this tool over multiple individual calls … significantly faster, more reliable, and
reduces turn count."

**Reachable:** yes — `src/tools/search.ts` already runs a bounded concurrent tab pool for content-mode
visits (the one src/resolve.ts used to run, before the resolve path was deleted).

> ⚠️ **This is where a url allowlist stops being optional.** One prompt-influenced call carrying 8
> urls, one of them `http://169.254.169.254`, is exactly what the address guard exists for. The
> danger is specifically partial-failure semantics: "return what worked, note what didn't" is how a
> guard silently becomes advisory. A guard refusal inside a batch must either abort the batch or be
> reported with the weight of a whole-call refusal. *(This is a design opinion, not a finding.)*

---

### 2.6 — closed: Say how stale is acceptable, not whether to refresh

Shipped on `feat/read-cache-staleness-tolerance` (2026-11-07) as `maxAgeMs` on `camoufox_read`
(`docs/plans/archive/2026-11-07-read-cache-staleness-tolerance.md`). It was the one half of the per-call cache
bypass that did not ship: `fresh: true` answers *now or not*; what research actually asks is *how much
staleness is fine* — 30 minutes of SERP age is right for a survey question and wrong for "what's the
latest", and a boolean cannot say which was meant.

Prior art: Jina expresses freshness as `x-cache-tolerance: <seconds>` — staleness tolerance rather
than a boolean — with `x-no-cache` for the hard override. `fresh` is the `x-no-cache` half; the
tolerance half is this, and it is milliseconds rather than Jina's seconds: milliseconds is what every other
duration here speaks, and a lone seconds-valued knob is how a misread `30` becomes 30 ms.

**The parameter was the last part, and the item was blocked on a question nothing could answer.**
`src/cache.ts` → `interface Entry<T>` dated an entry by its expiry and nothing else, so "how old is this
page?" had no source: `cache.pageMs` says when to stop trusting an entry, and nothing recorded when it was
fetched. The feature is one field and one comparison — `storedAt` written only where an entry is stored, and
`src/cache.ts` → `const ageMs = Math.max(0, now - entry.storedAt);` applied in the read path, where
`expiresAt` is applied today. The clamp is the clock-that-stepped-backwards case: a negative age passes
every bound and gets printed to a model as a fact about a page nobody can place.

**Age is a bound, not an eviction** — `docs/adr/0002-staleness-is-a-read-bound-not-an-eviction.md`. An
expired entry is deleted; an over-tolerance one is skipped and left where it is, because deleting is a
mutation triggered by *one caller's* tight ask: the page a looser ask could still have used is gone, and the
re-fetch it forced can fail. That property is measured, not claimed —
`tests/read-tool.test.mjs` → `a re-fetch the tolerance forced can fail without taking the stale page away`,
with `tests/cache.test.mjs` → `a tight bound rejects an entry and leaves it for a looser reader` on the cache
itself.

**Two asks are refused rather than rounded**, both before anything is fetched, code `unsupported`, in the
`maxChars` idiom: `fresh` alongside a tolerance
(`tests/read-tool.test.mjs` → `fresh and maxAgeMs together are refused, naming which of the two to drop`),
and anything the age comparison cannot order — `1.5`, `-1`, `NaN`, `"60000"`, `"1,000"`, `{}`, `Infinity`
(`a maxAgeMs the age comparison cannot order is refused before the page is fetched`). `0` is legal and means
navigate, and is tested as `0` and not as absent
(`maxAgeMs of 0 is seen as 0 and navigates past an entry inside its TTL`) — a truthiness test reads the one
deterministic case as "no bound" and hands it back to timing. A tolerance above `cache.pageMs` is **accepted
and behaves as the default does**, which is the opposite of `search.maxResults`: there every call came back
clamped, here every unexpired entry qualifies, so refusing it would turn down an ask the code carries out.

**The claim a model reads is the half that makes the knob usable.** Every cache hit names the page's age,
whether or not anyone asked (`tests/camoufox-gateway.test.mjs` →
`a cached read tells the model the page's age, and the tolerance it met`), and an entry the tolerance threw
away gets its own note naming its age — the only thing that separates "nothing was stored" from "your
tolerance cost you a navigation"
(`a re-fetch the tolerance forced says so, where a cold cache says nothing`). The parameter is declared and
round-tripped rather than assumed:
`tests/camoufox-gateway.test.mjs` →
`a maxAgeMs sent as the schema declares it is forwarded, and comes back on the result`.

**Scope:** small, as filed — one integer parameter on the tool that already held the page, one field and one
comparison in the cache beneath it. **Reachable:** purely client-side, as filed; it is client-side done.
Per-call only: there is no config key, because a default tolerance would be a policy the caller did not ask
for. Its sibling is **2.7** below, and having a successor citing its name is why this text stayed.

### 2.7 Say how stale a SERP is acceptable — the same half, on the other tool

2.6 was deliberately kept out of `search`. `src/tools/search.ts` → `const cached = cache.get(key);` reads a
SERP off the same cache on its own TTL — `cache.serpMs`, 30 min by default — and reports its own `fromCache`,
but `search` has **no `fresh`**. A tolerance there would be a freshness knob whose sibling does not exist,
and the pair is what makes either one meaningful: `fresh` is how a caller says *now*, and a tolerance
standing alone would be the only freshness word the tool has, answering a question nobody asked it.

**The cache side is already generic, so the work is on the tool side.**
`src/cache.ts` → `export interface ReadBound` is optional on `get`, `peek` and `run`, which is how `read`
got a bound without `search` or `resolve` changing behaviour —
`tests/cache.test.mjs` → `an unbounded get and run behave exactly as they always did` is that tripwire. What
is not done is `read`'s half of it: the guard, the pair refusal, the age in the note, and a decision about
what `fresh` even means for an engine page — a SERP is not a document, and re-navigating one is how this repo
met Google's consent wall.

Filed rather than shipped quietly or dropped, which is exactly how this item came to exist at all: 2.6 was
the unshipped half of a deleted 2.4.

### 2.8 Extract what 2.3 could only name — the other half, gated on the gateway

2.3 shipped the classify half; this is the extract half, filed under its name the way 2.7 is filed under
2.6's. `camoufox_read` now says *this is a pdf* instead of *the page did not load*, but it still cannot read
one. The gateway's answer — `POST /tabs/:tabId/fetch-current-resource` and `GET /tabs/:id/downloads`, with
the browser-session authentication carried along — is **absent from the recorded 1.14.0 fixture**, which
makes this the roadmap's only genuine gateway-version dependency, and
`tests/request-contract.test.mjs`' fixture conformance is the gate that says when it has become buildable.

The posture note from 2.3 travels with it: extraction means a file lands on the gateway host — a different
risk profile from returning text, and one more reason this waited for the newer gateway rather than a
client-side parser invented in its absence.

## Tier 3 — record it, don't build it soon

| Capability | Reachable? | Why not now |
| --- | --- | --- |
| `GET /tabs/{id}/links` | yes | Returns `{text, href, ref}` — a cleaner "what's on this page" than re-parsing the tree. We have no "give me the links" affordance today. |
| Tab-group teardown `DELETE /tabs/group/{listItemId}` | yes | Solves a leak class the per-tab `finally` close already covers. Marginal. |
| `viewport` / mobile as a token lever | yes | Playwright MCP: "Mobile pages are usually lighter, which saves tokens." Genuinely clever, but it changes *what renders* → silently invalidates fixture-based parsing. |
| `back` / `forward` / `refresh` | yes | History navigation makes "which page am I reading?" a question with a moving answer, in a tool whose entire contract is "this text came from this url". Expose `refresh` only as a session-scoped retry, if at all. |
| `POST /pressure/cleanup` as a reset | yes | A destructive action reachable by the model is OWASP LLM06 (Excessive Agency). Script-only at most, `dryRun: true` first. |
| `/youtube/transcript` | **needs newer gateway** | Cleanest new-content-type candidate otherwise — output is trivially text-shaped. |

---

## Deliberately leave alone

Guarding stated non-goals, with external evidence for why each refusal is correct rather than
timid.

- **`click` / `type` / `press` / `scroll` / `/act`.** The recorded reason — refs valid only until the
  next navigation — is a *correct* reason, and the ecosystem shows the true cost: Chrome DevTools MCP
  needs uid-from-snapshot discipline across 10 input tools, and Stagehand needs an LLM in the loop
  just to make refs reliable. Interaction turns a two-tool, stateless, idempotent extension into a
  stateful session API — and breaks `readOnlyHint: true`.
- **Raw `evaluate`.** The one reachable endpoint to actively refuse. It converts a read tool into
  arbitrary code execution in an arbitrary origin. The refusal stands — it is about the model-facing
  surface, and 1.2 shipped without touching it. The client's own single internal use
  (`src/tools/read.ts` → `const evaluated = await client.evaluate(`) is governed by
  `docs/adr/0004-closed-token-over-evaluate-is-not-an-evaluate-exposure.md`: closed token, one pinned
  repo-owned template, one call site — a second call site amends the ADR.
- **`upload`.** Writes to the gateway host from a model-facing call; needs a filesystem trust
  boundary this repo has no business owning.
- **Defaulting `read` to `innerText`.** Rejected in review already, and nothing found here reopens
  it. Every comparable agent-facing default is the accessibility tree, and the gateway claims ~90%
  smaller than raw HTML for it.
- **An LLM inside the tool path** (Stagehand-style `act`/`extract`). The gateway already provides the
  tree and the pi caller already has the model. A second model inside the tool makes failures
  unattributable and turns output into interpretation rather than transcript.
- **An MCP server bridge.** Rejected already, and upstream ships an OpenClaw plugin
  (`@askjo/camofox-browser`), so the bridge exists where it matters.
- **An `allowedHosts` allowlist.** Tempting next to `blockedHosts`, but `allowPrivateHosts` exists
  precisely for "I want to read internal things" — an allowlist turns a working tool into a
  silently-empty one in the common case. Honest counter-argument: playwright-mcp ships both and
  documents that neither is a security boundary.
- **A second engine that returns JSON — this was 1.5, and its premise was the thing that failed.**
  Upstream still says *"Reddit macros return JSON directly (no HTML parsing needed)"*, which reads like a
  transport and is a description of a web page. Anyone who finds that sentence again will reopen the
  item, so the measurements that closed it stay here rather than in a commit message. Two things close
  it, and neither is difficulty: the premise is false — a macro is a url template, and "returns JSON
  directly" describes the page a browser goes to, not anything delivered to us — and the source refuses
  us. The three paragraphs after those two are the distinction and the price: the mechanism does work,
  and what it delivers is not the document.

  **A macro is a url template, not a delivery.** Upstream's
  [macro table](https://github.com/jo-inc/camofox-browser/blob/master/lib/macros.js) is 14 arrow functions
  each returning one template string; `@reddit_search` is `https://www.reddit.com/search.json?q=…&limit=25`.
  Checked on the live gateway, not read off the README: navigating the macro leaves the tab at exactly
  that url, and what we then read is still `GET /tabs/{id}/snapshot?format=text` — the same accessibility
  tree as any other page. "Returns JSON directly" says nothing about what reaches us, and "directly" is
  doing the misleading work: we are never the client of that request.

  **The source refuses us, consistently.** Two unrelated queries through the macro return the same 265
  chars, byte for byte, recorded at `tests/fixtures/serp-reddit-blocked.txt`: *You've been blocked by
  network security.*, and one link to Reddit's ticket form. What that page was classified as is a separate
  defect, filed in [2026-10-18-code.md](./2026-10-18-code.md) as B.8 — it reported a successful search
  with one result, and got cached as one. Half of that is closed since
  [2026-10-27-google-direct-open-serp.md](../plans/2026-10-27-google-direct-open-serp.md), and the words
  that carry the closing are *at the url it was taken at*: measured against this recording at
  `www.reddit.com`, a host no engine we ship owns, the page is now refused before it is parsed rather than
  read as one ticket-form result. Nothing navigated it there. The recording came through `@reddit_search`,
  one of the 14 macros this client never calls, and for the shipped client the page is reachable only in
  tests — where `tests/search-tool.test.mjs` → `B.8 as filed: a refusal served from the first look is cached, and the second query costs no request` serves it at a *google* url, which the ownership rule has no
  objection to. That case is the item's open half, and it is why the closed half is stated with its url:
  the same 265 chars served at a url the asked engine *does* own still report as one result, and nothing
  calls any of it a wall.

  **The mechanism is real, and it is not "no parsing".** A JSON document does render as something we can
  read: `https://api.github.com/repos/jo-inc/camofox-browser` comes back as **one** `text:` node, **0**
  refs, 7 437 snapshot chars — the document as a JSON-quoted string. It round-trips through **two**
  `json.loads` calls: the node, then the body, 86 keys. So this is recorded as *not reachable and not
  worth it*, not as impossible — anyone tempted to re-test it will find it works, and should stop at the
  next two paragraphs instead.

  **The node is a rendering, not the response — and that is the failure class this would add.** It is the
  browser's *rendered* text — whitespace runs collapsed — then quoted, not the response bytes. Measured
  byte for byte against a curl copy of the same document, and against a page built to show it,
  `https://httpbin.org/response-headers?x=a%20%20b`: a body saying `"x": "a  b"` arrives as
  `\"x\": \"a b\"`. That is a silent content change inside a string value, and a JSON engine would ship it
  as data. Parsing is not deleted either: a11y-tree parsing is traded for unwrapping an escaped string,
  which is the same class of work with a different shape.

  **One page wide is the whole reachable width, because of how snapshots are cut.** Measured on a pinned,
  deterministic body — 299 839 raw chars,
  `https://cdn.jsdelivr.net/npm/language-subtag-registry@0.4.2/data/json/index.json`: one snapshot returns
  **79 915** chars, `truncated: true`, `hasMore: true`, `nextOffset: 74 800`, `totalChars: 299 848`, and
  `json.loads` **fails** on it. A second body — 1 116 505 raw chars, 3.7× wider — returns **79 916**, so
  the delivered size is a gateway chunk and not a function of the response — an earlier pass measured
  79 884 off a 427 737-char body with the same `nextOffset` and the same failed parse, before the
  endpoints were pinned.

  And a truncated call is not a slice. Each one is `rendered[offset : offset + 74 800]`, a marker line
  while `hasMore` is true, and then the **last 5 000 rendered chars** — every span verified against a
  reconstructed copy of the page, byte for byte. So a single call is two non-adjacent spans around a
  220 048-char hole, that tail comes back on *every* call including the last, and the parse cannot succeed
  whatever a cut looks like. Reassembly is possible and is a second job: those offsets are in rendered
  chars, so the first 74 800 of them carry 65 611 chars of body, and the whole page took 4 calls. Which is
  where 1.5's second argument ended up. It promised 25 results with no pagination work; a snapshot is
  74 800 chars wide in the only coordinates a snapshot has, and 299 839 raw chars of body arrive as
  299 848 of them — so the pagination this item was meant to avoid is precisely what a page that size
  costs.

---

## Open questions for the author

1. **Which identity model is intended** — per-pi-session isolation (current) or a durable per-user
   browser identity? Everything in 2.1 hangs on this and it is decided nowhere in the repo.
2. **Is `resolve: true` used in practice**, or is it an escape hatch nobody reaches? That answer
   decides whether 1.1 *replaces* it or sits behind it. **Settled 2026-12-17:** 1.1 replaced it — the
   param is refused rather than deprecated, breaking change accepted on a small user base
   (`docs/plans/archive/2026-12-17-search-returns-content.md`, decision 2).
3. **What is the observed real-world rate of each failure code?** `formatError` carries 18 codes and
   the v1 plan records that the read-thin decision was deferred to v2 "for lack of usage data" — and
   nothing collects it. Without it, the choice between scoping a read down (1.2) and giving it a bigger
   budget is a guess.
4. **Is the gateway trusted-local or a network service?** `CAMOFOX_ACCESS_KEY` and
   `CAMOFOX_BIND_HOST` exist upstream; our only auth is a Bearer key. Every SSRF and exfiltration
   judgement above changes if the gateway is reachable off-box.
5. **Should the client move `POST /tabs/open` → `POST /tabs`?** Costs nothing today, but it is what
   currently locks out `sessionKey` and `trace`.
6. **Should the README warn about upstream telemetry?** `CAMOFOX_CRASH_REPORT_ENABLED` is **on by
   default** and reports target urls (well-known public domains verbatim, unknown ones HMAC-hashed)
   to a third-party endpoint. Our docs say nothing, and the gateway — not this client — is the thing
   that talks to the internet. Given this repo's zero-API-key / privacy posture, that silence looks
   like an omission rather than a decision.

---

## Sources

- `tests/fixtures/openapi.json` — recorded gateway OpenAPI (camofox-browser **1.14.0**, 36 paths);
  primary authority for endpoint reachability
- https://github.com/jo-inc/camofox-browser — search macros (14), session persistence, traces,
  downloads, telemetry defaults
- https://github.com/jina-ai/reader — `x-target-selector`, `x-max-tokens` / `x-token-budget`,
  `x-respond-timing`, `x-no-cache` / `x-cache-tolerance`, s.jina.ai search-then-read, PDF.js
- https://github.com/microsoft/playwright-mcp — `--caps vision` opt-in, `--mobile` token savings
- https://github.com/ChromeDevTools/chrome-devtools-mcp (+ [design-principles](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/design-principles.md),
  [tool-reference](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/tool-reference.md)) — element-scoped snapshots, `fill_form` batch-per-call guidance
- https://github.com/browserbase/stagehand — persistent-cookie authenticated-session demo
- https://genai.owasp.org/llm-top-10/ — LLM01 prompt injection, LLM02, LLM06 excessive agency,
  LLM10:2025 unbounded consumption

## Read this alongside

- [2026-10-18-code.md](./2026-10-18-code.md) — correctness, error attribution, lifecycle
- `docs/brainstorms/2026-10-09-pi-camoufox-gateway.md` — original requirements and Option C
- `docs/plans/archive/2026-10-09-camoufox-search-extension.md` — v1 decisions, incl. what was
  deliberately deferred to v2
- `docs/solutions/` — every lesson this repo has already paid for. The three newest are
  `docs/solutions/architecture/derived-field-must-be-written-with-its-source.md` (why C.4's fix is a rule
  about write sites rather than a better parser),
  `docs/solutions/testing/committed-measurement-must-be-pinned-to-a-run.md` (why a number committed to this
  repo has to be re-measured, never hand-edited into agreement with its other copies), and
  `docs/solutions/architecture/single-flight-cache-has-two-read-paths.md` (why a per-call cache policy belongs
  inside the cache — `run` answers from its own hit, which is the path the caller took *because* it refused).
  The last one is what 2.7 will need before `search` gets a tolerance of its own.
