/**
 * The registration surface, which no other test reaches.
 *
 * `session.test.mjs` drives the extension core directly, so a schema that drifts from the README, or
 * a description that stops telling the model about `resolve`/`offset`, would still ship green. This
 * file checks the contract with pi: what names, keys, and hints the model actually gets.
 */

import "./helpers/fetch_guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Check } from "typebox/value";

import registerExtension from "../src/camoufox-gateway.ts";
import { DEFAULT_CONFIG, ENGINE_NAMES, MAX_SEARCH_RESULTS, REGION_NAMES } from "../src/config.ts";
import { describeAge, READ_DESCRIPTION, SEARCH_DESCRIPTION } from "../src/extension.ts";
import { withFakeGateway, opens, openCalls } from "./helpers/fake_gateway.mjs";
import { enginePage, engineResultsUrl, RECORDED_SERP } from "./helpers/engine_page.mjs";
import { stageClock } from "./helpers/clock.mjs";

function stubPi() {
  const tools = [];
  const handlers = [];
  return {
    tools,
    handlers,
    registerTool(definition) {
      tools.push(definition);
    },
    on(event, handler) {
      handlers.push({ event, handler });
    },
  };
}

function registered() {
  const pi = stubPi();
  registerExtension(pi);
  return { pi, byName: Object.fromEntries(pi.tools.map((tool) => [tool.name, tool])) };
}

/**
 * Point the extension at a config file, with every ambient knob cleared.
 *
 * `loadConfig` applies the environment after the file, so a shell with `CAMOUFOX_GATEWAY_URL` set turns
 * any of these tests into a run against a gateway nobody configured.
 */
function withConfigFile(t, contents) {
  const dir = mkdtempSync(join(tmpdir(), "camoufox-config-"));
  const configPath = join(dir, "camoufox.json");
  writeFileSync(configPath, typeof contents === "string" ? contents : JSON.stringify(contents), "utf8");
  const ambient = Object.fromEntries(
    Object.keys(process.env).filter((key) => key.startsWith("CAMOUFOX_")).map((key) => [key, process.env[key]]),
  );
  const scrub = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("CAMOUFOX_")) delete process.env[key];
  };
  scrub();
  process.env.CAMOUFOX_CONFIG_PATH = configPath;
  t.after(() => {
    scrub();
    Object.assign(process.env, ambient);
    rmSync(dir, { recursive: true, force: true });
  });
  return configPath;
}

/**
 * One session per test, as production has one per pi session: a fresh id builds a fresh client.
 *
 * A function rather than one shared object because the fake gateway keys some of its own behaviour
 * (`consentWallOn`) on the *gateway* user id, which is this id prefixed by `session.ts`.
 */
function session(name) {
  return { ctx: { sessionManager: { getSessionId: () => name } }, userId: `pi-${name}` };
}

/**
 * That an argument reaches the tool through the *declared* surface and not past it.
 *
 * `execute` takes whatever it is handed, so an argument the schema never declared still works here —
 * which is exactly how a parameter can be tested while it does not exist. Both halves are needed:
 * `Check` proves the declared schema admits the value, and the key list proves the parameter is one a
 * caller was ever told about, since the declared properties are the only list a model is shown.
 */
function assertCallable(tool, args, label) {
  const declared = Object.keys(tool.parameters.properties);
  for (const key of Object.keys(args)) {
    assert.ok(declared.includes(key), `${label}: "${key}" is not a declared parameter, so pi would never forward it`);
  }
  assert.equal(Check(tool.parameters, args), true, `${label}: the declared schema rejects a call this test is making`);
}

/** Nothing a tool returns may carry a key its own `outputSchema` does not declare. */
function assertDeclaredBy(schema, value, label) {
  const declared = Object.keys(schema.properties);
  const extra = Object.keys(value).filter((key) => !declared.includes(key));
  assert.deepEqual(extra, [], `${label} returns keys its outputSchema does not declare`);
  const missing = (schema.required ?? []).filter((key) => !(key in value));
  assert.deepEqual(missing, [], `${label} is missing keys its outputSchema requires`);
}

/**
 * The bracketed notes `src/extension.ts` → `renderRead` appended, in document order.
 *
 * An absence assertion written against the whole rendered read is an assertion about the fixture: the body
 * is `defaultSnapshotFor` from `tests/helpers/fake_gateway.mjs`, so a sentence added there fails a cache
 * test that never mentioned it. Each note is one `[...]` line appended after the body, so this walks back
 * from the end over those lines. The `[continue with offset=…]` footer is dropped: it points a model at
 * the next slice rather than claiming anything about this fetch, so counting it would let a footer-only
 * result look like it carried a claim. No notes returns `[]` — which is honest for a navigation or a cold
 * cache, and is why every caller pairs an absence assertion with a presence one, so an empty list can
 * never stand in for "the note that should have been there isn't".
 */
function notesOf(result) {
  let text = result.content[0].text;
  // Dropped as a suffix, not a line: `renderRead` puts a blank line between the notes and the footer, so a
  // line-wise strip would leave that blank and stop the walk below before it reached any note.
  const footer = /\n\n\[continue with offset=\d+\]$/u.exec(text);
  if (footer) text = text.slice(0, footer.index);
  const lines = text.split("\n");
  const notes = [];
  while (lines.length > 0 && /^\[.*\]$/u.test(lines.at(-1))) notes.unshift(lines.pop());
  return notes;
}

test("registers exactly the two documented tools and a shutdown hook", () => {
  const { pi, byName } = registered();

  assert.deepEqual(Object.keys(byName).sort(), ["camoufox_read", "camoufox_search"]);
  assert.deepEqual(pi.handlers.map((h) => h.event), ["session_shutdown"]);
});

test("one session's shutdown releases only its own gateway session", async (t) => {
  // Two runtimes, one module-level map — production's shape. pi gives each session its own extension
  // runtime, so each registers its own handler, while `extensions` is shared by the whole process.
  // Tearing down everything in it meant one session's quit deleted every other session's client, cache,
  // and gateway-side tabs.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const fake = withFakeGateway(t);
  const quitting = registered();
  const surviving = registered();
  const a = session("pi-shutdown-a");
  const b = session("pi-shutdown-b");

  for (const [tools, s] of [[quitting.byName, a], [surviving.byName, b]]) {
    const built = await tools.camoufox_search.execute("id", { query: "camoufox" }, undefined, undefined, s.ctx);
    assert.equal(built.isError, undefined, `session ${s.userId} could not start`);
  }

  const deletionsFor = (userId) =>
    fake.state.calls.filter((call) => call.method === "DELETE" && call.path === `/sessions/${userId}`).length;
  const handler = quitting.pi.handlers.find((entry) => entry.event === "session_shutdown").handler;

  await handler({ type: "session_shutdown", reason: "quit" }, a.ctx);

  assert.equal(deletionsFor(a.userId), 1, "the session that shut down is the one released");
  assert.equal(deletionsFor(b.userId), 0, "a session still running keeps its tabs, client, and cache");

  const after = await surviving.byName.camoufox_search.execute("id", { query: "camoufox again" }, undefined, undefined, b.ctx);
  assert.equal(after.isError, undefined, "and it keeps answering afterwards");

  // Reload, session replacement, and process exit can converge on the same handler.
  await handler({ type: "session_shutdown", reason: "reload" }, a.ctx);
  assert.equal(deletionsFor(a.userId), 1, "a second shutdown for the same session is a no-op, not an error");
});

test("a shutdown whose session id cannot be derived releases nothing, and says nothing", async (t) => {
  // Teardown stays total. An id the sanitizer empties cannot name a session on the gateway, so there is
  // nothing of ours to release — and the same unusable id already stopped this session registering an
  // entry, so the only thing a throw here could achieve is an error at shutdown over nothing.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const fake = withFakeGateway(t);
  const handler = registered().pi.handlers.find((entry) => entry.event === "session_shutdown").handler;

  // Not rejecting *is* one of the two assertions: node:test fails this test if the handler throws.
  await handler({ type: "session_shutdown", reason: "quit" }, { sessionManager: { getSessionId: () => "///" } });

  assert.equal(
    fake.state.calls.filter((call) => call.method === "DELETE").length,
    0,
    "a session we cannot name is not a session we can release",
  );
});

test("a shutdown over a context that cannot answer still says so", async () => {
  // Only the derivation's own fault is swallowed. A `ctx` that throws on being read is a pi-side fault,
  // and swallowing it would leave a session unreleased with nothing reported — the class of bug this
  // handler exists to close.
  const handler = registered().pi.handlers.find((entry) => entry.event === "session_shutdown").handler;

  await assert.rejects(
    () =>
      handler(
        { type: "session_shutdown", reason: "quit" },
        {
          get sessionManager() {
            throw new Error("extension context invalidated");
          },
        },
      ),
    /extension context invalidated/u,
    "a fault that is not about the id must not be mistaken for one",
  );
});

