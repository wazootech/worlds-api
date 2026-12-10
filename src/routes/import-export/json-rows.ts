import { z } from "@hono/zod-openapi";
import { isBlankNodeLabel, type QuadRow } from "./nquads";

/** A subject or graph: an address, or a blank node the way exports write it. */
const node = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith("_:") || isBlankNodeLabel(value), {
    message: "is not a valid blank node label",
  });

const rowSchema = z.object({
  subject: node,
  predicate: z
    .string()
    .min(1)
    .refine((value) => !value.startsWith("_:"), {
      message: "cannot be a blank node",
    }),
  object: z.string(),
  graph: z.union([z.literal(""), node]).nullish(),
});

/** A JSON import that cannot be read. The message says what to change. */
export class JsonRowsError extends Error {}

/**
 * Reads the rows of a JSON import: an array of rows, or the `{ "quads": [...] }`
 * object that a JSON export returns.
 */
export function parseJsonRows(data: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (error) {
    throw new JsonRowsError(
      `Could not parse application/json: ${(error as Error).message}`,
    );
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : (parsed as { quads?: unknown } | null)?.quads;
  if (!Array.isArray(rows)) {
    throw new JsonRowsError(
      'JSON data must be an array of rows, or an object with that array as "quads"',
    );
  }
  return rows;
}

/** Checks every row, and names the first one that is wrong. */
export function checkJsonRows(rows: unknown[]): QuadRow[] {
  return rows.map((row, index) => {
    const result = rowSchema.safeParse(row);
    if (result.success) {
      return { ...result.data, graph: result.data.graph || undefined };
    }
    const issue = result.error.issues[0]!;
    const field = issue.path.length > 0 ? ` "${issue.path.join(".")}"` : "";
    throw new JsonRowsError(`Row ${index + 1}${field}: ${issue.message}`);
  });
}
