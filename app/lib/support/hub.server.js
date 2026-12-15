/**
 * Connection to the eFoli Support Hub, the shared support console for eFoli apps. The contract is INTEGRATION.md in the
 * hub's repository (support-hub). In short:
 *
 * - An agent opens a store from the hub, which sends the browser to /support/enter with a store pass: a JWT (HS256,
 *   signed with SUPPORT_HUB_SECRET) that lasts 60 seconds and is accepted once. EmbedUp then serves that agent with the
 *   store's offline session (access.server.js).
 * - Calls between the hub and the app are signed both ways:
 *   hex(HMAC-SHA256(secret, `${timestamp}\n${METHOD}\n${pathWithQuery}\n${body}`)).
 * - The app asks the hub, whenever its last answer is more than 5 minutes old, whether the agent may still work here,
 *   and sends the hub its access log rows (hubLogs.server.js).
 *
 * Settings: SUPPORT_HUB_URL, SUPPORT_HUB_APP_KEY and SUPPORT_HUB_SECRET. Without all three, the hub routes answer 404
 * and support mode is off: the app works as if none of this existed.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import prisma from "../../db.server.js";

/** @typedef {{ url: string, appKey: string, secret: string }} HubConfig */

/** The hub settings, or null when the app isn't connected to a hub. @returns {HubConfig | null} */
export function hubConfig(env = process.env) {
  const url = env.SUPPORT_HUB_URL?.trim().replace(/\/+$/, "");
  const appKey = env.SUPPORT_HUB_APP_KEY?.trim();
  const secret = env.SUPPORT_HUB_SECRET?.trim();
  return url && appKey && secret ? { url, appKey, secret } : null;
}

/**
 * Where to send an agent who leaves the store. Only a page on the hub's own origin is accepted (compared as origins, not
 * as text, so "https://hub.example.com.evil.com" doesn't pass); anything else becomes the hub's home page.
 */
export function safeHubReturnUrl(returnTo, config) {
  if (!returnTo) return config.url;
  try {
    const target = new URL(returnTo);
    return target.origin === new URL(config.url).origin ? target.toString() : config.url;
  } catch {
    return config.url;
  }
}

// ── Store passes ────────────────────────────────────────────────────────────

export const HUB_PASS_ISSUER = "efoli-support-hub";
/** Allowed difference between the hub's clock and ours, in seconds. */
const PASS_CLOCK_TOLERANCE_S = 30;
export const MYSHOPIFY_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export class HubPassError extends Error {
  /** @param {"malformed" | "signature" | "issuer" | "audience" | "expired" | "claims"} problem */
  constructor(problem) {
    super(`Store pass refused: ${problem}`);
    this.name = "HubPassError";
    this.problem = problem;
  }
}

function decodeJson(part) {
  const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value;
}

const isFilled = (value) => typeof value === "string" && value.trim().length > 0;

/**
 * Check a store pass: an HS256 JWT signed with the hub secret, from the hub, for this app, not expired, with every claim
 * the app needs (`exp` included: a pass without one is refused). Throws HubPassError otherwise. Single use is checked
 * separately (claimHubPass).
 */
export function verifyHubPass(token, config, now = Date.now()) {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new HubPassError("malformed");
  const [headerPart, payloadPart, signaturePart] = parts;

  let header;
  let payload;
  try {
    header = decodeJson(headerPart);
    payload = decodeJson(payloadPart);
  } catch {
    throw new HubPassError("malformed");
  }
  // HS256 only: a token naming any other algorithm, "none" included, is never accepted.
  if (header.alg !== "HS256") throw new HubPassError("signature");
  const expected = createHmac("sha256", config.secret).update(`${headerPart}.${payloadPart}`).digest();
  const given = Buffer.from(signaturePart, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HubPassError("signature");

  if (payload.iss !== HUB_PASS_ISSUER) throw new HubPassError("issuer");
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audience.includes(config.appKey)) throw new HubPassError("audience");

  const nowSeconds = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || nowSeconds > payload.exp + PASS_CLOCK_TOLERANCE_S) throw new HubPassError("expired");
  if (typeof payload.iat === "number" && payload.iat > nowSeconds + PASS_CLOCK_TOLERANCE_S) throw new HubPassError("claims");

  const { sub, jti, email, name, shop, access, returnTo } = payload;
  if (!isFilled(sub) || !isFilled(jti) || !isFilled(email) || typeof shop !== "string" || !MYSHOPIFY_DOMAIN.test(shop)) {
    throw new HubPassError("claims");
  }
  if (access !== "view" && access !== "edit") throw new HubPassError("claims");
  return { sub, jti, email, name: isFilled(name) ? name : email, shop, access, returnTo: typeof returnTo === "string" ? returnTo : "", exp: payload.exp };
}

