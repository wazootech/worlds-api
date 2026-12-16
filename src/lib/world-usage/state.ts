import { utcDay } from "@/lib/write-budget/state";

/** What is counted for a world. Each one is a column of `world_usage`. */
export type UsageCounts = {
  /** Data calls that passed the access check, whatever their outcome. */
  requests: number;
  /** SPARQL queries and updates started. */
  sparqlRuns: number;
  /** Statements and text lines of accepted imports, repeats included. */
  quadsImported: number;
  /** Statements returned by exports. */
  quadsExported: number;
};

export type PendingUsage = { worldId: string; day: string } & UsageCounts;

/**
 * Counts of this isolate that no flush took yet, by UTC day and world. Plain
 * data on purpose: requests of one isolate share it, and Workers ties promises
 * and I/O to the request that started them.
 */
const pending = new Map<string, PendingUsage>();

/** addWorldUsage adds to the world's counts of today (UTC). */
export function addWorldUsage(
  worldId: string,
  counts: Partial<UsageCounts>,
): void {
  const day = utcDay();
  const key = `${day} ${worldId}`;
  const sum = pending.get(key);
  pending.set(key, {
    worldId,
    day,
    requests: (sum?.requests ?? 0) + (counts.requests ?? 0),
    sparqlRuns: (sum?.sparqlRuns ?? 0) + (counts.sparqlRuns ?? 0),
    quadsImported: (sum?.quadsImported ?? 0) + (counts.quadsImported ?? 0),
    quadsExported: (sum?.quadsExported ?? 0) + (counts.quadsExported ?? 0),
  });
}

/** takeWorldUsage returns the counts and clears them, in one step. */
export function takeWorldUsage(): PendingUsage[] {
  const taken = [...pending.values()];
  pending.clear();
  return taken;
}
