import { type Limit, limitOf } from "./limits";

/** The connector's own codes, and those for when it is not the one answering. */
const CODES = [
  "INVALID_REQUEST",
  "UNAUTHORIZED",
  "REQUEST_EXPIRED",
  "NOT_FOUND",
  "ALREADY_APPLIED",
  "TRANSFER_INCOMPLETE",
  "PIECE_CONFLICT",
  "TOO_LARGE",
  "CHECKSUM_MISMATCH",
  "DATABASE_ERROR",
  "VECTOR_ERROR",
  "INTERNAL",
  "NO_VECTOR_INDEX",
  "UNKNOWN",
  "UNREACHABLE",
  "DAILY_LIMIT",
  "ROWS_READ_LIMIT",
  "ROWS_WRITTEN_LIMIT",
  "DATABASE_FULL",
  "STORAGE_FULL",
  "CPU_LIMIT",
  "ANSWER_TOO_LARGE",
  "BUSY",
] as const;

/** ConnectorFailure is a request that the connector did not do. */
export class ConnectorFailure extends Error {
  /** The limit of Cloudflare that caused it, also when the result is unknown. */
  readonly limit?: Limit;

  constructor(
    readonly code: (typeof CODES)[number],
    message: string = code,
    options?: ErrorOptions & { limit?: Limit },
  ) {
    super(message, options);
    this.name = "ConnectorFailure";
    this.limit = options?.limit ?? limitOf(code);
  }
}

/** Reads at most `limit` bytes. The user's account could send any amount. */
async function readText(
  response: Response,
  limit: number,
  grow?: (size: number) => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop cancels the rest of the answer.
    if (size > limit) throw new ConnectorFailure("ANSWER_TOO_LARGE");
    grow?.(size);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** parseAnswer reads JSON that should be an object. */
export function parseAnswer(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Reported below, without the text: it can hold a fact.
  }
  throw new ConnectorFailure("UNREACHABLE", "The answer is not an object");
}

const NAME = "[\\w.]{1,64}";
/** The errors that the engine reads, which only have names from the schema. */
const READABLE = new RegExp(
  `^(no such (table|column): ${NAME}|table ${NAME} has no column named ${NAME}|` +
    `(UNIQUE|NOT NULL|CHECK|PRIMARY KEY) constraint failed: (${NAME}(, ${NAME}){0,9}|index '${NAME}'))$`,
);

/** Anything else could be words that someone wants in our logs. */
function messageOf(code: string, message: unknown): string {
  if (typeof message !== "string") return code;
  return READABLE.test(message)
    ? message
    : `${code} (${message.length} characters)`;
}

/**
 * answerText returns the body of a good answer, and throws for any other. The
 * user controls the connector, so nothing in its answer is trusted. `grow` gets
 * the size of the answer so far, and can stop it.
 */
export async function answerText(
  response: Response,
  limit: number,
  grow?: (size: number) => void,
): Promise<string> {
  if (!response.headers.has("X-Wazoo-Connector")) {
    const text = await readText(response, 16_384).catch(() => "");
    // Cloudflare's own pages say "error code: 1027".
    const [number] = /\b(1027|1102)\b/.exec(text) ?? [];
    if (number === "1027") throw new ConnectorFailure("DAILY_LIMIT");
    throw new ConnectorFailure(number ? "CPU_LIMIT" : "UNREACHABLE");
  }
  if (response.status === 200) return readText(response, limit, grow);
  const { error } = parseAnswer(await readText(response, 16_384));
  const {
    code,
    message,
    limit: reached,
  } = (error ?? {}) as Record<string, unknown>;
  const known = CODES.find((some) => some === code) ?? "UNREACHABLE";
  throw new ConnectorFailure(known, messageOf(known, message), {
    limit: known === "UNKNOWN" ? limitOf(reached) : undefined,
  });
}
