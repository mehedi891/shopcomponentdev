import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { MAX_ALLOWED_COMPONENTS, PLAN_NAME } from "./constants/constants"
import { appthrive } from './appthrive.server';
import { resolveSupportRequest, supportAdminContext } from "./lib/support/access.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    afterAuth: async ({ session, admin }) => {
      const shopResponse = await admin.graphql(
        `#graphql
            query shopInfo{
                shop{
                  id
                  name
                  url
                  shopOwnerName
                  myshopifyDomain
                  email
                  currencyCode
                  weightUnit
                  billingAddress{
                     id
                                company
                                phone
                                city
                                country
                                countryCodeV2
                                province
                                provinceCode
                                zip
                                coordinatesValidated
                                latitude
                                longitude
                  }
              plan{
                partnerDevelopment
                publicDisplayName
                shopifyPlus
              }
  
                  storefrontAccessTokens(first: 100) {
        edges {
          node {
            id
            accessToken
            accessScopes {
              handle
            }
            createdAt
            title
          }
        }
      }
                }
        }`,

      );

      const shopJson = await shopResponse.json();
      const shop = shopJson.data.shop;

      let storefrontAccessToken = shop?.storefrontAccessTokens?.edges[0]?.node?.accessToken;




      if (!storefrontAccessToken) {
        const createStorefrontAccessToken = await admin.graphql(
          `#graphql
            mutation StorefrontAccessTokenCreate($input: StorefrontAccessTokenInput!) {
              storefrontAccessTokenCreate(input: $input) {
                userErrors {
                  field
                  message
                }
                shop {
                  id
                }
                storefrontAccessToken {
                  accessToken
                }
              }
            }`,
          {
            variables: {
              "input": {
                "title": `sc${session.shop.replace('.myshopify.com', '')}`,
              }
            },
          },
        );

        const scToken = await createStorefrontAccessToken.json();
        storefrontAccessToken = scToken?.data?.storefrontAccessTokenCreate?.storefrontAccessToken?.accessToken;
      }

      const appResponse = await admin.graphql(
        `#graphql
            query ($apiKey: String!) {
              appByKey(apiKey: $apiKey) {
                id
                title
                installation {
                  publication {
                    id
                  }
                }
              }
            }
  `,
        {
          variables: { apiKey: process.env.SHOPIFY_API_KEY },
        }
      );

      const appResponseJson = await appResponse.json();

      const publication = await admin.graphql(
        `#graphql
  query publication($id: ID!) {
    publication(id: $id) {
      id
    catalog{
      id
    }
    }
  }`,
        {
          variables: {
            "id": appResponseJson?.data?.appByKey?.installation?.publication?.id
          },
        },
      );

      const publicationjson = await publication.json();


      //console.log('Token Created From ServerShopify:', storefrontAccessToken);
      await prisma.shop.upsert({
        where: {
          shopifyDomain: session.shop,
        },
        update: {
          installationCount: {
            increment: 1,
          },
          scAccessToken: storefrontAccessToken,
          url: shop?.url || '',
          name: shop?.name || '',
          partnerDevelopment: shop?.plan?.partnerDevelopment,
          shopOwnerName: shop?.shopOwnerName,
          email: shop?.email,
          shopOwnerPhone: shop?.billingAddress?.phone || '',
          currencyCode: shop?.currencyCode,
          weightUnit: shop?.weightUnit,
          billingAddress: JSON.stringify(shop?.billingAddress || {}),
          shopifyPlan: shop?.plan?.publicDisplayName,
          shopifyPlus: shop?.plan?.shopifyPlus,
          appDisabled: false,
          publicationId: publicationjson?.data?.publication?.id,
          appCatalogId: publicationjson?.data?.publication?.catalog?.id,
          isInstalled: true,
          isFirstInstall: false,
        },
        create: {
          shopifyDomain: session.shop,
          myshopifyDomain: session.shop,
          url: shop?.url || '',
          name: shop?.name || '',
          scAccessToken: storefrontAccessToken,
          installationCount: 1,
          shopifyShopGid: shop?.id,
          partnerDevelopment: shop?.plan?.partnerDevelopment,
          shopOwnerName: shop?.shopOwnerName,
          email: shop?.email,
          shopOwnerPhone: shop?.billingAddress?.phone || '',
          currencyCode: shop?.currencyCode,
          weightUnit: shop?.weightUnit,
          billingAddress: JSON.stringify(shop?.billingAddress || {}),
          shopifyPlan: shop?.plan?.publicDisplayName,
          shopifyPlus: shop?.plan?.shopifyPlus,
          appDisabled: false,
          publicationId: publicationjson?.data?.publication?.id,
          appCatalogId: publicationjson?.data?.publication?.catalog?.id,
          isInstalled: true,
          isFirstInstall: false, // by default false but as we create the plan automatically so it doesn't need to go to app index page.It will directly go to plan-purchase page
          maxAllowedComponents: MAX_ALLOWED_COMPONENTS.pro, // Default Pro Plan
          plan: {
            create: {
              planName: PLAN_NAME.pro,
              planStatus: 'active',
              isTestPlan: true,
            }
          }
        },
      });


      console.log("BeforeSessionShopFromServer:", session.shop);

      // In your existing Shopify OAuth callback:
      // await appthrive.bootstrap({ shopDomain: session.shop, accessToken: session.accessToken });
      try {
        await appthrive.bootstrap({
        shopDomain: session.shop,
        shopOwnerName:shop?.shopOwnerName || '',
        shopOwnerEmail:shop?.email || '',
        shopOwnerPhone: shop?.billingAddress?.phone || '',
        currency :shop?.currencyCode,
        accessToken: session.accessToken,
        shopifyClientSecret: process.env.SHOPIFY_API_SECRET,
      })
      } catch (error) {
        console.log("error from appthrive.bootstrap:",error);
      }
      
      console.log("AfterSessionShopFromServer:", session.shop);

    }
  },
});

export default shopify;
export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;

/**
 * Every admin page and API route signs in here, so support mode (app/lib/support/access.server.js) hooks in here too and
 * no route has to know about it. A request from inside Shopify admin goes straight to Shopify's sign-in, before the
 * support cookie is read. Without the Support Hub settings, every request does.
 */
async function authenticateAdmin(request) {
  const support = await resolveSupportRequest(request, { loadOfflineAdmin: (shop) => shopify.unauthenticated.admin(shop) });
  return support ? supportAdminContext(support) : shopify.authenticate.admin(request);
}

export const authenticate = { ...shopify.authenticate, admin: authenticateAdmin };
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
