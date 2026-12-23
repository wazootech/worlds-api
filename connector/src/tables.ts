import { ConnectorError, messageOf } from "./errors";
import { olderThan, REQUEST_KEPT, TRANSFER_LIFE } from "./timed-id";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS wazoo_pieces (transfer TEXT NOT NULL,
     number INTEGER NOT NULL, checksum TEXT NOT NULL, body TEXT NOT NULL,
     PRIMARY KEY (transfer, number)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS wazoo_requests (id TEXT PRIMARY KEY NOT NULL)
     WITHOUT ROWID`,
];

/** runBatch runs a batch, and creates our tables first if they are missing. */
export async function runBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<D1Result[]> {
  try {
    return await db.batch(statements);
  } catch (error) {
    if (!/no such table: (main\.)?wazoo_/.test(messageOf(error))) {
      throw databaseError(error);
    }
  }
  try {
    await db.batch(TABLES.map((sql) => db.prepare(sql)));
    return await db.batch(statements);
  } catch (error) {
    throw databaseError(error);
  }
}

/** databaseError names the failures of a write's first statement. */
function databaseError(error: unknown): ConnectorError {
  const message = messageOf(error);
  if (message.includes("UNIQUE constraint failed: wazoo_requests.id")) {
    return new ConnectorError("ALREADY_APPLIED", "This write was done before");
  }
  if (message.includes("NOT NULL constraint failed: wazoo_requests.id")) {
    return new ConnectorError("TRANSFER_INCOMPLETE", "Pieces are missing");
  }
  return new ConnectorError("DATABASE_ERROR", message);
}

/**
 * cleanUp deletes what is too old to be used. The IDs start with their time, so
 * the database finds them without reading the others.
 */
export function cleanUp(db: D1Database): D1PreparedStatement[] {
  const now = Date.now();
  return [
    db
      .prepare("DELETE FROM wazoo_requests WHERE id < ?")
      .bind(olderThan(REQUEST_KEPT, now)),
    db
      .prepare("DELETE FROM wazoo_pieces WHERE transfer < ?")
      .bind(olderThan(TRANSFER_LIFE, now)),
  ];
}
