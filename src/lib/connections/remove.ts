import type { Env } from "@/env";
import { getDb, now } from "@/lib/db";
import { forgetWorlds } from "@/lib/forget-worlds";
import { ERASE_NAME } from "@/lib/purge-data";
import { clearSdkCache } from "@/lib/world-db";
import { type ConnectionRow, findConnection } from "./view";

/**
 * removeConnection erases the keys and stops using the connection. The names of
 * its Workers stay, because each still accepts the key it has.
 */
export async function removeConnection(
  env: Env,
  namespace: string,
  id: string,
): Promise<ConnectionRow> {
  await findConnection(env, namespace, id);
  const db = getDb(env);
  await db.batch([
    db
      .prepare(
        "UPDATE connected_databases SET state = 'disconnected', update_time = ?2 WHERE database_id = ?1 AND state != 'disconnected'",
      )
      .bind(id, now()),
    db
      .prepare(
        "UPDATE connection_keys SET state = 'old', public_key = '', ciphertext = NULL, iv = NULL WHERE connection_id = ?",
      )
      .bind(id),
  ]);
  clearSdkCache();
  return findConnection(env, namespace, id);
}

/**
 * forgetNamespace erases a deleted account's connections and keys. It keeps the
 * namespace's ID, so that a slow request can't connect it again.
 *
 * Without the keys, nobody can purge the worlds in the user's account. Their
 * facts belong to the user, and what we know about them is purged now.
 *
 * From now on, nobody can restore a world of the account. So the names of its worlds and API
 * keys, and what we show of its provider keys, go now, not after 30 days.
 */
export async function forgetNamespace(
  env: Env,
  namespace: string,
): Promise<void> {
  const db = getDb(env);
  const run = (sql: string) => db.prepare(sql).bind(namespace);
  const connected =
    "SELECT world_id FROM worlds WHERE namespace = ?1 AND database_id IS NOT NULL";
  await db.batch([
    run("INSERT OR IGNORE INTO deleted_namespaces (namespace) VALUES (?)"),
    run(
      "UPDATE connected_databases SET state = 'disconnected' WHERE namespace = ?",
    ),
    run(
      "DELETE FROM connection_keys WHERE connection_id IN (SELECT connection_id FROM connections WHERE namespace = ?)",
    ),
    run(
      "DELETE FROM given_up_worlds WHERE connection_id IN (SELECT connection_id FROM connections WHERE namespace = ?)",
    ),
    run("DELETE FROM connections WHERE namespace = ?"),
    ...forgetWorlds(db, connected, namespace, now()),
    run(`UPDATE worlds SET ${ERASE_NAME} WHERE namespace = ?`),
    run("UPDATE api_keys SET name = '' WHERE namespace = ?"),
    run(
      "UPDATE embedding_credentials SET fingerprint = '', last4 = '' WHERE namespace = ?",
    ),
  ]);
}
