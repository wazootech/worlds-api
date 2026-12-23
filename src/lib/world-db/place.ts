import type { ConnectedDatabase, WorldPlace } from "@/lib/fact-store";

/** The columns that placeOf reads, for a query on `worlds w` with PLACE_JOIN. */
export const PLACE_COLUMNS =
  "w.world_id, w.database_id, w.storage_id, cd.state AS database_state, con.vectors AS database_vectors";

/** Finds the state of each world's connected database, if its account has it. */
export const PLACE_JOIN =
  "LEFT JOIN connected_databases cd ON cd.database_id = w.database_id AND cd.namespace = w.namespace LEFT JOIN connections con ON con.connection_id = cd.database_id AND con.namespace = cd.namespace";

export type PlaceRow = {
  world_id: string;
  database_id?: string | null;
  storage_id?: string | null;
  database_state?: string | null;
  database_vectors?: number | null;
};

const stateOf = (state?: string | null): ConnectedDatabase["state"] =>
  state === "connected" || state === "lost" || state === "blocked"
    ? state
    : "disconnected";

/**
 * placeOf tells where a world is. One whose database has no row any more, or
 * belongs to another account, counts as disconnected, never as ours.
 */
export function placeOf(row: PlaceRow): WorldPlace {
  return {
    worldId: row.world_id,
    ...(row.database_id != null && {
      database: {
        id: row.database_id,
        // Without one, the guard refuses every use.
        storageId: row.storage_id ?? "",
        state: stateOf(row.database_state),
        ...(row.database_vectors === 0 && { vectors: false }),
      },
    }),
  };
}
