# Changelog

## 0.1.0 (unreleased)

Initial Square worker: `commerce` schema (orders, order_lines, refunds, products, customers in the
shared commerce vocabulary), `main` schema (merchants, locations, orders, order_line_items, refunds,
catalog_items, inventory_counts, customers), `minor_to_decimal` / `currency_exponent` scalars,
`square` secret type, `include_pii` ATTACH option, pushdown into Square search filters.

Targets: @query-farm/vgi 0.50 · VGI protocol 3.3 · Haybarn 2.0.0rc11 · vgi-lint-check 2.x (unpinned)
