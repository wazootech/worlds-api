import { queryOne } from "@/lib/db";
import type { FactsDatabase } from "@/lib/fact-store";
import { VECTOR_BYTES } from "./vector-lines";

/**
 * hasText says whether search indexes any text of a world's facts, or with
 * `withoutVector` any that has no vector. The text of deleted facts, which stays
 * until a reindex, doesn't count.
 */
export async function hasText(
  db: FactsDatabase,
  worldId: string,
  { withoutVector = false } = {},
): Promise<boolean> {
  // From the facts, because no index finds the chunks of one world. Their IDs
  // are hashes, so in that order facts with text come early. Without an order,
  // SQLite may take an index that puts every fact without text first.
  const row = await queryOne(
    db,
    `SELECT 1 AS found FROM quads q CROSS JOIN chunks c
       ON c.quad_id = q.quad_id AND c.world_id = q.world_id
     WHERE q.world_id = ?1
       AND (NOT ?2 OR ifnull(length(c.vector), 0) <> ?3)
     ORDER BY q.quad_id LIMIT 1`,
    [worldId, withoutVector ? 1 : 0, VECTOR_BYTES],
  );
  return row !== null;
}
