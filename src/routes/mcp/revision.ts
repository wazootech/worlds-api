import type { Context } from "hono";
import { GRACE_MS } from "@/routes/worlds/shared";
import { clearSdkCacheForWorld } from "@/lib/world-db";
import type { Env } from "@/env";
import { queryOne } from "@/lib/db";

// Compare graph commits and lifecycle/settings changes inside the write batch.
const revision = `SELECT json_array(w.update_time,
 COALESCE((SELECT version FROM world_versions WHERE world_id=w.world_id),0),
 (SELECT enabled FROM world_shacl WHERE world_id=w.world_id),
 (SELECT enabled FROM world_inference WHERE world_id=w.world_id),
 (SELECT enabled FROM world_provenance WHERE world_id=w.world_id))
 AS stamp FROM worlds w WHERE w.world_id=? AND w.state='active'`;

/** currentRevision identifies the active world read by a preview. */
export async function currentRevision(env: Env, id: string) {
  return (await queryOne<{ stamp: string }>(env.DB, revision, [id]))?.stamp;
}

/** commitGuard aborts the entire D1 batch on a stale revision. */
export function commitGuard(env: Env, id: string, stamp: string) {
  // A failed condition deliberately violates the same NOT NULL constraint
  // used by the SDK's optimistic concurrency check. D1 rolls the batch back.
  return env.DB.prepare(
    `INSERT INTO world_versions(world_id,version)
 SELECT ?,NULL WHERE NOT EXISTS(SELECT 1 FROM (${revision}) WHERE stamp=?)`,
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
  id: string,
  stamp: string,
  revision?: string,
) {
  const env = c.env;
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
    await env.DB.batch([
      commitGuard(env, id, stamp),
      env.DB.prepare(
        "UPDATE worlds SET state='deleted',delete_time=?,expire_time=?,purge_status='pending',update_time=? WHERE world_id=?",
      ).bind(deletedAt, expireAt, deletedAt, id),
    ]);
  } catch (error) {
    if ((await currentRevision(env, id)) !== stamp) return stale();
    throw error;
  }
  clearSdkCacheForWorld(id);
  return c.json({ deletedAt, expireAt });
}
