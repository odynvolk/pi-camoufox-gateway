---
title: A value reported from outside is guarded where it arrives again — a guard on its first report is not a guard
category: architecture
severity: high
tags: [guard, coverage, url, destination, snapshot, address-policy, classifier, non-html-resource, provenance, cache, redirect, camoufox]
applies_when:
  - a new policy is added over a value an existing guard already checks
  - an external service re-reports the same logical value at more than one moment (on open, on snapshot, from a cache)
  - a guard's enforcement rests on the claim "the producer / the other side already vetted it"
  - a refusal message is about to name a value the caller never sent
---

# Problem

`camoufox_read` gained a content-type classifier: a url naming a non-HTML file is refused as
`non_html_resource`. The classifier was applied to the request url and to the destination `openTab`
reported — and a review round shipped believing the cache write sites were "derived from an
already-vetted open". They were not. The gateway reports the tab's destination **three times** —
`OpenTabResult.url` on open, `SnapshotResult.url` after the settle, and the stored `url` on a cache
hit — and the classifier saw only the first. Every cache write stores the *snapshot's* url
(`src/tools/read.ts` → the `{ ...page.snapshot }` produce closure and `async function warmFullPage`),
so a tab that moved after opening (`/download` → `report.pdf`, after the open had resolved) passed
every suffix check, got cached under its file name, and was then refused — or, pre-fix, served.

The address guard never leaked. `assertTabUrlAllowed` (`src/net-policy.ts`) runs at **all three**
arrival sites: `assertAllowed` on the request, `GatewayClient.snapshot` on the reported destination,
and `assertDestinationAllowed` on the stored url. The classifier was a second policy over the *same
value* that copied only the first site of the first policy. And when the cache-hit branch finally
did refuse, it named only `report.pdf` — a url the caller never sent — crediting a destination to a
caller who had asked for `/download`.

# Context

Found on `feat/content-type-classification` (2026-12-16) by a fresh review round, *after* an
OpenCodeReview pass had already been fixed — the fix round's own comment asserted the write sites
were vetted, and the refutation was mechanical: the repo's fake already models the race
(`tests/helpers/fake_gateway.mjs` → `redirectAfterOpen`), because the host guard's tests needed it
years earlier. The harness knew about the second arrival; the new guard didn't. Full thread:
`docs/plans/reviews/2026-12-16-content-type-classification-ocr-fixes-review.md` (H1, M1).

The in-flight sharer made the same point smaller: sharers of a `cache.run` navigation get the
producer's value with **no consumer-side re-check at all** — hosts are safe there only because the
producer happened to run the sibling guard. "The producer ran my sibling" is luck, not design.

# Solution

**When adding a policy over a value another policy already checks, enumerate the existing
guard's call sites first — that list *is* the checklist for the new one.** The unit of coverage is
the value, not the call you are editing.

The classifier now runs exactly where `assertTabUrlAllowed` runs — on the request
(`src/tools/read.ts` → `assertReadsAsPage(params.url ?? "")` in `run`), on the open's reported
destination and on the settle snapshot (both inside `function navigate`, the latter beside the wall
check), and on the stored destination of a cache hit beside `assertDestinationAllowed`.

The second half is provenance: **a refusal that names a value the caller never sent must name both,
in `details.requested`, with wording each site can evidence.** Three shapes, three truths: the
caller's own url is refused "nothing was opened"; a destination says *redirects to* (and never
claims the best-effort close succeeded); a stored entry says *has a stored page at* — a cache hit
cannot evidence a redirect or a tab it never opened.

# Why this works

Externally-reported values are not read-once. Every moment that trusts the value is a moment a
hostile producer can have shaped it — and the moments are scattered by whoever wrote the code that
first needed the value, not by whoever adds the next policy. The sibling guard's call sites are the
discovery-free answer to "where must I also run?", because that guard has already survived review
at each of them. Trusting a producer-side check instead ("`client.snapshot` already vetted the
destination") is true only of the policy that check implements, silently false of any policy added
after it — which is exactly how "airtight" shipped green.

# Prevention

- In 02-plan: any unit adding a policy to a gateway-reported value lists the sibling guard's call
  sites (grep the guard's name) and puts a check at each. A unit that checks only the first report
  is a half-unit.
- In 04-review: ask of every new guard, *"where else does this value get checked?"* — and accept
  only an answer enumerated from the sibling's call sites, not from the diff's shape.
- Tests must drive the race with the harness's own machinery (`redirectAfterOpen`) rather than only
  a hand-built cache entry: the fake entry pins the re-check, but only the race pins that nothing
  above it can *produce* such an entry. A green feature whose race case comes from a fixture is the
  same green as this bug had.
- Cross-links: the write-side mirror of this rule is
  [derived-field-must-be-written-with-its-source](./derived-field-must-be-written-with-its-source.md)
  (a derived field travels to every site its source is written); the shared-path version is
  [single-flight-cache-has-two-read-paths](./single-flight-cache-has-two-read-paths.md) (a policy
  enforced on one read path is silently ignored by the other); what the guarded value *is* —
  evidence about a page — is settled in
  [wall-detection-must-be-structural](../integration/wall-detection-must-be-structural.md).
