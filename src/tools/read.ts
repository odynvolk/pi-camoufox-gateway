/**
 * The read side: navigate, let the page finish rendering, report where we actually ended up, and
 * hand back a bounded slice of the page. The bound is the point — the gateway happily returns ~20K
 * tokens of accessibility tree for a single page, and the model asked for a page, not an eviction.
 *
 * The settle loop (`settle.ts`) exists because `openTab` returning does not mean the page is there: a client
 * rendered site answers with its skeleton, and the old code snapshotted that and called it the page.
 */

import type { CamoufoxConfig, NonHtmlSuffix, RegionName } from "../config.ts";
import { isRecord, NON_HTML_SUFFIXES, REGION_NAMES } from "../config.ts";
import type { Cache } from "../cache.ts";
import { describeArgument, GatewayError } from "../errors.ts";
import type { GatewayClient, SnapshotResult } from "../gateway.ts";
import { assertTabUrlAllowed, urlPolicyFromConfig } from "../net-policy.ts";
import { detectWall, extractText, wallWorthWaitingOn, type ExtractedText } from "../snapshot.ts";
import type { SettledSnapshot } from "../settle.ts";
import { snapshotSettled } from "../settle.ts";

export interface ReadToolDeps {
  client: GatewayClient;
  config: CamoufoxConfig;
  /** Shared per-session cache. Holds heterogeneous values behind prefixed keys, as search's does. */
  cache: Cache<unknown>;
  userId: string;
}

/**
 * How large the region text may be to count as scopeable, as a multiple of `read.maxCharsCeiling`:
 * bounds what the unbounded `/evaluate` contract may hand back. Rejection, not truncation — the cap
 * is config-sized and cannot be baked into the ADR-pinned constant, and a truncated region would
 * lie in `totalChars`/`hasMore` at the pagination cliff.
 */
export const REGION_MAX_TEXT_FACTOR = 2;

/**
 * The repo-owned expression behind `region: "article"` — the only text the token ever runs.
 *
 * Priority `article` → `[role=main]` → `main`, and within a group the *largest* non-empty match, not
 * the first: on a card index the first `<article>` is a teaser, and a hit with no note to distinguish
 * it would pass off one card as the page. A whitespace-only match counts as no match, and a miss is
 * `null` (plain DOM text via `innerText`, no markdown reconstruction). ADR-0004: the client's
 * `evaluate` accepts any expression by design; this constant plus the call-recording test are what
 * pins it, and a second call site of `client.evaluate` amends the ADR.
 */
export const REGION_EXPRESSION =
  "(() => { for (const selector of ['article', '[role=main]', 'main']) { let best = null; for (const node of document.querySelectorAll(selector)) { const text = node?.innerText; if (typeof text === 'string' && text.trim() !== '' && (best === null || text.length > best.length)) best = text; } if (best !== null) return best; } return null; })()";

export interface ReadParams {
  url: string;
  maxChars?: number;
  offset?: number;
  /** CSS selector to hold for before reading — for content the settle heuristic cannot see coming. */
  waitFor?: string;
  /** JSON Schema with `x-ref` hints; requires a snapshot first, which this tool does for you. */
  schema?: Record<string, unknown>;
  /** Closed token: scope the read to the DOM content region. v1 accepts only `"article"`. */
  region?: RegionName;
  /** Ignore the page cache and navigate. Otherwise a page is served from it for `cache.pageMs`. */
  fresh?: boolean;
  /**
   * Accept a stored page only while it is younger than this; at or over the number, navigate. Whole
   * milliseconds, `0` or more, and `0` means navigate — `fresh` spelled in the unit every other duration
   * here speaks. Refused alongside `fresh`, which answers the same question more strongly.
   */
  maxAgeMs?: number;
  signal?: AbortSignal;
  /** What this read is doing right now, for the tool UI. */
  onProgress?: (note: string) => void;
}

export interface ReadOutcome {
  url: string;
  text: string;
  truncated: boolean;
  hasMore: boolean;
  totalChars: number;
  nextOffset: number | null;
  extracted?: Record<string, unknown>;
  refsCount: number;
  /** Extra time spent re-snapshotting a thin page. Absent when no polling was needed. */
  settledInMs?: number;
  /** The settle budget ran out while the page was still growing, so a bigger one could help. */
  stalledAtDeadline?: boolean;
  /** Set when the page was still thin after every wait: probably client-rendered. */
  thinAfterWait?: boolean;
  /** True when the caller asked for a selector wait, so the notes can stop recommending it. */
  waitForRequested?: boolean;
  /** What a `waitFor` did not achieve, in words the model can act on. Absent when it worked. */
  waitNote?: string;
  /** Why the `region` scoping did not happen — miss, refusal, unavailable. Absent when it did. */
  regionNote?: string;
  /**
   * The read answered with region text — the scoping happened. The `waitForRequested` posture from
   * the other side: the renderer needs to know what was asked and got, not just infer it from a
   * missing note. Set on a cache replay of a region entry too.
   */
  regionApplied?: true;
  /**
   * The whole page's char count — the basis the thin note was judged on, since on a hit `totalChars`
   * speaks region coordinates. Set only alongside `regionApplied`.
   */
  regionPageChars?: number;
  /** Served from the page cache: no tab was opened, so nothing about this page was re-fetched. */
  fromCache?: boolean;
  /**
   * What this call accepted as young enough — the caller's own ask, echoed.
   *
   * `waitForRequested` is the same shape from the other direction: the renderer needs to know what was
   * asked, and the outcome carries it across rather than the renderer taking the args as a second input.
   * Absent when the caller sent nothing, so nothing is claimed about a tolerance nobody set.
   */
  maxAgeMs?: number;
  /** How old the page was when it answered, as the cache dated it. Set only when it came from the cache. */
  pageAgeMs?: number;
  /**
   * How old the stored page was that this call's tolerance rejected, forcing the navigation that answered
   * instead. Absent when nothing was rejected — which is what separates this read from a cold cache.
   */
  staleSkippedMs?: number;
  /**
   * Whether this call ran the navigation its own answer came from — on the cache path, whether it ran
   * `produce`. Emitted only alongside `staleSkippedMs`, because that is the only place anyone could
   * misread it: a caller that rode another call's navigation was refused a stored page too, and did not
   * re-fetch anything.
   */
  refetched?: boolean;
  /**
   * The wanted amount exceeded `read.maxCharsCeiling`, so this call returned that much and no more.
   * Distinct from `truncated`, which says the page was longer than the budget: this says the budget
   * itself was capped, so asking for a larger `maxChars` cannot move the outcome.
   */
  cappedAt?: number;
}

