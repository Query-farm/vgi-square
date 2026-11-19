/**
 * Turn DuckDB's pushed-down WHERE predicates into Square request filters.
 *
 * Every table scan sets `autoApplyFilters: true`, so the SDK re-applies each pushed
 * predicate to every batch exactly. Translation therefore only has to NARROW the
 * request without ever dropping a matching row: anything not expressible is simply
 * not sent, and time bounds are widened by a second so rounding never loses a row.
 * Only top-level conjuncts are translated; predicates under OR/NOT stay with the SDK.
 */

import type { PushdownFilters } from "@query-farm/vgi";

type Expr = PushdownFilters["filters"][number];
type Op = "eq" | "ne" | "gt" | "ge" | "lt" | "le";

/** One translatable constraint on a column. */
export type Constraint =
  | { kind: "cmp"; column: string; op: Op; value: unknown }
  | { kind: "in"; column: string; values: unknown[] };

const FLIP: Record<string, Op> = { eq: "eq", ne: "ne", gt: "lt", ge: "le", lt: "gt", le: "ge" };

function unwrap(e: Expr): Expr {
  return e.node === "cast" ? unwrap(e.expression) : e;
}

function one(e: Expr, out: Constraint[]): void {
  if (e.node === "and") {
    for (const c of e.children) one(c, out);
    return;
  }
  if (e.node === "comparison" && e.op in FLIP) {
    const [l, r] = [unwrap(e.left), unwrap(e.right)];
    if (l.node === "column_ref" && r.node === "literal" && r.value != null) {
      out.push({ kind: "cmp", column: l.columnName, op: e.op as Op, value: r.value });
    } else if (r.node === "column_ref" && l.node === "literal" && l.value != null) {
      out.push({ kind: "cmp", column: r.columnName, op: FLIP[e.op] ?? "eq", value: l.value });
    }
    return;
  }
  if (e.node === "in" && !e.negated && e.set.kind === "literal") {
    const col = unwrap(e.expression);
    const values = e.set.values.filter((v) => v != null);
    if (col.node === "column_ref" && values.length > 0 && values.length === e.set.values.length) {
      out.push({ kind: "in", column: col.columnName, values });
    }
  }
}

/** The top-level, translatable constraints of a scan's pushed filters. */
export function constraintsOf(filters: PushdownFilters | undefined): Constraint[] {
  const out: Constraint[] = [];
  for (const f of filters?.filters ?? []) one(f, out);
  return out;
}

/** A pushed literal for a TIMESTAMPTZ column as epoch milliseconds. */
export function toEpochMs(v: unknown): number | undefined {
  if (typeof v === "bigint") return Number(v / 1000n); // microseconds
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/** Widening applied to every pushed time bound. */
export const TIME_SLACK_MS = 1000;

/** Lower/upper bounds (epoch ms, already widened) implied for a time column. */
export function timeRange(constraints: Constraint[], column: string): { start?: number; end?: number } {
  let start: number | undefined;
  let end: number | undefined;
  for (const c of constraints) {
    if (c.column !== column || c.kind !== "cmp") continue;
    const ms = toEpochMs(c.value);
    if (ms === undefined) continue;
    if (c.op === "gt" || c.op === "ge" || c.op === "eq") start = Math.max(start ?? -Infinity, ms - TIME_SLACK_MS);
    if (c.op === "lt" || c.op === "le" || c.op === "eq") end = Math.min(end ?? Infinity, ms + TIME_SLACK_MS);
  }
  return { start, end };
}

/** RFC 3339 (UTC) for epoch ms. */
export function rfc3339(ms: number): string {
  return new Date(ms).toISOString();
}

/** Equality / IN values pushed for a column (as strings), or undefined if unconstrained. */
export function eqValues(constraints: Constraint[], column: string): string[] | undefined {
  let set: string[] | undefined;
  for (const c of constraints) {
    if (c.column !== column) continue;
    let vs: string[] | undefined;
    if (c.kind === "cmp" && c.op === "eq" && ["string", "bigint", "number"].includes(typeof c.value)) {
      vs = [String(c.value)];
    } else if (c.kind === "in") vs = c.values.map(String);
    if (!vs) continue;
    set = set ? set.filter((v) => vs.includes(v)) : [...new Set(vs)];
  }
  return set;
}
