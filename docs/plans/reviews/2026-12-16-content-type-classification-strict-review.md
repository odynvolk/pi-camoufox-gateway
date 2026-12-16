---
isolation: isolated
---

# Review: content-type classification (classify half) — `feat/content-type-classification`

Rules loaded: language=typescript (via `.ts` files in diff — `src/config.ts`, `src/errors.ts`, `src/extension.ts`, `src/tools/read.ts`; no project-level `rules/` dir, package defaults used), common=code-review.md,code-smells.md, lang=typescript/review-checklist.md, web=N/A (backend gateway tool logic, no frontend/browser-UI code in diff), framework=N/A (no react/react-native/vue in package.json)

- **Diff base:** `main` (`1beebc7`, merge-base == main tip)
- **Scope:** 10 files, +203/−12, 3 commits (`1cea68e`, `2fc7f87`, `e448e54`)
- **Plan:** `docs/plans/2026-12-16-content-type-classification.md` (Status: ready)
- **Verification run by reviewer:** `NODE_ENV=test npm test` → 535/0; `npx tsc --noEmit` → clean; classifier edge cases reproduced directly against the diff's `claimedSuffix` in `node`
- **Solution search:** 1 hit — `docs/solutions/architecture/derived-field-must-be-written-with-its-source.md` (frontmatter read). Relevant posture (`details.suffix` derived from `url`): the pinned loop derives both url and expected suffix from `NON_HTML_SUFFIXES`, so the derived field is computed, not fixture-supplied. No finding.
- **Personas applied:** correctness, testing, maintainability, security, integration, thoroughness (review_router), plus spec axis against the plan.

## Findings

### F1 — §2.3 of the improvements doc was never closed (U4 not completed)

- **severity:** moderate
- **summary:** Plan U4 requires `docs/improvements/2026-10-18-functionality.md` §2.3 to be closed **in place** (`### 2.3 — closed: …`, classify-half shipped / extract-half open, naming branch, plan path, commits); the section is untouched in the diff.
- **evidence:** `docs/improvements/2026-10-18-functionality.md:208` still reads `### 2.3 Content-type awareness — PDFs first` with the original open-item framing ("Split the work — the cheap half is available now"). `git diff main --stat` shows only `docs/improvements/2026-10-18-code.md` touched (measure-trio numbers). U1–U3 — which U4 was gated on ("fills in after U1–U3 land") — have all landed; commit `e448e54` is the last.
- **why it matters:** This doc is the repo's ledger and the source of the next agent's "what's next"; a shipped-but-open §2.3 misstates repo state, and this repo treats doc-sync as a hard contract (the measure trio is test-enforced for exactly this reason).
- **recommended action:** Close §2.3 in place per U4's own wording: classify half shipped on `feat/content-type-classification` (commits `1cea68e`, `2fc7f87`, `e448e54`), plan at `docs/plans/2026-12-16-content-type-classification.md`, extract half (`fetch-current-resource`, `/downloads`) left open on the fixture gate. Do **not** re-word any fragment already cited by `tests/improvement-refs.test.mjs`; re-run it after the edit.
- **related plan unit:** U4 — docs
- **reviewer:** integration-reviewer (spec axis: missing requirement)
- **verdict:** *(pending main-session triage)*
- **autofixable:** true (doc-only edit, no guard involved)

### F2 — Classifier matches the host when the url has no path; a site root on a file-shaped TLD is refused

