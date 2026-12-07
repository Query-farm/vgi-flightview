/**
 * Assemble the functions into the catalog DuckDB attaches.
 *
 * To add a function: write it (see `destinations.ts` / `flights.ts`), then add
 * it to `FUNCTIONS` below.
 */

import { type CatalogDescriptor, utf8, type VgiFunction } from "@query-farm/vgi";
import { nonstopDestinations } from "./destinations.ts";
import { connectingFlights, directFlights } from "./flights.ts";
import { BASE_URL_OPTION, DEFAULT_BASE_URL } from "./flightview_api.ts";
import { CATALOG_COMMENT, CATALOG_NAME, CATALOG_TAGS, SCHEMA_COMMENT, SCHEMA_TAGS, SOURCE_URL } from "./meta.ts";

export const FUNCTIONS: VgiFunction[] = [nonstopDestinations, directFlights, connectingFlights];

interface Example {
  description: string;
  sql: string;
}

/**
 * Publish each function's examples as `vgi.example_queries` (with descriptions).
 *
 * Overloads share one SQL name, so their examples are merged per name.
 * Returns every example, for the schema-level list.
 */
function stampExampleQueries(functions: VgiFunction[]): Example[] {
  const byName = new Map<string, Example[]>();
  for (const fn of functions) {
    const bucket = byName.get(fn.meta.name) ?? [];
    byName.set(fn.meta.name, bucket);
    for (const ex of fn.meta.examples ?? []) {
      if (!bucket.some((e) => e.sql === ex.sql)) bucket.push({ description: ex.description, sql: ex.sql });
    }
  }
  for (const fn of functions) {
    fn.meta.tags = { ...fn.meta.tags, "vgi.example_queries": JSON.stringify(byName.get(fn.meta.name)) };
  }
  return [...byName.values()].flat();
}

const ALL_EXAMPLES = stampExampleQueries(FUNCTIONS);

export const CATALOG: CatalogDescriptor = {
  name: CATALOG_NAME,
  comment: CATALOG_COMMENT,
  sourceUrl: SOURCE_URL,
  tags: CATALOG_TAGS,
  attachOptions: [
    {
      name: BASE_URL_OPTION,
      description:
        "Root URL of the FlightView RouteMapper services. Defaults to the public endpoint; set it to use a proxy or a mock.",
      type: utf8(),
      default: DEFAULT_BASE_URL,
    },
  ],
  schemas: [
    {
      path: ["main"],
      comment: SCHEMA_COMMENT,
      functions: FUNCTIONS,
      tags: { ...SCHEMA_TAGS, "vgi.example_queries": JSON.stringify(ALL_EXAMPLES) },
    },
  ],
};
