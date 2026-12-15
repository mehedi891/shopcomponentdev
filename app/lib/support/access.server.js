/**
 * Support mode: a Support Hub agent works in a store's EmbedUp outside Shopify admin, without collaborator access.
 * /support/enter checks the hub's store pass and starts a support session in a cookie (session.server.js). Every request
 * that carries it is then served with the store's offline session instead of Shopify's embedded sign-in
 * (`authenticate.admin` in app/shopify.server.js calls resolveSupportRequest), so the pages, loaders and actions work
 * unchanged.
 *
 * Rules (INTEGRATION.md, "During a support session"):
 * - Requests from inside Shopify admin always use Shopify's sign-in, before the support cookie is even read. Merchants
 *   never reach support mode.
 * - The hub is asked whether the agent may still work here whenever its last answer is more than 5 minutes old. A
 *   refusal, or no confirmation for 15 minutes, ends the session. The session also ends after 12 hours.
 * - A change needs edit access both in the pass and in the hub's latest answer.
 * - Billing, and anything that contacts someone as the merchant, is refused for every agent (RESERVED_ROUTES).
 * - A page drawn for one store can't change another: the browser stand-in sends the store it drew the page for in
 *   SUPPORT_SHOP_HEADER, and a change without it, or for another store, is refused.
 * - Every request gets one row in `SupportAccessLog`, sent on to the hub by hubLogs.server.js.
 */
import { data, redirect } from "react-router";
import prisma from "../../db.server.js";
import { checkBillingReadOnly } from "./billing.server.js";
import { currentHubAgentStatus, hubAllows, hubConfig, safeHubReturnUrl } from "./hub.server.js";
import { scheduleHubLogSync } from "./hubLogs.server.js";
import { currentSupportScope } from "./scope.server.js";
import { hasSupportCookie, isSupportSessionExpired, readSupportCookie } from "./session.server.js";
import { SUPPORT_SHOP_HEADER } from "./shared.js";
import { isInstalled } from "./stores.server.js";

/** @typedef {import("./shared.js").SupportModeInfo} SupportModeInfo */
/** @typedef {import("./session.server.js").SupportSessionData} SupportSessionData */

const isWriteMethod = (method) => !["GET", "HEAD"].includes(method.toUpperCase());

// ── Request classification ──────────────────────────────────────────────────

/**
 * True for requests that belong to Shopify's sign-in: from inside Shopify admin (a session token, or Shopify's launch
 * parameters), or one of the OAuth routes under /auth. They never use support mode.
 */
export function isShopifyRequest(request) {
  if (/^Bearer\s/i.test(request.headers.get("authorization") ?? "")) return true;
  const { searchParams, pathname } = new URL(request.url);
  return /^\/auth(\/|$)/i.test(pathname) || ["id_token", "hmac", "host", "embedded", "session"].some((key) => searchParams.has(key));
}

/** True for a request in support mode: the hub is set up, the request isn't Shopify's, and it has the cookie. */
const isSupportModeRequest = (request) => Boolean(hubConfig()) && !isShopifyRequest(request) && hasSupportCookie(request);

/**
 * Response headers for support mode's pages. They are never shown inside another site's frame (Shopify's own headers set
 * frame-ancestors only for requests with `?shop=`, which these never have). /support/enter carries the store pass in its
 * address, so it is never cached or passed on as a referrer. Other requests are left as they are.
 */
export function supportPageHeaders(request, headers) {
  const isEnter = routePath(request.url) === "/support/enter";
  if (isEnter) {
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cache-Control", "no-store");
  }
  if (isEnter || isSupportModeRequest(request)) {
    const directives = (headers.get("Content-Security-Policy") ?? "")
      .split(";")
      .map((directive) => directive.trim())
      .filter((directive) => directive && !directive.startsWith("frame-ancestors"));
    headers.set("Content-Security-Policy", [...directives, "frame-ancestors 'none'"].join("; "));
  }
}

/** A full page load (not a React Router data request or a fetch from page code). */
const isDocumentRequest = (request) =>
  request.method.toUpperCase() === "GET" && !new URL(request.url).pathname.endsWith(".data") && (request.headers.get("accept") ?? "").includes("text/html");

