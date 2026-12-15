import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { config, db, resetDb, SHOP } from "./testing.js";

Object.assign(process.env, { SUPPORT_HUB_URL: config.url, SUPPORT_HUB_APP_KEY: config.appKey, SUPPORT_HUB_SECRET: config.secret });
const access = await import("./access.server.js");
const { readSupportCookie, SUPPORT_SESSION_MAX_AGE_S } = await import("./session.server.js");
const { currentSupportScope, runInSupportScope } = await import("./scope.server.js");
const { withoutStorePass } = await import("./serverLog.server.js");

beforeEach(resetDb);

const agent = { agentId: "agent-1", agentEmail: "agent@example.com", agentName: "Agent One" };

async function cookieFor(overrides = {}) {
  const cookie = await readSupportCookie(new Request("https://app.example.com/"), config);
  const header = await cookie.start({
    ...agent,
    shop: SHOP,
    shopName: "Demo",
    access: "edit",
    passId: "pass-1",
    returnTo: "https://hub.example.com/stores",
    startedAt: Date.now(),
    ...overrides,
  });
  return header.split(";")[0];
}

async function supportRequest(path, { method = "GET", session = {}, headers = {}, body, fromShop = SHOP } = {}) {
  return new Request(`https://app.example.com${path}`, {
    method,
    body,
    headers: { cookie: await cookieFor(session), ...(fromShop ? { "x-eu-support-shop": fromShop } : {}), ...headers },
  });
}

const deps = (overrides = {}) => ({
  loadOfflineAdmin: async () => ({
    admin: { graphql: async () => Response.json({ data: {} }) },
    session: { shop: SHOP, scope: "read_products,write_products" },
  }),
  checkAgent: async () => ({ active: true, access: "EDIT" }),
  ...overrides,
});

/** What a request gets: its support context, or the response it is stopped with. */
async function answerTo(request, overrides) {
  return runInSupportScope(async () => {
    try {
      return { context: await access.resolveSupportRequest(request, deps(overrides)) };
    } catch (thrown) {
      if (thrown instanceof Response) return { status: thrown.status, location: thrown.headers.get("location"), setCookie: thrown.headers.get("set-cookie") };
      return { status: thrown.init?.status, reason: thrown.data?.reason, setCookie: new Headers(thrown.init?.headers).get("set-cookie") };
    }
  });
}

const form = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "title=Hi" };

describe("who gets support mode", () => {
  test("an agent with a session gets the store's context, logged as a view", async () => {
    const { context } = await answerTo(await supportRequest("/app/component.data?_routes=routes%2Fapp"));
    assert.equal(context.info.shop, SHOP);
    assert.equal(context.info.canEdit, true);
    assert.deepEqual(context.info.scopes, ["read_products", "write_products"]);
    assert.equal(db.logs.length, 1);
    assert.equal(db.logs[0].event, "VIEW");
    assert.equal(db.logs[0].path, "/app/component");
  });

  test("requests from Shopify admin never do, even with the cookie", async () => {
    for (const query of ["id_token=x", "host=x", "hmac=x", "embedded=1", "session=x"]) {
      assert.equal((await answerTo(await supportRequest(`/app?${query}`))).context, null);
    }
    assert.equal((await answerTo(await supportRequest("/app", { headers: { authorization: "Bearer token" } }))).context, null);
    assert.equal((await answerTo(await supportRequest("/auth/login"))).context, null);
    assert.equal(db.logs.length, 0);
  });

  test("without the hub settings, or without a valid cookie, the request signs in with Shopify", async () => {
    assert.equal((await answerTo(await supportRequest("/app"), { config: null })).context, null);
    assert.equal((await answerTo(new Request("https://app.example.com/app"))).context, null);
    const forged = new Request("https://app.example.com/app", { headers: { cookie: "__eu_support=eyJhIjoxfQ.forged" } });
    assert.equal((await answerTo(forged)).context, null);
  });

  test("all loaders of one request share one check and one log row", async () => {
    const request = await supportRequest("/app");
    await runInSupportScope(async () => {
      const [a, b] = await Promise.all([access.resolveSupportRequest(request, deps()), access.resolveSupportRequest(new Request(request), deps())]);
      assert.equal(a, b);
    });
    assert.equal(db.logs.length, 1);
  });
});