/** Used pass ids are kept this long: longer than any pass can live, clock tolerance included. */
const USED_PASS_KEEP_MS = 10 * 60_000;

/**
 * Mark a pass as used. "used" when it was accepted before; "unavailable" when the database can't record it, in which
 * case the pass must be refused (single use can't be guaranteed).
 * @returns {Promise<"claimed" | "used" | "unavailable">}
 */
export async function claimHubPass(passId) {
  try {
    await prisma.supportHubPass.create({ data: { id: passId } });
  } catch (err) {
    if (err?.code === "P2002") return "used";
    console.error("[support-hub] could not record a used store pass:", err?.message);
    return "unavailable";
  }
  // Not awaited: tidying must not slow the agent down.
  void prisma.supportHubPass.deleteMany({ where: { usedAt: { lt: new Date(Date.now() - USED_PASS_KEEP_MS) } } }).catch(() => {});
  return "claimed";
}

// ── Signed requests ─────────────────────────────────────────────────────────

export const HUB_APP_HEADER = "x-hub-app";
export const HUB_TIMESTAMP_HEADER = "x-hub-timestamp";
export const HUB_SIGNATURE_HEADER = "x-hub-signature";
/** Requests signed longer ago (or further ahead) than this are refused, so a captured request can't be replayed. */
const MAX_CLOCK_SKEW_S = 5 * 60;

export function signHubRequest({ secret, timestamp, method, pathWithQuery, body }) {
  return createHmac("sha256", secret).update(`${timestamp}\n${method.toUpperCase()}\n${pathWithQuery}\n${body}`).digest("hex");
}

/**
 * Check a request the hub sent to this app. `body` is the raw body ("" for GET).
 * @returns {{ ok: true } | { ok: false, reason: "missing" | "stale" | "mismatch" }}
 */
export function verifyHubRequest(request, body, config, now = Date.now()) {
  const timestamp = request.headers.get(HUB_TIMESTAMP_HEADER);
  const signature = request.headers.get(HUB_SIGNATURE_HEADER);
  if (!timestamp || !signature || !/^\d+$/.test(timestamp) || !/^[0-9a-f]+$/i.test(signature)) return { ok: false, reason: "missing" };
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > MAX_CLOCK_SKEW_S) return { ok: false, reason: "stale" };
  const url = new URL(request.url);
  const expected = Buffer.from(
    signHubRequest({ secret: config.secret, timestamp, method: request.method, pathWithQuery: `${url.pathname}${url.search}`, body }),
    "hex",
  );
  const given = Buffer.from(signature, "hex");
  // timingSafeEqual throws on different lengths, so compare those first.
  return expected.length === given.length && timingSafeEqual(expected, given) ? { ok: true } : { ok: false, reason: "mismatch" };
}

/**
 * For the routes the hub calls: null when the request is the hub's, otherwise the response to send (404 when the app
 * isn't connected to a hub, 401 when the signature is wrong).
 */
export function refuseUnlessFromHub(request, config) {
  if (!config) return new Response("Not found", { status: 404 });
  const check = verifyHubRequest(request, "", config);
  if (check.ok) return null;
  console.warn("[support-hub] refused a request with a bad hub signature:", check.reason);
  return Response.json({ error: "Invalid hub signature." }, { status: 401 });
}

const HUB_TIMEOUT_MS = 8_000;

/**
 * The address of a call to the hub, and the path and query to sign. The URL is built first and its own path and query
 * are signed, because that is exactly what `fetch` sends: text put together by hand can differ from what goes out (an
 * apostrophe in a query is sent as %27, for example), and then the hub refuses the signature.
 */
export function hubRequestTarget(config, path) {
  const base = new URL(config.url);
  const url = new URL(`${base.pathname.replace(/\/+$/, "")}${path}`, base.origin);
  return { url, pathWithQuery: `${url.pathname}${url.search}` };
}

/** A signed POST from this app to the hub. Throws on network errors and timeouts. */
export async function postToHub(config, path, payload, fetchImpl = fetch) {
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify(payload);
  const { url, pathWithQuery } = hubRequestTarget(config, path);
  return fetchImpl(url, {
    method: "POST",
    headers: {
      [HUB_APP_HEADER]: config.appKey,
      [HUB_TIMESTAMP_HEADER]: String(timestamp),
      [HUB_SIGNATURE_HEADER]: signHubRequest({ secret: config.secret, timestamp, method: "POST", pathWithQuery, body }),
      "content-type": "application/json",
      accept: "application/json",
    },
    body,
    signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
  });
}

