/**
 * Extension core, free of pi imports so it can be driven from tests with the fake gateway.
 *
 * `camoufox-gateway.ts` is the only file that knows about pi's registration API; everything that decides what a
 * tool *does* lives here.
 */

import { DEFAULT_CONFIG, isRecord, loadConfig, type CamoufoxConfig, type RegionName } from "./config.ts";
import { type Cache } from "./cache.ts";
import { GatewayError, type GatewayErrorCode } from "./errors.ts";
import { THIN_NOTE_TAIL } from "./snapshot.ts";
import { enginesFromConfig, type TriedStep } from "./engines/chain.ts";
import { type GatewayClient, type GatewayHealth } from "./gateway.ts";
import { readTool, type ReadOutcome } from "./tools/read.ts";
import { searchTool, type CachedSearch, type SearchOutcome } from "./tools/search.ts";

export interface ExtensionDeps {
  config: CamoufoxConfig;
  client: GatewayClient;
  cache: Cache<CachedSearch>;
  userId: string;
}

export interface ToolCallContext {
  signal?: AbortSignal;
  /**
   * A word about what the call is doing right now, for pi's tool UI.
   *
   * Optional because the core is driven directly from tests, and because the search path can be two
   * engines deep with nothing between them reaching the caller. Deliberately a sentence rather than a
   * fraction: nothing here can promise how far along a gateway request is.
   */
  onProgress?: (note: string) => void;
}

export interface ToolOutcome<T> {
  /** What the model sees. */
  text: string;
  /** Structured detail for rendering and state reconstruction. */
  details: T;
}

/**
 * What each tool's `details` carries: its outcome, minus the prose.
 *
 * Named rather than inlined because the registration boundary has to spell out `structuredContent`
 * field by field, and it can only do that against a type that says what is actually in there.
 */
export type SearchDetails = Omit<SearchOutcome, "text">;
export type ReadDetails = Omit<ReadOutcome, "text">;

/**
 * What `read` hands the registration boundary: prose, metadata, and the page body itself.
 *
 * The body is in neither of the other two by design — `content` is the page wrapped in a header and the
 * notes a model needs, and `details` leaves it out so a transcript does not hold a page twice. A
 * structured caller wants the bare body, so it has to travel somewhere else.
 */
export interface ReadToolResult extends ToolOutcome<ReadDetails> {
  pageText: string;
}

export interface SearchToolArgs {
  query: string;
  n?: number;
  engine?: string;
  resolve?: boolean;
  /** Visit the top results and return their text — opt-in, the resolve path's successor. */
  content?: boolean;
  /** Per-visited-page text budget; capped at `read.maxCharsCeiling`. */
  perResultMaxChars?: number;
}

export interface ReadToolArgs {
  url: string;
  maxChars?: number;
  offset?: number;
  /** Hold for this selector before reading, for content the settle heuristic would miss. */
  waitFor?: string;
  schema?: Record<string, unknown>;
  /** Closed token: return the DOM content region instead of the whole page. v1: only "article". */
  region?: RegionName;
  /** Bypass the page cache. */
  fresh?: boolean;
  /** Accept a cached page younger than this, in whole ms — `0` therefore always navigates. Refused alongside `fresh`, which is strictly stronger. */
  maxAgeMs?: number;
}

export interface Extension {
  search(args: SearchToolArgs, context?: ToolCallContext): Promise<ToolOutcome<SearchDetails>>;
  read(args: ReadToolArgs, context?: ToolCallContext): Promise<ReadToolResult>;
  /** Idempotent: pi may call shutdown while a reload or session replacement already did. */
  shutdown(): Promise<void>;
  gatewayUrl: string;
  config: CamoufoxConfig;
  /**
   * Set when the config file could not be read, which means `config` is only the shipped defaults.
   * Error rendering needs it: a defaults-only `gatewayUrl` is a url the user never configured.
   */
  configError?: string;
}

