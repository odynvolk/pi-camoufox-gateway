/**
 * In-process fake of the camofox-browser gateway.
 *
 * It implements only the endpoints this extension uses, with the real API's observed behaviour:
 * http/https-only tabs, and three places a destination could be named — `/tabs/open`, `/snapshot` and the
 * `/tabs` list — each of which can stay silent on its own, because which ones a given gateway keeps quiet
 * about is exactly what decides which guard has to catch an unsafe destination. Snapshot pagination reports
 * totalChars/hasMore/nextOffset.
 *
 * Tests get a `fetch` implementation to install, plus a call log for assertions.
 */

import { trackTabLeaks } from "./tab_leaks.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

export function createFakeGateway(options = {}) {
  const state = {
    sessions: new Map(), // userId -> Map(tabId -> tab)
    calls: [],
    failures: new Map(), // "METHOD /path" -> number of times to fail before succeeding
    unreachable: false,
    unauthorized: false,
    status: 500,
    requireAuth: false,
    consentWallOn: null, // userId set that hits consent instead of a SERP
    snapshotLimit: 20000,
    pageContents: new Map(), // url -> snapshot text
    regionContents: new Map(), // url -> the region text `/evaluate` answers with; never invented for an unregistered url
    evaluateUnmatched: [], // tab.url of every `/evaluate` lookup that found no region — every honest miss, the consumer decides what it means
    resolveFailures: new Set(), // goto urls that never resolve
    failSnapshot: false,
    failOpen: false,
    redirects: new Map(), // requested url -> final url the browser lands on
    snapshotScripts: new Map(), // url -> successive snapshot texts (a page that renders late)
    redirectAfterOpen: new Map(), // url -> where the page navigates itself once the tab is open
    waitRoute: true, // false simulates a gateway with no POST /tabs/{id}/wait
    evaluateRoute: true, // false simulates a gateway with no POST /tabs/{id}/evaluate
    evaluateMisses: false, // true answers { ok: true, result: null }: the page has no region
    evaluateError: null, // string: the engine refused, e.g. "SecurityError: ..."; "" answers the bare {ok:false} the recorded contract declares
    evaluateHangsForMs: 0, // the gateway holds /evaluate past our per-request deadline, ignoring its own timeout
    waitSelectorMisses: false, // true answers { ok: false }: the selector never appeared
    waitError: null, // string: the gateway refused the wait, e.g. "Invalid selector"
    waitBody: undefined, // anything: answers /wait with exactly this, for shapes we must interpret
    waitReject: null, // { status, message }: answer /wait with an error at that status
    snapshotReportsUrl: true, // false: `/snapshot` stays silent about where the page is
    openReportsUrl: true, // false: `/tabs/open` answers `{ ok, tabId }` only, so `openTab`'s own
      // destination re-check has nothing to compare — the shape `snapshot`'s destination check exists for
    dropsTabAfterSnapshot: false, // the browser closes the tab under us after the first look
    tabsReportUrl: true, // false: neither endpoint will say, so the location is genuinely unknown
    waitHangsForMs: 0, // the gateway holds /wait past our per-request deadline, ignoring its own timeout
    snapshotHangsForMs: 0, // the gateway holds /snapshot the same way: a page that never finishes rendering
    healthRoute: true, // false simulates a gateway older than GET /health
    healthStatus: 200, // 503 is the documented "unhealthy or recovering" answer
    healthBody: undefined, // anything: answers /health with exactly this, for shapes we must interpret
    healthHangsForMs: 0, // a gateway that has nothing to say about itself
    openLatencyMs: 0,
    hangUrls: new Set(),
    hangForMs: 10_000,
    clockSkew: 0,
    ...options,
  };

  function tabsOf(userId, create = false) {
    let tabs = state.sessions.get(userId);
    if (!tabs && create) {
      tabs = new Map();
      state.sessions.set(userId, tabs);
    }
    return tabs ?? new Map();
  }

  function defaultSnapshotFor(url) {
    if (state.pageContents.has(url)) return state.pageContents.get(url);
    if (url.includes("google.com/search")) {
      return [
        `- heading "${"camoufox daijro - Sök på Google"}"`,
        '- searchbox "Search" [e1]: camoufox daijro',
        '- link "daijro/camoufox: 🦊 Anti-detect browser" [e2]:',
        '  - /url: https://www.google.com/goto?url=CAESXQHrOzAVgy0tl10PoxtH',
        "  - cite: https://github.com › daijro › ca...",
        "  - text: Camoufox is a Firefox fork engineered for web scraping.",
        '- link "Camoufox: Introduction" [e3]:',
        "  - /url: https://www.google.com/goto?url=CAESUAHrOzAVaokHhtLMZP_Y",
        "  - cite: https://camoufox.com",
        "  - text: An open source anti-detect browser built for AI agents.",
      ].join("\n");
    }
    if (url.includes("consent.google.com")) {
      return '- main:\n  - heading "Before you continue to Google" [level=1]';
    }
    // Realistically long on purpose: `read` re-snapshots anything thinner than read.settleMinChars, so a
    // two-line default page would make every unrelated read pay for the settle loop.
    //
    // And not a result set, also on purpose (G.6). This used to carry one `- link` with a `- /url:` child on a
    // host no engine owns, and the organic-versus-chrome call is structural — a foreign host is not chrome —
    // so one link made it a results page that either engine could be credited with. What stays is what the
    // readers of an unregistered url actually need: bulk to settle on, and an `[e1]` ref for `/extract`. A
    // page nobody registered has no links to report, so the ref is a form field now.
    return [
      `- heading "Page: ${url}" [level=1]`,
      '- textbox "Search" [e1]: search',
      "  - text: Some readable body content about the product.",
      ...Array.from({ length: 14 }, (_unused, index) => `  - text: Paragraph ${index + 1} of the article, long enough to read as a rendered page rather than a skeleton (${"content ".repeat(12).trim()}).`),
    ].join("\n");
  }

  /** Mirrors the real gateway: opening/navigating a Google goto wrapper reports the destination. */
  function resolveTarget(url) {
    if (state.redirects.has(url)) return state.redirects.get(url);
    if (!/google\.com\/(goto|url)\?/u.test(url)) return url;
    if (state.resolveFailures.has(url)) return url;
    return "https://github.com/daijro/camoufox";
  }

  /**
   * The page as the browser sees it now.
   *
   * A scripted url hands back its entries one at a time and sticks on the last, which is how a test
   * models a client-rendered page: skeleton first, hydrated content after the settle loop looks again.
   */
  function snapshotTextFor(tab) {
    const script = state.snapshotScripts.get(tab.url);
    if (Array.isArray(script) && script.length > 0) {
      const index = Math.min(tab.snapshotCalls ?? 0, script.length - 1);
      tab.snapshotCalls = index + 1;
      return script[index];
    }
    return defaultSnapshotFor(tab.url);
  }

  function record(method, path, body, headers) {
    state.calls.push({ method, path, body, headers: Object.fromEntries(headers ?? []) });
  }

  function shouldFail(method, path) {
    const key = `${method} ${path}`;
    const remaining = state.failures.get(key);
    if (!remaining) return false;
    if (remaining <= 1) state.failures.delete(key);
    else state.failures.set(key, remaining - 1);
    return true;
  }

  async function route(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = url.pathname;
    let body;
    try {
      body = request.body ? JSON.parse(request.body) : undefined;
    } catch {
      body = undefined;
    }
    record(method, path + url.search, body, request.headers);

    if (state.unreachable) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    if (state.requireAuth && !request.headers.get("authorization")) {
      return json({ error: "Unauthorized" }, 401);
    }
    if (shouldFail(method, path)) {
      return json({ error: "injected gateway failure" }, 500);
    }

    if (method === "GET" && path === "/") {
      return json({ ok: true, enabled: true, engine: "camoufox", browserRunning: true });
    }

    if (method === "GET" && path === "/health") {
      if (!state.healthRoute) return json({ error: "Not Found" }, 404);
      if (state.healthHangsForMs) await sleep(state.healthHangsForMs);
      if (state.healthBody !== undefined) return json(state.healthBody, state.healthStatus);
      // The two documented shapes, each carrying only the fields its own response declares.
      if (state.healthStatus !== 200) return json({ ok: false, recovering: true }, state.healthStatus);
      const activeTabs = [...state.sessions.values()].reduce((total, tabs) => total + tabs.size, 0);
      return json({
        ok: true,
        engine: "camoufox",
        browserConnected: true,
        browserRunning: true,
        activeTabs,
        activeSessions: state.sessions.size,
        consecutiveFailures: 0,
      });
    }

    if (method === "POST" && path === "/tabs/open" && state.failOpen) {
      return json({ error: "injected gateway failure" }, 500);
    }
    if (method === "GET" && path === "/tabs") {
      const userId = url.searchParams.get("userId") ?? "";
      const tabs = [...tabsOf(userId, true).entries()].map(([tabId, tab]) => ({
        tabId,
        targetId: tabId,
        ...(state.tabsReportUrl ? { url: tab.url } : {}),
        title: tab.title,
      }));
      return json({ running: true, tabs });
    }

    if (method === "POST" && path === "/tabs/open") {
      if (!body?.url || !/^https?:\/\//.test(body.url)) {
        return json({ error: `Blocked URL scheme: ${body?.url ?? ""} (only http/https allowed)` }, 400);
      }
      if (/(^|\.)blocked\.test$/u.test(new URL(body.url).hostname)) {
        return json({ error: "Blocked URL: this host is refused by the gateway (only http/https allowed)" }, 400);
      }
      const tabId = crypto.randomUUID();
      // The consent wall is modelled here because this is where a search engine is asked for: an engine
      // opens at its own results url and never navigates anywhere, so a wall has to be what the open lands
      // on. `googleHost` keeps it a Google-shaped answer — duckduckgo gets its page whatever the user is.
      const googleHost = /^https?:\/\/(www\.)?google\./u.test(body.url);
      const url =
        state.consentWallOn?.has(body.userId) && googleHost
          ? `https://consent.google.com/ml?continue=${encodeURIComponent(body.url)}`
          : resolveTarget(body.url);
      // The real gateway creates the tab before we can lose the response, so hanging must happen
      // after registration: that is what makes an ambiguous timeout a genuine leak candidate.
      tabsOf(body.userId, true).set(tabId, { url, title: `Title: ${url}` });
      if (state.hangUrls.has(body?.url)) {
        await sleep(state.hangForMs);
      } else if (state.openLatencyMs) {
        await sleep(state.openLatencyMs);
      }
      return json({
        ok: true,
        tabId,
        targetId: tabId,
        ...(state.openReportsUrl ? { url, title: `Title: ${url}` } : {}),
      });
    }

    const tabMatch = path.match(/^\/tabs\/([^/]+)(\/.*)?$/);
    if (tabMatch) {
      const tabId = decodeURIComponent(tabMatch[1]);
      const sub = tabMatch[2];
      const userId = body?.userId ?? url.searchParams.get("userId") ?? undefined;
      const tab = tabsOf(userId).get(tabId);
      if (!tab) return json({ error: "Tab not found" }, 404);

      if (method === "DELETE" && !sub) {
        tabsOf(userId).delete(tabId);
        return json({ ok: true });
      }

      if (method === "GET" && sub === "/snapshot") {
        if (state.failSnapshot) return json({ error: "snapshot exploded" }, 500);
        if (state.snapshotHangsForMs) await sleep(state.snapshotHangsForMs);
        // A page can move after we opened it (meta refresh, `location.href`), which is the case the
        // pre-flight url check cannot see.
        const jumped = state.redirectAfterOpen.get(tab.url);
        if (jumped && !tab.jumped) {
          tab.jumped = true;
          tab.url = jumped;
          tab.title = jumped;
        }
        const full = snapshotTextFor(tab);
        // A page can be taken away between two looks, which is the one tab failure the open-time checks
        // cannot see. Answered first, then forgotten: the request that finds it gone is the next one.
        const dropping = state.dropsTabAfterSnapshot && !tab.droppedOnce;
        if (dropping) tab.droppedOnce = true;
        // The real gateway paginates, so the fake must: `read` decides whether to poll on the size of
        // the whole page and reports the slice, and a stub that ignored `offset` would hide any bug in
        // telling those two apart.
        const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
        const text = full.slice(offset);
        const limit = state.snapshotLimit;
        const truncated = text.length > limit;
        const answer = json({
          ...(state.snapshotReportsUrl ? { url: tab.url } : {}),
          snapshot: truncated ? text.slice(0, limit) : text,
          refsCount: (text.match(/\[e\d+\]/g) ?? []).length,
          truncated,
          totalChars: full.length,
          hasMore: truncated,
          nextOffset: truncated ? offset + limit : offset + text.length,
        });
        if (dropping) tabsOf(userId).delete(tabId);
        return answer;
      }

      if (method === "POST" && sub === "/wait") {
        if (!state.waitRoute) return json({ error: "Not Found" }, 404);
        if (state.waitReject) return json({ error: state.waitReject.message }, state.waitReject.status);
        if (state.waitBody !== undefined) return json(state.waitBody);
        if (state.waitHangsForMs) await sleep(state.waitHangsForMs);
        if (state.waitError) return json({ ok: false, error: state.waitError, tabId });
        if (state.waitSelectorMisses) return json({ ok: false, tabId });
        return json({ ok: true, tabId });
      }

      // Gated on the knob rather than answering its own 404 (unlike /wait): with the route "missing" the
      // request must fall through to the bottom `Cannot POST` 404, which is what the client's
      // route-missing check keys on. The expression is not interpreted here: the fake answers per
      // registered url, and U3 pins the call body in the call log instead.
      if (state.evaluateRoute && method === "POST" && sub === "/evaluate") {
        if (state.evaluateHangsForMs) await sleep(state.evaluateHangsForMs);
        // Only a string scripts a refusal: `undefined`/`null` mean nothing was scripted — a helper
        // building options conditionally produces `evaluateError: undefined`, which is not a refusal.
        if (typeof state.evaluateError === "string") {
          return json(state.evaluateError === "" ? { ok: false, tabId } : { ok: false, error: state.evaluateError, tabId });
        }
        if (state.evaluateMisses) {
          state.evaluateUnmatched.push(tab.url); // a scripted miss is still a miss the consumer may want counted
          return json({ ok: true, result: null });
        }
        // No invention: a url nobody registered has no region, and a live `?.innerText` miss is
        // `{ok:true, result:null}` — not an error, not a 404. Every such answer records the url in
        // `evaluateUnmatched`: a mistyped or redirected registration key is indistinguishable from a
        // page with no region on the answer alone, so the consumer gets the evidence, not a verdict.
        const region = state.regionContents.get(tab.url) ?? null;
        if (region === null) state.evaluateUnmatched.push(tab.url);
        return json({ ok: true, result: region });
      }

      if (method === "GET" && sub === "/links") {
        // Not scripted: /links has no production caller, and a read must not consume a settle step.
        const text = defaultSnapshotFor(tab.url);
        const links = [...text.matchAll(/- link "([^"]+)"[^\n]*\n\s*- \/url: (\S+)/g)].map((m) => ({
          title: m[1],
          url: m[2],
        }));
        return json({ links, url: tab.url });
      }

      if (method === "POST" && sub === "/extract") {
        // Same reason as /links: extraction must not advance a scripted page.
        const text = defaultSnapshotFor(tab.url);
        const properties = body?.schema?.properties ?? {};
        const found = Object.fromEntries(
          Object.entries(properties)
            .filter(([, spec]) => spec?.["x-ref"] && text.includes(`[${spec["x-ref"]}]`))
            .map(([key]) => [key, `value-for-${key}`]),
        );
        return json({ ok: true, data: found, url: tab.url, extracted: Object.keys(found).length });
      }

      if (method === "POST" && (sub === "/click" || sub === "/scroll" || sub === "/press")) {
        return json({ ok: true, tabId });
      }

      if (method === "GET" && sub === "/stats") {
        return json({ tabId, url: tab.url, title: tab.title });
      }
    }

    const sessionMatch = path.match(/^\/sessions\/([^/]+)$/);
    if (sessionMatch && method === "DELETE") {
      state.sessions.delete(decodeURIComponent(sessionMatch[1]));
      return json({ ok: true });
    }

    if (method === "GET" && path === "/tabs") {
      const tabs = [...tabsOf(body?.userId ?? url.searchParams.get("userId")).entries()].map(([tabId, tab]) => ({
        tabId,
        targetId: tabId,
        url: tab.url,
      }));
      return json({ running: true, tabs });
    }

    return json({ error: `Cannot ${method} ${path}` }, 404);
  }

  return {
    state,
    fetch: async (requestUrl, init = {}) => {
      const request = {
        url: String(requestUrl),
        method: init.method ?? "GET",
        headers: new Headers(init.headers ?? {}),
        body: init.body ?? undefined,
        signal: init.signal,
      };
      return route(request);
    },
    /** Snapshot of tabs currently open per session, for leak assertions. */
    liveTabs() {
      return [...state.sessions.entries()].flatMap(([userId, tabs]) =>
        [...tabs.entries()].map(([tabId, tab]) => ({ userId, tabId, url: tab.url })),
      );
    },
  };
}