test("the parameter objects match what README documents", () => {
  const { byName } = registered();

  assert.deepEqual(Object.keys(byName.camoufox_search.parameters.properties).sort(), ["content", "engine", "n", "perResultMaxChars", "query", "resolve"]);
  assert.deepEqual(Object.keys(byName.camoufox_read.parameters.properties).sort(), ["fresh", "maxAgeMs", "maxChars", "offset", "region", "schema", "url", "waitFor"]);

  // Making a key optional is a contract change the model cannot see; only `query` and `url` need
  // to be supplied.
  assert.deepEqual([...byName.camoufox_search.parameters.required].sort(), ["query"]);
  assert.deepEqual([...byName.camoufox_read.parameters.required].sort(), ["url"]);

  // Both tools are read-only against the gateway but reach the open web. `idempotentHint` is the
  // substantive one for search: repeat calls are cheap because of the SERP cache, and dropping it
  // would let pi treat a second search as a side effect.
  for (const tool of Object.values(byName)) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
    assert.equal(tool.annotations.idempotentHint, true);
  }
});

test("README states the signatures the schemas actually declare", () => {
  // The signature line is what a reader copies into a call, and it is the one place the whole parameter
  // list is written down outside the schema. Read off `README.md` rather than kept beside it: a second
  // copy of a list is a list that drifts, which is the same defect the description tests above exist for.
  // Search's copy drops `resolve` on purpose: the slot exists only so a stale call reaches the refusal,
  // and a signature offering a parameter the tool refuses would be a promise the code breaks.
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

  for (const [tool, dropped] of [["camoufox_read", []], ["camoufox_search", ["resolve"]]]) {
    const signature = readme.match(new RegExp(`^### \`${tool}\\(([^)]*)\\)\`$`, "mu"));
    assert.ok(signature, `README still carries the ${tool} signature line`);

    const documented = signature[1].split(", ").map((entry) => entry.trim().replace(/\?$/u, ""));
    assert.deepEqual(
      documented,
      Object.keys(registered().byName[tool].parameters.properties).filter((key) => !dropped.includes(key)),
      `the order in README is the order the schema declares, and neither has a parameter the other lacks (${tool})`,
    );
  }
});

test("every parameter is described before anything dereferences it", () => {
  // Runs first on purpose: without this guard a renamed key fails later tests with
  // "cannot read properties of undefined" instead of naming the missing description.
  const { byName } = registered();

  for (const [tool, definition] of Object.entries(byName)) {
    for (const [key, property] of Object.entries(definition.parameters.properties)) {
      assert.ok(property?.description, `${tool}.${key} has no description for the model to act on`);
    }
  }
});

test("a numeric parameter declares the type the tool actually accepts", () => {
  // Nothing in this repo validates tool arguments — pi checks none, and there is no `Value.Check` on
  // ours — so the declared `type` and `description` are the only signal a model gets before it calls.
  // A `Number` offering a fraction, a negative, or a string is a promise `src/tools/read.ts` breaks, which is
  // the reason `n` is already an `Integer`; these two were left behind by that ruling.
  const { byName } = registered();
  const read = byName.camoufox_read.parameters.properties;

  assert.equal(read.maxChars.type, "integer", "the guard refuses every other kind of number");
  assert.equal(read.offset.type, "integer", "and refuses a string or a fraction for the offset too");

  // The type name does not carry the floor, and `Integer` still admits values the guard refuses, so the
  // sentence has to. Naming the code is what lets a model stop retrying the same call.
  assert.match(read.maxChars.description, /1 or more/u, `"${read.maxChars.description}"`);
  assert.match(read.offset.description, /0 or more/u, `"${read.offset.description}"`);
  for (const key of ["maxChars", "offset"]) {
    assert.match(read[key].description, /unsupported/u, "and says how a refusal is coded");
  }
});

test("descriptions come from the core, not a second copy that can rot", () => {
  const { byName } = registered();

  assert.equal(byName.camoufox_search.description, SEARCH_DESCRIPTION);
  assert.equal(byName.camoufox_read.description, READ_DESCRIPTION);

  // The model only sees this text, so the choices it has to know about have to be in it.
  // The `/resolve:true/` anchor retired with the param (U1 refused it, U2 built `content`); U8 replaced
  // it with the teaching that took its place — a model that never learns `content:true` exists never
  // pays for it, and one that never learns the per-call rule pays for it on calls that needed no visit.
  assert.match(byName.camoufox_search.description, /titles/u);
  assert.match(byName.camoufox_search.description, /content:true/u, "the param has to be named, or nobody calls it");
  assert.match(byName.camoufox_search.description, /per call/iu, "and the per-call opt-in is said here or nowhere");
  assert.match(
    byName.camoufox_search.description,
    /search\.defaultPerResultMaxChars/u,
    "the per-result budget is named as a key, not quoted as a number",
  );
  assert.equal(
    byName.camoufox_search.description.includes(String(DEFAULT_CONFIG.search.defaultPerResultMaxChars)),
    false,
    `"${byName.camoufox_search.description}" quotes a number a user's config can contradict`,
  );
  assert.match(byName.camoufox_read.description, /offset/u);
  assert.match(byName.camoufox_read.description, /waitFor/u);
});

test("content mode's parameters follow the conventions their siblings set", () => {
  // The two new params join the file's own contract: a numeric param declares the type the guard
  // actually holds, descriptions name overridable settings instead of quoting numbers a config file
  // can contradict, and the `resolve` slot — kept only so a stale call reaches the refusal — says in
  // its own description that it is gone.
  const search = registered().byName.camoufox_search.parameters.properties;

  assert.equal(search.content.type, "boolean");
  assert.equal(search.perResultMaxChars.type, "integer", "the guard refuses a fraction, a negative and any string, so the schema may not offer one");

  assert.match(search.content.description, /top 5/u, `"${search.content.description}" does not say how many results get content`);
  // Review F2: the description is held to the guard it actually holds — `false` and absence are
  // working calls pinned by the suite, so the sentence may not claim they are refused.
  assert.doesNotMatch(search.content.description, /anything but true/iu, "false is the working explicit no — the description must not refuse it");
  assert.match(search.content.description, /not a boolean/iu, "the refusal it does perform: a value that is not a boolean");

  assert.match(search.resolve.description, /removed/iu, "the slot says the param is gone, not merely unused");
  assert.match(search.resolve.description, /content/u, "and points at the replacement from the tool's own contract");

  assert.match(search.perResultMaxChars.description, /1 or more/u, `"${search.perResultMaxChars.description}"`);
  assert.match(search.perResultMaxChars.description, /unsupported/u, "and says how a refusal is coded");
  assert.match(search.perResultMaxChars.description, /read\.maxCharsCeiling/u, "the ceiling belongs in the same sentence as the budget it bounds");
  assert.match(search.perResultMaxChars.description, /search\.defaultPerResultMaxChars/u, "the default is named as a key, not quoted as a number");
  assert.equal(
    search.perResultMaxChars.description.includes(String(DEFAULT_CONFIG.read.maxCharsCeiling)),
    false,
    `"${search.perResultMaxChars.description}" quotes a number a user's config can contradict`,
  );
});

test("the read description tells the model a staleness tolerance is one it can ask for", () => {
  // `fresh` is in the text because a model cannot otherwise know to reach for it, and `maxAgeMs` is the
  // other half of the same question — refused together, so a caller who knows neither can only guess.
  // One clause is the budget: this text is sent on every call, whatever the call was about.
  const { byName } = registered();

  assert.equal(byName.camoufox_read.description, READ_DESCRIPTION, "the surface still uses the exported constant");
  assert.match(byName.camoufox_read.description, /maxAgeMs/u, "the parameter has to be named, or nobody calls it");
  assert.match(byName.camoufox_read.description, /fresh/u, "and so does the knob it is refused alongside");
  // Every other duration in this repo is milliseconds and Jina's tolerance is seconds, so a description
  // that names the key without its unit is how a model asks for half an hour and gets thirty milliseconds.
  assert.match(byName.camoufox_read.description, /milliseconds/u, "the unit belongs in the one sentence the model reads");
  assert.match(byName.camoufox_read.description, /cach/u, "and so does what the number bounds: a stored page, not a wait");
});