export const SEARCH_DESCRIPTION =
  "Search the web through a Camoufox browser gateway. Returns ranked titles, urls and snippets. " +
  "Pass content:true when you are evaluating results or choosing which pages to read — it visits the top results and returns their text beside the pointers (one extra page load per visited result, each bounded by perResultMaxChars, your search.defaultPerResultMaxChars by default). " +
  "A bare url list is cheaper without it, and no config turns it on: content is asked per call.";
export const READ_DESCRIPTION =
  "Read a web page through a Camoufox browser gateway so JavaScript-rendered pages work. " +
  "Thin pages are re-snapshotted until they stop growing; pass waitFor (a CSS selector) for content that renders late. " +
  "Returns page text (bounded, use offset to continue) and optionally a JSON-Schema extraction. " +
  "Pass region:\"article\" to get just the content region (nav, footers and banners excluded); a page with no recognisable article returns the full page with a note. " +
  "Pages are cached for a few minutes; pass fresh:true when you need the page as it is now, or maxAgeMs when a stored page younger than that many milliseconds would do. " +
  "Internal addresses are refused unless network.allowPrivateHosts is set. " +
  "Urls naming a file a browser would not render as text — pdf, zip, images, media — are refused as non_html_resource without being opened; a url that redirects to such a file is refused at the destination; read a page that discusses the file instead.";

export interface ExtensionDepsWithConfig extends ExtensionDeps {
  /** A broken config file must not be silently replaced with defaults. */
  configError?: string;
}

/**
 * Codes worth a gateway diagnosis, and only these.
 *
 * The question `GET /health` answers is "is anything behind the gateway" — live for a gateway that
 * failed a request, settled for everything else. A page that came back and read as a wall, an empty SERP
 * or an unparseable tree proves a browser was there, and `gateway_unreachable` is the clearest case of
 * all: the liveness probe just asked the same thing and got nothing, and a cached one re-throws before a
 * tool runs, so a second dial here would make some of those failures pay a timeout and the rest none.
 *
 * `non_html_resource` is not here: it is decided from the url before anything is sent, and a classified
 * url proves a working gateway — the same fact a diagnosis would have to report.
 */
const DIAGNOSED_CODES: GatewayErrorCode[] = ["gateway_error", "timeout", "navigation_failed", "tab_not_found"];

/** Where a diagnosis is filed on `details`, nested so it cannot overwrite the failure's own `status`. */
const HEALTH_DETAIL = "gatewayHealth";

/**
 * The fields a diagnosis may print, in the order a reader should meet them: verdict first, then the counts.
 *
 * Typed as a total over the record, not a free list: a field `health()` reads and this does not name is read,
 * cached on `details`, and never said out loud — the one place a model reads. A hand-listed set could only
 * notice that after the fact.
 */
const HEALTH_FACTS = {
  ok: true,
  recovering: true,
  browserConnected: true,
  browserRunning: true,
  activeTabs: true,
  activeSessions: true,
  consecutiveFailures: true,
} as const satisfies Record<Exclude<keyof GatewayHealth, "answered">, true>;

