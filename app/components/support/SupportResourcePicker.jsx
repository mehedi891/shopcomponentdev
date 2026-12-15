import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { setSupportPickerHandler } from "../../lib/support/bridge.client";
import { isPickerProduct, listType, pickerResult, selectionLimit } from "../../lib/support/picker";

/**
 * Support mode's product, variant and collection picker, standing in for App Bridge's `shopify.resourcePicker` (which
 * only works inside Shopify admin). It takes the same options and answers in the same shape, so the app's picker calls
 * work unchanged. Results come from app/routes/app.support-picker.jsx.
 */

/** @typedef {import("../../lib/support/picker").PickerOptions} PickerOptions */

const MODAL_ID = "eu-support-resource-picker";
const SEARCH_DELAY_MS = 300;

async function requestItems(params) {
  const response = await fetch(`/app/support-picker?${params.toString()}`, { headers: { accept: "application/json" } });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok || !body) throw new Error(body?.error ?? body?.message ?? "The store's products couldn't be loaded. Try again.");
  return { items: body.items ?? [], hasNextPage: Boolean(body.hasNextPage), endCursor: body.endCursor ?? null, owners: body.owners };
}

const fetchByIds = async (type, ids) => (ids.length ? (await requestItems(new URLSearchParams({ type, ids: ids.join(",") }))).items : []);

/** @param {PickerOptions} options */
function searchParams(options, text, after) {
  const params = new URLSearchParams({ type: listType(options.type), q: text });
  if (after) params.set("after", after);
  if (options.filter?.archived === false) params.set("archived", "0");
  if (options.filter?.draft === false) params.set("draft", "0");
  if (options.filter?.query) params.set("filterQuery", options.filter.query);
  return params;
}

/**
 * The items picked before (`selectionIds`), with their picked variants ("all" when the whole product is picked).
 * @param {PickerOptions} options
 * @returns {Promise<Map<string, { item: object, variantIds: Set<string> | "all" }>>}
 */
async function loadPreselection(options) {
  const entries = options.selectionIds || [];
  const selection = new Map();
  if (!entries.length) return selection;
  if (options.type === "variant") {
    // A variant picker's selection names variants: find their products.
    const answer = await requestItems(new URLSearchParams({ type: "product", variantIds: entries.map((entry) => entry.id).join(",") }));
    const owners = answer.owners ?? {};
    for (const item of answer.items) {
      const ids = Object.keys(owners).filter((variantId) => owners[variantId] === item.id);
      selection.set(item.id, { item, variantIds: new Set(ids) });
    }
    return selection;
  }
  const items = await fetchByIds(
    listType(options.type),
    entries.map((entry) => entry.id),
  );
  for (const item of items) {
    const variants = entries.find((entry) => entry.id === item.id)?.variants || [];
    selection.set(item.id, { item, variantIds: variants.length ? new Set(variants.map((variant) => variant.id)) : "all" });
  }
  return selection;
}

const itemImage = (item) => (isPickerProduct(item) ? (item.images[0]?.originalSrc ?? null) : (item.image?.originalSrc ?? null));

function itemSubtitle(item) {
  if (!isPickerProduct(item)) return `${item.productsCount} product${item.productsCount === 1 ? "" : "s"}`;
  const status = item.status && item.status !== "ACTIVE" ? ` · ${item.status.toLowerCase()}` : "";
  return `${item.totalVariants} variant${item.totalVariants === 1 ? "" : "s"}${status}`;
}

const HEADINGS = {
  product: ["Select product", "Select products"],
  variant: ["Select variant", "Select variants"],
  collection: ["Select collection", "Select collections"],
};

