/**
 * The `main` schema: Square-shaped tables that keep platform fields the commerce
 * vocabulary has no room for (locations, exact quantities, tender types, unlinked
 * refunds, per-location inventory states, …).
 */

import type { TableDescriptor } from "@query-farm/vgi";
import {
  nativeCatalogItems,
  nativeCustomer,
  nativeInventoryCount,
  nativeLineItems,
  nativeLocation,
  nativeMerchant,
  nativeOrder,
  nativeRefund,
} from "./map.ts";
import { catalogItemsPhase, customersPhase, refundsPhase, searchOrdersPhases } from "./plans.ts";
import { eqValues, rfc3339, timeRange } from "./pushdown.ts";
import { C, defineSquareTable, type TableSpec } from "./table.ts";

const PII_NOTE = "NULL unless the catalog was attached with include_pii true.";

const MERCHANT: TableSpec = {
  name: "merchants",
  schema: "main",
  title: "Merchant Profile",
  description: "The Square seller account the access token belongs to (one row).",
  category: "store",
  keywords: "merchant, seller, business, account, store id",
  docLlm:
    "One row describing the Square seller (GET /v2/merchants/me): merchant_id (the store_id of every commerce " +
    "table), business name, country, language, default currency, status and main location.",
  docMd: "## main.merchants\n\nThe seller account behind the access token. `merchant_id` is the commerce `store_id`.",
  pushdown: "none (single request).",
  columns: [
    C.str("merchant_id", "Square merchant id (the commerce store_id).", false),
    C.str("business_name", "Seller's business name."),
    C.str("country", "ISO country of the seller."),
    C.str("language_code", "Seller language, e.g. en-US."),
    C.str("currency", "Seller's default ISO 4217 currency."),
    C.str("status", "ACTIVE or INACTIVE."),
    C.str("main_location_id", "Id of the seller's main location."),
    C.time("created_at", "When the seller signed up (UTC)."),
  ],
  primaryKey: ["merchant_id"],
  examples: [
    {
      sql: "SELECT merchant_id, business_name, country, currency FROM square.main.merchants ORDER BY merchant_id",
      description: "Who the attached Square account belongs to",
    },
  ],
  plan: async () => [{ method: "GET", path: "/v2/merchants/me", rowsKey: "merchant" }],
  rows: async (items) => items.map(nativeMerchant),
};

const LOCATIONS: TableSpec = {
  name: "locations",
  schema: "main",
  title: "Seller Locations",
  description: "The seller's Square locations: stores, kiosks and mobile points of sale.",
  category: "store",
  keywords: "locations, stores, outlets, point of sale, timezone, currency",
  docLlm:
    "One row per Square location (GET /v2/locations): id, name, type (PHYSICAL or MOBILE), status, currency, " +
    "country, timezone, city/region, MCC and creation time. Orders are searched per location. Join to merchants " +
    "on merchant_id = merchants.merchant_id.",
  docMd: "## main.locations\n\nEvery location of the seller, with its currency and timezone.",
  pushdown: "none (single request; the list is small).",
  columns: [
    C.str("location_id", "Square location id.", false),
    C.str("merchant_id", "Seller account that owns the location (merchants.merchant_id)."),
    C.str("name", "Location name."),
    C.str("business_name", "Customer-facing business name."),
    C.str("type", "PHYSICAL or MOBILE."),
    C.str("status", "ACTIVE or INACTIVE."),
    C.str("currency", "ISO 4217 currency the location sells in."),
    C.str("country", "ISO country of the location."),
    C.str("timezone", "IANA timezone, e.g. America/New_York."),
    C.str("locality", "City of the location address."),
    C.str("region", "State / province of the location address."),
    C.str("mcc", "Merchant category code."),
    C.time("created_at", "When the location was created (UTC)."),
  ],
  primaryKey: ["location_id"],
  foreignKeys: [{ columns: ["merchant_id"], table: "merchants", refColumns: ["merchant_id"] }],
  examples: [
    {
      sql: "SELECT currency, count(*) AS locations FROM square.main.locations WHERE status = 'ACTIVE' GROUP BY currency ORDER BY currency",
      description: "Active locations per selling currency",
    },
  ],
  plan: async () => [{ method: "GET", path: "/v2/locations", rowsKey: "locations" }],
  rows: async (items) => items.map((l) => nativeLocation(l as never)),
};

