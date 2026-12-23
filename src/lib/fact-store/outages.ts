import type { Env } from "@/env";
import {
  factStore,
  type FactsDatabase,
  type WorldPlace,
} from "@/lib/fact-store";
import {
  databaseUnavailable,
  type WorldDatabaseUnavailableError,
} from "./unavailable";

/** The last time that each connected database did not answer. */
const lastOutage = new WeakMap<FactsDatabase, WorldDatabaseUnavailableError>();

/** noteOutage remembers an error if it says that the database did not answer. */
export function noteOutage(db: FactsDatabase, error: unknown): void {
  const outage = databaseUnavailable(error);
  if (outage) lastOutage.set(db, outage);
}

/**
 * orUnavailable runs a read that can hide a failed statement behind a smaller
 * result, and throws if the world's connected database did not answer meanwhile.
 * It may also throw for a request that ran at the same time, which is still true.
 */
export async function orUnavailable<T>(
  env: Env,
  world: WorldPlace,
  read: () => Promise<T>,
): Promise<T> {
  if (!world.database) return read();
  const { db } = factStore(env, world);
  const before = lastOutage.get(db);
  const result = await read();
  const outage = lastOutage.get(db);
  if (outage && outage !== before) throw outage;
  return result;
}
