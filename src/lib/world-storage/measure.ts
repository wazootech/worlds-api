import type { Env } from "@/env";
import { execute, getDb, query, queryOne } from "@/lib/db";
import {
  CHUNK_COPIES,
  LONG_QUAD_BYTES,
  LONG_QUAD_PAGES,
  QUAD_COPIES,
  RECORD_BYTES,
} from "./size";

/** Whose storage is limited. */
export type StorageOwner = { worldId: string; namespace: string };

/** Worlds one refused write may measure, besides its own. */
const MAX_MEASURED = 10;

const bytesOf = (columns: string[], table = "") =>
  columns
    .map((name) => `COALESCE(LENGTH(CAST(${table}${name} AS BLOB)), 0)`)
    .join(" + ");

const QUAD_TEXT = bytesOf(
  "quad_id s s_type p o o_type o_datatype o_lang g g_type world_id".split(" "),
);
const CHUNK_TEXT = bytesOf(
  "quad_id subject predicate graph value fts_value vector world_id".split(" "),
  "c.",
);

// Both read only this world's rows: quads by their primary key, and chunks by
// quad_id, because chunks have no index by world.
const MEASURE = `INSERT INTO world_storage (world_id, namespace, bytes, exact)
  SELECT ?1, ?2, ?3
    + (SELECT COALESCE(SUM(${QUAD_COPIES} * size + CASE WHEN size > ${LONG_QUAD_BYTES} THEN ${LONG_QUAD_PAGES} ELSE 0 END), 0)
       FROM (SELECT ${QUAD_TEXT} AS size FROM quads WHERE world_id = ?1))
    + (SELECT COALESCE(SUM(${CHUNK_COPIES} * (${CHUNK_TEXT})), 0)
       FROM quads q CROSS JOIN chunks c ON c.quad_id = q.quad_id AND c.world_id = q.world_id
       WHERE q.world_id = ?1), 1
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
 * deletes and repeated imports, and it only runs once a limit seems reached.
 * Returns whether it counted anything.
 */
export async function measureStale(
  env: Env,
  { worldId, namespace }: StorageOwner,
  others = false,
): Promise<boolean> {
  const stale = await query<{ world_id: string }>(
    getDb(env),
    `SELECT w.world_id FROM worlds w LEFT JOIN world_storage s ON s.world_id = w.world_id
     WHERE w.namespace = ? AND w.world_id ${others ? "!=" : "="} ?
       AND w.purge_status != 'purged' AND COALESCE(s.exact, 0) = 0
     ORDER BY s.bytes DESC LIMIT ?`,
    [namespace, worldId, MAX_MEASURED],
  );
  for (const { world_id } of stale) {
    await execute(getDb(env), MEASURE, [
      world_id,
      namespace,
      await recordBytes(env, world_id),
    ]);
  }
  return stale.length > 0;
}
