/**
 * A store's connection to Judge.me Email: connecting (OAuth), its state, disconnecting, and the changes Judge.me tells
 * us about. The API client is api.server.js; events are sent by delivery.server.js.
 */
import { createHash } from "node:crypto";
import prisma from "../../db.server.js";
import {
  authorizeUrl,
  declareEvents,
  deleteConnection,
  exchangeCode,
  getConnection,
  isOfferedTo,
  JudgemeApiError,
  judgemeConfig,
  newOAuthSecret,
  registerWebhooks,
} from "./api.server.js";
import { EVENTS_VERSION } from "./events.server.js";
import { decryptSecret, encryptSecret } from "./secretBox.server.js";

/**
 * What the Settings page shows. ACTIVE: events are sent. DISABLED: the merchant turned EmbedUp off in Judge.me Email.
 * REVOKED: Judge.me refused the token, so the merchant has to connect again.
 * @typedef {{ status: "NOT_CONNECTED" | "ACTIVE" | "DISABLED" | "REVOKED", lastEventResult: string | null, lastEventAt: string | null }} JudgemeView
 */

/**
 * The card's content, or null when the store isn't offered the integration. Never throws: a problem here, such as a
 * migration that wasn't deployed, hides the card instead of breaking the whole Settings page.
 * @returns {Promise<JudgemeView | null>}
 */
export async function judgemeView(shop, config = judgemeConfig()) {
  if (!config) return null;
  let row;
  try {
    row = await prisma.judgemeEmailConnection.findUnique({ where: { shopId: shop.id } });
  } catch (err) {
    console.error("[judgeme-email] the Settings card is hidden because the connection can't be read (was `npm run setup` run?):", err?.message);
    return null;
  }
  if (!row) return isOfferedTo(config, shop.shopifyDomain) ? { status: "NOT_CONNECTED", lastEventResult: null, lastEventAt: null } : null;
  return { status: row.status, lastEventResult: row.lastEventResult, lastEventAt: row.lastEventAt?.toISOString() ?? null };
}

// ── Connecting ──────────────────────────────────────────────────────────────

/** Judge.me gives the merchant 15 minutes to approve, and us 10 more to exchange the code. */
const ATTEMPT_TTL_MS = 25 * 60_000;
/** Only a hash of `state` is saved, so the database alone isn't enough to finish someone's attempt. */
const attemptId = (state) => createHash("sha256").update(state).digest("hex");

/** Remember the attempt and return the address of Judge.me Email's consent page for this store. */
export async function startConnect(config, shopId) {
  const state = newOAuthSecret();
  const codeVerifier = newOAuthSecret();
  await prisma.judgemeEmailConnectAttempt.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - ATTEMPT_TTL_MS) } } });
  await prisma.judgemeEmailConnectAttempt.create({ data: { id: attemptId(state), shopId, codeVerifier: encryptSecret(codeVerifier, config.tokenKey) } });
  return authorizeUrl(config, { state, codeVerifier });
}

/** Read and forget the attempt, so a callback address works once. */
async function takeAttempt(config, state) {
  if (!state) return null;
  try {
    const row = await prisma.judgemeEmailConnectAttempt.delete({ where: { id: attemptId(state) }, include: { shop: { select: { shopifyDomain: true } } } });
    if (Date.now() - row.createdAt.getTime() > ATTEMPT_TTL_MS) return null;
    return { shopId: row.shopId, shop: row.shop.shopifyDomain, codeVerifier: decryptSecret(row.codeVerifier, config.tokenKey) };
  } catch (err) {
    // P2025: no such attempt.
    if (err?.code !== "P2025") console.error("[judgeme-email] could not read a connect attempt:", err?.message);
    return null;
  }
}

/**
 * Give up a token we won't save. Disconnecting at Judge.me ends every token EmbedUp has in that store, so this is skipped
 * when the store has a saved connection.
 */
async function dropToken(token, shop, options) {
  try {
    const saved = await prisma.judgemeEmailConnection.findFirst({ where: { shop: { shopifyDomain: shop } }, select: { id: true } });
    if (!saved) await deleteConnection(token, options);
  } catch (err) {
    console.warn("[judgeme-email] could not give up an unused token:", shop, err?.message);
  }
}

/**
 * Finish connecting, after the merchant answered on the consent page. Null when the attempt is unknown: it expired, was
 * already used, or never existed.
 * @param {{ state: string | null, code: string | null, error: string | null }} query
 * @returns {Promise<{ shop: string, result: "connected" | "denied" | "wrong_store" | "failed" } | null>}
 */