export function createExtension(deps: ExtensionDepsWithConfig): Extension {
  const { client, config, cache, userId } = deps;

  const search = searchTool({ client, engines: enginesFromConfig(config.engines), config, cache, userId });
  const read = readTool({ client, config, cache, userId });

  const guard = (): void => {
    if (deps.configError) {
      throw new GatewayError("config_error", deps.configError);
    }
  };

  /**
   * Fail fast when the gateway is simply down. A success is cached for the client's success window; a
   * failure for its `preflightRetryAfterMs` window, a much shorter default. So a gateway that fails
   * faster than that window costs one cheap `gateway_unreachable` per window instead of a full connect
   * timeout per tool call, and concurrent callers share one probe however long a failure takes.
   *
   * The failure window is short deliberately: holding it for the whole success window would turn one
   * transient blip into that entire window of refusals. It can only promise that much because the probe
   * it describes is bounded on its own — `preflightTimeoutMs`, well under `timeoutMs` — so a gateway that
   * hangs rather than refuses reports back inside the window instead of after it had already passed.
   *
   * Anything else (an old gateway without `GET /`, a slow body) is not our business: let the real
   * request answer.
   */
  async function liveness(signal?: AbortSignal): Promise<void> {
    try {
      await client.preflight(signal);
    } catch (error) {
      if (error instanceof GatewayError && error.code === "gateway_unreachable") throw error;
    }
  }

  /**
   * Run a tool call, and attach what the gateway says about itself when it fails.
   *
   * A call that succeeds passes through here having asked the gateway nothing extra, which is the whole
   * reason the request is affordable. Two things make it safe to put in front of every tool: it is never
   * what fails the call (the transport already returned, and `health()` keeps every outcome of its own),
   * and it never rewrites the report — code, message, retryability and the details the failure already
   * carried are copied across as they were, and a diagnosis that could not be had re-throws the original
   * object rather than a rebuild of it.
   */
  async function withGatewayHealth<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let failure: unknown;
    try {
      return await work();
    } catch (error) {
      failure = error;
    }

    const gatewayError = failure instanceof GatewayError ? failure : undefined;
    if (!gatewayError || !DIAGNOSED_CODES.includes(gatewayError.code)) throw failure;

    const health = await client.health(signal);
    // Nothing was learned — typically a gateway older than the endpoint. The failure is the whole report.
    if (!health) throw gatewayError;

    throw new GatewayError(gatewayError.code, gatewayError.message, {
      details: { ...(gatewayError.details ?? {}), [HEALTH_DETAIL]: health },
      retryable: gatewayError.retryable,
    });
  }

  return {
    gatewayUrl: config.gatewayUrl,
    config,
    ...(deps.configError ? { configError: deps.configError } : {}),

    async search(args, context) {
      guard();
      await liveness(context?.signal);
      const outcome: SearchOutcome = await withGatewayHealth(
        () =>
          search.search({
            ...args,
            signal: context?.signal,
            ...(context?.onProgress ? { onProgress: context.onProgress } : {}),
          }),
        context?.signal,
      );
      return { text: outcome.text, details: outcomeToDetails(outcome) };
    },

    async read(args, context) {
      guard();
      await liveness(context?.signal);
      const outcome: ReadOutcome = await withGatewayHealth(
        () =>
          read.read({
            ...args,
            signal: context?.signal,
            ...(context?.onProgress ? { onProgress: context.onProgress } : {}),
          }),
        context?.signal,
      );
      const { text: _text, ...rest } = outcome;
      return {
        text: renderRead(outcome),
        // The body is already in `content`; details keeps the metadata the model needs to continue
        // reading, not a second copy of the page. Same rule as search's `outcomeToDetails`.
        details: rest,
        pageText: outcome.text,
      };
    },

    async shutdown() {
      await client.deleteSession({ userId });
    },
  };
}

function outcomeToDetails(outcome: SearchOutcome): SearchDetails {
  const { text: _text, ...rest } = outcome;
  return rest;
}

/**
 * How old, in the shape a model reads it.
 *
 * Milliseconds is what is stored, what every other duration here is, and what a structured caller gets;
 * this only trims what a model has to squint at. Seconds from one second up, rounded *up* — an age
 * rounded down is a page claimed younger than it is, and judging staleness is the only reason the
 * sentence exists.
 */
export function describeAge(ms: number): string {
  return ms < 1_000 ? `${ms}ms` : `${Math.ceil(ms / 1_000)}s`;
}

