import "./helpers/fetch_guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { withFakeGateway, opens } from "./helpers/fake_gateway.mjs";
import { stageClock } from "./helpers/clock.mjs";
import { testConfig } from "./helpers/config.mjs";
import { createGatewayClient } from "../src/gateway.ts";
import { createCache } from "../src/cache.ts";
import { readTool, REGION_EXPRESSION, REGION_MAX_TEXT_FACTOR } from "../src/tools/read.ts";
import { NON_HTML_SUFFIXES } from "../src/config.ts";
import { createExtension } from "../src/extension.ts";
import { STABLE_ROUNDS } from "../src/settle.ts";
import { assertHostAllowed, urlPolicyFromConfig } from "../src/net-policy.ts";

const BASE = "http://gateway.test:9377";

function setup(t, options = {}) {
  const fake = withFakeGateway(t, options);
  const config = testConfig({
    gatewayUrl: BASE,
    blockedHosts: options.blockedHosts ?? [],
    timeoutMs: 2000,
    ...(options.config ?? {}),
  });
  // Wired the way the extension wires it, so the client's own policy is exercised too.
  const client = createGatewayClient({
    baseUrl: BASE,
    timeoutMs: 2000,
    urlPolicy: urlPolicyFromConfig(config),
    ...(options.client ?? {}),
  });
  // A cache per test, the way each pi session gets its own: page caching must not leak between
  // cases, and the caching cases below need the handle to assert against.
  const cache = createCache();
  return { fake, client, config, cache, tool: readTool({ client, config, cache, userId: "u1" }) };
}

test("returns page text and the url we actually ended up on", async (t) => {
  const finalUrl = "https://final.test/report";
  const { tool } = setup(t, { redirects: new Map([["https://news.test/r/1", finalUrl]]) });

  const out = await tool.read({ url: "https://news.test/r/1" });

  assert.equal(out.url, finalUrl, "redirects must be reported, not the url we asked for");
  assert.match(out.text, /Page: https:\/\/final\.test\/report/u);
  assert.equal(out.truncated, false);
});

test("reports the destination when reading a google redirect wrapper", async (t) => {
  const { tool } = setup(t);

  const out = await tool.read({ url: "https://www.google.com/goto?url=CAESXQHrOzAV" });

  assert.equal(out.url, "https://github.com/daijro/camoufox");
});

test("the default read of a large page stays inside 12,000 chars and says how to continue", async (t) => {
  const { tool } = setup(t, { pageContents: new Map([["https://big.test/", "x".repeat(50_000)]]) });

  const out = await tool.read({ url: "https://big.test/" });

  assert.ok(out.text.length <= 12_000, `got ${out.text.length} chars`);
  assert.equal(out.truncated, true);
  assert.equal(out.totalChars, 50_000);
  assert.equal(out.nextOffset, 12_000);
});

test("maxChars overrides the default budget", async (t) => {
  const { tool } = setup(t, { pageContents: new Map([["https://big.test/", "y".repeat(50_000)]]) });

  const out = await tool.read({ url: "https://big.test/", maxChars: 100 });

  assert.equal(out.text.length, 100);
  assert.equal(out.nextOffset, 100);
});

test("a maxChars past read.maxCharsCeiling is capped, and the outcome names what did it", async (t) => {
  const ceiling = testConfig().read.maxCharsCeiling;
  // `snapshotLimit` is the fake's own window (20 000 by default), not a gateway contract: left at the
  // default it would be the thing that bound this reply, and the assertion would pass for a reason.
  const { tool } = setup(t, {
    pageContents: new Map([["https://huge.test/", "h".repeat(ceiling * 5)]]),
    snapshotLimit: ceiling * 5,
  });

  const out = await tool.read({ url: "https://huge.test/", maxChars: ceiling * 10 });

  assert.equal(out.text.length, ceiling, "the ceiling sized the reply, not the request");
  assert.equal(out.cappedAt, ceiling, "and the outcome says so, because `truncated` alone cannot tell the two apart");
  assert.equal(out.truncated, true, "there is more of the page, which is what `cappedAt` explains");
  assert.equal(out.nextOffset, ceiling, "the way on is the offset, not a bigger number");

  // A request inside the ceiling is not a capped one: the field has to mean "policy intervened", not
  // "this call mentioned maxChars".
  const under = await tool.read({ url: "https://huge.test/", maxChars: 100 });
  assert.equal(under.cappedAt, undefined, `got ${under.cappedAt}`);
  assert.equal(under.text.length, 100, "and the requested budget still wins below the ceiling");
});

/**
 * The ceiling compared numbers, and one value has no order: `NaN` is not above the ceiling, so the cap
 * was skipped and the whole page came back — with `truncated: false` on it, because nothing had cut it.
 *
 * Not academic. There is no request validation anywhere in this repo (the TypeBox schemas describe, they
 * do not check), so `maxChars: "1,000"` — a model formatting a thousands separator — reaches the
 * arithmetic as `Number("1,000")`, which is that same unordered value. Measured against a 50 000-char
 * page, with a 40 000 ceiling, before the guard existed: `"abc"`, `"1,000"`, `"10k"` and `{}` each
 * returned all 50 000 characters.
 *
 * So this refuses anything the ceiling cannot size, rather than clamping harder. A caller that meant
 * 1000 and wrote `"1,000"` is not asking for 40 000, and silently serving the maximum a caller never
 * requested is the same failure this test exists to prevent, pointed the other way.
 */
test("a maxChars the ceiling cannot size is refused, not served uncapped", async (t) => {
  const ceiling = testConfig().read.maxCharsCeiling;
  const { fake, tool } = setup(t, {
    pageContents: new Map([["https://huge.test/", "h".repeat(ceiling * 5)]]),
    snapshotLimit: ceiling * 5,
  });

  // Each of these used to return the *entire* page, uncapped and undisclosed.
  for (const maxChars of [NaN, "abc", "1,000", "10k", {}, []]) {
    await assert.rejects(
      () => tool.read({ url: "https://huge.test/", maxChars }),
      (error) => {
        assert.equal(error.code, "unsupported", `${label(maxChars)} was accepted as a budget`);
        assert.match(error.message, /maxChars/u, "and it says which argument to fix, not just that one was wrong");
        return true;
      },
      label(maxChars),
    );
  }

  // The guard's placement is the claim, not its predicate: below `navigate()` every assertion above
  // still passes, and the page has been fetched and put in front of the model by the time the refusal
  // says it should not have been. Counted by route rather than "no calls at all", so the assertion is
  // about the two calls that would be the defect, not about a total something else could satisfy.
  assert.equal(
    fake.state.calls.filter((c) => c.path === "/tabs/open").length,
    0,
    "neither tab was opened, not even to be refused",
  );
  assert.equal(
    fake.state.calls.filter((c) => c.path.endsWith("/snapshot")).length,
    0,
    "and no page was read in order to say it would not be read",
  );
});

/**
 * The other direction, same cause: `Math.max(1, maxChars)` turned a nonsense ask into exactly one
 * character, and `truncated: true` made it read as ordinary paging. A caller asked for nothing
 * sensible and was told to continue with `offset`.
 */
test("a maxChars below one is refused rather than quietly served as a single character", async (t) => {
  const { tool } = setup(t);

  for (const maxChars of [0, -5, 0.5, true]) {
    await assert.rejects(
      () => tool.read({ url: "https://example.test/article", maxChars }),
      (error) => {
        assert.equal(error.code, "unsupported", `${label(maxChars)} slipped past the floor`);
        return true;
      },
      label(maxChars),
    );
  }

  // Refusing is only right because a real ask is cheap to see. One character has to stay legal.
  const one = await tool.read({ url: "https://example.test/article", maxChars: 1 });
  assert.equal(one.text.length > 0, true, "the smallest legal budget still reads");
});

test("a maxChars of Infinity is refused, because no special case gets to survive this", async (t) => {
  // `JSON.parse("1e999")` is `Infinity`, so this one is reachable from a model that meant something
  // else. It used to come back capped-and-disclosed, which is a correct answer to a question nobody
  // asked — and every value carved out as "fine, actually" is another one to get wrong later.
  const { tool } = setup(t, {
    pageContents: new Map([["https://huge.test/", "h".repeat(50_000)]]),
    snapshotLimit: 50_000,
  });

  await assert.rejects(
    () => tool.read({ url: "https://huge.test/", maxChars: Infinity }),
    (error) => {
      assert.equal(error.code, "unsupported");
      return true;
    },
  );
});

/**
 * The guard measured the *asked* value and returned early when it was absent, so the default it silently
 * fell back to was never measured — and a bad `read.defaultMaxChars` is the same fail-open this branch
 * exists for, reached from the config instead of the call. Measured against the 50 000-char page this
 * file's other guards use: `NaN` there returned all 50 000 characters with `truncated: false`, and `0.5`
 * returned the single character `-` with `truncated: true`.
 *
 * Refusing the *effective* budget is what `src/tools/search.ts` already does for `n`, for the same
 * reason: a hand-built config reaches the tool without passing through the validator.
 */
test("a bad read.defaultMaxChars is refused too, because the guard measures what is actually spent", async (t) => {
  const { tool } = setup(t, {
    config: { read: { defaultMaxChars: NaN } },
    pageContents: new Map([["https://huge.test/", "h".repeat(50_000)]]),
    snapshotLimit: 50_000,
  });

  const error = await tool.read({ url: "https://huge.test/" }).catch((e) => e);

  assert.equal(error.code, "unsupported", "a default the ceiling cannot order is not a budget");
  assert.match(error.message, /^"read\.defaultMaxChars" must be/u, "and it names the key at fault, not a param nobody passed");
  // The remedy has to move with the blame. The param branch says "omit it", which is only safe advice
  // once the default is checked too — and is nonsense here, where the caller already omitted it.
  assert.equal(/omit it/u.test(error.message), false, `advice nobody can follow: ${error.message}`);
});

test("a fractional read.defaultMaxChars is refused, not spent as a single character", async (t) => {
  const { tool } = setup(t, { config: { read: { defaultMaxChars: 0.5 } } });

  const error = await tool.read({ url: "https://example.test/article" }).catch((e) => e);

  assert.equal(error.code, "unsupported", "0.5 used to come back as one character and `truncated: true`");
  assert.match(error.message, /^"read\.defaultMaxChars"/u);
});

