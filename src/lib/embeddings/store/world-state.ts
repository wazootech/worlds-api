import type { Env } from "@/env";
import { execute, getDb, now, queryOne } from "@/lib/db";
import {
  isAllowlistedEmbeddingModel,
  type EmbeddingStatusReason,
} from "@/lib/embeddings/catalog";
import { currentKek } from "@/lib/embeddings/envelope";
import type { CredentialStatus } from "./credential-types";

export type WorldEmbeddingStateValue = "stale" | "partial" | "ready";

export type EmbeddingStatus =
  "unconfigured" | "no_credential" | "invalid" | "stale" | "partial" | "ready";

export type WorldState = {
  state: WorldEmbeddingStateValue;
  model: string;
  stale_reason: EmbeddingStatusReason | null;
  /** Last subject a windowed reindex finished; null outside a multi-call pass. */
  reindex_cursor: string | null;
  update_time: string;
};

export async function getWorldState(
  env: Env,
  worldId: string,
): Promise<WorldState | null> {
  return queryOne<WorldState>(
    getDb(env),
    "SELECT state, model, reindex_cursor, stale_reason, update_time FROM world_embedding_state WHERE world_id = ?",
    [worldId],
  );
}

/**
 * Upserts state and its invalidation reason together. Reindex attempts
 * keep the current model's reason until the world is ready.
 * The reindex cursor is cleared unless supplied.
 *
 * It returns the time of the record. With `since`, the time of an earlier one,
 * it returns null and changes nothing if the state was recorded again since.
 */
export async function setWorldState(
  env: Env,
  worldId: string,
  state: WorldEmbeddingStateValue,
  model: string,
  options?: {
    cursor?: string | null;
    staleReason?: EmbeddingStatusReason;
    since?: string;
  },
): Promise<string | null> {
  const time = now();
  const { rowsAffected } = await execute(
    getDb(env),
    `INSERT INTO world_embedding_state
       (world_id, state, model, update_time, reindex_cursor, stale_reason)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(world_id) DO UPDATE SET
       state = excluded.state, model = excluded.model,
       update_time = excluded.update_time, reindex_cursor = excluded.reindex_cursor,
       stale_reason = CASE
         WHEN excluded.state = 'ready' THEN NULL
         WHEN excluded.stale_reason IS NOT NULL THEN excluded.stale_reason
         WHEN world_embedding_state.model = excluded.model THEN world_embedding_state.stale_reason
       END
     WHERE ?7 IS NULL OR world_embedding_state.update_time = ?7`,
    [
      worldId,
      state,
      model,
      time,
      options?.cursor ?? null,
      state === "stale" ? (options?.staleReason ?? null) : null,
      options?.since ?? null,
    ],
  );
  return rowsAffected === 0 ? null : time;
}

/**
 * A write path (import, SPARQL update) landed while a windowed reindex pass is
 * in progress on a world that cannot embed it (state `stale`, cursor set).
 * Its new chunks have no vectors and may sit behind the cursor, where the
 * pass would never revisit them before recording `ready`. Dropping the cursor
 * restarts the pass from the first subject on the next reindex call, so
 * `ready` still means every chunk has a vector. Live (`ready`/`partial`)
 * worlds embed the write themselves and keep their cursor.
 */
export async function restartWindowedPass(
  env: Env,
  worldId: string,
): Promise<void> {
  await execute(
    getDb(env),
    "UPDATE world_embedding_state SET reindex_cursor = NULL WHERE world_id = ? AND state = 'stale' AND reindex_cursor IS NOT NULL",
    [worldId],
  );
}

/** Pure status derivation; see design section 5 for the vocabulary. */
export function computeEmbeddingStatus(input: {
  enabled: boolean;
  model: string;
  credentialStatus: CredentialStatus | undefined;
  state: { state: WorldEmbeddingStateValue; model: string } | undefined;
}): EmbeddingStatus {
  if (!input.enabled || !isAllowlistedEmbeddingModel(input.model)) {
    return "unconfigured";
  }
  if (!input.credentialStatus || input.credentialStatus === "revoked") {
    return "no_credential";
  }
  if (input.credentialStatus === "invalid") return "invalid";
  const { state } = input;
  if (!state || state.model !== input.model || state.state === "stale") {
    return "stale";
  }
  return state.state;
}

/** True when this deployment can run BYOK embeddings at all: a usable KEK is configured. */
export async function byokEnabled(env: Env): Promise<boolean> {
  return (await currentKek(env)) !== null;
}