- **severity:** low
- **summary:** `claimedSuffix` takes the last slash-separated segment of the **raw url string**, so a path-less url classifies on its host: `https://download.zip` is refused as `non_html_resource` with `details.suffix: "zip"` — and `.zip`/`.mov` are real delegated gTLDs, so such hosts exist.
- **evidence:** `src/tools/read.ts:331-338` — `path = url.split(/[?#]/u)[0]` keeps `https://download.zip` whole; `path.lastIndexOf("/")` lands on the `://` slash, so `segment` is the host. Reproduced against the diff's exact code: `claimedSuffix("https://download.zip") → "zip"`. The README text this same diff adds promises "**last path segment**" (`README.md:93`), and a path-less url has no last path segment — the code diverges from its own new documentation in this corner. Reachability confirmed: `extension.read` → `run` → `assertAllowed` passes (`new URL` parses it, https, has a host) → `assertReadsAsPage` refuses; without the diff that read would have worked.
- **why low:** narrow reachability (host must end in a vocabulary suffix **and** the path must be empty), but it is a wrong refusal of a working read — the exact failure class this feature exists to remove.
- **recommended action:** Classify against the parsed pathname — `new URL(url).pathname` — which is safe here because `assertAllowed` has already accepted the url through `new URL()` (`src/net-policy.ts:94`). Path-less urls then have pathname `/`, last segment `""`, no dot, no match. Pin `https://download.zip` (or any vocab-suffix host, no path) as a read in `tests/read-tool.test.mjs`. Not a guard-loosening of a security check: `assertAllowed` and the address policy are untouched; this only aligns the heuristic with its documented "last path segment" contract.
- **related plan unit:** U1 — vocabulary + classifier
- **reviewer:** correctness-reviewer
- **verdict:** *(pending main-session triage)*
- **autofixable:** true (two-line change + one test url, no security check affected)

### F3 — The bare `.pdf` match the classifier comment promises is unpinned

- **severity:** low
- **summary:** `claimedSuffix`'s doc comment asserts "a bare `.pdf` still does [match]" (plan U1: "a segment that *is* `.<suffix>` with no stem still matches"), but no test in the diff covers a dot-first segment.
- **evidence:** `src/tools/read.ts:329` comment; test url lists in `tests/read-tool.test.mjs` (diff hunks at +429..+500) cover `Whitepaper.PDF`, query/hash variants, `/pdf` (no dot), and text formats — `grep -rn '/\.pdf"' tests/` finds nothing. Behavior verified correct by direct probe (`example.test/.pdf → "pdf"` via `dot = 0`), so this is a missing pin, not a wrong behavior. The repo's own posture in these very tests ("the pin is the list itself", "says which one was matched") is to pin what a comment claims.
- **recommended action:** Add `https://example.test/.pdf` to the case/query/hash refusal list (or the vocabulary loop) so the `dot >= 0` boundary is pinned from both sides.
- **related plan unit:** U3 — tests
- **reviewer:** testing-reviewer
- **verdict:** *(pending main-session triage)*
- **autofixable:** true (test-only addition)

## Checked and clean (evidence, non-findings)

- **Ordering per plan decision 4** — `assertAllowed` → `assertReadsAsPage` → `wantedChars`/`maxChars` → `offset` → region → schema → `maxAgeMs`, all before cache lookup and any tab (`src/tools/read.ts:660-666`); no other entry point bypasses it (`readTool` exposes only `read: run`, `read.ts:891`).
- **`retryable: false`** is the `GatewayError` default (`src/errors.ts:48`) and the throw omits `retryable`; pinned by test. **`details: { url, suffix }`** pinned by `deepEqual`. Full-url echo in the message matches the existing `blocked_url` precedent (`src/net-policy.ts:99`).
- **Vocabulary vs decision 2** — csv/json/txt/xml/md/html absent (renderable text must keep reading, pinned by test incl. `whitepaper.pdf.txt`); documents/archives/media/images/fonts/executables present; `as const` → derived union, one source beside `REGION_NAMES`, same guard posture as `REGION_NAMES` includes-check.
- **`DIAGNOSED_CODES` exclusion** documented at the list (`src/extension.ts:121-123`) per U2; `formatError` branch + session test per U3.6.
- **Measure trio** (script comment, fixture txt, improvements code.md) restated consistently to 535/55/0; the enforcing gate test is green within the 535, `tsc --noEmit` clean, `tests/improvement-refs.test.mjs` green.
- **No guard loosening** anywhere in the diff; commits are Conventional, no Co-Authored-By, on a feature branch.

## Review summary

- **rules applied:** language=typescript (via `.ts` files in diff; no project-level `rules/`, package defaults), common=code-review.md+code-smells.md, lang=typescript/review-checklist.md, web=N/A, framework=N/A
- **findings:** high 0 / moderate 1 / low 2
- **verification status:** all findings newly reported by the isolated reviewer — triage (real / false-positive / intended) is the main session's step; each is marked `autofixable: true` above
- **re-review trigger assessment:** no P0/high; F1–F3 are non-blocking under the loop rules (P2-tier) — record in handoff; a re-review is warranted only if the author chooses to fix F1+F2 and wants the fix diff verified
