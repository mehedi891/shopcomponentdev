import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { shopifyAdminLinkOf, withSupportShopHeader } from "./bridge.client.js";
import { buildProductSearchQuery, pickerResult, selectionLimit, toPickerCollection, toPickerProduct } from "./picker.js";
import { isCurrentNavLink, SUPPORT_SHOP_HEADER } from "./shared.js";

describe("the App Bridge stand-in", () => {
  const origin = "https://app.example.com";
  const sentShop = async (input, init) => {
    let shop;
    const fetchImpl = async (target, options) => {
      shop = new Request(target instanceof Request ? target : new URL(target, origin), options).headers.get(SUPPORT_SHOP_HEADER);
    };
    await withSupportShopHeader(fetchImpl, "demo.myshopify.com", origin)(input, init);
    return shop;
  };

  test("only the app's own requests carry the page's store", async () => {
    assert.equal(await sentShop("/app/component.data", { method: "POST", body: "a=1", headers: { a: "b" } }), "demo.myshopify.com");
    assert.equal(await sentShop(new URL(`${origin}/app`)), "demo.myshopify.com");
    assert.equal(await sentShop(new Request(`${origin}/app`)), "demo.myshopify.com");
    assert.equal(await sentShop("https://other.example.com/app"), null);
  });

  test("links into Shopify admin are recognised, also inside shadow roots", () => {
    const path = (...hrefs) => hrefs.map((href) => ({ getAttribute: () => href }));
    for (const href of ["shopify://admin/products", "https://admin.shopify.com/store/demo/markets"]) assert.equal(shopifyAdminLinkOf(path(null, href)), href);
    for (const href of ["/app/plans", "https://embedup.com/", "https://admin.shopify.com.evil.com/"]) assert.equal(shopifyAdminLinkOf(path(href)), null);
    assert.equal(shopifyAdminLinkOf([{}]), null);
  });
});

describe("the resource picker", () => {
  const product = toPickerProduct({
    id: "p1",
    title: "Shirt",
    handle: "shirt",
    featuredMedia: { preview: { image: { url: "https://cdn/x.png" } } },
    variantsCount: { count: 2 },
    variants: {
      nodes: [
        { id: "v1", title: "S", price: 10 },
        { id: "v2", title: "M", price: "12.00", image: { url: "https://cdn/m.png" } },
      ],
    },
  });

  test("results have App Bridge's shape", () => {
    assert.equal(product.images[0].originalSrc, "https://cdn/x.png");
    assert.deepEqual(
      product.variants.map((variant) => [variant.price, variant.image.originalSrc]),
      [
        ["10", "https://cdn/x.png"],
        ["12.00", "https://cdn/m.png"],
      ],
    );
    assert.deepEqual(toPickerCollection({ id: "c1", title: "All", image: null }), { id: "c1", handle: "", title: "All", productsCount: 0, image: null });
  });

  test("a product carries only its picked variants", () => {
    const picked = new Map([["p1", new Set(["v2"])]]);
    assert.deepEqual(
      pickerResult("product", [product], picked, true)[0].variants.map((variant) => variant.id),
      ["v2"],
    );
    assert.equal(pickerResult("product", [product], picked, false)[0].variants.length, 2);
    assert.equal(pickerResult("variant", [product], picked, true)[0].product.id, "p1");
  });

  test("options follow App Bridge", () => {
    assert.deepEqual([true, 3, false, undefined].map(selectionLimit), [Infinity, 3, 1, 1]);
    assert.equal(buildProductSearchQuery(" shirt ", { archived: false, draft: false }), "shirt -status:archived -status:draft");
    assert.equal(buildProductSearchQuery(""), "");
  });
});

test("the sidebar marks the page shown", () => {
  assert.equal(isCurrentNavLink("/app", "/app/"), true);
  assert.equal(isCurrentNavLink("/app", "/app/component"), false);
  assert.equal(isCurrentNavLink("/app/component", "/app/component/12"), true);
  assert.equal(isCurrentNavLink("/app/component", "/app/components"), false);
});
