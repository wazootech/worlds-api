import type { Env } from "@/env";
import { ACCOUNT_EXISTS, execute, getDb, now } from "@/lib/db";
import {
  addPending,
  dropAbandonedStores,
  pending,
  storing,
  utcDay,
} from "./state";

/**
 * flushWriteUsage stores what this isolate counted, one atomic upsert per
 * namespace. It never throws: a counter failure must not fail a request whose
 * data is already written.
 *
 * Requests of one isolate flush at the same time, so a flush takes a
 * namespace's rows out of `pending` before it waits for the store, and no other
 * flush can store them again. Until the store settles they are in `storing`, so
 * the budget check still sees them. A failed store puts them back for the next
 * flush, next to what arrived in the meantime.
 */
export async function flushWriteUsage(env: Env): Promise<void> {
  if (pending.size === 0) return;
  dropAbandonedStores();
  const day = utcDay();
  for (const namespace of [...pending.keys()]) {
    // Read again: another flush may have taken them while this one waited.
    const rows = pending.get(namespace);
    if (rows === undefined) continue;
    const store = { namespace, rows, since: Date.now() };
    pending.delete(namespace);
    storing.add(store);
    try {
      await execute(
        getDb(env),
        `INSERT INTO namespace_write_usage (namespace, day, rows_written, update_time)
         SELECT ?, ?, ?, ? WHERE ${ACCOUNT_EXISTS}
         ON CONFLICT(namespace, day) DO UPDATE SET
           rows_written = rows_written + excluded.rows_written,
           update_time = excluded.update_time`,
        [namespace, day, rows, now(), namespace],
      );
    } catch (error) {
      console.warn("write usage flush failed", { namespace, error });
      addPending(namespace, rows);
    }
    storing.delete(store);
  }
}
