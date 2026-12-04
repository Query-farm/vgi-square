/**
 * The `commerce` schema: the shared commerce vocabulary (COMMERCE-VOCABULARY.md),
 * identical column names, types, order and nullability across the shopify, square,
 * bigcommerce, woocommerce and amazon workers, so ATTACHes UNION ALL BY NAME.
 */

import type { TableDescriptor } from "@query-farm/vgi";
import {
  commerceCustomer,
  commerceLines,
  commerceOrder,
  commerceProducts,
  commerceRefund,
  type Json,
  STATUS_TO_STATE,
} from "./map.ts";
import {
  catalogItemsPhase,
  customersPhase,
  inventoryInStock,
  refundsPhase,
  searchOrdersPhases,
  variationInfo,
} from "./plans.ts";
import { C, defineSquareTable, type TableSpec } from "./table.ts";

const PLATFORM_DOC = "Platform slug, always 'square'.";
const STORE_DOC = "Square merchant id: identifies the seller account so several ATTACHes can be unioned.";
const PII_NOTE = "NULL unless the catalog was attached with include_pii true.";

const ORDERS: TableSpec = {
  name: "orders",
  schema: "commerce",
  title: "Commerce Orders",
  description: "Square orders in the shared commerce vocabulary: one row per order across every location.",
  category: "orders",
  keywords: "orders, sales, revenue, commerce vocabulary, financial status, fulfillment, channel, pos, online",
  docLlm:
    "One row per Square order (SearchOrders across all of the seller's locations) in the cross-platform commerce " +
    "shape, so it UNIONs BY NAME with shopify/bigcommerce/woocommerce/amazon commerce.orders. Money is " +
    "`DECIMAL(18,4)` in the order currency, converted exactly from Square minor units. order_status: open, " +
    "completed, cancelled, draft. financial_status is derived from tenders and refunds (pending, authorized, paid, " +
    "partially_paid, partially_refunded, refunded, voided). channel comes from the order source name (pos, online, " +
    "marketplace, api, draft_order) with the location type as fallback. subtotal = sum of line gross sales " +
    "(pre-discount, pre-tax); shipping_total = non-gratuity service charges; total = Square total_money; " +
    "refunded_total = APPROVED + PENDING order refunds. customer_email is PII.",
  docMd:
    "## commerce.orders\n\nSquare orders in the shared commerce vocabulary.\n\n" +
    "- `subtotal` = Σ line `gross_sales_money` (before discounts and tax)\n" +
    "- `shipping_total` = non-gratuity service charges (where Square records shipping/delivery fees)\n" +
    "- `total` = Square `total_money`; `refunded_total` = APPROVED + PENDING refunds\n" +
    "- `customer_email` needs `include_pii true` on ATTACH",
  pushdown:
    "created_at (else updated_at) ranges become the SearchOrders date_time_filter (sorted on the same field); " +
    "order_status = / IN becomes the state_filter; customer_id = / IN becomes the customer_filter.",
  columns: [
    C.str("platform", PLATFORM_DOC, false),
    C.str("store_id", STORE_DOC, false),
    C.str("order_id", "Square order id.", false),
    C.str("order_number", "Seller-facing reference (Square reference_id); NULL when unset."),
    C.time("created_at", "When the order was created (UTC).", false),
    C.time("updated_at", "When the order was last updated (UTC)."),
    C.time("cancelled_at", "When a CANCELED order was closed (Square closed_at); NULL otherwise."),
    C.str("order_status", "Lifecycle: open, completed, cancelled, draft or other.", false),
    C.str(
      "financial_status",
      "Payment state from tenders and refunds: pending, authorized, paid, partially_paid, partially_refunded, refunded, voided, other.",
    ),
    C.str(
      "fulfillment_status",
      "unfulfilled, partial, fulfilled, cancelled or other (counter sales are fulfilled when completed).",
    ),
    C.str("raw_status", "Square order state: OPEN, COMPLETED, CANCELED or DRAFT."),
    C.str("channel", "online, pos, marketplace, draft_order, api or other (from source_name, then location type)."),
    C.str("source_name", "Square order source name (e.g. 'Square Point of Sale', 'Square Online', an app name)."),
    C.str("currency", "ISO 4217 currency of every money column in the row.", false),
    C.money("subtotal", "Sum of line gross sales: quantity × (base price + modifiers), before discounts and tax."),
    C.money("discount_total", "All discounts on the order (Square total_discount_money)."),
    C.money(
      "shipping_total",
      "Non-gratuity service charges before tax (Square records shipping and delivery fees as service charges).",
    ),
    C.money("tax_total", "All taxes on the order (Square total_tax_money)."),
    C.money("total", "What the customer was charged at order time, before refunds (Square total_money).", false),
    C.money("refunded_total", "Sum of APPROVED and PENDING refunds recorded on the order, in the order currency."),
    C.int("line_count", "Number of line items."),
    C.str("customer_id", "Square customer id, when the order is linked to a customer."),
    C.str("customer_email", `Fulfillment recipient email. ${PII_NOTE}`),
    C.str("ship_country_code", "ISO country of the first shipment or delivery recipient."),
    C.str("url", "Always NULL: Square has no stable per-order dashboard URL in the API."),
  ],
  primaryKey: ["order_id"],
  examples: [
    {
      sql:
        "SELECT channel, currency, count(*) AS orders, sum(total) AS gross FROM square.commerce.orders " +
        "WHERE created_at >= TIMESTAMPTZ '2026-01-01' AND order_status = 'completed' GROUP BY ALL ORDER BY gross DESC",
      description: "Completed-order revenue per channel and currency since 2026",
    },
    {
      sql:
        "SELECT order_id, total, refunded_total, financial_status FROM square.commerce.orders " +
        "WHERE financial_status IN ('refunded', 'partially_refunded') ORDER BY refunded_total DESC LIMIT 10",
      description: "Orders with the largest refunds",
    },
  ],
  plan: (ctx) =>
    searchOrdersPhases(ctx, {
      created: "created_at",
      updated: "updated_at",
      status: { column: "order_status", toState: (v) => STATUS_TO_STATE[v] },
      customer: "customer_id",
    }),
  rows: async (orders, ctx) => {
    const store = await ctx.store();
    return orders.map((o) => commerceOrder(o, store, ctx.includePii));
  },
};

