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

/**
 * currentRevision identifies one version of an active world: its facts, state
 * and settings. Read it before the facts, and compare it only for equality, as
 * what is in it may change. Restoring a database to an earlier time takes its
 * version back too, so later writes can reach one that was already used.
 */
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
