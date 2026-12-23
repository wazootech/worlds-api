import type { Env } from "@/env";

declare const holdsFacts: unique symbol;

/**
 * FactsDatabase is a database that holds a world's facts: the tables quads,
 * chunks, chunks_fts, provenance and world_versions. Only factStore returns
 * one, so code that reads facts can't be handed the bound database by mistake.
 */
export type FactsDatabase = Env["DB"] & { readonly [holdsFacts]: true };

/** ConnectedDatabase is a database in the Cloudflare account of a user. */
export type ConnectedDatabase = {
  /** The key of its row in `connected_databases`. */
  id: string;
  /** The storage that the world was created in: see `connections.storage_id`. */
  storageId: string;
  /**
   * Lost: the account is connected, but the database is gone from it. Blocked:
   * the database holds something that isn't ours, which could change writes.
   */
  state: "connected" | "disconnected" | "lost" | "blocked";
  /** False when the account has no vector index. Then search is by keyword. */
  vectors?: boolean;
};

/** WorldPlace is what tells where a world's facts are. */
export type WorldPlace = {
  worldId: string;
  /** Absent for a world in our own database. */
  database?: ConnectedDatabase;
};

/** FactStore is where one world's facts and vectors are. */
export type FactStore = {
  db: FactsDatabase;
  /** Holds the vectors of the chunks in `db`. Without it, search is by keyword. */
  vectorize: Env["VECTORIZE_INDEX"];
};
