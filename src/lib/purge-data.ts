import type { D1Database } from "@cloudflare/workers-types";

/** Rows removed per DELETE statement; keeps each D1 statement small. */
export const PURGE_ROW_BATCH = 500;
/**
 * Delete rounds one sweep may spend across all worlds (bounds subrequests).
 * Kept small on purpose: quads and chunks have no world_id index, so each
 * round may scan the shared table and counts as D1 rows read. Raise it once
 * those tables are indexed by world_id.
 */
export const PURGE_BATCHES_PER_SWEEP = 10;

export type PurgeBudget = { batches: number };

const DELETE_PROVENANCE =
  "DELETE FROM provenance WHERE rowid IN (SELECT rowid FROM provenance WHERE world_id = ? LIMIT ?)";

/** One bounded DELETE per table; each returns when its table is drained. */
const BATCHED_DELETES = [
  // First, so a missing table's refunded round is there for the next ones.
  DELETE_PROVENANCE,
  // chunks_fts rows go with them through the chunks_ad trigger.
  "DELETE FROM chunks WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE world_id = ? LIMIT ?)",
  "DELETE FROM quads WHERE rowid IN (SELECT rowid FROM quads WHERE world_id = ? LIMIT ?)",
] as const;

const missingTable = (error: unknown) =>
  /no such table/i.test(error instanceof Error ? error.message : String(error));

/**
 * Deletes a purged world's rows from the shared D1: provenance records, chunks
 * (and their FTS entries) and quads in bounded batches, then the world's
 * inference, provenance and SHACL settings, embedding state, usage and storage
 * counters and the engine's count of its writes.
 * Idempotent. Returns true once nothing is left; false when `budget` ran out
 * first, so the caller leaves the world pending and the next sweep continues.
 * Throws on a D1 error so the world is retried too.
 */
export async function deleteWorldData(
  db: D1Database,
  worldId: string,
  budget: PurgeBudget,
): Promise<boolean> {
  // The next write that needs room counts what is left by then.
  await db
    .prepare("UPDATE world_storage SET exact = 0 WHERE world_id = ?")
    .bind(worldId)
    .run();
  for (const sql of BATCHED_DELETES) {
    for (;;) {
      if (budget.batches <= 0) return false;
      budget.batches--;
      let changes: number;
      try {
        const res = await db.prepare(sql).bind(worldId, PURGE_ROW_BATCH).run();
        changes = res.meta?.changes ?? 0;
      } catch (error) {
        // A deployment that never created the data plane has nothing to erase.
        if (missingTable(error)) {
          // The engine creates `provenance` only once a world opts in, so until
          // then it must not cost every world a round.
          if (sql === DELETE_PROVENANCE) budget.batches++;
          break;
        }
        throw error;
      }
      if (changes < PURGE_ROW_BATCH) break;
    }
  }
  for (const table of [
    "world_versions",
    "world_inference",
    "world_provenance",
    "world_shacl",
    "world_embedding_state",
    "world_usage",
    "world_storage",
  ]) {
    await db
      .prepare(`DELETE FROM ${table} WHERE world_id = ?`)
      .bind(worldId)
      .run()
      .catch((error: unknown) => {
        // The engine creates world_versions when it first opens a world.
        if (table !== "world_versions" || !missingTable(error)) throw error;
      });
  }
  return true;
}