test("parameter descriptions quote structural values and name the key for anything overridable", () => {
  const { byName } = registered();

  const search = byName.camoufox_search.parameters.properties;
  const read = byName.camoufox_read.parameters.properties;

  // Structural: one engine page is this wide whatever anyone configures, so quoting the number is
  // quoting a fact. Same for the engine names — but these two moved out of the description and into the
  // schema's own `enum`, which is where a name belongs: readable by the model, checkable by a caller, and
  // not a sentence that can drift away from the set it describes. Asserted against `enum`, so the guard
  // still holds the fact; the sentence no longer has to carry it.
  const nDescription = search.n.description;
  assert.match(nDescription, new RegExp(String(MAX_SEARCH_RESULTS), "u"), `"${nDescription}" does not quote MAX_SEARCH_RESULTS`);
  for (const engine of ENGINE_NAMES) {
    assert.ok(search.engine.enum.includes(engine), `"${JSON.stringify(search.engine.enum)}" is missing engine "${engine}"`);
  }

  // Overridable: these numbers belong to the user's config, which is read after this module is
  // imported. Interpolating `DEFAULT_CONFIG` here — which is what this test used to require — states a
  // resolved default as a promise, and is false for anyone who set the key. So the description names
  // the key and quotes no number a config file could contradict.
  assert.match(read.maxChars.description, /read\.defaultMaxChars/u, `"${read.maxChars.description}" does not name read.defaultMaxChars`);
  assert.match(read.maxChars.description, /read\.maxCharsCeiling/u, "the ceiling belongs in the same sentence as the budget it bounds");
  assert.equal(
    read.maxChars.description.includes(String(DEFAULT_CONFIG.read.defaultMaxChars)),
    false,
    `"${read.maxChars.description}" quotes a number a user's config can contradict`,
  );
  assert.match(read.waitFor.description, /read\.waitForTimeoutMs/u, `"${read.waitFor.description}" does not name read.waitForTimeoutMs`);
  assert.equal(
    read.waitFor.description.includes(String(DEFAULT_CONFIG.read.waitForTimeoutMs)),
    false,
    `"${read.waitFor.description}" quotes a number a user's config can contradict`,
  );
});

test("the configured timeoutMs is the deadline a call actually obeys", async (t) => {
  // The client used to carry its own `?? 30_000`, so a hand-built one ran on a deadline no document
  // mentioned and the number in the README could stop being the one that fires. It is required now, and
  // this is the wiring that proves it: 250ms from a config file, through `pi.registerTool`, into the
  // request the hung fake is still answering.
  const dir = mkdtempSync(join(tmpdir(), "camoufox-timeout-"));
  const configPath = join(dir, "camoufox.json");
  // `read.waitForTimeoutMs` and `read.evaluateTimeoutMs` have to stay under `timeoutMs` for the config
  // to be coherent at all — the rules that already refuse the contradictory pairs, so this fixture has
  // to satisfy them.
  const fixture = { gatewayUrl: "http://gateway.test:9377", timeoutMs: 250, read: { waitForTimeoutMs: 120, evaluateTimeoutMs: 120 } };
  writeFileSync(configPath, JSON.stringify(fixture), "utf8");
  const ambient = Object.fromEntries(
    Object.keys(process.env).filter((key) => key.startsWith("CAMOUFOX_")).map((key) => [key, process.env[key]]),
  );
  const scrub = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("CAMOUFOX_")) delete process.env[key];
  };
  scrub();
  process.env.CAMOUFOX_CONFIG_PATH = configPath;
  t.after(() => {
    scrub();
    Object.assign(process.env, ambient);
    rmSync(dir, { recursive: true, force: true });
  });

  // Long enough that answering at all would mean the client never cut it off; short enough that the
  // uncancellable fake timer does not become the suite's wall clock.
  withFakeGateway(t, { hangUrls: new Set(["https://slow.test/"]), hangForMs: 1_000 });
  const { byName } = registered();
  const ctx = { sessionManager: { getSessionId: () => "pi-configured-timeout" } };

  const started = Date.now();
  const result = await byName.camoufox_read.execute("id", { url: "https://slow.test/" }, undefined, () => undefined, ctx);

  // The message is only half of it: pi branches on `isError`, and a deadline that renders but never
  // flags is a different bug. Assert the shape, then the prose.
  assert.equal(result.isError, true, "an aborted call has to reach pi as a tool failure");
  // Both result shapes are 1-tuples by type (`ToolFailure`, and the two success returns), so pin the
  // tuple rather than defaulting it away: `content[0]?.text ?? ""` would make an empty array and an
  // empty message indistinguishable, which is less diagnostic than the crash it avoids.
  assert.equal(result.content.length, 1, "a tool result carries exactly one text block");
  const text = result.content[0].text;

  assert.match(text, /^timeout:/u, `"${text}" is not a deadline`);
  assert.match(text, /within 250ms/u, "the message names the configured number, not a default it invented");
  assert.ok(Date.now() - started < 5_000, "the call outlived its deadline instead of being aborted at 250ms");
});

test("the registered tool enforces the configured address guard end to end", async (t) => {
  // Every other url-policy test builds its own client, which proves the rule but not the wiring: this
  // one goes through `pi.registerTool`, config loading, and the client the extension actually makes.
  const dir = mkdtempSync(join(tmpdir(), "camoufox-guard-"));
  const configPath = join(dir, "camoufox.json");
  writeFileSync(configPath, JSON.stringify({ gatewayUrl: "http://gateway.test:9377", blockedHosts: ["internal.test"] }), "utf8");
  // `loadConfig` applies the environment *after* the file, so any ambient CAMOUFOX_* knob would win
  // over this test's config — `CAMOUFOX_ALLOW_PRIVATE_HOSTS=1` in a shell or a CI job pointed at a
  // gateway on a LAN turns the guard off and the assertion reads as a product regression. Clear every
  // knob this test does not own, not just the config path.
  const ambient = Object.fromEntries(
    Object.keys(process.env).filter((key) => key.startsWith("CAMOUFOX_")).map((key) => [key, process.env[key]]),
  );
  const scrub = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("CAMOUFOX_")) delete process.env[key];
  };
  scrub();
  process.env.CAMOUFOX_CONFIG_PATH = configPath;
  t.after(() => {
    scrub();
    Object.assign(process.env, ambient);
    rmSync(dir, { recursive: true, force: true });
  });

  const fake = withFakeGateway(t);
  const { byName } = registered();
  // Stable for the whole test, like production. A fresh id per call would build a new client every
  // time, so the cached per-session extension this test says it exercises would never be used.
  const ctx = { sessionManager: { getSessionId: () => "pi-guard-wiring" } };
  const call = (url) => byName.camoufox_read.execute("id", { url }, undefined, () => undefined, ctx);

  assert.match((await call("http://169.254.169.254/latest/meta-data/")).content[0].text, /private_network/u);
  assert.match((await call("https://internal.test/admin")).content[0].text, /host_blocked/u);
  assert.equal(opens(fake), 0, "neither tab was opened, not even to be refused");

  // Two ordinary reads: they both open a tab, so they show whether one extension is being reused.
  for (const url of ["https://example.test/one", "https://example.test/two"]) {
    assert.match((await call(url)).content[0].text, new RegExp(`Page: ${url}`, "u"), "the guard still lets ordinary urls through");
  }
  const opened = openCalls(fake);
  assert.equal(opened.length, 2);
  assert.equal(new Set(opened.map((c) => c.body?.userId)).size, 1, "both reads ran through the one extension built for this session");
});

test("a session id we cannot derive is reported as our own fault", async () => {
  // Nothing was dialled and no gateway is involved, so the code has to say so. It used to reach the
  // model as `gateway_error`, which is how a broken session id started a gateway investigation.
  const { byName } = registered();
  const ctx = { sessionManager: { getSessionId: () => "   " } };

  const result = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, () => undefined, ctx);

  assert.equal(result.isError, true);
  assert.equal(result.details.code, "internal_error");
  assert.match(result.content[0].text, /^internal_error:/u);
  assert.equal(/(^|\n)gateway_error:/u.test(result.content[0].text), false);
});

