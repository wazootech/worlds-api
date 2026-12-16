import type { Env } from "@/env";
import { execute, getDb } from "@/lib/db";
import { utcDay } from "@/lib/write-budget/state";

/** Days of usage that are kept, today included. */
export const USAGE_RETENTION_DAYS = 400;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC day `days` before `from`. */
export function daysBefore(days: number, from = new Date()): string {
  return utcDay(new Date(from.getTime() - days * DAY_MS));
}

/**
 * pruneWorldUsage deletes the usage that is past its retention. It never
 * throws, so that it can't keep the purge sweep from running.
 */
export async function pruneWorldUsage(env: Env): Promise<void> {
  try {
    await execute(getDb(env), "DELETE FROM world_usage WHERE day < ?", [
      daysBefore(USAGE_RETENTION_DAYS - 1),
    ]);
  } catch (error) {
    console.warn("world usage pruning failed; the next sweep retries", {
      error,
    });
  }
}
