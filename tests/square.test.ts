// Unit tests for the Square mapping logic. SQL-level tests live in test/sql.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOG } from "../src/catalog.ts";
import { configFromSecrets, PRODUCTION_URL, retryDelayMs, SANDBOX_URL, SQUARE_VERSION } from "../src/square/client.ts";
import {
  channel,
  commerceLines,
  commerceOrder,
  financialStatus,
  fulfillmentStatus,
  type Json,
  lineTotalMinor,
  orderStatus,
  unitMinor,
} from "../src/square/map.ts";
import {
  currencyExponent,
  formatDecimal,
  minorToDecimal,
  moneyToDecimal,
  quantityToDecimal,
  quantityToDecimal4,
} from "../src/square/money.ts";
import { constraintsOf, eqValues, timeRange } from "../src/square/pushdown.ts";

const FIXTURES = JSON.parse(readFileSync(join(import.meta.dir, "..", "test", "fixtures", "square.json"), "utf8"));
const STORE = { merchantId: FIXTURES.merchant.id, locations: FIXTURES.locations };
const order = (id: string): Json => FIXTURES.orders.find((o: Json) => o.id === id);
const dec = (v: unknown) => formatDecimal(v as bigint);

describe("money", () => {
  test("currency exponents come from a table, not /100", () => {
    expect(currencyExponent("USD")).toBe(2);
    expect(currencyExponent("jpy")).toBe(0);
    expect(currencyExponent("KWD")).toBe(3);
    expect(currencyExponent("BHD")).toBe(3);
    expect(currencyExponent("CLF")).toBe(4);
  });

  test("minor units convert exactly to DECIMAL(18,4)", () => {
    expect(dec(minorToDecimal(1592, "USD"))).toBe("15.9200");
    expect(dec(minorToDecimal(3960, "JPY"))).toBe("3960.0000");
    expect(dec(minorToDecimal(375, "KWD"))).toBe("0.3750");
    expect(dec(minorToDecimal(-15, "USD"))).toBe("-0.1500");
    expect(dec(moneyToDecimal({ amount: 1, currency: "kwd" }))).toBe("0.0010");
    expect(minorToDecimal(1.5, "USD")).toBeNull();
    expect(moneyToDecimal(undefined)).toBeNull();
  });

  test("quantities", () => {
    expect(quantityToDecimal("1.5")).toBe(150000n);
    expect(quantityToDecimal("0.00001")).toBe(1n);
    expect(quantityToDecimal4("1.5")).toBe(15000n);
    expect(quantityToDecimal4("2.0001")).toBe(20001n);
    expect(quantityToDecimal4("0.00005")).toBe(1n);
    expect(quantityToDecimal4("abc")).toBeNull();
  });
});

describe("statuses", () => {
  test("order lifecycle", () => {
    expect(["OPEN", "COMPLETED", "CANCELED", "DRAFT", "X"].map(orderStatus)).toEqual([
      "open",
      "completed",
      "cancelled",
      "draft",
      "other",
    ]);
  });

  test("financial status from tenders and refunds", () => {
    expect(financialStatus(order("ORD1USDPOS"))).toBe("paid"); // REJECTED refund ignored
    expect(financialStatus(order("ORD2USDWEB"))).toBe("partially_refunded");
    expect(financialStatus(order("ORD3USDCXL"))).toBe("voided");
    expect(financialStatus(order("ORD4USDDASH"))).toBe("pending");
    expect(financialStatus(order("ORD6KWDPOP"))).toBe("refunded");
    expect(financialStatus(order("ORD8USDAUTH"))).toBe("authorized");
    expect(
      financialStatus({ total_money: { amount: 100 }, tenders: [{ type: "CASH", amount_money: { amount: 40 } }] }),
    ).toBe("partially_paid");
    expect(
      financialStatus({
        total_money: { amount: 100 },
        tenders: [{ type: "CARD", card_details: { status: "VOIDED" }, amount_money: { amount: 100 } }],
      }),
    ).toBe("voided");
  });

  test("fulfillment status", () => {
    expect(fulfillmentStatus(order("ORD1USDPOS"))).toBe("fulfilled"); // counter sale
    expect(fulfillmentStatus(order("ORD4USDDASH"))).toBe("unfulfilled");
    expect(fulfillmentStatus(order("ORD8USDAUTH"))).toBe("partial");
    expect(fulfillmentStatus({ fulfillments: [{ state: "CANCELED" }, { state: "FAILED" }] })).toBe("cancelled");
  });

  test("channel from source name, then fulfillment and location type", () => {
    expect(channel({ source: { name: "Square Point of Sale" } })).toBe("pos");
    expect(channel({ source: { name: "Square Online" } })).toBe("online");
    expect(channel({ source: { name: "Uber Eats" } })).toBe("marketplace");
    expect(channel({ source: { name: "My Custom App" } })).toBe("api");
    expect(channel({ state: "DRAFT", source: { name: "Square Online" } })).toBe("draft_order");
    expect(channel({ fulfillments: [{ type: "SHIPMENT" }] })).toBe("online");
    expect(channel({}, { id: "L", type: "MOBILE" })).toBe("pos");
    expect(channel({})).toBe("other");
  });
});