/**
 * The path and query a request is for, as the agent would read it: without React Router's `.data` suffix, its `_routes`
 * parameter, or the empty `index` parameter that marks an index route.
 */
export function normalizeLogPath(url) {
  const { pathname, searchParams } = new URL(url);
  searchParams.delete("_routes");
  if (searchParams.get("index") === "") searchParams.delete("index");
  // A page whose address ends in "/" asks for its data at "/_.data" (React Router 8, or its v8 flag in 7).
  const path = pathname === "/_root.data" ? "/" : pathname.replace(/\/_\.data$/, "/").replace(/\.data$/, "");
  const search = searchParams.toString();
  return search ? `${path}?${search}` : path;
}

/**
 * The route path a request reaches, in one spelling. React Router ignores case, percent-encoding and trailing slashes
 * when it matches a route, so /APP/Plans/ and /app/pl%61ns are both the plans page. The rules below must see that too.
 */
export function routePath(url) {
  let path = normalizeLogPath(url).split("?")[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not valid percent-encoding: React Router matches the text as it is.
  }
  return path.toLowerCase().replace(/\/+$/, "") || "/";
}

// ── What each route allows ──────────────────────────────────────────────────

const BILLING = "Plan changes, coupons and billing can only be made by the merchant.";

/**
 * Routes whose changes are refused for every agent, edit access or not. `reads: true` refuses opening the page as well,
 * and sends the agent to `redirectTo`. Add a route here when only the merchant may use it.
 * @type {Record<string, { reason: string, reads?: boolean, redirectTo?: string }>}
 */
const RESERVED_ROUTES = {
  "/app/plans": { reason: BILLING },
  // Saves a coupon and the trial days it gives.
  "/api/applycoupon": { reason: BILLING },
  // Its loader saves the approved charge and reports the purchase as the merchant, so even opening it is refused.
  "/app/plan-purchase": { reason: BILLING, reads: true, redirectTo: "/app/plans" },
  // Internal tools that aren't in the menu. The first overwrites the merchant's AppThrive record; the second deletes
  // every storefront token, which stops every embed of the store for good.
  "/app/appthrive-enrichment-single": { reason: "Merchant details can't be sent to AppThrive in support mode." },
  "/app/deletetoken": { reason: "Deleting the storefront tokens would stop every embed of this store." },
};

/**
 * Reads the pages send as POST. Their actions save nothing, so a view-only agent may send them; they are logged as
 * views. Add a route here only if no path through its action writes anything. Better, send new reads as GET.
 * @type {Record<string, string>}
 */
const READ_ONLY_POSTS = {
  "/api/analytics": "analytics for another period or component",
};

export function reservedRoute(path, isWrite) {
  const rule = RESERVED_ROUTES[path];
  return rule && (isWrite || rule.reads) ? rule : null;
}

export const readOnlyPost = (method, path) => (method.toUpperCase() === "POST" ? (READ_ONLY_POSTS[path] ?? null) : null);

// ── Submitted data ──────────────────────────────────────────────────────────

const PAYLOAD_LIMIT = 60 * 1024;
/** Secrets, and an affiliate's payout details, which can be a bank account or card number. */
const SECRET_KEY = /password|secret|token|signature|api[_-]?key|authorization|payoutmethods/i;

const truncate = (text) => (text.length > PAYLOAD_LIMIT ? `${text.slice(0, PAYLOAD_LIMIT)}…(cut, ${text.length} characters in total)` : text);

/** Replace the value of every secret-looking key, at any depth. */
export function redactDeep(value) {
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, SECRET_KEY.test(key) ? "[redacted]" : redactDeep(inner)]));
  }
  return value;
}

