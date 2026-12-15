/**
 * A stand-in for Shopify App Bridge in support mode, when a Support Hub agent works in a store's EmbedUp outside
 * Shopify admin (app/lib/support/access.server.js). App Bridge only works inside the admin, but the /app pages use it
 * for toasts, the save bar, leave confirmation, the resource picker, scopes and the menu. This module gives the same API
 * and elements, so those pages run unchanged:
 *
 * - `shopify` (toast, loading, modal, saveBar, resourcePicker, scopes, config). It's a global `let` binding, not
 *   `window.shopify`: page code calling the bare `shopify.…` finds it, while Polaris (which treats `window.shopify` as
 *   "inside Shopify admin" and then hands page headings and actions to the admin's title bar) keeps drawing them on the
 *   page. `useAppBridge()` (app/lib/appBridge.js) returns it too.
 * - `<ui-modal>`, `<ui-title-bar>`, `<ui-save-bar>`: custom elements drawing an overlay modal and a top save bar.
 *   The menu (<s-app-nav>) is drawn as a sidebar by SupportAppProvider instead.
 * - Same-origin `fetch` requests carry the store the page was drawn for, so the server can refuse a change made from a
 *   page of a store the agent has since left in another tab.
 * - Links into the merchant's Shopify admin (`shopify://admin/…`, `https://admin.shopify.com/…`) can't open for an
 *   agent: a click shows a message.
 *
 * Installed once per page by SupportAppProvider during its first render, so it exists before any page effect runs.
 * Installing doesn't change the server-drawn page before React hydrates it; elements are added on first use.
 */
import { SUPPORT_BRIDGE_GLOBAL, SUPPORT_SHOP_HEADER } from "./shared.js";

const FONT = `Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif`;

// ── Resource picker: drawn by SupportResourcePicker, which registers itself here ──

let pickerHandler = null;

export function setSupportPickerHandler(handler) {
  pickerHandler = handler;
}

// ── Toasts and the loading bar (styled by app/styles/support-mode.css) ──────

const TOAST_DURATION_MS = 5000;
const toastTimers = new Map();
let toastCount = 0;

function toastRegion() {
  let region = document.getElementById("eu-support-toasts");
  if (!region) {
    region = document.createElement("div");
    region.id = "eu-support-toasts";
    region.className = "eu-support-toasts";
    region.setAttribute("role", "status");
    region.setAttribute("aria-live", "polite");
    document.body.appendChild(region);
  }
  return region;
}

function hideToast(id) {
  const entry = toastTimers.get(id);
  if (entry) {
    window.clearTimeout(entry.timer);
    toastTimers.delete(id);
  }
  document.getElementById(id)?.remove();
  entry?.onDismiss?.();
}

function showToast(message, options = {}) {
  const id = `eu-support-toast-${++toastCount}`;
  const toast = document.createElement("div");
  toast.id = id;
  toast.className = options.isError ? "eu-support-toast is-error" : "eu-support-toast";

  const text = document.createElement("span");
  text.textContent = message;
  toast.appendChild(text);

  if (options.action) {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "eu-support-toast-action";
    action.textContent = options.action;
    action.addEventListener("click", () => {
      options.onAction?.();
      hideToast(id);
    });
    toast.appendChild(action);
  }

  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => hideToast(id));
  toast.appendChild(close);

  toastRegion().appendChild(toast);
  toastTimers.set(id, { timer: window.setTimeout(() => hideToast(id), options.duration ?? TOAST_DURATION_MS), onDismiss: options.onDismiss });
  return id;
}

function setLoading(isLoading) {
  let bar = document.getElementById("eu-support-loading");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "eu-support-loading";
    bar.className = "eu-support-loading";
    document.body.appendChild(bar);
  }
  bar.toggleAttribute("data-active", isLoading !== false);
}

// ── The `shopify` API ───────────────────────────────────────────────────────

const byId = (id) => document.getElementById(id);

