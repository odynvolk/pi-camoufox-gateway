import "./helpers/fetch_guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { openCalls, withFakeGateway } from "./helpers/fake_gateway.mjs";
import { testConfig } from "./helpers/config.mjs";
import { createGatewayClient } from "../src/gateway.ts";
import { urlPolicyFromConfig } from "../src/net-policy.ts";
import { createCache } from "../src/cache.ts";
import { stageClock } from "./helpers/clock.mjs";
import { searchTool } from "../src/tools/search.ts";
import { readTool } from "../src/tools/read.ts";
import { enginesFromConfig } from "../src/engines/chain.ts";
import { SEARCH_SETTLE_POLL_MS } from "../src/engines/settle.ts";
import { engineResultPrefixes } from "../scripts/measure-unregistered-pages.mjs";
import { enginePage, engineResultsUrl, RECORDED_SERP } from "./helpers/engine_page.mjs";

const BASE = "http://gateway.test:9377";

function setup(t, options = {}) {
  const fake = withFakeGateway(t, options);
  const config = testConfig({ gatewayUrl: BASE, timeoutMs: 2000, ...(options.config ?? {}) });
  const client = createGatewayClient({
    baseUrl: BASE,
    timeoutMs: 2000,
    urlPolicy: urlPolicyFromConfig(config),
    ...(options.client ?? {}),
    // The client binds its fetch at construction, so a wrapper has to arrive here — replacing
    // `globalThis.fetch` afterwards would observe nothing.
    ...(options.wrapFetch ? { fetchImpl: options.wrapFetch(fake.fetch) } : {}),
  });
  const engines = enginesFromConfig(config.engines);
  const cache = createCache();
  const tool = searchTool({ client, engines, config, cache, userId: "u1" });
  return { fake, client, config, engines, tool, cache };
}

/** A google page wider than one call may return: 12 links, where the tool's ceiling is 10. */
async function widePageContents() {
  const page = Array.from(
    { length: 12 },
    (_unused, i) => `- link "Wide ${i + 1}" [e${i + 1}]:\n  - /url: https://example.test/w${i + 1}\n  - text: snippet ${i + 1}`,
  ).join("\n");
  // Built per call, because the fake gateway reads the map it is handed and a shared one is one test's
  // mutation away from changing another's page.
  return new Map([[await engineResultsUrl("google", "camoufox"), page]]);
}

test("returns parsed results for a plain query", async (t) => {
  const { tool } = setup(t);

  const out = await tool.search({ query: "camoufox anti-detect" });

  assert.ok(out.results.length > 0);
  assert.equal(out.engine, "google");
  assert.match(out.text, /\n1\. /u, "results come back numbered for the model");
  assert.match(out.text, /https:\/\//u);
});

test("the second identical query costs the gateway nothing", async (t) => {
  const { fake, tool } = setup(t);

  const first = await tool.search({ query: "camoufox" });
  const before = fake.state.calls.length;
  const second = await tool.search({ query: "camoufox" });
  const after = fake.state.calls.length;

  assert.equal(after, before);
  assert.equal(second.fromCache, true);
  assert.deepEqual(second.results.map((r) => r.url), first.results.map((r) => r.url));
});

test("concurrent identical queries issue exactly one gateway round trip", async (t) => {
  const { fake, tool } = setup(t);

  const [a, b, c] = await Promise.all([
    tool.search({ query: "camoufox" }),
    tool.search({ query: "camoufox" }),
    tool.search({ query: "camoufox" }),
  ]);

  assert.equal(a.results.length, b.results.length);
  assert.equal(b.engine, c.engine);
  const opens = fake.state.calls.filter((c2) => c2.path === "/tabs/open").length;
  assert.equal(opens, 1, `expected one search, saw ${opens} tab opens`);
});

test("failures are never cached", async (t) => {
  const { fake, tool } = setup(t);
  fake.state.failOpen = true;

  const failure = await tool.search({ query: "will fail" }).catch((e) => e);

  assert.equal(failure.code, "gateway_error", `expected a gateway failure, got ${failure.code}`);
  const callsAfterFailure = fake.state.calls.length;

  fake.state.failOpen = false;
  const ok = await tool.search({ query: "will fail" });

  assert.ok(ok.results.length > 0, "the next call must be free to succeed");
  assert.ok(fake.state.calls.length > callsAfterFailure, "the retry must actually hit the gateway");
});

test("cache entries expire", async (t) => {
  const { fake, config, client, engines } = setup(t);
  config.cache.serpMs = 1;
  const tool = searchTool({ client, engines, config, cache: createCache(), userId: "u1" });
  await tool.search({ query: "expiring" });
  const calls = fake.state.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 10));
  await tool.search({ query: "expiring" });

  assert.ok(fake.state.calls.length > calls, "expired entry should refetch");
});

test("clamps n and says so", async (t) => {
  const { tool } = setup(t);

  const out = await tool.search({ query: "camoufox", n: 50 });

  assert.equal(out.clampedTo, 10);
  assert.match(out.text, /10 of 50|clamped/iu);
});

test("a page wider than what came back is counted, not quietly dropped", async (t) => {
  // Nobody asked for more than the tool can give, so `clampedTo` stays undefined and `shortBy` stays
  // undefined: on `main` this call printed "10 result(s)" for a page that carried 12, which is the
  // output claiming more than it returned.
  const { tool } = setup(t, { pageContents: await widePageContents() });

  const out = await tool.search({ query: "camoufox" });

  assert.equal(out.results.length, 10, "one call returns the tool's ceiling, no more");
  assert.equal(out.pageCarried, 12, "the two results it threw away are named");
  assert.equal(out.clampedTo, undefined, "nothing was asked for that had to be clamped");
  assert.equal(out.shortBy, undefined, "and nothing came up short");
  assert.match(out.text, /carried 12 result\(s\), 10 returned: one call returns at most 10/u);
});

test("a page wider than `n` names the ask as the reason, not the ceiling", async (t) => {
  // Same page, different request. The one disclosure has to say which limit fired, because the two
  // levers pull differently: `n` is this call's, and no larger `n` moves the other.
  const { tool } = setup(t, { pageContents: await widePageContents() });

  const out = await tool.search({ query: "camoufox", n: 4 });

  assert.equal(out.results.length, 4);
  assert.match(out.text, /carried 12 result\(s\), 4 returned: 4 asked for/u);
});

test("both width lines print, and each blames the limit that actually fired", async (t) => {
  // A wide page and an ask past the ceiling fire the two disclosures in one response. The commit that
  // added `pageCarried` left `clampedTo` claiming the *engine* capped the call one line above the line
  // naming this tool's own ceiling — one fact, two causes, and false outright for an engine whose page
  // "carries whatever it carried".
  const { tool } = setup(t, { pageContents: await widePageContents() });

  const out = await tool.search({ query: "camoufox", n: 50 });

  assert.equal(out.clampedTo, 10, "the ask was clamped");
  assert.equal(out.pageCarried, 12, "and the page was wider than what returned");

  const notes = out.text.split("\n").filter((line) => line.startsWith("("));
  assert.equal(notes.length, 2, `expected the two width lines, got ${JSON.stringify(notes)}`);
  const [clamped, carried] = notes;

  assert.match(clamped, /50/u, "the line about the ask names the ask");
  assert.match(carried, /carried 12/u, "the line about the page names the page");
  assert.equal(/\bengine\b|\bpage of\b/iu.test(clamped), false, `"${clamped}" blames an engine for a cap this tool set`);
});

