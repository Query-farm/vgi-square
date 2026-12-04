/**
 * One factory for every Square-backed catalog table.
 *
 * A spec names its columns and a `plan`: the paged requests a scan makes, derived
 * from the pushed filters and the store's locations. The factory turns it into a
 * table whose scan function:
 *
 * - streams one Square page per Arrow batch;
 * - keeps its cursor (phase index + Square cursor) in serializable state, so a scan
 *   resumes on any process over HTTP and survives rate-limit pauses;
 * - reads the `square` secret on every call and never stores it in state;
 * - pushes filters down (narrowing only) and lets the SDK re-apply them exactly.
 */

import {
  attachOption,
  batchFromColumns,
  bool,
  constraintRecord,
  decimal128,
  defineTableFunction,
  formatPushedFilters,
  int32,
  int64,
  list,
  schema,
  type TableDescriptor,
  timestampMicros,
  utf8,
  type VgiDataType,
  type VgiFunction,
  type VgiSchema,
} from "@query-farm/vgi";
import { log } from "../log.ts";
import { type Category, column, objectTags } from "../meta.ts";
import {
  configFromSecrets,
  nextCursor,
  SECRET_TYPE,
  type SquareConfig,
  type StoreContext,
  squareRequest,
  storeContext,
} from "./client.ts";
import type { Json, Row } from "./map.ts";
import { MONEY_PRECISION, MONEY_SCALE } from "./money.ts";
import { type Constraint, constraintsOf } from "./pushdown.ts";

// ------------------------------------------------------------------ columns

export interface Col {
  name: string;
  type: VgiDataType;
  /** DuckDB spelling, for vgi.result_columns_schema. */
  sqlType: string;
  doc: string;
  nullable: boolean;
}

const mk = (name: string, type: VgiDataType, sqlType: string, doc: string, nullable: boolean): Col => ({
  name,
  type,
  sqlType,
  doc,
  nullable,
});

/** Column constructors. Pass `false` as the last argument for NOT NULL. */
export const C = {
  str: (name: string, doc: string, nullable = true) => mk(name, utf8(), "VARCHAR", doc, nullable),
  time: (name: string, doc: string, nullable = true) =>
    mk(name, timestampMicros("UTC"), "TIMESTAMP WITH TIME ZONE", doc, nullable),
  money: (name: string, doc: string, nullable = true) =>
    mk(name, decimal128(MONEY_PRECISION, MONEY_SCALE), `DECIMAL(${MONEY_PRECISION},${MONEY_SCALE})`, doc, nullable),
  qty4: (name: string, doc: string, nullable = true) => mk(name, decimal128(18, 4), "DECIMAL(18,4)", doc, nullable),
  qty: (name: string, doc: string, nullable = true) => mk(name, decimal128(18, 5), "DECIMAL(18,5)", doc, nullable),
  int: (name: string, doc: string, nullable = true) => mk(name, int32, "INTEGER", doc, nullable),
  big: (name: string, doc: string, nullable = true) => mk(name, int64(), "BIGINT", doc, nullable),
  bool: (name: string, doc: string, nullable = true) => mk(name, bool, "BOOLEAN", doc, nullable),
  strList: (name: string, doc: string, nullable = true) => mk(name, list(utf8()), "VARCHAR[]", doc, nullable),
};

export function schemaOf(columns: Col[]): VgiSchema {
  return schema(columns.map((c) => column(c.name, c.type, c.doc, c.nullable)));
}

// ------------------------------------------------------------------ specs

/** One paged Square request of a scan. */
export interface Phase {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  /** Key of the response array (or single object) holding the rows. */
  rowsKey: string;
}

/** What a plan and a row mapper see. */
export interface ScanContext {
  cfg: SquareConfig;
  constraints: Constraint[];
  /** Columns the scan must fill (projection plus filter columns). */
  needed: Set<string>;
  includePii: boolean;
  store: () => Promise<StoreContext>;
}

export interface TableSpec {
  name: string;
  schema: "main" | "commerce";
  title: string;
  description: string;
  category: Category;
  keywords: string;
  docLlm: string;
  docMd: string;
  /** Plain-language note on what pushes down (appended to the docs). */
  pushdown: string;
  columns: Col[];
  primaryKey: string[];
  /** Foreign keys to another table's primary key in the same schema (only ones every row satisfies). */
  foreignKeys?: { columns: string[]; table: string; refColumns: string[] }[];
  examples: { sql: string; description: string }[];
  plan: (ctx: ScanContext) => Promise<Phase[]>;
  rows: (items: Json[], ctx: ScanContext) => Promise<Row[]>;
}

interface ScanState {
  phase: number;
  cursor: string;
}

/** Read the include_pii ATTACH option (default false). */
export function includePiiOf(attachData: Uint8Array | null | undefined): boolean {
  let v: unknown;
  try {
    v = attachOption(attachData, "include_pii");
  } catch {
    v = undefined;
  }
  return v === true || v === "true" || v === 1 || v === 1n;
}

/** Columns referenced anywhere in the pushed filters (including under OR/NOT). */
function filterColumns(filters: unknown): string[] {
  const out: string[] = [];
  const walk = (e: unknown) => {
    if (!e || typeof e !== "object") return;
    const n = e as Record<string, unknown>;
    if (n.node === "column_ref" && typeof n.columnName === "string") out.push(n.columnName);
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") walk(v);
    }
  };
  walk(filters);
  return out;
}