const MERCHANT_ADMIN_MESSAGE = "This opens the merchant's Shopify admin, which isn't available in support mode.";
const SCOPES_MESSAGE = "Only the merchant can grant EmbedUp new permissions.";

export function createSupportShopify(config) {
  return {
    config: { shop: config.shop, apiKey: config.apiKey, locale: config.locale || "en", host: "" },
    environment: { embedded: false, mobile: false, pos: false },
    origin: typeof window === "undefined" ? "" : window.location.origin,
    toast: { show: showToast, hide: hideToast },
    loading: setLoading,
    modal: {
      show: async (id) => {
        const element = byId(id);
        if (element?.show) await element.show();
        else element?.showOverlay?.();
      },
      hide: async (id) => {
        const element = byId(id);
        if (element?.hide) await element.hide();
        else element?.hideOverlay?.();
      },
      toggle: async (id) => {
        const element = byId(id);
        if (element?.toggle) await element.toggle();
        else element?.toggleOverlay?.();
      },
    },
    saveBar: {
      show: async (id) => void (await byId(id)?.show?.()),
      hide: async (id) => void (await byId(id)?.hide?.()),
      toggle: async (id) => void (await byId(id)?.toggle?.()),
      /**
       * Like App Bridge: with unsaved changes, the save bar is highlighted and the promise resolves only once nothing is
       * unsaved any more (the agent saved or discarded). Without unsaved changes it resolves at once.
       */
      leaveConfirmation: () => {
        const showingBars = () => Array.from(document.querySelectorAll("ui-save-bar")).filter((bar) => bar.showing);
        const bars = showingBars();
        if (!bars.length) return Promise.resolve();
        bars.forEach((bar) => bar.leaveConfirmation?.());
        return new Promise((resolve) => {
          const check = () => {
            if (showingBars().length) return;
            bars.forEach((bar) => bar.removeEventListener("hide", check));
            resolve();
          };
          bars.forEach((bar) => bar.addEventListener("hide", check));
        });
      },
    },
    resourcePicker: (options) => {
      if (!pickerHandler) return Promise.reject(new Error("The resource picker isn't ready yet"));
      return pickerHandler(options);
    },
    scopes: {
      query: async () => ({ granted: [...config.scopes], required: [], optional: [] }),
      request: async () => {
        showToast(SCOPES_MESSAGE, { isError: true });
        return { result: "declined-all", detail: { granted: [...config.scopes], required: [], optional: [] } };
      },
      revoke: async () => {
        showToast(SCOPES_MESSAGE, { isError: true });
        return { detail: { granted: [...config.scopes], required: [], optional: [] } };
      },
    },
    idToken: () => Promise.reject(new Error("Shopify session tokens aren't available in support mode")),
  };
}

// ── Same-origin requests carry the page's store ─────────────────────────────

export function withSupportShopHeader(fetchImpl, shop, origin) {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let sameOrigin = false;
    try {
      sameOrigin = new URL(url, origin).origin === origin;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) return fetchImpl(input, init);
    if (typeof Request !== "undefined" && input instanceof Request) {
      const request = new Request(input, init);
      request.headers.set(SUPPORT_SHOP_HEADER, shop);
      return fetchImpl(request);
    }
    const headers = new Headers(init?.headers);
    headers.set(SUPPORT_SHOP_HEADER, shop);
    return fetchImpl(input, { ...init, headers });
  };
}

// ── Links into the merchant's Shopify admin ─────────────────────────────────

const SHOPIFY_ADMIN_LINK = /^(shopify:|https:\/\/admin\.shopify\.com(\/|$))/i;

/** The Shopify admin link a click landed on, looking through shadow roots (Polaris links draw their <a> inside one). */
export function shopifyAdminLinkOf(path) {
  for (const target of path) {
    const href = target?.getAttribute?.("href");
    if (href) return SHOPIFY_ADMIN_LINK.test(href) ? href : null;
  }
  return null;
}

