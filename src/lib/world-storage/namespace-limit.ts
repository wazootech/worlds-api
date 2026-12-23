import type { Env } from "@/env";
import { getDb, now, queryOne } from "@/lib/db";
import { namespaceBytes, NAMESPACE_WORLDS, worldStorageLimit } from "./limits";

/** The limits the platform can set. Null clears one, and undefined keeps it. */
export interface StorageLimits {
  /** Bytes each world of the namespace may store. */
  worldBytes?: number | null;
  /** Bytes all of its worlds may store together. */
  totalBytes?: number | null;
}

const TABLES = [
  ["worldBytes", "namespace_storage_limit", "world_bytes"],
  ["totalBytes", "namespace_total_limit", "total_bytes"],
] as const;

/** setNamespaceStorageLimits stores or clears the limits of a namespace, in one step. */
export async function setNamespaceStorageLimits(
  env: Env,
  namespace: string,
  limits: StorageLimits,
): Promise<void> {
  const statements = TABLES.flatMap(([name, table, column]) => {
    const bytes = limits[name];
    if (bytes === undefined) return [];
    if (bytes === null) {
      return env.DB.prepare(`DELETE FROM ${table} WHERE namespace = ?`).bind(
        namespace,
      );
    }
    return env.DB.prepare(
      `INSERT INTO ${table} (namespace, ${column}, update_time)
       VALUES (?, ?, ?)
       ON CONFLICT (namespace) DO UPDATE SET
         ${column} = excluded.${column}, update_time = excluded.update_time`,
    ).bind(namespace, bytes, now());
  });
  await env.DB.batch(statements);
}

/** describeStorageLimit reads a namespace's limit and what its worlds store. */
export async function describeStorageLimit(env: Env, namespace: string) {
  const row = await queryOne<{
    own: number | null;
    total: number | null;
    stored: number;
  }>(
    getDb(env),
    `SELECT (SELECT world_bytes FROM namespace_storage_limit WHERE namespace = ?1) AS own,
            (SELECT total_bytes FROM namespace_total_limit WHERE namespace = ?1) AS total,
            (${namespaceBytes("?1")}) AS stored`,
    [namespace],
  );
  const own = row?.own == null ? null : Number(row.own);
  const total = row?.total == null ? null : Number(row.total);
  const effective = own ?? worldStorageLimit(env);
  return {
    namespace,
    worldBytes: own,
    defaultWorldBytes: worldStorageLimit(env),
    effectiveWorldBytes: effective,
    totalBytes: total,
    namespaceBytes: total ?? NAMESPACE_WORLDS * effective,
    storedBytes: Number(row?.stored ?? 0),
  };
}