/**
 * The times this fake was asked to navigate, as calls rather than as a number.
 *
 * Two shapes because a count and a list answer different questions: `opens` settles what a read cost, while
 * a test that has to look at where each navigation went — the `body.userId` behind two reads, say — cannot
 * be served by a number. Both read this one predicate so the two can never disagree about what a
 * navigation is: `method` included, because `/tabs/open` is a path a request can make without navigating.
 */
export function openCalls(fake) {
  return fake.state.calls.filter((c) => c.method === "POST" && c.path === "/tabs/open");
}

/**
 * How many times this fake was asked to navigate — the cost a cached read is supposed to avoid.
 *
 * One `POST /tabs/open` per read the cache did not answer, so a test about cache hits counts these
 * rather than trusting the snapshot it got back.
 */
export function opens(fake) {
  return openCalls(fake).length;
}

/** Install the fake gateway on globalThis.fetch for the duration of a test. */
export function withFakeGateway(t, options = {}) {
  const { assertNoTabLeak = true, ...gatewayOptions } = options;
  const fake = createFakeGateway(gatewayOptions);
  // Always tracked: opting out of the per-test assert must not also disable the file-level backstop.
  trackTabLeaks(fake);
  const original = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  // Registered first, so it runs before any `t.after` the test adds: production paths must close
  // what they opened, and a test's own tidy-up hook is not an excuse for a tab the code left open.
  // Tests that open tabs *directly* through the client (to exercise the client itself) opt out.
  t.after(() => {
    globalThis.fetch = original;
    if (!assertNoTabLeak) return;
    const leaked = fake.liveTabs();
    if (leaked.length > 0) {
      throw new Error(`tab leak in "${t.name}": ${JSON.stringify(leaked)}`);
    }
  });
  return fake;
}
