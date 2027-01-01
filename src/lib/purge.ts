import type { Env } from "@/env";
import { execute, getDb, now, query } from "./db";
import {
  deleteWorldData,
  ERASE_NAME,
  indexChunksByWorld,
  purgeBudget,
} from "./purge-data";
import { cleanupOk, cleanupWorldVectors } from "./embeddings/vectors";
import { PAGE_SIZE } from "./embeddings/vectors/constants";

/** Queries a world takes besides its vectors and rows. */
const QUERIES_PER_WORLD = 10;

/**
 * Sweeps soft-deleted worlds whose 30-day grace period has elapsed and marks
 * them purged, the longest expired first.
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
  const rows = await query<{ world_id: string }>(
    db,
    `SELECT world_id FROM worlds
     WHERE state = 'deleted' AND purge_status != 'purged' AND expire_time IS NOT NULL AND expire_time <= ?
     ORDER BY expire_time LIMIT ?`,
    [now(), limit],
  );

  let purged = 0;
  let failed = 0;
  const budget = purgeBudget();
  let indexed = false;
  for (const row of rows) {
    if (budget.batches <= 0 || Date.now() >= budget.until) break; // the rest wait for the next sweep
    const world = { worldId: row.world_id };
    try {
      if (!indexed) {
        await indexChunksByWorld(db);
        indexed = true;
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
      console.error(
        `purge failed for ${row.world_id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return { purged, failed };
}
