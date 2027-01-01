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

/** What the engine's search index skips: a literal of nothing but white space. */
const WHITE_SPACE =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";

/**
 * hasUnindexedText says whether a stated fact with text is not in the search
 * index at all. A reindex clears the index after it has read the facts, and
 * with it those that another request has added in between.
 */
export async function hasUnindexedText(
  db: FactsDatabase,
  worldId: string,
): Promise<boolean> {
  const row = await queryOne(
    db,
    `SELECT 1 AS found FROM quads q
     WHERE q.world_id = ?1 AND q.derived = 0 AND q.o_type = 'Literal'
       AND ifnull(q.o_datatype, '') IN ('', 'http://www.w3.org/2001/XMLSchema#string',
         'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString')
       AND trim(q.o, ${WHITE_SPACE}) <> ''
       AND NOT EXISTS (SELECT 1 FROM chunks c
         WHERE c.quad_id = q.quad_id AND c.world_id = q.world_id)
     LIMIT 1`,
    [worldId],
  );
  return row !== null;
}

/** worldVersion is a number that each write of the world's facts raises. */
export async function worldVersion(
  db: FactsDatabase,
  worldId: string,
): Promise<number> {
  const row = await queryOne<{ version: number }>(
    db,
    "SELECT version FROM world_versions WHERE world_id = ?",
    [worldId],
  );
  return Number(row?.version ?? 0);
}
