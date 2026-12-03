import type { Env } from "../env";
import { execute, getDb, now, query, queryOne } from "./db";

/**
 * Per-world setting for checking writes against the world's SHACL shapes. It is
 * on unless a world turned it off, so a world with no row is checked.
 */
export async function getShaclSetting(
  env: Env,
  worldId: string,
): Promise<boolean> {
  const row = await queryOne<{ enabled: number }>(
    getDb(env),
    "SELECT enabled FROM world_shacl WHERE world_id = ?",
    [worldId],
  );
  return row === null || Number(row.enabled) === 1;
}

/** Returns the IDs of listed worlds that turned checking off. */
export async function loadUncheckedWorlds(
  env: Env,
  namespace?: string,
): Promise<Set<string>> {
  const rows = await query<{ world_id: string }>(
    getDb(env),
    `SELECT world_id FROM world_shacl WHERE enabled = 0
     AND world_id IN (SELECT world_id FROM worlds WHERE state != 'deleted'${
       namespace === undefined ? "" : " AND namespace = ?"
     })`,
    namespace === undefined ? [] : [namespace],
  );
  return new Set((rows ?? []).map((row) => row.world_id));
}

export async function setShaclSetting(
  env: Env,
  worldId: string,
  enabled: boolean,
): Promise<void> {
  await execute(
    getDb(env),
    `INSERT INTO world_shacl (world_id, enabled, update_time)
     VALUES (?, ?, ?)
     ON CONFLICT(world_id) DO UPDATE SET
       enabled = excluded.enabled, update_time = excluded.update_time`,
    [worldId, enabled ? 1 : 0, now()],
  );
}
