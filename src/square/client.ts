/**
 * Square REST client: credentials from the `square` secret, one request helper.
 *
 * - **Auth.** `Authorization: Bearer <access_token>` plus a pinned `Square-Version`
 *   header (override with the secret's `api_version`). The token is read from the
 *   secret on every call and never stored in table-function state.
 * - **Endpoints.** Production `https://connect.squareup.com`, the sandbox
 *   `https://connect.squareupsandbox.com`, or any `base_url` in the secret. `http://`
 *   is accepted only for a 127.0.0.1/localhost fixture server.
 * - **Rate limits.** Square answers 429 (`RATE_LIMITED`) when a seller's traffic is
 *   too high; 429 and 5xx are retried with exponential backoff that honours
 *   `Retry-After` (seconds or an HTTP date) when present.
 */

import { createHash } from "node:crypto";
import { field, type SecretTypeDescriptor, schema, secretOfType, utf8 } from "@query-farm/vgi";
import { log } from "../log.ts";
import { VERSION } from "../meta.ts";

export const SECRET_TYPE = "square";
/** The Square API version every request pins (Square-Version header). */
export const SQUARE_VERSION = "2026-11-18";
export const PRODUCTION_URL = "https://connect.squareup.com";
export const SANDBOX_URL = "https://connect.squareupsandbox.com";
export const TIMEOUT_MS = 30_000;
export const MAX_ATTEMPTS = 5;
const MAX_WAIT_MS = 60_000;
const USER_AGENT = `vgi-square-worker/${VERSION}`;

const doc = (text: string, redact = false) =>
  new Map([...(redact ? ([["redact", "true"]] as [string, string][]) : []), ["vgi_doc", text]]);

/** CREATE SECRET (TYPE square, ACCESS_TOKEN '…' [, ENVIRONMENT 'sandbox'] [, BASE_URL '…'] [, API_VERSION '…']). */
export const SQUARE_SECRET_TYPE: SecretTypeDescriptor = {
  name: SECRET_TYPE,
  description: "Square access token (personal or OAuth) with read permissions, plus optional environment and base URL",
  schema: schema(
    [
      field(
        "access_token",
        utf8(),
        true,
        doc(
          "Square access token sent as a bearer token: a personal access token from the Developer Console or an " +
            "OAuth access token with ORDERS_READ, PAYMENTS_READ, ITEMS_READ, INVENTORY_READ, CUSTOMERS_READ and " +
            "MERCHANT_PROFILE_READ.",
          true,
        ),
      ),
      field("environment", utf8(), true, doc("'production' (default) or 'sandbox' (connect.squareupsandbox.com).")),
      field(
        "base_url",
        utf8(),
        true,
        doc(
          "Override the API root (default https://connect.squareup.com); http:// is accepted only for " +
            "127.0.0.1/localhost fixture servers.",
        ),
      ),
      field("api_version", utf8(), true, doc(`Square-Version header to send (default ${SQUARE_VERSION}).`)),
    ],
    new Map([["vgi_doc_url", "https://developer.squareup.com/docs/build-basics/access-tokens"]]),
  ),
};

/** An error DuckDB shows to the user. */
export class SquareError extends Error {}