test("a config that will not load lends no url to the error it produces", async (t) => {
  // What this pins: a config fault is coded `config_error`, says nothing was sent, and names no
  // address. It is not the case that reaches the url a `gateway_unreachable` prints — `guard()` refuses
  // before anything is dialled — so where that url comes from is pinned separately, below.
  const dir = mkdtempSync(join(tmpdir(), "camoufox-failing-"));
  const configPath = join(dir, "camoufox.json");
  writeFileSync(configPath, '{ "gatewayTimout": 5 }', "utf8");
  const ambient = Object.fromEntries(
    Object.keys(process.env).filter((key) => key.startsWith("CAMOUFOX_")).map((key) => [key, process.env[key]]),
  );
  const scrub = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("CAMOUFOX_")) delete process.env[key];
  };
  scrub();
  process.env.CAMOUFOX_CONFIG_PATH = configPath;
  t.after(() => {
    scrub();
    Object.assign(process.env, ambient);
    rmSync(dir, { recursive: true, force: true });
  });

  const fake = withFakeGateway(t);
  const { byName } = registered();
  const ctx = { sessionManager: { getSessionId: () => "pi-broken-config" } };

  const result = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, () => undefined, ctx);

  assert.match(result.content[0].text, /^config_error:/u);
  assert.match(result.content[0].text, /unknown config key/u, "the key that is actually wrong");
  assert.match(result.content[0].text, /Nothing was sent to the gateway/u);
  assert.equal(result.content[0].text.includes(DEFAULT_CONFIG.gatewayUrl), false, `must not name "${DEFAULT_CONFIG.gatewayUrl}"`);
  // Counted, so "nothing was attempted" is a fact about the gateway rather than a sentence in a message.
  assert.equal(opens(fake), 0, "a config fault opens no tab");
  assert.equal(fake.state.calls.filter((c) => c.path.endsWith("/snapshot")).length, 0, "and reads no page");
  assert.equal(/(^|\n)gateway_error:/u.test(result.content[0].text), false, "a config fault is not a gateway fault");
});

test("the url a dead gateway names is the one this client was built with", async (t) => {
  // A pin on provenance, not a reproduced regression: the address in a failure message has to come from
  // the client that made the call. Read config on the error path instead and the second call below —
  // the one whose file is gone — prints a shipped default for a gateway nothing was dialled at.
  const dir = mkdtempSync(join(tmpdir(), "camoufox-provenance-"));
  const configPath = join(dir, "camoufox.json");
  writeFileSync(configPath, JSON.stringify({ gatewayUrl: "http://gateway.test:9377" }), "utf8");
  const ambient = Object.fromEntries(
    Object.keys(process.env).filter((key) => key.startsWith("CAMOUFOX_")).map((key) => [key, process.env[key]]),
  );
  const scrub = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("CAMOUFOX_")) delete process.env[key];
  };
  scrub();
  process.env.CAMOUFOX_CONFIG_PATH = configPath;
  t.after(() => {
    scrub();
    Object.assign(process.env, ambient);
    rmSync(dir, { recursive: true, force: true });
  });

  withFakeGateway(t, { unreachable: true });
  const { byName } = registered();
  // One session id for both calls, as in production: a fresh one would build a second client, and the
  // second message would then say nothing about the client the first one used.
  const ctx = { sessionManager: { getSessionId: () => "pi-url-provenance" } };
  const call = () => byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, () => undefined, ctx);

  const whileConfigured = await call();
  assert.equal(whileConfigured.details.code, "gateway_unreachable");
  assert.match(whileConfigured.content[0].text, /gateway\.test:9377/u, "the address this client dials");

  rmSync(configPath);

  const afterRemoval = await call();
  assert.equal(afterRemoval.details.code, "gateway_unreachable");
  assert.match(afterRemoval.content[0].text, /gateway\.test:9377/u, "still the client's own address with the file gone");
  assert.equal(
    afterRemoval.content[0].text.includes(DEFAULT_CONFIG.gatewayUrl),
    false,
    `a removed file must not put "${DEFAULT_CONFIG.gatewayUrl}" in the message`,
  );
});

test("the fresh parameter points at the setting rather than a copy of its value", () => {
  const description = registered().byName.camoufox_read.parameters.properties.fresh.description ?? "";
  // Interpolating the resolved TTL would tell a user who set `cache.pageMs` something about their own
  // config that was not true, and this extension has no way to know it at schema-build time.
  assert.match(description, /cache\.pageMs/u);
  assert.doesNotMatch(description, /\d+\s*(minute|second|hour)/u);
});

test("the staleness tolerance declares what the guard holds it to, and quotes no config number", () => {
  // Same three things `maxChars` and `offset` are held to, for the same reason: nothing validates tool
  // arguments, so the declared type and this sentence are the only signal a model gets before it calls.
  const maxAgeMs = registered().byName.camoufox_read.parameters.properties.maxAgeMs;

  assert.equal(maxAgeMs.type, "integer", "the guard refuses a fraction, a string and a negative alike");
  assert.ok(maxAgeMs.description, "described, like every other parameter");
  // `0` is the floor and it is legal — it is `fresh` spelled in milliseconds — so the sentence has to say
  // it, because `Integer` alone admits the negatives the guard refuses.
  assert.match(maxAgeMs.description, /0 or more/u, `"${maxAgeMs.description}" does not state its floor`);
  assert.match(maxAgeMs.description, /unsupported/u, "and says how a refusal is coded");
  // The bound it sits under belongs to the user's config, so the key is named and no millisecond count is
  // quoted: `cache.pageMs` is 10 minutes by default and is whatever a config file says it is.
  assert.match(maxAgeMs.description, /cache\.pageMs/u, `"${maxAgeMs.description}" does not name cache.pageMs`);
  assert.equal(
    maxAgeMs.description.includes(String(DEFAULT_CONFIG.cache.pageMs)),
    false,
    `"${maxAgeMs.description}" quotes a number a user's config can contradict`,
  );
  // The two are refused together, so the sentence has to say which one to drop rather than leave a model
  // to discover `fresh` by trial.
  assert.match(maxAgeMs.description, /fresh/u, `"${maxAgeMs.description}" does not say what fresh does differently`);
  // The comparison is strict (`!(ageMs < bound.maxAgeMs)`), so "a page this old is accepted" is a claim the
  // code does not honour — and the sentence cannot even hold it alongside its own "0 always navigates", which
  // is only true because nothing is accepted at age 0. A model reads this sentence and not the operator, so
  // it is the operator's wording that has to survive here.
  assert.doesNotMatch(
    maxAgeMs.description,
    /page (this|that) old/u,
    `"${maxAgeMs.description}" states the bound inclusively, which the strict test does not honour`,
  );
  assert.match(
    maxAgeMs.description,
    /younger than/u,
    `"${maxAgeMs.description}" does not say which side of the number a stored page has to be on`,
  );
});

test("the region parameter names the schema refusal the guard holds it to", () => {
  // The `maxAgeMs`/`fresh` convention again: the guard in `src/tools/read.ts` refuses `region`+
  // `schema` with code `unsupported`, and this sentence is the only place a model learns that
  // before spending a call on the pair.
  const region = registered().byName.camoufox_read.parameters.properties.region;

  assert.ok(region.description, "described, like every other parameter");
  assert.match(region.description, /unsupported/u, "a bad token is still coded where the model can see it");
  assert.match(region.description, /schema/u, `"${region.description}" does not name the combination the guard refuses`);
  assert.match(region.description, /drop one/iu, `"${region.description}" states the refusal without the way out`);
});

test("the region enum offers the imported vocabulary, not a hand-copied token", () => {
  // `engine`'s posture against `ENGINE_NAMES`, for the same reason: the pin is against the source of
  // truth the runtime guard holds, so a token added to `REGION_NAMES` moves the pin instead of
  // rotting it, and a schema that drifted from the guard goes red here rather than in production.
  const region = registered().byName.camoufox_read.parameters.properties.region;

  assert.deepEqual([...REGION_NAMES], region.enum, "the enum offers exactly the tokens the closed-token guard accepts");
  assert.match(region.description, /unsupported/u, "and says how a token outside them is coded");
});

// READ_DESCRIPTION is the other sentence a model reads about this knob, and it made the same inclusive claim
// ("up to that many milliseconds old will do"). The two are held to the same wording so they cannot drift
// apart in the one direction that is wrong.
test("the read description bounds a cached page strictly, the way the guard and the schema do", () => {
  assert.doesNotMatch(
    READ_DESCRIPTION,
    /up to [a-z0-9]+ ?(many )?milliseconds old|page this old/u,
    `"${READ_DESCRIPTION}" states the tolerance inclusively, which the strict test does not honour`,
  );
  assert.match(READ_DESCRIPTION, /younger than/u, `"${READ_DESCRIPTION}" does not say which side of the number counts`);
});

// Every other model-facing refusal is announced in this description ("Internal addresses are refused
// unless…"); the file refusal was the one that arrived unannounced.
test("the read description names the file refusal the classifier holds", () => {
  assert.match(
    READ_DESCRIPTION,
    /non_html_resource/u,
    `"${READ_DESCRIPTION}" leaves the file refusal uncoded where the model can see it`,
  );
  assert.match(
    READ_DESCRIPTION,
    /without being opened/u,
    `"${READ_DESCRIPTION}" does not say the refusal costs no navigation`,
  );
  // "Without being opened" is true of the caller-named url only; the redirect branch opens a tab
  // first and refuses at the destination. The README bullet splits the two — the model-facing
  // sentence has to hold the same line or it over-promises exactly where the classifier is weakest.
  assert.match(
    READ_DESCRIPTION,
    /redirects to such a file is refused at the destination/u,
    `"${READ_DESCRIPTION}" does not say a url that redirects to a file is refused at the destination`,
  );
});