test("an asked-for maxChars is blamed as the param, not as the config key that was fine", async (t) => {
  const { tool } = setup(t);

  const error = await tool.read({ url: "https://example.test/article", maxChars: "1,000" }).catch((e) => e);

  assert.match(error.message, /^"maxChars" must be/u, `blamed the wrong thing: ${error.message}`);
  assert.equal(/read\.defaultMaxChars" must be/u.test(error.message), false, "the default is not at fault here");
  assert.match(error.message, /omit it for your read\.defaultMaxChars$/u, "and the advice is the followable kind");
});

/**
 * The refusal is not swallowed — it goes into `content[0].text`, which is the model's context window,
 * the one thing this guard exists to bound. An unbounded echo printed all 5 002 characters of the value
 * it was refusing, which is the defect with a `code: unsupported` on it.
 */
test("the refused value is printed bounded, because the refusal goes where the page was going", async (t) => {
  const { tool } = setup(t);
  const long = "x".repeat(5_000);

  const error = await tool.read({ url: "https://example.test/article", maxChars: long }).catch((e) => e);

  assert.equal(error.code, "unsupported");
  assert.ok(error.message.length < 200, `the refusal itself was ${error.message.length} chars of context`);
  assert.ok(error.message.includes(`"${"x".repeat(50)}`), "it still shows the start, so a caller recognises their own value");
  assert.equal(error.message.includes("x".repeat(200)), false, "but it does not carry the value");
  const withheld = error.message.match(/\((\d+) chars\)/u);
  assert.ok(withheld, "and says how much it withheld");
  assert.equal(Number(withheld[1]), JSON.stringify(long).length, "the length it clipped, so the value is still identifiable");
});

test("the schema refusal prints through the same bounded printer", async (t) => {
  // Two printers for one job diverged once already: this one was bounded and `describeArgument` was
  // not. Routed through the shared one, so the bound is one rule rather than two.
  const { tool } = setup(t);

  const error = await tool.read({
    url: "https://example.test/article",
    schema: { type: "s".repeat(5_000), properties: { title: { "x-ref": "e1" } } },
  }).catch((e) => e);

  assert.equal(error.code, "unsupported");
  assert.ok(error.message.length < 250, `the schema refusal was ${error.message.length} chars`);
  assert.match(error.message, /\(5002 chars\)/u, "and the type it refused is clipped, with its length named");
});

/** A value, printed the way a reader would want it in a failing assertion — `"1,000"` vs `1000`. */
function label(value) {
  return typeof value === "string" ? JSON.stringify(value) : `${typeof value}:${String(value)}`;
}

/**
 * The same mechanism, one line away: `params.offset` goes unguarded into `(options.offset ?? 0) +
 * sliced.length`, and `??` defaults nothing while `+` concatenates anything. Measured through the repo's
 * own fake gateway, on a page wide enough that we do the cutting:
 *
 * | `offset` as sent | `nextOffset` out | type     |
 * | ---              | ---              | ---      |
 * | `NaN`            | `NaN`            | number   |
 * | `"100"`          | `"100100"`       | string   |
 * | `"abc"`          | `"abc100"`       | string   |
 * | `-5`             | `95`             | number   |
 * | `12.5`           | `112.5`          | number   |
 *
 * Both consequences are reachable. `src/extension.ts` renders `[continue with offset=…]` straight to the
 * model, so `"100"` becomes an instruction to resume 100 100 characters into a 30 000-char page — a
 * navigation, for an empty page. And `src/camoufox-gateway.ts` copies the value into
 * `structuredContent.nextOffset`, declared `Type.Union([Type.Number(), Type.Null()])`: a typed caller
 * received a string, and `NaN` serialized out of JSON as `null` — "nothing left", from a call whose
 * prose said there was.
 */
test("an offset that cannot be counted is refused, not concatenated into the answer", async (t) => {
  const { tool } = setup(t, { pageContents: new Map([["https://big.test/", "z".repeat(30_000)]]) });

  for (const offset of [NaN, "100", "abc", -5, 12.5]) {
    await assert.rejects(
      () => tool.read({ url: "https://big.test/", maxChars: 100, offset }),
      (error) => {
        assert.equal(error.code, "unsupported", `${label(offset)} was accepted as an offset`);
        assert.match(error.message, /^"offset"/u, "and it names the argument at fault, not the budget");
        return true;
      },
      label(offset),
    );
  }
});

test("offset 0 is legal, because that is where a page starts", async (t) => {
  // The floor is the whole difference between this and `maxChars`, so it is the case a reused `< 1`
  // would break — and the guard refusing it would be a read that cannot ask for the first screen.
  const { tool } = setup(t, { pageContents: new Map([["https://big.test/", "z".repeat(30_000)]]) });

  const out = await tool.read({ url: "https://big.test/", maxChars: 100, offset: 0 });

  assert.equal(out.text.length, 100);
  assert.equal(out.nextOffset, 100, "and the way on is still a number");
});

test("offset continues where the last read stopped", async (t) => {
  const { fake, tool } = setup(t, {
    pageContents: new Map([["https://big.test/", "z".repeat(30_000)]]),
  });

  const first = await tool.read({ url: "https://big.test/", maxChars: 10_000 });
  const second = await tool.read({ url: "https://big.test/", maxChars: 10_000, offset: first.nextOffset });

  const snapCall = fake.state.calls.filter((c) => c.path.includes("/snapshot")).at(-1);
  assert.match(snapCall.path, /offset=10000/u, "the offset goes to the gateway, not our own slicing");
  assert.equal(second.truncated, true);
});

test("the schema path snapshots first, then extracts", async (t) => {
  const { fake, tool } = setup(t);

  const out = await tool.read({
    url: "https://example.test/article",
    schema: { type: "object", properties: { title: { type: "string", "x-ref": "e1" } } },
  });

  assert.deepEqual(out.extracted, { title: "value-for-title" });
  const order = fake.state.calls
    .filter((c) => c.path.includes("/snapshot") || c.path.includes("/extract"))
    .map((c) => c.path.split("/").pop().split("?")[0]);
  assert.deepEqual(order, ["snapshot", "extract"], "extract needs refs from the snapshot that precedes it");
});

test("no matching refs is an explicit empty, not a silent null", async (t) => {
  const { tool } = setup(t);

  const error = await tool
    .read({ url: "https://example.test/article", schema: { type: "object", properties: { nope: { type: "string", "x-ref": "e999" } } } })
    .catch((e) => e);

  assert.equal(error.code, "extraction_empty");
});

test("a schema that cannot extract anything is refused before the page is fetched", async (t) => {
  const { fake, tool } = setup(t);

  // Each of these is a typo, not a question the gateway can answer. Run through it anyway and the
  // answer came back as `extraction_empty` — the gateway finding nothing, when the schema was the
  // part that could not be answered — and only after a whole navigation.
  const typos = [
    { type: "object", properties: { title: { type: "string" } } },
    { type: "object", properties: { title: { type: "string", ref: "e1" } } },
    { type: "object", properties: { title: { type: "string", "x-ref": "" } } },
    { type: "object", properties: { title: "e1" } },
    // Partly annotated is the same fault, not a partial answer: honouring the half that did carry a ref
    // would report a `title` and no `subtitle`, which reads as a page with no subtitle.
    { type: "object", properties: { title: { type: "string", "x-ref": "e1" }, subtitle: { type: "string" } } },
    { type: "object", properties: {} },
    { type: "object" },
    // Not redundant with the empty map above: a non-empty array has keys (`"0"`, `"1"`), so a
    // predicate that let arrays through would accept this and post a schema whose properties are
    // numbered. This is what pins `isRecord`'s `!Array.isArray`.
    { type: "object", properties: [{ type: "string", "x-ref": "e1" }] },
  ];

  for (const schema of typos) {
    const error = await tool.read({ url: "https://example.test/article", schema }).catch((e) => e);

    assert.equal(error.code, "unsupported", `${JSON.stringify(schema)} is bad input, not an empty extraction`);
    assert.match(error.message, /x-ref/u, "the message names the key the typo is about");
  }

  // Counted, not inferred from "no calls at all": the liveness probe is allowed to have dialled.
  assert.equal(fake.state.calls.filter((c) => c.path === "/tabs/open").length, 0, "a refused schema must not open a tab");
  assert.equal(fake.state.calls.filter((c) => c.path.endsWith("/extract")).length, 0, "nor be handed to the extractor");
});

test("a schema whose type is not \"object\" is refused on the same pre-navigation path", async (t) => {
  const { fake, tool } = setup(t);

  // The other half of the recorded contract: `/extract` requires `type` and constrains it to
  // `"object"`, so these are requests the gateway would 400 — and a 400 it answers with is a
  // `gateway_error`, after a tab, a settle loop and a close. The natural way to make the first typo is
  // to assume `type: "object"` is implied by there being `properties`.
  const wrongType = [
    [{ properties: { title: { type: "string", "x-ref": "e1" } } }, "null"],
    [{ type: "string", properties: { title: { type: "string", "x-ref": "e1" } } }, '"string"'],
    [{ type: ["object"], properties: { title: { type: "string", "x-ref": "e1" } } }, '["object"]'],
  ];

  for (const [schema, got] of wrongType) {
    const error = await tool.read({ url: "https://example.test/article", schema }).catch((e) => e);

    assert.equal(error.code, "unsupported", `${JSON.stringify(schema)} is bad input`);
    assert.match(error.message, /"type" must be "object"/u, "the message names the key that is wrong");
    assert.ok(error.message.includes(got), `and quotes what it found, not a fixed word: ${error.message}`);
    assert.equal(/x-ref/u.test(error.message), false, "and does not blame refs, which are fine in these schemas");
  }

  assert.equal(fake.state.calls.filter((c) => c.path === "/tabs/open").length, 0, "refused without opening a tab");
});

test("refuses non-http schemes before touching the gateway", async (t) => {
  const { fake, tool } = setup(t);

  const error = await tool.read({ url: "file:///etc/passwd" }).catch((e) => e);

  assert.equal(error.code, "blocked_url");
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0);
});

test("classifies a pdf url before the gateway is touched", async (t) => {
  const { fake, tool } = setup(t);

  const error = await tool.read({ url: "https://example.test/whitepaper.pdf" }).catch((e) => e);

  assert.equal(error.code, "non_html_resource");
  assert.ok(error instanceof Error, "a refusal, not a result wearing an error's clothes");
  assert.match(error.message, /whitepaper\.pdf/u, "the message names the url that was refused");
  assert.match(error.message, /pdf/u, "and the suffix it matched on");
  assert.match(error.message, /reads pages/u, "and says what this tool does instead");
  assert.equal(error.retryable, false, "a url does not become a page by asking again");
  assert.deepEqual(error.details, { url: "https://example.test/whitepaper.pdf", suffix: "pdf" });
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0, "classified from the url alone, no tab and no settle burn");
});

test("every suffix in the vocabulary classifies, the whole vocabulary", async (t) => {
  // The list is closed and model-invisible, so the pin is the list itself: a suffix added to
  // `NON_HTML_SUFFIXES` must classify here, and the loop says which one was matched, not just that
  // something was.
  const { fake, tool } = setup(t);

  for (const suffix of NON_HTML_SUFFIXES) {
    const url = `https://example.test/resource.${suffix}`;
    const error = await tool.read({ url }).catch((e) => e);
    assert.equal(error.code, "non_html_resource", `${url} names a file a browser downloads`);
    assert.equal(error.details?.suffix, suffix, "the refusal names the suffix it matched");
  }

  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0, "none of them opened a tab");
});

test("case and a query or hash do not hide the suffix", async (t) => {
  const { fake, tool } = setup(t);

  for (const url of [
    "https://example.test/Whitepaper.PDF",
    "https://example.test/whitepaper.pdf?v=2",
    "https://example.test/whitepaper.pdf#page=3",
    "https://example.test/whitepaper.PDF?x=1#p",
  ]) {
    const error = await tool.read({ url }).catch((e) => e);
    assert.equal(error.code, "non_html_resource", `${url} still names a pdf`);
    assert.equal(error.details?.suffix, "pdf");
  }

  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0);
});

test("a trailing slash, an encoded dot and a path parameter do not hide the suffix", async (t) => {
  // Three shapes that read as no-suffix to a naive last-segment rule: a trailing slash leaves an
  // empty segment, `URL` does not percent-decode pathnames (the `%2e` decoding `net-policy.ts` notes
  // is host-only), and a path parameter makes the suffix read as `pdf;v=2`. The classifier decodes
  // once — what the server sees — and cuts the parameter before the dot rule.
  const { fake, tool } = setup(t);

  for (const url of [
    "https://example.test/whitepaper.pdf/",
    "https://example.test/whitepaper%2Epdf",
    "https://example.test/whitepaper.pdf;v=2",
  ]) {
    const error = await tool.read({ url }).catch((e) => e);
    assert.equal(error.code, "non_html_resource", `${url} still names a pdf`);
    assert.equal(error.details?.suffix, "pdf", `${url} matched on the decoded suffix`);
  }

  // A malformed escape makes `decodeURIComponent` throw. The raw segment is matched instead — the
  // check may be confused, but it may never be skipped.
  const malformed = await tool.read({ url: "https://example.test/whitepaper%.pdf" }).catch((e) => e);
  assert.equal(malformed.code, "non_html_resource", "a malformed escape does not skip the check");
  assert.equal(malformed.details?.suffix, "pdf");

  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0, "and none of them opened a tab");
});

test("a redirect to a file is refused at the destination, before the settle budget is spent", async (t) => {
  // The expensive miss the request-url check cannot see: a wrapper that lands on `report.pdf`. The
  // resolved destination is in hand from `openTab` — checking it there is what keeps this from paying
  // the whole settle poll before the wrong `empty_page`. Mirrors the settle assertion of the wall test.
  const { fake, tool } = setup(t, {
    redirects: new Map([["https://x.test/download", "https://x.test/report.pdf"]]),
    config: { read: { settlePollMs: 10 } },
  });

  const error = await tool.read({ url: "https://x.test/download" }).catch((e) => e);

  assert.equal(error.code, "non_html_resource", "the destination classifies even though the request url did not");
  assert.equal(error.details.url, "https://x.test/report.pdf", "details name the destination that was classified");
  assert.equal(error.details.suffix, "pdf");
  assert.equal(error.details.requested, "https://x.test/download", "and the url the caller actually sent");
  assert.match(error.message, /x\.test\/download/u, "the message names both urls — provenance stays honest");
  assert.match(error.message, /redirects to/u, "and says which one is which");
  assert.doesNotMatch(
    error.message,
    /tab was closed/u,
    "the throw rides the unwind and the close is best-effort, so the prose cannot claim it succeeded — the DELETE count above is the fact",
  );
  assert.equal(fake.state.calls.filter((c) => c.path.includes("/snapshot")).length, 0, "no settle poll was spent on a file");
  assert.equal(fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open").length, 1, "one tab, opened and refused");
  assert.equal(
    fake.state.calls.filter((c) => c.method === "DELETE" && c.path.startsWith("/tabs/")).length,
    1,
    "and the tab was closed — the throw rides the finally",
  );
});

test("a page that moves to a file after the tab opened is refused, and nothing is stored", async (t) => {
  // The `redirectAfterOpen` race the host guard's own test mirrors: `openTab` hands back the url we
  // asked for and only `/snapshot` reports the move, so the classifier beside the wall check is the
  // only one that ever sees this destination. The page is the thick default on purpose — it passes
  // `storable`, so nothing but that assertion can keep a suffix-bearing entry out of the cache.
  const { fake, tool } = setup(t, {
    redirectAfterOpen: new Map([["https://x.test/download", "https://x.test/report.pdf"]]),
  });

  const error = await tool.read({ url: "https://x.test/download" }).catch((e) => e);

  assert.equal(error.code, "non_html_resource", "the destination classifies even though the open did not");
  assert.deepEqual(
    error.details,
    { url: "https://x.test/report.pdf", suffix: "pdf", requested: "https://x.test/download" },
    "details name the destination, the suffix and the url the caller sent",
  );
  assert.equal(
    fake.state.calls.filter((c) => c.method === "DELETE" && c.path.startsWith("/tabs/")).length,
    1,
    "and the tab was closed — the DELETE count is the fact, not the prose",
  );

  // Nothing was cached: the second read pays for the gateway again instead of replaying the first.
  const second = await tool.read({ url: "https://x.test/download" }).catch((e) => e);
  assert.equal(second.code, "non_html_resource", "the second read is refused the same way");
  assert.equal(opens(fake), 2, "the second read hit the gateway again — the first write site never ran");
});

test("a stored page whose destination names a file is refused on the cache hit", async (t) => {
  // A stored value is not credible about its own kind — the guard that re-runs the address policy on
  // a hit re-runs the classifier too, the same defensive posture and for the same reason. Direct
  // `cache.set` is this suite's idiom for placing an entry by hand; since `navigate` classifies the
  // settle snapshot no read path produces such an entry any more, which is what makes the re-check
  // defensive rather than load-bearing.
  const { fake, tool, cache } = setup(t);
  cache.set(
    "read:https://x.test/download:0:full",
    { url: "https://x.test/report.pdf", text: "a stored file", refsCount: 0, truncated: false, totalChars: 10, hasMore: false, nextOffset: 10 },
    10 * 60 * 1000,
  );

  const error = await tool.read({ url: "https://x.test/download" }).catch((e) => e);

  assert.equal(error.code, "non_html_resource", "the stored destination classifies on the strength of nothing but itself");
  assert.equal(error.details.url, "https://x.test/report.pdf");
  assert.equal(error.details.suffix, "pdf");
  assert.equal(
    error.details.requested,
    "https://x.test/download",
    "the refusal carries the url the caller sent, the provenance the redirect throw already carried",
  );
  assert.match(error.message, /x\.test\/download/u, "the message names the caller's url, not only the stored one");
  assert.match(error.message, /has a stored page at/u, "and says where the refused destination came from");
  assert.doesNotMatch(error.message, /redirects to/u, "a cache peek has no tab, so it cannot claim a redirect");
  assert.doesNotMatch(error.message, /the tab/u, "and claims nothing a tab did");
  assert.match(error.message, /nothing was opened/u, "the honest cost of this refusal");
  assert.equal(opens(fake), 0, "a refused cache hit never falls through to a navigation");
});

test("a host that names a file is still a host, and it reads", async (t) => {
  // The suffix is a claim about the url's path and nothing else — `https://download.zip` is a host,
  // and refusing it would refuse every page served from it.
  const { tool } = setup(t);

  const url = "https://download.zip";
  const out = await tool.read({ url }).catch((e) => e);
  assert.equal(out.code, undefined, `${url} must not be refused: ${out.message}`);
  assert.ok(out.text.includes("Page: https://download.zip"), "the host reads, it is not refused");
});

test("a last segment that is only a dotfile still classifies", async (t) => {
  // The dot rule is lastIndexOf, so a bare `.pdf` has `pdf` after its dot — the segment rule holds
  // for a hidden file the same way it does for `whitepaper.pdf`.
  const { fake, tool } = setup(t);

  const error = await tool.read({ url: "https://example.test/.pdf" }).catch((e) => e);
  assert.equal(error.code, "non_html_resource", "a bare .pdf names a file too");
  assert.equal(error.details?.suffix, "pdf");
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0);
});