function blockMerchantAdminLinks() {
  document.addEventListener(
    "click",
    (event) => {
      if (!shopifyAdminLinkOf(event.composedPath())) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      showToast(MERCHANT_ADMIN_MESSAGE);
    },
    { capture: true },
  );
}

// ── App Bridge elements ─────────────────────────────────────────────────────

const BUTTON_CSS = `
  .btn { font: 550 13px/20px ${FONT}; border-radius: 8px; padding: 6px 12px; cursor: pointer; border: 1px solid #c9c9c9; background: #fff; color: #303030; }
  .btn:hover:not(:disabled) { background: #f7f7f7; }
  .btn.primary { background: #303030; border-color: #303030; color: #fff; }
  .btn.primary:hover:not(:disabled) { background: #1a1a1a; }
  .btn:disabled { opacity: 0.5; cursor: default; }
`;

/**
 * Proxy buttons for an App Bridge element's `<button>` children: the originals stay where React drew them (so their
 * handlers keep working) and a click on the proxy clicks the original, which is how App Bridge relays them too.
 */
function proxyButtons(originals, fallbackLabel, className = "btn") {
  const isPrimary = (button) => button.getAttribute("variant") === "primary";
  return [...originals.filter((button) => !isPrimary(button)), ...originals.filter(isPrimary)].map((original) => {
    const proxy = document.createElement("button");
    proxy.type = "button";
    proxy.className = isPrimary(original) ? `${className} primary` : className;
    const loading = original.hasAttribute("loading");
    proxy.textContent = loading ? "…" : original.textContent?.trim() || fallbackLabel(original);
    proxy.disabled = original.disabled || original.hasAttribute("disabled") || loading;
    proxy.addEventListener("click", () => original.click());
    return proxy;
  });
}

/** Draw again on any change to the element's children (labels, disabled state), at most once per microtask. */
function observeChildren(element, render) {
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      render();
    });
  });
  observer.observe(element, { childList: true, subtree: true, attributes: true, characterData: true });
  return observer;
}

// Above the save bar (z-index 950), as in Shopify admin: a full-size modal has its close button where the bar's Save is.
const MODAL_CSS = `
  :host { display: contents; }
  .backdrop { position: fixed; inset: 0; z-index: 960; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(0, 0, 0, 0.5); }
  .backdrop[hidden] { display: none; }
  .dialog { display: flex; flex-direction: column; width: min(620px, 100%); max-height: calc(100vh - 32px); overflow: hidden; border-radius: 12px; background: #fff; box-shadow: 0 20px 40px rgba(0, 0, 0, 0.25); }
  :host([variant="small"]) .dialog { width: min(380px, 100%); }
  :host([variant="large"]) .dialog { width: min(980px, 100%); }
  :host([variant="max"]) .backdrop { padding: 0; }
  :host([variant="max"]) .dialog { width: 100%; height: 100%; max-height: none; border-radius: 0; }
  header { display: flex; align-items: center; gap: 8px; padding: 10px 12px 10px 16px; border-bottom: 1px solid #e3e3e3; background: #f7f7f7; }
  .title { flex: 1; margin: 0; font: 650 14px/20px ${FONT}; color: #303030; }
  .actions { display: flex; gap: 8px; }
  .close { border: 0; background: transparent; cursor: pointer; padding: 2px 8px; border-radius: 8px; font: 400 20px/24px ${FONT}; color: #4a4a4a; }
  .close:hover { background: #e3e3e3; }
  .body { flex: 1; overflow: auto; display: flex; flex-direction: column; }
  ::slotted(ui-title-bar) { display: none; }
  ::slotted([data-eu-modal-content]) { flex: 1; }
  ${BUTTON_CSS}
`;

