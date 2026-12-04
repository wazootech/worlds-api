import type { Context } from "hono";
import type { Env } from "../../env";
import { getDb, now } from "../db";
import { addWorldUsage, takeWorldUsage, type UsageCounts } from "./state";

/** How long an isolate collects counts before it stores them. */
export const USAGE_FLUSH_MS = 10_000;

/** Until when a scheduled flush is expected to run. 0 when none is. */
let flushExpectedBy = 0;

// The SELECT keeps a late flush from bringing back rows of a deleted world.
const ADD_USAGE = `INSERT INTO world_usage (world_id, day, requests, sparql_runs, quads_imported, quads_exported, update_time)
  SELECT world_id, ?, ?, ?, ?, ?, ? FROM worlds WHERE world_id = ? AND state != 'deleted'
  ON CONFLICT(world_id, day) DO UPDATE SET
    requests = requests + excluded.requests,
    sparql_runs = sparql_runs + excluded.sparql_runs,
    quads_imported = quads_imported + excluded.quads_imported,
    quads_exported = quads_exported + excluded.quads_exported,
    update_time = excluded.update_time`;

/**
 * countWorldUsage counts for a world and returns at once: the counts are stored
 * later, off the response path. Call it only after the access check, so that a
 * refused caller can't add to someone else's world.
 */
export function countWorldUsage(
  c: Context,
  worldId: string,
  counts: Partial<UsageCounts>,
): void {
  addWorldUsage(worldId, counts);
  scheduleUsageFlush(c);
}

/**
 * scheduleUsageFlush makes sure that a flush follows within USAGE_FLUSH_MS. It
 * never waits and never throws. A flush that is overdue was cut off with its
 * request, so the next call schedules another.
 */
export function scheduleUsageFlush(c: Context): void {
  const time = Date.now();
  if (time < flushExpectedBy) return;
  flushExpectedBy = time + 2 * USAGE_FLUSH_MS;
  const env = c.env as Env;
  try {
    c.executionCtx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, USAGE_FLUSH_MS)).then(() =>
        flushWorldUsage(env),
      ),
    );
  } catch {
    // Hono throws when there is no execution context, as on Node and Bun. The
    // timer must not keep the process alive: exiting drops the last counts.
    const timer = setTimeout(() => void flushWorldUsage(env), USAGE_FLUSH_MS);
    timer.unref?.();
  }
}

/**
 * flushWorldUsage stores what this isolate counted, in one batch. It never
 * throws. It takes the counts before it waits, so no other flush can store them
 * too. A failed batch is dropped, not retried: D1 may have stored it, and a
 * count may be too low but never too high.
 *
 * It uses the plain database and not the metered one, so that counting doesn't
 * spend a customer's write budget.
 */
export async function flushWorldUsage(env: Env): Promise<void> {
  flushExpectedBy = 0;
  const taken = takeWorldUsage();
  if (taken.length === 0) return;
  try {
    const statement = getDb(env).prepare(ADD_USAGE);
    await getDb(env).batch(
      taken.map((usage) =>
        statement.bind(
          usage.day,
          usage.requests,
          usage.sparqlRuns,
          usage.quadsImported,
          usage.quadsExported,
          now(),
          usage.worldId,
        ),
      ),
    );
  } catch (error) {
    console.warn("world usage flush failed; its counts are dropped", {
      worlds: taken.length,
      error,
    });
  }
}