function tagsOf(spec: TableSpec): Record<string, string> {
  return {
    domain: "commerce",
    ...objectTags({
      title: spec.title,
      category: spec.category,
      keywords: spec.keywords,
      docLlm: `${spec.docLlm} Pushdown: ${spec.pushdown}`,
      docMd: `${spec.docMd}\n\n**Pushdown:** ${spec.pushdown}`,
    }),
    "vgi.result_columns_schema": JSON.stringify(
      spec.columns.map((c) => ({ name: c.name, type: c.sqlType, description: c.doc })),
    ),
  };
}

function scanFunction(spec: TableSpec): VgiFunction {
  const outSchema = schemaOf(spec.columns);
  return defineTableFunction<Record<string, never>, ScanState>({
    name: `${spec.schema}_${spec.name}_scan`,
    description: `Scan backing the ${spec.schema}.${spec.name} table`,
    filterPushdown: true,
    projectionPushdown: true,
    // DuckDB drops pushed predicates from its plan; the SDK re-applies them exactly,
    // so translating a predicate only ever narrows what Square returns.
    autoApplyFilters: true,
    onBind: (params) =>
      params.resolvedSecretsProvided
        ? { outputSchema: outSchema }
        : { outputSchema: outSchema, lookupSecretTypes: [SECRET_TYPE] },
    initialState: () => ({ phase: 0, cursor: "" }),
    process: async (params, state, out) => {
      const cfg = configFromSecrets(params.secrets);
      const constraints = constraintsOf(params.pushdownFilters);
      const needed = new Set(params.outputSchema.fields.map((f) => f.name));
      for (const c of filterColumns(params.pushdownFilters?.filters)) needed.add(c);
      let store: StoreContext | undefined;
      const ctx: ScanContext = {
        cfg,
        constraints,
        needed,
        includePii: includePiiOf(params.initCall.bind_call.attach_opaque_data),
        store: async () => {
          store ??= await storeContext(cfg);
          return store;
        },
      };
      log.debug(`${spec.schema}.${spec.name}: pushed filters ${formatPushedFilters(params.pushdownFilters)}`);
      const full = params.initCall.output_schema;
      const phases = await spec.plan(ctx);

      // Loop until a page yields rows or the scan ends, so no empty batches go out.
      for (let emptyPages = 0; emptyPages < 100; emptyPages++) {
        const phase = phases[state.phase];
        if (!phase) {
          out.finish();
          return;
        }
        const cursor = state.cursor || undefined;
        const body =
          phase.method === "GET"
            ? await squareRequest(cfg, "GET", phase.path, { query: { ...phase.query, cursor } })
            : await squareRequest(cfg, "POST", phase.path, { body: { ...phase.body, ...(cursor ? { cursor } : {}) } });
        const raw = body[phase.rowsKey];
        const items = (Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : []) as Json[];
        const next = nextCursor(body, cursor);
        if (next) state.cursor = next;
        else {
          state.phase += 1;
          state.cursor = "";
        }
        const rows = await spec.rows(items, ctx);
        if (rows.length === 0) continue;
        const cols: Record<string, unknown[]> = {};
        for (const f of full.fields) {
          cols[f.name] = needed.has(f.name) ? rows.map((r) => r[f.name] ?? null) : rows.map(() => null);
        }
        out.emit(batchFromColumns(cols, full));
        return;
      }
      throw new Error("Square returned too many consecutive empty pages");
    },
    tags: tagsOf(spec),
  });
}

/** Build the catalog table for a spec (NOT NULL / PRIMARY KEY constraints included). */
export function defineSquareTable(spec: TableSpec): TableDescriptor {
  const record = (id: string, kind: "NOT_NULL" | "PRIMARY_KEY", columns: string[]) =>
    constraintRecord({
      schemaPath: [spec.schema],
      table: spec.name,
      id,
      kind,
      columns: columns.map((c) => [c]),
      enforcement: "ENFORCED",
      validation: "ALL_ROWS",
    });
  const fks = (spec.foreignKeys ?? []).map((fk) =>
    constraintRecord({
      schemaPath: [spec.schema],
      table: spec.name,
      id: `fk_${fk.columns.join("_")}_${fk.table}`,
      kind: "FOREIGN_KEY",
      columns: fk.columns.map((c) => [c]),
      enforcement: "ENFORCED",
      validation: "ALL_ROWS",
      references: {
        schemaPath: [spec.schema],
        table: fk.table,
        columns: fk.refColumns.map((c) => [c]),
        constraintId: "pk",
      },
    }),
  );
  const notNull = spec.columns
    .filter((c) => !c.nullable)
    .map((c) => record(`${c.name}_not_null`, "NOT_NULL", [c.name]));
  return {
    name: spec.name,
    comment: spec.description,
    columns: schemaOf(spec.columns),
    function: scanFunction(spec),
    constraints: [
      ...notNull,
      ...(spec.primaryKey.length ? [record("pk", "PRIMARY_KEY", spec.primaryKey)] : []),
      ...fks,
    ],
    tags: { ...tagsOf(spec), "vgi.example_queries": JSON.stringify(spec.examples) },
  };
}
