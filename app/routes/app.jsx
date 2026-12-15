
import { isRouteErrorResponse, Outlet, useLoaderData, useRouteError, useRouteLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { authenticate } from "../shopify.server";
import SpcFooter from "../components/SpcFooter/SpcFooter";
import db from "../db.server";
import TwakTo from "../components/TwakTo/TwakTo";
import { useEffect } from "react";
import { supportModeOf } from "../lib/support/access.server";
import { APP_NAV_LINKS, isSupportDenial } from "../lib/support/shared";
import { SupportAppProvider, SupportDeniedNotice, SupportNotice } from "../components/support/SupportAppProvider";



export const loader = async ({ request }) => {
  const auth = await authenticate.admin(request);
  const { session } = auth;
  const shopData = await db.shop.findUnique({
    where: { shopifyDomain: session.shop },
    select: {

      id: true,
      plan: true,
    },
  });

  // const orgId = process.env.APPTHRIVE_ORG_ID;
  // const appId = process.env.APPTHRIVE_APP_ID;
  // const webhookSecret = process.env.APPTHRIVE_WEBHOOK_SECRET;



// await appthrive.bootstrap({ shopDomain, accessToken })

  return {
    // eslint-disable-next-line no-undef
    apiKey: process.env.SHOPIFY_API_KEY || "",
    shopData: shopData || {},
    
    // eslint-disable-next-line no-undef
    isDev: process.env.NODE_ENV || "production",
    // Set when a Support Hub agent works in this store (app/lib/support/access.server.js); null for the merchant.
    support: supportModeOf(auth),
  };
};

export default function App() {
  const { apiKey, shopData, isDev, support } = useLoaderData();





  useEffect(() => {
    if (isDev === 'developemt') return;
    // An agent's visit isn't the merchant's: no session recording.
    if (support) return;
    (function (c, l, a, r, i, t, y) {
      c[a] = c[a] || function () { (c[a].q = c[a].q || []).push(arguments) };
      t = l.createElement(r); t.async = 1; t.src = "https://www.clarity.ms/tag/" + i;
      y = l.getElementsByTagName(r)[0]; y.parentNode.insertBefore(t, y);
    })(window, document, "clarity", "script", "t2ssobpnf1");
  }, [isDev, support]);

  const page = (
    <div style={{ height: "100%", minHeight: "100vh", display: "flex", flexDirection: "column", justifyContent: "space-between", width: "100%" }}>
      <div style={{ flexGrow: 1 }}>
        <Outlet />
      </div>
      <div style={{ flexGrow: 1, display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
        <SpcFooter plan={shopData?.plan || ''} />
        {/* No live chat in support mode: a chat would reach eFoli support as the merchant. */}
        {isDev !== 'development' && !support &&
          <TwakTo />
        }

      </div>
    </div>
  );

  if (support) return <SupportAppProvider support={support} apiKey={apiKey}>{page}</SupportAppProvider>;

  return (
    <AppProvider apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app" rel="home">Home</s-link>
        {/* One list for this menu and support mode's sidebar. */}
        {APP_NAV_LINKS.map((link) => <s-link key={link.to} href={link.to}>{link.label}</s-link>)}
      </s-app-nav>

      {page}
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
// export function ErrorBoundary() {
//   const error = useRouteError();
//   console.error("error", error);
//   return (
//     <AppProvider isEmbeddedApp>
//       <s-page>
//         <s-query-container>
//           <s-box
//             paddingBlockStart="large-200"
//           >
//             <s-section>
//               <s-stack
//                 gap="large"
//                 alignItems="center"
//                 justifyContent="center"
//                 paddingBlockEnd="large"
//               >
//                 <s-image aspectRatio="1/0.3" src="https://cdn.shopify.com/s/files/1/0262/4071/2726/files/emptystate-files.png" alt='Error' />
//                 <s-stack
//                   gap="small-300"
//                   alignItems="center"
//                   justifyContent="center"
//                 >
//                   <s-heading>Unexpected error</s-heading>
//                   <s-text>We have encountered an unexpected technical issue.</s-text>
//                 </s-stack>
//                 <s-button href="/app" variant="primary">Refresh window</s-button>
//               </s-stack>
//             </s-section>
//           </s-box>
//         </s-query-container>
//       </s-page>
//     </AppProvider>
//   )

// }

export function ErrorBoundary() {
  const error = useRouteError();
  const layout = useRouteLoaderData("routes/app");
  const support = layout?.support ?? null;

  // Support mode refused the request (view-only agent, merchant-only action, access ended): say why.
  if (isRouteErrorResponse(error) && isSupportDenial(error.data)) {
    return <SupportDeniedNotice denial={error.data} support={support} apiKey={layout?.apiKey ?? ""} />;
  }
  // Any other error in support mode keeps the banner and menu, so the agent can go on or leave.
  if (support) {
    return (
      <SupportAppProvider support={support} apiKey={layout.apiKey}>
        <SupportNotice heading="This page couldn't be shown" message="EmbedUp hit an error on this page. Reload it, or open another page from the menu.">
          <s-button variant="primary" onClick={() => window.location.reload()}>Reload page</s-button>
        </SupportNotice>
      </SupportAppProvider>
    );
  }
  return boundary.error(error);
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
