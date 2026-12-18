/**
 * The search side of the extension: cache → engine chain → model-facing text. It owns no HTTP of
 * its own; that lives behind `GatewayClient`.
 */

import { ENGINE_NAMES, isEngineName, MAX_SEARCH_RESULTS, type CamoufoxConfig } from "../config.ts";
import { describeArgument, GatewayError } from "../errors.ts";
import { searchWithFallback, type TriedStep } from "../engines/chain.ts";
import type { Engine } from "../engines/types.ts";
import type { GatewayClient, SnapshotResult } from "../gateway.ts";
import type { SearchResult } from "../snapshot.ts";
import { resultHost, THIN_NOTE_TAIL } from "../snapshot.ts";
import type { Cache } from "../cache.ts";
import { readTool, type ReadOutcome } from "./read.ts";

export interface SearchToolDeps {
  client: GatewayClient;
  engines: Engine[];
  config: CamoufoxConfig;
  cache: Cache<CachedSearch>;
  userId: string;
}

export interface SearchParams {
  query: string;
  n?: number;
  engine?: string;
  /** Kept only as the refusal's read: any value here is the removed resolve path being asked for. */
  resolve?: boolean;
  /** Visit the top results and return their text alongside the pointers. Opt-in: a default would visit pages nobody asked for. */
  content?: boolean;
  /** Text budget per visited page; defaults to `search.defaultPerResultMaxChars`, capped at `read.maxCharsCeiling`, refused unless a positive integer. */
  perResultMaxChars?: number;
  signal?: AbortSignal;
  /** What the chain — and, in content mode, each visit — is doing right now, for the tool UI. */
  onProgress?: (note: string) => void;
}

/** What goes into the cache: the facts, no rendering, and no cost — see `settledInMs`. Never holds content, never a per-call claim: the type drops the visit fields, the request count, and the cache's own verdicts, so a writer that reaches for any of them is a type error — the produce closure stores `{ query, engine, results, tried }` and that is the whole membership. */
export type CachedSearch = Omit<SearchOutcome, "text" | "clampedTo" | "shortBy" | "pageCarried" | "fromCache" | "settledInMs" | "requested" | "content" | "visited"> & { results: SearchResult[] };

/**
 * A result as this tool reports it: the parsed pointer, plus what a content visit learned.
 *
 * `url`/`host`/`resolvable` are written in one statement wherever a destination is in hand — the
 * derived-field rule the resolve path once broke. `contentNotes` is model-facing prose computed at
 * fetch time; it is deliberately not in the output schema, which carries the structured twins
 * (`contentTruncated`, `contentCappedAt`, `contentThin`) instead.
 */
export interface SearchedResult extends SearchResult {
  /** The visited page's text, attributed to the `url` this result now shows. */
  content?: string;
  /** The per-result budget cut the page. */
  contentTruncated?: boolean;
  /** `read.maxCharsCeiling`, when it — not the budget — is what bounded the visit. */
  contentCappedAt?: number;
  /** The page never rose above a skeleton. */
  contentThin?: boolean;
  /** The visit failed; the result stayed a pointer. Read's vocabulary, no new codes. */
  visitError?: { code: string; message: string };
  /** Bracketed disclosure lines for the model, computed once at fetch time. */
  contentNotes?: string[];
}

export interface SearchOutcome {
  query: string;
  engine: string;
  results: SearchedResult[];
  tried: TriedStep[];
  /**
   * What the caller asked for, kept so the output can admit when it got fewer.
   *
   * In `details` but deliberately not in `SearchOutputSchema`: it echoes the caller's own input rather
   * than reporting a fact about the result.
   */
  requested?: number;
  /** Set when the caller asked for more results than this tool can return. */
  clampedTo?: number;
  /** Set when the engine page was narrower than we asked for. */
  shortBy?: number;
  /**
   * How many the engine page actually carried, when that was more than this call returned.
   *
   * Without it a call that asked for 10 off a 12-wide page reports "10 result(s)" and reads as the
   * whole page. Nothing in this file may claim more than it returned.
   */
  pageCarried?: number;
  /**
   * Extra time the engines spent re-looking at a SERP that had not arrived.
   *
   * Absent when the first look answered, and absent on a cache hit: this is a cost, and a call that
   * fetched nothing did not pay it.
   */
  settledInMs?: number;
  fromCache?: boolean;
  /** Set in content mode: this call visited results rather than only pointing at them. */
  content?: true;
  /** How many results content mode visited — the number the cache line may claim, and no more. */
  visited?: number;
  text: string;
}

