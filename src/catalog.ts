/**
 * Assemble the `square` catalog: the `main` (Square-shaped) and `commerce`
 * (shared vocabulary) schemas, the `square` secret type and the include_pii option.
 */

import { bool, type CatalogDescriptor, type TableDescriptor, type VgiFunction } from "@query-farm/vgi";
import {
  CATALOG_COMMENT,
  CATALOG_NAME,
  CATALOG_TAGS,
  COMMERCE_COMMENT,
  COMMERCE_SCHEMA_TAGS,
  SCHEMA_COMMENT,
  SCHEMA_TAGS,
  SOURCE_URL,
} from "./meta.ts";
import { SQUARE_SECRET_TYPE } from "./square/client.ts";
import { COMMERCE_TABLES } from "./square/commerce.ts";
import { FUNCTIONS } from "./square/functions.ts";
import { NATIVE_TABLES } from "./square/native.ts";

export { COMMERCE_TABLES, NATIVE_TABLES };

interface Example {
  description: string;
  sql: string;
}

/** Publish each function's examples as `vgi.example_queries`; return them all for the schema. */
function stampExampleQueries(functions: VgiFunction[]): Example[] {
  const all: Example[] = [];
  for (const fn of functions) {
    const ex = (fn.meta.examples ?? []).map((e) => ({ description: e.description, sql: e.sql }));
    fn.meta.tags = { ...fn.meta.tags, "vgi.example_queries": JSON.stringify(ex) };
    all.push(...ex);
  }
  return all;
}

const FUNCTION_EXAMPLES = stampExampleQueries(FUNCTIONS);

const tableExamples = (tables: TableDescriptor[]): Example[] =>
  tables.flatMap((t) => JSON.parse(t.tags?.["vgi.example_queries"] ?? "[]") as Example[]);

export const CATALOG: CatalogDescriptor = {
  name: CATALOG_NAME,
  comment: CATALOG_COMMENT,
  sourceUrl: SOURCE_URL,
  tags: CATALOG_TAGS,
  secretTypes: [SQUARE_SECRET_TYPE],
  attachOptions: [
    {
      name: "include_pii",
      description:
        "Return customer personal data (email, names, phone) in the customer and order tables. Default false: those columns are NULL.",
      type: bool,
      default: false,
    },
  ],
  schemas: [
    {
      path: ["main"],
      comment: SCHEMA_COMMENT,
      functions: FUNCTIONS,
      tables: NATIVE_TABLES,
      tags: {
        ...SCHEMA_TAGS,
        "vgi.example_queries": JSON.stringify([...tableExamples(NATIVE_TABLES), ...FUNCTION_EXAMPLES]),
      },
    },
    {
      path: ["commerce"],
      comment: COMMERCE_COMMENT,
      tables: COMMERCE_TABLES,
      tags: { ...COMMERCE_SCHEMA_TAGS, "vgi.example_queries": JSON.stringify(tableExamples(COMMERCE_TABLES)) },
    },
  ],
};
