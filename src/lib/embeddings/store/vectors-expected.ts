import type { Env } from "@/env";
import { execute, getDb, now } from "@/lib/db";

/**
 * expectVectors records that a world is about to get vectors, because a cleanup
 * looks for them only in worlds with a state. A state that is there stays. It
 * returns the time of the record, which forgetExpected needs.
 */
export async function expectVectors(
  env: Env,
  worldId: string,
  model: string,
): Promise<string> {
  const time = now();
  await execute(
    getDb(env),
    `INSERT INTO world_embedding_state (world_id, state, model, update_time)
     VALUES (?, 'stale', ?, ?)
     ON CONFLICT(world_id) DO UPDATE SET update_time = excluded.update_time`,
    [worldId, model, time],
  );
  return time;
}

/**
 * forgetExpected removes a state that expectVectors created, after no vector
 * was written. It keeps one that another request has recorded since.
 */
export async function forgetExpected(
  env: Env,
  worldId: string,
  time: string,
): Promise<void> {
  await execute(
    getDb(env),
    "DELETE FROM world_embedding_state WHERE world_id = ? AND state = 'stale' AND update_time = ?",
    [worldId, time],
  );
}
