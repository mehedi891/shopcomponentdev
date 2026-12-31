import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { after, beforeEach, describe, mock, test } from "node:test";
import { config, EMAIL, fakeJudgeme, order, prisma, refusal, resetDb, SHOP, shopifyWith } from "./testing.js";

const { authorizeUrl, isJudgemeWebhook, isOfferedTo, judgemeConfig } = await import("./api.server.js");
const { disconnect, disconnectUninstalled, finishConnect, judgemeView, settingsPageUrl, startConnect } = await import("./connection.server.js");
const { queueEmbeddedOrder, sendDueEvents } = await import("./delivery.server.js");
const { EVENT_DEFINITIONS, embeddedOrderDetails, formatMoney, isOrderEligible } = await import("./events.server.js");
const { decryptSecret, encryptSecret, parseSecretKey } = await import("./secretBox.server.js");
const { handleJudgemeWebhook } = await import("./webhook.server.js");

const MINUTE = 60_000;
let logged = [];
for (const level of ["warn", "error"]) mock.method(console, level, (...parts) => logged.push(JSON.stringify(parts)));

let shop;
let component;
let affiliate;
beforeEach(async () => {
  logged = [];
  ({ shop, component, affiliate } = await resetDb());
});
after(async () => prisma.$disconnect?.());

const savedConnection = () => prisma.judgemeEmailConnection.findUnique({ where: { shopId: shop.id } });
const waitingEvents = () => prisma.judgemeEmailEvent.findMany({});
const connectStore = (overrides = {}) =>
  prisma.judgemeEmailConnection.create({
    data: {
      shopId: shop.id,
      accessToken: encryptSecret("jme_saved", config.tokenKey),
      status: "ACTIVE",
      statusChangedAt: new Date(Date.now() - 60 * MINUTE),
      connectedAt: new Date(Date.now() - 60 * MINUTE),
      eventsVersion: 1,
      ...overrides,
    },
  });

describe("settings", () => {
  const env = { JUDGEME_EMAIL_CLIENT_ID: "id", JUDGEME_EMAIL_CLIENT_SECRET: "secret", INTEGRATION_TOKEN_KEY: "ab".repeat(32), SHOPIFY_APP_URL: "https://app.example.com/" };

  test("the integration is off unless every setting is there and the key is valid", () => {
    assert.equal(judgemeConfig(env).appUrl, "https://app.example.com");
    for (const name of Object.keys(env)) assert.equal(judgemeConfig({ ...env, [name]: "" }), null, name);
    assert.equal(judgemeConfig({ ...env, INTEGRATION_TOKEN_KEY: "too-short" }), null);
  });

  test("it can be limited to test stores", async () => {
    const limited = judgemeConfig({ ...env, JUDGEME_EMAIL_SHOPS: "one.myshopify.com, Two.myshopify.com" });
    assert.equal(isOfferedTo(limited, "two.myshopify.com"), true);
    assert.equal(isOfferedTo(limited, SHOP), false);
    assert.equal(isOfferedTo(judgemeConfig(env), SHOP), true);

    assert.equal(await judgemeView(shop, limited), null);
    assert.equal((await judgemeView(shop, config)).status, "NOT_CONNECTED");
    await connectStore();
    assert.equal((await judgemeView(shop, limited)).status, "ACTIVE", "a connected store can always see and end its connection");
    assert.equal(await judgemeView(shop, null), null);
  });

  test("a database problem hides the card and leaves the Settings page working", async () => {
    const real = prisma.judgemeEmailConnection;
    const missingTable = { findUnique: async () => { throw new Error("The table `public.JudgemeEmailConnection` does not exist"); } };
    // The table is missing, and then the Prisma client is older than the schema.
    for (const broken of [missingTable, undefined]) {
      Object.defineProperty(prisma, "judgemeEmailConnection", { value: broken, configurable: true, writable: true });
      try {
        assert.equal(await judgemeView(shop, config), null);
      } finally {
        Object.defineProperty(prisma, "judgemeEmailConnection", { value: real, configurable: true, writable: true });
      }
    }
    assert.equal(logged.filter((line) => line.includes("npm run setup")).length, 2);
  });
});