function normalizeQuery(query: string): string {
  return query.trim().replace(/\s+/gu, " ").toLocaleLowerCase();
}

/**
 * The attribution column, and it has one source.
 *
 * No fallback here, and none is missing: `organicResults` refuses a url that is not `^https?://` and
 * `isChrome` refuses a link whose host does not parse, so every result reaching this line has a host.
 * The content visit is held to the same thing rather than trusted with it — `read`'s destination guard
 * will not return a page with no host to attribute, and `answered` recomputes the host off that
 * destination in the same statement it replaces the url with. `tests/snapshot.test.mjs` measures the parser half rather than trusting this
 * sentence: every block whose host has no non-empty label is dropped where it is built — `https://./x`, and
 * the two shapes the `www.` peel leaves behind, `www..` and `www...` — so nothing arrives here needing a
 * pad. A placeholder is absent on purpose: no result can reach this line without a host, so a fallback would
 * be a branch no test can enter, and a printed stand-in turns a missing attribution into an attribution-shaped
 * column — the failure this file exists to make loud would become survivable.
 */
function engineLabel(result: SearchResult): string {
  return result.host;
}

export function formatResults(outcome: {
  query: string;
  engine: string;
  results: SearchedResult[];
  tried: TriedStep[];
  /** What the caller asked for, kept so the output can admit when it got fewer. */
  requested?: number;
  clampedTo?: number;
  shortBy?: number;
  pageCarried?: number;
  settledInMs?: number;
  fromCache?: boolean;
  visited?: number;
}): string {
  const lines: string[] = [];
  // Name the engine we selected, on every success: "google served this" and "duckduckgo served this
  // after google walled" are different claims about the same links, and a model cannot weigh a result
  // set it cannot attribute. Selected, and since the ownership rule also answered: `classifySerp` refuses
  // a page whose host the selected engine does not own, so this name can only ever be attached to a page
  // that engine's own address says it served. `details.engine` is not the answer — it is a field for a
  // script, not text the model reads. The `tried` enumeration stays conditional: nothing fell back,
  // nothing to enumerate.
  const via = ` (via ${outcome.engine}${
    outcome.tried.length > 1 ? `; tried ${outcome.tried.map((s) => `${s.engine}:${s.code}`).join(", ")}` : ""
  })`;
  const asked = outcome.requested !== undefined && outcome.requested !== outcome.results.length ? ` (${outcome.results.length} of ${outcome.requested} asked for)` : "";
  lines.push(`Search results for "${outcome.query}" — ${outcome.results.length} result(s)${asked}${via}:`);
  outcome.results.forEach((result, index) => {
    const suffix = result.resolvable === true ? " [url unresolved]" : "";
    lines.push(`${index + 1}. ${result.title}\n   ${result.url}${suffix}\n   ${engineLabel(result)}${result.snippet ? ` — ${result.snippet}` : ""}`);
    // A visited result prints its block under the pointer lines, attributed to the destination the
    // url line already shows; a failed visit prints the code its own read threw and stays a pointer.
    if (result.visitError) {
      lines.push(`   [not read: ${result.visitError.code} — ${result.visitError.message}]`);
    } else if (result.content !== undefined) {
      lines.push(`   [content from ${result.url}]`);
      lines.push(result.content);
      for (const note of result.contentNotes ?? []) lines.push(note);
    }
  });
  if (outcome.clampedTo !== undefined) {
    // Only the two bounds in `run` set this field, so the line may name no engine — what a page happened
    // to carry is `pageCarried`'s fact, printed below.
    const asked = outcome.requested === undefined ? "" : `${outcome.requested} asked for, `;
    const why = outcome.clampedTo === MAX_SEARCH_RESULTS ? "more than one call may return" : "fewer than one call returns";
    lines.push(`(clamped to ${outcome.clampedTo}: ${asked}${why})`);
  }
  if (outcome.shortBy) {
    lines.push(`(the page carried ${outcome.shortBy} fewer result(s) than asked for; a narrower query usually finds more)`);
  }
  // The other side of the same honesty: a page wider than what came back. Advice stays with the two
  // lines above, so this one only states the count this call threw away and which limit did it — and
  // which limit is a question the reader can act on, because only one of the two answers moves.
  if (outcome.pageCarried !== undefined) {
    // `requested` cannot be the test. A caller who asked for exactly the ceiling is in the same place as
    // one who asked for more: a larger `n` moves neither, so blaming their ask would send them to a lever
    // that does not exist. What returned equal to the ceiling is the discriminator, and it holds because
    // the returned count is the minimum of the two.
    const ceilingBound = outcome.results.length === MAX_SEARCH_RESULTS;
    const why = ceilingBound
      ? `one call returns at most ${MAX_SEARCH_RESULTS}`
      : `${outcome.requested ?? outcome.results.length} asked for`;
    lines.push(`(the ${outcome.engine} page carried ${outcome.pageCarried} result(s), ${outcome.results.length} returned: ${why})`);
  }
  // Time, not a verdict: the wait is already reflected in how long the call took, and what the model
  // cannot tell from the result is that any of it was spent waiting rather than searching. No advice
  // follows, because the budget is a constant this tool does not expose — a bigger one is not a lever
  // the caller has.
  if (outcome.settledInMs !== undefined) lines.push(`(waited ${outcome.settledInMs}ms for the page to render)`);
  // The SERP being cached never means the visits were free: in content mode the line says which page
  // was cached and how many results it still walked. No age claim anywhere — a shared hit cannot vouch
  // for when its pages were fetched (the honest age story is the follow-up read's `fromCache` line).
  if (outcome.fromCache) {
    lines.push(
      outcome.visited === undefined
        ? "(served from cache)"
        : `(the results page was served from cache; ${outcome.visited} result(s) attempted)`,
    );
  }
  return lines.join("\n");
}

