import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { config, db, makePass, resetDb, SHOP } from "./testing.js";

const hub = await import("./hub.server.js");

beforeEach(resetDb);

const problemOf = (token, now) => {
  try {
    hub.verifyHubPass(token, config, now);
    return null;
  } catch (err) {
    return err.problem;
  }
};

describe("settings", () => {
  test("support mode is off unless all three settings are there", () => {
    const env = { SUPPORT_HUB_URL: "https://hub.example.com/", SUPPORT_HUB_APP_KEY: "embedup", SUPPORT_HUB_SECRET: "s" };
    assert.deepEqual(hub.hubConfig(env), { url: "https://hub.example.com", appKey: "embedup", secret: "s" });
    for (const key of Object.keys(env)) assert.equal(hub.hubConfig({ ...env, [key]: " " }), null);
    assert.equal(hub.hubConfig({}), null);
  });

  test("agents are only sent back to the hub's own origin", () => {
    assert.equal(hub.safeHubReturnUrl("https://hub.example.com/stores?q=a", config), "https://hub.example.com/stores?q=a");
    for (const url of ["https://hub.example.com.evil.com/", "http://hub.example.com/", "//evil.com", "javascript:alert(1)", "", undefined]) {
      assert.equal(hub.safeHubReturnUrl(url, config), config.url);
    }
  });
});

describe("store passes", () => {
  test("a genuine pass is accepted", () => {
    const claims = hub.verifyHubPass(makePass(), config);
    assert.equal(claims.sub, "agent-1");
    assert.equal(claims.shop, SHOP);
    assert.equal(claims.access, "edit");
  });

  test("anything wrong with it is refused", () => {
    const now = Math.floor(Date.now() / 1000);
    assert.equal(problemOf(""), "malformed");
    assert.equal(problemOf("a.b.c"), "malformed");
    assert.equal(problemOf(makePass({}, { secret: "other" })), "signature");
    assert.equal(problemOf(makePass({}, { header: { alg: "none" } })), "signature");
    assert.equal(problemOf(makePass({ iss: "someone-else" })), "issuer");
    assert.equal(problemOf(makePass({ aud: "orderrules" })), "audience");
    assert.equal(problemOf(makePass({ exp: now - 31 })), "expired");
    assert.equal(problemOf(makePass({ exp: undefined })), "expired");
    assert.equal(problemOf(makePass({ access: "owner" })), "claims");
    assert.equal(problemOf(makePass({ shop: "evil.com/.myshopify.com" })), "claims");
    for (const claim of ["sub", "jti", "email", "shop"]) assert.equal(problemOf(makePass({ [claim]: undefined })), "claims");
  });

  test("30 seconds of clock difference are allowed", () => {
    const now = Math.floor(Date.now() / 1000);
    assert.equal(problemOf(makePass({ exp: now - 25 })), null);
  });

  test("a pass works once", async () => {
    assert.equal(await hub.claimHubPass("pass-1"), "claimed");
    assert.equal(await hub.claimHubPass("pass-1"), "used");
    assert.equal(await hub.claimHubPass("pass-2"), "claimed");
  });
});

describe("signed requests", () => {
  const signed = ({ path = "/support/api/stores?q=o%27b", timestamp = Math.floor(Date.now() / 1000), secret = config.secret, signedPath = path } = {}) =>
    new Request(`https://app.example.com${path}`, {
      headers: {
        "x-hub-timestamp": String(timestamp),
        "x-hub-signature": hub.signHubRequest({ secret, timestamp, method: "GET", pathWithQuery: signedPath, body: "" }),
      },
    });

  test("the hub's requests are accepted, others are not", () => {
    assert.equal(hub.refuseUnlessFromHub(signed(), config), null);
    assert.equal(hub.refuseUnlessFromHub(signed(), null).status, 404);
    const stale = Math.floor(Date.now() / 1000) - 301;
    for (const request of [
      signed({ secret: "other" }),
      signed({ timestamp: stale }),
      signed({ signedPath: "/support/api/stores" }),
      new Request("https://app.example.com/"),
    ]) {
      assert.equal(hub.refuseUnlessFromHub(request, config).status, 401);
    }
  });

  test("calls to the hub sign the address that is sent", async () => {
    let sent;
    await hub.postToHub({ ...config, url: "https://hub.example.com/base" }, "/api/v1/agent-status", { agentId: "a" }, async (url, init) => {
      sent = new Request(url, init);
      return new Response("{}");
    });
    assert.equal(sent.url, "https://hub.example.com/base/api/v1/agent-status");
    const body = await sent.clone().text();
    assert.deepEqual(hub.verifyHubRequest(sent, body, config), { ok: true });
    assert.equal(hub.verifyHubRequest(sent, `${body} `, config).ok, false);
  });
});

describe("agent status", () => {
  const answer = (status, body) => async () => new Response(JSON.stringify(body), { status });
  const minute = 60_000;

  async function statusAfter(age, fetchImpl) {
    const now = Date.now();
    await hub.prismaAgentStatusStore.set("agent-1", { status: { active: true, access: "EDIT" }, checkedAt: now - age });
    return hub.currentHubAgentStatus(config, "agent-1", { fetchImpl, now: () => now });
  }

  test("a fresh answer is used without asking the hub", async () => {
    const status = await statusAfter(4 * minute, () => assert.fail("the hub was asked"));
    assert.deepEqual(status, { active: true, access: "EDIT" });
  });

  test("after 5 minutes the hub is asked again, and its answer counts", async () => {
    assert.deepEqual(await statusAfter(6 * minute, answer(200, { active: true, access: "VIEW" })), { active: true, access: "VIEW" });
  });

  test("any 4xx ends the session at once", async () => {
    for (const code of [400, 401, 403, 404, 429]) {
      assert.equal(await statusAfter(6 * minute, answer(code, {})), null);
      assert.equal(db.statuses.size, 0);
    }
  });

  test("an unreachable hub is tolerated until the last answer is 15 minutes old", async () => {
    const down = async () => {
      throw new Error("ECONNREFUSED");
    };
    assert.deepEqual(await statusAfter(14 * minute, down), { active: true, access: "EDIT" });
    assert.deepEqual(await statusAfter(14 * minute, answer(503, {})), { active: true, access: "EDIT" });
    assert.equal(await statusAfter(16 * minute, down), null);
  });

  test("only active agents with access are allowed", () => {
    assert.deepEqual(hub.hubAllows({ active: true, access: "EDIT" }), { allowed: true, canEdit: true });
    assert.deepEqual(hub.hubAllows({ active: true, access: "VIEW" }), { allowed: true, canEdit: false });
    for (const status of [null, { active: false, access: "EDIT" }, { active: true, access: "NONE" }]) {
      assert.deepEqual(hub.hubAllows(status), { allowed: false, canEdit: false });
    }
  });
});
