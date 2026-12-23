import { backfillInference } from "@wazootech/worlds-cloudflare";
import type { Env } from "@/env";
import { factStore } from "@/lib/fact-store";
import { withInferenceLimits } from "@/lib/inference";
import type { WorldDatabaseRef } from "@/lib/world-db";
import {
  dryDatabase,
  plannedWrite,
  replacedBytes,
  reservedDatabase,
} from "@/lib/world-storage";
import { meterDatabase } from "@/lib/write-budget";

/**
 * runBackfill writes a world's inferred facts again. They take several batches,
 * the first of which clears the old ones, so a run that writes nothing finds
 * their size first. A world without room for them is left as it was.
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
    const old = await replacedBytes(env, ref.worldId, plan.quads ?? []);
    const bytes = Math.max(0, plan.bytes - old);
    // Finding the same facts again needs no room.
    const added = { bytes, limited: bytes > 0 };
    return await run(reservedDatabase(env, ref, added));
  }
}