test("a directory named pdf and the formats a browser renders as text all read", async (t) => {
  // The two ways the classifier must stay quiet: a last segment with no dot is a directory, and a
  // directly-served text document snapshots as readable text today — refusing it would turn a
  // working read into a refusal. The last two are the boundary of the Unit-1 normalizations: a `.pdf`
  // that is only a middle segment, and a near-miss suffix — both read.
  const { fake, tool } = setup(t);

  for (const url of [
    "https://example.test/pdf",
    "https://docs.example.test/pdf/report",
    "https://example.test/whitepaper.pdf.txt",
    "https://example.test/data.csv",
    "https://example.test/feed.json",
    "https://example.test/notes.txt",
    "https://example.test/readme.md",
    "https://example.test/sitemap.xml",
    "https://example.test/report.pdf.html",
    "https://example.test/whitepaper.pdfx",
  ]) {
    // Guarded, so a false refusal fails by name instead of as "Cannot read properties of undefined".
    const out = await tool.read({ url }).catch((e) => e);
    assert.equal(out.code, undefined, `${url} must not be refused: ${out.message}`);
    assert.ok(out.text.includes(`Page: ${url}`), `${url} is read, not refused`);
  }

  assert.ok(fake.state.calls.some((c) => c.path === "/tabs/open"), "and these really went to the gateway");
});

test("blockedHosts is enforced client-side because the gateway has no policy", async (t) => {
  const { fake, tool } = setup(t, { blockedHosts: ["internal.test", "*.corp.test"] });

  for (const url of ["http://internal.test/admin", "https://db.corp.test/x"]) {
    const error = await tool.read({ url }).catch((e) => e);
    assert.equal(error.code, "host_blocked", `${url} should have been blocked`);
  }
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0);
});

test("does not block a host that merely ends with the blocked label", async () => {
  assert.doesNotThrow(() => assertHostAllowed("https://notinternal.test/x", ["internal.test"]));
});

test("a wall is reported instead of an empty page", async (t) => {
  const { tool } = setup(t, {
    pageContents: new Map([["https://news.test/wall", '- main:\n  - heading "Before you continue to Google" [level=1]']]),
  });

  const error = await tool.read({ url: "https://news.test/wall" }).catch((e) => e);

  assert.equal(error.code, "consent_wall");
});

test("a 403-style page comes back as a readable failure", async (t) => {
  const { tool } = setup(t, {
    pageContents: new Map([["https://denied.test/", "- heading\n- paragraph:\n  - text: 403 Forbidden"]]),
  });

  const error = await tool.read({ url: "https://denied.test/" }).catch((e) => e);
  assert.equal(error.code, "navigation_failed");
});

test("closes the tab even when the page blows up", async (t) => {
  const { client, tool } = setup(t, { failSnapshot: true });

  await tool.read({ url: "https://example.test/boom" }).catch(() => undefined);

  assert.equal(client.openTabCount(), 0);
});

test("an abort in flight still closes the gateway's tab", async (t) => {
  // The teardown close cannot reuse the signal that just aborted: the DELETE would be dropped and
  // the page would stay open until session shutdown.
  const { fake, client, tool } = setup(t, { openLatencyMs: 300 });
  const controller = new AbortController();
  const running = tool.read({ url: "https://example.test/slow", signal: controller.signal }).catch((e) => e);

  setTimeout(() => controller.abort(), 40);
  const error = await running;

  assert.equal(error.code, "aborted");
  assert.deepEqual(fake.liveTabs(), []);
  assert.equal(client.openTabCount(), 0);
});

test("an abort that lands during a settle sleep ends the read and closes the tab", async (t) => {
  // The other abort case cancels during `openTab`, before the loop exists. This one lands inside
  // `delay()`, where the failure modes are a timer left running and a tab left open.
  const { fake, client, tool } = setup(t, {
    snapshotScripts: new Map([["https://spa.test/hang", ['- heading "Loading…" [level=1]']]]),
    config: { read: { settlePollMs: 5_000 } },
  });
  const controller = new AbortController();
  const running = tool.read({ url: "https://spa.test/hang", signal: controller.signal }).catch((e) => e);
  const startedAt = Date.now();

  const abortTimer = setTimeout(() => controller.abort(), 10);
  const error = await running;
  clearTimeout(abortTimer);

  assert.equal(error.code, "aborted");
  assert.match(error.message, /cancelled while waiting for the page to render/u, "the sleep is where it stopped");
  assert.ok(Date.now() - startedAt < 1_000, "the 5s sleep outlived the abort, so the timer was not cleared");
  assert.deepEqual(fake.liveTabs(), []);
  assert.equal(client.openTabCount(), 0);
});

test("a page that renders after the first snapshot is read hydrated, not as a skeleton", async (t) => {
  const skeleton = '- heading "Loading…" [level=1]';
  const hydrated = `- heading "The real article" [level=1]\n${'  - text: body copy that only exists after the app boots. '.repeat(40)}`;
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://spa.test/", [skeleton, skeleton, hydrated]]]),
    config: { read: { settlePollMs: 10 } },
  });

  const out = await tool.read({ url: "https://spa.test/" });

  assert.match(out.text, /The real article/u, "the read returned the skeleton instead of the page");
  assert.equal(out.thinAfterWait, undefined, "a page that filled in is not reported as thin");
  assert.equal(typeof out.settledInMs, "number", "the time spent waiting is part of the record");
  const snapshots = fake.state.calls.filter((c) => c.path.includes("/snapshot"));
  assert.ok(snapshots.length >= 3, `expected repeated snapshots, got ${snapshots.length}`);
});

test("a page that stops growing is not polled until the deadline", async (t) => {
  // `STABLE_ROUNDS` identical snapshots is the stop signal. Without it every genuinely short page
  // would burn the whole settle budget.
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://thin.test/", ['- heading "Short" [level=1]']]]),
    config: { read: { settlePollMs: 10 } },
  });

  const out = await tool.read({ url: "https://thin.test/" });

  const snapshots = fake.state.calls.filter((c) => c.path.includes("/snapshot"));
  assert.equal(snapshots.length, 1 + STABLE_ROUNDS, "one look, then the confirmations that prove it is done");
  assert.equal(out.thinAfterWait, true, "the model must be told the page stayed thin");
});

test("a blank first snapshot is polled, not read as a page that answered blank", async (t) => {
  // The one exception inside `wallWorthWaitingOn`, pinned from this caller's side. Both callers of the
  // re-look machine now reach through that one function, so each has to hold it to its own test: a blank
  // snapshot is the most obviously-still-rendering page there is, and `empty_page` is what it is called
  // before anything has filled in.
  const hydrated = `- heading "The real article" [level=1]\n${"  - text: body copy that only exists after the app boots. ".repeat(40)}`;
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://blank.test/", ["", hydrated]]]),
    config: { read: { settlePollMs: 10 } },
  });

  const out = await tool.read({ url: "https://blank.test/" });

  assert.match(out.text, /The real article/u, "the re-look is what turned a blank page into one");
  assert.equal(
    fake.state.calls.filter((call) => call.path.includes("/snapshot")).length,
    2,
    "and it stopped when the page arrived, not when the budget ran out",
  );
});

test("waitForSettleMs 0 reads a page with exactly one snapshot", async (t) => {
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://thin.test/", ['- heading "Short" [level=1]']]]),
    config: { read: { waitForSettleMs: 0 } },
  });

  await tool.read({ url: "https://thin.test/" });

  assert.equal(fake.state.calls.filter((c) => c.path.includes("/snapshot")).length, 1);
});

test("a wall is classified without spending the settle budget on it", async (t) => {
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://walled.test/", ['- main:\n  - heading "Before you continue to Google" [level=1]']]]),
    config: { read: { settlePollMs: 10 } },
  });

  const error = await tool.read({ url: "https://walled.test/" }).catch((e) => e);

  assert.equal(error.code, "consent_wall");
  assert.equal(fake.state.calls.filter((c) => c.path.includes("/snapshot")).length, 1);
});

/**
 * The thin end of the structural rule, pinned as a decision rather than as a bug.
 *
 * `isBrowserRefusal` is not width-gated, so it is the branch that answers here — and a page still
 * rendering is exactly what `worthPollingAgain` exists to wait out, so this verdict ends the wait. Weighed
 * before it was accepted: sweeping every line-prefix of every recorded page for the three conditions,
 * only `page-network-error.txt` ever satisfies them, and it reaches them at its own last line. No
 * recorded content page passes through this shape on the way to being content — the first `/url` shows up
 * within 12 lines on every page that has one, and no recorded content page has a retry-vocabulary button
 * anywhere. Refusing stays the cheaper answer, because the alternatives are worse: a second structural
 * condition measured on one fixture, or two extra polls on every genuine error page.
 */
test("a structural refusal is treated as settled, not as a page still rendering", async (t) => {
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://shell.test/", ['- heading "Example Domain" [level=1]\n- button "Reload"']]]),
  });

  const error = await tool.read({ url: "https://shell.test/" }).catch((e) => e);

  assert.equal(error.code, "navigation_failed");
  assert.equal(fake.state.calls.filter((c) => c.path.includes("/snapshot")).length, 1);
});

test("waitFor asks the gateway to hold for the selector before snapshotting", async (t) => {
  // The client's own deadline is set above `read.waitForTimeoutMs` here so this reads as pure
  // forwarding; what happens when the two disagree is `gateway.test.mjs`'s "never outlast" case.
  const { fake, tool } = setup(t, { client: { timeoutMs: 8_000 } });

  await tool.read({ url: "https://example.test/late", waitFor: "#article" });

  const wait = fake.state.calls.find((c) => c.path.endsWith("/wait"));
  assert.ok(wait, "no POST /tabs/{id}/wait was made");
  assert.equal(wait.body.selector, "#article");
  assert.equal(wait.body.userId, "u1");
  assert.equal(wait.body.timeout, 5_000, "read.waitForTimeoutMs is forwarded while it fits our budget");
  const order = fake.state.calls
    .filter((c) => c.path.endsWith("/wait") || c.path.includes("/snapshot"))
    .map((c) => c.path.split("/").pop().split("?")[0]);
  assert.deepEqual(order, ["wait", "snapshot"], "waiting after the snapshot would be pointless");
});

test("a gateway without the wait route still reads the page, and says the wait was skipped", async (t) => {
  const { tool } = setup(t, { waitRoute: false });

  const out = await tool.read({ url: "https://example.test/late", waitFor: "#article" });

  assert.match(out.text, /Page: https:\/\/example\.test\/late/u);
  assert.match(out.waitNote, /waitFor "#article" was not performed: gateway has no \/wait route/u);
});

test("a selector that never appears does not fail the read, but is reported", async (t) => {
  const { tool } = setup(t, { waitSelectorMisses: true });

  const out = await tool.read({ url: "https://example.test/late", waitFor: "#never" });

  assert.match(out.text, /Page: https:\/\/example\.test\/late/u);
  assert.match(out.waitNote, /waitFor "#never" did not appear within 5000ms/u);
});

test("a wait the gateway refused is reported as a refusal, not as a slow page", async (t) => {
  const { tool } = setup(t, { waitError: "Invalid selector" });

  const out = await tool.read({ url: "https://example.test/late", waitFor: "###" });

  assert.match(out.waitNote, /was refused: Invalid selector/u);
});