const ORDERS: TableSpec = {
  name: "orders",
  schema: "main",
  title: "Square Orders",
  description: "Square orders with native fields: location, state, source, tip and service-charge totals, tenders.",
  category: "orders",
  keywords: "orders, sales, tips, service charges, tenders, locations, square orders api",
  docLlm:
    "One row per Square order (SearchOrders over every location) with Square's own fields: location_id, state " +
    "(OPEN, COMPLETED, CANCELED, DRAFT), source_name, customer_id, ticket_name, created/updated/closed times, " +
    "money totals as `DECIMAL(18,4)` (total, tax, discount, tip, service charge, refunded), fulfillment types and " +
    "states, tender types and the order version. Join to locations on location_id = locations.location_id, to " +
    "merchants on merchant_id = merchants.merchant_id, and to order_line_items on order_id. Prefer commerce.orders " +
    "for cross-platform analysis.",
  docMd: "## main.orders\n\nSquare orders with location, tip, service-charge and tender detail.",
  pushdown:
    "created_at, else updated_at, else closed_at ranges become the date_time_filter; state, location_id, " +
    "customer_id and source_name = / IN become the state, location, customer and source filters.",
  columns: [
    C.str("order_id", "Square order id.", false),
    C.str("location_id", "Location the order belongs to."),
    C.str("merchant_id", "Seller account the order belongs to (merchants.merchant_id)."),
    C.str("state", "OPEN, COMPLETED, CANCELED or DRAFT."),
    C.str("reference_id", "Seller-supplied reference."),
    C.str("source_name", "Order source (POS, Square Online, app name …)."),
    C.str("customer_id", "Linked customer id."),
    C.str("ticket_name", "Open-ticket name."),
    C.time("created_at", "When the order was created (UTC)."),
    C.time("updated_at", "When the order was last updated (UTC)."),
    C.time("closed_at", "When the order reached COMPLETED or CANCELED (UTC)."),
    C.str("currency", "ISO 4217 currency of the money columns."),
    C.money("total_money", "Total charged, in the order currency (Square total_money)."),
    C.money("total_tax_money", "Total tax, in the order currency."),
    C.money("total_discount_money", "Total discounts, in the order currency."),
    C.money("total_tip_money", "Total tips, in the order currency."),
    C.money("total_service_charge_money", "Total service charges (incl. tax on them)."),
    C.money("refunded_money", "Sum of APPROVED + PENDING refunds on the order, in the order currency."),
    C.int("line_item_count", "Number of line items."),
    C.strList("fulfillment_types", "Fulfillment types (PICKUP, SHIPMENT, DELIVERY, DIGITAL …)."),
    C.strList("fulfillment_states", "Fulfillment states, aligned with fulfillment_types."),
    C.strList("tender_types", "Tender types (CARD, CASH, SQUARE_GIFT_CARD, EXTERNAL …)."),
    C.big("version", "Count of updates: the order version Square increments on each change."),
  ],
  primaryKey: ["order_id"],
  foreignKeys: [
    { columns: ["location_id"], table: "locations", refColumns: ["location_id"] },
    { columns: ["merchant_id"], table: "merchants", refColumns: ["merchant_id"] },
  ],
  examples: [
    {
      sql:
        "SELECT location_id, currency, sum(total_tip_money) AS tips FROM square.main.orders " +
        "WHERE state = 'COMPLETED' AND created_at >= TIMESTAMPTZ '2026-01-01' GROUP BY ALL ORDER BY tips DESC",
      description: "Tips per location for completed orders since 2026",
    },
  ],
  plan: (ctx) =>
    searchOrdersPhases(ctx, {
      created: "created_at",
      updated: "updated_at",
      closed: "closed_at",
      status: {
        column: "state",
        toState: (v) => (["OPEN", "COMPLETED", "CANCELED", "DRAFT"].includes(v) ? v : undefined),
      },
      location: "location_id",
      customer: "customer_id",
      source: "source_name",
    }),
  rows: async (orders, ctx) => {
    const store = await ctx.store();
    return orders.map((o) => nativeOrder(o, store));
  },
};

