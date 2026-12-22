import type { Env } from "@/env";

/**
 * Per-namespace daily D1 row-write budget.
 *
 * D1 bills (and, on the free plan, hard-stops at) rows written account-wide,
 * and every world shares one database, so one tenant's writes can exhaust the
 * quota for all of them. Inference multiplies a write: each inferred quad is a
 * row plus an entry in every index.
 *
 * Deployments set a default in their Wrangler file, for namespaces that the
 * platform sent no budget for. `NAMESPACE_DAILY_ROW_WRITE_BUDGET` unset (or not a
 * positive integer) disables it, unless a namespace has its own override (see
 * namespaceWriteBudget). It is a soft limit. A write is refused once
 * the namespace has already used its budget today (UTC), so a single write can
 * overshoot by its own size.
 */
export function rowWriteBudget(env: Env): number | null {
  const parsed = Number(env.NAMESPACE_DAILY_ROW_WRITE_BUDGET);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Rows written by the data plane in this isolate, which no flush took yet. */
export const pending = new Map<string, number>();

export function addPending(namespace: string, rows: number): void {
  pending.set(namespace, (pending.get(namespace) ?? 0) + rows);
}

/** Rows a flush took out of `pending` and is storing. */
export const storing = new Set<{
  namespace: string;
  rows: number;
  since: number;
}>();

/**
 * A request that ends early takes its flush with it, so its store never
 * settles. The statement was already sent, so after this long (a D1 query gets
 * 30 seconds) its rows count as stored and not as held here.
 */
const STORE_ABANDONED_MS = 60_000;

export function dropAbandonedStores(): void {
  const oldest = Date.now() - STORE_ABANDONED_MS;
  for (const store of storing) {
    if (store.since < oldest) storing.delete(store);
  }
}

/** A namespace's rows that this isolate holds, the ones being stored included. */
export function rowsInMemory(namespace: string): number {
  dropAbandonedStores();
  let rows = pending.get(namespace) ?? 0;
  for (const store of storing) {
    if (store.namespace === namespace) rows += store.rows;
  }
  return rows;
}

/**
 * Whether a budget currently applies to a namespace, as last resolved by
 * namespaceWriteBudget. Cached SDKs keep one metered database for life, so the
 * decision to count is made when a write runs, not when the database is built.
 * A namespace not seen yet counts (the safe side).
 */
export const budgetActive = new Map<string, boolean>();

export const OVERRIDE_TTL_MS = 30_000;
export const OVERRIDE_CACHE_MAX = 1000;
/** Per-isolate cache of namespace overrides; `value: null` means none is set. */
export const overrides = new Map<
  string,
  { value: number | null; expires: number }
>();

/** For tests. */
export function resetPendingWriteUsage(): void {
  pending.clear();
  storing.clear();
  overrides.clear();
  budgetActive.clear();
}