/**
 * Refuse a schema that cannot be answered as asked, before spending a navigation on it.
 *
 * The recorded contract for `/extract` (`tests/fixtures/openapi.json`) requires `type` and
 * `properties`, and constrains `type` to the single value `"object"`. Both halves are checked here
 * because both are typos a caller makes, and the gateway's answer to either arrives only after a tab is
 * opened and a page settled — and it arrives as `gateway_error`.
 *
 * The contract then names one way to reach page content: a top-level property carrying `x-ref`. A schema
 * without a single one is a typo, and left unchecked it cost a whole page load and came back as
 * `extraction_empty` — a message about refs on the page, one step from "the gateway found nothing",
 * sending the reader to the service rather than to their schema.
 *
 * Stricter than that contract, deliberately, and the strictness is the rule: every top-level property
 * has to carry an `x-ref`, so a partly-annotated schema is refused rather than answered with the subset
 * it does address. Refs are read at the top level only, which is why a nested `properties` is refused
 * as well.
 */
function assertSchemaUsable(schema: Record<string, unknown>): void {
  if (schema.type !== "object") {
    throw new GatewayError(
      "unsupported",
      `that schema is not extractable — "type" must be "object", got ${describeArgument(schema.type ?? null)}`,
    );
  }

  const properties = schema.properties;
  if (!isRecord(properties) || Object.keys(properties).length === 0) {
    throw new GatewayError(
      "unsupported",
      'that schema has no "properties" to extract — each property needs an "x-ref" naming a ref from the page',
    );
  }

  for (const [key, spec] of Object.entries(properties)) {
    if (!isRecord(spec) || typeof spec["x-ref"] !== "string" || spec["x-ref"].trim() === "") {
      throw new GatewayError(
        "unsupported",
        `schema property "${key}" has no "x-ref" — refs come from an earlier read, e.g. { "x-ref": "e12" }`,
      );
    }
  }
}

/**
 * `maxChars` has to be *checked*, not clamped — a ceiling that compares numbers has one value it cannot
 * order, and the ordering is where the cap lives.
 *
 * The path a bad value used to take: `Math.min(NaN, 40_000)` is `NaN`, `NaN > 40_000` is false so the cap
 * was skipped, and in `extractText` `available.length > NaN` is false so nothing was cut. An unusable ask
 * returned the *whole page* — uncapped, with no `cappedAt` and `truncated: false`, because by the
 * arithmetic's account nothing had intervened.
 *
 * Reachable, not academic. Nothing validates request arguments in this repo — the TypeBox schemas
 * describe, they do not check — so `maxChars: "1,000"`, a model formatting a thousands separator, arrives
 * as `Number("1,000")`, which is precisely that unordered value. Measured against a 50 000-char page with
 * the 40 000 ceiling in place, and recorded in `tests/read-tool.test.mjs`: `"abc"`, `"1,000"`, `"10k"`
 * and `{}` each returned all 50 000 characters into the context window. Which is the one caller this
 * ceiling exists for.
 *
 * Refused rather than normalised to the default, and not for symmetry with `assertSchemaUsable` alone: a
 * caller that meant 1000 and typed `"1,000"` is not asking for the maximum, and quietly answering a
 * question nobody asked with 40 000 characters is this same defect pointed the other way. `Infinity` goes
 * too — `JSON.parse("1e999")` is `Infinity`, so it is reachable from a model that meant something else,
 * and every value carved out as "fine, actually" is another one to get wrong next time.
 *
 * Measured on the *effective* budget rather than the asked-for one, because the arithmetic spends the
 * effective one: an absent `maxChars` falls back to `read.defaultMaxChars`, and a hand-built config
 * reaches that value without passing through the loader's validator. A `defaultMaxChars` of `NaN` was
 * therefore the same fail-open with the argument missing from the call — measured at 50 000 characters
 * back with `truncated: false`, on the same page the guard test uses — and `0.5` was the second failure
 * mode, one character (`-`) served as ordinary paging. Which of the two is named, because only one of
 * them is something the caller can change.
 */
function assertMaxCharsUsable(budget: number, askedForParam: boolean): void {
  if (isCountUsable(budget, 1)) return;

  // Two names and two remedies, because a caller can only change one of them.
  const name = askedForParam ? "maxChars" : "read.defaultMaxChars";
  const remedy = askedForParam
    ? "omit it for your read.defaultMaxChars"
    : 'fix it in your config, or pass "maxChars"';

  throw new GatewayError(
    "unsupported",
    `"${name}" must be a positive integer of characters, got ${describeArgument(budget)} — ${remedy}`,
  );
}

/**
 * Refuse an `offset` that would not survive the arithmetic it is used in.
 *
 * `extractText` ends `nextOffset` at `(options.offset ?? 0) + sliced.length` — `??`, so nothing is
 * defaulted, and `+`, so a string is concatenated rather than added. Measured through the fake gateway
 * before this guard existed: an `offset` of `"100"` produced a `nextOffset` of `"100100"`, which
 * `extension.ts` renders to the model as `[continue with offset=100100]` and `camoufox-gateway.ts`
 * copies into a `structuredContent.nextOffset` that its own output schema declares `number | null`. One
 * call therefore told a model to resume 100 100 characters into a 30 000-char page — a navigation, for
 * an empty page — and told a script, in the field that means "nothing left", that there was nothing
 * left. `NaN` serialized out of JSON as that same `null`.
 *
 * `0` is legal, because that is where a page starts. The floor is the only difference between this and
 * the budget above, and the reason the two keep their own message rather than one shared sentence.
 */
