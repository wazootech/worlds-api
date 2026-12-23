import type { Env } from "@/env";
import { askConnector, checkOf } from "./ask";
import { type Change, refusedChange, storeChange } from "./change";
import { ConnectionError } from "./errors";
import { markFound, markLost } from "./lost";
import {
  type ConnectionCheck,
  type ConnectionRow,
  findConnection,
} from "./view";

/** ActivationInput is what wazoo-api sends once a Worker is uploaded. */
export type ActivationInput = {
  address: string;
  deletedWorkers?: string[];
  removedWorldIds?: string[];
};

/** Activated is a connection in use, with what was just found. */
export type Activated = { row: ConnectionRow; check: ConnectionCheck };

/** activateConnection checks an uploaded connector, and starts using it. */
export async function activateConnection(
  env: Env,
  namespace: string,
  id: string,
  { address, deletedWorkers = [], removedWorldIds = [] }: ActivationInput,
): Promise<Activated> {
  const row = await findConnection(env, namespace, id);
  const { key, probe, status } = await askConnector(env, id, address);
  let owner = await probe.owner();
  if (owner === undefined) {
    if (row.activate_time) {
      // The Worker may already use the new database, so stop before answering.
      await markLost(env, row);
      throw new ConnectionError("DATABASE_LOST");
    }
    owner = await probe.claim(row.storage_id);
  }
  if (owner !== row.storage_id) throw new ConnectionError("DATABASE_MISMATCH");
  const objects = await probe.foreign();
  const state = objects.length > 0 ? "blocked" : "connected";
  const done = { deletedWorkers, removedWorldIds };
  const storage = row.storage_id;
  const change: Change = { key, storage, address, status, state, ...done };
  if (!(await storeChange(env, id, change))) {
    throw await refusedChange(env, change);
  }
  return {
    row: await findConnection(env, namespace, id),
    check: checkOf(status, objects),
  };
}

/**
 * startEmpty gives up the worlds of a lost database, and uses a new one. The
 * connection stays lost until the new database is ours, so no world gets into it
 * before. When something fails, the same call goes on where it stopped. It always
 * returns all given-up worlds that wazoo-api has not confirmed yet.
 */
export async function startEmpty(
  env: Env,
  namespace: string,
  id: string,
  { address, lostWorlds }: { address: string; lostWorlds: number },
): Promise<Activated & { removedWorldIds: string[] }> {
  const row = await findConnection(env, namespace, id);
  const { key, probe, status } = await askConnector(env, id, address);
  const storage = row.storage_id;
  const owner = await probe.owner();
  if (owner !== undefined && owner !== storage) {
    throw new ConnectionError("DATABASE_MISMATCH");
  }
  const again =
    owner === storage && (row.given_up !== "[]" || !row.storage_used);
  if (!row.activate_time || (owner === storage && !again)) {
    throw new ConnectionError("DATABASE_NOT_LOST");
  }
  const objects = await probe.foreign();
  const nothing = { deletedWorkers: [], removedWorldIds: [] };
  const found = { key, storage, address, status, ...nothing };
  const giveUp = { worlds: lostWorlds, activated: row.activate_time };
  // When it is done already, this can still bring a new key.
  const change: Change = again
    ? { ...found, state: objects.length > 0 ? "blocked" : "connected" }
    : { ...found, state: "lost", giveUp };
  if (!(await storeChange(env, id, change))) {
    throw await refusedChange(env, change);
  }
  const { storage_id } = await findConnection(env, namespace, id);
  if (!again && (await probe.claim(storage_id)) !== storage_id) {
    throw new ConnectionError("DATABASE_MISMATCH");
  }
  await markFound(env, id, storage_id, objects);
  const now = await findConnection(env, namespace, id);
  return {
    row: now,
    check: checkOf(status, objects),
    removedWorldIds: JSON.parse(now.given_up) as string[],
  };
}
