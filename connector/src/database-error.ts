import { ConnectorError, messageOf, unknownResult } from "./errors";

const NAMES = "[\\w.]+(?:, [\\w.]+)*|index '\\w+'";

/** The errors that the engine reads. They hold names from the schema only. */
const READABLE = new RegExp(
  "^(?:D1_ERROR: )?(no such table: [\\w.]+|table \\w+ has no column named \\w+|" +
    `(?:UNIQUE|NOT NULL|CHECK|PRIMARY KEY) constraint failed: (?:${NAMES}))(?=$|: SQLITE_|\\s*$)`,
);
const NO_COLUMN = /^(?:D1_ERROR: )?(no such column: ([\w.]+))/;

/**
 * Cloudflare's limits, as it words them in its list of D1 errors. A new wording
 * is no limit for us, but an unknown result, which is always safe.
 * https://developers.cloudflare.com/d1/observability/debug-d1/#error-list
 */
const LIMITS = [
  ["ROWS_READ_LIMIT", /^Your account has exceeded D1's .*daily row read limit/],
  [
    "ROWS_WRITTEN_LIMIT",
    /^Your account has exceeded D1's .*daily row write limit/,
  ],
  ["DATABASE_FULL", /^Exceeded maximum DB size/],
  [
    "STORAGE_FULL",
    /^Your account has exceeded D1's maximum account storage limit/,
  ],
] as const;

/** The code of the limit that stopped a batch, if one did. */
function limitOf(error: unknown) {
  const text = messageOf(error).replace(/^D1_ERROR: /, "");
  return LIMITS.find(([, wording]) => wording.test(text))?.[0];
}

/** isLimit tells whether an error is one of Cloudflare's limits. */
export const isLimit = (error: unknown): error is ConnectorError =>
  error instanceof ConnectorError &&
  LIMITS.some(([code]) => code === error.code);

/** SQLite's own errors end with its code. It undid the batch then. */
const REFUSED = /: SQLITE_[A-Z]+/;

/**
 * databaseError passes on what the engine reads, and nothing else. D1 repeats
 * arguments in some errors, such as a wrong JSON path or full-text query, and
 * an argument can be a fact. A full-text query can also give "no such column",
 * so that one counts only when the name is in the SQL.
 *
 * Any error that isn't SQLite's, such as a lost connection, says nothing about
 * whether the batch was done.
 */
export function databaseError(error: unknown, sql: string): ConnectorError {
  const limit = limitOf(error);
  if (limit) return new ConnectorError(limit, "A limit of Cloudflare");
  const message = messageOf(error);
  const column = NO_COLUMN.exec(message);
  const inSql = column && sql.split(/[^\w.]+/).includes(column[2]);
  const readable = READABLE.exec(message)?.[1] ?? (inSql ? column[1] : null);
  if (!readable && !REFUSED.test(message)) return unknownResult();
  return new ConnectorError(
    "DATABASE_ERROR",
    readable ?? "The database refused a statement",
  );
}
