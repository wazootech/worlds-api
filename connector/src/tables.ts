import { databaseError } from "./database-error";
import { messageOf } from "./errors";
import { oldestId, REQUEST_KEPT, TRANSFER_LIFE } from "./timed-id";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS wazoo_pieces (transfer TEXT NOT NULL,
     number INTEGER NOT NULL, checksum TEXT NOT NULL, body TEXT NOT NULL,
     PRIMARY KEY (transfer, number)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS wazoo_requests (id TEXT PRIMARY KEY NOT NULL)
     WITHOUT ROWID`,
];

/**
 * runBatch runs a batch, and creates our tables first if they are missing.
 * `sql` is the SQL that the caller sent, for the text of an error.
 */
export async function runBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
  sql = "",
): Promise<D1Result[]> {
  try {
    return await db.batch(statements);
  } catch (error) {
    if (!/no such table: (main\.)?wazoo_/.test(messageOf(error))) {
      throw databaseError(error, sql);
    }
  }
  try {
    await db.batch(TABLES.map((sql) => db.prepare(sql)));
    return await db.batch(statements);
  } catch (error) {
    throw databaseError(error, sql);
  }
}

/**
 * cleanUp deletes what is too old to be used. The IDs start with their time, so
 * the database finds them without reading the others.
 */
export function cleanUp(db: D1Database): D1PreparedStatement[] {
  return [
    db.prepare(
      `DELETE FROM wazoo_requests WHERE id < ${oldestId(REQUEST_KEPT)}`,
    ),
    db.prepare(
      `DELETE FROM wazoo_pieces WHERE transfer < ${oldestId(TRANSFER_LIFE)}`,
    ),
  ];
}