export async function finishConnect(config, query, options) {
  const attempt = await takeAttempt(config, query.state);
  if (!attempt) return null;
  const { shop, shopId, codeVerifier } = attempt;
  if (!query.code) return { shop, result: query.error === "access_denied" ? "denied" : "failed" };

  let token = null;
  try {
    token = await exchangeCode(config, { code: query.code, codeVerifier }, options);
    const connection = await getConnection(token, options);
    // The consent page connects whichever store is open in Judge.me Email in that browser. Only the store that started
    // may be saved: otherwise one store's customers would be sent to another store's account.
    const approvedShop = connection.shop.domain.toLowerCase();
    if (approvedShop !== shop.toLowerCase()) {
      console.warn("[judgeme-email] another store was approved, so nothing was connected:", { shop, approvedShop });
      await dropToken(token, approvedShop, options);
      return { shop, result: "wrong_store" };
    }

    await declareEvents(token, options);
    await registerWebhooks(token, config, options);

    // Judge.me's times have whole seconds. Ours is cut to match, so a change in the same second doesn't look older.
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const data = {
      accessToken: encryptSecret(token, config.tokenKey),
      status: "ACTIVE",
      statusChangedAt: now,
      connectedAt: now,
      eventsVersion: EVENTS_VERSION,
      lastEventResult: null,
      lastEventAt: null,
    };
    await prisma.judgemeEmailConnection.upsert({ where: { shopId }, create: { shopId, ...data }, update: data });
    return { shop, result: "connected" };
  } catch (err) {
    console.error("[judgeme-email] connecting failed:", shop, err?.message);
    if (token) await dropToken(token, shop, options);
    return { shop, result: "failed" };
  }
}

/** EmbedUp's Settings page inside Shopify admin, which shows the result of connecting. */
export function settingsPageUrl(shop, result, env = process.env) {
  const app = env.APP_HANDLE || env.SHOPIFY_API_KEY || "";
  return `https://admin.shopify.com/store/${encodeURIComponent(shop.replace(/\.myshopify\.com$/, ""))}/apps/${encodeURIComponent(app)}/app/settings?judgeme_email=${result}`;
}

// ── Disconnecting, and changes made at Judge.me ─────────────────────────────

/**
 * Disconnect the store at Judge.me and forget its token. When Judge.me can't be reached the connection is kept and this
 * returns false, so the merchant can try again.
 */
export async function disconnect(shopId, { config = judgemeConfig(), force = false, ...options } = {}) {
  const row = await prisma.judgemeEmailConnection.findUnique({ where: { shopId } });
  if (row) {
    try {
      if (!config) throw new Error("the integration isn't set up on this server");
      await deleteConnection(decryptSecret(row.accessToken, config.tokenKey), options);
    } catch (err) {
      // 401: Judge.me already ended the connection, so there is nothing left to disconnect there.
      const alreadyEnded = err instanceof JudgemeApiError && err.status === 401;
      if (!alreadyEnded) {
        console.warn("[judgeme-email] could not disconnect at Judge.me:", { shopId, force }, err?.message);
        // A connection that no longer works can always be removed.
        if (!force && row.status !== "REVOKED") return false;
      }
    }
    // Only the connection that was just ended: the merchant may have connected again meanwhile.
    await prisma.judgemeEmailConnection.deleteMany({ where: { id: row.id, accessToken: row.accessToken } });
  }
  await prisma.judgemeEmailEvent.deleteMany({ where: { shopId } });
  return true;
}

/** Shopify waits 5 seconds for a webhook's answer, so Judge.me may not use all of it. */
const UNINSTALL_TIMEOUT_MS = 3_000;

/** The app was uninstalled: end the connection, and forget it even when Judge.me doesn't answer. Never throws. */
export async function disconnectUninstalled(shopifyDomain, options) {
  try {
    const shop = await prisma.shop.findUnique({ where: { shopifyDomain }, select: { id: true, judgemeEmailConnection: { select: { id: true } } } });
    if (shop?.judgemeEmailConnection) await disconnect(shop.id, { force: true, timeoutMs: UNINSTALL_TIMEOUT_MS, ...options });
  } catch (err) {
    console.error("[judgeme-email] could not disconnect an uninstalled store:", shopifyDomain, err?.message);
  }
}

/** Mark the connection as refused by Judge.me, unless the merchant connected again meanwhile. */
export async function markRevoked(row) {
  await prisma.judgemeEmailConnection.updateMany({ where: { id: row.id, accessToken: row.accessToken }, data: { status: "REVOKED" } });
}

/**
 * Apply a connection.* webhook. They can arrive late and out of order, so one from before the last change (the merchant
 * connecting again included) is ignored.
 */
export async function applyConnectionChange(topic, shopifyDomain, changedAt) {
  const where = { shop: { shopifyDomain }, statusChangedAt: { lte: changedAt } };
  if (topic === "connection.deleted") await prisma.judgemeEmailConnection.deleteMany({ where });
  else await prisma.judgemeEmailConnection.updateMany({ where, data: { status: topic === "connection.enabled" ? "ACTIVE" : "DISABLED", statusChangedAt: changedAt } });
}