test("saved secrets can be read back only unchanged and with the same key", () => {
  const key = parseSecretKey("ab".repeat(32));
  const saved = encryptSecret("jme_token", key);
  assert.ok(!saved.includes("jme_token"));
  assert.equal(decryptSecret(saved, key), "jme_token");
  assert.throws(() => decryptSecret(saved, randomBytes(32)));
  assert.throws(() => decryptSecret(`${saved.slice(0, -4)}AAAA`, key));
  assert.throws(() => decryptSecret("jme_token", key));
});

describe("event details", () => {
  test("an order's details match what is declared to Judge.me", () => {
    const details = embeddedOrderDetails(order(), { title: "Summer post", affiliate: { name: "Jane's Style Blog", isDefault: false } });
    assert.deepEqual(details, {
      order_number: "#1001",
      order_total: "$90.00",
      items: "2 × T-Shirt (Black / M), 1 × Bag",
      component_name: "Summer post",
      affiliate_name: "Jane's Style Blog",
      line_items: [
        { title: "T-Shirt", variant: "Black / M", quantity: 2 },
        { title: "Bag", variant: null, quantity: 1 },
      ],
    });
    const [{ details: declared, example }] = EVENT_DEFINITIONS;
    assert.deepEqual(Object.keys(details), declared.map((detail) => detail.key));
    assert.deepEqual(Object.keys(example), declared.map((detail) => detail.key));
  });

  test("blank text, which Judge.me refuses, is never sent", () => {
    const required = EVENT_DEFINITIONS[0].details.filter((detail) => !detail.nullable).map((detail) => detail.key);
    const lineItems = { nodes: [{ title: " ", variantTitle: "Default Title", quantity: 1 }] };
    for (const [input, from] of [[order({ lineItems }), { title: " ", affiliate: { name: "" } }], [order({ lineItems: { nodes: [] } }), null]]) {
      const details = embeddedOrderDetails(input, from);
      for (const key of required) assert.ok(details[key], key);
      assert.equal(details.component_name, null);
      assert.equal(details.affiliate_name, null);
    }
  });

  test("the default affiliate, a placeholder, isn't named", () => {
    assert.equal(embeddedOrderDetails(order(), { title: "A", affiliate: { name: "Default", isDefault: true } }).affiliate_name, null);
  });

  test("long orders are cut in the text", () => {
    const nodes = Array.from({ length: 40 }, () => ({ title: "Bag", variantTitle: null, quantity: 1 }));
    const { items } = embeddedOrderDetails(order({ lineItems: { nodes } }), null);
    assert.equal(items.split("1 × Bag").length - 1, 30);
    assert.ok(items.endsWith(", …"));
  });

  test("money in any currency", () => {
    assert.equal(formatMoney("1234.5", "EUR"), "€1,234.50");
    assert.equal(formatMoney("5", "NOPE"), "5.00 NOPE");
  });

  test("only recent orders placed after connecting count", () => {
    const now = Date.parse("2027-01-02T12:00:00Z");
    const connectedAt = new Date("2027-01-01T18:00:00Z");
    assert.equal(isOrderEligible("2027-01-02T11:00:00Z", connectedAt, now), true);
    assert.equal(isOrderEligible("2027-01-01T17:59:59Z", connectedAt, now), false);
    assert.equal(isOrderEligible("2027-01-01T11:00:00Z", new Date(0), now), false);
    assert.equal(isOrderEligible(undefined, new Date(0), now), false);
  });
});

