/**
 * Request plans shared by the native and commerce tables: how pushed filters become
 * Square request parameters, plus the batch lookups some tables add to a page.
 */

import { nextCursor, squareRequest } from "./client.ts";
import type { Json } from "./map.ts";
import { quantityToDecimal } from "./money.ts";
import { eqValues, rfc3339, timeRange } from "./pushdown.ts";
import type { Phase, ScanContext } from "./table.ts";

/** Square launched in 2009: an explicit lower bound for endpoints that default to "the last year". */
export const BEGINNING_OF_TIME = "2009-01-01T00:00:00.000Z";
/** SearchOrders accepts up to 10 location ids per request. */
export const LOCATIONS_PER_SEARCH = 10;
export const ORDERS_PAGE = 500;

export interface OrderColumns {
  created?: string;
  updated?: string;
  closed?: string;
  /** Column holding a status, and how its values map to Square order states. */
  status?: { column: string; toState: (v: string) => string | undefined };
  location?: string;
  customer?: string;
  source?: string;
}

/** The SearchOrders time filter: one range only, and the sort field must match it. */
function dateTimeFilter(ctx: ScanContext, cols: OrderColumns): { filter?: Json; sortField: string } {
  const choices: [string | undefined, string, string][] = [
    [cols.created, "created_at", "CREATED_AT"],
    [cols.updated, "updated_at", "UPDATED_AT"],
    [cols.closed, "closed_at", "CLOSED_AT"],
  ];
  for (const [column, field, sortField] of choices) {
    if (!column) continue;
    const { start, end } = timeRange(ctx.constraints, column);
    if (start === undefined && end === undefined) continue;
    const range: Json = {};
    if (start !== undefined) range.start_at = rfc3339(start);
    if (end !== undefined) range.end_at = rfc3339(end);
    return { filter: { [field]: range }, sortField };
  }
  return { sortField: "CREATED_AT" };
}

/** POST /v2/orders/search, one phase per chunk of ≤10 locations. */
export async function searchOrdersPhases(ctx: ScanContext, cols: OrderColumns): Promise<Phase[]> {
  const store = await ctx.store();
  let locationIds = store.locations.map((l) => l.id);
  const wantedLocations = cols.location ? eqValues(ctx.constraints, cols.location) : undefined;
  if (wantedLocations) locationIds = locationIds.filter((id) => wantedLocations.includes(id));

  // Always send an explicit state filter so DRAFT orders are included unless filtered out.
  let states = ["OPEN", "COMPLETED", "CANCELED", "DRAFT"];
  if (cols.status) {
    const wanted = eqValues(ctx.constraints, cols.status.column);
    if (wanted) {
      const mapped = wanted.map(cols.status.toState);
      // A value with no Square state (e.g. 'other') cannot be pushed: keep all states.
      if (mapped.every((x) => x !== undefined)) states = states.filter((st) => mapped.includes(st));
    }
  }
  if (states.length === 0 || locationIds.length === 0) return [];

  const { filter: dt, sortField } = dateTimeFilter(ctx, cols);
  const filter: Json = { state_filter: { states } };
  if (dt) filter.date_time_filter = dt;
  const customers = cols.customer ? eqValues(ctx.constraints, cols.customer) : undefined;
  if (customers) filter.customer_filter = { customer_ids: customers };
  const sources = cols.source ? eqValues(ctx.constraints, cols.source) : undefined;
  if (sources) filter.source_filter = { source_names: sources };

  const phases: Phase[] = [];
  for (let i = 0; i < locationIds.length; i += LOCATIONS_PER_SEARCH) {
    phases.push({
      method: "POST",
      path: "/v2/orders/search",
      rowsKey: "orders",
      body: {
        location_ids: locationIds.slice(i, i + LOCATIONS_PER_SEARCH),
        limit: ORDERS_PAGE,
        return_entries: false,
        query: { filter, sort: { sort_field: sortField, sort_order: "ASC" } },
      },
    });
  }
  return phases;
}

export interface RefundColumns {
  created: string;
  updated?: string;
  status?: string;
  location?: string;
}

