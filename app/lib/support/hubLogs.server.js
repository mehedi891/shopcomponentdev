/**
 * Sends support-mode access log rows to the Support Hub (POST /api/v1/access-logs). Rows stay in `SupportAccessLog` too.
 * A row is sent again whenever it changes (its `revision` goes up, e.g. when the response status is added); the hub
 * updates its copy by the row's id, and each send carries the whole row, so sending twice is harmless.
 *
 * Sending runs in the background after each support request, so the agent never waits for the hub and nothing fails
 * because of it. While the hub is down the rows wait, and a timer tries again. EmbedUp runs as a long-lived Node server,
 * so the timers live in the process; a run when the server starts picks up rows an earlier process left behind.
 */
import prisma from "../../db.server.js";
import { hubConfig, postToHub } from "./hub.server.js";

/** The hub's size limits for one row. */
const LIMITS = { agentName: 255, path: 4000, payload: 64 * 1024, note: 4000, ip: 100, userAgent: 1000 };
const cut = (value, limit) => (value == null ? null : value.slice(0, limit));

/** A row in the shape the hub accepts, cut to its size limits. */
export function toHubRow(row) {
  return {
    id: String(row.id),
    agentId: row.agentId,
    agentEmail: row.agentEmail,
    agentName: cut(row.agentName, LIMITS.agentName) ?? "",
    shop: row.shop,
    event: row.event,
    method: row.method,
    path: cut(row.path, LIMITS.path) ?? "",
    payload: cut(row.payload, LIMITS.payload),
    note: cut(row.note, LIMITS.note),
    responseStatus: row.responseStatus,
    ip: cut(row.ip, LIMITS.ip),
    userAgent: cut(row.userAgent, LIMITS.userAgent),
    occurredAt: row.occurredAt.toISOString(),
  };
}

/** POST rows to the hub: the answer's status, or null when there was no answer. */
export const sendRowsToHub = (config) => async (rows) => {
  try {
    return (await postToHub(config, "/api/v1/access-logs", { rows })).status;
  } catch {
    return null;
  }
};

/** Where rows waiting for the hub come from and are marked as sent: the database, or a stand-in in tests. */
export const prismaLogRowStore = {
  pending: (limit) =>
    prisma.supportAccessLog.findMany({
      where: { hubSyncedRevision: { lt: prisma.supportAccessLog.fields.revision } },
      orderBy: { id: "asc" },
      take: limit,
    }),
  async markSent(rows) {
    // Only at the revision that was sent: a row changed meanwhile stays behind and is sent again.
    const idsByRevision = new Map();
    for (const row of rows) idsByRevision.set(row.revision, [...(idsByRevision.get(row.revision) ?? []), row.id]);
    for (const [revision, ids] of idsByRevision) {
      await prisma.supportAccessLog.updateMany({ where: { id: { in: ids }, revision }, data: { hubSyncedRevision: revision } });
    }
  },
};

const BATCH_SIZE = 200;
const isSent = (status) => status !== null && status >= 200 && status < 300;
/** The hub (or a proxy in front of it) refused the rows themselves: invalid, or too large in one go. */
const isRowProblem = (status) => [400, 413, 422].includes(status);

/**
 * Send every row the hub doesn't have in its latest version. When the hub refuses a batch, its rows go one at a time and
 * the refused ones are skipped for good. Stops at the first sign the hub is unavailable. Never throws.
 * @returns {Promise<{ sent: number, rejected: number, unavailable: boolean }>}
 */
export async function syncSupportLogsToHub(send, store = prismaLogRowStore) {
  let sent = 0;
  let rejected = 0;
  try {
    for (;;) {
      const rows = await store.pending(BATCH_SIZE);
      if (!rows.length) return { sent, rejected, unavailable: false };
      const status = await send(rows.map(toHubRow));
      if (isSent(status)) {
        await store.markSent(rows);
        sent += rows.length;
      } else if (isRowProblem(status)) {
        for (const row of rows) {
          const rowStatus = await send([toHubRow(row)]);
          if (isSent(rowStatus)) sent += 1;
          else if (isRowProblem(rowStatus)) {
            rejected += 1;
            console.warn("[support-hub] the hub refused an access log row; it won't be sent again:", row.id);
          } else return { sent, rejected, unavailable: true };
          await store.markSent([row]);
        }
      } else {
        return { sent, rejected, unavailable: true };
      }
    }
  } catch (err) {
    console.warn("[support-hub] sending access log rows failed:", err?.message);
    return { sent, rejected, unavailable: true };
  }
}

// ── When it runs ────────────────────────────────────────────────────────────

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const RETRY_FIRST_MS = MINUTE_MS;
const RETRY_LAST_MS = 30 * MINUTE_MS;

/** Kept on `global`, so a hot reload in development doesn't leave a second set of timers running. */
const state = (global.__euSupportLogs ??= { running: false, again: false, retryMs: RETRY_FIRST_MS, retryTimer: null, startTimer: null, upkeepTimer: null });

async function run(config) {
  state.running = true;
  let unavailable = false;
  do {
    state.again = false;
    ({ unavailable } = await syncSupportLogsToHub(sendRowsToHub(config)));
  } while (state.again && !unavailable);
  state.running = false;

  clearTimeout(state.retryTimer);
  if (unavailable) {
    state.retryTimer = setTimeout(scheduleHubLogSync, state.retryMs).unref();
    state.retryMs = Math.min(state.retryMs * 2, RETRY_LAST_MS);
  } else {
    state.retryMs = RETRY_FIRST_MS;
  }
}

/**
 * Send waiting rows to the hub in the background. One run at a time; a request that ends during a run asks for one more
 * round, so its row isn't left waiting.
 */
export function scheduleHubLogSync() {
  const config = hubConfig();
  if (!config) return;
  if (state.running) state.again = true;
  else void run(config);
}

/** The hub keeps the audit trail; the local rows are its delivery queue, kept a while for support questions. */
const SENT_ROW_KEEP_MS = 30 * DAY_MS;
/** Rows the hub never took (it was off or refused them) are still dropped in the end. */
const UNSENT_ROW_KEEP_MS = 90 * DAY_MS;

/** Delete old local rows, and agent statuses too old to be used. Never throws. @returns {Promise<number>} rows deleted */
export async function deleteOldSupportLogs(now = Date.now()) {
  try {
    const { count } = await prisma.supportAccessLog.deleteMany({
      where: {
        OR: [
          { occurredAt: { lt: new Date(now - SENT_ROW_KEEP_MS) }, hubSyncedRevision: { gte: prisma.supportAccessLog.fields.revision } },
          { occurredAt: { lt: new Date(now - UNSENT_ROW_KEEP_MS) } },
        ],
      },
    });
    await prisma.supportHubAgentStatus.deleteMany({ where: { checkedAt: { lt: new Date(now - DAY_MS) } } });
    return count;
  } catch (err) {
    console.error("[support-hub] deleting old access log rows failed:", err?.message);
    return 0;
  }
}

/**
 * Called by entry.server when the server starts: shortly after, and then once a day, send the rows still waiting and
 * delete the old ones. Does nothing when the app isn't connected to a hub.
 */
export function startSupportLogUpkeep() {
  if (!hubConfig()) return;
  const upkeep = () => {
    scheduleHubLogSync();
    void deleteOldSupportLogs();
  };
  clearTimeout(state.startTimer);
  clearInterval(state.upkeepTimer);
  state.startTimer = setTimeout(upkeep, 10_000).unref();
  state.upkeepTimer = setInterval(upkeep, DAY_MS).unref();
}