const SAVE_BAR_CSS = `
  :host { display: contents; }
  .bar { position: fixed; top: 0; left: 0; right: 0; z-index: 950; display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 56px; padding: 0 16px; background: #1a1a1a; color: #fff; font: 650 14px/20px ${FONT}; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2); }
  .bar[hidden] { display: none; }
  .actions { display: flex; gap: 8px; }
  ${BUTTON_CSS}
  .btn { background: transparent; border-color: rgba(255, 255, 255, 0.45); color: #fff; }
  .btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.12); }
  .btn.primary { background: #fff; border-color: #fff; color: #1a1a1a; }
  .btn.primary:hover:not(:disabled) { background: #e3e3e3; }
`;

let supportElements = null;

/**
 * The stand-in's custom elements, built on first use: `HTMLElement` only exists in the browser, so declaring the
 * classes when the module loads would break server rendering and tests that import this module.
 */
function supportElementDefinitions() {
  if (supportElements) return supportElements;

  /** `<ui-modal>`: an overlay dialog. Its children are shown in the dialog; `<ui-title-bar>` becomes the header. */
  class SupportModalElement extends HTMLElement {
    backdrop;
    titleElement;
    actionsElement;
    contentElement = null;
    observer = null;
    isOpen = false;
    previousOverflow = "";
    onKeyDown = (event) => {
      if (event.key === "Escape") void this.hide();
    };

    constructor() {
      super();
      // Only a shadow root is added here: the element's own children belong to React.
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = `<style>${MODAL_CSS}</style><div class="backdrop" hidden><div class="dialog" role="dialog" aria-modal="true"><header><h2 class="title"></h2><div class="actions"></div><button type="button" class="close" aria-label="Close">×</button></header><div class="body"><slot></slot></div></div></div>`;
      this.backdrop = root.querySelector(".backdrop");
      this.titleElement = root.querySelector(".title");
      this.actionsElement = root.querySelector(".actions");
      root.querySelector(".close").addEventListener("click", () => void this.hide());
      this.backdrop.addEventListener("click", (event) => {
        if (event.target === this.backdrop && this.getAttribute("variant") !== "max") void this.hide();
      });
    }

    connectedCallback() {
      this.observer = observeChildren(this, () => this.renderHeader());
    }

    disconnectedCallback() {
      this.observer?.disconnect();
      this.observer = null;
      if (this.isOpen) this.close(false);
    }

    /** Where <Modal> puts its React content (App Bridge's modal gives its frame's body here). Created on first use. */
    get content() {
      if (!this.contentElement) {
        this.contentElement = document.createElement("div");
        this.contentElement.setAttribute("data-eu-modal-content", "");
        this.appendChild(this.contentElement);
      }
      return this.contentElement;
    }

    get open() {
      return this.isOpen;
    }

    show() {
      if (this.isOpen) return Promise.resolve();
      this.isOpen = true;
      this.renderHeader();
      this.backdrop.hidden = false;
      this.previousOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      document.addEventListener("keydown", this.onKeyDown);
      this.dispatchEvent(new Event("show"));
      return Promise.resolve();
    }

    hide() {
      if (this.isOpen) this.close(true);
      return Promise.resolve();
    }

    toggle() {
      return this.isOpen ? this.hide() : this.show();
    }

    close(notify) {
      this.isOpen = false;
      this.backdrop.hidden = true;
      document.body.style.overflow = this.previousOverflow;
      document.removeEventListener("keydown", this.onKeyDown);
      if (notify) this.dispatchEvent(new Event("hide"));
    }

    renderHeader() {
      const titleBar = Array.from(this.children).find((child) => child.localName === "ui-title-bar");
      this.titleElement.textContent = titleBar?.getAttribute("title") ?? this.getAttribute("title") ?? "";
      const buttons = titleBar ? Array.from(titleBar.children).filter((child) => child instanceof HTMLButtonElement) : [];
      this.actionsElement.replaceChildren(...proxyButtons(buttons, (button) => (button.getAttribute("variant") === "primary" ? "Done" : "Cancel")));
    }
  }

  /** `<ui-save-bar>`: a bar across the top of the page with the element's Discard and Save buttons. */
  class SupportSaveBarElement extends HTMLElement {
    bar;
    actionsElement;
    observer = null;
    isShowing = false;

    constructor() {
      super();
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = `<style>${SAVE_BAR_CSS}</style><div class="bar" role="region" aria-label="Unsaved changes" hidden><span>Unsaved changes</span><div class="actions"></div></div>`;
      this.bar = root.querySelector(".bar");
      this.actionsElement = root.querySelector(".actions");
    }

    connectedCallback() {
      this.observer = observeChildren(this, () => this.renderButtons());
    }

    disconnectedCallback() {
      this.observer?.disconnect();
      this.observer = null;
    }

    get showing() {
      return this.isShowing;
    }

    show() {
      if (!this.isShowing) {
        this.isShowing = true;
        this.renderButtons();
        this.bar.hidden = false;
        this.dispatchEvent(new Event("show"));
      }
      return Promise.resolve();
    }

    hide() {
      if (this.isShowing) {
        this.isShowing = false;
        this.bar.hidden = true;
        this.dispatchEvent(new Event("hide"));
      }
      return Promise.resolve();
    }

    toggle() {
      return this.isShowing ? this.hide() : this.show();
    }

    /** Like App Bridge: a short shake when leaving is blocked by unsaved changes (none with reduced motion). */
    leaveConfirmation() {
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      this.bar.animate?.(
        [{ transform: "translateX(0)" }, { transform: "translateX(-6px)" }, { transform: "translateX(6px)" }, { transform: "translateX(0)" }],
        { duration: 250 },
      );
    }

    renderButtons() {
      const buttons = Array.from(this.children).filter((child) => child instanceof HTMLButtonElement);
      const proxies = proxyButtons(buttons, (button) => (button.getAttribute("variant") === "primary" ? "Save" : "Discard"));
      // Like App Bridge: with `discardConfirmation`, Discard asks first.
      if (this.hasAttribute("discardconfirmation")) {
        proxies.forEach((proxy) => {
          if (proxy.classList.contains("primary")) return;
          proxy.addEventListener(
            "click",
            (event) => {
              if (!window.confirm("Discard all unsaved changes?")) event.stopImmediatePropagation();
            },
            { capture: true },
          );
        });
      }
      this.actionsElement.replaceChildren(...proxies);
    }
  }

  /** `<ui-title-bar>`: only read by `<ui-modal>`; never drawn on its own. */
  class SupportTitleBarElement extends HTMLElement {}

  supportElements = [
    ["ui-modal", SupportModalElement],
    ["ui-save-bar", SupportSaveBarElement],
    ["ui-title-bar", SupportTitleBarElement],
  ];
  return supportElements;
}

