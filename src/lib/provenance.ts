import type { ProvenanceQueryResult } from "@wazootech/worlds-sdk/quad-store";
import type { Env } from "@/env";
import type { AuthResult } from "./auth";
import { execute, getDb, now, query, queryOne } from "./db";

/** The writer recorded for the platform's admin key, which has no key ID. */
export const ADMIN_WRITER = "admin";

/**
 * Whether a new world keeps provenance when its creator doesn't say. Only
 * creating a world reads this. A world without a stored setting keeps none, so
 * worlds from before the default changed stay as they are.
 */
export const NEW_WORLD_PROVENANCE = true;

/** What a write is stamped with in a world that keeps provenance. */
export type WriteProvenance = { writer?: string; source?: string };

/**
 * Returns the stamp for a write, or undefined when the world keeps no
 * provenance. The writer always comes from the key, never from the request.
 */
export function writeProvenance(
  ref: { provenance?: boolean },
  auth: AuthResult,
  source?: string,
): WriteProvenance | undefined {
  if (!ref.provenance) return undefined;
  const writer = auth.admin ? ADMIN_WRITER : auth.keyId;
  return { ...(writer && { writer }), ...(source && { source }) };
}

/** What an import does with its `source`: stamps the facts, or says it wasn't saved. */
export type ImportStamp = {
  provenance?: WriteProvenance;
  sourceIgnored?: true;
};

/** importStamp is writeProvenance for an import, whose caller can name a source. */
export function importStamp(
  ref: { provenance?: boolean },
  auth: AuthResult,
  source?: string,
): ImportStamp {
  const provenance = writeProvenance(ref, auth, source);
  if (provenance) return { provenance };
  return source ? { sourceIgnored: true } : {};
}

/** Whether the world keeps provenance. A world with no row does not. */
export async function getProvenanceSetting(
  env: Env,
  worldId: string,
): Promise<boolean> {
  const row = await queryOne<{ enabled: number }>(
    getDb(env),
    "SELECT enabled FROM world_provenance WHERE world_id = ?",
    [worldId],
  );
  return Number(row?.enabled) === 1;
}

/** Returns the IDs of listed worlds that keep provenance. */
export async function loadProvenanceWorlds(
  env: Env,
  namespace?: string,
): Promise<Set<string>> {
  const rows = await query<{ world_id: string }>(
    getDb(env),
    `SELECT world_id FROM world_provenance WHERE enabled = 1
     AND world_id IN (SELECT world_id FROM worlds WHERE state != 'deleted'${
       namespace === undefined ? "" : " AND namespace = ?"
     })`,
    namespace === undefined ? [] : [namespace],
  );
  return new Set((rows ?? []).map((row) => row.world_id));
}

export async function setProvenanceSetting(
  env: Env,
  worldId: string,
  enabled: boolean,
): Promise<void> {
  await execute(
    getDb(env),
    `INSERT INTO world_provenance (world_id, enabled, update_time)
     VALUES (?, ?, ?)
     ON CONFLICT(world_id) DO UPDATE SET
       enabled = excluded.enabled, update_time = excluded.update_time`,
    [worldId, enabled ? 1 : 0, now()],
  );
}

/**
 * Names of the keys that wrote these records, revoked ones included: the
 * platform revokes the keys it mints for single calls.
 */
export async function loadWriterNames(
  env: Env,
  namespace: string,
  results: ProvenanceQueryResult[],
): Promise<Map<string, string>> {
  const writers = new Set(
    results.flatMap((r) => r.records.flatMap((record) => record.writer ?? [])),
  );
  if (writers.size === 0) return new Map();
  const rows = await query<{ uid: string; name: string }>(
    getDb(env),
    "SELECT uid, name FROM api_keys WHERE namespace = ? AND uid IN (SELECT value FROM json_each(?))",
    [namespace, JSON.stringify([...writers])],
  );
  return new Map((rows ?? []).map((row) => [row.uid, row.name]));
}

/**
 * Flattens facts to one row per event; a fact with no records gets one row.
 * Newest first, so a cut-off list still has the write that made a fact current.
 */
export function provenanceRows(
  results: ProvenanceQueryResult[],
  names: Map<string, string>,
) {
  return results.flatMap(({ quadId, quad, records }) => {
    const fact = {
      factId: quadId,
      subject: quad.subject.value,
      predicate: quad.predicate.value,
      object: quad.object.value,
      ...(quad.graph.value && { graph: quad.graph.value }),
    };
    if (records.length === 0) return [fact];
    return [...records].reverse().map((record) => {
      const name = record.writer && names.get(record.writer);
      return {
        ...fact,
        type: record.type ?? ("write" as const),
        time: record.recordedAt,
        ...(record.writer && { writerKeyId: record.writer }),
        ...(name && { writerName: name }),
        ...(record.source && { source: record.source }),
        ...(record.supersedesQuadId && {
          replacesFactId: record.supersedesQuadId,
        }),
      };
    });
  });
}
