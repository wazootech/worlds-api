import type { Env } from "@/env";
import { execute, getDb, now, query } from "@/lib/db";
import { factStore, type WorldPlace } from "@/lib/fact-store";
import { describeError } from "./errors";
import { setWorldState, type WorldEmbeddingStateValue } from "./store";
import { hasText, hasUnindexedText, worldVersion } from "./vector-coverage";
import { isMissingTable } from "./vectors/constants";

/**
 * An instance decides whether a write gets vectors before it runs, so a write
 * can overlap a reindex or a change of model. Two rules keep such a world from
 * staying `ready`:
 *
 * - when its vectors are written, a world becomes `partial`, from which on new
 *   writes get vectors, and then `ready`, if no text is without one (becomeReady)
 * - a write looks at the state again after it is stored (noteWrite)
 *
 * Whichever of the two comes last sees the other.
 */

/** ReindexStart is what a reindex saw before it read any fact. */
export type ReindexStart = {
  /** The time of the world's embedding state. */
  since?: string;
  /** The version of its facts. */
  version?: number;
};

/** Before the first write a world has no tables, and no text either. */
async function orWithoutTables<T>(read: Promise<T>, empty: T): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (isMissingTable(error)) return empty;
    throw error;
  }
}

/**
 * factsVersion returns the version of a world's facts, for a ReindexStart. One
 * that can't be read counts as changed, and doesn't stop the reindex.
 */
export async function factsVersion(
  env: Env,
  world: WorldPlace,
): Promise<number> {
  try {
    const { db } = factStore(env, world);
    return await orWithoutTables(worldVersion(db, world.worldId), 0);
  } catch {
    return -1;
  }
}

/** Says whether a text has no vector, or since `version` is in no index. */
async function lacksVectors(
  env: Env,
  world: WorldPlace,
  version?: number,
): Promise<boolean> {
  const { db } = factStore(env, world);
  const { worldId } = world;
  const find = async () =>
    (await hasText(db, worldId, { withoutVector: true })) ||
    (version !== undefined &&
      version !== (await worldVersion(db, worldId)) &&
      (await hasUnindexedText(db, worldId)));
  return orWithoutTables(find(), false);
}

/**
 * becomeReady records that all vectors of a world are written, and says whether
 * the world is ready now. It stays `partial` when a text has no vector. After a
 * reindex, a state that was recorded since its start stays, except a `ready`
 * that isn't true any more: the reindex may have cleared text of another one, or
 * written vectors of the model that the world had before.
 */
export async function becomeReady(
  env: Env,
  world: WorldPlace & { embeddingModel: string },
  { since, version }: ReindexStart = {},
): Promise<boolean> {
  const { worldId, embeddingModel } = world;
  const live = await setWorldState(env, worldId, "partial", embeddingModel, {
    since,
  });
  if (live === null) {
    await noteModel(env, world, embeddingModel);
    await noLongerReady(env, world, version);
    return false;
  }
  if (await lacksVectors(env, world, version)) return false;
  const ready = await setWorldState(env, worldId, "ready", embeddingModel, {
    since: live,
  });
  return ready !== null;
}

/** Makes a ready world partial if a text has no vector. */
async function noLongerReady(env: Env, world: WorldPlace, version?: number) {
  if (await lacksVectors(env, world, version)) await leaveReady(env, world);
}

/**
 * leaveReady makes a ready world partial. The new time of a partial world stops
 * a reindex that is about to call it ready.
 */
export async function leaveReady(env: Env, { worldId }: WorldPlace) {
  await execute(
    getDb(env),
    "UPDATE world_embedding_state SET state = 'partial', update_time = ? WHERE world_id = ? AND state IN ('ready', 'partial')",
    [now(), worldId],
  );
}

/**
 * noteWrite runs after each write of a world's facts, or of its search index.
 * `model` is the one that made its vectors, or undefined when it stored none.
 * It never throws, because the write is done.
 */
export async function noteWrite(
  env: Env,
  world: WorldPlace,
  model: string | undefined,
): Promise<void> {
  try {
    await (model === undefined
      ? noteWithoutVectors(env, world)
      : noteModel(env, world, model));
  } catch (error) {
    console.warn("embedding state not checked after a write", {
      worldId: world.worldId,
      reason: describeError(error),
    });
  }
}

/** Vectors of a model that the world no longer has are of no use to search. */
async function noteModel(env: Env, { worldId }: WorldPlace, model: string) {
  await execute(
    getDb(env),
    `UPDATE world_embedding_state
        SET state = CASE state WHEN 'ready' THEN 'partial' ELSE state END,
            reindex_cursor = NULL, update_time = ?
      WHERE world_id = ? AND model <> ?`,
    [now(), worldId, model],
  );
}

/**
 * In a stale world, a reindex in several calls starts again, because the text
 * may be behind its cursor (worlds-api#127). The new time of a partial world
 * stops a reindex that is about to call it ready.
 */
async function noteWithoutVectors(env: Env, world: WorldPlace) {
  const { worldId } = world;
  const [row] = await query<{ state: WorldEmbeddingStateValue }>(
    getDb(env),
    `UPDATE world_embedding_state
        SET reindex_cursor = CASE state WHEN 'stale' THEN NULL ELSE reindex_cursor END,
            update_time = CASE state WHEN 'partial' THEN ? ELSE update_time END
      WHERE world_id = ? RETURNING state`,
    [now(), worldId],
  );
  if (row?.state === "ready") await noLongerReady(env, world);
}
