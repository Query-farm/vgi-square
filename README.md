<p align="center">
  <img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="Vector Gateway Interface (VGI)" width="320">
</p>

<p align="center"><em>A Query.Farm VGI worker for DuckDB.</em></p>

# Query Square Orders, Refunds, Catalog and Customers in DuckDB

> **vgi-square** · a [Query.Farm](https://query.farm) VGI worker · written in TypeScript

[![CI](https://github.com/Query-farm/vgi-square/actions/workflows/ci.yml/badge.svg)](https://github.com/Query-farm/vgi-square/actions/workflows/ci.yml)
[![vgi worker: query.farm](https://query.farm/media-kit/shields/vgi-worker.svg)](https://query.farm)

A [Square](https://squareup.com) seller account as SQL, read-only: orders across every
location, line items, payment refunds, catalog variations with live inventory, customer
profiles, locations and the merchant profile. Your `WHERE` clauses become Square's own
search filters, every scan streams one API page per Arrow batch, and money is exact
`DECIMAL(18,4)` converted from Square's integer minor units with a currency-exponent table
(JPY has 0 decimals, KWD 3).

The `commerce` schema implements the shared **commerce vocabulary**: the same tables and
columns as the Shopify, BigCommerce, WooCommerce and Amazon workers, so stores union:

```sql
SELECT * FROM square.commerce.orders
UNION ALL BY NAME SELECT * FROM shopify.commerce.orders;
```

```sql
ATTACH 'square' (TYPE vgi, LOCATION '/abs/path/to/vgi-square/bin/vgi-square-worker');
CREATE SECRET square (TYPE square, ACCESS_TOKEN 'EAAA…');

-- Completed-order revenue per channel since January: one SearchOrders filter
--   state_filter = [COMPLETED], date_time_filter.created_at >= 2026-01-01
SELECT channel, currency, count(*) AS orders, sum(total) AS gross
FROM square.commerce.orders
WHERE created_at >= TIMESTAMPTZ '2026-01-01' AND order_status = 'completed'
GROUP BY ALL ORDER BY gross DESC;

-- Variations running low, with IN_STOCK units summed across locations.
SELECT title, variant_title, sku, inventory_quantity
FROM square.commerce.products
WHERE status = 'active' AND inventory_quantity < 10;
```

## Tables

All tables need a `square` secret (see [Authentication](#authentication)).

### `commerce` — the shared vocabulary

| Table | One row per | Square source |
|---|---|---|
| `orders` | order | `POST /v2/orders/search` over every location (10 per request) |
| `order_lines` | order line item | the same orders; `product_id`/`sku` via `POST /v2/catalog/batch-retrieve` when selected |
| `refunds` | payment refund (unlinked ones with NULL `order_id`) | `GET /v2/refunds` (ListPaymentRefunds) |
| `products` | catalog ITEM_VARIATION | `POST /v2/catalog/search` (ITEM, variations nested); `inventory_quantity` via `POST /v2/inventory/counts/batch-retrieve` when selected |
| `customers` | customer profile | `POST /v2/customers/search` |

Column names, types, order and nullability are exactly those of `COMMERCE-VOCABULARY.md`
(checked by the shape tests in `test/sql/commerce_shape_*.test`). How Square maps onto it:

- `platform` = `'square'`; `store_id` = the Square **merchant id**.
- `order_status`: `OPEN`→open, `COMPLETED`→completed, `CANCELED`→cancelled, `DRAFT`→draft;
  `raw_status` keeps the Square state. `cancelled_at` = `closed_at` of a CANCELED order.
- `financial_status` is derived (Square orders have no payment status): refunds ≥ total →
  refunded, some refunds → partially_refunded; otherwise from tenders: card tenders count when
  CAPTURED (AUTHORIZED → authorized), cash/gift card/external tenders count when present;
  captured ≥ total → paid, less → partially_paid; all tenders VOIDED/FAILED, or a CANCELED
  order with no tenders → voided; no tenders → pending; DRAFT → pending.
- `fulfillment_status` from `fulfillments[].state`: all COMPLETED → fulfilled, all
  CANCELED/FAILED → cancelled, some COMPLETED → partial, otherwise unfulfilled. An order with no
  fulfillments (a counter sale) is fulfilled when COMPLETED.
- `channel` from `source.name` (`source_name`): delivery apps / marketplaces (DoorDash, Uber
  Eats, …) → marketplace, "Point of Sale"/register/terminal → pos, "Square Online"/website →
  online, any other source → api; DRAFT orders → draft_order. Without a source: a
  shipment/delivery fulfillment → online, else the location type (PHYSICAL/MOBILE) → pos.
- `order_number` = `reference_id` (Square has no order number). `url` is NULL (no stable
  dashboard URL in the API).
- **Money:** `subtotal` = Σ line `gross_sales_money` (quantity × (base price + modifiers),
  before discounts and tax); `discount_total` = `total_discount_money`; `shipping_total` =
  non-gratuity service charges before tax (where Square records shipping/delivery fees);
  `tax_total` = `total_tax_money`; `total` = `total_money` (charged at order time, before
  refunds); `refunded_total` = APPROVED + PENDING order refunds.
- **Lines:** `unit_price` = base price + modifier prices per unit; `line_total` = gross sales −
  line discounts, **excluding tax**. Square apportions order-level discounts onto lines, so
  **`sum(order_lines.line_total) = orders.subtotal − orders.discount_total`** for every order
  (asserted in `test/sql/commerce.test`), and `total = subtotal − discount_total +
  shipping_total + tax_total + main.orders.total_tip_money`. `quantity` is the exact Square
  quantity as `DECIMAL(18,4)` (by-weight sales keep their fraction, so `quantity × unit_price` =
  gross sales); Square allows a fifth decimal digit, which is rounded half away from zero (the
  five-digit value is in `main.order_line_items.quantity`).
- **Refunds:** every PaymentRefund; `raw_status` is its status (PENDING, COMPLETED, REJECTED,
  FAILED). `order_id` is NULL for unlinked refunds (money returned without a payment).
- **Products:** `status` archived for archived items, else active. `price` is NULL for
  variable pricing. `inventory_quantity` = IN_STOCK units across all locations (truncated to
  whole units), NULL when the variation does not track inventory. `vendor` and `url` are NULL.
- **Customers:** `orders_count`, `total_spent`, `currency` are NULL (Square profiles carry no
  aggregates; derive them from `commerce.orders` by `customer_id`). `accepts_marketing` = NOT
  `preferences.email_unsubscribed`. `country_code` is the profile address country.

### `main` — Square-shaped tables

| Table | One row per |
|---|---|
| `merchants` | the seller behind the token (`GET /v2/merchants/me`) |
| `locations` | location: type, status, currency, timezone, MCC |
| `orders` | order with location, state, source, ticket name, tip / service-charge / refunded totals, fulfillment and tender types, version |
| `order_line_items` | line item with exact `DECIMAL(18,5)` quantity, modifiers, Square's tax-inclusive `total_money` |
| `refunds` | every payment refund incl. unlinked ones, with app and processing fees |
| `catalog_items` | catalog variation with its item: SKU, UPC, pricing type, flags, category ids |
| `inventory_counts` | inventory count per catalog object, location and state (IN_STOCK, SOLD, WASTE, …) |
| `customers` | customer profile: names, email, phone (PII-gated), groups, segments |

Two scalars need no credentials: `minor_to_decimal(amount, currency)` converts a Square
minor-unit amount exactly, `currency_exponent(currency)` returns the ISO 4217 minor-unit digits.

### Pushdown

Every scan sets `autoApplyFilters`, so predicates are re-applied exactly after the request;
translation only narrows what Square returns. Time bounds are widened by one second.

| Table | SQL that becomes part of the Square request |
|---|---|
| `commerce.orders` | `created_at` range, else `updated_at` range → `date_time_filter` (sorted on the same field, as Square requires); `order_status` = / IN → `state_filter`; `customer_id` = / IN → `customer_filter` |
| `commerce.order_lines` | `order_created_at` range → `date_time_filter.created_at` |
| `main.orders` | `created_at`, else `updated_at`, else `closed_at` range; `state`, `location_id` (only matching location chunks are searched), `customer_id`, `source_name` = / IN |
| `main.order_line_items` | `order_created_at` range; `order_state`, `location_id` = / IN |
| `commerce.refunds` / `main.refunds` | `created_at` range → `begin_time`/`end_time`; `updated_at` → `updated_at_begin_time`/`_end_time` (main); `raw_status`/`status` = → `status`; `location_id` = → `location_id` (main) |
| `commerce.products` / `main.catalog_items` | `updated_at` lower bound → `begin_time` |
| `main.inventory_counts` | `catalog_object_id`, `location_id`, `state` = / IN; `calculated_at` lower bound → `updated_after` |
| `commerce.customers` / `main.customers` | `created_at`, `updated_at` ranges → SearchCustomers filters |

Unfiltered order scans still send an explicit state filter with all four states, so DRAFT
orders are included. ListPaymentRefunds defaults `begin_time` to one year ago, so the worker
always sends it (2009-01-01 when unconstrained) and old refunds are not silently dropped.
`order_lines.product_id`/`sku` and `products.inventory_quantity` cost one extra request per
page and are fetched only when selected or filtered.

## Authentication

```sql
CREATE SECRET square (TYPE square, ACCESS_TOKEN 'EAAA…');
-- sandbox token:
CREATE SECRET square (TYPE square, ACCESS_TOKEN 'EAAA…', ENVIRONMENT 'sandbox');
```

| Field | Meaning |
|---|---|
| `access_token` | Personal access token or OAuth access token (redacted). Needs `MERCHANT_PROFILE_READ`, `ORDERS_READ`, `PAYMENTS_READ`, `ITEMS_READ`, `INVENTORY_READ`, `CUSTOMERS_READ` |
| `environment` | `production` (default, `https://connect.squareup.com`) or `sandbox` (`https://connect.squareupsandbox.com`) |
| `base_url` | Override the API root (a proxy, or a local fixture server: `http://` only for 127.0.0.1/localhost) |
| `api_version` | `Square-Version` header; default pinned to `2026-11-18` |

The secret type is registered when the catalog attaches, so `ATTACH` first. The token is
read from the secret on every request and is never stored in scan state.

**PII:** customer email, names and phone (and `commerce.orders.customer_email`, the
fulfillment recipient's email) are NULL unless you attach with `include_pii`:

```sql
ATTACH 'square' (TYPE vgi, LOCATION '…/bin/vgi-square-worker', include_pii true);
```

## Paging and rate limits

Each scan keeps its position (location chunk + Square `cursor`) in serializable table-function
state, so a long scan resumes on any worker process over HTTP. Square answers `429
RATE_LIMITED` when a seller's traffic is too high: 429 and 5xx responses are retried up to five
times with exponential backoff that honours `Retry-After` (seconds or an HTTP date) when sent.
Requests time out after 30 s.

## Install

**Prerequisites:** [Bun](https://bun.sh) 1.3+ (for a source checkout).

```bash
git clone https://github.com/Query-farm/vgi-square.git && cd vgi-square
git checkout v0.1.0            # a release tag
bun install --frozen-lockfile
```

**DuckDB 2.0:**

```sql
SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm';
INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;
ATTACH 'square' (TYPE vgi, LOCATION '/abs/path/to/vgi-square/bin/vgi-square-worker');
```

**Haybarn 2.0** (`uvx haybarn-cli`):

```sql
INSTALL vgi FROM community;
LOAD vgi;
ATTACH 'square' (TYPE vgi, LOCATION '/abs/path/to/vgi-square/bin/vgi-square-worker');
```

`LOCATION` is the command DuckDB runs, so use an absolute path. Tagged releases ship
signed standalone executables (no Bun needed); point `LOCATION` at the downloaded binary.
The same binary serves HTTP with `--http --port 8000` (see the `Dockerfile`).

## Testing

```bash
make test-unit                 # bun unit tests (money exactness, statuses, channels, pushdown helpers)
make test-sql                  # test/sql/*.test through Haybarn 2.0 (stdio)
make test-sql TRANSPORT=http   # …over HTTP (also: launch)
make check                     # everything CI runs
```

**Verified only against fixtures.** No test touches the network or a real Square account;
every endpoint above (`/v2/locations`, `/v2/merchants/me`, `/v2/orders/search`,
`/v2/refunds`, `/v2/catalog/search`, `/v2/catalog/batch-retrieve`,
`/v2/inventory/counts/batch-retrieve`, `/v2/customers/search`) has been exercised only against
`test/mock_api/server.py`, a stdlib-only mock built from Square's API reference. It serves
`test/fixtures/square.json` (generated by `test/fixtures/build_fixtures.py` so totals
reconcile exactly), enforces the bearer token and `Square-Version` header, validates
SearchOrders the way Square does (1–10 `location_ids`, one time range, sort field must match),
applies ListPaymentRefunds' one-year `begin_time` default, pages every scan two rows at a time,
and answers each endpoint's first request with `429` + `Retry-After` so the retry path always
runs. The SQL tests read its `/__requests` log to check exactly what was pushed down.

The fixtures cover JPY (0-decimal) and KWD (3-decimal) orders, a fully refunded KWD order from
2023, a partial refund, a REJECTED refund, an unlinked refund, cancelled, draft and
authorized-only orders, a by-weight (fractional) line, a marketplace order, 12 locations (two
SearchOrders chunks), an archived item, variable pricing and untracked inventory.

## Authorship & License

Written by [Query.Farm](https://query.farm). Released under the
[BSD Zero Clause License](LICENSE) (0BSD).

Copyright 2026 Query Farm LLC - https://query.farm
