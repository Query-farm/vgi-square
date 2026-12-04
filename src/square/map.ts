/**
 * Pure mappings from Square JSON to rows (column name → Arrow-ready value).
 *
 * Timestamps become TIMESTAMPTZ microseconds (bigint), money becomes unscaled
 * DECIMAL(18,4) (bigint, see money.ts), quantities DECIMAL(18,5) or INTEGER.
 * Both the native `main` tables and the `commerce` vocabulary tables are built here,
 * so every status / channel decision lives in one testable place.
 */

import type { SquareLocation, StoreContext } from "./client.ts";
import { type Money, minor, moneyToDecimal, quantityToDecimal, quantityToDecimal4 } from "./money.ts";

// biome-ignore lint/suspicious/noExplicitAny: Square JSON is untyped.
export type Json = Record<string, any>;
export type Row = Record<string, unknown>;

export const PLATFORM = "square";

/** RFC 3339 → TIMESTAMPTZ microseconds. */
export function ts(v: unknown): bigint | null {
  if (typeof v !== "string" || v === "") return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : BigInt(ms) * 1000n;
}

const s = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const strList = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
const upper = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v.toUpperCase() : null);

function sumMoney(items: Json[], pick: (x: Json) => Money | undefined): bigint {
  return items.reduce((acc, x) => acc + minor(pick(x)), 0n);
}

/** Money object for `amount` minor units in `currency` (to reuse the exact converter). */
const money = (amount: bigint, currency: string | null): bigint | null =>
  currency ? moneyToDecimal({ amount, currency }) : null;

// ------------------------------------------------------------------ order helpers

/** The order's currency: its total, else its location's currency. */
export function orderCurrency(order: Json, store?: StoreContext): string | null {
  return (
    upper(order.total_money?.currency) ??
    upper(arr(order.line_items)[0]?.base_price_money?.currency) ??
    upper(store?.locations.find((l) => l.id === order.location_id)?.currency) ??
    null
  );
}

/** Refunds counted as money returned: Square order refunds that are APPROVED or PENDING. */
export function refundedMinor(order: Json): bigint {
  return sumMoney(
    arr(order.refunds).filter((r) => r.status === "APPROVED" || r.status === "PENDING"),
    (r) => r.amount_money,
  );
}

/** Order lifecycle: Square state → commerce `order_status`. */
export function orderStatus(state: unknown): string {
  switch (state) {
    case "OPEN":
      return "open";
    case "COMPLETED":
      return "completed";
    case "CANCELED":
      return "cancelled";
    case "DRAFT":
      return "draft";
    default:
      return "other";
  }
}

/** commerce `order_status` values → Square states (for the SearchOrders state filter). */
export const STATUS_TO_STATE: Record<string, string> = {
  open: "OPEN",
  completed: "COMPLETED",
  cancelled: "CANCELED",
  draft: "DRAFT",
};

/**
 * Payment state derived from tenders and refunds (Square orders have no payment
 * status field). Card tenders count as paid once CAPTURED; other tender types
 * (cash, gift card, external …) count as paid when present.
 */
export function financialStatus(order: Json): string {
  const total = minor(order.total_money);
  const refunded = refundedMinor(order);
  if (total > 0n && refunded >= total) return "refunded";
  if (refunded > 0n) return "partially_refunded";
  if (order.state === "DRAFT") return "pending";
  const tenders = arr(order.tenders);
  const cardStatus = (t: Json) => (t.type === "CARD" ? (t.card_details?.status ?? "CAPTURED") : "CAPTURED");
  const captured = sumMoney(
    tenders.filter((t) => cardStatus(t) === "CAPTURED"),
    (t) => t.amount_money,
  );
  if (tenders.length > 0 && tenders.every((t) => ["VOIDED", "FAILED"].includes(cardStatus(t)))) return "voided";
  if (tenders.length === 0) {
    if (order.state === "CANCELED") return "voided";
    if (order.state === "COMPLETED" && total === 0n) return "paid";
    return "pending";
  }
  if (captured >= total) return "paid";
  if (tenders.some((t) => cardStatus(t) === "AUTHORIZED")) return captured > 0n ? "partially_paid" : "authorized";
  if (captured > 0n) return "partially_paid";
  return order.state === "CANCELED" ? "voided" : "other";
}

