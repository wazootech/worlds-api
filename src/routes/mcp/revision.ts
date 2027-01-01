import type { Context } from "hono";
import { GRACE_MS } from "@/routes/worlds/shared";
import { raiseVersion } from "@/lib/fact-store/raise-version";
import { clearSdkCacheForWorld } from "@/lib/world-db";
import type { Env } from "@/env";
import { getDb } from "@/lib/db";
import type { WorldPlace } from "@/lib/fact-store";
import { commitGuard, currentRevision } from "@/lib/world-revision";

/** stale asks the caller to refresh the preview. */
export function stale() {
  return Response.json(
    {
      error: {
        code: "CONCURRENT_WRITES",
        retryable: false,
        message: "World changed. Prepare a new preview.",
      },
    },
    { status: 409 },
  );
}

/** dropWorld soft-deletes only the version shown in the preview. */
export async function dropWorld(
  c: Context<{ Bindings: Env }>,
  world: WorldPlace,
  stamp: string,
  revision?: string,
) {
  const env = c.env;
  const id = world.worldId;
  const db = getDb(env);
  if (!revision)
    return c.json({
      revision: stamp,
      added: [],
      removed: [],
      violations: [],
      softDelete: true,
    });
  const ts = Date.now();
  const deletedAt = new Date(ts).toISOString(),
    expireAt = new Date(ts + GRACE_MS).toISOString();
  // The caller has just compared the whole stamp. With the facts in another
  // database, only the world's own row can still be checked with the update.
  const guard = world.database ? [] : [commitGuard(env, world, stamp)];
  try {
    const results = await db.batch([
      ...guard,
      db
        .prepare(
          `UPDATE worlds SET state='deleted',delete_time=?,expire_time=?,purge_status='pending',update_time=?
           WHERE world_id=? AND state='active' AND update_time=json_extract(?,'$[0]')`,
        )
        .bind(deletedAt, expireAt, deletedAt, id, stamp),
    ]);
    if (results.at(-1)?.meta.changes === 0) return stale();
  } catch (error) {
    if ((await currentRevision(env, world)) !== stamp) return stale();
    throw error;
  }
  await raiseVersion(env, { world_id: id, database_id: world.database?.id });
  clearSdkCacheForWorld(id);
  return c.json({ deletedAt, expireAt });
}
