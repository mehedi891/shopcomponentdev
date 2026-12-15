/**
 * Support mode, shared by the server and the browser: an eFoli support agent works in a store's EmbedUp from the Support
 * Hub, outside Shopify admin (see access.server.js). Runs in both places, so no server-only imports here.
 */

/** Header the support-mode `fetch` adds to same-origin requests: the store the page was drawn for. */
export const SUPPORT_SHOP_HEADER = "x-eu-support-shop";

/**
 * What support access answers when it refuses a request, so the /app error boundary can explain it.
 * @typedef {"read-only" | "blocked" | "wrong-shop" | "unavailable" | "not-allowed"} SupportDenialReason
 * @typedef {{ supportDenied: true, reason: SupportDenialReason, message: string }} SupportDenial
 */

/** @returns {value is SupportDenial} */
export const isSupportDenial = (value) => Boolean(value && typeof value === "object" && value.supportDenied === true);

/**
 * What the /app layout tells the page about a support session.
 * @typedef {object} SupportModeInfo
 * @property {string} shop
 * @property {string} shopName
 * @property {string} agentName
 * @property {boolean} canEdit
 * @property {string} hubHref The Support Hub page the agent came from.
 * @property {string[]} scopes Scopes the app holds on the store.
 */

/**
 * The app's menu, in order. Shopify admin draws it from <s-app-nav>; support mode draws it as a sidebar. Home is not
 * listed: Shopify admin shows it as the app's name.
 */
export const APP_NAV_LINKS = [
  { to: "/app/component", label: "Components" },
  { to: "/app/createcomponent", label: "Create Component" },
  { to: "/app/settings", label: "Settings" },
  { to: "/app/affiliate", label: "Affiliate" },
  { to: "/app/analytics", label: "Analytics" },
  { to: "/app/plans", label: "Subscription Plan" },
  { to: "/app/getsupport", label: "Get support" },
];

/** True when the menu entry is the page shown: home only on its own page, other entries on their sub-pages too. */
export function isCurrentNavLink(to, pathname) {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (to === "/app") return path === "/app";
  return path === to || path.startsWith(`${to}/`);
}

/** The global the App Bridge stand-in is kept under (bridge.client.js). */
export const SUPPORT_BRIDGE_GLOBAL = "__euSupportBridge";

/** The App Bridge stand-in, in the browser in support mode; null otherwise. */
export function supportBridge() {
  if (typeof window === "undefined") return null;
  return window[SUPPORT_BRIDGE_GLOBAL] ?? null;
}

/** True in the browser when this page runs in support mode. */
export const isSupportModePage = () => supportBridge() !== null;
