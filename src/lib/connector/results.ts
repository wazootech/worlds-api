import { ConnectorFailure, parseAnswer } from "./answer";

/** Row is one row, by column name. */
export type Row = Record<string, unknown>;

/** Result is what D1 returns for one statement. */
export type Result = import("@cloudflare/workers-types").D1Result<Row>;

/** resultOf makes a D1 result of rows, when nothing was written. */
export function resultOf(results: Row[], meta: Partial<Result["meta"]> = {}) {
  return {
    success: true,
    results,
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: 0,
      rows_written: 0,
      last_row_id: 0,
      changed_db: false,
      changes: 0,
      ...meta,
    },
  } satisfies Result;
}

const isObject = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** resultsOf reads `{ results }`, and checks that it answers every statement. */
export function resultsOf(text: string, count: number): Result[] {
  const { results } = parseAnswer(text);
  if (Array.isArray(results) && results.length === count) {
    return results.map((result: unknown) => {
      const { results: rows, meta } = isObject(result) ? result : {};
      if (Array.isArray(rows) && rows.every(isObject) && isObject(meta)) {
        return resultOf(rows, meta);
      }
      throw new ConnectorFailure("UNREACHABLE", "Not a result");
    });
  }
  throw new ConnectorFailure("UNREACHABLE", "Not the results");
}
