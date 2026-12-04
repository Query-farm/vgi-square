import { expect, test } from "bun:test";
import {
  clearStoreCache,
  nextCursor,
  normalizeUrl,
  SQUARE_VERSION,
  type SquareConfig,
  squareRequest,
  storeContext,
} from "../src/square/client.ts";
import { commerceCustomer } from "../src/square/map.ts";

const config = (baseUrl: string): SquareConfig => ({
  baseUrl,
  token: "fixture-sensitive-token",
  version: SQUARE_VERSION,
});

test("rejects URL credentials, fragments, queries and invalid input without echoing it", () => {
  for (const raw of [
    "secret-not-a-url",
    "https://user:secret@example.com",
    "https://example.com?secret=value",
    "https://example.com/#private",
  ]) {
    try {
      normalizeUrl(raw);
      throw new Error("expected rejection");
    } catch (error) {
      expect(String(error)).not.toContain(raw);
    }
  }
});

test("redirects never forward bearer credentials and long Retry-After is not shortened", async () => {
  let leaks = 0;
  let calls = 0;
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      leaks++;
      return Response.json({});
    },
  });
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) => {
      calls++;
      return r.url.includes("rate")
        ? new Response("", { status: 429, headers: { "Retry-After": "120" } })
        : new Response("", { status: 307, headers: { Location: `${target.url}v2/locations` } });
    },
  });
  try {
    await expect(squareRequest(config(origin.url.origin), "GET", "/v2/locations")).rejects.toThrow(/HTTP 307/);
    await expect(squareRequest(config(origin.url.origin), "POST", "/v2/rate")).rejects.toThrow(/120 seconds/);
    expect(calls).toBe(2);
    expect(leaks).toBe(0);
  } finally {
    origin.stop(true);
    target.stop(true);
  }
});

test("errors preserve status and machine codes, never upstream customer data or credentials", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) =>
      r.url.includes("invalid")
        ? new Response("not-json fixture-sensitive-token customer@example.invalid")
        : Response.json(
            {
              errors: [{ code: "UNAUTHORIZED", detail: "fixture-sensitive-token", field: "customer@example.invalid" }],
            },
            { status: 401 },
          ),
  });
  try {
    for (const path of ["/v2/locations", "/v2/invalid"]) {
      try {
        await squareRequest(config(server.url.origin), "GET", path);
        throw new Error("expected rejection");
      } catch (error) {
        const text = String(error);
        expect(text).not.toContain("fixture-sensitive-token");
        expect(text).not.toContain("customer@");
        expect(text).toMatch(path.endsWith("invalid") ? /invalid JSON object/ : /HTTP 401.*UNAUTHORIZED/);
      }
    }
  } finally {
    server.stop(true);
  }
});

test("the bounded store cache separates vendor credentials and API revisions", async () => {
  clearStoreCache();
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) => {
      calls++;
      const merchant = `${r.headers.get("Authorization")?.endsWith("other") ? "B" : "A"}-${r.headers.get("Square-Version")}`;
      return Response.json({ locations: [{ id: "L", merchant_id: merchant }] });
    },
  });
  try {
    const cfg = config(server.url.origin);
    const a = await storeContext(cfg);
    expect((await storeContext(cfg)).merchantId).toBe(a.merchantId);
    expect(calls).toBe(1);
    expect((await storeContext({ ...cfg, token: "other" })).merchantId).not.toBe(a.merchantId);
    expect((await storeContext({ ...cfg, version: "2026-01-22" })).merchantId).not.toBe(a.merchantId);
    expect(calls).toBe(3);
  } finally {
    server.stop(true);
    clearStoreCache();
  }
});

test("pagination rejects a repeated cursor or a malformed cursor", () => {
  expect(nextCursor({}, "previous")).toBe("");
  expect(nextCursor({ cursor: "next" }, "previous")).toBe("next");
  expect(() => nextCursor({ cursor: "same" }, "same")).toThrow(/repeated/);
  expect(() => nextCursor({ cursor: {} })).toThrow(/invalid/);
});

test("an email opt-out is false; absence of an opt-out is not consent", () => {
  const store = { merchantId: "merchant", locations: [] };
  for (const unsubscribed of [false, undefined]) {
    expect(
      commerceCustomer({ id: "c", preferences: { email_unsubscribed: unsubscribed } }, store, false).accepts_marketing,
    ).toBeNull();
  }
  expect(commerceCustomer({ id: "c", preferences: { email_unsubscribed: true } }, store, false).accepts_marketing).toBe(
    false,
  );
});