test("the n schema offers only whole numbers, because the tool refuses anything else", () => {
  // `src/tools/search.ts` rejects a fractional count, so a `Type.Number` here would advertise a value the
  // code then refuses — a schema advertising an input the tool rejects is the same defect as a
  // description quoting a number a user's config can contradict.
  assert.equal(registered().byName.camoufox_search.parameters.properties.n.type, "integer");
});

test("the engine param enumerates, because only two names can ever be answered", () => {
  // `A.5`'s second half. This one was not a schema lying about the code — the tool does refuse anything
  // else — but the allowed set lived in a `description` string, where a model reads it as prose and a
  // caller cannot validate against it. `n` and `maxChars` were both fixed for the weaker reason.
  const engine = registered().byName.camoufox_search.parameters.properties.engine;

  assert.deepEqual(engine.enum, ["google", "duckduckgo"], "the choices are the schema, not the sentence");
  assert.match(engine.description, /unsupported/u, "and a refusal names the code it comes back as");
});

test("both tools declare an outputSchema, and return nothing it does not declare", async (t) => {
  // pi never validates `structuredContent` against `outputSchema` — the two agree only because someone
  // keeps them agreeing. Checked both directions: an undeclared key is a field a script is told to
  // ignore, and a missing required one is a contract the tool breaks on its own happy path.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t);
  const { byName } = registered();

  const { ctx } = session("pi-schema-drift");

  const search = await byName.camoufox_search.execute("id", { query: "camoufox" }, undefined, undefined, ctx);
  const read = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);

  assert.equal(search.isError, undefined, "a gateway that works must not be reported as one that did not");
  assert.equal(read.isError, undefined);
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "camoufox_search");
  assertDeclaredBy(byName.camoufox_read.outputSchema, read.structuredContent, "camoufox_read");
});

test("structured read hands back the page itself, not the prose wrapped around it", async (t) => {
  // The whole reason to declare an output schema: a programmatic caller otherwise receives the header,
  // the notes, and the continuation footer written for a model, and has to strip them to get the page.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-unwrapped-page");

  const read = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);

  assert.match(read.content[0].text, /^URL: https:\/\/example\.test\//u, "the model keeps its header");
  assert.equal(
    read.structuredContent.text.startsWith("URL:"),
    false,
    "the script does not get it",
  );
  assert.equal(read.structuredContent.url, "https://example.test/");
});

test("the README section an error code points a model at is still there", () => {
  // This repo's prose drifts as easily as its schemas: the commit that added "Structured results" deleted
  // the `## Error codes` heading, orphaning the table under it while the schema still sent a model there.
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const described = registered().byName.camoufox_search.outputSchema.properties.error.properties.code.description;

  assert.match(described, /Error codes/u, "the description names the section a model is sent to");
  assert.ok(readme.includes("\n## Error codes\n"), "and README still carries that heading");
});

test("a failed call answers with the same shape, plus the reason", async (t) => {
  // A refusal that changes shape is a second contract. The frame is empty-but-typed and `error` says why,
  // so a caller reads one object either way.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t, { unreachable: true });
  const { byName } = registered();

  const { ctx } = session("pi-failed-shape");

  const search = await byName.camoufox_search.execute("id", { query: "camoufox" }, undefined, undefined, ctx);
  const read = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);

  assert.equal(search.isError, true);
  assert.equal(search.structuredContent.error.code, "gateway_unreachable");
  assert.deepEqual(search.structuredContent.results, []);
  assert.equal(search.structuredContent.query, "camoufox", "the query a script asked for survives the failure");
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "a failed camoufox_search");

  assert.equal(read.isError, true);
  assert.equal(read.structuredContent.error.code, "gateway_unreachable");
  assert.equal(read.structuredContent.url, "https://example.test/", "the url asked for, since nothing was fetched");
  assert.equal(read.structuredContent.text, "");
  assert.equal(read.structuredContent.nextOffset, null, "null, not absent: there is nowhere to resume");
  assertDeclaredBy(byName.camoufox_read.outputSchema, read.structuredContent, "a failed camoufox_read");
});

test("an engine that fell through is reported to a script as well as to the model", async (t) => {
  // The chain's per-engine record used to exist only inside a sentence in the model's text. It is the
  // difference between "retry" and "file a bug", and a programmatic caller has an interest in it too.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const { ctx, userId } = session("pi-fell-through");
  // The engine that fell through to has to answer with a page somebody registered: a `duckduckgo:ok` step is
  // only honest while the page behind it is a recorded SERP and not the article the fake invents (G.6).
  const page = await enginePage("duckduckgo", "camoufox", RECORDED_SERP);
  withFakeGateway(t, { consentWallOn: new Set([userId]), ...page.fakeOptions });
  const { byName } = registered();

  const search = await byName.camoufox_search.execute("id", { query: "camoufox" }, undefined, undefined, ctx);

  assert.equal(search.structuredContent.engine, "duckduckgo");
  assert.deepEqual(
    search.structuredContent.tried.map((step) => `${step.engine}:${step.code}`),
    ["google:consent_wall", "duckduckgo:ok"],
  );
});

test("a chain that ran out hands a script the steps, not only the code", async (t) => {
  // The other half of that record: a call that never succeeded. The failure test above points at an
  // unreachable gateway, where nothing was attempted and `tried` is the frame's empty list — so the
  // passthrough that carries a real chain through `failure()` had never run.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const { ctx, userId } = session("pi-ran-out");
  const linkless = `- heading "DuckDuckGo" [level=1]\n${"- paragraph:\n  - text: nothing here is shaped like a link.\n".repeat(60)}`;
  assert.ok(linkless.length > 2_000, `needs to be past PARSEABLE_MIN_CHARS to be parse_error, got ${linkless.length}`);
  withFakeGateway(t, {
    consentWallOn: new Set([userId]),
    pageContents: new Map([[await engineResultsUrl("duckduckgo", "camoufox"), linkless]]),
  });
  const { byName } = registered();

  const search = await byName.camoufox_search.execute("id", { query: "camoufox" }, undefined, undefined, ctx);

  assert.equal(search.isError, true);
  assert.equal(search.structuredContent.error.code, "consent_wall", "the first engine still leads");
  assert.deepEqual(
    search.structuredContent.tried.map((step) => `${step.engine}:${step.code}`),
    ["google:consent_wall", "duckduckgo:parse_error"],
  );
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "an exhausted camoufox_search");
});

test("the two width counts reach structuredContent, not just the prose", async (t) => {
  // `assertDeclaredBy` only checks declared-ness, so an optional key nobody ever produces is invisible to
  // it — and the schema-drift guard's own call, the default SERP with no `n`, can only produce `shortBy`.
  // These two are the keys the output contract declares and the registration boundary maps field by
  // field, so that boundary is where they have to be seen being produced.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const page = Array.from(
    { length: 12 },
    (_unused, i) => `- link "Wide ${i + 1}" [e${i + 1}]:\n  - /url: https://example.test/w${i + 1}\n  - text: snippet ${i + 1}`,
  ).join("\n");
  withFakeGateway(t, { pageContents: new Map([[await engineResultsUrl("google", "camoufox"), page]]) });
  const { byName } = registered();
  const { ctx } = session("pi-wide-page");

  const search = await byName.camoufox_search.execute("id", { query: "camoufox", n: 50 }, undefined, undefined, ctx);

  assert.equal(search.isError, undefined, "a search that worked must not be reported as one that did not");
  assert.equal(search.structuredContent.clampedTo, 10, "the ask past the ceiling");
  assert.equal(search.structuredContent.pageCarried, 12, "the page wider than what returned");
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "a capped camoufox_search");
});

test("the time a search waited for its SERP reaches structuredContent, not just the prose", async (t) => {
  // The same guard as the two width counts, and for the same reason: `assertDeclaredBy` cannot see an
  // optional key no call ever produces, and this one is produced by a page that renders late.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const skeleton = `- heading "camoufox"\n- navigation:\n  - link "Allt" [e1]\n  - link "Webb" [e2]`;
  const served = `${skeleton}\n- link "Camoufox" [e3]:\n  - /url: https://camoufox.com\n  - text: An anti-detect browser.`;
  withFakeGateway(t, {
    snapshotScripts: new Map([[await engineResultsUrl("google", "late"), [skeleton, served]]]),
  });
  const { byName } = registered();
  const { ctx } = session("pi-slow-serp");

  const search = await byName.camoufox_search.execute("id", { query: "late", n: 1 }, undefined, undefined, ctx);

  assert.equal(search.isError, undefined, "a search that worked must not be reported as one that did not");
  assert.equal(typeof search.structuredContent.settledInMs, "number", "the cost of the fetch is data, not only prose");
  assert.match(search.content[0].text, /\(waited \d+ms for the page to render\)/u, "and the model is told the same fact");
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "a slow camoufox_search");
});

