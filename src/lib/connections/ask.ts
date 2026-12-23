import type { Env } from "@/env";
import { getDb, query } from "@/lib/db";
import { ConnectionError } from "./errors";
import type { KeyPlace, SealedPrivateKey } from "./keys";
import { openStoredKey } from "./open-key";
import { type ConnectorStatus, Probe } from "./probe";
import type { ConnectionCheck } from "./view";

/** StoredKey is a key that is in use or will be, with its private half. */
export type StoredKey = KeyPlace &
  SealedPrivateKey & { address: string | null; worker_name: string };

const ADDRESS = /^https:\/\/([a-z0-9-]{1,63})\.[a-z0-9-]{1,63}\.workers\.dev$/;

/** The connection's keys that are in use or will be, with their private half. */
function storedKeys(env: Env, id: string): Promise<StoredKey[]> {
  return query<StoredKey>(
    getDb(env),
    `SELECT c.namespace, k.* FROM connection_keys k
     JOIN connections c ON c.connection_id = k.connection_id
     WHERE k.connection_id = ? AND k.state IN ('new', 'active')`,
    [id],
  );
}

async function probeWith(env: Env, key: StoredKey, address: string) {
  const signing = await openStoredKey(env, key);
  if (!signing) throw new ConnectionError("CONNECTIONS_NOT_CONFIGURED");
  return new Probe({ address, signing });
}

/** askConnector finds the key of the Worker at an address, and asks its status. */
export async function askConnector(env: Env, id: string, address: string) {
  const worker = ADDRESS.exec(address)?.[1];
  const keys = await storedKeys(env, id);
  const key = keys.find(({ worker_name }) => worker_name === worker);
  if (!key) throw new ConnectionError("INVALID_ADDRESS");
  const probe = await probeWith(env, key, address);
  return { key, probe, status: await probe.status() };
}

/** The only code that is never an error of a request. */
const DATABASE_CHANGED = "DATABASE_CHANGED";

/** checkOf says what a check found that reached the database. */
export const checkOf = (
  { databaseBytes }: ConnectorStatus,
  objects: string[],
): ConnectionCheck =>
  objects.length > 0
    ? { ok: false, code: DATABASE_CHANGED, objects }
    : { ok: true, databaseBytes };