/**
 * Fulfillment state from `fulfillments[].state`. An order with no fulfillments
 * (a counter sale) is fulfilled when COMPLETED, cancelled when CANCELED.
 */
export function fulfillmentStatus(order: Json): string {
  const states = arr(order.fulfillments).map((f) => f.state as string);
  if (states.length === 0) {
    if (order.state === "COMPLETED") return "fulfilled";
    if (order.state === "CANCELED") return "cancelled";
    return "unfulfilled";
  }
  const done = states.filter((x) => x === "COMPLETED").length;
  const dead = states.filter((x) => x === "CANCELED" || x === "FAILED").length;
  if (done > 0 && done + dead === states.length) return "fulfilled";
  if (dead === states.length) return "cancelled";
  if (done > 0) return "partial";
  if (states.every((x) => ["PROPOSED", "RESERVED", "PREPARED"].includes(x))) return "unfulfilled";
  return "other";
}

const MARKETPLACE =
  /doordash|uber ?eats|grubhub|postmates|deliveroo|just ?eat|caviar|seamless|wolt|amazon|ebay|etsy|marketplace/i;
const POS = /point of sale|\bpos\b|register|terminal|kiosk|square for (restaurants|retail)|appointments|invoices/i;
const ONLINE = /online|e-?commerce|weebly|website|checkout|payment link|web ?store/i;

/**
 * Sales channel from the order's `source.name`, falling back to fulfillment type and
 * the location type (Square locations are PHYSICAL or MOBILE, i.e. point of sale).
 */
export function channel(order: Json, location?: SquareLocation): string {
  if (order.state === "DRAFT") return "draft_order";
  const src = s(order.source?.name);
  if (src) {
    if (MARKETPLACE.test(src)) return "marketplace";
    if (POS.test(src)) return "pos";
    if (ONLINE.test(src)) return "online";
    return "api";
  }
  const types = arr(order.fulfillments).map((f) => f.type);
  if (types.includes("SHIPMENT") || types.includes("DELIVERY") || types.includes("DIGITAL")) return "online";
  if (location?.type === "PHYSICAL" || location?.type === "MOBILE") return "pos";
  return "other";
}

/** Recipient of the first fulfillment that has one (pickup, shipment or delivery). */
function recipient(order: Json): Json | undefined {
  for (const f of arr(order.fulfillments)) {
    const r = f.shipment_details?.recipient ?? f.delivery_details?.recipient ?? f.pickup_details?.recipient;
    if (r) return r as Json;
  }
  return undefined;
}

/** Ship-to country: the first shipment/delivery recipient address. */
function shipCountry(order: Json): string | null {
  for (const f of arr(order.fulfillments)) {
    const c = f.shipment_details?.recipient?.address?.country ?? f.delivery_details?.recipient?.address?.country;
    if (typeof c === "string" && c) return c.toUpperCase();
  }
  return null;
}

/** Non-gratuity service charges, pre-tax (where Square records shipping and delivery fees). */
export function shippingMinor(order: Json): bigint | null {
  const charges = arr(order.service_charges).filter((c) => c.type !== "AUTO_GRATUITY");
  if (charges.length === 0) return 0n;
  return sumMoney(charges, (c) => c.applied_money ?? c.amount_money);
}

/** Per-unit price of a line: base price plus each modifier's price × its quantity. */
export function unitMinor(line: Json): bigint {
  let unit = minor(line.base_price_money);
  for (const m of arr(line.modifiers)) {
    const q = quantityToDecimal(m.quantity ?? "1") ?? 100000n;
    unit += (minor(m.base_price_money) * q) / 100000n;
  }
  return unit;
}

