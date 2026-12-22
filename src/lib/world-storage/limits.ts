import type { Env } from "@/env";

/**
 * Bytes one world may store when the platform set no limit for its namespace.
 *
 * All worlds share one D1 database of at most 10 GB, which Cloudflare can't
 * raise. A namespace may store as much as its 10 worlds can: 10 x 100 MB is
 * 1 GB, a tenth of the database. Deleted worlds stay for 30 days and count
 * until they are purged, so replacing worlds doesn't go past it.
 */
export const DEFAULT_WORLD_BYTES = 100_000_000;

/** Worlds of a full size that a namespace may store, deleted ones included. */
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

/** The limit of a namespace (?2): its own, else the deployment's (?4). */
const LIMIT =
  "COALESCE((SELECT world_bytes FROM namespace_storage_limit WHERE namespace = ?2), ?4)";

/**
 * CHARGE adds bytes (?3) to what a world (?1) stores. Over a limit, or for a
 * world that was never measured, the new count is NULL, which the table
 * refuses, and the rest of the batch fails with it. So the check and the write
 * are one step and concurrent writes can't pass the limit together.
 */
export const CHARGE = `INSERT INTO world_storage (world_id, namespace, bytes, exact)
  SELECT ?1, ?2, CASE WHEN own + ?3 <= allowed AND total + ?3 <= ${NAMESPACE_WORLDS} * allowed THEN own + ?3 END, 0
  FROM (SELECT ${LIMIT} AS allowed,
    (SELECT bytes FROM world_storage WHERE world_id = ?1) AS own,
    (SELECT COALESCE(SUM(bytes), 0) FROM world_storage WHERE namespace = ?2) AS total)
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