describe("changes", () => {
  test("an edit agent can change things, and the change is logged with its data", async () => {
    const { context } = await answerTo(await supportRequest("/app/component/1", form));
    assert.ok(context);
    assert.equal(db.logs[0].event, "ACTION");
    assert.equal(db.logs[0].payload, '{"title":"Hi"}');
  });

  test("a view-only agent can't, whether the pass or the hub says so", async () => {
    const byPass = await answerTo(await supportRequest("/app/component/1", { ...form, session: { access: "view" } }));
    const byHub = await answerTo(await supportRequest("/app/component/1", form), { checkAgent: async () => ({ active: true, access: "VIEW" }) });
    for (const answer of [byPass, byHub]) assert.deepEqual([answer.status, answer.reason], [403, "read-only"]);
    assert.deepEqual(
      db.logs.map((row) => [row.event, row.responseStatus]),
      [
        ["DENIED", 403],
        ["DENIED", 403],
      ],
    );
  });

  test("every other method counts as a change", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      assert.equal((await answerTo(await supportRequest("/app/component/1", { method, session: { access: "view" } }))).reason, "read-only");
    }
  });

  test("the analytics filter is a read sent as POST", async () => {
    const { context } = await answerTo(await supportRequest("/api/analytics", { ...form, session: { access: "view" } }));
    assert.ok(context);
    assert.equal(db.logs[0].event, "VIEW");
    assert.match(db.logs[0].note, /read sent as POST/);
    assert.equal((await answerTo(await supportRequest("/api/analytics", { method: "PUT", session: { access: "view" } }))).reason, "read-only");
  });

  test("a page drawn for another store, or for none, can't change this one", async () => {
    assert.deepEqual((await answerTo(await supportRequest("/app/component/1", { ...form, fromShop: "other.myshopify.com" }))).status, 409);
    assert.deepEqual((await answerTo(await supportRequest("/app/component/1", { ...form, fromShop: null }))).status, 409);
    assert.deepEqual((await answerTo(await supportRequest("/app", { fromShop: "other.myshopify.com" }))).status, 409);
    assert.ok((await answerTo(await supportRequest("/app", { fromShop: null }))).context);
  });
});

describe("only the merchant", () => {
  test("billing, coupons and merchant contact are refused for edit agents, however the address is written", async () => {
    const paths = [
      "/app/plans",
      "/app/plans.data",
      "/app/plans/",
      "/app/plans/_.data",
      "/APP/Plans",
      "/app/pl%61ns",
      "/app/plans?index",
      "/api/applycoupon",
      "/app/appthrive-enrichment-single",
      "/app/deleteToken",
      "/app/plan-purchase",
    ];
    for (const path of paths) {
      const answer = await answerTo(await supportRequest(path, form));
      assert.deepEqual([path, answer.status, answer.reason], [path, 403, "blocked"]);
    }
    assert.ok(db.logs.every((row) => row.event === "DENIED"));
  });

  test("the plans page can be looked at; the purchase page can't even be opened", async () => {
    assert.ok((await answerTo(await supportRequest("/app/plans"))).context);
    const purchase = await answerTo(await supportRequest("/app/Plan-Purchase/?charge_id=1"));
    assert.deepEqual([purchase.status, purchase.location], [302, "/app/plans"]);
    assert.equal(db.logs.at(-1).event, "DENIED");
  });
});