const LINE_ITEMS: TableSpec = {
  name: "order_line_items",
  schema: "main",
  title: "Square Order Line Items",
  description: "Square order line items with exact decimal quantities, modifiers and Square's own totals.",
  category: "orders",
  keywords: "line items, quantity, modifiers, gross sales, items sold",
  docLlm:
    "One row per Square order line item: catalog_object_id (variation), name, variation_name, item_type, exact " +
    "`DECIMAL(18,5)` quantity, base price, modifier names, gross sales, discount, tax and Square's tax-inclusive " +
    "total_money, plus the parent order's state, location and created_at. Join to orders on order_id = " +
    "orders.order_id and to locations on location_id = locations.location_id.",
  docMd: "## main.order_line_items\n\nLine items with exact quantities and Square's tax-inclusive `total_money`.",
  pushdown:
    "order_created_at ranges become the created_at date_time_filter; order_state and location_id = / IN become " +
    "the state and location filters.",
  columns: [
    C.str("order_id", "Parent order id.", false),
    C.str("uid", "Line item uid, unique within the order.", false),
    C.str("location_id", "Location of the parent order."),
    C.str("order_state", "State of the parent order."),
    C.time("order_created_at", "When the parent order was created (UTC)."),
    C.str("catalog_object_id", "Catalog ITEM_VARIATION id, NULL for custom-amount lines."),
    C.str("name", "Line item name."),
    C.str("variation_name", "Catalog variation sold, e.g. 'Large'."),
    C.str("item_type", "ITEM, CUSTOM_AMOUNT or GIFT_CARD."),
    C.qty("quantity", "Exact quantity (up to five decimals)."),
    C.money("base_price_money", "Base price per unit, before modifiers."),
    C.strList("modifier_names", "Names of the applied modifiers."),
    C.money("gross_sales_money", "Quantity × (base price + modifiers)."),
    C.money("total_discount_money", "Discounts applied to the line, in the line currency."),
    C.money("total_tax_money", "Taxes applied to the line, in the line currency."),
    C.money("total_money", "Square line total in the line currency: gross − discounts + additive tax."),
    C.str("currency", "ISO 4217 currency of the money columns."),
  ],
  primaryKey: ["order_id", "uid"],
  foreignKeys: [
    { columns: ["order_id"], table: "orders", refColumns: ["order_id"] },
    { columns: ["location_id"], table: "locations", refColumns: ["location_id"] },
  ],
  examples: [
    {
      sql:
        "SELECT name, variation_name, sum(quantity) AS qty FROM square.main.order_line_items " +
        "WHERE order_state = 'COMPLETED' GROUP BY ALL ORDER BY qty DESC LIMIT 10",
      description: "Best-selling variations by exact quantity",
    },
  ],
  plan: (ctx) =>
    searchOrdersPhases(ctx, {
      created: "order_created_at",
      status: {
        column: "order_state",
        toState: (v) => (["OPEN", "COMPLETED", "CANCELED", "DRAFT"].includes(v) ? v : undefined),
      },
      location: "location_id",
    }),
  rows: async (orders, ctx) => {
    const store = await ctx.store();
    return orders.flatMap((o) => nativeLineItems(o, store));
  },
};

const REFUNDS: TableSpec = {
  name: "refunds",
  schema: "main",
  title: "Payment Refunds",
  description: "Every Square payment refund, including unlinked refunds, with fees and destination.",
  category: "refunds",
  keywords: "refunds, payment refunds, unlinked refunds, processing fees, app fees",
  docLlm:
    "One row per Square payment refund (ListPaymentRefunds): payment_id, order_id (NULL for unlinked refunds), " +
    "location_id, status (PENDING, COMPLETED, REJECTED, FAILED), amount, app fee, processing fee, reason, " +
    "destination type and created/updated times. Join to locations on location_id = locations.location_id and " +
    "to orders on order_id = orders.order_id (NULL for unlinked refunds).",
  docMd: "## main.refunds\n\nAll payment refunds, unlinked ones included.",
  pushdown:
    "created_at and updated_at ranges become begin_time/end_time and updated_at_begin_time/updated_at_end_time " +
    "(begin_time always sent); status = 'X' and location_id = 'X' become query parameters.",
  columns: [
    C.str("refund_id", "Square payment refund id.", false),
    C.str("payment_id", "Refunded payment id."),
    C.str("order_id", "Order of the refunded payment; NULL for unlinked refunds."),
    C.str("location_id", "Location of the refund."),
    C.str("status", "PENDING, COMPLETED, REJECTED or FAILED."),
    C.money("amount_money", "Refunded amount, in the refund currency."),
    C.money("app_fee_money", "Application fee returned with the refund, in the refund currency."),
    C.money(
      "processing_fee_money",
      "Sum of Square processing fees on the refund, in the refund currency (negative = returned to the seller).",
    ),
    C.str("currency", "ISO 4217 currency of the money columns."),
    C.str("reason", "Refund reason."),
    C.str("destination_type", "Where the money went (CARD, CASH, EXTERNAL …)."),
    C.bool("unlinked", "TRUE when the refund is not tied to a payment."),
    C.time("created_at", "When the refund was requested (UTC)."),
    C.time("updated_at", "When the refund was last updated (UTC)."),
  ],
  primaryKey: ["refund_id"],
  foreignKeys: [{ columns: ["location_id"], table: "locations", refColumns: ["location_id"] }],
  examples: [
    {
      sql:
        "SELECT status, currency, count(*) AS n, sum(amount_money) AS refunded FROM square.main.refunds " +
        "WHERE created_at >= TIMESTAMPTZ '2025-01-01' GROUP BY ALL ORDER BY ALL",
      description: "Refunds by status and currency since 2025",
    },
  ],
  plan: async (ctx) => [
    refundsPhase(ctx, { created: "created_at", updated: "updated_at", status: "status", location: "location_id" }),
  ],
  rows: async (items) => items.map(nativeRefund),
};

