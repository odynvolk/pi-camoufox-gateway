/**
 * Configuration for the camoufox gateway extension.
 *
 * Resolution order (last wins): built-in defaults, then the JSON config file, then environment
 * variables. The config file lives at `$CAMOUFOX_CONFIG_PATH` or, by default,
 * `<pi agent dir>/camoufox.json` so it follows the same convention as pi-web-search's
 * `web-search.json`.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The engines we have adapters for. One source for the union type, config validation, and the
 * model-facing hint in the tool schema, so a new engine cannot be half-registered.
 */
export const ENGINE_NAMES = ["google", "duckduckgo"] as const;

export type EngineName = (typeof ENGINE_NAMES)[number];

/**
 * The closed region vocabulary, in `ENGINE_NAMES`' posture: one source for the union type, the
 * model-facing schema, and the runtime guard that refuses anything else. v1 has exactly one token.
 */
export const REGION_NAMES = ["article"] as const;

export type RegionName = (typeof REGION_NAMES)[number];

/**
 * The closed non-html vocabulary, in `REGION_NAMES`' posture: one source for the union type and the
 * runtime classifier. Only formats a browser downloads rather than renders as readable text — a csv or
 * json served directly snapshots as text today, and refusing it would turn a working read into a refusal.
 * `ts` deliberately stays out: it is a TypeScript source file far more often than an mpeg-ts video.
 */
export const NON_HTML_SUFFIXES = [
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "epub",
  "rtf",
  "odt",
  "ods",
  "odp",
  "docm",
  "xlsm",
  "pptm",
  "zip",
  "gz",
  "tgz",
  "tar",
  "rar",
  "7z",
  "bz2",
  "xz",
  "zst",
  "lz",
  "lz4",
  "zipx",
  "img",
  "exe",
  "dmg",
  "msi",
  "iso",
  "bin",
  "jar",
  "apk",
  "deb",
  "rpm",
  "pkg",
  "cab",
  "class",
  "mp3",
  "wav",
  "ogg",
  "flac",
  "m4a",
  "aac",
  "wma",
  "opus",
  "oga",
  "mp4",
  "mov",
  "avi",
  "mkv",
  "webm",
  "mpg",
  "mpeg",
  "wmv",
  "m4v",
  "flv",
  "3gp",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "ico",
  "tif",
  "tiff",
  "heic",
  "heif",
  "jxl",
  "jfif",
  "avif",
  "woff",
  "woff2",
  "ttf",
  "ttc",
  "otf",
  "eot",
] as const;

export type NonHtmlSuffix = (typeof NON_HTML_SUFFIXES)[number];

export interface EngineConfig {
  name: EngineName;
  enabled: boolean;
}

export interface CamoufoxConfig {
  /** Base URL of the camofox-browser gateway. */
  gatewayUrl: string;
  /** Optional bearer token for gateways that enforce `BearerAuth`. */
  apiKey?: string;
  /** Ordered engine chain; the first enabled engine is tried first. */
  engines: EngineConfig[];
  cache: { serpMs: number; pageMs: number };
  read: {
    defaultMaxChars: number;
    /** Highest `maxChars` a single call may ask for. A ceiling, not a default: a bigger ask is capped to it, not honoured. */
    maxCharsCeiling: number;
    /** Extra time a read may spend re-snapshotting a thin page, `0` disables the hydration poll. */
    waitForSettleMs: number;
    /** Gap between settle polls. */
    settlePollMs: number;
    /** Below this many characters a page is treated as not-yet-rendered and polled again. */
    settleMinChars: number;
    /** Deadline handed to the gateway for an explicit `waitFor` selector. */
    waitForTimeoutMs: number;
    /** Per-request deadline for the `region` attempt's `/evaluate`. An enhancement's bound, not the read's. */
    evaluateTimeoutMs: number;
  };
  search: {
    maxResults: number;
    /** Per-result text budget in content mode when the caller names none. A default, not a promise: a bigger ask is capped at `read.maxCharsCeiling`, and this key may not exceed it. */
    defaultPerResultMaxChars: number;
  };
  /** Hosts `camoufox_read` must never navigate to. Empty means no host policy. */
  blockedHosts: string[];
  network: {
    /** Open tabs at loopback/RFC1918/link-local addresses. Off unless you front intranet docs. */
    allowPrivateHosts: boolean;
  };
  timeoutMs: number;
}

