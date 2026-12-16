# A closed token over `/evaluate` is not an `evaluate` exposure

**Status:** accepted (2026-12-13), implemented on `feat/read-region-scoping` (units U1–U4)

> Requirement: `docs/brainstorms/2026-12-13-region-scoped-read.md` · Plan:
> `docs/plans/archive/2026-12-13-region-scoped-read.md` (its Architecture decisions section is where this fork was
> decided, at strict-review time) · Ledger item it unblocks:
> `docs/improvements/2026-10-18-functionality.md` → 1.2, closed in place

## Context

`camoufox_read` gained `region: "article"`, and the chosen route scopes the read in the page — via
`POST /tabs/{tabId}/evaluate` — rather than slicing the accessibility tree, which has no DOM structure
markers to slice between. That collides head-on with a refusal this repo has held by name since the
functionality ledger was written: **raw `evaluate` is "the one reachable endpoint to actively refuse"**,
because it converts a read tool into arbitrary code execution in an arbitrary origin.

The collision is only apparent, and the thing that dissolves it is a lesson this repo has already paid for
twice: **a schema literal describes; a runtime guard holds**. `src/tools/search.ts` → `unknown engine
${describeArgument(forced)}` exists because the engine enum declared above it is prose to any caller that
skips the schema — and `region` is now held the same way. Meanwhile the client method that carries the
expression accepts *any* string, deliberately. This file records why both halves are safe together, and what
would stop them being.

## Decision

**Raw `evaluate` stays refused to the model, and the client keeps a method that takes any expression.**
The transport cannot constrain itself: `src/gateway.ts` → `async evaluate(params: {` posts
`{ userId, expression }` verbatim — bar the blank-expression refusal, which holds the "only the constant
is ever executed" boundary without opining on the language — and no validation it could run on that
payload distinguishes the repo's
template from a caller-composed one — there is no opinion about JavaScript a transport can hold without
becoming a second parser of a language this repo does not own. Constraining the parameter's *type* would be
more prose, the exact mistake the `search.ts` guard was written to survive.

What holds is two things at the tool boundary, not one:

- **The runtime closed-token guard.** `src/config.ts` → `export const REGION_NAMES = ["article"] as
  const;` (the vocabulary in `ENGINE_NAMES`' posture) is tested on every call; unknown, differently-cased and padded variants are refusals
  (`unsupported`, naming the argument), not normalisations, and nothing is fetched before they land. The
  token resolves to exactly one repo-owned expression — `src/tools/read.ts` → `export const REGION_EXPRESSION`
  — which no caller contributes a character to.
- **The pinned-template call-recording test.** `tests/read-tool.test.mjs` → `region 'article' returns the
  content region, none of the chrome, and only the pinned template` asserts the body the fake actually
  received — `{ userId, expression: REGION_EXPRESSION }`, exactly one `/evaluate` per read. A guard nobody
  can see firing is a claim; a test that records the call is a mechanism.

**The failure class the endpoint adds is confined to the enhancement.** The evaluate runs after the settle
loop and the wall check, and only `aborted` propagates — miss, engine `{ok:false}`, hang, missing route,
409, 503, unreachable, and a tab taken after the snapshot all return the full page with a `regionNote`
naming which it was. That is `waitFor`'s degrade-with-note posture, deliberately reused: an optional call
that decorates a page already held must never cost that page.

**Any second call site of `client.evaluate` requires amending this ADR.** The posture is safe because
*one* expression exists — `src/tools/read.ts` → `const evaluated = await client.evaluate(` is its only
use in `src/`. A second call site does not just add code; it changes the argument above from "the token
resolves to one constant" to "the token resolves to one of several, each needing its own guard and pin",
which is a decision, and decisions get written down before they ship.

## Considered options

- **Expose `expression` model-facing.** Refused: it is the ledger's named refusal, and the brainstorm's
  binding non-goal. A model-supplied expression turns a read tool into a credential reader
  (`input[value]`, `document.cookie`) and turns this repo into a policing problem it cannot win.
- **Constrain `expression` inside the client** (a literal union, or shape-validating the string). Rejected:
  a type-level constraint is prose at exactly the layer that must not hold policy, and content-checking
  JavaScript in the transport is policing a language by regex — the failure mode the closed token exists to
  delete rather than manage.
- **Avoid the endpoint: slice the accessibility tree between anchors (route A).** Rejected at brainstorm:
  the a11y tree carries no DOM structure markers, and precision is the entire point of scoping.

## Consequences

**The ledger's refusal is amended, not deleted.** The refusal speaks to the model-facing surface — what a
tool call can ask for — and it stands unchanged. This ADR speaks to the code's internal use. A reader who
finds one without the other finds a contradiction; the ledger's "Deliberately leave alone" bullet now cites
this file, and `src/gateway.ts` has no other `evaluate` consumer to explain itself.

**Two premises were signed by the user (2026-12-13) and are part of this decision, not implementation
details.** Both are documented in the README, because both are things a caller could otherwise be wrongly
promised:

1. **Region entries are cached, keyed like `offset`** — scoped and whole-page entries are separate, and a
   degraded scoped read is never stored.
2. **Scoped text is DOM text (`innerText`)** and may differ in whitespace and exclusions from an unscoped
   accessibility-tree read of the same page. The tool returns a transcript of a different rendering, not a
   smaller copy of the same one.

**Growing the vocabulary costs constants, not expressiveness.** If v2 adds tokens, each one is another
repo-owned template pinned by its own call-recording test. The shape that keeps this ADR true is one guard,
one constant per token, one recorded call per read — not a richer expression language.
