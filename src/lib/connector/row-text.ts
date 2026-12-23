import { ConnectorFailure } from "./answer";
import type { Row } from "./results";

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * rowsAsJson is a WITH clause of `wazoo_rows`: each row as a JSON list `j`. A
 * letter before texts tells them from bytes, which JSON doesn't have. Some
 * versions of SQLite write decimals with only 15 digits. The engine stores none.
 */
export function rowsAsJson(sql: string, columns: readonly string[]): string {
  const values = columns.map(quoted).map((column) => {
    const text = `iif(typeof(${column}) = 'text', 't' || ${column}, ${column})`;
    return `iif(typeof(${column}) = 'blob', 'b' || hex(${column}), ${text})`;
  });
  return `WITH wazoo_rows AS MATERIALIZED (SELECT json_array(${values.join(", ")}) AS j FROM (${sql}))`;
}

function valueOf(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value[0] !== "b") return value.slice(1);
  // D1 returns bytes as a list of numbers.
  return (value.slice(1).match(/../g) ?? []).map((pair) => parseInt(pair, 16));
}

/** toRows reads a JSON list of what rowsAsJson made. */
export function toRows(text: string, columns: readonly string[]): Row[] {
  try {
    return (JSON.parse(text) as unknown[][]).map((values) =>
      Object.fromEntries(columns.map((name, i) => [name, valueOf(values[i])])),
    );
  } catch {
    throw new ConnectorFailure("UNREACHABLE", "Not a list of rows");
  }
}