/** The s.jina.ai shape: content for the top five, pointers for the rest. */
export const CONTENT_RESULT_LIMIT = 5;
/** Tabs open at once while visiting — the pool's own ceiling, the one it was copied with. */
const CONTENT_CONCURRENCY = 3;

/**
 * Bounded-concurrency map, answers kept at the index they were asked from.
 *
 * Copied from the retired resolve path's bounded map (decision 10: the pool moves, that file is gone).
 * Deadline-free on purpose: `read` carries its own budgets, so a second deadline would only compete
 * with them.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item, index);
    }
  });

  await Promise.all(runners);
  return results;
}

/**
 * `read`'s page-key posture for the window a content visit takes — offset 0, unscoped.
 *
 * Spelled here rather than imported because `read.ts` keeps `pageCacheKey` private; the shape is the
 * contract (see that file's notes on why the fragment survives). U6's contract suite is what refuses
 * the two drifting apart.
 */
function pageKey(url: string): string {
  return `read:${new URL(url).href}:0:full`;
}

/** `read`'s `pageChars` measure — whole page, not this call's window. */
function pageChars(page: { totalChars?: number; text?: string }): number {
  return typeof page.totalChars === "number" && page.totalChars > 0 ? page.totalChars : (page.text ?? "").length;
}

export function searchTool(deps: SearchToolDeps) {
  const { client, engines, config, cache, userId } = deps;

  async function run(params: SearchParams): Promise<SearchOutcome> {
    const query = normalizeQuery(params.query ?? "");
    if (!query) {
      throw new GatewayError("unsupported", "query must not be empty");
    }

    const requested = params.n ?? config.search.maxResults;
    // A fractional result count is not expressible. `slice` floors it, so `n: 2.5` showed 2 rows while
    // disclosing nothing, and on a page of 2 it claimed "0.5 fewer result(s)". Same reason `config.ts`
    // refuses a fractional `search.maxResults` — and checked on the effective value, because a hand-built
    // config reaches here without passing through the validator.
    if (!Number.isInteger(requested)) {
      throw new GatewayError(
        "unsupported",
        params.n === undefined
          ? `"search.maxResults" must be a whole number of results, got ${describeArgument(requested)}`
          : `"n" must be a whole number of results, got ${describeArgument(requested)}`,
      );
    }
    const clamped = Math.max(1, Math.min(requested, MAX_SEARCH_RESULTS));
    // Refused rather than rounded: the resolve path is removed, and answering a cost-bearing ask with the
    // cheaper pointer call — or with a generic schema error — hides both facts. `true` and `false` are both
    // refused (a boolean that only works as `false` is a trap); null is absence, as every nullish argument
    // here is.
    if (params.resolve !== undefined && params.resolve !== null) {
      throw new GatewayError(
        "unsupported",
        `"resolve" is removed — visited results now report their destination automatically,`
          + ` and content: true is the way to ask for more`,
      );
    }
    // The nullish matrix's refusal side, in read's grouping order (decision 11): `null` is absence like
    // every other nullish argument here, but `"yes"`, `1` and `0` were sent — and truthiness would have
    // quietly taken the pointer branch on an explicit ask, the same defect `engine: 0` once had.
    if (params.content !== undefined && params.content !== null && typeof params.content !== "boolean") {
      throw new GatewayError(
        "unsupported",
        `"content" must be true or false, got ${describeArgument(params.content)} — `
          + "omit it for pointers, pass content: true to visit the top results",
      );
    }
    // The budget the content visit will actually spend, one expression as `wantedChars` is in `read.ts`:
    // refused pre-flight unless a whole number ≥ 1 (read's `assertMaxCharsUsable` posture — measured on
    // the effective value, because a hand-built config reaches here without the loader's validator, and
    // named by whichever source the caller can change). Above the ceiling it is not refused: search
    // pre-caps below, and that cap is why the ceiling is a cap and not a boundary.
    const wantedPerResult = params.perResultMaxChars ?? config.search.defaultPerResultMaxChars;
    if (!(typeof wantedPerResult === "number" && Number.isInteger(wantedPerResult) && wantedPerResult >= 1)) {
      const askedForParam = params.perResultMaxChars !== undefined;
      throw new GatewayError(
        "unsupported",
        `"${askedForParam ? "perResultMaxChars" : "search.defaultPerResultMaxChars"}`
          + `" must be a positive integer of characters, got ${describeArgument(wantedPerResult)} — `
          + (askedForParam
            ? "omit it for your search.defaultPerResultMaxChars"
            : 'fix it in your config, or pass "perResultMaxChars"'),
      );
    }

    // One answer to "did the caller name an engine", in one expression, so the filter and the refusal
    // below cannot disagree — same reason `wantedChars` is one expression in `read.ts`. `??` puts `null`
    // with "absent", as the sibling tool does with a nullish budget; `""`, `0`, `false` and `NaN` were
    // sent, so they are refused below rather than read as a chain nobody constrained.
    const forced = params.engine ?? undefined;
    const activeEngines = forced === undefined ? engines : engines.filter((engine) => engine.name === forced);
    if (forced !== undefined && activeEngines.length === 0) {
      // Two facts, one message each, because only one of them is a setting anyone can change. An
      // unfamiliar name is a typo and the remedy is to retype it; a name that is real and switched off is
      // a setting. Merged into "not available", the first reads as a capability the gateway lacks, and a
      // model told that goes looking for a `bing` setting that does not exist.
      //
      // `config.ts`'s wording is reused for the stranger; `chain.ts`'s "no adapter" deliberately is not,
      // because it means the name *passed* config validation and still has no factory — our bug, not
      // theirs.
      if (isEngineName(forced)) {
        const enabled = engines.map((engine) => engine.name).join(", ");
        throw new GatewayError(
          "unsupported",
          `"${forced}" is disabled in your config (enabled: ${enabled || "none"}) — enable it under`
            + ` "engines", or drop "engine" from the call`,
        );
      }

      // Printed through `describeArgument` because this is the branch where the type is the mistake —
      // `5` and `"5"` need to look different here, and it is the branch a model is most likely to hit.
      throw new GatewayError(
        "unsupported",
        `unknown engine ${describeArgument(forced)} — known: ${ENGINE_NAMES.join(", ")}`,
      );
    }

    // `n` deliberately stays out of the key: the stored value is never pre-sliced — the outcome slices it
    // — so one page serves every ask for that query. What makes that safe is `shouldStore` below rather
    // than the shape of the value: the engines stop at the first organic result, so a page they had to
    // wait for is not known to be finished, and one result kept would answer every later ask until
    // `cache.serpMs` expired.
    //
    // The gap that remains, and nothing at this seam closes it: a first look that already carries results
    // and grows afterwards looks exactly like a finished page. Watching for that means re-looking at every
    // search, measured at two extra snapshots and ~300ms on the plain path, for the same page.
    const key = `search:${query}:${activeEngines.map((e) => e.name).join(">")}:raw`;

    let fromCache = false;
    const cached = cache.get(key);
    if (cached) fromCache = true;

    // Two facts the chain reports and a cache value cannot carry without becoming a second answer: what
    // this chain waited, and whether the page that answered had been re-looked at. Both ride closures, as
    // `read` carries its own settle cost — time is per call, and a caller that rode along on someone
    // else's chain spent neither.
    let settledInMs = 0;
    let pagePolled = false;

    // A failure is never cached — `run` stores only on a resolved value — so the next call is free to
    // try the chain again, and the error keeps the single code it was given where it was caught.
    const outcome = await cache.run(key, async () => {
      const chain = await searchWithFallback(query, activeEngines, {
        client,
        userId,
        signal: params.signal,
        ...(params.onProgress ? { onProgress: params.onProgress } : {}),
      });
      settledInMs = chain.settledInMs ?? 0;
      pagePolled = chain.pagePolled === true;
      return { query, engine: chain.engine, results: chain.results, tried: chain.tried };
    }, config.cache.serpMs, { shouldStore: () => !pagePolled });

    // What will be shown: the outcome slices, the cache never does.
    const visible = outcome.results.slice(0, clamped);

    // Content mode: visits run after the SERP cache decision and only over the visible slice — the
    // resolve path's posture. The SERP cache above stays pointer-only: what a visit learned rides the
    // outcome, never the cached page.
    let results: SearchedResult[] = visible;
    let visited: number | undefined;
    if (params.content === true) {
      const targets = visible.slice(0, CONTENT_RESULT_LIMIT);
      visited = targets.length;
      // Suppressed at zero: a count of nothing would be a promise of work not coming.
      if (visited > 0) params.onProgress?.(`reading ${visited} result(s)`);
      const ceiling = config.read.maxCharsCeiling;
      // Search pre-caps, so `read`'s own `cappedAt` is unreachable and both disclosures below are
      // search's own strings: a budget cut and a policy cap are different limits with different words.
      const budget = Math.min(wantedPerResult, ceiling);
      const policyCapped = wantedPerResult > ceiling;
      // The cache is heterogeneous by design — `read` casts against the same object the visits store into.
      const reader = readTool({ client, config, cache: cache as unknown as Cache<unknown>, userId });

      /**
       * The destination-key warm (decision 6): `pageCacheKey` keys on the requested url, so a wrapper
       * visit would miss the model's natural follow-up `read(destination)`. `read` stores the
       * requested-key entry itself; search adds only the destination-key twin of that same value —
       * no derived fields dressed in from the visit outcome. The entry's existence is `read`'s own
       * `storable` verdict (thin and url-less pages are never stored), re-checked against that bar so
       * a stale entry cannot smuggle a skeleton under the new key. The copy CARRIES THE SOURCE'S AGE
       * (review F1): the warm is a copy of one navigation, so it expires when the source expires and
       * a re-warm from a cache-hit visit cannot re-date the page — a nine-minute page stays nine
       * minutes old in every age it is ever shown.
       */
      function warmDestination(requested: string, destination: string): void {
        const requestedKey = pageKey(requested);
        const destinationKey = pageKey(destination);
        if (requestedKey === destinationKey) return;
        // `peek` dates what it returns, and the date travels with the copy — `set`'s `ageMs` keeps the
        // copy's expiry on the source's clock instead of stamping it born-again now.
        const entry = cache.peek(requestedKey) as unknown as { value: SnapshotResult; ageMs: number } | undefined;
        if (!entry?.value?.url) return;
        // The copy must BE the page this visit credits — guard where the value arrives, not on the
        // caller's promise that the key still holds it. A peeked page from any other destination is
        // a different page wearing this one's name, and the follow-up `read(destination)` would be
        // served that page and its age.
        if (entry.value.url !== destination) return;
        if (pageChars(entry.value) < config.read.settleMinChars) return;
        cache.set(destinationKey, entry.value as unknown as CachedSearch, config.cache.pageMs, { ageMs: entry.ageMs });
      }

      /** One visit, answered: the three location fields and the block are written in one statement. */
      function answered(result: SearchedResult, visit: ReadOutcome): SearchedResult {
        warmDestination(result.url, visit.url);
        const notes: string[] = [];
        if (policyCapped && (visit.truncated || visit.hasMore)) {
          notes.push(`[per-result budget capped at the read.maxCharsCeiling of ${ceiling}]`);
        } else if (visit.truncated) {
          notes.push(`[content cut at the per-result budget of ${budget}, ${visit.totalChars - visit.text.length} chars more remain]`);
        }
        const chars = pageChars(visit);
        // The `storable`-equivalent judgement, made on the visit's own numbers: a skeleton is returned
        // but never silent, and the note is `read`'s thin wording.
        const isThin = chars < config.read.settleMinChars;
        if (isThin) {
          notes.push(`[page was still only ${chars} chars — ${THIN_NOTE_TAIL}]`);
        }
        const block = {
          content: visit.text,
          contentTruncated: visit.truncated,
          ...(policyCapped && (visit.truncated || visit.hasMore) ? { contentCappedAt: ceiling } : {}),
          ...(isThin ? { contentThin: true as const } : {}),
          ...(notes.length > 0 ? { contentNotes: notes } : {}),
        };
        if (visit.fromCache) {
          // The cache-hit twin (review H4): a page answered from another reader's cache is no less a
          // revealed destination — same single-statement write, or the cached branch drifts back to
          // printing the wrapper's host, which is where the C.4 defect lived.
          return { ...result, url: visit.url, host: resultHost(visit.url), resolvable: false, ...block };
        }
        // The fresh-open branch: wherever the url is replaced, the host is recomputed off the new one
        // in the same statement, and `resolvable` — "still a wrapper" — goes with it.
        return { ...result, url: visit.url, host: resultHost(visit.url), resolvable: false, ...block };
      }

      async function readVisit(result: SearchedResult): Promise<SearchedResult> {
        try {
          // A cache-hit visit does no I/O, so nothing downstream consults the signal — without this
          // seam check, an aborted caller keeps receiving blocks it cancelled (ocr r1). Mirrors
          // `settle.ts` → `cancellation`: a signal that aborted with a `GatewayError` reason keeps it.
          if (params.signal?.aborted) {
            const reason = params.signal.reason;
            throw reason instanceof GatewayError
              ? reason
              : new GatewayError("aborted", "the search was cancelled before visiting the result");
          }
          // No read knobs cross: the visit passes only what the plan lets it pass (decision 7), so
          // every visit is cache-eligible and `key` is always defined inside `read`.
          const visit = await reader.read({
            url: result.url,
            maxChars: budget,
            signal: params.signal,
            ...(params.onProgress ? { onProgress: (note: string) => params.onProgress?.(note) } : {}),
          });
          return answered(result, visit);
        } catch (error) {
          // `aborted` is the caller-cancel channel and propagates; every other code degrades this one
          // result to its pointer line plus the exact code `read` threw — read's vocabulary, verbatim.
          if (error instanceof GatewayError && error.code === "aborted") throw error;
          const gatewayError = error instanceof GatewayError ? error : new GatewayError("internal_error", String(error));
          // The degraded twin writes no location field: nothing revealed where the wrapper goes.
          return { ...result, visitError: { code: gatewayError.code, message: gatewayError.message } };
        }
      }

      const visitedResults = await mapWithConcurrency(targets, CONTENT_CONCURRENCY, readVisit);
      results = [...visitedResults, ...visible.slice(targets.length)];
    }

    // Two different surprises, and they need different words: the tool's own ceiling is a number, but a
    // clean page can also simply have fewer results than we asked for — or more, which is the case that
    // used to go unmentioned.
    const clampedTo = requested === clamped ? undefined : clamped;
    const pageCarried = outcome.results.length > visible.length ? outcome.results.length : undefined;
    const shaped = {
      ...outcome,
      results,
      requested,
      ...(clampedTo ? { clampedTo } : {}),
      ...(visible.length < Math.min(requested, clamped) ? { shortBy: Math.min(requested, clamped) - visible.length } : {}),
      ...(pageCarried === undefined ? {} : { pageCarried }),
      ...(settledInMs > 0 ? { settledInMs } : {}),
      ...(fromCache ? { fromCache: true } : {}),
      ...(visited === undefined ? {} : { content: true as const, visited }),
    };
    return { ...shaped, text: formatResults(shaped) };
  }

  return { name: "camoufox_search", search: run };
}