/** Line total excluding tax: Square's gross sales minus the line's (apportioned) discounts. */
export function lineTotalMinor(line: Json): bigint {
  return minor(line.gross_sales_money) - minor(line.total_discount_money);
}

// ------------------------------------------------------------------ commerce rows

export function commerceOrder(order: Json, store: StoreContext, includePii: boolean): Row {
  const currency = orderCurrency(order, store) ?? "USD";
  const location = store.locations.find((l) => l.id === order.location_id);
  const lines = arr(order.line_items);
  return {
    platform: PLATFORM,
    store_id: store.merchantId,
    order_id: order.id,
    order_number: s(order.reference_id),
    created_at: ts(order.created_at),
    updated_at: ts(order.updated_at),
    cancelled_at: order.state === "CANCELED" ? ts(order.closed_at ?? order.updated_at) : null,
    order_status: orderStatus(order.state),
    financial_status: financialStatus(order),
    fulfillment_status: fulfillmentStatus(order),
    raw_status: s(order.state),
    channel: channel(order, location),
    source_name: s(order.source?.name),
    currency,
    subtotal: money(
      sumMoney(lines, (l) => l.gross_sales_money),
      currency,
    ),
    discount_total: money(minor(order.total_discount_money), currency),
    shipping_total: money(shippingMinor(order) ?? 0n, currency),
    tax_total: money(minor(order.total_tax_money), currency),
    total: money(minor(order.total_money), currency),
    refunded_total: money(refundedMinor(order), currency),
    line_count: lines.length,
    customer_id: s(order.customer_id),
    customer_email: includePii ? s(recipient(order)?.email_address) : null,
    ship_country_code: shipCountry(order),
    url: null,
  };
}

/** Catalog lookups for line items: variation id → item id / sku. */
export type VariationInfo = Map<string, { itemId: string | null; sku: string | null }>;

export function commerceLines(order: Json, store: StoreContext, variations: VariationInfo): Row[] {
  const currency = orderCurrency(order, store) ?? "USD";
  return arr(order.line_items).map((line) => {
    const v = line.catalog_object_id ? variations.get(line.catalog_object_id) : undefined;
    return {
      platform: PLATFORM,
      store_id: store.merchantId,
      order_id: order.id,
      line_id: line.uid ?? "",
      product_id: v?.itemId ?? null,
      variant_id: s(line.catalog_object_id),
      sku: v?.sku ?? null,
      title: s(line.name),
      quantity: quantityToDecimal4(line.quantity) ?? 0n,
      unit_price: money(unitMinor(line), currency),
      discount_total: money(minor(line.total_discount_money), currency),
      tax_total: money(minor(line.total_tax_money), currency),
      line_total: money(lineTotalMinor(line), currency),
      currency,
      order_created_at: ts(order.created_at),
    };
  });
}

export function commerceRefund(refund: Json, store: StoreContext): Row {
  const currency = upper(refund.amount_money?.currency) ?? "USD";
  return {
    platform: PLATFORM,
    store_id: store.merchantId,
    refund_id: refund.id,
    order_id: s(refund.order_id),
    created_at: ts(refund.created_at),
    amount: money(minor(refund.amount_money), currency),
    currency,
    reason: s(refund.reason),
    raw_status: s(refund.status),
  };
}

/** One row per ITEM_VARIATION of a catalog ITEM. `inventory` maps variation id → units in stock. */
export function commerceProducts(item: Json, store: StoreContext, inventory: Map<string, bigint> | null): Row[] {
  const data = item.item_data ?? {};
  return arr(data.variations).map((variation) => {
    const vd = variation.item_variation_data ?? {};
    const price = vd.pricing_type === "VARIABLE_PRICING" ? null : vd.price_money;
    const tracked = vd.track_inventory === true;
    return {
      platform: PLATFORM,
      store_id: store.merchantId,
      product_id: item.id,
      variant_id: variation.id,
      sku: s(vd.sku),
      title: s(data.name) ?? item.id,
      variant_title: s(vd.name),
      status: item.is_deleted || data.is_archived ? "archived" : "active",
      vendor: null,
      product_type: s(data.product_type),
      price: moneyToDecimal(price),
      currency: upper(price?.currency),
      inventory_quantity: tracked && inventory ? (inventory.get(variation.id) ?? 0n) : null,
      created_at: ts(item.created_at),
      updated_at: ts(item.updated_at),
      url: null,
    };
  });
}

