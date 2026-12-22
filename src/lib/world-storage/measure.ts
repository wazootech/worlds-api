import type { Env } from "@/env";
import { execute, getDb, query, queryOne } from "@/lib/db";
import { NO_QUAD } from "@/lib/embeddings/vectors/constants";
import {
  CHUNK_COPIES,
  LONG_QUAD_BYTES,
  LONG_QUAD_PAGES,
  QUAD_COPIES,
  RECORD_BYTES,
} from "./size";

/** Whose storage is limited. */
export type StorageOwner = { worldId: string; namespace: string };

/** Worlds measured at once, and how often a refused write measures so many. */
const MAX_MEASURED = 10;
const MAX_ROUNDS = 10;

const bytesOf = (columns: string[]) =>
  columns
    .map((name) => `COALESCE(LENGTH(CAST(${name} AS BLOB)), 0)`)
    .join(" + ");

const QUAD_TEXT = bytesOf(
  "quad_id s s_type p o o_type o_datatype o_lang g g_type world_id".split(" "),
);
const CHUNK_TEXT = bytesOf(
  "quad_id subject predicate graph value fts_value vector world_id".split(" "),
);

// The engine keeps the chunks of a deleted quad, so counting reads chunks by
// world, for which the engine has no index.
const CHUNK_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_chunks_world ON chunks(world_id)";

// Chunks with a vector stay: they are the only record of the vector's id, and
// cleanupWorldVectors removes both.
const DROP_ORPHANS = `DELETE FROM chunks WHERE world_id = ? AND vector IS NULL AND ${NO_QUAD}`;

const MEASURE = `INSERT INTO world_storage (world_id, namespace, bytes, exact)
  SELECT ?1, ?2, ?3
    + (SELECT COALESCE(SUM(${QUAD_COPIES} * size + CASE WHEN size > ${LONG_QUAD_BYTES} THEN ${LONG_QUAD_PAGES} ELSE 0 END), 0)
       FROM (SELECT ${QUAD_TEXT} AS size FROM quads WHERE world_id = ?1))
    + (SELECT COALESCE(SUM(${CHUNK_COPIES} * (${CHUNK_TEXT})), 0)
       FROM chunks WHERE world_id = ?1), 1
  WHERE true
  ON CONFLICT (world_id) DO UPDATE SET bytes = excluded.bytes, exact = 1`;

const MEASURE_RECORDS = `SELECT COALESCE(SUM(${RECORD_BYTES} + ${bytesOf(["writer", "source", "commit_id"])}), 0) AS bytes
  FROM provenance WHERE world_id = ?`;

/** Bytes of a world's provenance; the engine creates that table on first use. */
async function recordBytes(env: Env, worldId: string): Promise<number> {
  try {
    const row = await queryOne<{ bytes: number }>(getDb(env), MEASURE_RECORDS, [
      worldId,
    ]);
    return Number(row?.bytes ?? 0);
  } catch (error) {
    if (/no such table/i.test(String(error))) return 0;
    throw error;
  }
}

/**
 * measureStale counts what a world really stores, unless nothing was written
 * since the last count. With `others` it counts the namespace's other worlds
 * instead, deleted ones too. Charges only add up, so this is what notices
 * deletes and repeated imports.
 * Returns whether it counted anything.
 */
async function measureStale(
  env: Env,
  { worldId, namespace }: StorageOwner,
  others = false,
): Promise<boolean> {
  const stale = await query<{ world_id: string }>(
    getDb(env),
    `SELECT w.world_id FROM worlds w LEFT JOIN world_storage s ON s.world_id = w.world_id
     WHERE w.namespace = ? AND w.world_id ${others ? "!=" : "="} ?
       AND w.purge_status != 'purged' AND COALESCE(s.exact, 0) = 0
     ORDER BY s.world_id IS NOT NULL, s.bytes DESC LIMIT ?`,
    [namespace, worldId, MAX_MEASURED],
  );
  if (stale.length > 0) await execute(getDb(env), CHUNK_INDEX);
  for (const { world_id } of stale) {
    await execute(getDb(env), DROP_ORPHANS, [world_id]);
    await execute(getDb(env), MEASURE, [
      world_id,
      namespace,
      await recordBytes(env, world_id),
    ]);
  }
  return stale.length > 0;
}

/**
 * afterMeasuring runs a check that a limit may refuse, which it says with null.
 * Before that counts, it measures and tries again: this world first, then the
 * namespace's others while some have a count that is missing or out of date.
 */
export async function afterMeasuring<T>(
  env: Env,
  owner: StorageOwner,
  attempt: () => Promise<T | null>,
): Promise<T | null> {
  let result = await attempt();
  for (let round = 0; result === null && round <= MAX_ROUNDS; round++) {
    const others = round > 0;
    const measured = await measureStale(env, owner, others);
    if (measured) result = await attempt();
    else if (others) break;
  }
  return result;
}