describe("the end of a session", () => {
  const page = { headers: { accept: "text/html" } };

  test("after 12 hours it ends and is logged", async () => {
    const startedAt = Date.now() - (SUPPORT_SESSION_MAX_AGE_S + 1) * 1000;
    const answer = await answerTo(await supportRequest("/app", { ...page, session: { startedAt } }));
    assert.deepEqual([answer.status, answer.location], [302, "https://hub.example.com/stores"]);
    assert.match(answer.setCookie, /__eu_support=;/);
    assert.deepEqual([db.logs[0].event, db.logs[0].note], ["SESSION_END", "Ended: support sessions last 12 hours."]);
  });

  test("when the hub no longer allows the agent, data requests get an explanation", async () => {
    for (const status of [null, { active: false, access: "EDIT" }, { active: true, access: "NONE" }]) {
      const answer = await answerTo(await supportRequest("/app.data"), { checkAgent: async () => status });
      assert.deepEqual([answer.status, answer.reason], [401, "not-allowed"]);
      assert.match(answer.setCookie, /__eu_support=;/);
      assert.equal(db.logs.at(-1).event, "SESSION_END");
    }
  });

  test("a failing check ends it too", async () => {
    const checkAgent = async () => {
      throw new Error("database down");
    };
    assert.equal((await answerTo(await supportRequest("/app.data"), { checkAgent })).reason, "not-allowed");
  });

  test("an uninstalled app ends it; a token that can't be renewed right now doesn't", async () => {
    const loadOfflineAdmin = async () => {
      throw new Response(undefined, { status: 500 });
    };
    const unavailable = await answerTo(await supportRequest("/app.data"), { loadOfflineAdmin });
    assert.deepEqual([unavailable.status, unavailable.reason, unavailable.setCookie], [502, "unavailable", null]);
    assert.equal(db.logs.at(-1).event, "DENIED");

    db.sessions = [];
    const gone = await answerTo(await supportRequest("/app.data"), { loadOfflineAdmin });
    assert.deepEqual([gone.status, gone.reason], [410, "not-allowed"]);
    assert.equal(db.logs.at(-1).event, "SESSION_END");
  });

  test("leaving never goes outside the hub", async () => {
    const checkAgent = async () => null;
    const answer = await answerTo(await supportRequest("/app", { ...page, session: { returnTo: "https://evil.com/" } }), { checkAgent });
    assert.equal(answer.location, config.url);
  });
});

describe("the log", () => {
  const payloadOf = (body, type) =>
    access.readPayload(new Request("https://app.example.com/", { method: "POST", body, ...(type ? { headers: { "content-type": type } } : {}) }));

  test("secrets and payout details are redacted at any depth", async () => {
    const values = { name: "Ann", payoutMethods: '{"method":"bank","value":"DE89"}', settings: '{"apiKey":"k","nested":[{"accessToken":"t","size":2}]}' };
    const expected = { name: "Ann", payoutMethods: "[redacted]", settings: { apiKey: "[redacted]", nested: [{ accessToken: "[redacted]", size: 2 }] } };
    assert.deepEqual(JSON.parse(await payloadOf(new URLSearchParams(values))), expected);
    const multipart = new FormData();
    for (const [key, value] of Object.entries(values)) multipart.set(key, value);
    assert.deepEqual(JSON.parse(await payloadOf(multipart)), expected);
    assert.deepEqual(JSON.parse(await payloadOf('{"password":"p","a":{"client_secret":"s","b":1}}', "application/json")), {
      password: "[redacted]",
      a: { client_secret: "[redacted]", b: 1 },
    });
  });

  test("files are named, unknown types aren't stored, and long data is cut", async () => {
    const upload = new FormData();
    upload.set("image", new File(["abc"], "a.png"));
    assert.deepEqual(JSON.parse(await payloadOf(upload)), { image: "[file a.png · 3 bytes]" });
    assert.match(await payloadOf("token=abc", "text/plain"), /not captured: 9 characters/);
    assert.ok((await payloadOf(new URLSearchParams({ css: "x".repeat(200_000) }))).length < 64 * 1024);
  });

  test("the route can still read the request's body afterwards", async () => {
    const request = await supportRequest("/app/component/1", form);
    await answerTo(request);
    assert.equal((await request.formData()).get("title"), "Hi");
  });

  test("the final status is added to the request's row", async () => {
    const request = await supportRequest("/app");
    await runInSupportScope(async () => {
      await access.resolveSupportRequest(request, deps());
      await access.finishSupportRequestLog(request, 200);
    });
    assert.deepEqual([db.logs[0].responseStatus, db.logs[0].revision], [200, 2]);
  });

  test("a loader's redirect is logged as one, with or without the data response", async () => {
    for (const isDataRequest of [true, false]) {
      resetDb();
      const request = await supportRequest("/app");
      await runInSupportScope(async () => {
        const context = access.supportAdminContext(await access.resolveSupportRequest(request, deps()));
        assert.equal(context.redirect("/app/plans").headers.get("location"), "/app/plans");
        if (isDataRequest) await access.finishSupportRequestLog(request, 202);
        await currentSupportScope().afterRequest();
      });
      assert.equal(db.logs[0].responseStatus, 302);
    }
  });

  test("the server's own request log never shows a store pass", () => {
    assert.equal(withoutStorePass("/support/enter?pass=a.b.c&x=1"), "/support/enter?pass=[hidden]&x=1");
    assert.equal(withoutStorePass("/support/enter.data?x=1&pass=a.b.c"), "/support/enter.data?x=1&pass=[hidden]");
    assert.equal(withoutStorePass("/app?pass=1"), "/app?pass=1");
  });

  test("paths are logged as the agent would read them", () => {
    const log = (path) => access.normalizeLogPath(`https://app.example.com${path}`);
    assert.equal(log("/app/component/3.data?_routes=a"), "/app/component/3");
    assert.equal(log("/app/component?index"), "/app/component");
    assert.equal(log("/_root.data"), "/");
    assert.equal(log("/app/support-picker?q=a&type=product"), "/app/support-picker?q=a&type=product");
  });
});

