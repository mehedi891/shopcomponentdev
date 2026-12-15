import { hubConfig, refuseUnlessFromHub } from "../lib/support/hub.server";

/** GET /support/api/ping: the Support Hub's "Test connection". Answers only requests signed with the hub secret. */
export const loader = async ({ request }) => {
  const config = hubConfig();
  return refuseUnlessFromHub(request, config) ?? Response.json({ ok: true, app: config.appKey });
};
