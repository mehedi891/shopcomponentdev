/**
 * The stores a Support Hub agent can open: shops with EmbedUp installed, meaning they have an offline session
 * (uninstalling deletes it). Used by the hub's store search (/support/api/stores) and by /support/enter.
 */
import prisma from "../../db.server.js";

/** A short plan description for the hub, e.g. "Pro · yearly", "Pro trial" or "No plan". */
export function describePlan(plan) {
  if (!plan?.planName) return "No plan";
  if (plan.isTestPlan) return `${plan.planName} trial`;
  return plan.planType ? `${plan.planName} · ${plan.planType}` : plan.planName;
}

/** Installed stores whose domain or name contains `query` (all of them for an empty query), newest first. */
export async function findInstalledStores(query, limit) {
  const search = query.trim();
  const sessions = await prisma.session.findMany({ where: { isOnline: false }, distinct: ["shop"], select: { shop: true } });
  const stores = await prisma.shop.findMany({
    where: {
      shopifyDomain: { in: sessions.map((session) => session.shop) },
      ...(search ? { OR: [{ shopifyDomain: { contains: search, mode: "insensitive" } }, { name: { contains: search, mode: "insensitive" } }] } : {}),
    },
    select: { shopifyDomain: true, name: true, createdAt: true, plan: { select: { planName: true, planType: true, isTestPlan: true } } },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
  return stores.map((store) => ({
    shop: store.shopifyDomain,
    name: store.name || null,
    plan: describePlan(store.plan),
    installedAt: store.createdAt.toISOString(),
  }));
}

/** True when EmbedUp has an offline session for the store. */
export async function isInstalled(shop) {
  return Boolean(await prisma.session.findFirst({ where: { shop, isOnline: false }, select: { id: true } }));
}

/**
 * Before a support session starts, one small Admin API call with the store's token. A store can have a session that
 * Shopify no longer accepts, for example one saved by another config of the app; refusing here with the reason is better
 * than every page failing afterwards. Returns the shop's name, or the problem.
 * @param {(shop: string) => Promise<{ admin: any }>} loadOfflineAdmin
 * @returns {Promise<{ ok: true, shopName: string } | { ok: false, problem: string }>}
 */
export async function checkStoreToken(shop, loadOfflineAdmin) {
  try {
    const { admin } = await loadOfflineAdmin(shop);
    const response = await admin.graphql(`#graphql
      query SupportShopName { shop { name } }`);
    const { data } = await response.json();
    return { ok: true, shopName: data?.shop?.name || shop };
  } catch (err) {
    console.warn("[support-hub] the store's token check failed:", shop, err?.message ?? err?.status);
    // 400 and 401: the access token, or the refresh token that renews it, is no longer accepted.
    if ([400, 401].includes(err?.response?.code) || err?.constructor?.name === "InvalidRefreshTokenResponse") {
      return { ok: false, problem: `Shopify no longer accepts EmbedUp's access token for ${shop}. The merchant needs to open the app once to renew it.` };
    }
    return { ok: false, problem: `EmbedUp couldn't reach ${shop} just now. Try again in a moment.` };
  }
}
