/**
 * Sends orders placed through EmbedUp to the store's Judge.me Email, as events that can start the merchant's flows.
 *
 * An order waits in `JudgemeEmailEvent` and is sent in the background, so the order webhook never waits for Judge.me and
 * nothing fails because of it. The row holds ids only: the customer's email address is read from Shopify when the event is
 * sent, and is never saved or logged. A row is deleted once its event is sent or given up.
 *
 * EmbedUp runs as a long-lived Node server, so the timer lives in the process (as in ../support/hubLogs.server.js). Rows an
 * earlier process left behind are picked up, and each row is claimed first, so two processes never send the same one.
 */
import prisma from "../../db.server.js";
import { declareEvents, JudgemeApiError, judgemeConfig, sendEvent } from "./api.server.js";
import { markRevoked } from "./connection.server.js";
import { EMBEDDED_ORDER, embeddedOrderDetails, EVENTS_VERSION, isOrderEligible, MAX_ITEMS } from "./events.server.js";
import { decryptSecret } from "./secretBox.server.js";

const MINUTE_MS = 60_000;
/** A new customer reaches Judge.me Email's contacts a moment after the order, so the first try waits for that. */
const FIRST_TRY_MS = MINUTE_MS;
/** The wait after each failed try. After the last one the event is given up; it stays under the 24-hour limit for orders. */
const RETRY_MS = [5 * MINUTE_MS, 30 * MINUTE_MS, 2 * 60 * MINUTE_MS, 6 * 60 * MINUTE_MS];
/** A customer who still isn't a contact after this many tries (about 35 minutes) won't become one. */
const NO_CONTACT_TRIES = 3;
/** A claimed row is free again after this long, in case the process stopped while it was being sent. */
const CLAIM_MS = 5 * MINUTE_MS;
const BATCH_SIZE = 20;
const CONCURRENCY = 4;
const SHOPIFY_TIMEOUT_MS = 15_000;

export const ORDER_QUERY = `#graphql
  query judgemeEmailOrder($id: ID!) {
    order(id: $id) {
      id
      name
      email
      createdAt
      cancelledAt
      currentTotalPriceSet {
        presentmentMoney {
          amount
          currencyCode
        }
      }
      lineItems(first: ${MAX_ITEMS}) {
        nodes {
          title
          variantTitle
          quantity
        }
      }
    }
  }
`;

/**
 * Called by the order webhook after an EmbedUp order is saved. Never throws: Judge.me Email is optional, so a problem with
 * it must not affect an order.
 * @param {{ shopId: number, componentId: number, orderId: string, createdAt: string }} order `orderId` is the order's gid.
 */
export async function queueEmbeddedOrder({ shopId, componentId, orderId, createdAt }, config = judgemeConfig()) {
  if (!config) return;
  try {
    const connection = await prisma.judgemeEmailConnection.findUnique({ where: { shopId }, select: { status: true, connectedAt: true } });
    if (connection?.status !== "ACTIVE" || !isOrderEligible(createdAt, connection.connectedAt)) return;
    await prisma.judgemeEmailEvent.create({ data: { shopId, componentId, orderId, nextTryAt: new Date(Date.now() + FIRST_TRY_MS) } });
  } catch (err) {
    // P2002: this order is already waiting.
    if (err?.code !== "P2002") console.error("[judgeme-email] could not queue an order:", orderId, err?.message);
  }
}

/** Shopify refused the email field: the app isn't approved for it (Dev Dashboard → API access → Protected customer data). */
const isEmailNotApproved = (err) => /not approved to (use|access)/i.test(`${err?.message} ${JSON.stringify(err?.body?.errors ?? "")}`);

async function loadOrder(shop, orderId, loadOfflineAdmin) {
  const { admin } = await loadOfflineAdmin(shop);
  const response = await admin.graphql(ORDER_QUERY, { variables: { id: orderId }, signal: AbortSignal.timeout(SHOPIFY_TIMEOUT_MS) });
  return (await response.json()).data.order;
}

/** What happened to an event. `result` is shown to the merchant; without one there was nothing to send. */
const done = (result = null) => ({ retry: false, result });
const retryLater = (result) => ({ retry: true, result });

