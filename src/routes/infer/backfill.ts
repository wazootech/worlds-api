import { backfillInference } from "@wazootech/worlds-cloudflare";
import type { Env } from "@/env";
import { factStore } from "@/lib/fact-store";
import { withInferenceLimits } from "@/lib/inference";
import type { WorldDatabaseRef } from "@/lib/world-db";
import {
  dryDatabase,
  plannedWrite,
  reservedDatabase,
} from "@/lib/world-storage";
import { meterDatabase } from "@/lib/write-budget";

/**
 * runBackfill adds the inferred facts that a world misses, and removes those
 * that no longer follow. They can take several batches, so a run that writes
 * nothing finds the size of the missing ones first. A world without room for
 * them is left as it was.
 */
export async function runBackfill(env: Env, ref: WorldDatabaseRef) {
  const run = (database: Env["DB"], counted: string | null = ref.namespace) =>
    backfillInference({
      // Metered so back-fill rows count toward the namespace write budget.
      database: meterDatabase(database, counted),
      worldId: ref.worldId,
      inference: withInferenceLimits(ref.inference!),
    });
  if (ref.database) return run(factStore(env, ref).db, null);
  try {
    return await run(dryDatabase(env));
  } catch (error) {
    const plan = plannedWrite(error);
    if (!plan) throw error;
    // Other writes may infer facts in a full world. A back-fill may not.
    const { bytes } = plan;
    return await run(reservedDatabase(env, ref, { bytes, limited: bytes > 0 }));
  }
}
