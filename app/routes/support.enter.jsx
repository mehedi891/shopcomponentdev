import { data, redirect, useLoaderData } from "react-router";
import { unauthenticated } from "../shopify.server";
import { SupportNotice } from "../components/support/SupportAppProvider";
import { POLARIS_URL } from "../lib/polarisUrl";
import { writeSupportLog } from "../lib/support/access.server";
import { claimHubPass, hubConfig, HubPassError, prismaAgentStatusStore, safeHubReturnUrl, statusFromPass, verifyHubPass } from "../lib/support/hub.server";
import { isSupportSessionExpired, readSupportCookie } from "../lib/support/session.server";
import { checkStoreToken, isInstalled } from "../lib/support/stores.server";

/**
 * /support/enter?pass=…: an agent opens a store from the eFoli Support Hub (app/lib/support/hub.server.js). The pass is
 * checked (signature, issuer, this app, not expired, never used before), the store must have EmbedUp installed and a
 * working token, and then the agent's support session starts and the browser goes to the store's /app pages.
 */

// The pass is in this page's address: never pass it on to another site, and never cache the page.
const PRIVATE_HEADERS = { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };
export const headers = () => PRIVATE_HEADERS;

/** The request without the pass in its address, for the access log. */
function withoutPass(request) {
  const url = new URL(request.url);
  url.searchParams.delete("pass");
  return new Request(url, { method: request.method, headers: request.headers });
}

const problemPage = (status, title, message, hubUrl) => data({ title, message, hubUrl }, { status, headers: PRIVATE_HEADERS });

export const loader = async ({ request }) => {
  const config = hubConfig();
  if (!config) return problemPage(404, "Support Hub access isn't set up", "This EmbedUp server isn't connected to the eFoli Support Hub.", null);
  try {
    return await openStoreFromHub(request, config);
  } catch (err) {
    // Whatever goes wrong, the agent sees a page leading back to the hub, never an error screen.
    console.error("[support-hub] could not open a store from the hub:", err?.message);
    return problemPage(500, "This store couldn't be opened", "Something went wrong in EmbedUp. Open the store again from the Support Hub.", config.url);
  }
};

async function openStoreFromHub(request, config) {
  let claims;
  try {
    claims = verifyHubPass(new URL(request.url).searchParams.get("pass") ?? "", config);
  } catch (err) {
    const reason = err instanceof HubPassError ? err.problem : "malformed";
    console.warn("[support-hub] refused a store pass:", reason);
    return reason === "expired"
      ? problemPage(401, "This link has expired", "Store links from the Support Hub work for one minute. Open the store again from the hub.", config.url)
      : problemPage(401, "This link isn't valid", "Open the store again from the Support Hub.", config.url);
  }

  // From here the pass is genuine, so its hub page can be offered, once checked to be on the hub's origin.
  const hubUrl = safeHubReturnUrl(claims.returnTo, config);
  const problem = (status, title, message) => problemPage(status, title, message, hubUrl);

  const claim = await claimHubPass(claims.jti);
  if (claim === "used")
    return problem(401, "This link was already used", "Each store link from the Support Hub works once. Open the store again from the hub.");
  if (claim === "unavailable")
    return problem(503, "Try again in a moment", "EmbedUp couldn't check the store link just now. Open the store again from the hub.");

  const agent = { agentId: claims.sub, agentEmail: claims.email, agentName: claims.name };
  const { shop } = claims;
  const logRequest = withoutPass(request);

  if (!(await isInstalled(shop))) {
    await writeSupportLog({ agent, shop, event: "DENIED", request: logRequest, note: "EmbedUp isn't installed on this store.", responseStatus: 404 });
    return problem(404, "EmbedUp isn't installed on this store", `${shop} doesn't have EmbedUp installed, so there is nothing to open.`);
  }
  const token = await checkStoreToken(shop, (domain) => unauthenticated.admin(domain));
  if (!token.ok) {
    await writeSupportLog({ agent, shop, event: "DENIED", request: logRequest, note: token.problem, responseStatus: 409 });
    return problem(409, "This store can't be opened right now", token.problem);
  }

  // The hub has just vouched for the agent: the first pages don't need to ask it again.
  await prismaAgentStatusStore.set(claims.sub, { status: statusFromPass(claims.access), checkedAt: Date.now() });

  const cookie = await readSupportCookie(request, config);
  const previous = cookie.data;
  if (previous) {
    // One support session per browser: the earlier one ends here, unless its 12 hours had already ended it.
    await writeSupportLog({
      agent: previous,
      shop: previous.shop,
      event: "SESSION_END",
      request: logRequest,
      note: isSupportSessionExpired(previous)
        ? "Ended: support sessions last 12 hours."
        : `Ended: ${claims.name} opened ${shop} from the Support Hub in this browser.`,
      responseStatus: 302,
    });
  }

  const setCookie = await cookie.start({
    ...agent,
    shop,
    shopName: token.shopName,
    access: claims.access,
    passId: claims.jti,
    returnTo: hubUrl,
    startedAt: Date.now(),
  });
  await writeSupportLog({
    agent,
    shop,
    event: "SESSION_START",
    request: logRequest,
    note: `Opened from the Support Hub (${claims.access === "edit" ? "can edit" : "view only"}).`,
    responseStatus: 302,
  });
  return redirect("/app", { headers: { ...PRIVATE_HEADERS, "Set-Cookie": setCookie } });
}

/** Shown only when the store can't be opened; a valid pass redirects straight to the app. */
export default function SupportEnter() {
  const { title, message, hubUrl } = useLoaderData();
  return (
    <>
      <script src={POLARIS_URL} />
      <SupportNotice heading={title} message={message}>
        {hubUrl ? (
          <s-button variant="primary" href={hubUrl} target="_top">
            Back to the Support Hub
          </s-button>
        ) : null}
      </SupportNotice>
    </>
  );
}