/**
 * How many results one engine page holds. Structural, not a preference: both engines open one results
 * page and there is no pagination to ask for, and the ceiling is the narrower of the two pages — Google's,
 * ten wide, measured as the 10 results of `tests/fixtures/serp-google.txt`. DuckDuckGo's recorded page is
 * wider (`serp-duckduckgo.txt`, 19), which is why adapters hand back the whole page rather than this
 * number: a page wider than the ceiling has to be disclosed, not silently cut here.
 *
 * Declared here rather than in `tools/search.ts`, which is where it is enforced, because the validator
 * has to refuse a `search.maxResults` above it and `config.ts` imports nothing but node builtins —
 * importing the tool would be a cycle. It is the only result width in the codebase: an adapter that
 * pinned one of its own was a second number nothing could check against the first, and the two could
 * disagree without either being wrong. Adapters hand back the whole page and this is what slices it; a
 * page wider than it says is disclosed rather than discarded.
 */
export const MAX_SEARCH_RESULTS = 10;

export const DEFAULT_CONFIG: CamoufoxConfig = {
  gatewayUrl: "http://localhost:9377",
  engines: [
    { name: "google", enabled: true },
    { name: "duckduckgo", enabled: true },
  ],
  cache: { serpMs: 30 * 60 * 1000, pageMs: 10 * 60 * 1000 },
  read: {
    defaultMaxChars: 12_000,
    maxCharsCeiling: 40_000,
    waitForSettleMs: 2_500,
    settlePollMs: 300,
    settleMinChars: 1_500,
    waitForTimeoutMs: 5_000,
    evaluateTimeoutMs: 5_000,
  },
  search: { maxResults: MAX_SEARCH_RESULTS, defaultPerResultMaxChars: 2_000 },
  blockedHosts: [],
  network: { allowPrivateHosts: false },
  timeoutMs: 30_000,
};

/**
 * Whether a value is one of the engines we ship an adapter for.
 *
 * Exported because "is this a real engine name?" is asked at config load *and* at call time, and the
 * answer has to be one thing: a tool refusing a name the loader would have accepted, or accepting one it
 * would have rejected, is a rule that means two different things depending on which door came in.
 */
export function isEngineName(value: unknown): value is EngineName {
  return typeof value === "string" && (ENGINE_NAMES as readonly string[]).includes(value);
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface LoadConfigOptions {
  /** Where to look for the config file. Missing file at this path means "use defaults". */
  configPath?: string;
  /** Environment override, defaults to `process.env`. Pass `{}` in tests. */
  env?: NodeJS.ProcessEnv;
  /** Home directory, overridable for tests. */
  homeDir?: string;
}

function defaultConfigPath(env: NodeJS.ProcessEnv, homeDir: string): string {
  const agentDir = env.PI_CODING_AGENT_DIR || join(homeDir, ".pi", "agent");
  return join(agentDir, "camoufox.json");
}

function fail(message: string): never {
  throw new ConfigError(message);
}

function assertString(value: unknown, key: string, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    fail(`${path}: "${key}" must be a non-empty string (got ${JSON.stringify(value)})`);
  }
  return value;
}

function assertFiniteNumber(value: unknown, key: string, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    fail(`${path}: "${key}" must be a positive number (got ${JSON.stringify(value)})`);
  }
  return value;
}

/** Same contract as `assertFiniteNumber`, but `0` is a legitimate value (it means "off"). */
function assertNonNegativeNumber(value: unknown, key: string, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${path}: "${key}" must be a number >= 0 (got ${JSON.stringify(value)})`);
  }
  return value;
}

function assertBoolean(value: unknown, key: string, path: string): boolean {
  if (typeof value !== "boolean") {
    fail(`${path}: "${key}" must be true or false (got ${JSON.stringify(value)})`);
  }
  return value;
}

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);
const FALSY_ENV = new Set(["0", "false", "no", "off"]);

function parseEnvBoolean(value: string, key: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (TRUTHY_ENV.has(normalized)) return true;
  if (FALSY_ENV.has(normalized)) return false;
  // Spelled from the sets, so the message cannot fall behind what the parser accepts.
  const accepted = [...TRUTHY_ENV, ...FALSY_ENV].map((entry) => `"${entry}"`).join(" | ");
  fail(`${key}: expected a boolean (${accepted}), got "${value}"`);
}

function parseGatewayUrl(raw: unknown, path: string): string {
  const url = assertString(raw, "gatewayUrl", path);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail(`${path}: "gatewayUrl" must be an absolute URL with an http:// or https:// scheme (got "${url}")`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(`${path}: "gatewayUrl" must use http:// or https:// (got "${parsed.protocol.replace(":", "")}")`);
  }
  return url.replace(/\/+$/, "");
}

