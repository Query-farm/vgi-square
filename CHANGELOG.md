# Changelog

## 0.1.0 (2026-12-04)

Initial Square worker: `commerce` schema (orders, order_lines, refunds, products, customers in the
shared commerce vocabulary), `main` schema (merchants, locations, orders, order_line_items, refunds,
catalog_items, inventory_counts, customers), `minor_to_decimal` / `currency_exponent` scalars,
`square` secret type, `include_pii` ATTACH option, pushdown into Square search filters.

Updated the SDK and SQL runner using the official starter's reviewed template diff so current
DuckDB can attach the worker. Verified live sandbox reads with stock DuckDB 2.0.1.

Hardened HTTP redirects, cursor progress, error redaction, retry limits and credential-isolated
bounded metadata caching. Customer marketing consent remains unknown unless Square explicitly
reports an opt-out. Added extracted-release and authenticated hosted-container SQL gates.

Targets: @query-farm/vgi 0.52 · VGI protocol 3.4 · Haybarn 2.0.1rc3 · vgi-lint-check 2.x (unpinned)
