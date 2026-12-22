import {
  d1StatementWeight,
  DEFAULT_D1_MAX_BATCH_WEIGHT,
  DEFAULT_D1_MAX_WRITE_BATCH_SIZE,
} from "@wazootech/worlds-cloudflare";
import type { Env } from "@/env";
import { PlannedWrite, StorageLimitError } from "./failure";
import { CHARGE, isRefusedCharge, RECORD, worldStorageLimit } from "./limits";
import { afterMeasuring, type StorageOwner } from "./measure";
import { observeDatabase, type Known, type Statement } from "./observe";
import { roomFor } from "./room";
import { addUp, type Added } from "./size";

/** Runs a batch that also charges the world, and fails as a whole over a limit. */
async function runCharged(
  env: Env,
  owner: StorageOwner,
  statements: Statement[],
  { bytes, limited }: Added,
): Promise<unknown[]> {
  const charge = limited
    ? env.DB.prepare(CHARGE).bind(
        owner.worldId,
        owner.namespace,
        worldStorageLimit(env),
        bytes,
      )
    : env.DB.prepare(RECORD).bind(owner.worldId, bytes);
  const results = await afterMeasuring(env, owner, async () => {
    try {
      return await env.DB.batch([...statements, charge]);
    } catch (error) {
      if (isRefusedCharge(error)) return null;
      throw error;
    }
  });
  if (results === null) throw new StorageLimitError();
  return results.slice(0, -1);
}

/** Whether D1 takes these statements in one batch, by the engine's own limits. */
function fitsOneBatch(known: Known[]): boolean {
  if (known.length > DEFAULT_D1_MAX_WRITE_BATCH_SIZE) return false;
  const weight = known.reduce(
    (total, { sql, args }) => total + d1StatementWeight({ sql, args } as never),
    0,
  );
  return weight <= DEFAULT_D1_MAX_BATCH_WEIGHT;
}

/**
 * limitedDatabase is for an engine that hands over each write as one batch,
 * however large. A write that D1 takes at once is written and charged. For a
 * larger one it throws StorageLimitError or, when there is room, PlannedWrite.
 * Nothing is written then; write it again with reservedDatabase.
 */
export function limitedDatabase(env: Env, owner: StorageOwner): Env["DB"] {
  return observeDatabase(env.DB, async (statements, known) => {
    const added = addUp(known);
    if (fitsOneBatch(known)) return runCharged(env, owner, statements, added);
    if (added.limited && (await roomFor(env, owner, added.bytes)) === false) {
      throw new StorageLimitError();
    }
    throw new PlannedWrite(added);
  });
}

/**
 * reservedDatabase is for a write of known size that takes several batches. It
 * charges all of it with the first, so that only the first can be refused.
 */
export function reservedDatabase(
  env: Env,
  owner: StorageOwner,
  plan: Added,
): Env["DB"] {
  let reserved = false;
  return observeDatabase(env.DB, async (statements) => {
    if (reserved) return env.DB.batch(statements);
    const results = await runCharged(env, owner, statements, plan);
    reserved = true;
    return results;
  });
}

/**
 * dryDatabase writes nothing. It keeps the batches it gets and throws their size
 * as a PlannedWrite at the next read, which needs them to be written.
 */
export function dryDatabase(env: Env): Env["DB"] {
  const planned: Known[] = [];
  return observeDatabase(
    env.DB,
    async (_statements, known) => {
      planned.push(...known);
      return known.map(() => ({ results: [], meta: {} }));
    },
    async () => {
      if (planned.length > 0) throw new PlannedWrite(addUp(planned));
    },
  );
}
