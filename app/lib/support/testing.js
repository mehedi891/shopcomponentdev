/**
 * Test helpers for support mode: an in-memory stand-in for the few Prisma calls the support modules make. Import it
 * before any module that loads app/db.server.js, which uses `global.prismaGlobal` when it is set.
 */
import { createHmac } from "node:crypto";

export const config = { url: "https://hub.example.com", appKey: "embedup", secret: "test-secret" };
export const SHOP = "demo.myshopify.com";

export const db = { logs: [], passes: new Set(), statuses: new Map(), sessions: [] };

/** Forget everything, and start again with one installed store. */
export function resetDb() {
  db.logs = [];
  db.passes.clear();
  db.statuses.clear();
  db.sessions = [{ id: `offline_${SHOP}`, shop: SHOP, isOnline: false }];
}
resetDb();

global.prismaGlobal = {
  supportAccessLog: {
    fields: { revision: "revision" },
    create: async ({ data }) => {
      const row = { id: db.logs.length + 1, revision: 1, hubSyncedRevision: 0, occurredAt: new Date(), ...data };
      db.logs.push(row);
      return { id: row.id };
    },
    findUnique: async ({ where }) => db.logs.find((row) => row.id === where.id) ?? null,
    // Nothing is ever waiting for the hub: sending has its own tests.
    findMany: async () => [],
    update: async ({ where, data }) => {
      const row = db.logs.find((entry) => entry.id === where.id);
      Object.assign(row, data, { revision: row.revision + (data.revision?.increment ?? 0) });
      return row;
    },
  },
  supportHubPass: {
    create: async ({ data }) => {
      if (db.passes.has(data.id)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      db.passes.add(data.id);
    },
    deleteMany: async () => ({ count: 0 }),
  },
  supportHubAgentStatus: {
    findUnique: async ({ where }) => db.statuses.get(where.agentId) ?? null,
    upsert: async ({ where, create }) => void db.statuses.set(where.agentId, create),
    deleteMany: async ({ where }) => void db.statuses.delete(where.agentId),
  },
  session: {
    findFirst: async ({ where }) => db.sessions.find((session) => session.shop === where.shop && session.isOnline === where.isOnline) ?? null,
  },
};

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A store pass as the hub makes it; `claims` and `header` override single parts. */
export function makePass(claims = {}, { secret = config.secret, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: "HS256", typ: "JWT", ...header })}.${encode({
    iss: "efoli-support-hub",
    aud: config.appKey,
    sub: "agent-1",
    jti: "pass-1",
    email: "agent@example.com",
    name: "Agent One",
    shop: SHOP,
    access: "edit",
    returnTo: "https://hub.example.com/stores",
    iat: now,
    exp: now + 60,
    ...claims,
  })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
