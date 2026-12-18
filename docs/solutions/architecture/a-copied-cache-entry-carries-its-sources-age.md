---
title: A copied cache entry carries its source's age — re-dating a copy invents a fresh page and outlives the source
category: architecture
severity: high
tags: [cache, warm, dual-write, ttl, staleness, age, provenance, dated-copy, contract-suite, camoufox]
applies_when:
  - a cache entry is copied to a second key (a warmer, a dual-write, a read-through twin)
  - an entry's age or expiry is a claim any reader can see (a printed age, a freshness bound, a cache-hit report)
  - a review finding's recommended action, when implemented, turns a pre-existing contract test red
  - a `set` call stores a value it did not produce
---

# Problem

A destination-key warm (`search.ts` → `warmDestination`, on `feat/search-returns-content`) copied
`read`'s stored page under a second key so a follow-up `read(destination)` would hit. The copy was
written with `cache.set(destinationKey, stored, ttl)` — and `set` dates an entry at `Date.now()`.
So every re-warm **re-dated the copy**: a nine-minute-old page, re-visited via a cache hit, came
back stamped 0 s old in every age it was ever shown, and its copy could be served well past the
TTL measured from the one navigation that actually fetched it. `warmDestination` also ran on hits
as well as fresh visits, so the re-dating happened on the very path that fetches nothing.

A review round caught it, and its recommended action was **"only warm a fresh visit."** Implementing
that literally — moving the `warmDestination` call into the fresh-open branch — turned
`tests/search-content-contract.test.mjs` row 1 (`healthy page … both keys warm`) red: the reference
`read` stored the page first, so the subsequent search visit was a cache hit, and gating the warm to
fresh visits meant the destination key never warmed at all. The finding was right about the defect
and wrong about the fix.

# Context

Found on `feat/search-returns-content` (2026-12-18), a strict review round on the search content
feature. The plan's decision 6 conditioned the warm on "a content visit that **stores**" — read as
"gating the warm's *placement*" it breaks the contract; the contract is the truth. The real issue was
never placement; it was that **a copy has no business dating itself**. `set` stamps `storedAt: now`;
a value carried from another entry is not new, and stamping it now makes the cache assert something
that did not happen. This is the write-side sibling of two artifacts already in this folder:
[`a-derived-field-must-be-written-with-its-source`](./derived-field-must-be-written-with-its-source.md)
(a field derived from another must be rewritten wherever the source is) and
[`single-flight-cache-has-two-read-paths`](./single-flight-cache-has-two-read-paths.md) (a shared
value is not a per-call value). A copied entry's *age* is exactly such a derived value: it comes from
the source, not from the copy's moment.

# Solution

Date the copy at its source's age, in the one place that owns dating.

```ts
// cache.ts → set: the dating owner gets an internal ageMs for copies.
const ttl = ttlMs ?? DEFAULT_TTL_MS;
const ageMs = Math.min(Math.max(0, options?.ageMs ?? 0), ttl);
if (ageMs >= ttl) return;                       // a copy too old to serve never lands
entries.set(key, { value, storedAt: now - ageMs, expiresAt: now + (ttl - ageMs) });
```

```ts
// search.ts → warmDestination: peek returns { value, ageMs }; the copy carries the source's age.
const entry = cache.peek(requestedKey);
if (!entry?.value?.url) return;
if (pageChars(entry.value) < config.read.settleMinChars) return;
cache.set(destinationKey, entry.value, config.cache.pageMs, { ageMs: entry.ageMs });
```

The warm stays at the top of `answered` (both fresh and hit visits owe the destination twin — that is
what the contract pins); what changed is *how it dates*, not *when it runs*. A naive placement gate
was tried, reddened row 1, and was superseded.

# Why this works

`cache.peek` returns `{ value, ageMs }`, and `ageMs` is measured from the source's real `storedAt`.
Carrying it into `set` makes the copy expire when the source expires (`now + ttl - ageMs` = the
source's `expiresAt`) and report the page's true age on the destination key. A re-warm from a cache
hit rewrites the copy with the *same* date, so it is idempotent — a copy of one navigation cannot
become two fetches old, and can never claim to be zero. The copy is not a new page, so it does not
get a new birthday.

The deeper rule: **a field that describes when the *source* happened is a derived field.** A copy is
a second write of the source's value, and the age must be written from the source with it — exactly
the derived-field posture, applied to time.

# Prevention

- Any dual-write or warmer that copies a dated entry to a second key must carry the source's age, not
  stamp `Date.now()`. `set`'s `ageMs` is the only sanctioned way; a copy that calls plain `set` is
  re-dating itself. Pinned by `tests/cache.test.mjs` → `a dated set stores the copy at its source's
  age, and refuses one too old to serve`, and by the staged-clock age-honesty test in
  `tests/search-tool.test.mjs` (`an aged repeat visit does not re-date the warm`).
- A copy that would land already expired (`ageMs >= ttl`) must not land — same "not storing" posture
  as `set`'s existing `value === undefined` refusal.
- **When a review finding's recommended action turns a pre-existing contract test red, the contract
  wins and the finding's mechanism is wrong.** The finding may still be right about the defect — it
  was here. Fix the mechanism (here: how it dates), not the placement, and let the contract suite
  arbitrate before accepting any suggested fix.
