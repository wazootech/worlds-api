import type { Env } from "@/env";
import { openConnectedStore } from "./fact-store/connected";
import type { FactsDatabase, FactStore, WorldPlace } from "./fact-store/types";
import { WorldDatabaseUnavailableError } from "./fact-store/unavailable";

export type {
  ConnectedDatabase,
  FactsDatabase,
  FactStore,
  WorldPlace,
} from "./fact-store/types";

/**
 * factStore returns the place of a world's facts. World names, settings, keys,
 * limits and counters are always in our own database: use getDb for those.
 *
 * A world in a connected database never falls back to ours. It throws when that
 * database is disconnected, and any use of the store may throw the same error
 * when it can't be reached.
 */
export function factStore(env: Env, { database }: WorldPlace): FactStore {
  if (!database) {
    return {
      db: env.DB as FactsDatabase,
      vectorize: env.VECTORIZE_INDEX,
    };
  }
  if (database.state !== "connected") {
    throw new WorldDatabaseUnavailableError(database.state);
  }
  const store = openConnectedStore(env, database.id, database.storageId);
  return database.vectors === false
    ? { db: store.db, vectorize: undefined }
    : store;
}