export function SupportResourcePicker() {
  const modalRef = useRef(null);
  const requestRef = useRef(null);
  const searchTokenRef = useRef(0);
  const [options, setOptions] = useState(/** @type {PickerOptions | null} */ (null));
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [endCursor, setEndCursor] = useState(null);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState(new Map());

  const type = options?.type ?? "product";
  const limit = selectionLimit(options?.multiple);
  // App Bridge lets single variants be picked unless `filter.variants` is false; a variant picker always does.
  const variantsSelectable = type === "variant" || (type === "product" && options?.filter?.variants !== false);

  const finish = useCallback((items) => {
    const request = requestRef.current;
    requestRef.current = null;
    request?.resolve(items);
  }, []);

  // Register as the bridge's picker. App Bridge answers undefined when the picker is closed without choosing.
  useEffect(() => {
    setSupportPickerHandler(
      (nextOptions) =>
        new Promise((resolve) => {
          requestRef.current?.resolve(undefined);
          requestRef.current = { options: nextOptions, resolve };
          setOptions(nextOptions);
          setQuery(nextOptions.query ?? "");
          setResults([]);
          setSelection(new Map());
          setError("");
          modalRef.current?.showOverlay?.();
        }),
    );
    const modal = modalRef.current;
    const onHide = () => finish(undefined);
    modal?.addEventListener("afterhide", onHide);
    modal?.addEventListener("hide", onHide);
    return () => {
      setSupportPickerHandler(null);
      modal?.removeEventListener("afterhide", onHide);
      modal?.removeEventListener("hide", onHide);
    };
  }, [finish]);

  // Items picked before start out selected.
  useEffect(() => {
    if (!options?.selectionIds?.length) return;
    let cancelled = false;
    loadPreselection(options)
      .then((preselected) => !cancelled && setSelection(preselected))
      .catch((err) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [options]);

  // Search as the agent types (at once for the text the picker was opened with).
  useEffect(() => {
    if (!options) return;
    const token = ++searchTokenRef.current;
    setLoading(true);
    const timer = window.setTimeout(
      () => {
        requestItems(searchParams(options, query, null))
          .then((page) => {
            if (token !== searchTokenRef.current) return;
            setResults(page.items);
            setHasNextPage(page.hasNextPage);
            setEndCursor(page.endCursor);
            setError("");
          })
          .catch((err) => token === searchTokenRef.current && setError(err.message))
          .finally(() => token === searchTokenRef.current && setLoading(false));
      },
      query === (options.query ?? "") ? 0 : SEARCH_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [options, query]);

  const loadMore = () => {
    if (!options || !endCursor) return;
    const token = ++searchTokenRef.current;
    setLoading(true);
    requestItems(searchParams(options, query, endCursor))
      .then((page) => {
        if (token !== searchTokenRef.current) return;
        setResults((previous) => [...previous, ...page.items]);
        setHasNextPage(page.hasNextPage);
        setEndCursor(page.endCursor);
      })
      .catch((err) => token === searchTokenRef.current && setError(err.message))
      .finally(() => token === searchTokenRef.current && setLoading(false));
  };

  /** Room for one more item: with a single pick, a new pick replaces the old one. */
  const makeRoom = (next) => {
    if (limit === 1) next.clear();
    return next.size < limit;
  };

  const toggleItem = (item) =>
    setSelection((previous) => {
      const next = new Map(previous);
      const entry = next.get(item.id);
      // A product with only some variants picked becomes fully picked; a fully picked one is unpicked.
      if (entry?.variantIds === "all") next.delete(item.id);
      else if (entry) next.set(item.id, { item, variantIds: "all" });
      else if (makeRoom(next)) next.set(item.id, { item, variantIds: "all" });
      return next;
    });

  const toggleVariant = (product, variantId) =>
    setSelection((previous) => {
      const next = new Map(previous);
      const entry = next.get(product.id);
      let ids;
      if (!entry) {
        if (!makeRoom(next)) return previous;
        ids = new Set([variantId]);
      } else {
        ids = entry.variantIds === "all" ? new Set(product.variants.map((variant) => variant.id)) : new Set(entry.variantIds);
        if (ids.has(variantId)) ids.delete(variantId);
        else ids.add(variantId);
      }
      if (!ids.size) next.delete(product.id);
      else next.set(product.id, { item: product, variantIds: ids.size >= product.totalVariants ? "all" : ids });
      return next;
    });

  const confirm = async () => {
    setConfirming(true);
    try {
      // Fetch the picked items in full: the list carries only a sample of each product's variants.
      const ids = [...selection.keys()];
      const full = new Map((await fetchByIds(listType(type), ids)).map((item) => [item.id, item]));
      const items = ids.map((id) => full.get(id)).filter(Boolean);
      let result = items;
      if (type !== "collection") {
        const picked = new Map([...selection].map(([id, entry]) => [id, entry.variantIds]));
        result = pickerResult(type, items, picked, variantsSelectable);
      }
      // App Bridge's answer is the array itself, also available as `.selection`.
      finish(Object.assign(result, { selection: result }));
      modalRef.current?.hideOverlay?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setConfirming(false);
    }
  };

  const heading = HEADINGS[type][limit === 1 ? 0 : 1];
  const searchLabel = type === "collection" ? "Search collections" : "Search products";

  return (
    <s-modal ref={modalRef} id={MODAL_ID} heading={heading} accessibilityLabel={heading} size="large">
      <s-stack gap="base">
        <s-search-field
          label={searchLabel}
          labelAccessibilityVisibility="exclusive"
          placeholder={searchLabel}
          value={query}
          onInput={(event) => setQuery(String(event?.currentTarget?.value ?? ""))}
        />
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        {selection.size > 0 ? (
          <s-text color="subdued">{`${selection.size} selected${Number.isFinite(limit) && limit > 1 ? ` (at most ${limit})` : ""}`}</s-text>
        ) : null}

        <s-stack gap="none">
          {results.map((item) => {
            const entry = selection.get(item.id);
            const partial = Boolean(entry && entry.variantIds !== "all");
            const image = itemImage(item);
            const showVariants = variantsSelectable && isPickerProduct(item) && !item.hasOnlyDefaultVariant;
            return (
              <Fragment key={item.id}>
                <s-divider />
                <s-clickable padding="small-300 small" onClick={() => toggleItem(item)}>
                  <s-stack direction="inline" gap="small" alignItems="center">
                    <s-checkbox checked={entry && !partial ? true : undefined} indeterminate={partial || undefined} />
                    {image ? <s-thumbnail src={image} alt="" size="small-200" /> : null}
                    <s-stack gap="none">
                      <s-text type="strong">{item.title}</s-text>
                      <s-text color="subdued">{itemSubtitle(item)}</s-text>
                    </s-stack>
                  </s-stack>
                </s-clickable>
                {showVariants
                  ? item.variants.map((variant) => {
                      const picked = entry ? entry.variantIds === "all" || entry.variantIds.has(variant.id) : false;
                      return (
                        <s-clickable key={variant.id} padding="small-300 small" paddingInlineStart="large-300" onClick={() => toggleVariant(item, variant.id)}>
                          <s-stack direction="inline" gap="small" alignItems="center">
                            <s-checkbox checked={picked || undefined} />
                            <s-text>{variant.title}</s-text>
                            <s-text color="subdued">
                              {`${variant.price}${variant.inventoryQuantity != null ? ` · ${variant.inventoryQuantity} available` : ""}`}
                            </s-text>
                          </s-stack>
                        </s-clickable>
                      );
                    })
                  : null}
                {showVariants && item.totalVariants > item.variants.length ? (
                  <s-box paddingInlineStart="large-300" paddingBlock="small-300">
                    <s-text color="subdued">
                      {`Showing ${item.variants.length} of ${item.totalVariants} variants. Pick the whole product to include them all.`}
                    </s-text>
                  </s-box>
                ) : null}
              </Fragment>
            );
          })}
        </s-stack>

        {loading ? (
          <s-stack alignItems="center">
            <s-spinner accessibilityLabel="Loading" />
          </s-stack>
        ) : null}
        {!loading && !error && results.length === 0 ? <s-paragraph>Nothing matches this search.</s-paragraph> : null}
        {hasNextPage && !loading ? <s-button onClick={loadMore}>Load more</s-button> : null}
      </s-stack>

      <s-button
        slot="primary-action"
        variant="primary"
        onClick={() => void confirm()}
        loading={confirming || undefined}
        disabled={selection.size === 0 || undefined}
      >
        {options?.action === "add" ? "Add" : "Select"}
      </s-button>
      <s-button slot="secondary-actions" onClick={() => modalRef.current?.hideOverlay?.()}>
        Cancel
      </s-button>
    </s-modal>
  );
}
