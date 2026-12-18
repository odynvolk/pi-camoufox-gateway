/**
 * The contract both tools keep — same page, same verdict.
 *
 * This is the agreed mitigation for choosing minimal reuse (plan decision 1, option A): a content
 * visit is `readTool().read()`, but two call patterns of the same fetch drift unless something pins
 * them together. Each row below drives ONE fixture through `camoufox_read` and content-mode
 * `camoufox_search` on one shared fake and one shared cache (fresh per row), and pins the contract:
 * same failure code, same destination attribution, same stored/not-stored verdict for both keys,
 * no leaked tabs.
 *
 * The rows are the arrival-site checklist from
 * `docs/solutions/architecture/a-guard-must-run-where-the-value-arrives-again.md`: the request url
 * (rows 3, 5, 6), the open-reported destination (row 1), the snapshot-reported destination (rows 2, 4),
 * the cache-stored destination (row 8) — plus the thin-posture both paths owe (row 7).
 *
 * Where the two tools legitimately DIFFER (read throws, search degrades; Decision 4), the row pins
 * the expected asymmetry explicitly. An asymmetry nobody wrote down is a drift bug; an asymmetry
 * written down is a contract.
 *
 * Antiposture, kept honest: no fixture supplies `host`/`url`/`resolvable` the code must derive —
 * SERP fixtures are built through the engine-page helper so the parser derives them; expectation
 * literals are recorded-style row data (facts about the fake's state), never recomputations of the
 * code's own derivations; and every page a row reads is registered so the measurement never counts
 * an invented page here.
 */

import "./helpers/fetch_guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";

import { openCalls, withFakeGateway } from "./helpers/fake_gateway.mjs";
import { testConfig } from "./helpers/config.mjs";
import { createGatewayClient } from "../src/gateway.ts";
import { urlPolicyFromConfig } from "../src/net-policy.ts";
import { createCache } from "../src/cache.ts";
import { readTool } from "../src/tools/read.ts";
import { searchTool } from "../src/tools/search.ts";
import { enginesFromConfig } from "../src/engines/chain.ts";
import { engineResultsUrl } from "./helpers/engine_page.mjs";

const BASE = "http://gateway.test:9377";

/** One fake, one cache, both tools wired to it — the way a pi session wires them, so sharing is real. */
function setup(t, options = {}) {
  const fake = withFakeGateway(t, options);
  const config = testConfig({ gatewayUrl: BASE, timeoutMs: 2000, ...(options.config ?? {}) });
  const client = createGatewayClient({
    baseUrl: BASE,
    timeoutMs: 2000,
    urlPolicy: urlPolicyFromConfig(config),
  });
  const cache = createCache();
  return {
    fake,
    client,
    config,
    cache,
    reader: readTool({ client, config, cache, userId: "u1" }),
    searcher: searchTool({ client, engines: enginesFromConfig(config.engines), config, cache, userId: "u1" }),
  };
}

/** A rendered page (past `settleMinChars`) whose first line names its own fixture — under the 2000-char content budget, so "same text" can mean *equal*. */
function articleBody(label) {
  return `BODY-${label}\n${"filler ".repeat(250)}`;
}
/** Short consent interstitial: phrase evidence only counts under `INTERSTITIAL_MAX_CHARS`. */
const CONSENT = '- main:\n  - heading "Before you continue to Google" [level=1]\n  - text: confirm you are not a robot';
/** One-frame skeleton: below `read.settleMinChars`, and it never grows. */
const SKELETON = '- heading "Loading" [level=1]\n  - text: still loading';
/** The neighbour that must keep working in every row. */
const HEALTHY = "https://healthy-contract.test/page";
const HEALTHY_BODY = articleBody("healthy");

/** How many times this fake was asked to navigate to exactly this url. */
function opensAt(fake, url) {
  return openCalls(fake).filter((c) => c.body.url === url).length;
}

async function settle(ms = 20) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The rows. Each is a fixture plus the written-down contract: what read does (the reference), what
 * search's visit does, and the shared verdicts. `target` is rank 1 of the row's SERP — the url the
 * row drives through both tools.
 */