test("a wait the gateway never answers still returns the page, with the reason", async (t) => {
  // The client's own deadline can fire before the gateway's selector timeout; that must cost the wait,
  // not the read.
  const { fake, tool } = setup(t, { waitHangsForMs: 500, client: { timeoutMs: 60 } });

  const out = await tool.read({ url: "https://example.test/late", waitFor: "#slow" });

  assert.match(out.text, /Page: https:\/\/example\.test\/late/u, "the page was lost with the wait");
  assert.match(out.waitNote, /waitFor "#slow" was not performed: gateway did not respond within 60ms/u);
  assert.equal(fake.state.calls.filter((c) => c.path.endsWith("/wait")).length, 1);
});

test("a continuation read of a long page is neither polled nor called unrendered", async (t) => {
  // The tail of a rendered page is short, and "short" is what the settle loop watches for. It has to
  // read the whole-page size, or every `offset` call pays two snapshots and gets told to wait.
  const { fake, tool } = setup(t, {
    pageContents: new Map([["https://long.test/", "w".repeat(45_000)]]),
    config: { read: { settlePollMs: 10 } },
  });

  const out = await tool.read({ url: "https://long.test/", maxChars: 1_000, offset: 44_000 });

  assert.equal(out.text.length, 1_000);
  assert.equal(out.thinAfterWait, undefined, "a rendered page is not a skeleton");
  assert.equal(out.settledInMs, undefined);
  assert.equal(fake.state.calls.filter((c) => c.path.includes("/snapshot")).length, 1, "no polls on a finished page");
});

test("a page that navigates itself to an internal address is refused before its text is returned", async (t) => {
  // `openTab` cannot see this one: the url we handed the gateway was public, the page moved on its own.
  const { fake, tool } = setup(t, {
    redirectAfterOpen: new Map([["https://public.test/x", "http://169.254.169.254/latest/meta-data/"]]),
  });

  const error = await tool.read({ url: "https://public.test/x" }).catch((e) => e);

  assert.equal(error.code, "private_network");
  assert.equal(error.details.host, "169.254.169.254");
  assert.equal(fake.state.calls.filter((c) => c.path.includes("/extract")).length, 0);
  assert.deepEqual(fake.liveTabs(), [], "the tab we were redirected into must not stay open");
});

test("an internal address is refused before any gateway call", async (t) => {
  const { fake, tool } = setup(t);

  for (const url of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:8080/admin", "https://localhost/", "http://10.0.4.9/", "http://[::1]:9200/"]) {
    const error = await tool.read({ url }).catch((e) => e);
    assert.equal(error.code, "private_network", `${url} should have been refused`);
  }
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0, "refusing must not touch the gateway");
});

test("network.allowPrivateHosts restores access to internal hosts", async (t) => {
  const { fake, tool } = setup(t, { config: { network: { allowPrivateHosts: true } } });

  const out = await tool.read({ url: "http://127.0.0.1:8080/admin" });

  assert.match(out.text, /Page: http:\/\/127\.0\.0\.1:8080\/admin/u);
  assert.ok(fake.state.calls.some((c) => c.path === "/tabs/open"));
});

test("a page that moves after the tab opened is refused before any text is returned", async (t) => {
  // `openTab` cannot see this move: at open the tab is still where we asked it to be — the page navigates
  // itself afterwards — so that re-check has only the requested url to compare against. The one response
  // that reports the move is `/snapshot`, which is why the destination check lives in the client rather
  // than in this tool.
  //
  // The page is scripted thin on purpose. A short response is exactly what `worthPollingAgain` polls
  // again, so if the refusal came after the loop — where this check used to live — the count below
  // would be three, and two of those requests would have been aimed at the internal host.
  const internal = "http://169.254.169.254/latest/meta-data/";
  const { fake, tool } = setup(t, {
    redirectAfterOpen: new Map([["https://spa.test/late", internal]]),
    snapshotScripts: new Map([[internal, ["instance-id"]]]),
  });

  const error = await tool.read({ url: "https://spa.test/late" }).catch((e) => e);

  assert.equal(error.code, "private_network");
  assert.equal(error.details.stage, "destination");
  const snapshots = fake.state.calls.filter((c) => c.path.includes("/snapshot"));
  assert.equal(snapshots.length, 1, "refused on the first look, not after two more polls of the internal host");
});

test("a page nothing can place is not returned as page text", async (t) => {
  // The gateway will not say where the tab is, at either endpoint. Returning the body anyway would put
  // it under the url we asked for, which reads as a clean result.
  const { tool } = setup(t, { snapshotReportsUrl: false, tabsReportUrl: false });

  const error = await tool.read({ url: "https://quiet.test/" }).catch((e) => e);

  assert.equal(error.code, "destination_unreported");
});

test("a page that rotates text at a constant width is not mistaken for a finished one", async (t) => {
  // The failure the settle loop exists to prevent, in the one shape length comparison cannot see: a
  // skeleton that swaps content without changing width.
  const frames = Array.from({ length: 6 }, (_unused, index) => `- text: loading ${index} of 5 [level=1]`);
  assert.equal(new Set(frames.map((frame) => frame.length)).size, 1, "the frames must be the same width, that is the point");

  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://rot.test/", frames]]),
    config: { read: { settlePollMs: 5 } },
  });

  const out = await tool.read({ url: "https://rot.test/" });

  assert.match(out.text, /loading 5 of 5/u, "the loop waits for the frames to stop, not for their width to match");
  const snapshots = fake.state.calls.filter((c) => c.path.includes("/snapshot")).length;
  assert.ok(snapshots > 1 + STABLE_ROUNDS, `declared stable after two look-alikes (${snapshots} snapshots)`);
});

test("a slice the gateway capped does not read as a page that stopped growing", async (t) => {
  // Every response here is exactly `snapshotLimit` characters, so the text is identical from one poll to
  // the next while the page underneath it keeps growing. Only `totalChars` can tell those apart.
  const frames = Array.from({ length: 6 }, (_unused, index) => "x".repeat(400 + index * 100));
  const { fake, tool } = setup(t, {
    snapshotLimit: 50,
    snapshotScripts: new Map([["https://cap.test/", frames]]),
    config: { read: { settlePollMs: 5 } },
  });

  await tool.read({ url: "https://cap.test/" });

  const snapshots = fake.state.calls.filter((c) => c.path.includes("/snapshot")).length;
  assert.ok(snapshots > 1 + STABLE_ROUNDS, `declared stable on capped slices (${snapshots} snapshots)`);
});

test("the poll interval never outlasts the settle budget", async (t) => {
  const { tool } = setup(t, {
    snapshotScripts: new Map([["https://slow.test/", ["- text: thin [level=1]"]]]),
    config: { read: { waitForSettleMs: 40, settlePollMs: 5_000 } },
  });

  const startedAt = Date.now();
  await tool.read({ url: "https://slow.test/" });

  // `loadConfig` rejects a poll interval at or above the budget, so this pair only arrives from a config
  // assembled by hand. The loop must still respect the budget it was given.
  assert.ok(Date.now() - startedAt < 1_000, "the read slept through its own deadline and then polled anyway");
});

// --- the page cache (`cache.pageMs` had no page-cache consumer at all) -------------------------

/**
 * A page a read will actually keep.
 *
 * Padded on fixed text rather than on the marker, so rewording a marker cannot quietly drop the page
 * below `settleMinChars` — a thin page is never stored, and a test about replacing an entry needs one
 * to be in there.
 */
function page(marker) {
  return `- heading "Page: https://example.com/article"\n${marker}\n${"content of the article body. ".repeat(120)}`;
}

test("the second identical read costs the gateway nothing", async (t) => {
  const { fake, tool } = setup(t);

  const first = await tool.read({ url: "https://example.test/article" });
  const afterFirst = opens(fake);
  const second = await tool.read({ url: "https://example.test/article" });

  assert.equal(afterFirst, 1, "the first read must actually have navigated, or this proves nothing");
  assert.equal(opens(fake), afterFirst, "a cached page must not open a tab");
  assert.equal(first.fromCache, undefined);
  assert.equal(second.fromCache, true);
  assert.equal(second.text, first.text);
});

test("maxChars does not split the cache, so a cheap first read cannot cap a later one", async (t) => {
  const { fake, tool } = setup(t, { pageContents: new Map([["https://big.test/", "x".repeat(30_000)]]) });

  const cheap = await tool.read({ url: "https://big.test/", maxChars: 100 });
  const afterFirst = opens(fake);
  const wider = await tool.read({ url: "https://big.test/", maxChars: 5_000 });

  assert.equal(cheap.text.length, 100);
  assert.equal(opens(fake), afterFirst, "the whole window is cached, not the slice that was asked for");
  assert.equal(wider.text.length, 5_000, "a small first read capped the page for everyone after it");
});

test("offset is part of the key, because the gateway returns a window rather than a page", async (t) => {
  const { fake, tool } = setup(t, { pageContents: new Map([["https://big.test/", "z".repeat(30_000)]]) });

  await tool.read({ url: "https://big.test/", maxChars: 10_000 });
  const afterFirst = opens(fake);
  await tool.read({ url: "https://big.test/", offset: 10_000 });

  assert.equal(opens(fake), afterFirst + 1, "a different offset is different content, not a cache hit");
});

test("fresh:true ignores the cache", async (t) => {
  const { fake, tool } = setup(t);

  await tool.read({ url: "https://example.test/article" });
  const afterFirst = opens(fake);
  const fresh = await tool.read({ url: "https://example.test/article", fresh: true });

  assert.equal(opens(fake), afterFirst + 1);
  assert.equal(fresh.fromCache, undefined, "a navigated page must not be labelled as cached");
});

test("a hash-routed url is not confused with the page it hashes", async (t) => {
  const { fake, tool } = setup(t, {
    pageContents: new Map([
      ["https://app.test/#/list", `${"l".repeat(2_000)} list`],
      ["https://app.test/#/detail", `${"d".repeat(2_000)} detail`],
    ]),
  });

  const list = await tool.read({ url: "https://app.test/#/list" });
  const detail = await tool.read({ url: "https://app.test/#/detail" });
  const secondList = await tool.read({ url: "https://app.test/#/list" });

  // Stripping the fragment would collapse these into one entry, and this is where it shows: the third
  // call would serve `detail`, because whichever page was cached second owns any shared key.
  assert.equal(opens(fake), 2, "two fragments are two pages");
  assert.equal(secondList.fromCache, true);
  assert.equal(secondList.text, list.text);
});

test("waitFor and schema always navigate, and never populate the cache", async (t) => {
  const { fake, tool, cache } = setup(t);

  await tool.read({ url: "https://example.test/article", waitFor: "#nothing" });
  await tool.read({
    url: "https://example.test/article",
    schema: { type: "object", properties: { title: { type: "string", "x-ref": "e1" } } },
  });

  assert.equal(opens(fake), 2, "neither of these can be answered from a stored snapshot");
  assert.equal(cache.size, 0, "a read that could not honour its own wait must not leave a partial page behind");

  // The discriminator: once a real page is cached, these must still refuse to use it.
  await tool.read({ url: "https://example.test/article" });
  assert.equal(opens(fake), 3);
  const waited = await tool.read({ url: "https://example.test/article", waitFor: "#nothing" });
  assert.equal(waited.fromCache, undefined, "waitFor served from cache would report a wait that never happened");
});

test("a page that had not finished rendering is not cached", async (t) => {
  const { tool, cache } = setup(t, {
    pageContents: new Map([["https://skeleton.test/", "- text: nothing rendered yet [level=1]"]]),
    config: { read: { waitForSettleMs: 0 } },
  });

  const out = await tool.read({ url: "https://skeleton.test/" });

  // Storing this would make an unfinished render the answer for `cache.pageMs`.
  assert.ok(out.text.length < 1_500, "the fixture must stay thinner than read.settleMinChars");
  assert.equal(cache.size, 0);
});

test("a wall is not cached", async (t) => {
  const { fake, tool, cache } = setup(t, {
    pageContents: new Map([["https://news.test/wall", '- main:\n  - heading "Before you continue to Google" [level=1]']]),
  });

  await tool.read({ url: "https://news.test/wall" }).catch(() => undefined);
  const afterFirst = opens(fake);
  await tool.read({ url: "https://news.test/wall" }).catch(() => undefined);

  assert.equal(opens(fake), afterFirst + 1, "a refusal has to stay retryable");
  assert.equal(cache.size, 0);
});

test("a cached page is re-checked against a policy that has since narrowed", async (t) => {
  const finalUrl = "https://internal.test/report";
  const { fake, tool, config } = setup(t, { redirects: new Map([["https://public.test/r", finalUrl]]) });

  const first = await tool.read({ url: "https://public.test/r" });
  assert.equal(first.url, finalUrl);

  // The request url stays allowed, so only the destination rule can catch this. Turning a host off
  // after the fact is the whole point: the cached body was allowed under an older decision.
  config.blockedHosts = ["internal.test"];

  const error = await tool.read({ url: "https://public.test/r" }).catch((e) => e);

  assert.equal(error.code, "host_blocked");
  assert.equal(error.details.stage, "destination", "the refusal must say it was the destination");
  assert.equal(opens(fake), 1, "the cache was hit, and refused, before any navigation");
});

test("two reads of one page in flight open one tab", async (t) => {
  const { fake, tool } = setup(t);

  const [first, second] = await Promise.all([
    tool.read({ url: "https://example.com/article" }),
    tool.read({ url: "https://example.com/article" }),
  ]);

  // pi issues tool calls in parallel, so this is the common case rather than a corner — and on this
  // gateway it is not only a wasted tab: `/tabs/open` creates the tab server-side before its response
  // is read, so a lost response leaves one behind until session shutdown.
  assert.equal(opens(fake), 1);
  assert.equal(first.text.includes("content"), true);
  assert.equal(second.text.includes("content"), true);
});