/** Send one waiting order. Throws when something unexpected fails, which is tried again too. */
async function send(event, connection, config, { loadOfflineAdmin, ...options }) {
  const shop = connection.shop.shopifyDomain;
  let order;
  try {
    order = await loadOrder(shop, event.orderId, loadOfflineAdmin);
  } catch (err) {
    if (!isEmailNotApproved(err)) throw err;
    console.error("[judgeme-email] EmbedUp isn't approved for the customer email field, so events can't be sent. Request it in the Dev Dashboard under Protected customer data.");
    return done("no_email_access");
  }
  if (!order || order.cancelledAt || !isOrderEligible(order.createdAt, connection.connectedAt)) return done();
  if (!order.email) return done("no_email");

  const component = event.componentId
    ? await prisma.component.findUnique({ where: { id: event.componentId }, select: { title: true, affiliate: { select: { name: true, isDefault: true } } } })
    : null;

  let token;
  try {
    token = decryptSecret(connection.accessToken, config.tokenKey);
  } catch (err) {
    console.error("[judgeme-email] the saved token can't be read (was INTEGRATION_TOKEN_KEY changed?), so the store has to connect again:", shop, err?.message);
    await markRevoked(connection);
    return done();
  }

  try {
    if (connection.eventsVersion !== EVENTS_VERSION) {
      await declareEvents(token, options);
      await prisma.judgemeEmailConnection.updateMany({ where: { id: connection.id }, data: { eventsVersion: EVENTS_VERSION } });
    }
    const { status } = await sendEvent(token, { event: EMBEDDED_ORDER, email: order.email, id: `${EMBEDDED_ORDER}-${event.orderId.split("/").pop()}`, details: embeddedOrderDetails(order, component) }, options);
    return status === "no_contact" && event.tries < NO_CONTACT_TRIES ? retryLater(status) : done(status);
  } catch (err) {
    if (!(err instanceof JudgemeApiError)) throw err;
    if (err.status === 401) {
      console.warn("[judgeme-email] Judge.me no longer accepts the connection:", shop);
      await markRevoked(connection);
      return done();
    }
    if (err.code === "unknown_event") {
      // The store doesn't know our event any more: send the list again on the next try.
      await prisma.judgemeEmailConnection.updateMany({ where: { id: connection.id }, data: { eventsVersion: 0 } });
      throw err;
    }
    if (err.retryable) throw err;
    console.error("[judgeme-email] Judge.me refused an event:", shop, event.orderId, err.message);
    return done("refused");
  }
}

/** Claim, send and then delete or postpone one row. Never throws. */
async function handle(row, deps) {
  try {
    const now = Date.now();
    const claimed = await prisma.judgemeEmailEvent.updateMany({
      where: { id: row.id, tries: row.tries, nextTryAt: row.nextTryAt },
      data: { tries: { increment: 1 }, nextTryAt: new Date(now + CLAIM_MS) },
    });
    if (!claimed.count) return;
    const event = { ...row, tries: row.tries + 1 };

    const connection = await prisma.judgemeEmailConnection.findUnique({ where: { shopId: row.shopId }, include: { shop: { select: { shopifyDomain: true } } } });
    let outcome;
    if (connection?.status !== "ACTIVE") {
      outcome = done();
    } else {
      try {
        outcome = await send(event, connection, deps.config, deps);
      } catch (err) {
        console.warn("[judgeme-email] an event wasn't sent:", { orderId: row.orderId, tries: event.tries }, err?.message);
        outcome = retryLater("failed");
      }
    }

    const wait = RETRY_MS[event.tries - 1];
    if (outcome.retry && wait) {
      await prisma.judgemeEmailEvent.updateMany({ where: { id: row.id }, data: { nextTryAt: new Date(now + wait) } });
      return;
    }
    if (outcome.result) {
      await prisma.judgemeEmailConnection.updateMany({ where: { id: connection.id }, data: { lastEventResult: outcome.result, lastEventAt: new Date() } });
    }
    await prisma.judgemeEmailEvent.deleteMany({ where: { id: row.id } });
  } catch (err) {
    // The database is unavailable. The claim runs out and the row is tried again.
    console.error("[judgeme-email] could not handle a waiting event:", row.id, err?.message);
  }
}

/**
 * Send every order that is due.
 * @param {{ config: import("./api.server.js").JudgemeConfig, loadOfflineAdmin: (shop: string) => Promise<{ admin: any }>, fetchImpl?: typeof fetch }} deps
 */
export async function sendDueEvents(deps) {
  for (;;) {
    const rows = await prisma.judgemeEmailEvent.findMany({ where: { nextTryAt: { lte: new Date() } }, orderBy: { nextTryAt: "asc" }, take: BATCH_SIZE });
    for (let start = 0; start < rows.length; start += CONCURRENCY) {
      await Promise.all(rows.slice(start, start + CONCURRENCY).map((row) => handle(row, deps)));
    }
    if (rows.length < BATCH_SIZE) return;
  }
}

// ── When it runs ────────────────────────────────────────────────────────────

const CHECK_EVERY_MS = 30_000;

/** Kept on `global`, so a hot reload in development doesn't leave a second timer running. */
const state = (global.__euJudgemeEmail ??= { running: false, timer: null });

/**
 * Called by entry.server when the server starts: look for due orders every 30 seconds. Does nothing when the integration
 * isn't set up.
 */
export function startJudgemeSender(loadOfflineAdmin) {
  clearInterval(state.timer);
  const config = judgemeConfig();
  if (!config) return;
  state.timer = setInterval(async () => {
    if (state.running) return;
    state.running = true;
    try {
      await sendDueEvents({ config, loadOfflineAdmin });
    } catch (err) {
      console.error("[judgeme-email] could not look for waiting events:", err?.message);
    } finally {
      state.running = false;
    }
  }, CHECK_EVERY_MS).unref();
}
