import type { Env } from "@/env";
import { limitedDatabase, reservedDatabase } from "@/lib/world-storage";
import { meterDatabase } from "@/lib/write-budget";
import type { SdkOptions } from "./options";
import type { WorldDatabaseRef } from "./resolve";

/** engineDatabase returns how a world's engine reads and writes our database. */
export function engineDatabase(
  env: Env,
  ref: WorldDatabaseRef,
  { plan, guard }: SdkOptions,
) {
  const database = meterDatabase(
    // Always wrapped: whether a write is counted is decided when it runs,
    // so a budget set after this SDK was cached still applies.
    plan ? reservedDatabase(env, ref, plan) : limitedDatabase(env, ref),
    ref.namespace,
    guard,
  );
  return {
    database,
    // Without a plan, the engine hands over each write whole, so that its size
    // is known before anything is written.
    ...(!plan && { maxWriteBatchSize: Infinity, maxBatchWeight: Infinity }),
  };
}
