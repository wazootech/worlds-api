import { ensureControlPlaneSchema } from "./d1-schema";

/** What D1 or our own check says when a table or a column isn't there. */
const MISSING =
  /no such (table|column)|has no column named|table is missing|missing columns/i;

/** /ready is public, so it repairs at most once in this time. */
const REPAIR_PAUSE = 60_000;
let lastRepair = -Infinity;

/** Adds our tables and columns again. The log is an error, so that we hear of it. */
async function repairSchema(db: D1Database, error: unknown): Promise<void> {
  console.error("Our schema was incomplete, and is added again", { error });
  await ensureControlPlaneSchema(db);
}

/**
 * withSchema runs `run`, and once more after adding our tables and columns when
 * one is missing. An isolate adds them only when it starts, so without this, all
 * running ones fail after our database was restored to before a deployment.
 *
 * The statement that names a missing table did nothing. What `run` does before
 * it must be safe to repeat.
 */
export async function withSchema<T>(
  db: D1Database,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!MISSING.test(String(error))) throw error;
    await repairSchema(db, error);
    return run();
  }
}

/** repairForReadiness adds what the check of /ready misses, but nothing else. */
export async function repairForReadiness(
  db: D1Database,
  error: unknown,
): Promise<void> {
  if (!MISSING.test(String(error))) return;
  if (Date.now() - lastRepair < REPAIR_PAUSE) return;
  lastRepair = Date.now();
  // It logs its own failure, and the answer is an error in any case.
  await repairSchema(db, error).catch(() => {});
}