/** GET /v2/refunds (ListPaymentRefunds). `begin_time` is always sent: Square defaults it to one year ago. */
export function refundsPhase(ctx: ScanContext, cols: RefundColumns): Phase {
  const created = timeRange(ctx.constraints, cols.created);
  const updated = cols.updated ? timeRange(ctx.constraints, cols.updated) : {};
  const one = (column?: string) => {
    const vs = column ? eqValues(ctx.constraints, column) : undefined;
    return vs && vs.length === 1 ? vs[0] : undefined;
  };
  return {
    method: "GET",
    path: "/v2/refunds",
    rowsKey: "refunds",
    query: {
      begin_time: created.start !== undefined ? rfc3339(Math.max(created.start, 0)) : BEGINNING_OF_TIME,
      end_time: created.end !== undefined ? rfc3339(created.end) : undefined,
      updated_at_begin_time: updated.start !== undefined ? rfc3339(updated.start) : undefined,
      updated_at_end_time: updated.end !== undefined ? rfc3339(updated.end) : undefined,
      status: one(cols.status),
      location_id: one(cols.location),
      sort_order: "ASC",
      limit: "100",
    },
  };
}

/** POST /v2/catalog/search for ITEM objects (variations come nested); `begin_time` from an updated_at lower bound. */
export function catalogItemsPhase(ctx: ScanContext, updatedColumn: string): Phase {
  const { start } = timeRange(ctx.constraints, updatedColumn);
  const body: Json = { object_types: ["ITEM"], include_deleted_objects: false, limit: 100 };
  if (start !== undefined) body.begin_time = rfc3339(Math.max(start, 0));
  return { method: "POST", path: "/v2/catalog/search", rowsKey: "objects", body };
}

/** POST /v2/customers/search with created_at / updated_at ranges. */
export function customersPhase(ctx: ScanContext, createdColumn: string, updatedColumn: string): Phase {
  const filter: Json = {};
  for (const [column, field] of [
    [createdColumn, "created_at"],
    [updatedColumn, "updated_at"],
  ] as const) {
    const { start, end } = timeRange(ctx.constraints, column);
    if (start === undefined && end === undefined) continue;
    filter[field] = {
      ...(start !== undefined ? { start_at: rfc3339(Math.max(start, 0)) } : {}),
      ...(end !== undefined ? { end_at: rfc3339(end) } : {}),
    };
  }
  return {
    method: "POST",
    path: "/v2/customers/search",
    rowsKey: "customers",
    body: { limit: 100, query: { filter, sort: { field: "CREATED_AT", order: "ASC" } } },
  };
}

const chunks = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

/** Units IN_STOCK per catalog object, summed across locations (Inventory API batch counts). */
export async function inventoryInStock(ctx: ScanContext, ids: string[]): Promise<Map<string, bigint>> {
  const totals = new Map<string, bigint>();
  for (const batch of chunks([...new Set(ids)], 1000)) {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const body = await squareRequest(ctx.cfg, "POST", "/v2/inventory/counts/batch-retrieve", {
        body: { catalog_object_ids: batch, states: ["IN_STOCK"], limit: 1000, ...(cursor ? { cursor } : {}) },
      });
      for (const c of (body.counts as Json[] | undefined) ?? []) {
        if (c.state !== "IN_STOCK") continue;
        const q = quantityToDecimal(c.quantity) ?? 0n;
        totals.set(c.catalog_object_id, (totals.get(c.catalog_object_id) ?? 0n) + q);
      }
      cursor = nextCursor(body, cursor) || undefined;
      if (cursor && seen.has(cursor)) throw new Error("Square returned a repeated inventory cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
  // DECIMAL(18,5) units → whole units (truncated toward zero).
  return new Map([...totals].map(([k, v]) => [k, v / 100000n]));
}

/** Item id and SKU for variation ids (POST /v2/catalog/batch-retrieve, deleted objects included). */
export async function variationInfo(
  ctx: ScanContext,
  ids: string[],
): Promise<Map<string, { itemId: string | null; sku: string | null }>> {
  const out = new Map<string, { itemId: string | null; sku: string | null }>();
  for (const batch of chunks([...new Set(ids)], 1000)) {
    const body = await squareRequest(ctx.cfg, "POST", "/v2/catalog/batch-retrieve", {
      body: { object_ids: batch, include_deleted_objects: true },
    });
    for (const o of (body.objects as Json[] | undefined) ?? []) {
      const vd = o.item_variation_data ?? {};
      out.set(o.id, {
        itemId: typeof vd.item_id === "string" ? vd.item_id : null,
        sku: typeof vd.sku === "string" && vd.sku ? vd.sku : null,
      });
    }
  }
  return out;
}