const CATALOG_ITEMS: TableSpec = {
  name: "catalog_items",
  schema: "main",
  title: "Catalog Item Variations",
  description: "Square catalog items flattened to one row per variation, with pricing and inventory flags.",
  category: "catalog",
  keywords: "catalog, items, variations, sku, upc, price, categories",
  docLlm:
    "One row per Square ITEM_VARIATION with its parent ITEM: names, SKU, UPC, pricing type, price, inventory " +
    "tracking / sellable / stockable flags, product type, category ids, archived flag, version and timestamps.",
  docMd: "## main.catalog_items\n\nCatalog items, one row per variation.",
  pushdown: "updated_at lower bounds become SearchCatalogObjects begin_time.",
  columns: [
    C.str("item_id", "Catalog ITEM id.", false),
    C.str("variation_id", "Catalog ITEM_VARIATION id.", false),
    C.str("item_name", "Name of the parent catalog item, e.g. 'Latte'."),
    C.str("variation_name", "Name of this variation within the item, e.g. 'Large'."),
    C.str("sku", "Stock-keeping unit code the seller assigned to the variation."),
    C.str("upc", "UPC / barcode."),
    C.str("pricing_type", "FIXED_PRICING or VARIABLE_PRICING."),
    C.money("price_money", "Price (fixed pricing only)."),
    C.str("currency", "ISO 4217 currency of the price."),
    C.bool("track_inventory", "Whether inventory is tracked."),
    C.bool("sellable", "Whether the variation can be sold."),
    C.bool("stockable", "Whether the variation can be stocked."),
    C.str("product_type", "Square product_type of the item."),
    C.strList("category_ids", "Catalog CATEGORY ids of the item."),
    C.bool("is_archived", "Whether the item is archived."),
    C.bool("present_at_all_locations", "Whether the item is available at every location."),
    C.big("item_version", "Catalog version number of the item (a Unix-millisecond-based counter)."),
    C.time("created_at", "When the item was created (UTC)."),
    C.time("updated_at", "When the item was last updated (UTC)."),
  ],
  primaryKey: ["variation_id"],
  examples: [
    {
      sql:
        "SELECT pricing_type, currency, count(*) AS variations, avg(price_money) AS avg_price FROM square.main.catalog_items " +
        "WHERE NOT is_archived GROUP BY ALL ORDER BY ALL",
      description: "Variation counts and average price per pricing type",
    },
  ],
  plan: async (ctx) => [catalogItemsPhase(ctx, "updated_at")],
  rows: async (items) => items.flatMap(nativeCatalogItems),
};

