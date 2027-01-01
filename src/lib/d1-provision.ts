import type { Env } from "@/env";
import { ACCOUNT_EXISTS, getDb, queryOne, now } from "./db";
import { withSchema } from "./schema-recovery";

/**
 * D1-based world provisioning.
 *
 * "Provisioning" a world is just an INSERT into the `worlds` table: no external
 * API calls, no database creation, no token minting.
 */

export interface WorldMetadata {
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
}

/**
 * "Provisions" a new world by inserting its metadata into the worlds table.
 * Returns the created metadata row. Returns null, and creates nothing, when the
 * namespace's account was deleted.
 */
export async function provisionWorld(
  env: Env,
  worldId: string,
  namespace: string,
  options: {
    displayName?: string;
    embeddingModel?: string;
    chunkSize?: number;
    topK?: number;
    minScore?: number;
  } = {},
): Promise<WorldMetadata | null> {
  const db = getDb(env);
  const ts = now();
  const displayName = options.displayName ?? worldId;
  const embeddingModel =
    options.embeddingModel ?? "tfjs-universal-sentence-encoder";
  const chunkSize = options.chunkSize ?? 1000;
  const topK = options.topK ?? 20;
  const minScore = options.minScore ?? 0.0;

  const insert = () =>
    queryOne<WorldMetadata>(
      db,
      `INSERT INTO worlds (world_id, namespace, display_name, state, embedding_model, chunk_size, top_k, min_score, create_time, update_time)
     SELECT ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?
     WHERE ${ACCOUNT_EXISTS}
     RETURNING *`,
      [
        worldId,
        namespace,
        displayName,
        embeddingModel,
        chunkSize,
        topK,
        minScore,
        ts,
        ts,
        namespace,
      ],
    );
  return withSchema(db, insert);
}

/**
 * Resolves a world's metadata by world ID. Returns null if not found or not active
 * (for data-plane access).
 */
export async function resolveWorld(
  env: Env,
  worldId: string,
  includeDeleted = false,
): Promise<WorldMetadata | null> {
  const db = getDb(env);
  const sql = includeDeleted
    ? "SELECT * FROM worlds WHERE world_id = ? AND state = 'deleted'"
    : "SELECT * FROM worlds WHERE world_id = ? AND state != 'deleted'";
  return queryOne<WorldMetadata>(db, sql, [worldId]);
}
