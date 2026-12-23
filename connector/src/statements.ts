import { ConnectorError } from "./errors";

type Argument = string | number | null | Uint8Array;

function toArgument(value: unknown): Argument {
  if (value === null) return value;
  if (typeof value === "string" || typeof value === "number") return value;
  const bytes = (value as { base64?: unknown }).base64;
  if (typeof bytes === "string") {
    try {
      return Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0));
    } catch {
      // Reported below, without the value.
    }
  }
  throw new ConnectorError("INVALID_REQUEST", "Unknown kind of argument");
}

/** prepareAll turns the statements of a request into D1's. */
export function prepareAll(
  db: D1Database,
  statements: unknown,
): D1PreparedStatement[] {
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new ConnectorError("INVALID_REQUEST", "No statements");
  }
  return statements.map((statement: { sql?: unknown; args?: unknown }) => {
    const args = statement?.args ?? [];
    if (typeof statement?.sql !== "string" || !Array.isArray(args)) {
      throw new ConnectorError("INVALID_REQUEST", "Not a statement");
    }
    return db.prepare(statement.sql).bind(...args.map(toArgument));
  });
}

/** sqlOf joins the SQL of statements that prepareAll accepted. */
export function sqlOf(statements: unknown): string {
  return (statements as Array<{ sql: string }>).map(({ sql }) => sql).join(" ");
}

/** resultsOf keeps what D1 reports about each statement. */
export function resultsOf(results: D1Result[]) {
  return results.map(({ results, meta }) => ({ results, meta }));
}