/**
 * Keys that are valid but absent from `DEFAULT_CONFIG` because "unset" is their only default. The
 * validator derives known keys from that object, so these have to be declared next to the type —
 * `mergeOntoDefaults` already has a branch for `apiKey`, and without this a config file that sets it
 * would be rejected before that branch can run.
 */
const OPTIONAL_KEYS: (keyof CamoufoxConfig)[] = ["apiKey"];

/**
 * A plain object — not an array, not null — which is what every validator in this repo has to
 * establish before it can look at keys.
 *
 * Exported for the other place that validates unknown input against a recorded contract:
 * `tools/read.ts` checks a schema against `tests/fixtures/openapi.json`. One predicate in one place,
 * rather than a second copy that can drift. It lives here rather than in a module of its own because
 * `config.ts` imports nothing but node builtins, so tools may depend on it and never the reverse.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Valid keys per section, derived from the defaults so a new setting validates itself. */
const SECTION_FIELDS = new Map<string, Set<string>>(
  Object.entries(DEFAULT_CONFIG).map(([key, value]) => [key, isRecord(value) ? new Set(Object.keys(value)) : new Set<string>()]),
);

const KNOWN_TOP_LEVEL = new Set<string>([...SECTION_FIELDS.keys(), ...OPTIONAL_KEYS]);

/**
 * Unknown keys are a hard error: a typo'd setting would otherwise look like it took effect. That
 * applies inside `cache`/`read`/`search` exactly as it does at the top level, so a misspelled
 * `cache.serpM` has to fail for the same reason `timeoutM` does.
 */
function rejectUnknownKeys(raw: Record<string, unknown>, path: string): void {
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_TOP_LEVEL.has(key)) {
      fail(`${path}: unknown config key "${key}" (known: ${[...KNOWN_TOP_LEVEL].sort().join(", ")})`);
    }
    const fields = SECTION_FIELDS.get(key);
    if (!fields || fields.size === 0) continue;
    // A section that is not an object is the section parser's problem to explain, not ours.
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    for (const inner of Object.keys(value as Record<string, unknown>)) {
      if (!fields.has(inner)) {
        fail(`${path}: unknown config key "${key}.${inner}" (known: ${[...fields].sort().join(", ")})`);
      }
    }
  }
}

function parseEngines(raw: unknown, path: string): EngineConfig[] {
  if (raw === undefined) return structuredClone(DEFAULT_CONFIG.engines);
  if (!Array.isArray(raw)) fail(`${path}: "engines" must be an array of { name, enabled? }`);
  const engines: EngineConfig[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (!isEngineName(entry)) fail(`${path}: unknown engine "${entry}" (known: ${ENGINE_NAMES.join(", ")})`);
      engines.push({ name: entry, enabled: true });
      continue;
    }
    if (entry === null || typeof entry !== "object") {
      fail(`${path}: engine entries must be strings or { name, enabled? }`);
    }
    const record = entry as Record<string, unknown>;
    const name = assertString(record.name, "name", `${path}.engines[]`);
    if (!isEngineName(name)) fail(`${path}: unknown engine "${name}" (known: ${ENGINE_NAMES.join(", ")})`);
    const enabled = record.enabled === undefined ? true : Boolean(record.enabled);
    engines.push({ name, enabled });
  }
  if (engines.filter((engine) => engine.enabled).length === 0) {
    fail(`${path}: "engines" must keep at least one engine enabled`);
  }
  return engines;
}

function parseBlockedHosts(raw: unknown, path: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((host) => typeof host !== "string" || host.length === 0)) {
    fail(`${path}: "blockedHosts" must be an array of host strings`);
  }
  return (raw as string[]).map((host) => host.toLowerCase());
}

function readConfigFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    fail(`${path}: config file not found (${(error as Error).message})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(`${path}: invalid JSON (${(error as Error).message})`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(`${path}: config must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Merge a partial file config over defaults, keeping defaults for anything absent. */
function mergeOntoDefaults(file: Record<string, unknown>, path: string): CamoufoxConfig {
  rejectUnknownKeys(file, path);
  const merged = structuredClone(DEFAULT_CONFIG);

  if (file.gatewayUrl !== undefined) merged.gatewayUrl = parseGatewayUrl(file.gatewayUrl, path);
  if (file.apiKey !== undefined) merged.apiKey = assertString(file.apiKey, "apiKey", path);
  if (file.timeoutMs !== undefined) merged.timeoutMs = assertFiniteNumber(file.timeoutMs, "timeoutMs", path);
  merged.engines = parseEngines(file.engines, path);

  if (file.cache !== undefined) {
    if (file.cache === null || typeof file.cache !== "object") fail(`${path}: "cache" must be an object`);
    const cache = file.cache as Record<string, unknown>;
    if (cache.serpMs !== undefined) merged.cache.serpMs = assertFiniteNumber(cache.serpMs, "cache.serpMs", path);
    if (cache.pageMs !== undefined) merged.cache.pageMs = assertFiniteNumber(cache.pageMs, "cache.pageMs", path);
  }

  if (file.read !== undefined) {
    if (file.read === null || typeof file.read !== "object") fail(`${path}: "read" must be an object`);
    const read = file.read as Record<string, unknown>;
    if (read.defaultMaxChars !== undefined) {
      merged.read.defaultMaxChars = assertFiniteNumber(read.defaultMaxChars, "read.defaultMaxChars", path);
    }
    if (read.maxCharsCeiling !== undefined) {
      merged.read.maxCharsCeiling = assertFiniteNumber(read.maxCharsCeiling, "read.maxCharsCeiling", path);
    }
    if (read.waitForSettleMs !== undefined) {
      merged.read.waitForSettleMs = assertNonNegativeNumber(read.waitForSettleMs, "read.waitForSettleMs", path);
    }
    if (read.settlePollMs !== undefined) {
      merged.read.settlePollMs = assertFiniteNumber(read.settlePollMs, "read.settlePollMs", path);
    }
    if (read.settleMinChars !== undefined) {
      merged.read.settleMinChars = assertFiniteNumber(read.settleMinChars, "read.settleMinChars", path);
    }
    if (read.waitForTimeoutMs !== undefined) {
      merged.read.waitForTimeoutMs = assertFiniteNumber(read.waitForTimeoutMs, "read.waitForTimeoutMs", path);
    }
    if (read.evaluateTimeoutMs !== undefined) {
      merged.read.evaluateTimeoutMs = assertFiniteNumber(read.evaluateTimeoutMs, "read.evaluateTimeoutMs", path);
    }
  }

  if (file.network !== undefined) {
    if (file.network === null || typeof file.network !== "object") fail(`${path}: "network" must be an object`);
    const network = file.network as Record<string, unknown>;
    if (network.allowPrivateHosts !== undefined) {
      merged.network.allowPrivateHosts = assertBoolean(network.allowPrivateHosts, "network.allowPrivateHosts", path);
    }
  }

  if (file.search !== undefined) {
    if (file.search === null || typeof file.search !== "object") fail(`${path}: "search" must be an object`);
    const search = file.search as Record<string, unknown>;
    if (search.maxResults !== undefined) {
      const maxResults = assertFiniteNumber(search.maxResults, "search.maxResults", path);
      // Range-checked, not just finite. The ceiling is structural — one page, no pagination — so a
      // value above it is not a setting the tool could ever honour, and leaving it in place meant the
      // config said 25 while every call came back clamped to 10.
      if (!Number.isInteger(maxResults) || maxResults > MAX_SEARCH_RESULTS) {
        fail(
          `${path}: "search.maxResults" (${maxResults}) must be a whole number between 1 and ${MAX_SEARCH_RESULTS}: ` +
            `one engine page is ${MAX_SEARCH_RESULTS} results wide and the gateway has no pagination`,
        );
      }
      merged.search.maxResults = maxResults;
    }
    // The `read.defaultMaxChars` posture, validator included: finite and positive here, whole at the
    // tool — `read`'s `assertMaxCharsUsable` measures the effective budget for the same reason.
    if (search.defaultPerResultMaxChars !== undefined) {
      merged.search.defaultPerResultMaxChars = assertFiniteNumber(
        search.defaultPerResultMaxChars,
        "search.defaultPerResultMaxChars",
        path,
      );
    }
  }

  if (file.blockedHosts !== undefined) merged.blockedHosts = parseBlockedHosts(file.blockedHosts, path);

  assertCoherent(merged, path);
  return merged;
}

/**
 * Settings that are individually valid but cannot both be true.
 *
 * Each field above is checked against its own type; these are the relations between them that make the
 * behaviour in `tools/read.ts` actually work, and every one of them fails silently at runtime:
 *
 * - the settle loop tests its deadline *before* sleeping, so a poll interval at or above the budget
 *   means exactly one poll that blocks for the whole interval — and `read.waitForSettleMs` stops
 *   meaning "extra time a read may spend";
 * - the gateway client aborts every request at `timeoutMs`, so a selector deadline at or above it is
 *   never reached: the client kills `POST /tabs/{id}/wait` first (and the region attempt's
 *   `read.evaluateTimeoutMs` obeys the same rule against `POST /tabs/{id}/evaluate`);
 * - `read.maxCharsCeiling` bounds what one call may ask for, so a `read.defaultMaxChars` above it is a
 *   default that would be capped on every call that omits `maxChars` — including the calls that never
 *   mention a ceiling;
 * - the same silent cap reaches the content budget: `search.defaultPerResultMaxChars` above
 *   `read.maxCharsCeiling` is a default every content visit would be capped at, disclosed only as a
 *   cap line — the sibling refusal below is why the tool may cap without refusing.
 */
function assertCoherent(config: CamoufoxConfig, path: string): void {
  if (config.read.waitForSettleMs > 0 && config.read.settlePollMs >= config.read.waitForSettleMs) {
    fail(
      `${path}: "read.settlePollMs" (${config.read.settlePollMs}) must be smaller than "read.waitForSettleMs` +
        `" (${config.read.waitForSettleMs}) or the page is never polled more than once`,
    );
  }
  if (config.read.defaultMaxChars > config.read.maxCharsCeiling) {
    // Both keys are named because a single-key edit trips this — set the ceiling below the shipped
    // default and the complaint is about a key nobody wrote. So the remedy has to be in the message,
    // naming both, or the only way out is reading this function.
    fail(
      `${path}: "read.defaultMaxChars" (${config.read.defaultMaxChars}) cannot exceed "read.maxCharsCeiling` +
        `" (${config.read.maxCharsCeiling}): the default would be capped on every read that omits maxChars. ` +
        `Lower "read.defaultMaxChars" or raise "read.maxCharsCeiling".`,
    );
  }
  if (config.read.waitForTimeoutMs >= config.timeoutMs) {
    fail(
      `${path}: "read.waitForTimeoutMs" (${config.read.waitForTimeoutMs}) must be smaller than "timeoutMs` +
        `" (${config.timeoutMs}): the gateway client aborts a request at timeoutMs`,
    );
  }
  if (config.search.defaultPerResultMaxChars > config.read.maxCharsCeiling) {
    // The `read.defaultMaxChars` sibling above, in the content budget's clothing: search pre-caps its
    // visits at the ceiling, so a default above it is a number no visit could ever spend. Both keys
    // are named because one key alone trips this — raise the default, or lower the ceiling, and the
    // complaint is about a key nobody wrote. So the remedy has to be in the message.
    fail(
      `${path}: "search.defaultPerResultMaxChars" (${config.search.defaultPerResultMaxChars}) cannot exceed "read.maxCharsCeiling` +
        `" (${config.read.maxCharsCeiling}): the budget would be capped on every content visit that omits perResultMaxChars. ` +
        `Lower "search.defaultPerResultMaxChars" or raise "read.maxCharsCeiling".`,
    );
  }
  if (config.read.evaluateTimeoutMs >= config.timeoutMs) {
    // The same client-wide abort as the selector deadline: a region attempt asking to wait longer than
    // the client can wait is a deadline that could never fire.
    fail(
      `${path}: "read.evaluateTimeoutMs" (${config.read.evaluateTimeoutMs}) must be smaller than "timeoutMs` +
        `" (${config.timeoutMs}): the gateway client aborts a request at timeoutMs`,
    );
  }
}

export function loadConfig(options: LoadConfigOptions = {}): CamoufoxConfig {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();

  let config: CamoufoxConfig;
  const explicitPath = env.CAMOUFOX_CONFIG_PATH;
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      fail(`CAMOUFOX_CONFIG_PATH points at "${explicitPath}" which was not found`);
    }
    config = mergeOntoDefaults(readConfigFile(explicitPath), explicitPath);
  } else {
    const path = options.configPath ?? defaultConfigPath(env, home);
    config = existsSync(path) ? mergeOntoDefaults(readConfigFile(path), path) : structuredClone(DEFAULT_CONFIG);
  }

  if (env.CAMOUFOX_GATEWAY_URL) config.gatewayUrl = parseGatewayUrl(env.CAMOUFOX_GATEWAY_URL, "$CAMOUFOX_GATEWAY_URL");
  if (env.CAMOUFOX_API_KEY) config.apiKey = assertString(env.CAMOUFOX_API_KEY, "apiKey", "$CAMOUFOX_API_KEY");
  if (env.CAMOUFOX_ALLOW_PRIVATE_HOSTS)
    config.network.allowPrivateHosts = parseEnvBoolean(env.CAMOUFOX_ALLOW_PRIVATE_HOSTS, "$CAMOUFOX_ALLOW_PRIVATE_HOSTS");

  return config;
}
