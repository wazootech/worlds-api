import type { Env } from "@/env";
import { execute, getDb, now, query } from "@/lib/db";
import type { WorldScope } from "@/lib/world-db/resolve";
import { NO_QUAD } from "@/lib/embeddings/vectors/constants";
import { chunkBytes, quadBytes, recordBytes } from "./stored-size";

/** Whose storage is limited. */
export type StorageOwner = WorldScope & { namespace: string };

/** Worlds counted at once, and how often one write counts so many. */
const MAX_COUNTED = 100;
const MAX_ROUNDS = 50;
/** Days until a count is made again, whatever caused it to be wrong. */
const COUNT_DAYS = 7;

// The engine keeps the chunks of a deleted quad, so counting reads chunks by
// world. With quad_id, because SQLite prefers this index to the one on quad_id
// alone, and the engine finds chunks by both.
const CHUNK_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_chunks_world_quad ON chunks(world_id, quad_id)";

const WORLDS = "(SELECT value FROM json_each(?))";
// Chunks with a vector stay: they are the only record of the vector's id, and
// cleanupWorldVectors removes both.
const DROP_ORPHANS = `DELETE FROM chunks WHERE world_id IN ${WORLDS} AND vector IS NULL AND ${NO_QUAD}`;

/** Counts what the listed worlds store, in the tables that the engine has made. */
async function countWorlds(env: Env, namespace: string, worlds: string[]) {
  const list = JSON.stringify(worlds);
  const tables = await query<{ name: string }>(
    getDb(env),
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('quads', 'chunks', 'provenance')",
  );
  const has = (name: string) => tables.some((table) => table.name === name);
  const sizes = ["0"];
  if (has("quads")) sizes.push(quadBytes("listed.value"));
  if (has("quads") && has("chunks")) {
    await execute(getDb(env), CHUNK_INDEX);
    await execute(getDb(env), DROP_ORPHANS, [list]);
    sizes.push(chunkBytes("listed.value"));
  }
  if (has("quads") && has("provenance")) {
    sizes.push(recordBytes("listed.value"));
  }
  await execute(
    getDb(env),
    `INSERT INTO world_storage (world_id, namespace, bytes, exact, count_time)
     SELECT listed.value, ?2, ${sizes.join(" + ")}, 1, ?3
     FROM json_each(?1) listed WHERE true
     ON CONFLICT (world_id) DO UPDATE SET
       bytes = excluded.bytes, exact = 1, count_time = excluded.count_time`,
    [list, namespace, now()],
  );
}

/**
 * countStale counts the world, or with `others` some other worlds of its
 * namespace, deleted ones too, unless nothing was written since the last count.
 * Charges only add up, so this is what notices deletes and repeated imports.
 * Returns whether it counted anything.
 */
async function countStale(
  env: Env,
  { worldId, namespace }: StorageOwner,
  others: boolean,
): Promise<boolean> {
  const stale = await query<{ world_id: string }>(
    getDb(env),
    `SELECT w.world_id FROM worlds w LEFT JOIN world_storage s ON s.world_id = w.world_id
     WHERE w.namespace = ? AND w.world_id ${others ? "!=" : "="} ?
       AND w.purge_status != 'purged' AND COALESCE(s.exact, 0) = 0
     ORDER BY s.world_id IS NOT NULL, s.bytes DESC LIMIT ?`,
    [namespace, worldId, MAX_COUNTED],
  );
  if (stale.length === 0) return false;
  await countWorlds(
    env,
    namespace,
    stale.map((row) => row.world_id),
  );
  return true;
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
    if (await countStale(env, owner, others)) result = await attempt();
    else if (others) break;
  }
  return result;
}

/**
 * forgetOldCounts drops counts of a week ago, so that the next write counts the
 * worlds again. That repairs what a rolled-back or failed release left wrong.
 * It never throws, so that it can't keep the purge sweep from running.
 */
export async function forgetOldCounts(env: Env): Promise<void> {
  const before = new Date(Date.now() - COUNT_DAYS * 86_400_000).toISOString();
  try {
    await execute(
      getDb(env),
      "DELETE FROM world_storage WHERE count_time < ?",
      [before],
    );
  } catch (error) {
    console.warn("old storage counts not dropped; the next sweep retries", {
      error,
    });
  }
}