describe("commerce rows", () => {
  test("orders: totals, PII gating", () => {
    const o = commerceOrder(order("ORD2USDWEB"), STORE, false);
    expect(o.store_id).toBe("MLX3SQMERCH01");
    expect(dec(o.total)).toBe("29.9900");
    expect(dec(o.shipping_total)).toBe("5.9900");
    expect(dec(o.refunded_total)).toBe("5.0000");
    expect(o.customer_email).toBeNull();
    expect(commerceOrder(order("ORD2USDWEB"), STORE, true).customer_email).toBe("pat@example.com");
  });

  test("lines reconcile with subtotal - discount on every fixture order", () => {
    for (const o of FIXTURES.orders as Json[]) {
      const row = commerceOrder(o, STORE, false);
      const lines = commerceLines(o, STORE, new Map());
      const sum = lines.reduce((a, l) => a + (l.line_total as bigint), 0n);
      expect(sum).toBe((row.subtotal as bigint) - (row.discount_total as bigint));
    }
  });

  test("unit price includes modifiers; line total excludes tax", () => {
    const line = order("ORD1USDPOS").line_items[0];
    expect(unitMinor(line)).toBe(525n);
    expect(lineTotalMinor(line)).toBe(945n);
  });
});

describe("pushdown helpers", () => {
  const col = (name: string) => ({ node: "column_ref", columnName: name }) as never;
  const lit = (value: unknown) => ({ node: "literal", value }) as never;
  const cmp = (op: string, c: string, v: unknown) => ({ node: "comparison", op, left: col(c), right: lit(v) }) as never;

  test("time ranges are widened by a second; IN and = intersect", () => {
    const t0 = BigInt(Date.parse("2026-03-01T00:00:00Z")) * 1000n;
    const cs = constraintsOf({
      filters: [
        cmp("ge", "created_at", t0),
        { node: "in", negated: false, expression: col("state"), set: { kind: "literal", values: ["A", "B"] } },
        cmp("eq", "state", "B"),
      ],
    } as never);
    expect(timeRange(cs, "created_at")).toEqual({ start: Date.parse("2026-03-01T00:00:00Z") - 1000, end: undefined });
    expect(eqValues(cs, "state")).toEqual(["B"]);
    expect(eqValues(cs, "other")).toBeUndefined();
  });

  test("OR is never pushed", () => {
    const cs = constraintsOf({ filters: [{ node: "or", children: [cmp("eq", "a", 1), cmp("eq", "b", 2)] }] } as never);
    expect(cs).toEqual([]);
  });
});

describe("client", () => {
  test("secret config: environments, base_url, version", () => {
    const s = (fields: Record<string, unknown>) => ({ s: { type: "square", ...fields } });
    expect(configFromSecrets(s({ access_token: "t" }))).toEqual({
      baseUrl: PRODUCTION_URL,
      token: "t",
      version: SQUARE_VERSION,
    });
    expect(configFromSecrets(s({ access_token: "t", environment: "sandbox" })).baseUrl).toBe(SANDBOX_URL);
    expect(configFromSecrets(s({ access_token: "t", base_url: "http://127.0.0.1:9/" })).baseUrl).toBe(
      "http://127.0.0.1:9",
    );
    expect(() => configFromSecrets(s({ access_token: "t", base_url: "http://evil.example" }))).toThrow(/https/);
    expect(() => configFromSecrets(s({}))).toThrow(/access_token/);
    expect(() => configFromSecrets({})).toThrow(/no square secret/);
  });

  test("Retry-After in seconds or as an HTTP date", () => {
    expect(retryDelayMs(new Headers({ "Retry-After": "2" }))).toBe(2000);
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(retryDelayMs(new Headers({ "Retry-After": "Thu, 01 Jan 2026 00:00:05 GMT" }), now)).toBe(5000);
    expect(retryDelayMs(new Headers())).toBeUndefined();
  });
});

test("catalog exposes the five commerce tables and the native tables", () => {
  const byPath = Object.fromEntries(
    CATALOG.schemas.map((s) => [s.path?.join("."), (s.tables ?? []).map((t) => t.name)]),
  );
  expect(byPath.commerce).toEqual(["orders", "order_lines", "refunds", "products", "customers"]);
  expect(byPath.main).toEqual([
    "merchants",
    "locations",
    "orders",
    "order_line_items",
    "refunds",
    "catalog_items",
    "inventory_counts",
    "customers",
  ]);
});
