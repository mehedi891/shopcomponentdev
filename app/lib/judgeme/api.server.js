/**
 * Client for the Judge.me Email App API (https://emails.judge.me/docs/app/v1): settings, OAuth, API calls and webhook
 * signatures. It knows nothing about the database; that is connection.server.js.
 *
 * Settings: JUDGEME_EMAIL_CLIENT_ID and JUDGEME_EMAIL_CLIENT_SECRET (from the app made at emails.judge.me) and
 * INTEGRATION_TOKEN_KEY (encrypts the saved tokens). Without all three the integration is off and hidden.
 * JUDGEME_EMAIL_SHOPS is optional: a comma-separated list of *.myshopify.com stores that may connect, to try it on a
 * test store first. Empty means every store.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EVENT_DEFINITIONS } from "./events.server.js";
import { parseSecretKey } from "./secretBox.server.js";

const API_ORIGIN = "https://api.emails.judge.me";
const API_BASE = `${API_ORIGIN}/api/app/v1`;
const TIMEOUT_MS = 10_000;

/**
 * Every token also holds `basic` (the connection check and its webhooks). Don't ask for it: Judge.me answers
 * `invalid_scope` for a scope that isn't ticked for the app in its portal, and `basic` can't be assumed to be.
 */
export const SCOPE = "write_events";
export const CALLBACK_PATH = "/integrations/judgeme-email/callback";
export const WEBHOOK_PATH = "/integrations/judgeme-email/webhook";
export const WEBHOOK_TOPICS = ["connection.deleted", "connection.disabled", "connection.enabled"];

/** @typedef {{ clientId: string, clientSecret: string, tokenKey: Buffer, appUrl: string, shops: string[] }} JudgemeConfig */

/** The settings, or null when the integration isn't set up on this server. @returns {JudgemeConfig | null} */
export function judgemeConfig(env = process.env) {
  const clientId = env.JUDGEME_EMAIL_CLIENT_ID?.trim();
  const clientSecret = env.JUDGEME_EMAIL_CLIENT_SECRET?.trim();
  const tokenKey = parseSecretKey(env.INTEGRATION_TOKEN_KEY);
  const appUrl = env.SHOPIFY_APP_URL?.trim().replace(/\/+$/, "");
  if (!clientId || !clientSecret || !tokenKey || !appUrl) return null;
  const shops = (env.JUDGEME_EMAIL_SHOPS ?? "").split(",").map((shop) => shop.trim().toLowerCase()).filter(Boolean);
  return { clientId, clientSecret, tokenKey, appUrl, shops };
}

/** Whether this store may connect. */
export const isOfferedTo = (config, shop) => !config.shops.length || config.shops.includes(shop.toLowerCase());

export class JudgemeApiError extends Error {
  constructor(status, code, message) {
    super(`Judge.me Email API ${status} ${code}: ${message}`);
    this.name = "JudgemeApiError";
    this.status = status;
    this.code = code;
  }

  /** Whether the same request can succeed later: their outage, the rate limit, a clash, or a paused app. */
  get retryable() {
    return this.status >= 500 || this.status === 429 || this.code === "conflict" || this.code === "app_paused";
  }
}

/** Throws JudgemeApiError when the API refuses, and the fetch error when it can't be reached. */
async function call(url, init, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const response = await fetchImpl(url, {
    ...init,
    headers: { accept: "application/json", ...init.headers },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON, e.g. a proxy's error page. The status decides below.
  }
  if (!response.ok) {
    // The API answers { error: { code, message } }; the token endpoint answers { error, error_description }.
    const error = body?.error;
    const [code, message] = typeof error === "string" ? [error, body.error_description] : [error?.code, error?.message];
    throw new JudgemeApiError(response.status, code ?? "unknown", message ?? "no message");
  }
  return body;
}

const api = (token, method, path, body, options) =>
  call(
    `${API_BASE}${path}`,
    {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    options,
  );

// ── OAuth (authorization code with PKCE) ────────────────────────────────────

export const newOAuthSecret = () => randomBytes(32).toString("base64url");

export function authorizeUrl(config, { state, codeVerifier }) {
  const url = new URL("/oauth/authorize", API_ORIGIN);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: `${config.appUrl}${CALLBACK_PATH}`,
    scope: SCOPE,
    state,
    code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

/** Exchange the authorization code for the store's access token. A code works once; using it again revokes the token. */
export async function exchangeCode(config, { code, codeVerifier }, options) {
  const result = await call(
    `${API_ORIGIN}/oauth/token`,
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: `${config.appUrl}${CALLBACK_PATH}`,
        client_id: config.clientId,
        client_secret: config.clientSecret,
      }),
    },
    options,
  );
  if (!result?.access_token) throw new Error("Judge.me Email returned no access token");
  return result.access_token;
}

// ── API calls ───────────────────────────────────────────────────────────────

/** @returns {Promise<{ shop: { domain: string }, scopes: string[] }>} */
export const getConnection = (token, options) => api(token, "GET", "/connection", undefined, options);

/** Disconnects EmbedUp from the store at Judge.me: every token and webhook the app has in that store is deleted. */
export const deleteConnection = (token, options) => api(token, "DELETE", "/connection", undefined, options);

/** Sends the full list of events; it replaces what the store was told before. */
export const declareEvents = (token, options) => api(token, "PUT", "/event_definitions", { events: EVENT_DEFINITIONS }, options);

export const registerWebhooks = (token, config, options) =>
  api(token, "PUT", "/webhooks", { webhooks: WEBHOOK_TOPICS.map((topic) => ({ topic, url: `${config.appUrl}${WEBHOOK_PATH}` })) }, options);

/**
 * @param {{ event: string, email: string, id: string, details: Record<string, unknown> }} event
 * @returns {Promise<{ status: "accepted" | "no_contact" | "duplicate" | "no_flow" | "cannot_receive" }>}
 */
export const sendEvent = (token, event, options) => api(token, "POST", "/events", event, options);

// ── Webhooks ────────────────────────────────────────────────────────────────

/** Check X-Judgeme-Hmac-Sha256: base64 HMAC-SHA256 of the raw body, keyed with the client secret. */
export function isJudgemeWebhook(rawBody, signature, config) {
  const expected = createHmac("sha256", config.clientSecret).update(rawBody, "utf8").digest();
  const given = Buffer.from(signature ?? "", "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