test("a degraded region read reaches structuredContent, not just the prose", async (t) => {
  // `region` and `regionNote` entered the registered contract unasserted (F6): every other field has
  // a "reaches structuredContent" test, and an optional key nobody ever produces is invisible to
  // `assertDeclaredBy`. The fake's honest miss shape — `{ok:true, result:null}` — drives the degrade.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t, { evaluateMisses: true });
  const { byName } = registered();
  const { ctx } = session("pi-region-miss");

  const read = await byName.camoufox_read.execute("id", { url: "https://example.test/article", region: "article" }, undefined, undefined, ctx);

  assert.equal(read.isError, undefined, "a read that fell back to the page worked, it did not fail");
  assert.match(read.structuredContent.regionNote, /region "article" was not found on this page/u, "the data caller gets the miss as data");
  assertDeclaredBy(byName.camoufox_read.outputSchema, read.structuredContent, "a degraded camoufox_read");
  assert.deepEqual(
    notesOf(read),
    ['[region "article" was not found on this page]'],
    "and the model gets the same miss in the trailing notes — one note, not zero and not a stray claim",
  );
});

test("a degraded content visit keeps its exact code in structuredContent", async (t) => {
  // `visitError` is declared by the search output schema and copied field by field by `searchResult`,
  // and `assertDeclaredBy` cannot see an optional key no call ever produced. One consent wall, one
  // suffix refusal, one readable page — the codes are `read`'s, verbatim, at the registration boundary.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const query = "structured-degrade";
  const ok = "https://ok.test/page";
  const wall = "https://wall.test/page";
  const pdf = "https://files.test/facts.pdf";
  const serp = [ok, wall, pdf]
    .map((url, i) => `- link "S ${i + 1}" [e${i + 2}]:\n  - /url: ${url}\n  - text: snippet ${i + 1}`)
    .join("\n");
  withFakeGateway(t, {
    pageContents: new Map([
      [await engineResultsUrl("google", query), serp],
      [ok, `BODY\n${"filler ".repeat(300)}`],
      [wall, '- main:\n  - heading "Before you continue to Google" [level=1]\n  - text: confirm you are not a robot'],
      [pdf, "%PDF-1.4 bytes nobody should snapshot"],
    ]),
  });
  const { byName } = registered();
  const { ctx } = session("pi-u4-degraded");

  const search = await byName.camoufox_search.execute("id", { query, content: true }, undefined, undefined, ctx);

  assert.equal(search.isError, undefined, "a degraded visit must not fail the call");
  assert.equal(typeof search.structuredContent.results[0].content, "string", "the readable result carries its block");
  assert.equal(search.structuredContent.results[1].visitError.code, "consent_wall");
  assert.equal(search.structuredContent.results[2].visitError.code, "non_html_resource");
  assert.equal(search.structuredContent.results[1].content, undefined, "a degraded result carries no block");
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "a content search with degraded visits");
});

test("an aborted content search reaches pi as a failedSearch carrying the aborted code", async (t) => {
  // The `failure()` frame's coverage for the one code content mode re-throws: a cancel mid-visit must
  // land as `isError` with the empty search frame and `aborted`, not as a half-visited outcome. The
  // cancel rides pi's own signal, fired from the first forwarded visit-open note.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const query = "structured-abort";
  const urls = ["a", "b", "c"].map((letter) => `https://abort-${letter}.test/page`);
  const skeleton = '- heading "Loading" [level=1]\n  - text: still loading';
  const serp = urls
    .map((url, i) => `- link "A ${i + 1}" [e${i + 2}]:\n  - /url: ${url}\n  - text: snippet ${i + 1}`)
    .join("\n");
  const fake = withFakeGateway(t, {
    pageContents: new Map([[await engineResultsUrl("google", query), serp]]),
    snapshotScripts: new Map(urls.map((url) => [url, [skeleton, `BODY-${url}\n${"filler ".repeat(300)}`]])),
  });
  const { byName } = registered();
  const { ctx } = session("pi-u4-abort");
  const controller = new AbortController();
  let cancelScheduled = false;

  const search = await byName.camoufox_search.execute(
    "id",
    { query, content: true },
    controller.signal,
    (update) => {
      // The first visit-open note: the SERP is already served, the visits have begun.
      if (!cancelScheduled && /^opening /u.test(update?.content?.[0]?.text ?? "")) {
        cancelScheduled = true;
        setTimeout(() => controller.abort(), 30);
      }
    },
    ctx,
  );

  assert.equal(search.isError, true, "a cancelled call reaches pi as a tool failure");
  assert.equal(search.structuredContent.error.code, "aborted");
  assert.deepEqual(search.structuredContent.results, [], "the failedSearch frame, not a half-visited outcome");
  assert.deepEqual(search.structuredContent.tried, []);
  assert.equal(search.structuredContent.query, query, "the query a script asked for survives the cancel");
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "an aborted camoufox_search");

  // The visits in flight close through their own quiet `finally`; give those DELETEs their turn
  // before the hooks count. A real leak never clears, so this waits out closes, not missing ones.
  for (let attempt = 0; attempt < 40 && fake.liveTabs().length > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(fake.liveTabs(), [], "no tab survived the cancel");
});

test("a region hit reaches structuredContent, not just the prose", async (t) => {
  // The hit counterpart of the degrade above: `regionApplied` and `regionPageChars` are the fields
  // F2 added, and the registration boundary is where a script reads them.
  const url = "https://example.test/article";
  const chromePage = [
    '- heading "A page with furniture" [level=1]',
    ...Array.from(
      { length: 14 },
      (_unused, index) => `  - text: paragraph ${index + 1} of nav furniture, crumb trails and newsletter signups, long enough to read as a rendered page rather than a skeleton.`,
    ),
  ].join("\n");
  const articleText = "The article body: one clean paragraph that is all the caller wanted, none of the page furniture in it.";
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t, {
    pageContents: new Map([[url, chromePage]]),
    regionContents: new Map([[url, articleText]]),
  });
  const { byName } = registered();
  const { ctx } = session("pi-region-hit");

  const read = await byName.camoufox_read.execute("id", { url, region: "article" }, undefined, undefined, ctx);

  assert.equal(read.isError, undefined);
  assert.equal(read.structuredContent.regionApplied, true, "the scoping fact is data, not only a missing note");
  assert.equal(read.structuredContent.regionPageChars, chromePage.length, "and the page it scoped out is counted, not guessed");
  assertDeclaredBy(byName.camoufox_read.outputSchema, read.structuredContent, "a scoped camoufox_read");
});

test("a read says what it is doing while it does it", async (t) => {
  // A read can spend seconds waiting for a page to render, with nothing reaching pi's UI in between.
  // `onUpdate` was received and dropped; this is the plumbing, not the wording.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-read-notes");
  const notes = [];

  const read = await byName.camoufox_read.execute(
    "id",
    { url: "https://example.test/", waitFor: "#main" },
    undefined,
    (update) => notes.push(update.content[0].text),
    ctx,
  );

  assert.equal(read.isError, undefined);
  assert.ok(notes.includes('opening https://example.test/'), `no open note in ${JSON.stringify(notes)}`);
  assert.ok(notes.includes('waiting for "#main"'), `no wait note in ${JSON.stringify(notes)}`);
});

test("a search names the engine it is trying, before it tries it", async (t) => {
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const { ctx, userId } = session("pi-search-notes");
  // Registered too, though nothing here can go red on it: these notes are emitted before each attempt, so this
  // case passes with every engine failing — a weakness of its own, filed as a follow-up rather than widened here.
  const page = await enginePage("duckduckgo", "camoufox", RECORDED_SERP);
  withFakeGateway(t, { consentWallOn: new Set([userId]), ...page.fakeOptions });
  const { byName } = registered();
  const notes = [];

  await byName.camoufox_search.execute(
    "id",
    { query: "camoufox" },
    undefined,
    (update) => notes.push(update.content[0].text),
    ctx,
  );

  assert.deepEqual(notes, ['searching "camoufox" with google', 'searching "camoufox" with duckduckgo']);
});

// --- what a cached page says about its age ------------------------------------------------------

const MINUTE = 60_000;

