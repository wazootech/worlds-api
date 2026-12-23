import type { Env } from "@/env";
import { getDb, now, query } from "@/lib/db";
import { forgetWorlds } from "@/lib/forget-worlds";
import { clearSdkCache } from "@/lib/world-db";
import type { StoredKey } from "./ask";
import { ConnectionError } from "./errors";
import { NOT_DELETED, newStorageId } from "./new-key";
import type { ConnectorStatus } from "./probe";
import { findConnection, GIVEN_UP, WORLDS_OF } from "./view";

/** Change is what activation stores, in one transaction that `giveUp` can stop. */
export type Change = {
  key: StoredKey;
  /** The storage of the connection when its database was looked at. */
  storage: string;
  address: string;
  status: ConnectorStatus;
  state: "connected" | "blocked" | "lost";
  /** What wazoo-api finished: Workers it deleted, and worlds it removed. */
  deletedWorkers: string[];
  removedWorldIds: string[];
  /**
   * The number of worlds to give up, and when the connection was activated last.
   * Both must still be right, so that only one of two such requests does it.
   */
  giveUp?: { worlds: number; activated: string | null };
};

/** storeChange stores all of it, or nothing when something else happened first. */
export async function storeChange(
  env: Env,
  id: string,
  change: Change,
): Promise<boolean> {
  const { key, storage, address, status, state, giveUp } = change;
  const db = getDb(env);
  const { namespace, key_id } = key;
  const time = now();
  // The first statement decides. The others see its time in `activate_time`.
  const mine =
    "EXISTS (SELECT 1 FROM connections WHERE connection_id = ?1 AND activate_time = ?2)";
  const on = (sql: string, ...more: unknown[]) =>
    db.prepare(sql).bind(id, time, ...more);
  // Not one that is just being created in the new storage.
  const lost = `SELECT world_id FROM worlds WHERE database_id = ?1 AND purge_status != 'purged' AND ${mine}
    AND storage_id IS NOT (SELECT storage_id FROM connections WHERE connection_id = ?1)`;
  const results = await db.batch([
    db
      .prepare(
        `UPDATE connections SET version = ?3, vectors = ?4, activate_time = ?5,
           storage_id = CASE WHEN ?9 IS NULL OR storage_used = 0 THEN storage_id ELSE ?9 END,
           storage_used = ?9 IS NULL
         WHERE connection_id = ?2 AND storage_id = ?8 AND ${NOT_DELETED}
           AND EXISTS (SELECT 1 FROM connected_databases WHERE database_id = ?2 AND state != 'disconnected')
           AND EXISTS (SELECT 1 FROM connection_keys WHERE connection_id = ?2 AND key_id = ?6 AND state != 'old')
           AND (?7 IS NULL OR activate_time IS ?10)
           AND (?7 IS NULL OR ?7 = ${WORLDS_OF("?2")}
             OR (${WORLDS_OF("?2")} = 0 AND ${GIVEN_UP("?2")} != '[]'))`,
      )
      .bind(
        namespace,
        id,
        status.version,
        status.vectors ? 1 : 0,
        time,
        key_id,
        giveUp?.worlds ?? null,
        storage,
        // An unused one stays, because another request may be writing it now.
        giveUp ? newStorageId() : null,
        giveUp?.activated ?? null,
      ),
    on(
      `UPDATE connection_keys SET state = 'old', ciphertext = NULL, iv = NULL
       WHERE connection_id = ?1 AND state = 'active' AND key_id != ?3 AND ${mine}`,
      key_id,
    ),
    on(
      `UPDATE connection_keys SET state = 'active', address = ?4
       WHERE connection_id = ?1 AND key_id = ?3 AND ${mine}`,
      key_id,
      address,
    ),
    on(
      `UPDATE connected_databases SET state = ?3, update_time = ?2 WHERE database_id = ?1 AND ${mine}`,
      state,
    ),
    on(
      `DELETE FROM connection_keys WHERE connection_id = ?1 AND state = 'old'
         AND worker_name IN (SELECT value FROM json_each(?3)) AND ${mine}`,
      JSON.stringify(change.deletedWorkers),
    ),
    on(
      `DELETE FROM given_up_worlds WHERE connection_id = ?1
         AND world_id IN (SELECT value FROM json_each(?3)) AND ${mine}`,
      JSON.stringify(change.removedWorldIds),
    ),
    ...(!giveUp
      ? []
      : [
          on(
            `INSERT OR IGNORE INTO given_up_worlds (world_id, connection_id) SELECT world_id, ?1 FROM (${lost})`,
          ),
          ...forgetWorlds(db, lost, id, time),
        ]),
  ]);
  clearSdkCache();
  return results[0].meta.changes > 0;
}

/** refusedChange says why a change could not be stored. */
export async function refusedChange(env: Env, { key }: Change) {
  const { namespace, connection_id, key_id } = key;
  const [found] = await query<{ deleted: number; usable: number }>(
    getDb(env),
    `SELECT EXISTS (SELECT 1 FROM deleted_namespaces WHERE namespace = ?) AS deleted,
       EXISTS (SELECT 1 FROM connection_keys WHERE connection_id = ? AND key_id = ? AND state != 'old') AS usable`,
    [namespace, connection_id, key_id],
  );
  if (found.deleted) return new ConnectionError("NAMESPACE_DELETED");
  await findConnection(env, namespace, connection_id);
  // Disconnected meanwhile, or its key was replaced.
  return new ConnectionError(
    found.usable ? "LOST_WORLDS_CHANGED" : "INVALID_ADDRESS",
  );
}
