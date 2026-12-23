import type { Env } from "@/env";
import { execute, getDb, now, query } from "./db";
import {
  deleteWorldData,
  ERASE_NAME,
  indexChunksByWorld,
  purgeBudget,
} from "./purge-data";
import { factStore } from "./fact-store";
import { forgetWorlds } from "./forget-worlds";
import { databaseUnavailable } from "./fact-store/unavailable";
import { cleanupOk, cleanupWorldVectors } from "./embeddings/vectors";
import { PAGE_SIZE } from "./embeddings/vectors/constants";
import {
  PLACE_COLUMNS,
  PLACE_JOIN,
  placeOf,
  type PlaceRow,
} from "./world-db/place";

/** Queries a world takes besides its vectors and rows. */
const QUERIES_PER_WORLD = 10;

/** Expired worlds whose account the user disconnected. */
const OUT_OF_REACH = `SELECT w.world_id FROM worlds w
  WHERE w.state = 'deleted' AND w.purge_status != 'purged' AND w.expire_time <= ?1
    AND EXISTS (SELECT 1 FROM connected_databases cd
      WHERE cd.database_id = w.database_id AND cd.namespace = w.namespace AND cd.state = 'disconnected')`;

/**
 * Sweeps soft-deleted worlds whose 30-day grace period has elapsed and marks
 * them purged. Worlds in our own database go first. Those in connected ones
 * follow in any order, so that one that never answers can't hold up the rest,
 * and wait while their account is lost or blocked. When it is disconnected, only
 * our side is purged: the user keeps what is in their account.
 *
 * Before marking a world purged the sweep deletes its vectors, then its
 * provenance records, chunks (with FTS entries), quads, inference setting and
 * embedding state, in bounded batches. A world with rows left, or any failure,
 * stays pending and is retried by the next sweep. The world's row stays, without
 * the name.
 */
export async function runPurgeSweep(
  env: Env,
  limit = 100,
): Promise<{ purged: number; failed: number }> {
  const db = getDb(env);
  const rows = await query<PlaceRow>(
    db,
    `SELECT ${PLACE_COLUMNS} FROM worlds w ${PLACE_JOIN}
     WHERE w.state = 'deleted' AND w.purge_status != 'purged' AND w.expire_time IS NOT NULL AND w.expire_time <= ?
       AND (w.database_id IS NULL OR cd.state = 'connected')
     ORDER BY w.database_id IS NOT NULL, CASE WHEN w.database_id IS NULL THEN w.expire_time END, RANDOM() LIMIT ?`,
    [now(), limit],
  );

  const time = now();
  const forgotten = await db.batch(forgetWorlds(db, OUT_OF_REACH, time, time));
  let purged = forgotten.at(-1)?.meta.changes ?? 0;
  let failed = 0;
  const budget = purgeBudget();
  const indexed = new Set<string | undefined>();
  const unreachable = new Set<string>();
  for (const row of rows) {
    if (budget.batches <= 0 || Date.now() >= budget.until) break; // the rest wait for the next sweep
    const world = placeOf(row);
    const databaseId = world.database?.id;
    if (databaseId && unreachable.has(databaseId)) continue;
    try {
      if (!indexed.has(databaseId)) {
        await indexChunksByWorld(factStore(env, world).db);
        indexed.add(databaseId);
      }
      // Remove the world's vectors (their metadata holds chunk text) before
      // marking it purged. A failed or incomplete cleanup leaves the world
      // pending so the next sweep retries it, and counts as failed.
      const cleanup = await cleanupWorldVectors(env, world, "all");
      budget.batches -=
        QUERIES_PER_WORLD + 2 * Math.ceil(cleanup.attempted / PAGE_SIZE);
      if (!cleanupOk(cleanup)) {
        failed++;
        console.error(
          `purge deferred for ${row.world_id}: vector cleanup incomplete (${cleanup.errors.join("; ") || "more vectors remain"})`,
        );
        continue;
      }
      if (!(await deleteWorldData(env, world, budget))) {
        console.warn(`purge continues next sweep for ${row.world_id}`);
        continue;
      }
      const { rowsAffected } = await execute(
        db,
        `UPDATE worlds SET purge_status = 'purged', purged_at = ?, ${ERASE_NAME} WHERE world_id = ? AND state = 'deleted'`,
        [now(), row.world_id],
      );
      purged += rowsAffected;
    } catch (err) {
      failed++;
      if (databaseId && databaseUnavailable(err)) unreachable.add(databaseId);
      console.error(
        `purge failed for ${row.world_id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return { purged, failed };
}
