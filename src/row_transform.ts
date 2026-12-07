/**
 * Shared plumbing for the row-transform ("blended" table in-out) functions.
 *
 * A row-transform function's positional arguments are per-row input columns,
 * so one registration serves every call shape:
 *
 *   direct_flights('RIC', 'BOS')                                  -- literals: one input row
 *   FROM routes r, LATERAL direct_flights(r.origin, r.destination) -- columns: streamed rows
 *
 * Each input batch arrives in `process`; we call FlightView once per distinct
 * input row and emit one output batch, tagging every output row with the index
 * of the input row it came from (`parentRowsMetadata`) so DuckDB can pair them.
 */

import { parentRowsMetadata, type VgiBatch } from "@query-farm/vgi";

/** The most input rows DuckDB sends in one call: bounds each call's latency (one HTTP request per row). */
export const INPUT_ROWS_PER_CALL = 25;

/** Read column `name` of row `i` as a string, or null. */
function cell(batch: VgiBatch, name: string, i: number): string | null {
  const v = batch.getChild(name)?.get(i);
  return typeof v === "string" ? v : v == null ? null : String(v);
}

/**
 * Run `fetch` for each input row whose `columns` are all non-NULL and collect
 * its output rows with their parent-row indexes. Rows with a NULL input produce
 * no output. Identical inputs within a batch reuse one result.
 */
export async function perInputRow<T>(
  batch: VgiBatch,
  columns: readonly string[],
  fetch: (values: string[]) => Promise<T[]>,
): Promise<{ rows: T[]; metadata: Map<string, string> }> {
  const rows: T[] = [];
  const parents: number[] = [];
  const memo = new Map<string, T[]>();
  for (let i = 0; i < batch.numRows; i++) {
    const values = columns.map((c) => cell(batch, c, i));
    if (values.some((v) => v === null)) continue;
    const key = JSON.stringify(values);
    let result = memo.get(key);
    if (!result) {
      result = await fetch(values as string[]);
      memo.set(key, result);
    }
    for (const row of result) {
      rows.push(row);
      parents.push(i);
    }
  }
  return { rows, metadata: parentRowsMetadata(parents, rows.length) };
}
