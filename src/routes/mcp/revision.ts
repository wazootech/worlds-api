import type { Context } from "hono";
import { GRACE_MS } from "@/routes/worlds/shared";
import { clearSdkCacheForWorld, type WorldScope } from "@/lib/world-db";
import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";

/** The world's version, which each write of its facts raises. */
const VERSION =
  "COALESCE((SELECT version FROM world_versions WHERE world_id=w.world_id),0)";

/** Compares graph commits and lifecycle or settings changes. */
const revisionOf = (version: string) => `SELECT json_array(w.update_time,
 ${version},
 (SELECT enabled FROM world_shacl WHERE world_id=w.world_id),
 (SELECT enabled FROM world_inference WHERE world_id=w.world_id),
 (SELECT enabled FROM world_provenance WHERE world_id=w.world_id))
 AS stamp FROM worlds w WHERE w.world_id=? AND w.state='active'`;

/** currentRevision identifies the active world read by a preview. */
export async function currentRevision(env: Env, { worldId }: WorldScope) {
  const sql = revisionOf(VERSION);
  return (await queryOne<{ stamp: string }>(getDb(env), sql, [worldId]))?.stamp;
}

/** commitGuard aborts the entire D1 batch on a stale revision. */
export function commitGuard(
  env: Env,
  { worldId: id }: WorldScope,
  stamp: string,
) {
  // A failed condition deliberately violates the same NOT NULL constraint
  // used by the SDK's optimistic concurrency check. D1 rolls the batch back.
  return env.DB.prepare(
    `INSERT INTO world_versions(world_id,version) SELECT ?,NULL
     WHERE NOT EXISTS(SELECT 1 FROM (${revisionOf(VERSION)}) WHERE stamp=?)`,
  ).bind(id, id, stamp);
}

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
  world: WorldScope,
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
  try {
    const results = await db.batch([
      commitGuard(env, world, stamp),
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
  clearSdkCacheForWorld(id);
  return c.json({ deletedAt, expireAt });
}