function defineSupportElements() {
  for (const [name, element] of supportElementDefinitions()) if (!customElements.get(name)) customElements.define(name, element);
}

// ── Installing ──────────────────────────────────────────────────────────────

/** Declare the global `shopify` binding (see the module comment for why it isn't `window.shopify`). */
function bindGlobalShopify(api) {
  window[SUPPORT_BRIDGE_GLOBAL] = api;
  const boundFlag = `${SUPPORT_BRIDGE_GLOBAL}Bound`;
  // Run and removed straight away, so the page React hydrates is unchanged.
  const script = document.createElement("script");
  script.textContent = `let shopify = window.${SUPPORT_BRIDGE_GLOBAL}; window.${boundFlag} = true;`;
  document.head.appendChild(script);
  script.remove();
  // Inline scripts blocked by a Content Security Policy: fall back to the property. Pages then work, but Polaris leaves
  // page headings to the (absent) admin title bar.
  if (!window[boundFlag]) window.shopify = api;
}

/** Install the stand-in once per page. Safe to call again (later calls do nothing). */
export function installSupportBridge(config) {
  if (window[SUPPORT_BRIDGE_GLOBAL]) return;
  bindGlobalShopify(createSupportShopify(config));
  window.fetch = withSupportShopHeader(window.fetch.bind(window), config.shop, window.location.origin);
  defineSupportElements();
  blockMerchantAdminLinks();
}
