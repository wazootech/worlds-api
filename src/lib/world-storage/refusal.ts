import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import { storageLimitError } from "./failure";
import { NAMESPACE_WORLDS, worldStorageLimit } from "./limits";
import { measureStale, type StorageOwner } from "./measure";

async function isFull(env: Env, owner: StorageOwner): Promise<boolean> {
  const row = await queryOne<{ is_full: number }>(
    getDb(env),
    `SELECT own >= allowed OR total >= ${NAMESPACE_WORLDS} * allowed AS is_full
     FROM (SELECT COALESCE((SELECT world_bytes FROM namespace_storage_limit WHERE namespace = ?2), ?3) AS allowed,
       (SELECT COALESCE(SUM(bytes), 0) FROM world_storage WHERE world_id = ?1) AS own,
       (SELECT COALESCE(SUM(bytes), 0) FROM world_storage WHERE namespace = ?2) AS total)`,
    [owner.worldId, owner.namespace, worldStorageLimit(env)],
  );
  return Number(row?.is_full ?? 0) === 1;
}

/**
 * storageRefusal returns the error for a world that is already full, or null.
 * Use it before work that is wasted on a full world, or that clears rows before
 * it writes them again. It is not the limit itself: limitedDatabase is, so a
 * failed lookup lets the write go on to it.
 */
export async function storageRefusal(
  env: Env,
  owner: StorageOwner,
): Promise<typeof storageLimitError | null> {
  try {
    for (const others of [false, true]) {
      if (!(await isFull(env, owner))) return null;
      await measureStale(env, owner, others);
    }
    return (await isFull(env, owner)) ? storageLimitError : null;
  } catch (error) {
    console.warn("storage lookup failed; the write itself is still limited", {
      error,
    });
    return null;
  }
}
