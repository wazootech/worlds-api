import type { Env } from "@/env";

declare const holdsFacts: unique symbol;

/**
 * FactsDatabase is a database that holds a world's facts: the tables quads,
 * chunks, chunks_fts, provenance and world_versions. Only factStore returns
 * one, so code that reads facts can't be handed the bound database by mistake.
 */
export type FactsDatabase = Env["DB"] & { readonly [holdsFacts]: true };

/** WorldPlace is what tells where a world's facts are. */
export type WorldPlace = { worldId: string };

/** FactStore is where one world's facts and vectors are. */
export type FactStore = {
  db: FactsDatabase;
  /** Holds the vectors of the chunks in `db`. */
  vectorize: Env["VECTORIZE_INDEX"];
};

/**
 * factStore returns the place of a world's facts. World names, settings, keys,
 * limits and counters are always in our own database: use getDb for those.
 */
export function factStore(env: Env, _world: WorldPlace): FactStore {
  return {
    db: env.DB as FactsDatabase,
    vectorize: env.VECTORIZE_INDEX,
  };
}