const ORDER_LINES: TableSpec = {
  name: "order_lines",
  schema: "commerce",
  title: "Commerce Order Lines",
  description: "Square order line items in the shared commerce vocabulary: one row per line of every order.",
  category: "orders",
  keywords: "order lines, line items, units sold, sku, product sales, commerce vocabulary",
  docLlm:
    "One row per Square order line item in the cross-platform commerce shape. variant_id is the Square " +
    "ITEM_VARIATION id (catalog_object_id); product_id (the ITEM id) and sku are looked up in the catalog only when " +
    "selected or filtered. unit_price = base price + modifier prices per unit. line_total = gross sales − " +
    "line discounts, EXCLUDING tax, so per order sum(line_total) = orders.subtotal − orders.discount_total. " +
    "quantity is the exact Square quantity as `DECIMAL(18,4)` (by-weight sales keep their fraction; a rare " +
    "fifth decimal digit is rounded). Filter on order_created_at to push the date range down.",
  docMd:
    "## commerce.order_lines\n\nOne row per order line item.\n\n" +
    "- `line_total` excludes tax: `sum(line_total) = subtotal − discount_total` per order\n" +
    "- `quantity` is exact `DECIMAL(18,4)`, fractional for by-weight sales\n" +
    "- `product_id` / `sku` cost one catalog lookup per page, only when selected",
  pushdown:
    "order_created_at ranges become the SearchOrders created_at date_time_filter; product_id and sku are fetched " +
    "(catalog batch-retrieve) only when selected or filtered.",
  columns: [
    C.str("platform", PLATFORM_DOC, false),
    C.str("store_id", STORE_DOC, false),
    C.str("order_id", "Square order id.", false),
    C.str("line_id", "Line item uid, unique within the order.", false),
    C.str("product_id", "Square catalog ITEM id of the variation sold; NULL for ad-hoc (custom amount) lines."),
    C.str("variant_id", "Square catalog ITEM_VARIATION id (catalog_object_id)."),
    C.str("sku", "Variation SKU from the catalog."),
    C.str("title", "Line item name."),
    C.qty4("quantity", "Units sold, exact (fractional for by-weight sales, e.g. 1.5 kg).", false),
    C.money("unit_price", "Per-unit price: base price plus modifier prices."),
    C.money(
      "discount_total",
      "Discounts applied to the line in the order currency, including its share of order-level discounts.",
    ),
    C.money("tax_total", "Taxes applied to the line, in the order currency."),
    C.money("line_total", "Gross sales minus line discounts in the order currency, excluding tax."),
    C.str("currency", "ISO 4217 currency of the money columns.", false),
    C.time("order_created_at", "When the parent order was created (UTC); filter on it to push dates down.", false),
  ],
  primaryKey: ["order_id", "line_id"],
  foreignKeys: [{ columns: ["order_id"], table: "orders", refColumns: ["order_id"] }],
  examples: [
    {
      sql:
        "SELECT title, sum(quantity) AS units, sum(line_total) AS net FROM square.commerce.order_lines " +
        "WHERE order_created_at >= TIMESTAMPTZ '2026-01-01' GROUP BY title ORDER BY net DESC LIMIT 10",
      description: "Top ten products by net line sales since 2026",
    },
    {
      sql:
        "SELECT o.order_id, o.subtotal - o.discount_total AS expected, sum(l.line_total) AS lines " +
        "FROM square.commerce.orders o JOIN square.commerce.order_lines l USING (order_id) GROUP BY ALL ORDER BY o.order_id",
      description: "Reconcile line totals with each order's discounted subtotal",
    },
  ],
  plan: (ctx) => searchOrdersPhases(ctx, { created: "order_created_at" }),
  rows: async (orders, ctx) => {
    const store = await ctx.store();
    let info = new Map<string, { itemId: string | null; sku: string | null }>();
    if (ctx.needed.has("product_id") || ctx.needed.has("sku")) {
      const ids = orders.flatMap((o) =>
        ((o.line_items as Json[] | undefined) ?? []).map((l) => l.catalog_object_id).filter(Boolean),
      );
      if (ids.length) info = await variationInfo(ctx, ids);
    }
    return orders.flatMap((o) => commerceLines(o, store, info));
  },
};