/** Form values here are often JSON documents (component settings, commissions): stored parsed, so they read well. */
function formValue(key, value) {
  if (SECRET_KEY.test(key)) return "[redacted]";
  if (typeof value !== "string") return `[file ${value.name} · ${value.size} bytes]`;
  if (/^\s*[[{]/.test(value)) {
    try {
      return redactDeep(JSON.parse(value));
    } catch {
      return value;
    }
  }
  return value;
}

function formFields(entries) {
  const fields = {};
  for (const [key, raw] of entries) {
    const value = formValue(key, raw);
    fields[key] = key in fields ? [].concat(fields[key], value) : value;
  }
  return fields;
}

/** The submitted data of a change, safe to store: secrets redacted, files summarised, size capped. */
export async function readPayload(request) {
  if (request.bodyUsed) return "(not captured: the route read the request before support access was checked)";
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  try {
    const copy = request.clone();
    if (type.includes("multipart/form-data")) return truncate(JSON.stringify(formFields((await copy.formData()).entries())));
    const text = await copy.text();
    if (!text) return "";
    if (type.includes("application/x-www-form-urlencoded")) return truncate(JSON.stringify(formFields(new URLSearchParams(text).entries())));
    if (type.includes("json")) return truncate(JSON.stringify(redactDeep(JSON.parse(text))));
    // Anything else can't be searched for secrets, so only its size is kept.
    return `(not captured: ${text.length} characters of ${type || "unknown type"})`;
  } catch {
    return "(not captured: the request body could not be read)";
  }
}

// ── Access log rows ─────────────────────────────────────────────────────────

const clientIp = (request) => request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || null;

/**
 * Write one access log row. Never throws: a logging failure must not break the agent's request.
 * @param {{ agent: Pick<SupportSessionData, "agentId" | "agentEmail" | "agentName">, shop: string,
 *   event: "SESSION_START" | "SESSION_END" | "VIEW" | "ACTION" | "DENIED", request: Request, payload?: string | null,
 *   note?: string | null, responseStatus?: number | null }} input
 * @returns {Promise<number | null>} the row's id
 */
export async function writeSupportLog({ agent, shop, event, request, payload, note, responseStatus }) {
  try {
    const row = await prisma.supportAccessLog.create({
      data: {
        agentId: agent.agentId,
        agentEmail: agent.agentEmail,
        agentName: agent.agentName,
        shop,
        event,
        method: request.method.toUpperCase(),
        path: normalizeLogPath(request.url).slice(0, 4000),
        payload: payload || null,
        note: note ?? null,
        responseStatus: responseStatus ?? null,
        ip: clientIp(request),
        userAgent: request.headers.get("user-agent")?.slice(0, 1000) ?? null,
      },
      select: { id: true },
    });
    const scope = currentSupportScope();
    if (scope) {
      scope.afterRequest = async () => {
        // Redirects and API routes never reach entry.server's hooks: their status comes from noteSupportResponseStatus.
        if (!scope.statusLogged && scope.responseStatus) await finishSupportRequestLog(request, scope.responseStatus);
        scheduleHubLogSync();
      };
    } else {
      scheduleHubLogSync();
    }
    return row.id;
  } catch (err) {
    console.error("[support] could not write an access log row:", err?.message);
    return null;
  }
}

/** The request's own row (one per request): written once, then completed by finishSupportRequestLog. */
function writeRequestRow(input) {
  const promise = writeSupportLog(input);
  const scope = currentSupportScope();
  if (scope) scope.logRowId = promise;
  return promise;
}

/**
 * For answers entry.server never sees (a redirect on a page load, or an API route): remember the status, to be added to
 * the request's row when the request is done. A no-op outside support mode.
 */
export function noteSupportResponseStatus(status) {
  const scope = currentSupportScope();
  if (scope) scope.responseStatus = status;
}

/**
 * Note for requests the browser cancelled before they finished (a refresh of a page the agent already left, say). React
 * Router answers those with status 500, so without the note they look like crashes.
 */
export const CANCELLED_REQUEST_NOTE =
  "Cancelled by the browser before it finished (status 500 is React Router's answer to a cancelled request, not a server error).";

/**
 * Called by entry.server with the response status of a page load or data request: adds it to the request's row. Does
 * nothing for requests without a row (everything outside support mode). Never throws.
 */
export async function finishSupportRequestLog(request, responseStatus) {
  const scope = currentSupportScope();
  const rowId = await scope?.logRowId;
  if (!rowId) return;
  scope.statusLogged = true;
  // A redirect answers a data request with status 202; the log keeps the redirect's own status.
  const finalStatus = scope.responseStatus ?? responseStatus;
  try {
    let note;
    if (request.signal.aborted) {
      const row = await prisma.supportAccessLog.findUnique({ where: { id: rowId }, select: { note: true } });
      note = [row?.note, CANCELLED_REQUEST_NOTE].filter(Boolean).join(" ");
    }
    await prisma.supportAccessLog.update({
      where: { id: rowId },
      data: { responseStatus: finalStatus, revision: { increment: 1 }, ...(note ? { note } : {}) },
    });
  } catch (err) {
    console.error("[support] could not add the response status to an access log row:", err?.message);
  }
}

// ── Resolving a request ─────────────────────────────────────────────────────

/** @returns {import("./shared.js").SupportDenial} */
const denial = (reason, message) => ({ supportDenied: true, reason, message });

/** Log the refusal and stop the request with an error the /app error boundary explains. */
async function refuse(session, request, status, reason, message, payload = null) {
  await writeRequestRow({ agent: session, shop: session.shop, event: "DENIED", request, note: message, payload, responseStatus: status });
  throw data(denial(reason, message), { status });
}

/**
 * End the support session: log it, clear the cookie and send the agent back to the hub (a page load) or answer with an
 * error the page explains (a data request).
 */
async function endSession({ cookie, session, request, config, status, note, message }) {
  const toHub = isDocumentRequest(request);
  await writeRequestRow({ agent: session, shop: session.shop, event: "SESSION_END", request, note, responseStatus: toHub ? 302 : status });
  const headers = { "Set-Cookie": await cookie.destroy() };
  if (toHub) throw redirect(safeHubReturnUrl(session.returnTo, config), { headers });
  throw data(denial("not-allowed", message), { status, headers });
}

/**
 * @typedef {object} SupportAccessDeps
 * @property {(shop: string) => Promise<{ admin: any, session: any }>} loadOfflineAdmin The store's offline Admin API
 *   context. Throws when the store has no offline session, or its token can't be renewed.
 * @property {typeof currentHubAgentStatus} [checkAgent]
 * @property {typeof isInstalled} [isStoreInstalled]
 * @property {import("./hub.server.js").HubConfig | null} [config]
 */

/** @param {SupportAccessDeps} deps */
async function resolve(request, { loadOfflineAdmin, checkAgent = currentHubAgentStatus, isStoreInstalled = isInstalled, config = hubConfig() }) {
  // Shopify comes first: nothing below runs for a request from inside Shopify admin.
  if (!config || isShopifyRequest(request) || !hasSupportCookie(request)) return null;
  const cookie = await readSupportCookie(request, config);
  const session = cookie?.data;
  if (!session) return null;
  const end = (status, note, message) => endSession({ cookie, session, request, config, status, note, message });

  if (isSupportSessionExpired(session)) {
    await end(401, "Ended: support sessions last 12 hours.", "Your support session ended after 12 hours. Open the store again from the Support Hub.");
  }

  let status = null;
  try {
    status = await checkAgent(config, session.agentId);
  } catch (err) {
    // If the check itself fails, the agent is treated as no longer allowed.
    console.error("[support] could not check the agent with the Support Hub:", err?.message);
  }
  const hub = hubAllows(status);
  if (!hub.allowed) {
    await end(
      401,
      "Ended: the Support Hub no longer allows this agent in EmbedUp.",
      "Your Support Hub access to EmbedUp has ended. Open the store again from the hub.",
    );
  }

  const isWrite = isWriteMethod(request.method);
  const payload = isWrite ? await readPayload(request) : null;
  const path = routePath(request.url);

  // Wrong-store guard: pages send the store they were drawn for. A full page load has no header and draws the current
  // store; a change must always say which store it's meant for.
  const pageShop = request.headers.get(SUPPORT_SHOP_HEADER);
  if (pageShop ? pageShop !== session.shop : isWrite) {
    const message = pageShop
      ? `This page was opened for ${pageShop}, but your support session is now on ${session.shop} (switched in another tab). Reload the page before making changes.`
      : "This change didn't come from a support-mode page, so it was refused. Reload the page and try again.";
    await refuse(session, request, 409, "wrong-shop", message, payload);
  }

  const reserved = reservedRoute(path, isWrite);
  if (reserved && !isWrite && reserved.redirectTo) {
    await writeRequestRow({ agent: session, shop: session.shop, event: "DENIED", request, note: reserved.reason, responseStatus: 302 });
    throw redirect(reserved.redirectTo);
  }
  if (reserved) await refuse(session, request, 403, "blocked", reserved.reason, payload);

  const readAsPost = readOnlyPost(request.method, path);
  const canEdit = session.access === "edit" && hub.canEdit;
  if (isWrite && !readAsPost && !canEdit) {
    await refuse(session, request, 403, "read-only", "You have view-only access to this store, so the change wasn't saved.", payload);
  }

  let offline;
  try {
    offline = await loadOfflineAdmin(session.shop);
  } catch (err) {
    if (!(await isStoreInstalled(session.shop).catch(() => true))) {
      await end(410, "Ended: EmbedUp isn't installed on this store any more.", `EmbedUp isn't installed on ${session.shop} any more.`);
    }
    // Still installed: the token couldn't be renewed just now. The session stays, so the agent can try again.
    console.error("[support] could not load the store's offline session:", session.shop, err?.message ?? err?.status);
    await refuse(session, request, 502, "unavailable", `EmbedUp couldn't reach ${session.shop} just now. Try again in a moment.`, payload);
  }

  await writeRequestRow({
    agent: session,
    shop: session.shop,
    event: isWrite && !readAsPost ? "ACTION" : "VIEW",
    request,
    payload,
    note: readAsPost ? `A read sent as POST (${readAsPost}); it changes nothing.` : null,
  });

  return {
    /** @type {SupportModeInfo} */
    info: {
      shop: session.shop,
      shopName: session.shopName,
      agentName: session.agentName,
      canEdit,
      hubHref: safeHubReturnUrl(session.returnTo, config),
      scopes: (offline.session.scope ?? "")
        .split(",")
        .map((scope) => scope.trim())
        .filter(Boolean),
    },
    admin: offline.admin,
    session: offline.session,
  };
}

const byRequest = new WeakMap();

/**
 * Support access for a request: the store's offline Admin context when a support agent is working in it, null when the
 * request should sign in with Shopify. Throws a redirect or a support-mode error when the request is refused. Worked out
 * once per request: every loader of a page load shares the answer through the request scope.
 * @param {Request} request
 * @param {SupportAccessDeps} deps
 */
export function resolveSupportRequest(request, deps) {
  const scope = currentSupportScope();
  const known = scope?.resolution ?? byRequest.get(request);
  if (known) return known;
  const promise = resolve(request, deps);
  if (scope) scope.resolution = promise;
  byRequest.set(request, promise);
  return promise;
}

// ── The sign-in result in support mode ──────────────────────────────────────

const SUPPORT_MODE = Symbol.for("embedup.supportMode");

/** Stands in for a helper that acts as the merchant in Shopify admin: any use of it fails loudly. */
const refusedHelper = (name, allowed = {}) =>
  new Proxy(allowed, {
    get(target, property) {
      if (property in target || property === "then") return target[property];
      throw new Error(`${name}.${String(property)} isn't available in support mode: it acts as the merchant in Shopify admin.`);
    },
  });

/**
 * What `authenticate.admin` returns in support mode: the store's offline `admin` and `session`, a plain `redirect` (the
 * embedded one is made for App Bridge) and a `cors` that changes nothing. `billing` can only look up the current plan;
 * everything else in it, and `scopes`, throws.
 */
export function supportAdminContext({ admin, session, info }) {
  return {
    admin,
    session,
    redirect: (url, init) => {
      const response = redirect(url, init);
      noteSupportResponseStatus(response.status);
      return response;
    },
    cors: (response) => response,
    sessionToken: undefined,
    billing: refusedHelper("billing", { check: (options) => checkBillingReadOnly(admin, options) }),
    scopes: refusedHelper("scopes"),
    [SUPPORT_MODE]: info,
  };
}

/**
 * The support session behind a sign-in result, or null when the request signed in with Shopify. Loaders use it to skip
 * writes the merchant would notice.
 * @returns {SupportModeInfo | null}
 */
export const supportModeOf = (auth) => auth?.[SUPPORT_MODE] ?? null;
