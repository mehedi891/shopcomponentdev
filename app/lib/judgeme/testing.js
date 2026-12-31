/**
 * Test helpers for the Judge.me Email integration: an in-memory stand-in for the Prisma calls it makes, and stand-ins for
 * Judge.me Email and Shopify. Import it before any module that loads app/db.server.js, which uses `global.prismaGlobal`
 * when it is set. A test run that sets it first (to a client for an empty test database) runs against that instead.
 */
import { randomBytes } from "node:crypto";

export const config = {
  clientId: "client-1",
  clientSecret: "client-secret",
  tokenKey: randomBytes(32),
  appUrl: "https://app.example.com",
  shops: [],
};
export const SHOP = "demo.myshopify.com";
export const EMAIL = "buyer@example.com";

// ── Database ────────────────────────────────────────────────────────────────

const plain = (value) => (value instanceof Date ? value.getTime() : value);

function matches(row, where = {}) {
  return Object.entries(where).every(([key, wanted]) => {
    const value = row[key];
    if (wanted === undefined) return true;
    if (wanted === null || typeof wanted !== "object" || wanted instanceof Date) return plain(value) === plain(wanted);
    if ("lte" in wanted) return plain(value) <= plain(wanted.lte);
    if ("lt" in wanted) return plain(value) < plain(wanted.lt);
    return Boolean(value) && matches(value, wanted);
  });
}

function table(uniqueKeys, { defaults = {}, relations = {} } = {}) {
  let rows = [];
  let nextId = 1;
  // Relations are always included. Prisma returns copies, so changing a result never changes the table.
  const read = (row) => ({ ...row, ...Object.fromEntries(Object.entries(relations).map(([name, find]) => [name, find(row)])) });
  const find = (where) => rows.filter((row) => matches(read(row), where));
  const change = (row, data) => {
    for (const [key, value] of Object.entries(data)) row[key] = value?.increment ? row[key] + value.increment : value;
  };
  const api = {
    async create({ data }) {
      const row = { id: nextId++, createdAt: new Date(), ...defaults, ...data };
      if (rows.some((other) => uniqueKeys.some((key) => other[key] === row[key]))) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      rows.push(row);
      return read(row);
    },
    findMany: async ({ where, orderBy, take } = {}) => {
      const found = find(where).map(read);
      if (orderBy) {
        const [key] = Object.keys(orderBy);
        found.sort((a, b) => plain(a[key]) - plain(b[key]));
      }
      return found.slice(0, take);
    },
    findFirst: async ({ where } = {}) => (await api.findMany({ where, take: 1 }))[0] ?? null,
    findUnique: async ({ where }) => api.findFirst({ where }),
    async updateMany({ where, data }) {
      const found = find(where);
      found.forEach((row) => change(row, data));
      return { count: found.length };
    },
    async upsert({ where, create, update }) {
      return (await api.updateMany({ where, data: update })).count ? api.findFirst({ where }) : api.create({ data: create });
    },
    async deleteMany({ where } = {}) {
      const found = find(where);
      rows = rows.filter((row) => !found.includes(row));
      return { count: found.length };
    },
    async delete({ where }) {
      const row = await api.findFirst({ where });
      if (!row) throw Object.assign(new Error("Record to delete does not exist"), { code: "P2025" });
      await api.deleteMany({ where });
      return row;
    },
    raw: () => rows,
  };
  return api;
}

function memoryDatabase() {
  const shop = table(["id", "shopifyDomain"], { relations: { judgemeEmailConnection: (row) => connection.raw().find((entry) => entry.shopId === row.id) ?? null } });
  const affiliate = table(["id"]);
  const shopOf = (row) => shop.raw().find((entry) => entry.id === row.shopId) ?? null;
  const connection = table(["id", "shopId"], { defaults: { lastEventResult: null, lastEventAt: null }, relations: { shop: shopOf } });
  return {
    shop,
    affiliate,
    component: table(["id"], { relations: { affiliate: (row) => affiliate.raw().find((entry) => entry.id === row.affiliateId) ?? null } }),
    judgemeEmailConnection: connection,
    judgemeEmailConnectAttempt: table(["id"], { relations: { shop: shopOf } }),
    judgemeEmailEvent: table(["id", "orderId"], { defaults: { tries: 0 } }),
  };
}

export const prisma = (global.prismaGlobal ??= memoryDatabase());

/** Forget everything, and start again with one store that has a component of an affiliate. */
export async function resetDb() {
  for (const name of ["judgemeEmailEvent", "judgemeEmailConnectAttempt", "judgemeEmailConnection", "component", "affiliate", "shop"]) await prisma[name].deleteMany({});
  const shop = await prisma.shop.create({ data: { shopifyDomain: SHOP } });
  const affiliate = await prisma.affiliate.create({ data: { shopId: shop.id, name: "Jane's Style Blog", affTrackingCode: "jane" } });
  const component = await prisma.component.create({ data: { shopId: shop.id, title: "Summer post", addToCartType: {}, affiliateId: affiliate.id } });
  return { shop, affiliate, component };
}

// ── Judge.me Email and Shopify ──────────────────────────────────────────────

/**
 * A stand-in for Judge.me Email's API. `answers` overrides single endpoints ("POST /events") with [status, body], or with
 * a function that returns or throws. `calls` lists every request.
 */
export function fakeJudgeme(answers = {}) {
  const calls = [];
  const defaults = {
    "POST /oauth/token": [200, { access_token: "jme_token" }],
    "GET /connection": [200, { shop: { domain: SHOP }, scopes: ["basic", "write_events"] }],
    "DELETE /connection": [204],
    "PUT /event_definitions": [200, { events: [] }],
    "PUT /webhooks": [200, { webhooks: [] }],
    "POST /events": [202, { status: "accepted" }],
  };
  const fetchImpl = async (url, init) => {
    const name = `${init.method} ${new URL(url).pathname.replace("/api/app/v1", "")}`;
    const isJson = typeof init.body === "string";
    calls.push({ name, token: init.headers.authorization, body: isJson ? JSON.parse(init.body) : init.body && Object.fromEntries(init.body) });
    const answer = answers[name] ?? defaults[name];
    const [status, body] = typeof answer === "function" ? await answer() : answer;
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  };
  return { calls, fetchImpl, names: () => calls.map((call) => call.name) };
}

export const refusal = (status, code) => [status, { error: { code, message: "no" } }];

export const order = (overrides = {}) => ({
  id: "gid://shopify/Order/1",
  name: "#1001",
  email: EMAIL,
  createdAt: new Date().toISOString(),
  cancelledAt: null,
  currentTotalPriceSet: { presentmentMoney: { amount: "90.0", currencyCode: "USD" } },
  lineItems: {
    nodes: [
      { title: "T-Shirt", variantTitle: "Black / M", quantity: 2 },
      { title: "Bag", variantTitle: null, quantity: 1 },
    ],
  },
  ...overrides,
});

/** A stand-in for the store's offline Admin API: answers every query with this order, or throws this error. */
export const shopifyWith = (orderOrError) => async () => ({
  admin: {
    graphql: async () => {
      if (orderOrError instanceof Error) throw orderOrError;
      return Response.json({ data: { order: orderOrError } });
    },
  },
});
