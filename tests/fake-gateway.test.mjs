/**
 * The fake gateway's own contract.
 *
 * `opens` is how the suite counts navigations — a cached read is proved by a count, not by the snapshot it
 * got back — and `openCalls` is the same predicate with the calls attached, for the tests that have to see
 * where each navigation went. Neither is tested by the tests that depend on it: a predicate that stopped
 * checking `method` would still count every navigation the real client can make, fail nothing, and quietly
 * start counting a request that was not one.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createFakeGateway, openCalls, opens } from "./helpers/fake_gateway.mjs";

test("a call counts as a navigation only when the gateway was asked to make one", () => {
  // Pushed straight into `state.calls` rather than sent through the fake's router: no client ever sends a
  // `GET /tabs/open`, so the router cannot produce the pair that separates "counted navigations" from
  // "counted requests to a path". This case tests the helper's predicate, not a production scenario.
  const fake = createFakeGateway();
  fake.state.calls.push(
    { method: "GET", path: "/tabs/open", body: undefined, headers: {} },
    { method: "POST", path: "/tabs/open", body: { url: "https://example.test/" }, headers: {} },
  );

  assert.equal(openCalls(fake).length, 1, "a `GET /tabs/open` reads the same path, it does not navigate");
  assert.equal(opens(fake), 1, "and the count says what the calls say");
});

// The /evaluate arm. The G.6/G.7 no-invention rule binds here: the fake answers a region only for a url a
// test registered, and a gateway state the real server cannot produce — a 404 for a page that merely has
// no region — must not be reachable by any route but the `evaluateRoute: false` knob.

const BASE = "http://gateway.test";
const ARTICLE = '- heading "The article"\n  - text: The one paragraph a test registered as this page\'s region.';

async function openTab(fake, userId, url) {
  const response = await fake.fetch(`${BASE}/tabs/open`, {
    method: "POST",
    body: JSON.stringify({ userId, url }),
  });
  const body = await response.json();
  return body.tabId;
}

async function evaluate(fake, userId, tabId, expression) {
  const response = await fake.fetch(`${BASE}/tabs/${tabId}/evaluate`, {
    method: "POST",
    body: JSON.stringify({ userId, expression }),
  });
  return { status: response.status, body: await response.json() };
}

const TEMPLATE =
  "(() => { const n = document.querySelector('article, [role=main], main'); return n?.innerText ?? null; })()";

test("/evaluate answers the region a test registered for the tab's url", async (t) => {
  const fake = createFakeGateway({ regionContents: new Map([["https://article.test/post", ARTICLE]]) });
  const tabId = await openTab(fake, "u1", "https://article.test/post");

  const { status, body } = await evaluate(fake, "u1", tabId, TEMPLATE);
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, result: ARTICLE });
});

test("an unregistered url honestly has no region: {ok:true, result:null}, never a 404", async (t) => {
  // pageContents registered, regionContents not: the region map is its own, and a page's snapshot text
  // is not a region the fake may hand back. A live `?.innerText` miss is null, so this is, too.
  const fake = createFakeGateway({ pageContents: new Map([["https://bare.test/", '- heading "Nothing registered"']]) });
  const tabId = await openTab(fake, "u1", "https://bare.test/");

  const { status, body } = await evaluate(fake, "u1", tabId, TEMPLATE);
  assert.equal(status, 200, "a page with no region is an answer, not a missing route");
  assert.deepEqual(body, { ok: true, result: null });
  // The miss is recorded, not just answered: a mistyped or redirected registration key answers
  // exactly like a page with no region, so a hit-test has to be able to tell them apart.
  assert.deepEqual(fake.state.evaluateUnmatched, ["https://bare.test/"], "the honest miss is recorded by url");
});

test("evaluateRoute: false is the only way to the 404 Cannot POST shape", async (t) => {
  const registration = [["https://article.test/post", ARTICLE]];
  // Default first: with the route on, a registered url answers — so the 404 below comes from the knob
  // and nothing else. A page that merely has no region gets `{ok:true, result:null}` instead (above).
  const on = createFakeGateway({ regionContents: new Map(registration) });
  const onTab = await openTab(on, "u1", "https://article.test/post");
  assert.deepEqual((await evaluate(on, "u1", onTab, TEMPLATE)).body, { ok: true, result: ARTICLE });

  const off = createFakeGateway({ regionContents: new Map(registration), evaluateRoute: false });
  const offTab = await openTab(off, "u1", "https://article.test/post");
  const { status, body } = await evaluate(off, "u1", offTab, TEMPLATE);
  assert.equal(status, 404);
  assert.equal(body.error, `Cannot POST /tabs/${offTab}/evaluate`);
});

test("evaluateMisses answers the honest no-match even over registered content", async (t) => {
  const fake = createFakeGateway({
    regionContents: new Map([["https://article.test/post", ARTICLE]]),
    evaluateMisses: true,
  });
  const tabId = await openTab(fake, "u1", "https://article.test/post");

  const { status, body } = await evaluate(fake, "u1", tabId, TEMPLATE);
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, result: null });
});

test("evaluateError hands the engine's refusal back as data, not as a thrown status", async (t) => {
  const fake = createFakeGateway({ evaluateError: "SecurityError: expression refused" });
  const tabId = await openTab(fake, "u1", "https://article.test/post");

  const { status, body } = await evaluate(fake, "u1", tabId, TEMPLATE);
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: false, error: "SecurityError: expression refused", tabId });
});

test("evaluateError of the empty string answers the bare refusal the recorded contract declares", async (t) => {
  const fake = createFakeGateway({ evaluateError: "" });
  const tabId = await openTab(fake, "u1", "https://article.test/post");

  const { status, body } = await evaluate(fake, "u1", tabId, TEMPLATE);
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: false, tabId });
});

test("an explicit evaluateError of undefined is not a scripted refusal", async (t) => {
  // A helper building options conditionally produces `evaluateError: undefined`, and `undefined`
  // next to `null` once meant every tab on that fake got the bare refusal. `undefined` and `null`
  // both mean "nothing scripted"; only a string scripts an answer.
  const fake = createFakeGateway({
    regionContents: new Map([["https://article.test/post", ARTICLE]]),
    evaluateError: undefined,
  });
  const tabId = await openTab(fake, "u1", "https://article.test/post");

  const { status, body } = await evaluate(fake, "u1", tabId, TEMPLATE);
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, result: ARTICLE }, "the registered region answers, not a refusal");
});

test("evaluateHangsForMs holds the request before answering", async (t) => {
  const fake = createFakeGateway({
    regionContents: new Map([["https://article.test/post", ARTICLE]]),
    evaluateHangsForMs: 40,
  });
  const tabId = await openTab(fake, "u1", "https://article.test/post");

  const startedAt = Date.now();
  const { status, body } = await evaluate(fake, "u1", tabId, TEMPLATE);
  assert.ok(Date.now() - startedAt >= 30, "the request must be held, not answered promptly");
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, result: ARTICLE });
});

test("the /evaluate call is recorded with the body it carried", async (t) => {
  const fake = createFakeGateway({ regionContents: new Map([["https://article.test/post", ARTICLE]]) });
  const tabId = await openTab(fake, "u1", "https://article.test/post");

  await evaluate(fake, "u1", tabId, TEMPLATE);
  const call = fake.state.calls.find((c) => c.method === "POST" && c.path === `/tabs/${tabId}/evaluate`);
  assert.ok(call, "the evaluate request must appear in the call log");
  assert.deepEqual(call.body, { userId: "u1", expression: TEMPLATE });
});
