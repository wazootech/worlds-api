import { base64url } from "./signing";

/** Argument is a value that D1 can bind. */
export type Argument = string | number | null | Uint8Array;

/** Statement is SQL with its arguments, before it is sent. */
export interface Statement {
  sql: string;
  args: Argument[];
}

/** toArgument converts what D1 accepts, and refuses the rest as D1 does. */
export function toArgument(value: unknown): Argument {
  if (value === null || typeof value === "number") return value;
  // Half of a character pair is not text. D1 replaces it in the same way.
  if (typeof value === "string") {
    return value.replace(/\p{Surrogate}/gu, "\uFFFD");
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  throw new TypeError(`D1_TYPE_ERROR: Type '${typeof value}' not supported`);
}

/** statementsBody is the JSON of statements for `/v1/read` and `/v1/write`. */
export function statementsBody(
  statements: readonly Statement[],
  more: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    statements: statements.map(({ sql, args }) => ({
      sql,
      args: args.map((arg) =>
        arg instanceof Uint8Array ? { base64: base64(arg) } : arg,
      ),
    })),
    ...more,
  });
}

/** The connector reads the standard alphabet; padding is optional there. */
function base64(bytes: Uint8Array): string {
  return base64url(bytes).replaceAll("-", "+").replaceAll("_", "/");
}