describe("connecting", () => {
  const start = async () => new URL(await startConnect(config, shop.id));

  test("the approval page's address", async () => {
    const url = authorizeUrl(config, { state: "s", codeVerifier: "v" });
    const query = Object.fromEntries(new URL(url).searchParams);
    assert.deepEqual(query, {
      response_type: "code",
      client_id: "client-1",
      redirect_uri: "https://app.example.com/integrations/judgeme-email/callback",
      scope: "write_events",
      state: "s",
      code_challenge: createHash("sha256").update("v").digest("base64url"),
      code_challenge_method: "S256",
    });
  });

  test("approving connects the store, and the address works once", async () => {
    const url = await start();
    const state = url.searchParams.get("state");
    const [attempt] = await prisma.judgemeEmailConnectAttempt.findMany({});
    assert.ok(!JSON.stringify(attempt).includes(state), "the state itself isn't saved");

    const judgeme = fakeJudgeme();
    assert.deepEqual(await finishConnect(config, { state, code: "code-1", error: null }, judgeme), { shop: SHOP, result: "connected" });
    assert.deepEqual(judgeme.names(), ["POST /oauth/token", "GET /connection", "PUT /event_definitions", "PUT /webhooks"]);
    const exchange = judgeme.calls[0].body;
    assert.equal(createHash("sha256").update(exchange.code_verifier).digest("base64url"), url.searchParams.get("code_challenge"));
    assert.equal(judgeme.calls[1].token, "Bearer jme_token");
    assert.deepEqual(judgeme.calls[3].body.webhooks.map((hook) => hook.url), Array(3).fill("https://app.example.com/integrations/judgeme-email/webhook"));

    const row = await savedConnection();
    assert.equal(row.status, "ACTIVE");
    assert.equal(decryptSecret(row.accessToken, config.tokenKey), "jme_token");

    assert.equal(await finishConnect(config, { state, code: "code-1", error: null }, judgeme), null);
    assert.equal(judgeme.calls.length, 4);
  });

  test("an unknown or expired attempt is refused", async () => {
    const judgeme = fakeJudgeme();
    assert.equal(await finishConnect(config, { state: null, code: "c", error: null }, judgeme), null);
    assert.equal(await finishConnect(config, { state: "made-up", code: "c", error: null }, judgeme), null);
    const state = (await start()).searchParams.get("state");
    await prisma.judgemeEmailConnectAttempt.updateMany({ where: {}, data: { createdAt: new Date(Date.now() - 26 * MINUTE) } });
    assert.equal(await finishConnect(config, { state, code: "c", error: null }, judgeme), null);
    assert.deepEqual(judgeme.calls, []);
  });

  test("cancelling connects nothing", async () => {
    const state = (await start()).searchParams.get("state");
    assert.equal((await finishConnect(config, { state, code: null, error: "access_denied" }, fakeJudgeme())).result, "denied");
    const other = (await start()).searchParams.get("state");
    assert.equal((await finishConnect(config, { state: other, code: null, error: "invalid_scope" }, fakeJudgeme())).result, "failed");
    assert.equal(await savedConnection(), null);
  });

  test("approving another store connects neither, and gives its token up", async () => {
    const judgeme = fakeJudgeme({ "GET /connection": [200, { shop: { domain: "other.myshopify.com" } }] });
    const state = (await start()).searchParams.get("state");
    assert.equal((await finishConnect(config, { state, code: "c", error: null }, judgeme)).result, "wrong_store");
    assert.equal(judgeme.names().at(-1), "DELETE /connection");
    assert.equal(await savedConnection(), null);
  });

  test("another store that is connected itself keeps its connection", async () => {
    const other = await prisma.shop.create({ data: { shopifyDomain: "other.myshopify.com" } });
    await connectStore({ shopId: other.id });
    const judgeme = fakeJudgeme({ "GET /connection": [200, { shop: { domain: "other.myshopify.com" } }] });
    const state = (await start()).searchParams.get("state");
    assert.equal((await finishConnect(config, { state, code: "c", error: null }, judgeme)).result, "wrong_store");
    assert.ok(!judgeme.names().includes("DELETE /connection"));
  });

  test("a failure half way saves nothing and gives the token up", async () => {
    const judgeme = fakeJudgeme({ "PUT /webhooks": refusal(422, "validation_error") });
    const state = (await start()).searchParams.get("state");
    assert.equal((await finishConnect(config, { state, code: "c", error: null }, judgeme)).result, "failed");
    assert.equal(judgeme.names().at(-1), "DELETE /connection");
    assert.equal(await savedConnection(), null);
  });

  test("the merchant returns to Settings in Shopify admin", () => {
    assert.equal(settingsPageUrl(SHOP, "connected", { APP_HANDLE: "embedup" }), "https://admin.shopify.com/store/demo/apps/embedup/app/settings?judgeme_email=connected");
  });
});