test("notesOf returns the notes renderRead appended, and not the page they were appended to", async (t) => {
  // Every absence assertion in this block is about the *notes*, so this is the guard that keeps `notesOf`
  // from being the whole document in disguise — a helper that returned the document would make each of
  // them pass without checking anything. One note-bearing result and one note-free result, side by side:
  // they must come back different, and the note-bearing one must not be carrying the article with it.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-notes-of");
  const clock = stageClock(t, 1_000_000);

  const cold = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  assert.equal(cold.isError, undefined, "the read that fills the cache has to have worked");
  clock.advance(2 * MINUTE);
  const cached = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  const text = cached.content[0].text;

  assert.deepEqual(notesOf(cold), [], "a navigation that cached nothing has no notes to return");
  assert.equal(notesOf(cached).length, 1, `one cache note, got ${JSON.stringify(notesOf(cached))}`);
  assert.match(notesOf(cached)[0], /^\[served from the page cache — /u, "a note is the whole bracketed segment, brackets included");
  assert.match(text, /Paragraph 1 of the article/u, "the document does carry page prose —");
  assert.equal(
    notesOf(cached).some((note) => note.includes("Paragraph 1 of the article")),
    false,
    "and none of it reaches the notes, which is what makes an absence assertion there mean something",
  );

  // The third case the helper has to get right is the one that cannot be seen from either of those: the
  // same cached page sliced short, so the `[continue with offset=…]` footer is appended after the note.
  // It is a pointer to the next slice, not a claim about this fetch, so it is not one of the notes.
  const short = await byName.camoufox_read.execute("id", { url: "https://example.test/", maxChars: 200 }, undefined, undefined, ctx);
  assert.equal(short.isError, undefined, "the truncated read has to have worked");
  assert.match(short.content[0].text, /\n\n\[continue with offset=\d+\]$/u, "this result does carry the footer —");
  assert.deepEqual(notesOf(short), notesOf(cached), "and dropping it leaves exactly the notes the untruncated read had");
});

test("a cached read tells the model the page's age, and the tolerance it met", async (t) => {
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const fake = withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-age-and-tolerance");
  const clock = stageClock(t, 1_000_000);

  const first = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  assert.equal(first.isError, undefined, "the read that filled the cache has to have worked");
  clock.advance(4 * MINUTE);

  // The parameter is declared now, so this call goes through the surface a caller actually has: every key
  // is one the schema declares, and the declared schema admits the value.
  const args = { url: "https://example.test/", maxAgeMs: 5 * MINUTE };
  assertCallable(byName.camoufox_read, args, "a bounded camoufox_read");
  const hit = await byName.camoufox_read.execute("id", args, undefined, undefined, ctx);

  assert.equal(opens(fake), 1, "a page inside the tolerance cost no second navigation");
  assert.equal(hit.structuredContent.fromCache, true);
  // Both numbers have to reach the prose. A model that cannot see a page's age cannot decide whether to
  // ask for `fresh`, and a model that cannot see the bound it set cannot tell a hit it approved from one
  // it merely got.
  assert.match(hit.content[0].text, /this copy is 240s old/u, "the age is in the text a model reads, not only in details");
  assert.match(hit.content[0].text, /within your 300s tolerance/u, "and so is the tolerance that accepted it");
  assert.equal(hit.structuredContent.pageAgeMs, 4 * MINUTE, "the stored value stays milliseconds; only the printed form is trimmed");
  assert.equal(hit.structuredContent.maxAgeMs, 5 * MINUTE, "and the caller's own ask travels with it");
  assertDeclaredBy(byName.camoufox_read.outputSchema, hit.structuredContent, "an aged camoufox_read");
});

test("a cached read with no tolerance says the age and invents no bound", async (t) => {
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const fake = withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-age-no-tolerance");
  const clock = stageClock(t, 1_000_000);

  await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  clock.advance(2 * MINUTE);
  const hit = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);

  assert.equal(opens(fake), 1, "the age sentence must not cost a navigation to produce");
  // The other half of the pair: the age is said on every hit, and the tolerance only on a bounded one.
  // A note that named a bound nobody set would be the output claiming more than the call said. Both
  // assertions read the notes and not the document: the age sentence is a note's content, so asking the
  // page body about it would make the fixture the thing under test — and the first line is what stops the
  // second passing vacuously on a result that had no notes at all.
  const notes = notesOf(hit).join("\n");
  assert.match(notes, /this copy is 120s old/u, "the age is claimed whether or not anyone asked");
  assert.equal(/tolerance|maxAgeMs/iu.test(notes), false, "and no bound is mentioned when none was set");
  assert.equal("maxAgeMs" in hit.structuredContent, false, "absent, not undefined");
  assertDeclaredBy(byName.camoufox_read.outputSchema, hit.structuredContent, "an unbounded camoufox_read");
});

test("a re-fetch the tolerance forced says so, where a cold cache says nothing", async (t) => {
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const fake = withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-tolerance-dropped");
  const clock = stageClock(t, 1_000_000);

  await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  clock.advance(4 * MINUTE);
  const droppedArgs = { url: "https://example.test/", maxAgeMs: MINUTE };
  assertCallable(byName.camoufox_read, droppedArgs, "a tolerance the stored page overshoots");
  const dropped = await byName.camoufox_read.execute("id", droppedArgs, undefined, undefined, ctx);

  assert.equal(opens(fake), 2, "the tolerance spent a navigation, and the note is what makes that visible");
  // All three of these read the notes, not the document — the page body is fixture prose and can say
  // anything about being old or re-fetched. The first is also the presence half for the two absences
  // below it: it proves the drop note exists, so their emptiness is a distinction and not a blind spot.
  const droppedNotes = notesOf(dropped).join("\n");
  assert.match(
    droppedNotes,
    /\[re-fetched: the stored page was 240s old, over your maxAgeMs\]/u,
    "the note says it was re-fetched and names the age that cost it",
  );
  assert.equal(dropped.structuredContent.staleSkippedMs, 4 * MINUTE, "the same fact, as a number, for a script");
  assert.equal(/this copy is 240s old/u.test(droppedNotes), false, "the page it answered with was just fetched, so it has no age");

  // The reason the note exists at all: a guard rejection and a cold cache used to be the same output.
  const coldArgs = { url: "https://other.test/", maxAgeMs: MINUTE };
  assertCallable(byName.camoufox_read, coldArgs, "a bounded read of a cold cache");
  const cold = await byName.camoufox_read.execute("id", coldArgs, undefined, undefined, ctx);
  assert.equal(opens(fake), 3, "a cold cache costs the same navigation...");
  assert.equal(/re-fetched:/u.test(notesOf(cold).join("\n")), false, "...and this sentence is the only thing that tells them apart");
  assert.equal("staleSkippedMs" in cold.structuredContent, false, "nothing was rejected, so nothing is claimed");
  assertDeclaredBy(byName.camoufox_read.outputSchema, cold.structuredContent, "a cold camoufox_read");
});

test("a re-fetch is claimed only by the call that paid for it", async (t) => {
  // The boundary half of the pair: two callers, one stale entry, one navigation. What each may say about
  // that navigation is a per-call claim, and the model only ever gets the sentence.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  const fake = withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-tolerance-shared");
  const clock = stageClock(t, 1_000_000);

  await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  clock.advance(4 * MINUTE);

  const pairArgs = { url: "https://example.test/", maxAgeMs: MINUTE };
  assertCallable(byName.camoufox_read, pairArgs, "two callers over one over-tolerance entry");
  // Left to right, and the left call registers its in-flight entry before its first `await`, so which
  // caller produces and which rides is fixed by the language rather than by the gateway's timing.
  const [producer, sharer] = await Promise.all([
    byName.camoufox_read.execute("id", pairArgs, undefined, undefined, ctx),
    byName.camoufox_read.execute("id", pairArgs, undefined, undefined, ctx),
  ]);

  assert.equal(producer.isError, undefined, "the call that navigated must have worked");
  assert.equal(sharer.isError, undefined, "and the call that rode it too, or its notes say nothing");
  assert.equal(opens(fake), 2, "one navigation for the pair, on top of the read that filled the cache");

  const producerNotes = notesOf(producer).join("\n");
  const sharerNotes = notesOf(sharer).join("\n");

  // The producer's sentence is the one that already existed, pinned verbatim: it did the work.
  assert.match(
    producerNotes,
    /\[re-fetched: the stored page was 240s old, over your maxAgeMs\]/u,
    "the caller that navigated still says it re-fetched, and names the age that cost it",
  );
  assert.equal(producer.structuredContent.refetched, true, "and says it numerically, for a script");

  // The sharer was refused the same stored page by its own bound — that stays said — but it opened no
  // tab, so the sentence it gets may not claim a re-fetch.
  assert.equal(sharer.structuredContent.staleSkippedMs, 4 * MINUTE, "the rejection is a fact about this caller's ask, not about its cost");
  assert.equal(sharer.structuredContent.refetched, false, "this call ran no navigation");
  assert.match(
    sharerNotes,
    /\[your maxAgeMs rejected a stored page 240s old; this call did not navigate\]/u,
    "the note says what was refused and says plainly that this call navigated nothing",
  );
  // Read off the notes, not the document: the body is fixture prose. This is the whole defect — before
  // the fix the sharer got the producer's sentence, which is indistinguishable from this one by regex.
  assert.equal(/re-fetched:/u.test(sharerNotes), false, "the sharer claims no re-fetch it did not pay for");
  assert.equal(/this copy is 240s old/u.test(sharerNotes), false, "and it claims no age either");
  assertDeclaredBy(byName.camoufox_read.outputSchema, sharer.structuredContent, "a camoufox_read that rode another call's navigation");
});

