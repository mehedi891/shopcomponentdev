/** Judge.me Email's webhooks: the merchant deleted, disabled or enabled EmbedUp in Judge.me Email. */
import { isJudgemeWebhook, judgemeConfig, WEBHOOK_TOPICS } from "./api.server.js";
import { applyConnectionChange } from "./connection.server.js";

/** @param {Request} request @returns {Promise<Response>} */
export async function handleJudgemeWebhook(request, config = judgemeConfig()) {
  if (!config) return new Response("Not found", { status: 404 });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });

  // The signature covers the exact text, so it is checked before the body is parsed.
  const rawBody = await request.text();
  if (!isJudgemeWebhook(rawBody, request.headers.get("x-judgeme-hmac-sha256"), config)) {
    console.warn("[judgeme-email] refused a webhook with a bad signature");
    return new Response("Invalid signature", { status: 401 });
  }

  let webhook;
  try {
    webhook = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  const changedAt = new Date(webhook?.created_at ?? "");
  const shop = webhook?.shop?.domain?.toLowerCase();
  // A test webhook must change nothing. Others we can't use are accepted too: sending them again wouldn't help.
  if (!webhook?.test && WEBHOOK_TOPICS.includes(webhook?.topic) && shop && !Number.isNaN(changedAt.getTime())) {
    await applyConnectionChange(webhook.topic, shop, changedAt);
  }
  return new Response("OK");
}
