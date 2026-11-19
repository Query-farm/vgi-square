/**
 * Discovery metadata: the one file to edit when you rename or extend the worker.
 *
 * DuckDB, coding agents and the `vgi-lint` metadata checker all read these
 * tags. Keep every object documented and `make lint-explain` stays at 100.
 *
 * - Catalog-level tags (title, license, author, links, long description) live in
 *   `CATALOG_TAGS` below.
 * - Every function carries `objectTags(...)`: a title, a category from
 *   `SCHEMA_CATEGORIES`, search keywords, and LLM- and human-facing docs.
 */

import { field, type VgiDataType, type VgiField } from "@query-farm/vgi";

export const CATALOG_NAME = "square";
export const VERSION = "0.1.0";

export const SOURCE_URL = "https://github.com/Query-farm/vgi-square";

/**
 * Categories group tables in docs and agent tools. Every object's
 * `vgi.category` must name one of these.
 */
export const SCHEMA_CATEGORIES = [
  { name: "orders", title: "Orders", description: "Orders and their line items." },
  { name: "refunds", title: "Refunds", description: "Payment refunds." },
  { name: "catalog", title: "Catalog", description: "Items, variations and inventory." },
  { name: "customers", title: "Customers", description: "Customer profiles." },
  { name: "store", title: "Store", description: "The seller account and its locations." },
  { name: "money", title: "Money", description: "Exact conversion of Square minor-unit amounts." },
] as const;

export type Category = (typeof SCHEMA_CATEGORIES)[number]["name"];

