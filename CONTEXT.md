# CONTEXT

Canonical vocabulary for this repo. Not a spec — see `docs/brainstorms/` and `docs/plans/`.

- **Gateway** — the external `camofox-browser` HTTP server (`http://localhost:9377`, configurable).
  We only call it; this repo runs no browser and owns no server code.
- **Session** — gateway-side tab namespace keyed by `userId`, derived from the pi session id.
  Distinct sessions must never share tabs.
- **Tab** — one browser page inside a session. Created by `POST /tabs/open` (http/https only,
  `about:blank` is refused). Always closed on our side.
- **Snapshot** — the accessibility-tree text returned by `/snapshot`. Our only source of truth about
  a page; paginated with `offset`, formats `text` | `json`.
- **Ref** — an `[eN]` handle inside a snapshot. Valid only until the next navigation; a stale ref is
  a normal condition, not a bug.
- **SERP** — search engine results page.
- **goto URL** — a `google.com/goto?url=CAES…` wrapper. Not locally decodable; it becomes the real
  URL only when we navigate to it.
- **Engine adapter** — the module that turns a query into results for one engine. Both open a tab at
  their own results url (`POST /tabs/open`), both made by `engines/serp.ts`; neither uses a gateway macro.
  An adapter is credited with a page only when that page's host is its own — `engineOwnsUrl` in
  `snapshot.ts` — because chrome and the credit come off one rule per engine (`HOST_RULES`) with the credit
  taken from `Engine.name`: the page-ownership question and the per-link chrome question read the same rule,
  so they cannot disagree about whose page a page is. It decides that from the destination the gateway
  reports, and a gateway that reports none is answered *owned* rather than judged on a silence; the address
  guard's `destination_unreported` is what refuses that case — and only while the guard is able to refuse,
  since `allowPrivateHosts: true` with no `blockedHosts` leaves it open, which `tests/snapshot.test.mjs`
  pins as a decision rather than a property of the code.
- **Wall** — a consent or CAPTCHA interstitial. Distinct from "no results" and from a timeout; the
  model is told which one it hit.
- **Settle** — re-snapshotting a page that has not finished arriving. "The tab opened" and "the page
  rendered" are different events on a client-rendered site, and only the second one is worth returning.
  One machine (`settle.ts` → `snapshotSettled`), two judgements put into it: `read` counts characters
  against `read.settleMinChars` because a document offers nothing better, an engine asks its own parser
  whether an organic result has appeared yet. It stops on any of three things — the caller's predicate says
  another look cannot change the answer, the page answered `STABLE_ROUNDS` identical looks in a row, or it
  answered *one* identical pair and the budget can no longer afford the next look. The third is not a
  softening of the second: `samePage` compares a frame with its predecessor, so `STABLE_ROUNDS` needs
  `STABLE_ROUNDS + 1` looks while the deadline is tested *before* the sleep and the request — so one
  snapshot slower than the whole budget leaves the loop holding a single identical pair and nothing else,
  and **a stop the budget cannot reach is not a wait**. `stalledAtDeadline` is set only for a page still
  changing when the budget ran out, which is the only case where "raise the budget" is honest advice.
- **Host** — the `hostname` of a url, and never compared to anything before going through `normalizeHost`
  (`net-policy.ts`): lower-cased, with one FQDN terminator removed. `new URL()` keeps that terminator and
  even decodes `%2e` into one, so `www.google.com.` and `www.google.com` are the same host to a browser —
  and were two different answers here, until that made a real Google results page count as somebody else's.
  Ownership is decided on labels, not on a suffix pattern: a suffix regex admits dots, which is how
  `www.google.com.evil.test` was once Google's page. A **result's** host is ours too, never the page's:
  `resultHost` (`snapshot.ts`) reads it off the url that result shows, and every site that replaces the url —
  a content visit's fresh open and its cache-hit twin — recomputes it in the same statement, because a field a
  page can write is a field a page can forge. The engine's `cite:` line is page content and stays on the result as
  `cite`, never as an attribution.