const REFUNDS: TableSpec = {
  name: "refunds",
  schema: "commerce",
  title: "Commerce Refunds",
  description: "Every Square payment refund, including unlinked ones, in the shared commerce vocabulary.",
  category: "refunds",
  keywords: "refunds, returns, refunded amount, commerce vocabulary, payment refunds",
  docLlm:
    "One row per Square payment refund (ListPaymentRefunds) in the cross-platform commerce shape. raw_status " +
    "is the Square refund status (PENDING, COMPLETED, REJECTED, FAILED). order_id is NULL for unlinked refunds " +
    "(money returned without a payment). amount is `DECIMAL(18,4)` in the refund currency.",
  docMd: "## commerce.refunds\n\nEvery Square payment refund; `order_id` is NULL for unlinked refunds.",
  pushdown:
    "created_at ranges become begin_time / end_time (begin_time is always sent, since Square defaults it to one " +
    "year ago); raw_status = 'X' becomes the status parameter.",
  columns: [
    C.str("platform", PLATFORM_DOC, false),
    C.str("store_id", STORE_DOC, false),
    C.str("refund_id", "Square payment refund id.", false),
    C.str("order_id", "Square order the refunded payment belongs to; NULL for unlinked refunds."),
    C.time("created_at", "When the refund was requested (UTC).", false),
    C.money("amount", "Refunded amount in the refund currency.", false),
    C.str("currency", "ISO 4217 currency of amount.", false),
    C.str("reason", "Reason given for the refund."),
    C.str("raw_status", "Square refund status: PENDING, COMPLETED, REJECTED or FAILED."),
  ],
  primaryKey: ["refund_id"],
  examples: [
    {
      sql:
        "SELECT currency, raw_status, count(*) AS refunds, sum(amount) AS refunded FROM square.commerce.refunds " +
        "WHERE created_at >= TIMESTAMPTZ '2026-01-01' GROUP BY ALL ORDER BY ALL",
      description: "Refund counts and amounts by currency and status since 2026",
    },
  ],
  plan: async (ctx) => [refundsPhase(ctx, { created: "created_at", status: "raw_status" })],
  rows: async (refunds, ctx) => {
    const store = await ctx.store();
    return refunds.map((r) => commerceRefund(r, store));
  },
};

