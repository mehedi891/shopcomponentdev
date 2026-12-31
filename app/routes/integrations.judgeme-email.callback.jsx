import { redirect } from "react-router";
import { judgemeConfig } from "../lib/judgeme/api.server";
import { finishConnect, settingsPageUrl } from "../lib/judgeme/connection.server";

/**
 * Judge.me Email sends the merchant here from its approval page. The page is opened outside Shopify admin, so there is no
 * Shopify sign-in to check: the one-time `state` tells which store started connecting.
 */
export const loader = async ({ request }) => {
  const config = judgemeConfig();
  if (!config) return new Response("Not found", { status: 404 });

  const query = new URL(request.url).searchParams;
  const outcome = await finishConnect(config, { state: query.get("state"), code: query.get("code"), error: query.get("error") });
  if (!outcome) {
    return new Response("This link has expired or was already used. Open EmbedUp in your Shopify admin, go to Settings, and connect Judge.me Email again.", {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return redirect(settingsPageUrl(outcome.shop, outcome.result));
};
