import { authenticate } from "../shopify.server";
import db from "../db.server";


export const action = async ({ request }) => {
  const { shop, topic } = await authenticate.webhook(request);



  switch (topic) {
    case "CUSTOMERS_DATA_REQUEST":
      console.log('CUSTOMERS_DATA_REQUEST',shop);
      return new Response("Request received to view stored customer data", { status: 200 });

    case "CUSTOMERS_REDACT":
      console.log('CUSTOMERS_REDACT');
      return new Response("Request received to delete customer data", { status: 200 });

    case "SHOP_REDACT":
      console.log('SHOP_REDACT');
      // Support agents' access log: it holds the store's domain and the changes made in it.
      await db.supportAccessLog.deleteMany({ where: { shop } });
      // Normally gone since the uninstall: the access token for the store's Judge.me Email.
      await db.judgemeEmailConnection.deleteMany({ where: { shop: { shopifyDomain: shop } } });
      return new Response("Request received to delete shop data", { status: 200 });

    default:
      return new Response("Unhandled webhook topic", { status: 200 });
  }
};

