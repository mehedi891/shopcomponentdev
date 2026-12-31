/**
 * The event EmbedUp sends to Judge.me Email, and the details it carries. Merchants choose the event as the trigger of a
 * Judge.me Email flow and use its details in the email, e.g. `{{ event.order_number }}`.
 *
 * Pure: no database, network or settings. Sending is in delivery.server.js.
 */

export const EMBEDDED_ORDER = "embedded_store_order";

/**
 * Increase whenever EVENT_DEFINITIONS changes. Judge.me Email keeps the list per store, so stores that connected earlier
 * are sent the new list before their next event.
 */
export const EVENTS_VERSION = 1;

/** Event and detail keys must never change: live flows and emails use them. Names, labels and examples may. */
export const EVENT_DEFINITIONS = [
  {
    key: EMBEDDED_ORDER,
    name: "Order from an embedded store",
    description: "A customer ordered through an EmbedUp component on another website",
    details: [
      { key: "order_number", label: "Order number" },
      { key: "order_total", label: "Order total" },
      { key: "items", label: "Items" },
      { key: "component_name", label: "EmbedUp component", nullable: true },
      { key: "affiliate_name", label: "Affiliate", nullable: true },
      { key: "line_items", label: "Items as a list (title, variant, quantity)" },
    ],
    example: {
      order_number: "#1001",
      order_total: "$90.00",
      items: "2 × Cotton T-Shirt (Black / M), 1 × Canvas Bag",
      component_name: "Summer blog post",
      affiliate_name: "Jane's Style Blog",
      line_items: [
        { title: "Cotton T-Shirt", variant: "Black / M", quantity: 2 },
        { title: "Canvas Bag", variant: null, quantity: 1 },
      ],
    },
  },
];

/** An order older than this no longer starts a flow. */
const MAX_ORDER_AGE_MS = 24 * 60 * 60_000;

/** Whether an order is recent and was placed after the store connected, so nobody is emailed about a past order. */
export function isOrderEligible(orderCreatedAt, connectedAt, now = Date.now()) {
  const createdAt = Date.parse(orderCreatedAt ?? "");
  return !Number.isNaN(createdAt) && createdAt >= connectedAt.getTime() && now - createdAt < MAX_ORDER_AGE_MS;
}

export function formatMoney(amount, currency) {
  const value = Number(amount);
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency ?? ""}`.trim();
  }
}

/** Judge.me Email refuses blank strings, also for details that may be null. */
const filled = (value) => value?.trim() || null;

/** More items than this are left out of the readable text, and the query asks for no more in the list. */
export const MAX_ITEMS = 50;
const MAX_ITEMS_IN_TEXT = 30;

/** "2 × T-Shirt (Black / M), 1 × Bag". Judge.me Email prints a list as code, so emails need the items as text too. */
function itemsText(items) {
  const text = items.slice(0, MAX_ITEMS_IN_TEXT).map((item) => `${item.quantity} × ${item.title}${item.variant ? ` (${item.variant})` : ""}`);
  return text.join(", ") + (items.length > MAX_ITEMS_IN_TEXT ? ", …" : "");
}

/**
 * The details of one order's event.
 * @param {any} order The order as ORDER_QUERY returns it.
 * @param {{ title?: string | null, affiliate?: { name?: string | null, isDefault?: boolean | null } | null } | null} component
 */
export function embeddedOrderDetails(order, component) {
  const items = order.lineItems.nodes.map((line) => ({
    title: filled(line.title) ?? "Item",
    // Shopify's name for the only variant of a product without options.
    variant: line.variantTitle === "Default Title" ? null : filled(line.variantTitle),
    quantity: line.quantity,
  }));
  const { amount, currencyCode } = order.currentTotalPriceSet.presentmentMoney;
  // The default affiliate is a placeholder for "no affiliate", not a person.
  const affiliate = component?.affiliate?.isDefault ? null : component?.affiliate;
  return {
    order_number: order.name,
    order_total: formatMoney(amount, currencyCode),
    items: itemsText(items) || "Items",
    component_name: filled(component?.title),
    affiliate_name: filled(affiliate?.name),
    line_items: items,
  };
}