function assertOffsetUsable(offset: number): void {
  if (isCountUsable(offset, 0)) return;

  throw new GatewayError(
    "unsupported",
    `"offset" must be a whole number of characters counting from 0, got ${describeArgument(offset)} — ` +
      "continue from the nextOffset a previous read returned",
  );
}

/**
 * Refuse a `maxAgeMs` the age comparison cannot order, before the lookup it was meant to bound.
 *
 * The same arithmetic failure `maxChars` paid for: an unordered value does not fail the comparison, it
 * quietly passes it. `"1,000"` — a model formatting a thousands separator, and this repo has no request
 * validation to stop it — would have been read as "no bound" by one shape of guard and "0" by another,
 * which is a freshness answer decided by a typo.
 *
 * `0` is legal, because that is where "navigate now" starts — the floor `assertOffsetUsable` keeps for
 * the same reason, that the value is a count rather than a budget.
 */
function assertMaxAgeUsable(maxAgeMs: number): void {
  if (isCountUsable(maxAgeMs, 0)) return;

  throw new GatewayError(
    "unsupported",
    `"maxAgeMs" must be a whole number of milliseconds, 0 or more, got ${describeArgument(maxAgeMs)} — ` +
      "omit it to take any unexpired page, or use fresh to navigate",
  );
}

/**
 * Whether a value can be counted, which is the one question every numeric argument has to answer before
 * it reaches any arithmetic: a number, whole, and at or above `minimum`.
 *
 * One predicate, deliberately. Every place that re-decides it is another value that can get through,
 * and `maxChars` is the one that already did. `Number.isInteger` is false for `NaN`, `Infinity` and
 * floats, and — unlike a bare `typeof` — for every non-number reaching an unvalidated call site.
 */
function isCountUsable(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum;
}

/**
 * Cache key for one window of one page.
 *
 * `maxChars` stays out of the key, exactly as search keeps `n` out of its own: it is our slice of a
 * page we already hold, so a cheap first call must not cap a later one. The offset stays *in*, because
 * the gateway returns a window rather than the page — a different offset is different content.
 *
 * The fragment is deliberately preserved. Dropping it would collapse `#/list` and `#/detail` on a
 * hash-routed SPA into one entry, and then serve one in place of the other.
 */
function pageCacheKey(url: string, offset: number | undefined, region: RegionName | undefined): string {
  // Parsed rather than used raw, which folds host case, the default port, and a bare host's trailing
  // slash. It does not fold the FQDN terminator — `http://Host./` and `http://Host/` stay two entries
  // — and that only costs a missed hit, because the guard re-checks the stored destination, never the
  // key. The region segment keeps a scoped entry from ever answering a whole-page caller (and back);
  // the `full` sentinel is written here once, so the two can never collide through a second site.
  return `read:${new URL(url).href}:${offset ?? 0}:${region ?? "full"}`;
}