const rows = [
  {
    name: "healthy page — same text, same destination, both keys warm",
    query: "contract-healthy",
    target: "https://www.google.com/goto?url=CH1",
    destination: "https://done-contract.test/page",
    fake: (row) => ({
      redirects: new Map([[row.target, row.destination]]),
      pageContents: new Map([[row.destination, HEALTHY_BODY]]),
    }),
    companions: [HEALTHY],
    // The healthy case has no code to match, so the same-verdict axes are the text and the attribution.
    check: async (row, { reader, fake, readAnswer, searchOut, r0 }) => {
      assert.equal(readAnswer.url, row.destination, "the reference read names the destination");
      assert.equal(r0.url, readAnswer.url, "the visit credits the same destination the read did");
      assert.equal(r0.content, readAnswer.text, "both tools return the same page text");
      assert.equal(r0.host, "done-contract.test", "the block's host is the destination's, named by the fixture");
      assert.equal(r0.resolvable, false, "a revealed destination stops being flagged unresolved");
      assert.equal(r0.visitError, undefined);
      assert.ok(searchOut.text.includes(`[content from ${row.destination}]`), "the block header names the destination");
      assert.equal(searchOut.text.includes(row.target), false, "and the wrapper never appears for a visited result");
      // Same stored/not-stored verdict under both keys — driven behaviourally, through the reference tool.
      const opensBefore = openCalls(fake).length;
      const followUpDestination = await reader.read({ url: row.destination });
      assert.equal(followUpDestination.fromCache, true, "read(destination) hits — search's destination-key warm kept the contract");
      const followUpWrapper = await reader.read({ url: row.target });
      assert.equal(followUpWrapper.fromCache, true, "read(wrapper) hits too — both keys carry the page");
      assert.equal(openCalls(fake).length, opensBefore, "and neither hit navigated");
      assert.equal(opensAt(fake, row.destination), 0, "the destination was never navigated to directly — only through the wrapper");
    },
  },
  {
    name: "consent wall — read throws, search degrades, SAME code string",
    query: "contract-wall",
    target: "https://www.google.com/goto?url=CW1",
    destination: "https://wall-contract.test/page",
    readThrows: "consent_wall",
    messagePhrases: ["consent_wall"],
    fake: (row) => ({
      redirects: new Map([[row.target, row.destination]]),
      pageContents: new Map([[row.destination, CONSENT]]),
    }),
    // The written-down asymmetry (Decision 4): read throws `consent_wall`; search keeps the call
    // alive and carries the same code in `visitError.code`. Neither side may trade places.
    asymmetry: "read throws consent_wall; search degrades with visitError.code consent_wall",
    check: async (row, { reader, fake, r0 }) => {
      // A wall earns neither key: the follow-up must still navigate and still refuse.
      const before = opensAt(fake, row.destination);
      const again = await reader.read({ url: row.destination }).catch((error) => error);
      assert.equal(again.code, "consent_wall", "nothing cached the wall away — the re-read classifies again");
      assert.equal(opensAt(fake, row.destination), before + 1, "and it paid for the navigation the cache did not spare");
      const wrapperAgain = await reader.read({ url: row.target }).catch((error) => error);
      assert.equal(wrapperAgain.code, "consent_wall", "the wrapper key is empty too");
      assert.equal(r0.url, row.target, "a refused visit adopts no destination");
    },
  },
  {
    name: "suffix-classified url — same code, same suffix named, zero navigations",
    query: "contract-pdf",
    target: "https://files-contract.test/whitepaper.pdf",
    readThrows: "non_html_resource",
    messagePhrases: ["whitepaper.pdf", "pdf", "nothing was opened"],
    asymmetry: "read throws non_html_resource from the url alone; search degrades with visitError.code non_html_resource",
    fake: () => ({}),
    neverOpened: ["https://files-contract.test/whitepaper.pdf"],
    check: async (row, { reader, fake, readAnswer, r0 }) => {
      assert.deepEqual(readAnswer.details, { url: row.target, suffix: "pdf" }, "the reference's own details, as the shape both sides honour");
      assert.equal(r0.url, row.target, "the refused url is not adopted");
      const again = await reader.read({ url: row.target }).catch((error) => error);
      assert.equal(again.code, "non_html_resource", "still refused on a second pass — nothing was stored to serve");
      assert.equal(opensAt(fake, row.target), 0, "and the whole row navigated to it zero times");
    },
  },
  {
    name: "redirect-to-pdf — same code, and BOTH urls named per the provenance rule",
    query: "contract-jump",
    target: "https://jump-contract.test/download",
    destination: "https://jump-contract.test/report.pdf",
    readThrows: "non_html_resource",
    // The provenance rule: a destination refusal names the requested url AND the destination, in
    // `redirects to` wording. Both tools' refusals must carry both — a refusal naming only the file
    // credits a destination to a caller who never sent it.
    messagePhrases: ["jump-contract.test/download", "redirects to", "jump-contract.test/report.pdf", "pdf"],
    messageAbsent: ["nothing was opened", "the tab was closed"],
    asymmetry: "read throws non_html_resource naming both urls; search degrades with visitError.code non_html_resource and the same both-urls message",
    fake: (row) => ({
      // Registered even though the classifier refuses it at the snapshot: the fake still answers the
      // one look that reports the jump, and an invented page there would be a measurement lie.
      pageContents: new Map([[row.destination, "%PDF-1.4 bytes nobody should snapshot"]]),
      redirectAfterOpen: new Map([[row.target, row.destination]]),
    }),
    storedKeysEmpty: ["read:https://jump-contract.test/report.pdf:0:full"],
    check: async (row, { reader, fake, r0 }) => {
      assert.equal(r0.url, row.target, "the refused destination is not adopted — nothing revealed where the pointer goes");
      const before = opensAt(fake, row.target);
      const again = await reader.read({ url: row.target }).catch((error) => error);
      assert.equal(again.code, "non_html_resource", "the jumped-to page was never stored — the re-read pays the race again");
      assert.equal(opensAt(fake, row.target), before + 1, "and the fake's log shows that second race");
    },
  },
  {
    name: "blocked host — same guard code, zero navigation to the blocked url",
    query: "contract-blocked",
    target: "https://no-entry-contract.test/page",
    readThrows: "host_blocked",
    messagePhrases: ["no-entry-contract.test", "blockedHosts"],
    asymmetry: "read throws host_blocked; search degrades with visitError.code host_blocked — the guard's own code, pre-flight on both paths",
    config: { blockedHosts: ["no-entry-contract.test"] },
    fake: () => ({}),
    neverOpened: ["https://no-entry-contract.test/page"],
    check: async (row, { reader, fake, r0 }) => {
      assert.equal(r0.url, row.target, "the guard refused before anything was revealed");
      const again = await reader.read({ url: row.target }).catch((error) => error);
      assert.equal(again.code, "host_blocked", "a second pass is refused the same way, from the policy alone");
      assert.equal(opensAt(fake, row.target), 0, "and the call log still shows zero navigations to it");
    },
  },
  {
    name: "internal address — same guard code, zero navigation to the internal url",
    query: "contract-internal",
    target: "http://169.254.169.254/latest/meta-data/",
    readThrows: "private_network",
    messagePhrases: ["169.254.169.254", "internal address"],
    asymmetry: "read throws private_network; search degrades with visitError.code private_network — the address rule's own code, pre-flight on both paths",
    fake: () => ({}),
    neverOpened: ["http://169.254.169.254/latest/meta-data/"],
    check: async (row, { reader, fake, r0 }) => {
      assert.equal(r0.url, row.target, "the guard refused before anything was revealed");
      const again = await reader.read({ url: row.target }).catch((error) => error);
      assert.equal(again.code, "private_network", "a second pass is refused the same way, from the policy alone");
      assert.equal(opensAt(fake, row.target), 0, "and the call log still shows zero navigations to it");
    },
  },
  {
    name: "thin skeleton — read reports thin and stores nothing; search says so and stores nothing",
    query: "contract-thin",
    target: "https://www.google.com/goto?url=CT1",
    destination: "https://thin-contract.test/page",
    config: { read: { waitForSettleMs: 60, settlePollMs: 20 } },
    fake: (row) => ({
      redirects: new Map([[row.target, row.destination]]),
      snapshotScripts: new Map([[row.destination, [SKELETON]]]),
    }),
    // The written-down asymmetry: read REPORTS thin (returns the skeleton, `thinAfterWait`); search
    // returns the block with its thin note. Neither stores, under either key — the same verdict.
    asymmetry: "read returns the skeleton flagged thinAfterWait; search returns it flagged contentThin with the thin note",
    check: async (row, { reader, fake, cache, readAnswer, searchOut, r0 }) => {
      assert.equal(readAnswer.text, SKELETON, "the reference returned the skeleton honestly");
      assert.equal(readAnswer.thinAfterWait, true, "and said it never rose above one");
      assert.equal(r0.content, readAnswer.text, "the block carries the same page text the read returned");
      assert.equal(r0.contentThin, true, "and the visit's own thin flag");
      assert.equal(r0.visitError, undefined);
      assert.match(
        searchOut.text,
        /^\[page was still only \d+ chars — it stopped growing there, so it is thin rather than unfinished\]$/mu,
        "the block carries the thin note — never an undisclosed skeleton",
      );
      // Same stored/not-stored verdict for both keys, both times driven through the reference tool:
      // a follow-up under either key must find no entry and pay its own navigation.
      const wrapperBefore = opensAt(fake, row.target);
      const wrapperAgain = await reader.read({ url: row.target });
      assert.equal(wrapperAgain.fromCache, undefined, "the wrapper key holds no skeleton");
      assert.equal(opensAt(fake, row.target), wrapperBefore + 1, "and it navigated to prove it");
      const destinationBefore = opensAt(fake, row.destination);
      const destinationAgain = await reader.read({ url: row.destination });
      assert.equal(destinationAgain.fromCache, undefined, "the destination key holds no skeleton either");
      assert.equal(opensAt(fake, row.destination), destinationBefore + 1, "and that navigation was paid too");
      assert.equal(cache.peek(`read:${row.destination}:0:full`), undefined, "neither key carries an entry the fakes can see");
    },
  },
  {
    name: "cache-stored file destination — the stored arrival site refuses identically, crediting the caller's url",
    query: "contract-stored",
    target: "https://stored-contract.test/download",
    destination: "https://stored-contract.test/report.pdf",
    readThrows: "non_html_resource",
    // The stored-site wording, per the provenance rule: a cache peek can evidence neither a redirect
    // nor a tab, so it says `has a stored page at` and credits the url the caller sent.
    messagePhrases: ["stored-contract.test/download", "has a stored page at", "stored-contract.test/report.pdf", "pdf", "nothing was opened"],
    messageAbsent: ["redirects to"],
    asymmetry: "read throws non_html_resource with the stored-site wording; search's second content pass degrades with visitError.code non_html_resource and the same stored-site wording",
    // The fake places the poisoned entry by hand — read-tool's idiom for the stored arrival site;
    // `navigate` classifies the settle snapshot, so no read path produces this entry any more.
    seed: (row, { cache }) => {
      cache.set(
        "read:https://stored-contract.test/download:0:full",
        { url: "https://stored-contract.test/report.pdf", text: "a stored file", refsCount: 0, truncated: false, totalChars: 12, hasMore: false, nextOffset: 12 },
        10 * 60 * 1000,
      );
    },
    storedKeysEmpty: ["read:https://stored-contract.test/report.pdf:0:full"],
    check: async (row, { reader, fake, cache, readAnswer, r0 }) => {
      assert.equal(readAnswer.details?.requested, row.target, "the reference credits the caller's url in details");
      assert.equal(r0.url, row.target, "and the degraded pointer keeps the caller's url too");
      const again = await reader.read({ url: row.target }).catch((error) => error);
      assert.equal(again.code, "non_html_resource", "the poisoned entry refuses a third time — refusing never served it");
      assert.match(again.message, /has a stored page at/u, "still the stored-site wording");
      assert.equal(opensAt(fake, row.target), 0, "a refused cache hit never falls through to a navigation");
      assert.equal(cache.peek("read:https://stored-contract.test/download:0:full")?.value.url, row.destination, "and the entry itself stayed put — refusing to serve is not overwriting");
    },
  },
];

