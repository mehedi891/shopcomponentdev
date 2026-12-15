import { hubConfig, refuseUnlessFromHub } from "../lib/support/hub.server";
import { findInstalledStores } from "../lib/support/stores.server";

/** The hub accepts at most 100 stores per answer. */
const SEARCH_LIMIT = 100;

/**
 * GET /support/api/stores?q=…: the Support Hub's store search, so agents can find a store by name or domain. Answers
 * only requests signed with the hub secret, and lists only stores with EmbedUp installed.
 */
export const loader = async ({ request }) => {
  const refusal = refuseUnlessFromHub(request, hubConfig());
  if (refusal) return refusal;
  try {
    const query = (new URL(request.url).searchParams.get("q") ?? "").slice(0, 200);
    return Response.json({ stores: await findInstalledStores(query, SEARCH_LIMIT) });
  } catch (err) {
    console.error("[support-hub] store search failed:", err?.message);
    return Response.json({ error: "EmbedUp couldn't search its stores just now." }, { status: 500 });
  }
};