function renderRead(outcome: ReadOutcome): string {
  const header = `URL: ${outcome.url}${outcome.truncated ? ` (showing ${outcome.text.length} of ${outcome.totalChars} chars)` : ""}`;
  const footer = outcome.nextOffset !== null ? `\n\n[continue with offset=${outcome.nextOffset}]` : "";
  const extracted = outcome.extracted ? `\n\nExtracted: ${JSON.stringify(outcome.extracted)}` : "";
  // A page that stayed thin after every wait is a different situation from a short page: say which,
  // and name only a lever that can still move the outcome. The page is thinner than the default text
  // budget, so more `maxChars` helps only where we did the cutting, and a bigger settle budget is
  // only the answer when it ran out while the page was still growing.
  const notes: string[] = [];
  // Name the cache before anything a cached page can mislead about: the model cannot tell a page it
  // fetched from one it did not, and `fresh` is the only lever that changes that. The age rides inside
  // this note rather than getting one of its own, because it is the same claim with one more fact — and
  // the fact the model cannot get any other way. The tolerance is named only when the caller set one: a
  // bound nobody asked for would be the output claiming more than it was told.
  if (outcome.fromCache) {
    const why =
      outcome.pageAgeMs === undefined
        ? "the page was not re-fetched"
        : `this copy is ${describeAge(outcome.pageAgeMs)} old${
            outcome.maxAgeMs === undefined ? "" : `, within your ${describeAge(outcome.maxAgeMs)} tolerance`
          }, and the page was not re-fetched`;
    notes.push(`[served from the page cache — ${why}; read again with fresh:true to force a navigation]`);
  }
  // "Nothing was stored" and "your tolerance threw a page away" were the same output, and they cost
  // different amounts: one of them spent a navigation on a page someone else had already fetched. Say
  // which, and name the age that did it — the same job `cappedAt` does for a budget.
  if (outcome.staleSkippedMs !== undefined) {
    // Which of the two sentences this call may say turns on a fact only the call has: whether it ran
    // `produce`. Absent `refetched` is read as "did not navigate", the claim that cannot over-reach.
    //
    // The fallback names no reason for the missing navigation, and must not. "A navigation already in
    // flight" is true of every sharer today, but `src/cache.ts` → `const hit = this.peek(key, options);`
    // is a second way `run` answers without producing — unreachable from `src/tools/read.ts` only because
    // no `await` sits between that file's two peeks — and a sentence naming one of the two would be a lie
    // about the other the moment one appears.
    notes.push(
      outcome.refetched
        ? `[re-fetched: the stored page was ${describeAge(outcome.staleSkippedMs)} old, over your maxAgeMs]`
        : `[your maxAgeMs rejected a stored page ${describeAge(outcome.staleSkippedMs)} old; this call did not navigate]`,
    );
  }
  // A capped budget is a different situation from a short page. The header already says how much came
  // back; what the model cannot infer from it is that the ceiling — not the page, and not its own
  // `maxChars` — did the cutting, so re-asking with a bigger number returns the same text. Sent only
  // when there is more to get: a cap that cost nothing would point at an offset past the end.
  if (outcome.cappedAt !== undefined && (outcome.truncated || outcome.hasMore)) {
    const why = `maxChars capped at ${outcome.cappedAt} by read.maxCharsCeiling`;
    notes.push(`[${why} — a larger maxChars returns no more; continue with offset]`);
  }
  if (outcome.thinAfterWait) {
    const waited = outcome.settledInMs ? ` after waiting ${outcome.settledInMs}ms` : "";
    // The claim is about the page, and on a region hit `totalChars` speaks region coordinates — the
    // page's own size rode along as `regionPageChars` for exactly this sentence.
    const pageSize = outcome.regionApplied && outcome.regionPageChars !== undefined ? outcome.regionPageChars : outcome.totalChars;
    const knobs: string[] = [];
    if (outcome.stalledAtDeadline) knobs.push("raise read.waitForSettleMs");
    if (outcome.truncated) knobs.push("read with a larger maxChars");
    if (!outcome.waitForRequested && !outcome.waitNote) knobs.push("retry with waitFor set to a selector you expect");
    notes.push(
      knobs.length
        ? `[page was still only ${pageSize} chars${waited} — likely client-rendered; ${knobs.join(", or ")}]`
        : `[page was still only ${pageSize} chars${waited} — ${THIN_NOTE_TAIL}]`,
    );
  }
  if (outcome.waitNote) notes.push(`[${outcome.waitNote}]`);
  if (outcome.regionNote) notes.push(`[${outcome.regionNote}]`);
  // A hit says positively what the miss note says negatively: without it, scoped text is
  // indistinguishable from a whole page that happened to look short, and the dropped nav/footer
  // are a fact nobody told the model.
  if (outcome.regionApplied && !outcome.regionNote) {
    notes.push(`[read scoped to "article" — the page was ${outcome.regionPageChars} chars, nav/footer excluded]`);
  }
  return `${header}\n\n${outcome.text}${extracted}${notes.length ? `\n\n${notes.join("\n")}` : ""}${footer}`;
}