- **Address guard** — the rule in `net-policy.ts` that refuses tabs at non-http urls, `blockedHosts`
  matches, and internal addresses. Enforced inside `GatewayClient`, at both ends of a navigation: on the
  url handed to `openTab`, and on the destination any response reports — the one `/tabs/open` returns and
  the one every `/snapshot` returns, so `read`, both search engines and search's content visits inherit it
  without writing it. The snapshot half is the load-bearing one: a gateway that reports no url at open leaves the
  open-time check comparing a string with itself, and a page that moves after the tab opened only ever
  shows up in a snapshot. It fails closed: a snapshot that reports no destination is checked against the
  tab list, and if nothing will say where the tab is, the read refuses with `destination_unreported`
  rather than return content that cannot be placed under the url we asked for.
- **Content visit** — search's per-result fetch when a call asks for `content`. The pool is three wide and
  writes each answer back at the index it was asked from, so rank order survives the concurrency. A visit
  *is* a `read` — same guard, same settle, same cache — not a second fetch that can drift from the first.
- **Age bound** — what a caller may ask the page cache for: *serve an entry only while its age is strictly
  below this number*, so `0` never serves. One word at both layers, `maxAgeMs` at the tool and `maxAgeMs` in
  `src/cache.ts` → `export interface ReadBound`. It is a bound and never an eviction: `src/cache.ts` → `peek`
  deletes an entry past `expiresAt` (the trust window `cache.pageMs` owns) and leaves one past a tolerance in
  place, because one caller's ask may not take away a page a looser one can still use
  (`docs/adr/0002-staleness-is-a-read-bound-not-an-eviction.md`). `ageMs` is `Math.max(0, now - storedAt)` and
  is computed at read, never stored — the entry dates itself, the page cannot date it. The bound is honoured
  by every reader, including the lookup inside `run`, and a page that reaches a caller through another call's
  navigation is not given an age at all: it has no per-call age to give.
- **Registered page** — the only thing an engine may be credited with a result *on*. A case that opens a url and
  registers nothing gets the fake's invention instead, so "the engine answered" and "the fixture answered" are
  two states with one output; the whole decision is
  `tests/helpers/fake_gateway.mjs` → `if (state.pageContents.has(url)) return state.pageContents.get(url);`.
  Register at the url the adapter actually opens at: `engineResultsUrl` runs the shipped adapter to get it,
  because a results url pasted into a fixture keeps matching after the engine moves and reports the hole as
  closed while the adapter opens somewhere else now.
- **Invented page** — what the fake answers at a url nobody registered, and a *page* by decision rather than by
  omission: bulk enough to settle on (a thin default page makes every unrelated `read` pay for the settle loop)
  and an `[e1]` ref, because `/extract` answers only for a ref that exists. It used to carry one link on a host
  no engine owns, and the organic-versus-chrome judgement is structural — a foreign host is not chrome — so one
  link was a result set either engine could be credited with
  (`docs/improvements/2026-10-18-code.md` → G.6). Pinned by `tests/engines.test.mjs` →
  `the page the fake invents is not a result set, and not a refusal either`; answering with nothing at all is
  the terminal shape, filed as G.7.
- **Invented-page count** — the instrument's two figures, which do not share a denominator:
  `read the fake's invented page` dedupes on file *and* case name, `read it as an engine's results page` on the
  name alone, and neither counts the recorder's own probe read. `scripts/measure-unregistered-pages.mjs`
  publishes them; `npm run test:measure` is the gate that refuses any of the three places still stating
  something else. A published `0` is reachable only when the run proved the recorder could still recognise an
  invention at an engine's own results url — one recognised probe read across the run, which is what the guard
  requires, not a quota each child must meet — because zero and "closed" print identically, and only one of them is
  a finding (`docs/adr/0003-the-fakes-invented-page-cannot-pass-as-a-result-set.md`).
