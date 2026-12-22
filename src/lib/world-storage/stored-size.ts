import { EMBEDDING_DIMENSIONS } from "@/lib/embeddings/catalog";
import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import {
  CHUNK_COPIES,
  LONG_QUAD_BYTES,
  LONG_QUAD_PAGES,
  QUAD_COPIES,
  RECORD_BYTES,
} from "./size";

const bytesOf = (columns: string) =>
  columns
    .split(" ")
    .map((name) => `COALESCE(LENGTH(CAST(${name} AS BLOB)), 0)`)
    .join(" + ");

/** SQL for the bytes of a world's facts; `world` is an SQL expression. */
export const quadBytes = (world: string, only = "") =>
  `(SELECT COALESCE(SUM(${QUAD_COPIES} * size + CASE WHEN size > ${LONG_QUAD_BYTES} THEN ${LONG_QUAD_PAGES} ELSE 0 END), 0)
    FROM (SELECT ${bytesOf("quad_id s s_type p o o_type o_datatype o_lang g g_type world_id")} AS size
      FROM quads WHERE world_id = ${world}${only}))`;

/** SQL for the bytes of a world's search chunks, whether their facts are left or not. */
export const chunkBytes = (world: string) =>
  `(SELECT COALESCE(SUM(${CHUNK_COPIES} * (${bytesOf("quad_id subject predicate graph value fts_value world_id")}) + ${bytesOf("vector")}), 0)
    FROM chunks WHERE world_id = ${world})`;

/**
 * SQL for the bytes of the provenance of a world's stored facts. Records of
 * deleted facts are kept but not counted, because their owner can't remove
 * them: deleting facts always makes room.
 */
export const recordBytes = (world: string) =>
  `(SELECT COALESCE(SUM(${RECORD_BYTES} + ${bytesOf("r.writer r.source r.commit_id")}), 0)
    FROM quads q CROSS JOIN provenance r ON r.world_id = q.world_id AND r.quad_id = q.quad_id
    WHERE q.world_id = ${world})`;

/** How many IDs one statement binds, about 0.5 MB of the 2 MB that D1 takes. */
const IDS_AT_ONCE = 10_000;

/**
 * replacedBytes is what a backfill doesn't add: the inferred facts it clears,
 * and the facts it finds again (`quads`) that the world states itself.
 */
export async function replacedBytes(
  env: Env,
  worldId: string,
  quads: string[],
): Promise<number> {
  const sum = async (only: string, ...args: string[]) => {
    const row = await queryOne<{ bytes: number }>(
      getDb(env),
      `SELECT ${quadBytes("?1", only)} AS bytes`,
      [worldId, ...args],
    );
    return Number(row?.bytes ?? 0);
  };
  let bytes = await sum(" AND derived = 1");
  for (let i = 0; i < quads.length; i += IDS_AT_ONCE) {
    bytes += await sum(
      " AND derived = 0 AND quad_id IN (SELECT value FROM json_each(?2))",
      JSON.stringify(quads.slice(i, i + IDS_AT_ONCE)),
    );
  }
  return bytes;
}

/**
 * reindexGrowth is about how much larger a world gets when all its chunks are
 * written again: nothing, unless some are missing or get a vector.
 */
export async function reindexGrowth(
  env: Env,
  worldId: string,
  embeds: boolean,
): Promise<number> {
  const vector = embeds ? EMBEDDING_DIMENSIONS * 4 : 0;
  const row = await queryOne<{ growth: number }>(
    getDb(env),
    `SELECT (SELECT COALESCE(SUM(${CHUNK_COPIES} * (${bytesOf("quad_id s p g o o world_id")})
        + ${vector} * (1 + LENGTH(o) / 1000)), 0)
      FROM quads WHERE world_id = ?1 AND o_type = 'Literal') - ${chunkBytes("?1")} AS growth`,
    [worldId],
  );
  return Math.max(0, Number(row?.growth ?? 0));
}