test("a page whose destination the gateway will not name is never kept", async (t) => {
  // A Firefox profile with `remote.trustedOrigins` lock-down can leave a tab attached but
  // unreachable, and the gateway then reports a page with no url. Readable once, under the same opt-
  // out that lets a private host be read at all, but not keepable.
  const { fake, tool, cache } = setup(t, { snapshotReportsUrl: false, config: { network: { allowPrivateHosts: true } } });

  const out = await tool.read({ url: "https://example.com/article" });
  assert.equal(opens(fake), 1);
  const again = await tool.read({ url: "https://example.com/article" });

  // Kept, it could never be re-checked on the way out — the guard has nothing to parse — so the entry
  // would fail every later read with `unsupported: "" is not a valid URL` rather than navigate.
  assert.equal(opens(fake), 2, "a page we cannot place must not be reused");
  assert.equal(cache.get("read:https://example.com/article:0:full"), undefined);
  assert.equal(again.fromCache, undefined);
  assert.equal(out.text.length > 0, true, "and it must still be readable the first time");
});

test("fresh:true refreshes the entry as well as the answer", async (t) => {
  const { fake, tool, cache } = setup(t);
  const url = "https://example.com/article";
  const key = "read:https://example.com/article:0:full";
  fake.state.snapshotScripts.set(url, [page("SUPERSEDED")]);

  const first = await tool.read({ url });
  assert.equal(first.text.includes("SUPERSEDED"), true);
  // The case this test exists for: an older entry has to be in the cache, or the forced read is
  // filling an empty slot rather than replacing anything.
  assert.notEqual(cache.get(key), undefined, "the first read must leave something to replace");

  // The page changes server-side, and only a forced read goes and looks.
  fake.state.snapshotScripts.set(url, [page("WRITTEN AFTER THE FORCED READ")]);
  const forced = await tool.read({ url, fresh: true });
  assert.equal(forced.text.includes("WRITTEN AFTER"), true);
  assert.equal(opens(fake), 2);

  const after = await tool.read({ url });
  // The forced read holds the more current copy. Serving the older one next time is content moving
  // backwards, which is the one thing a cache should never do.
  assert.equal(after.fromCache, true);
  assert.equal(after.text.includes("WRITTEN AFTER"), true);
});

test("a forced read still cannot smuggle a thin page into the cache", async (t) => {
  const { tool, fake, cache } = setup(t);
  const url = "https://example.com/article";
  fake.state.snapshotScripts.set(url, ['- heading "soon"']);

  await tool.read({ url, fresh: true });
  assert.equal(cache.get("read:https://example.com/article:0:full"), undefined);
});

// --- a per-call staleness tolerance (`maxAgeMs`) ------------------------------------------------

const MINUTE = 60_000;
const ARTICLE = "https://example.com/article";
const ARTICLE_KEY = "read:https://example.com/article:0:full";

test("fresh and maxAgeMs together are refused, naming which of the two to drop", async (t) => {
  const { fake, tool } = setup(t);

  // They answer one question — now or not, versus how stale is fine — and `fresh` is strictly stronger,
  // so a call carrying both has a tolerance that does nothing. Refusing beats making it a decoration.
  await assert.rejects(
    () => tool.read({ url: ARTICLE, fresh: true, maxAgeMs: 60_000 }),
    (error) => {
      assert.equal(error.code, "unsupported");
      assert.match(error.message, /"fresh"/u, "it has to say which of the two to drop");
      assert.match(error.message, /"maxAgeMs"/u, "and name both, not just that one is wrong");
      return true;
    },
  );

  assert.equal(opens(fake), 0, "the refusal comes before the navigation, not after it");
  assert.equal(fake.state.calls.filter((c) => c.path.endsWith("/snapshot")).length, 0, "and no page was read to be refused");

  // `0` again, because the pair guard is the second place a truthiness test could quietly un-pair them:
  // `if (params.maxAgeMs)` walks straight past the combination it exists to refuse.
  await assert.rejects(
    () => tool.read({ url: ARTICLE, fresh: true, maxAgeMs: 0 }),
    (error) => {
      assert.equal(error.code, "unsupported", "0 is a tolerance, so it is still the pair that cannot be honoured");
      return true;
    },
  );
  assert.equal(opens(fake), 0, "and that refusal is placed the same way");
});

test("a maxAgeMs the age comparison cannot order is refused before the page is fetched", async (t) => {
  // A stored page whose destination the policy now refuses, sitting under exactly the key these calls
  // look up: were the tolerance guard placed after the lookup, every assertion below would be refused
  // for the *wrong* reason (`host_blocked`). That is how a guard ends up behind the fetch it exists to
  // prevent — the placement is the claim, not the predicate.
  const { fake, tool, cache } = setup(t, { blockedHosts: ["internal.test"] });
  cache.set(
    ARTICLE_KEY,
    { url: "https://internal.test/report", text: "a stored page", refsCount: 0, truncated: false, totalChars: 11, hasMore: false, nextOffset: 11 },
    10 * MINUTE,
  );

  // One case per failure mode: a fraction, a value below the floor, the two unordered numbers, the two
  // strings a model produces (a plain number formatted, a thousands separator), and a non-number.
  for (const maxAgeMs of [1.5, -1, NaN, "60000", "1,000", {}, Infinity]) {
    await assert.rejects(
      () => tool.read({ url: ARTICLE, maxAgeMs }),
      (error) => {
        assert.equal(error.code, "unsupported", `${label(maxAgeMs)} was accepted as a tolerance`);
        assert.match(error.message, /^"maxAgeMs"/u, "and it names the argument at fault, with the value printed");
        return true;
      },
      label(maxAgeMs),
    );
  }

  assert.equal(opens(fake), 0, "neither tab was opened, not even to be refused");
  assert.equal(fake.state.calls.filter((c) => c.path.endsWith("/snapshot")).length, 0, "and no page was read to say it would not be read");

  // The floor is `0`, and it is the one falsy value the contract accepts: `0` is where "navigate now"
  // starts, the same floor `offset` keeps because that is where a page starts.
  const zero = await tool.read({ url: ARTICLE, maxAgeMs: 0 });
  assert.equal(zero.fromCache, undefined, "0 is a tolerance, not an omitted one");
  assert.equal(opens(fake), 1, "and the smallest legal tolerance navigates");
});

test("maxAgeMs of 0 is seen as 0 and navigates past an entry inside its TTL", async (t) => {
  const { fake, tool, cache } = setup(t);
  const clock = stageClock(t, 1_000_000);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE STORED COPY")]);

  const first = await tool.read({ url: ARTICLE });
  assert.equal(first.text.includes("THE STORED COPY"), true);
  assert.notEqual(cache.get(ARTICLE_KEY), undefined, "there has to be a live entry to navigate past");
  const afterFirst = opens(fake);

  // Inside `cache.pageMs`, and nobody asked for `fresh` — so only the tolerance can move this call.
  clock.advance(4 * MINUTE);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE REFETCHED COPY")]);
  const zero = await tool.read({ url: ARTICLE, maxAgeMs: 0 });

  // Truthiness is the mutation this exists for: `if (params.maxAgeMs)` reads 0 as absent, the bound is
  // dropped, and the four-minute-old page answers a call that said "nothing this old". Asserted through
  // the navigation, because that is the half the caller pays for and can be observed.
  assert.equal(opens(fake), afterFirst + 1, "0 has to reach the cache as the number 0");
  assert.equal(zero.text.includes("THE REFETCHED COPY"), true, "and the page it fetches is the answer");
  assert.equal(zero.fromCache, undefined, "a navigated page must not be labelled as cached");

  // The other half: after the lookup misses, `deps.cache.run` answers from its *own* internal hit. A
  // bound applied to the lookup and forgotten in `run` is betrayed right here — and this is the case
  // that keeps U1's `ReadBound` on `run` in place.
  //
  // Two advances now mean five minutes past the staged start, so the entry that re-fetch stored is a
  // minute old. The age is asserted rather than narrated: an `advance` that read `start + ms` would have
  // dragged the clock back to before that entry was written, and only this line notices.
  clock.advance(MINUTE);
  assert.equal(cache.peek(ARTICLE_KEY)?.ageMs, MINUTE, "a minute on from the navigation that stored it");
  const again = await tool.read({ url: ARTICLE, maxAgeMs: 0 });
  assert.equal(opens(fake), afterFirst + 2, "every 0 tolerance navigates, not only the first");
  assert.equal(again.fromCache, undefined);
});

test("a cached page inside the tolerance costs the gateway nothing", async (t) => {
  const { fake, tool } = setup(t);
  const clock = stageClock(t, 1_000_000);

  const first = await tool.read({ url: ARTICLE });
  const afterFirst = opens(fake);
  clock.advance(4 * MINUTE);
  const second = await tool.read({ url: ARTICLE, maxAgeMs: 5 * MINUTE });

  assert.equal(afterFirst, 1, "the first read must actually have navigated, or this proves nothing");
  assert.equal(opens(fake), afterFirst, "a cached page must not open a tab");
  assert.equal(second.fromCache, true);
  assert.equal(second.text, first.text);
});

test("a page over the tolerance costs exactly one navigation, and the next read at it costs none", async (t) => {
  const { fake, tool } = setup(t);
  const clock = stageClock(t, 1_000_000);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE OLDER COPY")]);

  const first = await tool.read({ url: ARTICLE });
  assert.equal(first.text.includes("THE OLDER COPY"), true, "the entry the tolerance is about to reject");
  const afterFirst = opens(fake);

  clock.advance(4 * MINUTE);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE NEWER COPY")]);
  const over = await tool.read({ url: ARTICLE, maxAgeMs: MINUTE });
  assert.equal(opens(fake), afterFirst + 1, "over tolerance, so exactly one navigation — not zero, not two");
  assert.equal(over.text.includes("THE NEWER COPY"), true, "and the answer is the page it went and got, not the one it skipped");

  // The re-fetch replaced the entry, so the tolerance is not a permanent miss on a page that is now
  // young. A bound that put the page permanently out of reach would cost this third read a tab.
  const afterSecond = opens(fake);
  const again = await tool.read({ url: ARTICLE, maxAgeMs: MINUTE });
  assert.equal(opens(fake), afterSecond, "the same tolerance now hits, because what it refused was replaced");
  assert.equal(again.fromCache, true);
});

test("a tolerance above cache.pageMs is accepted, and behaves like the default", async (t) => {
  const { fake, tool, config } = setup(t);
  const clock = stageClock(t, 1_000_000);
  const pageMs = config.cache.pageMs;

  await tool.read({ url: ARTICLE });
  const afterFirst = opens(fake);
  // Still inside the TTL: `pageMs` stays the outer bound on trust, a tolerance only ever asks for less.
  clock.advance(pageMs - 30_000);

  const out = await tool.read({ url: ARTICLE, maxAgeMs: pageMs * 3 });

  // Not refused, unlike `search.maxResults` above the page width: that came back clamped, so it was a
  // question the code could not answer. Every unexpired entry qualifying here *is* today's behaviour,
  // so the ask is honourable and refusing it would turn down a request we can carry out.
  assert.equal(opens(fake), afterFirst, "accepted, and honoured as a hit");
  assert.equal(out.fromCache, true);
});

test("a page the tolerance accepted is still refused when the policy has since narrowed", async (t) => {
  const finalUrl = "https://internal.test/report";
  const { fake, tool, config } = setup(t, { redirects: new Map([["https://public.test/r", finalUrl]]) });
  const clock = stageClock(t, 1_000_000);

  const first = await tool.read({ url: "https://public.test/r" });
  assert.equal(first.url, finalUrl);

  // Same case as the plain cache hit above, with a tolerance in play: a generous `maxAgeMs` bounds
  // *which* stored page may answer, it cannot re-authorise the one it picked.
  config.blockedHosts = ["internal.test"];
  clock.advance(4 * MINUTE);

  const error = await tool.read({ url: "https://public.test/r", maxAgeMs: 9 * MINUTE }).catch((e) => e);

  assert.equal(error.code, "host_blocked", "the new path may not walk around the destination guard");
  assert.equal(error.details.stage, "destination", "and the refusal still says it was the destination");
  assert.equal(opens(fake), 1, "the cache was hit, and refused, before any navigation");
});

test("fresh:false alongside a tolerance is a working call, not an over-refusal", async (t) => {
  const { fake, tool } = setup(t);
  const clock = stageClock(t, 1_000_000);

  await tool.read({ url: ARTICLE, fresh: false });
  const afterFirst = opens(fake);
  clock.advance(2 * MINUTE);

  const out = await tool.read({ url: ARTICLE, fresh: false, maxAgeMs: 5 * MINUTE });

  // The pair guard fires on `fresh === true` only. An explicit `false` is the caller saying *not now*,
  // which is exactly the call a tolerance belongs on; refusing it is a guard that answers a question
  // nobody asked.
  assert.equal(out.fromCache, true, "an explicit false must not be read as a freshness ask");
  assert.equal(opens(fake), afterFirst, "and it must not cost a navigation");
});

test("a tolerance is inert where there is no cache key", async (t) => {
  const { fake, tool, cache } = setup(t);
  stageClock(t, 1_000_000);

  // `schema` needs refs that die at the next navigation and `waitFor` is a question a page fetched
  // earlier cannot answer, so neither has a key: both navigate whatever the tolerance says, and neither
  // writes anything a plain read would not have written.
  await tool.read({ url: ARTICLE, waitFor: "#nothing", maxAgeMs: 5 * MINUTE });
  await tool.read({ url: ARTICLE, schema: { type: "object", properties: { title: { type: "string", "x-ref": "e1" } } }, maxAgeMs: 5 * MINUTE });

  assert.equal(opens(fake), 2, "both navigate, and neither errors on the tolerance it was given");
  assert.equal(cache.size, 0, "and neither put anything in the cache");

  await tool.read({ url: ARTICLE });
  assert.equal(opens(fake), 3);
  const waited = await tool.read({ url: ARTICLE, waitFor: "#nothing", maxAgeMs: 60 * MINUTE });
  assert.equal(opens(fake), 4, "a tolerance may not reach into the cache on a path that has no key");
  assert.equal(waited.fromCache, undefined);
});

