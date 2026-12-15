import assert from "node:assert/strict";
import { test } from "node:test";
import "./testing.js";

const { syncSupportLogsToHub, toHubRow } = await import("./hubLogs.server.js");

const row = (id, overrides = {}) => ({
  id,
  agentId: "agent-1",
  agentEmail: "agent@example.com",
  agentName: "Agent One",
  shop: "demo.myshopify.com",
  event: "VIEW",
  method: "GET",
  path: "/app",
  payload: null,
  note: null,
  responseStatus: 200,
  ip: null,
  userAgent: null,
  occurredAt: new Date("2026-12-15T10:00:00Z"),
  revision: 2,
  ...overrides,
});

function memoryStore(rows) {
  const waiting = new Map(rows.map((entry) => [entry.id, entry]));
  return {
    waiting,
    pending: async (limit) => [...waiting.values()].slice(0, limit),
    markSent: async (sent) => sent.forEach((entry) => waiting.delete(entry.id)),
  };
}

test("rows go out in batches of at most 200", async () => {
  const store = memoryStore(Array.from({ length: 450 }, (_, index) => row(index + 1)));
  const sizes = [];
  const result = await syncSupportLogsToHub(async (rows) => (sizes.push(rows.length), 200), store);
  assert.deepEqual(sizes, [200, 200, 50]);
  assert.deepEqual(result, { sent: 450, rejected: 0, unavailable: false });
});

test("a refused batch is sent row by row, so one bad row doesn't hold up the rest", async () => {
  const store = memoryStore([row(1), row(2), row(3)]);
  const result = await syncSupportLogsToHub(async (rows) => (rows.some((entry) => entry.id === "2") ? 400 : 200), store);
  assert.deepEqual(result, { sent: 2, rejected: 1, unavailable: false });
  assert.equal(store.waiting.size, 0);
});

test("rows wait while the hub is unavailable or refuses the app", async () => {
  for (const status of [null, 500, 503, 401, 429]) {
    const store = memoryStore([row(1)]);
    assert.equal((await syncSupportLogsToHub(async () => status, store)).unavailable, true);
    assert.equal(store.waiting.size, 1);
  }
});

test("rows are cut to the hub's limits", () => {
  const sent = toHubRow(row(7, { path: "/".repeat(5000), note: "n".repeat(5000), payload: "p".repeat(70_000), userAgent: "u".repeat(2000) }));
  assert.equal(sent.id, "7");
  assert.equal(sent.occurredAt, "2026-12-15T10:00:00.000Z");
  assert.deepEqual([sent.path.length, sent.note.length, sent.payload.length, sent.userAgent.length], [4000, 4000, 65536, 1000]);
});
