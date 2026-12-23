import { WorldDatabaseUnavailableError } from "@/lib/fact-store/unavailable";
import { ConnectorFailure } from "./answer";
import type { Statement } from "./arguments";
import type { Result } from "./results";

/**
 * The Worker in a user's account can be bound to another database at any time,
 * for example by a setup after the user deleted ours. So every request also
 * checks that the database holds the ID of the storage that the world was created
 * in. It costs one row read, and no request of its own.
 */
const quoted = (storage: string) => `'${storage.replaceAll("'", "''")}'`;

/** What a text is when the database holds another ID. It is no JSON. */
const NOT_OURS = "!";

/** guardWrite fails in another database, which undoes the whole batch. */
export const guardWrite = (storage: string): Statement => ({
  sql: `INSERT INTO wazoo_connection (id) SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM wazoo_connection WHERE id = ${quoted(storage)})`,
  args: [],
});

/** guardRead returns the ID, and fails in a database that never had one. */
export const guardRead = (): Statement => ({
  sql: "SELECT id FROM wazoo_connection",
  args: [],
});

/** guardText is `sql`, which returns one text, if the database is ours. */
export const guardText = (storage: string, sql: string) =>
  `SELECT CASE WHEN EXISTS (SELECT 1 FROM wazoo_connection WHERE id = ${quoted(storage)}) THEN (${sql}) ELSE '${NOT_OURS}' END`;

const lost = () => new WorldDatabaseUnavailableError("lost");
const mismatch = () => new WorldDatabaseUnavailableError("mismatch");

/** checkRead checks what guardRead returned. */
export function checkRead(storage: string, [row]: Result["results"]) {
  if (row?.id !== storage) throw mismatch();
}

/** checkText returns a text from guardText if it is one of ours. */
export function checkText(text: string): string {
  if (text === NOT_OURS) throw mismatch();
  return text;
}

/**
 * guardError says that the database isn't ours if that is what failed. It is
 * always sure that nothing was written then.
 */
export function guardError(error: unknown): unknown {
  if (!(error instanceof ConnectorFailure)) return error;
  if (error.message === "no such table: wazoo_connection") return lost();
  return error.message === "NOT NULL constraint failed: wazoo_connection.id"
    ? mismatch()
    : error;
}