describe("disconnecting", () => {
  const unreachable = () => {
    throw new TypeError("fetch failed");
  };

  test("ends the connection at Judge.me and forgets it, with the waiting orders", async () => {
    await connectStore();
    await prisma.judgemeEmailEvent.create({ data: { shopId: shop.id, orderId: "gid://shopify/Order/1", nextTryAt: new Date() } });
    const judgeme = fakeJudgeme();
    assert.equal(await disconnect(shop.id, { config, ...judgeme }), true);
    assert.deepEqual(judgeme.calls.map(({ name, token }) => [name, token]), [["DELETE /connection", "Bearer jme_saved"]]);
    assert.equal(await savedConnection(), null);
    assert.deepEqual(await waitingEvents(), []);
  });

  test("is kept when Judge.me can't be reached, unless it no longer works or the app is uninstalled", async () => {
    await connectStore();
    assert.equal(await disconnect(shop.id, { config, ...fakeJudgeme({ "DELETE /connection": unreachable }) }), false);
    assert.equal((await savedConnection()).status, "ACTIVE");

    await disconnectUninstalled(SHOP, { config, ...fakeJudgeme({ "DELETE /connection": unreachable }) });
    assert.equal(await savedConnection(), null);

    await connectStore({ status: "REVOKED" });
    assert.equal(await disconnect(shop.id, { config, ...fakeJudgeme({ "DELETE /connection": unreachable }) }), true);
    assert.equal(await savedConnection(), null);
  });

  test("works when Judge.me already ended it, and when nothing is connected", async () => {
    await connectStore();
    assert.equal(await disconnect(shop.id, { config, ...fakeJudgeme({ "DELETE /connection": refusal(401, "unauthorized") }) }), true);
    assert.equal(await savedConnection(), null);
    const judgeme = fakeJudgeme();
    await disconnectUninstalled(SHOP, { config, ...judgeme });
    await disconnectUninstalled("unknown.myshopify.com", { config, ...judgeme });
    assert.deepEqual(judgeme.calls, []);
  });
});

describe("Judge.me's webhooks", () => {
  const post = (webhook, { secret = config.clientSecret, body = JSON.stringify(webhook) } = {}) =>
    handleJudgemeWebhook(
      new Request("https://app.example.com/integrations/judgeme-email/webhook", {
        method: "POST",
        body,
        headers: { "x-judgeme-hmac-sha256": createHmac("sha256", secret).update(body).digest("base64") },
      }),
      config,
    );
  const change = (action, minutesFromNow = 0, extra = {}) => ({
    topic: `connection.${action}`,
    test: false,
    shop: { id: 1, domain: SHOP },
    created_at: new Date(Date.now() + minutesFromNow * MINUTE).toISOString(),
    data: {},
    ...extra,
  });

  test("pause, resume and delete follow the merchant's change", async () => {
    await connectStore();
    assert.equal((await post(change("disabled", 1))).status, 200);
    assert.equal((await savedConnection()).status, "DISABLED");
    assert.equal((await post(change("enabled", 2))).status, 200);
    assert.equal((await savedConnection()).status, "ACTIVE");
    await post(change("disabled", 1));
    assert.equal((await savedConnection()).status, "ACTIVE", "an older webhook that arrives late is ignored");
    await post(change("deleted", 3));
    assert.equal(await savedConnection(), null);
  });

  test("a delete from before the merchant connected again is ignored", async () => {
    await connectStore({ statusChangedAt: new Date() });
    await post(change("deleted", -5));
    assert.ok(await savedConnection());
  });

  test("unsigned, test and unusable webhooks change nothing", async () => {
    await connectStore();
    assert.equal((await post(change("deleted"), { secret: "wrong" })).status, 401);
    assert.equal((await post(null, { body: "not json" })).status, 400);
    for (const webhook of [change("deleted", 0, { test: true }), change("deleted", 0, { created_at: "?" }), change("deleted", 0, { shop: null }), change("renamed"), null]) {
      assert.equal((await post(webhook)).status, 200);
    }
    assert.equal((await savedConnection()).status, "ACTIVE");
    assert.equal(isJudgemeWebhook("{}", null, config), false);
    const get = new Request("https://app.example.com/x");
    assert.equal((await handleJudgemeWebhook(get, config)).status, 405);
    assert.equal((await handleJudgemeWebhook(get, null)).status, 404);
  });
});