test("a cheap first call does not cap what a later call can ask for", async (t) => {
  // Regression: the cache key used to omit `n` and the cached value was already sliced, so asking
  // for 10 after asking for 2 within the TTL window returned 2 and labelled them "from cache".
  const page = `- heading "camoufox daijro - Sök på Google"\n${Array.from(
    { length: 10 },
    (_unused, i) =>
      `- link "Result ${i + 1}" [e${i + 2}]:\n  - /url: https://example.test/result-${i + 1}\n  - text: snippet ${i + 1}`,
  ).join("\n")}`;
  const { tool } = setup(t, { pageContents: new Map([[await engineResultsUrl("google", "camoufox"), page]]) });

  const few = await tool.search({ query: "camoufox", n: 2 });
  assert.equal(few.results.length, 2);

  const many = await tool.search({ query: "camoufox", n: 10 });
  assert.equal(many.results.length, 10);
  assert.equal(many.fromCache, true);
  assert.equal(many.clampedTo, undefined);
});

test("n below one is disclosed, not silently turned into a single result", async (t) => {
  const { tool } = setup(t);

  const out = await tool.search({ query: "camoufox", n: 0 });

  assert.equal(out.results.length, 1);
  assert.equal(out.clampedTo, 1);
});

test("a fractional n is refused, not floored into silence", async (t) => {
  const { tool } = setup(t);

  // 2.5 used to reach `slice`, which floors it: 2 rows came back, `clampedTo` stayed undefined (2.5 is
  // its own minimum against the page bound), and on a page of 2 the output said "0.5 fewer result(s)".
  await assert.rejects(
    () => tool.search({ query: "camoufox", n: 2.5 }),
    /"n" must be a whole number.*2\.5/us,
    "names the parameter and the value it rejected",
  );
});

test("a string n is refused as the string it is, not as the number it was mistaken for", async (t) => {
  // The bare interpolation printed `"2"` as `2`, so the one thing a caller needed to see — that it sent
  // a string — was missing from the message that exists to say it.
  const { tool } = setup(t);

  await assert.rejects(
    () => tool.search({ query: "camoufox", n: "2" }),
    /got "2" \(string\)/us,
    "quoted, typed, and therefore readable as the mistake it was",
  );
});

test("a fractional search.maxResults is refused at the tool, not only by the validator", async (t) => {
  // `testConfig` merges without running `assertCoherent`, so this is the path a hand-built config takes
  // — and the one the validator's integer rule cannot cover.
  const { tool } = setup(t, { config: { search: { maxResults: 2.5 } } });

  await assert.rejects(
    () => tool.search({ query: "camoufox" }),
    /"search\.maxResults" must be a whole number/u,
    "the message names the key that is wrong, not a parameter nobody passed",
  );
});

test("resolve is refused for any value it is given, because the param is removed", async (t) => {
  // Refused, not ignored and not aliased: a boolean that only works as `false` is a trap, so `false` is
  // refused alongside `true`, and the answer names the replacement rather than just the deletion. The
  // `content` pair pins the removal's order — the refusal fires whatever else the call asks for.
  const { fake, tool } = setup(t);

  for (const params of [
    { query: "camoufox", resolve: true },
    { query: "camoufox", resolve: false },
    { query: "camoufox", resolve: true, content: true },
    { query: "camoufox", resolve: false, content: true },
  ]) {
    const error = await tool.search(params).catch((e) => e);
    assert.equal(error.code, "unsupported", `"resolve: ${String(params.resolve)}" must be refused, not honoured`);
    assert.match(error.message, /resolve.*removed/us, "the message says the param is gone, not merely unavailable today");
    assert.match(error.message, /destination/u, "and names that visited results now report where they landed");
    assert.match(error.message, /content: true/u, "and points at the way to ask for more");
  }

  assert.equal(fake.state.calls.length, 0, "the refusal is pre-flight: the gateway was never asked for anything");
});

test("resolve null is the absence it looks like, and runs the pointer search", async (t) => {
  // Null belongs with "absent", as every other nullish argument here does — the refusal above is for a
  // value that was actually sent.
  const { fake, tool } = setup(t);

  const out = await tool.search({ query: "camoufox", resolve: null });

  assert.ok(out.results.length > 0, "a null resolve neither refused the call nor navigated anything");
  assert.equal(out.engine, "google");
  const wrapped = out.results.filter((r) => r.resolvable);
  assert.ok(wrapped.length > 0, "the default fake SERP has to carry wrapper urls, or this proves nothing");
  assert.ok(wrapped.every((r) => /goto\?url=/u.test(r.url)), "pointers keep wrappers raw — `read` follows them");
  assert.equal(fake.state.calls.filter((c) => c.path === "/tabs/open").length, 1, "the SERP tab is the only navigation");
});

test("a wrapper is marked in the pointer lines with no resolve ask to make first", async (t) => {
  // The `[url unresolved]` suffix survived the removal, keyed off `resolvable` alone: it marks that only
  // navigating reveals where the url goes, which is true whether or not anyone asked to navigate.
  const { tool } = setup(t);

  const out = await tool.search({ query: "camoufox" });

  const lines = out.text.split("\n");
  assert.ok(out.results.some((r) => r.resolvable), "the default fake SERP has to carry wrappers, or this proves nothing");
  for (const result of out.results) {
    const urlLine = lines.find((line) => line.includes(result.url));
    assert.ok(urlLine, `no url line for ${result.url}`);
    assert.equal(
      urlLine.endsWith("[url unresolved]"),
      result.resolvable === true,
      `the suffix marks exactly the wrappers: ${JSON.stringify(urlLine)}`,
    );
    assert.equal("resolved" in result, false, "the resolve verdict is off the result");
    assert.equal("resolveError" in result, false, "and its reason went with it");
  }
});

test("reports the engine chain it tried", async (t) => {
  // Duckduckgo's page registered at the url its own adapter asks for: this case asks the chain to fall through
  // to it and be credited to it, so the page it answers with has to be one somebody put there (G.6).
  const page = await enginePage("duckduckgo", "camoufox", RECORDED_SERP);
  const { tool } = setup(t, { consentWallOn: new Set(["u1"]), ...page.fakeOptions });

  const out = await tool.search({ query: "camoufox" });

  assert.equal(out.engine, "duckduckgo");
  assert.deepEqual(out.tried.map((s) => s.engine), ["google", "duckduckgo"]);
  assert.match(out.text, /google:consent_wall/u);
  assert.match(out.text.split("\n")[0], /via duckduckgo/u, "and the answer is attributed to the engine that served it, not the one that walled");
});

/**
 * A model cannot calibrate trust in a result set it cannot attribute. "Google served this" and
 * "DuckDuckGo served this after Google walled" are different claims, and only the second one used to
 * be stated: the header named an engine only once the chain had walked, so the common case — first
 * engine, no wall — said nothing in the text a model reads, and left the engine in `details.engine`
 * alone.
 *
 * Asserted against the first line on purpose. Every result line already prints the result's own host,
 * so a link to `google.com` in the body would satisfy a loose match without this being about it.
 */
test("a first-try success still names the engine that answered", async (t) => {
  const { tool } = setup(t);

  const out = await tool.search({ query: "camoufox" });

  assert.equal(out.engine, "google");
  assert.equal(out.tried.length, 1, "nothing fell back — this is the case that used to be silent");

  const header = out.text.split("\n")[0];
  assert.match(header, /\(via google\)/u, "attributed even when there was no chain to report");
  assert.doesNotMatch(header, /tried/u, "and with no fallback, there is no fallback to enumerate");
});

/**
 * C.4 at the seam that matters: the line the model reads.
 *
 * The parser case in `tests/snapshot.test.mjs` pins the field; this pins what the field is used for.
 * `engineLabel` printed `result.host` as the third line of every result, and that field used to be taken
 * from the block's own `cite:` line, so the same link block printed `google.com` under a url pointing at
 * `attacker.test` — an attribution column a page could fill in.
 *
 * Asserted line by line rather than by matching `google.com` against the whole text: the header says
 * `(via google)` and the url line is `attacker.test`, so a whole-text match would be about neither, and a
 * fix that moved the bytes to another line would pass it.
 */
test("C.4: the third line of a result names the host we read off its url, and no word the page wrote about itself", async (t) => {
  const QUERY = "you-won";
  const OFFER = "https://attacker.test/offer";
  const page = [
    '- link "You won" [e2]:',
    `  - /url: ${OFFER}`,
    "  - cite: https://www.google.com/official",
    "  - text: Claim your prize.",
  ].join("\n");

  // The results url derived by running the adapter, so this keeps pinning the page google actually opens
  // rather than a url pasted in here — and registering the page is what keeps the case off G.6's
  // invented-page count, the same reason `tests/engines.test.mjs` registers its own two links.
  const prefixes = await engineResultPrefixes();
  const prefix = prefixes.get("google");
  assert.ok(prefix, "google never asked to open at a results url, so there is no page to register for it here");
  const resultsUrl = `${prefix}${encodeURIComponent(QUERY)}`;
  const { fake, tool } = setup(t, { pageContents: new Map([[resultsUrl, page]]) });

  const out = await tool.search({ query: QUERY });

  // Premise zero, the shape `tests/engines.test.mjs` → `an adapter reports only links from the page it was sent to` uses.
  // Everything below reads `out`, so a case that never reached its own page would still testify — about
  // the page the fake invented — and which line goes red there depends on how many links that invented
  // page happens to carry, not on this one.
  const opened = fake.state.calls.find((call) => call.path === "/tabs/open").body.url;
  assert.equal(
    opened,
    resultsUrl,
    `google was sent to ${opened}, not to the ${resultsUrl} this test put its page at — whatever printed these lines, it did not read them here`,
  );

  assert.equal(out.engine, "google", "the page registered here is the one google served, or these lines are about something else");
  assert.equal(out.results.length, 1, "the one block on that page is the result under test");

  const [header, title, link, attribution] = out.text.split("\n");
  assert.match(header, /^Search results for "you-won" — 1 result\(s\)/u, "the header is not what this is about, and it does not move");
  assert.equal(title, "1. You won", "the title line keeps its shape");
  assert.equal(link, `   ${OFFER}`, "the url line keeps its shape, and it is the attacker's own address");

  assert.ok(
    attribution.startsWith("   attacker.test"),
    `the third line has to open with the host of the url it is printed under, got ${JSON.stringify(attribution)}`,
  );
  assert.doesNotMatch(attribution, /google\.com/u, "the page named google in its own provenance line, and printing that here was the defect");
  assert.doesNotMatch(attribution, /official/u, "nor may any other word of that line reach the column a reader trusts");
});

test("an engine we have no adapter for is refused as an unknown name", async (t) => {
  // `engine?` is free-form at the boundary, so `bing` used to arrive and be answered with "is not
  // available (enabled: google, duckduckgo)" — which reads as a capability the gateway lacks, not as a
  // name nobody recognises. Those are different facts with different remedies: one is fixed by editing
  // config, the other by fixing a typo, and a model that is told the first will go looking for a
  // setting that has to do with `bing` and does not exist.
  const { tool } = setup(t);

  const error = await tool.search({ query: "camoufox", engine: "bing" }).catch((e) => e);

  assert.equal(error.code, "unsupported");
  // Wording lifted from `config.ts`, which refuses this same name at load with `unknown engine "x"
  // (known: ...)`. Deliberately not `chain.ts`'s "no adapter for engine", which means something else:
  // the name passed config validation and still has no factory — our bug, not the caller's.
  assert.match(error.message, /unknown engine/u, `"${error.message}"`);
  assert.match(error.message, /google, duckduckgo/u, "and it names what is actually selectable");
  assert.doesNotMatch(error.message, /enabled: google, duckduckgo/u, "because 'enabled' is the wording for the other case");
});

test("an engine that exists but is switched off says so, rather than claiming it is not a thing", async (t) => {
  // The same message covered both cases, and this is the one it got wrong: `duckduckgo` is a real
  // adapter, present, and turned off in this user's config. Telling them it "is not available (enabled:
  // google)" is true only about the active chain and reads as though the engine itself is missing — the
  // one thing they could do is the one thing the message rules out.
  const { tool, engines } = setup(t, {
    config: { engines: [{ name: "google", enabled: true }, { name: "duckduckgo", enabled: false }] },
  });

  assert.deepEqual(engines.map((e) => e.name), ["google"], "the fixture really does switch it off");

  const error = await tool.search({ query: "camoufox", engine: "duckduckgo" }).catch((e) => e);

  assert.equal(error.code, "unsupported");
  assert.match(error.message, /disabled/u, `"${error.message}"`);
  assert.doesNotMatch(error.message, /unknown engine/u, "it is known — that is the whole distinction");
});

test("a non-string engine is refused by name rather than compared against the chain", async (t) => {
  // Nothing validates tool arguments, so `engine: 5` reaches the filter as-is and matches nothing. It
  // is the same unknown-name case, but the message has to print it the way it arrived or a model reads
  // `5` as a disabled engine.
  const { tool } = setup(t);

  const error = await tool.search({ query: "camoufox", engine: 5 }).catch((e) => e);

  assert.equal(error.code, "unsupported");
  assert.match(error.message, /unknown engine/u, `"${error.message}"`);
  assert.match(error.message, /\(number\)/u, "printed with its type, so the mistake is visible");
});

/**
 * The falsy `engine` values, one test each.
 *
 * Truthiness is what the filter tested, so each value below read as "nobody forced an engine": the whole
 * two-engine chain ran, and the header attributed the answer to whichever engine served it. The schema
 * description ("anything else is refused with code unsupported") and the README bullet both say these
 * are refused.
 *
 * One test per value rather than a loop, because `bing` being the only case anyone wrote down is how this
 * survived its own test file: a loop that skips a value looks identical to one that covers it.
 */

