import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import { storageLimitError } from "./failure";
import { HAS_ROOM, USAGE, worldStorageLimit } from "./limits";
import { afterMeasuring, type StorageOwner } from "./measure";

/**
 * roomFor tells whether a write of `bytes` fits now, or null when the sizes it
 * needs stay unknown. Counts that are out of date are corrected before it says
 * no. It reserves nothing: the charge in the write's batch is the limit itself.
 */
export async function roomFor(
  env: Env,
  owner: StorageOwner,
  bytes: number,
): Promise<boolean | null> {
  let room: boolean | null = null;
  await afterMeasuring(env, owner, async () => {
    const row = await queryOne<{ room: number | null }>(
      getDb(env),
      `SELECT ${HAS_ROOM} AS room FROM (${USAGE})`,
      [owner.worldId, owner.namespace, worldStorageLimit(env), bytes],
    );
    room = row?.room == null ? null : Number(row.room) === 1;
    return room || null;
  });
  return room;
}

/**
 * storageRefusal returns the error for a world that is already full, or null.
 * It only saves the work of an import that has no chance, so a failed lookup
 * lets the write go on to the limit itself.
 */
export async function storageRefusal(
  env: Env,
  owner: StorageOwner,
): Promise<typeof storageLimitError | null> {
  // The limit protects our own database.
  if (owner.database) return null;
  try {
    return (await roomFor(env, owner, 1)) === false ? storageLimitError : null;
  } catch (error) {
    console.warn("storage lookup failed; the write itself is still limited", {
      error,
    });
    return null;
  }
}