export interface ErrorContext {
  /** The configured gateway url, but only once a config has actually been loaded and read. */
  gatewayUrl?: string;
}

/**
 * The chain's per-engine record, as the model should see it.
 *
 * Read defensively rather than trusted: `details` is a `Record<string, unknown>` that travels through
 * pi, and a `tried` that arrived malformed is not a reason to print `undefined=` next to a fault.
 */
function triedChain(details: Record<string, unknown> | undefined): string[] {
  const steps = details?.tried;
  if (!Array.isArray(steps)) return [];
  return steps
    .filter((step): step is TriedStep => isRecord(step) && typeof step.engine === "string" && typeof step.code === "string")
    .map((step) => `${step.engine}=${step.code}`);
}

/**
 * What the gateway said about itself after this failure, as one line.
 *
 * Read defensively like the chain above — `details` has been through pi, and a half-shaped record prints
 * nothing rather than `=undefined`. Three tails, because three different things happened and the model
 * has to be able to tell them apart: state was reported, nothing was, nothing answered.
 */
function gatewayHealthLine(details: Record<string, unknown> | undefined): string | undefined {
  const health = details?.[HEALTH_DETAIL];
  if (!isRecord(health)) return undefined;

  const lead = "Gateway state after the failure:";
  if (health.answered !== true) return `${lead} unknown — the gateway did not answer \`GET /health\`.`;

  // Object key order is declaration order, so the declaration above is also the order they are met in.
  const facts = Object.keys(HEALTH_FACTS)
    .filter((key) => typeof health[key] === "boolean" || typeof health[key] === "number")
    .map((key) => `${key}=${String(health[key])}`);
  if (facts.length === 0) return `${lead} the gateway answered \`GET /health\` without reporting any state.`;
  return `${lead} ${facts.join(", ")}.`;
}

/**
 * Failure text the model can act on: the code first, then whatever the reader can do with.
 *
 * `context` carries only what was verified. A config that failed to load resolves to the shipped
 * defaults, and quoting those is how a broken file used to send a user to debug a gateway at an
 * address they never set.
 */