/** Refused, and refused before a page was fetched: a refusal that cost two navigations is not a refusal. */
function assertRefusedBeforeFetching(error, fake, shown, label) {
  assert.equal(error.code, "unsupported", `${label} was served results instead of being refused`);
  assert.match(error.message, /unknown engine/u, `${label} → "${error.message}"`);
  assert.match(error.message, new RegExp(shown, "u"), "printed the way it arrived, so the mistake is visible");
  assert.equal(
    fake.state.calls.filter((call) => call.path === "/tabs/open").length,
    0,
    `${label}: no tab was opened, not even to be refused`,
  );
}

test('engine "" is refused, not read as an empty default nobody asked about', async (t) => {
  // The realistic one: a caller forwarding an unset value as `config.engine ?? ""`, or a model emitting
  // an empty string as its default for an optional field. Truthiness turned an explicit ask into a
  // silent full-chain run — the defect `assertMaxCharsUsable` was written to prevent, in the sibling tool.
  const { fake, tool } = setup(t);

  const error = await tool.search({ query: "camoufox", engine: "" }).catch((e) => e);

  assertRefusedBeforeFetching(error, fake, '"" \\(string\\)', '""');
});

test("engine 0 is refused, not read as an unindexed default", async (t) => {
  // A caller mapping engines by position and reading the slot of an unset index sends this, and `0` is
  // the value that made the old truthiness branch look harmless: it is falsy, so it was "no engine".
  const { fake, tool } = setup(t);

  const error = await tool.search({ query: "camoufox", engine: 0 }).catch((e) => e);

  assertRefusedBeforeFetching(error, fake, '\\b0 \\(number\\)', "0");
});

test("engine false is refused, not read as an unanswered question", async (t) => {
  // `engine: ready && "google"` from a caller wiring the argument conditionally produces exactly this
  // before anything is awaited, and the answer it used to get names an engine nobody asked for.
  const { fake, tool } = setup(t);

  const error = await tool.search({ query: "camoufox", engine: false }).catch((e) => e);

  assertRefusedBeforeFetching(error, fake, "false \\(boolean\\)", "false");
});

test("engine NaN is refused, like every other number this tool refuses", async (t) => {
  // `Number("")` and `Number(undefined)` are both this value, so it arrives from the same string-parsing
  // caller that produced the read tool's uncapped page. Here the type is the mistake, so it is printed
  // as `NaN (number)` rather than compared against the chain, where it matches nothing quietly.
  const { fake, tool } = setup(t);

  const error = await tool.search({ query: "camoufox", engine: NaN }).catch((e) => e);

  assertRefusedBeforeFetching(error, fake, "NaN \\(number\\)", "NaN");
});

test("engine null is the absence it looks like, and keys the same chain an omitted one does", async (t) => {
  // The one falsy value that is not an ask. `null` is a nullish *nothing*, which is the same thing
  // `params.maxChars ?? read.defaultMaxChars` treats as "not provided" — so `??` normalises it and this
  // call takes the whole enabled chain. Asserted through the cache: a shared key is the proof that the
  // filter saw no engine, where a message would only prove we did not throw.
  const { fake, tool } = setup(t);

  const out = await tool.search({ query: "camoufox", engine: null });
  assert.equal(out.engine, "google", "the chain ran from the top, as it does with no engine named");

  const before = fake.state.calls.length;
  const plain = await tool.search({ query: "camoufox" });

  assert.equal(plain.fromCache, true, "the omitted call hits the entry the null call stored");
  assert.equal(fake.state.calls.length, before, "so the two asked for the same page, not two pages");
});

test("both tools read a nullish argument as absence, not as a value to refuse", async (t) => {
  // The decision above, pinned as an assertion rather than a comment: search normalises `engine` with
  // `??`, which is the exact expression `wantedChars` uses. Two tools giving two different answers to
  // "is null an ask?" is the thing a caller cannot guess, so the pair is tested together.
  const { tool, client, config } = setup(t, {
    pageContents: new Map([["https://huge.test/", "h".repeat(20_000)]]),
  });
  const read = readTool({ client, config, cache: createCache(), userId: "u1" });

  const search = await tool.search({ query: "camoufox", engine: null });
  assert.equal(search.engine, "google", "search: null engine runs the chain rather than being refused");

  // 20 000 characters on the page, 12 000 is the configured default: cut to the default, which is what
  // an absent budget does. `0` and `false` are refused outright by this same tool, which is the
  // distinction — null is not in that family.
  const page = await read.read({ url: "https://huge.test/", maxChars: null });
  assert.equal(page.text.length, config.read.defaultMaxChars, "read: null maxChars spent the default");
  assert.equal(page.totalChars, 20_000);
});

test("an empty query is rejected before touching the gateway", async (t) => {
  const { fake, tool } = setup(t);

  const error = await tool.search({ query: "   " }).catch((e) => e);

  assert.equal(error.code, "unsupported");
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0);
});

test("normalises the query for cache purposes", async (t) => {
  const { fake, tool } = setup(t);

  await tool.search({ query: "  Camoufox   Anti-Detect  " });
  const calls = fake.state.calls.length;
  await tool.search({ query: "camoufox anti-detect" });

  assert.equal(fake.state.calls.length, calls);
});

// --- what a slow SERP cost ----------------------------------------------------------------------

/**
 * Two frames of the same page, engine-neutral on purpose: an engine that has drawn its own chrome and
 * an engine that has drawn its results are the two states every adapter waits between.
 */
const SERP_SKELETON = `- heading "camoufox"\n- searchbox "Search" [e1]: camoufox\n- navigation:\n  - link "Allt" [e2]\n  - link "Webb" [e3]`;
const SERP_WITH_RESULTS = `${SERP_SKELETON}\n- link "Camoufox: Introduction" [e9]:\n  - /url: https://camoufox.com\n  - text: An open source anti-detect browser.`;
/** A page as wide as one call may return — what a caller asking `n: 10` is owed, once the render finishes. */
const TEN_RESULTS_PAGE = Array.from(
  { length: 10 },
  (_unused, i) => `- link "Tall ${i + 1}" [e${i + 2}]:\n  - /url: https://example.test/t${i + 1}\n  - text: snippet ${i + 1}`,
).join("\n");

test("a search that waited for its SERP says how long it waited, and says nothing else", async (t) => {
  const { tool } = setup(t, {
    snapshotScripts: new Map([[await engineResultsUrl("google", "late"), [SERP_SKELETON, SERP_WITH_RESULTS]]]),
  });

  const out = await tool.search({ query: "late", n: 1 });

  assert.equal(out.results.length, 1, "the re-look is what served this, so the wait is the story");
  assert.equal(typeof out.settledInMs, "number", "the time is a fact about the call, not only about the page");

  const notes = out.text.split("\n").filter((line) => line.startsWith("("));
  assert.equal(notes.length, 1, `one conditional line, not one per surprise: ${JSON.stringify(notes)}`);
  assert.match(notes[0], /^\(waited \d+ms for the page to render\)$/u, "the number, and no advice to give");
});

test("a search that needed no re-look says nothing about waiting", async (t) => {
  // The other half of the note: a line that fires on every search is noise, and this item is about the
  // wrong statement a thin page used to produce, not about narrating normal operation.
  const { tool } = setup(t);

  const out = await tool.search({ query: "camoufox" });

  assert.equal(out.settledInMs, undefined, "nothing was polled, so nothing is reported as polled");
  assert.equal(/\bwaited\b/u.test(out.text), false, "and the model is not told about a wait that did not happen");
});

test("a search served from cache reports no wait it did not pay", async (t) => {
  // `settledInMs` is a cost, and the caching rule in this file is that a caller who rode along on
  // someone else's work does not report having done it.
  //
  // The chain waited on google and failed there, so the page that was stored is the one duckduckgo
  // answered with at a glance — which is what makes it storable at all. A page the engines had to wait
  // for is not kept, and the test below is why.
  const googleUrl = await engineResultsUrl("google", "late");
  const duckduckgoUrl = await engineResultsUrl("duckduckgo", "late");
  const { fake, tool } = setup(t, {
    pageContents: new Map([[googleUrl, SERP_SKELETON], [duckduckgoUrl, RECORDED_SERP]]),
    snapshotLimit: RECORDED_SERP.length + 1,
  });

  const first = await tool.search({ query: "late" });
  assert.equal(first.engine, "duckduckgo", "the stored page came from the engine that answered at a glance");
  const second = await tool.search({ query: "late" });

  assert.equal(typeof first.settledInMs, "number", "the call that fetched the page paid for it");
  assert.equal(second.fromCache, true);
  assert.equal(second.settledInMs, undefined, "the call that fetched nothing claims no waiting");
  assert.equal(/\bwaited\b/u.test(second.text), false);
});

test("a SERP caught at its first result answers this call and is not kept for the next", async (t) => {
  // The engines stop at the first organic result, so a page caught between its chrome and its results is
  // a page only partly known — and nothing later can tell it from a page that finished there. Returning
  // it is honest, because `shortBy` says what came up short. Storing it under a key that deliberately
  // ignores `n` is not: one result becomes the answer for every later ask, for the whole `cache.serpMs`.
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([[await engineResultsUrl("google", "slow"), [SERP_SKELETON, SERP_WITH_RESULTS]]]),
  });

  const narrow = await tool.search({ query: "slow", n: 1 });
  assert.equal(narrow.results.length, 1, "stop-at-first is still what answers a search");

  // The page has arrived since. Were the partial frame still stored, none of what follows would be read.
  fake.state.snapshotScripts.set(await engineResultsUrl("google", "slow"), [TEN_RESULTS_PAGE]);
  const before = fake.state.calls.length;

  const wide = await tool.search({ query: "slow", n: 10 });

  assert.notEqual(wide.fromCache, true, "a page we stopped looking at mid-render was not kept");
  assert.ok(fake.state.calls.length > before, "the wider ask went back to the gateway instead of the frozen frame");
  assert.equal(wide.results.length, 10, "and came back with a page");
});

/**
 * B.8 as filed, at the far end of the chain: the refusal is not only served, it is kept.
 *
 * `shouldStore` reads `!pagePolled`, and a page that answers at its first look is never polled — so a
 * refusal the classifier never saw is stored under a key that deliberately ignores `n` and served for
 * `cache.serpMs`. The classifier case in `tests/snapshot.test.mjs` shows the wrong verdict; this shows
 * what it costs, which is the half that decides the item's rank.
 *
 * Pinned as wrong, not as right. Two assertions carry it: the absence of a wait, and the absence of
 * requests. A fix that makes a first look count as polled, or that refuses this page at the classifier,
 * turns this red by design — retire it with the item rather than tuning it.
 */