// ── Agent status ────────────────────────────────────────────────────────────

/** @typedef {{ active: boolean, access: "NONE" | "VIEW" | "EDIT" }} HubAgentStatus */

const ACCESS_LEVELS = new Set(["NONE", "VIEW", "EDIT"]);

/**
 * One check with the hub:
 * - "answer": the hub answered.
 * - "revoked": the hub refused the check (any 4xx; a 401 means the app was turned off in the hub or its key was
 *   replaced), or answered in a shape we don't understand. The session ends at once.
 * - "unreachable": timeout, network error or 5xx. The last answer may still be used for a while.
 * @returns {Promise<{ kind: "answer", status: HubAgentStatus } | { kind: "revoked" | "unreachable", reason: string }>}
 */
export async function fetchHubAgentStatus(config, agentId, fetchImpl = fetch) {
  let response;
  try {
    response = await postToHub(config, "/api/v1/agent-status", { agentId }, fetchImpl);
  } catch (err) {
    return { kind: "unreachable", reason: err?.message ?? "no answer" };
  }
  if (response.status >= 400 && response.status < 500) return { kind: "revoked", reason: `status ${response.status}` };
  if (!response.ok) return { kind: "unreachable", reason: `status ${response.status}` };
  const body = await response.json().catch(() => null);
  if (!body || typeof body.active !== "boolean" || !ACCESS_LEVELS.has(body.access)) {
    return { kind: "revoked", reason: "the answer wasn't in the expected format" };
  }
  return { kind: "answer", status: { active: body.active, access: body.access } };
}

/** Ask the hub again once its last answer is this old. */
export const STATUS_FRESH_MS = 5 * 60_000;
/** When the hub can't be reached, its last answer still counts this long; then the session ends. */
export const STATUS_MAX_AGE_MS = 15 * 60_000;

/** Where the hub's last answer per agent is kept: the database, so every server instance shares it. */
export const prismaAgentStatusStore = {
  /** @returns {Promise<{ status: HubAgentStatus, checkedAt: number } | null>} */
  async get(agentId) {
    const row = await prisma.supportHubAgentStatus.findUnique({ where: { agentId } });
    if (!row || !ACCESS_LEVELS.has(row.access)) return null;
    return { status: { active: row.active, access: row.access }, checkedAt: row.checkedAt.getTime() };
  },
  async set(agentId, { status, checkedAt }) {
    const data = { active: status.active, access: status.access, checkedAt: new Date(checkedAt) };
    await prisma.supportHubAgentStatus.upsert({ where: { agentId }, create: { agentId, ...data }, update: data });
  },
  async clear(agentId) {
    await prisma.supportHubAgentStatus.deleteMany({ where: { agentId } });
  },
};

/** The status the hub gave in the pass: right after a pass, the first pages don't need to ask the hub again. */
export const statusFromPass = (access) => ({ active: true, access: access === "edit" ? "EDIT" : "VIEW" });

const pendingChecks = new Map();

/**
 * The agent's current status: the last answer while it is fresh, otherwise a new check. Null when the session must end:
 * the hub refused the check, or it hasn't confirmed the agent for STATUS_MAX_AGE_MS.
 * @returns {Promise<HubAgentStatus | null>}
 */
export async function currentHubAgentStatus(config, agentId, { store = prismaAgentStatusStore, fetchImpl = fetch, now = Date.now } = {}) {
  const cached = await store.get(agentId);
  const age = cached ? now() - cached.checkedAt : Infinity;
  if (cached && age < STATUS_FRESH_MS) return cached.status;

  // Parallel requests share one call to the hub.
  let pending = pendingChecks.get(agentId);
  if (!pending) {
    pending = fetchHubAgentStatus(config, agentId, fetchImpl).finally(() => pendingChecks.delete(agentId));
    pendingChecks.set(agentId, pending);
  }
  const check = await pending;
  if (check.kind === "answer") {
    await store.set(agentId, { status: check.status, checkedAt: now() });
    return check.status;
  }
  if (check.kind === "revoked") {
    console.warn("[support-hub] the hub refused an agent status check; ending the session:", check.reason);
    await store.clear(agentId);
    return null;
  }
  console.warn("[support-hub] could not reach the hub for an agent status check:", check.reason);
  return cached && age < STATUS_MAX_AGE_MS ? cached.status : null;
}

/** Whether the hub's answer lets the agent work here at all, and whether it allows changes. */
export function hubAllows(status) {
  if (!status || !status.active || status.access === "NONE") return { allowed: false, canEdit: false };
  return { allowed: true, canEdit: status.access === "EDIT" };
}