export function commerceCustomer(c: Json, store: StoreContext, includePii: boolean): Row {
  const name = [s(c.given_name), s(c.family_name)].filter(Boolean).join(" ");
  const unsub = c.preferences?.email_unsubscribed;
  return {
    platform: PLATFORM,
    store_id: store.merchantId,
    customer_id: c.id,
    email: includePii ? s(c.email_address) : null,
    full_name: includePii ? name || null : null,
    created_at: ts(c.created_at),
    updated_at: ts(c.updated_at),
    orders_count: null,
    total_spent: null,
    currency: null,
    country_code: upper(c.address?.country),
    // Square reports opt-outs, not affirmative consent for another marketing platform.
    accepts_marketing: unsub === true ? false : null,
  };
}

// ------------------------------------------------------------------ native rows

const amt = (m: Money | undefined) => moneyToDecimal(m);

export function nativeLocation(l: SquareLocation): Row {
  return {
    location_id: l.id,
    merchant_id: s(l.merchant_id),
    name: s(l.name),
    business_name: s(l.business_name),
    type: s(l.type),
    status: s(l.status),
    currency: upper(l.currency),
    country: upper(l.country),
    timezone: s(l.timezone),
    locality: s(l.address?.locality),
    region: s(l.address?.administrative_district_level_1),
    mcc: s(l.mcc),
    created_at: ts(l.created_at),
  };
}

export function nativeMerchant(m: Json): Row {
  return {
    merchant_id: m.id,
    business_name: s(m.business_name),
    country: upper(m.country),
    language_code: s(m.language_code),
    currency: upper(m.currency),
    status: s(m.status),
    main_location_id: s(m.main_location_id),
    created_at: ts(m.created_at),
  };
}

export function nativeOrder(order: Json, store: StoreContext): Row {
  const currency = orderCurrency(order, store);
  return {
    order_id: order.id,
    location_id: s(order.location_id),
    merchant_id: store.merchantId,
    state: s(order.state),
    reference_id: s(order.reference_id),
    source_name: s(order.source?.name),
    customer_id: s(order.customer_id),
    ticket_name: s(order.ticket_name),
    created_at: ts(order.created_at),
    updated_at: ts(order.updated_at),
    closed_at: ts(order.closed_at),
    currency,
    total_money: amt(order.total_money),
    total_tax_money: amt(order.total_tax_money),
    total_discount_money: amt(order.total_discount_money),
    total_tip_money: amt(order.total_tip_money),
    total_service_charge_money: amt(order.total_service_charge_money),
    refunded_money: money(refundedMinor(order), currency),
    line_item_count: arr(order.line_items).length,
    fulfillment_types: arr(order.fulfillments).map((f) => String(f.type ?? "")),
    fulfillment_states: arr(order.fulfillments).map((f) => String(f.state ?? "")),
    tender_types: arr(order.tenders).map((t) => String(t.type ?? "")),
    version: typeof order.version === "number" ? BigInt(order.version) : null,
  };
}