test("B.8 as filed: a refusal served from the first look is cached, and the second query costs no request", async (t) => {
  const { fake, tool } = setup(t, {
    pageContents: new Map([
      [await engineResultsUrl("google", "blocked"), readFileSync(new URL("./fixtures/serp-reddit-blocked.txt", import.meta.url), "utf8")],
    ]),
  });

  const first = await tool.search({ query: "blocked" });

  assert.deepEqual(
    first.tried,
    [{ engine: "google", code: "ok", message: "served" }],
    "B.8: the chain credits the block page as an engine answering, so no second engine is tried",
  );
  assert.equal(first.results.length, 1, "B.8: the one link on a refusal is the whole answer");
  assert.match(first.results[0].url, /^https:\/\/support\.reddithelp\.com\//u, "B.8: and it is the support desk ticket form");
  assert.equal(first.settledInMs, undefined, "nothing was re-looked at, which is exactly the fact `shouldStore` reads");

  const before = fake.state.calls.length;
  const second = await tool.search({ query: "blocked" });

  assert.equal(
    second.fromCache,
    true,
    "B.8 is open, not fixed: a refusal was kept as a cached answer. Red here means the store gate or the classifier changed — retire this with the item.",
  );
  assert.equal(fake.state.calls.length, before, "B.8: the second identical query costs 0 gateway calls, so nothing downstream can notice it");
});

test("the wait a search reports is the whole chain's, not just the engine that answered", async (t) => {
  // Google renders chrome, never results, and costs two re-looks before the hop. DuckDuckGo needs one
  // and serves. A hop is paid *after* the wait that preceded it, so the note that omits the first one
  // is a number the model cannot reconcile with how long the call took.
  const { tool } = setup(t, {
    pageContents: new Map([[await engineResultsUrl("google", "two-waits"), SERP_SKELETON]]),
    snapshotScripts: new Map([[await engineResultsUrl("duckduckgo", "two-waits"), [SERP_SKELETON, SERP_WITH_RESULTS]]]),
  });

  const out = await tool.search({ query: "two-waits" });

  assert.equal(out.engine, "duckduckgo", "the chain really did hop, or this measures nothing");
  assert.ok(
    out.settledInMs >= 3 * SEARCH_SETTLE_POLL_MS,
    `${out.settledInMs}ms is under the three re-looks this chain made — a timer that oversleeps can only raise this`,
  );
});

// --- content mode -------------------------------------------------------------------------------

/**
 * The content-mode SERP fixture.
 *
 * Ten results: ranks 1 and 3 are redirect wrappers the fake lands on distinct destinations, rank 6 is
 * a wrapper that must stay a raw pointer (it sits past the top five), and every visited page carries
 * its own identifiable body so a pool that shuffled answers would be caught saying so. Each page is
 * over `read.settleMinChars` on purpose: an accidentally-thin fixture would not be stored, and the
 * cache-twin cases would then be testing nothing.
 */
const CONTENT_QUERY = "content-mode";
const VISITED_WRAPPED_1 = "https://www.google.com/goto?url=CV1";
const DEST_1 = "https://done-1.test/page";
const VISITED_DIRECT_2 = "https://read-2.test/page";
const VISITED_WRAPPED_3 = "https://www.google.com/goto?url=CV3";
const DEST_3 = "https://done-3.test/page";
const VISITED_DIRECT_4 = "https://read-4.test/page";
const VISITED_DIRECT_5 = "https://read-5.test/page";
const POINTER_WRAPPER_6 = "https://www.google.com/goto?url=CP6";
const CONTENT_VISITED_URLS = [VISITED_WRAPPED_1, VISITED_DIRECT_2, VISITED_WRAPPED_3, VISITED_DIRECT_4, VISITED_DIRECT_5];
const CONTENT_POINTER_URLS = [POINTER_WRAPPER_6, "https://rest-7.test/page", "https://rest-8.test/page", "https://rest-9.test/page", "https://rest-10.test/page"];

/** A rendered page (past `settleMinChars`) whose first line names which result it belongs to. */
function articleBody(label) {
  return `BODY-${label}\n${"filler ".repeat(300)}`;
}

function contentSerpPage() {
  return [...CONTENT_VISITED_URLS, ...CONTENT_POINTER_URLS]
    .map((url, index) => `- link "Tall ${index + 1}" [e${index + 2}]:\n  - /url: ${url}\n  - text: snippet ${index + 1}`)
    .join("\n");
}

/** Fake options that serve the fixture SERP and a distinct page per visited url. */
async function contentSerpFakeOptions(extraPages = new Map(), extraRedirects = new Map()) {
  const serpUrl = await engineResultsUrl("google", CONTENT_QUERY);
  return {
    pageContents: new Map([
      [serpUrl, contentSerpPage()],
      [DEST_1, articleBody(1)],
      [VISITED_DIRECT_2, articleBody(2)],
      [DEST_3, articleBody(3)],
      [VISITED_DIRECT_4, articleBody(4)],
      [VISITED_DIRECT_5, articleBody(5)],
      ...extraPages,
    ]),
    redirects: new Map([
      [VISITED_WRAPPED_1, DEST_1],
      [VISITED_WRAPPED_3, DEST_3],
      ...extraRedirects,
    ]),
  };
}

test("content: true visits exactly the top five, and the call log proves it", async (t) => {
  // The s.jina.ai shape from the plan: one call answers with content for `min(n, 5)` and pointers for
  // the rest. The call log is the assertion — a content block that cost no navigation is a block from
  // the cache, and results 6–10 must not have been opened at all.
  const { fake, tool } = setup(t, await contentSerpFakeOptions());

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  const opened = fake.state.calls
    .filter((c) => c.method === "POST" && c.path === "/tabs/open")
    .map((c) => c.body.url);
  const serpUrl = await engineResultsUrl("google", CONTENT_QUERY);
  assert.deepEqual(
    opened,
    [serpUrl, ...CONTENT_VISITED_URLS],
    "the SERP tab plus exactly the top five — no more navigations, no fewer",
  );
  assert.equal(out.results.length, 10);
  for (const [index, result] of out.results.entries()) {
    if (index < 5) {
      assert.ok(typeof result.content === "string" && result.content.length > 0, `result ${index + 1} promised content and brought nothing`);
    } else {
      assert.equal(result.content, undefined, `result ${index + 1} is a pointer and must stay one`);
      assert.equal(result.visitError, undefined, "and nothing was attempted at it, so nothing failed at it either");
    }
  }
});

test("content: the pool keeps rank order, each block speaks for its own page, and three is the widest it runs", async (t) => {
  // The copied `mapWithConcurrency` answers by index, not by completion; uniform open latency is what
  // makes completion order differ from rank order, so a push-ordered pool would misattribute bodies.
  // The in-flight ceiling is the copied pool's own promise — three tabs, whatever the page count.
  let inFlight = 0;
  let maxInFlight = 0;
  const { fake, tool } = setup(t, {
    ...(await contentSerpFakeOptions()),
    openLatencyMs: 30,
    wrapFetch: (original) => async (url, init) => {
      const opening = init?.method === "POST" && String(url).includes("/tabs/open");
      if (opening) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
      }
      try {
        return await original(url, init);
      } finally {
        if (opening) inFlight -= 1;
      }
    },
  });

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  assert.deepEqual(
    out.results.map((r) => r.title),
    Array.from({ length: 10 }, (_unused, index) => `Tall ${index + 1}`),
    "rank order is the SERP's, whatever order the visits finished in",
  );
  for (const [index, result] of out.results.slice(0, 5).entries()) {
    assert.ok(result.content.startsWith(`BODY-${index + 1}`), `result ${index + 1} carries ${JSON.stringify(result.content.slice(0, 12))} — a body from another rank`);
  }
  assert.equal(maxInFlight, 3, `${maxInFlight} tabs were open at once; the copied pool promised three`);
});

test("content: a visited wrapper reports its destination, the host read off that destination, and stops being flagged unresolved", async (t) => {
  // The provenance rule: content names the destination, never the wrapper — url, host and `resolvable`
  // move together or not at all. The pointer past the top five keeps its wrapper raw.
  const { tool } = setup(t, await contentSerpFakeOptions());

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  const visited = out.results[0];
  assert.equal(visited.url, DEST_1, "the result shows the destination the visit landed on");
  assert.equal(visited.host, "done-1.test", "and the host was recomputed off that url, not kept from the wrapper");
  assert.equal(visited.resolvable, false, "where it goes has been revealed, so the flag goes");
  assert.ok(out.text.includes(DEST_1), "the content block names the destination");
  assert.equal(out.text.includes(VISITED_WRAPPED_1), false, "and the wrapper never appears for a visited result");
  assert.equal(out.results[2].url, DEST_3);
  assert.equal(out.results[2].host, "done-3.test");
  assert.equal(out.results[2].resolvable, false);

  const pointer = out.results[5];
  assert.equal(pointer.url, POINTER_WRAPPER_6, "a pointer keeps the wrapper it was served");
  assert.equal(pointer.resolvable, true, "and still says only navigating will reveal where it goes");
  assert.equal(pointer.host, "google.com", "the wrapper's own host, because nothing moved");
  const urlLine = out.text.split("\n").find((line) => line.includes(POINTER_WRAPPER_6));
  assert.ok(urlLine.endsWith("[url unresolved]"), `the pointer marker stays on pointers: ${JSON.stringify(urlLine)}`);
});

test("content: a warmed second search answers its visits from the page cache and still writes destination, host and resolvable together", async (t) => {
  // The cache-hit twin (review H4): a second content search answers the SERP and every visit from
  // caches, which is exactly the branch where the old resolve path printed the wrapper's host. The
  // zero-new-opens count is the proof the answers came from the cache and not from new navigations.
  const { fake, tool } = setup(t, await contentSerpFakeOptions());

  await tool.search({ query: CONTENT_QUERY, content: true });
  const opensAfterWarm = fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length;

  const second = await tool.search({ query: CONTENT_QUERY, content: true });

  assert.equal(
    fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length,
    opensAfterWarm,
    "the SERP and all five pages were already held — a second navigation here and this tests the wrong branch",
  );
  assert.equal(second.fromCache, true);
  assert.equal(second.results[0].url, DEST_1, "the cached answer is still credited to the destination");
  assert.equal(second.results[0].host, "done-1.test", "the host is read off the url being shown, again");
  assert.equal(second.results[0].resolvable, false, "and a page that was revealed once is not un-revealed by being cached");
  assert.equal(second.results[2].url, DEST_3);
  assert.equal(second.results[2].host, "done-3.test");
  assert.equal(second.results[2].resolvable, false);
});