test("two reads under a tolerance still share one navigation", async (t) => {
  const { fake, tool } = setup(t);

  const [first, second] = await Promise.all([
    tool.read({ url: ARTICLE, maxAgeMs: 5 * MINUTE }),
    tool.read({ url: ARTICLE, maxAgeMs: 5 * MINUTE }),
  ]);

  // pi issues tool calls in parallel, and one shared page must stay one shared page however each
  // caller feels about its age.
  assert.equal(opens(fake), 1, "a tolerance is a filter on the answer, not a reason to fetch twice");
  assert.equal(first.text.includes("content"), true);
  assert.equal(second.text.includes("content"), true);
});

test("a re-fetch the tolerance forced can fail without taking the stale page away", async (t) => {
  // The ADR's payoff, tested rather than asserted: skipping left the entry in place, so a gateway that
  // is down cannot destroy — by way of one caller's tight ask — a page a looser ask could still read.
  // Had the tight bound *deleted* it, the last two assertions would be a second navigation and a refusal.
  const { fake, tool } = setup(t);
  const clock = stageClock(t, 1_000_000);
  fake.state.snapshotScripts.set(ARTICLE, [page("STILL READABLE")]);

  const first = await tool.read({ url: ARTICLE });
  assert.equal(first.text.includes("STILL READABLE"), true, "the page a looser tolerance still has a use for");
  clock.advance(4 * MINUTE);

  fake.state.failures.set("POST /tabs/open", 1);
  const error = await tool.read({ url: ARTICLE, maxAgeMs: MINUTE }).catch((e) => e);
  assert.equal(error.code, "gateway_error", "the failed re-fetch surfaces as the usual gateway error");
  const afterFailure = opens(fake);

  fake.state.snapshotScripts.set(ARTICLE, [page("NEVER FETCHED")]);
  const loose = await tool.read({ url: ARTICLE, maxAgeMs: 9 * MINUTE });

  assert.equal(loose.fromCache, true, "the skipped page survived the fetch that never landed");
  assert.equal(loose.text.includes("STILL READABLE"), true);
  assert.equal(opens(fake), afterFailure, "and nothing was fetched to get it");
});

// --- what a cached page tells the model about itself -------------------------------------------

test("a cached page names its own age, and the tolerance that accepted it", async (t) => {
  const { fake, tool } = setup(t);
  const clock = stageClock(t, 1_000_000);

  await tool.read({ url: ARTICLE });
  const afterFirst = opens(fake);
  clock.advance(4 * MINUTE);

  const hit = await tool.read({ url: ARTICLE, maxAgeMs: 5 * MINUTE });

  assert.equal(opens(fake), afterFirst, "an aged page must still be a hit, or the age describes a fetch");
  assert.equal(hit.fromCache, true);
  // The entry's own age and not the call's: the clock was turned four minutes since the fetch that dated
  // it, so any number but this one means something other than the entry was read.
  assert.equal(hit.pageAgeMs, 4 * MINUTE, "only the cache can date a page, so this is the cache's number");
  // The bound the age was measured against is the caller's own ask, echoed rather than inferred — without
  // it the note can say a page is old but not that anyone agreed that old was acceptable.
  assert.equal(hit.maxAgeMs, 5 * MINUTE, "and the note needs the bound this page met");
});

test("a cached page names its age when no tolerance was offered", async (t) => {
  const { fake, tool } = setup(t);
  const clock = stageClock(t, 1_000_000);

  await tool.read({ url: ARTICLE });
  const afterFirst = opens(fake);
  clock.advance(2 * MINUTE);

  const hit = await tool.read({ url: ARTICLE });

  assert.equal(opens(fake), afterFirst, "still a hit");
  assert.equal(hit.fromCache, true);
  // Said whether or not anyone asked: a model that cannot see a page's age cannot decide whether to ask
  // for `fresh` next time.
  assert.equal(hit.pageAgeMs, 2 * MINUTE, "the age is claimed on every hit, not only on a bounded one");
  // ... and only then. A tolerance nobody sent must not appear as a bound the page was measured against.
  assert.equal("maxAgeMs" in hit, false, "absent rather than undefined: the note has to tell the two apart");
});

test("a navigated page claims no age, however it was asked", async (t) => {
  const { fake, tool } = setup(t);
  stageClock(t, 1_000_000);

  const cold = await tool.read({ url: ARTICLE });
  assert.equal(opens(fake), 1);
  // A page fetched seconds ago has no age to claim, and `0` would be one: it would read as "the cache
  // held this, and it was fresh", which is a statement about a lookup that never happened.
  assert.equal("pageAgeMs" in cold, false, "no age, not an age of zero");
  assert.equal("staleSkippedMs" in cold, false, "and nothing was thrown away to get it");
  assert.equal("maxAgeMs" in cold, false, "and no tolerance was mentioned");

  // A tolerance the cache had nothing for is still the caller's ask, so it travels back — it simply
  // cannot produce an age alongside it.
  const coldWithTolerance = await tool.read({ url: ARTICLE, offset: 500, maxAgeMs: MINUTE });
  assert.equal(opens(fake), 2, "a different offset is a different key, so this one is cold too");
  assert.equal(coldWithTolerance.maxAgeMs, MINUTE, "the ask is echoed where the cache had nothing to say");
  assert.equal("pageAgeMs" in coldWithTolerance, false, "and echoing it does not hand the page an age");
  assert.equal("staleSkippedMs" in coldWithTolerance, false);

  // The sharpest navigation of the three: a live entry is sitting there and `fresh` walks past it.
  const forced = await tool.read({ url: ARTICLE, fresh: true });
  assert.equal(opens(fake), 3);
  assert.equal(forced.fromCache, undefined);
  assert.equal("pageAgeMs" in forced, false, "walking past a live entry does not inherit that entry's age");
});

test("an entry the tolerance rejected is named, and a cold cache is not", async (t) => {
  const { fake, tool, cache } = setup(t);
  const clock = stageClock(t, 1_000_000);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE OLDER COPY")]);

  const first = await tool.read({ url: ARTICLE });
  assert.equal(first.text.includes("THE OLDER COPY"), true, "the page the tolerance is about to refuse");

  clock.advance(4 * MINUTE);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE NEWER COPY")]);
  const dropped = await tool.read({ url: ARTICLE, maxAgeMs: MINUTE });

  assert.equal(opens(fake), 2, "over tolerance, so it paid the navigation");
  assert.equal(dropped.fromCache, undefined, "the answer it gave came from a fetch");
  assert.equal("pageAgeMs" in dropped, false, "and a fetched page still has no age of its own");
  // The age of what was thrown away comes from an unbounded look at the same key — the only thing that
  // can tell "your tolerance refused one" from "there was never anything here".
  assert.equal(dropped.staleSkippedMs, 4 * MINUTE, "the rejected page's age, as the cache dated it");

  // The reason the field exists. Same url, same tolerance, same outcome shape, one navigation each: with
  // nothing to tell them apart, a caller cannot see that one of these cost a page someone else stored.
  cache.clear();
  const cold = await tool.read({ url: ARTICLE, maxAgeMs: MINUTE });
  assert.equal(opens(fake), 3, "this one navigated too");
  assert.equal(cold.fromCache, undefined, "and the two agree on every claim they both make...");
  assert.equal("staleSkippedMs" in cold, false, "...except this one, which is the whole difference");
  assert.notEqual(
    dropped.staleSkippedMs,
    cold.staleSkippedMs,
    "so the two reads are distinguishable from the output alone, which is all the caller ever gets",
  );

  // `0` is an age, and a falsy one: an entry stored under this frozen clock is this millisecond's, so a
  // zero tolerance refuses a page whose age is exactly `0` — a claim a truthiness test would drop.
  cache.clear();
  await tool.read({ url: ARTICLE });
  const zero = await tool.read({ url: ARTICLE, maxAgeMs: 0 });
  assert.equal(zero.staleSkippedMs, 0, "the page it refused really was there, and it really was that young");
  assert.equal("staleSkippedMs" in zero, true, "present-and-zero, not absent");
});

test("a page served from another call's navigation claims no age", async (t) => {
  const { fake, tool } = setup(t);
  const clock = stageClock(t, 1_000_000);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE STORED COPY")]);

  // The entry has to really be there and really be over the bound. Started from a cold cache, both
  // callers below had `rejectedAgeMs === undefined`, so every `staleSkippedMs` assertion in this test
  // passed on a read that had nothing to reject — and the sharer's claim about a re-fetch it never paid
  // for had nothing to be wrong about.
  const seed = await tool.read({ url: ARTICLE });
  assert.equal(opens(fake), 1, "the seed is what puts a page in the cache, so it must have navigated");
  assert.equal(seed.text.includes("THE STORED COPY"), true, "the page both callers are about to refuse");

  clock.advance(4 * MINUTE);
  fake.state.snapshotScripts.set(ARTICLE, [page("THE REFETCHED COPY")]);

  // Deterministic rather than raced, and this is the setup that makes it so: `run` registers its
  // `inflight` entry in its own synchronous prefix — every statement up to and including `produce()` has
  // no `await` — and `Promise.all` evaluates this array left to right. The left caller therefore always
  // registers first, and the right one always finds an entry to ride.
  const [producer, sharer] = await Promise.all([
    tool.read({ url: ARTICLE, maxAgeMs: MINUTE }),
    tool.read({ url: ARTICLE, maxAgeMs: MINUTE }),
  ]);

  assert.equal(opens(fake), 2, "two callers and one navigation between them — the other open is the read that seeded the entry");
  assert.equal(producer.text.includes("THE REFETCHED COPY"), true, "the answer both got came from that one navigation");
  assert.equal(sharer.text, producer.text, "the sharer rode it, so it answered with the same page");

  for (const [who, out] of [["the producer", producer], ["the sharer", sharer]]) {
    // Neither caller was handed a dated entry: one navigated, the other rode that navigation, and neither
    // path puts a stored page behind the answer for an age to describe. No `fromCache` either — `run`
    // answered, not a cache hit.
    assert.equal(out.fromCache, undefined, `${who} must not be labelled a cache hit`);
    assert.equal("pageAgeMs" in out, false, `${who} must not claim an age it cannot evidence`);
    assert.equal(out.maxAgeMs, MINUTE, `${who} still echoes the tolerance it was given`);
    // The refusal itself is not a cost: it is what this caller's own bound said about the entry at this
    // caller's own lookup, so the caller that rode along keeps it.
    assert.equal(out.staleSkippedMs, 4 * MINUTE, `${who} was refused the same entry, dated by the cache`);
  }

  // What *is* per call is the re-fetch. Same mechanism that carries the navigation cost, same reason:
  // producing is the thing "re-fetched" describes, and a sharer did not spend it.
  assert.equal(producer.refetched, true, "the producer ran the navigation");
  assert.equal(sharer.refetched, false, "the sharer navigated nothing");
});

// --- region-scoped read: the closed token `region: "article"` --------------------------------------

// A page whose chrome outweighs the article, so the budget fight the feature exists for is concrete:
// the snapshot text can win the default budget, and only the region text is what the caller wanted.
const REGION_URL = "https://news.test/post";
const CHROME_PAGE = `- heading "Top navigation and footer" [level=1]\n${"  - text: nav furniture, crumb trail, newsletter signup. ".repeat(50)}`;
const REGION_TEXT = "The article body: one clean paragraph that is all the caller wanted, none of the page furniture in it.";

const evaluateCalls = (fake) => fake.state.calls.filter((c) => c.method === "POST" && c.path.endsWith("/evaluate"));

function regionSetup(t, options = {}) {
  return setup(t, {
    pageContents: new Map([[REGION_URL, CHROME_PAGE]]),
    regionContents: new Map([[REGION_URL, REGION_TEXT]]),
    ...options,
  });
}

test("region 'article' returns the content region, none of the chrome, and only the pinned template", async (t) => {
  const { fake, tool } = regionSetup(t);

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.match(out.text, /The article body/u);
  assert.doesNotMatch(out.text, /nav furniture/u, "the chrome must not compete for the budget");
  assert.equal(out.regionNote, undefined, "a scoping that worked has nothing to admit");
  // F2: a hit has to say so positively — the absence of a note is not a fact a renderer can print.
  assert.equal(out.regionApplied, true, "the read was scoped, and the outcome says it");
  assert.equal(out.regionPageChars, CHROME_PAGE.length, "the whole page's size rides along — the basis thinness was judged on");
  // ADR-0004's proof: the only expression that reaches /evaluate is this repo's constant, verbatim,
  // with no parameter contributing a character to it.
  const calls = evaluateCalls(fake);
  assert.equal(calls.length, 1, "exactly one evaluate per read, no retry");
  assert.deepEqual(calls[0].body, { userId: "u1", expression: REGION_EXPRESSION });
  // The registration was actually consumed: an evaluate that missed the registered url — a mistyped
  // key, or `redirectAfterOpen`-style url drift — would answer this hit on the miss path instead.
  assert.deepEqual(fake.state.evaluateUnmatched, [], "the region lookup found the registration, it did not miss it");
  // Placement: after the settle loop — a skeleton's `<article>` is not the article.
  const paths = fake.state.calls.map((c) => c.path.split("?")[0]);
  const lastEvaluate = paths.findLastIndex((p) => p.endsWith("/evaluate"));
  const lastSnapshot = paths.findLastIndex((p) => p.endsWith("/snapshot"));
  assert.ok(
    lastEvaluate > lastSnapshot && lastSnapshot !== -1,
    "the evaluate ran after the page had settled",
  );
  // A region SnapshotResult, so the pagination fields speak region coordinates.
  assert.equal(out.totalChars, REGION_TEXT.length);
  assert.equal(out.truncated, false);
  assert.equal(out.hasMore, false);
  assert.equal(out.nextOffset, null);
  assert.equal(out.refsCount, 0, "plain DOM text carries no refs");
});

