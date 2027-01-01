import type { Env } from "@/env";
import { getDb, query } from "@/lib/db";
import { ERASE_NAME } from "@/lib/purge-data";

/**
 * Databases from before may hold the Cloudflare connections that users made,
 * which Wazoo no longer offers (worlds-api#331). New databases lack these tables.
 */
const OLD_CONNECTION_ROWS = [
  "DELETE FROM connection_keys WHERE connection_id IN (SELECT connection_id FROM connections WHERE namespace = ?)",
  "DELETE FROM given_up_worlds WHERE connection_id IN (SELECT connection_id FROM connections WHERE namespace = ?)",
  "DELETE FROM connections WHERE namespace = ?",
];

/**
 * forgetNamespace erases what a deleted account leaves. It keeps the
 * namespace's ID, so that a slow request can't store anything for it again.
 *
 * Nobody can restore a world of a deleted account. So the names of its worlds and
 * API keys, and what we show of its provider keys, go now, not after 30 days.
 */
export async function forgetNamespace(
  env: Env,
  namespace: string,
): Promise<void> {
  const db = getDb(env);
  const old = await query(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'connections'",
  );
  const run = (sql: string) => db.prepare(sql).bind(namespace);
  await db.batch([
    run("INSERT OR IGNORE INTO deleted_namespaces (namespace) VALUES (?)"),
    ...(old.length > 0 ? OLD_CONNECTION_ROWS.map(run) : []),
    run(`UPDATE worlds SET ${ERASE_NAME} WHERE namespace = ?`),
    run("UPDATE api_keys SET name = '' WHERE namespace = ?"),
    run(
      "UPDATE embedding_credentials SET fingerprint = '', last4 = '' WHERE namespace = ?",
    ),
  ]);
}
