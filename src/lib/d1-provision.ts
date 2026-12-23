import type { Env } from "@/env";
import { execute, getDb, queryOne, now } from "./db";
import { factStore } from "./fact-store";
import { withSchema } from "./schema-recovery";
import { placeOf } from "./world-db/place";

/**
 * D1-based world provisioning.
 *
 * "Provisioning" a world is just an INSERT into the `worlds` table: no external
 * API calls, no database creation, no token minting. Its row says for good where
 * its facts are: in the database that the namespace has connected, else in ours.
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
  /** The connected database that holds its facts; null means ours. */
  database_id?: string | null;
  storage_id?: string | null;
}

/** The namespace's database, also when it can't be used: then no world is created. */
const CONNECTED_DATABASE =
  "SELECT database_id FROM connected_databases WHERE namespace = ? AND state IN ('connected', 'lost', 'blocked')";

/** Whether the connected database answers. It throws the reason when not. */
async function checkDatabase(env: Env, row: WorldMetadata): Promise<void> {
  const state = await queryOne<{ state: string }>(
    getDb(env),
    "SELECT state FROM connected_databases WHERE database_id = ?",
    [row.database_id],
  );
  const place = placeOf({ ...row, database_state: state?.state });
  await factStore(env, place).db.prepare("SELECT 1").first();
}

/**
 * "Provisions" a new world by inserting its metadata into the worlds table.
 * Returns the created metadata row. A connected database that can't be used
 * leaves no world behind: it is not created in ours instead. Returns null, and
 * creates nothing, when the namespace's account was deleted.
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
      `INSERT INTO worlds (world_id, namespace, display_name, state, embedding_model, chunk_size, top_k, min_score, create_time, update_time, database_id, storage_id)
     SELECT ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, (${CONNECTED_DATABASE}),
       (SELECT storage_id FROM connections WHERE connection_id = (${CONNECTED_DATABASE}))
     WHERE NOT EXISTS (SELECT 1 FROM deleted_namespaces WHERE namespace = ?)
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
        namespace,
        namespace,
      ],
    );
  const row = await withSchema(db, insert);
  if (row?.database_id != null) {
    try {
      await checkDatabase(env, row);
    } catch (error) {
      await execute(db, "DELETE FROM worlds WHERE world_id = ?", [worldId]);
      throw error;
    }
  }
  return row;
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