const PRODUCTS: TableSpec = {
  name: "products",
  schema: "commerce",
  title: "Commerce Products",
  description: "Square catalog item variations in the shared commerce vocabulary: one row per sellable variation.",
  category: "catalog",
  keywords: "products, catalog, variants, sku, price, inventory, stock, commerce vocabulary",
  docLlm:
    "One row per Square ITEM_VARIATION (product_id = ITEM id, variant_id = variation id) in the cross-platform " +
    "commerce shape. status is archived for archived items, else active. price is NULL for variable-priced " +
    "variations. inventory_quantity = IN_STOCK units summed across locations from the Inventory API batch counts, " +
    "NULL when the variation does not track inventory; it costs one inventory call per page and is only fetched " +
    "when selected. vendor and url are always NULL.",
  docMd:
    "## commerce.products\n\nOne row per catalog item variation. `inventory_quantity` sums IN_STOCK counts across " +
    "locations (NULL when not tracked) and is fetched only when selected.",
  pushdown:
    "updated_at lower bounds become SearchCatalogObjects begin_time; inventory_quantity is fetched only when selected.",
  columns: [
    C.str("platform", PLATFORM_DOC, false),
    C.str("store_id", STORE_DOC, false),
    C.str("product_id", "Square catalog ITEM id.", false),
    C.str("variant_id", "Square catalog ITEM_VARIATION id.", false),
    C.str("sku", "Variation SKU."),
    C.str("title", "Item name.", false),
    C.str("variant_title", "Variation name (e.g. 'Large')."),
    C.str("status", "active or archived.", false),
    C.str("vendor", "Always NULL: Square items carry vendor ids only per variation, not a vendor name."),
    C.str("product_type", "Square item product_type (REGULAR, FOOD_AND_BEV, APPOINTMENTS_SERVICE, …)."),
    C.money("price", "Variation price in the currency column; NULL for variable pricing."),
    C.str("currency", "ISO 4217 currency of price."),
    C.big(
      "inventory_quantity",
      "Count of IN_STOCK units summed across all locations; NULL when inventory is not tracked.",
    ),
    C.time("created_at", "When the item was created (UTC)."),
    C.time("updated_at", "When the item (or one of its variations) was last updated (UTC)."),
    C.str("url", "Always NULL: no stable public item URL in the Catalog API."),
  ],
  primaryKey: ["variant_id"],
  examples: [
    {
      sql:
        "SELECT title, variant_title, sku, price, currency, inventory_quantity FROM square.commerce.products " +
        "WHERE status = 'active' AND inventory_quantity < 10 ORDER BY inventory_quantity",
      description: "Active variations running low on stock",
    },
  ],
  plan: async (ctx) => [catalogItemsPhase(ctx, "updated_at")],
  rows: async (items, ctx) => {
    const store = await ctx.store();
    let inventory: Map<string, bigint> | null = null;
    if (ctx.needed.has("inventory_quantity")) {
      const tracked = items.flatMap((i) =>
        ((i.item_data?.variations as Json[] | undefined) ?? [])
          .filter((v) => v.item_variation_data?.track_inventory === true)
          .map((v) => v.id as string),
      );
      inventory = tracked.length ? await inventoryInStock(ctx, tracked) : new Map();
    }
    return items.flatMap((i) => commerceProducts(i, store, inventory));
  },
};

const CUSTOMERS: TableSpec = {
  name: "customers",
  schema: "commerce",
  title: "Commerce Customers",
  description: "Square customer profiles in the shared commerce vocabulary; PII only with include_pii.",
  category: "customers",
  keywords: "customers, customer directory, marketing consent, commerce vocabulary",
  docLlm:
    "One row per Square customer profile (SearchCustomers) in the cross-platform commerce shape. email and " +
    "full_name are PII: NULL unless the catalog was attached with include_pii true. orders_count, total_spent " +
    "and currency are NULL because Square customer profiles carry no order aggregates; compute them from " +
    "commerce.orders by customer_id. accepts_marketing is false for an explicit email opt-out, otherwise NULL; absence of an opt-out does not establish consent.",
  docMd:
    "## commerce.customers\n\nSquare customer profiles. Email and name need `include_pii true`; order aggregates " +
    "are NULL (join `commerce.orders` on `customer_id`).",
  pushdown: "created_at and updated_at ranges become the SearchCustomers created_at / updated_at filters.",
  columns: [
    C.str("platform", PLATFORM_DOC, false),
    C.str("store_id", STORE_DOC, false),
    C.str("customer_id", "Square customer id.", false),
    C.str("email", `Email address. ${PII_NOTE}`),
    C.str("full_name", `Given and family name. ${PII_NOTE}`),
    C.time("created_at", "When the profile was created (UTC)."),
    C.time("updated_at", "When the profile was last updated (UTC)."),
    C.big("orders_count", "Always NULL: Square profiles carry no order count."),
    C.money("total_spent", "Lifetime spend in currency; always NULL because Square profiles carry no lifetime spend."),
    C.str("currency", "Always NULL (no money on Square customer profiles)."),
    C.str("country_code", "ISO country of the profile address."),
    C.bool(
      "accepts_marketing",
      "FALSE for an explicit email opt-out; NULL otherwise. Does not establish affirmative consent.",
    ),
  ],
  primaryKey: ["customer_id"],
  examples: [
    {
      sql:
        "SELECT date_trunc('month', created_at) AS month, count(*) AS new_customers, count(*) FILTER (WHERE accepts_marketing = false) AS opted_out " +
        "FROM square.commerce.customers WHERE created_at >= TIMESTAMPTZ '2025-01-01' GROUP BY month ORDER BY month",
      description: "New customers per month and explicit email opt-outs",
    },
  ],
  plan: async (ctx) => [customersPhase(ctx, "created_at", "updated_at")],
  rows: async (customers, ctx) => {
    const store = await ctx.store();
    return customers.map((c) => commerceCustomer(c, store, ctx.includePii));
  },
};

export const COMMERCE_SPECS = [ORDERS, ORDER_LINES, REFUNDS, PRODUCTS, CUSTOMERS];
export const COMMERCE_TABLES: TableDescriptor[] = COMMERCE_SPECS.map(defineSquareTable);