describe("the sign-in result", () => {
  const subscriptions = [
    { id: "1", name: "Pro", test: false },
    { id: "2", name: "Growth", test: true },
  ];
  const admin = { graphql: async () => Response.json({ data: { currentAppInstallation: { activeSubscriptions: subscriptions } } }) };
  const context = access.supportAdminContext({ admin, session: { shop: SHOP }, info: { shop: SHOP } });

  test("loaders can tell support mode apart", () => {
    assert.equal(access.supportModeOf(context).shop, SHOP);
    assert.equal(access.supportModeOf({ admin, session: {} }), null);
  });

  test("the current plan can be looked up, as Shopify's helper does", async () => {
    assert.equal((await context.billing.check()).appSubscriptions.length, 2);
    assert.deepEqual((await context.billing.check({ plans: ["Pro"], isTest: false })).appSubscriptions, [subscriptions[0]]);
    assert.equal((await context.billing.check({ plans: ["Basic"] })).hasActivePayment, false);
  });

  test("everything that acts as the merchant throws", () => {
    for (const use of [() => context.billing.request({}), () => context.billing.cancel({}), () => context.scopes.request([])]) {
      assert.throws(use, /isn't available in support mode/);
    }
  });
});

describe("page headers", () => {
  const headersFor = async (request) => {
    const headers = new Headers({ "Content-Security-Policy": "frame-ancestors https://a.com; upgrade-insecure-requests" });
    access.supportPageHeaders(request, headers);
    return headers;
  };

  test("support pages can't be framed; other pages keep their own rules", async () => {
    assert.equal((await headersFor(await supportRequest("/app"))).get("Content-Security-Policy"), "upgrade-insecure-requests; frame-ancestors 'none'");
    for (const request of [new Request("https://app.example.com/app"), await supportRequest("/app?host=x")]) {
      assert.match((await headersFor(request)).get("Content-Security-Policy"), /frame-ancestors https:\/\/a\.com/);
    }
  });

  test("the page with the pass in its address isn't cached or passed on", async () => {
    const headers = await headersFor(new Request("https://app.example.com/support/enter?pass=x"));
    assert.equal(headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(headers.get("Cache-Control"), "no-store");
    assert.match(headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  });
});
