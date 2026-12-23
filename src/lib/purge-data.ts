import type { D1Database } from "@cloudflare/workers-types";
import type { Env } from "@/env";
import { getDb } from "@/lib/db";
import { factStore, type WorldPlace } from "@/lib/fact-store";

/**
 * PurgeBudget is what is left for one sweep. `batches` counts D1 queries: a
 * Worker may send 1,000 per run, and the sweep needs some for other work.
 * `rows` is the size of the next DELETE, and `until` when to stop, in ms.
 */
export type PurgeBudget = { batches: number; rows: number; until: number };

/** Most rows of one DELETE; Cloudflare advises about 1,000. */
const MAX_ROWS = 1000;
/** D1 runs one query at a time, so a longer DELETE makes live requests wait. */
const TARGET_MS = 100;

/**
 * purgeBudget is enough for a world of 100 MB: about 60,000 facts, deleted a
 * few hundred at a time. It stops well before the 15 minutes a cron run has.
 */
export function purgeBudget(): PurgeBudget {
  return { batches: 800, rows: 50, until: Date.now() + 10 * 60_000 };
}

/** Sizes the next DELETE by the last one, and lets live requests go first. */
async function pace(budget: PurgeBudget, elapsed: number): Promise<void> {
  const fit = (budget.rows * TARGET_MS) / Math.max(elapsed, 1);
  // At most doubled, because the first rounds find the pages in the cache.
  budget.rows = Math.max(
    1,
    Math.min(MAX_ROWS, budget.rows * 2, Math.floor(fit)),
  );
  await new Promise((resolve) => setTimeout(resolve, elapsed));
}

/** CHUNKS_BY_WORLD is the index that indexChunksByWorld creates. */
export const CHUNKS_BY_WORLD =
  "CREATE INDEX IF NOT EXISTS idx_chunks_world_quad ON chunks(world_id, quad_id)";

/**
 * indexChunksByWorld lets a round find the chunks of a world without reading
 * those of all others. Quads and provenance have such an index already. It has
 * quad_id too, because SQLite prefers it to the index on quad_id alone when the
 * engine looks for a fact's chunks, and would read the whole world's.
 */
export async function indexChunksByWorld(db: D1Database): Promise<void> {
  try {
    await db.prepare(CHUNKS_BY_WORLD).run();
  } catch (error) {
    if (!missingTable(error)) throw error;
  }
}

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

/** WORLD_TABLES hold what our own database knows about a world, but its row. */
export const WORLD_TABLES = [
  "world_inference",
  "world_provenance",
  "world_shacl",
  "world_embedding_state",
  "world_usage",
  "world_storage",
] as const;

/**
 * ERASE_NAME replaces the name that a user gave a world by the world's ID, as
 * for a world that never got a name. It is the only text of theirs in the row.
 */
export const ERASE_NAME = "display_name = world_id";

const missingTable = (error: unknown) =>
  /no such table/i.test(error instanceof Error ? error.message : String(error));

/**
 * Deletes a purged world's facts: provenance records, chunks
 * (and their FTS entries) and quads in bounded batches, then the engine's
 * count of its writes. Last, from our own database, the world's inference,
 * provenance and SHACL settings, embedding state, usage and storage counters.
 * Idempotent. Returns true once nothing is left; false when `budget` ran out
 * first, so the caller leaves the world pending and the next sweep continues.
 * Throws on a D1 error so the world is retried too.
 */
export async function deleteWorldData(
  env: Env,
  world: WorldPlace,
  budget: PurgeBudget,
): Promise<boolean> {
  const { worldId } = world;
  const facts = factStore(env, world).db;
  const db = getDb(env);
  // The next write that needs room counts what is left by then.
  await db
    .prepare("UPDATE world_storage SET exact = 0 WHERE world_id = ?")
    .bind(worldId)
    .run();
  for (const sql of BATCHED_DELETES) {
    for (;;) {
      if (budget.batches <= 0 || Date.now() >= budget.until) return false;
      budget.batches--;
      const { rows } = budget;
      const start = Date.now();
      let changes: number;
      try {
        const res = await facts.prepare(sql).bind(worldId, rows).run();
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
      if (changes < rows) break;
      await pace(budget, Date.now() - start);
    }
  }
  await facts
    .prepare("DELETE FROM world_versions WHERE world_id = ?")
    .bind(worldId)
    .run()
    .catch((error: unknown) => {
      // The engine creates world_versions when it first opens a world.
      if (!missingTable(error)) throw error;
    });
  for (const table of WORLD_TABLES) {
    await db
      .prepare(`DELETE FROM ${table} WHERE world_id = ?`)
      .bind(worldId)
      .run();
  }
  return true;
}
