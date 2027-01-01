import type { Env } from "@/env";

/**
 * Bytes one world may store when the platform set no limit for its namespace:
 * about 14,500 short facts, index entries included, or 12,000 with their
 * provenance. The largest import, of 10,000 short facts, fits in a new world.
 *
 * All worlds share one D1 database of at most 10 GB, which Cloudflare can't
 * raise. Unless the platform set a total, a namespace may store as much as 10
 * worlds can: 10 x 37.5 MB is 375 MB, 3.75% of the database. Deleted worlds stay for 30 days and
 * count until they are purged, so replacing worlds doesn't go past it.
 */
export const DEFAULT_WORLD_BYTES = 37_500_000;

/** Worlds of a full size that a namespace with no total of its own may store, deleted ones included. */
export const NAMESPACE_WORLDS = 10;

/**
 * worldStorageLimit is the deployment's limit: WORLD_STORAGE_LIMIT_BYTES, or the
 * default for anything but a positive whole number. It can't be turned off.
 */
export function worldStorageLimit(env: Env): number {
  const parsed = Number(env.WORLD_STORAGE_LIMIT_BYTES);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_WORLD_BYTES;
}

/** What the worlds of a namespace store together, by their counts. */
export const namespaceBytes = (
  namespace: string,
) => `SELECT COALESCE(SUM(s.bytes), 0) FROM worlds w
      JOIN world_storage s ON s.world_id = w.world_id
      WHERE w.namespace = ${namespace} AND w.purge_status != 'purged'`;

/**
 * USAGE reads what the world ?1 and its namespace ?2 store, with the limit of
 * each world: the namespace's own, else the deployment's (?3). `allowedTotal` is
 * the namespace's own limit for all its worlds, if it has one. `total` is NULL
 * while a world of the namespace has no count, and `own` when it is ?1. Only
 * worlds that still have data are added up, whatever rows are left over.
 */
export const USAGE = `SELECT
    COALESCE((SELECT world_bytes FROM namespace_storage_limit WHERE namespace = ?2), ?3) AS allowed,
    (SELECT total_bytes FROM namespace_total_storage WHERE namespace = ?2) AS allowedTotal,
    (SELECT bytes FROM world_storage WHERE world_id = ?1) AS own,
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM worlds w WHERE w.namespace = ?2 AND w.purge_status != 'purged'
        AND NOT EXISTS (SELECT 1 FROM world_storage s WHERE s.world_id = w.world_id)
    ) THEN (${namespaceBytes("?2")}) END AS total`;

/** HAS_ROOM is true when ?4 more bytes fit, by the columns of USAGE. */
export const HAS_ROOM = `own + ?4 <= allowed AND total + ?4 <= COALESCE(allowedTotal, ${NAMESPACE_WORLDS} * allowed)`;

/**
 * CHARGE adds bytes (?4) to what a world (?1) stores. Over a limit, or while
 * a world was never measured, the new count is NULL, which the table
 * refuses, and the rest of the batch fails with it. So the check and the write
 * are one step and concurrent writes can't pass the limit together.
 */
export const CHARGE = `INSERT INTO world_storage (world_id, namespace, bytes, exact)
  SELECT ?1, ?2, CASE WHEN ${HAS_ROOM} THEN own + ?4 END, 0
  FROM (${USAGE})
  WHERE true
  ON CONFLICT (world_id) DO UPDATE SET bytes = excluded.bytes, exact = 0`;

/** RECORD notes a write that a full world accepts, such as a delete. */
export const RECORD =
  "UPDATE world_storage SET bytes = bytes + ?2, exact = 0 WHERE world_id = ?1";

/** isRefusedCharge is true for the error of a batch that CHARGE stopped. */
export function isRefusedCharge(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("NOT NULL constraint failed: world_storage.bytes")
  );
}
