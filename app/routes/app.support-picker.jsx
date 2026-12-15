import { noteSupportResponseStatus, supportModeOf } from "../lib/support/access.server";
import { buildProductSearchQuery, toPickerCollection, toPickerProduct } from "../lib/support/picker";
import { authenticate } from "../shopify.server";

/**
 * Product and collection search behind support mode's resource picker
 * (app/components/support/SupportResourcePicker.jsx). Answers only for a Support Hub agent working in a store (404
 * otherwise), with that store's Admin API.
 *
 *   ?type=product|collection&q=<text>&after=<cursor>&archived=0&draft=0&filterQuery=<search syntax>  → one page
 *   ?type=product|collection&ids=<gid>,<gid>                                                         → those items in full
 *   ?type=product&variantIds=<gid>,<gid>      → the products of those variants, and which product owns each variant
 *
 * Results use App Bridge's resource picker shape (app/lib/support/picker.js).
 */

const PAGE_SIZE = 15;
// Shopify caps one query's cost at 1000 points, and a connection costs about one point per item asked for, so the list
// asks for a sample of each product's variants, and the full fetch after picking goes a few products at a time.
const LIST_VARIANTS = 50;
const FULL_VARIANTS = 250;
const FULL_PRODUCTS_PER_QUERY = 3;
const COLLECTIONS_PER_QUERY = 50;
const MAX_IDS = 250;

const productFields = (variants) => `
  id
  handle
  title
  status
  hasOnlyDefaultVariant
  featuredMedia { preview { image { url altText } } }
  variantsCount { count }
  options(first: 3) { name optionValues { name } }
  variants(first: ${variants}) {
    nodes { id title displayName price sku inventoryQuantity availableForSale selectedOptions { name value } image { url altText } }
  }
`;

const collectionFields = `
  id
  handle
  title
  image { url altText }
  productsCount { count }
`;

const PRODUCT_SEARCH = `
  query SupportPickerProducts($first: Int!, $after: String, $query: String) {
    products(first: $first, after: $after, query: $query, sortKey: TITLE) {
      pageInfo { hasNextPage endCursor }
      nodes { ${productFields(LIST_VARIANTS)} }
    }
  }`;

const COLLECTION_SEARCH = `
  query SupportPickerCollections($first: Int!, $after: String, $query: String) {
    collections(first: $first, after: $after, query: $query, sortKey: TITLE) {
      pageInfo { hasNextPage endCursor }
      nodes { ${collectionFields} }
    }
  }`;

const PRODUCTS_BY_ID = `
  query SupportPickerProductsById($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Product { ${productFields(FULL_VARIANTS)} } }
  }`;

const COLLECTIONS_BY_ID = `
  query SupportPickerCollectionsById($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Collection { ${collectionFields} } }
  }`;

const VARIANT_OWNERS = `
  query SupportPickerVariantOwners($ids: [ID!]!) {
    nodes(ids: $ids) { ... on ProductVariant { id product { id } } }
  }`;

async function runQuery(admin, query, variables) {
  const response = await admin.graphql(query, { variables });
  const body = await response.json();
  if (!body.data) throw new Error(`Admin API query failed: ${JSON.stringify(body.errors ?? "no data")}`);
  return body.data;
}

const chunk = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, index * size + size));

const gidList = (value) =>
  (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.startsWith("gid://shopify/"))
    .slice(0, MAX_IDS);

async function loadByIds(admin, type, ids) {
  const items = [];
  // One query at a time: the full fetch is small, and parallel queries would spend the store's rate limit.
  for (const group of chunk(ids, type === "product" ? FULL_PRODUCTS_PER_QUERY : COLLECTIONS_PER_QUERY)) {
    const { nodes } = await runQuery(admin, type === "product" ? PRODUCTS_BY_ID : COLLECTIONS_BY_ID, { ids: group });
    for (const node of nodes) {
      // Deleted items come back as null, and items of another type as an empty object.
      if (node?.id) items.push(type === "product" ? toPickerProduct(node) : toPickerCollection(node));
    }
  }
  return items;
}

async function searchStore(admin, params) {
  const type = params.get("type") === "collection" ? "collection" : "product";

  const variantIds = gidList(params.get("variantIds"));
  if (variantIds.length) {
    const { nodes } = await runQuery(admin, VARIANT_OWNERS, { ids: variantIds });
    const owners = Object.fromEntries(nodes.filter((node) => node?.id && node.product?.id).map((node) => [node.id, node.product.id]));
    const items = await loadByIds(admin, "product", [...new Set(Object.values(owners))]);
    return { items, hasNextPage: false, endCursor: null, owners };
  }

  const ids = gidList(params.get("ids"));
  if (ids.length) return { items: await loadByIds(admin, type, ids), hasNextPage: false, endCursor: null };

  const text = params.get("q") ?? "";
  const page = { first: PAGE_SIZE, after: params.get("after") || null };
  if (type === "collection") {
    const { collections } = await runQuery(admin, COLLECTION_SEARCH, { ...page, query: text.trim() || null });
    return { items: collections.nodes.map(toPickerCollection), ...collections.pageInfo };
  }
  const query = buildProductSearchQuery(text, {
    archived: params.get("archived") === "0" ? false : undefined,
    draft: params.get("draft") === "0" ? false : undefined,
    query: params.get("filterQuery") ?? undefined,
  });
  const { products } = await runQuery(admin, PRODUCT_SEARCH, { ...page, query: query || null });
  return { items: products.nodes.map(toPickerProduct), ...products.pageInfo };
}

export const loader = async ({ request }) => {
  const auth = await authenticate.admin(request);
  const support = supportModeOf(auth);
  if (!support) throw new Response("Not found", { status: 404 });

  let body;
  let status = 200;
  try {
    body = await searchStore(auth.admin, new URL(request.url).searchParams);
  } catch (err) {
    console.error("[support] resource picker search failed:", support.shop, err?.message);
    body = { items: [], hasNextPage: false, endCursor: null, error: "The store's products couldn't be loaded. Try again." };
    status = 502;
  }
  noteSupportResponseStatus(status);
  return Response.json(body, { status });
};
