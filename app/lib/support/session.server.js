/**
 * The support session: which Support Hub agent is working in which store, kept in the browser in a signed cookie.
 * httpOnly, Secure and SameSite=Lax, so it is never sent inside Shopify admin's iframe (a cross-site frame): merchants
 * never reach support mode. It lasts 12 hours at most. Signed with a key derived from SUPPORT_HUB_SECRET, so replacing
 * the hub key ends every open support session.
 */
import { createHmac } from "node:crypto";
import { createCookieSessionStorage } from "react-router";
import { hubConfig } from "./hub.server.js";

export const SUPPORT_SESSION_MAX_AGE_S = 12 * 60 * 60;
/**
 * The cookie lives an hour longer than the session, so the app sees the session run out and logs its end. A cookie that
 * expired with the session would just vanish from the browser, with nothing logged.
 */
const COOKIE_MAX_AGE_S = SUPPORT_SESSION_MAX_AGE_S + 60 * 60;
const COOKIE_NAME = "__eu_support";

/**
 * @typedef {object} SupportSessionData
 * @property {string} agentId The agent's id in the hub (the pass's `sub`).
 * @property {string} agentEmail
 * @property {string} agentName
 * @property {string} shop
 * @property {string} shopName
 * @property {"view" | "edit"} access
 * @property {string} passId
 * @property {string} returnTo Hub page to go back to.
 * @property {number} startedAt When the store was opened (ms). The session ends 12 hours later.
 */

const storages = new Map();

function storageFor(config) {
  let storage = storages.get(config.secret);
  if (!storage) {
    const cookieSecret = createHmac("sha256", config.secret).update("embedup-support-session-cookie").digest("hex");
    storage = createCookieSessionStorage({
      cookie: { name: COOKIE_NAME, httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: COOKIE_MAX_AGE_S, secrets: [cookieSecret] },
    });
    storages.set(config.secret, storage);
  }
  return storage;
}

/** Quick test before any work: does the request carry the support cookie at all? */
export const hasSupportCookie = (request) => (request.headers.get("cookie") ?? "").includes(`${COOKIE_NAME}=`);

/** @returns {SupportSessionData | null} */
function readSessionData(data) {
  if (!data || typeof data !== "object") return null;
  if (typeof data.agentId !== "string" || typeof data.agentEmail !== "string" || typeof data.shop !== "string") return null;
  if (data.access !== "view" && data.access !== "edit") return null;
  return {
    agentId: data.agentId,
    agentEmail: data.agentEmail,
    agentName: data.agentName || data.agentEmail,
    shop: data.shop,
    shopName: data.shopName || data.shop,
    access: data.access,
    passId: String(data.passId ?? ""),
    returnTo: String(data.returnTo ?? ""),
    startedAt: typeof data.startedAt === "number" ? data.startedAt : 0,
  };
}

/**
 * The support cookie of a request. `data` is null when there is no valid support session in it; null altogether when the
 * app isn't connected to a hub.
 */
export async function readSupportCookie(request, config = hubConfig()) {
  if (!config) return null;
  const storage = storageFor(config);
  const session = await storage.getSession(request.headers.get("cookie"));
  return {
    data: readSessionData(session.get("support")),
    /** @param {SupportSessionData} data @returns {Promise<string>} the Set-Cookie header */
    start: (data) => {
      session.set("support", data);
      return storage.commitSession(session);
    },
    /** @returns {Promise<string>} the Set-Cookie header */
    destroy: () => storage.destroySession(session),
  };
}

/** True when the session has run for its 12 hours. */
export const isSupportSessionExpired = (data, now = Date.now()) => !data.startedAt || now - data.startedAt > SUPPORT_SESSION_MAX_AGE_S * 1000;
