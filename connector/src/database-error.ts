import { ConnectorError, messageOf } from "./errors";

const NAMES = "[\\w.]+(?:, [\\w.]+)*|index '\\w+'";

/** The errors that the engine reads. They hold names from the schema only. */
const READABLE = new RegExp(
  "^(?:D1_ERROR: )?(no such table: [\\w.]+|table \\w+ has no column named \\w+|" +
    `(?:UNIQUE|NOT NULL|CHECK|PRIMARY KEY) constraint failed: (?:${NAMES}))(?=$|: SQLITE_|\\s*$)`,
);
const NO_COLUMN = /^(?:D1_ERROR: )?(no such column: ([\w.]+))/;

/**
 * databaseError passes on what the engine reads, and nothing else. D1 repeats
 * arguments in some errors, such as a wrong JSON path or full-text query, and
 * an argument can be a fact. A full-text query can also give "no such column",
 * so that one counts only when the name is in the SQL.
 */
export function databaseError(error: unknown, sql: string): ConnectorError {
  const message = messageOf(error);
  const column = NO_COLUMN.exec(message);
  const inSql = column && sql.split(/[^\w.]+/).includes(column[2]);
  return new ConnectorError(
    "DATABASE_ERROR",
    READABLE.exec(message)?.[1] ??
      (inSql ? column[1] : "The database refused a statement"),
  );
}
