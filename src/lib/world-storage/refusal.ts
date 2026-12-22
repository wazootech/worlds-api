import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import { storageLimitError } from "./failure";
import { NAMESPACE_WORLDS, USAGE, worldStorageLimit } from "./limits";
import { afterMeasuring, type StorageOwner } from "./measure";

/** Whether there is room; null while a size it needs is unknown. */
async function hasRoom(env: Env, owner: StorageOwner): Promise<boolean | null> {
  const row = await queryOne<{ room: number | null }>(
    getDb(env),
    `SELECT own < allowed AND total < ${NAMESPACE_WORLDS} * allowed AS room FROM (${USAGE})`,
    [owner.worldId, owner.namespace, worldStorageLimit(env)],
  );
  return row?.room == null ? null : Number(row.room) === 1;
}

/**
 * storageRefusal returns the error for a world that is already full, or null.
 * Use it before work that is wasted on a full world, or that clears rows before
 * it writes them again. It is not the limit itself: limitedDatabase is, so a
 * failed lookup or an unknown size lets the write go on to it.
 */
export async function storageRefusal(
  env: Env,
  owner: StorageOwner,
): Promise<typeof storageLimitError | null> {
  try {
    let room: boolean | null = null;
    await afterMeasuring(env, owner, async () => {
      room = await hasRoom(env, owner);
      return room || null;
    });
    return room === false ? storageLimitError : null;
  } catch (error) {
    console.warn("storage lookup failed; the write itself is still limited", {
      error,
    });
    return null;
  }
}
