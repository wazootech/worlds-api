import type { Env } from "@/env";
import { getDb, queryOne } from "@/lib/db";
import { factStore } from "@/lib/fact-store";
import { withSchema } from "@/lib/schema-recovery";
import {
  PLACE_COLUMNS,
  PLACE_JOIN,
  placeOf,
  type PlaceRow,
} from "@/lib/world-db/place";
import { databaseUnavailable } from "./unavailable";

/**
 * raiseVersion makes a write that was checked before a change of the world's
 * state or settings fail, as if its facts had changed. Call it after the change
 * is saved. It does nothing for a world in our database, where the write
 * compares the state and settings itself.
 */
export async function raiseVersion(
  env: Env,
  world: Pick<PlaceRow, "world_id" | "database_id">,
): Promise<void> {
  if (world.database_id == null) return;
  const db = getDb(env);
  const find = () =>
    queryOne<PlaceRow>(
      db,
      `SELECT ${PLACE_COLUMNS} FROM worlds w ${PLACE_JOIN} WHERE w.world_id = ?`,
      [world.world_id],
    );
  const row = await withSchema(db, find);
  if (!row) return;
  try {
    await factStore(env, placeOf(row))
      .db.prepare(
        `INSERT INTO world_versions (world_id, version) VALUES (?, 1)
         ON CONFLICT (world_id) DO UPDATE SET version = version + 1`,
      )
      .bind(world.world_id)
      .run();
  } catch (error) {
    // Without the table, no write has been checked yet.
    if (/no such table/i.test(String(error))) return;
    // The change is saved, and suspending must work while a database is down.
    if (!databaseUnavailable(error)) throw error;
    console.warn("Could not raise the version of a connected world", { error });
  }
}