describe("orders", () => {
  const ORDER_ID = "gid://shopify/Order/1";
  const queue = (overrides = {}) =>
    queueEmbeddedOrder({ shopId: shop.id, componentId: component.id, orderId: ORDER_ID, createdAt: new Date().toISOString(), ...overrides }, config);
  /** Send what is waiting, as if its time had come. */
  const run = async (judgeme, shopifyOrder = order()) => {
    await prisma.judgemeEmailEvent.updateMany({ where: {}, data: { nextTryAt: new Date(Date.now() - 1) } });
    await sendDueEvents({ config, loadOfflineAdmin: shopifyWith(shopifyOrder), ...judgeme });
  };
  const events = (judgeme) => judgeme.calls.filter((call) => call.name === "POST /events");

  test("an order is sent once, a minute after it was placed", async () => {
    await connectStore();
    await queue();
    await queue();
    const [event, ...others] = await waitingEvents();
    assert.deepEqual(others, []);
    assert.ok(event.nextTryAt.getTime() > Date.now() + 50_000);

    const judgeme = fakeJudgeme();
    await sendDueEvents({ config, loadOfflineAdmin: shopifyWith(order()), ...judgeme });
    assert.deepEqual(judgeme.calls, [], "not due yet");

    await run(judgeme);
    assert.deepEqual(judgeme.names(), ["POST /events"]);
    const { body, token } = judgeme.calls[0];
    assert.equal(token, "Bearer jme_saved");
    assert.deepEqual([body.event, body.email, body.id], ["embedded_store_order", EMAIL, "embedded_store_order-1"]);
    assert.equal(body.details.component_name, "Summer post");
    assert.equal(body.details.affiliate_name, affiliate.name);
    assert.deepEqual(await waitingEvents(), []);
    const row = await savedConnection();
    assert.equal(row.lastEventResult, "accepted");
    assert.ok(row.lastEventAt);
  });

  test("two processes never send the same order", async () => {
    await connectStore();
    for (let id = 1; id <= 30; id += 1) await queue({ orderId: `gid://shopify/Order/${id}` });
    await prisma.judgemeEmailEvent.updateMany({ where: {}, data: { nextTryAt: new Date(Date.now() - 1) } });
    const judgeme = fakeJudgeme();
    const deps = { config, loadOfflineAdmin: shopifyWith(order()), ...judgeme };
    await Promise.all([sendDueEvents(deps), sendDueEvents(deps), sendDueEvents(deps)]);
    const ids = events(judgeme).map((call) => call.body.id);
    assert.equal(ids.length, 30);
    assert.equal(new Set(ids).size, 30);
    assert.deepEqual(await waitingEvents(), []);
  });

  test("nothing is queued for stores that aren't connected, or for older orders", async () => {
    await queue();
    await connectStore({ status: "DISABLED" });
    await queue();
    await prisma.judgemeEmailConnection.updateMany({ where: {}, data: { status: "ACTIVE" } });
    await queue({ createdAt: new Date(Date.now() - 61 * MINUTE).toISOString() });
    await queueEmbeddedOrder({ shopId: shop.id, orderId: ORDER_ID, createdAt: new Date().toISOString() }, null);
    assert.deepEqual(await waitingEvents(), []);
  });

  test("a database problem doesn't reach the order webhook", async () => {
    await connectStore();
    await queue({ shopId: "not a number", createdAt: undefined });
    await queue({ orderId: undefined });
  });

  test("a customer who isn't a contact yet gets three tries", async () => {
    await connectStore();
    await queue();
    const judgeme = fakeJudgeme({ "POST /events": [202, { status: "no_contact" }] });
    await run(judgeme);
    const [event] = await waitingEvents();
    assert.equal(event.tries, 1);
    assert.ok(event.nextTryAt.getTime() > Date.now() + 4 * MINUTE);
    assert.equal((await savedConnection()).lastEventResult, null, "not final yet");
    await run(judgeme);
    await run(judgeme);
    assert.equal(judgeme.calls.length, 3);
    assert.deepEqual(await waitingEvents(), []);
    assert.equal((await savedConnection()).lastEventResult, "no_contact");
  });

  test("final answers aren't tried again", async () => {
    await connectStore();
    for (const status of ["no_flow", "cannot_receive", "duplicate"]) {
      await queue();
      await run(fakeJudgeme({ "POST /events": [202, { status }] }));
      assert.deepEqual(await waitingEvents(), []);
      assert.equal((await savedConnection()).lastEventResult, status);
    }
    await queue();
    await run(fakeJudgeme({ "POST /events": refusal(422, "missing_details") }));
    assert.deepEqual(await waitingEvents(), []);
    assert.equal((await savedConnection()).lastEventResult, "refused");
  });

  test("an outage is tried five times in all, then given up", async () => {
    await connectStore();
    for (const answer of [refusal(503, "unknown"), refusal(429, "rate_limited"), refusal(403, "app_paused"), () => Promise.reject(new TypeError("fetch failed"))]) {
      await queue();
      const judgeme = fakeJudgeme({ "POST /events": answer });
      for (let round = 0; round < 7; round += 1) await run(judgeme);
      assert.equal(judgeme.calls.length, 5);
      assert.deepEqual(await waitingEvents(), []);
      assert.equal((await savedConnection()).lastEventResult, "failed");
    }
  });

  test("a refused token asks the merchant to connect again", async () => {
    await connectStore();
    await queue();
    await run(fakeJudgeme({ "POST /events": refusal(401, "unauthorized") }));
    assert.equal((await savedConnection()).status, "REVOKED");
    assert.deepEqual(await waitingEvents(), []);
  });

  test("so does a token that can't be read any more", async () => {
    await connectStore({ accessToken: encryptSecret("jme_saved", randomBytes(32)) });
    await queue();
    const judgeme = fakeJudgeme();
    await run(judgeme);
    assert.deepEqual(judgeme.calls, []);
    assert.equal((await savedConnection()).status, "REVOKED");
  });

  test("a store that knows an older list, or none, is sent the new one first", async () => {
    await connectStore({ eventsVersion: 0 });
    await queue();
    const judgeme = fakeJudgeme();
    await run(judgeme);
    assert.deepEqual(judgeme.names(), ["PUT /event_definitions", "POST /events"]);
    assert.equal((await savedConnection()).eventsVersion, 1);

    await queue();
    await run(fakeJudgeme({ "POST /events": refusal(422, "unknown_event") }));
    assert.equal((await savedConnection()).eventsVersion, 0);
    const second = fakeJudgeme();
    await run(second);
    assert.deepEqual(second.names(), ["PUT /event_definitions", "POST /events"]);
  });

  test("orders that shouldn't be sent aren't", async () => {
    await connectStore();
    for (const [shopifyOrder, result] of [
      [null, null],
      [order({ cancelledAt: new Date().toISOString() }), null],
      [order({ createdAt: new Date(Date.now() - 25 * 60 * MINUTE).toISOString() }), null],
      [order({ email: null }), "no_email"],
    ]) {
      await prisma.judgemeEmailConnection.updateMany({ where: {}, data: { lastEventResult: null } });
      await queue();
      const judgeme = fakeJudgeme();
      await run(judgeme, shopifyOrder);
      assert.deepEqual(judgeme.calls, []);
      assert.deepEqual(await waitingEvents(), []);
      assert.equal((await savedConnection()).lastEventResult, result);
    }
  });

  test("a missing approval for the email field is reported, not tried again", async () => {
    await connectStore();
    await queue();
    const error = Object.assign(new Error("GraphQL query returned errors"), {
      body: { errors: { graphQLErrors: [{ message: "This app is not approved to use the email field. See https://shopify.dev/docs/apps/launch/protected-customer-data for more details." }] } },
    });
    const judgeme = fakeJudgeme();
    await run(judgeme, error);
    assert.deepEqual(judgeme.calls, []);
    assert.deepEqual(await waitingEvents(), []);
    assert.equal((await savedConnection()).lastEventResult, "no_email_access");
    assert.match(logged.join("\n"), /isn't approved for the customer email field/);
  });

  test("the customer's email address is never saved or logged", async () => {
    await connectStore();
    for (const answer of [[202, { status: "no_contact" }], refusal(422, "validation_error"), refusal(500, "unknown"), refusal(401, "unauthorized")]) {
      await queue();
      await run(fakeJudgeme({ "POST /events": answer }));
      assert.ok(!JSON.stringify([await waitingEvents(), await savedConnection()]).includes(EMAIL));
      await prisma.judgemeEmailEvent.deleteMany({});
    }
    assert.ok(logged.length);
    assert.ok(!logged.join("\n").includes(EMAIL));
  });
});
