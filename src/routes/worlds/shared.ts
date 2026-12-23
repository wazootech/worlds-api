import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import {
  authorize,
  forbidden,
  requireAccess,
  SCOPE_DATA_WRITE,
} from "@/lib/auth";
import { getInferenceSetting, type InferenceSetting } from "@/lib/inference";
import { getProvenanceSetting } from "@/lib/provenance";
import { getShaclSetting } from "@/lib/shacl";
import {
  loadEmbeddingStatuses,
  type WorldEmbeddingStatus,
} from "@/lib/embeddings/store";

export const GRACE_MS = 30 * 24 * 60 * 60 * 1000;

export interface WorldRow {
  world_id: string;
  namespace: string;
  display_name: string;
  state: string;
  embedding_model: string;
  chunk_size: number;
  top_k: number;
  min_score: number;
  delete_time: string | null;
  expire_time: string | null;
  purge_status: string;
  purged_at: string | null;
  create_time: string;
  update_time: string;
  /** The connected database that holds its facts; null means ours. */
  database_id?: string | null;
  storage_id?: string | null;
}

export function worldResource(
  row: WorldRow,
  embedding: WorldEmbeddingStatus = { embeddingStatus: "unconfigured" },
  settings: {
    inference?: InferenceSetting | null;
    provenance: boolean;
    shacl: boolean;
  },
) {
  const { inference, provenance, shacl } = settings;
  return {
    id: row.world_id,
    displayName: row.display_name,
    state: row.state,
    embeddingModel: row.embedding_model,
    ...embedding,
    chunkSize: row.chunk_size,
    topK: row.top_k,
    minScore: row.min_score,
    storageLocation:
      row.database_id == null ? ("WAZOO" as const) : ("CLOUDFLARE" as const),
    createTime: row.create_time,
    ...(inference && { inference }),
    provenance,
    shacl,
    updateTime: row.update_time,
    deleteTime: row.delete_time ?? undefined,
    expireTime: row.expire_time ?? undefined,
  };
}

export async function resolveWorldRow(
  db: ReturnType<typeof getDb>,
  worldId: string,
  deleted = false,
): Promise<WorldRow | null> {
  return queryOne<WorldRow>(
    db,
    deleted
      ? "SELECT * FROM worlds WHERE world_id = ? AND state = 'deleted'"
      : "SELECT * FROM worlds WHERE world_id = ? AND state != 'deleted'",
    [worldId],
  );
}

export async function statusFor(
  env: Env,
  row: WorldRow,
): Promise<WorldEmbeddingStatus | undefined> {
  const statuses = await loadEmbeddingStatuses(env, [row]);
  return statuses.get(row.world_id);
}

/** The world as the API returns it, with its status and settings. */
export async function loadWorldResource(env: Env, row: WorldRow) {
  return worldResource(row, await statusFor(env, row), {
    inference: await getInferenceSetting(env, row.world_id),
    provenance: await getProvenanceSetting(env, row.world_id),
    shacl: await getShaclSetting(env, row.world_id),
  });
}

export function requireWorldAccess(
  auth: Awaited<ReturnType<typeof authorize>>,
  row: WorldRow,
  worldId: string,
  requiredScope?: string,
): Response | null {
  return requireAccess(auth, row.namespace, worldId, requiredScope);
}

/**
 * requirePlatformAccess is for changes to a world's state that the platform
 * decides on: it takes the admin key. A local server has no platform and no
 * keys, so there it allows them too.
 */
export function requirePlatformAccess(
  auth: Awaited<ReturnType<typeof authorize>>,
  row: WorldRow,
  worldId: string,
): Response | null {
  const denied = requireWorldAccess(auth, row, worldId, SCOPE_DATA_WRITE);
  if (denied) return denied;
  const local = auth.namespace === "local" && auth.keyId === undefined;
  return auth.admin || local
    ? null
    : forbidden("Admin key required. Change this on the platform instead.");
}