test("a wall is refused without ever spending an evaluate", async (t) => {
  const { fake, tool } = regionSetup(t, {
    pageContents: new Map([["https://news.test/wall", '- main:\n  - heading "Before you continue to Google" [level=1]']]),
  });

  const error = await tool.read({ url: "https://news.test/wall", region: "article" }).catch((e) => e);

  assert.equal(error.code, "consent_wall");
  assert.equal(evaluateCalls(fake).length, 0, "the evaluate runs after the wall check, not before it");
});

test("no region, an empty region, whitespace, a non-string: the page comes back with a miss note", async (t) => {
  const misses = [
    ["an unregistered url", undefined],
    ["an empty string", ""],
    ["whitespace only", "   \n\t "],
    ["a number", 42],
    ["an object", { text: "not a string" }],
  ];
  for (const [name, registered] of misses) {
    const { tool } = regionSetup(t, {
      regionContents: registered === undefined ? new Map() : new Map([[REGION_URL, registered]]),
    });

    const out = await tool.read({ url: REGION_URL, region: "article" });

    assert.match(out.text, /Top navigation and footer/u, `${name}: the full page must survive the miss`);
    assert.match(out.regionNote, /region "article" was not found on this page/u, `${name}: a miss has to read as a miss`);
    assert.equal(out.regionApplied, undefined, `${name}: nothing was scoped, so nothing may claim it was`);
  }
});

test("an engine refusal costs the region and not the read, once", async (t) => {
  const { fake, tool } = regionSetup(t, { evaluateError: "SecurityError: expression refused" });

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.match(out.text, /Top navigation and footer/u);
  assert.match(out.regionNote, /region "article" was refused: SecurityError: expression refused/u);
  assert.equal(evaluateCalls(fake).length, 1, "the answer we degrade on is not worth a retry");
});

test("a reasonless refusal says the engine did not answer, not that the page has no article", async (t) => {
  const { fake, tool } = regionSetup(t, { evaluateError: "" });

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.match(out.text, /Top navigation and footer/u);
  assert.match(out.regionNote, /region "article" did not answer/u);
  assert.doesNotMatch(out.regionNote, /was not found on this page/u, "a reasonless no is not evidence about the page");
  assert.equal(evaluateCalls(fake).length, 1, "the answer we degrade on is not worth a retry");
});

test("a gateway that hangs on /evaluate costs one deadline and a note", async (t) => {
  // Bound by the shipped knob, not the client-wide fallback: `read.evaluateTimeoutMs` is the mechanism
  // the product has, and a test pinned through `client: { timeoutMs }` would stay green if it broke.
  const { fake, tool } = regionSetup(t, { evaluateHangsForMs: 500, config: { read: { evaluateTimeoutMs: 60 } } });

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.match(out.text, /Top navigation and footer/u, "the page already in hand is still the answer");
  assert.match(out.regionNote, /region "article" was not performed: gateway did not respond within 60ms/u);
  assert.equal(evaluateCalls(fake).length, 1, "retry: never means one attempt, and B.11 means one deadline");
});

test("a gateway with no /evaluate route says the scoping was not performed", async (t) => {
  const { fake, tool } = regionSetup(t, { evaluateRoute: false });

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.match(out.text, /Top navigation and footer/u);
  assert.match(out.regionNote, /region "article" was not performed: gateway has no \/evaluate route/u);
  assert.equal(evaluateCalls(fake).length, 1, "the missing route is discovered by one attempt, not by a retry budget");
});

test("a tab taken away after the snapshot costs the region, not the page", async (t) => {
  // Post-settle: the snapshot is already in hand, so the code that ends a `waitFor` before there is
  // a page to read only costs the enhancement here. It must not throw the page away.
  const { tool } = regionSetup(t, { dropsTabAfterSnapshot: true });

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.match(out.text, /Top navigation and footer/u, "a read does not throw away the page it already has");
  assert.match(out.regionNote, /region "article" was not performed: the browser tab/u);
});

test("an abort during the evaluate ends the read; it does not degrade into the page", async (t) => {
  const { fake, tool } = regionSetup(t, { evaluateHangsForMs: 300 });
  const controller = new AbortController();
  const running = tool.read({ url: REGION_URL, region: "article", signal: controller.signal }).catch((e) => e);

  const startedAt = Date.now();
  while (evaluateCalls(fake).length === 0 && Date.now() - startedAt < 2_000) await new Promise((r) => setTimeout(r, 5));
  assert.ok(evaluateCalls(fake).length, "the evaluate never started");
  controller.abort();

  const error = await running;
  assert.equal(error.code, "aborted", "the one code this call may not swallow into a note");
  assert.deepEqual(fake.liveTabs(), [], "the tab the aborted call opened is still closed");
});

test("region and schema together are refused before the page is fetched, naming both and the way out", async (t) => {
  const { fake, tool } = regionSetup(t);

  await assert.rejects(
    () =>
      tool.read({
        url: REGION_URL,
        region: "article",
        schema: { type: "object", properties: { title: { type: "string", "x-ref": "e1" } } },
      }),
    (error) => {
      assert.equal(error.code, "unsupported");
      assert.match(error.message, /"region"/u, "it has to name both halves of the pair");
      assert.match(error.message, /"schema"/u);
      assert.match(error.message, /refs come from the whole page/iu, "and say why the pair has no answer");
      assert.match(error.message, /drop one/iu, "and the way out, the `fresh`+`maxAgeMs` idiom");
      return true;
    },
  );

  assert.equal(opens(fake), 0, "the refusal comes before the navigation");
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0, "and zero navigations were made");
});

test("region is a closed token: a bogus, differently-cased or padded value is refused, and nothing is fetched", async (t) => {
  const { fake, tool } = regionSetup(t);

  for (const region of ["bogus", "Article", "article ", "ARTICLE", "", 5]) {
    await assert.rejects(
      () => tool.read({ url: REGION_URL, region }),
      (error) => {
        assert.equal(error.code, "unsupported", `${JSON.stringify(region)} is not the token`);
        assert.match(error.message, /unknown region/u, "it names the argument as the mistake, like the engine guard");
        assert.match(error.message, /"article"/u, "and names the remedy: the token that exists");
        return true;
      },
    );
  }

  assert.equal(opens(fake), 0);
  assert.equal(fake.state.calls.filter((c) => c.path !== "/").length, 0, "a refusal fetches nothing");
});

test("a genuinely short complete article caches: the bar is the page, not the region", async (t) => {
  const { fake, tool } = regionSetup(t);

  const first = await tool.read({ url: REGION_URL, region: "article" });
  const second = await tool.read({ url: REGION_URL, region: "article" });

  assert.ok(REGION_TEXT.length < 1_500, "the fixture stays thinner than read.settleMinChars on purpose");
  assert.equal(first.thinAfterWait, undefined, "a short region on a rendered page is not a skeleton");
  assert.equal(opens(fake), 1, "the region entry answers the second read");
  assert.equal(second.fromCache, true);
  assert.equal(second.text, REGION_TEXT);
  // The replay must claim the scoping the fresh read claimed — the fact rides on the stored value.
  assert.equal(second.regionApplied, true, "a cached region entry still says the read was scoped");
  assert.equal(second.regionPageChars, CHROME_PAGE.length, "with the page size the fresh read judged thinness on");
  assert.equal(evaluateCalls(fake).length, 1, "a cached region is not re-evaluated");
});

test("a genuinely empty page keeps today's thin posture and is not cached", async (t) => {
  // Thinness is a fact about the page: the region ask neither makes an unfinished render cacheable
  // nor hushes the note that says the page never arrived.
  const { fake, tool, cache } = setup(t, {
    snapshotScripts: new Map([["https://thin.test/", ['- heading "Nothing here" [level=1]']]]),
    config: { read: { settlePollMs: 10 } },
  });

  const out = await tool.read({ url: "https://thin.test/", region: "article" });
  await tool.read({ url: "https://thin.test/", region: "article" });

  assert.equal(out.thinAfterWait, true, "the page stayed thin, and today it says so");
  assert.match(out.regionNote, /was not found on this page/u);
  assert.equal(cache.size, 0, "a thin page stores nothing under any key");
  assert.equal(opens(fake), 2, "and the next read goes back to the gateway for it");
});

test("oversized region text is refused as its own note family, and nothing is stored", async (t) => {
  // F4: the `/evaluate` contract bounds no output, so the acceptance rule is the client's. Refused,
  // not truncated — a cut region would lie in `totalChars`/`hasMore` at the pagination cliff, and
  // the cap is config-sized, so it cannot be baked into the ADR-pinned constant.
  const cap = testConfig().read.maxCharsCeiling * REGION_MAX_TEXT_FACTOR;
  const { fake, tool, cache } = regionSetup(t, {
    regionContents: new Map([[REGION_URL, "x".repeat(cap + 1)]]),
  });

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.match(out.text, /Top navigation and footer/u, "the full page is the answer, unsliced by a region nobody accepted");
  assert.match(out.regionNote, new RegExp(`region "article" was too large to scope \\(over ${cap} chars\\)`, "u"), "its own wording, not the miss family");
  assert.doesNotMatch(out.regionNote, /was not found on this page/u, "'too large' is not evidence the page has no article");
  assert.equal(out.regionApplied, undefined, "a refused scoping may not claim itself");
  assert.equal(cache.get("read:https://news.test/post:0:article"), undefined, "what it returned was the full page — never an answer to a scoped ask");
  assert.equal(evaluateCalls(fake).length, 1, "one attempt, degrade as every other region failure does");
});

test("region text exactly at the cap is accepted — the bound is inclusive", async (t) => {
  // One character either side of `>` is the whole difference between this and the test above, and a
  // boundary nobody has watched green is a boundary nobody measured.
  const cap = testConfig().read.maxCharsCeiling * REGION_MAX_TEXT_FACTOR;
  const atCap = "y".repeat(cap);
  const { tool } = regionSetup(t, { regionContents: new Map([[REGION_URL, atCap]]) });

  const out = await tool.read({ url: REGION_URL, region: "article" });

  assert.equal(out.regionApplied, true, "at the cap is not over it");
  assert.equal(out.regionNote, undefined, "an accepted region has nothing to admit");
  assert.equal(out.totalChars, atCap.length, "and it speaks the region's full size");
});

test("a degraded region read never stores under the region key", async (t) => {
  // `src/cache.ts`'s "Failures are never stored", in region clothing: the full page this call fell
  // back to is not an answer to a scoped request, and must not become one for the next caller.
  const { fake, tool } = regionSetup(t, { evaluateMisses: true });

  const degraded = await tool.read({ url: REGION_URL, region: "article" });
  assert.match(degraded.text, /Top navigation and footer/u);
  assert.match(degraded.regionNote, /was not found on this page/u);
  assert.equal(degraded.regionApplied, undefined, "a degraded read is not a scoped one");

  fake.state.evaluateMisses = false;
  const retried = await tool.read({ url: REGION_URL, region: "article" });

  assert.equal(opens(fake), 2, "the degrade stored nothing, so the region is attempted again");
  assert.match(retried.text, /The article body/u, "and the retry gets the region, not a stored full page");
  assert.equal(evaluateCalls(fake).length, 2);
});

// The warm: a region read navigated to the whole page anyway, so it stores that page under the
// unscoped key too. The tool description's fallback — "read the region and extract on a later full
// read" — is what this makes free; the region store rule (`worthStoring`) is untouched.

test("a region hit warms the whole-page entry, so the fallback read costs no second navigation", async (t) => {
  const { fake, tool } = regionSetup(t);

  const scoped = await tool.read({ url: REGION_URL, region: "article" });
  assert.equal(scoped.regionApplied, true, "the navigation was a real region read");

  const plain = await tool.read({ url: REGION_URL });

  assert.equal(plain.fromCache, true, "the warmed entry answered the whole-page caller");
  assert.match(plain.text, /nav furniture/u, "and it was the whole page, not the region entry wearing a full key");
  assert.equal(opens(fake), 1, "one navigation served both asks");
  assert.equal(
    fake.state.calls.filter((c) => c.path.includes("/snapshot")).length,
    1,
    "the second read cost zero snapshots as well as zero opens",
  );
});

test("a region MISS still warms the whole-page entry: the miss note's own remedy is now free", async (t) => {
  // The note says the page had no region; the caller's next move is the full read the description
  // advertises. The navigation was already paid for and the page came from `/snapshot` — refusing to
  // warm it on a miss made the advertised fallback always cost a second one.
  const { fake, tool } = regionSetup(t, { evaluateMisses: true });

  const out = await tool.read({ url: REGION_URL, region: "article" });
  assert.match(out.regionNote, /was not found on this page/u, "a real miss, honestly noted");

  const plain = await tool.read({ url: REGION_URL });

  assert.equal(plain.fromCache, true, "the remedy the note points at costs no second navigation");
  assert.equal(opens(fake), 1);
});

test("a degraded region read still warms the whole-page entry — the navigation was real", async (t) => {
  // Same argument as the miss: the page in hand came from `/snapshot`, so the whole-page caller can
  // ride the navigation the degraded region read already paid for.
  const { fake, tool } = regionSetup(t, { evaluateRoute: false });

  const out = await tool.read({ url: REGION_URL, region: "article" });
  assert.match(out.regionNote, /was not performed/u);

  const plain = await tool.read({ url: REGION_URL });

  assert.equal(plain.fromCache, true, "the degrade cost the scoping, not the warm");
  assert.equal(opens(fake), 1);
});