export function readTool(deps: ReadToolDeps) {
  const { client, config, userId } = deps;
  const read = config.read;

  /**
   * The budget this call spends — what was asked for, or the configured default.
   *
   * One expression on purpose. `assertMaxCharsUsable` refuses a budget it cannot size, and that is only
   * worth doing to the number the slicing then actually spends; written out at both ends, the two copies
   * agree today and nothing would notice the day they stop to. Naming it is also what makes the guard's
   * two messages honest — "you sent a bad maxChars" and "your config ships one" are the same value from
   * two different sources, which is the distinction the caller needs.
   */
  function wantedChars(params: ReadParams): number {
    return params.maxChars ?? read.defaultMaxChars;
  }

  /**
   * Same rules `GatewayClient.openTab` applies, called here on purpose: a client constructed without
   * a policy must not silently turn the read tool into the unguarded path.
   */
  function assertAllowed(url: string): void {
    assertTabUrlAllowed(url, urlPolicyFromConfig(config));
  }

  /**
   * The suffix a url claims, or `undefined` — best-effort on the obvious path shapes. The parser
   * strips query and hash, so neither hides a suffix; trailing slashes are stripped, the raw segment
   * is percent-decoded once (what a server sees — `URL` itself does not decode pathnames; the
   * decoding `net-policy.ts` notes is host-only), and a path parameter is cut at its `;` before the
   * dot rule. A malformed escape keeps the raw segment — the check may be confused, never skipped.
   * A segment with no dot (`/pdf` as a directory) never matches, a bare `.pdf` still does, and no
   * host is mistaken for one. A last segment that lies about its kind is refused in the conservative
   * direction: this can only ever produce a refusal, never a wrong `empty_page`. `new URL` is safe
   * here because `assertAllowed` has already parsed this url successfully.
   */
  function claimedSuffix(url: string): NonHtmlSuffix | undefined {
    const path = new URL(url).pathname.replace(/\/+$/u, "");
    const raw = path.slice(path.lastIndexOf("/") + 1);
    let segment = raw;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      // Malformed escape sequence: match the raw segment, as a server receiving it literally would.
    }
    const parameter = segment.indexOf(";");
    if (parameter >= 0) segment = segment.slice(0, parameter);
    const dot = segment.lastIndexOf(".");
    if (dot < 0) return undefined;
    const suffix = segment.slice(dot + 1).toLowerCase();
    return (NON_HTML_SUFFIXES as readonly string[]).includes(suffix) ? (suffix as NonHtmlSuffix) : undefined;
  }

  /**
   * A url naming a file no browser renders as text is refused — from the url alone before a tab, from
   * the resolved destination right after one, and again on a cache hit (see `run` and `navigate`).
   * `requested` names the url the caller sent when the refused one is not what they typed, so the
   * message never credits the destination to a caller who never asked for it. `via` says how the
   * refused url was reached, because a refusal may only claim what its own path did: a redirect
   * followed a tab to a destination, a cache hit opened nothing and can evidence no close.
   */
  function assertReadsAsPage(url: string, requested?: string, via: "redirect" | "stored" = "redirect"): void {
    const suffix = claimedSuffix(url);
    if (suffix === undefined) return;
    throw new GatewayError(
      "non_html_resource",
      requested === undefined || requested === url
        ? `${url} is a ${suffix}, and camoufox_read reads pages, not files — nothing was opened`
        : via === "stored"
          ? `${requested} has a stored page at ${url}, which is a ${suffix}, and camoufox_read reads pages, not files — nothing was opened`
          : `${requested} redirects to ${url}, which is a ${suffix}, and camoufox_read reads pages, not files — the tab was closed`,
      { details: { url, suffix, ...(requested === undefined ? {} : { requested }) } },
    );
  }

  /** The check `GatewayClient.snapshot` applies to a reported destination, applied again on a cache hit. */
  function assertDestinationAllowed(url: string): void {
    assertTabUrlAllowed(url, urlPolicyFromConfig(config), "destination");
  }

  /**
   * How much of the page exists, as opposed to how much of it this call returned.
   *
   * `text` is the slice from `params.offset` onward, so judging thinness on it would call the last
   * screen of a 45 000-char article "not yet rendered" and poll it twice before saying so.
   */
  function pageChars(snapshot: SnapshotResult): number {
    return typeof snapshot.totalChars === "number" && snapshot.totalChars > 0 ? snapshot.totalChars : (snapshot.text ?? "").length;
  }

  /** Thin enough that storing it would freeze an unfinished render. */
  function thin(snapshot: SnapshotResult): boolean {
    return pageChars(snapshot) < read.settleMinChars;
  }

  /**
   * A page worth re-snapshotting: too thin to be the real content, and not already classified.
   *
   * The char threshold is read's own, because a document offers nothing better to measure. Whether a
   * wall is worth waiting on is not — that one is `wallWorthWaitingOn`, shared with the engines.
   */
  function worthPollingAgain(snapshot: SnapshotResult): boolean {
    if (read.waitForSettleMs <= 0) return false;
    if (pageChars(snapshot) >= read.settleMinChars) return false;
    return wallWorthWaitingOn(detectWall(snapshot));
  }

  /** The shared re-look machine, read's judgement of "not a page yet" injected into it. */
  function settleOnPageRendered(tabId: string, params: ReadParams): Promise<SettledSnapshot> {
    return snapshotSettled(client, userId, tabId, {
      budgetMs: read.waitForSettleMs,
      pollMs: read.settlePollMs,
      worthLookingAgain: worthPollingAgain,
      // The note names the char count because that is the signal this caller has: a thin page, and up to
      // `read.waitForSettleMs` of re-snapshotting it.
      onPoll: (snapshot) => params.onProgress?.(`page still rendering (${pageChars(snapshot)} chars), re-snapshotting`),
      offset: params.offset,
      signal: params.signal,
      cancelledMessage: "the read was cancelled while waiting for the page to render",
    });
  }

  /** What one region attempt yielded: what to report, whether it was a hit, and the note if not. */
  type RegionAttempt = { snapshot: SnapshotResult; hit: boolean; note?: string };

  /**
   * The `region` attempt, in the `waitFor` note posture with one deliberate difference.
   *
   * Propagate **only `aborted`**: evaluate runs post-settle, so the page is already held — unlike
   * `waitFor`, where a vanished tab means there is nothing left to read, here it only costs the
   * enhancement. `timeout`, route-missing, `gateway_unreachable`, 409, 503 and `tab_not_found` (the
   * tab-gone-after-snapshot race) therefore all degrade to the page in hand. Do not "fix" this list
   * back into `waitFor`'s; the order of the two calls is why they differ.
   */
  async function attemptRegion(tabId: string, snapshot: SnapshotResult, params: ReadParams): Promise<RegionAttempt> {
    const token = params.region as string;
    try {
      const evaluated = await client.evaluate({
        userId,
        tabId,
        expression: REGION_EXPRESSION,
        // The enhancement's own bound: a hung `/evaluate` costs `read.evaluateTimeoutMs`, not the
        // client-wide `timeoutMs` — the page in hand is worth a full read, this one is not.
        timeoutMs: read.evaluateTimeoutMs,
        signal: params.signal,
      });
      if (evaluated.skipped) return { snapshot, hit: false, note: `region "${token}" was not performed: ${evaluated.skipped}` };
      if (!evaluated.ok) {
        // The contract declares no error field: a reasonless `{ok:false}` is a fact about the engine
        // staying silent, not about the page having no article — only the null family may say "not found".
        return {
          snapshot,
          hit: false,
          note: evaluated.error
            ? `region "${token}" was refused: ${evaluated.error}`
            : `region "${token}" did not answer: the engine said no without a reason`,
        };
      }
      // The contract types `result` as anything: null, "", whitespace-only and non-strings are all
      // misses — the client-side check the fake's honest `{ok:true, result:null}` shape demands —
      // and an oversized string below is a refusal of its own, accepted only inside the cap.
      const text = evaluated.result;
      if (typeof text !== "string" || text.trim() === "") {
        return { snapshot, hit: false, note: `region "${token}" was not found on this page` };
      }
      // The unbounded half of the contract has its bound here: whatever answered, the page in hand
      // is still the answer, and a region this size was never a scopeable article anyway.
      const cap = read.maxCharsCeiling * REGION_MAX_TEXT_FACTOR;
      if (text.length > cap) {
        return { snapshot, hit: false, note: `region "${token}" was too large to scope (over ${cap} chars)` };
      }
      // A region `SnapshotResult` over the region text, so the pagination fields speak region
      // coordinates and the stored entry replays them without a special case in `outcomeFrom`.
      // A window at this call's offset, the way `/snapshot` returns one: `extractText` slices from
      // 0 (the page path's offset is applied by the gateway), so a continuation is a shorter window,
      // not a deeper slice of the same one — and the offset is part of the key, so each window stores
      // under its own entry, as the page's windows do.
      const offset = params.offset ?? 0;
      const regionWindow = text.slice(offset);
      return {
        snapshot: { url: snapshot.url, text: regionWindow, refsCount: 0, truncated: false, totalChars: text.length, hasMore: false, nextOffset: offset + regionWindow.length },
        hit: true,
      };
    } catch (error) {
      if (error instanceof GatewayError && error.code === "aborted") throw error;
      const reason = error instanceof GatewayError ? error.message : String(error);
      return { snapshot, hit: false, note: `region "${token}" was not performed: ${reason}` };
    }
  }

  /**
   * Shape a snapshot into the outcome. One place on purpose: a page served from cache and a page
   * freshly navigated to must not disagree about what they report.
   */
  function outcomeFrom(
    snapshot: SnapshotResult,
    params: ReadParams,
    meta: {
      /** Used only when the snapshot reports no destination of its own. */
      fallbackUrl: string;
      polled: boolean;
      settledInMs: number;
      stalledAtDeadline: boolean;
      waitNote?: string;
      regionNote?: string;
      /** The positive twin of `regionNote`: this call answered with region text. */
      regionApplied?: true;
      /** The whole page's size, the thin-note basis. Only ever set with `regionApplied`. */
      regionPageChars?: number;
      /** The snapshot whose size decides the thin note: the page, when the read slices region text. */
      thinBasis?: SnapshotResult;
      extracted?: Record<string, unknown>;
      fromCache: boolean;
      /** The entry's own age, from the reader that dates what it returns. Only ever set with `fromCache`. */
      pageAgeMs?: number;
      /** The age of the entry the tolerance refused, when there was one to refuse. */
      staleSkippedMs?: number;
      /** Whether this call did the navigation behind its answer. Required, so a missed one cannot read as `false`. */
      refetched: boolean;
    },
  ): ReadOutcome {
    // One rule for both sources: whether the amount wanted — asked for, or defaulted — was more than a
    // single call may take. A `defaultMaxChars` above the ceiling is refused at load, so in practice the
    // `params.maxChars` branch is the one that fires.
    const wanted = wantedChars(params);
    const budget = Math.min(wanted, read.maxCharsCeiling);
    const cappedAt = wanted > read.maxCharsCeiling ? read.maxCharsCeiling : undefined;
    const sliced: ExtractedText = extractText(snapshot, { maxChars: budget, offset: params.offset });
    // Thinness is a fact about the render, and the settle loop measured the whole page; judging the
    // region text instead would call a short complete article "not yet rendered".
    const isThin = thin(meta.thinBasis ?? snapshot);

    return {
      url: snapshot.url || meta.fallbackUrl,
      text: sliced.text,
      truncated: sliced.truncated,
      hasMore: sliced.hasMore,
      totalChars: sliced.totalChars,
      nextOffset: sliced.nextOffset,
      ...(meta.extracted ? { extracted: meta.extracted } : {}),
      refsCount: snapshot.refsCount,
      ...(meta.polled ? { settledInMs: meta.settledInMs } : {}),
      ...(meta.polled && meta.stalledAtDeadline ? { stalledAtDeadline: true } : {}),
      ...(isThin && (meta.polled || params.waitFor) ? { thinAfterWait: true } : {}),
      ...(params.waitFor ? { waitForRequested: true } : {}),
      ...(meta.waitNote ? { waitNote: meta.waitNote } : {}),
      ...(meta.regionNote ? { regionNote: meta.regionNote } : {}),
      ...(meta.regionApplied ? { regionApplied: true } : {}),
      ...(meta.regionPageChars === undefined ? {} : { regionPageChars: meta.regionPageChars }),
      ...(meta.fromCache ? { fromCache: true } : {}),
      // An age is a claim about a stored page and nothing else: a navigation has none to make, and
      // neither has a caller riding someone else's navigation. Gated on the cache claim so the two can
      // not drift apart by one call site.
      ...(meta.fromCache && meta.pageAgeMs !== undefined ? { pageAgeMs: meta.pageAgeMs } : {}),
      ...(meta.staleSkippedMs === undefined ? {} : { staleSkippedMs: meta.staleSkippedMs }),
      // The re-fetch claim travels with the rejection it explains, and nowhere else: on its own it would
      // say something about a navigation nobody was wondering about.
      ...(meta.staleSkippedMs === undefined ? {} : { refetched: meta.refetched }),
      ...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
      ...(cappedAt === undefined ? {} : { cappedAt }),
    };
  }

  /** What a fresh navigation cost. Absent from a cache hit, because on that path nothing was waited for. */
  type FetchMeta = {
    polled: boolean;
    settledInMs: number;
    stalledAtDeadline: boolean;
    waitNote?: string;
    regionNote?: string;
    thinBasis?: SnapshotResult;
    regionApplied?: true;
    regionPageChars?: number;
  };

  /**
   * Everything a page costs to fetch: open, the optional selector wait, the settle loop, wall
   * classification, and the extraction that only a live tab can serve. The tab is always closed.
   */
  async function navigate(
    params: ReadParams,
  ): Promise<{
    snapshot: SnapshotResult;
    /** The full-page snapshot, which the store rule judges even when the region one is reported. */
    full: SnapshotResult;
    regionHit: boolean;
    fallbackUrl: string;
    extracted?: Record<string, unknown>;
    meta: FetchMeta;
  }> {
    params.onProgress?.(`opening ${params.url}`);
    const tab = await client.openTab({ userId, url: params.url, signal: params.signal });
    let waitNote: string | undefined;
    try {
      // The earliest honest moment: a wrapper url says nothing about what it redirects to, and the
      // resolved destination is in hand before the selector wait, the settle poll and the wall check —
      // none of which a file deserves to pay for. Throwing inside the `try` keeps the `finally` closing
      // the tab.
      assertReadsAsPage(tab.url, params.url);

      if (params.waitFor) {
        params.onProgress?.(`waiting for "${params.waitFor}"`);
        const wait = await client.waitFor({
          userId,
          tabId: tab.tabId,
          selector: params.waitFor,
          timeoutMs: read.waitForTimeoutMs,
          signal: params.signal,
        });
        if (wait.skipped) waitNote = `waitFor "${params.waitFor}" was not performed: ${wait.skipped}`;
        else if (!wait.ok)
          waitNote = wait.error
            ? `waitFor "${params.waitFor}" was refused: ${wait.error}`
            : `waitFor "${params.waitFor}" did not appear within ${read.waitForTimeoutMs}ms`;
      }

      const { snapshot, settledInMs, polled, stalledAtDeadline } = await settleOnPageRendered(tab.tabId, params);

      // The destination is classified at the same moment the host policy measures it — right after
      // the settle snapshot, before `detectWall` consumes it. Every cache write site stores this
      // snapshot, so classifying it here is what makes an unclassified destination unwritable.
      // The `if` is `storable`'s own guard: a snapshot that reports no destination can be neither
      // classified nor stored.
      if (snapshot.url) assertReadsAsPage(snapshot.url, params.url);

      // One classifier. Its *phrase* evidence is size-bounded — past `INTERSTITIAL_MAX_CHARS` nothing a
      // page says can make it a wall — while its host, empty-page and structural branches are not, so a
      // wide browser refusal is still refused here. Neither is `blockedHosts`, one layer out: an
      // internal destination is refused at any width.
      const wall = detectWall(snapshot);
      if (wall) {
        throw new GatewayError(wall, `the page did not load as content (${wall}): ${snapshot.url}`, {
          details: { url: snapshot.url, refsCount: snapshot.refsCount },
        });
      }

      // No destination check here: `client.snapshot` refuses a page from a host the policy would not
      // have opened, which is the same rule with one fewer place to remember it. It runs while we poll,
      // so a page that redirected somewhere internal is refused even when it never rendered — the
      // refusal is the truer answer of the two.

      let extracted: Record<string, unknown> | undefined;
      if (params.schema) {
        extracted = await client.extract({ userId, tabId: tab.tabId, schema: params.schema, signal: params.signal });
        if (Object.keys(extracted).length === 0) {
          throw new GatewayError("extraction_empty", "no element matched that schema's refs — re-read the page and use current refs", {
            details: { url: snapshot.url, refsCount: snapshot.refsCount },
          });
        }
      }

      // The region attempt runs after the settle loop and the wall check — a skeleton's `<article>` is
      // not the article, and a refused page gets no enhancement — and before any store decision.
      let region: RegionAttempt | undefined;
      if (params.region) {
        params.onProgress?.(`extracting the ${params.region} region`);
        region = await attemptRegion(tab.tabId, snapshot, params);
      }

      return {
        snapshot: region ? region.snapshot : snapshot,
        full: snapshot,
        regionHit: region?.hit === true,
        fallbackUrl: tab.url,
        ...(extracted ? { extracted } : {}),
        meta: {
          polled,
          settledInMs,
          stalledAtDeadline,
          ...(waitNote ? { waitNote } : {}),
          ...(region?.note ? { regionNote: region.note } : {}),
          ...(region ? { thinBasis: snapshot } : {}),
          // The page's size as `thin` measured it — the number the thin note will have to print, since
          // on a hit the reported `totalChars` speaks region coordinates instead.
          ...(region?.hit ? { regionApplied: true as const, regionPageChars: pageChars(snapshot) } : {}),
        },
      };
    } finally {
      await client.closeTabQuietly({ userId, tabId: tab.tabId });
    }
  }

  /**
   * Whether a page may be kept. Two things have to hold, and the second is the subtle one.
   *
   * - Not thin. An unfinished render must not become the answer for `cache.pageMs`. This also covers a
   *   page whose settle budget ran out while it was still growing: `worthPollingAgain` is what keeps
   *   polling, and it only polls thin pages, so a stalled page is thin by construction.
   * - It reports a destination. A page that cannot is still readable once — under the explicit opt-out
   *   that let it be read at all — but it cannot be *re*-checked on a later read, and re-checking is
   *   the only reason the cache-hit guard exists. Storing one would also poison the entry: the guard
   *   has nothing to parse, so every later read fails on an empty url instead of navigating again.
   */
  function storable(snapshot: SnapshotResult): boolean {
    return Boolean(snapshot.url) && !thin(snapshot);
  }

  async function run(params: ReadParams): Promise<ReadOutcome> {
    assertAllowed(params.url ?? "");
    // The url-target decisions stay grouped after the address guard, and this one runs before the cache
    // lookup and any tab: a classified url never opens, so no settle burn on a snapshot whose blankness
    // `wallWorthWaitingOn` would poll.
    assertReadsAsPage(params.url ?? "");
    // Also before anything is fetched: a budget we cannot size has no answer worth a round trip, and a
    // page we go and fetch in order to reject the ask is a page whose text has already crossed over.
    const wanted = wantedChars(params);
    assertMaxCharsUsable(wanted, params.maxChars !== undefined);
    // The same rule for the other number, and the same place: after this, the cache key and the
    // arithmetic can both be trusted to hold a count. An absent `offset` *is* 0, which is legal, so
    // measuring `?? 0` closes nothing that the guard above leaves open — the difference is that the
    // budget falls back to a config value nothing validated.
    assertOffsetUsable(params.offset ?? 0);
    // The closed-token guard, in `search.ts`'s engine posture: the TypeBox literal describes, this
    // holds. Case and whitespace variants are refusals, not normalisations — a token the caller has
    // to get right is a token they must be told they got wrong.
    const region = params.region ?? undefined;
    if (region !== undefined && !(REGION_NAMES as readonly string[]).includes(region)) {
      throw new GatewayError(
        "unsupported",
        `unknown region ${describeArgument(region)} — known: ${REGION_NAMES.map((name) => `"${name}"`).join(", ")}, ` +
          "or omit it to read the whole page",
      );
    }
    // Before anything is fetched or cached: a schema with no refs to fill is not a question a page —
    // fresh or stored — could answer.
    if (params.schema) assertSchemaUsable(params.schema);
    // Scoped DOM text carries no refs, and refs are what a schema is answered against, so the pair
    // has no answer: refused the way `fresh`+`maxAgeMs` is — name both, say why, name the remedy.
    if (region !== undefined && params.schema) {
      throw new GatewayError(
        "unsupported",
        '"region" and "schema" cannot be combined — refs come from the whole page, so a scoped read cannot ' +
          'answer a schema. Drop one: read with "schema" unscoped, or read the region and extract on a later full read',
      );
    }
    // The same placement, for the same reason: a tolerance the comparison cannot order is not a bound,
    // and one that cannot be honoured has no answer worth a lookup or a round trip.
    if (params.maxAgeMs !== undefined) {
      // `!== undefined`, never truthiness — `0` is legal and falsy, and reading it as absent would send
      // the one case invented to be deterministic back to being decided by timing.
      assertMaxAgeUsable(params.maxAgeMs);
      // `=== true` only, so `fresh: false` next to a tolerance stays the working call it should be. The
      // two answer one question and `fresh` is strictly stronger, so accepting both makes the tolerance a
      // decoration; naming both is what makes the refusal the caller can act on.
      if (params.fresh === true) {
        throw new GatewayError(
          "unsupported",
          '"fresh" and "maxAgeMs" answer the same question — drop one: "fresh" always navigates, "maxAgeMs" '
            + "navigates only past its tolerance",
        );
      }
    }
    // One bound, built once, for both readers of the entry: the lookup below and `run`'s own internal hit.
    const bound = params.maxAgeMs !== undefined ? { maxAgeMs: params.maxAgeMs } : undefined;

    /**
     * The store rule for this call's key, spelled once because two write sites use it. A plain read
     * passes today's bar. A region entry stores iff (a) the underlying full snapshot passes that bar
     * and (b) the template returned non-empty text — the settle loop already proved the page finished
     * rendering, so a genuinely short article is not re-judged against `read.settleMinChars`. A
     * degraded region read stores nothing: what it returned is the full page under a region key,
     * and that is "Failures are never stored." in region clothing.
     */
    function worthStoring(value: SnapshotResult, page?: { full: SnapshotResult; regionHit: boolean }): boolean {
      if (region === undefined) return storable(value);
      return page?.regionHit === true && storable(page.full);
    }

    // A stored snapshot can only answer a plain read. Extraction needs refs, which die at the next
    // navigation, and a `waitFor` is a question a page fetched earlier cannot answer. Neither reads
    // nor writes: a stored page must not claim a wait it never performed, or refs it never had.
    const key = !params.schema && !params.waitFor ? pageCacheKey(params.url, params.offset, region) : undefined;

    /**
     * A region read's free by-product: it navigated to the whole page anyway, so the whole page is
     * stored under the unscoped key too — the description's fallback ("read the region and extract on
     * a later full read") then costs no second navigation. `storable` is the same rule the unscoped
     * path applies, and `client.snapshot` already vetted the destination for the address policy —
     * hosts, not the vocabulary, which is the classifier's job and is applied at its call sites in
     * `navigate`. The region store rule
     * (`worthStoring`) is untouched — this writes only the OTHER key.
     */
    function warmFullPage(page: { full: SnapshotResult }): void {
      const fullKey = key === undefined ? undefined : pageCacheKey(params.url, params.offset, undefined);
      if (region === undefined || fullKey === undefined || !storable(page.full)) return;
      deps.cache.set(fullKey, page.full, config.cache.pageMs);
    }

    // `fresh` skips the lookup, not the write-back. The page it fetches is strictly more current than
    // the one stored, and leaving the older entry behind would make the next plain read serve a body
    // that a call a moment ago had already superseded. One limit: a plain read already in flight has
    // no ordering token against this one, so if it fetched earlier and finishes later it writes its
    // older page back. The common late finisher is a page still growing at its deadline, and that one
    // is thin by construction, so it writes nothing.
    if (key && !params.fresh) {
      // `peek` rather than `get`, because the age this call reports has to be the entry's own, and only
      // the reader that dates what it returned can hand it over.
      const hit = deps.cache.peek(key, bound);
      if (hit) {
        const stored = hit.value as SnapshotResult & { regionApplied?: true; regionPageChars?: number };
        // Re-checked, not trusted. `blockedHosts` and `allowPrivateHosts` are config the user can
        // change between two calls; the stored page cannot have changed with them, so it is measured
        // against them again rather than served on the strength of an older decision. A stored value
        // is likewise not credible about its own kind — the classifier runs on it again.
        assertDestinationAllowed(stored.url);
        assertReadsAsPage(stored.url, params.url, "stored");
        return outcomeFrom(stored, params, {
          // The requested url, not the stored one: this field exists to stand in when a snapshot
          // reports no destination, and the url we asked for is the one piece of location that the
          // cache guarantees is present.
          fallbackUrl: params.url,
          polled: false,
          settledInMs: 0,
          stalledAtDeadline: false,
          // The scoping facts ride on the stored value, the `regionNote`-on-value way: a replay says
          // what the fresh read said, because the entry that produced it was scoped.
          ...(stored.regionApplied === undefined ? {} : { regionApplied: true as const }),
          ...(stored.regionPageChars === undefined ? {} : { regionPageChars: stored.regionPageChars }),
          fromCache: true,
          pageAgeMs: hit.ageMs,
          refetched: false,
        });
      }

      // The bounded look above cannot say whether anything was here at all. One unbounded look at the
      // same key can, and it is therefore the only honest source for the age to report alongside "this
      // was re-fetched": it is what separates a tolerance that threw a page away from a cache that never
      // held one. An entry that had already expired answers `undefined` here too, correctly — it was gone
      // before the tolerance had anything to say about it.
      const rejectedAgeMs = bound === undefined ? undefined : deps.cache.peek(key)?.ageMs;

      // `run`, not a second get/set pair, so two concurrent identical reads share one navigation: pi
      // issues parallel tool calls, and on this gateway a duplicated `/tabs/open` whose response is
      // lost leaks a tab until session shutdown. Sharers ride the first caller's signal, which is what
      // sharing one navigation means.
      //
      // What the navigation cost is carried out through this closure rather than the return value,
      // because a cache cannot return two shapes. It is per call, so the caller who produced the page
      // reports its settle and a caller who merely rode along reports none — correct for cost, which
      // is the thing a sharer did not spend.
      //
      // The part a sharer loses is not cost but page state: `stalledAtDeadline` and `thinAfterWait`
      // are both keyed off whether *this* call polled, so two callers riding one navigation can
      // receive the same incomplete page and be told different things about it. Not stored, and not
      // reachable a second time: a thin page fails `storable`, so only concurrent sharers see it.
      // Carrying page state through the shared value, separate from per-call cost, is the fix if this
      // ever stops being acceptable.
      let meta: FetchMeta = { polled: false, settledInMs: 0, stalledAtDeadline: false };
      let fallbackUrl = params.url;
      // Whether this call ran `produce` — the same per-call claim, carried the same way as the cost, for
      // the same reason: `run` returns a sharer without ever calling this closure, and a re-fetch is a
      // thing a sharer did not do.
      let producedHere = false;
      // The produced page, kept for `shouldStore`: the region rule judges the full snapshot, which
      // the stored value itself no longer is on a hit. `run` calls `shouldStore` only after `produce`
      // resolved, so the closure is filled whenever it is read.
      let producedPage: { full: SnapshotResult; regionHit: boolean } | undefined;
      // The cache is heterogeneous by design, so both directions cast — the same convention
      // `resolve.ts` uses on it.
      const snapshot = (await deps.cache.run(
        key,
        async () => {
          producedHere = true;
          const page = await navigate(params);
          producedPage = page;
          meta = page.meta;
          fallbackUrl = page.fallbackUrl;
          // Fires once per shared navigation, before any `shouldStore` verdict — a region entry this
          // call refuses to store (a miss) still warms the full page the miss note points at.
          warmFullPage(page);
          // The note is a fact about the value, so it travels with it: a sharer of this navigation
          // never ran this closure, and would otherwise read a degraded full page as scoped text.
          // The scoping facts ride the same way — they are claims about the entry, not the call.
          return {
            ...page.snapshot,
            ...(page.meta.regionNote === undefined ? {} : { regionNote: page.meta.regionNote }),
            ...(page.meta.regionApplied && page.meta.regionPageChars !== undefined
              ? { regionApplied: true as const, regionPageChars: page.meta.regionPageChars }
              : {}),
          };
        },
        config.cache.pageMs,
        // The bound rides into `run` too, or the ask is betrayed: the lookup above has just missed, and
        // `run` would answer from its own internal hit with the very page this caller said was too old.
        { shouldStore: (value) => worthStoring(value as SnapshotResult, producedPage), ...bound },
      )) as SnapshotResult & { regionNote?: string; regionApplied?: true; regionPageChars?: number };
      // No age here: what came back came from a navigation this call paid for — or from one it shared,
      // which `run` serves without dating anything. Either way there is no stored page behind the answer
      // for an age to describe.
      return outcomeFrom(snapshot, params, {
        fallbackUrl,
        ...meta,
        // The note is read from the value, not the per-call closure, so the producer and any sharer
        // of this navigation report the same string — or none. The scoping facts ride the value for
        // the same reason: a sharer handed region text must be able to say it was scoped.
        ...(snapshot.regionNote === undefined ? {} : { regionNote: snapshot.regionNote }),
        ...(snapshot.regionApplied === undefined ? {} : { regionApplied: true as const }),
        ...(snapshot.regionPageChars === undefined ? {} : { regionPageChars: snapshot.regionPageChars }),
        fromCache: false,
        ...(rejectedAgeMs === undefined ? {} : { staleSkippedMs: rejectedAgeMs }),
        refetched: producedHere,
      });
    }

    const page = await navigate(params);
    // The `fresh` twin of the produce-site warm — same rules, and `fresh` wants the freshest entry
    // under both keys.
    warmFullPage(page);
    if (key && worthStoring(page.snapshot, page)) {
      // The same companions as the `run` write site: only a hit gets stored under a region key, and the
      // replay has to be able to say it was scoped.
      deps.cache.set(
        key,
        {
          ...page.snapshot,
          ...(page.meta.regionApplied && page.meta.regionPageChars !== undefined
            ? { regionApplied: true as const, regionPageChars: page.meta.regionPageChars }
            : {}),
        },
        config.cache.pageMs,
      );
    }

    return outcomeFrom(page.snapshot, params, {
      fallbackUrl: page.fallbackUrl,
      ...page.meta,
      ...(page.extracted ? { extracted: page.extracted } : {}),
      fromCache: false,
      refetched: true,
    });
  }

  return { name: "camoufox_read", read: run };
}
