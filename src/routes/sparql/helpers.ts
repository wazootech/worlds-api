import { SparqlParser } from "@wazootech/sparql-engine/parser";
import { ResponseSizeError, type ResponseSize } from "./response-size";

/**
 * The engine rejects timeouts with this exact message (WazooSparqlEngine's
 * composed timeout/abort controller), so the
 * route maps it back to the documented QUERY_TIMEOUT error code without its
 * own timer.
 */
export const SPARQL_TIMEOUT_MESSAGE = "SPARQL query timed out";

/**
 * TRUNCATED_HEADER is "true" on a SELECT answer that leaves out results. Like
 * X-Next-Offset on an export, it is there only when there is more: the SPARQL
 * results body has no standard field for it.
 */
export const TRUNCATED_HEADER = "X-Results-Truncated";

/**
 * rowLimitOf returns the limit when the engine stopped a request for building
 * too many rows, and undefined for any other error. Goes by the error's fields,
 * so it works whichever copy of the engine threw it.
 */
function rowLimitOf(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const { errorKind, kind, limit } = error as Error & {
    errorKind?: unknown;
    kind?: unknown;
    limit?: unknown;
  };
  return errorKind === "sparql-limit" &&
    kind === "rows" &&
    typeof limit === "number"
    ? limit
    : undefined;
}

/**
 * tooLargeMessage returns what to tell the client when a request reached the
 * row limit or its result the size limit, and undefined for any other error.
 */
export function tooLargeMessage(error: unknown): string | undefined {
  if (error instanceof ResponseSizeError) return error.message;
  const rowLimit = rowLimitOf(error);
  return rowLimit === undefined ? undefined : rowLimitMessage(rowLimit);
}

/** rowLimitMessage says which limit a request reached and how to stay under it. */
function rowLimitMessage(limit: number): string {
  return `The SPARQL request was stopped at the limit of ${limit} rows; a stopped update writes nothing. Every row built while it runs counts, not only the rows returned, so LIMIT and FILTER do not help. Long text, or much more work than usual for each row, reaches the limit with fewer rows. Use more specific subjects, predicates or objects, connect the patterns through shared variables, or split it into smaller requests.`;
}

/**
 * materializeBindings drains SPARQL bindings before the response is
 * serialized. Engines may hand back a live stream; stream-evaluation errors
 * (e.g., an unhandled term comparator while sorting on an unbound OPTIONAL
 * variable) otherwise fire asynchronously during JSON serialization and
 * escape the route's try/catch, crashing the Worker with Error 1101.
 * Draining here turns those errors into a rejection the route can map to a
 * structured response. Each row it keeps counts towards size, which throws
 * when the body would pass its limit. It keeps at most maxRows rows, and cut
 * says whether there were more.
 */
export async function materializeBindings(
  bindings: unknown,
  maxRows: number,
  size: ResponseSize,
): Promise<{ rows: unknown; cut: boolean }> {
  const count = (row: unknown, index: number) => {
    if (index > 0) size.take(1); // the comma
    size.add(row);
  };
  if (Array.isArray(bindings)) {
    const rows = bindings.slice(0, maxRows);
    rows.forEach(count);
    return { rows, cut: bindings.length > maxRows };
  }
  const iterable = bindings as
    | {
        [Symbol.asyncIterator](): AsyncIterator<unknown>;
      }
    | undefined;
  if (iterable && typeof iterable[Symbol.asyncIterator] === "function") {
    const rows: unknown[] = [];
    for await (const row of iterable as AsyncIterable<unknown>) {
      // One row past the limit shows that there are more, and ends the drain.
      if (rows.length >= maxRows) return { rows, cut: true };
      count(row, rows.length);
      rows.push(row);
    }
    return { rows, cut: false };
  }
  size.add(bindings);
  return { rows: bindings, cut: false };
}

/**
 * Parses the query with the same parser configuration the engine uses and
 * reports whether it is a query or an update. Throws on a syntax error.
 */
export function classifySparql(query: string): "query" | "update" {
  return new SparqlParser().parse(query).type;
}