test("a thin full page warms nothing — the storable gate holds the warm too", async (t) => {
  // The warm is not a second store rule: `storable` is the same bar the unscoped path applies, so an
  // unfinished render cannot freeze under the full key just because a region ask was in the room.
  const { fake, tool } = setup(t, {
    snapshotScripts: new Map([["https://thin.test/", ['- heading "Nothing here" [level=1]']]]),
    config: { read: { settlePollMs: 10 } },
  });

  await tool.read({ url: "https://thin.test/", region: "article" });
  const plain = await tool.read({ url: "https://thin.test/" });

  assert.equal(plain.fromCache, undefined, "a thin page warmed nothing under the full key");
  assert.equal(opens(fake), 2, "and the plain read navigates again");
});

test("a waitFor+region read warms nothing: the pair stays outside the cache in both directions", async (t) => {
  // The same `!params.schema && !params.waitFor` rule gates reads and writes, so a call with no key
  // neither consults the full entry nor writes it — the pair keeps its cache-disabling role.
  const { fake, tool } = regionSetup(t);

  await tool.read({ url: REGION_URL, region: "article", waitFor: "#late" });
  const plain = await tool.read({ url: REGION_URL });

  assert.equal(plain.fromCache, undefined, "nothing was warmed for it to ride");
  assert.equal(opens(fake), 2, "so it navigated — neither direction touched the cache");
});

test("a scoped entry cannot answer a whole-page read, and the other way round", async (t) => {
  // The `offset` precedent: whatever is not in the key is content another caller can be served.
  const { fake, tool } = regionSetup(t);

  const scoped = await tool.read({ url: REGION_URL, region: "article" });
  assert.match(scoped.text, /The article body/u);

  const full = await tool.read({ url: REGION_URL });
  // The separation is proved by content, not cost: the region read's own navigation warmed the full
  // entry (L8), so the whole-page caller rides it — and the region entry, were it ever served here,
  // would have spoken the article body instead of the chrome.
  assert.equal(full.fromCache, true, "the warmed full entry answered — never the region entry");
  assert.match(full.text, /nav furniture/u, "and the chrome must be there to find");
  assert.equal(opens(fake), 1, "the whole-page caller rode the region read's own navigation");

  const again = await tool.read({ url: REGION_URL, region: "article" });
  assert.equal(opens(fake), 1, "the region entry survived its neighbour");
  assert.equal(again.fromCache, true);

  // Both directions counted. The sequence above answers a full-page caller with a cold region key
  // only; with the full entry landed first and the region key still cold, the scoped read must
  // navigate rather than ride the page entry.
  const other = "https://news.test/other";
  fake.state.pageContents.set(other, CHROME_PAGE);
  fake.state.regionContents.set(other, REGION_TEXT);
  await tool.read({ url: other });
  const scopedCold = await tool.read({ url: other, region: "article" });

  assert.equal(opens(fake), 3, "a stored full page must not answer a scoped read either");
  assert.match(scopedCold.text, /The article body/u, "and it got the region, not the chrome it could have been served");
});

test("region works alongside waitFor, both notes may appear, and the pair is never cached", async (t) => {
  const { fake, tool, cache } = regionSetup(t, { waitSelectorMisses: true, evaluateMisses: true });

  const out = await tool.read({ url: REGION_URL, region: "article", waitFor: "#late" });
  await tool.read({ url: REGION_URL, region: "article", waitFor: "#late" });

  assert.match(out.text, /Top navigation and footer/u);
  assert.match(out.waitNote, /waitFor "#late" did not appear within 5000ms/u);
  assert.match(out.regionNote, /region "article" was not found on this page/u, "two enhancements failed, both are admitted");
  assert.equal(opens(fake), 2, "waitFor keeps its cache-disabling role with region along");
  assert.equal(cache.size, 0);
});

test("a truncated region read pages in region coordinates, and the continuation replays from the cache", async (t) => {
  // The coordinate check the stored region shape exists for: `nextOffset` addresses the region, so
  // continuing at the reported offset returns the rest of the *region* — not the chrome the page
  // would have served at that offset, and not the region's first screen again.
  const longRegion = `[article start] ${"region prose for the coordinate check. ".repeat(70)}`;
  const { fake, tool } = regionSetup(t, { regionContents: new Map([[REGION_URL, longRegion]]) });

  const first = await tool.read({ url: REGION_URL, region: "article", maxChars: 100 });
  assert.equal(first.truncated, true, "the budget sits under the region text");
  assert.equal(first.totalChars, longRegion.length, "the size reported is the region's, not the page's");
  assert.equal(first.nextOffset, 100, "the reported offset continues the region");
  assert.equal(first.text, longRegion.slice(0, 100));
  assert.doesNotMatch(first.text, /nav furniture/u, "the chrome never enters the budget");

  const repeated = await tool.read({ url: REGION_URL, region: "article", maxChars: 100 });
  assert.equal(repeated.fromCache, true, "the region entry answers the identical repeat");
  const afterFirst = opens(fake);
  const afterFirstEvaluates = evaluateCalls(fake).length;

  const cont = await tool.read({ url: REGION_URL, region: "article", maxChars: 100, offset: first.nextOffset });
  assert.equal(opens(fake), afterFirst + 1, "offset is part of the key, as it is for a page");
  assert.equal(cont.text, longRegion.slice(100, 200), "the continuation returns the rest of the REGION...");
  assert.doesNotMatch(cont.text, /nav furniture/u, "...not the chrome that lives at that offset on the page");
  assert.equal(cont.truncated, true, "and it is still under budget");
  assert.equal(cont.nextOffset, 200, "with its own nextOffset in region coordinates too");

  const contAgain = await tool.read({ url: REGION_URL, region: "article", maxChars: 100, offset: 100 });
  assert.equal(contAgain.fromCache, true, "the continuation entry answers the repeat");
  assert.equal(opens(fake), afterFirst + 1, "and the repeat costs no navigation...");
  assert.equal(evaluateCalls(fake).length, afterFirstEvaluates + 1, "...and no evaluate");
});

test("a sharer of a degraded region read gets the page with the note, and claims nothing else", async (t) => {
  // `single-flight-cache-has-two-read-paths`: a shared hit carries facts about the stored value,
  // never per-call claims. The note is a fact about the value — a sharer handed the degraded full
  // page must not read it as scoped text — while age, settle cost and the re-fetch claim stay
  // behind the paths that can evidence them.
  const { fake, tool } = regionSetup(t, { evaluateMisses: true });

  // Deterministic, the way the maxAgeMs sharer test is: `run` registers its in-flight entry in its
  // synchronous prefix and `Promise.all` evaluates left to right, so the left read always produces.
  const [producer, sharer] = await Promise.all([
    tool.read({ url: REGION_URL, region: "article" }),
    tool.read({ url: REGION_URL, region: "article" }),
  ]);

  assert.equal(opens(fake), 1, "two callers, one navigation");
  assert.equal(evaluateCalls(fake).length, 1, "and one evaluate between them");
  for (const [who, out] of [["the producer", producer], ["the sharer", sharer]]) {
    assert.match(out.text, /Top navigation and footer/u, `${who} got the page`);
    assert.equal(out.regionNote, 'region "article" was not found on this page', `${who} was told the scoping failed — a full page without its note is indistinguishable from scoped text`);
    assert.equal(out.fromCache, undefined, `${who} rode a navigation, not a cache hit`);
    assert.equal("pageAgeMs" in out, false, `${who} has no stored page to date`);
    assert.equal("settledInMs" in out, false, `${who} did not spend settle time it did not pay for`);
    assert.equal("refetched" in out, false, `${who} has no stale rejection for the claim to explain`);
  }

  // The hit counterpart: a shared success carries its text and no note.
  fake.state.evaluateMisses = false;
  const [hitProducer, hitSharer] = await Promise.all([
    tool.read({ url: REGION_URL, region: "article" }),
    tool.read({ url: REGION_URL, region: "article" }),
  ]);

  assert.equal(opens(fake), 2, "the degrade stored nothing, so this pair navigated for itself");
  for (const [who, out] of [["the producer", hitProducer], ["the sharer", hitSharer]]) {
    assert.equal(out.text, REGION_TEXT, `${who} got the region`);
    assert.equal(out.regionNote, undefined, `${who} has nothing to admit about a scoping that worked`);
  }
});

test("region + fresh replaces the region entry and warms the fresh page — never region text under the full key", async (t) => {
  const { fake, tool, cache } = regionSetup(t);

  const scoped = await tool.read({ url: REGION_URL, region: "article" });
  assert.match(scoped.text, /The article body/u);
  const full = await tool.read({ url: REGION_URL });
  assert.match(full.text, /nav furniture/u);
  assert.equal(opens(fake), 1, "the whole-page read rode the scoped read's own navigation (L8's warm)");
  // The key contract, pinned as the full-page tests pin theirs: one sentinel, inside the key function.
  assert.notEqual(cache.get("read:https://news.test/post:0:article"), undefined, "the region entry sits under the region key");
  assert.notEqual(cache.get("read:https://news.test/post:0:full"), undefined, "the page entry under the full key");

  // The region changes server-side; only a forced read goes and looks.
  fake.state.regionContents.set(REGION_URL, "REWRITTEN: a fresh article body, none of the old phrasing.");
  const forced = await tool.read({ url: REGION_URL, region: "article", fresh: true });
  assert.equal(opens(fake), 2, "fresh navigated — the only two navigations are the scoped read and this one");
  assert.equal(forced.fromCache, undefined, "a navigated page must not be labelled as cached");
  assert.match(forced.text, /REWRITTEN/u);

  const afterFull = await tool.read({ url: REGION_URL });
  // The forced read rewrites the region key with region text and refreshes the full key with the
  // fresh whole page — the drift this pins is region text under the full key, which the page here
  // still would not be if it had.
  assert.equal(opens(fake), 2, "the plain read rode the full-page entry — the forced region write stays off it as region text");
  assert.equal(afterFull.fromCache, true);
  assert.match(afterFull.text, /nav furniture/u, "and it is still the page, not the region written under the wrong key");
  assert.doesNotMatch(afterFull.text, /REWRITTEN/u, "the region's text never crosses into the full entry");

  const afterScoped = await tool.read({ url: REGION_URL, region: "article" });
  assert.equal(opens(fake), 2);
  assert.equal(afterScoped.fromCache, true, "the region entry was replaced, not left behind");
  assert.match(afterScoped.text, /REWRITTEN/u);
});

test("the region key is built from the normalized url, so one page is one entry however it is spelled", async (t) => {
  // `pageCacheKey` parses rather than pastes: keying on the raw ask would split host-case spellings
  // into two entries, and the fold the key promises would exist in the comment only.
  const spelled = "https://NEWS.test/post";
  const { fake, tool, cache } = regionSetup(t, {
    pageContents: new Map([[spelled, CHROME_PAGE]]),
    regionContents: new Map([[spelled, REGION_TEXT]]),
  });

  const first = await tool.read({ url: spelled, region: "article" });
  assert.equal(opens(fake), 1, "the first spelling navigated");
  const again = await tool.read({ url: REGION_URL, region: "article" });

  assert.equal(opens(fake), 1, "the differently-cased spelling hit the same entry");
  assert.equal(again.fromCache, true);
  assert.equal(again.text, first.text);
  assert.notEqual(cache.get("read:https://news.test/post:0:article"), undefined, "and it sits under the normalized key");
});

test("the region note reaches the model in brackets, the way the wait note does", async (t) => {
  const { config, client, cache } = regionSetup(t, { evaluateMisses: true });
  const extension = createExtension({ config, client, cache, userId: "u1" });

  const outcome = await extension.read({ url: REGION_URL, region: "article" });

  assert.match(outcome.text, /Top navigation and footer/u);
  assert.match(outcome.text, /\[region "article" was not found on this page\]/u, "the model must see the scoping did not happen");
  assert.doesNotMatch(outcome.text, /read scoped to/u, "the scoping claim belongs to hits only");
});

test("a region hit names the scoping in brackets, so scoped text is not just a short page", async (t) => {
  // F2's prose half: with no note at all, a returned region is indistinguishable from a whole page
  // that happened to look short — the model cannot tell that nav/footer were dropped.
  const { config, client, cache } = regionSetup(t);
  const extension = createExtension({ config, client, cache, userId: "u1" });

  const outcome = await extension.read({ url: REGION_URL, region: "article" });

  assert.match(outcome.text, /The article body/u);
  assert.match(
    outcome.text,
    new RegExp(`\\[read scoped to "article" — the page was ${CHROME_PAGE.length} chars, nav/footer excluded\\]`, "u"),
    "one bracketed line naming the scoping and the full page size",
  );
});

test("a thin page with a region hit puts the PAGE's size in the thin note, not the region's", async (t) => {
  // F2's arithmetic half: on a hit `totalChars` speaks region coordinates, so printing it in "page
  // was still only N chars" would report the article's size as the page's. The thinness was judged
  // on the whole page, and that is the number the note has to carry.
  const thinPage = '- heading "Nothing here" [level=1]';
  const { config, client, cache } = setup(t, {
    snapshotScripts: new Map([[REGION_URL, [thinPage]]]),
    regionContents: new Map([[REGION_URL, REGION_TEXT]]),
    config: { read: { waitForSettleMs: 60, settlePollMs: 10 } },
  });
  const extension = createExtension({ config, client, cache, userId: "u1" });

  const outcome = await extension.read({ url: REGION_URL, region: "article" });

  assert.match(outcome.text, new RegExp(`\\[page was still only ${thinPage.length} chars`, "u"), "the PAGE's count...");
  assert.doesNotMatch(outcome.text, new RegExp(`still only ${REGION_TEXT.length} chars`, "u"), "...not the region's");
});