for (const row of rows) {
  test(`contract: ${row.name}`, async (t) => {
    // Fresh fake + fresh cache per row: isolation — no row can borrow another's warm keys or call log.
    const options = { ...(row.fake?.(row) ?? {}), ...(row.config ? { config: row.config } : {}) };
    const ctx = setup(t, options);
    const serpUrl = await engineResultsUrl("google", row.query);

    // Build the SERP through the engine-page helper so `host`/`url`/`resolvable` are derived by the
    // parser, never supplied by the fixture. The row's target is rank 1; the companion keeps row 2.
    const urls = [row.target, ...row.companions ?? []];
    const serp = urls
      .map((url, index) => `- link "Contract ${index + 1}" [e${index + 2}]:\n  - /url: ${url}\n  - text: snippet ${index + 1}`)
      .join("\n");
    ctx.fake.state.pageContents.set(serpUrl, serp);
    for (const url of row.companions ?? []) ctx.fake.state.pageContents.set(url, HEALTHY_BODY);
    row.seed?.(row, ctx);

    // Drive the reference first: read's behaviour is what search gets pinned TO.
    const readAnswer = await ctx.reader.read({ url: row.target }).then((outcome) => outcome, (error) => error);
    const searchOut = await ctx.searcher.search({ query: row.query, content: true });
    const r0 = searchOut.results[0];
    assert.equal(r0.title, "Contract 1", "the row's target really is the result under examination");

    // --- the per-row contract, shared by every row ------------------------------------------------
    if (row.readThrows !== undefined) {
      assert.ok(readAnswer instanceof Error, `the reference read must throw, got an outcome: ${JSON.stringify(readAnswer)}`);
      assert.equal(readAnswer.code, row.readThrows, `read's reference code is the contract's baseline, not ${row.readThrows}`);
      // The written-down asymmetry: read THREW, search DEGRADED. If search threw too, or read
      // degraded, that is drift — even though the codes below would still match.
      assert.ok(row.asymmetry !== undefined, `"${row.name}" degrades but never wrote the asymmetry down`);
      assert.equal(r0.visitError?.code, readAnswer.code, `same failure code, both tools (${row.asymmetry})`);
      assert.equal(
        r0.visitError?.message,
        readAnswer.message,
        "the degraded pointer speaks read's exact message — same code, same words, no paraphrase",
      );
      assert.equal(r0.content, undefined, "a failed visit prints no content block");
      for (const phrase of row.messagePhrases ?? []) {
        assert.ok(readAnswer.message.includes(phrase), `the reference refusal omits ${JSON.stringify(phrase)}: "${readAnswer.message}"`);
        assert.ok(r0.visitError.message.includes(phrase), `the degraded refusal omits ${JSON.stringify(phrase)}: "${r0.visitError.message}"`);
      }
      for (const phrase of row.messageAbsent ?? []) {
        assert.equal(readAnswer.message.includes(phrase), false, `the reference refusal cannot evidence ${JSON.stringify(phrase)}`);
        assert.equal(r0.visitError.message.includes(phrase), false, `the degraded refusal cannot evidence ${JSON.stringify(phrase)}`);
      }
    } else {
      assert.ok(!(readAnswer instanceof Error), `the reference read failed: ${readAnswer.code} — ${readAnswer.message}`);
    }

    for (const never of row.neverOpened ?? []) {
      assert.equal(opensAt(ctx.fake, never), 0, `the guard rows prove zero navigation to ${never} in the call log`);
    }
    for (const key of row.storedKeysEmpty ?? []) {
      assert.equal(ctx.cache.peek(key), undefined, `nothing is stored under ${key}`);
    }

    await row.check?.(row, { ...ctx, readAnswer, searchOut, r0 });

    // No leaked tabs on either tool's path — the fake's per-test assertion is the backstop; the
    // client's own count catches what a quiet close that dropped its DELETE would hide.
    await settle();
    assert.deepEqual(ctx.fake.liveTabs(), [], "no tab survived either tool's path");
    assert.equal(ctx.client.openTabCount(), 0, "and the client holds none either");
  });
}