export function formatError(error: unknown, context: ErrorContext): { text: string; details: Record<string, unknown> } {
  // Anything from the transport arrives already coded: `requestJson` wraps even a bare throw at that
  // boundary. So an error reaching here unclassified came from our own code, and calling it
  // `gateway_error` would send the reader to debug a service that reported nothing.
  const gatewayError = error instanceof GatewayError ? error : new GatewayError("internal_error", String(error));
  const lines = [`${gatewayError.code}: ${gatewayError.message}`];
  if (gatewayError.code === "internal_error") {
    // Worded as what this branch actually knows: nothing arrived with a gateway code. Whether a request
    // went out and came back clean is not something the type can establish from here.
    lines.push("No gateway code was reported, so this is the extension's own plumbing, not a gateway fault.");
  }
  if (gatewayError.code === "config_error") {
    lines.push("Nothing was sent to the gateway: fix the config file and try again.");
  }
  if (gatewayError.code === "gateway_unreachable") {
    lines.push(
      context.gatewayUrl
        ? `Gateway configured as ${context.gatewayUrl}. Check the service and try \`GET ${context.gatewayUrl}/\`.`
        : "No gateway url is known for this client.",
    );
  }
  // Read here rather than where the chain is printed: the advice below has to know whether the fallback
  // engine is a lever left or one that already moved.
  const chain = triedChain(gatewayError.details);
  if (gatewayError.code === "consent_wall") {
    // Recommending a fallback the next line reports as already run sends the reader to a lever that is
    // not there — the same mistake the chain line exists to stop.
    lines.push(
      chain.length > 1
        ? "Google interstitial rather than results; a narrower query usually clears this."
        : "Google interstitial rather than results; a narrower query or the fallback engine usually clears this.",
    );
  }
  if (gatewayError.code === "private_network") {
    lines.push(
      'Set "network": { "allowPrivateHosts": true } in camoufox.json (or CAMOUFOX_ALLOW_PRIVATE_HOSTS=1) if this host is meant to be reachable.',
    );
  }
  // `host_blocked` and `unsupported` also fire on the destination the browser reports, by which point a
  // tab was opened and a page was fetched — only the pre-flight refusal may claim nothing went out.
  const preFlight = gatewayError.details?.stage !== "destination";
  if (gatewayError.code === "host_blocked") {
    lines.push(
      `The host is in your camoufox blockedHosts list, so its content was not returned.${preFlight ? "" : " The browser was redirected there."}`,
    );
  }
  if (gatewayError.code === "unsupported" && preFlight) {
    lines.push("Nothing was fetched from the gateway.");
  }
  if (gatewayError.code === "destination_unreported") {
    lines.push(
      'This gateway will not say where a tab ended up, so every page would be returned unchecked. Upgrade it, or accept the risk with "network": { "allowPrivateHosts": true } and an empty blockedHosts.',
    );
  }
  if (gatewayError.code === "parse_error") {
    // The one code whose advice has to say whose fault it is likely to be. `empty_results` means the
    // engine answered and found nothing, which a narrower query can move; this means we could not read
    // the answer, which it cannot.
    lines.push("Nothing on the page had the shape of a link, so this is likelier our parser than your query — repeating it is unlikely to change the answer.");
  }
  if (gatewayError.code === "non_html_resource") {
    // The refusal will not move on retry and there is no gateway fault to hunt: the url names a file.
    // The honest claim is about this tool, not about browsers — plenty of the vocabulary (pdf, png,
    // mp4) renders or plays fine in a browser; it is the page-text return that cannot carry it.
    lines.push("This tool returns page text, and that url names a file whose contents it cannot give you — point the call at a page that discusses the file.");
  }
  // The gateway's own state, when this failure was diagnosed. Printed after the code's advice because
  // that advice is about the code and this is about the service behind it — and before the chain, which
  // reads as the closing record of what was attempted.
  const healthLine = gatewayHealthLine(gatewayError.details);
  if (healthLine) lines.push(healthLine);
  // A chain that walked past a non-terminal code re-throws the *first* error, because that is the one
  // that says something about the query. So the second engine's different failure was invisible: a
  // `consent_wall` from google was the last word the model got even after duckduckgo went blind with
  // `parse_error`. The success path gets its chain named by `formatResults`, which cannot run here — so
  // this line is the only place a chain that was actually walked is still stated.
  if (chain.length > 1) {
    lines.push(`Engines tried: ${chain.join(", ")}.`);
  }
  return {
    text: lines.join("\n"),
    // `code` last, because it is the thing the model acts on: details come from wherever the error
    // carries them, and one of them must not be able to relabel the fault after the fact.
    details: { ...(gatewayError.details ?? {}), code: gatewayError.code },
  };
}

export interface ResolvedExtensionConfig {
  config: CamoufoxConfig;
  /** True when the file/config was unreadable and defaults are in use. */
  usedDefaults: boolean;
  error?: string;
}

/**
 * Load config for the extension, separating "nothing to read" from "something is wrong".
 *
 * A missing file at the *default* path already resolves to defaults inside `loadConfig`, so any
 * throw here means a real problem — a bad `CAMOUFOX_CONFIG_PATH`, malformed json, or a typo'd key.
 * Returning defaults in that case would hide a misconfigured gateway *and* drop the environment
 * layer, because env overrides are applied by `loadConfig` and never get a chance to run twice.
 */
export function resolveConfig(env: NodeJS.ProcessEnv = process.env): ResolvedExtensionConfig {
  try {
    return { config: loadConfig({ env }), usedDefaults: false };
  } catch (error) {
    return {
      config: structuredClone(DEFAULT_CONFIG),
      usedDefaults: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
