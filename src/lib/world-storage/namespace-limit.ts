import type { Env } from "@/env";
import { execute, getDb, now, queryOne } from "@/lib/db";
import { NAMESPACE_WORLDS, worldStorageLimit } from "./limits";

/** Stores, or with null clears, the bytes each world of a namespace may store. */
export async function setNamespaceStorageLimit(
  env: Env,
  namespace: string,
  worldBytes: number | null,
): Promise<void> {
  if (worldBytes === null) {
    await execute(
      getDb(env),
      "DELETE FROM namespace_storage_limit WHERE namespace = ?",
      [namespace],
    );
    return;
  }
  await execute(
    getDb(env),
    `INSERT INTO namespace_storage_limit (namespace, world_bytes, update_time)
     VALUES (?, ?, ?)
     ON CONFLICT (namespace) DO UPDATE SET
       world_bytes = excluded.world_bytes, update_time = excluded.update_time`,
    [namespace, worldBytes, now()],
  );
}

/** describeStorageLimit reads a namespace's limit and what its worlds store. */
export async function describeStorageLimit(env: Env, namespace: string) {
  const row = await queryOne<{ own: number | null; stored: number }>(
    getDb(env),
    `SELECT (SELECT world_bytes FROM namespace_storage_limit WHERE namespace = ?1) AS own,
            (SELECT COALESCE(SUM(bytes), 0) FROM world_storage WHERE namespace = ?1) AS stored`,
    [namespace],
  );
  const own = row?.own == null ? null : Number(row.own);
  const effective = own ?? worldStorageLimit(env);
  return {
    namespace,
    worldBytes: own,
    defaultWorldBytes: worldStorageLimit(env),
    effectiveWorldBytes: effective,
    namespaceBytes: NAMESPACE_WORLDS * effective,
    storedBytes: Number(row?.stored ?? 0),
  };
}
