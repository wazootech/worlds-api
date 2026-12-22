import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import { storageLimitError } from "./failure";
import { NAMESPACE_WORLDS, USAGE, worldStorageLimit } from "./limits";
import { afterMeasuring, type StorageOwner } from "./measure";

/** Returns true when there is room, or null when a limit seems reached. */
async function hasRoom(env: Env, owner: StorageOwner): Promise<true | null> {
  const row = await queryOne<{ room: number | null }>(
    getDb(env),
    `SELECT own < allowed AND total < ${NAMESPACE_WORLDS} * allowed AS room FROM (${USAGE})`,
    [owner.worldId, owner.namespace, worldStorageLimit(env)],
  );
  return Number(row?.room) === 1 ? true : null;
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
    const room = await afterMeasuring(env, owner, () => hasRoom(env, owner));
    return room ? null : storageLimitError;
  } catch (error) {
    console.warn("storage lookup failed; the write itself is still limited", {
      error,
    });
    return null;
  }
}