const INVENTORY: TableSpec = {
  name: "inventory_counts",
  schema: "main",
  title: "Stock Levels by Location",
  description: "Square inventory counts per catalog object, location and state (IN_STOCK, SOLD, WASTE …).",
  category: "catalog",
  keywords: "inventory, stock, counts, in stock, locations, warehouse",
  docLlm:
    "One row per Square inventory count (Inventory API batch-retrieve counts): catalog_object_id (usually a " +
    "variation id), location_id, state (IN_STOCK, SOLD, WASTE, RETURNED_BY_CUSTOMER …), exact `DECIMAL(18,5)` " +
    "quantity and calculated_at. Join to catalog_items on variation_id = catalog_object_id and to locations on location_id = locations.location_id.",
  docMd: "## main.inventory_counts\n\nInventory per object, location and state.",
  pushdown:
    "catalog_object_id, location_id and state = / IN become catalog_object_ids, location_ids and states; " +
    "calculated_at lower bounds become updated_after.",
  columns: [
    C.str("catalog_object_id", "Counted catalog object (usually an ITEM_VARIATION).", false),
    C.str("catalog_object_type", "Type of the counted object."),
    C.str("state", "Inventory state, e.g. IN_STOCK, SOLD or WASTE.", false),
    C.str("location_id", "Location holding the stock (locations.location_id).", false),
    C.qty("quantity", "Exact quantity in this state."),
    C.time("calculated_at", "When Square last calculated the count (UTC)."),
  ],
  primaryKey: ["catalog_object_id", "location_id", "state"],
  foreignKeys: [{ columns: ["location_id"], table: "locations", refColumns: ["location_id"] }],
  examples: [
    {
      sql:
        "SELECT location_id, sum(quantity) AS units FROM square.main.inventory_counts WHERE state = 'IN_STOCK' " +
        "GROUP BY location_id ORDER BY units DESC",
      description: "Units in stock per location",
    },
  ],
  plan: async (ctx) => {
    const body: Record<string, unknown> = { limit: 1000 };
    const ids = eqValues(ctx.constraints, "catalog_object_id");
    if (ids) body.catalog_object_ids = ids;
    const locations = eqValues(ctx.constraints, "location_id");
    if (locations) body.location_ids = locations;
    const states = eqValues(ctx.constraints, "state");
    if (states) body.states = states;
    const { start } = timeRange(ctx.constraints, "calculated_at");
    if (start !== undefined) body.updated_after = rfc3339(Math.max(start, 0));
    return [{ method: "POST", path: "/v2/inventory/counts/batch-retrieve", rowsKey: "counts", body }];
  },
  rows: async (items) => items.map(nativeInventoryCount),
};

const CUSTOMERS: TableSpec = {
  name: "customers",
  schema: "main",
  title: "Customer Profiles",
  description: "Square customer profiles with names, contact details (PII-gated), groups and segments.",
  category: "customers",
  keywords: "customers, profiles, groups, segments, marketing preferences, crm",
  docLlm:
    "One row per Square customer profile (SearchCustomers): given/family/company name, email and phone (PII: NULL " +
    "unless attached with include_pii true), address country, creation source, email_unsubscribed, group and " +
    "segment ids, reference id and created/updated times.",
  docMd: "## main.customers\n\nCustomer profiles. Names and contact details need `include_pii true`.",
  pushdown: "created_at and updated_at ranges become the SearchCustomers created_at / updated_at filters.",
  columns: [
    C.str("customer_id", "Square customer id.", false),
    C.time("created_at", "When the profile was created (UTC)."),
    C.time("updated_at", "When the profile was last updated (UTC)."),
    C.str("given_name", `Given name. ${PII_NOTE}`),
    C.str("family_name", `Family name. ${PII_NOTE}`),
    C.str("company_name", `Company name. ${PII_NOTE}`),
    C.str("email_address", `Email address. ${PII_NOTE}`),
    C.str("phone_number", `Phone number. ${PII_NOTE}`),
    C.str("country_code", "ISO country of the profile address."),
    C.str("creation_source", "How the profile was created (DIRECTORY, THIRD_PARTY, ONLINE_STORE …)."),
    C.bool("email_unsubscribed", "Whether the customer unsubscribed from marketing email."),
    C.strList("group_ids", "Customer group ids."),
    C.strList("segment_ids", "Customer segment ids."),
    C.str("reference_id", "Seller-supplied reference."),
  ],
  primaryKey: ["customer_id"],
  examples: [
    {
      sql:
        "SELECT creation_source, count(*) AS customers FROM square.main.customers " +
        "WHERE created_at >= TIMESTAMPTZ '2025-01-01' GROUP BY creation_source ORDER BY customers DESC",
      description: "New customer profiles per creation source since 2025",
    },
  ],
  plan: async (ctx) => [customersPhase(ctx, "created_at", "updated_at")],
  rows: async (items, ctx) => items.map((c) => nativeCustomer(c, ctx.includePii)),
};

export const NATIVE_SPECS = [MERCHANT, LOCATIONS, ORDERS, LINE_ITEMS, REFUNDS, CATALOG_ITEMS, INVENTORY, CUSTOMERS];
export const NATIVE_TABLES: TableDescriptor[] = NATIVE_SPECS.map(defineSquareTable);
