import type { Env } from "@/env";
import { factStore } from "@/lib/fact-store";
import { noteOutage } from "@/lib/fact-store/outages";
import { limitedDatabase, reservedDatabase } from "@/lib/world-storage";
import { meterDatabase } from "@/lib/write-budget";
import type { SdkOptions } from "./options";
import type { WorldDatabaseRef } from "./resolve";

/**
 * engineDatabase returns the database that a world's engine works on, and how
 * it hands over its writes. Our limits and counters are for our own database
 * only: they can't share a transaction with another one.
 */
export function engineDatabase(
  env: Env,
  ref: WorldDatabaseRef,
  { plan, guard }: SdkOptions,
) {
  const connected = ref.database && factStore(env, ref).db;
  const database = connected
    ? meterDatabase(connected, null, guard, (error) =>
        noteOutage(connected, error),
      )
    : meterDatabase(
        // Always wrapped: whether a write is counted is decided when it runs,
        // so a budget set after this SDK was cached still applies.
        plan ? reservedDatabase(env, ref, plan) : limitedDatabase(env, ref),
        ref.namespace,
        guard,
      );
  return {
    database,
    // Without a plan, the engine hands over each write whole, so that its size
    // is known before anything is written, and a connected database can take
    // all of it or nothing.
    ...(!plan && { maxWriteBatchSize: Infinity, maxBatchWeight: Infinity }),
  };
}
