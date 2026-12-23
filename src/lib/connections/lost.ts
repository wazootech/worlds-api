import type { Env } from "@/env";
import { getDb, now } from "@/lib/db";
import type { ConnectionRow } from "./view";

/**
 * markLost stops all use of a connection whose database is gone, unless it was
 * activated after `row` was read.
 */
export async function markLost(env: Env, row: ConnectionRow): Promise<void> {
  await getDb(env)
    .prepare(
      `UPDATE connected_databases SET state = 'lost', update_time = ?1
       WHERE database_id = ?2 AND state IN ('connected', 'blocked')
         AND EXISTS (SELECT 1 FROM connections WHERE connection_id = ?2 AND activate_time IS ?3)`,
    )
    .bind(now(), row.connection_id, row.activate_time)
    .run();
}

/**
 * markFound uses a lost connection again, whose database holds the ID of its
 * storage. It is blocked when the database also holds something that isn't ours.
 */
export async function markFound(
  env: Env,
  id: string,
  storage: string,
  objects: string[],
): Promise<void> {
  const db = getDb(env);
  const time = now();
  await db.batch([
    // So that a check that started before can't mark it as lost.
    db
      .prepare(
        `UPDATE connections SET activate_time = ?1, storage_used = 1
         WHERE connection_id = ?2 AND storage_id = ?3
           AND EXISTS (SELECT 1 FROM connected_databases WHERE database_id = ?2 AND state = 'lost')`,
      )
      .bind(time, id, storage),
    db
      .prepare(
        `UPDATE connected_databases SET state = ?4, update_time = ?1 WHERE database_id = ?2 AND state = 'lost'
           AND EXISTS (SELECT 1 FROM connections WHERE connection_id = ?2 AND storage_id = ?3)`,
      )
      .bind(time, id, storage, objects.length > 0 ? "blocked" : "connected"),
  ]);
}