export function nativeLineItems(order: Json, store: StoreContext): Row[] {
  const currency = orderCurrency(order, store);
  return arr(order.line_items).map((line) => ({
    order_id: order.id,
    uid: line.uid ?? "",
    location_id: s(order.location_id),
    order_state: s(order.state),
    order_created_at: ts(order.created_at),
    catalog_object_id: s(line.catalog_object_id),
    name: s(line.name),
    variation_name: s(line.variation_name),
    item_type: s(line.item_type),
    quantity: quantityToDecimal(line.quantity),
    base_price_money: amt(line.base_price_money),
    modifier_names: arr(line.modifiers).map((m) => String(m.name ?? "")),
    gross_sales_money: amt(line.gross_sales_money),
    total_discount_money: amt(line.total_discount_money),
    total_tax_money: amt(line.total_tax_money),
    total_money: amt(line.total_money),
    currency: upper(line.base_price_money?.currency) ?? currency,
  }));
}

export function nativeRefund(r: Json): Row {
  return {
    refund_id: r.id,
    payment_id: s(r.payment_id),
    order_id: s(r.order_id),
    location_id: s(r.location_id),
    status: s(r.status),
    amount_money: amt(r.amount_money),
    app_fee_money: amt(r.app_fee_money),
    processing_fee_money: amt(
      arr(r.processing_fee).length
        ? {
            amount: sumMoney(arr(r.processing_fee), (f) => f.amount_money),
            currency: r.processing_fee[0]?.amount_money?.currency,
          }
        : undefined,
    ),
    currency: upper(r.amount_money?.currency),
    reason: s(r.reason),
    destination_type: s(r.destination_type),
    unlinked: typeof r.unlinked === "boolean" ? r.unlinked : false,
    created_at: ts(r.created_at),
    updated_at: ts(r.updated_at),
  };
}

export function nativeCatalogItems(item: Json): Row[] {
  const data = item.item_data ?? {};
  const categories = arr(data.categories)
    .map((c) => c.id as string)
    .filter(Boolean);
  if (categories.length === 0 && typeof data.category_id === "string") categories.push(data.category_id);
  return arr(data.variations).map((variation) => {
    const vd = variation.item_variation_data ?? {};
    return {
      item_id: item.id,
      variation_id: variation.id,
      item_name: s(data.name),
      variation_name: s(vd.name),
      sku: s(vd.sku),
      upc: s(vd.upc),
      pricing_type: s(vd.pricing_type),
      price_money: amt(vd.price_money),
      currency: upper(vd.price_money?.currency),
      track_inventory: typeof vd.track_inventory === "boolean" ? vd.track_inventory : null,
      sellable: typeof vd.sellable === "boolean" ? vd.sellable : null,
      stockable: typeof vd.stockable === "boolean" ? vd.stockable : null,
      product_type: s(data.product_type),
      category_ids: categories,
      is_archived: data.is_archived === true,
      present_at_all_locations: item.present_at_all_locations === true,
      item_version: typeof item.version === "number" ? BigInt(item.version) : null,
      created_at: ts(item.created_at),
      updated_at: ts(item.updated_at),
    };
  });
}

export function nativeInventoryCount(c: Json): Row {
  return {
    catalog_object_id: c.catalog_object_id,
    catalog_object_type: s(c.catalog_object_type),
    state: s(c.state),
    location_id: s(c.location_id),
    quantity: quantityToDecimal(c.quantity),
    calculated_at: ts(c.calculated_at),
  };
}

export function nativeCustomer(c: Json, includePii: boolean): Row {
  const pii = <T>(v: T) => (includePii ? v : null);
  return {
    customer_id: c.id,
    created_at: ts(c.created_at),
    updated_at: ts(c.updated_at),
    given_name: pii(s(c.given_name)),
    family_name: pii(s(c.family_name)),
    company_name: pii(s(c.company_name)),
    email_address: pii(s(c.email_address)),
    phone_number: pii(s(c.phone_number)),
    country_code: upper(c.address?.country),
    creation_source: s(c.creation_source),
    email_unsubscribed:
      typeof c.preferences?.email_unsubscribed === "boolean" ? c.preferences.email_unsubscribed : null,
    group_ids: strList(c.group_ids) ?? [],
    segment_ids: strList(c.segment_ids) ?? [],
    reference_id: s(c.reference_id),
  };
}
