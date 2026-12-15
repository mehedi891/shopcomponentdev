/**
 * The product, variant and collection picker of support mode, where App Bridge's `shopify.resourcePicker` isn't
 * available (an agent works in the app outside Shopify admin). The picker answers in App Bridge's result shape, so the
 * app's picker calls work unchanged. Isomorphic: shared by the search route (app/routes/app.support-picker.jsx) and the
 * picker component (app/components/support/SupportResourcePicker.jsx).
 */

/**
 * The options App Bridge's `resourcePicker` takes (the part this app uses).
 * @typedef {object} PickerOptions
 * @property {"product" | "variant" | "collection"} type
 * @property {"add" | "select"} [action]
 * @property {boolean | number} [multiple] true: any number; a number: at most that many; false or missing: one.
 * @property {string} [query]
 * @property {Array<{ id: string, variants?: Array<{ id: string }> | false }> | false} [selectionIds] The component pages
 *   pass `false` when nothing is picked yet.
 * @property {{ hidden?: boolean, variants?: boolean, draft?: boolean, archived?: boolean, query?: string }} [filter]
 */

export const isPickerProduct = (item) => "variants" in item;

/** The search route's list type: a variant picker lists products and lets their variants be picked. */
export const listType = (type) => (type === "collection" ? "collection" : "product");

/** Shopify search syntax for the product list: the agent's text plus the picker's status filters. */
export function buildProductSearchQuery(text, filter = {}) {
  const parts = [];
  const trimmed = text.trim();
  if (trimmed) parts.push(trimmed);
  if (filter.archived === false) parts.push("-status:archived");
  if (filter.draft === false) parts.push("-status:draft");
  if (filter.query?.trim()) parts.push(filter.query.trim());
  return parts.join(" ");
}

/** How many picks the options allow: Infinity for `multiple: true`, the number given, or 1. */
export function selectionLimit(multiple) {
  if (multiple === true) return Infinity;
  if (typeof multiple === "number" && multiple > 0) return Math.floor(multiple);
  return 1;
}

// ── Admin GraphQL nodes → App Bridge's result shape ─────────────────────────

const toImage = (image) => (image?.url ? { originalSrc: image.url, altText: image.altText ?? null } : null);

export function toPickerProduct(node) {
  const image = toImage(node.featuredMedia?.preview?.image);
  const variants = (node.variants?.nodes ?? []).map((variant) => ({
    id: variant.id,
    title: variant.title ?? "",
    displayName: variant.displayName ?? variant.title ?? "",
    price: variant.price == null ? "0" : String(variant.price),
    sku: variant.sku ?? null,
    inventoryQuantity: variant.inventoryQuantity ?? null,
    availableForSale: Boolean(variant.availableForSale),
    selectedOptions: (variant.selectedOptions ?? []).map((option) => ({ name: option.name ?? "", value: option.value ?? "" })),
    image: toImage(variant.image) ?? image,
  }));
  return {
    id: node.id,
    handle: node.handle ?? "",
    title: node.title ?? "",
    status: node.status ?? "ACTIVE",
    totalVariants: node.variantsCount?.count ?? variants.length,
    hasOnlyDefaultVariant: Boolean(node.hasOnlyDefaultVariant),
    images: image ? [image] : [],
    options: (node.options ?? []).map((option) => ({ name: option.name ?? "", values: (option.optionValues ?? []).map((value) => value.name ?? "") })),
    variants,
  };
}

export function toPickerCollection(node) {
  return {
    id: node.id,
    handle: node.handle ?? "",
    title: node.title ?? "",
    productsCount: node.productsCount?.count ?? 0,
    image: toImage(node.image),
  };
}

/**
 * The picker's answer for picked products.
 * - Product picker: each product, carrying only its picked variants when variants can be picked (as App Bridge does).
 * - Variant picker: the picked variants themselves, each with its product.
 */
export function pickerResult(type, products, pickedVariantIds, variantsSelectable) {
  if (type === "variant") {
    return products.flatMap((product) => {
      const picked = pickedVariantIds.get(product.id);
      const variants = picked === "all" || !picked ? product.variants : product.variants.filter((variant) => picked.has(variant.id));
      const owner = { id: product.id, title: product.title, handle: product.handle, status: product.status, images: product.images };
      return variants.map((variant) => ({ ...variant, product: owner }));
    });
  }
  if (!variantsSelectable) return products;
  return products.map((product) => {
    const picked = pickedVariantIds.get(product.id);
    return picked && picked !== "all" ? { ...product, variants: product.variants.filter((variant) => picked.has(variant.id)) } : product;
  });
}
