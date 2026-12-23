import type { Env } from "@/env";
import { roomFor } from "./room";
import type { Added } from "./size";
import { reindexGrowth } from "./stored-size";
import type { StorageOwner } from "./measure";

/**
 * planReindex says what a reindex of a whole world adds, or null when there is
 * no room for it. When the lookup fails, the charge in the reindex's first
 * batch still refuses a world that is already full.
 */
export async function planReindex(
  env: Env,
  owner: StorageOwner,
  embeds: boolean,
): Promise<Added | null> {
  if (owner.database) return { bytes: 0, limited: false };
  try {
    const bytes = await reindexGrowth(env, owner.worldId, embeds);
    if (bytes > 0 && (await roomFor(env, owner, bytes)) === false) return null;
    return { bytes, limited: bytes > 0 };
  } catch (error) {
    console.warn("reindex size lookup failed; its first batch is limited", {
      error,
    });
    return { bytes: 1, limited: true };
  }
}
