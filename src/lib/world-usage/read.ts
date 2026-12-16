import type { Env } from "@/env";
import { getDb, query } from "@/lib/db";
import { utcDay } from "@/lib/write-budget/state";
import { daysBefore, USAGE_RETENTION_DAYS } from "./prune";
import type { UsageCounts } from "./state";

/** Days returned when the caller names no start, the last one included. */
const DEFAULT_WINDOW_DAYS = 30;

export type UsageWindow = { from: string; to: string };

/** Whether the text is a real day in the form YYYY-MM-DD. */
function isDay(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00.000Z`);
  // JavaScript reads 30 February as 2 March.
  return !Number.isNaN(date.getTime()) && utcDay(date) === text;
}

/**
 * usageWindow reads the window a caller asks for: inclusive UTC days, by default
 * the 30 days up to `to`, and `to` by default today. Returns a message when it
 * can't be used.
 */
export function usageWindow(asked: {
  from?: string;
  to?: string;
}): UsageWindow | string {
  for (const name of ["from", "to"] as const) {
    const day = asked[name];
    if (day !== undefined && !isDay(day)) {
      return `${name} must be a date in the form YYYY-MM-DD`;
    }
  }
  const to = asked.to ?? utcDay();
  const end = new Date(`${to}T00:00:00.000Z`);
  const from = asked.from ?? daysBefore(DEFAULT_WINDOW_DAYS - 1, end);
  if (from > to) return "from must not be after to";
  if (from < daysBefore(USAGE_RETENTION_DAYS - 1, end)) {
    return `The window can have at most ${USAGE_RETENTION_DAYS} days`;
  }
  return { from, to };
}

/**
 * readUsage returns the stored counts of a world, or of all worlds of a
 * namespace, deleted ones included until they are purged. Days without usage
 * are left out.
 */
export async function readUsage(
  env: Env,
  of: { worldId: string } | { namespace: string },
  { from, to }: UsageWindow,
) {
  const [worlds, id] =
    "worldId" in of
      ? ["= ?", of.worldId]
      : ["IN (SELECT world_id FROM worlds WHERE namespace = ?)", of.namespace];
  const days = await query<{ day: string } & UsageCounts>(
    getDb(env),
    `SELECT day, SUM(requests) AS requests, SUM(sparql_runs) AS sparqlRuns,
            SUM(quads_imported) AS quadsImported, SUM(quads_exported) AS quadsExported
     FROM world_usage WHERE world_id ${worlds} AND day BETWEEN ? AND ?
     GROUP BY day ORDER BY day`,
    [id, from, to],
  );
  const total: UsageCounts = {
    requests: 0,
    sparqlRuns: 0,
    quadsImported: 0,
    quadsExported: 0,
  };
  for (const day of days) {
    total.requests += day.requests;
    total.sparqlRuns += day.sparqlRuns;
    total.quadsImported += day.quadsImported;
    total.quadsExported += day.quadsExported;
  }
  return { from, to, total, days };
}