export interface SquareConfig {
  baseUrl: string;
  token: string;
  version: string;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/** Normalize a base URL: https, or http only for a loopback fixture server. */
export function normalizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SquareError(`square secret: base_url is not a URL (expected e.g. ${PRODUCTION_URL})`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new SquareError("square secret: base_url must use https:// (http:// only for 127.0.0.1/localhost)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new SquareError("square secret: base_url must not contain credentials, a query, or a fragment");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** Build the client config from the `square` secret DuckDB resolved for this call. */
export function configFromSecrets(secrets: Record<string, Record<string, unknown>>): SquareConfig {
  const s = secretOfType(secrets as never, SECRET_TYPE) as Record<string, unknown> | undefined;
  if (!s) {
    throw new SquareError(
      "no square secret: run CREATE SECRET (TYPE square, ACCESS_TOKEN '<token>') " +
        "(add ENVIRONMENT 'sandbox' for a sandbox token)",
    );
  }
  const token = str(s.access_token);
  if (!token) throw new SquareError("square secret: access_token is required");
  const env = (str(s.environment) ?? "production").toLowerCase();
  if (env !== "production" && env !== "sandbox") {
    throw new SquareError(`square secret: environment must be 'production' or 'sandbox' (got '${env}')`);
  }
  const base = str(s.base_url);
  const baseUrl = base ? normalizeUrl(base) : env === "sandbox" ? SANDBOX_URL : PRODUCTION_URL;
  const version = str(s.api_version) ?? SQUARE_VERSION;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(version)) {
    throw new SquareError(`square secret: api_version must look like YYYY-MM-DD (got '${version}')`);
  }
  return { baseUrl, token, version };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long a 429/503 asks us to wait (Retry-After seconds or HTTP date), if it says. */
export function retryDelayMs(headers: Headers, now = Date.now()): number | undefined {
  const retry = headers.get("Retry-After");
  if (!retry) return undefined;
  if (/^\d+(\.\d+)?$/.test(retry.trim())) return Math.ceil(Number(retry) * 1000);
  const t = Date.parse(retry);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

/** Expose only machine error codes; details and fields can echo secrets or customer data. */
async function errorSummary(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { errors?: { code?: string }[] };
    return (
      (Array.isArray(j.errors) ? j.errors : [])
        .map((e) => e.code)
        .filter((code) => typeof code === "string" && /^[A-Z][A-Z_]{1,63}$/.test(code))
        .slice(0, 5)
        .join(", ") || "upstream request rejected"
    );
  } catch {
    return "upstream request rejected";
  }
}

export type Query = Record<string, string | undefined>;

/**
 * Call a Square endpoint and decode its JSON body. `path` starts with `/v2/`.
 * GET requests take `query`; POST requests take a JSON `body`.
 */
export async function squareRequest(
  cfg: SquareConfig,
  method: "GET" | "POST",
  path: string,
  opts: { query?: Query; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  if (!path.startsWith("/v2/") || path.includes("?") || path.includes("#"))
    throw new SquareError("Invalid Square API path");
  const u = new URL(cfg.baseUrl + path);
  if (
    u.origin !== new URL(cfg.baseUrl).origin ||
    !u.pathname.startsWith(`${new URL(cfg.baseUrl).pathname.replace(/\/$/, "")}/v2/`)
  ) {
    throw new SquareError("Invalid Square API path");
  }
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") u.searchParams.set(k, v);
  const shown = `${method} ${u.pathname}`;
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${cfg.token}`,
    "Square-Version": cfg.version,
    "User-Agent": USER_AGENT,
  };
  if (method === "POST") headers["Content-Type"] = "application/json";
  const payload = method === "POST" ? JSON.stringify(opts.body ?? {}) : undefined;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(u, {
        method,
        headers,
        body: payload,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      if (attempt >= MAX_ATTEMPTS) throw new SquareError(`${shown} failed: transport error after ${attempt} attempts`);
      await sleep(250 * 2 ** attempt);
      continue;
    }
    if (res.ok) {
      try {
        const body: unknown = await res.json();
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("object required");
        return body as Record<string, unknown>;
      } catch {
        throw new SquareError(`${shown} returned an invalid JSON object`);
      }
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      throw new SquareError(`${shown} failed with HTTP ${res.status}: ${await errorSummary(res)}`);
    }
    await res.body?.cancel();
    const backoff = 500 * 2 ** (attempt - 1) * (0.75 + Math.random() / 2);
    const delay = retryDelayMs(res.headers) ?? backoff;
    if (delay > MAX_WAIT_MS)
      throw new SquareError(`${shown} failed with HTTP ${res.status}; retry after ${Math.ceil(delay / 1000)} seconds`);
    log.info(`square: HTTP ${res.status} for ${shown}; retry ${attempt} in ${Math.round(delay)} ms`);
    await sleep(delay);
  }
}

// ------------------------------------------------------------------ store context

export interface SquareLocation {
  id: string;
  merchant_id?: string;
  name?: string;
  business_name?: string;
  type?: string;
  status?: string;
  currency?: string;
  country?: string;
  timezone?: string;
  created_at?: string;
  mcc?: string;
  address?: { locality?: string; administrative_district_level_1?: string; country?: string };
}

export interface StoreContext {
  merchantId: string;
  locations: SquareLocation[];
}

const storeCache = new Map<string, { at: number; store: StoreContext }>();
const STORE_TTL_MS = 60_000;
const STORE_CACHE_LIMIT = 256;

/** Merchant id and locations for this token (GET /v2/locations, cached for a minute per process). */
export async function storeContext(cfg: SquareConfig): Promise<StoreContext> {
  const key = createHash("sha256")
    .update(JSON.stringify([cfg.baseUrl, cfg.version, cfg.token]))
    .digest("hex");
  const hit = storeCache.get(key);
  if (hit && Date.now() - hit.at < STORE_TTL_MS) return hit.store;
  const body = await squareRequest(cfg, "GET", "/v2/locations");
  const locations = ((body.locations as SquareLocation[] | undefined) ?? [])
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let merchantId = locations.find((l) => l.merchant_id)?.merchant_id;
  if (!merchantId) {
    const me = await squareRequest(cfg, "GET", "/v2/merchants/me");
    merchantId = (me.merchant as { id?: string } | undefined)?.id;
  }
  if (!merchantId) throw new SquareError("could not determine the Square merchant id for this access token");
  const store = { merchantId, locations };
  for (const [cacheKey, value] of storeCache) if (Date.now() - value.at >= STORE_TTL_MS) storeCache.delete(cacheKey);
  if (!storeCache.has(key) && storeCache.size >= STORE_CACHE_LIMIT) {
    const oldest = storeCache.keys().next().value;
    if (oldest !== undefined) storeCache.delete(oldest);
  }
  storeCache.set(key, { at: Date.now(), store });
  log.debug(`square: merchant ${merchantId}, ${locations.length} locations`);
  return store;
}

/** Validate provider cursors before carrying them into the next request. */
export function nextCursor(body: Record<string, unknown>, previous?: string): string {
  if (body.cursor != null && typeof body.cursor !== "string")
    throw new SquareError("Square returned an invalid pagination cursor");
  const next = typeof body.cursor === "string" ? body.cursor : "";
  if (next && next === previous) throw new SquareError("Square returned a repeated pagination cursor");
  return next;
}

/** Forget cached store contexts (tests). */
export function clearStoreCache(): void {
  storeCache.clear();
}
