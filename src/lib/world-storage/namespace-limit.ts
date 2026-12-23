import type { Env } from "@/env";
import { getDb, now, queryOne } from "@/lib/db";
import { namespaceBytes, NAMESPACE_WORLDS, worldStorageLimit } from "./limits";

/** The limits the platform can set. Null means the default, and undefined keeps what is set. */
export interface StorageLimits {
  /** Bytes each world of the namespace may store. */
  worldBytes?: number | null;
  /** Bytes all of its worlds may store together. */
  totalBytes?: number | null;
  /** Keep a total that was chosen before, null included. */
  keepTotal?: boolean;
}

/** setNamespaceStorageLimits stores the limits of a namespace, in one step. */
export async function setNamespaceStorageLimits(
  env: Env,
  namespace: string,
  { worldBytes, totalBytes, keepTotal }: StorageLimits,
): Promise<void> {
  const statements = [];
  if (worldBytes === null) {
    statements.push(
      env.DB.prepare(
        "DELETE FROM namespace_storage_limit WHERE namespace = ?",
      ).bind(namespace),
    );
  } else if (worldBytes !== undefined) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO namespace_storage_limit (namespace, world_bytes, update_time)
         VALUES (?, ?, ?)
         ON CONFLICT (namespace) DO UPDATE SET
           world_bytes = excluded.world_bytes, update_time = excluded.update_time`,
      ).bind(namespace, worldBytes, now()),
    );
  }
  if (totalBytes !== undefined) {
    // A chosen null stays as a row, so that keepTotal can tell it from none.
    statements.push(
      env.DB.prepare(
        `INSERT INTO namespace_total_storage (namespace, total_bytes, update_time)
         VALUES (?, ?, ?)
         ON CONFLICT (namespace) ${
           keepTotal
             ? "DO NOTHING"
             : "DO UPDATE SET total_bytes = excluded.total_bytes, update_time = excluded.update_time"
         }`,
      ).bind(namespace, totalBytes, now()),
    );
  }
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
            (SELECT total_bytes FROM namespace_total_storage WHERE namespace = ?1) AS total,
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
