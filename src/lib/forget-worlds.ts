import { ERASE_NAME, WORLD_TABLES } from "./purge-data";

/**
 * forgetWorlds are the statements that finish worlds on our side only, when
 * nobody can reach their database any more. `which` is a query that gives their
 * IDs, and may use ?1. ?2 is the time.
 */
export function forgetWorlds(
  db: D1Database,
  which: string,
  first: unknown,
  time: string,
): D1PreparedStatement[] {
  return [
    ...WORLD_TABLES.map((table) =>
      db
        .prepare(
          `DELETE FROM ${table} WHERE ?2 = ?2 AND world_id IN (${which})`,
        )
        .bind(first, time),
    ),
    db
      .prepare(
        `UPDATE worlds SET state = 'deleted', purge_status = 'purged', purged_at = ?2, update_time = ?2,
           delete_time = coalesce(delete_time, ?2), expire_time = ?2, ${ERASE_NAME}
         WHERE purge_status != 'purged' AND world_id IN (${which})`,
      )
      .bind(first, time),
  ];
}
