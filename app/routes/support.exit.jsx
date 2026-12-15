import { redirect } from "react-router";
import { writeSupportLog } from "../lib/support/access.server";
import { hubConfig, safeHubReturnUrl } from "../lib/support/hub.server";
import { isSupportSessionExpired, readSupportCookie } from "../lib/support/session.server";

/**
 * /support/exit: the agent leaves the store (Exit in the support banner). The support session ends, and the agent goes
 * back to the hub page they came from, only if it is on the hub's origin (otherwise to the hub's home page).
 */
export const action = async ({ request }) => {
  const config = hubConfig();
  if (!config) return redirect("/");
  try {
    const cookie = await readSupportCookie(request, config);
    const session = cookie.data;
    if (!session) return redirect(config.url);
    await writeSupportLog({
      agent: session,
      shop: session.shop,
      event: "SESSION_END",
      request,
      note: isSupportSessionExpired(session) ? "Ended: support sessions last 12 hours." : "The agent left the store.",
      responseStatus: 302,
    });
    return redirect(safeHubReturnUrl(session.returnTo, config), { headers: { "Set-Cookie": await cookie.destroy() } });
  } catch (err) {
    // Leaving must always work: the agent still goes back to the hub.
    console.error("[support-hub] could not end a support session cleanly:", err?.message);
    return redirect(config.url);
  }
};

// Leaving is a change, so it only happens through the banner's form; visiting the address goes back to the hub.
export const loader = async () => redirect(hubConfig()?.url ?? "/");