test("content: a degraded visit leaves url, host and resolvable alone and names the code its read threw", async (t) => {
  // The degraded twin of the derived-field rule: nothing revealed where the wrapper goes, so all three
  // location fields stay the pointer's own, and the reason is the exact code `read` speaks.
  const pdf = "https://files.test/report.pdf";
  const { fake, tool } = setup(t, await contentSerpFakeOptions(
    new Map([[pdf, "a pdf that should never be snapshotted"]]),
    new Map([[VISITED_WRAPPED_1, pdf]]),
  ));

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  const degraded = out.results[0];
  assert.equal(degraded.url, VISITED_WRAPPED_1, "the visit never got a destination, so the url stays the wrapper");
  assert.equal(degraded.host, "google.com", "and the host stays the wrapper's");
  assert.equal(degraded.resolvable, true, "and it is still a wrapper");
  assert.equal(degraded.content, undefined, "a failed visit prints no content block");
  assert.equal(degraded.visitError?.code, "non_html_resource", `expected the exact read code, got ${JSON.stringify(degraded.visitError)}`);
  assert.match(out.text, /\[not read: non_html_resource —/u, "and the model is told which code degraded it");
  assert.notEqual(out.results[1].content, undefined, "the failure is per-result: its neighbours still bring content");
  assert.equal(fake.liveTabs().length, 0, "and the tab the refused open made is closed");
});

test("content: the budget cut names the number that cut it and how many chars remain", async (t) => {
  // Both disclosures are search's own strings, pinned apart. Search pre-caps at `read.maxCharsCeiling`,
  // so `read`'s own `cappedAt` is unreachable here — which is exactly why neither string may be read's.
  const long = "x".repeat(5_000);
  const { tool } = setup(t, await contentSerpFakeOptions(new Map([[DEST_1, long]])));

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  const visited = out.results[0];
  assert.equal(visited.content.length, 2_000, "the default per-result budget is 2000");
  assert.equal(visited.contentTruncated, true);
  assert.equal(visited.contentCappedAt, undefined, "the ceiling never fired, so it may not be claimed");
  assert.match(
    out.text,
    /^\[content cut at the per-result budget of 2000, 3000 chars more remain\]$/mu,
    "the cut line names the budget that cut and what is left",
  );
  assert.equal(/per-result budget capped/u.test(out.text), false, "a budget cut is not a policy cap");
});

test("content: a budget above read.maxCharsCeiling is capped, and the cap names the ceiling", async (t) => {
  // The other string, on its own: when the ask was over the ceiling, the limit that fired is the
  // ceiling's, so the cap line speaks and the budget-cut line does not.
  const long = "y".repeat(45_000);
  const { tool } = setup(t, { ...(await contentSerpFakeOptions(new Map([[DEST_1, long]]))), snapshotLimit: 60_000 });

  const out = await tool.search({ query: CONTENT_QUERY, content: true, perResultMaxChars: 45_000 });

  const visited = out.results[0];
  assert.equal(visited.content.length, 40_000, "the ceiling is what bounded the visit");
  assert.equal(visited.contentCappedAt, 40_000, "and it is data as well as prose");
  assert.equal(visited.contentTruncated, true);
  assert.match(
    out.text,
    /^\[per-result budget capped at the read\.maxCharsCeiling of 40000\]$/mu,
    "the cap line names the config key and the number that fired",
  );
  assert.equal(/cut at the per-result budget of/u.test(out.text), false, "a policy cap is not a budget cut");
});

test("content: a page that never rose above a skeleton says so in its block, and is stored nowhere", async (t) => {
  // Review M: a thin visit is returned but never silent and never cached. The note reuses `read`'s
  // thin wording, built from the outcome's own numbers.
  const thinUrl = "https://thin.test/page";
  const skeleton = '- heading "Loading" [level=1]\n  - text: still loading';
  const serpUrl = await engineResultsUrl("google", "thin-mode");
  const { fake, tool, cache } = setup(t, {
    pageContents: new Map([[serpUrl, `- link "Thin one" [e2]:\n  - /url: ${thinUrl}\n  - text: the skeleton page`]]),
    snapshotScripts: new Map([[thinUrl, [skeleton]]]),
    config: { read: { waitForSettleMs: 60, settlePollMs: 20 } },
  });

  const out = await tool.search({ query: "thin-mode", content: true });

  assert.equal(fake.state.calls.some((c) => c.method === "POST" && c.path === "/tabs/open" && c.body.url === thinUrl), true, "the thin page was visited, so it owes a disclosure");
  const visited = out.results[0];
  assert.equal(visited.content, skeleton, "the skeleton is still what came back, returned honestly");
  assert.equal(visited.contentThin, true, "and it is flagged as such to a script too");
  assert.match(out.text, /^\[page was still only \d+ chars — it stopped growing there, so it is thin rather than unfinished\]$/mu, "`read`'s thin wording, from the visit's own numbers");
  assert.equal(cache.peek(`read:${new URL(thinUrl).href}:0:full`), undefined, "a skeleton is not a page to serve twice, under any key");
});

test("content mode says the results page was cached, and how many it still visited", async (t) => {
  // Decision 8: a cached SERP never means the visits were free — in content mode the cache line says
  // what it means, including how many pages it still walked.
  const { tool } = setup(t, await contentSerpFakeOptions());

  await tool.search({ query: CONTENT_QUERY, content: true });
  const content = await tool.search({ query: CONTENT_QUERY, content: true });
  await tool.search({ query: "camoufox" });
  const pointers = await tool.search({ query: "camoufox" });

  assert.match(content.text, /^\(the results page was served from cache; 5 result\(s\) attempted\)$/mu, "the scoped cache line");
  assert.equal(/^\(served from cache\)$/mu.test(content.text), false, "and not the pointer path's line, which claims more than it knows");
  assert.match(pointers.text, /^\(served from cache\)$/mu, "the pointer search keeps its own line");
});

test("content mode leads with one aggregate note and forwards each visit's own", async (t) => {
  // Decision 9: `reading N result(s)` leads, then each read's opening/still-rendering notes forward,
  // so a multi-second visit does not go silent — the retired "resolving N url(s)" posture.
  const { tool } = setup(t, await contentSerpFakeOptions());
  const notes = [];

  await tool.search({ query: CONTENT_QUERY, content: true, onProgress: (note) => notes.push(note) });

  // The aggregate leads the visits, which is what a caller watching the UI needs; the chain's own
  // "searching …" notes precede it because content is fetched after the SERP decision.
  const lead = notes.indexOf("reading 5 result(s)");
  assert.ok(lead >= 0, `no aggregate note in ${JSON.stringify(notes.slice(0, 3))}`);
  const firstOpening = notes.findIndex((note) => /^opening /u.test(note));
  assert.ok(firstOpening > lead, `the aggregate must lead the visits: ${JSON.stringify(notes.slice(0, 3))}`);
  for (const url of CONTENT_VISITED_URLS) {
    assert.ok(notes.includes(`opening ${url}`), `no forwarded open note for ${url} in ${JSON.stringify(notes)}`);
  }

  const plain = [];
  await tool.search({ query: CONTENT_QUERY, onProgress: (note) => plain.push(note) });
  assert.equal(plain.some((note) => /reading/u.test(note)), false, "a pointer search promises no reading it will not do");
});

test("content mode on zero results promises no reading of nothing", async (t) => {
  // The suppressed-at-zero posture, pinned through the one reachable zero: a cached SERP carrying no
  // results. The aggregate count is a promise of work, and there is none coming.
  const { fake, tool, cache } = setup(t);
  cache.set(`search:${"zero-mode"}:google>duckduckgo:raw`, {
    query: "zero-mode",
    engine: "google",
    results: [],
    tried: [{ engine: "google", code: "ok", message: "served" }],
  });
  const notes = [];

  const out = await tool.search({ query: "zero-mode", content: true, onProgress: (note) => notes.push(note) });

  assert.equal(out.results.length, 0, "the fixture really is a zero-result answer");
  assert.equal(notes.some((note) => /reading/u.test(note)), false, `"a count of nothing would be a promise of work not coming": ${JSON.stringify(notes)}`);
  assert.equal(fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length, 0, "and nothing was opened for it");
});

test("content: a storable wrapper visit also warms the destination's page key, with the whole page under it", async (t) => {
  // Decision 6: `pageCacheKey` keys on the requested url, so a wrapper visit would miss the model's
  // natural follow-up `read(destination)`. Search adds the destination-key twin of read's own write —
  // the exact value read stored, not a window of the content block dressed up as a page.
  const long = `BODY-1\n${"x".repeat(5_000)}`;
  const { fake, tool, client, config, cache } = setup(t, await contentSerpFakeOptions(new Map([[DEST_1, long]])));

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  assert.equal(out.results[0].content.length, 2_000, "the block is budgeted");
  const warm = cache.peek(`read:${new URL(DEST_1).href}:0:full`);
  assert.ok(warm, "the destination key carries the page a follow-up read will want");
  assert.equal(warm.value.url, DEST_1, "the stored destination, as read's own hit branch consumes it");
  assert.equal(warm.value.text.length, long.length, "the whole page, not the 2000-char window — the value is read's own, mirrored");
  assert.equal(warm.value.totalChars, long.length);

  const read = readTool({ client, config, cache, userId: "u1" });
  const opensBefore = fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length;
  const followUp = await read.read({ url: DEST_1 });
  assert.equal(followUp.fromCache, true, "and the follow-up read finds it without navigating");
  assert.equal(fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length, opensBefore);
});

// --- budget validation, the config-sourced default, and the nullish matrix (U3) -------------------

test("a perResultMaxChars that is not a usable count is refused pre-flight, naming the argument", async (t) => {
  // The `n` posture on the sibling budget: the value is measured on the effective number the visit
  // spends, and a string that slipped past the schema must not reach `Math.min` — `"1,000"` would come
  // back as `NaN`, and `NaN` min'd against the ceiling would size the visit with nothing.
  const { fake, tool } = setup(t, await contentSerpFakeOptions());

  for (const [value, shown] of [
    ["1,000", '"1,000" \\(string\\)'],
    [0, "\\b0 \\(number\\)"],
    [-5, "-5 \\(number\\)"],
    [2.5, "2\\.5 \\(number\\)"],
  ]) {
    const error = await tool.search({ query: CONTENT_QUERY, content: true, perResultMaxChars: value }).catch((e) => e);
    assert.equal(error.code, "unsupported", `perResultMaxChars: ${JSON.stringify(value)} was served, not refused`);
    assert.match(error.message, /"perResultMaxChars"/u, "names the argument the caller can change");
    assert.match(error.message, /positive integer/u, "says what a usable one is");
    assert.match(error.message, new RegExp(shown, "u"), `printed the way it arrived: "${error.message}"`);
  }

  // Pre-flight means pre-flight: a pointer call refuses the budget it never spent too, the same way
  // `read` refuses a `maxChars` nobody asked it to use.
  const pointer = await tool.search({ query: CONTENT_QUERY, perResultMaxChars: 0 }).catch((e) => e);
  assert.equal(pointer.code, "unsupported", "the argument is refused, not ignored, whatever the mode");
  assert.equal(fake.state.calls.length, 0, "the refusal is pre-flight: the gateway was never asked for anything");
});

test("a broken search.defaultPerResultMaxChars is named as the config key, not as an argument nobody sent", async (t) => {
  // `read`'s `assertMaxCharsUsable` carries two names and two remedies for the same reason: only one of
  // the two values is something the caller can change, and a hand-built config reaches the tool without
  // ever passing the loader's validator.
  const { fake, tool } = setup(t, {
    ...(await contentSerpFakeOptions()),
    config: { search: { defaultPerResultMaxChars: 2.5 } },
  });

  const error = await tool.search({ query: CONTENT_QUERY, content: true }).catch((e) => e);

  assert.equal(error.code, "unsupported");
  assert.match(error.message, /search\.defaultPerResultMaxChars/u, "names the setting, which is the thing that can be fixed");
  assert.match(error.message, /^"search\.defaultPerResultMaxChars" must be/u, "the refusal names the config key, not an argument the call never sent");
  assert.equal(fake.state.calls.length, 0, "the refusal is pre-flight: the gateway was never asked for anything");
});

test("content: a perResultMaxChars of ceiling+1 runs, capped, and the cap line is what speaks", async (t) => {
  // "Above the ceiling" is the region where a validator could mistake a cap for a refusal. The ask is a
  // usable count, so it runs — and the string that fires is the policy cap, pinned here at the boundary
  // (the 45 000 case above covers the disclosure, this one covers the refusal boundary).
  const long = "z".repeat(45_000);
  const { fake, tool } = setup(t, {
    ...(await contentSerpFakeOptions(new Map([[DEST_1, long]]))),
    snapshotLimit: 60_000,
  });

  const out = await tool.search({ query: CONTENT_QUERY, content: true, perResultMaxChars: 40_001 });

  assert.ok(fake.state.calls.length > 0, "an over-ceiling budget is capped, not refused — the call ran");
  const visited = out.results[0];
  assert.equal(visited.content.length, 40_000, "the ceiling is what bounded the visit, one char over it or forty-five thousand");
  assert.equal(visited.contentCappedAt, 40_000, "and it is data as well as prose");
  assert.match(out.text, /^\[per-result budget capped at the read\.maxCharsCeiling of 40000\]$/mu, "the cap line names the config key and the number that fired");
  assert.equal(/cut at the per-result budget of/u.test(out.text), false, "a policy cap is not a budget cut");
});

test("content: the budget comes from search.defaultPerResultMaxChars when the call names none", async (t) => {
  // U3 swaps the budget's source from a literal to a config key. A test that only pins 2000 cannot tell
  // the two apart, so this one moves the number and demands the visit moves with it.
  const long = "w".repeat(5_000);
  const { tool } = setup(t, {
    ...(await contentSerpFakeOptions(new Map([[DEST_1, long]]))),
    config: { search: { defaultPerResultMaxChars: 500 } },
  });

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  assert.equal(out.results[0].content.length, 500, "the configured default is what the visit spent");
  assert.match(
    out.text,
    /^\[content cut at the per-result budget of 500, 4500 chars more remain\]$/mu,
    "and the cut line names the configured number, not a literal",
  );
});

test("content: false is an explicit no that works, not a refusal", async (t) => {
  // The nullish matrix's working cell: an explicit no is an answer, not an ask to punish — refusing it
  // would make the one value a caller typed on purpose cost a retry.
  const { fake, tool } = setup(t, await contentSerpFakeOptions());

  const out = await tool.search({ query: CONTENT_QUERY, content: false });

  assert.ok(out.results.length > 0, "a false content neither refused the call nor navigated anything");
  for (const result of out.results) {
    assert.equal(result.content, undefined, "no result was visited, so no result carries a block");
    assert.equal(result.visitError, undefined, "and nothing was attempted at any of them");
  }
  assert.equal(out.content, undefined, "the outcome claims no content mode this call did not run");
  assert.equal(fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length, 1, "the SERP tab is the only navigation");
});

test("content null is the absence it looks like, and runs the pointer search", async (t) => {
  // The same nullish rule `resolve` and `engine` answer to: `null` is a nullish nothing, which is what
  // `??`-style absence means repo-wide; the refusals are for values that were actually sent.
  const { fake, tool } = setup(t, await contentSerpFakeOptions());

  const out = await tool.search({ query: CONTENT_QUERY, content: null });

  assert.ok(out.results.length > 0);
  assert.equal(out.results[0].content, undefined, "absence asks for pointers, not visits");
  assert.equal(out.content, undefined);
  assert.equal(fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length, 1, "the SERP tab is the only navigation");
});

test("a content that is neither boolean nor nullish is refused, naming the argument", async (t) => {
  // The refusal side of the nullish matrix. `1` and `0` "work" only under truthiness — which is exactly
  // how `engine: 0` used to read as "nobody forced an engine" — and `"yes"` is a model formatting a
  // boolean as prose. An explicit ask gets an answer, not the pointer branch it did not take.
  const { fake, tool } = setup(t, await contentSerpFakeOptions());

  for (const [value, shown] of [
    ["yes", '"yes" \\(string\\)'],
    [0, "\\b0 \\(number\\)"],
    [1, "\\b1 \\(number\\)"],
  ]) {
    const error = await tool.search({ query: CONTENT_QUERY, content: value }).catch((e) => e);
    assert.equal(error.code, "unsupported", `content: ${JSON.stringify(value)} was served, not refused`);
    assert.match(error.message, /"content"/u, "names the argument the caller can change");
    assert.match(error.message, new RegExp(shown, "u"), `printed the way it arrived: "${error.message}"`);
  }

  assert.equal(fake.state.calls.length, 0, "the refusal is pre-flight: the gateway was never asked for anything");
});

test("the pre-flight refusals fire in decision 11's order, earliest fault first", async (t) => {
  // empty query → `n` → `resolve` removed → `content` shape → `perResultMaxChars` shape → engine.
  // One call carries a fault at every stage, and each answer must be the earliest stage's: a caller
  // with several mistakes served the advice for a later one is sent to fix something that was never
  // blocking. Each rung fixes the rung above it.
  const { fake, tool } = setup(t);
  const stages = [
    [/query must not be empty/u, "empty query"],
    [/whole number of results/u, "n shape"],
    [/resolve.*removed/us, "resolve removal"],
    [/"content"/u, "content shape"],
    [/"perResultMaxChars"/u, "perResultMaxChars shape"],
    [/unknown engine/u, "engine name"],
  ];
  const fixes = [
    (call) => ({ ...call, query: "camoufox" }),
    (call) => ({ ...call, n: 3 }),
    (call) => ({ ...call, resolve: null }),
    (call) => ({ ...call, content: null }),
    (call) => ({ ...call, perResultMaxChars: null }),
  ];

  let call = { query: "   ", n: 2.5, resolve: true, content: "yes", perResultMaxChars: 0, engine: "nope" };
  for (const [pattern, label] of stages) {
    const error = await tool.search(call).catch((e) => e);
    assert.equal(error.code, "unsupported", `${label}: expected a refusal, got a result`);
    assert.match(error.message, pattern, `${label} did not win its place in the order: "${error.message}"`);
    const fix = fixes.shift();
    if (fix) call = fix(call);
  }

  assert.equal(fake.state.calls.length, 0, "every stage refused before the gateway was asked for anything");
});

// --- degradation, abort, and the guard at the visit seam (U4) -------------------

const U4_QUERY = "degrade-mode";
/** A short consent interstitial: phrase evidence only counts under `INTERSTITIAL_MAX_CHARS`, which the full fixture file exceeds. */
const U4_CONSENT = '- main:\n  - heading "Before you continue to Google" [level=1]\n  - text: confirm you are not a robot';

/** A SERP over the caller's own result urls, each optionally with the page it serves. */
async function u4SerpOptions(results, extra = {}, query = U4_QUERY) {
  const serpUrl = await engineResultsUrl("google", query);
  const serp = results
    .map((r, i) => `- link "Degrade ${i + 1}" [e${i + 2}]:\n  - /url: ${r.url}\n  - text: snippet ${i + 1}`)
    .join("\n");
  const pages = new Map([[serpUrl, serp]]);
  for (const r of results) if (r.page !== undefined) pages.set(r.url, r.page);
  return { pageContents: pages, ...extra };
}

/** The urls this fake was asked to open, in order. */
function openedUrls(fake) {
  return fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").map((c) => c.body.url);
}

test("content: a walled, a filed, and a hung visit each degrade to their own exact code while the call still answers", async (t) => {
  // The mixed-outcome acceptance fixture (decision 4): three different failures, three pointer lines
  // each naming the exact code `read` threw — read's vocabulary verbatim — and two neighbours still
  // bringing content. A failed visit may not error the call, and may not leak its tab.
  const ok1 = "https://ok-1.test/page";
  const wall = "https://wall-1.test/page";
  const ok2 = "https://ok-2.test/page";
  const pdf = "https://files.test/report.pdf";
  const slow = "https://slow.test/page";
  const { fake, tool, client } = setup(t, await u4SerpOptions(
    [
      { url: ok1, page: articleBody(1) },
      { url: wall, page: U4_CONSENT },
      { url: ok2, page: articleBody(2) },
      { url: pdf, page: "%PDF-1.4 bytes nobody should snapshot" },
      { url: slow, page: articleBody(5) },
    ],
    { hangUrls: new Set([slow]), hangForMs: 400, client: { timeoutMs: 120 } },
  ));

  const out = await tool.search({ query: U4_QUERY, content: true });

  assert.equal(out.results.length, 5, "the call answered with the whole page — three failures degraded, none aborted it");
  assert.ok(out.results[0].content?.startsWith("BODY-1"), "the neighbours keep their content");
  assert.ok(out.results[2].content?.startsWith("BODY-2"));
  assert.equal(out.results[1].visitError?.code, "consent_wall", `expected read's exact wall code, got ${JSON.stringify(out.results[1].visitError)}`);
  assert.equal(out.results[3].visitError?.code, "non_html_resource", "the suffix refusal, named at the requested url");
  assert.equal(out.results[4].visitError?.code, "timeout", "the hung open is the deadline's own code, not a made-up one");
  assert.match(out.results[4].visitError.message, /did not respond within/u, "read's own deadline wording survives into the pointer line");

  // Three pointer lines, each naming its code; two content blocks. The counts are the contract: one
  // line missing means a failure went silent, one extra means one leaked into the call itself.
  const notRead = out.text.split("\n").filter((line) => line.includes("[not read:"));
  assert.equal(notRead.length, 3, `three degraded results, three lines: ${JSON.stringify(notRead)}`);
  for (const code of ["consent_wall", "non_html_resource", "timeout"]) {
    assert.ok(notRead.some((line) => line.includes(`[not read: ${code} — `)), `no pointer line names ${code}: ${JSON.stringify(notRead)}`);
  }
  assert.equal(out.text.split("\n").filter((line) => line.includes("[content from")).length, 2, "two blocks, not three");

  // A failed visit stays a pointer: the url it never resolved to must not be claimed.
  assert.equal(out.results[1].url, wall);
  assert.equal(out.results[3].url, pdf);
  assert.equal(out.results[4].url, slow);
  for (const url of [wall, pdf, slow]) {
    assert.ok(out.text.includes(url), "each degraded pointer still names its own url");
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(fake.liveTabs(), [], "no failed visit left its tab behind");
  assert.equal(client.openTabCount(), 0);
});

test("content: a destination that turns out to be a file is refused naming both the requested url and the destination", async (t) => {
  // Provenance at the refusal seam: `read` words a destination refusal as "<requested> redirects to
  // <destination>, which is a <suffix>…" — the caller's url and the page's url, never one blamed for
  // the other. The degraded pointer keeps the requested url; the message carries both.
  const pdfDest = "https://files.test/landing-page.pdf";
  const { fake, tool } = setup(t, {
    ...(await contentSerpFakeOptions(new Map([[pdfDest, `%PDF-1.4\n${"binary-ish filler ".repeat(150)}`]]))),
    redirectAfterOpen: new Map([[VISITED_DIRECT_2, pdfDest]]),
  });

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  const degraded = out.results[1];
  assert.equal(degraded.visitError?.code, "non_html_resource");
  assert.equal(
    degraded.visitError.message,
    `${VISITED_DIRECT_2} redirects to ${pdfDest}, which is a pdf, and camoufox_read reads pages, not files`,
    "read's own destination-refusal wording: the requested url and the destination it redirects to",
  );
  assert.equal(degraded.url, VISITED_DIRECT_2, "the refused destination is not adopted — nothing revealed where the wrapper goes");
  assert.equal(degraded.host, "read-2.test", "and the host stays the wrapper's own");
  assert.equal(degraded.content, undefined);
  assert.ok(out.text.includes(`${VISITED_DIRECT_2} redirects to ${pdfDest}`), "the pointer line carries both urls");
  for (const index of [0, 2, 3, 4]) {
    assert.notEqual(out.results[index].content, undefined, "the refusal is per-result: the neighbours still bring content");
  }
  assert.equal(fake.liveTabs().length, 0, "the tab that jumped to the file is closed");
});

test("content: a blocked host and an internal address are refused by the guard, and no tab opens at either", async (t) => {
  // The address guard is inherited by every visit; the codes are net-policy's own — `host_blocked`
  // for the caller's list, `private_network` for the internal address — and the proof the refusal is
  // pre-flight is a call log with no navigation at either url.
  const fine = "https://fine.test/page";
  const blocked = "https://no-entry.test/page";
  const internal = "http://169.254.169.254/latest/meta-data/";
  const { fake, tool } = setup(t, await u4SerpOptions(
    [{ url: fine, page: articleBody(1) }, { url: blocked }, { url: internal }],
    { config: { blockedHosts: ["no-entry.test"] } },
  ));

  const out = await tool.search({ query: U4_QUERY, content: true });

  assert.ok(out.results[0].content?.startsWith("BODY-1"), "the guard costs one result, not the call");
  assert.equal(out.results[1].visitError?.code, "host_blocked", `blockedHosts is host_blocked, not blocked_url: ${JSON.stringify(out.results[1].visitError)}`);
  assert.match(out.results[1].visitError.message, /"no-entry\.test" is listed in camoufox blockedHosts/u, "net-policy's own wording");
  assert.equal(out.results[2].visitError?.code, "private_network", "the internal address is the address rule's own code");
  assert.match(out.results[2].visitError.message, /"169\.254\.169\.254" is an internal address/u);

  const opened = openedUrls(fake);
  assert.equal(opened.includes(blocked), false, "the guard refused before the gateway was ever asked to open it");
  assert.equal(opened.includes(internal), false, "and the same for the internal address");
  assert.equal(opened.filter((url) => url === fine).length, 1, "the readable page is still visited exactly once");
  assert.deepEqual(fake.liveTabs(), []);
});

test("content: a stale SERP serving a dead url degrades that result as navigation_failed and keeps its cache line", async (t) => {
  // Coherent by construction — the SERP cache holds pointers, so a page taken away since is only
  // discovered by the visit — pinned anyway: the call succeeds, one result says `navigation_failed`,
  // and the cache line still admits how many pages it walked.
  const query = "stale-serp";
  const alive = "https://still.test/page";
  const dead = "https://gone.test/page";
  const { fake, tool } = setup(t, await u4SerpOptions(
    [{ url: alive, page: articleBody(1) }, { url: dead, page: articleBody(2) }],
    {},
    query,
  ));

  await tool.search({ query });
  // The page is taken away after the SERP was cached — the stale-SERP case itself, not a fixture
  // pretending to be one.
  fake.state.pageContents.set(dead, '- heading "403 Forbidden" [level=1]\n  - text: 403 Forbidden — nothing is here any more');

  const out = await tool.search({ query, content: true });

  assert.equal(out.fromCache, true, "the SERP answered from cache, which is how it came to vouch for a dead url");
  assert.ok(out.results[0].content?.startsWith("BODY-1"), "the call still answers with content where it could get it");
  assert.equal(out.results[1].visitError?.code, "navigation_failed", `the visit found the page gone: ${JSON.stringify(out.results[1].visitError)}`);
  assert.ok(
    fake.state.calls.some((c) => c.method === "POST" && c.path === "/tabs/open" && c.body.url === dead),
    "the dead url really was navigated to — the cache line's count must describe visits that happened",
  );
  assert.match(out.text, /^\(the results page was served from cache; 2 result\(s\) attempted\)$/mu, "the cache line keeps its attempted count");
});

test("content: an abort mid-visit propagates the aborted code, the queued visits never open, and nothing leaks", async (t) => {
  // `aborted` is the caller-cancel channel: re-thrown, never degraded. The queue's own guard is the
  // dead signal — `read` refuses to navigate on it — and each in-flight visit closes its tab through
  // its own quiet close, which must not inherit that signal (the read tool's abort posture, at the pool).
  const urls = ["a", "b", "c", "d", "e"].map((letter) => `https://abort-${letter}.test/page`);
  const skeleton = '- heading "Loading" [level=1]\n  - text: still loading';
  const controller = new AbortController();
  const { fake, tool, client } = setup(t, await u4SerpOptions(
    urls.map((url) => ({ url })),
    {
      snapshotScripts: new Map(urls.map((url) => [url, [skeleton, articleBody(url)]])),
      config: { read: { settlePollMs: 300 } },
    },
  ));

  const running = tool.search({ query: U4_QUERY, content: true, signal: controller.signal }).catch((error) => error);
  const abortTimer = setTimeout(() => controller.abort(), 60);
  const error = await running;
  clearTimeout(abortTimer);

  assert.equal(error.code, "aborted", `the cancel must propagate, not degrade — got ${JSON.stringify(error?.code ?? error)}`);
  assert.match(error.message, /cancelled while waiting for the page to render/u, "it stopped inside the settle sleep, mid-visit");

  // The three in-flight visits close through their own `finally`; give those quiet DELETEs their turn
  // before counting. A real leak never clears, so this waits out closes, not missing ones.
  for (let attempt = 0; attempt < 40 && (fake.liveTabs().length > 0 || client.openTabCount() > 0); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(fake.liveTabs(), [], "no tab survived the cancel");
  assert.equal(client.openTabCount(), 0, "and the client holds none either — the close did not inherit the dead signal");

  const serpUrl = await engineResultsUrl("google", U4_QUERY);
  assert.deepEqual(
    openedUrls(fake),
    [serpUrl, ...urls.slice(0, 3)],
    "three tabs at most were ever asked for; the queued two failed fast on the dead signal instead of opening",
  );
});

test("content: a caller aborted before a cache-answered visit is answered with aborted, not with the cached blocks", async (t) => {
  // (ocr r1) A cache-hit visit does no I/O, so nothing downstream consults the signal — without a
  // check at the visit seam, an aborted caller keeps receiving blocks it cancelled. Warm first so
  // every visit lands on the cache, then abort BEFORE the call: this is the path the mid-visit
  // abort test cannot reach, because its visits navigate.
  const { tool } = setup(t, await contentSerpFakeOptions());
  await tool.search({ query: CONTENT_QUERY, content: true });

  const controller = new AbortController();
  controller.abort();
  const error = await tool
    .search({ query: CONTENT_QUERY, content: true, signal: controller.signal })
    .catch((thrown) => thrown);
  assert.equal(
    error?.code,
    "aborted",
    `an aborted caller must be answered with aborted, not five cached blocks — got ${JSON.stringify(error?.code ?? error)}`,
  );
});

// --- cache sharing between the two tools (U5) -------------------

test("content: a visit racing a concurrent camoufox_read of the same url costs exactly one tab", async (t) => {
  // Single-flight is the whole premise of the shared cache (review C1a): pi issues parallel tool
  // calls, and a content search overlapping a read of the same url must not double-navigate it.
  // The hung open guarantees the overlap — whoever arrives second rides the first caller's in-flight
  // produce, whichever of the two got there first.
  const { fake, tool, client, config, cache } = setup(t, {
    ...(await contentSerpFakeOptions()),
    hangUrls: new Set([VISITED_DIRECT_2]),
    hangForMs: 200,
  });
  const read = readTool({ client, config, cache, userId: "u1" });

  const [search, page] = await Promise.all([
    tool.search({ query: CONTENT_QUERY, content: true }),
    read.read({ url: VISITED_DIRECT_2 }),
  ]);

  const raced = openCalls(fake).filter((c) => c.body.url === VISITED_DIRECT_2);
  assert.equal(raced.length, 1, `the visit and the read opened ${raced.length} tabs at ${VISITED_DIRECT_2} — single-flight shared nothing`);
  assert.equal(openCalls(fake).length, 6, "the SERP plus exactly the five visits — the race added no navigation anywhere");
  assert.ok(page.text.startsWith("BODY-2"), "the read got the page");
  assert.ok(search.results[1].content.startsWith("BODY-2"), "and so did the visit — one produce, two answers");
});

test("content: a repeat content search inside cache.pageMs opens nothing — not the SERP, and not one visit", async (t) => {
  // Review C1b: the second call is the case the cache exists for. The call log is pinned as a list,
  // so a re-opened SERP or a pool that navigated despite holding every page shows up as an extra
  // entry; the forwarded-note absence proves the pool itself never reached for a tab.
  const { fake, tool } = setup(t, await contentSerpFakeOptions());

  await tool.search({ query: CONTENT_QUERY, content: true });
  const afterFirst = openCalls(fake).map((c) => c.body.url);
  const serpUrl = await engineResultsUrl("google", CONTENT_QUERY);
  assert.deepEqual(afterFirst, [serpUrl, ...CONTENT_VISITED_URLS], "the first call paid the SERP plus five visits");

  const notes = [];
  const second = await tool.search({ query: CONTENT_QUERY, content: true, onProgress: (note) => notes.push(note) });

  assert.deepEqual(openCalls(fake).map((c) => c.body.url), afterFirst, "zero new opens: the SERP tab stayed cached and no visit re-navigated");
  assert.equal(second.fromCache, true);
  assert.equal(notes.some((note) => /^opening /u.test(note)), false, `the pool navigated anyway: ${JSON.stringify(notes)}`);
  assert.ok(notes.includes("reading 5 result(s)"), "it still announced the reading it did from the caches");
  for (const [index, result] of second.results.slice(0, 5).entries()) {
    assert.ok(result.content?.startsWith(`BODY-${index + 1}`), `result ${index + 1} lost its body to the cache`);
  }
});

test("content: after a wrapper visit, read(destination) hits the warm without navigating, and read(wrapper) still serves its own key", async (t) => {
  // The headline win (decision 6) through the real read path: what `warmDestination` wrote must be
  // exactly what read's cache-hit branch consumes — dated, replayable, and credited to the stored
  // destination. Both keys serve: the destination because the model asks for it, the wrapper
  // because that is what `pageCacheKey` keys on.
  const { fake, tool, client, config, cache } = setup(t, await contentSerpFakeOptions());

  const out = await tool.search({ query: CONTENT_QUERY, content: true });
  assert.equal(out.results[0].url, DEST_1, "the visit revealed the destination the follow-up will ask for");
  const opensAfterSearch = openCalls(fake).length;

  const read = readTool({ client, config, cache, userId: "u1" });
  const destination = await read.read({ url: DEST_1 });
  assert.equal(destination.fromCache, true, "the natural follow-up is a hit, not a second navigation");
  assert.equal("pageAgeMs" in destination, true, "a hit dates itself — the age story lives here, not in the block");
  assert.equal(typeof destination.pageAgeMs, "number");
  assert.equal(destination.url, DEST_1, "read's own hit branch replays the stored destination off the stored page");
  assert.ok(destination.text.startsWith("BODY-1"), "and hands back the very page the visit read");
  assert.equal(openCalls(fake).length, opensAfterSearch, "the fake's log proves the hit opened nothing");

  const wrapper = await read.read({ url: VISITED_WRAPPED_1 });
  assert.equal(wrapper.fromCache, true, "both keys carry the page");
  const warmed = cache.peek(`read:${DEST_1}:0:full`);
  assert.equal(warmed?.value?.url, DEST_1, "the copy is exactly the page of the visit it credits — warm never copies an unrelated entry");
  assert.equal(wrapper.url, DEST_1, "the wrapper key replays the destination too — it stores read's own value");
  assert.ok(wrapper.text.startsWith("BODY-1"));
  assert.equal(openCalls(fake).length, opensAfterSearch, "and that hit opened nothing either");
});

test("content: an aged repeat visit does not re-date the warm — a follow-up read tells the page's true age", async (t) => {
  // Review F1: warm-on-cache-hit would re-stamp the destination entry and make the follow-up lie.
  // A second search whose visits are all answered from the page cache must leave entry dates alone:
  // the follow-up read's age is measured from the ONE navigation the page actually had.
  const { tool, client, config, cache } = setup(t, await contentSerpFakeOptions());

  await tool.search({ query: CONTENT_QUERY, content: true });
  // Stage the clock just short of the page TTL: entries are alive, and any re-set would date the
  // destination copy HERE, collapsing the follow-up's age to zero.
  stageClock(t, Date.now() + config.cache.pageMs - 60_000);
  const second = await tool.search({ query: CONTENT_QUERY, content: true });
  assert.equal(second.fromCache, true, "the second call is the cache-answered one the warm must not touch");

  const read = readTool({ client, config, cache, userId: "u1" });
  const destination = await read.read({ url: DEST_1 });
  assert.equal(destination.fromCache, true, "still a hit — the entry was kept, not rewritten-away");
  assert.ok(
    destination.pageAgeMs >= config.cache.pageMs - 60_000,
    `the cache-hit visit re-dated the warm: age ${destination.pageAgeMs}ms, expected at least ${config.cache.pageMs - 60_000}ms`,
  );
});

test("content: a thin visit and a walled visit store nothing under the wrapper key or the destination key", async (t) => {
  // The store rule is `read`'s `storable`, and search's second write may not out-run it: a skeleton
  // or a wall earns neither key. Pinned through the search path — peek proves the absence, and the
  // follow-up reads prove it is real absence by having to navigate.
  const query = "warm-nothing";
  const wrapperThin = "https://www.google.com/goto?url=CT1";
  const thinDest = "https://thin-dest.test/page";
  const wrapperWall = "https://www.google.com/goto?url=CW1";
  const wallDest = "https://wall-dest.test/page";
  const skeleton = '- heading "Loading" [level=1]\n  - text: still loading';
  const serpUrl = await engineResultsUrl("google", query);
  const serp = [wrapperThin, wrapperWall]
    .map((url, index) => `- link "Nope ${index + 1}" [e${index + 2}]:\n  - /url: ${url}\n  - text: the one that never stored`)
    .join("\n");
  const { fake, tool, client, config, cache } = setup(t, {
    pageContents: new Map([
      [serpUrl, serp],
      [wallDest, U4_CONSENT],
      [thinDest, articleBody("never-served")],
    ]),
    snapshotScripts: new Map([[thinDest, [skeleton]]]),
    redirects: new Map([
      [wrapperThin, thinDest],
      [wrapperWall, wallDest],
    ]),
    config: { read: { waitForSettleMs: 60, settlePollMs: 20 } },
  });
  const key = (url) => `read:${new URL(url).href}:0:full`;

  const out = await tool.search({ query, content: true });

  assert.equal(out.results[0].contentThin, true, "the thin visit still answered, disclosed — it just earns no entry");
  assert.equal(out.results[1].visitError?.code, "consent_wall", "the walled visit degraded on read's own code");
  for (const url of [wrapperThin, thinDest, wrapperWall, wallDest]) {
    assert.equal(cache.peek(key(url)), undefined, `${url} was stored under a key — a skeleton or a wall cannot be a cached page`);
  }

  const read = readTool({ client, config, cache, userId: "u1" });
  const thinOpensBefore = openCalls(fake).filter((c) => c.body.url === thinDest).length;
  const thinAgain = await read.read({ url: thinDest });
  assert.equal(thinAgain.fromCache, undefined, "the follow-up read found no entry to serve and had to navigate");
  assert.equal(
    openCalls(fake).filter((c) => c.body.url === thinDest).length,
    thinOpensBefore + 1,
    "and the fake's log shows that navigation",
  );

  const wallOpensBefore = openCalls(fake).filter((c) => c.body.url === wallDest).length;
  const wallAgain = await read.read({ url: wallDest }).catch((error) => error);
  assert.equal(wallAgain.code, "consent_wall", "the wall is classified again — nothing cached it to skip that");
  assert.equal(
    openCalls(fake).filter((c) => c.body.url === wallDest).length,
    wallOpensBefore + 1,
    "and the refused read still paid for the navigation the cache did not spare",
  );
});

test("content: blocks answered from the page cache carry no age claim, while the follow-up read dates itself", async (t) => {
  // Decision 8: a shared hit cannot vouch for when its page was fetched, so the block stays silent
  // about age and freshness — the SERP line is carved out because decision 8 scoped its wording,
  // and everything else in the rendered answer must make no such claim. The read is the other side
  // of the pin: there the age is owed, and it is paid.
  const { fake, tool, client, config, cache } = setup(t, await contentSerpFakeOptions());

  await tool.search({ query: CONTENT_QUERY, content: true });
  const cached = await tool.search({ query: CONTENT_QUERY, content: true });

  assert.equal(cached.fromCache, true, "the SERP answered from cache — the visits below rode the page caches");
  for (const result of cached.results.slice(0, 5)) {
    assert.equal(typeof result.content, "string", "every block under examination really is a cache answer");
  }
  const body = cached.text.replace(/^\(the results page was served from cache; \d+ result\(s\) attempted\)$/mu, "");
  for (const claim of [/from cache/iu, /fresh/iu, /\bage\b/iu, /pageAgeMs/u, /this copy is/u, /not re-fetched/u, /stale/iu, /fromCache/u]) {
    assert.equal(claim.test(body), false, `the answer claimed ${claim} — a shared hit cannot vouch for fetch time`);
  }

  const read = readTool({ client, config, cache, userId: "u1" });
  const followUp = await read.read({ url: VISITED_DIRECT_2 });
  assert.equal(followUp.fromCache, true, "the same page on the read path is named a cache answer");
  assert.equal(typeof followUp.pageAgeMs, "number", "and it carries the age the block was forbidden to invent");
});

test("content: a full content cycle leaves the retired url: cache namespace without a writer", async (t) => {
  // The resolve path stored `{ url, resolved, resolveError }` under `url:${wrapper}` — a namespace
  // that died with it (decision 10). The Cache interface cannot enumerate keys, so the honest
  // assertion is to peek the exact keys the old writer used and show absence against a cache that
  // is provably not empty: the same cycle's read: keys are there, the url: keys are not.
  const { tool, cache } = setup(t, await contentSerpFakeOptions());

  const out = await tool.search({ query: CONTENT_QUERY, content: true });

  assert.equal(out.content, true, "the cycle really was a content one — an empty cache here would prove nothing");
  const pageKey = (url) => `read:${new URL(url).href}:0:full`;
  assert.notEqual(cache.peek(pageKey(DEST_1)), undefined, "the cache is not empty — the page namespace has its entries");
  for (const url of [...CONTENT_VISITED_URLS, DEST_1, DEST_3, POINTER_WRAPPER_6]) {
    assert.equal(cache.peek(`url:${url}`), undefined, `a writer returned for url:${url} — the resolve namespace is retired`);
  }
});
