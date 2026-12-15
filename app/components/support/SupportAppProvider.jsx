/* eslint react/prop-types: "off" -- the props are described in JSDoc */
import { useEffect } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { POLARIS_URL } from "../../lib/polarisUrl";
import { installSupportBridge } from "../../lib/support/bridge.client";
import { APP_NAV_LINKS, isCurrentNavLink } from "../../lib/support/shared";
import supportModeCss from "../../styles/support-mode.css?url";
import { SupportResourcePicker } from "./SupportResourcePicker";

/** @typedef {import("../../lib/support/shared").SupportModeInfo} SupportModeInfo */

const SIDEBAR_LINKS = [{ to: "/app", label: "Home" }, ...APP_NAV_LINKS];

/**
 * Replaces Shopify's AppProvider when a Support Hub agent works in a store's EmbedUp outside Shopify admin (see
 * app/lib/support/access.server.js). Loads Polaris but not App Bridge (which only works inside the admin), installs the
 * App Bridge stand-in (app/lib/support/bridge.client.js) and shows the support banner and the app's menu. Support mode
 * is an internal tool.
 * @param {{ support: SupportModeInfo, apiKey: string, children: import("react").ReactNode }} props
 */
export function SupportAppProvider({ support, apiKey, children }) {
  const navigate = useNavigate();

  // Installed while rendering, not in an effect: the pages' own effects run before this component's, and they already
  // use `shopify`. Installing is idempotent and leaves the server-drawn markup untouched.
  if (typeof document !== "undefined") installSupportBridge({ shop: support.shop, apiKey, scopes: support.scopes });

  // Polaris links and buttons with an href ask the host to navigate (App Bridge does this inside the admin), so their
  // clicks stay in-app navigations.
  useEffect(() => {
    const onNavigate = (event) => {
      const href = event.target?.getAttribute("href");
      if (href) navigate(href);
    };
    document.addEventListener("shopify:navigate", onNavigate);
    return () => document.removeEventListener("shopify:navigate", onNavigate);
  }, [navigate]);

  // The sidebar sits under the banner, whose height changes when its text wraps on narrower screens.
  useEffect(() => {
    const banner = document.querySelector(".eu-support-banner");
    if (!banner || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => document.documentElement.style.setProperty("--eu-support-top", `${banner.offsetHeight}px`));
    observer.observe(banner);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <link rel="stylesheet" href={supportModeCss} />
      <script src={POLARIS_URL} />
      <SupportBanner support={support} />
      <div className="eu-support-frame">
        <SupportSidebar />
        <div className="eu-support-content">{children}</div>
      </div>
      <SupportResourcePicker />
    </>
  );
}

/** The app's menu as a left sidebar (App Bridge, which draws it inside Shopify admin, isn't loaded in support mode). */
function SupportSidebar() {
  const { pathname } = useLocation();
  return (
    <nav className="eu-support-sidebar" aria-label="EmbedUp">
      <div className="eu-support-sidebar-app">EmbedUp</div>
      <ul>
        {SIDEBAR_LINKS.map((link) => (
          <li key={link.to}>
            {/* No prefetch: every request in support mode is logged, so only real visits should be. */}
            <Link to={link.to} className="eu-support-nav-item" aria-current={isCurrentNavLink(link.to, pathname) ? "page" : undefined}>
              {link.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The strip above the app: whose store this is, who is working in it, with what access, and how to leave. */
function SupportBanner({ support }) {
  return (
    <div className="eu-support-banner" role="region" aria-label="Support mode">
      <div className="eu-support-banner-group">
        <span className="eu-support-tag is-mode">Support mode</span>
        <strong>{support.shopName}</strong>
        {support.shopName !== support.shop ? <span className="eu-support-muted">{support.shop}</span> : null}
        <span className="eu-support-muted">{`· ${support.agentName}`}</span>
        <span className={support.canEdit ? "eu-support-tag is-edit" : "eu-support-tag"}>{support.canEdit ? "Can edit" : "View only"}</span>
      </div>
      <div className="eu-support-banner-group">
        {/* A full page load: the hub isn't one of the app's pages. */}
        <a className="eu-support-button" href={support.hubHref}>
          Support Hub
        </a>
        <form method="post" action="/support/exit">
          <button type="submit" className="eu-support-button is-exit">
            Exit store
          </button>
        </form>
      </div>
    </div>
  );
}

/** @type {Record<import("../../lib/support/shared").SupportDenialReason, string>} */
const DENIAL_HEADING = {
  "read-only": "View-only access",
  blocked: "Only the merchant can do this",
  "wrong-shop": "Store changed in another tab",
  unavailable: "The store couldn't be reached",
  "not-allowed": "Support access ended",
};

/** What the /app error boundary shows when support access refused a request. */
export function SupportDeniedNotice({ denial, support, apiKey }) {
  const navigate = useNavigate();
  const location = useLocation();
  const heading = DENIAL_HEADING[denial.reason] ?? "This isn't available in support mode";

  // When the session has ended there is no store to frame the notice in.
  if (!support || denial.reason === "not-allowed") {
    return (
      <>
        <script src={POLARIS_URL} />
        <SupportNotice heading={heading} message={denial.message} />
      </>
    );
  }
  return (
    <SupportAppProvider support={support} apiKey={apiKey}>
      <SupportNotice heading={heading} message={denial.message}>
        {denial.reason === "wrong-shop" ? (
          <s-button variant="primary" onClick={() => window.location.reload()}>
            Reload page
          </s-button>
        ) : (
          // Loading the page again clears this notice (the refused change is lost, as it wasn't saved).
          <s-button variant="primary" onClick={() => navigate(location.pathname + location.search, { replace: true })}>
            {denial.reason === "unavailable" ? "Try again" : "Back to the page"}
          </s-button>
        )}
        <s-button href={support.hubHref} target="_top">
          Support Hub
        </s-button>
      </SupportNotice>
    </SupportAppProvider>
  );
}

/** A message in the middle of the page, with its buttons as children. Also used by /support/enter. */
export function SupportNotice({ heading, message, children }) {
  return (
    <s-page inlineSize="small">
      <s-section>
        <s-stack gap="base" alignItems="center">
          <s-heading>{heading}</s-heading>
          <div style={{ maxWidth: "32rem", textAlign: "center" }}>
            <s-text>{message}</s-text>
          </div>
          {children ? (
            <s-stack direction="inline" gap="base">
              {children}
            </s-stack>
          ) : null}
        </s-stack>
      </s-section>
    </s-page>
  );
}
