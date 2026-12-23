import type { Context } from "hono";
import { GRACE_MS } from "@/routes/worlds/shared";
import { raiseVersion } from "@/lib/fact-store/raise-version";
import { clearSdkCacheForWorld } from "@/lib/world-db";
import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import { factStore, type WorldPlace } from "@/lib/fact-store";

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
export async function currentRevision(env: Env, world: WorldPlace) {
  const id = world.worldId;
  const args: unknown[] = [id];
  if (world.database) {
    const row = await queryOne<{ version: number }>(
      factStore(env, world).db,
      "SELECT version FROM world_versions WHERE world_id=?",
      [id],
    );
    args.unshift(row?.version ?? 0);
  }
  const sql = revisionOf(world.database ? "?" : VERSION);
  return (await queryOne<{ stamp: string }>(getDb(env), sql, args))?.stamp;
}

/**
 * commitGuard aborts the entire D1 batch on a stale revision. In a connected
 * database it only sees the version, which raiseVersion raises after a change
 * of the world's state or settings.
 */
export function commitGuard(env: Env, world: WorldPlace, stamp: string) {
  const { worldId: id } = world;
  const { db } = factStore(env, world);
  // A failed condition deliberately violates the same NOT NULL constraint
  // used by the SDK's optimistic concurrency check. D1 rolls the batch back.
  const abort = "INSERT INTO world_versions(world_id,version) SELECT ?,NULL";
  if (world.database) {
    const [, version] = JSON.parse(stamp) as [string, number];
    return db
      .prepare(
        `${abort} WHERE COALESCE((SELECT version FROM world_versions WHERE world_id=?),0)<>?`,
      )
      .bind(id, id, version);
  }
  return db
    .prepare(
      `${abort} WHERE NOT EXISTS(SELECT 1 FROM (${revisionOf(VERSION)}) WHERE stamp=?)`,
    )
    .bind(id, id, stamp);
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
