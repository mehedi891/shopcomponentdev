/**
 * App Bridge for the app's pages. Import `useAppBridge` from here, not from @shopify/app-bridge-react (lint enforces it).
 *
 * Inside Shopify admin this is App Bridge's own `shopify` global, exactly as `useAppBridge` from
 * @shopify/app-bridge-react returns it. In support mode (a Support Hub agent working in the store outside Shopify admin,
 * app/lib/support/access.server.js) App Bridge isn't loaded, and this returns its stand-in instead
 * (app/lib/support/bridge.client.js). The library's hook can't: it reads `window.shopify`, which support mode must leave
 * unset, because Polaris hides page headings and actions whenever `window.shopify` exists.
 */
import { useAppBridge as appBridgeGlobal } from "@shopify/app-bridge-react";
import { supportBridge } from "./support/shared.js";

export { Modal, SaveBar } from "@shopify/app-bridge-react";

export function useAppBridge() {
  return supportBridge() ?? appBridgeGlobal();
}