/** Turn `"a, b, c"` into the JSON array string `vgi.keywords` requires. */
export function keywordsArray(keywords: string): string {
  return JSON.stringify(
    keywords
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

/** Build the standard per-object discovery tags. */
export function objectTags(opts: {
  title: string;
  category: Category;
  keywords: string;
  docLlm: string;
  docMd: string;
}): Record<string, string> {
  return {
    "vgi.title": opts.title,
    "vgi.category": opts.category,
    "vgi.keywords": keywordsArray(opts.keywords),
    "vgi.doc_llm": opts.docLlm,
    "vgi.doc_md": opts.docMd,
  };
}

/** Build an Arrow field whose `comment` shows up in DuckDB's `DESCRIBE` and agent tools. */
export function column(name: string, type: VgiDataType, comment: string, nullable = true): VgiField {
  return field(name, type, nullable, new Map([["comment", comment]]));
}

export const CATALOG_DOC_LLM =
  "Read-only SQL access to a Square seller account: orders and their line items, payment refunds, catalog item " +
  "variations with inventory, customer profiles, locations and the merchant profile. Two schemas: `commerce` " +
  "holds the cross-platform commerce vocabulary with the exact columns the Shopify, BigCommerce, WooCommerce and " +
  "Amazon workers use, so attachments UNION ALL BY NAME; `main` holds Square-shaped tables with every platform " +
  "field (tips, tenders, exact quantities, unlinked refunds, per-location stock) plus two money helper scalars. " +
  "Authenticate with CREATE SECRET (TYPE square, ACCESS_TOKEN '...'); add ENVIRONMENT 'sandbox' for sandbox " +
  "tokens or BASE_URL for a proxy. Money is `DECIMAL(18,4)` converted exactly from Square minor units (JPY has " +
  "0 decimals, KWD 3). Date ranges, order states, locations, customers and refund statuses push down into " +
  "Square's search filters. Customer names, emails and phones are NULL unless attached with include_pii true.";

export const CATALOG_DOC_MD =
  "# Square in DuckDB\n\n" +
  "**Query a [Square](https://squareup.com) seller account with SQL.** Orders, line items, refunds, catalog " +
  "variations with live inventory, customers and locations become DuckDB tables, streamed page by page from the " +
  "Square API with filters pushed into Square's own search endpoints.\n\n" +
  "- The `commerce` schema is the shared commerce vocabulary: UNION it with the Shopify, BigCommerce, " +
  "WooCommerce and Amazon workers.\n" +
  "- The `main` schema keeps Square's own fields: locations, tips, tenders, exact quantities, unlinked refunds.\n" +
  "- Authenticate with a `square` secret holding an access token; sandbox tokens set `ENVIRONMENT 'sandbox'`.\n\n" +
  "Money is exact `DECIMAL(18,4)`; personal data is hidden unless you attach with `include_pii true`.";

// The catalog comment is the one-line description directories show.
export const CATALOG_COMMENT =
  "Read-only Square seller data in DuckDB: orders, line items, refunds, catalog variations with inventory, " +
  "customers and locations, in Square's shape and in the shared commerce vocabulary.";

export const SCHEMA_COMMENT =
  "Square-shaped tables with every platform field the commerce vocabulary leaves out, plus money helpers.";

export const SCHEMA_DOC_LLM =
  "The `main` schema mirrors Square's own objects and field names: the seller account and its locations, " +
  "orders with tip, service-charge and tender detail, line items with exact `DECIMAL(18,5)` quantities and " +
  "Square's tax-inclusive totals, every payment refund (including unlinked ones), catalog items flattened to " +
  "one row per variation, per-location inventory by state, and customer profiles (PII-gated). Money is " +
  "`DECIMAL(18,4)`; ids join across tables (location_id, order_id, catalog object ids). All tables need a " +
  "`square` secret; the two money scalars do not. Use it for Square-specific questions; use the `commerce` " +
  "schema for cross-platform analysis.";

export const SCHEMA_DOC_MD =
  "## main\n\nSquare-shaped tables with every platform field the commerce vocabulary leaves out: " +
  "locations, tips, tenders, exact quantities, unlinked refunds and stock per location and state.\n\n" +
  "- Ids join across tables (`location_id`, `order_id`, catalog object ids)\n" +
  "- Names and contact details need `include_pii true` on ATTACH\n" +
  "- The money scalars convert raw Square minor units exactly";

export const COMMERCE_COMMENT =
  "The shared commerce vocabulary: orders, order_lines, refunds, products and customers with identical columns " +
  "across the Square, Shopify, BigCommerce, WooCommerce and Amazon workers.";

export const COMMERCE_DOC_LLM =
  "The `commerce` schema has exactly the columns of the cross-platform commerce vocabulary so several store " +
  "ATTACHes UNION ALL BY NAME: platform ('square'), store_id (Square merchant id), money as `DECIMAL(18,4)` " +
  "with a currency column, `TIMESTAMPTZ` instants and normalized statuses (order_status, financial_status, " +
  "fulfillment_status, channel) with the raw Square value in raw_status / source_name. orders.subtotal is the " +
  "sum of line gross sales; order_lines.line_total excludes tax, so sum(line_total) = subtotal - discount_total. " +
  "Customer email and name are NULL unless attached with include_pii true.";

export const COMMERCE_DOC_MD =
  "## commerce\n\nThe cross-platform commerce vocabulary: identical columns in every commerce worker, so " +
  "`UNION ALL BY NAME` across a Square and a Shopify attachment just works.\n\n" +
  "- `sum(order_lines.line_total) = orders.subtotal - orders.discount_total`\n" +
  "- Statuses are normalized; the raw Square value is kept in `raw_status`\n" +
  "- PII (email, name) needs `include_pii true` on ATTACH";

export const AGENT_TEST_TASKS = [
  {
    name: "revenue_by_currency",
    prompt: "Using the attached Square account, what is the total of completed orders in each currency?",
  },
  { name: "refunded_orders", prompt: "Which Square orders were fully refunded? Give their order ids." },
  {
    name: "low_stock",
    prompt: "Which Square product variations that track inventory have fewer than 10 units in stock?",
  },
  { name: "top_lines", prompt: "Across all Square orders, which line item title has the highest total line value?" },
  { name: "refunds_by_currency", prompt: "How much money was refunded per currency on Square orders?" },
  {
    name: "marketing_opt_in",
    prompt: "How many Square customers accept marketing email, and how many do not?",
  },
  { name: "merchant_country", prompt: "Which country and default currency is the attached Square seller in?" },
  { name: "active_locations", prompt: "List the active Square locations with their currency." },
  { name: "tips_by_location", prompt: "What were the total tips per Square location?" },
  { name: "fractional_quantities", prompt: "Which Square line items were sold in fractional (non-whole) quantities?" },
  { name: "unlinked_refunds", prompt: "List Square refunds that are not linked to any payment." },
  { name: "variable_priced", prompt: "Which Square catalog variations use variable pricing?" },
  { name: "stock_per_location", prompt: "How many units are in stock at each Square location?" },
  { name: "customer_sources", prompt: "How many Square customer profiles came from each creation source?" },
  {
    name: "kwd_conversion",
    prompt: "Convert a Square amount of 1250 minor units of KWD into its exact decimal value.",
  },
  { name: "currency_digits", prompt: "How many minor-unit decimal digits does the Japanese yen have?" },
];

export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "Square Commerce",
  "vgi.subtitle": "Square orders, refunds, catalog, inventory and customers as DuckDB tables.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "0BSD",
  "vgi.author": "Query.Farm",
  "vgi.copyright": "Copyright 2026 Query Farm LLC - https://query.farm",
  "vgi.keywords": keywordsArray("square, point of sale, commerce, orders, refunds, inventory, customers, payments"),
  "vgi.support_contact": `${SOURCE_URL}/issues`,
  "vgi.support_policy_url": `${SOURCE_URL}#support`,
  // Public analyst tasks for `vgi-lint simulate`; private graders live in vgi-agent-tests.yaml.
  "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
};

export const SCHEMA_TAGS: Record<string, string> = {
  "vgi.title": "Square Native Tables",
  domain: "commerce",
  "vgi.keywords": keywordsArray("square, orders, locations, refunds, catalog, inventory, customers"),
  "vgi.doc_llm": SCHEMA_DOC_LLM,
  "vgi.doc_md": SCHEMA_DOC_MD,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
};

export const COMMERCE_SCHEMA_TAGS: Record<string, string> = {
  "vgi.title": "Commerce Vocabulary",
  domain: "commerce",
  "vgi.keywords": keywordsArray("commerce, orders, order lines, refunds, products, customers, union, cross-platform"),
  "vgi.doc_llm": COMMERCE_DOC_LLM,
  "vgi.doc_md": COMMERCE_DOC_MD,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES.filter((c) => c.name !== "store" && c.name !== "money")),
};