test("the age fields are declared by the output schema, and absent on a plain read", async (t) => {
  // `assertDeclaredBy` only sees a field a call actually produced, so a field declared and never copied,
  // or copied and never declared, needs the schema read directly — and a field copied on a call that had
  // nothing to say about it needs the key to be *absent*, the way `fromCache` is held to.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-age-fields-declared");

  const declared = Object.keys(byName.camoufox_read.outputSchema.properties);
  for (const field of ["pageAgeMs", "staleSkippedMs", "maxAgeMs", "refetched"]) {
    assert.ok(declared.includes(field), `${field} is a field the boundary copies, so it must be declared`);
  }

  const read = await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  assert.equal(read.isError, undefined);
  for (const field of ["pageAgeMs", "staleSkippedMs", "maxAgeMs", "refetched"]) {
    assert.equal(field in read.structuredContent, false, `${field} must be absent on a read that has nothing to claim about it`);
  }
  assertDeclaredBy(byName.camoufox_read.outputSchema, read.structuredContent, "a plain camoufox_read");
});

test("a maxAgeMs sent as the schema declares it is forwarded, and comes back on the result", async (t) => {
  // The boundary, not the cache: the declared schema admits the parameter, the call is not an error, and
  // both numbers the tolerance produced survive into `structuredContent`. `execute` accepts anything, so
  // what is checked here is that this is a call the declared surface admits. That a page inside the
  // tolerance costs no navigation is the cache's own claim — `a cached read tells the model the page's
  // age, and the tolerance it met` pins it, and this does not duplicate it.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377" });
  withFakeGateway(t);
  const { byName } = registered();
  const { ctx } = session("pi-tolerance-round-trip");
  const clock = stageClock(t, 1_000_000);

  await byName.camoufox_read.execute("id", { url: "https://example.test/" }, undefined, undefined, ctx);
  clock.advance(3 * MINUTE);

  const args = { url: "https://example.test/", maxAgeMs: 4 * MINUTE };
  assertCallable(byName.camoufox_read, args, "the tolerance round trip");
  const hit = await byName.camoufox_read.execute("id", args, undefined, undefined, ctx);

  assert.equal(hit.isError, undefined, hit.content[0].text);
  assert.equal(hit.structuredContent.maxAgeMs, 4 * MINUTE, "the ask this caller made is echoed back to it");
  assert.equal(hit.structuredContent.pageAgeMs, 3 * MINUTE, "and so is the age the cache put on the page that answered");
  assertDeclaredBy(byName.camoufox_read.outputSchema, hit.structuredContent, "a bounded camoufox_read");
});

test("the age lives inside the cache note, and the notes keep their order", async (t) => {
  // Four notes, in the order a model meets them: `fromCache`, `cappedAt`, `thinAfterWait`, `waitNote`.
  // The age is one more fact of the cache claim, not a fifth claim, so it has to sit inside the first
  // note — and adding it may not shuffle the note that comes after it.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377", read: { maxCharsCeiling: 20_000 } });
  withFakeGateway(t, { pageContents: new Map([["https://big.test/", "b".repeat(30_000)]]), snapshotLimit: 30_000 });
  const { byName } = registered();
  const { ctx } = session("pi-note-order");
  const clock = stageClock(t, 1_000_000);

  const args = { url: "https://big.test/", maxChars: 40_000 };
  const first = await byName.camoufox_read.execute("id", args, undefined, undefined, ctx);
  assert.equal(first.isError, undefined, "the read that fills the cache has to have worked");
  clock.advance(2 * MINUTE);
  const cached = await byName.camoufox_read.execute("id", args, undefined, undefined, ctx);

  // Positions come from the note list, which `notesOf` returns in document order — so the ordering claim
  // is made on the notes themselves rather than by slicing the rendered document by hand.
  const notes = notesOf(cached);
  const cacheNote = notes.findIndex((note) => note.startsWith("[served from the page cache"));
  const capNote = notes.findIndex((note) => note.startsWith("[maxChars capped at"));
  assert.ok(cacheNote >= 0, `no cache note in ${JSON.stringify(notes)}`);
  assert.ok(capNote >= 0, `no cap note in ${JSON.stringify(notes)}`);
  assert.ok(cacheNote < capNote, "the cache claim still leads, as it did before the age joined it");

  assert.match(notes[cacheNote], /this copy is 120s old/u, "the age sits inside the cache note, one fact of the same claim");
  assert.equal(notes.some((note) => note.startsWith("[this copy is")), false, "and never became a note of its own");
});

test("the age helper trims a sub-second age to milliseconds, the unit everything here stores", () => {
  // The value a script reads is milliseconds and stays milliseconds; this only decides what a model has
  // to squint at. One helper, two shapes, because `waiting ${outcome.settledInMs}ms` already prints raw
  // ms elsewhere and a duration library would be a second way to say the same thing.
  assert.equal(describeAge(900), "900ms");
});

test("the age helper switches to seconds from one second up, and rounds up", () => {
  assert.equal(describeAge(240_000), "240s");
  // Rounded *up*: a page aged down is a page claimed younger than it is, and the whole point of the
  // sentence is to let the model judge staleness it cannot measure itself.
  assert.equal(describeAge(1_500), "2s");
});

test("the content fields reach structuredContent, not just the prose", async (t) => {
  // The `assertDeclaredBy` guard cannot see an optional key no call ever produces, so the five per-result
  // content fields — block, truncation, cap, thin, and the visit's failure — are produced here, at the
  // registration boundary that maps `structuredContent` field by field. One SERP drives all five: a long
  // page over the ceiling, a redirect to a pdf, and a one-frame skeleton.
  withConfigFile(t, { gatewayUrl: "http://gateway.test:9377", read: { waitForSettleMs: 60, settlePollMs: 20 } });
  const long = "z".repeat(45_000);
  const skeleton = '- heading "Loading" [level=1]\n  - text: still loading';
  const wrapper = "https://www.google.com/goto?url=WIRE2";
  const pdf = "https://files.test/report.pdf";
  const serp = [
    '- link "Long one" [e2]:\n  - /url: https://read-1.test/page\n  - text: over the ceiling',
    `- link "File two" [e3]:\n  - /url: ${wrapper}\n  - text: a pdf wearing a result`,
    `- link "Thin three" [e4]:\n  - /url: https://thin.test/page\n  - text: never renders`,
  ].join("\n");
  withFakeGateway(t, {
    pageContents: new Map([
      [await engineResultsUrl("google", "content-wire"), serp],
      ["https://read-1.test/page", long],
      [pdf, "a pdf that should never be snapshotted"],
    ]),
    snapshotScripts: new Map([["https://thin.test/page", [skeleton]]]),
    redirects: new Map([[wrapper, pdf]]),
    snapshotLimit: 60_000,
  });
  const { byName } = registered();
  const { ctx } = session("pi-content-wire");

  const search = await byName.camoufox_search.execute("id", { query: "content-wire", content: true, perResultMaxChars: 50_000 }, undefined, undefined, ctx);

  assert.equal(search.isError, undefined, "degradations are per-result, not a failed call");
  const [capped, degraded, thin] = search.structuredContent.results;
  assert.equal(capped.content.length, 40_000, "the ceiling bounded the block, and a script can see it");
  assert.equal(capped.contentCappedAt, 40_000);
  assert.equal(capped.contentTruncated, true);
  assert.equal(degraded.content, undefined, "a failed visit brings no block");
  assert.equal(degraded.visitError.code, "non_html_resource", "and its code is data, not only prose");
  assert.equal(typeof degraded.visitError.message, "string");
  assert.equal(thin.contentThin, true, "a skeleton says so to a script as well as to the model");
  assertDeclaredBy(byName.camoufox_search.outputSchema, search.structuredContent, "a camoufox_search with content");
});
